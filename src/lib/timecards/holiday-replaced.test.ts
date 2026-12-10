import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  holidayMinutes: 480,
  removal: null as { id: string } | null,
  hr: true,
  created: [] as unknown[],
  notes: [] as { note: string }[],
  audits: [] as { action: string; changes: { reason?: string } }[],
  deleted: [] as string[],
  code: { payBucket: "PTO", isPaid: true } as { payBucket: string | null; isPaid: boolean } | null,
}));

vi.mock("@/lib/db", () => {
  const tx = {
    holidayRemoval: {
      create: async ({ data }: { data: unknown }) => { state.created.push(data); return data; },
      delete: async ({ where }: { where: { id: string } }) => { state.deleted.push(where.id); },
    },
    timesheetNote: { create: async ({ data }: { data: { note: string } }) => { state.notes.push(data); } },
  };
  return {
    db: {
      ...tx,
      workSegment: { aggregate: async () => ({ _sum: { durationMinutes: state.holidayMinutes } }) },
      holidayRemoval: { ...tx.holidayRemoval, findUnique: async () => state.removal },
      employee: { findUnique: async () => ({ user: { name: "Regina Mora" }, employeeCode: "R1" }) },
      payCode: { findUnique: async () => state.code },
      $transaction: async (f: (t: typeof tx) => Promise<unknown>) => f(tx),
    },
  };
});
vi.mock("@/lib/audit/logger", () => ({ writeAuditLog: async (a: (typeof state.audits)[number]) => { state.audits.push(a); } }));
vi.mock("@/lib/rbac/scope", () => ({ reachesCompany: async () => state.hr }));
vi.mock("@/lib/engines/segment-builder", () => ({ rebuildSegments: async () => {} }));

import { isTimeOffCode, putHolidayBackFor, takeHolidayOffFor } from "./holiday-replaced";

const ctx = { employeeId: "hr1", tenantId: "t1", role: "HR_ADMIN" };
const day = { timesheetId: "ts1", day: "2026-11-26", entry: "Unpaid time off" };

beforeEach(() => {
  state.holidayMinutes = 480; state.removal = null; state.hr = true;
  state.created = []; state.notes = []; state.audits = []; state.deleted = [];
});

describe("another code on a paid holiday (12/09)", () => {
  it("takes the holiday off, with the reason typed, a note on the day and an audit line", async () => {
    expect(await takeHolidayOffFor(ctx, { ...day, reason: "Rehired under 90 days" })).toBe(true);
    expect(state.created).toEqual([expect.objectContaining({ timesheetId: "ts1", reason: "Rehired under 90 days", removedById: "hr1", removedByName: "Regina Mora" })]);
    expect(state.notes[0].note).toBe("Holiday removed (8.00 hours), Unpaid time off put in its place: Rehired under 90 days");
    expect(state.audits.map((a) => a.action)).toEqual(["HOLIDAY_REMOVED"]);
  });

  it("says what went in its place when no reason was typed", async () => {
    await takeHolidayOffFor(ctx, { ...day, entry: "8.00 h PTO" });
    expect(state.created).toEqual([expect.objectContaining({ reason: "8.00 h PTO put on the holiday" })]);
  });

  it("does nothing on a day with no paid holiday, or one already removed", async () => {
    state.holidayMinutes = 0;
    expect(await takeHolidayOffFor(ctx, day)).toBe(false);
    state.holidayMinutes = 480;
    state.removal = { id: "r1" };
    expect(await takeHolidayOffFor(ctx, day)).toBe(false);
    expect(state.created).toEqual([]);
  });

  it("refuses anyone but HR and payroll, saving nothing", async () => {
    state.hr = false;
    await expect(takeHolidayOffFor(ctx, day)).rejects.toThrow(/only HR or payroll/);
    expect(state.created).toEqual([]);
    // No holiday on the day: nothing to refuse.
    state.holidayMinutes = 0;
    expect(await takeHolidayOffFor(ctx, day)).toBe(false);
  });

  it("puts a removed holiday back for the holiday's own code", async () => {
    expect(await putHolidayBackFor(ctx, day)).toBe(false);
    state.removal = { id: "r1" };
    expect(await putHolidayBackFor(ctx, day)).toBe(true);
    expect(state.deleted).toEqual(["r1"]);
    expect(state.audits.map((a) => a.action)).toEqual(["HOLIDAY_RESTORED"]);
  });

  it("counts time off codes, not worked ones, as in the holiday's place", async () => {
    state.code = { payBucket: "PTO", isPaid: true };
    expect(await isTimeOffCode("c")).toBe(true);
    state.code = { payBucket: "UNPAID", isPaid: false };
    expect(await isTimeOffCode("c")).toBe(true);
    state.code = { payBucket: "REG", isPaid: true };
    expect(await isTimeOffCode("c")).toBe(false);
    state.code = { payBucket: "OT", isPaid: true };
    expect(await isTimeOffCode("c")).toBe(false);
    // Unpaid hours under a regular bucket are still time off.
    state.code = { payBucket: "REG", isPaid: false };
    expect(await isTimeOffCode("c")).toBe(true);
  });
});
