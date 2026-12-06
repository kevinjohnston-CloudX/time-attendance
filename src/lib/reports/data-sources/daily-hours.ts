import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import type { DataSourceDefinition, ReportResult } from "./index";
import { buildWhereClause, sortRowsInMemory, type FieldMap, compareText } from "../query-builder";
import { periodDayRange } from "@/lib/pay-period-days";
import { REPORT_ROW_LIMIT, type ReportConfig } from "@/lib/validators/report.schema";
import { personTimeZone } from "@/lib/utils/person-time-zone";
import { tenantWeekStart } from "../moving-period";
import { timesheetPayPeriodWhere } from "../date-scope";
import { filterRowsInMemory } from "../query-builder";
import { textFilter } from "../scope";
import { readable } from "../readable";
import { snapToLocalTime } from "@/lib/utils/date";
import { codePaidUnder, overtimeCodesOf } from "../overtime-pay-code";
import { rateInEffect } from "@/lib/pay-rates";
import { dateFormat } from "@/lib/utils/date-format";
import { byRoundedTime } from "@/lib/utils/punch-order";

const fieldMap: FieldMap = {
  employeeName:  { prismaPath: "timesheet.employee.user.name",       type: "string" },
  employeeCode:  { prismaPath: "timesheet.employee.wmsId",           type: "string" },
  department:    { prismaPath: "timesheet.employee.department.name",  type: "string" },
  departmentId:  { prismaPath: "timesheet.employee.departmentId",     type: "string" },
  site:          { prismaPath: "timesheet.employee.site.name",        type: "string" },
  siteId:        { prismaPath: "timesheet.employee.siteId",           type: "string" },
  employeeId: { prismaPath: "timesheet.employee.id", type: "string" },
  payType:       { prismaPath: "timesheet.employee.payType",          type: "string" },
  agencyId:      { prismaPath: "timesheet.employee.agencyId",         type: "string" },
  segmentDate:   { prismaPath: "segmentDate",                         type: "date" },
};

/** The filters read as text on the finished lines, not as numbers. */
const TEXT_FILTERS = ["dayType", "attendance"];

/** Attendance, in the order the filter offers it. */
export const ATTENDANCE = ["Present", "Absent", "Time off", "Holiday", "Hours without punches", "No hours"] as const;

/**
 * A day's attendance: Present when the time clock has a clock in for it, a
 * missing punch included; otherwise what the day held. "Hours without
 * punches" is a day paid with no clock in (salaried autopay, hours HR added).
 */
export function attendanceOf(clockedIn: boolean, dayType: string): (typeof ATTENDANCE)[number] {
  if (clockedIn) return "Present";
  if (dayType === "Absent") return "Absent";
  if (dayType === "Time off") return "Time off";
  if (dayType === "Holiday") return "Holiday";
  if (dayType === "Worked" || dayType === "Late") return "Hours without punches";
  return "No hours";
}

