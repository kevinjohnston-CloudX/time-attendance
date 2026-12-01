import { Prisma, type PayFrequency } from "@prisma/client";
import { db } from "@/lib/db";
import { periodDayRange } from "@/lib/pay-period-days";
import { readable } from "../readable";
import { timesheetPayPeriodWhere } from "../date-scope";
import { daysOf, describeSpan, type DaySpan } from "../period";
import type { DataSourceDefinition, ExecuteContext, ReportResult } from "./index";
import { buildWhereClause, buildOrderBy, sortRowsInMemory, type FieldMap, compareText } from "../query-builder";
import type { ReportConfig } from "@/lib/validators/report.schema";
import { hoursForTimesheets } from "@/lib/payroll/timecard-hours.server";
import { NO_HOURS, type TimecardHours } from "@/lib/payroll/timecard-hours";

const fieldMap: FieldMap = {
  employeeName:  { prismaPath: "employee.user.name",       type: "string" },
  employeeCode:  { prismaPath: "employee.wmsId",           type: "string" },
  department:    { prismaPath: "employee.department.name",  type: "string" },
  departmentId:  { prismaPath: "employee.departmentId",     type: "string" },
  site:          { prismaPath: "employee.site.name",        type: "string" },
  siteId:        { prismaPath: "employee.siteId",           type: "string" },
  employeeId: { prismaPath: "employee.id", type: "string" },
  status:        { prismaPath: "status",                    type: "string" },
  payPeriodId:   { prismaPath: "payPeriodId",               type: "string" },
};

