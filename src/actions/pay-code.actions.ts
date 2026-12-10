"use server";

import { db } from "@/lib/db";
import { withRBAC } from "@/lib/rbac/guard";
import { editableTimesheetInScope } from "@/lib/rbac/scope";
import { TIMECARD_EDITORS } from "@/lib/rbac/permissions";
import { reconcileLeaveDeductions, reconcileSalarySegmentDeduction } from "@/lib/engines/leave-deduction";
import { openClockInOnDay, shiftClockIn } from "@/lib/engines/shift-clock-in";
import { assertPayCodeAllowed } from "@/lib/pay-code-availability";
import { noteTimecardChange } from "@/lib/timecards/change-note";
import { holidayPayCodeFor, putHolidayBackFor, recalculate, takeHolidayOffFor } from "@/lib/timecards/holiday-replaced";

/** A note on the day for a pay code set or cleared on it (change-note). */
async function notePayCode(timesheetId: string, day: string, actorId: string | null | undefined, payCodeId: string | null) {
  const label = payCodeId ? (await db.payCode.findUnique({ where: { id: payCodeId }, select: { label: true } }))?.label : null;
  await noteTimecardChange({ timesheetId, day, actorId, change: label ? `Changed the pay code to ${label}` : "Cleared the pay code" });
}

const BUCKET_WORD: Record<string, string> = { REG: "regular", OT: "overtime", DT: "double time", UNPAID: "unpaid" };
import { z } from "zod";
import { recalculateOpenTimecardsAfterSave } from "@/lib/engines/recalculate-open";

// ─── List pay codes for tenant ──────────────────────────────────────────────

export const getPayCodes = withRBAC(
  ["PAY_PERIOD_MANAGE", "TIMECARD_VIEW_TEAM"],
  async (ctx) => {
    const tenantId = ctx.tenantId;
    if (!tenantId) return [];

    return db.payCode.findMany({
      where: { tenantId, isActive: true },
      orderBy: { sortOrder: "asc" },
    });
  }
);

// ─── List ALL pay codes (including inactive) for admin management ────────────

export const getAllPayCodes = withRBAC(
  "PAY_PERIOD_MANAGE",
  async (ctx, _input: void) => {
    const tenantId = ctx.tenantId;
    if (!tenantId) return [];

    return db.payCode.findMany({
      where: { tenantId },
      orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
    });
  }
);

// ─── Create a pay code ───────────────────────────────────────────────────────

/** The hours code ADP expects. Left out, a save keeps the one stored. */
const ADP_CODE = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{0,10}$/, "Enter the ADP code in letters and numbers, up to 10")
  .nullable()
  .optional();

const createPayCodeSchema = z.object({
  code: z.number().int().min(0),
  label: z.string().min(1).max(100),
  expressCode: z.string().max(4).nullable().optional(),
  adpCode: ADP_CODE,
  payBucket: z.string().nullable().optional(),
  countsTowardOt: z.boolean().optional().default(true),
  isPaid: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(0).optional(),
});

export const createPayCode = withRBAC(
  "PAY_PERIOD_MANAGE",
  async (ctx, input: unknown) => {
    const { code, label, expressCode, adpCode, payBucket, countsTowardOt, isPaid, sortOrder } = createPayCodeSchema.parse(input);
    const tenantId = ctx.tenantId;
    if (!tenantId) throw new Error("No tenant");

    const existing = await db.payCode.findUnique({
      where: { tenantId_code: { tenantId, code } },
    });
    if (existing) {
      throw new Error(`A pay code with numeric code ${code} already exists.`);
    }

    const nextOrder =
      sortOrder ??
      ((
        await db.payCode.aggregate({
          where: { tenantId },
          _max: { sortOrder: true },
        })
      )._max.sortOrder ?? -1) + 1;

    const created = await db.payCode.create({
      data: {
        tenantId,
        code,
        label,
        expressCode: expressCode?.trim().toUpperCase() || null,
        adpCode: adpCode?.toUpperCase() || null,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        payBucket: payBucket ? (payBucket as any) : null,
        countsTowardOt,
        isPaid,
        sortOrder: nextOrder,
        isActive: true,
      },
    });

    // Backfill all existing REG WORK segments that have no pay code assigned.
    if (code === 0) {
      await db.workSegment.updateMany({
        where: {
          timesheet: { employee: { tenantId } },
          segmentType: "WORK",
          payBucket: "REG",
          payCodeId: null,
        },
        data: { payCodeId: created.id },
      });
    }

    return { success: true };
  }
);

