import { db } from "@/lib/db";
import { hasPermission, type Permission } from "@/lib/rbac/permissions";
import { hasPermissionByLegacy } from "@/lib/rbac/permission-resolver";
import { siteLimit } from "@/lib/rbac/site-limit";
import { getSubordinateIds } from "@/lib/get-subordinate-ids";
import type { ReportConfig } from "@/lib/validators/report.schema";
import type { DataSourceDefinition, ReportResult } from "./data-sources";

/**
 * Whose hours a report may show, and whether it may show pay.
 *
 * <p>Reports were built for HR and payroll, who reach the whole company (or
 * the sites on their record). A Manager reaches their team: the people who
 * report to them and the sites and departments on their record, the same
 * people their Timecards list. Pay rates and pay need "See pay rates".
 *
 * <p>A report runs inside both its creator's reach and the reach of the
 * person opening it. HR and payroll reach the whole company, so for them a
 * report reads exactly as before; a Manager opening a report HR published
 * to the company sees their own people in it, and no pay. A scheduled email
 * has nobody opening it and runs in its creator's reach.
 *
 * <p>Read at every run, so a change to someone's role or access reaches their
 * saved and emailed reports at once.
 */
export interface ReportReach {
  /** The sites, or null for every site. */
  sites: string[] | null;
  /** The people, by employee id, or null for everyone the sites allow. */
  people: string[] | null;
  /** Pay rates, pay and charge figures. */
  pay: boolean;
}

/** Roles that see the whole company's hours on the supervisor screens (rbac/scope.ts). */
const COMPANY_WIDE_ROLES = ["PAYROLL_ADMIN", "HR_ADMIN", "SYSTEM_ADMIN", "SUPER_ADMIN"];

/** Reaches nothing: a person who is not anyone's employee and not a super admin. */
const NOTHING: ReportReach = { sites: null, people: [], pay: false };
const EVERYTHING: ReportReach = { sites: null, people: null, pay: true };

/** A list that matches nobody in every report type, the raw SQL ones included (an empty IN reads as no filter there). */
export const NOBODY = "__nobody__";

export async function reportReach(userId: string): Promise<ReportReach> {
  const [user, employee] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: { isSuperAdmin: true } }),
    db.employee.findUnique({ where: { userId }, select: { id: true, role: true, tenantId: true, customRoleId: true } }),
  ]);
  if (!employee) return user?.isSuperAdmin ? EVERYTHING : NOTHING;

  const can = (p: Permission) =>
    employee.customRoleId ? hasPermissionByLegacy(employee.customRoleId, p) : Promise.resolve(hasPermission(employee.role, p));
  const [wholeCompany, pay, sites] = await Promise.all([
    // A custom role made from Payroll Admin leaves the built-in role at
    // Employee, so seeing every timecard counts as the company too.
    COMPANY_WIDE_ROLES.includes(employee.role) ? Promise.resolve(true) : can("TIMECARD_VIEW_ANY"),
    can("PAY_VIEW"),
    siteLimit({ employeeId: employee.id, role: employee.role }),
  ]);
  if (wholeCompany) return { sites, people: null, pay };
  const team = await getSubordinateIds(employee.id, employee.tenantId);
  // Held to sites too, the team is the people at them (a Manager's sites are already in the team).
  return { sites: null, people: team, pay };
}

/** What both may see: a report opened by someone, inside its creator's reach and theirs. */
export function bothReach(a: ReportReach, b: ReportReach): ReportReach {
  const meet = (x: string[] | null, y: string[] | null) => (x === null ? y : y === null ? x : x.filter((v) => y.includes(v)));
  return { sites: meet(a.sites, b.sites), people: meet(a.people, b.people), pay: a.pay && b.pay };
}

