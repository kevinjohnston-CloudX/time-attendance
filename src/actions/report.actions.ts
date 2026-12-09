"use server";

import { db } from "@/lib/db";
import { mailAddress } from "@/lib/email-address";
import { isEmailConfigured } from "@/lib/email/send-mail";
import { tenantWeekStart } from "@/lib/reports/moving-period";
import { Prisma } from "@prisma/client";
import { withRBAC } from "@/lib/rbac/guard";
import { writeAuditLog } from "@/lib/audit/logger";
import { getDataSource, getAllDataSources } from "@/lib/reports/data-sources";
import {
  createReportSchema,
  updateReportSchema,
  createFolderSchema,
  renameFolderSchema,
  reportConfigSchema,
  reportScheduleSchema,
  shareReportSchema,
  type DataSourceId,
  type ReportConfig,
} from "@/lib/validators/report.schema";
import type { ReportResult } from "@/lib/reports/data-sources";
import { dayKey, periodLastDay } from "@/lib/pay-period-display";
import { nextRun } from "@/lib/reports/schedule-time";
import { creatorSites } from "@/lib/reports/creator-sites";
import { bothReach, mayRun, MONEY_FIELDS, offered, reportReach, runInReach, type ReportReach } from "@/lib/reports/reach";

// ─── Data Sources (metadata only, no execution) ────────────────────────────

export const getDataSourceDefinitions = withRBAC(
  "REPORT_MANAGE",
  async () => {
    // The types and columns this person may run: no pay without "See pay rates" (see reach.ts).
    const reach = await reportReach(await getSessionUserId());
    return offered(getAllDataSources(), reach).map((ds) => ({
      id: ds.id,
      label: ds.label,
      description: ds.description,
      icon: ds.icon,
      columns: ds.columns,
      filters: ds.filters,
      groupableFields: ds.groupableFields,
    }));
  }
);

// ─── Report CRUD ────────────────────────────────────────────────────────────

/**
 * A folder is its owner's: a report goes only into a folder of the person
 * moving it, in their company. The id comes from the browser, and nothing
 * checked it, so any folder id at all, another company's included, was
 * written onto a report.
 */
async function assertOwnFolder(folderId: string | null | undefined, tenantId: string, ownerId: string) {
  if (!folderId) return;
  const folder = await db.reportFolder.findFirst({ where: { id: folderId, tenantId, ownerId }, select: { id: true } });
  if (!folder) throw new Error("That folder is not one of yours.");
}

export const createReport = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: unknown) => {
    if (!tenantId) throw new Error("Tenant context required");
    const parsed = createReportSchema.parse(input);

    // Validate config against the chosen data source
    const source = getDataSource(parsed.dataSource as DataSourceId);
    validateColumnsAgainstSource(parsed.config.columns, source.columns.map((c) => c.id));

    const session = await getSessionUserId();
    assertWithinReach(parsed.dataSource, parsed.config, await reportReach(session));
    await assertOwnFolder(parsed.folderId, tenantId, session);

    const report = await db.reportDefinition.create({
      data: {
        tenantId,
        ownerId: session,
        name: parsed.name,
        description: parsed.description,
        dataSource: parsed.dataSource,
        config: parsed.config as unknown as Prisma.InputJsonValue,
        folderId: parsed.folderId || undefined,
        visibility: parsed.visibility,
      },
    });

    await writeAuditLog({
      tenantId,
      action: "REPORT_CREATED",
      entityType: "REPORT",
      entityId: report.id,
      changes: { after: { name: report.name, dataSource: report.dataSource } },
    });

    return report;
  }
);

