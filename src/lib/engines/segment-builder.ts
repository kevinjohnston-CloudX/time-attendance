import { format, eachDayOfInterval, isWeekend, addDays } from "date-fns";
import { db, inTimecardTransaction } from "@/lib/db";
import { hoursForTimesheets } from "@/lib/payroll/timecard-hours.server";
import { rulesFor, syncWorkingTimeExceptions } from "./working-time-checks";
import { applyOvertime } from "@/lib/engines/overtime-engine";
import { reconcileLeaveDeductions, relinkCreditLeave } from "@/lib/engines/leave-deduction";
import { dropSupersededDayCodes } from "@/lib/engines/leave-segment-builder";
import { startOfDayInTz, nextMidnightInTz, endOfDayInTz, roundDurationMinutes } from "@/lib/utils/date";
import { periodBoundsInZone, periodDateBounds } from "@/lib/pay-period-days";
import type { Punch, RuleSet, PayBucket, SegmentType, HolidayCreditMethod } from "@prisma/client";
import type { MealConfig } from "@/actions/shift.actions";
import { shiftMeal as shiftMealOf } from "@/lib/shift-meal";
import { personTimeZone } from "@/lib/utils/person-time-zone";
import { dateFormat } from "@/lib/utils/date-format";
import { byPunchTime, byRoundedTime } from "@/lib/utils/punch-order";
import { onLeaveAt } from "@/lib/on-leave-since";

type MealPremiumRowCfg = {
  applyFromMinutes: number;    // window start relative to shift start (minutes)
  applyToMinutes: number;      // window end relative to shift start — shift must pass this for rule to trigger
  minimumMealMinutes: number;  // minimum qualifying meal duration
  payMinutes: number;          // premium credit minutes
  payCodeId: string | null;
  unlessHoursExceed: boolean;  // a waiver only holds while total worked <= unlessHoursExceedMinutes (NovaTime's "Unless hours exceed")
  unlessHoursExceedMinutes: number;
  unlessPunchedMeal: boolean;  // only real MEAL_START/MEAL_END punches suppress premium (vs. any MEAL segment)
};

type EffectiveMealCfg = {
  mealBreakAfterMinutes: number;
  mealBreakMinutes: number;
  minMealMinutes: number;   // lower bound: punch gap shorter than this is not a meal
  maxMealMinutes: number;   // upper bound: punch gap longer than this is not a meal
  disableMinDeduction: boolean; // true = use actual gap; false = enforce mealBreakMinutes minimum
};

const SALARY_DAILY_MINUTES = 480; // 8 h

/** The code chosen for a day's salary or auto-pay hours, and the leave they hold. */
type ChosenCode = { payCodeId: string; leaveRequestId: string | null };

/**
 * The code chosen for each day with no punches: the day's own code if one is
 * set, else the code somebody gave its salary or auto-pay hours. Those hours
 * are made again from scratch at every recalculation, under the rule set's
 * code, so a code chosen on them (Floating Holiday, PTO Carryover) was lost
 * while the day's code still showed it. A code the engine gives anyway (the
 * default, the overflow) is not a choice and is not kept. Exported for its test.
 */
export function chooseDayCodes(
  work: { segmentDate: Date; startTime: Date; payCodeId: string | null; leaveRequestId: string | null }[],
  dayCodes: { segmentDate: Date; payCodeId: string | null }[],
  clockInDays: Set<string>,
  engineCodeIds: (string | null | undefined)[],
): Map<string, ChosenCode> {
  const engineCodes = new Set(engineCodeIds.filter(Boolean));
  const chosen = new Map<string, ChosenCode>();
  for (const s of work) {
    const key = format(s.segmentDate, "yyyy-MM-dd");
    // Salary and auto-pay hours start at midnight of their day.
    const isCredit = s.startTime.getTime() === s.segmentDate.getTime() && !clockInDays.has(key);
    if (isCredit && s.payCodeId && !engineCodes.has(s.payCodeId) && !chosen.has(key)) {
      chosen.set(key, { payCodeId: s.payCodeId, leaveRequestId: s.leaveRequestId });
    }
  }
  for (const d of dayCodes) {
    const key = format(d.segmentDate, "yyyy-MM-dd");
    if (!d.payCodeId || clockInDays.has(key)) continue;
    const held = chosen.get(key);
    // A day's code left at the default under hours given another code later
    // (left by an old fault that copied the hours' code every night) is not
    // the newer choice. Choosing a code now sets both, so they agree.
    if (held && engineCodes.has(d.payCodeId)) continue;
    chosen.set(key, { payCodeId: d.payCodeId, leaveRequestId: held?.payCodeId === d.payCodeId ? held.leaveRequestId : null });
  }
  return chosen;
}

type ActiveState = "WORK" | "MEAL" | "BREAK";

interface SegmentInput {
  timesheetId: string;
  segmentType: SegmentType;
  startTime: Date;
  endTime: Date;
  durationMinutes: number;
  segmentDate: Date;
  isPaid: boolean;
  payBucket: PayBucket;
  isSplit: boolean;
  payCodeId?: string | null;
  /** On salary or auto-pay hours under a leave code: the leave taken off for them. */
  leaveRequestId?: string | null;
  /** On a meal premium: the premium row that produced it, for a waiver to name. */
  premiumRow?: number | null;
}

/**
 * Determine isPaid from state and ruleSet.
 * MEAL breaks are unpaid; WORK and short BREAKs are paid.
 */
function isPaidSegment(state: ActiveState): boolean {
  return state !== "MEAL";
}

function payBucketFor(state: ActiveState): PayBucket {
  if (state === "MEAL") return "UNPAID";
  return "REG"; // OT engine (Phase 4) reclassifies REG → OT/DT
}

/**
 * Build one or more SegmentInputs from a time range, splitting at every local midnight.
 * Uses the employee's site timezone so splits happen at the correct wall-clock midnight,
 * not UTC midnight. Recursive — handles shifts crossing multiple midnights.
 * With keepOnStartDay the range stays whole, on the day it starts.
 */
function buildSegmentSpan(
  timesheetId: string,
  start: Date,
  end: Date,
  state: ActiveState,
  isSplit: boolean,
  timezone: string,
  keepOnStartDay = false
): SegmentInput[] {
  const nextMidnight = nextMidnightInTz(start, timezone);

  if (keepOnStartDay || end <= nextMidnight) {
    const durationMinutes = (end.getTime() - start.getTime()) / 60_000;
    if (durationMinutes <= 0) return [];
    return [
      {
        timesheetId,
        segmentType: state as SegmentType,
        startTime: start,
        endTime: end,
        durationMinutes,
        segmentDate: startOfDayInTz(start, timezone),
        isPaid: isPaidSegment(state),
        payBucket: payBucketFor(state),
        isSplit,
      },
    ];
  }

  // Crosses midnight — split and recurse
  return [
    ...buildSegmentSpan(timesheetId, start, nextMidnight, state, true, timezone),
    ...buildSegmentSpan(timesheetId, nextMidnight, end, state, true, timezone),
  ];
}

/**
 * Pure function: given an ordered list of approved punches,
 * returns the set of WorkSegment rows to insert.
 */
const truncToMin = (d: Date): Date => new Date(Math.floor(d.getTime() / 60_000) * 60_000);

/**
 * The day someone started, as "yyyy-MM-dd": the later of the hire date and the
 * adjusted hire date. A rehire's adjusted hire date is the day they came back;
 * one set earlier for seniority does not move the start before the hire date.
 * Nothing before it is an absence or earns salary hours.
 */
export function startedOn(employee: { hireDate: Date; adjustedHireDate?: Date | null }): string {
  const hired = employee.hireDate.toISOString().slice(0, 10);
  const adjusted = employee.adjustedHireDate ? employee.adjustedHireDate.toISOString().slice(0, 10) : null;
  return adjusted && adjusted > hired ? adjusted : hired;
}

/**
 * Their last day, as "yyyy-MM-dd": the termination date, which is still a day
 * they may work (the gate turns them away from the day after). Null while
 * employed, and for a rehire who started again after it. Nothing after it is
 * an absence or earns salary hours.
 */
export function endedOn(employee: { terminatedAt?: Date | null; hireDate: Date; adjustedHireDate?: Date | null }): string | null {
  if (!employee.terminatedAt) return null;
  const last = employee.terminatedAt.toISOString().slice(0, 10);
  return startedOn({ hireDate: employee.hireDate, adjustedHireDate: employee.adjustedHireDate }) > last ? null : last;
}

/**
 * A clock in and clock out both entered by hand by a person (Add time), as
 * HR does for the odd evening that runs past midnight, 7:00 PM to 12:30 AM.
 * Such a pair keeps all its hours on the day it starts, on one timecard row,
 * as NovaTime does. Time clock shifts, and punches brought in by an import
 * (no one approved them), still split at midnight.
 */
function isHandEnteredPair(clockIn: Punch | null, clockOut: Punch): boolean {
  return Boolean(
    clockIn &&
      clockIn.punchType === "CLOCK_IN" &&
      clockOut.punchType === "CLOCK_OUT" &&
      clockIn.source === "MANUAL" &&
      clockOut.source === "MANUAL" &&
      clockIn.approvedById &&
      clockOut.approvedById,
  );
}

export function computeSegments(
  timesheetId: string,
  punches: Punch[],
  timezone: string,
  // Pay period start — used as the floor when recovering hours for an orphaned close punch.
  periodStart?: Date,
  // Active state carried in from the previous pay period (employee clocked in before this
  // period started and clocked out inside it). openStart is clamped to periodStart so only
  // hours earned in this period are credited.
  carryIn?: { openStart: Date; openState: ActiveState }
): SegmentInput[] {
  const segments: SegmentInput[] = [];
  let openStart: Date | null = carryIn ? truncToMin(carryIn.openStart) : null;
  let openState: ActiveState | null = carryIn?.openState ?? null;
  let openPunch: Punch | null = null;
  // The local day of the last punch that left the person clocked out.
  let lastOutDay: string | null = null;
  const localDay = (d: Date) => dateFormat("en-CA", { timeZone: timezone }).format(d);

  for (const punch of punches) {
    const punchMin = truncToMin(punch.roundedTime);

    // A punch that expects an open shift after the person already clocked out
    // the same day (a clock out moved to before that day's lunch punches, or a
    // leftover clock out from an edit) credits nothing. Recovering from
    // midnight here counted hours nobody worked: Eddie Marin, 11/23, 12:00 AM
    // to 12:20 PM (ticket 84115). If the day ends open, it is still flagged
    // as a missed punch.
    const afterClockOutSameDay = !openState && punch.stateBefore !== "OUT" && lastOutDay === localDay(punchMin);

    // Orphan recovery: this punch expects to close an active segment (stateBefore !== OUT)
    // but nothing is open — the matching clock-in was in a previous pay period or is missing.
    // Use the start of the punch's local calendar day as the implicit open (floored to
    // periodStart so we never credit time before this period began).
    if (!openState && punch.stateBefore !== "OUT" && !afterClockOutSameDay) {
      const dayStartUtc = startOfDayInTz(punchMin, timezone);
      const floor = periodStart && periodStart > dayStartUtc ? truncToMin(periodStart) : dayStartUtc;
      openStart = floor;
      openState = punch.stateBefore as ActiveState;
      openPunch = null;
    }

    // Close the previous segment at this punch's truncated minute
    if (openState && openStart) {
      const openDay = dateFormat("en-CA", { timeZone: timezone }).format(openStart);
      const punchDay = dateFormat("en-CA", { timeZone: timezone }).format(punchMin);

      const dayDiff = (new Date(punchDay + "T00:00:00Z").getTime() - new Date(openDay + "T00:00:00Z").getTime()) / (24 * 60 * 60_000);
      // A hand-entered clock in and the next morning's clock out are one shift,
      // kept whole on the day it starts. A clock out added on its own on the
      // timecard is stored as stateBefore "OUT", which alone would read as a
      // missed clock out below.
      const keepOnStartDay = dayDiff === 1 && isHandEnteredPair(openPunch, punch);
      if (openDay !== punchDay && !keepOnStartDay && (punch.stateBefore === "OUT" || dayDiff > 1)) {
        // Discard when the open segment crosses into a later day via a missing clock-out.
        // Two cases: (1) stateBefore="OUT" means the end-of-day SYSTEM reset fired, indicating
        // a missed clock-out on the previous day; (2) dayDiff > 1 means the CLOCK_IN was left
        // open across multiple days (e.g. employee left for the weekend), which produces phantom
        // 24-hour blocks. In both cases the MISSING_PUNCH exception still flags the day.
      } else {
        segments.push(
          ...buildSegmentSpan(timesheetId, openStart, punchMin, openState, false, timezone, keepOnStartDay)
        );
      }
      openStart = null;
      openState = null;
      openPunch = null;
    }

    // Open a new segment if entering an active state
    if (punch.stateAfter !== "OUT") {
      openStart = punchMin;
      openState = punch.stateAfter as ActiveState;
      openPunch = punch;
    } else {
      lastOutDay = localDay(punchMin);
    }
  }

  // If the employee is still clocked in at the end of the punch list (same day),
  // leave no dangling segment — an in-progress shift is captured on the next punch.

  return segments;
}

/**
 * Validate real MEAL segments (from actual MEAL_START/MEAL_END punches) against
 * the shift's configured punch-gap range and minimum-deduction rules.
 *
 * - Gap outside [minMealMinutes, maxMealMinutes]: not a real meal → merge back into WORK
 * - Gap within range but shorter than mealBreakMinutes and !disableMinDeduction:
 *   inflate MEAL to mealBreakMinutes (minimum deduction enforced), shorten adjacent WORK
 * - Gap within range and (disableMinDeduction or gap >= mealBreakMinutes): keep as-is
 *
 * Must run before applyAutoMealDeduction so days that lose their real MEAL segment
 * here still get the synthetic auto-deduct applied.
 */
function applyMealPunchValidation(
  segments: SegmentInput[],
  cfg: EffectiveMealCfg
): SegmentInput[] {
  const { minMealMinutes, maxMealMinutes, mealBreakMinutes, disableMinDeduction } = cfg;
  const mealSegs = segments.filter(s => s.segmentType === "MEAL");
  if (mealSegs.length === 0) return segments;

  const toRemove = new Set<SegmentInput>();
  const toAdd: SegmentInput[] = [];

  for (const meal of mealSegs) {
    const gapMins = meal.durationMinutes;

    const before = segments.find(
      s => s.segmentType === "WORK" && s.endTime.getTime() === meal.startTime.getTime()
    );
    const after = segments.find(
      s => s.segmentType === "WORK" && s.startTime.getTime() === meal.endTime.getTime()
    );

    if (gapMins < minMealMinutes || gapMins > maxMealMinutes) {
      // Invalid gap — this isn't a meal, fold back into WORK
      toRemove.add(meal);
      if (before && after) {
        toRemove.add(before);
        toRemove.add(after);
        toAdd.push({
          ...before,
          endTime: after.endTime,
          durationMinutes: before.durationMinutes + gapMins + after.durationMinutes,
        });
      } else if (before) {
        toRemove.add(before);
        toAdd.push({ ...before, endTime: meal.endTime, durationMinutes: before.durationMinutes + gapMins });
      } else if (after) {
        toRemove.add(after);
        toAdd.push({ ...after, startTime: meal.startTime, durationMinutes: after.durationMinutes + gapMins });
      }
    } else if (!disableMinDeduction && gapMins < mealBreakMinutes) {
      // Valid meal but shorter than the required minimum — inflate to minimum,
      // trimming the same amount from the after-WORK segment.
      const extraMins = mealBreakMinutes - gapMins;
      const newMealEnd = new Date(meal.endTime.getTime() + extraMins * 60_000);

      toRemove.add(meal);
      toAdd.push({ ...meal, endTime: newMealEnd, durationMinutes: mealBreakMinutes });

      if (after) {
        toRemove.add(after);
        const newAfterMins = after.durationMinutes - extraMins;
        if (newAfterMins > 0) {
          toAdd.push({ ...after, startTime: newMealEnd, durationMinutes: newAfterMins });
        }
      }
    }
    // else: valid gap, disableMinDeduction true or gap >= minimum → keep as-is
  }

  return [...segments.filter(s => !toRemove.has(s)), ...toAdd];
}

