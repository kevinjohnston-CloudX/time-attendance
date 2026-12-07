"use server";

import { db } from "@/lib/db";
import { withRBAC } from "@/lib/rbac/guard";
import { z } from "zod";
import { assertEmployeeInScope, siteLimit, timesheetInScope } from "@/lib/rbac/scope";
import { timecardList } from "@/lib/timecards/timecard-list";
import { directReportsOf } from "@/lib/get-subordinate-ids";
import { endedOn, startedOn } from "@/lib/engines/segment-builder";
import { ownCompany } from "@/lib/rbac/company";
import { checkPermission } from "@/lib/rbac/check-permission";
import { agencyWhere } from "@/lib/agency-filter";
import { hoursForTimesheets } from "@/lib/payroll/timecard-hours.server";

// ─── Employee list (employee-centric timecard) ───────────────────────────────

const listInputSchema = z.object({
  siteId: z.string().nullish(),
  departmentId: z.string().nullish(),
  payPeriodId: z.string().nullish(),
  /** The Agency filter (lib/agency-filter): empty or missing for everybody. */
  agencyIds: z.array(z.string()).nullish(),
});
type ListInput = { siteId?: string | null; departmentId?: string | null; payPeriodId?: string | null; agencyIds?: string[] | null };

export const getActiveEmployeesForTimecards = withRBAC(
  ["TIMECARD_VIEW_ANY", "TIMECARD_EDIT_ANY"],
  async (ctx, input: ListInput) => {
    const { tenantId } = ctx;
    const { siteId, departmentId, payPeriodId, agencyIds } = listInputSchema.parse(input);
    // A Payroll Admin held to some sites is offered the people at those sites
    // only; a site picked outside them finds nobody.
    const sites = await siteLimit(ctx);
    // Scoped by tenant as well. It was filtered on isActive alone, which read
    // the employee table across tenants.
    return timecardList(
      {
        AND: [
          {
            tenantId: ownCompany(tenantId),
            ...(sites ? { siteId: { in: siteId ? sites.filter((s) => s === siteId) : sites } } : siteId ? { siteId } : {}),
            ...(departmentId ? { departmentId } : {}),
          },
          agencyWhere(agencyIds ?? []),
        ],
      },
      tenantId,
      payPeriodId ?? null,
    );
  }
);

// ─── Team employees for supervisor view ──────────────────────────────────────

/** A supervisor's own people, narrowed by the same site and department the page offers them. */
export const getTeamEmployeesForTimecards = withRBAC(
  ["TIMECARD_VIEW_TEAM", "TIMECARD_EDIT_TEAM"],
  async ({ employeeId, tenantId }, input: ListInput) => {
    const { siteId, departmentId, payPeriodId, agencyIds } = listInputSchema.parse(input ?? {});
    return timecardList(
      {
        AND: [
          {
            ...directReportsOf(employeeId),
            tenantId: ownCompany(tenantId),
            ...(siteId ? { siteId } : {}),
            ...(departmentId ? { departmentId } : {}),
          },
          agencyWhere(agencyIds ?? []),
        ],
      },
      tenantId,
      payPeriodId ?? null,
    );
  }
);

// ─── Periods for a specific employee's rule set ───────────────────────────────