export const dailyHoursSource: DataSourceDefinition = {
  id: "DAILY_HOURS",
  label: "Daily hours",
  description: "One row per employee per day: clock in and clock out, regular, overtime and double time worked, time off and holiday hours, the day's paid total, and its agency, rates and cost.",
  icon: "CalendarClock",
  columns: [
    { id: "employeeName",    label: "Employee",       type: "string",  defaultVisible: true },
    { id: "employeeCode",    label: "Badge ID",       type: "string",  defaultVisible: false },
    { id: "department",      label: "Department",     type: "string",  defaultVisible: true },
    { id: "site",            label: "Site",           type: "string",  defaultVisible: false },
    { id: "agency",          label: "Agency",         type: "string",  defaultVisible: false },
    { id: "date",            label: "Date",           type: "date",    defaultVisible: true, across: true, varies: true },
    // For grouping a timesheet by week; weeks start on the company's day.
    { id: "week",            label: "Week",           type: "string",  defaultVisible: false, groupOrder: "weekStart", across: true },
    { id: "weekday",         label: "Day of the week", type: "string", defaultVisible: false, groupOrder: "weekdayOrder", across: true, varies: true },
    { id: "clockIn",         label: "Clock in",       type: "string",  defaultVisible: true, varies: true },
    { id: "clockOut",        label: "Clock out",      type: "string",  defaultVisible: true, varies: true },
    { id: "punchPairs",      label: "Punches",        type: "string",  defaultVisible: false, varies: true },
    { id: "notes",           label: "Notes",          type: "string",  defaultVisible: false, varies: true },
    { id: "regMinutes",      label: "Regular",      type: "number",  defaultVisible: true },
    { id: "otMinutes",       label: "Overtime",       type: "number",  defaultVisible: true },
    { id: "dtMinutes",       label: "Double time",       type: "number",  defaultVisible: true },
    { id: "timeOffMinutes",  label: "Time off",       type: "number",  defaultVisible: false },
    { id: "holidayMinutes",  label: "Holiday",        type: "number",  defaultVisible: false },
    { id: "unpaidMinutes",   label: "Unpaid time off", type: "number", defaultVisible: false },
    // Time on the clock: regular, overtime and double time, without time off,
    // holiday or meal premium (Juan, 12/01; Hours summary counts it the same).
    { id: "workedMinutes",   label: "Hours worked",   type: "number",  defaultVisible: false },
    { id: "totalMinutes",    label: "Total paid",     type: "number",  defaultVisible: true },
    { id: "premiumMinutes",  label: "Meal premium", type: "number", defaultVisible: false },
    // The day's money, at the rates in effect that day, priced as Labor cost
    // prices them (laborCostSource): overtime at 1.5 times, double time at 2.
    { id: "payRate",         label: "Pay rate",       type: "number",  defaultVisible: false, total: false, varies: true },
    { id: "chargeRate",      label: "Charge rate",    type: "number",  defaultVisible: false, total: false, varies: true },
    { id: "regCharge",       label: "Regular charge", type: "number",  defaultVisible: false, total: true },
    { id: "otCharge",        label: "Overtime charge", type: "number", defaultVisible: false, total: true },
    { id: "dtCharge",        label: "Double time charge", type: "number", defaultVisible: false, total: true },
    { id: "chargeCost",      label: "Charge cost",    type: "number",  defaultVisible: false, total: true },
    { id: "payCost",         label: "Pay cost",       type: "number",  defaultVisible: false, total: true },
    { id: "payType",         label: "Pay type",       type: "string",  defaultVisible: false },
    { id: "payCodes",        label: "Pay codes",      type: "string",  defaultVisible: false, varies: true },
    { id: "reasonCode",      label: "Reason code",    type: "string",  defaultVisible: false, varies: true },
    // Attendance, for NovaTime's attendance logs and 7-day reviews (fillAttendance).
    { id: "dayType",         label: "Day type",       type: "string",  defaultVisible: false, across: true, varies: true },
    // Whether the person was here: Present is any day with a clock in, a
    // missing punch included (Juan, 12/01).
    { id: "attendance",      label: "Attendance",     type: "string",  defaultVisible: false, across: true, varies: true },
    { id: "scheduledStart",  label: "Scheduled start", type: "string", defaultVisible: false, varies: true },
    { id: "lateBy",          label: "Late by (minutes)", type: "number", defaultVisible: false, total: true },
    { id: "exceptions",      label: "Exceptions",     type: "string",  defaultVisible: false, varies: true },
    { id: "rolling7Minutes", label: "Worked in 7 days", type: "number", defaultVisible: false, total: false },
  ],
  filters: [
    { id: "employeeName", label: "Employee name", type: "string", operators: ["contains", "eq"] },
    { id: "employeeCode", label: "Badge ID",       type: "string", operators: ["contains", "eq"] },
    { id: "departmentId", label: "Department",     type: "string", operators: ["eq", "in"] },
    { id: "siteId",       label: "Site",           type: "string", operators: ["eq", "in"] },
    { id: "agencyId",     label: "Agency",         type: "string", operators: ["eq", "in"] },
    { id: "payType",      label: "Pay type",       type: "string", operators: ["eq"],
      options: [
        { value: "HOURLY", label: "Hourly" },
        { value: "SALARY", label: "Salary" },
      ] },
    { id: "dayType", label: "Day type", type: "string", operators: ["eq", "in", "neq"],
      options: ["Worked", "Late", "Missed punch", "Absent", "Time off", "Holiday", "No hours"].map((v) => ({ value: v, label: v })) },
    { id: "attendance", label: "Attendance", type: "string", operators: ["in", "notIn"],
      options: ATTENDANCE.map((v) => ({ value: v, label: v })) },
    { id: "hoursWorked", label: "Hours worked", type: "number", operators: ["gte", "lte", "between"] },
    { id: "lateBy", label: "Minutes late", type: "number", operators: ["gte", "lte", "between"] },
    { id: "rolling7Hours", label: "Hours worked in 7 days", type: "number", operators: ["gte", "lte", "between"] },
  ],
  groupableFields: ["employeeName", "week", "department", "site", "agency"],
  fieldMap,

  async execute(config: ReportConfig, tenantId: string): Promise<ReportResult> {
    const dateFilter = await resolveDateFilter(config.dateRange, tenantId);
    // The filters on the person (site, department, agency...) are built on
    // their own, so the days without hours below read the same people as the
    // hours. Built together, two or more filters came back as one AND list
    // with no person part to hand on, and every absence in the company was
    // added to a report filtered to one site and one agency.
    const PERSON = "timesheet.employee.";
    const personFields = Object.fromEntries(
      Object.entries(fieldMap)
        .filter(([, f]) => f.prismaPath.startsWith(PERSON))
        .map(([id, f]) => [id, { ...f, prismaPath: f.prismaPath.slice(PERSON.length) }]),
    );
    const otherFields = Object.fromEntries(Object.entries(fieldMap).filter(([, f]) => !f.prismaPath.startsWith(PERSON)));
    const employeeFilter = buildWhereClause(config.filters, personFields);
    const rootFilterWhere = buildWhereClause(config.filters, otherFields);

    const dateTimesheetFilter = (dateFilter.timesheet as Record<string, unknown>) ?? {};

    const where = {
      ...(dateFilter.segmentDate !== undefined ? { segmentDate: dateFilter.segmentDate } : {}),
      ...rootFilterWhere,
      timesheet: {
        ...dateTimesheetFilter,
        employee: {
          tenantId,
          ...employeeFilter,
        },
      },
    } as Prisma.WorkSegmentWhereInput;

    // The same lines whatever the row limit, at most 25 a row of the full
    // report, so a preview is the full report's first rows and the trim
    // below (keepOnlyShownDays) picks them. Cut at 25 lines a preview row,
    // a preview of 100 read the first 2,500 lines by date and showed days
    // with some of their hours missing (Nov 25, 2026).
    const lineCap = config.limit ? Math.max(config.limit, REPORT_ROW_LIMIT) * 25 : undefined;
    const segments = await db.workSegment.findMany({
      where,
      // Only the fields the day lines use. Every column of each person, user
      // and department with a month of the company's 50,000 lines took 3.7 s
      // of the 5 the Monthly attendance summary spent; these take 1.3 s
      // (Nov 24, 2026).
      select: {
        segmentDate: true, durationMinutes: true, segmentType: true,
        payBucket: true, payBucketOverride: true, isPaid: true,
        payCode: { select: { code: true, label: true, payBucket: true } },
        timesheet: {
          select: {
            employeeId: true,
            employee: {
              select: {
                employeeCode: true, wmsId: true, payType: true, timeZone: true,
                user: { select: { name: true } },
                department: { select: { name: true } },
                site: { select: { name: true, timezone: true } },
              },
            },
            dayReasons: { select: { segmentDate: true, reasonCode: { select: { code: true, label: true } } } },
          },
        },
      },
      // By person first when the report is, so the lines it keeps are whole
      // timesheets rather than the first days of everybody.
      // The id last, so lines that tie fall the same way every run.
      orderBy: config.sortBy[0]?.field === "employeeName"
        ? [{ timesheet: { employee: { user: { name: config.sortBy[0].direction } } } }, { segmentDate: "asc" }, { startTime: "asc" }, { id: "asc" }]
        : [{ segmentDate: "asc" }, { startTime: "asc" }, { id: "asc" }],
      take: lineCap,
    });
    // Stopped at the cap: the days read are short of some lines, so the
    // report says so rather than total them as if they were whole.
    const cutShort = !!lineCap && segments.length >= lineCap;
    const overtimeCodes = overtimeCodesOf(
      await db.payCode.findMany({
        where: { tenantId, payBucket: { in: ["OT", "DT"] } },
        select: { code: true, label: true, payBucket: true, isActive: true },
      }),
    );

    // Group segments by employee + date.
    // Pass 1: build day entries and count hours and pay codes from non-zero segments.
    // Pass 2: let a 0-duration absent-day marker's pay code stand for its day.
    //
    // The hours are counted the way the timecard counts them (timecard-viewer's
    // day row), so the two agree: time off and holiday hours sit under
    // Regular, the pay code says which they are, and Total is the paid hours,
    // so unpaid time off is in Regular but not in Total. A meal premium is an
    // hour of pay, not an hour worked, so it is in neither: it has its own column.
    type DayKey = string; // "employeeId|YYYY-MM-DD"
    const dayMap = new Map<DayKey, DayRow>();

    // Pass 1: create entries and count hours (non-zero segments only)
    for (const seg of segments) {
      if (seg.durationMinutes === 0) continue;

      const dateStr = seg.segmentDate.toISOString().slice(0, 10);
      const key: DayKey = `${seg.timesheet.employeeId}|${dateStr}`;

      if (!dayMap.has(key)) {
        const dayReason = seg.timesheet.dayReasons.find(
          (dr) => dr.segmentDate.toISOString().slice(0, 10) === dateStr
        );
        dayMap.set(key, {
          employeeId: seg.timesheet.employeeId,
          timezone: personTimeZone(seg.timesheet.employee),
          isSalary: seg.timesheet.employee.payType === "SALARY",
          employeeName: seg.timesheet.employee.user?.name ?? seg.timesheet.employee.employeeCode,
          employeeCode: seg.timesheet.employee.wmsId ?? seg.timesheet.employee.employeeCode,
          department: seg.timesheet.employee.department.name,
          site: seg.timesheet.employee.site.name,
          date: dateStr,
          clockIn: null,
          clockOut: null,
          regMinutes: 0,
          otMinutes: 0,
          dtMinutes: 0,
          paidMinutes: 0,
          premiumMinutes: 0,
          payType: seg.timesheet.employee.payType === "SALARY" ? "Salary" : "Hourly",
          payCodeSet: new Set(),
          reasonCode: dayReason
            ? `${dayReason.reasonCode.code} (${dayReason.reasonCode.label})`
            : null,
        });
      }

      const day = dayMap.get(key)!;

      if (seg.segmentType === "MEAL_PREMIUM") {
        if (seg.isPaid) day.premiumMinutes += seg.durationMinutes;
        if (seg.payCode) day.payCodeSet.add(`${seg.payCode.label} (${seg.payCode.code})`);
        continue;
      }

      // An override to REG/OT/DT only tags the line; the engine's bucket decides the column.
      const bucket =
        seg.payBucketOverride && !["REG", "OT", "DT"].includes(seg.payBucketOverride)
          ? seg.payBucketOverride
          : seg.payBucket;
      // Regular, overtime and double time are hours worked. Time off and
      // holidays have their own columns: counted as Regular, as the
      // timecard shows them, a week of vacation read as a week worked.
      if (seg.segmentType === "WORK") {
        if (bucket === "REG")      day.regMinutes += seg.durationMinutes;
        else if (bucket === "OT")  day.otMinutes  += seg.durationMinutes;
        else if (bucket === "DT")  day.dtMinutes  += seg.durationMinutes;
      }
      if (seg.isPaid) day.paidMinutes += seg.durationMinutes;
      if (seg.segmentType === "WORK") day.workMinutes = (day.workMinutes ?? 0) + seg.durationMinutes;
      else if (seg.segmentType === "LEAVE") {
        day.leaveMinutes = (day.leaveMinutes ?? 0) + seg.durationMinutes;
        if (!seg.isPaid) day.unpaidLeaveMinutes = (day.unpaidLeaveMinutes ?? 0) + seg.durationMinutes;
      }
      else if (seg.segmentType === "HOLIDAY") day.holidayMinutes = (day.holidayMinutes ?? 0) + seg.durationMinutes;

      if (seg.payCode && seg.segmentType !== "MEAL") {
        const paidAs = codePaidUnder({ segmentType: seg.segmentType, bucket, payCode: seg.payCode }, overtimeCodes);
        day.payCodeSet.add(`${paidAs.label} (${paidAs.code})`);
      }
    }

    // Days with no hours still get a line when the timecard has something to
    // say about them: a clock in that was never clocked out, or a scheduled
    // day nobody came in. Added before pass 2, so a code HR picked for the day
    // shows on it.
    await addDaysWithoutHours(dayMap, config.dateRange, tenantId, employeeFilter);

    // Pass 2: apply pay codes from 0-duration absent-day markers.
    // These markers are written by the timecard CODE dropdown (setAbsentDayPayCode) and
    // are the authoritative source for what the timecard shows on absent/leave days.
    // When a marker exists for a day, it replaces whatever pay codes were collected from
    // the underlying LEAVE segments (which may be stale from a policy sync or recalculate).
    for (const seg of segments) {
      if (seg.durationMinutes !== 0 || !seg.payCode) continue;
      const key: DayKey = `${seg.timesheet.employeeId}|${seg.segmentDate.toISOString().slice(0, 10)}`;
      const day = dayMap.get(key);
      if (day) {
        day.payCodeSet.clear();
        day.payCodeSet.add(`${seg.payCode.label} (${seg.payCode.code})`);
      }
    }

    const weekStart = await tenantWeekStart(tenantId);
    keepOnlyShownDays(dayMap, config, weekStart);

    await fillClockTimes(dayMap);
    const money = await fillMoney(dayMap);
    const attendance = await fillAttendance(dayMap);

    const rows = Array.from(dayMap.values()).map((day) => ({
      ...dayLine(day, weekStart),
      clockIn:       day.clockIn ? siteClock(day.clockIn, day.timezone) : null,
      clockOut:      day.clockOut ? siteClock(day.clockOut, day.timezone) : null,
      punchPairs:    day.punchPairs ?? null,
      ...attendance.get(`${day.employeeId}|${day.date}`),
      ...money.get(`${day.employeeId}|${day.date}`),
    }));
    const sortedRows = inReportOrder(rows, config);

    // Apply row limit after collapsing
    const limitedRows = config.limit ? sortedRows.slice(0, config.limit) : sortedRows;

    const colById = Object.fromEntries(dailyHoursSource.columns.map((c) => [c.id, c]));
    const visibleColumns = config.columns.map((id) => colById[id]).filter(Boolean);

    return {
      columns: visibleColumns.map((c) => ({ id: c.id, label: c.label, type: c.type })),
      rows: limitedRows,
      totalRows: limitedRows.length,
      ...(cutShort ? { truncated: true } : {}),
    };
  },
};

