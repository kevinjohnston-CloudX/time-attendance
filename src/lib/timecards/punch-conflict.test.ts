import { describe, expect, it } from "vitest";
import { overlapMessage, sameTimeMessage, TYPED_TWICE } from "./punch-conflict";

const LA = "America/Los_Angeles";

describe("Add time conflict messages (ticket 84115)", () => {
  it("names the punch in the way, Eddie's 12:54 PM meal end on Nov 23", () => {
    expect(overlapMessage({ punchType: "MEAL_END", roundedTime: "2026-11-23T20:54:40.505Z" }, LA)).toBe(
      "These times cover the meal end at 12:54 PM on Nov 23. Change or delete that punch first, or enter times that don't include it.",
    );
  });
  it("names a punch already at the minute typed, in the person's own time zone", () => {
    expect(sameTimeMessage({ punchType: "CLOCK_IN", roundedTime: new Date("2026-11-24T15:58:00Z") }, LA)).toBe(
      "There is already a clock in at 7:58 AM on Nov 24. Change that punch instead, or enter another time.",
    );
  });
  it("never uses a dash and always a 12 hour clock", () => {
    for (const m of [overlapMessage({ punchType: "CLOCK_OUT", roundedTime: "2026-11-23T23:40:00Z" }, LA), TYPED_TWICE]) {
      expect(m).not.toMatch(/[–—]| - /);
    }
    expect(overlapMessage({ punchType: "CLOCK_OUT", roundedTime: "2026-11-24T00:40:00Z" }, LA)).toContain("4:40 PM on Nov 23");
  });
});
