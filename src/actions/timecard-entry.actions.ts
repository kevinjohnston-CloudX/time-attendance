"use server";

import { assertActiveForChange, assertEditable, assertNotSenior, employeeScope, NotFoundError, timesheetInScope } from "@/lib/rbac/scope";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { withRBAC } from "@/lib/rbac/guard";
import { MISSED_PUNCH_FIXERS, TIMECARD_EDITORS, TIMECARD_EDITORS_COMPANY } from "@/lib/rbac/permissions";
import { writeAuditLog } from "@/lib/audit/logger";
import { rebuildSegments } from "@/lib/engines/segment-builder";
import { syncLeaveSegments } from "@/lib/engines/leave-segment-builder";
import { placeLeave, recalculateAfterLeave } from "@/lib/engines/leave-recalc";
import { computeRoundedTime, MAX_OVERNIGHT_MS, snapToLocalTime, toSiteClock } from "@/lib/utils/date";
import {
  manualPunchPairSchema,
  singleManualPunchSchema,
  payrollLeaveEntrySchema,
} from "@/lib/validators/timecard-entry.schema";
import { z } from "zod";
import { changeReasonSchema } from "@/lib/validators/punch.schema";
import { noteKeptOut } from "@/lib/privacy/data-protection";
import type { LeaveType } from "@prisma/client";
import { personTimeZone } from "@/lib/utils/person-time-zone";
import { placeEnteredHours } from "@/lib/entered-hours";
import { hoursToSeconds } from "@/lib/leave-time";
import { postLeaveUsage, reverseLeaveUsage } from "@/lib/engines/accrual-engine";
import { assertLeaveTypeAllowed, assertPayCodeAllowed, availabilityFor, leaveTypeAllowed } from "@/lib/pay-code-availability";
import { splitNote, useFirstPieces } from "@/lib/engines/leave-use-first";
import { clockAt, dayAt, hoursLabel, noteTimecardChange } from "@/lib/timecards/change-note";
import { dateFormat } from "@/lib/utils/date-format";
import { byPunchTime } from "@/lib/utils/punch-order";
import { assertNoNewLunchOutsideShift } from "@/lib/utils/lunch-order";
import { overlapMessage, sameTimeMessage, TYPED_TWICE } from "@/lib/timecards/punch-conflict";
import { assertTimecardLeaveCovered } from "@/lib/services/leave.service";
import { assertMayTakeHolidayOff, holidayPayCodeFor, isTimeOffCode, putHolidayBackFor, recalculate, takeHolidayOffFor } from "@/lib/timecards/holiday-replaced";

/** A pay code by its name, for a change note. */
async function payCodeLabel(payCodeId: string | null | undefined): Promise<string | null> {
  if (!payCodeId) return null;
  return (await db.payCode.findUnique({ where: { id: payCodeId }, select: { label: true } }))?.label ?? null;
}

type TxClient = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/**
 * Leave entered on one timecard day, as requests already off the balance: one,
 * or one per balance when the person's policy takes it from other balances
 * first (PTO120: PTO Carry Over, then PTO; lib/engines/leave-use-first).
 */
async function createTimecardLeave(
  tx: TxClient,
  o: { employeeId: string; leaveTypeId: string; date: Date; seconds: number; note?: string | null; actorId: string; status: "APPROVED" | "POSTED"; split: boolean },
  audit: (req: { id: string; leaveTypeId: string; durationSeconds: number }) => Promise<unknown>,
) {
  const { pieces, policyName } = o.split
    ? await useFirstPieces(tx, o.employeeId, o.leaveTypeId, o.date, o.seconds)
    : { pieces: [{ leaveTypeId: o.leaveTypeId, seconds: o.seconds }], policyName: null };
  const names = new Map(
    pieces.length > 1
      ? (await tx.leaveType.findMany({ where: { id: { in: pieces.map((p) => p.leaveTypeId) } }, select: { id: true, name: true } })).map((t) => [t.id, t.name] as const)
      : [],
  );
  // A company keeping medical details out stores no typed note on sick leave;
  // the split explanation is CloudTime's own and stays.
  const typed = (await noteKeptOut(o.employeeId, o.leaveTypeId)) ? null : o.note;
  const note = splitNote(typed, pieces, names, policyName);
  const now = new Date();
  const created = [];
  for (const piece of pieces) {
    // Sick leave past what the person has is refused before anything is
    // saved, as a request is at approval (ticket 82791).
    await assertTimecardLeaveCovered(tx, { employeeId: o.employeeId, leaveTypeId: piece.leaveTypeId, date: o.date, seconds: piece.seconds });
    const req = await tx.leaveRequest.create({
      data: {
        employeeId: o.employeeId,
        leaveTypeId: piece.leaveTypeId,
        status: o.status,
        startDate: o.date,
        endDate: o.date,
        // Exact to the hundredth: 0.56 hours stays 0.56 (lib/leave-time).
        durationSeconds: piece.seconds,
        note,
        submittedAt: now,
        reviewedAt: now,
        reviewedById: o.actorId,
        ...(o.status === "POSTED" ? { postedAt: now } : {}),
      },
    });
    await audit(req);
    // Off the balance now: a posted request is never taken at the period lock,
    // and HR approval takes an approved one. The next piece reads the balance
    // this one left.
    await postLeaveUsage(req.id, tx);
    created.push(req);
  }
  return created;
}

