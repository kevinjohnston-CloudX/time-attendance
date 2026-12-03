import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
vi.mock("@/lib/db", () => ({ db: { employee: { findMany: (...a: unknown[]) => findMany(...a) } } }));
vi.mock("@/lib/rbac/permission-resolver", () => ({ hasPermissionByLegacy: async (role: string) => role !== "plain" }));

import { coversSite, hrApprovers } from "./approvers";

const person = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  userId: `u-${id}`,
  siteId: "home",
  customRoleId: "hr",
  customRole: { ownSiteOnly: false },
  siteAccess: [],
  ...over,
});

describe("hrApprovers", () => {
  beforeEach(() => findMany.mockReset());

  it("never asks for System or Super Admins", async () => {
    findMany.mockResolvedValue([]);
    await hrApprovers("t1");
    expect(findMany.mock.calls[0][0].where.role).toEqual({ notIn: ["SYSTEM_ADMIN", "SUPER_ADMIN"] });
  });

  it("keeps people whose role approves, with the sites they are held to", async () => {
    findMany.mockResolvedValue([
      person("a"),
      person("b", { siteAccess: [{ siteId: "s1" }, { siteId: "s2" }] }),
      person("c", { customRole: { ownSiteOnly: true } }),
      person("d", { customRoleId: "plain" }),
    ]);
    const list = await hrApprovers("t1");
    expect(list.map((a) => [a.employeeId, a.sites])).toEqual([
      ["a", null],
      ["b", ["s1", "s2"]],
      ["c", ["home"]],
    ]);
    expect(coversSite(list[2], "home")).toBe(true);
    expect(coversSite(list[2], "other")).toBe(false);
  });
});
