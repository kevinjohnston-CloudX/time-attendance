import { computeRoundedTime } from "@/lib/utils/date";
import { writeAuditLog } from "@/lib/audit/logger";
import type { Punch, RuleSet } from "@prisma/client";
import type { TxClient } from "@/types/prisma";
import { personTimeZone } from "@/lib/utils/person-time-zone";
import { assertNoNewLunchOutsideShift } from "@/lib/utils/lunch-order";

interface CorrectionInput {
  originalPunchId: string;
  newPunchTime: Date;
  reason?: string;
  supervisorId: string;
}

interface CorrectionResult {
  correction: Punch;
  timesheetId: string;
  ruleSet: RuleSet;
}

/**
 * Core punch correction logic (must be called within a transaction):
 * 1. Validates the original has not been corrected
 * 2. Applies rounding per the employee's rule set
 * 3. Creates a correction punch linked to the original
 * 4. Marks the original as superseded
 * 5. Writes an audit log entry
 */
export async function createCorrectionPunch(
  tx: TxClient,
  input: CorrectionInput
): Promise<CorrectionResult> {
  const { originalPunchId, newPunchTime, reason, supervisorId } = input;

  const original = await tx.punch.findUniqueOrThrow({
    where: { id: originalPunchId },
    include: {
      employee: {
        include: {
          ruleSet: true,
          shift: { select: { startTime: true, endTime: true, workDays: true } },
          site: { select: { timezone: true } },
        },
      },
    },
  });

  if (original.correctedById) {
    throw new Error("Punch has already been corrected.");
  }
  // A timesheet payroll has approved or locked is closed to corrections,
  // the same rule the payroll timecard edits follow.
  if (original.timesheetId) {
    const sheet = await tx.timesheet.findUniqueOrThrow({ where: { id: original.timesheetId }, select: { status: true } });
    if (sheet.status === "LOCKED" || sheet.status === "PAYROLL_APPROVED") {
      throw new Error("This timecard is locked or approved by payroll, so it can't be changed. Unlock it first, then make the correction.");
    }
  }

  // Hours entered with Add time stay entered hours, at the exact time typed:
  // they carry hours, not a time worked to round.
  const roundedTime = original.hoursOnly ? newPunchTime : computeRoundedTime(
    newPunchTime,
    original.punchType,
    original.employee.ruleSet,
    original.employee.shift,
    personTimeZone(original.employee, "UTC"),
  );

  // A clock out moved before that day's lunch, or a lunch moved after the
  // clock out, is refused (ticket 84115).
  if (original.timesheetId) {
    const current = await tx.punch.findMany({
      where: { timesheetId: original.timesheetId, isApproved: true, correctedById: null },
      select: { id: true, punchType: true, roundedTime: true, stateBefore: true },
    });
    assertNoNewLunchOutsideShift(current, [
      ...current.filter((p) => p.id !== original.id),
      { punchType: original.punchType, roundedTime, stateBefore: original.stateBefore },
    ]);
  }

  const correction = await tx.punch.create({
    data: {
      employeeId: original.employeeId,
      timesheetId: original.timesheetId!,
      punchType: original.punchType,
      punchTime: newPunchTime,
      roundedTime,
      source: "MANUAL",
      stateBefore: original.stateBefore,
      stateAfter: original.stateAfter,
      isApproved: true,
      approvedById: supervisorId,
      approvedAt: new Date(),
      note: reason ?? null,
      correctsId: original.id,
      payCodeId: original.payCodeId ?? null,
      hoursOnly: original.hoursOnly,
    },
  });

  await tx.punch.update({
    where: { id: original.id },
    data: { correctedById: correction.id },
  });

  await writeAuditLog({
    actorId: supervisorId,
    action: "PUNCH_CORRECTED",
    entityType: "PUNCH",
    entityId: correction.id,
    changes: {
      before: { punchTime: original.punchTime },
      after: { punchTime: newPunchTime, ...(reason && { reason }) },
    },
  });

  return {
    correction,
    timesheetId: original.timesheetId!,
    ruleSet: original.employee.ruleSet,
  };
}
