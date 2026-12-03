import { differenceInMonths } from "date-fns";

/**
 * Hours a leave policy will still post this year, for the accruals page's
 * Forecast and, where the policy says the forecast counts toward Available
 * (PtoPolicy.forecastApplyToAvailable), for the Available every screen shows.
 *
 * <p>With the forecast to the end of the year counting toward it, Available
 * is the year's total less what has been used: 120.12 hours on 1/1 for 26
 * postings of 4.62 (Wendelly Marte, 12/02). The ledger and the balance itself
 * still hold only what has posted.
 *
 * <p>Pure, so the accruals page, the dashboard and My Leave work it out the
 * same way; leave-forecast.server reads what it needs.
 */

export type ForecastTier = {
  minTenureMonths: number;
  maxTenureMonths: number | null;
  annualHours: number;
  earnedHoursPerYear: number;
};

type TenureDates = {
  hireDate: Date;
  adjustedHireDate?: Date | null;
  titleChangeDate?: Date | null;
  orientationDate?: Date | null;
  userDate2?: Date | null;
};

/** The date a policy counts tenure from (PtoPolicy.serviceMonthBasis), else the hire date. */
export function tenureBasisDate(serviceMonthBasis: string | null | undefined, e: TenureDates): Date {
  switch (serviceMonthBasis) {
    case "ADJUSTED_HIRE_DATE": return e.adjustedHireDate ?? e.hireDate;
    case "TITLE_CHANGE_DATE":  return e.titleChangeDate ?? e.hireDate;
    case "ORIENTATION_DATE":   return e.orientationDate ?? e.hireDate;
    case "USER_DATE_2":        return e.userDate2 ?? e.hireDate;
    default:                   return e.hireDate;
  }
}

export type ForecastInput = {
  tiers: ForecastTier[];
  rateMode: string;
  postingFreq: string;
  basisDate: Date;
  /** Where a bi-weekly or weekly cycle is counted from (PtoPolicy.postingAnchorDate). */
  cycleAnchor: Date;
  forecastMode: string;
  forecastMonths: number | null;
  /** Minutes posted this year (ACCRUAL and EARNED_ADJUSTMENT). */
  accruedThisYear: number;
  /** Postings this year, for a policy posting per pay period. */
  postingCountThisYear: number;
  /**
   * The pay period end of the latest posting this year, if any. The forecast
   * counts the postings after it: a period that has ended but not posted yet
   * is still to come, not lost between the two.
   */
  lastPostedOn: Date | null;
  today: Date;
};

/**
 * Hours available: the balance, and what is still to post this year where the
 * policy counts it. Approved time is not taken off again: approval already
 * took it off the balance. Time still waiting for approval is not taken off
 * either (12/02): it comes off when HR approves it, and shows beside the
 * balance as pending meanwhile. The accruals page alone took it off, so it
 * disagreed with the dashboard, My Leave and the ledger.
 */
export function availableWithForecast(row: {
  balanceMinutes: number;
  forecastApplyToAvailable: boolean;
  forecastedMinutes: number | null;
}): number {
  const forecast = row.forecastApplyToAvailable && row.forecastedMinutes != null ? row.forecastedMinutes : 0;
  return row.balanceMinutes + forecast;
}

const DAY_MS = 86_400_000;

function utcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Minutes (with any fraction) still to post this year, or over the next N months; null with no tiers. */
export function forecastedMinutes(input: ForecastInput): number | null {
  const { tiers, rateMode, postingFreq, basisDate, cycleAnchor, forecastMode, forecastMonths, today } = input;
  if (tiers.length === 0) return null;

  const year = today.getUTCFullYear();
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInYear = isLeap ? 366 : 365;

  const todayUtc = utcDay(today);
  const yearEndDate = new Date(Date.UTC(year, 11, 31));

  let forecastEndDate: Date;
  if (forecastMode === "MONTHS" && forecastMonths != null) {
    const candidate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + forecastMonths, today.getUTCDate()));
    forecastEndDate = candidate < yearEndDate ? candidate : yearEndDate;
  } else {
    forecastEndDate = yearEndDate;
  }

  if (todayUtc >= forecastEndDate) return 0;

  // From the day after the last posting this year, or the start of the year
  // (or of service) when nothing has posted yet; never before the start of
  // service. A period ended but not yet posted is still ahead.
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const lastPosted = input.lastPostedOn && utcDay(input.lastPostedOn) >= yearStart ? utcDay(input.lastPostedOn) : null;
  const afterLast = lastPosted ? new Date(lastPosted.getTime() + DAY_MS) : yearStart;
  const service = utcDay(basisDate);
  const forecastStart = afterLast > service ? afterLast : service;

  const tenureMonths = differenceInMonths(today, basisDate);
  const tenureYears = Math.floor(tenureMonths / 12);
  const currentTier = tiers.find(
    (t) => t.minTenureMonths <= tenureMonths && (t.maxTenureMonths === null || tenureMonths < t.maxTenureMonths),
  );
  if (!currentTier) return 0;

  const effectiveHours = currentTier.annualHours + tenureYears * currentTier.earnedHoursPerYear;
  if (effectiveHours <= 0) return 0;

  const annualCapMinutes = rateMode === "YEARLY" ? Math.round(effectiveHours * 60) : null;
  const remainingBudget = annualCapMinutes !== null ? Math.max(0, annualCapMinutes - input.accruedThisYear) : null;
  if (remainingBudget !== null && remainingBudget <= 0) return 0;

  function countPostings(from: Date, to: Date): number {
    if (from > to) return 0;
    function countAnchored(period: number): number {
      const aDay = Math.floor(cycleAnchor.getTime() / DAY_MS);
      const fDay = Math.floor(from.getTime() / DAY_MS);
      const tDay = Math.floor(to.getTime() / DAY_MS);
      const firstIdx = Math.ceil((fDay - aDay) / period);
      const firstDay = aDay + firstIdx * period;
      if (firstDay > tDay) return 0;
      return Math.floor((tDay - firstDay) / period) + 1;
    }
    function countCalendar(monthDays: [number, number][]): number {
      let count = 0;
      for (let y = from.getUTCFullYear(); y <= to.getUTCFullYear(); y++) {
        for (const [m, d] of monthDays) {
          const p = new Date(Date.UTC(y, m, d));
          if (p >= from && p <= to) count++;
        }
      }
      return count;
    }
    switch (postingFreq) {
      case "DAILY":          return Math.floor((to.getTime() - from.getTime()) / DAY_MS) + 1;
      case "WEEKLY":         return countAnchored(7);
      case "BI_WEEKLY":      return countAnchored(14);
      case "SEMI_MONTHLY": { const md: [number, number][] = []; for (let m = 0; m < 12; m++) md.push([m, 1], [m, 15]); return countCalendar(md); }
      case "MONTHLY":        return countCalendar(Array.from({ length: 12 }, (_, m) => [m, 1] as [number, number]));
      case "EVERY_2_MONTHS": return countCalendar([[0, 1], [2, 1], [4, 1], [6, 1], [8, 1], [10, 1]]);
      case "QUARTERLY":      return countCalendar([[0, 1], [3, 1], [6, 1], [9, 1]]);
      case "EVERY_4_MONTHS": return countCalendar([[0, 1], [4, 1], [8, 1]]);
      case "SEMI_ANNUALLY":  return countCalendar([[0, 1], [6, 1]]);
      case "ANNUALLY":       return countCalendar([[0, 1]]);
      case "ANNUALLY_HIRE": {
        const anniv = new Date(Date.UTC(today.getUTCFullYear(), basisDate.getUTCMonth(), basisDate.getUTCDate()));
        return anniv >= from && anniv <= to ? 1 : 0;
      }
      default: return 0;
    }
  }

  let minutes: number;

  if (postingFreq === "PER_PAY_PERIOD") {
    if (rateMode === "PER_POSTING") {
      // The postings left, at the pace of those so far this year.
      const elapsedDays = Math.max(1, Math.floor((todayUtc.getTime() - yearStart.getTime()) / DAY_MS));
      const remainingDays = Math.max(0, Math.floor((forecastEndDate.getTime() - todayUtc.getTime()) / DAY_MS));
      const remainingPostings = Math.round(input.postingCountThisYear * (remainingDays / elapsedDays));
      minutes = remainingPostings * effectiveHours * 60;
    } else if (rateMode === "YEARLY") {
      const daysRemaining = Math.max(0, Math.floor((forecastEndDate.getTime() - todayUtc.getTime()) / DAY_MS));
      minutes = Math.round((effectiveHours * 60) / daysInYear * daysRemaining);
    } else {
      return null;
    }
  } else {
    const postings = countPostings(forecastStart, forecastEndDate);
    const annualMins = effectiveHours * 60;
    // A posting's own hours, not rounded to the minute: leave is kept to the
    // second, and 26 postings of 4.62 are 120.12 hours, where 277 whole
    // minutes each made them 120.03.
    const ratePerPosting =
      rateMode === "PER_POSTING"
        ? annualMins
        : (() => {
            switch (postingFreq) {
              case "DAILY":          return Math.round(annualMins / 365);
              case "WEEKLY":         return Math.round(annualMins / 52);
              case "BI_WEEKLY":      return Math.round(annualMins / 26);
              case "SEMI_MONTHLY":   return Math.round(annualMins / 24);
              case "MONTHLY":        return Math.round(annualMins / 12);
              case "EVERY_2_MONTHS": return Math.round(annualMins / 6);
              case "QUARTERLY":      return Math.round(annualMins / 4);
              case "EVERY_4_MONTHS": return Math.round(annualMins / 3);
              case "SEMI_ANNUALLY":  return Math.round(annualMins / 2);
              default:               return Math.round(annualMins);
            }
          })();
    minutes = postings * ratePerPosting;
  }

  return remainingBudget !== null ? Math.min(minutes, remainingBudget) : minutes;
}
