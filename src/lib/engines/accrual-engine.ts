import { getYear, addDays } from "date-fns";
import { AccrualPostingFreq, AccrualRateMode, ServiceMonthBasis } from "@prisma/client";
import { db } from "@/lib/db";
import type { TxClient } from "@/types/prisma";
import { parseUtcDate } from "@/lib/utils/date";
import { hoursToSeconds } from "@/lib/leave-time";
import { withoutVisitors } from "@/lib/utils/client-badge";
import { replaceNovaTimeImports } from "@/lib/engines/novatime-import-leave";

/**
 * Whole months of service on a day, counted from the calendar day of the
 * basis date. Hire dates are kept at local midnight (04:00 or 05:00 UTC) and
 * postings at UTC midnight, so on the anniversary itself the posting fell a
 * few hours short and counted a month less: the tier stepped up one posting
 * late (Linda Carmona, hired 11/07/2022, got 1.54 h on 11/07/2026, not 1.85).
 */
export function serviceMonths(on: Date, basis: Date): number {
  // On the UTC calendar days of both, so the machine's own time zone plays no part.
  const months = (on.getUTCFullYear() - basis.getUTCFullYear()) * 12 + (on.getUTCMonth() - basis.getUTCMonth());
  // A month is complete on the same day of the month, or on the last day of a shorter month (hired 1/31, 2/28).
  const lastDay = new Date(Date.UTC(on.getUTCFullYear(), on.getUTCMonth() + 1, 0)).getUTCDate();
  const complete = on.getUTCDate() >= basis.getUTCDate() || on.getUTCDate() === lastDay;
  return months - (complete ? 0 : 1);
}

/** Ledger note on the postings that end a new hire's waiting period. */
export const WAIT_RELEASE_NOTE = "Released after the waiting period";

/** Frequencies that post for the days just worked, and the days between postings. */
const CYCLE_DAYS: Partial<Record<AccrualPostingFreq, number>> = { DAILY: 1, WEEKLY: 7, BI_WEEKLY: 14 };

/**
 * The UTC day a new hire's waiting period ends: the service date's day plus
 * that many months, on the last day of a shorter month (hired 11/30, three
 * months: 2/28), the first day serviceMonths reaches them.
 */
export function waitEnds(basis: Date, months: number): Date {
  const y = basis.getUTCFullYear(), m = basis.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(basis.getUTCDate(), last)));
}

/**
 * Whether a posting on `postingDay` (a UTC day) is the one that ends the wait,
 * as NovaTime releases: a fortnightly policy on its first posting on or after
 * the day the wait ends (Banchon, hired 8/11: wait ends 11/11, released on the
 * 11/21 posting); a yearly grant on that day itself (her 40 h Sick on 11/11).
 */
