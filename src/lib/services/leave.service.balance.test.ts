import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => ({
  db: {
    employee: { findUniqueOrThrow: vi.fn() },
    sitePtoPolicy: { findFirst: vi.fn() },
    leaveRequest: { findUniqueOrThrow: vi.fn() },
    leaveBalance: { findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({ db }));
vi.mock("@/lib/engines/accrual-engine", () => ({ pendingCarrySeconds: vi.fn(async () => 0), reverseLeaveUsage: vi.fn() }));

import { assertTimecardLeaveCovered, validateBalanceForApproval } from "./leave.service";

const H = 3600;
const SICK = { name: "Sick Leave", category: "SICK", accrualTracked: true };
const PTO = { name: "PTO", category: "PTO", accrualTracked: true };

/** A person whose pay category carries one policy with a rule for the leave type. */
function personWithPolicy(policy: { allowNegativeBalance: boolean; maxNegativeHours: number | null } | null) {
  db.employee.findUniqueOrThrow.mockResolvedValue({
    siteId: "site",
    hireDate: new Date("2020-01-01"),
    adjustedHireDate: null,
    titleChangeDate: null,
    orientationDate: null,
    userDate2: null,
    payCategory: {
      ptoPolicies: policy
        ? [{ ptoPolicy: { ...policy, serviceMonthBasis: "HIRE_DATE", rules: [{ minTenureMonths: 0, maxTenureMonths: null, maxAnnualHours: null }] } }]
        : [],
    },
  });
  db.sitePtoPolicy.findFirst.mockResolvedValue(null);
}

function tx(type: typeof SICK | null, balanceHours: number | null) {
  return {
    leaveType: { findUnique: vi.fn(async () => type) },
    leaveBalance: { findUnique: vi.fn(async () => (balanceHours === null ? null : { balanceSeconds: balanceHours * H })) },
  } as never;
}

const entry = (hours: number) => ({ employeeId: "e1", leaveTypeId: "lt", date: new Date("2026-12-01T00:00:00.000Z"), seconds: hours * H });

beforeEach(() => vi.clearAllMocks());

describe("Sick leave entered on a timecard (ticket 82791)", () => {
  it("is refused with none left, under a policy that lets sick leave borrow nothing", async () => {
    personWithPolicy({ allowNegativeBalance: false, maxNegativeHours: null });
    await expect(assertTimecardLeaveCovered(tx(SICK, 0), entry(8))).rejects.toThrow(
      "Not enough Sick Leave. This person has no Sick Leave hours available, so 8 hours can't be added. Nothing was saved.",
    );
  });

  it("is refused when it is more than what is left, and says what is left", async () => {
    personWithPolicy({ allowNegativeBalance: false, maxNegativeHours: null });
    await expect(assertTimecardLeaveCovered(tx(SICK, 5), entry(8))).rejects.toThrow(
      "Not enough Sick Leave. This person has 5 hours available, so 8 hours can't be added. Nothing was saved.",
    );
  });

  it("is refused for a balance already below zero, or with no balance kept yet", async () => {
    personWithPolicy({ allowNegativeBalance: false, maxNegativeHours: null });
    await expect(assertTimecardLeaveCovered(tx(SICK, -40), entry(1))).rejects.toThrow("no Sick Leave hours available, so 1 hour can't be added");
    await expect(assertTimecardLeaveCovered(tx(SICK, null), entry(1))).rejects.toThrow("no Sick Leave hours available");
  });

  it("goes on when the balance covers it, to the last hundredth", async () => {
    personWithPolicy({ allowNegativeBalance: false, maxNegativeHours: null });
    await expect(assertTimecardLeaveCovered(tx(SICK, 8), entry(8))).resolves.toBeUndefined();
    await expect(assertTimecardLeaveCovered(tx(SICK, 0.56), entry(0.56))).resolves.toBeUndefined();
  });

  it("follows a policy that lets the balance go below zero, up to its limit", async () => {
    personWithPolicy({ allowNegativeBalance: true, maxNegativeHours: 40 });
    await expect(assertTimecardLeaveCovered(tx(SICK, 0), entry(8))).resolves.toBeUndefined();
    await expect(assertTimecardLeaveCovered(tx(SICK, 0), entry(48))).rejects.toThrow(
      "Not enough Sick Leave. This person's leave policy lets the balance go no more than 40 hours below zero, so 48 hours can't be added. Nothing was saved.",
    );
  });

  it("uses the site's policy when the pay category has none for sick leave", async () => {
    personWithPolicy(null);
    db.sitePtoPolicy.findFirst.mockResolvedValue({ ptoPolicy: { allowNegativeBalance: true, maxNegativeHours: null, serviceMonthBasis: "HIRE_DATE", rules: [] } });
    await expect(assertTimecardLeaveCovered(tx(SICK, 0), entry(8))).resolves.toBeUndefined();
  });

  it("leaves PTO and leave that keeps no balance as they are, for now", async () => {
    personWithPolicy({ allowNegativeBalance: false, maxNegativeHours: null });
    await expect(assertTimecardLeaveCovered(tx(PTO, 0), entry(8))).resolves.toBeUndefined();
    await expect(assertTimecardLeaveCovered(tx({ ...SICK, accrualTracked: false }, 0), entry(8))).resolves.toBeUndefined();
    await expect(assertTimecardLeaveCovered(tx(null, 0), entry(8))).resolves.toBeUndefined();
    expect(db.employee.findUniqueOrThrow).not.toHaveBeenCalled();
  });
});

describe("Leave approval's balance check, unchanged", () => {
  beforeEach(() => {
    db.leaveRequest.findUniqueOrThrow.mockResolvedValue({
      employeeId: "e1",
      leaveTypeId: "lt",
      durationSeconds: 8 * H,
      startDate: new Date("2026-12-01T00:00:00.000Z"),
      leaveType: { accrualTracked: true },
    });
  });

  it("refuses with no borrowing, in the same words", async () => {
    personWithPolicy({ allowNegativeBalance: false, maxNegativeHours: null });
    db.leaveBalance.findUnique.mockResolvedValue({ balanceSeconds: 0, usedSeconds: 40 * H });
    await expect(validateBalanceForApproval("r1")).rejects.toThrow(
      "Insufficient balance: employee has 0h available but this request requires 8h. Borrowing against future accruals is not enabled for this leave type.",
    );
  });

  it("allows borrowing up to the limit, and refuses past it in the same words", async () => {
    personWithPolicy({ allowNegativeBalance: true, maxNegativeHours: 40 });
    db.leaveBalance.findUnique.mockResolvedValue({ balanceSeconds: 0, usedSeconds: 0 });
    await expect(validateBalanceForApproval("r1")).resolves.toBeUndefined();
    db.leaveBalance.findUnique.mockResolvedValue({ balanceSeconds: -36 * H, usedSeconds: 0 });
    await expect(validateBalanceForApproval("r1")).rejects.toThrow(
      "Insufficient balance: approving this request would leave the employee 44h in deficit, exceeding the 40h borrow limit.",
    );
  });

  it("approves what the balance covers", async () => {
    personWithPolicy({ allowNegativeBalance: false, maxNegativeHours: null });
    db.leaveBalance.findUnique.mockResolvedValue({ balanceSeconds: 8 * H, usedSeconds: 0 });
    await expect(validateBalanceForApproval("r1")).resolves.toBeUndefined();
  });
});