// ─── Get leave types for timecard entry modal ─────────────────────────────────

/** The leave types for the timecard's leave entry: with a person named, only theirs. */
export const getLeaveTypesForTimecard = withRBAC(
  TIMECARD_EDITORS,
  async ({ tenantId }, input?: { employeeId?: string }): Promise<LeaveType[]> => {
    const types = await db.leaveType.findMany({
      where: { tenantId: tenantId!, isActive: true },
      orderBy: { name: "asc" },
    });
    const employeeId = input?.employeeId;
    if (!employeeId) return types;
    const person = await db.employee.findFirst({ where: { id: employeeId, tenantId: tenantId! }, select: { id: true } });
    if (!person) return types;
    const available = await availabilityFor(person.id);
    return types.filter((t) => leaveTypeAllowed(available, t.id));
  }
);

// ─── Add a manual IN/OUT punch pair to a timesheet day ───────────────────────

export const addManualPunchPair = withRBAC(
  // Add time is HR's and payroll's: a supervisor who fixes missed punches
  // fills an Absent day from the timecard grid instead (11/10).
  TIMECARD_EDITORS,
  async (ctx, input: unknown) => {
    const { timesheetId, date: entryDate, inTime, outTime, reason, payCodeId } =
      manualPunchPairSchema.parse(input);
    const { employeeId: actorId, tenantId } = ctx;
    // Only a timecard in the caller's company, and never their own.
    const sheet = await timesheetInScope(ctx, timesheetId, TIMECARD_EDITORS_COMPANY);
    if (sheet.employeeId === ctx.employeeId) throw new Error("You can't change your own timecard");
    if (payCodeId) await assertPayCodeAllowed(sheet.employeeId, payCodeId);

    const inDate = new Date(inTime);
    const outDate = new Date(outTime);

    if (outDate <= inDate) {
      throw new Error("The out time must be after the in time.");
    }

    // Load timesheet to verify editability
    const ts = await db.timesheet.findUniqueOrThrow({
      where: { id: timesheetId },
      include: {
        employee: {
          include: {
            ruleSet: true,
            shift: { select: { startTime: true, endTime: true, workDays: true } },
            site: { select: { timezone: true } },
          },
        },
      },
    });

    if (ts.status === "LOCKED" || ts.status === "PAYROLL_APPROVED") {
      throw new Error("This timecard is locked or approved by payroll, so it can't be changed. Unlock it first, then make the correction.");
    }

    const { ruleSet, shift } = ts.employee;
    const tz = personTimeZone(ts.employee, "UTC");
    // A pair past midnight is the odd late evening (7:00 PM to 12:30 AM); one
    // longer than 16 hours is an AM/PM slip, not a shift.
    const localDay = (d: Date) => dateFormat("en-CA", { timeZone: tz }).format(d);
    if (localDay(inDate) !== localDay(outDate) && outDate.getTime() - inDate.getTime() > MAX_OVERNIGHT_MS) {
      throw new Error("A shift past midnight can be up to 16 hours. Check the AM and PM.");
    }
    const roundedIn = computeRoundedTime(inDate, "CLOCK_IN", ruleSet, shift, tz);
    const roundedOut = computeRoundedTime(outDate, "CLOCK_OUT", ruleSet, shift, tz);

    // Check for conflicts with existing approved punches in the time range
    const conflicting = await db.punch.findFirst({
      where: {
        timesheetId,
        isApproved: true,
        correctedById: null,
        roundedTime: { gte: roundedIn, lte: roundedOut },
      },
      orderBy: { roundedTime: "asc" },
      select: { punchType: true, roundedTime: true },
    });
    // Named, with what to do (ticket 84115): the refusal is unchanged.
    if (conflicting) throw new Error(overlapMessage(conflicting, tz));

    // If the user didn't pick a pay code, check for an existing absent-day marker
    // (created via the Code dropdown on a day with no punches). Inherit its pay code
    // so the deduction fires automatically when hours are added to that day.
    // Fall back to the rule set's default pay code if no marker exists.
    let effectivePayCodeId = payCodeId ?? null;
    if (!effectivePayCodeId) {
      const [ny, nm, nd] = entryDate.split("-").map(Number);
      const dayStart = new Date(Date.UTC(ny, nm - 1, nd));
      const dayEnd = new Date(Date.UTC(ny, nm - 1, nd + 1));
      const absentMarker = await db.workSegment.findFirst({
        where: {
          timesheetId,
          segmentType: "LEAVE",
          durationMinutes: 0,
          segmentDate: { gte: dayStart, lt: dayEnd },
          payCodeId: { not: null },
        },
        select: { payCodeId: true },
      });
      effectivePayCodeId = absentMarker?.payCodeId ?? ruleSet.defaultPayCodeId ?? null;
    }
    // Time off added on a paid holiday (PTO under Add time) takes its place:
    // the holiday comes off rather than paying twice (12/09). Refused before
    // anything is saved for someone who can't remove a holiday.
    const timeOffEntry = effectivePayCodeId && await isTimeOffCode(effectivePayCodeId)
      ? (await payCodeLabel(effectivePayCodeId)) ?? "Time off"
      : null;
    if (timeOffEntry) await assertMayTakeHolidayOff(ctx, { timesheetId, day: entryDate, entry: timeOffEntry });

    await db.$transaction(async (tx) => {
      const punchIn = await tx.punch.create({
        data: {
          employeeId: ts.employeeId,
          timesheetId,
          punchType: "CLOCK_IN",
          punchTime: inDate,
          roundedTime: roundedIn,
          source: "MANUAL",
          stateBefore: "OUT",
          stateAfter: "WORK",
          isApproved: true,
          approvedById: actorId,
          approvedAt: new Date(),
          note: reason,
          payCodeId: effectivePayCodeId,
        },
      });

      await tx.punch.create({
        data: {
          employeeId: ts.employeeId,
          timesheetId,
          punchType: "CLOCK_OUT",
          punchTime: outDate,
          roundedTime: roundedOut,
          source: "MANUAL",
          stateBefore: "WORK",
          stateAfter: "OUT",
          isApproved: true,
          approvedById: actorId,
          approvedAt: new Date(),
          note: reason,
        },
      });

      await writeAuditLog({
        tenantId: tenantId!,
        actorId,
        action: "MANUAL_PUNCH_ADDED",
        entityType: "TIMESHEET",
        entityId: timesheetId,
        changes: {
          after: { inTime, outTime, reason, source: "MANUAL" },
        },
      });

      return punchIn;
    });

    if (timeOffEntry) await takeHolidayOffFor(ctx, { timesheetId, day: entryDate, entry: timeOffEntry, reason });
    await rebuildSegments(timesheetId, ruleSet);
    const code = await payCodeLabel(payCodeId);
    await noteTimecardChange({ timesheetId, day: entryDate, actorId, change: `Added ${clockAt(inDate, tz)} to ${clockAt(outDate, tz)}${code ? ` as ${code}` : ""}`, note: reason });

    revalidatePath("/payroll/timecards");
  }
);