export const hoursSummarySource: DataSourceDefinition = {
  id: "HOURS_SUMMARY",
  label: "Hours summary",
  description: "Regular, overtime and double time hours for each employee, with their PTO balance.",
  icon: "Clock",
  columns: [
    { id: "employeeName",  label: "Employee",   type: "string",  defaultVisible: true },
    { id: "employeeCode",  label: "Badge ID",   type: "string",  defaultVisible: false },
    { id: "department",    label: "Department",  type: "string",  defaultVisible: true },
    { id: "site",          label: "Site",        type: "string",  defaultVisible: true },
    { id: "regMinutes",    label: "Regular",         type: "number",  defaultVisible: true },
    { id: "otMinutes",     label: "Overtime",          type: "number",  defaultVisible: true },
    { id: "dtMinutes",     label: "Double time",          type: "number",  defaultVisible: true },
    { id: "ptoMinutes",    label: "PTO balance",         type: "number",  defaultVisible: true },
    { id: "sickMinutes",   label: "Sick",        type: "number",  defaultVisible: false },
    { id: "holidayMinutes",label: "Holiday",     type: "number",  defaultVisible: false },
    { id: "vacationMinutes", label: "PTO taken",  type: "number",  defaultVisible: false },
    { id: "otherLeaveMinutes", label: "Other paid leave", type: "number", defaultVisible: false },
    { id: "unpaidMinutes", label: "Unpaid time off", type: "number", defaultVisible: false },
    // Hours worked: regular, overtime and double time. NovaTime's "Work Hr Total".
    { id: "totalMinutes",  label: "Worked total", type: "number",  defaultVisible: true },
    // Everything paid: worked, paid time off and holidays. NovaTime's "Total Hrs".
    { id: "paidTotalMinutes", label: "Total paid", type: "number", defaultVisible: false },
    { id: "premiumMinutes", label: "Meal premium", type: "number", defaultVisible: false },
    { id: "status",        label: "Timesheet status",      type: "string",  defaultVisible: true },
  ],
  filters: [
    { id: "employeeName", label: "Employee name", type: "string", operators: ["contains", "eq"] },
    { id: "employeeCode", label: "Badge ID", type: "string", operators: ["contains", "eq"] },
    { id: "departmentId", label: "Department", type: "string", operators: ["eq", "in"] },
    { id: "siteId", label: "Site", type: "string", operators: ["eq", "in"] },
    { id: "status", label: "Timesheet status", type: "string", operators: ["eq", "in"],
      options: [
        { value: "OPEN", label: "Open" },
        { value: "LOCKED", label: "Locked" },
      ] },
  ],
  groupableFields: ["department", "site", "status"],
  fieldMap,

  async execute(config: ReportConfig, tenantId: string, ctx?: ExecuteContext): Promise<ReportResult> {
    // Dates rather than a pay period: the hours worked on those days.
    if (config.dateRange.type !== "payPeriod") {
      return hoursOnDays(config, tenantId, daysOf(config.dateRange, ctx?.timezone, ctx?.now));
    }

    const dateWhere = await timesheetPayPeriodWhere(config.dateRange, tenantId);
    const filterWhere = buildWhereClause(config.filters, fieldMap);

    const where = {
      ...dateWhere,
      ...filterWhere,
      employee: {
        tenantId,
        ...(filterWhere.employee as Record<string, unknown> ?? {}),
      },
    };

    const orderBy = [
      ...(config.sortBy.length > 0 ? buildOrderBy(config.sortBy, fieldMap) : [{ employee: { user: { name: "asc" as const } } }]),
      // The id last, so people who tie keep one order from run to run.
      { id: "asc" as const },
    ];

    const timesheets = await db.timesheet.findMany({
      where,
      include: {
        employee: { include: { user: true, department: true, site: true } },
      },
      orderBy,
      // No limit here: a weekly person's two timesheets become one line
      // below, so the limit is applied to people, after that. Taken here, a
      // preview of 100 timesheets came back as 97 people and read as complete.
    });

    // Get PTO balances for the relevant employees. This is what each person
    // has left this year, not PTO taken in the period, hence "PTO balance".
    const ptoByEmployee = await ptoBalances(timesheets.map((ts) => ts.employeeId));

    // Every hour as the timecard shows it, counted from its lines with the one
    // shared rule (lib/payroll/timecard-hours), never the saved totals, which
    // fall behind when a line is recoded or leave is added later. Meal premium
    // is an hour of pay, not hours worked, so it stays out of Regular and Total.
    const hours = await hoursForTimesheets(timesheets.map((ts) => ts.id));

    // Build rows: one per timesheet, then one per person, below.
    const perTimesheet = timesheets.map((ts) => {
      const h = hours.get(ts.id) ?? NO_HOURS;
      // Paid hours of a code: its hours less any under a code set to Not paid.
      const paid = (b: string) => (h.byBucket[b] ?? 0) - (h.notPaidByBucket[b] ?? 0);

      const reg = paid("REG");
      const ot = paid("OT");
      const dt = paid("DT");
      const pto = ptoByEmployee[ts.employeeId] ?? 0;
      const sick = paid("SICK");
      const holiday = paid("HOLIDAY");

      return {
        employeeName: ts.employee.user?.name ?? ts.employeeId,
        employeeCode: ts.employee.wmsId ?? ts.employee.employeeCode,
        department: ts.employee.department.name,
        site: ts.employee.site.name,
        regMinutes: reg,
        otMinutes: ot,
        dtMinutes: dt,
        ptoMinutes: pto,
        sickMinutes: sick,
        holidayMinutes: holiday,
        ...leaveColumns(leaveOf(h), reg + ot + dt, sick, holiday),
        totalMinutes: reg + ot + dt,
        premiumMinutes: h.premium,
        status: readable("timesheetStatus", ts.status) ?? "",
      };
    });

    // A pay period across every pay group holds two weekly timesheets for
    // someone paid weekly, which listed them twice. Their hours are added
    // together into one line, in the order the first one came.
    const byPerson = new Map<string, (typeof perTimesheet)[number]>();
    perTimesheet.forEach((row, i) => {
      const person = timesheets[i].employeeId;
      const seen = byPerson.get(person);
      if (!seen) {
        byPerson.set(person, { ...row });
        return;
      }
      for (const k of [
        "regMinutes", "otMinutes", "dtMinutes", "sickMinutes", "holidayMinutes", "totalMinutes", "premiumMinutes",
        "vacationMinutes", "otherLeaveMinutes", "unpaidMinutes", "paidTotalMinutes",
      ] as const) {
        seen[k] += row[k];
      }
      if (!seen.status.split(" and ").includes(row.status)) seen.status = [seen.status, row.status].sort().join(" and ");
    });
    const rows = [...byPerson.values()];

    // Every sort on the merged people, so a sort by a name then by hours keeps
    // the name order (sorting only the hours here undid the database sort).
    const sortedRows = sortRowsInMemory(rows, config.sortBy, {});

    // Select only requested columns
    const colById = Object.fromEntries(hoursSummarySource.columns.map((c) => [c.id, c]));
    const visibleColumns = config.columns.map((id) => colById[id]).filter(Boolean);

    return {
      columns: visibleColumns.map((c) => ({
        id: c.id,
        label: c.label,
        type: c.type,
      })),
      rows: config.limit ? sortedRows.slice(0, config.limit) : sortedRows,
      totalRows: sortedRows.length,
    };
  },
};

// ─── Hours on chosen days ───────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const utcDate = (day: string) => new Date(`${day}T00:00:00.000Z`);