/** A date's UTC calendar day. */
function utcDayOf(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * Whether someone earns nothing from a posting because they are on leave
 * (12/02): HR's rule is no leave accrues while on leave. On leave as of the
 * posting's day (yyyy-MM-dd): their leave took effect on or before it
 * (Employee.onLeaveSince), or they were put on leave before the date was kept
 * and have none. The balance reset and carry over still happen; only the
 * posting is skipped, and postings start again once they are back.
 */
export function onLeaveAt(e: { onLeave: boolean; onLeaveSince: Date | null }, postingDay: string): boolean {
  if (!e.onLeave) return false;
  if (!e.onLeaveSince) return true;
  return e.onLeaveSince.toISOString().slice(0, 10) <= postingDay;
}

export function endsWait(basis: Date, months: number, postingDay: Date, freq: AccrualPostingFreq): boolean {
  const end = waitEnds(basis, months);
  const cycle = CYCLE_DAYS[freq];
  if (cycle == null) return postingDay.getTime() === end.getTime();
  return postingDay >= end && postingDay.getTime() - cycle * 86_400_000 < end.getTime();
}

/** Derive how many pay periods fit in a year from a single period's date range. */
function periodsPerYear(startDate: Date, endDate: Date): number {
  const lengthDays =
    Math.round((endDate.getTime() - startDate.getTime()) / 86_400_000) + 1;
  return Math.round(365 / lengthDays); // 14d → 26, 7d → 52, ~15d → 24
}

/**
 * Returns how many times the given frequency fires within this pay period.
 * 0 = don't post. >1 is possible for DAILY/WEEKLY/BI_WEEKLY (multiple cycles per period).
 * ppStart and ppEndIncl are LOCAL midnight dates (from parseUtcDate).
 * cycleAnchor is the reference date for cycle-based frequencies (BI_WEEKLY, WEEKLY, DAILY, ANNUALLY).
 *   Comes from ptoPolicy.postingAnchorDate when set; falls back to the employee's hire-basis date.
 * hireAnchor is always the employee's hire-basis date and is used only for ANNUALLY_HIRE.
 */
function postingTriggered(
  freq: AccrualPostingFreq,
  fixedMonth: number | null,
  fixedDay: number | null,
  ppStart: Date,
  ppEndIncl: Date,
  cycleAnchor: Date,
  hireAnchor: Date
): number {
  /** Days from a to b (positive if b > a). */
  function daysBetween(a: Date, b: Date): number {
    return Math.round((b.getTime() - a.getTime()) / 86_400_000);
  }

  /** Count how many multiples of `interval` fall in [lo, hi] where lo/hi are days-since-cycleAnchor. */
  function countCycles(interval: number): number {
    const daysToEnd = daysBetween(cycleAnchor, ppEndIncl);
    if (daysToEnd < 0) return 0;
    const daysToStart = daysBetween(cycleAnchor, ppStart);
    const lo = Math.max(0, daysToStart);
    const firstFire = Math.ceil(lo / interval) * interval;
    if (firstFire > daysToEnd) return 0;
    return Math.floor((daysToEnd - firstFire) / interval) + 1;
  }

  /** Check if the 1st of each listed month (0-based) falls in the period. Returns 0 or 1. */
  function anyFirst(months: number[]): number {
    for (const year of [ppStart.getFullYear(), ppStart.getFullYear() + 1]) {
      for (const m of months) {
        const d = new Date(year, m, 1);
        if (d >= ppStart && d <= ppEndIncl) return 1;
      }
    }
    return 0;
  }

  switch (freq) {
    case "PER_PAY_PERIOD":
      return 1;

    case "DAILY":
      // Count calendar days in [max(basisDate, ppStart), ppEndIncl]
      return countCycles(1);

    case "WEEKLY":
      return countCycles(7);

    case "BI_WEEKLY":
      return countCycles(14);

    case "SEMI_MONTHLY": {
      // Fires on 1st and 15th of each calendar month — up to 1 per pay period
      for (const day of [1, 15]) {
        const d1 = new Date(ppStart.getFullYear(), ppStart.getMonth(), day);
        if (d1 >= ppStart && d1 <= ppEndIncl) return 1;
        const d2 = new Date(ppStart.getFullYear(), ppStart.getMonth() + 1, day);
        if (d2 >= ppStart && d2 <= ppEndIncl) return 1;
      }
      return 0;
    }

    case "MONTHLY":
      return anyFirst([ppStart.getMonth(), ppStart.getMonth() + 1]);

    case "EVERY_2_MONTHS":
      return anyFirst([0, 2, 4, 6, 8, 10]);

    case "QUARTERLY":
      return anyFirst([0, 3, 6, 9]);

    case "EVERY_4_MONTHS":
      return anyFirst([0, 4, 8]);

    case "SEMI_ANNUALLY":
      return anyFirst([0, 6]);

    case "ANNUALLY":
    case "ANNUALLY_HIRE": {
      // ANNUALLY fires on the policy cycle-anchor date each year.
      // ANNUALLY_HIRE fires on each employee's individual hire-date anniversary.
      const anchor = freq === "ANNUALLY_HIRE" ? hireAnchor : cycleAnchor;
      for (const year of [ppStart.getFullYear(), ppStart.getFullYear() + 1]) {
        const anniversary = new Date(year, anchor.getMonth(), anchor.getDate());
        if (anniversary >= ppStart && anniversary <= ppEndIncl) return 1;
      }
      return 0;
    }

    case "ANNUALLY_FIXED": {
      if (fixedMonth == null || fixedDay == null) return 0;
      for (const year of [ppStart.getFullYear(), ppStart.getFullYear() + 1]) {
        const target = new Date(year, fixedMonth - 1, fixedDay);
        if (target >= ppStart && target <= ppEndIncl) return 1;
      }
      return 0;
    }
  }
}

/**
 * Returns the approximate cycle length in days for a posting frequency.
 * Used to interpolate daily earned amounts between actual postings.
 * Returns 0 for PER_PAY_PERIOD (variable interval — no interpolation possible).
 */
function freqIntervalDays(freq: AccrualPostingFreq, lastPostingDate: Date): number {
  switch (freq) {
    case "DAILY":          return 1;
    case "WEEKLY":         return 7;
    case "BI_WEEKLY":      return 14;
    case "SEMI_MONTHLY":   return 15;
    case "MONTHLY": {
      // Actual days in the month of the last posting so the fraction is precise
      const d = lastPostingDate;
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    }
    case "EVERY_2_MONTHS": return 61;
    case "QUARTERLY":      return 91;
    case "EVERY_4_MONTHS": return 122;
    case "SEMI_ANNUALLY":  return 183;
    case "ANNUALLY":
    case "ANNUALLY_HIRE":
    case "ANNUALLY_FIXED": return 365;
    default:               return 0;
  }
}

/** Compute the per-posting rate in seconds, to the hundredth of an hour, as
 *  NovaTime posts it: 6.16 hours is 22176 seconds, where whole minutes made
 *  it 370 (6.17).
 *  PER_POSTING mode: effectiveHours IS the per-posting amount — no division needed.
 *  YEARLY mode: divide annual total by the appropriate number of postings.
 */
export function computeRate(
  freq: AccrualPostingFreq,
  rateMode: AccrualRateMode,
  effectiveHours: number,
  ppy: number
): number {
  if (rateMode === "PER_POSTING") {
    return hoursToSeconds(effectiveHours);
  }
  switch (freq) {
    case "PER_PAY_PERIOD":  return hoursToSeconds(effectiveHours / ppy);
    case "DAILY":           return hoursToSeconds(effectiveHours / 365);
    case "WEEKLY":          return hoursToSeconds(effectiveHours / 52);
    case "BI_WEEKLY":       return hoursToSeconds(effectiveHours / 26);
    case "SEMI_MONTHLY":    return hoursToSeconds(effectiveHours / 24);
    case "MONTHLY":         return hoursToSeconds(effectiveHours / 12);
    case "EVERY_2_MONTHS":  return hoursToSeconds(effectiveHours / 6);
    case "QUARTERLY":       return hoursToSeconds(effectiveHours / 4);
    case "EVERY_4_MONTHS":  return hoursToSeconds(effectiveHours / 3);
    case "SEMI_ANNUALLY":   return hoursToSeconds(effectiveHours / 2);
    case "ANNUALLY":
    case "ANNUALLY_HIRE":
    case "ANNUALLY_FIXED":  return hoursToSeconds(effectiveHours);
  }
}

/**
 * Post per-pay-period accruals for every active employee × active leave type.
 * Called when a pay period is locked.
 *
 * Accrual rate priority:
 *   1. Employee's PTO policy override
 *   2. Site's PTO policy for this leave type
 *   3. Tenant default policy (isDefault = true)
 *   4. LeaveType.accrualRateMinutes flat fallback
 *
 * When a LeaveBalance row is created for the first time, the policy's
 * startingHours are credited as the initial balance.
 *
 * `employeeIds` narrows it to the people whose timecards were just locked
 * (lock-period.ts); left out, every active employee of the company.
 */
export async function postAccruals(payPeriodId: string, employeeIds?: string[]): Promise<void> {
  const payPeriod = await db.payPeriod.findUniqueOrThrow({
    where: { id: payPeriodId },
  });

  const accrualYear = getYear(payPeriod.endDate);
  const ppy = periodsPerYear(payPeriod.startDate, payPeriod.endDate);

  const ppStart   = parseUtcDate(payPeriod.startDate);
  const ppEndIncl = addDays(parseUtcDate(payPeriod.endDate), -1);

  const yearStart = new Date(`${accrualYear}-01-01T00:00:00Z`);
  const yearEnd   = new Date(`${accrualYear + 1}-01-01T00:00:00Z`);

  const [employees, leaveTypes, rules, siteLinks, catPolicyLinks] = await Promise.all([
    db.employee.findMany({
      // Visitors (client-badge.ts) earn no leave.
      where: withoutVisitors({ isActive: true, tenantId: payPeriod.tenantId, ...(employeeIds ? { id: { in: employeeIds } } : {}) }),
      select: {
        id: true, siteId: true, payCategoryId: true, hireDate: true,
        adjustedHireDate: true, titleChangeDate: true,
        orientationDate: true, userDate2: true,
        onLeave: true, onLeaveSince: true,
      },
    }),
    db.leaveType.findMany({ where: { isActive: true, tenantId: payPeriod.tenantId } }),
    db.ptoPolicyRule.findMany({
      where: { ptoPolicy: { tenantId: payPeriod.tenantId, isActive: true } },
      include: {
        ptoPolicy: {
          select: {
            isDefault:                  true,
            rateMode:                   true,
            serviceMonthBasis:          true,
            postingAnchorDate:          true,
            posting1Freq:               true,
            posting1Month:              true,
            posting1Day:                true,
            dualPosting:                true,
            posting2Freq:               true,
            posting2Month:              true,
            posting2Day:                true,
            balanceReset:               true,
            resetMonth:                 true,
            resetDay:                   true,
            carryOverEnabled:           true,
            carryOverRespectMaxBalance: true,
          },
        },
      },
    }),
    db.sitePtoPolicy.findMany({ where: { site: { tenantId: payPeriod.tenantId } } }),
    db.payCategoryPtoPolicy.findMany({
      where: { payCategory: { tenantId: payPeriod.tenantId } },
      include: { ptoPolicy: { select: { id: true, rules: { select: { leaveTypeId: true } } } } },
    }),
  ]);

  // Sum of ACCRUAL ledger entries already posted this year — used to enforce the annual cap
  const accrualSums = await db.leaveAccrualLedger.groupBy({
    by: ["employeeId", "leaveTypeId"],
    where: {
      action: "ACCRUAL",
      payPeriodEnd: { gte: yearStart, lt: yearEnd },
      employeeId: { in: employees.map((e) => e.id) },
    },
    _sum: { deltaSeconds: true },
  });

  // "employeeId:leaveTypeId" → total minutes already accrued this year
  const accrualSumMap = new Map(
    accrualSums.map((s) => [`${s.employeeId}:${s.leaveTypeId}`, s._sum.deltaSeconds ?? 0])
  );

  // Employees whose balance was already reset this year — prevents double-reset on re-run
  const yearResets = await db.leaveAccrualLedger.findMany({
    where: {
      action: "BALANCE_RESET",
      payPeriodEnd: { gte: yearStart, lt: yearEnd },
      employeeId: { in: employees.map((e) => e.id) },
    },
    select: { employeeId: true, leaveTypeId: true },
  });
  const alreadyResetThisYear = new Set(
    yearResets.map((r) => `${r.employeeId}:${r.leaveTypeId}`)
  );

  // ruleMap: "policyId:leaveTypeId" → sorted tier list (ascending minTenureMonths)
  const ruleMap = new Map<string, typeof rules>();
  // policyConfigMap: policyId → posting schedule config
  const policyConfigMap = new Map<string, (typeof rules)[number]["ptoPolicy"]>();
  for (const r of rules) {
    const k = `${r.ptoPolicyId}:${r.leaveTypeId}`;
    const list = ruleMap.get(k) ?? [];
    list.push(r);
    ruleMap.set(k, list);
    if (!policyConfigMap.has(r.ptoPolicyId)) {
      policyConfigMap.set(r.ptoPolicyId, r.ptoPolicy);
    }
  }
  for (const list of ruleMap.values()) list.sort((a, b) => a.minTenureMonths - b.minTenureMonths);
  const sitePolicyMap = new Map(
    siteLinks.map((s) => [`${s.siteId}:${s.leaveTypeId}`, s.ptoPolicyId])
  );
  // payCategoryId:leaveTypeId → ptoPolicyId (first policy in category that covers this leave type)
  const catPolicyMap = new Map<string, string>();
  for (const link of catPolicyLinks) {
    for (const rule of link.ptoPolicy.rules) {
      const k = `${link.payCategoryId}:${rule.leaveTypeId}`;
      if (!catPolicyMap.has(k)) catPolicyMap.set(k, link.ptoPolicyId);
    }
  }
  // defaultPolicyId per leave type (from the isDefault policy's rules)
  const defaultPolicyByLeaveType = new Map<string, string>();
  for (const r of rules) {
    if (r.ptoPolicy.isDefault) defaultPolicyByLeaveType.set(r.leaveTypeId, r.ptoPolicyId);
  }

  for (const employee of employees) {
    for (const leaveType of leaveTypes) {
      // Resolve which policy applies, then find the matching tenure tier
      const policyId =
        (employee.payCategoryId ? catPolicyMap.get(`${employee.payCategoryId}:${leaveType.id}`) : undefined) ??
        sitePolicyMap.get(`${employee.siteId}:${leaveType.id}`) ??
        defaultPolicyByLeaveType.get(leaveType.id);
      const tiers = policyId ? (ruleMap.get(`${policyId}:${leaveType.id}`) ?? []) : [];

      // Resolve the basis date used for tenure and annual-hire triggers
      const pConfig = policyId ? policyConfigMap.get(policyId) : null;
      const basis: ServiceMonthBasis = pConfig?.serviceMonthBasis ?? "HIRE_DATE";
      const basisRaw =
        basis === "ADJUSTED_HIRE_DATE" ? (employee.adjustedHireDate ?? employee.hireDate) :
        basis === "TITLE_CHANGE_DATE"  ? (employee.titleChangeDate  ?? employee.hireDate) :
        basis === "ORIENTATION_DATE"   ? (employee.orientationDate  ?? employee.hireDate) :
        basis === "USER_DATE_2"        ? (employee.userDate2        ?? employee.hireDate) :
        employee.hireDate;
      const empBasisDate = parseUtcDate(basisRaw);
      // Cycle anchor: use the policy's postingAnchorDate when set (all employees share the same
      // cycle phase), otherwise fall back to the individual hire-basis date.
      const cycleAnchor = pConfig?.postingAnchorDate ? parseUtcDate(pConfig.postingAnchorDate) : empBasisDate;

      // Don't post for periods that end before the employee's basis date.
      if (ppEndIncl < empBasisDate) continue;

      const tenureMonths = serviceMonths(payPeriod.endDate, basisRaw);
      const rule = tiers.find(
        (t) =>
          t.minTenureMonths <= tenureMonths &&
          (t.maxTenureMonths === null || tenureMonths < t.maxTenureMonths)
      ) ?? null;

      // Effective annual hours = base + longevity bonus (earnedHoursPerYear × complete years of tenure)
      const tenureYears = Math.floor(tenureMonths / 12);
      const effectiveAnnualHours = rule
        ? rule.annualHours + tenureYears * rule.earnedHoursPerYear
        : 0;

      // Policies with a non-PER_PAY_PERIOD schedule are handled by runDailyAccruals — skip here.
      if (effectiveAnnualHours > 0 && pConfig && pConfig.posting1Freq !== "PER_PAY_PERIOD") continue;

      // Check whether this pay period triggers a posting under the policy's schedule.
      // Flat-fallback accruals (effectiveAnnualHours === 0) always post per pay period.
      const rateMode: AccrualRateMode = pConfig?.rateMode ?? "YEARLY";
      let activeFreq: AccrualPostingFreq = "PER_PAY_PERIOD";

      let postingCount = 1;
      if (effectiveAnnualHours > 0 && pConfig) {
        const p1count = postingTriggered(
          pConfig.posting1Freq, pConfig.posting1Month, pConfig.posting1Day,
          ppStart, ppEndIncl, cycleAnchor, empBasisDate
        );
        const p2count =
          pConfig.dualPosting && pConfig.posting2Freq != null
            ? postingTriggered(
                pConfig.posting2Freq, pConfig.posting2Month, pConfig.posting2Day,
                ppStart, ppEndIncl, cycleAnchor, empBasisDate
              )
            : 0;

        if (!p1count && !p2count) continue;
        activeFreq = p1count ? pConfig.posting1Freq : pConfig.posting2Freq!;
        postingCount = p1count || p2count;
      }

      // Check if the reset date falls within this pay period
      const isResetPeriod = !!(
        pConfig?.balanceReset &&
        pConfig.resetMonth != null && pConfig.resetDay != null &&
        [ppStart.getFullYear(), ppEndIncl.getFullYear()].some((yr) => {
          const d = new Date(yr, pConfig.resetMonth! - 1, pConfig.resetDay!);
          return d >= ppStart && d <= ppEndIncl;
        })
      );

      // Carry-over: if this is the first accrual of the year, seed the opening balance
      // from the previous year's unused minutes (capped by carryOverHours; null = unlimited).
      // Skipped on reset periods — the balance resets to 0 so carry-over is irrelevant.
      const balanceKey = { employeeId: employee.id, leaveTypeId: leaveType.id, accrualYear };
      const existingThisYear = await db.leaveBalance.findUnique({
        where: { employeeId_leaveTypeId_accrualYear: balanceKey },
        select: { id: true },
      });

      let openingCarryOver = 0;
      if (!existingThisYear && rule && !isResetPeriod) {
        const prevYear = await db.leaveBalance.findUnique({
          where: {
            employeeId_leaveTypeId_accrualYear: {
              employeeId: employee.id,
              leaveTypeId: leaveType.id,
              accrualYear: accrualYear - 1,
            },
          },
          select: { balanceSeconds: true },
        });
        if (prevYear && prevYear.balanceSeconds > 0 && pConfig?.carryOverEnabled !== false) {
          const capSeconds = rule.carryOverHours != null ? hoursToSeconds(rule.carryOverHours) : null;
          openingCarryOver = capSeconds != null
            ? Math.min(prevYear.balanceSeconds, capSeconds)
            : prevYear.balanceSeconds;
        }
      }

      // Get or create the balance row for this employee/leaveType/year
      const existing = await db.leaveBalance.upsert({
        where: { employeeId_leaveTypeId_accrualYear: balanceKey },
        update: {},
        create: {
          employeeId: employee.id,
          leaveTypeId: leaveType.id,
          accrualYear,
          balanceSeconds: openingCarryOver,
          usedSeconds: 0,
        },
      });

      // Write a carry-over ledger entry the first time this year's row is created
      if (!existingThisYear && openingCarryOver > 0) {
        await db.leaveAccrualLedger.create({
          data: {
            employeeId: employee.id,
            leaveTypeId: leaveType.id,
            action: "ADJUSTMENT",
            deltaSeconds: openingCarryOver,
            balanceAfterSeconds: openingCarryOver,
          },
        });
      }

      // Balance reset: zero the balance, then restore carry-over up to the policy limit.
      // e.g. carry-over = 5 hrs → employee finishes the reset with 5 hrs available.
      // Only fires once per year (alreadyResetThisYear prevents double-reset on re-run).
      const resetKey = `${employee.id}:${leaveType.id}`;
      let balanceAfterReset = existing.balanceSeconds;
      if (isResetPeriod && !alreadyResetThisYear.has(resetKey)) {
        const coSeconds = rule?.carryOverHours != null ? hoursToSeconds(rule.carryOverHours) : null;
        const resetCarryOver = pConfig?.carryOverEnabled === false
          ? 0
          : coSeconds != null
            ? Math.min(existing.balanceSeconds, coSeconds)
            : existing.balanceSeconds; // unlimited carry-over = preserve full balance
        if (existing.balanceSeconds > 0) {
          await db.$transaction([
            db.leaveBalance.update({ where: { id: existing.id }, data: { balanceSeconds: 0 } }),
            db.leaveAccrualLedger.create({
              data: {
                employeeId: employee.id, leaveTypeId: leaveType.id,
                action: "BALANCE_RESET",
                deltaSeconds: -existing.balanceSeconds, balanceAfterSeconds: 0,
                payPeriodEnd: payPeriod.endDate,
              },
            }),
          ]);
        }
        if (resetCarryOver > 0) {
          const targetLtId = rule?.carryOverToLeaveTypeId ?? null;
          if (targetLtId && targetLtId !== leaveType.id) {
            // Carry over into a different leave type bucket
            const targetBalance = await db.leaveBalance.upsert({
              where: { employeeId_leaveTypeId_accrualYear: { employeeId: employee.id, leaveTypeId: targetLtId, accrualYear } },
              update: {},
              create: { employeeId: employee.id, leaveTypeId: targetLtId, accrualYear, balanceSeconds: 0, usedSeconds: 0 },
            });
            // If carryOverRespectMaxBalance, clamp to the destination's max balance
            let actualCarryOver = resetCarryOver;
            if (pConfig?.carryOverRespectMaxBalance) {
              const destPolicyId =
                (employee.payCategoryId ? catPolicyMap.get(`${employee.payCategoryId}:${targetLtId}`) : undefined) ??
                sitePolicyMap.get(`${employee.siteId}:${targetLtId}`) ??
                defaultPolicyByLeaveType.get(targetLtId);
              const destTiers = destPolicyId ? (ruleMap.get(`${destPolicyId}:${targetLtId}`) ?? []) : [];
              const destRule = destTiers.find(
                (t) => t.minTenureMonths <= tenureMonths && (t.maxTenureMonths === null || tenureMonths < t.maxTenureMonths)
              ) ?? null;
              if (destRule?.maxBalanceHours != null) {
                const destMaxSeconds = hoursToSeconds(destRule.maxBalanceHours);
                actualCarryOver = Math.max(0, Math.min(resetCarryOver, destMaxSeconds - targetBalance.balanceSeconds));
              }
            }
            if (actualCarryOver > 0) {
              const newTargetBalance = targetBalance.balanceSeconds + actualCarryOver;
              await db.$transaction([
                db.leaveBalance.update({ where: { id: targetBalance.id }, data: { balanceSeconds: newTargetBalance } }),
                db.leaveAccrualLedger.create({
                  data: {
                    employeeId: employee.id, leaveTypeId: targetLtId,
                    action: "CARRY_OVER",
                    deltaSeconds: actualCarryOver, balanceAfterSeconds: newTargetBalance,
                    payPeriodEnd: payPeriod.endDate,
                  },
                }),
              ]);
            }
            balanceAfterReset = 0;
          } else {
            await db.$transaction([
              db.leaveBalance.update({ where: { id: existing.id }, data: { balanceSeconds: resetCarryOver } }),
              db.leaveAccrualLedger.create({
                data: {
                  employeeId: employee.id, leaveTypeId: leaveType.id,
                  action: "CARRY_OVER",
                  deltaSeconds: resetCarryOver, balanceAfterSeconds: resetCarryOver,
                  payPeriodEnd: payPeriod.endDate,
                },
              }),
            ]);
            balanceAfterReset = resetCarryOver;
          }
        } else {
          balanceAfterReset = 0;
        }
        alreadyResetThisYear.add(resetKey);
      }

      // On leave by the period's last day: nothing posts, after the reset and
      // carry over above (12/02). ppEndIncl is that day at local midnight.
      const lastDay = `${ppEndIncl.getFullYear()}-${String(ppEndIncl.getMonth() + 1).padStart(2, "0")}-${String(ppEndIncl.getDate()).padStart(2, "0")}`;
      if (onLeaveAt(employee, lastDay)) continue;

      // Compute posting rate in minutes.
      // In PER_POSTING mode the stored value IS the per-posting amount, so there
      // is no meaningful yearly cap — the posting frequency controls cadence.
      let rate: number;
      const annualCapSeconds =
        effectiveAnnualHours > 0 && rateMode === "YEARLY"
          ? hoursToSeconds(effectiveAnnualHours)
          : null;

      if (effectiveAnnualHours > 0) {
        rate = computeRate(activeFreq, rateMode, effectiveAnnualHours, ppy) * postingCount;
      } else {
        // Flat LeaveType fallback (backward compat) — always posts per pay period
        rate = leaveType.accrualRateMinutes * 60;
      }

      if (rate <= 0) continue;

      // Enforce annual cap — don't accrue beyond hoursPerYear for the year
      if (annualCapSeconds !== null) {
        const alreadyAccrued = accrualSumMap.get(`${employee.id}:${leaveType.id}`) ?? 0;
        if (alreadyAccrued >= annualCapSeconds) continue;
        rate = Math.min(rate, annualCapSeconds - alreadyAccrued);
      }

      // Use post-reset balance as the starting point for this accrual
      const currentBalance = balanceAfterReset;
      const cap = rule?.maxBalanceHours != null
        ? hoursToSeconds(rule.maxBalanceHours)
        : leaveType.maxBalanceMinutes != null ? leaveType.maxBalanceMinutes * 60 : null;
      const newBalance = cap !== null
        ? Math.min(currentBalance + rate, cap)
        : currentBalance + rate;

      const actualDelta = newBalance - currentBalance;
      if (actualDelta <= 0) continue;

      await db.$transaction([
        db.leaveBalance.update({
          where: { id: existing.id },
          data: { balanceSeconds: newBalance },
        }),
        db.leaveAccrualLedger.create({
          data: {
            employeeId: employee.id,
            leaveTypeId: leaveType.id,
            action: "ACCRUAL",
            deltaSeconds: actualDelta,
            balanceAfterSeconds: newBalance,
            payPeriodEnd: payPeriod.endDate,
          },
        }),
      ]);
    }
  }
}

/**
 * Post accruals for every active employee × active leave type for a single calendar day.
 * Called by the daily cron job. Skips PER_PAY_PERIOD policies (handled by postAccruals on lock).
 *
 * Idempotent: if an ACCRUAL ledger entry already exists with payPeriodEnd = runDate for a given
 * (employeeId, leaveTypeId) pair, that pair is skipped — safe to re-run if the cron fires twice.
 */
export async function runDailyAccruals(runDate?: Date): Promise<{ posted: number }> {
  const today = runDate ?? new Date();
  // Normalize to UTC calendar date so it matches how dates are stored in the DB
  const postingDate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));

  // Single-day window for postingTriggered (ppStart = ppEndIncl = today)
  const ppDay = parseUtcDate(postingDate);

  const accrualYear = getYear(postingDate);
  const yearStart = new Date(`${accrualYear}-01-01T00:00:00Z`);
  const yearEnd   = new Date(`${accrualYear + 1}-01-01T00:00:00Z`);

  const [employees, leaveTypes, rules, siteLinks, catPolicyLinks] = await Promise.all([
    db.employee.findMany({
      where: withoutVisitors({ isActive: true }),
      select: {
        id: true, siteId: true, tenantId: true, payCategoryId: true, hireDate: true,
        adjustedHireDate: true, titleChangeDate: true,
        orientationDate: true, userDate2: true,
        onLeave: true, onLeaveSince: true,
      },
    }),
    db.leaveType.findMany({ where: { isActive: true } }),
    db.ptoPolicyRule.findMany({
      where: { ptoPolicy: { isActive: true } },
      include: {
        ptoPolicy: {
          select: {
            tenantId:                   true,
            isDefault:                  true,
            rateMode:                   true,
            serviceMonthBasis:          true,
            postingAnchorDate:          true,
            posting1Freq:               true,
            posting1Month:              true,
            posting1Day:                true,
            dualPosting:                true,
            posting2Freq:               true,
            posting2Month:              true,
            posting2Day:                true,
            balanceReset:               true,
            resetMonth:                 true,
            resetDay:                   true,
            carryOverEnabled:           true,
            carryOverRespectMaxBalance: true,
            waitingPeriodMonths:        true,
          },
        },
      },
    }),
    db.sitePtoPolicy.findMany({}),
    db.payCategoryPtoPolicy.findMany({
      include: { ptoPolicy: { select: { id: true, rules: { select: { leaveTypeId: true } } } } },
    }),
  ]);

  const employeeIds = employees.map((e) => e.id);

  // Annual cap: sum all ACCRUAL entries this year (pay-period-locked + daily-cron entries combined)
  const accrualSums = await db.leaveAccrualLedger.groupBy({
    by: ["employeeId", "leaveTypeId"],
    where: {
      action: "ACCRUAL",
      payPeriodEnd: { gte: yearStart, lt: yearEnd },
      employeeId: { in: employeeIds },
    },
    _sum: { deltaSeconds: true },
  });
  const accrualSumMap = new Map(
    accrualSums.map((s) => [`${s.employeeId}:${s.leaveTypeId}`, s._sum.deltaSeconds ?? 0])
  );

  // Dedup: find any ACCRUAL entries already posted on today's date — skip those pairs
  const todayPostings = await db.leaveAccrualLedger.findMany({
    where: {
      action: "ACCRUAL",
      payPeriodEnd: postingDate,
      employeeId: { in: employeeIds },
    },
    select: { employeeId: true, leaveTypeId: true },
  });
  const alreadyPostedToday = new Set(
    todayPostings.map((p) => `${p.employeeId}:${p.leaveTypeId}`)
  );

  // Balance-reset dedup: employees whose balance was already reset this year
  const yearResets = await db.leaveAccrualLedger.findMany({
    where: {
      action: "BALANCE_RESET",
      payPeriodEnd: { gte: yearStart, lt: yearEnd },
      employeeId: { in: employeeIds },
    },
    select: { employeeId: true, leaveTypeId: true },
  });
  const alreadyResetThisYear = new Set(
    yearResets.map((r) => `${r.employeeId}:${r.leaveTypeId}`)
  );
  // Carry overs already made into this year (CARRY_OVER, dated in the year).
  const yearCarries = await db.leaveAccrualLedger.findMany({
    where: {
      action: "CARRY_OVER",
      payPeriodEnd: { gte: yearStart, lt: yearEnd },
      employeeId: { in: employeeIds },
    },
    select: { employeeId: true, leaveTypeId: true },
  });
  const carriedThisYear = new Set(
    yearCarries.map((r) => `${r.employeeId}:${r.leaveTypeId}`)
  );

  // Build lookup maps
  const ruleMap = new Map<string, typeof rules>();
  const policyConfigMap = new Map<string, (typeof rules)[number]["ptoPolicy"]>();
  for (const r of rules) {
    const k = `${r.ptoPolicyId}:${r.leaveTypeId}`;
    const list = ruleMap.get(k) ?? [];
    list.push(r);
    ruleMap.set(k, list);
    if (!policyConfigMap.has(r.ptoPolicyId)) {
      policyConfigMap.set(r.ptoPolicyId, r.ptoPolicy);
    }
  }
  for (const list of ruleMap.values()) list.sort((a, b) => a.minTenureMonths - b.minTenureMonths);

  const sitePolicyMap = new Map(
    siteLinks.map((s) => [`${s.siteId}:${s.leaveTypeId}`, s.ptoPolicyId])
  );
  // payCategoryId:leaveTypeId → ptoPolicyId (first policy in category that covers this leave type)
  const catPolicyMap = new Map<string, string>();
  for (const link of catPolicyLinks) {
    for (const rule of link.ptoPolicy.rules) {
      const k = `${link.payCategoryId}:${rule.leaveTypeId}`;
      if (!catPolicyMap.has(k)) catPolicyMap.set(k, link.ptoPolicyId);
    }
  }
  // Default policy scoped per tenant + leave type
  const defaultPolicyMap = new Map<string, string>();
  for (const r of rules) {
    if (r.ptoPolicy.isDefault) {
      defaultPolicyMap.set(`${r.ptoPolicy.tenantId}:${r.leaveTypeId}`, r.ptoPolicyId);
    }
  }

  let posted = 0;

  for (const employee of employees) {
    for (const leaveType of leaveTypes) {
      // Enforce tenant isolation — only pair same-tenant employees with leave types
      if (leaveType.tenantId !== employee.tenantId) continue;

      // Dedup: skip if already posted today for this employee/leaveType
      if (alreadyPostedToday.has(`${employee.id}:${leaveType.id}`)) continue;

      const policyId =
        (employee.payCategoryId ? catPolicyMap.get(`${employee.payCategoryId}:${leaveType.id}`) : undefined) ??
        sitePolicyMap.get(`${employee.siteId}:${leaveType.id}`) ??
        defaultPolicyMap.get(`${employee.tenantId}:${leaveType.id}`);

      const tiers = policyId ? (ruleMap.get(`${policyId}:${leaveType.id}`) ?? []) : [];
      const pConfig = policyId ? policyConfigMap.get(policyId) : null;

      // Only process non-PER_PAY_PERIOD policies — PER_PAY_PERIOD is handled by postAccruals
      if (!pConfig || pConfig.posting1Freq === "PER_PAY_PERIOD") continue;

      // Resolve basis date
      const basis: ServiceMonthBasis = pConfig.serviceMonthBasis ?? "HIRE_DATE";
      const basisRaw =
        basis === "ADJUSTED_HIRE_DATE" ? (employee.adjustedHireDate ?? employee.hireDate) :
        basis === "TITLE_CHANGE_DATE"  ? (employee.titleChangeDate  ?? employee.hireDate) :
        basis === "ORIENTATION_DATE"   ? (employee.orientationDate  ?? employee.hireDate) :
        basis === "USER_DATE_2"        ? (employee.userDate2        ?? employee.hireDate) :
        employee.hireDate;
      const empBasisDate = parseUtcDate(basisRaw);
      // Cycle anchor: use the policy's postingAnchorDate when set (all employees share the same
      // cycle phase), otherwise fall back to the individual hire-basis date.
      const cycleAnchor = pConfig.postingAnchorDate ? parseUtcDate(pConfig.postingAnchorDate) : empBasisDate;

      // Don't post before the employee's basis date. Months of service can
      // read 0 for a day a few weeks before hire, so a cycle landing then would
      // match the minTenureMonths = 0 tier without this guard.
      if (ppDay < empBasisDate) continue;

      const tenureMonths = serviceMonths(postingDate, basisRaw);
      const rule = tiers.find(
        (t) =>
          t.minTenureMonths <= tenureMonths &&
          (t.maxTenureMonths === null || tenureMonths < t.maxTenureMonths)
      ) ?? null;

      const tenureYears = Math.floor(tenureMonths / 12);
      const effectiveAnnualHours = rule
        ? rule.annualHours + tenureYears * rule.earnedHoursPerYear
        : 0;

      // Check whether today is the balance reset date for this policy
      const isResetDay = !!(
        pConfig.balanceReset &&
        pConfig.resetMonth != null && pConfig.resetDay != null &&
        ppDay.getMonth() + 1 === pConfig.resetMonth &&
        ppDay.getDate() === pConfig.resetDay
      );

      // No flat-fallback in the daily cron — that path belongs to PER_PAY_PERIOD.
      // Still proceed if it's a reset day so the balance gets zeroed even without an accrual.
      if (effectiveAnnualHours <= 0 && !isResetDay) continue;

      // Check whether today triggers a posting under this policy's schedule
      let activeFreq: AccrualPostingFreq | null = null;
      let postingCount = 0;
      if (effectiveAnnualHours > 0) {
        const p1count = postingTriggered(
          pConfig.posting1Freq, pConfig.posting1Month, pConfig.posting1Day,
          ppDay, ppDay, cycleAnchor, empBasisDate
        );
        const p2count =
          pConfig.dualPosting && pConfig.posting2Freq != null
            ? postingTriggered(
                pConfig.posting2Freq, pConfig.posting2Month, pConfig.posting2Day,
                ppDay, ppDay, cycleAnchor, empBasisDate
              )
            : 0;
        if (p1count || p2count) {
          activeFreq = p1count ? pConfig.posting1Freq : pConfig.posting2Freq!;
          postingCount = p1count || p2count;
        }
      }

      // A new hire's waiting period (waitingPeriodMonths) ends with this posting:
      // a fortnightly policy's first posting after it, a yearly grant's own day
      // (endsWait). Released once: a release already on the ledger since hire
      // means it was given (by an earlier run or by hand).
      const wait = pConfig.waitingPeriodMonths;
      const endsWaitToday = !!wait && effectiveAnnualHours > 0 && endsWait(basisRaw, wait, postingDate, pConfig.posting1Freq);
      let waitReleased = false;
      if (endsWaitToday) {
        waitReleased = !!(await db.leaveAccrualLedger.findFirst({
          where: { employeeId: employee.id, leaveTypeId: leaveType.id, note: { startsWith: WAIT_RELEASE_NOTE }, payPeriodEnd: { gte: utcDayOf(basisRaw) } },
          select: { id: true },
        }));
        // A yearly grant (NJ Sick) is given on the day the wait ends, not only on its own date.
        if (!postingCount && !waitReleased && CYCLE_DAYS[pConfig.posting1Freq] == null) {
          activeFreq = pConfig.posting1Freq;
          postingCount = 1;
        }
      }
      const releasing = endsWaitToday && !waitReleased && postingCount > 0;
      const accrualFires = postingCount > 0;

      if (!accrualFires && !isResetDay) continue;

      const rateMode: AccrualRateMode = pConfig.rateMode ?? "YEARLY";

      // The year is opened once per person and leave type: by its reset, its
      // carry over or its first accrual. It used to be "this year's row does
      // not exist yet", but approving leave dated next year creates that row
      // early, and then the carry over never came. Last year's balance is
      // read only for a year not yet opened.
      const balanceKey = { employeeId: employee.id, leaveTypeId: leaveType.id, accrualYear };
      const pairKey = `${employee.id}:${leaveType.id}`;
      const yearOpened = alreadyResetThisYear.has(pairKey) || carriedThisYear.has(pairKey) || accrualSumMap.has(pairKey);
      const prevYearSeconds = yearOpened
        ? 0
        : (await db.leaveBalance.findUnique({
            where: {
              employeeId_leaveTypeId_accrualYear: {
                employeeId: employee.id,
                leaveTypeId: leaveType.id,
                accrualYear: accrualYear - 1,
              },
            },
            select: { balanceSeconds: true },
          }))?.balanceSeconds ?? 0;

      // Carry-over on the year's first accrual. On a reset day the reset below
      // makes it instead.
      let openingCarryOver = 0;
      if (!yearOpened && rule && !isResetDay && prevYearSeconds > 0 && pConfig?.carryOverEnabled !== false) {
        const capSeconds = rule.carryOverHours != null ? hoursToSeconds(rule.carryOverHours) : null;
        openingCarryOver = capSeconds != null ? Math.min(prevYearSeconds, capSeconds) : prevYearSeconds;
      }

      // Added to whatever the row already holds (leave approved ahead of the year).
      const existing = await db.leaveBalance.upsert({
        where: { employeeId_leaveTypeId_accrualYear: balanceKey },
        update: openingCarryOver > 0 ? { balanceSeconds: { increment: openingCarryOver } } : {},
        create: {
          employeeId: employee.id,
          leaveTypeId: leaveType.id,
          accrualYear,
          balanceSeconds: openingCarryOver,
          usedSeconds: 0,
        },
      });

      if (openingCarryOver > 0) {
        await db.leaveAccrualLedger.create({
          data: {
            employeeId: employee.id,
            leaveTypeId: leaveType.id,
            action: "CARRY_OVER",
            deltaSeconds: openingCarryOver,
            balanceAfterSeconds: existing.balanceSeconds,
            payPeriodEnd: postingDate,
          },
        });
        carriedThisYear.add(pairKey);
      }

      // Balance reset: zero the balance, then restore carry-over up to the policy limit.
      // e.g. carry-over = 5 hrs → employee finishes the reset with 5 hrs available.
      // Only fires once per year (alreadyResetThisYear prevents double-reset on re-run).
      const resetKey = `${employee.id}:${leaveType.id}`;
      let balanceAfterReset = existing.balanceSeconds;
      if (isResetDay && !alreadyResetThisYear.has(resetKey)) {
        // A reset that opens the year (January 1) resets last year's balance:
        // this year's row was only just opened, and resetting it carried over
        // nothing, so every carried hour was lost on New Year's Day. Last
        // year's row is left as it was, for the record; whatever this year's
        // row already holds (leave approved ahead) stays and the carry adds
        // to it. A reset later in the year resets this year's row, as before.
        const startsYear = !yearOpened;
        const sourceSeconds = startsYear ? prevYearSeconds : existing.balanceSeconds;
        const coSeconds = rule?.carryOverHours != null ? hoursToSeconds(rule.carryOverHours) : null;
        const resetCarryOver = pConfig?.carryOverEnabled === false
          ? 0
          : coSeconds != null
            ? Math.min(sourceSeconds, coSeconds)
            : sourceSeconds; // unlimited carry-over = preserve full balance
        if (sourceSeconds > 0) {
          await db.$transaction([
            ...(startsYear ? [] : [db.leaveBalance.update({ where: { id: existing.id }, data: { balanceSeconds: 0 } })]),
            db.leaveAccrualLedger.create({
              data: {
                employeeId: employee.id, leaveTypeId: leaveType.id,
                action: "BALANCE_RESET",
                deltaSeconds: -sourceSeconds, balanceAfterSeconds: startsYear ? existing.balanceSeconds : 0,
                payPeriodEnd: postingDate,
              },
            }),
          ]);
        }
        if (resetCarryOver > 0) {
          const targetLtId = rule?.carryOverToLeaveTypeId ?? null;
          if (targetLtId && targetLtId !== leaveType.id) {
            // Carry over into a different leave type bucket
            const targetBalance = await db.leaveBalance.upsert({
              where: { employeeId_leaveTypeId_accrualYear: { employeeId: employee.id, leaveTypeId: targetLtId, accrualYear } },
              update: {},
              create: { employeeId: employee.id, leaveTypeId: targetLtId, accrualYear, balanceSeconds: 0, usedSeconds: 0 },
            });
            // If carryOverRespectMaxBalance, clamp to the destination's max balance
            let actualCarryOver = resetCarryOver;
            if (pConfig?.carryOverRespectMaxBalance) {
              const destPolicyId =
                (employee.payCategoryId ? catPolicyMap.get(`${employee.payCategoryId}:${targetLtId}`) : undefined) ??
                sitePolicyMap.get(`${employee.siteId}:${targetLtId}`) ??
                defaultPolicyMap.get(`${employee.tenantId}:${targetLtId}`);
              const destTiers = destPolicyId ? (ruleMap.get(`${destPolicyId}:${targetLtId}`) ?? []) : [];
              const destRule = destTiers.find(
                (t) => t.minTenureMonths <= tenureMonths && (t.maxTenureMonths === null || tenureMonths < t.maxTenureMonths)
              ) ?? null;
              if (destRule?.maxBalanceHours != null) {
                const destMaxSeconds = hoursToSeconds(destRule.maxBalanceHours);
                actualCarryOver = Math.max(0, Math.min(resetCarryOver, destMaxSeconds - targetBalance.balanceSeconds));
              }
            }
            if (actualCarryOver > 0) {
              const newTargetBalance = targetBalance.balanceSeconds + actualCarryOver;
              await db.$transaction([
                db.leaveBalance.update({ where: { id: targetBalance.id }, data: { balanceSeconds: newTargetBalance } }),
                db.leaveAccrualLedger.create({
                  data: {
                    employeeId: employee.id, leaveTypeId: targetLtId,
                    action: "CARRY_OVER",
                    deltaSeconds: actualCarryOver, balanceAfterSeconds: newTargetBalance,
                    payPeriodEnd: postingDate,
                  },
                }),
              ]);
            }
            balanceAfterReset = startsYear ? existing.balanceSeconds : 0;
          } else {
            const afterCarry = startsYear ? existing.balanceSeconds + resetCarryOver : resetCarryOver;
            await db.$transaction([
              db.leaveBalance.update({ where: { id: existing.id }, data: { balanceSeconds: afterCarry } }),
              db.leaveAccrualLedger.create({
                data: {
                  employeeId: employee.id, leaveTypeId: leaveType.id,
                  action: "CARRY_OVER",
                  deltaSeconds: resetCarryOver, balanceAfterSeconds: afterCarry,
                  payPeriodEnd: postingDate,
                },
              }),
            ]);
            balanceAfterReset = afterCarry;
          }
        } else {
          balanceAfterReset = startsYear ? existing.balanceSeconds : 0;
        }
        alreadyResetThisYear.add(resetKey);
      }

      // If no accrual fires today (reset-only day), we're done for this pair
      if (!accrualFires) continue;

      // On leave: nothing posts, after the reset and carry over above (12/02).
      // A new hire's wait ending today still releases what it held: that day
      // does not come again, and the hours were earned before the leave.
      if (onLeaveAt(employee, postingDate.toISOString().slice(0, 10)) && !releasing) continue;

      // ppy is unused for non-PER_PAY_PERIOD freqs (computeRate uses hardcoded divisors)
      let rate = computeRate(activeFreq!, rateMode, effectiveAnnualHours, 0) * postingCount;
      if (rate <= 0) continue;

      // Annual cap (YEARLY mode only — PER_POSTING has no cap by design)
      const annualCapSeconds = rateMode === "YEARLY" ? hoursToSeconds(effectiveAnnualHours) : null;
      if (annualCapSeconds !== null) {
        const alreadyAccrued = accrualSumMap.get(`${employee.id}:${leaveType.id}`) ?? 0;
        if (alreadyAccrued >= annualCapSeconds) continue;
        rate = Math.min(rate, annualCapSeconds - alreadyAccrued);
      }

      // The wait ends: every fortnight since hire comes in with this posting, at
      // its rate, as NovaTime releases what it held. What the 10/22 NovaTime
      // rebuild already wrote as accruals without adding them to the balance
      // (Banchon's six 1.54 h rows, a 40 h Sick row) is released as it stands,
      // so Accrued does not count it twice; the posting brings in the rest.
      let releaseHeld = 0;
      if (releasing) {
        if (CYCLE_DAYS[activeFreq!] != null) {
          const heldPostings = postingTriggered(activeFreq!, null, null, empBasisDate, addDays(ppDay, -1), cycleAnchor, empBasisDate);
          rate += computeRate(activeFreq!, rateMode, effectiveAnnualHours, 0) * heldPostings;
        }
        const onLedger = await db.leaveAccrualLedger.aggregate({
          where: { employeeId: employee.id, leaveTypeId: leaveType.id, action: "ACCRUAL", payPeriodEnd: { gte: utcDayOf(basisRaw), lt: postingDate } },
          _sum: { deltaSeconds: true },
        });
        releaseHeld = Math.min(Math.max(0, onLedger._sum.deltaSeconds ?? 0), rate);
        rate -= releaseHeld;
      }

      // Use post-reset balance as the starting point for this accrual
      const currentBalance = balanceAfterReset;
      const cap = rule?.maxBalanceHours != null
        ? hoursToSeconds(rule.maxBalanceHours)
        : leaveType.maxBalanceMinutes != null ? leaveType.maxBalanceMinutes * 60 : null;
      const newBalance = cap !== null
        ? Math.min(currentBalance + rate + releaseHeld, cap)
        : currentBalance + rate + releaseHeld;

      const totalDelta = newBalance - currentBalance;
      if (totalDelta <= 0) continue;
      // The cap trims the new accrual before the release of what is already earned.
      const releaseDelta = Math.min(releaseHeld, totalDelta);
      const actualDelta = totalDelta - releaseDelta;

      await db.$transaction([
        db.leaveBalance.update({
          where: { id: existing.id },
          data: { balanceSeconds: newBalance },
        }),
        ...(releaseDelta > 0
          ? [db.leaveAccrualLedger.create({
              data: {
                employeeId: employee.id,
                leaveTypeId: leaveType.id,
                action: "ADJUSTMENT",
                deltaSeconds: releaseDelta,
                balanceAfterSeconds: currentBalance + releaseDelta,
                payPeriodEnd: postingDate,
                note: `${WAIT_RELEASE_NOTE}: held since hire`,
              },
            })]
          : []),
        ...(actualDelta > 0
          ? [db.leaveAccrualLedger.create({
              data: {
                employeeId: employee.id,
                leaveTypeId: leaveType.id,
                action: "ACCRUAL",
                deltaSeconds: actualDelta,
                balanceAfterSeconds: newBalance,
                payPeriodEnd: postingDate,
                ...(releasing ? { note: WAIT_RELEASE_NOTE } : {}),
              },
            })]
          : []),
      ]);

      // Keep the in-memory sum accurate for subsequent iterations in the same run
      const key = `${employee.id}:${leaveType.id}`;
      accrualSumMap.set(key, (accrualSumMap.get(key) ?? 0) + actualDelta);
      posted++;
    }
  }

  return { posted };
}