// ─── Update a pay code ───────────────────────────────────────────────────────

const updatePayCodeSchema = z.object({
  payCodeId: z.string().min(1),
  code: z.number().int().min(0),
  label: z.string().min(1).max(100),
  expressCode: z.string().max(4).nullable().optional(),
  adpCode: ADP_CODE,
  payBucket: z.string().nullable().optional(),
  countsTowardOt: z.boolean().optional().default(true),
  isPaid: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(0),
  isActive: z.boolean(),
});

export const updatePayCode = withRBAC(
  "PAY_PERIOD_MANAGE",
  async (ctx, input: unknown) => {
    const { payCodeId, code, label, expressCode, adpCode, payBucket, countsTowardOt, isPaid, sortOrder, isActive } =
      updatePayCodeSchema.parse(input);
    const tenantId = ctx.tenantId;
    if (!tenantId) throw new Error("No tenant");

    // Found inside the caller's company first; it used to update by id alone.
    const own = await db.payCode.findFirst({
      where: { id: payCodeId, tenantId },
      select: { id: true, payBucket: true, countsTowardOt: true, isPaid: true, isActive: true },
    });
    if (!own) throw new Error("NOT_FOUND");

    const conflict = await db.payCode.findFirst({
      where: { tenantId, code, NOT: { id: own.id } },
    });
    if (conflict) {
      throw new Error(`Another pay code already uses numeric code ${code}.`);
    }

    await db.payCode.update({
      where: { id: own.id },
      data: {
        code,
        label,
        expressCode: expressCode?.trim().toUpperCase() || null,
        ...(adpCode !== undefined ? { adpCode: adpCode?.toUpperCase() || null } : {}),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        payBucket: payBucket ? (payBucket as any) : null,
        countsTowardOt,
        isPaid,
        sortOrder,
        isActive,
      },
    });

    // Backfill existing REG WORK segments with no pay code when the Regular (code 0) is saved as active.
    if (code === 0 && isActive) {
      await db.workSegment.updateMany({
        where: {
          timesheet: { employee: { tenantId } },
          segmentType: "WORK",
          payBucket: "REG",
          payCodeId: null,
        },
        data: { payCodeId: own.id },
      });
    }

    // What the code is paid as, whether it counts toward overtime, whether it
    // is paid at all: the timecards using it are worked out again, after this
    // answers. A new name, number or export code changes no hours.
    const newBucket = payBucket || null;
    if (
      newBucket !== own.payBucket ||
      countsTowardOt !== own.countsTowardOt ||
      isPaid !== own.isPaid ||
      isActive !== own.isActive
    ) {
      recalculateOpenTimecardsAfterSave(tenantId, { kind: "payCode", id: own.id });
    }

    return { success: true };
  }
);

// ─── Reorder pay codes ──────────────────────────────────────────────────────

export const reorderPayCodes = withRBAC(
  "PAY_PERIOD_MANAGE",
  async (ctx, input: unknown) => {
    const { orderedIds } = z.object({ orderedIds: z.array(z.string()) }).parse(input);
    // Without a company the where below would match every company's codes.
    const tenantId = ctx.tenantId;
    if (!tenantId) throw new Error("No tenant");

    // One transaction, so a failure leaves the old order rather than half of each.
    await db.$transaction(
      orderedIds.map((id, index) =>
        db.payCode.updateMany({
          where: { id, tenantId },
          data: { sortOrder: index },
        })
      )
    );

    return { success: true };
  }
);

async function assertOwnPayCode(payCodeId: string, tenantId: string | null) {
  const found = await db.payCode.findFirst({ where: { id: payCodeId, tenantId: tenantId ?? "" }, select: { id: true } });
  if (!found) throw new Error("That pay code does not exist");
}

/**
 * A day's own code: the 0-minute LEAVE line a day with no punches keeps its
 * pay code on. Cleared, the line goes, unless it also holds a pay bucket.
 */