/**
 * The hours worked on a run of days, one row per person, however their pay
 * periods fall. "Last week" used to count only the pay periods that fit
 * inside it, which left out everyone paid every two weeks. The hours are the
 * timecard's own lines added up by the day they are dated, as Daily hours
 * counts them, so the two reports agree on any run of days.
 *
 * <p>Who is in: everyone with a timesheet whose pay period touches the days,
 * so a person with no hours shows with zeros, as they do for a pay period.
 * Overtime is the overtime earned on those days; a week's overtime that
 * started on a day outside them is not in.
 */
async function hoursOnDays(config: ReportConfig, tenantId: string, span: DaySpan): Promise<ReportResult> {
  // The filters on the person and the one on the timecard's status are built
  // on their own, as Daily hours builds them. Built together, two filters or
  // more came back as one AND list with no person part, and every one of them
  // was dropped: a report held to some sites, with one filter of its own,
  // read every site.
  const PERSON = "employee.";
  const personFields: FieldMap = Object.fromEntries(
    Object.entries(fieldMap)
      .filter(([, f]) => f.prismaPath.startsWith(PERSON))
      .map(([id, f]) => [id, { ...f, prismaPath: f.prismaPath.slice(PERSON.length) }]),
  );
  const employeeFilter = buildWhereClause(config.filters, personFields);
  const statuses = statusesOf(buildWhereClause(config.filters, { status: fieldMap.status }).status);
  const period = { start: span.start, end: span.end, label: describeSpan(span) };
  const colById = Object.fromEntries(hoursSummarySource.columns.map((c) => [c.id, c]));
  const columns = config.columns
    .map((id) => colById[id])
    .filter(Boolean)
    .map((c) => ({ id: c.id, label: c.label, type: c.type }));

  // The pay periods that touch the days. Their stored dates do not say their
  // last day on their own (see pay-period-days), so they are read here.
  const candidates = await db.payPeriod.findMany({
    where: {
      tenantId,
      startDate: { lt: new Date(utcDate(span.end).getTime() + DAY_MS) },
      endDate: { gte: new Date(utcDate(span.start).getTime() - DAY_MS) },
    },
    select: { id: true, startDate: true, endDate: true, ruleSet: { select: { payFrequency: true } }, tenant: { select: { payFrequency: true } } },
  });
  const periodIds = candidates
    .filter((p) => {
      const { firstDay, lastDay } = periodDayRange(p, (p.ruleSet?.payFrequency ?? p.tenant.payFrequency) as PayFrequency);
      return firstDay <= span.end && lastDay >= span.start;
    })
    .map((p) => p.id);
  if (periodIds.length === 0) return { columns, rows: [], totalRows: 0, period };

  const timesheetWhere = {
    payPeriodId: { in: periodIds },
    ...(statuses ? { status: { in: statuses } } : {}),
  } as Prisma.TimesheetWhereInput;

  const people = await db.employee.findMany({
    where: { tenantId, ...employeeFilter, timesheets: { some: timesheetWhere } } as Prisma.EmployeeWhereInput,
    select: {
      id: true, wmsId: true, employeeCode: true,
      user: { select: { name: true } },
      department: { select: { name: true } },
      site: { select: { name: true } },
      timesheets: { where: timesheetWhere, select: { status: true } },
    },
  });
  if (people.length === 0) return { columns, rows: [], totalRows: 0, period };
  const ids = people.map((p) => p.id);

  // Added up in the database, by person and kind of hours.
  const sums = await db.$queryRaw<{ employeeId: string; segmentType: string; payBucket: string; isPaid: boolean; minutes: number }[]>`
    SELECT t."employeeId", s."segmentType"::text AS "segmentType", s."payBucket"::text AS "payBucket", s."isPaid",
           SUM(s."durationMinutes")::float8 AS minutes
    FROM work_segments s
    JOIN timesheets t ON t.id = s."timesheetId"
    WHERE s."segmentDate" BETWEEN ${utcDate(span.start)}::date AND ${utcDate(span.end)}::date
      AND t."employeeId" = ANY(${ids})
      ${statuses ? Prisma.sql`AND t.status::text = ANY(${statuses})` : Prisma.empty}
    GROUP BY 1, 2, 3, 4`;

  // The same lines the pay period totals are built from: worked time by its
  // bucket, sick leave, holidays, and paid meal premiums on their own.
  const blank = () => ({ reg: 0, ot: 0, dt: 0, sick: 0, holiday: 0, premium: 0, leave: { vacation: 0, other: 0, unpaid: 0 } as LeaveHours });
  const hours = new Map<string, ReturnType<typeof blank>>();
  for (const s of sums) {
    const h = hours.get(s.employeeId) ?? blank();
    const m = Number(s.minutes) || 0;
    if (s.segmentType === "WORK") {
      if (s.payBucket === "REG") h.reg += m;
      else if (s.payBucket === "OT") h.ot += m;
      else if (s.payBucket === "DT") h.dt += m;
    } else if (s.segmentType === "LEAVE") {
      if (s.payBucket === "SICK" && s.isPaid) h.sick += m;
      addLeave(h.leave, s.payBucket, s.isPaid, m);
    }
    else if (s.segmentType === "HOLIDAY") h.holiday += m;
    else if (s.segmentType === "MEAL_PREMIUM" && s.isPaid) h.premium += m;
    hours.set(s.employeeId, h);
  }

  const pto = await ptoBalances(ids);

  const rows = people.map((p) => {
    const h = hours.get(p.id) ?? blank();
    const states = [...new Set(p.timesheets.map((t) => readable("timesheetStatus", t.status)))].sort();
    return {
      employeeName: p.user?.name ?? p.employeeCode,
      employeeCode: p.wmsId ?? p.employeeCode,
      department: p.department.name,
      site: p.site.name,
      regMinutes: h.reg,
      otMinutes: h.ot,
      dtMinutes: h.dt,
      ptoMinutes: pto[p.id] ?? 0,
      sickMinutes: h.sick,
      holidayMinutes: h.holiday,
      ...leaveColumns(h.leave, h.reg + h.ot + h.dt, h.sick, h.holiday),
      totalMinutes: h.reg + h.ot + h.dt,
      premiumMinutes: h.premium,
      // The days can cross two timesheets, one locked and one still open.
      status: states.join(" and "),
    };
  });

  rows.sort((a, b) => compareText(String(a.employeeName), String(b.employeeName)));
  const sorted = sortRowsInMemory(rows, config.sortBy, {});
  const limited = config.limit ? sorted.slice(0, config.limit) : sorted;
  return { columns, rows: limited, totalRows: sorted.length, period };
}