/**
 * The carry over a year will open with for this person and leave type, while
 * that year has not been opened yet (no reset, carry over or accrual dated in
 * it): last year's balance, capped by their policy's carry over limit, or 0.
 * The policy is picked as the nightly run picks it (pay category, then site,
 * then the company default) and the tier by service on January 1. Lets leave
 * dated next year be approved against what the person will have then, not
 * against a year that is empty until it opens.
 */
export async function pendingCarrySeconds(employeeId: string, leaveTypeId: string, year: number): Promise<number> {
  const yearStart = new Date(`${year}-01-01T00:00:00Z`);
  const yearEnd = new Date(`${year + 1}-01-01T00:00:00Z`);
  const opened = await db.leaveAccrualLedger.findFirst({
    where: { employeeId, leaveTypeId, action: { in: ["ACCRUAL", "CARRY_OVER", "BALANCE_RESET"] }, payPeriodEnd: { gte: yearStart, lt: yearEnd } },
    select: { id: true },
  });
  if (opened) return 0;
  const prev = await db.leaveBalance.findUnique({
    where: { employeeId_leaveTypeId_accrualYear: { employeeId, leaveTypeId, accrualYear: year - 1 } },
    select: { balanceSeconds: true },
  });
  if (!prev || prev.balanceSeconds <= 0) return 0;

  const emp = await db.employee.findUnique({
    where: { id: employeeId },
    select: {
      siteId: true, payCategoryId: true, tenantId: true, hireDate: true,
      adjustedHireDate: true, titleChangeDate: true, orientationDate: true, userDate2: true,
    },
  });
  if (!emp) return 0;
  const covers = { isActive: true, rules: { some: { leaveTypeId } } };
  const policyId =
    (emp.payCategoryId
      ? (await db.payCategoryPtoPolicy.findFirst({ where: { payCategoryId: emp.payCategoryId, ptoPolicy: covers }, select: { ptoPolicyId: true } }))?.ptoPolicyId
      : undefined) ??
    (await db.sitePtoPolicy.findFirst({ where: { siteId: emp.siteId, leaveTypeId, ptoPolicy: covers }, select: { ptoPolicyId: true } }))?.ptoPolicyId ??
    (await db.ptoPolicy.findFirst({ where: { tenantId: emp.tenantId, isDefault: true, ...covers }, select: { id: true } }))?.id;
  if (!policyId) return 0;
  const policy = await db.ptoPolicy.findUnique({
    where: { id: policyId },
    select: { carryOverEnabled: true, serviceMonthBasis: true, rules: { where: { leaveTypeId }, orderBy: { minTenureMonths: "asc" } } },
  });
  if (!policy || policy.carryOverEnabled === false) return 0;
  const basis: ServiceMonthBasis = policy.serviceMonthBasis ?? "HIRE_DATE";
  const basisRaw =
    basis === "ADJUSTED_HIRE_DATE" ? (emp.adjustedHireDate ?? emp.hireDate) :
    basis === "TITLE_CHANGE_DATE"  ? (emp.titleChangeDate  ?? emp.hireDate) :
    basis === "ORIENTATION_DATE"   ? (emp.orientationDate  ?? emp.hireDate) :
    basis === "USER_DATE_2"        ? (emp.userDate2        ?? emp.hireDate) :
    emp.hireDate;
  const tenureMonths = serviceMonths(yearStart, basisRaw);
  const rule = policy.rules.find(
    (t) => t.minTenureMonths <= tenureMonths && (t.maxTenureMonths === null || tenureMonths < t.maxTenureMonths),
  );
  if (!rule) return 0;
  return rule.carryOverHours != null ? Math.min(prev.balanceSeconds, hoursToSeconds(rule.carryOverHours)) : prev.balanceSeconds;
}

