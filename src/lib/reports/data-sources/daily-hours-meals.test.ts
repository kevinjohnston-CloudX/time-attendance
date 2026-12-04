import { describe, expect, it } from "vitest";
import { mealBreaksText, punchPairsText } from "./daily-hours";

// Ticket 84115: Eddie Marin at 6002 California takes lunch with Start meal and
// End meal. Nov 25 was stored as 20:20:25Z to 20:51:19Z (rounded to the minute).
const LA = "America/Los_Angeles";
const at = (iso: string) => new Date(iso);

describe("Daily hours Punches column: meals punched with the meal buttons", () => {
  it("writes a meal as its start and end at the site", () => {
    expect(mealBreaksText([
      { punchType: "MEAL_START", roundedTime: at("2026-11-25T20:20:00Z") },
      { punchType: "MEAL_END", roundedTime: at("2026-11-25T20:51:00Z") },
    ], LA)).toBe("meal 12:20 PM – 12:51 PM");
  });

  it("lists two meals in order", () => {
    expect(mealBreaksText([
      { punchType: "MEAL_START", roundedTime: at("2026-11-25T19:00:00Z") },
      { punchType: "MEAL_END", roundedTime: at("2026-11-25T19:30:00Z") },
      { punchType: "MEAL_START", roundedTime: at("2026-11-26T01:00:00Z") },
      { punchType: "MEAL_END", roundedTime: at("2026-11-26T01:30:00Z") },
    ], LA)).toBe("meal 11:00 AM – 11:30 AM, meal 5:00 PM – 5:30 PM");
  });

  it("says which end is missing", () => {
    expect(mealBreaksText([{ punchType: "MEAL_START", roundedTime: at("2026-11-25T20:20:00Z") }], LA)).toBe("meal 12:20 PM – no meal end");
    expect(mealBreaksText([{ punchType: "MEAL_END", roundedTime: at("2026-11-25T20:51:00Z") }], LA)).toBe("meal end 12:51 PM, no meal start");
  });

  it("is empty with no meal punches", () => {
    expect(mealBreaksText([], LA)).toBe("");
  });
});

describe("Daily hours Punches column: a meal splits its shift (ticket 84115)", () => {
  const p = (punchType: string, iso: string) => ({ punchType, roundedTime: at(iso) });
  const inn = p("CLOCK_IN", "2026-11-25T14:56:00Z");
  const out = p("CLOCK_OUT", "2026-11-25T23:32:00Z");
  const start = p("MEAL_START", "2026-11-25T20:20:00Z");
  const end = p("MEAL_END", "2026-11-25T20:51:00Z");

  it("writes a meal punched with the buttons as a clocked out meal reads", () => {
    expect(punchPairsText([inn], [inn, out], [start, end], LA)).toBe("6:56 AM – 12:20 PM, 12:51 PM – 3:32 PM");
  });

  it("is the same as before on a day with no meal punched", () => {
    expect(punchPairsText([inn], [inn, out], [], LA)).toBe("6:56 AM – 3:32 PM");
  });

  it("splits a shift with no clock out yet", () => {
    expect(punchPairsText([inn], [inn], [start, end], LA)).toBe("6:56 AM – 12:20 PM, 12:51 PM – no clock out");
  });

  it("writes a meal with no end after the shift", () => {
    expect(punchPairsText([inn], [inn, out], [start], LA)).toBe("6:56 AM – 3:32 PM, meal 12:20 PM – no meal end");
  });

  it("splits only the shift the meal is in", () => {
    const in2 = p("CLOCK_IN", "2026-11-26T00:00:00Z");
    const out2 = p("CLOCK_OUT", "2026-11-26T02:00:00Z");
    expect(punchPairsText([inn, in2], [inn, out, in2, out2], [start, end], LA))
      .toBe("6:56 AM – 12:20 PM, 12:51 PM – 3:32 PM, 4:00 PM – 6:00 PM");
  });
});
