import { getYear } from "date-fns";
import { db } from "@/lib/db";
import type { LeaveCategory, PayBucket } from "@prisma/client";
import { CATEGORY_TO_BUCKET } from "@/lib/engines/leave-segment-builder";
import { byRoundedTime } from "@/lib/utils/punch-order";
import { replaceNovaTimeImports } from "@/lib/engines/novatime-import-leave";

function categoryToPayBucket(category: LeaveCategory): PayBucket | null {
  const map: Partial<Record<LeaveCategory, PayBucket>> = {
    PTO: "PTO",
    SICK: "SICK",
    HOLIDAY: "HOLIDAY",
    FMLA: "FMLA",
    BEREAVEMENT: "BEREAVEMENT",
    JURY_DUTY: "JURY_DUTY",
    MILITARY: "MILITARY",
    UNPAID: "UNPAID",
  };
  return map[category] ?? null;
}

const BUCKET_TO_CATEGORY: Partial<Record<PayBucket, LeaveCategory>> = {
  PTO: "PTO",
  SICK: "SICK",
  FMLA: "FMLA",
  BEREAVEMENT: "BEREAVEMENT",
  JURY_DUTY: "JURY_DUTY",
  MILITARY: "MILITARY",
};

async function debitBalance(
  employeeId: string,
  leaveTypeId: string,
  leaveRequestId: string,
  durationSeconds: number,
  accrualYear: number,
  actorId?: string | null
): Promise<void> {
  // NovaTime's own booking of this day, charged already, steps aside (a PTO
  // punch on a day loaded from NovaTime was charged twice: David Hernandez, 9/14).
  const request = await db.leaveRequest.findUnique({
    where: { id: leaveRequestId },
    select: { id: true, employeeId: true, leaveTypeId: true, startDate: true, endDate: true, note: true, selectedDays: true },
  });
  if (request) await replaceNovaTimeImports(db, request, actorId);

  const balance = await db.leaveBalance.upsert({
    where: { employeeId_leaveTypeId_accrualYear: { employeeId, leaveTypeId, accrualYear } },
    update: {},
    create: { employeeId, leaveTypeId, accrualYear, balanceSeconds: 0, usedSeconds: 0 },
  });
  const delta = -durationSeconds;
  const newBalance = balance.balanceSeconds + delta;
  await db.$transaction([
    db.leaveBalance.update({
      where: { id: balance.id },
      data: { balanceSeconds: newBalance, usedSeconds: { increment: durationSeconds } },
    }),
    db.leaveAccrualLedger.create({
      data: {
        employeeId,
        leaveTypeId,
        action: "TIMECARD_DEDUCTION",
        deltaSeconds: delta,
        balanceAfterSeconds: newBalance,
        leaveRequestId,
        createdById: actorId ?? null,
        note: "Timecard entry",
      },
    }),
  ]);
}

async function reverseDebit(
  employeeId: string,
  leaveTypeId: string,
  leaveRequestId: string,
  accrualYear: number,
  actorId?: string | null,
  note?: string | null
): Promise<void> {
  const usageEntry = await db.leaveAccrualLedger.findFirst({
    where: { leaveRequestId, action: { in: ["USAGE", "TIMECARD_DEDUCTION"] } },
    orderBy: { createdAt: "desc" },
  });
  if (!usageEntry) return;

  const balance = await db.leaveBalance.findFirst({
    where: { employeeId, leaveTypeId, accrualYear },
  });
  if (!balance) return;

  const reversal = -usageEntry.deltaSeconds;
  const newBalance = balance.balanceSeconds + reversal;
  await db.$transaction([
    db.leaveBalance.update({
      where: { id: balance.id },
      data: { balanceSeconds: newBalance, usedSeconds: { decrement: reversal } },
    }),
    db.leaveAccrualLedger.create({
      data: {
        employeeId,
        leaveTypeId,
        action: "ADJUSTMENT",
        deltaSeconds: reversal,
        balanceAfterSeconds: newBalance,
        leaveRequestId,
        createdById: actorId ?? null,
        note: note ?? "Timecard entry",
      },
    }),
  ]);
}

/**
 * The leave type a pay code takes hours from: the one pointing at the code,
 * else the one of the code's pay bucket. Null for a code that is not leave.
 */