/**
 * Debit leave balance for an approved request, once.
 * Appends an immutable USAGE ledger entry.
 *
 * <p>HR approval debits, and so does posting when the pay period locks; a
 * request already debited is left alone, or it would come off twice. One
 * reversed since (back to pending, then approved again) is debited again. A leave
 * type that tracks no balance (Bereavement) is not debited at all: it has no
 * balance row, and looking for one used to stop the approval, and the lock,
 * with "Not found". A balance that may go negative but has no row yet starts
 * one at zero.
 */
export async function postLeaveUsage(leaveRequestId: string, tx?: TxClient): Promise<void> {
  if (!tx) return db.$transaction((t) => postLeaveUsage(leaveRequestId, t));

  const request = await tx.leaveRequest.findUniqueOrThrow({
    where: { id: leaveRequestId },
    include: { leaveType: { select: { accrualTracked: true } } },
  });
  if (!request.leaveType.accrualTracked) return;
  if ((await debitedSeconds(tx, leaveRequestId)) > 0) return;

  // NovaTime's own booking of the same days, charged already, steps aside.
  await replaceNovaTimeImports(tx, request, request.reviewedById);

  const accrualYear = getYear(request.startDate);
  const key = { employeeId: request.employeeId, leaveTypeId: request.leaveTypeId, accrualYear };
  const balance = await tx.leaveBalance.upsert({
    where: { employeeId_leaveTypeId_accrualYear: key },
    create: key,
    update: {},
  });

  const delta = -request.durationSeconds;
  const newBalance = balance.balanceSeconds + delta;

  await tx.leaveBalance.update({
    where: { id: balance.id },
    data: {
      balanceSeconds: newBalance,
      usedSeconds: { increment: request.durationSeconds },
    },
  });
  await tx.leaveAccrualLedger.create({
    data: {
      employeeId: request.employeeId,
      leaveTypeId: request.leaveTypeId,
      action: "USAGE",
      deltaSeconds: delta,
      balanceAfterSeconds: newBalance,
      leaveRequestId: request.id,
    },
  });
}