// ─── Add a day's manual punches (one or more) to a timesheet ────────────────

/**
 * A day's new punches from the timecard, saved together: one transaction and
 * one recalculation, under the same rules as one punch at a time. Saved one
 * request each, all at once, the clock in's recalculation could run before
 * the clock out was in and see a missed punch, leaving the system's 11:59 PM
 * clock out behind (Stephanie Resendiz, 10/19).
 */
export const addManualPunches = withRBAC(
  // A supervisor sends punches to HR instead (timecard-edit.actions).
  TIMECARD_EDITORS,
  async (ctx, input: unknown) => {
    const { timesheetId, punches } = z.object({
      timesheetId: z.string().min(1),
      punches: z.array(singleManualPunchSchema.omit({ timesheetId: true })).min(1).max(20),
    }).parse(input);
    await saveManualPunches(ctx, timesheetId, punches);
  }
);

async function saveManualPunches(
  ctx: Parameters<typeof timesheetInScope>[0],
  timesheetId: string,
  punches: { punchType: "CLOCK_IN" | "CLOCK_OUT"; punchTime: string; reason?: string }[],
): Promise<void> {
  const { employeeId: actorId, tenantId } = ctx;
  // Only a timecard in the caller's company, and never their own.
  const sheet = await timesheetInScope(ctx, timesheetId, TIMECARD_EDITORS_COMPANY);
  if (sheet.employeeId === ctx.employeeId) throw new Error("You can't change your own timecard");

  const ts = await db.timesheet.findUniqueOrThrow({
    where: { id: timesheetId },
    include: {
      employee: {
        include: {
          ruleSet: true,
          shift: { select: { startTime: true, endTime: true, workDays: true } },
          site: { select: { timezone: true } },
        },
      },
    },
  });

  if (ts.status === "LOCKED" || ts.status === "PAYROLL_APPROVED") {
    throw new Error("This timecard is locked or approved by payroll, so it can't be changed. Unlock it first, then make the correction.");
  }

  const { ruleSet, shift } = ts.employee;
  const rows: { punchType: "CLOCK_IN" | "CLOCK_OUT"; punchTime: string; reason?: string; punchDate: Date; roundedTime: Date; inheritedPayCodeId: string | null }[] = [];
  for (const { punchType, punchTime, reason } of punches) {
    const punchDate = new Date(punchTime);
    const roundedTime = computeRoundedTime(punchDate, punchType, ruleSet, shift, personTimeZone(ts.employee, "UTC"));

    // Reject if another approved punch, or another one saved with it,
    // already lands at the exact same rounded time
    if (rows.some((r) => r.roundedTime.getTime() === roundedTime.getTime())) throw new Error(TYPED_TWICE);
    const conflicting = await db.punch.findFirst({
      where: { timesheetId, isApproved: true, correctedById: null, roundedTime },
      select: { punchType: true, roundedTime: true },
    });
    // Named, with what to do (ticket 84115): the refusal is unchanged.
    if (conflicting) throw new Error(sameTimeMessage(conflicting, personTimeZone(ts.employee, "UTC")));

    // For CLOCK_IN punches, inherit pay code from an absent-day marker if one exists,
    // falling back to the rule set's default pay code.
    let inheritedPayCodeId: string | null = null;
    if (punchType === "CLOCK_IN") {
      // The employee's own day, not the UTC one: a clock in typed after 7 or
      // 8 PM Eastern took the next day's pay code marker.
      const local = toSiteClock(punchDate, personTimeZone(ts.employee, "UTC"));
      const dayStart = new Date(Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()));
      const dayEnd = new Date(Date.UTC(local.getFullYear(), local.getMonth(), local.getDate() + 1));
      const absentMarker = await db.workSegment.findFirst({
        where: {
          timesheetId,
          segmentType: "LEAVE",
          durationMinutes: 0,
          segmentDate: { gte: dayStart, lt: dayEnd },
          payCodeId: { not: null },
        },
        select: { payCodeId: true },
      });
      inheritedPayCodeId = absentMarker?.payCodeId ?? ruleSet.defaultPayCodeId ?? null;
    }
    rows.push({ punchType, punchTime, reason, punchDate, roundedTime, inheritedPayCodeId });
  }

  // A clock out added before that day's lunch is refused (ticket 84115).
  const current = await db.punch.findMany({
    where: { timesheetId, isApproved: true, correctedById: null },
    select: { punchType: true, roundedTime: true, stateBefore: true },
  });
  assertNoNewLunchOutsideShift(current, [...current, ...rows.map((r) => ({ punchType: r.punchType, roundedTime: r.roundedTime, stateBefore: "OUT" }))]);

  await db.$transaction(async (tx) => {
    for (const { punchType, punchTime, reason, punchDate, roundedTime, inheritedPayCodeId } of rows) {
      await tx.punch.create({
        data: {
          employeeId: ts.employeeId,
          timesheetId,
          punchType,
          punchTime: punchDate,
          roundedTime,
          source: "MANUAL",
          stateBefore: "OUT",
          stateAfter: punchType === "CLOCK_IN" ? "WORK" : "OUT",
          isApproved: true,
          approvedById: actorId,
          approvedAt: new Date(),
          note: reason,
          payCodeId: inheritedPayCodeId,
        },
      });
      await writeAuditLog({
        tenantId: tenantId!,
        actorId,
        action: "MANUAL_PUNCH_ADDED",
        entityType: "TIMESHEET",
        entityId: timesheetId,
        changes: { after: { punchType, punchTime, reason, source: "MANUAL" } },
      });
    }
  });

  await rebuildSegments(timesheetId, ruleSet);
  // One note for the day, on the day the first punch is on.
  const tz = personTimeZone(ts.employee, "UTC");
  const typed = [...new Set(rows.map((r) => r.reason?.trim()).filter(Boolean))].join("; ");
  await noteTimecardChange({
    timesheetId,
    day: dayAt(rows[0].punchDate, tz),
    actorId,
    change: `Added ${rows.map((r) => `${r.punchType === "CLOCK_IN" ? "clock in" : "clock out"} ${clockAt(r.punchDate, tz)}`).join(", ")}`,
    note: typed,
  });
  revalidatePath("/payroll/timecards");
}