async function setDayCode(timesheetId: string, segmentDate: Date, payCodeId: string | null) {
  const existing = await db.workSegment.findFirst({
    where: { timesheetId, segmentDate, durationMinutes: 0, segmentType: "LEAVE" },
    select: { id: true, payBucketOverride: true },
  });
  if (existing) {
    if (payCodeId || existing.payBucketOverride) {
      await db.workSegment.update({ where: { id: existing.id }, data: { payCodeId } });
    } else {
      await db.workSegment.delete({ where: { id: existing.id } });
    }
  } else if (payCodeId) {
    await db.workSegment.create({
      data: {
        timesheetId,
        segmentType: "LEAVE",
        startTime: segmentDate,
        endTime: segmentDate,
        durationMinutes: 0,
        segmentDate,
        isPaid: false,
        payBucket: "REG",
        payCodeId,
      },
    });
  }
}

// ─── Set pay code on a work segment ─────────────────────────────────────────

const setSegmentPayCodeSchema = z.object({
  segmentId: z.string(),
  payCodeId: z.string().nullable(),
});

export const setSegmentPayCode = withRBAC(
  TIMECARD_EDITORS,
  async (ctx, input: z.infer<typeof setSegmentPayCodeSchema>) => {
    const { segmentId, payCodeId } = setSegmentPayCodeSchema.parse(input);
    const current = await db.workSegment.findUniqueOrThrow({
      where: { id: segmentId },
      select: { timesheetId: true, payCodeId: true, timesheet: { select: { employeeId: true } } },
    });
    const { timesheetId } = current;
    await editableTimesheetInScope(ctx, timesheetId);
    if (payCodeId) await assertOwnPayCode(payCodeId, ctx.tenantId);
    // A code newly chosen must be the person's; one a line already has stays.
    if (payCodeId && payCodeId !== current.payCodeId) await assertPayCodeAllowed(current.timesheet.employeeId, payCodeId);

    // Update the segment immediately so the UI reflects the change
    const segment = await db.workSegment.update({
      where: { id: segmentId },
      data: { payCodeId },
      select: { timesheetId: true, startTime: true, segmentDate: true, segmentType: true },
    });

    // The code is kept on the clock in that started this line's shift, and
    // only a worked line from punches has one (see shift-clock-in). Leave
    // lines and salary or auto-pay hours keep it as the day's code instead.
    const punches = await db.punch.findMany({
      where: { timesheetId: segment.timesheetId, isApproved: true, correctedById: null, punchType: { in: ["CLOCK_IN", "CLOCK_OUT"] } },
      select: { id: true, punchType: true, roundedTime: true },
    });
    const clockInId = shiftClockIn(segment, punches);
    const clockIn = clockInId ? { id: clockInId } : null;
    if (!clockIn) {
      await setDayCode(segment.timesheetId, segment.segmentDate, payCodeId);
    } else {
      await db.punch.update({
        where: { id: clockIn.id },
        data: { payCodeId: payCodeId ?? null },
      });
    }

    // Reconcile leave balance if a leave-type pay code was assigned or cleared.
    // If the segment has an originating CLOCK_IN punch, use the punch-based engine.
    // Otherwise (salary employees with no punches) use the direct segment path.
    const tenantId = ctx.tenantId;
    if (tenantId) {
      const timesheet = await db.timesheet.findUnique({
        where: { id: segment.timesheetId },
        select: { employeeId: true },
      });
      if (timesheet) {
        if (clockIn) {
          await reconcileLeaveDeductions(segment.timesheetId, timesheet.employeeId, tenantId, ctx.employeeId);
        } else {
          await reconcileSalarySegmentDeduction(segmentId, payCodeId, timesheet.employeeId, tenantId, ctx.employeeId);
        }
      }
    }
    if ((payCodeId ?? null) !== (current.payCodeId ?? null)) {
      await notePayCode(segment.timesheetId, segment.segmentDate.toISOString().slice(0, 10), ctx.employeeId, payCodeId ?? null);
    }

    return { success: true };
  }
);

// ─── Set pay bucket on a work segment ────────────────────────────────────────

const setSegmentPayBucketSchema = z.object({
  segmentId: z.string(),
  payBucket: z.string().nullable(),
});