/**
 * The first time off the clock on a day that counts as a meal: a gap between
 * two pieces of on-the-clock time (work or a paid break) that falls inside the
 * shift's meal range ("A meal is a punch gap of 1 to 60 min"). A gap outside it
 * is not a meal, so the automatic deduction still applies on that day.
 */
function punchedMealGap(
  segments: SegmentInput[],
  dayKey: string,
  cfg: EffectiveMealCfg,
): { minutes: number; after: SegmentInput } | null {
  const onClock = segments
    .filter((s) => (s.segmentType === "WORK" || s.segmentType === "BREAK") && format(s.segmentDate, "yyyy-MM-dd") === dayKey)
    .sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
  const min = Math.max(1, cfg.minMealMinutes);
  for (let i = 1; i < onClock.length; i++) {
    const minutes = Math.round((onClock[i].startTime.getTime() - onClock[i - 1].endTime.getTime()) / 60_000);
    if (minutes >= min && minutes <= cfg.maxMealMinutes && onClock[i].segmentType === "WORK") return { minutes, after: onClock[i] };
  }
  return null;
}

/**
 * For NJ-style auto-deduct employees: after computing segments from punches,
 * inject a synthetic MEAL segment on any day where the employee worked more
 * than the shift's meal hours (mealBreakAfterMinutes), unless that day is in waivedDates.
 *
 * The MEAL is inserted at the mealBreakAfterMinutes mark from the first
 * WORK segment's start time, splitting that segment in two.
 */
/** Exported for its test. */
export function applyAutoMealDeduction(
  segments: SegmentInput[],
  cfg: EffectiveMealCfg,
  waivedDates: Set<string>
): SegmentInput[] {
  // Group WORK segments by calendar day (yyyy-MM-dd)
  const byDay = new Map<string, SegmentInput[]>();
  for (const seg of segments) {
    if (seg.segmentType !== "WORK") continue;
    const key = format(seg.segmentDate, "yyyy-MM-dd");
    const list = byDay.get(key) ?? [];
    list.push(seg);
    byDay.set(key, list);
  }

  const extra: SegmentInput[] = [];
  const toRemove = new Set<SegmentInput>();
  const toAdd: SegmentInput[] = [];

  for (const [dayKey, workSegs] of byDay) {
    if (waivedDates.has(dayKey)) continue;

    // If the employee already punched a real meal, no synthetic deduction needed
    const hasRealMeal = segments.some(
      (s) =>
        s.segmentType === "MEAL" &&
        format(s.segmentDate, "yyyy-MM-dd") === dayKey
    );
    if (hasRealMeal) continue;

    // A punch out and back in is the meal too, as NovaTime counts it. The
    // tablets have no meal button, so a lunch arrives as a clock out and a
    // clock in, and this used to take the automatic meal off on top of the
    // lunch already off the clock. A gap inside the shift's meal range is the
    // meal taken. Only when the shift deducts the full meal length is the rest
    // of a shorter one taken off.
    const gap = punchedMealGap(segments, dayKey, cfg);
    if (gap) {
      const short = cfg.disableMinDeduction ? 0 : cfg.mealBreakMinutes - gap.minutes;
      if (short > 0 && gap.after.durationMinutes > short) {
        const after = gap.after;
        const splitMs = after.startTime.getTime() + short * 60_000;
        toRemove.add(after);
        extra.push({ ...after, segmentType: "MEAL", endTime: new Date(splitMs), durationMinutes: short, isPaid: false, payBucket: "UNPAID", isSplit: false });
        toAdd.push({ ...after, startTime: new Date(splitMs), durationMinutes: after.durationMinutes - short });
      }
      continue;
    }

    // "Work at least 6 hours": exactly 6 takes the meal too, as NovaTime does
    // (Milagros Mogollon, 9/30: 8:35 to 2:35, 5.5 hours paid there and 6 here).
    const totalWork = workSegs.reduce((s, seg) => s + seg.durationMinutes, 0);
    if (totalWork < cfg.mealBreakAfterMinutes) continue;

    // Sort by start time
    const sorted = [...workSegs].sort(
      (a, b) => a.startTime.getTime() - b.startTime.getTime()
    );

    // The meal goes where the hours worked reach the shift's meal hours, as
    // "once someone has worked 6 hours" reads. It used to be the first clock
    // in plus 6 hours on the clock, and when that landed in a long lunch
    // (outside the meal range, so not a meal) the day lost its deduction:
    // 8:01 to 1:02 and 2:10 to 5:06 put the point at 2:01, off the clock.
    let target: SegmentInput | undefined;
    let mealStartMs = 0;
    let workedBefore = 0;
    for (const seg of sorted) {
      if (workedBefore + seg.durationMinutes >= cfg.mealBreakAfterMinutes) {
        target = seg;
        mealStartMs = seg.startTime.getTime() + (cfg.mealBreakAfterMinutes - workedBefore) * 60_000;
        break;
      }
      workedBefore += seg.durationMinutes;
    }
    if (!target) continue;
    let mealEndMs = mealStartMs + cfg.mealBreakMinutes * 60_000;

    // If the meal window extends past the target segment's end (employee clocked out
    // before the meal finished), slide the meal back so it ends at clock-out.
    // This implements a true HOURS_WORKED deduction: paid = total pair - meal minutes.
    if (mealEndMs > target.endTime.getTime()) {
      mealEndMs = target.endTime.getTime();
      mealStartMs = mealEndMs - cfg.mealBreakMinutes * 60_000;
      // If even the adjusted meal start is before the segment start, skip
      if (mealStartMs < target.startTime.getTime()) continue;
    }

    toRemove.add(target);

    const mealStart = new Date(mealStartMs);
    const mealEnd = new Date(mealEndMs);
    const segmentDate = target.segmentDate;

    // Before-meal WORK piece
    const beforeMins = Math.round((mealStartMs - target.startTime.getTime()) / 60_000);
    if (beforeMins > 0) {
      toAdd.push({
        timesheetId: target.timesheetId,
        segmentType: "WORK",
        startTime: target.startTime,
        endTime: mealStart,
        durationMinutes: beforeMins,
        segmentDate,
        isPaid: true,
        payBucket: "REG",
        isSplit: target.isSplit,
      });
    }

    // Synthetic MEAL segment
    const mealMins = cfg.mealBreakMinutes;
    extra.push({
      timesheetId: target.timesheetId,
      segmentType: "MEAL",
      startTime: mealStart,
      endTime: mealEnd,
      durationMinutes: mealMins,
      segmentDate,
      isPaid: false,
      payBucket: "UNPAID",
      isSplit: false,
    });

    // After-meal WORK piece (target segment may extend past meal end)
    const afterStartMs = Math.max(mealEndMs, target.startTime.getTime());
    const afterMins = Math.round((target.endTime.getTime() - afterStartMs) / 60_000);
    if (afterMins > 0) {
      toAdd.push({
        timesheetId: target.timesheetId,
        segmentType: "WORK",
        startTime: new Date(afterStartMs),
        endTime: target.endTime,
        durationMinutes: afterMins,
        segmentDate,
        isPaid: true,
        payBucket: "REG",
        isSplit: target.isSplit,
      });
    }
  }

  return [
    ...segments
      .filter((s) => !toRemove.has(s))
      .map((s) => {
        // On a waived day, convert any real MEAL segment to paid WORK time
        if (
          s.segmentType === "MEAL" &&
          waivedDates.has(format(s.segmentDate, "yyyy-MM-dd"))
        ) {
          return { ...s, segmentType: "WORK" as SegmentType, isPaid: true, payBucket: "REG" as PayBucket };
        }
        return s;
      }),
    ...toAdd,
    ...extra,
  ];
}

/**
 * In/Out Pair rounding: rounds the total WORK duration per calendar day after meal
 * deductions have already been applied.  Also enforces a per-day minimum guarantee.
 *
 * The difference between the rounded and raw totals is absorbed by the last WORK
 * segment of the day so start/end timestamps remain meaningful while durationMinutes
 * reflects the credited (rounded) time.
 */
function applyPairRounding(segments: SegmentInput[], ruleSet: RuleSet): SegmentInput[] {
  if (!ruleSet.pairRoundingEnabled) return segments;

  const interval = ruleSet.pairRoundingMinutes;
  const point    = ruleSet.pairRoundingPoint;
  const minGuaranteed = ruleSet.pairMinGuaranteedMinutes;

  // Group WORK segments by calendar day key
  const byDay = new Map<string, SegmentInput[]>();
  for (const seg of segments) {
    if (seg.segmentType !== "WORK") continue;
    const key = format(seg.segmentDate, "yyyy-MM-dd");
    const list = byDay.get(key) ?? [];
    list.push(seg);
    byDay.set(key, list);
  }

  const result = [...segments];

  for (const workSegs of byDay.values()) {
    const rawTotal = workSegs.reduce((sum, s) => sum + s.durationMinutes, 0);
    let credited = roundDurationMinutes(rawTotal, interval, point);
    if (minGuaranteed > 0) credited = Math.max(credited, minGuaranteed);

    const diff = credited - rawTotal;
    if (diff === 0) continue;

    // Apply the adjustment to the last WORK segment of the day
    const lastSeg = [...workSegs].sort((a, b) => b.endTime.getTime() - a.endTime.getTime())[0];
    const idx = result.indexOf(lastSeg);
    if (idx >= 0) {
      result[idx] = { ...lastSeg, durationMinutes: Math.max(0, lastSeg.durationMinutes + diff) };
    }
  }

  return result;
}

/**
 * Guaranteed Hours / Auto-Pay: inserts a configurable daily credit for every
 * eligible day in the pay period (up to and including today) that has no
 * existing WORK segment. Called inside rebuildSegments before applyOvertime
 * so auto-pay credits are included in the OT accumulator.
 */
async function applyAutoPayCredits(
  timesheetId: string,
  periodStart: Date,
  periodEnd: Date,
  ruleSet: RuleSet,
  shift: { startTime: string; endTime: string; workDays: number[] } | null,
  creditsFrom?: Date,
  chosenCodes: Map<string, ChosenCode> = new Map(),
): Promise<Set<string>> {
  // Normalize to the last inclusive calendar day.
  // Midnight endDate = exclusive next-day boundary (weekly/biweekly + new semi/monthly periods).
  // Non-midnight endDate = end-of-day inclusive (legacy semi-monthly/monthly periods).
  const isExclusiveEnd = periodEnd.getUTCHours() === 0 && periodEnd.getUTCMinutes() === 0 && periodEnd.getUTCSeconds() === 0;
  const periodEndInclusive = isExclusiveEnd ? addDays(periodEnd, -1) : periodEnd;

  const allDays = eachDayOfInterval({ start: periodStart, end: periodEndInclusive });

  // Skip days already covered by real punch-derived WORK segments
  const existing = await db.workSegment.findMany({
    where: { timesheetId, segmentType: "WORK" },
    select: { segmentDate: true },
  });
  const coveredDates = new Set(existing.map((s) => format(s.segmentDate, "yyyy-MM-dd")));

  // Build a map of leave minutes per day from approved leave segments
  const leaveSegs = await db.workSegment.findMany({
    where: { timesheetId, segmentType: "LEAVE", leaveRequestId: { not: null } },
    select: { segmentDate: true, durationMinutes: true },
  });
  const leaveMinutesByDate = new Map<string, number>();
  for (const s of leaveSegs) {
    const k = format(s.segmentDate, "yyyy-MM-dd");
    leaveMinutesByDate.set(k, (leaveMinutesByDate.get(k) ?? 0) + s.durationMinutes);
  }

  const basePayCodeId = ruleSet.autoPayPayCodeId ?? ruleSet.defaultPayCodeId ?? null;
  const overflowPayCodeId = ruleSet.autoPayOverflowPayCodeId ?? null;
  const overflowThreshold = ruleSet.autoPayOverflowThresholdMinutes;

  let runningMinutes = 0;
  const toCreate: SegmentInput[] = [];

  if (ruleSet.autoPayMode === "SHIFT_HOURS" && shift) {
    // Derive credit amount from shift duration; eligible days from shift.workDays
    const [sh, sm] = shift.startTime.split(":").map(Number);
    const [eh, em] = shift.endTime.split(":").map(Number);
    let endMins = eh * 60 + em;
    const startMins = sh * 60 + sm;
    if (endMins <= startMins) endMins += 1440;
    const dailyMinutes = endMins - startMins;
    if (dailyMinutes <= 0) return new Set();

    for (const d of allDays) {
      if (creditsFrom && format(d, "yyyy-MM-dd") < format(creditsFrom, "yyyy-MM-dd")) continue;
      if (!shift.workDays.includes(d.getUTCDay())) continue;
      if (coveredDates.has(format(d, "yyyy-MM-dd"))) continue;
      const dateKey = format(d, "yyyy-MM-dd");
      const leaveMinutes = leaveMinutesByDate.get(dateKey) ?? 0;
      const creditMinutes = dailyMinutes - leaveMinutes;
      if (creditMinutes <= 0) continue; // full-day leave — skip auto-credit
      const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      const useOverflow = overflowThreshold > 0 && overflowPayCodeId !== null && runningMinutes >= overflowThreshold;
      runningMinutes += creditMinutes;
      toCreate.push({
        timesheetId,
        segmentType: "WORK" as SegmentType,
        startTime: start,
        endTime: new Date(start.getTime() + creditMinutes * 60_000),
        durationMinutes: creditMinutes,
        segmentDate: start,
        isPaid: true,
        payBucket: "REG" as PayBucket,
        isSplit: false,
        payCodeId: chosenCodes.get(dateKey)?.payCodeId ?? (useOverflow ? overflowPayCodeId : basePayCodeId),
        leaveRequestId: chosenCodes.get(dateKey)?.leaveRequestId ?? null,
      });
    }
  } else {
    // POLICY_HOURS: per-day schedule drives both eligibility and credit amount
    type DayRow = { day: number; apply: boolean; minutes: number };
    const schedule = ruleSet.autoPayDaySchedule as DayRow[] | null;
    const dayMap = new Map<number, DayRow>((schedule ?? []).map((r) => [r.day, r]));

    for (const d of allDays) {
      if (creditsFrom && format(d, "yyyy-MM-dd") < format(creditsFrom, "yyyy-MM-dd")) continue;
      if (coveredDates.has(format(d, "yyyy-MM-dd"))) continue;
      const row = dayMap.get(d.getUTCDay());
      if (!row?.apply || !row.minutes) continue;
      const dateKey = format(d, "yyyy-MM-dd");
      const leaveMinutes = leaveMinutesByDate.get(dateKey) ?? 0;
      const creditMinutes = row.minutes - leaveMinutes;
      if (creditMinutes <= 0) continue; // full-day leave — skip auto-credit
      const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      const useOverflow = overflowThreshold > 0 && overflowPayCodeId !== null && runningMinutes >= overflowThreshold;
      runningMinutes += creditMinutes;
      toCreate.push({
        timesheetId,
        segmentType: "WORK" as SegmentType,
        startTime: start,
        endTime: new Date(start.getTime() + creditMinutes * 60_000),
        durationMinutes: creditMinutes,
        segmentDate: start,
        isPaid: true,
        payBucket: "REG" as PayBucket,
        isSplit: false,
        payCodeId: chosenCodes.get(dateKey)?.payCodeId ?? (useOverflow ? overflowPayCodeId : basePayCodeId),
        leaveRequestId: chosenCodes.get(dateKey)?.leaveRequestId ?? null,
      });
    }
  }

  if (toCreate.length === 0) return new Set();
  await db.workSegment.createMany({ data: toCreate });
  return autoPaidDays(toCreate, chosenCodes);
}

