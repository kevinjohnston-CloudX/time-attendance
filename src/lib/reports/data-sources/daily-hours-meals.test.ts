import { describe, expect, it } from "vitest";
import { mealBreaksText } from "./daily-hours";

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
