import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import { bothReach, mayRun, MONEY_FIELDS, NOBODY, offered, PAY_SOURCES, TEAM_SOURCES, withReach, type ReportReach } from "./reach";
import { getAllDataSources } from "./data-sources";
import type { ReportConfig } from "@/lib/validators/report.schema";

const config: ReportConfig = {
  columns: ["employeeName", "regularHours", "payRate", "payCost"],
  filters: [{ field: "departmentId", operator: "eq", value: "d1" }],
  sortBy: [{ field: "payCost", direction: "desc" }, { field: "employeeName", direction: "asc" }],
  groupBy: ["department"],
  dateRange: { type: "custom", startDate: "2026-11-22", endDate: "2026-11-28" },
} as ReportConfig;

const company: ReportReach = { sites: null, people: null, pay: true };
const team: ReportReach = { sites: null, people: ["e1", "e2"], pay: false };

describe("withReach", () => {
  it("leaves a whole company report as it is", () => {
    expect(withReach(config, company)).toEqual(config);
  });

  it("holds a team to its people and takes every pay field off", () => {
    const held = withReach(config, team);
    expect(held.filters).toEqual([...config.filters, { field: "employeeId", operator: "in", value: ["e1", "e2"] }]);
    expect(held.columns).toEqual(["employeeName", "regularHours"]);
    expect(held.sortBy).toEqual([{ field: "employeeName", direction: "asc" }]);
  });

  it("matches nobody when the team is empty, rather than reading as no filter", () => {
    const held = withReach(config, { sites: [], people: [], pay: true });
    expect(held.filters).toContainEqual({ field: "employeeId", operator: "in", value: [NOBODY] });
    expect(held.filters).toContainEqual({ field: "siteId", operator: "in", value: [NOBODY] });
  });
});

describe("bothReach", () => {
  it("is what the creator and the reader may both see", () => {
    const hrAtTwoSites: ReportReach = { sites: ["s1", "s2"], people: null, pay: true };
    expect(bothReach(hrAtTwoSites, team)).toEqual({ sites: ["s1", "s2"], people: ["e1", "e2"], pay: false });
    expect(bothReach(company, company)).toEqual(company);
    expect(bothReach({ sites: ["s1", "s2"], people: null, pay: true }, { sites: ["s2", "s3"], people: null, pay: true }).sites).toEqual(["s2"]);
  });
});

describe("report types", () => {
  const sources = getAllDataSources();

  it("refuses pay reports without pay, and any type a team limit has not been checked on", () => {
    for (const id of PAY_SOURCES) expect(mayRun(id, team)).toBe(false);
    expect(mayRun("DAILY_HOURS", team)).toBe(true);
    expect(mayRun("SOMETHING_NEW", team)).toBe(false);
    expect(mayRun("SOMETHING_NEW", company)).toBe(true);
  });

  it("offers no money column or filter to someone without pay", () => {
    for (const s of offered(sources, team)) {
      expect(s.columns.filter((c) => MONEY_FIELDS.has(c.id))).toEqual([]);
      expect(s.filters.filter((f) => MONEY_FIELDS.has(f.id))).toEqual([]);
    }
  });

  it("marks every money column by its id", () => {
    const moneyish = /rate$|cost$|charge$|amount$|^pay(Rate|Cost|Amount)$/i;
    for (const s of sources) {
      for (const c of s.columns) if (moneyish.test(c.id)) expect(MONEY_FIELDS.has(c.id), `${s.id}.${c.id}`).toBe(true);
    }
  });

  it("can hold every type a team runs to the team's people", () => {
    // The scan reports filter in their own SQL (scan-report.ts, scans-not-recorded.ts).
    const ownSql = new Set(["SECURITY_SCAN", "TIME_CLOCK_SCAN", "SCANS_NOT_RECORDED"]);
    for (const s of sources) {
      if (!TEAM_SOURCES.has(s.id) || ownSql.has(s.id)) continue;
      expect(s.fieldMap.employeeId, s.id).toBeDefined();
      expect(s.fieldMap.employeeId.prismaPath.endsWith("id"), s.id).toBe(true);
    }
  });
});
