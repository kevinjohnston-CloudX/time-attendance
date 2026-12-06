// The engine reads calendar days in the process time zone; production runs in UTC.
process.env.TZ = "UTC";

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
import { computeSegments } from "./segment-builder";

const TZ = "America/Los_Angeles";
const at = (hhmm: string, day = "2026-11-23") => new Date(`${day}T${hhmm}:00-08:00`);

const STATES: Record<string, [string, string]> = {
  CLOCK_IN: ["OUT", "WORK"],
  CLOCK_OUT: ["WORK", "OUT"],
  MEAL_START: ["WORK", "MEAL"],
  MEAL_END: ["MEAL", "WORK"],
};
let n = 0;
const punch = (punchType: string, t: Date) => ({
  id: `p${n++}`,
  punchType,
  punchTime: t,
  roundedTime: t,
  source: "WEB",
  approvedById: null,
  stateBefore: STATES[punchType][0],
  stateAfter: STATES[punchType][1],
});
const run = (punches: ReturnType<typeof punch>[]) =>
  computeSegments("t", punches as never, TZ).map((s) => `${s.segmentType} ${s.durationMinutes}`);

describe("A punch that expects an open shift after a clock out the same day (ticket 84115)", () => {
  it("credits nothing from midnight when a clock out was moved to before the lunch punches", () => {
    // Eddie Marin, 11/23: clock out moved from 4:40 PM to 12:20 PM, lunch 12:20 to 12:54 left in place.
    const s = run([
      punch("CLOCK_IN", at("08:02")),
      punch("CLOCK_OUT", at("12:20")),
      punch("MEAL_START", at("12:20")),
      punch("MEAL_END", at("12:54")),
    ]);
    expect(s).toEqual(["WORK 258", "MEAL 34"]);
  });

  it("counts the real hours when the afternoon was added back as a clock in and out", () => {
    const s = run([
      punch("CLOCK_IN", at("08:02")),
      punch("CLOCK_OUT", at("12:20")),
      punch("MEAL_START", at("12:20")),
      punch("MEAL_END", at("12:54")),
      punch("CLOCK_IN", at("12:54")),
      punch("CLOCK_OUT", at("16:40")),
    ]);
    const worked = s.filter((x) => x.startsWith("WORK")).reduce((m, x) => m + Number(x.split(" ")[1]), 0);
    expect(worked).toBe(258 + 226);
  });

  it("ignores a leftover clock out after the day's hours were entered", () => {
    // Amarais Carbonell, 11/16: 12:00 AM to 8:00 AM entered, a 4:00 PM clock out left behind.
    const s = run([punch("CLOCK_IN", at("00:00", "2026-11-16")), punch("CLOCK_OUT", at("08:00", "2026-11-16")), punch("CLOCK_OUT", at("16:00", "2026-11-16"))]);
    expect(s).toEqual(["WORK 480"]);
  });

  it("still recovers a missing clock in from the start of the day when nothing came before it that day", () => {
    const s = run([
      punch("CLOCK_IN", at("08:00", "2026-11-22")),
      punch("CLOCK_OUT", at("16:00", "2026-11-22")),
      punch("CLOCK_OUT", at("16:00", "2026-11-23")),
    ]);
    expect(s).toEqual(["WORK 480", "WORK 960"]);
  });

  it("leaves a normal day with a meal unchanged", () => {
    const s = run([
      punch("CLOCK_IN", at("08:02")),
      punch("MEAL_START", at("12:20")),
      punch("MEAL_END", at("12:54")),
      punch("CLOCK_OUT", at("16:40")),
    ]);
    expect(s).toEqual(["WORK 258", "MEAL 34", "WORK 226"]);
  });
});