export const updateReport = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { id: string; data: unknown }) => {
    if (!tenantId) throw new Error("Tenant context required");
    const parsed = updateReportSchema.parse(input.data);
    const session = await getSessionUserId();

    // What the report is and what it shows is changed by its creator alone.
    // Someone it is shared with for editing may still share it, schedule it
    // and set who can open it, which is all the rest of this update carries.
    const changesReport =
      parsed.name !== undefined ||
      parsed.description !== undefined ||
      parsed.dataSource !== undefined ||
      parsed.config !== undefined;

    const existing = await db.reportDefinition.findFirstOrThrow({
      where: changesReport
        ? { id: input.id, tenantId, ownerId: session, isTemplate: false }
        : { id: input.id, ...editableWhere(tenantId, session) },
    });

    // A new type needs columns of its own, so it only comes with a config.
    if (parsed.dataSource && parsed.dataSource !== existing.dataSource && !parsed.config) {
      throw new Error("Pick the columns for the new report type");
    }
    const dataSource = parsed.dataSource ?? (existing.dataSource as DataSourceId);
    if (parsed.config) {
      const source = getDataSource(dataSource);
      validateColumnsAgainstSource(parsed.config.columns, source.columns.map((c) => c.id));
      assertWithinReach(dataSource, parsed.config, await reportReach(session));
    }

    // Filing it in a folder is the owner's, in a folder of theirs.
    if (parsed.folderId !== undefined) {
      if (existing.ownerId !== session) throw new Error("Only the person who saved this report can file it in a folder.");
      await assertOwnFolder(parsed.folderId, tenantId, session);
    }

    const report = await db.reportDefinition.update({
      where: { id: input.id },
      data: {
        name: parsed.name,
        description: parsed.description === undefined ? undefined : parsed.description.trim() || null,
        dataSource: parsed.dataSource,
        config: parsed.config as unknown as Prisma.InputJsonValue | undefined,
        folderId: parsed.folderId,
        visibility: parsed.visibility,
      },
    });

    if (changesReport) {
      await writeAuditLog({
        tenantId,
        action: "REPORT_UPDATED",
        entityType: "REPORT",
        entityId: report.id,
        changes: {
          before: { name: existing.name, dataSource: existing.dataSource },
          after: { name: report.name, dataSource: report.dataSource },
        },
      });
    }

    return report;
  }
);

export const deleteReport = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { id: string }) => {
    if (!tenantId) throw new Error("Tenant context required");

    const session = await getSessionUserId();
    // Only the owner deletes: a report shared for editing is still theirs.
    const report = await db.reportDefinition.findFirstOrThrow({
      where: { id: input.id, tenantId, ownerId: session, isTemplate: false },
    });

    await db.reportDefinition.delete({ where: { id: report.id } });

    await writeAuditLog({
      tenantId,
      action: "REPORT_DELETED",
      entityType: "REPORT",
      entityId: report.id,
      changes: { before: { name: report.name } },
    });

    return { deleted: true };
  }
);

export const duplicateReport = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { id: string; name: string }) => {
    if (!tenantId) throw new Error("Tenant context required");
    const session = await getSessionUserId();

    const source = await db.reportDefinition.findFirstOrThrow({
      where: { id: input.id, ...viewableWhere(tenantId, session) },
    });

    const copy = await db.reportDefinition.create({
      data: {
        tenantId,
        ownerId: session,
        name: input.name,
        description: source.description,
        dataSource: source.dataSource,
        config: source.config as Prisma.InputJsonValue,
        visibility: "PRIVATE",
      },
    });

    return copy;
  }
);

// ─── Get reports ────────────────────────────────────────────────────────────

/**
 * What the Reports list draws for each report: its folder and owner, how
 * often it has run, when it last ran, and its next scheduled email. One row
 * each at most, so the list costs the same however long a report's history.
 */
const LIST_INCLUDE = {
  folder: true,
  owner: { select: { name: true } },
  _count: { select: { runs: true } },
  runs: { orderBy: { startedAt: "desc" as const }, take: 1, select: { startedAt: true } },
  schedules: {
    where: { isActive: true },
    orderBy: { nextRunAt: "asc" as const },
    take: 1,
    select: { nextRunAt: true },
  },
};

