import { describe, expect, it } from "vitest";
import { LUNCH_OUTSIDE_SHIFT, assertNoNewLunchOutsideShift, lunchesOutsideShift } from "./lunch-order";

const at = (hhmm: string) => new Date(`2026-11-23T${hhmm}:00-08:00`);
const p = (punchType: string, hhmm: string, stateBefore = "OUT") => ({ punchType, roundedTime: at(hhmm), stateBefore });

const day = [p("CLOCK_IN", "08:02"), p("MEAL_START", "12:20", "WORK"), p("MEAL_END", "12:54", "MEAL"), p("CLOCK_OUT", "16:40", "WORK")];
const moved = [p("CLOCK_IN", "08:02"), p("CLOCK_OUT", "12:20", "WORK"), p("MEAL_START", "12:20", "WORK"), p("MEAL_END", "12:54", "MEAL")];

describe("lunch punches outside the shift (ticket 84115)", () => {
  it("finds none on a normal day", () => {
    expect(lunchesOutsideShift(day)).toBe(0);
  });
  it("finds both when the clock out was moved to the lunch start", () => {
    expect(lunchesOutsideShift(moved)).toBe(2);
  });
  it("counts a shift carried in from the previous pay period as open", () => {
    expect(lunchesOutsideShift([p("MEAL_START", "01:00", "WORK"), p("MEAL_END", "01:30", "MEAL"), p("CLOCK_OUT", "04:00", "WORK")])).toBe(0);
  });
  it("refuses the change that moved the clock out before the lunch", () => {
    expect(() => assertNoNewLunchOutsideShift(day, moved)).toThrow(LUNCH_OUTSIDE_SHIFT);
  });
  it("lets the clock out be moved back after the lunch", () => {
    expect(() => assertNoNewLunchOutsideShift(moved, day)).not.toThrow();
  });
  it("lets a day that was already broken be worked on", () => {
    const addedAfternoon = [...moved, p("CLOCK_IN", "12:54"), p("CLOCK_OUT", "16:40", "OUT")];
    expect(() => assertNoNewLunchOutsideShift(moved, addedAfternoon)).not.toThrow();
  });
  it("refuses a clock out added before the lunch on an open day", () => {
    const open = [p("CLOCK_IN", "08:02"), p("MEAL_START", "12:20", "WORK"), p("MEAL_END", "12:54", "MEAL")];
    expect(() => assertNoNewLunchOutsideShift(open, [...open, p("CLOCK_OUT", "12:00")])).toThrow(LUNCH_OUTSIDE_SHIFT);
  });
});
