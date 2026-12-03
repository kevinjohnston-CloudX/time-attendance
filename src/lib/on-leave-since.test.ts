import { describe, expect, it } from "vitest";
import { nextOnLeaveSince } from "./on-leave-since";

const today = "2026-12-02";
const active = { wasActive: true, wasOnLeave: false, currentDay: null };
const onLeave = (currentDay: string | null) => ({ wasActive: true, wasOnLeave: true, currentDay });
const toLeave = { willBeActive: true, willBeOnLeave: true };
const back = { willBeActive: true, willBeOnLeave: false };

describe("the day someone's leave took effect, as a save changes it (12/02)", () => {
  it("put on leave with a date: that date", () => {
    expect(nextOnLeaveSince({ ...active, ...toLeave, input: "2026-11-30", today })).toBe("2026-11-30");
  });

  it("put on leave with it blank, or not sent: today", () => {
    expect(nextOnLeaveSince({ ...active, ...toLeave, input: null, today })).toBe(today);
    expect(nextOnLeaveSince({ ...active, ...toLeave, input: undefined, today })).toBe(today);
  });

  it("the date alone changed while on leave: the new date", () => {
    expect(nextOnLeaveSince({ ...onLeave("2026-11-30"), ...toLeave, input: "2026-11-25", today })).toBe("2026-11-25");
  });

  it("another field saved while on leave: no change", () => {
    expect(nextOnLeaveSince({ ...onLeave("2026-11-30"), ...toLeave, input: undefined, today })).toBeUndefined();
    expect(nextOnLeaveSince({ ...onLeave("2026-11-30"), ...toLeave, input: "2026-11-30", today })).toBeUndefined();
  });

  it("someone on leave from before the date was kept: none until HR gives one", () => {
    expect(nextOnLeaveSince({ ...onLeave(null), ...toLeave, input: undefined, today })).toBeUndefined();
    expect(nextOnLeaveSince({ ...onLeave(null), ...toLeave, input: "2026-09-15", today })).toBe("2026-09-15");
  });

  it("back at work, or made inactive: cleared", () => {
    expect(nextOnLeaveSince({ ...onLeave("2026-11-30"), ...back, input: undefined, today })).toBeNull();
    expect(nextOnLeaveSince({ ...onLeave("2026-11-30"), willBeActive: false, willBeOnLeave: true, input: undefined, today })).toBeNull();
    expect(nextOnLeaveSince({ ...active, ...back, input: undefined, today })).toBeUndefined();
  });
});
