import { db } from "@/lib/db";
import { writeAuditLog } from "@/lib/audit/logger";
import { TIMECARD_EDITORS_COMPANY } from "@/lib/rbac/permissions";
import { reachesCompany } from "@/lib/rbac/scope";
import { rebuildSegments } from "@/lib/engines/segment-builder";
import { dateFormat } from "@/lib/utils/date-format";

/**
 * Another code or leave on a holiday takes the holiday off (12/09).
 *
 * <p>Gaudy Olivero Javier's Thanksgiving was set to Unpaid time off with the
 * Code dropdown, to keep the holiday from a rehire under 90 days. That only
 * put a 0 hour marker on the day: the 8 hour holiday stayed and was paid,
 * while the day's row read Unpaid time off, and HR took it out of the payroll
 * file by hand. Anything put on the day in place of the holiday (a pay code,
 * Absent, leave, PTO added with Add time) now removes the holiday as Remove
 * does (holiday_removals, ticket 84982): kept off through every
 * recalculation, with who and why on the day, and Restore to put it back.
 * Hours worked on the holiday are not in its place and leave it alone.
 *
 * <p>Removing a holiday is HR's and payroll's, so anyone else putting a code
 * on a paid holiday is refused rather than leaving it paid underneath.
 */

type Ctx = { employeeId: string; tenantId: string | null; role: string; viewAsRank?: number };

/** Pay buckets that are hours worked: a code in one of them on a holiday is work on it, not in its place. */
const WORKED_BUCKETS = new Set(["REG", "OT", "DT"]);

/** The holiday hours the timecard pays on the day ("yyyy-MM-dd"), in minutes; 0 for none. */
export async function holidayMinutesOn(timesheetId: string, day: string): Promise<number> {
  const paid = await db.workSegment.aggregate({
    where: { timesheetId, segmentDate: new Date(`${day}T00:00:00.000Z`), segmentType: "HOLIDAY" },
    _sum: { durationMinutes: true },
  });
  return paid._sum.durationMinutes ?? 0;
}

/** The pay code the person's holiday rule pays holidays under, if any. */
export async function holidayPayCodeFor(timesheetId: string): Promise<string | null> {
  const sheet = await db.timesheet.findUnique({
    where: { id: timesheetId },
    select: { employee: { select: { holidayRule: { select: { payCodeId: true } } } } },
  });
  return sheet?.employee.holidayRule?.payCodeId ?? null;
}

/** Whether a pay code is time off rather than hours worked (PTO, Unpaid, Sick...). */
export async function isTimeOffCode(payCodeId: string): Promise<boolean> {
  const code = await db.payCode.findUnique({ where: { id: payCodeId }, select: { payBucket: true, isPaid: true } });
  if (!code) return false;
  return !code.isPaid || !WORKED_BUCKETS.has(code.payBucket ?? "REG");
}

async function nameOf(employeeId: string): Promise<string> {
  const e = await db.employee.findUnique({ where: { id: employeeId }, select: { user: { select: { name: true } }, employeeCode: true } });
  return e?.user?.name ?? e?.employeeCode ?? "Unknown";
}

function dayLabel(day: string): string {
  return dateFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(new Date(`${day}T00:00:00Z`));
}

/**
 * Before anything is saved: refuses `entry` on a paid holiday for anyone but
 * HR and payroll, so nothing is half saved.
 *
 * @returns the holiday minutes that would come off; 0 when none would
 */
export async function assertMayTakeHolidayOff(ctx: Ctx, o: { timesheetId: string; day: string; entry: string }): Promise<number> {
  const minutes = await holidayMinutesOn(o.timesheetId, o.day);
  if (minutes <= 0) return 0;
  const holidayDate = new Date(`${o.day}T00:00:00.000Z`);
  if (await db.holidayRemoval.findUnique({ where: { timesheetId_holidayDate: { timesheetId: o.timesheetId, holidayDate } } })) return 0;
  if (!(await reachesCompany(ctx, TIMECARD_EDITORS_COMPANY))) {
    throw new Error(`This day is a paid holiday. Putting ${o.entry} on it would take the holiday off, which only HR or payroll can do. Nothing was saved.`);
  }
  return minutes;
}