/**
 * The days given salary hours automatically ("yyyy-MM-dd"), leaving out a day
 * whose hours carry a code picked for it. A paid holiday takes the place of
 * these hours (syncHolidayCredits): a salaried person was paid 8 regular hours
 * and 8 holiday hours on Labor Day, 9/7.
 */
export function autoPaidDays(created: SegmentInput[], chosenCodes: Map<string, ChosenCode>): Set<string> {
  return new Set(
    created
      .map((s) => s.segmentDate.toISOString().slice(0, 10))
      .filter((day) => !chosenCodes.has(day)),
  );
}

/**
 * Full rebuild: deletes all existing WorkSegments for a timesheet,
 * recomputes from approved punches, inserts new segments, then runs
 * the overtime engine to reclassify REG → OT / DT buckets.
 *
 * Call this after any punch change (create, approve, correct).
 */
/**
 * For salary employees: inserts an 8 h REG WorkSegment for every weekday in the
 * pay period (up to and including today) that has no existing WORK segment.
 * Called inside rebuildSegments so credits survive any punch-triggered rebuild.
 */
async function ensureSalarySegments(
  timesheetId: string,
  periodStart: Date,
  periodEnd: Date,
  defaultPayCodeId?: string | null,
  creditsFrom?: Date,
  chosenCodes: Map<string, ChosenCode> = new Map(),
): Promise<Set<string>> {
  const isExclusiveEnd = periodEnd.getUTCHours() === 0 && periodEnd.getUTCMinutes() === 0 && periodEnd.getUTCSeconds() === 0;
  const periodEndInclusive = isExclusiveEnd ? addDays(periodEnd, -1) : periodEnd;

  const workDays = eachDayOfInterval({ start: periodStart, end: periodEndInclusive }).filter(
    (d) => !isWeekend(d)
  );
  if (workDays.length === 0) return new Set();

  // Find dates that already have a WORK segment from real punches.
  const existing = await db.workSegment.findMany({
    where: { timesheetId, segmentType: "WORK" },
    select: { segmentDate: true },
  });
  const coveredDates = new Set(
    existing.map((s) => format(s.segmentDate, "yyyy-MM-dd"))
  );

  // Build a map of leave minutes per day from approved leave segments
  const leaveSegs = await db.workSegment.findMany({
    where: { timesheetId, segmentType: "LEAVE", leaveRequestId: { not: null } },
    select: { segmentDate: true, durationMinutes: true },
  });
  const leaveMinutesByDate = new Map<string, number>();
  for (const s of leaveSegs) {
    const k = format(s.segmentDate, "yyyy-MM-dd");
    leaveMinutesByDate.set(k, (leaveMinutesByDate.get(k) ?? 0) + s.durationMinutes);
  }

  const toCreate: SegmentInput[] = [];
  for (const d of workDays) {
    const dateKey = format(d, "yyyy-MM-dd");
    if (creditsFrom && dateKey < format(creditsFrom, "yyyy-MM-dd")) continue;
    if (coveredDates.has(dateKey)) continue;
    const leaveMinutes = leaveMinutesByDate.get(dateKey) ?? 0;
    const creditMinutes = SALARY_DAILY_MINUTES - leaveMinutes;
    if (creditMinutes <= 0) continue; // full-day leave — skip auto-credit
    const start = new Date(d);
    start.setUTCHours(0, 0, 0, 0);
    toCreate.push({
      timesheetId,
      segmentType: "WORK" as SegmentType,
      startTime: start,
      endTime: new Date(start.getTime() + creditMinutes * 60_000),
      durationMinutes: creditMinutes,
      segmentDate: start,
      isPaid: true,
      payBucket: "REG" as PayBucket,
      isSplit: false,
      payCodeId: chosenCodes.get(dateKey)?.payCodeId ?? defaultPayCodeId ?? null,
      leaveRequestId: chosenCodes.get(dateKey)?.leaveRequestId ?? null,
    });
  }

  if (toCreate.length > 0) {
    await db.workSegment.createMany({ data: toCreate });
  }
  return autoPaidDays(toCreate, chosenCodes);
}

/**
 * Hours entered with Add time (Punch.hoursOnly) set apart from the times
 * worked. Their clock in and out only carry the hours, from 12:00 AM, so
 * they count as entered: no automatic meal, no meal punch check, no pair
 * rounding and no meal premium. 8 hours entered was paid 7.5 on a shift that
 * takes its meal automatically (Karla Hernandez, 10/12). Exported for its test.
 */
export function setEnteredHoursApart(
  segments: SegmentInput[],
  punches: Pick<Punch, "punchType" | "roundedTime" | "hoursOnly">[],
): { entered: SegmentInput[]; worked: SegmentInput[] } {
  const clocks = punches
    .filter((p) => p.hoursOnly && (p.punchType === "CLOCK_IN" || p.punchType === "CLOCK_OUT"))
    .sort(byRoundedTime);
  const spans: [number, number][] = [];
  for (const [i, p] of clocks.entries()) {
    if (p.punchType !== "CLOCK_IN") continue;
    const out = clocks.slice(i + 1).find((q) => q.punchType === "CLOCK_OUT");
    if (out) spans.push([p.roundedTime.getTime(), out.roundedTime.getTime()]);
  }
  const isEntered = (s: SegmentInput) =>
    s.segmentType === "WORK" && spans.some(([from, to]) => s.startTime.getTime() >= from && s.endTime.getTime() <= to);
  return { entered: segments.filter(isEntered), worked: segments.filter((s) => !isEntered(s)) };
}

/**
 * How long a meal was, in whole minutes of the clock: the seconds of the two
 * punches are dropped first, as NovaTime keeps punches and as the timecard
 * shows them. Measured to the second, 11:33:21 to 12:03:04 was 29.72 minutes,
 * short of a 30-minute meal, and drew a premium for a lunch the timecard shows
 * as 11:33 to 12:03. Exported for its test.
 */
export function mealMinutes(startMs: number, endMs: number): number {
  return Math.floor(endMs / 60_000) - Math.floor(startMs / 60_000);
}

/**
 * Compute meal break premium segments for days where a qualifying meal was not taken.
 *
 * For each active MealPremiumRow, the rule triggers when:
 *  - The hours worked go past the hour the row's window closes in (more than 5 for a window ending at 299)
 *  - No qualifying meal occurred within [shiftStart + applyFromMinutes, shiftStart + applyToMinutes]
 *  - unlessPunchedMeal does not apply, and the premium is not waived (a waiver
 *    does not hold on a day worked past unlessHoursExceedMinutes)
 *
 * Returns MEAL_PREMIUM SegmentInputs appended after the shift, one per triggered row per day.
 */
/**
 * Which meal premium a waiver is for: its day and the premium row (the first
 * or second meal rule) that produced it. A premium's start time is not its
 * identity: it sits at the end of the day's last work, so any later change to
 * that day's punches moved it, and a waiver matched on the start time stopped
 * matching and the premium came back without anyone being told.
 */
type PremiumWaiverKey = { id: string; segmentDate: Date; rowIndex: number | null; segmentStart: Date };

/**
 * Whether a premium is waived: by day and row, or, for a waiver saved before
 * rows were recorded, by its start time. A waiver found by its start time has
 * its row put in `learned`, for the caller to save, so it holds from then on.
 */
function premiumWaivedTest(waivers: PremiumWaiverKey[], learned: Map<string, number>) {
  const byRow = new Set(waivers.filter((w) => w.rowIndex != null).map((w) => `${w.segmentDate.toISOString().slice(0, 10)}|${w.rowIndex}`));
  const byStart = new Map(waivers.filter((w) => w.rowIndex == null).map((w) => [w.segmentStart.toISOString(), w.id]));
  return (dayKey: string, rowIndex: number, start: Date) => {
    if (byRow.has(`${dayKey}|${rowIndex}`)) return true;
    const legacy = byStart.get(start.toISOString());
    if (legacy) learned.set(legacy, rowIndex);
    return Boolean(legacy);
  };
}

/** Exported for its test. */
export function computeMealPremiums(
  timesheetId: string,
  segments: SegmentInput[],
  punches: Punch[],
  ruleSet: RuleSet,
  timezone: string,
  isWaived: (dayKey: string, rowIndex: number, start: Date) => boolean = () => false,
): SegmentInput[] {
  if (!ruleSet.mealBreakPremiumEnabled) return [];

  const rows = (ruleSet.mealPremiumRows as MealPremiumRowCfg[] | null) ?? [];
  // Each row keeps its place in the rule set's list: that place is the
  // premium's identity for a waiver.
  const activeRows = rows
    .map((row, rowIndex) => ({ ...row, rowIndex }))
    .filter(r => r.payMinutes > 0 && r.payCodeId);
  if (activeRows.length === 0) return [];

  const premiums: SegmentInput[] = [];

  // Group work + meal segments by local calendar day
  const dayKeys = new Set(
    segments.filter(s => s.segmentType === "WORK").map(s => format(s.segmentDate, "yyyy-MM-dd"))
  );

  for (const dayKey of dayKeys) {
    const daySegs = segments.filter(s => format(s.segmentDate, "yyyy-MM-dd") === dayKey);
    const workSegs = daySegs.filter(s => s.segmentType === "WORK");
    const mealSegs = daySegs.filter(s => s.segmentType === "MEAL");

    if (workSegs.length === 0) continue;

    // Punches for this local calendar day (keyed by actual punchTime in site tz)
    const fmt = dateFormat("en-CA", { timeZone: timezone });
    // Plus a clock out after midnight that ends a shift kept whole on this day
    // (a hand-entered 7:00 PM to 12:30 AM): without it the day looked still
    // clocked in.
    const lastWorkEndMs = Math.max(...workSegs.map(s => s.endTime.getTime()));
    const dayPunches = punches.filter(p =>
      fmt.format(p.punchTime) === dayKey ||
      (p.punchType === "CLOCK_OUT" && fmt.format(p.punchTime) > dayKey && truncToMin(p.roundedTime).getTime() === lastWorkEndMs));

    // Shift start, where the meal windows are measured from — the actual punch
    // when configured, else the rounded first work line.
    let shiftStartMs: number;
    if (ruleSet.mealPremiumUseActualForWindow) {
      const clockIns = dayPunches.filter(p => p.punchType === "CLOCK_IN");
      const clockOuts = dayPunches.filter(p => p.punchType === "CLOCK_OUT");
      if (clockIns.length === 0 || clockOuts.length === 0) continue;
      shiftStartMs = clockIns[0].punchTime.getTime();
    } else {
      const sorted = [...workSegs].sort((a, b) => a.startTime.getTime() - b.startTime.getTime());
      shiftStartMs = sorted[0].startTime.getTime();
    }

    const totalWorkedMins = workSegs.reduce((s, w) => s + w.durationMinutes, 0);
    const realMealStarts = dayPunches.filter(p => p.punchType === "MEAL_START");
    const lastWorkSeg = workSegs.reduce((a, b) => a.endTime > b.endTime ? a : b);

    // Detect missing clock-out: last clock punch of the day is a CLOCK_IN with no CLOCK_OUT.
    // In this case we don't know the true shift end, so assume the shift extended past the
    // premium window and calculate a premium until the discrepancy is corrected.
    const sortedClockPunches = dayPunches
      .filter(p => p.punchType === "CLOCK_IN" || p.punchType === "CLOCK_OUT")
      .sort(byPunchTime);
    const hasMissingClockOut = sortedClockPunches.length > 0 &&
      sortedClockPunches[sortedClockPunches.length - 1].punchType === "CLOCK_IN";
    // Hours actually worked: the work lines, plus, for someone still clocked
    // in today, the time since their last clock in (an open shift has no line
    // yet). An open shift counts for as long as it has lasted, and no longer:
    // treating it as longer than every window put a premium on everyone
    // mid-shift. A missed clock out on an earlier day adds nothing: counted
    // "until now" it ran for days, past every window, and drew a second meal
    // premium on a day with a good first meal (Krystle Brewster, 10/12). Its
    // hours count once the clock out is entered, as in NovaTime.
    const lastClock = sortedClockPunches[sortedClockPunches.length - 1];
    const onShiftToday = hasMissingClockOut && fmt.format(new Date()) === dayKey;
    const workedMins = totalWorkedMins + (onShiftToday ? Math.max(0, (Date.now() - lastClock.punchTime.getTime()) / 60_000) : 0);

    let premiumsThisDay = 0;
    let accumulatedPremiumMins = 0; // offset so each row gets a distinct startTime

    for (const row of activeRows) {
      if (premiumsThisDay >= ruleSet.mealBreakPremiumMaxPerDay) break;

      // Trigger: a meal is owed only once the hours worked go past the hour the
      // meal window closes in: more than 5 hours for a window ending at minute
      // 299 (or 293), more than 10 for one ending at 599. It used to compare the
      // time from first clock in to last clock out with the window's last
      // minute, so exactly 5 hours worked (8:00 to 1:00) drew a premium, and
      // time off the clock counted as if worked. California requires no meal
      // for 5 hours or less. With no clock out, the hours worked so far count.
      const owedAfterMins = Math.ceil((row.applyToMinutes + 1) / 60) * 60;
      if (workedMins <= owedAfterMins) continue;

      // Window within which a qualifying meal must have occurred
      const windowStartMs = shiftStartMs + row.applyFromMinutes * 60_000;
      const windowEndMs = shiftStartMs + row.applyToMinutes * 60_000;

      let hasQualifyingMeal = false;

      if (row.unlessPunchedMeal) {
        // Only real MEAL_START/MEAL_END punch pairs count
        for (const ms of realMealStarts) {
          const msPunchMs = ruleSet.mealPremiumUseActualForWindow
            ? ms.punchTime.getTime()
            : ms.roundedTime.getTime();
          if (msPunchMs < windowStartMs || msPunchMs >= windowEndMs) continue;
          const me = dayPunches.find(p => p.punchType === "MEAL_END" && p.punchTime > ms.punchTime);
          if (!me) continue;
          const gapMins = ruleSet.mealPremiumUseActualForMinimum
            ? mealMinutes(ms.punchTime.getTime(), me.punchTime.getTime())
            : (mealSegs.find(s => Math.abs(s.startTime.getTime() - ms.roundedTime.getTime()) < 2 * 60_000)?.durationMinutes ?? 0);
          if (gapMins >= row.minimumMealMinutes) { hasQualifyingMeal = true; break; }
        }
      } else {
        // Any MEAL segment whose start falls within the window qualifies
        for (const mealSeg of mealSegs) {
          if (mealSeg.startTime.getTime() < windowStartMs || mealSeg.startTime.getTime() >= windowEndMs) continue;
          if (mealSeg.durationMinutes >= row.minimumMealMinutes) { hasQualifyingMeal = true; break; }
        }

        // Also treat gaps between consecutive CLOCK_IN/CLOCK_OUT pairs as a qualifying meal.
        // When no MEAL segments exist (e.g. autoDeductMeal:false with no MEAL_START punches),
        // the gap between two work sessions is the employee's actual clocked-out break.
        if (!hasQualifyingMeal) {
          const sortedOuts = dayPunches
            .filter(p => p.punchType === "CLOCK_OUT")
            .sort((a, b) => a.punchTime.getTime() - b.punchTime.getTime());
          for (const co of sortedOuts) {
            const gapStartMs = ruleSet.mealPremiumUseActualForWindow ? co.punchTime.getTime() : co.roundedTime.getTime();
            if (gapStartMs < windowStartMs || gapStartMs >= windowEndMs) continue;
            const nextCi = dayPunches
              .filter(p => p.punchType === "CLOCK_IN" && p.punchTime > co.punchTime)
              .sort((a, b) => a.punchTime.getTime() - b.punchTime.getTime())[0];
            if (!nextCi) continue;
            const gapEndMs = ruleSet.mealPremiumUseActualForWindow ? nextCi.punchTime.getTime() : nextCi.roundedTime.getTime();
            const gapMins = mealMinutes(gapStartMs, gapEndMs);
            if (gapMins >= row.minimumMealMinutes) { hasQualifyingMeal = true; break; }
          }
        }
      }

      if (hasQualifyingMeal) continue;

      // Premium is owed
      let premiumMins = row.payMinutes;
      if (ruleSet.mealPremiumLimitToPayMinutes) {
        const totalMealMins = mealSegs.reduce((s, m) => s + m.durationMinutes, 0);
        premiumMins = Math.min(premiumMins, totalWorkedMins - totalMealMins);
      }
      if (premiumMins <= 0) continue;

      // Each row gets a distinct startTime, offset by prior rows' payMinutes, so
      // the lines do not sit on top of each other. A waiver goes by the day and
      // the row (premiumRow), not by this time, which moves with the day's punches.
      const premStart = new Date(lastWorkSeg.endTime.getTime() + accumulatedPremiumMins * 60_000);
      // "Unless hours exceed" limits the waiver, as in NovaTime: California
      // lets a second meal be waived only on a day of 12 hours or less (the
      // first, 6 hours or less), so past that a waiver does not hold and the
      // premium is paid. It used to stop the premium itself past those hours,
      // and as the second meal is only owed past 12 hours, it was never paid.
      const waiverHolds = !(row.unlessHoursExceed && totalWorkedMins > row.unlessHoursExceedMinutes);
      if (!(waiverHolds && isWaived(dayKey, row.rowIndex, premStart))) {
        premiums.push({
          timesheetId,
          segmentType: "MEAL_PREMIUM",
          startTime: premStart,
          endTime: new Date(premStart.getTime() + premiumMins * 60_000),
          durationMinutes: premiumMins,
          segmentDate: lastWorkSeg.segmentDate,
          isPaid: true,
          payBucket: "REG",
          payCodeId: row.payCodeId,
          premiumRow: row.rowIndex,
          isSplit: false,
        });
      }

      accumulatedPremiumMins += premiumMins;
      premiumsThisDay++;
    }
  }

  return premiums;
}