/** The statuses a Timesheet status filter keeps, or null for no filter. */
function statusesOf(where: unknown): string[] | null {
  if (where === undefined) return null;
  if (typeof where === "string") return [where];
  const list = (where as { in?: unknown }).in;
  if (Array.isArray(list)) return list.map(String);
  // Only "is" and "is any of" are offered for status.
  throw new Error("Unsupported timesheet status filter.");
}

/** What each person has left of their PTO this year, in minutes. */
async function ptoBalances(employeeIds: string[]): Promise<Record<string, number>> {
  if (employeeIds.length === 0) return {};
  const balances = await db.leaveBalance.findMany({
    where: { employeeId: { in: employeeIds }, leaveType: { category: "PTO" }, accrualYear: new Date().getFullYear() },
    select: { employeeId: true, balanceMinutes: true },
  });
  const out: Record<string, number> = {};
  for (const b of balances) out[b.employeeId] = (out[b.employeeId] ?? 0) + b.balanceMinutes;
  return out;
}

/** Time off taken: paid PTO, other paid leave (sick has its own column), and unpaid. */
type LeaveHours = { vacation: number; other: number; unpaid: number };

/**
 * A timecard's time off for the columns, from the shared count: paid PTO as
 * vacation, other paid leave as other, and as unpaid both the leave lines
 * marked unpaid and any hours under a code set to Not paid (FMLA).
 */
function leaveOf(h: TimecardHours): LeaveHours {
  const t: LeaveHours = { vacation: 0, other: 0, unpaid: 0 };
  for (const [b, m] of Object.entries(h.byBucket)) {
    if (b === "REG" || b === "OT" || b === "DT" || b === "HOLIDAY") continue;
    const notPaid = h.notPaidByBucket[b] ?? 0;
    addLeave(t, b, true, m - notPaid);
    t.unpaid += notPaid;
  }
  for (const m of Object.values(h.unpaidLeaveByBucket)) t.unpaid += m;
  return t;
}

function addLeave(t: LeaveHours, bucket: string, isPaid: boolean, minutes: number) {
  if (!isPaid) t.unpaid += minutes;
  else if (bucket === "PTO") t.vacation += minutes;
  else if (bucket !== "SICK") t.other += minutes;
}

/** The time off columns, and the paid total: worked, paid time off and holidays. */
function leaveColumns(l: LeaveHours | undefined, worked: number, sick: number, holiday: number) {
  const t = l ?? { vacation: 0, other: 0, unpaid: 0 };
  return {
    vacationMinutes: t.vacation,
    otherLeaveMinutes: t.other,
    unpaidMinutes: t.unpaid,
    paidTotalMinutes: worked + sick + t.vacation + t.other + holiday,
  };
}