/**
 * What is off the balance for a request now: its debits less what was put
 * back (a reversal is an ADJUSTMENT on the same request).
 */
async function debitedSeconds(client: TxClient | typeof db, leaveRequestId: string): Promise<number> {
  const net = await client.leaveAccrualLedger.aggregate({
    where: { leaveRequestId, action: { in: ["USAGE", "TIMECARD_DEDUCTION", "ADJUSTMENT"] } },
    _sum: { deltaSeconds: true },
  });
  return -(net._sum.deltaSeconds ?? 0);
}

/**
 * Reverse a previously posted leave debit when a request is cancelled.
 * No-ops if the request was never debited (NovaTime's imported leave, which
 * its balances already counted) or was already given back.
 *
 * <p>The debit is the USAGE of an approval or of Add time, or the
 * TIMECARD_DEDUCTION of a pay code change; either is given back.
 */
export async function reverseLeaveUsage(leaveRequestId: string, tx?: TxClient): Promise<void> {
  if (!tx) return db.$transaction((t) => reverseLeaveUsage(leaveRequestId, t));

  const usageEntry = await tx.leaveAccrualLedger.findFirst({
    where: { leaveRequestId, action: { in: ["USAGE", "TIMECARD_DEDUCTION"] } },
    orderBy: { createdAt: "desc" },
  });
  if (!usageEntry) return;
  // Only what is still off: reversing twice used to put the hours back twice.
  const outstanding = await debitedSeconds(tx, leaveRequestId);
  if (outstanding <= 0) return;

  const accrualYear = getYear(
    (await tx.leaveRequest.findUniqueOrThrow({ where: { id: leaveRequestId } })).startDate
  );

  const balance = await tx.leaveBalance.findUniqueOrThrow({
    where: {
      employeeId_leaveTypeId_accrualYear: {
        employeeId: usageEntry.employeeId,
        leaveTypeId: usageEntry.leaveTypeId,
        accrualYear,
      },
    },
  });

  const reversal = outstanding;
  const newBalance = balance.balanceSeconds + reversal;

  await tx.leaveBalance.update({
    where: { id: balance.id },
    data: {
      balanceSeconds: newBalance,
      usedSeconds: { decrement: reversal },
    },
  });
  await tx.leaveAccrualLedger.create({
    data: {
      employeeId: usageEntry.employeeId,
      leaveTypeId: usageEntry.leaveTypeId,
      action: "ADJUSTMENT",
      deltaSeconds: reversal,
      balanceAfterSeconds: newBalance,
      leaveRequestId,
    },
  });
}