export const getEmployeePeriods = withRBAC(
  ["TIMECARD_VIEW_TEAM", "TIMECARD_VIEW_ANY", "TIMECARD_EDIT_TEAM", "TIMECARD_EDIT_ANY"],
  async (ctx, input: { employeeId: string }) => {
    const { employeeId } = z.object({ employeeId: z.string() }).parse(input);
    await assertEmployeeInScope(ctx, employeeId, ["TIMECARD_VIEW_ANY", "TIMECARD_EDIT_ANY"], { forChange: false });

    const employee = await db.employee.findUniqueOrThrow({
      where: { id: employeeId },
      select: {
        tenantId: true,
        ruleSet: { select: { id: true, payFrequency: true, payPeriodAnchorDate: true } },
      },
    });

    const ruleSet = employee.ruleSet;
    const hasOwnSchedule = !!(ruleSet?.payFrequency && ruleSet?.payPeriodAnchorDate);

    let periods = await db.payPeriod.findMany({
      where: hasOwnSchedule
        ? { ruleSetId: ruleSet!.id }
        : { tenantId: employee.tenantId, ruleSetId: null },
      orderBy: { startDate: "asc" },
      select: { id: true, startDate: true, endDate: true, status: true },
    });

    // Also include tenant-level periods where this employee has a timesheet —
    // handles the case where the rule set was applied mid-year and historical
    // timesheets still live in those tenant-level periods. Excludes tenant-level
    // periods that overlap with existing ruleset-specific periods to avoid duplicates.
    if (hasOwnSchedule) {
      const historicTenantPeriods = await db.payPeriod.findMany({
        where: {
          tenantId: employee.tenantId,
          ruleSetId: null,
          timesheets: { some: { employeeId } },
        },
        orderBy: { startDate: "asc" },
        select: { id: true, startDate: true, endDate: true, status: true },
      });
      const seen = new Set(periods.map((p) => p.id));
      const merged = [...periods];
      for (const p of historicTenantPeriods) {
        if (!seen.has(p.id)) merged.push(p);
      }
      periods = merged.sort(
        (a, b) => a.startDate.getTime() - b.startDate.getTime()
      );
    }

    const tenant = await db.tenant.findUnique({
      where: { id: employee.tenantId },
      select: { payFrequency: true },
    });

    const payFrequency = (hasOwnSchedule && ruleSet!.payFrequency)
      ? ruleSet!.payFrequency!
      : (tenant?.payFrequency ?? "BIWEEKLY");

    return {
      payFrequency: payFrequency as string,
      periods: periods.map((pp) => ({
        id: pp.id,
        startDate: pp.startDate.toISOString(),
        endDate: pp.endDate.toISOString(),
        status: pp.status,
      })),
    };
  }
);

// ─── Timecard by employee + period (employee-centric lookup) ─────────────────

export const getTimecardByEmployeeAndPeriod = withRBAC(
  ["TIMECARD_VIEW_TEAM", "TIMECARD_VIEW_ANY", "TIMECARD_EDIT_TEAM", "TIMECARD_EDIT_ANY"],
  async (ctx, input: { employeeId: string; periodId: string }) => {
    const { employeeId, periodId } = z.object({
      employeeId: z.string(),
      periodId: z.string(),
    }).parse(input);
    // A supervisor opens their own team's timecards only.
    await assertEmployeeInScope(ctx, employeeId, ["TIMECARD_VIEW_ANY", "TIMECARD_EDIT_ANY"], { forChange: false });

    const ts = await db.timesheet.findUnique({
      where: { employeeId_payPeriodId: { employeeId, payPeriodId: periodId } },
      include: {
        payPeriod: true,
        // What the timecard shows, and no more: the whole row carried pay
        // details, date of birth, address and phones to anyone who may view
        // the timecard, a read-only agency viewer included.
        employee: {
          select: {
            id: true,
            employeeCode: true,
            wmsId: true,
            payType: true,
            payRate: true,
            isActive: true,
            hireDate: true,
            adjustedHireDate: true,
            terminatedAt: true,
            user: { select: { id: true, name: true } },
            department: { select: { id: true, name: true } },
            shift: { select: { mealConfig: true } },
            ruleSet: {
              select: {
                overtimeRequiresAuth: true,
                allowTimesheetOtAuth: true,
                defaultPayCodeId: true,
              },
            },
          },
        },
        punches: {
          where: { isApproved: true, correctedById: null },
          orderBy: { roundedTime: "asc" },
          select: { id: true, punchType: true, roundedTime: true, source: true, payCodeId: true, hoursOnly: true, approvedById: true },
        },
        segments: {
          orderBy: { startTime: "asc" },
          include: {
            leaveRequest: {
              select: {
                id: true,
                leaveType: {
                  select: {
                    name: true,
                    category: true,
                    payCode: { select: { id: true, code: true, label: true } },
                  },
                },
              },
            },
            payCode: { select: { id: true, code: true, label: true, isPaid: true } },
          },
        },
        exceptions: {
          where: { resolvedAt: null },
          select: { id: true, exceptionType: true, occurredAt: true, description: true },
        },
        mealWaivers: true,
        mealPremiumWaivers: true,
        holidayRemovals: { select: { holidayDate: true, reason: true, removedByName: true, createdAt: true } },
        notes: { orderBy: { createdAt: "desc" } },
        dayReasons: {
          include: { reasonCode: { select: { id: true, code: true, label: true, color: true } } },
        },
      },
    });

    if (!ts) return null;

    // The days they started and left rather than the dates themselves, for the absent marks.
    const { hireDate, adjustedHireDate, terminatedAt, payRate, ...employee } = ts.employee;
    return {
      ...ts,
      employee: {
        ...employee,
        // Pay is its own grant (PAY_VIEW): a supervisor viewing the timecard gets hours only.
        payRate: (await checkPermission("PAY_VIEW")) ? payRate : null,
        startedOn: startedOn({ hireDate, adjustedHireDate }),
        endedOn: endedOn({ hireDate, adjustedHireDate, terminatedAt }),
      },
      mealWaivers: ts.mealWaivers.map((w) => ({
        id: w.id,
        segmentDate: w.segmentDate.toISOString().slice(0, 10),
        reason: w.reason,
      })),
      mealPremiumWaivers: ts.mealPremiumWaivers.map((w) => ({
        id: w.id,
        segmentDate: w.segmentDate.toISOString().slice(0, 10),
        segmentStart: w.segmentStart.toISOString(),
      })),
      holidayRemovals: ts.holidayRemovals.map((r) => ({
        holidayDate: r.holidayDate.toISOString().slice(0, 10),
        reason: r.reason,
        removedByName: r.removedByName,
        removedAt: r.createdAt.toISOString(),
      })),
      notes: ts.notes.map((n) => ({
        id: n.id,
        noteDate: n.noteDate.toISOString().slice(0, 10),
        note: n.note,
        createdById: n.createdById,
        createdByName: n.createdByName ?? null,
        createdAt: n.createdAt.toISOString(),
      })),
    };
  }
);