export const getMyReports = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }) => {
    if (!tenantId) throw new Error("Tenant context required");
    const session = await getSessionUserId();

    const [owned, shared, tenantWide] = await Promise.all([
      db.reportDefinition.findMany({
        where: { tenantId, ownerId: session },
        include: LIST_INCLUDE,
        orderBy: { updatedAt: "desc" },
      }),
      db.reportShare.findMany({
        where: { sharedWith: session, report: { tenantId } },
        include: {
          report: {
            include: LIST_INCLUDE,
          },
        },
      }),
      db.reportDefinition.findMany({
        where: { tenantId, visibility: "TENANT", ownerId: { not: session } },
        include: LIST_INCLUDE,
        orderBy: { updatedAt: "desc" },
      }),
    ]);

    return {
      owned,
      shared: shared.map((s) => ({ ...s.report, canEdit: s.canEdit })),
      tenantWide,
    };
  }
);

export const getReport = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { id: string }) => {
    if (!tenantId) throw new Error("Tenant context required");
    const session = await getSessionUserId();

    const report = await db.reportDefinition.findFirstOrThrow({
      where: { id: input.id, ...viewableWhere(tenantId, session) },
      include: {
        folder: true,
        owner: { select: { id: true, name: true } },
        shares: { include: { user: { select: { id: true, name: true, email: true, workEmail: true } } } },
        schedules: true,
        runs: { orderBy: { startedAt: "desc" }, take: 10 },
      },
    });

    // What the page may offer this person. The actions check it again.
    const isOwner = report.ownerId === session;
    const canEdit = isOwner || report.shares.some((s) => s.user.id === session && s.canEdit);
    // Each person by their main address: the work email, else the personal one.
    const shares = report.shares.map(({ user, ...share }) => ({ ...share, user: { id: user.id, name: user.name, email: mailAddress(user) } }));
    return { ...report, shares, access: { isOwner, canEdit } };
  }
);

// ─── Run report ─────────────────────────────────────────────────────────────

export const runReport = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { reportId?: string; dataSource?: string; config?: unknown; dateRangeOverride?: unknown }): Promise<ReportResult> => {
    if (!tenantId) throw new Error("Tenant context required");
    const session = await getSessionUserId();

    let dataSourceId: DataSourceId;
    let config: ReportConfig;
    // A preview is the person building it; a saved report is its creator's.
    let creator = session;

    if (input.reportId) {
      // Run a saved report
      const report = await db.reportDefinition.findFirstOrThrow({
        where: { id: input.reportId, ...viewableWhere(tenantId, session) },
      });
      creator = report.ownerId;
      dataSourceId = report.dataSource as DataSourceId;
      config = reportConfigSchema.parse(report.config);

      // Allow overriding the date range at run time
      if (input.dateRangeOverride) {
        const { dateRangeSchema } = await import("@/lib/validators/report.schema");
        config = { ...config, dateRange: dateRangeSchema.parse(input.dateRangeOverride) };
      }
    } else if (input.dataSource && input.config) {
      // Run ad-hoc (preview)
      dataSourceId = input.dataSource as DataSourceId;
      config = reportConfigSchema.parse(input.config);
    } else {
      throw new Error("Pick a report, or a data source and columns, then run it again.");
    }

    const source = getDataSource(dataSourceId);
    validateColumnsAgainstSource(config.columns, source.columns.map((c) => c.id));

    // Create run record
    const run = input.reportId
      ? await db.reportRun.create({
          data: {
            reportId: input.reportId,
            triggeredBy: "MANUAL",
            userId: session,
            status: "RUNNING",
          },
        })
      : null;

    try {
      // Inside its creator's reach and the reach of the person running it (see reach.ts).
      const result = await runInReach(source, config, tenantId, await readerReach(creator, session));

      if (run) {
        await db.reportRun.update({
          where: { id: run.id },
          data: {
            status: "COMPLETED",
            completedAt: new Date(),
            rowCount: result.totalRows,
          },
        });
      }

      return result;
    } catch (err) {
      if (run) {
        await db.reportRun.update({
          where: { id: run.id },
          data: {
            status: "FAILED",
            completedAt: new Date(),
            error: err instanceof Error ? err.message : "Unknown error",
          },
        });
      }
      throw err;
    }
  }
);