/**
 * What a day line says before its clock times, rates and attendance are read:
 * everything the report knows from the hour lines alone. The finished line
 * starts from this, so a sort on any of these fields orders the days the
 * same whether it runs before those reads or after.
 */
function dayLine(day: DayRow, weekStart: number) {
  return {
    employeeName:  day.employeeName,
    employeeCode:  day.employeeCode,
    department:    day.department,
    site:          day.site,
    date:          day.date,
    ...weekOf(day.date, weekStart),
    regMinutes:    day.regMinutes,
    otMinutes:     day.otMinutes,
    dtMinutes:     day.dtMinutes,
    workedMinutes: day.regMinutes + day.otMinutes + day.dtMinutes,
    hoursWorked:   Math.round(((day.regMinutes + day.otMinutes + day.dtMinutes) / 60) * 100) / 100,
    timeOffMinutes: (day.leaveMinutes ?? 0) - (day.unpaidLeaveMinutes ?? 0),
    holidayMinutes: day.holidayMinutes ?? 0,
    unpaidMinutes: day.unpaidLeaveMinutes ?? 0,
    totalMinutes:  day.paidMinutes,
    premiumMinutes: day.premiumMinutes,
    payType:       day.payType,
    payCodes:      day.payCodeSet.size > 0 ? Array.from(day.payCodeSet).join(", ") : null,
    reasonCode:    day.reasonCode,
  };
}