// ─── Create or retrieve a timesheet for an employee+period ───────────────────

export const ensureTimesheet = withRBAC(
  // A supervisor's first change sent for approval makes the timecard
  // instead (submitTimecardEdits).
  ["TIMECARD_EDIT_TEAM", "TIMECARD_EDIT_ANY"],
  async (ctx, input: { employeeId: string; periodId: string }) => {
    const { employeeId, periodId } = z.object({
      employeeId: z.string(),
      periodId: z.string(),
    }).parse(input);
    await assertEmployeeInScope(ctx, employeeId, ["TIMECARD_EDIT_ANY"]);
    const period = await db.payPeriod.findFirst({ where: { id: periodId, tenantId: ctx.tenantId ?? "" }, select: { id: true } });
    if (!period) throw new Error("This pay period isn't available. Reload the page and try again.");

    const ts = await db.timesheet.upsert({
      where: { employeeId_payPeriodId: { employeeId, payPeriodId: periodId } },
      create: { employeeId, payPeriodId: periodId },
      update: {},
      select: { id: true },
    });

    return { timesheetId: ts.id };
  }
);

// ─── Employee list for timecard sidebar ──────────────────────────────────────

export const getTimecardEmployeeList = withRBAC(
  ["TIMECARD_VIEW_ANY", "TIMECARD_EDIT_ANY"],
  async (ctx, input: { payPeriodId: string; siteId?: string | null; departmentId?: string | null }) => {
    const { payPeriodId, siteId, departmentId } = z.object({
      payPeriodId: z.string(),
      siteId: z.string().nullish(),
      departmentId: z.string().nullish(),
    }).parse(input);

    const empFilter: Record<string, unknown> = { tenantId: ctx.tenantId ?? "" };
    if (siteId) empFilter.siteId = siteId;
    if (departmentId) empFilter.departmentId = departmentId;

    const timesheets = await db.timesheet.findMany({
      where: {
        payPeriodId,
        employee: empFilter,
      },
      include: {
        employee: {
          include: {
            user: { select: { id: true, name: true, email: true } },
            department: true,
            site: { select: { id: true, name: true } },
          },
        },
        exceptions: {
          where: { resolvedAt: null },
          select: { exceptionType: true },
        },
      },
      orderBy: { employee: { user: { name: "asc" } } },
    });

    // Hours as each timecard shows them, counted from its lines.
    const hours = await hoursForTimesheets(timesheets.map((ts) => ts.id));
    return timesheets.map((ts) => ({
      timesheetId: ts.id,
      employeeId: ts.employeeId,
      name: ts.employee.user?.name ?? ts.employeeId,
      employeeCode: ts.employee.employeeCode,
      department: ts.employee.department.name,
      siteId: ts.employee.site?.id ?? null,
      siteName: ts.employee.site?.name ?? null,
      status: ts.status,
      isActive: ts.employee.isActive,
      totalMinutes: hours.get(ts.id)?.total ?? 0,
      exceptionTypes: [
        ...new Set(ts.exceptions.map((e) => e.exceptionType)),
      ],
    }));
  }
);

