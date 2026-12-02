import { describe, expect, it } from "vitest";
import { ROLE_RANK, builtInRoleOf, editsPeers, givesRank, rankRole } from "./roles";

describe("changing the record of someone at your own level", () => {
  it("is open to HR Admins and System Admins (John Raefski adding Juan Munoz's work email)", () => {
    expect(editsPeers(ROLE_RANK.HR_ADMIN)).toBe(true);
    expect(editsPeers(ROLE_RANK.SYSTEM_ADMIN)).toBe(true);
  });

  it("still takes someone more senior below them", () => {
    expect([ROLE_RANK.EMPLOYEE, ROLE_RANK.SUPERVISOR, ROLE_RANK.PAYROLL_ADMIN].map(editsPeers)).toEqual([false, false, false]);
  });
});

describe("giving a role", () => {
  const sysAdmin = { isSuperAdmin: false, rank: ROLE_RANK.SYSTEM_ADMIN, role: "SYSTEM_ADMIN" };
  // HR Admin is at System Admin's rank in Bergen's roles
  const hrAdmin = { isSuperAdmin: false, rank: ROLE_RANK.SYSTEM_ADMIN, role: "HR_ADMIN" };

  it("lets a System Admin make another System Admin", () => {
    expect(givesRank(sysAdmin, ROLE_RANK.SYSTEM_ADMIN)).toBe(true);
    expect(givesRank(sysAdmin, ROLE_RANK.SUPER_ADMIN)).toBe(false);
  });

  it("keeps an HR Admin at the same rank to the roles below it", () => {
    expect(givesRank(hrAdmin, ROLE_RANK.SYSTEM_ADMIN)).toBe(false);
    expect(givesRank(hrAdmin, ROLE_RANK.PAYROLL_ADMIN)).toBe(true);
  });

  it("gives a System Admin viewing as Payroll Admin only what Payroll Admin could", () => {
    const viewing = { ...sysAdmin, rank: ROLE_RANK.PAYROLL_ADMIN };
    expect(givesRank(viewing, ROLE_RANK.PAYROLL_ADMIN)).toBe(false);
    expect(givesRank(viewing, ROLE_RANK.SUPERVISOR)).toBe(true);
  });
});

describe("companyRank", () => {
  it("never lets a company role outrank a System Admin, so never a super admin", async () => {
    const { companyRank, COMPANY_TOP_RANK, ROLE_RANK } = await import("./roles");
    expect(COMPANY_TOP_RANK).toBe(ROLE_RANK.SYSTEM_ADMIN);
    expect(companyRank(100)).toBe(ROLE_RANK.SYSTEM_ADMIN);
    expect(companyRank(5)).toBeLessThan(ROLE_RANK.SUPER_ADMIN);
    expect(companyRank(2)).toBe(2);
    expect(companyRank(-3)).toBe(0);
  });
});

describe("role rank input", () => {
  it("refuses a rank above System Admin", async () => {
    const { createRoleSchema, updateRoleSchema } = await import("@/lib/validators/role.schema");
    expect(createRoleSchema.safeParse({ name: "x", rank: 5, permissions: [] }).success).toBe(false);
    expect(updateRoleSchema.safeParse({ id: "x", rank: 100 }).success).toBe(false);
    expect(createRoleSchema.safeParse({ name: "x", rank: 4, permissions: [] }).success).toBe(true);
  });
});


describe("Built-in role of a role", () => {
  const SYSTEM = { Manager: "SUPERVISOR", "Payroll Admin": "PAYROLL_ADMIN" };

  it("keeps a built-in role's own, whatever its switches say", () => {
    expect(builtInRoleOf({ isSystem: true, name: "Manager", rank: 1, worksAtRank: true }, SYSTEM)).toBe("SUPERVISOR");
    expect(builtInRoleOf({ isSystem: true, name: "Payroll Admin", rank: 2 }, SYSTEM)).toBe("PAYROLL_ADMIN");
  });

  it("leaves a custom role at Employee unless it works at its rank, as before", () => {
    expect(builtInRoleOf({ isSystem: false, name: "Agency (View Only)", rank: 1, worksAtRank: false }, SYSTEM)).toBe("EMPLOYEE");
    expect(builtInRoleOf({ isSystem: false, name: "Payroll Admin NL", rank: 2 }, SYSTEM)).toBe("EMPLOYEE");
    expect(builtInRoleOf(null, SYSTEM)).toBe("EMPLOYEE");
  });

  it("gives a custom role that works at its rank that rank's built-in role, never System Admin", () => {
    expect(builtInRoleOf({ isSystem: false, name: "NL Manager", rank: 1, worksAtRank: true }, SYSTEM)).toBe("SUPERVISOR");
    expect(builtInRoleOf({ isSystem: false, name: "Payroll Admin NL", rank: 2, worksAtRank: true }, SYSTEM)).toBe("PAYROLL_ADMIN");
    expect(rankRole(4)).toBe("HR_ADMIN");
    expect(rankRole(99)).toBe("HR_ADMIN");
    expect(rankRole(-1)).toBe("EMPLOYEE");
  });
});