/**
 * Recalculates a timecard from its punches, leave and rules: every line, the
 * overtime, holidays, leave deductions and exceptions, then the saved totals.
 *
 * <p>One database transaction holding a lock on the timecard
 * ({@link inTimecardTransaction}): it all happens or none of it does, and two
 * recalculations of one timecard take turns.
 */
export async function rebuildSegments(timesheetId: string, ruleSet: RuleSet): Promise<void> {
  await inTimecardTransaction(timesheetId, async () => {
    await rebuildSegmentsInTransaction(timesheetId, ruleSet);
    await writeSavedTotals(timesheetId);
  });
}

/**
 * The saved totals, written last from the finished lines with the rule every
 * screen counts by (lib/payroll/timecard-hours), so they can no longer fall
 * behind the lines: one row per pay code, unpaid leave under its own code.
 * Only the direct ADP send and the company data export still read them.
 */
async function writeSavedTotals(timesheetId: string): Promise<void> {
  const totals = (await hoursForTimesheets([timesheetId])).get(timesheetId);
  if (!totals) return;
  const minutes: Record<string, number> = { REG: 0, OT: 0, DT: 0 };
  for (const [bucket, m] of Object.entries(totals.byBucket)) minutes[bucket] = (minutes[bucket] ?? 0) + m;
  for (const [bucket, m] of Object.entries(totals.unpaidLeaveByBucket)) minutes[bucket] = (minutes[bucket] ?? 0) + m;
  await db.overtimeBucket.deleteMany({ where: { timesheetId } });
  await db.overtimeBucket.createMany({
    data: Object.entries(minutes).map(([bucket, m]) => ({
      timesheetId,
      bucket: bucket as PayBucket,
      // Exact seconds (leave is kept to the hundredth of an hour); the
      // database trigger sets the minutes column from them.
      totalSeconds: Math.round(m * 60),
      totalMinutes: Math.round(m),
    })),
  });
}