// ─── Export ─────────────────────────────────────────────────────────────────

/**
 * A saved report's rows for a download, under the same rule as opening it:
 * yours, shared with you, or published to everyone in your company.
 *
 * <p>The download route used to look the report up by id alone, with no
 * company and no owner check, so anyone with Reports access who had a link
 * could download any company's report. It also always used the saved dates;
 * it now takes the dates on screen, so the file matches what was shown.
 * A download is not a run and is not recorded as one.
 */
export const getReportForExport = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { id: string; dateRange?: unknown }): Promise<{ name: string; brand: string | null; result: ReportResult }> => {
    if (!tenantId) throw new Error("Tenant context required");
    const session = await getSessionUserId();

    const report = await db.reportDefinition.findFirstOrThrow({
      where: { id: input.id, ...viewableWhere(tenantId, session) },
    });
    let config = reportConfigSchema.parse(report.config);
    if (input.dateRange) {
      const { dateRangeSchema } = await import("@/lib/validators/report.schema");
      config = { ...config, dateRange: dateRangeSchema.parse(input.dateRange) };
    }
    const source = getDataSource(report.dataSource as DataSourceId);
    // Inside its creator's reach and the downloader's, as when it is opened.
    const result = await runInReach(source, config, tenantId, await readerReach(report.ownerId, session));
    return { name: report.name, brand: source.brand ?? null, result };
  }
);

// ─── Folders ────────────────────────────────────────────────────────────────

export const getMyFolders = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }) => {
    if (!tenantId) throw new Error("Tenant context required");
    const session = await getSessionUserId();

    return db.reportFolder.findMany({
      where: { tenantId, ownerId: session },
      include: { children: true, _count: { select: { reports: true } } },
      orderBy: { name: "asc" },
    });
  }
);

export const createFolder = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: unknown) => {
    if (!tenantId) throw new Error("Tenant context required");
    const session = await getSessionUserId();
    const parsed = createFolderSchema.parse(input);

    return db.reportFolder.create({
      data: {
        tenantId,
        ownerId: session,
        name: parsed.name,
        parentId: parsed.parentId,
      },
    });
  }
);

export const renameFolder = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { id: string; data: unknown }) => {
    if (!tenantId) throw new Error("Tenant context required");
    const parsed = renameFolderSchema.parse(input.data);

    await db.reportFolder.findFirstOrThrow({
      where: { id: input.id, tenantId },
    });

    return db.reportFolder.update({
      where: { id: input.id },
      data: { name: parsed.name },
    });
  }
);

export const deleteFolder = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { id: string }) => {
    if (!tenantId) throw new Error("Tenant context required");

    // Unlink reports from folder before deleting
    await db.reportDefinition.updateMany({
      where: { folderId: input.id, tenantId },
      data: { folderId: null },
    });

    await db.reportFolder.delete({ where: { id: input.id } });

    return { deleted: true };
  }
);

export const moveReport = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { reportId: string; folderId: string | null }) => {
    if (!tenantId) throw new Error("Tenant context required");

    const session = await getSessionUserId();
    // Folders are personal, so only the report's owner files it, in one of
    // their own folders. A shared editor moved it into theirs, out of the
    // owner's sight.
    await db.reportDefinition.findFirstOrThrow({
      where: { id: input.reportId, tenantId, ownerId: session },
    });
    await assertOwnFolder(input.folderId, tenantId, session);

    return db.reportDefinition.update({
      where: { id: input.reportId },
      data: { folderId: input.folderId },
    });
  }
);

// ─── Sharing ────────────────────────────────────────────────────────────────

export const shareReport = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { reportId: string; data: unknown }) => {
    if (!tenantId) throw new Error("Tenant context required");
    const parsed = shareReportSchema.parse(input.data);
    const session = await getSessionUserId();

    await db.reportDefinition.findFirstOrThrow({
      where: { id: input.reportId, ...editableWhere(tenantId, session) },
    });

    return db.reportShare.upsert({
      where: {
        reportId_sharedWith: {
          reportId: input.reportId,
          sharedWith: parsed.userId,
        },
      },
      create: {
        reportId: input.reportId,
        sharedWith: parsed.userId,
        canEdit: parsed.canEdit,
      },
      update: { canEdit: parsed.canEdit },
    });
  }
);

