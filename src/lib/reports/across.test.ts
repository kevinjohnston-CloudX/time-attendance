import { describe, expect, it } from "vitest";
import { groupRows } from "./grouping";
import { spreadAcross } from "./across";

const def = [
  { id: "employeeName", label: "Employee", type: "string" },
  { id: "week", label: "Week", type: "string" },
  { id: "weekday", label: "Day of the week", type: "string", groupOrder: "weekdayOrder" },
  { id: "payCodeLabel", label: "Pay code", type: "string" },
  { id: "date", label: "Date", type: "date" },
  { id: "totalMinutes", label: "Total", type: "number" },
  { id: "regMinutes", label: "Regular", type: "number" },
  { id: "payRate", label: "Pay rate", type: "number" },
];
const cols = (ids: string[]) => ids.map((id) => def.find((c) => c.id === id)!);

describe("spreadAcross", () => {
  it("leaves out a column that changes every day, rather than giving each day its own line", () => {
    // Ticket 72637: Clock in and Clock out on a days side by side report.
    const withClock = [...def, { id: "clockIn", label: "Clock in", type: "string", varies: true }];
    const rows = [
      { employeeName: "Ana", employeeCode: "1", week: "W1", weekday: "Mon", weekdayOrder: 1, clockIn: "7:00 AM", totalMinutes: 480 },
      { employeeName: "Ana", employeeCode: "1", week: "W1", weekday: "Tue", weekdayOrder: 2, clockIn: "7:05 AM", totalMinutes: 470 },
    ];
    const columns = ["employeeName", "week", "clockIn", "totalMinutes"].map((id) => withClock.find((c) => c.id === id)!);
    const out = spreadAcross({ columns, rows }, withClock, { field: "weekday", value: "totalMinutes" })!;
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({ total_totalMinutes: 950 });
    expect(out.columns.map((c) => c.id)).not.toContain("clockIn");
    expect(out.leftOut).toEqual(["Clock in"]);
  });

  it("puts each day of the week in a column, in the company's order, with a total", () => {
    const rows = [
      { employeeName: "Ana", employeeCode: "1", week: "W1", weekday: "Mon", weekdayOrder: 1, totalMinutes: 480, regMinutes: 480 },
      { employeeName: "Ana", employeeCode: "1", week: "W1", weekday: "Sun", weekdayOrder: 0, totalMinutes: 60, regMinutes: 60 },
      { employeeName: "Ana", employeeCode: "1", week: "W1", weekday: "Mon", weekdayOrder: 1, totalMinutes: 30, regMinutes: 0 },
      { employeeName: "Ben", employeeCode: "2", week: "W1", weekday: "Mon", weekdayOrder: 1, totalMinutes: 120, regMinutes: 120 },
    ];
    const out = spreadAcross({ columns: cols(["employeeName", "week", "totalMinutes", "regMinutes"]), rows }, def, { field: "weekday", value: "totalMinutes" })!;
    // All seven days, the company's first day first (Sunday here), worked or not.
    expect(out.columns.map((c) => c.label)).toEqual(["Employee", "Week", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Days worked", "Total", "Regular"]);
    expect(out.rows).toHaveLength(2);
    expect(out.rows[0]).toMatchObject({ a0_totalMinutes: 60, a1_totalMinutes: 510, total_totalMinutes: 570, regMinutes: 540, daysWorked: 2 });
    // A day with no line for the person is empty, not zero.
    expect(out.rows[1]).toMatchObject({ a0_totalMinutes: null, a1_totalMinutes: 120, total_totalMinutes: 120, daysWorked: 1 });
    expect(out.columns.filter((c) => c.spread).map((c) => c.label)).toEqual(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
  });

  it("keeps two people with one name apart, and leaves out lines with nothing to add", () => {
    const rows = [
      { employeeName: "Juan", employeeCode: "1", payCodeLabel: "REG", totalMinutes: 60 },
      { employeeName: "Juan", employeeCode: "2", payCodeLabel: "REG", totalMinutes: 60 },
      { employeeName: "Juan", employeeCode: "2", payCodeLabel: null, totalMinutes: null },
    ];
    const out = spreadAcross({ columns: cols(["employeeName", "totalMinutes"]), rows }, def, { field: "payCodeLabel", value: "totalMinutes" })!;
    expect(out.rows).toHaveLength(2);
    // Pay codes are not days, so there is no day count.
    expect(out.columns.map((c) => c.label)).toEqual(["Employee", "REG", "Total"]);
  });

  it("names dates as days, in date order, and a blank as none", () => {
    const rows = [
      { employeeName: "A", date: "2026-10-10", totalMinutes: 1 },
      { employeeName: "A", date: "2026-09-30", totalMinutes: 1 },
      { employeeName: "A", payCodeLabel: "", date: "", totalMinutes: 1 },
    ];
    const out = spreadAcross({ columns: cols(["employeeName", "totalMinutes"]), rows }, def, { field: "date", value: "totalMinutes" })!;
    expect(out.columns.map((c) => c.label)).toEqual([
      "Employee", "Wed, Sep 30", "Thu, Oct 1", "Fri, Oct 2", "Sat, Oct 3", "Sun, Oct 4", "Mon, Oct 5", "Tue, Oct 6",
      "Wed, Oct 7", "Thu, Oct 8", "Fri, Oct 9", "Sat, Oct 10", "No date", "Days worked", "Total",
    ]);
  });

  it("counts a present day with no hours yet (a missing punch) as worked, and an absent day as not", () => {
    const rows = [
      { employeeName: "A", employeeCode: "1", date: "2026-11-27", workedMinutes: 0, attendance: "Present" },
      { employeeName: "A", employeeCode: "1", date: "2026-11-28", workedMinutes: 480, attendance: "Present" },
      { employeeName: "B", employeeCode: "2", date: "2026-11-27", workedMinutes: 0, attendance: "Absent" },
    ];
    const def2 = [...def, { id: "workedMinutes", label: "Hours worked", type: "number" }];
    const columns = ["employeeName", "workedMinutes"].map((id) => def2.find((c) => c.id === id)!);
    const out = spreadAcross({ columns, rows }, def2, { field: "date", value: "workedMinutes" })!;
    expect(out.rows.map((r) => r.daysWorked)).toEqual([2, 0]);
    const grouped = groupRows(out.rows, out.columns, [], { complete: true })!;
    expect(grouped.groups.lines.at(-1)).toMatchObject({ counts: { a0_workedMinutes: 1, a1_workedMinutes: 1 } });
  });

  it("does nothing for a field or value the report does not have", () => {
    expect(spreadAcross({ columns: [], rows: [] }, def, { field: "nope", value: "totalMinutes" })).toBeNull();
    expect(spreadAcross({ columns: [], rows: [] }, def, { field: "date", value: "employeeName" })).toBeNull();
  });
});