async function rebuildSegmentsInTransaction(
  timesheetId: string,
  ruleSet: RuleSet
): Promise<void> {
  // Fetch the employee's site timezone so segment dates use the correct calendar day.
  const timesheet = await db.timesheet.findUniqueOrThrow({
    where: { id: timesheetId },
    select: {
      employee: {
        select: {
          id: true,
          tenantId: true,
          isActive: true,
          payType: true,
          hireDate: true,
          adjustedHireDate: true,
          dateOfBirth: true,
          onLeave: true,
          onLeaveSince: true,
          timeZone: true,
          siteId: true,
          site: { select: { timezone: true } },
          shift: {
            select: {
              startTime: true,
              endTime: true,
              workDays: true,
              mealConfig: true,
              breakConfig: true,
            },
          },
          holidayRule: {
            select: {
              id: true,
              payCodeId: true,
              creditMethod: true,
              creditMinutes: true,
              maxCreditMinutes: true,
              payBucket: true,
              workingPremium: true,
              requireDayBefore: true,
              requireDayAfter: true,
              requireDayBeforeOrAfter: true,
              minPeriodMinutes: true,
              mustNotWorkOnHoliday: true,
              payNonWorkingHolidayOnly: true,
              requireDaysWorkedEnabled: true,
              requireDaysWorkedCount: true,
              requireDaysWorkedPeriod: true,
              requireDaysWorkedPeriodUnit: true,
              requireDaysWorkedMinDailyHours: true,
              requireScheduledHoursPct: true,
              requireScheduledHoursPctValue: true,
              bypassAfterEligibility: true,
              excludedWeekDays: true,
              countTowardOt: true,
              includeOnProbation: true,
              probationDays: true,
              tenureRequiredEnabled: true,
              tenureRequiredDays: true,
              tenureRequiredBasis: true,
              tenureRequiredUnit: true,
              prorateEnabled: true,
              prorateLookbackDays: true,
              prorateIncludeCurrentWeek: true,
              prorateAppliedRule: true,
              prorateThresholdHours: true,
              prorateMultiplier: true,
              prorateAverageDailyMaxHours: true,
              prorateExcludeOt: true,
              postWorkingHoursToAccrual: true,
              postWorkingHoursMax: true,
              postWorkingHoursExcessEnabled: true,
              postWorkingHoursExcessMin: true,
              accrualCode: true,
              birthdayIsHoliday: true,
              holidayOverridesEnabled: true,
              holidayOverrides: true,
            },
          },
        },
      },
      payPeriod: { select: { startDate: true, endDate: true, ruleSet: { select: { payFrequency: true } }, tenant: { select: { payFrequency: true } } } },
    },
  });
  const timezone = personTimeZone(timesheet.employee, "UTC");
  const tenantId = timesheet.employee.tenantId;
  const isSalary = timesheet.employee.payType === "SALARY";

  // The period as whole calendar days at the site (see pay-period-days): its
  // stored dates are read for their day only, so a Sunday morning belongs to
  // the period that starts that Sunday. `bounds` are moments, for punches and
  // segments; `dates` are date-only values, for the code that walks the days.
  const frequency = timesheet.payPeriod.ruleSet?.payFrequency ?? timesheet.payPeriod.tenant.payFrequency;
  const bounds = periodBoundsInZone(timesheet.payPeriod, frequency, timezone);
  const dates = periodDateBounds(timesheet.payPeriod, frequency);
  const lastDayDate = new Date(bounds.lastDay + "T00:00:00Z");

  // When this rule set became active mid-period (employee promotion/transfer),
  // autopay credits should only apply from that date forward; days before it
  // were punch-based and already have real segments.
  const midPeriodEntry = await db.employeeRuleSetHistory.findFirst({
    where: {
      employeeId: timesheet.employee.id,
      ruleSetId: ruleSet.id,
      effectiveDate: {
        gt: timesheet.payPeriod.startDate,
        lte: timesheet.payPeriod.endDate,
      },
    },
    orderBy: { effectiveDate: "desc" },
  });
  // And never before the day they started (hire date, or a rehire's adjusted
  // hire date): someone salaried hired mid-period was paid salary hours for
  // every weekday of the period before they started, since a new employee has
  // no rule set history entry to start from.
  const hiredFrom = new Date(`${startedOn(timesheet.employee)}T00:00:00.000Z`);
  const autoPayCreditsFrom = [midPeriodEntry?.effectiveDate, hiredFrom]
    .filter((d): d is Date => Boolean(d))
    .reduce<Date | undefined>((latest, d) => (!latest || d > latest ? d : latest), undefined);

  // In order, a clock out before a clock in at the same minute (punch-order).
  const punches = (await db.punch.findMany({
    where: { timesheetId, isApproved: true, correctedById: null },
    orderBy: { roundedTime: "asc" },
  })).sort(byRoundedTime);

  // If the first approved punch in this period has stateBefore !== OUT, the employee
  // clocked in during a previous period. Seed computeSegments with this period's
  // start so only hours earned here are credited, and never before the end of what
  // the previous timecard already credited for that shift: a timecard calculated
  // under the old 1 PM boundary paid the morning up to 1 PM, and must not be paid
  // again here.
  const firstPunch = punches[0];
  let carryIn: { openStart: Date; openState: ActiveState } | undefined;
  if (firstPunch && firstPunch.stateBefore !== "OUT") {
    let openStart = bounds.start;
    const credited = await db.workSegment.findFirst({
      where: {
        timesheet: { employeeId: timesheet.employee.id },
        timesheetId: { not: timesheetId },
        segmentType: "WORK",
        endTime: { gt: new Date(bounds.start.getTime() - 86_400_000), lte: firstPunch.roundedTime },
      },
      orderBy: { endTime: "desc" },
      select: { endTime: true },
    });
    if (credited && credited.endTime > openStart) openStart = credited.endTime;
    // And never before the clock in that opened the shift. Under the old 1 PM
    // boundary a Sunday morning clock in was filed on the previous timecard and
    // its clock out on this one; starting at midnight credited the hours from
    // midnight to the clock in, which nobody worked.
    const opened = await db.punch.findFirst({
      where: {
        employeeId: timesheet.employee.id,
        timesheetId: { not: timesheetId },
        punchType: "CLOCK_IN",
        isApproved: true,
        correctedById: null,
        roundedTime: { gt: new Date(bounds.start.getTime() - 86_400_000), lte: firstPunch.roundedTime },
      },
      orderBy: { roundedTime: "desc" },
      select: { roundedTime: true },
    });
    if (opened && opened.roundedTime > openStart) openStart = opened.roundedTime;
    carryIn = { openStart, openState: firstPunch.stateBefore as ActiveState };
  }

  // Hours entered with Add time count as entered: the meal rules below see
  // only the times worked, and the entered hours rejoin after them.
  const { entered: enteredSegments, worked: rawSegments } = setEnteredHoursApart(
    computeSegments(timesheetId, punches, timezone, bounds.start, carryIn),
    punches,
  );
  const workedPunches = punches.filter((p) => !p.hoursOnly);

  // Meals come from the shift alone: a shift with no meal set up, or no shift,
  // takes nothing off. The rule set's meal fields are no longer read; they
  // used to fill in for a shift without automatic deduction, and when no shift
  // was assigned at all.
  const shiftMeal = timesheet.employee.shift?.mealConfig as MealConfig | null | undefined;
  const meal = shiftMealOf(shiftMeal);
  const effectiveAutoDeductMeal = meal.autoDeduct;
  const effectiveMealCfg: EffectiveMealCfg = {
    mealBreakAfterMinutes: meal.afterMinutes,
    mealBreakMinutes: meal.minutes,
    minMealMinutes: shiftMeal?.minMealMinutes ?? 0,
    maxMealMinutes: shiftMeal?.maxMealMinutes ?? Infinity,
    disableMinDeduction: shiftMeal?.disableMinDeduction ?? false,
  };

  // Validate real MEAL punch gaps against shift rules (only meaningful when a shift
  // with configured bounds is assigned). Runs before auto-deduct so invalid gaps
  // become WORK and still trigger the synthetic deduction on that day.
  let segments = shiftMeal ? applyMealPunchValidation(rawSegments, effectiveMealCfg) : rawSegments;

  if (effectiveAutoDeductMeal) {
    const waivers = await db.mealWaiver.findMany({ where: { timesheetId } });
    const waivedDates = new Set(
      waivers.map((w) => format(w.segmentDate, "yyyy-MM-dd"))
    );
    segments = applyAutoMealDeduction(segments, effectiveMealCfg, waivedDates);
  }

  // Pair rounding runs after meal deduction so the rounded total already excludes unpaid breaks
  if (ruleSet.pairRoundingEnabled) {
    segments = applyPairRounding(segments, ruleSet);
  }

  // Meal break premiums: detect days where no qualifying meal was taken and credit
  // the configured penalty pay code. Runs after all deduction logic is settled.
  if (ruleSet.mealBreakPremiumEnabled) {
    const premiumWaivers = await db.mealPremiumWaiver.findMany({
      where: { timesheetId },
      select: { id: true, segmentDate: true, rowIndex: true, segmentStart: true },
    });
    const learned = new Map<string, number>();
    const premiumSegs = computeMealPremiums(timesheetId, segments, workedPunches, ruleSet, timezone, premiumWaivedTest(premiumWaivers, learned));
    // Waivers saved before rows were recorded, matched by their start time this
    // once: keep their row, so a later change to the day cannot undo them.
    for (const [id, rowIndex] of learned) {
      await db.mealPremiumWaiver.update({ where: { id }, data: { rowIndex } });
    }
    segments = [...segments, ...premiumSegs];
  }
  segments = [...segments, ...enteredSegments];

  // Apply pay code to all punch-derived WORK segments.
  // When the rule set has autopay enabled, use autoPayPayCodeId (falling back to
  // defaultPayCodeId) so punch days and autopay-credit days carry the same pay code.
  // Without autopay, use defaultPayCodeId.
  const workPayCodeId = ruleSet.autoPayEnabled
    ? (ruleSet.autoPayPayCodeId ?? ruleSet.defaultPayCodeId)
    : ruleSet.defaultPayCodeId;

  if (workPayCodeId) {
    segments = segments.map((seg) =>
      seg.segmentType === "WORK" ? { ...seg, payCodeId: workPayCodeId } : seg
    );
  }

  // Dates that will have fresh WORK segments after this rebuild.
  const newSegmentDates = new Set(
    segments
      .filter((s) => s.segmentType === "WORK")
      .map((s) => format(s.segmentDate, "yyyy-MM-dd"))
  );

  // For missed-punch days (no new WORK segment), capture the pay code that was on
  // the existing WORK segment so we can re-create it as a 0-duration LEAVE marker.
  // Skip dates that already have a LEAVE marker — they're either manually set or
  // already preserved from a prior rebuild.
  const [existingWorkWithPayCode, existingLeaveMarkers] = await Promise.all([
    db.workSegment.findMany({
      where: { timesheetId, segmentType: "WORK", payCodeId: { not: null } },
      select: { segmentDate: true, payCodeId: true, startTime: true, leaveRequestId: true },
    }),
    db.workSegment.findMany({
      where: { timesheetId, segmentType: "LEAVE", durationMinutes: 0 },
      select: { segmentDate: true, id: true, payCodeId: true },
    }),
  ]);
  const existingLeaveDates = new Set(existingLeaveMarkers.map((s) => format(s.segmentDate, "yyyy-MM-dd")));
  // Only a day somebody clocked in on is a missed-punch day. Autopay and salary
  // hours are added later in the rebuild, so their days have no new WORK
  // segment at this point either; treated as missed punches, every salaried
  // day got a marker copying whatever code its hours had that night, and kept
  // it after the hours' code changed (Regular Hours shown on Salary days).
  const clockInDays = new Set(
    punches
      .filter((p) => p.punchType === "CLOCK_IN")
      .map((p) => dateFormat("en-CA", { timeZone: timezone }).format(p.roundedTime)),
  );
  const payCodeMarkers = existingWorkWithPayCode
    .filter((s) => {
      const key = format(s.segmentDate, "yyyy-MM-dd");
      return clockInDays.has(key) && !newSegmentDates.has(key) && !existingLeaveDates.has(key);
    })
    .reduce<Map<string, string>>((acc, s) => {
      const key = format(s.segmentDate, "yyyy-MM-dd");
      if (!acc.has(key)) acc.set(key, s.payCodeId!);
      return acc;
    }, new Map());

  const chosenCodes = chooseDayCodes(
    existingWorkWithPayCode,
    existingLeaveMarkers,
    clockInDays,
    [ruleSet.defaultPayCodeId, ruleSet.autoPayPayCodeId, ruleSet.autoPayOverflowPayCodeId],
  );

  // For brand-new missed-punch days (first miss — no prior WORK segment and no LEAVE
  // marker), seed a LEAVE marker from the CLOCK_IN punch's pay code, or fall back to
  // the tenant's code-0 so the day shows Regular Hours rather than Absent.
  const todayLocalStr = dateFormat("en-CA", { timeZone: timezone }).format(new Date());
  const needsDefault = punches.some((p) => {
    if (p.punchType !== "CLOCK_IN") return false;
    const d = dateFormat("en-CA", { timeZone: timezone }).format(p.roundedTime);
    return d < todayLocalStr && !newSegmentDates.has(d) && !existingLeaveDates.has(d) && !payCodeMarkers.has(d);
  });
  if (needsDefault && tenantId) {
    const defaultPayCode = await db.payCode.findUnique({
      where: { tenantId_code: { tenantId, code: 0 } },
      select: { id: true, isActive: true },
    });
    if (defaultPayCode?.isActive) {
      for (const punch of punches) {
        if (punch.punchType !== "CLOCK_IN") continue;
        const d = dateFormat("en-CA", { timeZone: timezone }).format(punch.roundedTime);
        if (d >= todayLocalStr || newSegmentDates.has(d) || existingLeaveDates.has(d) || payCodeMarkers.has(d)) continue;
        payCodeMarkers.set(d, punch.payCodeId ?? defaultPayCode.id);
      }
    }
  }

  // Rebuild segments in a transaction. LEAVE markers are intentionally excluded from
  // the deleteMany so manually-set absent-day pay codes survive. The exception: stale
  // 0-duration markers for days that now have a real work segment are cleaned up so
  // the WORK segment takes precedence in the timecard view.
  await db.$transaction([
    db.workSegment.deleteMany({
      where: { timesheetId, segmentType: { in: ["WORK", "MEAL", "BREAK", "HOLIDAY", "MEAL_PREMIUM"] } },
    }),
    ...(newSegmentDates.size > 0
      ? [
          db.workSegment.deleteMany({
            where: {
              timesheetId,
              segmentType: "LEAVE",
              durationMinutes: 0,
              segmentDate: { in: Array.from(newSegmentDates).map((s) => new Date(s + "T00:00:00.000Z")) },
            },
          }),
        ]
      : []),
    ...(segments.length > 0 ? [db.workSegment.createMany({ data: segments })] : []),
  ]);

  // Persist pay codes for missed-punch days as 0-duration LEAVE markers so they
  // survive future rebuilds (deleteMany never touches LEAVE segments).
  // Delete before insert to prevent duplicates from concurrent recalculation calls.
  if (payCodeMarkers.size > 0) {
    const markerDates = Array.from(payCodeMarkers.keys()).map((s) => new Date(s + "T00:00:00.000Z"));
    await db.workSegment.deleteMany({
      where: { timesheetId, segmentType: "LEAVE", durationMinutes: 0, segmentDate: { in: markerDates } },
    });
    await db.workSegment.createMany({
      data: Array.from(payCodeMarkers.entries()).map(([dateStr, payCodeId]) => {
        const date = new Date(dateStr + "T00:00:00.000Z");
        return {
          timesheetId,
          segmentType: "LEAVE" as const,
          startTime: date,
          endTime: date,
          durationMinutes: 0,
          segmentDate: date,
          isPaid: false,
          payBucket: "REG" as const,
          payCodeId,
        };
      }),
    });
  }

  // Backfill any existing LEAVE markers that have no payCodeId (created before this
  // logic existed) so they show Regular Hours rather than "Absent" in the timecard.
  if (tenantId) {
    const nullCodeMarkers = existingLeaveMarkers.filter((s) => {
      const key = format(s.segmentDate, "yyyy-MM-dd");
      return s.payCodeId === null && !newSegmentDates.has(key);
    });
    if (nullCodeMarkers.length > 0) {
      const regularCode = await db.payCode.findUnique({
        where: { tenantId_code: { tenantId, code: 0 } },
        select: { id: true, isActive: true },
      });
      if (regularCode?.isActive) {
        await db.workSegment.updateMany({
          where: { id: { in: nullCodeMarkers.map((s) => s.id) } },
          data: { payCodeId: regularCode.id },
        });
      }
    }
  }

  // A day code the day's leave now carries is used up (leave-segment-builder).
  // Leave added before that was done there still has its code line, so the
  // recalculation clears it too.
  await dropSupersededDayCodes(timesheetId);

  // Guaranteed hours / auto-pay: fill in configured daily credits for uncovered days.
  // When autoPayEnabled, uses the rule set's configurable settings.
  // Otherwise falls back to legacy 8 h/day behavior for salary employees.
  // Never after their last day: someone terminated mid-period was paid salary
  // hours to the end of it.
  const lastDay = endedOn(timesheet.employee);
  const afterLastDay = lastDay ? new Date(Date.parse(lastDay + "T00:00:00Z") + 86_400_000) : null;
  const creditsEnd = afterLastDay && afterLastDay < dates.endExclusive ? afterLastDay : dates.endExclusive;
  let salaryAutoPaidDays = new Set<string>();
  if (creditsEnd <= dates.start) {
    // Gone before the period began: no salary hours at all.
  } else if (ruleSet.autoPayEnabled && isSalary) {
    salaryAutoPaidDays = await applyAutoPayCredits(
      timesheetId,
      dates.start,
      creditsEnd,
      ruleSet,
      timesheet.employee.shift ?? null,
      autoPayCreditsFrom,
      chosenCodes,
    );
  } else if (isSalary) {
    salaryAutoPaidDays = await ensureSalarySegments(
      timesheetId,
      dates.start,
      creditsEnd,
      ruleSet.defaultPayCodeId,
      autoPayCreditsFrom,
      chosenCodes,
    );
  }

  // Sync MISSING_PUNCH exceptions for past days where the shift was left open,
  // before overtime: the OT engine leaves days with an open missed punch out of
  // overtime, so it must see the ones this recalculation closes. Run after it,
  // a clock out added by hand left the day out of overtime until the next
  // recalculation (Ashley Baez, week of 10/5: no overtime for 49 hours).
  await syncMissingPunchExceptions(
    timesheetId,
    timezone,
    bounds.firstDay,
    bounds.lastDay,
    punches
  );

  // OT engine reads the fresh segments and writes REG/OT/DT buckets.
  await applyOvertime(timesheetId, ruleSet, timesheet.employee.shift ?? null, timezone);

  // Holiday credits: delete any stale HOLIDAY bucket, then recompute from rule.
  await db.overtimeBucket.deleteMany({ where: { timesheetId, bucket: "HOLIDAY" } });
  if (timesheet.employee.holidayRule && tenantId) {
    const _hr = timesheet.employee.holidayRule;
    // First and last day, both inclusive, as the holiday code reads them.
    const holidayPaidDays = await syncHolidayCredits(
      timesheetId,
      timezone,
      dates.start,
      lastDayDate,
      punches,
      {
        ..._hr,
        requireDaysWorkedMinDailyHours: Number(_hr.requireDaysWorkedMinDailyHours),
        prorateThresholdHours:    Number(_hr.prorateThresholdHours),
        prorateMultiplier:        Number(_hr.prorateMultiplier),
        prorateAverageDailyMaxHours: Number(_hr.prorateAverageDailyMaxHours),
        postWorkingHoursMax:      Number(_hr.postWorkingHoursMax),
        postWorkingHoursExcessMin: Number(_hr.postWorkingHoursExcessMin),
      },
      tenantId,
      timesheet.employee.shift ?? null,
      {
        id:              timesheet.employee.id,
        hireDate:        timesheet.employee.hireDate,
        adjustedHireDate: timesheet.employee.adjustedHireDate,
        dateOfBirth:     timesheet.employee.dateOfBirth,
        onLeave:         timesheet.employee.onLeave,
        onLeaveSince:    timesheet.employee.onLeaveSince,
      },
      ruleSet.weekStartDay,
      salaryAutoPaidDays,
    );
    // A paid holiday takes the place of the day's salary hours: the day was
    // paid twice, 8 regular and 8 holiday hours (every salaried person on
    // Labor Day, 9/7). Those hours are gone once the holiday is credited, so
    // overtime is worked out again without them; it counts work lines only, so
    // the holiday hours change nothing there.
    const replaced = [...holidayPaidDays].filter((day) => salaryAutoPaidDays.has(day));
    if (replaced.length > 0) {
      await db.workSegment.deleteMany({
        where: {
          timesheetId,
          segmentType: "WORK",
          leaveRequestId: null,
          segmentDate: { in: replaced.map((day) => new Date(day + "T00:00:00.000Z")) },
        },
      });
      await applyOvertime(timesheetId, ruleSet, timesheet.employee.shift ?? null, timezone);
    }
    if (timesheet.employee.holidayRule.countTowardOt) {
      await applyHolidayOtAdjustment(timesheetId, ruleSet);
    }
  }

  // Auto-assign the tenant's code-0 (Regular Hours) PayCode to REG WORK segments
  // that don't already have a pay code set.
  if (tenantId) {
    const regularPayCode = await db.payCode.findUnique({
      where: { tenantId_code: { tenantId, code: 0 } },
      select: { id: true, isActive: true },
    });
    if (regularPayCode?.isActive) {
      await db.workSegment.updateMany({
        where: {
          timesheetId,
          segmentType: "WORK",
          payCodeId: null,
        },
        data: { payCodeId: regularPayCode.id },
      });
    }
  }

  // Re-apply pay codes stored on CLOCK_IN punches and reconcile any leave deductions.
  // Runs after the code-0 auto-assign so leave-type pay codes correctly override it.
  if (tenantId && timesheet.employee.id) {
    await reconcileLeaveDeductions(timesheetId, timesheet.employee.id, tenantId);
    if (isSalary) await relinkCreditLeave(timesheetId, timesheet.employee.id, tenantId);
  }

  // Sync ABSENT exceptions for past days in the pay period with no activity.
  // An inactive employee raises no new absences: a record may keep no
  // termination date, so every scheduled day after they left would read as
  // absent. Open ones still auto-resolve when a day gets activity. Days
  // before they started (hire date, or a rehire's adjusted hire date) are not
  // absences either: someone hired mid-period was flagged absent for every
  // scheduled day before they started. Nor are days after their last day
  // (endedOn), and ones raised for them before it was set are closed.
  const hireDay = startedOn(timesheet.employee);
  if (afterLastDay) {
    await db.exception.updateMany({
      where: { timesheetId, exceptionType: "ABSENT", resolvedAt: null, occurredAt: { gte: afterLastDay } },
      data: { resolvedAt: new Date(), resolution: "Auto-resolved: after their last day" },
    });
  }
  await syncAbsentExceptions(
    timesheetId,
    timezone,
    hireDay > bounds.firstDay ? hireDay : bounds.firstDay,
    lastDay && lastDay < bounds.lastDay ? lastDay : bounds.lastDay,
    punches,
    timesheet.employee.shift?.workDays,
    timesheet.employee.isActive,
    tenantId ? await siteHolidayDays(tenantId, timesheet.employee.siteId, bounds.firstDay, bounds.lastDay) : new Set(),
  );

  // Working time checks, for a rule set that follows one country's law (EU
  // companies). OFF, which every rule set is unless a country is picked, is
  // never passed in, so nothing here runs for it.
  const workingTime = rulesFor(ruleSet.workingTimeChecks);
  if (workingTime) {
    await syncWorkingTimeExceptions(timesheetId, timesheet.employee.id, workingTime, timezone);
  }
}

/**
 * The company holidays a building keeps between two calendar days, both
 * inclusive ("yyyy-MM-dd"), on the day observed. A building keeps a holiday
 * when it is on the holiday rule of anyone working there: the rule decides
 * who is paid for the day, not whether the building is open. People with no
 * holiday pay ("No Holiday", agency staff) were flagged absent for
 * Thanksgiving, 11/26, at a building nobody was expected at (ticket 84140).
 * Holidays assigned to no rule are left out, so another country's holiday in
 * the same company never closes a building here.
 */
export async function siteHolidayDays(tenantId: string, siteId: string, firstDay: string, lastDay: string): Promise<Set<string>> {
  const first = new Date(`${firstDay}T00:00:00.000Z`);
  const last = new Date(`${lastDay}T00:00:00.000Z`);
  const holidays = await db.holiday.findMany({
    where: {
      tenantId,
      isActive: true,
      OR: [{ date: { gte: first, lte: last } }, { observedDate: { gte: first, lte: last } }],
      holidayRules: { some: { holidayRule: { employees: { some: { siteId, isActive: true } } } } },
    },
    select: { date: true, observedDate: true },
  });
  const days = new Set<string>();
  for (const h of holidays) {
    // Stored at UTC midnight: the UTC day, whatever the server's time zone.
    const ds = (h.observedDate ?? h.date).toISOString().slice(0, 10);
    if (ds >= firstDay && ds <= lastDay) days.add(ds);
  }
  return days;
}

