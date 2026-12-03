import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
vi.mock("@/lib/db", () => ({ db: { employee: { findUnique: (...a: unknown[]) => findUnique(...a) } } }));

import { assertLeaveRequestsOpen, leaveRequestsOpen, LEAVE_REQUESTS_OFF_ERROR } from "./leave-requests-open";

describe("leave requests by site (12/02)", () => {
  beforeEach(() => findUnique.mockReset());

  it("are open where the person's site takes them", async () => {
    findUnique.mockResolvedValue({ site: { employeeLeaveRequests: true } });
    expect(await leaveRequestsOpen("e1")).toBe(true);
    await expect(assertLeaveRequestsOpen("e1")).resolves.toBeUndefined();
  });

  it("are refused, saying who enters leave instead, where the site has not been switched on", async () => {
    findUnique.mockResolvedValue({ site: { employeeLeaveRequests: false } });
    expect(await leaveRequestsOpen("e1")).toBe(false);
    await expect(assertLeaveRequestsOpen("e1")).rejects.toThrow(LEAVE_REQUESTS_OFF_ERROR);
  });

  it("are refused for a login with no employee record", async () => {
    findUnique.mockResolvedValue(null);
    expect(await leaveRequestsOpen("nobody")).toBe(false);
  });
});
