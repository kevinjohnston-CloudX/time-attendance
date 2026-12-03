import "server-only";
import { db } from "@/lib/db";
import { forecastedMinutes, tenureBasisDate, type ForecastTier } from "@/lib/leave-forecast";
import { onLeaveAt } from "@/lib/engines/accrual-engine";

/**
 * For each leave type whose policy counts its forecast toward Available
 * (PtoPolicy.forecastApplyToAvailable), the minutes still to post this year:
 * what the dashboard and My Leave add to the balance, as the accruals page
 * does, so Available is the year's total less what has been used (12/02).
 *
 * <p>The policy is found as the accrual engine finds it: the person's pay
 * category's, then their site's, then the company default.
 */
export async function forecastsCountingTowardAvailable(
  employeeId: string,
  today: Date = new Date(),
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const employee = await db.employee.findUnique({
    where: { id: employeeId },
    select: {
      tenantId: true, siteId: true, payCategoryId: true,
      hireDate: true, adjustedHireDate: true, titleChangeDate: true, orientationDate: true, userDate2: true,
      onLeave: true, onLeaveSince: true,
    },
  });
  if (!employee) return out;
  // On leave, nothing more posts until they are back (accrual-engine), so
  // nothing is still to come: Available is what they have.
  if (onLeaveAt(employee, today.toISOString().slice(0, 10))) return out;

  const policySelect = {
    id: true,
    isActive: true,
    rateMode: true,
    posting1Freq: true,
    serviceMonthBasis: true,
    postingAnchorDate: true,
    forecastEnabled: true,
    forecastMode: true,
    forecastMonths: true,
    forecastApplyToAvailable: true,
    rules: {
      select: { leaveTypeId: true, minTenureMonths: true, maxTenureMonths: true, annualHours: true, earnedHoursPerYear: true },
      orderBy: { minTenureMonths: "asc" as const },
    },
  };
  type Policy = {
    isActive: boolean; rateMode: string; posting1Freq: string; serviceMonthBasis: string; postingAnchorDate: Date | null;
    forecastEnabled: boolean; forecastMode: string | null; forecastMonths: number | null; forecastApplyToAvailable: boolean;
    rules: (ForecastTier & { leaveTypeId: string })[];
  };

  // Every policy that could apply, in the order the engine prefers them, with
  // or without the setting: a pay category's policy without it still wins
  // over a site's with it, as it is the one that posts.
  const [categoryLinks, siteLinks, defaults] = await Promise.all([
    employee.payCategoryId
      ? db.payCategoryPtoPolicy.findMany({ where: { payCategoryId: employee.payCategoryId }, select: { ptoPolicy: { select: policySelect } } })
      : [],
    db.sitePtoPolicy.findMany({ where: { siteId: employee.siteId }, select: { leaveTypeId: true, ptoPolicy: { select: policySelect } } }),
    db.ptoPolicy.findMany({ where: { tenantId: employee.tenantId, isDefault: true }, select: policySelect }),
  ]);

  const policyFor = new Map<string, Policy>();
  const offer = (leaveTypeId: string, p: Policy) => {
    if (!policyFor.has(leaveTypeId)) policyFor.set(leaveTypeId, p);
  };
  for (const l of categoryLinks) for (const r of l.ptoPolicy.rules) offer(r.leaveTypeId, l.ptoPolicy);
  for (const l of siteLinks) offer(l.leaveTypeId, l.ptoPolicy);
  for (const p of defaults) for (const r of p.rules) offer(r.leaveTypeId, p);

  const applying = [...policyFor.entries()].filter(
    ([, p]) => p.forecastEnabled && p.forecastApplyToAvailable && p.isActive,
  );
  if (applying.length === 0) return out;

  const year = today.getUTCFullYear();
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const yearEnd = new Date(Date.UTC(year + 1, 0, 1));
  const leaveTypeIds = applying.map(([id]) => id);
  const [sums, lastPostings] = await Promise.all([
    db.leaveAccrualLedger.groupBy({
      by: ["leaveTypeId"],
      where: { employeeId, leaveTypeId: { in: leaveTypeIds }, action: { in: ["ACCRUAL", "EARNED_ADJUSTMENT"] }, payPeriodEnd: { gte: yearStart, lt: yearEnd } },
      _sum: { deltaSeconds: true },
      _count: { id: true },
    }),
    db.leaveAccrualLedger.groupBy({
      by: ["leaveTypeId"],
      where: { employeeId, leaveTypeId: { in: leaveTypeIds }, action: "ACCRUAL", payPeriodEnd: { gte: yearStart, lt: yearEnd } },
      _max: { payPeriodEnd: true },
    }),
  ]);
  const sumOf = new Map(sums.map((s) => [s.leaveTypeId, s]));
  const lastOf = new Map(lastPostings.map((s) => [s.leaveTypeId, s._max.payPeriodEnd]));

  for (const [leaveTypeId, p] of applying) {
    const basisDate = tenureBasisDate(p.serviceMonthBasis, employee);
    const minutes = forecastedMinutes({
      tiers: p.rules.filter((r) => r.leaveTypeId === leaveTypeId),
      rateMode: p.rateMode,
      postingFreq: p.posting1Freq,
      basisDate,
      cycleAnchor: p.postingAnchorDate ?? basisDate,
      forecastMode: p.forecastMode ?? "END_OF_YEAR",
      forecastMonths: p.forecastMonths,
      accruedThisYear: (sumOf.get(leaveTypeId)?._sum.deltaSeconds ?? 0) / 60,
      postingCountThisYear: sumOf.get(leaveTypeId)?._count.id ?? 0,
      lastPostedOn: lastOf.get(leaveTypeId) ?? null,
      today,
    });
    if (minutes && minutes > 0) out.set(leaveTypeId, minutes);
  }
  return out;
}