/**
 * Creates ABSENT exceptions for past days in the pay period that have no punch
 * or leave activity, and auto-resolves open ABSENT exceptions for days that now
 * have activity, or that are one of the building's holidays.
 *
 * <p>A day somebody resolved by hand is never raised again. Only the open
 * ones used to be checked, so every recalculation (each punch, and the 6 AM
 * job) raised a resolved absence back: one supervisor resolved the same day
 * three times, another one seven (ticket 84140). An absence changes no hours,
 * so the person's note is the answer for that day. One auto-resolved because
 * the day got activity is still raised again if that activity goes.
 * Exported for its test.
 */
export async function syncAbsentExceptions(
  timesheetId: string,
  timezone: string,
  // The period's first and last calendar day, both inclusive ("yyyy-MM-dd").
  periodStartStr: string,
  periodEndStr: string,
  punches: Punch[],
  shiftWorkDays?: number[],
  raiseNew = true,
  // The building's holidays ("yyyy-MM-dd"), from siteHolidayDays.
  holidays: Set<string> = new Set(),
): Promise<void> {
  // Today in the site timezone.
  const todayStr = dateFormat("en-CA", { timeZone: timezone }).format(new Date());

  // Build set of days that have at least one approved punch (local timezone).
  const punchedDays = new Set(
    punches.map((p) =>
      dateFormat("en-CA", { timeZone: timezone }).format(p.roundedTime)
    )
  );

  // Build set of days that have a LEAVE segment (stored as UTC midnight date).
  const leaveSegs = await db.workSegment.findMany({
    where: { timesheetId, segmentType: "LEAVE" },
    select: { segmentDate: true },
  });
  const leaveDays = new Set(leaveSegs.map((s) => format(s.segmentDate, "yyyy-MM-dd")));

  // Build set of days that have a WORK or HOLIDAY segment (covers salary auto-credits and holiday credits).
  const workSegs = await db.workSegment.findMany({
    where: { timesheetId, segmentType: { in: ["WORK", "HOLIDAY"] } },
    select: { segmentDate: true },
  });
  const workDays = new Set(workSegs.map((s) => format(s.segmentDate, "yyyy-MM-dd")));

  // Collect all past calendar days in the pay period that have no activity.
  const absentDays = new Set<string>();
  let dateStr = periodStartStr;
  while (dateStr < todayStr && dateStr <= periodEndStr) {
    const dow = new Date(dateStr + "T12:00:00.000Z").getUTCDay();
    const isScheduledDay = !shiftWorkDays || shiftWorkDays.includes(dow);
    if (isScheduledDay && !holidays.has(dateStr) && !punchedDays.has(dateStr) && !leaveDays.has(dateStr) && !workDays.has(dateStr)) {
      absentDays.add(dateStr);
    }
    const d = new Date(dateStr + "T00:00:00.000Z");
    d.setUTCDate(d.getUTCDate() + 1);
    dateStr = d.toISOString().slice(0, 10);
  }

  // The open ABSENT exceptions for this timesheet, and the ones a person
  // resolved, whose days are answered.
  const existing = await db.exception.findMany({
    where: { timesheetId, exceptionType: "ABSENT", OR: [{ resolvedAt: null }, { resolvedById: { not: null } }] },
    select: { id: true, occurredAt: true, resolvedAt: true },
  });
  const openByDate = new Map<string, string>(
    existing.filter((e) => !e.resolvedAt).map((e) => [format(e.occurredAt, "yyyy-MM-dd"), e.id])
  );
  const answeredDays = new Set(existing.filter((e) => e.resolvedAt).map((e) => format(e.occurredAt, "yyyy-MM-dd")));

  // Create an exception for each absent day that has no open or answered exception yet.
  for (const ds of absentDays) {
    if (raiseNew && !openByDate.has(ds) && !answeredDays.has(ds)) {
      // Use noon UTC so the date displays correctly in any timezone (UTC midnight
      // would appear as the previous evening in negative-offset timezones like EDT).
      const occurredAt = new Date(ds + "T12:00:00.000Z");
      await db.exception.create({
        data: {
          timesheetId,
          exceptionType: "ABSENT",
          description: `No activity recorded on ${dateFormat("en-US", {
            month: "long",
            day: "numeric",
            year: "numeric",
            timeZone: timezone,
          }).format(occurredAt)}`,
          occurredAt,
        },
      });
    }
  }

  // Auto-resolve open ABSENT exceptions for days that now have activity, that
  // are a holiday at the building, or that a person already resolved (a copy
  // raised again before resolutions stuck).
  for (const [ds, exId] of openByDate) {
    const resolution = !absentDays.has(ds)
      ? holidays.has(ds) ? "Auto-resolved: company holiday" : "Auto-resolved: activity recorded for this day"
      : answeredDays.has(ds) ? "Auto-resolved: this day was already resolved" : null;
    if (resolution) {
      await db.exception.update({
        where: { id: exId },
        data: { resolvedAt: new Date(), resolution },
      });
    }
  }
}

/**
 * Whether an automatic clock out already closes the shift left open at
 * `lastPunch`: one after it and before the next punch, whatever its time. The
 * nightly auto clock out may place it at the end of a shift that runs past
 * midnight rather than at the end of the day.
 */
export function closesShift(lastPunch: Date, nextPunch: Date | null, autoClosings: Date[]): boolean {
  return autoClosings.some((t) => t > lastPunch && (!nextPunch || t < nextPunch));
}

/**
 * Creates MISSING_PUNCH exceptions for past days where the shift was left open
 * (employee punched in but never punched out by end of day), and auto-resolves
 * open MISSING_PUNCH exceptions for days where the shift is now complete.
 *
 * A midnight-spanning shift is NOT flagged: if there are subsequent punches after
 * end-of-day, it means the shift legitimately continued into the next day.
 */
async function syncMissingPunchExceptions(
  timesheetId: string,
  timezone: string,
  // The period's first and last calendar day, both inclusive ("yyyy-MM-dd").
  periodStartStr: string,
  periodEndStr: string,
  punches: Punch[]
): Promise<void> {
  // No early return when the timecard has no punches left: removing a day's
  // last clock in must still clear its missed punch, or the day stays out of
  // the totals (Erika Vera de Romero, 10/15: hours entered by hand, then
  // removed, then the day coded Unpaid time off).
  const todayStr = dateFormat("en-CA", { timeZone: timezone }).format(new Date());
  const localDateOf = (d: Date) =>
    dateFormat("en-CA", { timeZone: timezone }).format(d);

  // Group punches by local date, sorted ascending within each day.
  const punchesByDay = new Map<string, Punch[]>();
  for (const p of punches) {
    const ds = localDateOf(p.roundedTime);
    const list = punchesByDay.get(ds) ?? [];
    list.push(p);
    punchesByDay.set(ds, list);
  }
  for (const list of punchesByDay.values()) {
    list.sort(byRoundedTime);
  }

  // Find past days with an incomplete punch sequence.
  // missingPunchDays maps date string → description of what's missing.
  const missingPunchDays = new Map<string, string>();
  let dateStr = periodStartStr;
  while (dateStr < todayStr && dateStr <= periodEndStr) {
    const dayPunches = punchesByDay.get(dateStr);
    if (dayPunches && dayPunches.length > 0) {
      const firstPunch = dayPunches[0];
      const lastPunch = dayPunches[dayPunches.length - 1];
      const missingIn = firstPunch.stateBefore !== "OUT";
      const missingOut = lastPunch.stateAfter !== "OUT";
      if (missingIn || missingOut) {
        const what =
          missingIn && missingOut ? "a punch-in and punch-out" :
          missingIn ? "a punch-in" : "a punch-out";
        missingPunchDays.set(dateStr, what);
      }
    }
    const d = new Date(dateStr + "T00:00:00.000Z");
    d.setUTCDate(d.getUTCDate() + 1);
    dateStr = d.toISOString().slice(0, 10);
  }

  // Fetch existing open auto-generated MISSING_PUNCH exceptions (occurredAt at UTC midnight).
  // Manual ones (from punch.actions.ts) use the actual punch time, so format() will match
  // the same date string and correctly de-duplicate.
  const openExceptions = await db.exception.findMany({
    where: { timesheetId, exceptionType: "MISSING_PUNCH", resolvedAt: null },
    select: { id: true, occurredAt: true },
  });
  const openByDate = new Map<string, string>(
    openExceptions.map((e) => [format(e.occurredAt, "yyyy-MM-dd"), e.id])
  );

  // Create exceptions for missing-punch days with no open exception yet.
  for (const [ds, what] of missingPunchDays) {
    if (!openByDate.has(ds)) {
      // Use noon UTC so the date displays correctly in any timezone (UTC midnight
      // would appear as the previous evening in negative-offset timezones like EDT).
      const occurredAt = new Date(ds + "T12:00:00.000Z");
      await db.exception.create({
        data: {
          timesheetId,
          exceptionType: "MISSING_PUNCH",
          description: `Shift on ${dateFormat("en-US", {
            month: "long",
            day: "numeric",
            year: "numeric",
            timeZone: timezone,
          }).format(occurredAt)} is missing ${what}`,
          occurredAt,
        },
      });
    }
  }

  // For days with a missing punch-out the employee's punch state is left as non-OUT,
  // which causes their next kiosk scan to be mis-detected as CLOCK_OUT instead of CLOCK_IN.
  // Create a SYSTEM unapproved CLOCK_OUT to reset their state to OUT so the next morning
  // scan is correctly identified as CLOCK_IN. The unapproved flag ensures it is excluded
  // from segment and hours calculations until payroll fills in the real time.
  //
  // At 23:59:59 of the employee's own day, the time the nightly auto clock out
  // (cron/auto-clock-out) uses, and not when either of them already closes the
  // shift. Only approved punches are read here, so the auto clock out's
  // unapproved one never made the day look closed, and this one went in at
  // 23:59:59 Eastern beside it: 6002 California had two on every forgotten
  // clock out, 8:59:59 PM and 11:59:59 PM (27 open timecards on 11/03).
  const employeeId = punches[0]?.employeeId;
  const openDays = [...missingPunchDays.keys()].filter((ds) => {
    const day = punchesByDay.get(ds)!;
    return day[day.length - 1].stateAfter !== "OUT";
  });
  if (employeeId && openDays.length > 0) {
    const byTime = [...punches].sort((a, b) => a.punchTime.getTime() - b.punchTime.getTime());
    const firstOpen = openDays.map((ds) => punchesByDay.get(ds)!.at(-1)!.punchTime).sort((a, b) => a.getTime() - b.getTime())[0];
    const autoClosings = (
      await db.punch.findMany({
        where: {
          employeeId,
          source: "SYSTEM",
          punchType: "CLOCK_OUT",
          isApproved: false,
          isRejected: false,
          correctedById: null,
          punchTime: { gt: firstOpen },
        },
        select: { punchTime: true },
      })
    ).map((p) => p.punchTime);

    for (const ds of openDays) {
      const dayPunches = punchesByDay.get(ds)!;
      const lastPunch = dayPunches[dayPunches.length - 1];
      const next = byTime.find((p) => p.punchTime > lastPunch.punchTime)?.punchTime ?? null;
      if (closesShift(lastPunch.punchTime, next, autoClosings)) continue;

      const eodTime = endOfDayInTz(ds, timezone);
      await db.punch.create({
        data: {
          employeeId,
          timesheetId,
          punchType: "CLOCK_OUT",
          punchTime: eodTime,
          roundedTime: eodTime,
          source: "SYSTEM",
          stateBefore: lastPunch.stateAfter,
          stateAfter: "OUT",
          isApproved: false,
          note: "Added automatically. No clock out was recorded, so payroll needs to confirm the clock out time.",
        },
      });
    }
  }

  // A placeholder clock out on a past day that no longer misses a punch has
  // nothing to close: its clock in was removed, or the clock out came in
  // after it. A clock in and out saved as two requests left one behind
  // whenever the clock in's recalculation ran first (Stephanie Resendiz,
  // 10/19). Left in place, it waits in Punch History for payroll to confirm.
  // Placed at the employee's own end of day now, and at Eastern's before
  // 11/04: both are cleared.
  const placeholderDays: Date[] = [];
  for (let ds = periodStartStr; ds < todayStr && ds <= periodEndStr; ) {
    if (!missingPunchDays.has(ds)) placeholderDays.push(endOfDayInTz(ds, timezone), endOfDayInTz(ds, "America/New_York"));
    const d = new Date(ds + "T00:00:00.000Z");
    d.setUTCDate(d.getUTCDate() + 1);
    ds = d.toISOString().slice(0, 10);
  }
  if (placeholderDays.length > 0) {
    await db.punch.deleteMany({
      where: {
        timesheetId,
        source: "SYSTEM",
        punchType: "CLOCK_OUT",
        isApproved: false,
        isRejected: false,
        roundedTime: { in: placeholderDays },
        correctedBy: null,
        scanEvent: null,
        sourcedLeaveRequest: null,
      },
    });
  }

  // Auto-resolve open MISSING_PUNCH exceptions for days where the shift is now complete.
  for (const [ds, exId] of openByDate) {
    if (!missingPunchDays.has(ds)) {
      await db.exception.update({
        where: { id: exId },
        data: {
          resolvedAt: new Date(),
          resolution: "Auto-resolved: punch sequence completed for this day",
        },
      });
    }
  }
}

/**
 * Inserts HOLIDAY-type WorkSegments for each qualifying holiday in the pay period:
 *  - A credit segment (FIXED / ACTUAL_WORKED / SCHEDULED_HOURS hours at the rule's payBucket)
 *  - A premium segment for any hours actually worked on the holiday (workingPremium - 100)/100 × worked
 *
 * Called after applyOvertime() so HOLIDAY segments are not touched by the OT engine,
 * and after the HOLIDAY OvertimeBucket has been cleared by the caller. Returns
 * the holidays it credited with hours. Exported for its test.
 */