/** The fields dayLine fills in, which a sort can use before the reads. */
const KNOWN_BEFORE_READS = new Set(Object.keys(dayLine({
  employeeId: "", timezone: "UTC", isSalary: false, employeeName: "", employeeCode: "", department: "", site: "",
  date: "2026-01-01", clockIn: null, clockOut: null, regMinutes: 0, otMinutes: 0, dtMinutes: 0, paidMinutes: 0,
  premiumMinutes: 0, payType: "", payCodeSet: new Set(), reasonCode: null,
}, 0)));

/**
 * The lines in the order the report shows them, after the filters on what is
 * worked out here (the day type, minutes late, 7 days worked). By date and
 * then name unless the report says otherwise; every column is worked out
 * here rather than read from one table, so the sort is too.
 */
function inReportOrder<T extends { date: string; employeeName: string }>(rows: T[], config: ReportConfig): T[] {
  rows.sort((a, b) => compareText(a.date, b.date) || compareText(a.employeeName, b.employeeName));
  return sortRowsInMemory(
    filterRowsInMemory(textFilter(rows, config.filters, TEXT_FILTERS), config.filters.filter((f) => !TEXT_FILTERS.includes(f.field)), fieldMap),
    config.sortBy,
    {},
  ) as T[];
}

/**
 * A run that shows only its first lines (a preview's 100) reads clock times,
 * rates and attendance for those lines alone. Every one of those reads is
 * per day, so the lines it keeps come out exactly as they would from the
 * whole run, and in the same order: the order is worked out here, the same
 * way, from the same fields.
 *
 * <p>Only when the order and the filters need nothing those reads fill in.
 * A sort on clock in or agency, or a filter on the day type, minutes late or
 * 7 days worked, reads every day first, as before. Without this a preview of
 * 100 lines with no site or agency picked read the whole company's week:
 * 57,000 date formatters and about 900 MB, past the live server's 5 minute
 * limit (Nov 24, 2026).
 */
function keepOnlyShownDays(dayMap: Map<string, DayRow>, config: ReportConfig, weekStart: number) {
  if (!config.limit || dayMap.size <= config.limit) return;
  if (config.sortBy.some((s) => !KNOWN_BEFORE_READS.has(s.field))) return;
  // A filter on what the reads fill in (attendance, the day type, minutes
  // late) needs every day read; one on the hours worked does not.
  if (config.filters.some((f) => f.field !== "hoursWorked" && (TEXT_FILTERS.includes(f.field) || !fieldMap[f.field]))) return;
  const lines = [...dayMap.entries()].map(([key, day]) => ({ key, ...dayLine(day, weekStart) }));
  const shown = new Set(inReportOrder(lines, config).slice(0, config.limit).map((l) => l.key));
  for (const key of [...dayMap.keys()]) if (!shown.has(key)) dayMap.delete(key);
}

const cents = (n: number) => Math.round(n * 100) / 100;

/**
 * Each day's agency, rates and cost, priced the way the Labor cost report
 * prices them, so a week here adds up to the same as Labor cost for that
 * week: the pay rate history's row in effect on the day; regular hours at
 * the rate, overtime at 1.5 times, double time at 2; charge on worked hours
 * only, since paid time off and meal premiums are Bergen's cost, not billed
 * hours. Salaried people and days with no rate in effect show no money
 * rather than nothing priced at zero. One read for everyone on the report.
 */
async function fillMoney(dayMap: Map<string, DayRow>): Promise<Map<string, Record<string, string | number | null>>> {
  const ids = [...new Set([...dayMap.values()].map((d) => d.employeeId))];
  const out = new Map<string, Record<string, string | number | null>>();
  if (ids.length === 0) return out;
  const people = await db.employee.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      agencyRef: { select: { code: true, description: true } },
      payRates: { select: { effectiveDate: true, rate1: true, chargeRate: true } },
    },
  });
  const byId = new Map(people.map((p) => [p.id, p]));
  for (const day of dayMap.values()) {
    const person = byId.get(day.employeeId);
    const agency = person?.agencyRef ? `${person.agencyRef.code} ${person.agencyRef.description}`.trim() : null;
    const row = !day.isSalary && person ? rateInEffect(person.payRates, day.date) : null;
    if (!row) {
      out.set(`${day.employeeId}|${day.date}`, { agency, payRate: null, chargeRate: null, regCharge: null, otCharge: null, dtCharge: null, chargeCost: null, payCost: null });
      continue;
    }
    const rate = Number(row.rate1);
    const charge = row.chargeRate == null ? null : Number(row.chargeRate);
    const hours = (m: number) => m / 60;
    // Paid hours that are not worked (time off, holidays) and meal premiums, at the plain rate.
    const notWorked = Math.max(0, day.paidMinutes - day.regMinutes - day.otMinutes - day.dtMinutes) + day.premiumMinutes;
    const reg = charge == null ? null : hours(day.regMinutes) * charge;
    const ot = charge == null ? null : hours(day.otMinutes) * charge * 1.5;
    const dt = charge == null ? null : hours(day.dtMinutes) * charge * 2;
    out.set(`${day.employeeId}|${day.date}`, {
      agency,
      payRate: rate,
      chargeRate: charge,
      regCharge: reg == null ? null : cents(reg),
      otCharge: ot == null ? null : cents(ot),
      dtCharge: dt == null ? null : cents(dt),
      chargeCost: charge == null ? null : cents(reg! + ot! + dt!),
      payCost: cents((hours(day.regMinutes) + hours(day.otMinutes) * 1.5 + hours(day.dtMinutes) * 2 + hours(notWorked)) * rate),
    });
  }
  return out;
}