export async function leaveTypeForPayCode(payCodeId: string, tenantId: string): Promise<{ id: string } | null> {
  const linked = await db.leaveType.findFirst({
    where: { payCodeId, isActive: true, tenantId },
    select: { id: true },
  });
  if (linked) return linked;
  const payCode = await db.payCode.findUnique({ where: { id: payCodeId }, select: { payBucket: true } });
  const category = payCode?.payBucket ? BUCKET_TO_CATEGORY[payCode.payBucket] : undefined;
  if (!category) return null;
  return db.leaveType.findFirst({ where: { category, isActive: true, tenantId }, select: { id: true } });
}

/**
 * Salary and auto-pay hours under a leave code, made again by a
 * recalculation, find the leave already taken off for their day: a posted
 * request of that leave type, from the timecard (no punch), that no hours
 * hold yet. Nothing is debited here; the link is what lets a later change of
 * code reverse the deduction instead of leaving it, or taking it twice.
 */
export async function relinkCreditLeave(timesheetId: string, employeeId: string, tenantId: string): Promise<void> {
  const credits = await db.workSegment.findMany({
    where: { timesheetId, segmentType: "WORK", leaveRequestId: null, payCodeId: { not: null }, durationMinutes: { gt: 0 } },
    select: { id: true, startTime: true, segmentDate: true, payCodeId: true },
  });
  const leaveTypes = new Map<string, { id: string } | null>();
  for (const seg of credits) {
    if (seg.startTime.getTime() !== seg.segmentDate.getTime()) continue; // from punches, not a credit
    if (!leaveTypes.has(seg.payCodeId!)) leaveTypes.set(seg.payCodeId!, await leaveTypeForPayCode(seg.payCodeId!, tenantId));
    const leaveType = leaveTypes.get(seg.payCodeId!);
    if (!leaveType) continue;
    const request = await db.leaveRequest.findFirst({
      where: { employeeId, leaveTypeId: leaveType.id, status: "POSTED", sourcePunchId: null, startDate: seg.segmentDate, segments: { none: {} } },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (request) await db.workSegment.update({ where: { id: seg.id }, data: { leaveRequestId: request.id } });
  }
}

/**
 * After every rebuildSegments run (and after setSegmentPayCode changes):
 * 1. Applies the payCodeId (and derived payBucketOverride) from each CLOCK_IN punch
 *    to the WORK segments in that punch pair's time range — so custom pay codes
 *    survive segment wipe-and-recreate.
 * 2. For pay codes linked to a leave type, reconciles the employee's leave balance:
 *    creates, adjusts, or cancels a LeaveRequest tied to the originating punch.
 *    All balance changes are appended to the immutable LeaveAccrualLedger.
 *
 * Leave type lookup order:
 *   a) LeaveType.payCodeId explicitly pointing at this pay code
 *   b) Fallback: LeaveType.category matching the pay code's payBucket
 */
/**
 * Handles leave deduction for salary employees (and any punchless segment).
 * Called from setSegmentPayCode when no originating CLOCK_IN punch is found.
 * Looks up or cancels a POSTED LeaveRequest keyed by employee + date + no sourcePunchId.
 */
export async function reconcileSalarySegmentDeduction(
  segmentId: string,
  newPayCodeId: string | null,
  employeeId: string,
  tenantId: string,
  actorId?: string | null,
): Promise<void> {
  // Fetch the segment including its linked leave request (if any)
  const segment = await db.workSegment.findUnique({
    where: { id: segmentId },
    select: { segmentDate: true, durationMinutes: true, leaveRequestId: true },
  });
  if (!segment) return;

  const segDate = segment.segmentDate;
  const accrualYear = getYear(segDate);

  // Look up the request already linked to THIS segment (avoids mistakenly finding
  // regular leave requests for the same employee+date).
  const existing = segment.leaveRequestId
    ? await db.leaveRequest.findUnique({
        where: { id: segment.leaveRequestId },
        select: { id: true, leaveTypeId: true, durationMinutes: true, status: true, startDate: true },
      })
    : null;

  // Resolve leave type from the new pay code
  const newLeaveType = newPayCodeId ? await leaveTypeForPayCode(newPayCodeId, tenantId) : null;

  // Clearing pay code or no leave type found → cancel existing deduction
  if (!newLeaveType) {
    if (existing && existing.status !== "CANCELLED") {
      if (existing.status === "POSTED") {
        await reverseDebit(employeeId, existing.leaveTypeId, existing.id, getYear(existing.startDate), actorId);
      }
      await db.leaveRequest.update({
        where: { id: existing.id },
        data: { status: "CANCELLED", cancelledAt: new Date() },
      });
    }
    // Unlink the segment regardless
    await db.workSegment.update({ where: { id: segmentId }, data: { leaveRequestId: null } });
    return;
  }

  const newDuration = segment.durationMinutes;
  // The line becomes the new leave's: paid or not, and its pay bucket. A line
  // of Unpaid Time Off changed to PTO kept "unpaid", so its 8 h came off the
  // PTO balance and were left out of payroll (Wilbert Villar Vizcaino, 10/26).
  const kind = await db.leaveType.findUniqueOrThrow({ where: { id: newLeaveType.id }, select: { isPaid: true, category: true } });
  const asLeave = { isPaid: kind.isPaid, payBucket: CATEGORY_TO_BUCKET[kind.category] };

  if (!existing || existing.status === "CANCELLED") {
    // No prior active request — create and debit
    const req = await db.leaveRequest.create({
      data: {
        employeeId,
        leaveTypeId: newLeaveType.id,
        status: "POSTED",
        startDate: segDate,
        endDate: segDate,
        durationMinutes: newDuration,
        submittedAt: new Date(),
        reviewedAt: new Date(),
        postedAt: new Date(),
      },
    });
    await debitBalance(employeeId, newLeaveType.id, req.id, newDuration * 60, accrualYear, actorId);
    await db.workSegment.update({ where: { id: segmentId }, data: { leaveRequestId: req.id, ...asLeave } });
    return;
  }

  if (existing.leaveTypeId !== newLeaveType.id) {
    // Leave type changed — reverse old, create new
    if (existing.status === "POSTED") {
      await reverseDebit(employeeId, existing.leaveTypeId, existing.id, getYear(existing.startDate), actorId);
    }
    await db.leaveRequest.update({
      where: { id: existing.id },
      data: { status: "CANCELLED", cancelledAt: new Date() },
    });
    const req = await db.leaveRequest.create({
      data: {
        employeeId,
        leaveTypeId: newLeaveType.id,
        status: "POSTED",
        startDate: segDate,
        endDate: segDate,
        durationMinutes: newDuration,
        submittedAt: new Date(),
        reviewedAt: new Date(),
        postedAt: new Date(),
      },
    });
    await debitBalance(employeeId, newLeaveType.id, req.id, newDuration * 60, accrualYear, actorId);
    await db.workSegment.update({ where: { id: segmentId }, data: { leaveRequestId: req.id, ...asLeave } });
    return;
  }

  if (existing.durationMinutes !== newDuration) {
    // Same leave type, duration changed — reverse and re-debit
    if (existing.status === "POSTED") {
      await reverseDebit(employeeId, existing.leaveTypeId, existing.id, accrualYear, actorId);
    }
    await db.leaveRequest.update({ where: { id: existing.id }, data: { durationMinutes: newDuration } });
    await debitBalance(employeeId, newLeaveType.id, existing.id, newDuration * 60, accrualYear, actorId);
  }
  // Same leave type + same duration → nothing to do
}

export async function reconcileLeaveDeductions(
  timesheetId: string,
  employeeId: string,
  tenantId: string,
  actorId?: string | null
): Promise<void> {
  // In order, a clock out before a clock in at the same minute (punch-order).
  const activePunches = (await db.punch.findMany({
    where: { timesheetId, isApproved: true, correctedById: null },
    orderBy: { roundedTime: "asc" },
    select: { id: true, punchType: true, roundedTime: true, payCodeId: true, approvedById: true },
  })).sort(byRoundedTime);

  const activePunchIds = new Set(activePunches.map((p) => p.id));

  // Only the leave this timecard's punches own. Every punch-owned request the
  // employee had was read here, against this timecard's punches alone, so
  // recalculating one timecard cancelled (and refunded) the leave on another
  // open one, and that one's recalculation took it again: a new request and
  // debit every night for each such day while two pay periods were open.
  const ownedHere = { employeeId, sourcePunch: { timesheetId }, status: { notIn: ["CANCELLED" as const] } };

  // Cancel leave requests whose originating punch was corrected/tombstoned
  const openRequests = await db.leaveRequest.findMany({ where: ownedHere });

  for (const req of openRequests) {
    if (req.sourcePunchId && !activePunchIds.has(req.sourcePunchId)) {
      const accrualYear = getYear(req.startDate);
      if (req.status === "POSTED") {
        // Find who corrected/tombstoned the original punch
        const tombstone = await db.punch.findFirst({
          where: { correctsId: req.sourcePunchId },
          select: { approvedById: true },
        });
        const reversalActor = tombstone?.approvedById ?? actorId ?? null;
        await reverseDebit(employeeId, req.leaveTypeId, req.id, accrualYear, reversalActor);
      }
      await db.leaveRequest.update({
        where: { id: req.id },
        data: { status: "CANCELLED", cancelledAt: new Date(), sourcePunchId: null },
      });
    }
  }

  // Refresh after orphan cancellations
  const stillOpen = await db.leaveRequest.findMany({
    where: ownedHere,
    select: { id: true, sourcePunchId: true, status: true, durationMinutes: true, leaveTypeId: true, startDate: true },
  });
  const requestByPunch = new Map(stillOpen.map((r) => [r.sourcePunchId!, r]));

  // Track which open requests the main loop touches — any untouched ones at the end
  // have had their pay code cleared or changed and should be cancelled.
  const handledRequestIds = new Set<string>();

  for (let i = 0; i < activePunches.length; i++) {
    const clockIn = activePunches[i];
    if (clockIn.punchType !== "CLOCK_IN" || !clockIn.payCodeId) continue;

    const clockOut = activePunches.slice(i + 1).find((p) => p.punchType === "CLOCK_OUT") ?? null;

    // Fetch pay code once — used for both leave-type lookup and bucket derivation
    const payCode = await db.payCode.findUnique({
      where: { id: clockIn.payCodeId },
      select: { payBucket: true },
    });

    // Find linked leave type: explicit payCodeId link first, payBucket category fallback
    let leaveType = await db.leaveType.findFirst({
      where: { payCodeId: clockIn.payCodeId, isActive: true, tenantId },
    });
    if (!leaveType && payCode?.payBucket) {
      const category = BUCKET_TO_CATEGORY[payCode.payBucket];
      if (category) {
        leaveType = await db.leaveType.findFirst({ where: { category, isActive: true, tenantId } });
      }
    }

    // Upper bound on segmentDate: day after the UTC date of the CLOCK_IN.
    // Salary auto-credit segments are created at midnight UTC of their date,
    // which can fall inside a previous-day evening punch window (e.g. a 9 PM
    // EDT clock-out = 01:00 UTC next day). Capping by segmentDate prevents
    // those salary segments from being incorrectly tagged with the punch's pay code.
    // For true overnight shifts the CLOCK_IN's UTC date is already the "next" day,
    // so +1 day gives a 2-day window that covers both local dates.
    const clockInDayEnd = new Date(clockIn.roundedTime);
    clockInDayEnd.setUTCHours(0, 0, 0, 0);
    clockInDayEnd.setUTCDate(clockInDayEnd.getUTCDate() + 1);

    // Collect WORK segments produced by this punch pair
    const segs = await db.workSegment.findMany({
      where: {
        timesheetId,
        segmentType: "WORK",
        startTime: {
          gte: clockIn.roundedTime,
          ...(clockOut ? { lt: clockOut.roundedTime } : {}),
        },
        segmentDate: { lt: clockInDayEnd },
      },
      select: { id: true, durationMinutes: true, segmentDate: true },
    });

    if (segs.length > 0) {
      // effectiveBucket: from leave type category, or pay code's own payBucket
      const effectiveBucket: PayBucket | null = leaveType
        ? categoryToPayBucket(leaveType.category)
        : (payCode?.payBucket ?? null);
      // A regular-type code (Regular Hours, Salary) leaves the overtime engine's
      // REG / OT / DT split alone: forcing it to REG would erase the overtime
      // the pair earned. Only a code of another kind (PTO, sick, unpaid...)
      // moves its hours into that bucket.
      const overrideBucket = effectiveBucket && effectiveBucket !== "REG" ? effectiveBucket : null;

      await db.workSegment.updateMany({
        where: { id: { in: segs.map((s) => s.id) } },
        data: {
          payCodeId: clockIn.payCodeId,
          ...(overrideBucket ? { payBucketOverride: overrideBucket } : {}),
        },
      });
    }

    if (!leaveType) continue;

    const newDuration = segs.reduce((s, seg) => s + seg.durationMinutes, 0);
    const existing = requestByPunch.get(clockIn.id) ?? null;

    if (existing) handledRequestIds.add(existing.id);

    if (!existing) {
      if (newDuration > 0) {
        const startDate = segs[0]!.segmentDate;
        const accrualYear = getYear(startDate);
        try {
          const req = await db.leaveRequest.create({
            data: {
              employeeId,
              leaveTypeId: leaveType.id,
              status: "POSTED",
              startDate,
              endDate: startDate,
              durationMinutes: newDuration,
              sourcePunchId: clockIn.id,
              submittedAt: new Date(),
              reviewedAt: new Date(),
              postedAt: new Date(),
            },
          });
          await debitBalance(employeeId, leaveType.id, req.id, newDuration * 60, accrualYear, clockIn.approvedById);
          handledRequestIds.add(req.id);
        } catch (err: unknown) {
          // P2002: a concurrent rebuild already created this leave request — skip.
          if ((err as { code?: string })?.code !== "P2002") throw err;
          const conflict = await db.leaveRequest.findUnique({ where: { sourcePunchId: clockIn.id } });
          if (conflict) handledRequestIds.add(conflict.id);
        }
      }
    } else {
      const accrualYear = getYear(existing.startDate);
      if (newDuration === 0) {
        if (existing.status === "POSTED") {
          await reverseDebit(employeeId, existing.leaveTypeId, existing.id, accrualYear, clockIn.approvedById);
        }
        await db.leaveRequest.update({
          where: { id: existing.id },
          data: { status: "CANCELLED", cancelledAt: new Date(), sourcePunchId: null },
        });
        handledRequestIds.delete(existing.id);
      } else if (leaveType.id !== existing.leaveTypeId) {
        // Pay code changed to a different leave type — reverse the old deduction,
        // cancel the old request (clear sourcePunchId so the new one can claim it),
        // then create a fresh request for the new leave type.
        if (existing.status === "POSTED") {
          await reverseDebit(employeeId, existing.leaveTypeId, existing.id, accrualYear, clockIn.approvedById);
        }
        await db.leaveRequest.update({
          where: { id: existing.id },
          data: { status: "CANCELLED", cancelledAt: new Date(), sourcePunchId: null },
        });
        // existing.id stays in handledRequestIds so the cleanup loop doesn't re-cancel it
        const startDate = segs[0]!.segmentDate;
        const newAccrualYear = getYear(startDate);
        const newReq = await db.leaveRequest.create({
          data: {
            employeeId,
            leaveTypeId: leaveType.id,
            status: "POSTED",
            startDate,
            endDate: startDate,
            durationMinutes: newDuration,
            sourcePunchId: clockIn.id,
            submittedAt: new Date(),
            reviewedAt: new Date(),
            postedAt: new Date(),
          },
        });
        await debitBalance(employeeId, leaveType.id, newReq.id, newDuration * 60, newAccrualYear, clockIn.approvedById);
        handledRequestIds.add(newReq.id);
      } else if (newDuration !== existing.durationMinutes) {
        if (existing.status === "POSTED") {
          await reverseDebit(employeeId, existing.leaveTypeId, existing.id, accrualYear, clockIn.approvedById);
        }
        await db.leaveRequest.update({
          where: { id: existing.id },
          data: { durationMinutes: newDuration },
        });
        await debitBalance(employeeId, existing.leaveTypeId, existing.id, newDuration * 60, accrualYear, clockIn.approvedById);
      }
    }
  }

  // Cancel any open requests that weren't handled — their source punch's pay code was
  // cleared or changed to a non-leave code since the last reconciliation.
  for (const req of stillOpen) {
    if (!handledRequestIds.has(req.id)) {
      const accrualYear = getYear(req.startDate);
      if (req.status === "POSTED") {
        await reverseDebit(employeeId, req.leaveTypeId, req.id, accrualYear, actorId);
      }
      await db.leaveRequest.update({
        where: { id: req.id },
        data: { status: "CANCELLED", cancelledAt: new Date() },
      });
    }
  }
}