export async function syncHolidayCredits(
  timesheetId: string,
  timezone: string,
  payPeriodStart: Date,
  payPeriodEnd: Date,
  punches: Punch[],
  rule: {
    id: string;
    payCodeId: string | null;
    creditMethod: HolidayCreditMethod;
    creditMinutes: number;
    maxCreditMinutes: number;
    payBucket: PayBucket;
    workingPremium: number;
    requireDayBefore: boolean;
    requireDayAfter: boolean;
    requireDayBeforeOrAfter: boolean;
    minPeriodMinutes: number;
    mustNotWorkOnHoliday: boolean;
    payNonWorkingHolidayOnly: boolean;
    requireDaysWorkedEnabled: boolean;
    requireDaysWorkedCount: number;
    requireDaysWorkedPeriod: number;
    requireDaysWorkedPeriodUnit: string;
    requireDaysWorkedMinDailyHours: number;
    requireScheduledHoursPct: boolean;
    requireScheduledHoursPctValue: number;
    bypassAfterEligibility: boolean;
    excludedWeekDays: number[];
    countTowardOt: boolean;
    includeOnProbation: boolean;
    probationDays: number;
    tenureRequiredEnabled: boolean;
    tenureRequiredDays: number;
    tenureRequiredBasis: string;
    tenureRequiredUnit: string;
    prorateEnabled: boolean;
    prorateLookbackDays: number;
    prorateIncludeCurrentWeek: boolean;
    prorateAppliedRule: string;
    prorateThresholdHours: number;
    prorateMultiplier: number;
    prorateAverageDailyMaxHours: number;
    prorateExcludeOt: boolean;
    postWorkingHoursToAccrual: boolean;
    postWorkingHoursMax: number;
    postWorkingHoursExcessEnabled: boolean;
    postWorkingHoursExcessMin: number;
    accrualCode: string | null;
    birthdayIsHoliday: boolean;
    holidayOverridesEnabled: boolean;
    holidayOverrides: unknown;
  },
  tenantId: string,
  shift: { startTime: string; endTime: string; workDays: number[] } | null,
  employee: {
    id: string;
    hireDate: Date;
    adjustedHireDate: Date | null;
    dateOfBirth: Date | null;
    onLeave: boolean;
    onLeaveSince: Date | null;
  },
  weekStartDay: number,
  // Days given salary hours automatically: hours nobody clocked, so not work
  // on the holiday.
  salaryAutoPaidDays: Set<string> = new Set(),
): Promise<Set<string>> {
  // The holidays credited with hours ("yyyy-MM-dd"), returned to the caller.
  const paidDays = new Set<string>();

  // If the rule has specific holidays assigned, only credit those.
  // Otherwise fall back to all active tenant holidays (backward-compatible for unconfigured rules).
  const assignedCount = await db.holidayRuleHoliday.count({ where: { holidayRuleId: rule.id } });

  const holidays = await db.holiday.findMany({
    where: {
      tenantId,
      isActive: true,
      ...(assignedCount > 0 ? { holidayRules: { some: { holidayRuleId: rule.id } } } : {}),
      OR: [
        { date:         { gte: payPeriodStart, lte: payPeriodEnd } },
        { observedDate: { gte: payPeriodStart, lte: payPeriodEnd } },
      ],
    },
    select: { date: true, observedDate: true, bypassAfterEligibility: true },
  });

  const periodStartStr = format(payPeriodStart, "yyyy-MM-dd");
  const periodEndStr   = format(payPeriodEnd,   "yyyy-MM-dd");
  const todayStr = dateFormat("en-CA", { timeZone: timezone }).format(new Date());
  const localDateOf = (d: Date) =>
    dateFormat("en-CA", { timeZone: timezone }).format(d);

  // Effective holiday dates — use observedDate when set; track per-holiday bypass flag
  const holidayBypassAfter = new Map<string, boolean>();
  for (const h of holidays) {
    const ds = format(h.observedDate ?? h.date, "yyyy-MM-dd");
    holidayBypassAfter.set(ds, h.bypassAfterEligibility);
  }

  // Birthday holiday — employee's birthday treated as a floating holiday under this rule
  if (rule.birthdayIsHoliday && employee.dateOfBirth) {
    const dob = employee.dateOfBirth;
    const dobMonth = dob.getUTCMonth();
    const dobDay   = dob.getUTCDate();
    const d = new Date(payPeriodStart);
    while (d <= payPeriodEnd) {
      if (d.getUTCMonth() === dobMonth && d.getUTCDate() === dobDay) {
        const ds = d.toISOString().slice(0, 10);
        if (!holidayBypassAfter.has(ds)) holidayBypassAfter.set(ds, false);
      }
      d.setUTCDate(d.getUTCDate() + 1);
    }
  }

  if (holidayBypassAfter.size === 0) return paidDays;
  const holidayDates = new Set(holidayBypassAfter.keys());

  // Hours under an unpaid code (FMLA, Unpaid Time Off) are time off, not a day
  // worked: FMLA hours added for 11/25 and 11/27 paid Jorge Gonzales Suarez
  // Thanksgiving while he was out (12/07).
  const offCodes = await timeOffCodes(tenantId);

  // Paid WORK segments — include payBucket to separate REG from OT for prorate
  const workSegs = await db.workSegment.findMany({
    where: { timesheetId, segmentType: "WORK", isPaid: true },
    select: { segmentDate: true, durationMinutes: true, payBucket: true, payCodeId: true },
  });
  const workedMinsByDay = new Map<string, number>(); // REG + OT + DT
  const regMinsByDay    = new Map<string, number>(); // REG only (for prorateExcludeOt)
  for (const seg of workSegs) {
    if (seg.payCodeId && offCodes.has(seg.payCodeId)) continue;
    const ds = format(seg.segmentDate, "yyyy-MM-dd");
    workedMinsByDay.set(ds, (workedMinsByDay.get(ds) ?? 0) + seg.durationMinutes);
    if (seg.payBucket === "REG") {
      regMinsByDay.set(ds, (regMinsByDay.get(ds) ?? 0) + seg.durationMinutes);
    }
  }

  // Paid leave from a leave request counts as a day worked, as PTO put on
  // with Add time already did: a PTO request for the day before Thanksgiving
  // lost the holiday while the same hours added on the timecard kept it
  // (12/08). Only for the checks on other days: leave on the holiday itself
  // is not work on the holiday.
  const qualifyingMinsByDay = new Map(workedMinsByDay);
  const leaveSegs = await db.workSegment.findMany({
    where: { timesheetId, segmentType: "LEAVE", isPaid: true, leaveRequestId: { not: null }, durationMinutes: { gt: 0 } },
    select: { segmentDate: true, durationMinutes: true, payCodeId: true },
  });
  for (const seg of leaveSegs) {
    if (seg.payCodeId && offCodes.has(seg.payCodeId)) continue;
    const ds = format(seg.segmentDate, "yyyy-MM-dd");
    qualifyingMinsByDay.set(ds, (qualifyingMinsByDay.get(ds) ?? 0) + seg.durationMinutes);
  }

  // Minimum period check
  const totalWorkedMins = [...qualifyingMinsByDay.values()].reduce((a, b) => a + b, 0);
  if (rule.minPeriodMinutes > 0 && totalWorkedMins < rule.minPeriodMinutes) return paidDays;

  // Days with any activity (for requireDayBefore/After checks)
  const punchedDays  = new Set(
    punches.filter((p) => !(p.payCodeId && offCodes.has(p.payCodeId))).map((p) => localDateOf(p.roundedTime)),
  );
  const activityDays = new Set([...punchedDays, ...qualifyingMinsByDay.keys()]);

  // Shift duration for SCHEDULED_HOURS credit (fallback to rule's creditMinutes if no shift)
  let shiftDurationMins = rule.creditMinutes;
  if (shift) {
    const [sh, sm] = shift.startTime.split(":").map(Number);
    const [eh, em] = shift.endTime.split(":").map(Number);
    let endMins = eh * 60 + em;
    const startMins = sh * 60 + sm;
    if (endMins <= startMins) endMins += 1440; // overnight
    shiftDurationMins = endMins - startMins;
  }

  // Walk to the nearest adjacent scheduled work day, skipping holidays, off-schedule days,
  // and any day-of-week in excludedWeekDays.
  function adjacentWorkDay(fromDs: string, dir: 1 | -1): string {
    const d = new Date(fromDs + "T12:00:00.000Z");
    for (let i = 0; i < 14; i++) {
      d.setUTCDate(d.getUTCDate() + dir);
      const ds = d.toISOString().slice(0, 10);
      const dow = new Date(ds + "T12:00:00.000Z").getUTCDay();
      const onSchedule = !shift || shift.workDays.includes(dow);
      if (onSchedule && !rule.excludedWeekDays.includes(dow) && !holidayDates.has(ds)) return ds;
    }
    return "";
  }

  // The work day before or after a holiday can fall in the previous or next
  // pay period: New Year's Day 2027 is the Friday that ends one, and the
  // Monday after it starts the next, so its day after was never seen and
  // nobody got the holiday. Read those days from the other timecards.
  const minsOutsidePeriod = await workOutsidePeriod(
    employee.id,
    timesheetId,
    [...holidayDates]
      .filter((ds) => ds >= periodStartStr && ds <= periodEndStr && ds < todayStr && !salaryAutoPaidDays.has(ds))
      .flatMap((ds) => [adjacentWorkDay(ds, -1), adjacentWorkDay(ds, 1)])
      .filter((day) => day && (day < periodStartStr || day > periodEndStr) && day < todayStr),
    localDateOf,
    offCodes,
  );
  for (const day of minsOutsidePeriod.keys()) activityDays.add(day);

  // Returns true if the employee worked at least requireScheduledHoursPctValue% of their
  // scheduled hours on the given day.
  function meetsScheduledHoursPct(ds: string): boolean {
    if (!rule.requireScheduledHoursPct || shiftDurationMins <= 0) return true;
    const worked = qualifyingMinsByDay.get(ds) ?? minsOutsidePeriod.get(ds) ?? 0;
    return worked / shiftDurationMins >= rule.requireScheduledHoursPctValue / 100;
  }

  // Returns true if the employee worked at least requireDaysWorkedCount qualifying days
  // in the window immediately before the holiday (limited to the current pay period).
  function meetsRequiredDaysWorked(holidayDs: string): boolean {
    if (!rule.requireDaysWorkedEnabled || rule.requireDaysWorkedCount <= 0) return true;
    const unitDays = rule.requireDaysWorkedPeriodUnit === "WEEK" ? 7 : 1;
    const windowSize = rule.requireDaysWorkedPeriod * unitDays;
    const windowEndDate = new Date(holidayDs + "T00:00:00.000Z");
    windowEndDate.setUTCDate(windowEndDate.getUTCDate() - 1);
    const windowStartDate = new Date(windowEndDate);
    windowStartDate.setUTCDate(windowStartDate.getUTCDate() - windowSize + 1);
    const windowStartStr = windowStartDate.toISOString().slice(0, 10);
    const windowEndStr   = windowEndDate.toISOString().slice(0, 10);
    const minMins = Math.round(rule.requireDaysWorkedMinDailyHours * 60);

    let count = 0;
    for (const [ds, mins] of qualifyingMinsByDay) {
      if (ds < windowStartStr || ds > windowEndStr) continue;
      if (rule.excludedWeekDays.includes(new Date(ds + "T12:00:00.000Z").getUTCDay())) continue;
      if (minMins > 0 && mins < minMins) continue;
      count++;
    }
    return count >= rule.requireDaysWorkedCount;
  }

  // Returns true when the employee has sufficient tenure before the holiday.
  function meetsTenure(holidayDs: string): boolean {
    if (!rule.tenureRequiredEnabled || rule.tenureRequiredDays <= 0) return true;
    const basisDate = rule.tenureRequiredBasis === "ADJUSTED_HIRE_DATE"
      ? (employee.adjustedHireDate ?? employee.hireDate)
      : employee.hireDate;
    const holidayDate = new Date(holidayDs + "T00:00:00.000Z");
    if (rule.tenureRequiredUnit === "MONTHS") {
      const yDiff = holidayDate.getUTCFullYear() - basisDate.getUTCFullYear();
      const mDiff = holidayDate.getUTCMonth()    - basisDate.getUTCMonth();
      const dDiff = holidayDate.getUTCDate()     - basisDate.getUTCDate();
      const months = yDiff * 12 + mDiff + (dDiff < 0 ? -1 : 0);
      return months >= rule.tenureRequiredDays;
    }
    const diffDays = Math.floor((holidayDate.getTime() - basisDate.getTime()) / 86_400_000);
    return diffDays >= rule.tenureRequiredDays;
  }

  // Returns true when the employee is still in their probationary period.
  function isInProbation(holidayDs: string): boolean {
    if (!rule.probationDays || rule.probationDays <= 0) return false;
    const holidayDate = new Date(holidayDs + "T00:00:00.000Z");
    const diffDays = Math.floor((holidayDate.getTime() - employee.hireDate.getTime()) / 86_400_000);
    return diffDays < rule.probationDays;
  }

  // Prorate the base credit amount based on the employee's average daily hours over
  // the lookback window (limited to the current pay period).
  function applyProrate(baseCreditMins: number, holidayDs: string): number {
    if (!rule.prorateEnabled || baseCreditMins <= 0) return baseCreditMins;

    const holidayDate = new Date(holidayDs + "T00:00:00.000Z");

    // Window end: day before the holiday (optionally further back to exclude current week)
    let windowEndDate = new Date(holidayDate);
    windowEndDate.setUTCDate(windowEndDate.getUTCDate() - 1);
    if (!rule.prorateIncludeCurrentWeek) {
      const dow = holidayDate.getUTCDay();
      const diffToWeekStart = (dow - weekStartDay + 7) % 7;
      const currentWeekStart = new Date(holidayDate);
      currentWeekStart.setUTCDate(currentWeekStart.getUTCDate() - diffToWeekStart);
      currentWeekStart.setUTCDate(currentWeekStart.getUTCDate() - 1); // day before week start
      if (currentWeekStart < windowEndDate) windowEndDate = currentWeekStart;
    }

    const windowStartDate = new Date(windowEndDate);
    windowStartDate.setUTCDate(windowStartDate.getUTCDate() - rule.prorateLookbackDays + 1);
    if (windowStartDate < payPeriodStart) windowStartDate.setTime(payPeriodStart.getTime());

    if (windowStartDate > windowEndDate) return baseCreditMins; // no valid window → full credit

    const workDays = shift ? shift.workDays : [1, 2, 3, 4, 5];
    const dayMinsMap = rule.prorateExcludeOt ? regMinsByDay : qualifyingMinsByDay;
    let scheduledDays = 0;
    let totalMins = 0;
    const d = new Date(windowStartDate);
    while (d <= windowEndDate) {
      const ds = d.toISOString().slice(0, 10);
      const dow = d.getUTCDay();
      if (workDays.includes(dow) && !rule.excludedWeekDays.includes(dow) && !holidayDates.has(ds)) {
        scheduledDays++;
        totalMins += dayMinsMap.get(ds) ?? 0;
      }
      d.setUTCDate(d.getUTCDate() + 1);
    }

    if (scheduledDays === 0) return 0;
    const avgDailyMins = totalMins / scheduledDays;

    if (rule.prorateAppliedRule === "THRESHOLD") {
      const thresholdMins = rule.prorateThresholdHours * 60;
      if (thresholdMins <= 0 || avgDailyMins >= thresholdMins) return baseCreditMins;
      return Math.round(baseCreditMins * (avgDailyMins / thresholdMins));
    }
    // AVERAGE_DAILY: credit = min(avgDaily, maxDailyHours) × multiplier
    const capped = Math.min(avgDailyMins, rule.prorateAverageDailyMaxHours * 60);
    return Math.round(capped * rule.prorateMultiplier);
  }

  type HolidaySegInput = {
    timesheetId: string;
    segmentType: "HOLIDAY";
    startTime: Date;
    endTime: Date;
    durationMinutes: number;
    segmentDate: Date;
    isPaid: boolean;
    payBucket: PayBucket;
    isSplit: boolean;
    payCodeId: string | null;
  };

  interface HolidayOverrideEntry { date: string; hours: number; payCodeId?: string }

  const toCreate: HolidaySegInput[] = [];
  // Accumulate worked-on-holiday minutes for postWorkingHoursToAccrual (keyed by holiday ds)
  const accrualMins: { ds: string; mins: number }[] = [];

  // Holidays HR took off this timecard (ticket 84982): never credited again
  // until restored, so a recalculation cannot put the hours back.
  const removedDays = new Set(
    (await db.holidayRemoval.findMany({ where: { timesheetId }, select: { holidayDate: true } }))
      .map((r) => r.holidayDate.toISOString().slice(0, 10)),
  );

  for (const ds of holidayDates) {
    // Both days inclusive: a holiday on the period's last day was left out.
    if (ds < periodStartStr || ds > periodEndStr) continue;
    if (removedDays.has(ds)) continue;
    // A day given salary hours automatically is paid as the holiday from the
    // start, as the rest of the period is paid ahead. The days around it would
    // only change the code its hours carry, regular or holiday, so they are
    // not waited for or checked.
    const salaryDay = salaryAutoPaidDays.has(ds);
    if (!salaryDay && ds >= todayStr) continue;

    // No holiday for someone on leave that day (HR, 12/07).
    if (onLeaveAt(employee, ds)) continue;

    const workedMinsOnHoliday = salaryDay ? 0 : (workedMinsByDay.get(ds) ?? 0);

    // mustNotWorkOnHoliday: if employee worked any hours on the holiday, skip entirely
    if (rule.mustNotWorkOnHoliday && workedMinsOnHoliday > 0) continue;

    // Tenure: employee must have been employed long enough before the holiday
    if (!meetsTenure(ds)) continue;

    // Probation: skip probationary employees unless the rule explicitly includes them
    if (!rule.includeOnProbation && isInProbation(ds)) continue;

    // requireDaysWorked: must have worked N qualifying days in the lookback window
    if (!meetsRequiredDaysWorked(ds)) continue;

    // bypassAfterEligibility: both the rule AND the specific holiday must have the flag set
    const bypassAfter = rule.bypassAfterEligibility && (holidayBypassAfter.get(ds) ?? false);

    // Day-before / day-after eligibility
    if (salaryDay) {
      // Not checked: see above.
    } else if (rule.requireDayBeforeOrAfter) {
      const prev = adjacentWorkDay(ds, -1);
      const prevOk = !!prev && activityDays.has(prev) && meetsScheduledHoursPct(prev);
      let afterOk = bypassAfter;
      if (!afterOk) {
        const next = adjacentWorkDay(ds, 1);
        afterOk = !!next && next < todayStr && activityDays.has(next) && meetsScheduledHoursPct(next);
      }
      if (!prevOk && !afterOk) continue;
    } else {
      if (rule.requireDayBefore) {
        const prev = adjacentWorkDay(ds, -1);
        if (!prev || !activityDays.has(prev) || !meetsScheduledHoursPct(prev)) continue;
      }
      if (rule.requireDayAfter && !bypassAfter) {
        const next = adjacentWorkDay(ds, 1);
        if (!next || next >= todayStr || !activityDays.has(next) || !meetsScheduledHoursPct(next)) continue;
      }
    }

    // Base credit amount
    let creditMins: number;
    let creditPayCodeId = rule.payCodeId ?? null;

    // Holiday overrides take priority over the base credit calculation
    const override = rule.holidayOverridesEnabled && Array.isArray(rule.holidayOverrides)
      ? (rule.holidayOverrides as HolidayOverrideEntry[]).find((o) => o.date === ds)
      : null;

    if (override) {
      creditMins = Math.round(override.hours * 60);
      if (override.payCodeId) creditPayCodeId = override.payCodeId;
    } else {
      if (rule.creditMethod === "ACTUAL_WORKED") {
        creditMins = workedMinsOnHoliday;
      } else if (rule.creditMethod === "SCHEDULED_HOURS") {
        creditMins = shiftDurationMins;
      } else {
        creditMins = rule.creditMinutes;
      }
      if (rule.maxCreditMinutes > 0) creditMins = Math.min(creditMins, rule.maxCreditMinutes);
      creditMins = applyProrate(creditMins, ds);
    }

    const segmentDate = new Date(ds + "T00:00:00.000Z");
    const creditStart = new Date(ds + "T00:00:00.000Z");

    // payNonWorkingHolidayOnly: only post credit segment if employee did NOT work the holiday
    if ((!rule.payNonWorkingHolidayOnly || workedMinsOnHoliday === 0) && creditMins > 0) {
      paidDays.add(ds);
      toCreate.push({
        timesheetId,
        segmentType: "HOLIDAY",
        startTime: creditStart,
        endTime: new Date(creditStart.getTime() + creditMins * 60_000),
        durationMinutes: creditMins,
        segmentDate,
        isPaid: true,
        payBucket: rule.payBucket,
        isSplit: false,
        payCodeId: creditPayCodeId,
      });
    }

    // Working premium — extra pay for hours actually clocked on the holiday.
    // Applies regardless of payNonWorkingHolidayOnly (premium covers worked hours, not credit).
    if (workedMinsOnHoliday > 0 && rule.workingPremium > 100) {
      const premiumMins = Math.round(workedMinsOnHoliday * (rule.workingPremium - 100) / 100);
      if (premiumMins > 0) {
        toCreate.push({
          timesheetId,
          segmentType: "HOLIDAY",
          startTime: creditStart,
          endTime: new Date(creditStart.getTime() + premiumMins * 60_000),
          durationMinutes: premiumMins,
          segmentDate,
          isPaid: true,
          payBucket: rule.payBucket,
          isSplit: false,
          payCodeId: creditPayCodeId,
        });
      }
    }

    // Accumulate for postWorkingHoursToAccrual (processed after segment creation)
    if (rule.postWorkingHoursToAccrual && rule.accrualCode && workedMinsOnHoliday > 0) {
      let minsToPost = workedMinsOnHoliday;
      if (rule.postWorkingHoursExcessEnabled) {
        const excessMin = Math.round(rule.postWorkingHoursExcessMin * 60);
        minsToPost = minsToPost > excessMin ? minsToPost - excessMin : 0;
      }
      if (rule.postWorkingHoursMax > 0) {
        minsToPost = Math.min(minsToPost, Math.round(rule.postWorkingHoursMax * 60));
      }
      if (minsToPost > 0) accrualMins.push({ ds, mins: minsToPost });
    }
  }

  if (toCreate.length > 0) {
    const totalHolidayMins = toCreate.reduce((a, s) => a + s.durationMinutes, 0);
    await db.$transaction([
      db.workSegment.createMany({ data: toCreate }),
      db.overtimeBucket.upsert({
        where: { timesheetId_bucket: { timesheetId, bucket: "HOLIDAY" } },
        create: { timesheetId, bucket: "HOLIDAY", totalMinutes: totalHolidayMins },
        update: { totalMinutes: totalHolidayMins },
      }),
    ]);
  }

  // Post worked-on-holiday hours to the configured accrual leave type
  if (accrualMins.length > 0 && rule.accrualCode) {
    const totalToPost = accrualMins.reduce((sum, e) => sum + e.mins, 0);
    const leaveType = await db.leaveType.findFirst({
      where: { id: rule.accrualCode, tenantId },
      select: { id: true },
    });
    if (leaveType) {
      const accrualYear = payPeriodEnd.getUTCFullYear();
      const currentBalance = await db.leaveBalance.findUnique({
        where: {
          employeeId_leaveTypeId_accrualYear: {
            employeeId: employee.id,
            leaveTypeId: leaveType.id,
            accrualYear,
          },
        },
        select: { balanceSeconds: true },
      });
      // The balance in seconds, as leave is kept (lib/leave-time); the hours
      // worked are whole minutes.
      const postSeconds = totalToPost * 60;
      const balanceAfterSeconds = (currentBalance?.balanceSeconds ?? 0) + postSeconds;
      await db.$transaction([
        db.leaveBalance.upsert({
          where: {
            employeeId_leaveTypeId_accrualYear: {
              employeeId: employee.id,
              leaveTypeId: leaveType.id,
              accrualYear,
            },
          },
          create: {
            employeeId: employee.id,
            leaveTypeId: leaveType.id,
            accrualYear,
            balanceSeconds: postSeconds,
            usedSeconds: 0,
          },
          update: { balanceSeconds: { increment: postSeconds } },
        }),
        db.leaveAccrualLedger.create({
          data: {
            employeeId: employee.id,
            leaveTypeId: leaveType.id,
            action: "EARNED_ADJUSTMENT",
            deltaSeconds: postSeconds,
            balanceAfterSeconds,
            payPeriodEnd: payPeriodEnd,
            note: "Holiday worked hours",
          },
        }),
      ]);
    }
  }
  return paidDays;
}