// ─── Add a payroll-entered leave entry to a timesheet day ────────────────────

export const addPayrollLeaveEntry = withRBAC(
  TIMECARD_EDITORS,
  async (ctx, input: unknown) => {
    const { timesheetId, date, leaveTypeId, hours, note } =
      payrollLeaveEntrySchema.parse(input);
    const { employeeId: actorId, tenantId } = ctx;
    // Only a timecard in the caller's company, and never their own.
    const sheet = await timesheetInScope(ctx, timesheetId, TIMECARD_EDITORS_COMPANY);
    if (sheet.employeeId === ctx.employeeId) throw new Error("You can't change your own timecard");
    await assertLeaveTypeAllowed(sheet.employeeId, leaveTypeId);

    // Verify timesheet is editable
    const ts = await db.timesheet.findUniqueOrThrow({
      where: { id: timesheetId },
    });

    if (ts.status === "LOCKED" || ts.status === "PAYROLL_APPROVED") {
      throw new Error("This timecard is locked or approved by payroll, so it can't be changed. Unlock it first, then make the correction.");
    }

    const leaveDate = new Date(date + "T00:00:00.000Z");
    const type = await db.leaveType.findUnique({ where: { id: leaveTypeId }, select: { name: true } });
    const entry = `${hoursLabel(hours)} ${type?.name ?? "time off"}`;
    await assertMayTakeHolidayOff(ctx, { timesheetId, day: date, entry });

    const requests = await db.$transaction((tx) =>
      createTimecardLeave(
        tx,
        { employeeId: ts.employeeId, leaveTypeId, date: leaveDate, seconds: hoursToSeconds(hours), note, actorId, status: "APPROVED", split: true },
        (req) =>
          writeAuditLog({
            tenantId: tenantId!,
            actorId,
            action: "PAYROLL_LEAVE_ADDED",
            entityType: "TIMESHEET",
            entityId: timesheetId,
            changes: { after: { leaveRequestId: req.id, leaveTypeId: req.leaveTypeId, date, hours: req.durationSeconds / 3600 } },
          }),
      ),
    );

    // Leave on a paid holiday takes its place: the holiday comes off (12/09).
    await takeHolidayOffFor(ctx, { timesheetId, day: date, entry, reason: note });
    const placed: string[] = [timesheetId];
    for (const req of requests) placed.push(...(await syncLeaveSegments(req.id)));
    await recalculateAfterLeave(placed);
    await noteTimecardChange({ timesheetId, day: date, actorId, change: `Added ${hoursLabel(hours)} ${type?.name ?? "time off"}`, note });
    revalidatePath("/payroll/timecards");
  }
);