/** The week a day falls in, "Sep 27 – Oct 3, 2026", with its first day to order weeks by, and its day of the week. */
function weekOf(day: string, weekStart: number): { week: string; weekStart: string; weekday: string; weekdayOrder: number } {
  const at = Date.parse(day + "T12:00:00Z");
  const back = (new Date(at).getUTCDay() - weekStart + 7) % 7;
  const first = new Date(at - back * 86_400_000);
  const last = new Date(first.getTime() + 6 * 86_400_000);
  const short = (d: Date) => dateFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(d);
  return {
    week: `${short(first)} – ${short(last)}, ${last.getUTCFullYear()}`,
    weekStart: first.toISOString().slice(0, 10),
    weekday: dateFormat("en-US", { weekday: "short", timeZone: "UTC" }).format(new Date(at)),
    // The company's first day of the week first.
    weekdayOrder: back,
  };
}

/** One employee's day, while the report is being put together. */
type DayRow = {
  employeeId: string;
  timezone: string;
  isSalary: boolean;
  employeeName: string;
  employeeCode: string;
  department: string;
  site: string;
  date: string;
  clockIn: Date | null;
  clockOut: Date | null;
  regMinutes: number;
  otMinutes: number;
  dtMinutes: number;
  paidMinutes: number;
  premiumMinutes: number;
  payType: string;
  payCodeSet: Set<string>;
  reasonCode: string | null;
  /** Minutes of each kind, for the day type. */
  workMinutes?: number;
  leaveMinutes?: number;
  unpaidLeaveMinutes?: number;
  holidayMinutes?: number;
  /** Each shift's clock in and clock out. */
  punchPairs?: string;
};

/**
 * The punches the clock columns are read from: the ones the hours are built
 * from, current and approved. That leaves out the system's automatic clock
 * out, which closes a shift nobody clocked out of so the next day can start;
 * it is not a time anyone left and its hours are not paid, so a missed clock
 * out shows as no clock out. It also leaves out an edit waiting for approval,
 * which the hours and the missed punch on the timecard do not count either.
 */
const CLOCK_PUNCH_WHERE = {
  correctedById: null,
  isRejected: false,
  isApproved: true,
  punchType: { in: ["CLOCK_IN", "CLOCK_OUT"] },
} satisfies Prisma.PunchWhereInput;

