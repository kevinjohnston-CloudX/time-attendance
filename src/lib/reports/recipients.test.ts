import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  people: [] as { email: string | null; workEmail: string | null }[],
  agency: null as { reportEmails: string[] } | null,
  agencyWhere: null as unknown,
}));

vi.mock("@/lib/db", () => ({
  db: {
    $queryRaw: async () => state.people,
    agency: {
      findFirst: async (args: { where: unknown }) => {
        state.agencyWhere = args.where;
        return state.agency;
      },
    },
  },
}));

import { recipientsOutsideCompany, soleAgencyId } from "./recipients";

const lyneer = (extra: object[] = []) => ({
  filters: [{ field: "agencyId", operator: "in", value: ["ag-lyneer"] }, { field: "siteId", operator: "in", value: ["site-6002"] }, ...extra],
});

describe("soleAgencyId", () => {
  it("reads an hours report filtered to one agency", () => {
    expect(soleAgencyId("DAILY_HOURS", lyneer())).toBe("ag-lyneer");
    expect(soleAgencyId("HOURS_AND_PAY", { filters: [{ field: "agencyId", operator: "eq", value: "ag-lyneer" }] })).toBe("ag-lyneer");
  });

  it("refuses two agencies, none, or a report that is not about hours", () => {
    expect(soleAgencyId("DAILY_HOURS", { filters: [{ field: "agencyId", operator: "in", value: ["a", "b"] }] })).toBeNull();
    expect(soleAgencyId("DAILY_HOURS", { filters: [{ field: "agencyId", operator: "in", value: [] }] })).toBeNull();
    expect(soleAgencyId("DAILY_HOURS", { filters: [] })).toBeNull();
    expect(soleAgencyId("EMPLOYEES", lyneer())).toBeNull();
    expect(soleAgencyId("DAILY_HOURS", null)).toBeNull();
  });

  it("needs every agency filter to name the same one", () => {
    expect(soleAgencyId("DAILY_HOURS", lyneer([{ field: "agencyId", operator: "in", value: ["ag-leading"] }]))).toBeNull();
    expect(soleAgencyId("DAILY_HOURS", lyneer([{ field: "agencyId", operator: "in", value: ["ag-lyneer"] }]))).toBe("ag-lyneer");
    expect(soleAgencyId("DAILY_HOURS", lyneer([{ field: "agencyId", operator: "notIn", value: ["x"] }]))).toBeNull();
  });
});

describe("recipientsOutsideCompany", () => {
  beforeEach(() => {
    state.people = [{ email: "hr@bergenlogistics.com", workEmail: "hr@bergenlogistics.com" }];
    state.agency = { reportEmails: ["Payroll@Lyneer.com"] };
    state.agencyWhere = null;
  });

  it("lets the agency's report emails receive its own report", async () => {
    const out = await recipientsOutsideCompany("t1", ["payroll@lyneer.com", "hr@bergenlogistics.com"], { dataSource: "DAILY_HOURS", config: lyneer() });
    expect(out).toEqual([]);
    expect(state.agencyWhere).toMatchObject({ id: "ag-lyneer", tenantId: "t1" });
  });

  it("keeps them out of any other report", async () => {
    expect(await recipientsOutsideCompany("t1", ["payroll@lyneer.com"])).toEqual(["payroll@lyneer.com"]);
    expect(
      await recipientsOutsideCompany("t1", ["payroll@lyneer.com"], { dataSource: "DAILY_HOURS", config: { filters: [] } }),
    ).toEqual(["payroll@lyneer.com"]);
    expect(await recipientsOutsideCompany("t1", ["payroll@lyneer.com"], { dataSource: "EMPLOYEES", config: lyneer() })).toEqual(["payroll@lyneer.com"]);
  });

  it("does not open the agency's whole domain, and an inactive agency sends nothing", async () => {
    const report = { dataSource: "DAILY_HOURS", config: lyneer() };
    expect(await recipientsOutsideCompany("t1", ["boss@lyneer.com"], report)).toEqual(["boss@lyneer.com"]);
    state.agency = null;
    expect(await recipientsOutsideCompany("t1", ["payroll@lyneer.com"], report)).toEqual(["payroll@lyneer.com"]);
  });
});
