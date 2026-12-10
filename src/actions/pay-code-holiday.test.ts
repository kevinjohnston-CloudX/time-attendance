import { beforeEach, describe, expect, it, vi } from "vitest";

// The Code dropdown on a holiday (12/09): the holiday's own code puts a
// removed holiday back, anything else takes a paid one off.
const h = vi.hoisted(() => ({
  holidayCode: "pcHol" as string | null,
  removedFor: [] as { entry: string; reason?: string | null }[],
  takeOff: true,
  putBack: false,
  restored: 0,
  recalculated: 0,
  markers: [] as { op: string; payCodeId?: string | null }[],
}));

vi.mock("@/lib/rbac/guard", () => ({
  withRBAC: (_p: unknown, handler: (ctx: unknown, input: unknown) => Promise<unknown>) => (input: unknown) =>
    handler({ employeeId: "hr1", tenantId: "t1", role: "HR_ADMIN" }, input),
}));
vi.mock("@/lib/rbac/scope", () => ({ editableTimesheetInScope: async () => ({ employeeId: "e1", status: "OPEN" }) }));
vi.mock("@/lib/pay-code-availability", () => ({ assertPayCodeAllowed: async () => {} }));
vi.mock("@/lib/timecards/change-note", () => ({ noteTimecardChange: async () => {} }));
vi.mock("@/lib/engines/leave-deduction", () => ({ reconcileLeaveDeductions: async () => {}, reconcileSalarySegmentDeduction: async () => {} }));
vi.mock("@/lib/engines/shift-clock-in", () => ({ openClockInOnDay: () => null, shiftClockIn: () => null }));
vi.mock("@/lib/engines/recalculate-open", () => ({ recalculateOpenTimecardsAfterSave: async () => {} }));
vi.mock("@/lib/timecards/holiday-replaced", () => ({
  holidayPayCodeFor: async () => h.holidayCode,
  takeHolidayOffFor: async (_ctx: unknown, o: { entry: string; reason?: string | null }) => { if (h.takeOff) h.removedFor.push(o); return h.takeOff; },
  putHolidayBackFor: async () => { if (h.putBack) h.restored++; return h.putBack; },
  recalculate: async () => { h.recalculated++; },
}));
vi.mock("@/lib/db", () => ({
  db: {
    payCode: { findUnique: async ({ where }: { where: { id: string } }) => ({ id: where.id, label: where.id === "pcUto" ? "Unpaid time off" : "Regular hours", tenantId: "t1" }), findFirst: async () => ({ id: "x" }) },
    timesheet: { findUniqueOrThrow: async () => ({ employeeId: "e1" }), findUnique: async () => ({ employeeId: "e1" }) },
    workSegment: {
      findFirst: async () => null,
      findMany: async () => [],
      create: async ({ data }: { data: { payCodeId: string } }) => { h.markers.push({ op: "create", payCodeId: data.payCodeId }); },
      update: async () => {},
      updateMany: async () => ({ count: 0 }),
      delete: async () => { h.markers.push({ op: "delete" }); },
    },
    punch: { findMany: async () => [], update: async () => {} },
  },
}));

import { setAbsentDayPayCode } from "./pay-code.actions";

const save = (payCodeId: string | null, reason?: string) =>
  setAbsentDayPayCode({ timesheetId: "ts1", segmentDate: "2026-11-26", payCodeId, ...(reason ? { reason } : {}) });

beforeEach(() => {
  h.holidayCode = "pcHol"; h.removedFor = []; h.takeOff = true; h.putBack = false; h.restored = 0; h.recalculated = 0; h.markers = [];
});

describe("a code picked on a holiday (12/09)", () => {
  it("Unpaid time off takes the holiday off with the reason, puts the code on the day and works the hours out again", async () => {
    await save("pcUto", "Rehired under 90 days");
    expect(h.removedFor).toEqual([expect.objectContaining({ entry: "Unpaid time off", reason: "Rehired under 90 days" })]);
    expect(h.markers).toEqual([{ op: "create", payCodeId: "pcUto" }]);
    expect(h.recalculated).toBe(1);
  });

  it("Absent takes it off too", async () => {
    await save(null);
    expect(h.removedFor).toEqual([expect.objectContaining({ entry: "Absent" })]);
    expect(h.recalculated).toBe(1);
  });

  it("the holiday's own code puts a removed holiday back, with no code left on the day", async () => {
    h.putBack = true;
    await save("pcHol");
    expect(h.restored).toBe(1);
    expect(h.removedFor).toEqual([]);
    expect(h.markers).toEqual([]);
    expect(h.recalculated).toBe(1);
  });

  it("on a day with no holiday, only the code changes", async () => {
    h.takeOff = false;
    await save("pcUto");
    expect(h.markers).toEqual([{ op: "create", payCodeId: "pcUto" }]);
    expect(h.recalculated).toBe(0);
  });
});