export const unshareReport = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }, input: { reportId: string; userId: string }) => {
    if (!tenantId) throw new Error("Tenant context required");

    const session = await getSessionUserId();
    await db.reportShare.deleteMany({
      where: {
        reportId: input.reportId,
        sharedWith: input.userId,
        report: editableWhere(tenantId, session),
      },
    });

    return { deleted: true };
  }
);

// ─── Email status ───────────────────────────────────────────────────────────

export const checkEmailConfigured = withRBAC(
  "REPORT_SCHEDULE",
  async () => {
    return {
      configured: isEmailConfigured(),
    };
  }
);

// ─── Schedules ──────────────────────────────────────────────────────────────

/**
 * Refuses a schedule that would email someone outside the company (security
 * audit 2026-11, M8), except the report emails of the one agency an hours
 * report is filtered to (ticket 85067).
 */
async function assertRecipientsInCompany(
  tenantId: string,
  recipients: string[],
  report: { dataSource: string; config: unknown },
) {
  const outside = await recipientsOutsideCompany(tenantId, recipients, report);
  if (outside.length) {
    throw new Error(
      `${outside.join(", ")} ${outside.length === 1 ? "isn't" : "aren't"} anyone in this company. Scheduled reports go only to people's own emails in CloudTime, to addresses at the company's email domain, or to the report emails of the one agency the report is filtered to.`,
    );
  }
}

export const createSchedule = withRBAC(
  "REPORT_SCHEDULE",
  async ({ tenantId }, input: unknown) => {
    if (!tenantId) throw new Error("Tenant context required");
    const parsed = reportScheduleSchema.parse(input);

    // Only someone who may change the report may schedule it.
    const session = await getSessionUserId();
    const report = await db.reportDefinition.findFirstOrThrow({
      where: { id: parsed.reportId, ...editableWhere(tenantId, session) },
      select: { dataSource: true, config: true },
    });

    // Calculate first nextRunAt, in the schedule's own time zone
    await assertRecipientsInCompany(tenantId, parsed.recipients, report);
    const nextRunAt = nextSend(parsed.cronExpr, parsed.timezone);

    const schedule = await db.reportSchedule.create({
      data: {
        reportId: parsed.reportId,
        cronExpr: parsed.cronExpr,
        timezone: parsed.timezone,
        format: parsed.format,
        recipients: parsed.recipients,
        nextRunAt,
      },
    });

    return schedule;
  }
);

export const updateSchedule = withRBAC(
  "REPORT_SCHEDULE",
  async ({ tenantId }, input: { id: string; data: unknown }) => {
    if (!tenantId) throw new Error("Tenant context required");
    const parsed = reportScheduleSchema.parse(input.data);

    // Verify schedule's report belongs to tenant
    const session = await getSessionUserId();
    const { report } = await db.reportSchedule.findFirstOrThrow({
      where: { id: input.id, report: editableWhere(tenantId, session) },
      select: { report: { select: { dataSource: true, config: true } } },
    });

    await assertRecipientsInCompany(tenantId, parsed.recipients, report);
    const nextRunAt = nextSend(parsed.cronExpr, parsed.timezone);

    return db.reportSchedule.update({
      where: { id: input.id },
      data: {
        cronExpr: parsed.cronExpr,
        timezone: parsed.timezone,
        format: parsed.format,
        recipients: parsed.recipients,
        nextRunAt,
      },
    });
  }
);

export const deleteSchedule = withRBAC(
  "REPORT_SCHEDULE",
  async ({ tenantId }, input: { id: string }) => {
    if (!tenantId) throw new Error("Tenant context required");

    const session = await getSessionUserId();
    await db.reportSchedule.findFirstOrThrow({
      where: { id: input.id, report: editableWhere(tenantId, session) },
    });

    await db.reportSchedule.delete({ where: { id: input.id } });
    return { deleted: true };
  }
);

