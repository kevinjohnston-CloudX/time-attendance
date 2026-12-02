import { describe, expect, it, vi } from "vitest";

// "nl" has a site ticked; "mgr" has none, on a role held to its own site;
// "someone" has none, on a role that is not.
const PEOPLE: Record<string, { siteId: string; customRole: { ownSiteOnly: boolean } | null }> = {
  mgr: { siteId: "veghel", customRole: { ownSiteOnly: true } },
  someone: { siteId: "nj", customRole: { ownSiteOnly: false } },
};

vi.mock("@/lib/db", () => ({
  db: {
    hrSiteAccess: { findMany: async ({ where }: { where: { employeeId: string } }) => (where.employeeId === "nl" ? [{ siteId: "nl1" }] : []) },
    employee: { findFirst: async ({ where }: { where: { id: string } }) => PEOPLE[where.id] ?? null },
  },
}));

import { siteLimit } from "./site-limit";

describe("Site access", () => {
  it("holds Payroll Admin to its sites", async () => {
    expect(await siteLimit({ employeeId: "nl", role: "PAYROLL_ADMIN" })).toEqual(["nl1"]);
  });

  it("holds a custom role made from Payroll Admin to its sites too, though its built-in role is Employee", async () => {
    expect(await siteLimit({ employeeId: "nl", role: "EMPLOYEE" })).toEqual(["nl1"]);
  });

  it("never holds a System Admin, and no rows means every site", async () => {
    expect(await siteLimit({ employeeId: "nl", role: "SYSTEM_ADMIN" })).toBeNull();
    expect(await siteLimit({ employeeId: "someone", role: "PAYROLL_ADMIN" })).toBeNull();
  });

  it("holds a role marked Own site only to the site on the person's record when none is ticked", async () => {
    expect(await siteLimit({ employeeId: "mgr", role: "SUPERVISOR" })).toEqual(["veghel"]);
    expect(await siteLimit({ employeeId: "mgr", role: "SYSTEM_ADMIN" })).toBeNull();
  });
});