// ─── Full timecard detail ────────────────────────────────────────────────────

export const getTimecardDetail = withRBAC(
  ["TIMECARD_VIEW_TEAM", "TIMECARD_VIEW_ANY", "TIMECARD_EDIT_TEAM", "TIMECARD_EDIT_ANY"],
  async (ctx, input: { timesheetId: string }) => {
    const { timesheetId } = z
      .object({ timesheetId: z.string() })
      .parse(input);
    await timesheetInScope(ctx, timesheetId, ["TIMECARD_VIEW_ANY", "TIMECARD_EDIT_ANY"], { forChange: false });

    const ts = await db.timesheet.findUniqueOrThrow({
      where: { id: timesheetId },
      include: {
        payPeriod: true,
        // What the timecard shows, and no more: the whole row carried pay
        // details, date of birth, address and phones to anyone who may view
        // the timecard, a read-only agency viewer included.
        employee: {
          select: {
            id: true,
            employeeCode: true,
            wmsId: true,
            payType: true,
            payRate: true,
            isActive: true,
            hireDate: true,
            adjustedHireDate: true,
            terminatedAt: true,
            user: { select: { id: true, name: true } },
            department: { select: { id: true, name: true } },
            shift: { select: { mealConfig: true } },
            ruleSet: {
              select: {
                overtimeRequiresAuth: true,
                allowTimesheetOtAuth: true,
                defaultPayCodeId: true,
              },
            },
          },
        },
        punches: {
          where: { isApproved: true, correctedById: null },
          orderBy: { roundedTime: "asc" },
          select: { id: true, punchType: true, roundedTime: true, source: true, payCodeId: true, hoursOnly: true, approvedById: true },
        },
        segments: {
          orderBy: { startTime: "asc" },
          include: {
            leaveRequest: {
              select: {
                id: true,
                leaveType: {
                  select: {
                    name: true,
                    category: true,
                    payCode: { select: { id: true, code: true, label: true } },
                  },
                },
              },
            },
            payCode: {
              select: { id: true, code: true, label: true, isPaid: true },
            },
          },
        },
        exceptions: {
          where: { resolvedAt: null },
          select: { id: true, exceptionType: true, occurredAt: true, description: true },
        },
        mealWaivers: true,
        mealPremiumWaivers: true,
        holidayRemovals: { select: { holidayDate: true, reason: true, removedByName: true, createdAt: true } },
        notes: {
          orderBy: { createdAt: "desc" },
        },
        dayReasons: {
          include: { reasonCode: { select: { id: true, code: true, label: true, color: true } } },
        },
      },
    });

    // The days they started and left rather than the dates themselves, for the absent marks.
    const { hireDate, adjustedHireDate, terminatedAt, payRate, ...employee } = ts.employee;
    return {
      ...ts,
      employee: {
        ...employee,
        // Pay is its own grant (PAY_VIEW): a supervisor viewing the timecard gets hours only.
        payRate: (await checkPermission("PAY_VIEW")) ? payRate : null,
        startedOn: startedOn({ hireDate, adjustedHireDate }),
        endedOn: endedOn({ hireDate, adjustedHireDate, terminatedAt }),
      },
      mealWaivers: ts.mealWaivers.map((w) => ({
        id: w.id,
        segmentDate: w.segmentDate.toISOString().slice(0, 10),
        reason: w.reason,
      })),
      mealPremiumWaivers: ts.mealPremiumWaivers.map((w) => ({
        id: w.id,
        segmentDate: w.segmentDate.toISOString().slice(0, 10),
        segmentStart: w.segmentStart.toISOString(),
      })),
      holidayRemovals: ts.holidayRemovals.map((r) => ({
        holidayDate: r.holidayDate.toISOString().slice(0, 10),
        reason: r.reason,
        removedByName: r.removedByName,
        removedAt: r.createdAt.toISOString(),
      })),
      notes: ts.notes.map((n) => ({
        id: n.id,
        noteDate: n.noteDate.toISOString().slice(0, 10),
        note: n.note,
        createdById: n.createdById,
        createdByName: n.createdByName ?? null,
        createdAt: n.createdAt.toISOString(),
      })),
    };
  }
);