export const toggleSchedule = withRBAC(
  "REPORT_SCHEDULE",
  async ({ tenantId }, input: { id: string; isActive: boolean }) => {
    if (!tenantId) throw new Error("Tenant context required");

    const session = await getSessionUserId();
    const schedule = await db.reportSchedule.findFirstOrThrow({
      where: { id: input.id, report: editableWhere(tenantId, session) },
    });

    return db.reportSchedule.update({
      where: { id: input.id },
      data: {
        isActive: input.isActive,
        // Switched back on, the next send is the next one from now. Left as it
        // was, a schedule paused for a month would send straight away, once for
        // every month it missed.
        ...(input.isActive ? { nextRunAt: nextSend(schedule.cronExpr, schedule.timezone) } : {}),
      },
    });
  }
);

// ─── Tenant users (for share dialog) ────────────────────────────────────────

export const getTenantUsers = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }) => {
    if (!tenantId) throw new Error("Tenant context required");

    // Someone who reaches only their team is offered the people who can open
    // reports, not the company's whole list of names and emails.
    const reach = await reportReach(await getSessionUserId());
    const users = await db.user.findMany({
      where: {
        employee: reach.people
          ? { tenantId, isActive: true, customRole: { is: { isActive: true, permissions: { some: { resource: "report", action: "write" } } } } }
          : { tenantId },
      },
      select: { id: true, name: true, email: true, workEmail: true },
      orderBy: { name: "asc" },
    });
    // Each person by their main address: the work email, else the personal one.
    return users.map((u) => ({ id: u.id, name: u.name, email: mailAddress(u) }));
  }
);

// ─── Filter options (for building dynamic filter dropdowns) ─────────────────