// ─── Remove a payroll-entered leave entry ────────────────────────────────────

export const removePayrollLeaveEntry = withRBAC(
  TIMECARD_EDITORS,
  async (ctx, input: unknown) => {
    const { employeeId: actorId, tenantId } = ctx;
    const { leaveRequestId } = (input as { leaveRequestId: string });

    if (!leaveRequestId) throw new Error("Pick the leave request to change.");
    // Only leave of someone in the caller's company, and never their own.
    const inScope = await db.leaveRequest.findFirst({
      where: { id: leaveRequestId, employee: await employeeScope(ctx, TIMECARD_EDITORS_COMPANY) },
      select: { employeeId: true, employee: { select: { isActive: true } } },
    });
    if (!inScope) throw new NotFoundError("This leave request isn't available to you. It may have been removed, or be outside the sites you can see. Reload the page and try again.");
    assertActiveForChange(inScope.employee.isActive);
    if (inScope.employeeId === ctx.employeeId) throw new Error("You can't change your own timecard");
    await assertNotSenior(ctx, inScope.employeeId, TIMECARD_EDITORS_COMPANY);

    // Find the leave request and verify the timesheet is editable
    const request = await db.leaveRequest.findUniqueOrThrow({
      where: { id: leaveRequestId },
      include: {
        segments: { select: { timesheetId: true }, take: 1 },
      },
    });

    const timesheetId = request.segments[0]?.timesheetId;
    if (timesheetId) {
      const ts = await db.timesheet.findUnique({ where: { id: timesheetId } });
      if (ts && (ts.status === "LOCKED" || ts.status === "PAYROLL_APPROVED")) {
        throw new Error("This timecard is locked or approved by payroll, so it can't be changed. Unlock it first, then make the correction.");
      }
    }

    // What it took off the balance goes back with it. NovaTime's imported
    // leave took nothing here (its balances counted it), so gets nothing back.
    await db.$transaction(async (tx) => {
      await tx.leaveRequest.update({
        where: { id: leaveRequestId },
        data: { status: "CANCELLED", cancelledAt: new Date() },
      });
      await reverseLeaveUsage(leaveRequestId, tx);
    });

    await writeAuditLog({
      tenantId: tenantId!,
      actorId,
      action: "PAYROLL_LEAVE_REMOVED",
      entityType: "TIMESHEET",
      entityId: timesheetId ?? leaveRequestId,
      changes: { before: { leaveRequestId, status: request.status } },
    });

    await placeLeave(leaveRequestId);
    if (timesheetId) {
      const type = await db.leaveType.findUnique({ where: { id: request.leaveTypeId }, select: { name: true } });
      await noteTimecardChange({
        timesheetId,
        day: request.startDate.toISOString().slice(0, 10),
        actorId,
        change: `Removed ${hoursLabel(request.durationSeconds / 3600)} ${type?.name ?? "time off"}`,
      });
    }
    revalidatePath("/payroll/timecards");
  }
);

// ─── Delete a manually-added punch pair (HR Admin and above only) ─────────────