const nextDayStr = (day: string, n = 1) => new Date(Date.parse(day + "T12:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);

/**
 * The days the report covers, as "yyyy-MM-dd", and for a pay period which
 * timesheets are in it: that one period, or with All pay groups every
 * period inside its dates.
 */
async function reportDays(
  dateRange: ReportConfig["dateRange"],
  tenantId: string,
): Promise<{ firstDay: string; lastDay: string; timesheetWhere?: Record<string, unknown> } | null> {
  if (dateRange.type === "payPeriod") {
    const period = await db.payPeriod.findFirst({
      where: { id: dateRange.payPeriodId, tenantId },
      select: { startDate: true, endDate: true, ruleSet: { select: { payFrequency: true } }, tenant: { select: { payFrequency: true } } },
    });
    if (!period) return null;
    return {
      ...periodDayRange(period, period.ruleSet?.payFrequency ?? period.tenant.payFrequency),
      timesheetWhere: await timesheetPayPeriodWhere(dateRange, tenantId),
    };
  }
  const span = (await resolveDateFilter(dateRange, tenantId)).segmentDate as { gte: Date; lte: Date } | undefined;
  if (!span) return null;
  return { firstDay: span.gte.toISOString().slice(0, 10), lastDay: span.lte.toISOString().slice(0, 10) };
}

/**
 * The days with no hours that the timecard still shows: a missed clock out,
 * where the clock in is all there is, and an absence, a day the person's shift
 * has them working with nothing recorded. An absence is a day the timecard has
 * raised an Absent exception for, so the report and the timecard agree on
 * which days count. Both come out with no hours; the clock columns are filled
 * in later, so an absence has neither and a missed punch has only the clock in.
 */
async function addDaysWithoutHours(
  dayMap: Map<string, DayRow>,
  dateRange: ReportConfig["dateRange"],
  tenantId: string,
  employeeFilter: Record<string, unknown>,
) {
  const days = await reportDays(dateRange, tenantId);
  if (!days) return;

  // The people the report covers, as a filter on the punch or absence rather
  // than a list read first: the whole company's people (every one ever, about
  // 7,400) used to be read and sent back as a list of ids, for a week in
  // which a few thousand clocked in.
  const inScope = {
    tenantId,
    ...employeeFilter,
    ...(days.timesheetWhere ? { timesheets: { some: days.timesheetWhere } } : {}),
  } as Prisma.EmployeeWhereInput;

  const [clockIns, absences] = await Promise.all([
    // Clock ins, by the day they fall on at the site. Salaried people have no clock times.
    db.punch.findMany({
      where: {
        ...CLOCK_PUNCH_WHERE,
        punchType: "CLOCK_IN",
        employee: { AND: [inScope, { OR: [{ payType: null }, { payType: { not: "SALARY" } }] }] },
        roundedTime: { gte: new Date(nextDayStr(days.firstDay, -1) + "T00:00:00Z"), lt: new Date(nextDayStr(days.lastDay, 2) + "T00:00:00Z") },
      },
      select: { employeeId: true, roundedTime: true },
    }),
    // Absences. They are stamped at noon UTC on their day, so the UTC date is the day.
    db.exception.findMany({
      where: {
        exceptionType: "ABSENT",
        occurredAt: { gte: new Date(days.firstDay + "T00:00:00Z"), lt: new Date(nextDayStr(days.lastDay) + "T00:00:00Z") },
        timesheet: { employee: inScope, ...(days.timesheetWhere ?? {}) },
      },
      select: { occurredAt: true, timesheet: { select: { employeeId: true } } },
    }),
  ]);
  if (clockIns.length === 0 && absences.length === 0) return;

  // Only the people with such a day, for their name, site and clock.
  const employees = await db.employee.findMany({
    where: { id: { in: [...new Set([...clockIns.map((p) => p.employeeId), ...absences.map((a) => a.timesheet.employeeId)])] } },
    select: {
      id: true, wmsId: true, employeeCode: true, payType: true,
      user: { select: { name: true } },
      department: { select: { name: true } },
      timeZone: true,
      site: { select: { name: true, timezone: true } },
    },
  });
  const byId = new Map(employees.map((e) => [e.id, e]));

  const found = new Map<string, { employeeId: string; date: string }>();
  const add = (employeeId: string, date: string) => {
    const key = `${employeeId}|${date}`;
    if (date >= days.firstDay && date <= days.lastDay && !dayMap.has(key)) found.set(key, { employeeId, date });
  };
  for (const p of clockIns) add(p.employeeId, siteDay(p.roundedTime, personTimeZone(byId.get(p.employeeId))));
  for (const a of absences) add(a.timesheet.employeeId, a.occurredAt.toISOString().slice(0, 10));

  if (found.size === 0) return;
  const reasons = await db.timesheetDayReason.findMany({
    where: {
      timesheet: { employeeId: { in: [...new Set([...found.values()].map((f) => f.employeeId))] } },
      segmentDate: { gte: new Date(days.firstDay + "T00:00:00Z"), lte: new Date(days.lastDay + "T00:00:00Z") },
    },
    select: { segmentDate: true, timesheet: { select: { employeeId: true } }, reasonCode: { select: { code: true, label: true } } },
  });
  const reasonByKey = new Map(reasons.map((r) => [`${r.timesheet.employeeId}|${r.segmentDate.toISOString().slice(0, 10)}`, `${r.reasonCode.code} (${r.reasonCode.label})`]));

  for (const [key, { employeeId, date }] of found) {
    const e = byId.get(employeeId)!;
    dayMap.set(key, {
      employeeId,
      timezone: personTimeZone(e),
      isSalary: e.payType === "SALARY",
      employeeName: e.user?.name ?? e.employeeCode,
      employeeCode: e.wmsId ?? e.employeeCode,
      department: e.department.name,
      site: e.site.name,
      date,
      clockIn: null,
      clockOut: null,
      regMinutes: 0,
      otMinutes: 0,
      dtMinutes: 0,
      paidMinutes: 0,
      premiumMinutes: 0,
      payType: e.payType === "SALARY" ? "Salary" : "Hourly",
      payCodeSet: new Set(),
      reasonCode: reasonByKey.get(key) ?? null,
    });
  }
}

/** A time on the site's clock, the way the timecard shows it: "7:58 AM". */
function siteClock(instant: Date, timezone: string): string {
  return dateFormat("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit", hour12: true }).format(instant);
}

/** The calendar day an instant falls on at the site, as YYYY-MM-DD. */
function siteDay(instant: Date, timezone: string): string {
  return dateFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
}

/**
 * Clock in and clock out from the punches, as the timecard shows them: the
 * day's first clock in and the clock out that ends its last shift (on the next
 * day for an overnight shift), at their rounded times. A shift with no clock
 * out has none, so a missed punch reads as a clock in and an empty clock out.
 * They used to come from
 * the hour segments, which a meal deduction can trim, and were written on the
 * server's clock rather than the site's, so California read three hours late.
 * Salaried days have no clock times, as before.
 */
async function fillClockTimes(dayMap: Map<string, DayRow>) {
  const days = [...dayMap.values()].filter((d) => !d.isSalary);
  if (days.length === 0) return;
  const dates = days.map((d) => d.date).sort();
  const from = new Date(`${dates[0]}T00:00:00.000Z`);
  const to = new Date(`${dates[dates.length - 1]}T00:00:00.000Z`);
  // A day either side covers every site's offset and an overnight clock out.
  from.setUTCDate(from.getUTCDate() - 1);
  to.setUTCDate(to.getUTCDate() + 2);

  const punches = await db.punch.findMany({
    where: {
      ...CLOCK_PUNCH_WHERE,
      employeeId: { in: [...new Set(days.map((d) => d.employeeId))] },
      roundedTime: { gte: from, lt: to },
    },
    select: { employeeId: true, punchType: true, roundedTime: true },
    orderBy: { roundedTime: "asc" },
  });
  // A clock out before a clock in at the same minute (punch-order).
  punches.sort(byRoundedTime);
  const byEmployee = new Map<string, typeof punches>();
  for (const p of punches) {
    const list = byEmployee.get(p.employeeId) ?? [];
    list.push(p);
    byEmployee.set(p.employeeId, list);
  }

  // Meals punched with Start meal and End meal: taken off the hours, but they
  // are not clock punches, so the Punches column never showed them and a
  // California timesheet read as if no meal was taken (ticket 84115). Read on
  // their own so the clock in and clock out logic above stays as it is.
  const mealPunches = await db.punch.findMany({
    where: {
      ...CLOCK_PUNCH_WHERE,
      punchType: { in: ["MEAL_START", "MEAL_END"] },
      employeeId: { in: [...new Set(days.map((d) => d.employeeId))] },
      roundedTime: { gte: from, lt: to },
    },
    select: { employeeId: true, punchType: true, roundedTime: true },
    orderBy: { roundedTime: "asc" },
  });
  const mealsByEmployee = new Map<string, typeof mealPunches>();
  for (const p of mealPunches) {
    const list = mealsByEmployee.get(p.employeeId) ?? [];
    list.push(p);
    mealsByEmployee.set(p.employeeId, list);
  }

  for (const day of days) {
    const list = byEmployee.get(day.employeeId) ?? [];
    const ins = list.filter((p) => p.punchType === "CLOCK_IN" && siteDay(p.roundedTime, day.timezone) === day.date);
    if (ins.length === 0) continue;
    const lastIn = ins[ins.length - 1].roundedTime;
    day.clockIn = ins[0].roundedTime;
    // The punch after the last clock in closes the shift only if it is a clock
    // out; another clock in means the clock out was missed, and the next clock
    // out on file belongs to a later shift.
    const next = list.find((p) => p.roundedTime > lastIn);
    day.clockOut = next?.punchType === "CLOCK_OUT" ? next.roundedTime : null;
    day.punchPairs = punchPairsText(
      ins,
      list,
      (mealsByEmployee.get(day.employeeId) ?? []).filter((p) => siteDay(p.roundedTime, day.timezone) === day.date),
      day.timezone,
    );
  }
}

type TimedPunch = { punchType: string; roundedTime: Date };

/**
 * Every shift of the day, as a timesheet prints them: in to out, each pair. A
 * meal punched with Start meal and End meal splits its shift in two, as a
 * meal clocked out and back in at the kiosk already reads ("6:56 AM –
 * 12:20 PM, 12:51 PM – 3:32 PM"), the way the timecard rows show it (ticket
 * 84115). A meal with no end, or outside any shift, is written after them.
 * `ins` are the day's clock ins, `clocks` the person's clock punches in
 * order, `meals` the day's meal punches in order. Exported for its test.
 */
export function punchPairsText(ins: TimedPunch[], clocks: TimedPunch[], meals: TimedPunch[], timezone: string): string {
  const matched: [TimedPunch, TimedPunch][] = [];
  for (let i = 0; i < meals.length; i++) {
    if (meals[i].punchType === "MEAL_START" && meals[i + 1]?.punchType === "MEAL_END") {
      matched.push([meals[i], meals[i + 1]]);
      i++;
    }
  }
  const used = new Set<TimedPunch>();
  const shifts = ins.map((i) => {
    const after = clocks.find((p) => p.roundedTime > i.roundedTime);
    const out = after?.punchType === "CLOCK_OUT" ? after : null;
    const times: string[] = [siteClock(i.roundedTime, timezone)];
    for (const [start, end] of matched) {
      if (used.has(start) || start.roundedTime < i.roundedTime || (out && end.roundedTime > out.roundedTime)) continue;
      used.add(start).add(end);
      times.push(siteClock(start.roundedTime, timezone), siteClock(end.roundedTime, timezone));
    }
    times.push(out ? siteClock(out.roundedTime, timezone) : "no clock out");
    const pairs: string[] = [];
    for (let k = 0; k < times.length; k += 2) pairs.push(`${times[k]} – ${times[k + 1]}`);
    return pairs.join(", ");
  });
  const rest = mealBreaksText(meals.filter((m) => !used.has(m)), timezone);
  return [...shifts, ...(rest ? [rest] : [])].join(", ");
}

/**
 * A day's meal punches as "meal 12:20 PM – 12:51 PM", each start with the end
 * that follows it; a lone one says which end is missing. Exported for its test.
 */
export function mealBreaksText(meals: { punchType: string; roundedTime: Date }[], timezone: string): string {
  const out: string[] = [];
  for (let i = 0; i < meals.length; i++) {
    const p = meals[i];
    const next = meals[i + 1];
    if (p.punchType === "MEAL_START" && next?.punchType === "MEAL_END") {
      out.push(`meal ${siteClock(p.roundedTime, timezone)} – ${siteClock(next.roundedTime, timezone)}`);
      i++;
    } else if (p.punchType === "MEAL_START") {
      out.push(`meal ${siteClock(p.roundedTime, timezone)} – no meal end`);
    } else {
      out.push(`meal end ${siteClock(p.roundedTime, timezone)}, no meal start`);
    }
  }
  return out.join(", ");
}

/**
 * Which hour lines the dates take in. A pay period is its timesheets: the
 * one period, or with All pay groups every period inside its dates. Reading
 * only the period picked left out everyone in the other pay groups, about 4
 * in 10 people on Oct 11 to 24, 2026, from every timesheet report.
 */
async function resolveDateFilter(dateRange: ReportConfig["dateRange"], tenantId: string): Promise<Record<string, unknown>> {
  switch (dateRange.type) {
    case "calendar":
      // Turned into plain dates before any report runs (see data-sources/index).
      throw new Error("A calendar period reached a report that reads dates.");
    case "payPeriod":
      return { timesheet: await timesheetPayPeriodWhere(dateRange, tenantId) };
    case "custom":
      return {
        segmentDate: {
          gte: new Date(`${dateRange.startDate}T00:00:00.000Z`),
          lte: new Date(`${dateRange.endDate}T23:59:59.999Z`),
        },
      };
    case "relative": {
      const now = new Date();
      const start = new Date(now);
      start.setUTCDate(start.getUTCDate() - dateRange.relativeDays);
      start.setUTCHours(0, 0, 0, 0);
      return { segmentDate: { gte: start, lte: now } };
    }
    case "today": {
      const start = new Date();
      start.setUTCHours(0, 0, 0, 0);
      const end = new Date();
      end.setUTCHours(23, 59, 59, 999);
      return { segmentDate: { gte: start, lte: end } };
    }
    case "yesterday": {
      const start = new Date();
      start.setUTCDate(start.getUTCDate() - 1);
      start.setUTCHours(0, 0, 0, 0);
      const end = new Date();
      end.setUTCDate(end.getUTCDate() - 1);
      end.setUTCHours(23, 59, 59, 999);
      return { segmentDate: { gte: start, lte: end } };
    }
  }
}

/**
 * What a day was, for the attendance reports: its scheduled start, how late
 * the clock in was against it, its exceptions, a day type, and the hours
 * worked that day and the 6 before it.
 *
 * <p>Late is the clock in as the timecard shows it, rounded by the person's
 * pay rule, against the start of their shift, so a clock in the rule rounds
 * to the start is not late. The shift, not the day's schedule: on Oct 22,
 * 2026 the schedules synced from Oracle gave another start on 4,956 of
 * 8,507 days (07:00 for people whose 9:00 shift matches their clock ins),
 * and the shift is what the timecard itself rounds to. A day's schedule
 * stands in only for someone with no shift. The day type reads, in order: worked days are Late
 * when late, Missed punch with no clock out, otherwise Worked; days with no
 * work are Holiday, Time off, Missed punch, Absent (an Absent exception), or
 * No hours. The 7 days count paid work only, by the day it is dated, so a
 * week of time off does not read as a long week.
 */
async function fillAttendance(dayMap: Map<string, DayRow>): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  const days = [...dayMap.values()];
  if (days.length === 0) return out;
  const ids = [...new Set(days.map((d) => d.employeeId))];
  const dates = days.map((d) => d.date).sort();
  const first = dates[0];
  const last = dates[dates.length - 1];
  const sixBefore = nextDayStr(first, -6);

  const [notes, shifts, schedules, exceptions, worked] = await Promise.all([
    db.timesheetNote.findMany({
      where: { timesheet: { employeeId: { in: ids } }, noteDate: { gte: new Date(`${first}T00:00:00Z`), lte: new Date(`${last}T00:00:00Z`) } },
      select: { noteDate: true, note: true, timesheet: { select: { employeeId: true } } },
      orderBy: { createdAt: "asc" },
    }),
    db.employee.findMany({ where: { id: { in: ids } }, select: { id: true, shift: { select: { startTime: true } } } }),
    db.scheduleDay.findMany({
      where: { employeeId: { in: ids }, workDate: { gte: new Date(`${first}T00:00:00Z`), lte: new Date(`${last}T00:00:00Z`) }, isWorkday: true },
      select: { employeeId: true, workDate: true, startTime: true },
    }),
    db.exception.findMany({
      where: {
        timesheet: { employeeId: { in: ids } },
        occurredAt: { gte: new Date(`${nextDayStr(first, -1)}T00:00:00Z`), lt: new Date(`${nextDayStr(last, 2)}T00:00:00Z`) },
      },
      select: { exceptionType: true, occurredAt: true, timesheet: { select: { employeeId: true } } },
    }),
    db.$queryRaw<{ employeeId: string; day: Date; minutes: number }[]>`
      SELECT t."employeeId", s."segmentDate" AS day, SUM(s."durationMinutes")::int AS minutes
      FROM work_segments s JOIN timesheets t ON t.id = s."timesheetId"
      WHERE t."employeeId" = ANY(${ids}) AND s."segmentType" = 'WORK' AND s."isPaid"
        AND s."segmentDate" BETWEEN ${new Date(`${sixBefore}T00:00:00Z`)}::date AND ${new Date(`${last}T00:00:00Z`)}::date
      GROUP BY 1, 2`,
  ]);

  const tzOf = new Map(days.map((d) => [d.employeeId, d.timezone]));
  const start = new Map(schedules.map((s) => [`${s.employeeId}|${s.workDate.toISOString().slice(0, 10)}`, s.startTime]));
  const shiftStart = new Map(shifts.map((e) => [e.id, e.shift?.startTime ?? null]));
  const excByKey = new Map<string, Set<string>>();
  for (const e of exceptions) {
    const tz = tzOf.get(e.timesheet.employeeId) ?? "America/New_York";
    // An absence is stamped at noon UTC on its day; anything else happened at a moment on the site's clock.
    const day = e.exceptionType === "ABSENT" ? e.occurredAt.toISOString().slice(0, 10) : siteDay(e.occurredAt, tz);
    const key = `${e.timesheet.employeeId}|${day}`;
    if (!excByKey.has(key)) excByKey.set(key, new Set());
    excByKey.get(key)!.add(readable("exceptionType", e.exceptionType) ?? e.exceptionType);
  }
  const workedBy = new Map(worked.map((w) => [`${w.employeeId}|${w.day.toISOString().slice(0, 10)}`, w.minutes]));
  const notesBy = new Map<string, string[]>();
  for (const n of notes) {
    const key = `${n.timesheet.employeeId}|${n.noteDate.toISOString().slice(0, 10)}`;
    notesBy.set(key, [...(notesBy.get(key) ?? []), n.note]);
  }

  for (const d of days) {
    const key = `${d.employeeId}|${d.date}`;
    // Their shift's start on a day they were scheduled or worked; else the day's schedule.
    const onDuty = start.has(key) || (d.workMinutes ?? 0) > 0 || !!d.clockIn;
    const startTime = (onDuty ? shiftStart.get(d.employeeId) : null) ?? start.get(key);
    const scheduledAt = startTime && /^\d{1,2}:\d{2}$/.test(startTime) ? snapToLocalTime(startTime, d.date, d.timezone) : null;
    // Whole minutes, as the clock shows them: 7:02 against 7:00 is 2, whatever its seconds.
    const late = scheduledAt && d.clockIn ? Math.floor((d.clockIn.getTime() - scheduledAt.getTime()) / 60000) : 0;
    const lateBy = late > 0 && late < 12 * 60 ? late : 0;
    const excs = excByKey.get(key);
    // A clock in with no clock out yet today is a shift still running, not a missed punch.
    const missed = !!d.clockIn && !d.clockOut && d.date < siteDay(new Date(), d.timezone);
    const dayType =
      (d.workMinutes ?? 0) > 0
        ? missed ? "Missed punch" : lateBy > 0 ? "Late" : "Worked"
        : (d.holidayMinutes ?? 0) > 0 ? "Holiday"
        : (d.leaveMinutes ?? 0) > 0 ? "Time off"
        : missed ? "Missed punch"
        : excs?.has(readable("exceptionType", "ABSENT") ?? "Absent") ? "Absent"
        : "No hours";
    let rolling = 0;
    for (let i = 0; i < 7; i++) rolling += workedBy.get(`${d.employeeId}|${nextDayStr(d.date, -i)}`) ?? 0;
    out.set(key, {
      dayType,
      attendance: attendanceOf(!!d.clockIn, dayType),
      scheduledStart: scheduledAt ? siteClock(scheduledAt, d.timezone) : null,
      lateBy,
      exceptions: excs?.size ? [...excs].sort().join(", ") : null,
      rolling7Minutes: rolling,
      notes: notesBy.get(key)?.join(" | ") ?? null,
      paidLeaveMinutes: (d.leaveMinutes ?? 0) - (d.unpaidLeaveMinutes ?? 0),
      unpaidLeaveMinutes: d.unpaidLeaveMinutes ?? 0,
      rolling7Hours: Math.round((rolling / 60) * 100) / 100,
    });
  }
  return out;
}