/**
 * The codes whose hours are time off rather than work: not paid (FMLA), or
 * paid under Unpaid. Hours under them don't make a day worked for a holiday.
 */
async function timeOffCodes(tenantId: string): Promise<Set<string>> {
  const codes = await db.payCode.findMany({
    where: { tenantId, OR: [{ isPaid: false }, { payBucket: "UNPAID" }] },
    select: { id: true },
  });
  return new Set(codes.map((c) => c.id));
}

/**
 * Minutes worked on each of these days ("yyyy-MM-dd", the site's calendar) on
 * the person's other timecards, for a holiday whose day before or after falls
 * in another pay period. A day with a clock punch counts even before its hours
 * are worked out, as punches do on the holiday's own timecard.
 */
async function workOutsidePeriod(
  employeeId: string,
  timesheetId: string,
  days: string[],
  localDateOf: (d: Date) => string,
  offCodes: ReadonlySet<string>,
): Promise<Map<string, number>> {
  const wanted = new Set(days);
  const mins = new Map<string, number>();
  if (wanted.size === 0) return mins;
  const sorted = [...wanted].sort();
  // A day either side, for the site's time zone.
  const from = new Date(Date.parse(sorted[0] + "T00:00:00.000Z") - 86_400_000);
  const to = new Date(Date.parse(sorted[sorted.length - 1] + "T00:00:00.000Z") + 2 * 86_400_000);
  const [segments, punches] = await Promise.all([
    db.workSegment.findMany({
      where: {
        timesheet: { employeeId },
        timesheetId: { not: timesheetId },
        isPaid: true,
        segmentDate: { in: sorted.map((day) => new Date(day + "T00:00:00.000Z")) },
        // Worked hours, and paid leave from a leave request (12/08).
        OR: [
          { segmentType: "WORK" },
          { segmentType: "LEAVE", leaveRequestId: { not: null }, durationMinutes: { gt: 0 } },
        ],
      },
      select: { segmentDate: true, durationMinutes: true, payCodeId: true },
    }),
    db.punch.findMany({
      where: {
        employeeId,
        isApproved: true,
        correctedById: null,
        timesheetId: { not: timesheetId },
        roundedTime: { gte: from, lt: to },
      },
      select: { roundedTime: true, payCodeId: true },
    }),
  ]);
  const off = (code: string | null | undefined) => !!code && offCodes.has(code);
  for (const s of segments) {
    if (off(s.payCodeId)) continue;
    const day = s.segmentDate.toISOString().slice(0, 10);
    mins.set(day, (mins.get(day) ?? 0) + s.durationMinutes);
  }
  for (const p of punches) {
    if (off(p.payCodeId)) continue;
    const day = localDateOf(p.roundedTime);
    if (wanted.has(day) && !mins.has(day)) mins.set(day, 0);
  }
  return mins;
}

/**
 * After holiday credits are written, reclassifies weekly REG WORK minutes that are
 * pushed over the OT threshold by the holiday credit hours (countTowardOt = true).
 * Works from the end of the week backwards, splitting segments when needed.
 */
async function applyHolidayOtAdjustment(
  timesheetId: string,
  ruleSet: { weeklyOtEnabled: boolean; weeklyOtMinutes: number; weekStartDay: number }
): Promise<void> {
  if (!ruleSet.weeklyOtEnabled || ruleSet.weeklyOtMinutes >= 86400) return;

  function weekStartOf(date: Date): string {
    const dow = date.getUTCDay();
    const diff = (dow - ruleSet.weekStartDay + 7) % 7;
    const d = new Date(date);
    d.setUTCDate(d.getUTCDate() - diff);
    return d.toISOString().slice(0, 10);
  }

  const [regSegs, holidaySegs] = await Promise.all([
    db.workSegment.findMany({
      where: { timesheetId, segmentType: "WORK", payBucket: "REG", isPaid: true },
      select: { id: true, segmentDate: true, startTime: true, endTime: true, durationMinutes: true, payCodeId: true },
      orderBy: [{ segmentDate: "desc" }, { startTime: "desc" }],
    }),
    db.workSegment.findMany({
      where: { timesheetId, segmentType: "HOLIDAY", isPaid: true },
      select: { segmentDate: true, durationMinutes: true },
    }),
  ]);

  if (regSegs.length === 0 || holidaySegs.length === 0) return;

  // Minutes per week
  const weekReg = new Map<string, number>();
  const weekHol = new Map<string, number>();
  for (const s of regSegs)     weekReg.set(weekStartOf(s.segmentDate), (weekReg.get(weekStartOf(s.segmentDate)) ?? 0) + s.durationMinutes);
  for (const s of holidaySegs) weekHol.set(weekStartOf(s.segmentDate), (weekHol.get(weekStartOf(s.segmentDate)) ?? 0) + s.durationMinutes);

  // Overflow per week: how many REG minutes should become OT
  const weekOverflow = new Map<string, number>();
  for (const [wk, regMins] of weekReg) {
    const holMins = weekHol.get(wk) ?? 0;
    if (holMins === 0) continue;
    const overflow = Math.min((regMins + holMins) - ruleSet.weeklyOtMinutes, regMins);
    if (overflow > 0) weekOverflow.set(wk, overflow);
  }

  if (weekOverflow.size === 0) return;

  type SegUpdate = Parameters<typeof db.workSegment.update>[0];
  const ops: ReturnType<typeof db.workSegment.update>[] = [];
  const creates: {
    timesheetId: string; segmentType: "WORK"; startTime: Date; endTime: Date;
    durationMinutes: number; segmentDate: Date; isPaid: boolean; payBucket: "OT";
    isSplit: boolean; payCodeId: string | null;
  }[] = [];
  let totalReclassified = 0;

  for (const [wk, overflow] of weekOverflow) {
    let remaining = overflow;
    const weekSegs = regSegs.filter((s) => weekStartOf(s.segmentDate) === wk);

    for (const seg of weekSegs) {
      if (remaining <= 0) break;

      if (seg.durationMinutes <= remaining) {
        // Whole segment → OT
        ops.push(db.workSegment.update({ where: { id: seg.id }, data: { payBucket: "OT" } }));
        totalReclassified += seg.durationMinutes;
        remaining -= seg.durationMinutes;
      } else {
        // Partial: trim this segment to (duration - remaining) REG, create a new OT tail
        const otMins = remaining;
        const regMins = seg.durationMinutes - otMins;
        const splitTime = new Date(seg.endTime.getTime() - otMins * 60_000);
        ops.push(db.workSegment.update({
          where: { id: seg.id },
          data: { durationMinutes: regMins, endTime: splitTime },
        }));
        creates.push({
          timesheetId, segmentType: "WORK", startTime: splitTime, endTime: seg.endTime,
          durationMinutes: otMins, segmentDate: seg.segmentDate, isPaid: true,
          payBucket: "OT", isSplit: true, payCodeId: seg.payCodeId,
        });
        totalReclassified += otMins;
        remaining = 0;
      }
    }
  }

  if (totalReclassified === 0) return;

  await db.$transaction([
    ...ops,
    ...(creates.length > 0 ? [db.workSegment.createMany({ data: creates })] : []),
    db.overtimeBucket.upsert({
      where: { timesheetId_bucket: { timesheetId, bucket: "REG" } },
      create: { timesheetId, bucket: "REG", totalMinutes: 0 },
      update: { totalMinutes: { decrement: totalReclassified } },
    }),
    db.overtimeBucket.upsert({
      where: { timesheetId_bucket: { timesheetId, bucket: "OT" } },
      create: { timesheetId, bucket: "OT", totalMinutes: totalReclassified },
      update: { totalMinutes: { increment: totalReclassified } },
    }),
  ]);
}