/** A report's own filters, and "site is one of" and "person is one of" its reach. */
export function withReach(config: ReportConfig, reach: ReportReach): ReportConfig {
  const filters = [...config.filters];
  if (reach.sites) filters.push({ field: "siteId", operator: "in", value: reach.sites.length ? reach.sites : [NOBODY] });
  if (reach.people) filters.push({ field: "employeeId", operator: "in", value: reach.people.length ? reach.people : [NOBODY] });
  if (reach.pay) return { ...config, filters };
  // No pay: its columns, sorts and filters are dropped, so nothing is
  // worked out, ordered or picked by an amount the person may not see.
  return {
    ...config,
    filters: filters.filter((f) => !MONEY_FIELDS.has(f.field)),
    columns: config.columns.filter((c) => !MONEY_FIELDS.has(c)),
    sortBy: config.sortBy.filter((s) => !MONEY_FIELDS.has(s.field)),
    groupBy: config.groupBy?.filter((g) => !MONEY_FIELDS.has(g)),
  };
}

/**
 * The columns that carry money, in any report type: rates, pay and charges.
 * Marked here by id rather than on each type, so a new money column with one
 * of these ids is hidden without anyone remembering to.
 */
export const MONEY_FIELDS = new Set([
  "payRate", "payAmount", "payCost", "chargeRate", "chargeCost", "regCharge", "otCharge", "dtCharge", "obbbAmount",
]);

/** Report types that are about pay, offered only to people who may see it. */
export const PAY_SOURCES = new Set(["HOURS_AND_PAY", "LABOR_COST"]);

/**
 * Report types a reach limited to a team can run: each one honours the
 * "person is one of" filter (employeeId), checked by reach.test.ts. A type
 * missing here is refused to a team, rather than run without the limit.
 */
export const TEAM_SOURCES = new Set([
  "HOURS_SUMMARY", "ATTENDANCE_DETAIL", "DAILY_HOURS", "LEAVE_SUMMARY", "LEAVE_BALANCE", "PUNCH_AUDIT",
  "EXCEPTION_REPORT", "SECURITY_SCAN", "TIME_CLOCK_SCAN", "EMPLOYEES", "LABOR_COST", "TIMESHEET_NOTES",
  "TIME_OFF_HISTORY", "TIME_OFF_SUMMARY", "SCHEDULED_HOURS", "SCANS_NOT_RECORDED", "HOURS_TO_DATE",
  "WEEKLY_OVERTIME", "ATTENDANCE_SUMMARY", "HOURS_AND_PAY",
]);

/** Whether a reach may run a report type at all. */
export function mayRun(sourceId: string, reach: ReportReach): boolean {
  if (!reach.pay && PAY_SOURCES.has(sourceId)) return false;
  if (reach.people && !TEAM_SOURCES.has(sourceId)) return false;
  return true;
}

/** The report types and columns a reach is offered when building a report. */
export function offered<T extends Pick<DataSourceDefinition, "id" | "columns" | "filters">>(sources: T[], reach: ReportReach): T[] {
  return sources
    .filter((s) => mayRun(s.id, reach))
    .map((s) =>
      reach.pay
        ? s
        : { ...s, columns: s.columns.filter((c) => !MONEY_FIELDS.has(c.id)), filters: s.filters.filter((f) => !MONEY_FIELDS.has(f.id)) },
    );
}

/** Runs a report inside a reach: refused when the type is out of it, and no money in what comes back. */
export async function runInReach(source: DataSourceDefinition, config: ReportConfig, tenantId: string, reach: ReportReach, ctx?: Parameters<DataSourceDefinition["execute"]>[2]): Promise<ReportResult> {
  if (!mayRun(source.id, reach)) throw new Error("This report type isn't available to you.");
  const result = await source.execute(withReach(config, reach), tenantId, ctx);
  if (reach.pay) return result;
  // The columns were never asked for; this also takes any amount a report
  // type works out on its own off the lines that reach the browser.
  const strip = (row: Record<string, unknown>) => {
    let out = row;
    for (const k of MONEY_FIELDS) if (k in out) { if (out === row) out = { ...row }; delete out[k]; }
    return out;
  };
  return { ...result, columns: result.columns.filter((c) => !MONEY_FIELDS.has(c.id)), rows: result.rows.map(strip) };
}
