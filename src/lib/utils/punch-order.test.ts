// The engine reads calendar days in the process time zone; production runs in UTC.
process.env.TZ = "UTC";

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
import { byPunchTime, byRoundedTime } from "./punch-order";
import { computeSegments, setEnteredHoursApart } from "@/lib/engines/segment-builder";
import { openClockInOnDay, shiftClockIn } from "@/lib/engines/shift-clock-in";

const TZ = "America/New_York";
const at = (iso: string) => new Date(iso);
const punch = (id: string, punchType: "CLOCK_IN" | "CLOCK_OUT", iso: string, payCodeId: string | null = null) => ({
  id,
  punchType,
  punchTime: at(iso),
  roundedTime: at(iso),
  source: "MANUAL",
  approvedById: "hr",
  hoursOnly: true,
  payCodeId,
  stateBefore: punchType === "CLOCK_IN" ? "OUT" : "WORK",
  stateAfter: punchType === "CLOCK_IN" ? "WORK" : "OUT",
});

// Marcos Castaneda, Sunday 11/22 (ticket 82210): 3.03 Regular HR Retro from
// 12:00 AM, then 0.69 OT Retro from where it ends, 3:02 AM Eastern. The
// database handed them back with the 3:02 clock in before the 3:02 clock out.
const asTheDatabaseGaveThem = [
  punch("in18", "CLOCK_IN", "2026-11-22T05:00:00.000Z", "retroRegular"),
  punch("in16", "CLOCK_IN", "2026-11-22T08:02:00.000Z", "retroOt"),
  punch("out18", "CLOCK_OUT", "2026-11-22T08:02:00.000Z"),
  punch("out16", "CLOCK_OUT", "2026-11-22T08:43:00.000Z"),
];

describe("Punches at the same minute", () => {
  it("put the clock out before the clock in, and otherwise keep time order", () => {
    expect([...asTheDatabaseGaveThem].sort(byRoundedTime).map((p) => p.id)).toEqual(["in18", "out18", "in16", "out16"]);
    expect([...asTheDatabaseGaveThem].sort(byPunchTime).map((p) => p.id)).toEqual(["in18", "out18", "in16", "out16"]);
    expect([...asTheDatabaseGaveThem].reverse().sort(byRoundedTime).map((p) => p.id)).toEqual(["in18", "out18", "in16", "out16"]);
  });

  it("count two Add time entries that meet as entered: 3.03 and 0.69 hours, not 3.03 and 3.72", () => {
    const lines = computeSegments("t", [...asTheDatabaseGaveThem].sort(byRoundedTime) as never, TZ);
    expect(lines.filter((s) => s.segmentType === "WORK").map((s) => s.durationMinutes)).toEqual([182, 41]);
    // In the database's order the second entry was counted again from 12:00 AM
    // (6.75 hours). A punch after the day's clock out no longer counts from
    // midnight (ticket 84115), so that order now loses the second entry instead.
    const before = computeSegments("t", asTheDatabaseGaveThem as never, TZ);
    expect(before.filter((s) => s.segmentType === "WORK").map((s) => s.durationMinutes)).toEqual([182]);
  });

  it("keep both entries apart as entered hours, whatever order they arrive in", () => {
    const lines = computeSegments("t", [...asTheDatabaseGaveThem].sort(byRoundedTime) as never, TZ);
    const { entered, worked } = setEnteredHoursApart(lines, asTheDatabaseGaveThem as never);
    expect(entered.map((s) => s.durationMinutes)).toEqual([182, 41]);
    expect(worked.filter((s) => s.segmentType === "WORK")).toEqual([]);
  });

  it("give the second entry's line its own clock in, and its pay code with it", () => {
    const line = { segmentType: "WORK", startTime: at("2026-11-22T08:02:00.000Z"), segmentDate: at("2026-11-22T00:00:00.000Z") };
    expect(shiftClockIn(line, asTheDatabaseGaveThem)).toBe("in16");
    expect(openClockInOnDay(at("2026-11-22T05:00:00.000Z"), asTheDatabaseGaveThem)).toBeNull();
  });
});