export const setSegmentPayBucket = withRBAC(
  TIMECARD_EDITORS,
  async (ctx, input: z.infer<typeof setSegmentPayBucketSchema>) => {
    const { segmentId, payBucket } = setSegmentPayBucketSchema.parse(input);
    const { timesheetId, segmentDate } = await db.workSegment.findUniqueOrThrow({ where: { id: segmentId }, select: { timesheetId: true, segmentDate: true } });
    await editableTimesheetInScope(ctx, timesheetId);

    await db.workSegment.update({
      where: { id: segmentId },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      data: { payBucketOverride: payBucket ? (payBucket as any) : null },
    });
    await noteTimecardChange({
      timesheetId,
      day: segmentDate.toISOString().slice(0, 10),
      actorId: ctx.employeeId,
      change: payBucket ? `Paid the hours as ${BUCKET_WORD[payBucket] ?? payBucket}` : "Paid the hours as calculated again",
    });

    return { success: true };
  }
);

// ─── Set pay bucket for an absent day (creates/deletes a 0-duration marker) ──

const setAbsentDayPayBucketSchema = z.object({
  timesheetId: z.string(),
  segmentDate: z.string(), // "YYYY-MM-DD"
  payBucket: z.string().nullable(),
});

export const setAbsentDayPayBucket = withRBAC(
  TIMECARD_EDITORS,
  async (ctx, input: z.infer<typeof setAbsentDayPayBucketSchema>) => {
    const { timesheetId, segmentDate, payBucket } =
      setAbsentDayPayBucketSchema.parse(input);
    await editableTimesheetInScope(ctx, timesheetId);

    const date = new Date(segmentDate + "T00:00:00.000Z");

    if (!payBucket) {
      await db.workSegment.deleteMany({
        where: { timesheetId, segmentDate: date, durationMinutes: 0, segmentType: "LEAVE" },
      });
      return { success: true };
    }

    const existing = await db.workSegment.findFirst({
      where: { timesheetId, segmentDate: date, durationMinutes: 0, segmentType: "LEAVE" },
    });

    if (existing) {
      await db.workSegment.update({
        where: { id: existing.id },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        data: { payBucket: payBucket as any },
      });
    } else {
      await db.workSegment.create({
        data: {
          timesheetId,
          segmentType: "LEAVE",
          startTime: date,
          endTime: date,
          durationMinutes: 0,
          segmentDate: date,
          isPaid: false,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          payBucket: payBucket as any,
        },
      });
    }

    return { success: true };
  }
);

// ─── Set pay code for an absent day (creates/deletes a 0-duration marker) ────

const setAbsentDayPayCodeSchema = z.object({
  timesheetId: z.string(),
  segmentDate: z.string(), // "YYYY-MM-DD"
  payCodeId: z.string().nullable(),
  /** Why, when the change takes a holiday off: typed with the save. */
  reason: z.string().trim().max(500).optional(),
});

