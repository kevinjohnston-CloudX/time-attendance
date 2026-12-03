import { describe, expect, it } from "vitest";
import { availableWithForecast, forecastedMinutes, tenureBasisDate, type ForecastInput } from "./leave-forecast";

// PTNXGA2 as it is set up: every two weeks from 1/6/2024, tenure from the
// adjusted hire date, 4.62 an hour a posting after five years.
const tiers = [
  { minTenureMonths: 0, maxTenureMonths: 36, annualHours: 3.08, earnedHoursPerYear: 0 },
  { minTenureMonths: 36, maxTenureMonths: 48, annualHours: 4, earnedHoursPerYear: 0 },
  { minTenureMonths: 48, maxTenureMonths: 60, annualHours: 4.31, earnedHoursPerYear: 0 },
  { minTenureMonths: 60, maxTenureMonths: null, annualHours: 4.62, earnedHoursPerYear: 0 },
];
const wendelly = { hireDate: new Date("2023-01-02T05:00:00Z"), adjustedHireDate: new Date("2017-12-04T00:00:00Z") };

const base = (over: Partial<ForecastInput>): ForecastInput => ({
  tiers,
  rateMode: "PER_POSTING",
  postingFreq: "BI_WEEKLY",
  basisDate: tenureBasisDate("ADJUSTED_HIRE_DATE", wendelly),
  cycleAnchor: new Date("2024-01-06T00:00:00Z"),
  forecastMode: "END_OF_YEAR",
  forecastMonths: null,
  accruedThisYear: 0,
  postingCountThisYear: 0,
  lastPostedOn: null,
  today: new Date("2026-12-02T15:00:00Z"),
  ...over,
});

const hours = (m: number | null) => Math.round(((m ?? 0) / 60) * 100) / 100;

describe("PTO still to earn this year (Wendelly Marte, 12/02)", () => {
  it("counts tenure from the adjusted hire date when the policy says so", () => {
    expect(tenureBasisDate("ADJUSTED_HIRE_DATE", wendelly)).toEqual(wendelly.adjustedHireDate);
    expect(tenureBasisDate("HIRE_DATE", wendelly)).toEqual(wendelly.hireDate);
    expect(tenureBasisDate("ADJUSTED_HIRE_DATE", { hireDate: wendelly.hireDate })).toEqual(wendelly.hireDate);
  });

  it("on 12/2, with 11/21 the last posting, has 12/5 and 12/19 to come: 9.24 hours, so 31.88 available is 41.12", () => {
    const m = forecastedMinutes(base({ lastPostedOn: new Date("2026-11-21T00:00:00Z"), postingCountThisYear: 24 }));
    expect(hours(m)).toBe(9.24);
    expect(hours(31.88 * 60 + (m ?? 0))).toBe(41.12);
  });

  it("still counts a period that has ended but not posted yet", () => {
    // 12/7: the period ending 12/5 is over, and its posting not in yet.
    const m = forecastedMinutes(base({ today: new Date("2026-12-07T15:00:00Z"), lastPostedOn: new Date("2026-11-21T00:00:00Z") }));
    expect(hours(m)).toBe(9.24);
    // Once it has posted, only 12/19 is left.
    const after = forecastedMinutes(base({ today: new Date("2026-12-07T15:00:00Z"), lastPostedOn: new Date("2026-12-05T00:00:00Z") }));
    expect(hours(after)).toBe(4.62);
  });

  it("on 1/1, before anything posts, is the whole year: 26 postings, 120.12 hours", () => {
    const m = forecastedMinutes(base({ today: new Date("2027-01-01T15:00:00Z") }));
    expect(hours(m)).toBe(120.12);
  });

  it("is nothing once the last posting of the year is in", () => {
    const m = forecastedMinutes(base({ today: new Date("2026-12-22T15:00:00Z"), lastPostedOn: new Date("2026-12-19T00:00:00Z") }));
    expect(m).toBe(0);
  });

  it("with no tiers for the leave type, has nothing to say", () => {
    expect(forecastedMinutes(base({ tiers: [] }))).toBeNull();
  });
});

describe("Available on every screen (12/02)", () => {
  it("is the balance and what is still to post this year, where the policy counts it", () => {
    // Wendelly Marte: 31.88 posted and left, 9.24 to come on 12/5 and 12/19.
    const row = { balanceMinutes: 31.88 * 60, forecastedMinutes: 9.24 * 60, forecastApplyToAvailable: true };
    expect(hours(availableWithForecast(row))).toBe(41.12);
  });

  it("leaves the forecast out where the policy does not count it", () => {
    expect(availableWithForecast({ balanceMinutes: 600, forecastedMinutes: 300, forecastApplyToAvailable: false })).toBe(600);
  });

  it("does not take off leave still waiting for approval: it comes off when HR approves it", () => {
    const row = { balanceMinutes: 600, forecastedMinutes: null, forecastApplyToAvailable: false, pendingMinutes: 480 };
    expect(availableWithForecast(row)).toBe(600);
  });
});
