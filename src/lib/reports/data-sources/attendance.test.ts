import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import { attendanceOf, dailyHoursSource } from "./daily-hours";

describe("attendanceOf", () => {
  it("is Present on any day with a clock in, a missing punch included", () => {
    expect(attendanceOf(true, "Worked")).toBe("Present");
    expect(attendanceOf(true, "Late")).toBe("Present");
    expect(attendanceOf(true, "Missed punch")).toBe("Present");
  });

  it("says what a day with no clock in held", () => {
    expect(attendanceOf(false, "Absent")).toBe("Absent");
    expect(attendanceOf(false, "Time off")).toBe("Time off");
    expect(attendanceOf(false, "Holiday")).toBe("Holiday");
    expect(attendanceOf(false, "Worked")).toBe("Hours without punches");
    expect(attendanceOf(false, "No hours")).toBe("No hours");
  });
});

describe("Daily hours", () => {
  it("offers Hours Worked as a column and a filter, and Attendance as a filter", () => {
    expect(dailyHoursSource.columns.find((c) => c.id === "workedMinutes")?.label).toBe("Hours Worked");
    expect(dailyHoursSource.filters.map((f) => f.id)).toEqual(expect.arrayContaining(["attendance", "hoursWorked"]));
  });
});