export const deleteManualPunchPair = withRBAC(
  "EMPLOYEE_MANAGE",
  async (ctx, input: { punchIds: string[]; reason: string }) => {
    const { employeeId: actorId, tenantId } = ctx;
    const { punchIds } = input;
    if (!punchIds.length) throw new Error("No punch IDs provided.");
    // Every removal says why, as a correction does.
    const reason = changeReasonSchema.parse(input.reason);

    // Only punches in the caller's company, all on one timecard, never their own.
    const punches = await db.punch.findMany({
      where: { id: { in: punchIds }, employee: await employeeScope(ctx, TIMECARD_EDITORS_COMPANY) },
      include: { employee: { include: { ruleSet: true, site: { select: { timezone: true } } } } },
      orderBy: { punchTime: "asc" },
    });

    if (punches.length !== new Set(punchIds).size) throw new NotFoundError("These punches isn't available to you. It may have been removed, or be outside the sites you can see. Reload the page and try again.");
    assertActiveForChange(punches[0].employee.isActive);
    if (new Set(punches.map((p) => p.timesheetId)).size !== 1) throw new Error("These punches are on different timecards. Change them one timecard at a time.");
    if (punches[0].employeeId === ctx.employeeId) throw new Error("You can't change your own timecard");
    await assertNotSenior(ctx, punches[0].employeeId, TIMECARD_EDITORS_COMPANY);
    const timesheetId = punches[0].timesheetId!;

    const ts = await db.timesheet.findUniqueOrThrow({ where: { id: timesheetId } });
    if (ts.status === "LOCKED" || ts.status === "PAYROLL_APPROVED") {
      throw new Error("This timecard is locked or approved by payroll, so it can't be changed. Unlock it first, then make the correction.");
    }

    for (const punch of punches) {
      if (punch.source !== "MANUAL") {
        throw new Error("Only manually added punches can be deleted this way.");
      }
      if (punch.correctedById) {
        throw new Error("Punch has already been corrected or deleted.");
      }
    }

    await db.$transaction(async (tx) => {
      for (const punch of punches) {
        const tombstone = await tx.punch.create({
          data: {
            employeeId: punch.employeeId,
            timesheetId: punch.timesheetId,
            punchType: punch.punchType,
            punchTime: punch.punchTime,
            roundedTime: punch.roundedTime,
            source: "MANUAL",
            stateBefore: punch.stateBefore,
            stateAfter: punch.stateAfter,
            isApproved: false,
            approvedById: actorId,
            approvedAt: new Date(),
            note: `VOID: ${reason}`,
            correctsId: punch.id,
          },
        });
        await tx.punch.update({
          where: { id: punch.id },
          data: { correctedById: tombstone.id },
        });
      }

      await writeAuditLog({
        tenantId: tenantId!,
        actorId,
        action: "MANUAL_PUNCH_DELETED",
        entityType: "TIMESHEET",
        entityId: timesheetId,
        changes: { before: { punchIds }, after: { reason } },
      });
    });

    await rebuildSegments(timesheetId, punches[0].employee.ruleSet);
    const tz = personTimeZone(punches[0].employee, "UTC");
    await noteTimecardChange({
      timesheetId,
      day: dayAt(punches[0].punchTime, tz),
      actorId,
      change: `Removed ${punches.map((p) => `${p.punchType === "CLOCK_IN" ? "clock in" : "clock out"} ${clockAt(p.punchTime, tz)}`).join(", ")}`,
    });
    revalidatePath("/payroll/timecards");
  }
);

// ─── Add a permanent timesheet note for a specific date ──────────────────────

const saveTimesheetNoteSchema = z.object({
  timesheetId: z.string(),
  noteDate: z.string(), // yyyy-MM-dd
  note: z.string(),
});

export const saveTimesheetNote = withRBAC(
  // A note changes no hours: somebody fixing a missed punch says why.
  MISSED_PUNCH_FIXERS,
  async (ctx, input: z.infer<typeof saveTimesheetNoteSchema>) => {
    const { timesheetId, noteDate, note } = saveTimesheetNoteSchema.parse(input);
    if (!note.trim()) return;
    await timesheetInScope(ctx, timesheetId, TIMECARD_EDITORS_COMPANY);

    const createdById = ctx.employeeId;

    const employee = await db.employee.findUnique({
      where: { id: createdById },
      select: { user: { select: { name: true } }, employeeCode: true },
    });
    const createdByName = employee?.user?.name ?? employee?.employeeCode ?? "Unknown";

    const [ny, nm, nd] = noteDate.split("-").map(Number);
    await db.timesheetNote.create({
      data: {
        timesheetId,
        noteDate: new Date(ny, nm - 1, nd), // local midnight avoids timezone shift
        note: note.trim(),
        createdById,
        createdByName,
      },
    });

    revalidatePath("/payroll/timecards");
  }
);

// ─── Add manual hours to a punchless day ─────────────────────────────────────

const LEAVE_BUCKETS = new Set(["PTO", "SICK", "FMLA", "BEREAVEMENT", "JURY_DUTY", "MILITARY", "UNPAID"]);