/**
 * Before `entry` goes on a day the timecard pays a holiday: the holiday comes
 * off, as Remove takes it off, with the reason typed or else what was put in
 * its place. Nothing on a day with no paid holiday, or one already removed.
 * Refused for anyone but HR and payroll. The caller works the hours out again
 * (or {@link recalculate}).
 *
 * @param entry what goes in the holiday's place, e.g. "Unpaid time off", "8.00 h PTO"
 * @returns whether a holiday was removed
 */
export async function takeHolidayOffFor(
  ctx: Ctx,
  o: { timesheetId: string; day: string; entry: string; reason?: string | null },
): Promise<boolean> {
  const minutes = await assertMayTakeHolidayOff(ctx, o);
  if (minutes <= 0) return false;
  const holidayDate = new Date(`${o.day}T00:00:00.000Z`);

  const by = await nameOf(ctx.employeeId);
  const hours = (minutes / 60).toFixed(2);
  const reason = o.reason?.trim() || `${o.entry} put on the holiday`;
  await db.$transaction(async (tx) => {
    await tx.holidayRemoval.create({
      data: { timesheetId: o.timesheetId, holidayDate, reason, removedById: ctx.employeeId, removedByName: by },
    });
    await tx.timesheetNote.create({
      data: { timesheetId: o.timesheetId, noteDate: holidayDate, note: `Holiday removed (${hours} hours), ${o.entry} put in its place: ${reason}`, createdById: ctx.employeeId, createdByName: by },
    });
    await writeAuditLog({
      tenantId: ctx.tenantId,
      actorId: ctx.employeeId,
      action: "HOLIDAY_REMOVED",
      entityType: "TIMESHEET",
      entityId: o.timesheetId,
      changes: {
        fields: [{ field: "Date", before: dayLabel(o.day), after: dayLabel(o.day) }, { field: "Holiday", before: `${hours} hours`, after: `Removed for ${o.entry}` }],
        holidayDate: o.day,
        reason,
      },
    });
  });
  return true;
}

/**
 * The holiday's own code picked on a day whose holiday was removed: it is put
 * back, as Restore does. Nothing when the day has no removal.
 *
 * @returns whether a holiday was put back
 */
export async function putHolidayBackFor(ctx: Ctx, o: { timesheetId: string; day: string }): Promise<boolean> {
  const holidayDate = new Date(`${o.day}T00:00:00.000Z`);
  const removal = await db.holidayRemoval.findUnique({ where: { timesheetId_holidayDate: { timesheetId: o.timesheetId, holidayDate } } });
  if (!removal) return false;
  if (!(await reachesCompany(ctx, TIMECARD_EDITORS_COMPANY))) {
    throw new Error("Only HR or payroll can put a removed holiday back. Nothing was saved.");
  }
  const by = await nameOf(ctx.employeeId);
  await db.$transaction(async (tx) => {
    await tx.holidayRemoval.delete({ where: { id: removal.id } });
    await tx.timesheetNote.create({
      data: { timesheetId: o.timesheetId, noteDate: holidayDate, note: "Holiday restored", createdById: ctx.employeeId, createdByName: by },
    });
    await writeAuditLog({
      tenantId: ctx.tenantId,
      actorId: ctx.employeeId,
      action: "HOLIDAY_RESTORED",
      entityType: "TIMESHEET",
      entityId: o.timesheetId,
      changes: { fields: [{ field: "Date", before: dayLabel(o.day), after: dayLabel(o.day) }, { field: "Holiday", before: "Removed", after: "Restored" }], holidayDate: o.day },
    });
  });
  return true;
}

/** Works the timecard's hours out again, so a removed or restored holiday shows. */
export async function recalculate(timesheetId: string): Promise<void> {
  const sheet = await db.timesheet.findUniqueOrThrow({ where: { id: timesheetId }, select: { employee: { select: { ruleSet: true } } } });
  await rebuildSegments(timesheetId, sheet.employee.ruleSet);
}