export const getFilterOptions = withRBAC(
  "REPORT_MANAGE",
  async ({ tenantId }) => {
    if (!tenantId) throw new Error("Tenant context required");
    // Someone held to some sites is offered only those: their reports show no others.
    const mySites = await creatorSites(await getSessionUserId());

    const [sites, departments, payPeriods, leaveTypes, payCodes] = await Promise.all([
      db.site.findMany({
        where: { tenantId, isActive: true, ...(mySites ? { id: { in: mySites } } : {}) },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
      db.department.findMany({
        where: { tenantId, isActive: true },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
      // With the pay group and how many timesheets it holds: a pay period
      // covers one pay group, and the same dates repeat for every group, so
      // without both the list is a column of identical lines.
      db.payPeriod.findMany({
        where: { tenantId },
        select: {
          id: true,
          startDate: true,
          endDate: true,
          status: true,
          ruleSet: { select: { name: true, payFrequency: true } },
          tenant: { select: { payFrequency: true } },
          _count: { select: { timesheets: true } },
        },
        orderBy: { startDate: "desc" },
        // Every group's period is kept. The picker lists each run of dates
        // once under "All pay groups" (the repeated lines prod removed here),
        // and still needs each group's own period to offer one group.
      }),
      db.leaveType.findMany({
        where: { tenantId, isActive: true },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
      db.payCode.findMany({
        where: { tenantId, isActive: true },
        select: { code: true, label: true },
        orderBy: { label: "asc" },
      }),
    ]);

    return {
      sites,
      departments,
      payPeriods: payPeriods.map(({ ruleSet, tenant, _count, ...pp }) => ({
        ...pp,
        groupName: ruleSet?.name ?? null,
        // The last day worked, whichever way the end date is stored (see
        // lastDayOf in pay-period-math).
        lastDay: dayKey(periodLastDay(pp.endDate, ruleSet?.payFrequency ?? tenant.payFrequency)),
        people: _count.timesheets,
      })),
      leaveTypes,
      payCodes,
      lookups: await employeeLookups(tenantId),
      // The day the company's week starts, for "This week" and "Last week".
      weekStart: await tenantWeekStart(tenantId),
    };
  }
);

/**
 * Dropdown values for the Employees report's filters, by filter id. Kept as one
 * list so a new filter needs a line here and nothing in the screens.
 */
async function employeeLookups(tenantId: string): Promise<Record<string, { value: string; label: string }[]>> {
  const [agencies, ruleSets, shifts, payCategories, supervisors] = await Promise.all([
    db.agency.findMany({ where: { tenantId }, select: { id: true, code: true, description: true }, orderBy: { code: "asc" } }),
    db.ruleSet.findMany({ where: { tenantId }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    db.shift.findMany({ where: { tenantId }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    db.payCategory.findMany({ where: { tenantId }, select: { id: true, number: true, description: true }, orderBy: { number: "asc" } }),
    db.employee.findMany({
      where: { tenantId, isActive: true, subordinates: { some: {} } },
      select: { id: true, user: { select: { name: true } } },
      orderBy: { user: { name: "asc" } },
    }),
  ]);
  return {
    agencyId: agencies.map((a) => ({ value: a.id, label: `${a.code} ${a.description}` })),
    ruleSetId: ruleSets.map((r) => ({ value: r.id, label: r.name })),
    shiftId: shifts.map((s) => ({ value: s.id, label: s.name })),
    payCategoryId: payCategories.map((c) => ({ value: c.id, label: `${c.number} ${c.description?.trim() ?? ""}`.trim() })),
    supervisorId: supervisors.map((s) => ({ value: s.id, label: s.user?.name ?? s.id })),
  };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

import { auth } from "@/lib/auth";
import { recipientsOutsideCompany } from "@/lib/reports/recipients";

/**
 * Who may open a saved report: its owner, anyone it is shared with, and
 * everyone in the company once it is published to them. Scoped in the query,
 * never checked after fetching, so a report you cannot open reads exactly
 * like one that does not exist.
 */
function viewableWhere(tenantId: string, userId: string): Prisma.ReportDefinitionWhereInput {
  return {
    tenantId,
    OR: [{ ownerId: userId }, { visibility: "TENANT" }, { shares: { some: { sharedWith: userId } } }],
  };
}

/** Who may change one: its owner, and people it is shared with who were given edit rights. */
function editableWhere(tenantId: string, userId: string): Prisma.ReportDefinitionWhereInput {
  return {
    tenantId,
    OR: [{ ownerId: userId }, { shares: { some: { sharedWith: userId, canEdit: true } } }],
  };
}

/** What a saved report shows the person opening it: its creator's reach and theirs (see reach.ts). */
async function readerReach(creator: string, reader: string): Promise<ReportReach> {
  const [a, b] = await Promise.all([reportReach(creator), creator === reader ? null : reportReach(reader)]);
  return b ? bothReach(a, b) : a;
}

/**
 * A report is saved only with what its creator may run: a pay report or a
 * pay column without "See pay rates", or a type a team cannot run, is
 * refused rather than saved to fail later.
 */
function assertWithinReach(dataSource: string, config: ReportConfig, reach: ReportReach) {
  if (!mayRun(dataSource, reach)) throw new Error("This report type isn't available to you.");
  if (!reach.pay && config.columns.some((c) => MONEY_FIELDS.has(c))) {
    throw new Error("Pay rates and pay aren't available to you. Remove those columns, then save again.");
  }
}

async function getSessionUserId(): Promise<string> {
  const session = await auth();
  if (!session?.user?.id) throw new Error("UNAUTHENTICATED");
  return session.user.id;
}

function validateColumnsAgainstSource(
  requestedColumns: string[],
  availableColumnIds: string[]
) {
  const invalid = requestedColumns.filter((c) => !availableColumnIds.includes(c));
  if (invalid.length > 0) {
    throw new Error(`Some columns aren't available for this report: ${invalid.join(", ")}. Remove them, then save again.`);
  }
}

/** The next send of a schedule, or a plain refusal when it can never happen. */
function nextSend(cronExpr: string, timezone: string): Date {
  const at = nextRun(cronExpr, timezone);
  if (!at) throw new Error("That schedule never comes round. Check the day and month.");
  return at;
}