export const addManualHoursEntry = withRBAC(
  // HR's and payroll's, as Add time is (11/10).
  TIMECARD_EDITORS,
  async (ctx, input: unknown) => {
    const parsed = z.object({
      timesheetId: z.string(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      // Leave codes take more than a day's 24 hours (a PTO payout or
      // carryover is time off moved or paid, not time on one day); worked
      // hours are held to 24 below, where they are placed on the day.
      hours: z.number().min(0).max(999, "Enter at most 999 hours"),
      payCodeId: z.string().optional(),
      note: z.string().optional(),
    }).parse(input);
    const { timesheetId, date, hours, note, payCodeId } = parsed;
    const { employeeId: actorId, tenantId } = ctx;
    // Only a timecard in the caller's company, and never their own.
    const sheet = await timesheetInScope(ctx, timesheetId, TIMECARD_EDITORS_COMPANY);
    if (sheet.employeeId === ctx.employeeId) throw new Error("You can't change your own timecard");

    // Before either path below, the 0 hour one included: a locked or payroll
    // approved timecard takes no new entries.
    assertEditable(sheet.status);
    if (payCodeId) await assertPayCodeAllowed(sheet.employeeId, payCodeId);

    const minutes = Math.round(hours * 60);

    // On a paid holiday (12/09), anything but hours worked under a worked
    // code takes the holiday's place, which only HR and payroll may do:
    // refused before anything is saved. The holiday's own code is not in its
    // place.
    const entryCode = await payCodeLabel(payCodeId);
    const holidayCode = await holidayPayCodeFor(timesheetId);
    const replacesHoliday = !(payCodeId && payCodeId === holidayCode) && (minutes === 0 || (!!payCodeId && await isTimeOffCode(payCodeId)));
    const holidayEntry = minutes === 0 ? (entryCode ?? "Absent") : `${hoursLabel(hours)} ${entryCode ?? "time off"}`;
    if (replacesHoliday) await assertMayTakeHolidayOff(ctx, { timesheetId, day: date, entry: holidayEntry });

    // 0-hour entry: create a 0-duration absent-day marker so the pay code
    // appears on the timecard row without contributing any hours.
    // The normal punch/leave-request paths can't handle 0 duration.
    if (minutes === 0) {
      const [ny, nm, nd] = date.split("-").map(Number);
      const segDate = new Date(Date.UTC(ny, nm - 1, nd));

      const existing = await db.workSegment.findFirst({
        where: { timesheetId, segmentDate: segDate, durationMinutes: 0, segmentType: "LEAVE" },
      });
      if (existing) {
        await db.workSegment.update({
          where: { id: existing.id },
          data: { payCodeId: payCodeId ?? null },
        });
      } else {
        await db.workSegment.create({
          data: {
            timesheetId,
            segmentType: "LEAVE",
            startTime: segDate,
            endTime: segDate,
            durationMinutes: 0,
            segmentDate: segDate,
            isPaid: false,
            payBucket: "REG",
            payCodeId: payCodeId ?? null,
          },
        });
      }

      await writeAuditLog({
        tenantId: tenantId!,
        actorId,
        action: "MANUAL_PUNCH_ADDED",
        entityType: "TIMESHEET",
        entityId: timesheetId,
        changes: { after: { date, hours: 0, payCodeId: payCodeId ?? null, source: "MANUAL_HOURS_PAY_CODE_ONLY" } },
      });
      await noteTimecardChange({ timesheetId, day: date, actorId, change: entryCode ? `Coded the day ${entryCode}` : "Cleared the day's pay code", note });

      // As the Code dropdown (12/09): the holiday's own code puts a removed
      // holiday back; any other code takes a paid holiday off.
      const holidayChanged = replacesHoliday
        ? await takeHolidayOffFor(ctx, { timesheetId, day: date, entry: holidayEntry, reason: note })
        : await putHolidayBackFor(ctx, { timesheetId, day: date });
      if (holidayChanged) await recalculate(timesheetId);

      revalidatePath("/payroll/timecards");
      return;
    }

    const ts = await db.timesheet.findUniqueOrThrow({
      where: { id: timesheetId },
      include: { employee: { include: { ruleSet: true, site: true } } },
    });

    if (ts.status === "LOCKED" || ts.status === "PAYROLL_APPROVED") {
      throw new Error("This timecard is locked or approved by payroll, so it can't be changed. Unlock it first, then make the correction.");
    }

    // Determine if this pay code maps to a leave type.
    // If so, use the leave-request path (no punches, no meal deduction).
    let leaveTypeId: string | null = null;
    // The leave type's own code (5 PTO), not one found by its bucket (40 PTO
    // payout): only the leave itself is split across balances used first.
    let ownCode = false;
    if (payCodeId && tenantId) {
      const payCode = await db.payCode.findUnique({
        where: { id: payCodeId },
        select: { payBucket: true },
      });
      // Try explicit payCode → leaveType link first
      let leaveType = await db.leaveType.findFirst({
        where: { payCodeId, isActive: true, tenantId },
      });
      // Fall back: payBucket is a leave bucket → find matching leaveType by category.
      // The oldest of its category, the main one: a PTO payout or PTO retro
      // line comes off PTO, never PTO Carry Over or Comp Time, which share its
      // category; with no order the database could hand back either.
      if (!leaveType && payCode?.payBucket && LEAVE_BUCKETS.has(payCode.payBucket)) {
        leaveType = await db.leaveType.findFirst({
          where: { category: payCode.payBucket as never, isActive: true, tenantId },
          orderBy: { createdAt: "asc" },
        });
      }
      if (leaveType) {
        leaveTypeId = leaveType.id;
        ownCode = leaveType.payCodeId === payCodeId;
      }
    }

    if (leaveTypeId) {
      // Leave-type pay code: create a leave request and sync leave segments.
      // This bypasses punches entirely, so no meal deduction, no OT rules,
      // and no IN/OUT times appear on the timecard.
      const leaveDate = new Date(date + "T00:00:00.000Z");

      const typeChosen = leaveTypeId;
      const requests = await db.$transaction((tx) =>
        createTimecardLeave(
          tx,
          { employeeId: ts.employeeId, leaveTypeId: typeChosen, date: leaveDate, seconds: hoursToSeconds(hours), note, actorId, status: "POSTED", split: ownCode },
          (req) =>
            writeAuditLog({
              tenantId: tenantId!,
              actorId,
              action: "MANUAL_PUNCH_ADDED",
              entityType: "TIMESHEET",
              entityId: timesheetId,
              changes: { after: { date, hours: req.durationSeconds / 3600, leaveTypeId: req.leaveTypeId, source: "MANUAL_HOURS_LEAVE" } },
            }),
        ),
      );

      // Leave on a paid holiday takes its place: the holiday comes off (12/09).
      if (replacesHoliday) await takeHolidayOffFor(ctx, { timesheetId, day: date, entry: holidayEntry, reason: note });
      const placed: string[] = [timesheetId];
      for (const req of requests) placed.push(...(await syncLeaveSegments(req.id)));

      // If the caller chose a specific pay code (e.g. PTO CARRYOVER vs PTO),
      // override what the policy resolver picked for the resulting LEAVE
      // segments: on the part of the chosen leave type, as a part taken from a
      // balance used first keeps that balance's own code.
      if (payCodeId) {
        await db.workSegment.updateMany({
          where: { leaveRequestId: { in: requests.filter((r) => r.leaveTypeId === typeChosen).map((r) => r.id) } },
          data: { payCodeId },
        });
      }
      // The day's other hours around the leave (a salaried day's 8 h less it).
      await recalculateAfterLeave(placed);
    } else {
      // Non-leave pay code: a punch pair that only carries the hours, from
      // local midnight, or from where the day's entered hours end
      // (placeEnteredHours). The same code again is refused.
      const tz = personTimeZone(ts.employee, "UTC");
      const dayStart = snapToLocalTime("00:00", date, tz);
      const nextDay = new Date(dayStart.getTime() + 86_400_000);
      // In order, a clock out before a clock in at the same minute: the
      // entries here meet end to start (punch-order).
      const entered = (await db.punch.findMany({
        where: { timesheetId, hoursOnly: true, isApproved: true, correctedById: null, punchTime: { gte: dayStart, lt: new Date(nextDay.getTime() + 86_400_000) } },
        orderBy: { punchTime: "asc" },
        select: { punchType: true, punchTime: true, payCodeId: true },
      })).sort(byPunchTime);
      const defaultCode = ts.employee.ruleSet.defaultPayCodeId ?? null;
      const existing = entered.flatMap((p, i) => {
        if (p.punchType !== "CLOCK_IN" || p.punchTime >= nextDay) return [];
        const out = entered.slice(i + 1).find((q) => q.punchType === "CLOCK_OUT");
        return out ? [{ start: p.punchTime, end: out.punchTime, payCodeId: p.payCodeId ?? defaultCode }] : [];
      });
      const placed = placeEnteredHours(dayStart, minutes, payCodeId ?? defaultCode, existing);
      const dayLabel = dateFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
      if ("refused" in placed) {
        if (placed.refused === "over-24h") {
          throw new Error(`That would put more than 24 worked hours on ${dayLabel}. Time off over 24 hours goes in with a leave code, such as PTO payout.`);
        }
        const code = placed.entry.payCodeId
          ? (await db.payCode.findUnique({ where: { id: placed.entry.payCodeId }, select: { label: true } }))?.label
          : null;
        const had = Math.round((placed.entry.end.getTime() - placed.entry.start.getTime()) / 36_000) / 100;
        throw new Error(`${dayLabel} already has ${had} hours entered${code ? ` as ${code}` : ""}. To change them, delete that entry with the bin at the end of its row and save, then add the new hours.`);
      }
      const inDate = placed.start;
      const outDate = placed.end;

      await db.$transaction(async (tx) => {
        await tx.punch.create({
          data: {
            employeeId: ts.employeeId,
            timesheetId,
            punchType: "CLOCK_IN",
            punchTime: inDate,
            roundedTime: inDate,
            source: "MANUAL",
            stateBefore: "OUT",
            stateAfter: "WORK",
            isApproved: true,
            approvedById: actorId,
            approvedAt: new Date(),
            note: note ?? `Manual hours entry: ${hours}h`,
            payCodeId: payCodeId ?? null,
            hoursOnly: true,
          },
        });
        await tx.punch.create({
          data: {
            employeeId: ts.employeeId,
            timesheetId,
            punchType: "CLOCK_OUT",
            punchTime: outDate,
            roundedTime: outDate,
            source: "MANUAL",
            stateBefore: "WORK",
            stateAfter: "OUT",
            isApproved: true,
            approvedById: actorId,
            approvedAt: new Date(),
            note: note ?? `Manual hours entry: ${hours}h`,
            hoursOnly: true,
          },
        });
        await writeAuditLog({
          tenantId: tenantId!,
          actorId,
          action: "MANUAL_PUNCH_ADDED",
          entityType: "TIMESHEET",
          entityId: timesheetId,
          changes: { after: { date, hours, source: "MANUAL_HOURS" } },
        });
      });

      // Time off under a code with no leave type (Unpaid) on a paid holiday
      // takes its place too; hours worked on the holiday leave it alone.
      if (replacesHoliday) await takeHolidayOffFor(ctx, { timesheetId, day: date, entry: holidayEntry, reason: note });
      await rebuildSegments(timesheetId, ts.employee.ruleSet);
    }
    const code = await payCodeLabel(payCodeId);
    await noteTimecardChange({ timesheetId, day: date, actorId, change: `Added ${hoursLabel(hours)}${code ? ` ${code}` : ""}`, note });

    revalidatePath("/payroll/timecards");
  }
);
