// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const ledger = vi.fn();
const post = vi.fn();
vi.mock("@/actions/admin.actions", () => ({
  postAccrualCorrection: vi.fn(),
  postManualAccrualEntry: (...a: unknown[]) => post(...a),
  getLeaveTypeLedgerDetail: (...a: unknown[]) => ledger(...a),
  getLeaveBalancesAsOf: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }) }));

import { LeaveBalancesPanel } from "./leave-balances-panel";

const row = {
  leaveTypeId: "pto", leaveTypeName: "PTO", category: "PTO", balanceMinutes: 1200, usedMinutes: 0,
  accruedMinutes: 1200, approvedMinutes: 0, pendingMinutes: 0, postedMinutes: 0, year: 2026,
  policyAnnualHours: 4.62, policyName: "PTNXGA2", policyRateMode: "PER_POSTING", expectedAccrualMinutes: null,
  forecastedMinutes: null, forecastApplyToAvailable: false, netAdjustmentMinutes: null, accrualTracked: true,
};

const entry = (id: string, note: string, delta: number) => ({
  id, date: "2026-12-02", type: "ADJUSTMENT", label: "Adjustment", deltaMinutes: delta, runningBalance: 0,
  isFuture: false, note, createdByName: null,
});

describe("the accruals ledger", () => {
  afterEach(() => { cleanup(); ledger.mockReset(); post.mockReset(); });

  it("shows an entry the moment it is saved, without reloading the page (Florency, 12/02)", async () => {
    ledger
      .mockResolvedValueOnce({ success: true, data: { openingBalance: 0, availableYears: [2026], entries: [entry("a", "Posting", 1200)] } })
      .mockResolvedValueOnce({ success: true, data: { openingBalance: 0, availableYears: [2026], entries: [entry("a", "Posting", 1200), entry("b", "Took off 8 hours", -480)] } });
    post.mockResolvedValue({ success: true, data: {} });

    render(<LeaveBalancesPanel employeeId="e1" balances={[row] as never} canManage />);
    fireEvent.click(screen.getByText("PTO"));
    await waitFor(() => expect(ledger).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
    fireEvent.change(screen.getByLabelText("Adjust Hours, hours"), { target: { value: "8" } });
    fireEvent.change(screen.getByPlaceholderText(/Catch-up for missed/), { target: { value: "Took off 8 hours" } });
    fireEvent.click(screen.getByRole("button", { name: "Save entry" }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(ledger).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Took off 8 hours")).toBeTruthy();
  });
});