export const setAbsentDayPayCode = withRBAC(
  TIMECARD_EDITORS,
  async (ctx, input: z.infer<typeof setAbsentDayPayCodeSchema>) => {
    const { timesheetId, segmentDate, payCodeId, reason } = setAbsentDayPayCodeSchema.parse(input);
    await editableTimesheetInScope(ctx, timesheetId);
    if (payCodeId) await assertOwnPayCode(payCodeId, ctx.tenantId);
    const date = new Date(segmentDate + "T00:00:00.000Z");

    const existing = await db.workSegment.findFirst({
      where: { timesheetId, segmentDate: date, durationMinutes: 0, segmentType: "LEAVE" },
    });
    if (payCodeId && payCodeId !== existing?.payCodeId) {
      const { employeeId } = await db.timesheet.findUniqueOrThrow({ where: { id: timesheetId }, select: { employeeId: true } });
      await assertPayCodeAllowed(employeeId, payCodeId);
    }

    // On a holiday (12/09): the holiday's own code puts a removed holiday
    // back, and leaves a paid one as it is; any other code, or Absent, takes
    // the holiday off, so no holiday is paid under a day that reads otherwise.
    const holidayCode = await holidayPayCodeFor(timesheetId);
    if (payCodeId && payCodeId === holidayCode) {
      if (await putHolidayBackFor(ctx, { timesheetId, day: segmentDate })) {
        if (existing) await db.workSegment.delete({ where: { id: existing.id } });
        await recalculate(timesheetId);
        return { success: true };
      }
    }
    const label = payCodeId ? (await db.payCode.findUnique({ where: { id: payCodeId }, select: { label: true } }))?.label ?? "Another code" : "Absent";
    const holidayRemoved = !(payCodeId && payCodeId === holidayCode)
      && await takeHolidayOffFor(ctx, { timesheetId, day: segmentDate, entry: label, reason });
    // The holiday's hours go when the day is worked out again, once the code is on it.
    const done = async () => {
      if (holidayRemoved) await recalculate(timesheetId);
      return { success: true };
    };

    if (!payCodeId) {
      if (existing) {
        // Keep the marker only if it carries a payBucket override; otherwise delete it
        // so the day reverts to absent.
        if (existing.payBucketOverride) {
          await db.workSegment.update({ where: { id: existing.id }, data: { payCodeId: null } });
        } else {
          await db.workSegment.delete({ where: { id: existing.id } });
        }
      }
      // Clear the pay code from a clock in on this day that has no clock out
      // yet (no hours made from it), not from a closed shift's.
      const clearPunches = await db.punch.findMany({
        where: { timesheetId, isApproved: true, correctedById: null, punchType: { in: ["CLOCK_IN", "CLOCK_OUT"] } },
        select: { id: true, punchType: true, roundedTime: true },
      });
      const loneClockIn = openClockInOnDay(date, clearPunches);
      if (loneClockIn) {
        await db.punch.update({ where: { id: loneClockIn }, data: { payCodeId: null } });
      }
      if (existing?.payCodeId) await notePayCode(timesheetId, segmentDate, ctx.employeeId, null);
      return done();
    }

    if (existing) {
      await db.workSegment.update({ where: { id: existing.id }, data: { payCodeId } });
    } else {
      await db.workSegment.create({
        data: {
          timesheetId,
          segmentType: "LEAVE",
          startTime: date,
          endTime: date,
          durationMinutes: 0,
          segmentDate: date,
          isPaid: false,
          payBucket: "REG",
          payCodeId,
        },
      });
    }

    // Also update any non-zero LEAVE segments on this day (e.g. created by leave requests)
    // so the pay code change is reflected on the actual hours, not just the 0-duration marker.
    await db.workSegment.updateMany({
      where: { timesheetId, segmentDate: date, durationMinutes: { gt: 0 }, segmentType: "LEAVE" },
      data: { payCodeId },
    });

    // And the day's salary or auto-pay hours (from midnight, no punch), with
    // their leave balance: the code set only on the day used to leave them,
    // and the timecard's summary, under Salary.
    const credits = await db.workSegment.findMany({
      where: { timesheetId, segmentDate: date, startTime: date, durationMinutes: { gt: 0 }, segmentType: "WORK" },
      select: { id: true },
    });
    if (credits.length > 0) {
      await db.workSegment.updateMany({ where: { id: { in: credits.map((c) => c.id) } }, data: { payCodeId } });
      const owner = await db.timesheet.findUnique({ where: { id: timesheetId }, select: { employeeId: true } });
      if (owner && ctx.tenantId) {
        for (const c of credits) {
          await reconcileSalarySegmentDeduction(c.id, payCodeId, owner.employeeId, ctx.tenantId, ctx.employeeId);
        }
      }
    }

    // Also onto a clock in on this day that has no clock out yet (an In time
    // entered before the code was set), which the hours take when they are
    // made. It went onto any clock in on the day, a closed shift's included.
    const dayPunches = await db.punch.findMany({
      where: { timesheetId, isApproved: true, correctedById: null, punchType: { in: ["CLOCK_IN", "CLOCK_OUT"] } },
      select: { id: true, punchType: true, roundedTime: true },
    });
    const openClockIn = openClockInOnDay(date, dayPunches);
    if (openClockIn) {
      await db.punch.update({
        where: { id: openClockIn },
        data: { payCodeId },
      });
    }
    if (payCodeId !== (existing?.payCodeId ?? null)) await notePayCode(timesheetId, segmentDate, ctx.employeeId, payCodeId);

    return done();
  }
);
