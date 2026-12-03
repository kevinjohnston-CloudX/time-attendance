import { parseISO, getYear, differenceInMonths } from "date-fns";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { companyDataProtection, leaveTypeTakesNoNote, noteKeptOut } from "@/lib/privacy/data-protection";
import { shiftMeal } from "@/lib/shift-meal";
import { validateLeaveTransition } from "@/lib/state-machines/leave-state";
import { placeLeave } from "@/lib/engines/leave-recalc";
import { pendingCarrySeconds, reverseLeaveUsage } from "@/lib/engines/accrual-engine";
import { hoursToSeconds, secondsToHours } from "@/lib/leave-time";
import { writeAuditLog } from "@/lib/audit/logger";
import { assertLeaveTypeAllowed } from "@/lib/pay-code-availability";
import { requestLeaveSchema, type DaySelectionInput } from "@/lib/validators/leave.schema";
import { ownCompany } from "@/lib/rbac/company";

// ─── Queries ────────────────────────────────────────────────────────────────

export async function getLeaveRequestsCore(employeeId: string) {
  return db.leaveRequest.findMany({
    where: { employeeId },
    include: { leaveType: true },
    orderBy: { startDate: "desc" },
  });
}

export async function getLeaveTypesCore(tenantId: string | null) {
  const [types, protection] = await Promise.all([
    db.leaveType.findMany({
      where: { isActive: true, tenantId: ownCompany(tenantId) },
      orderBy: { name: "asc" },
    }),
    companyDataProtection(tenantId),
  ]);
  // noNote: the request form shows no note box for this type (sick leave in
  // a company keeping medical details out). False for every other company.
  return types.map((t) => ({ ...t, noNote: leaveTypeTakesNoNote(protection, t.category) }));
}

/**
 * A person's own balances this year. Leave that keeps no balance (Comp Time,
 * a pay code only) is left out, as HR's Accruals list tucks it away (ticket
 * 82791): a row of it would show a number nobody keeps.
 */
export async function getLeaveBalancesCore(employeeId: string) {
  const year = getYear(new Date());
  return db.leaveBalance.findMany({
    where: { employeeId, accrualYear: year, leaveType: { accrualTracked: true } },
    include: { leaveType: true },
  });
}

// ─── Mutations ──────────────────────────────────────────────────────────────

export async function createLeaveRequestCore(
  employeeId: string,
  input: {
    leaveTypeId: string;
    selectedDays: DaySelectionInput[];
    note?: string;
  },
) {
  const { leaveTypeId, selectedDays, note: typedNote } = requestLeaveSchema.parse(input);
  // A company keeping medical details out stores no note on sick leave, from
  // every way a request comes in (the form, the phone app, the API).
  const note = (await noteKeptOut(employeeId, leaveTypeId)) ? undefined : typedNote;
  // Only leave the person's policies give them (CA Sick for an NJ employee
  // was refused nowhere), from every way a request comes in.
  await assertLeaveTypeAllowed(employeeId, leaveTypeId);

  const employee = await db.employee.findUniqueOrThrow({
    where: { id: employeeId },
    select: {
      shift: { select: { startTime: true, endTime: true, mealConfig: true } },
      siteId: true,
      payCategory: {
        select: {
          ptoPolicies: {
            include: {
              ptoPolicy: {
                select: {
                  maxDailyHours: true,
                  rules: { where: { leaveTypeId }, select: { id: true } },
                },
              },
            },
          },
        },
      },
    },
  });

  const shiftStartMins    = employee.shift ? timeToMins(employee.shift.startTime) : 9 * 60;
  const shiftEndMins      = employee.shift ? timeToMins(employee.shift.endTime)   : 17 * 60;
  // A full day is the shift less its meal, punched or taken off automatically.
  const meal              = shiftMeal(employee.shift?.mealConfig);
  const mealBreakMins     = meal.minutes;
  const mealBreakAfter    = meal.afterMinutes;
  const mealBreakStart    = shiftStartMins + mealBreakAfter;
  const mealBreakEnd      = mealBreakStart + mealBreakMins;

  // Resolve max daily minutes from policy (pay category → site)
  let maxDailyMinutes: number | null = null;
  for (const link of employee.payCategory?.ptoPolicies ?? []) {
    if (link.ptoPolicy.rules.length && link.ptoPolicy.maxDailyHours != null) {
      maxDailyMinutes = Math.round(link.ptoPolicy.maxDailyHours * 60);
      break;
    }
  }
  if (maxDailyMinutes === null && employee.siteId) {
    const sitePolicy = await db.sitePtoPolicy.findFirst({
      where: { siteId: employee.siteId, leaveTypeId },
      select: { ptoPolicy: { select: { maxDailyHours: true } } },
    });
    if (sitePolicy?.ptoPolicy.maxDailyHours != null) {
      maxDailyMinutes = Math.round(sitePolicy.ptoPolicy.maxDailyHours * 60);
    }
  }

  const sorted = [...selectedDays].sort((a, b) => a.date.localeCompare(b.date));

  let durationMinutes = 0;
  for (const day of sorted) {
    let dayMins: number;
    if (day.type === "FULL") {
      dayMins = (shiftEndMins - shiftStartMins) - mealBreakMins;
    } else {
      dayMins = day.minutes;
    }
    if (maxDailyMinutes !== null && dayMins > maxDailyMinutes) {
      const maxH = Math.floor(maxDailyMinutes / 60);
      const maxM = maxDailyMinutes % 60;
      throw new Error(
        `${day.date}: requested ${Math.round(dayMins / 60 * 10) / 10}h exceeds the ${maxH}h${maxM ? ` ${maxM}m` : ""} daily maximum for this leave type.`
      );
    }
    durationMinutes += dayMins;
  }

  return db.leaveRequest.create({
    data: {
      employeeId,
      leaveTypeId,
      startDate: parseISO(sorted[0].date),
      endDate:   parseISO(sorted[sorted.length - 1].date),
      durationMinutes,
      selectedDays: selectedDays as unknown as Prisma.InputJsonValue,
      note,
      status: "DRAFT",
    },
  });
}

function timeToMins(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

// ─── Balance validation ──────────────────────────────────────────────────────

type PolicyForValidation = {
  allowNegativeBalance: boolean;
  maxNegativeHours:     number | null;
  serviceMonthBasis:    string;
  rules: { minTenureMonths: number; maxTenureMonths: number | null; maxAnnualHours: number | null }[];
};

export async function validateBalanceForApproval(leaveRequestId: string): Promise<void> {
  const request = await db.leaveRequest.findUniqueOrThrow({
    where: { id: leaveRequestId },
    select: { employeeId: true, leaveTypeId: true, durationSeconds: true, startDate: true, leaveType: { select: { accrualTracked: true } } },
  });
  // Leave that keeps no balance (Bereavement) has none to run short of. It
  // used to be read as 0 hours available, and refused.
  if (!request.leaveType.accrualTracked) return;

  const { employeeId, leaveTypeId, durationSeconds, startDate } = request;
  const accrualYear = getYear(startDate);

  const balance = await db.leaveBalance.findUnique({
    where: { employeeId_leaveTypeId_accrualYear: { employeeId, leaveTypeId, accrualYear } },
    select: { balanceSeconds: true, usedSeconds: true },
  });

  // Leave dated in a year not opened yet is checked against what the person
  // will open it with (their carry over), not an empty year: approving
  // January leave in November used to be refused, or drove next year negative.
  const ahead = accrualYear > new Date().getUTCFullYear()
    ? await pendingCarrySeconds(employeeId, leaveTypeId, accrualYear)
    : 0;
  // In seconds, as leave is kept (lib/leave-time): a 0.56 hour balance does
  // not cover a 34 minute request, which whole minutes made it look to.
  const current   = (balance?.balanceSeconds ?? 0) + ahead;
  const used      = balance?.usedSeconds    ?? 0;
  const projected = current - durationSeconds;

  const { employee, policy } = await leavePolicyFor(employeeId, leaveTypeId);

  const fmt = (seconds: number) => `${secondsToHours(Math.abs(seconds))}h`;

  // ── Annual usage cap check ──────────────────────────────────────────────────
  if (policy) {
    const basisDate =
      policy.serviceMonthBasis === "ADJUSTED_HIRE_DATE" ? (employee.adjustedHireDate ?? employee.hireDate) :
      policy.serviceMonthBasis === "TITLE_CHANGE_DATE"  ? (employee.titleChangeDate  ?? employee.hireDate) :
      policy.serviceMonthBasis === "ORIENTATION_DATE"   ? (employee.orientationDate  ?? employee.hireDate) :
      policy.serviceMonthBasis === "USER_DATE_2"        ? (employee.userDate2        ?? employee.hireDate) :
      employee.hireDate;

    if (basisDate) {
      const tenureMonths = differenceInMonths(startDate, basisDate);
      const sortedRules  = [...policy.rules].sort((a, b) => a.minTenureMonths - b.minTenureMonths);
      const tier = sortedRules.findLast(
        (r) => r.minTenureMonths <= tenureMonths &&
               (r.maxTenureMonths === null || tenureMonths < r.maxTenureMonths)
      );

      if (tier?.maxAnnualHours != null) {
        const cap           = hoursToSeconds(tier.maxAnnualHours);
        const projectedUsed = used + durationSeconds;
        if (projectedUsed > cap) {
          throw new Error(
            `Annual usage limit: approving this request would bring total usage to ${fmt(projectedUsed)} this year, exceeding the ${tier.maxAnnualHours}h annual maximum for this leave type.`
          );
        }
      }
    }
  }

  // ── Borrow / negative balance check ────────────────────────────────────────
  const short = borrowShortfall(policy, current, durationSeconds);
  if (short === "NO_BORROWING") {
    throw new Error(
      `Insufficient balance: employee has ${fmt(current)} available but this request requires ${fmt(durationSeconds)}. Borrowing against future accruals is not enabled for this leave type.`
    );
  }
  if (short) {
    throw new Error(
      `Insufficient balance: approving this request would leave the employee ${fmt(-projected)} in deficit, exceeding the ${short.limitHours}h borrow limit.`
    );
  }
}

/**
 * Whether taking `seconds` from a balance of `current` goes further below zero
 * than the person's leave policy lets it: null when it is covered, or within
 * what the policy lets a balance borrow; NO_BORROWING when the policy (or no
 * policy) lets it borrow nothing; otherwise the policy's limit in hours.
 */
function borrowShortfall(
  policy: Pick<PolicyForValidation, "allowNegativeBalance" | "maxNegativeHours"> | null,
  current: number,
  seconds: number,
): null | "NO_BORROWING" | { limitHours: number } {
  const projected = current - seconds;
  if (projected >= 0) return null;
  if (!(policy?.allowNegativeBalance ?? false)) return "NO_BORROWING";
  const limitHours = policy?.maxNegativeHours ?? null;
  if (limitHours !== null && projected < -hoursToSeconds(limitHours)) return { limitHours };
  return null;
}

/** The leave policy that applies to a person for one leave type: their pay category's, then their site's. */
async function leavePolicyFor(employeeId: string, leaveTypeId: string) {
  const employee = await db.employee.findUniqueOrThrow({
    where: { id: employeeId },
    select: {
      siteId:           true,
      hireDate:         true,
      adjustedHireDate: true,
      titleChangeDate:  true,
      orientationDate:  true,
      userDate2:        true,
      payCategory: {
        select: {
          ptoPolicies: {
            include: {
              ptoPolicy: {
                select: {
                  allowNegativeBalance: true,
                  maxNegativeHours:     true,
                  serviceMonthBasis:    true,
                  rules: {
                    where:  { leaveTypeId },
                    select: { minTenureMonths: true, maxTenureMonths: true, maxAnnualHours: true },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  // Resolve the applicable policy (pay category → site)
  let policy: PolicyForValidation | null = null;

  for (const link of employee.payCategory?.ptoPolicies ?? []) {
    if (link.ptoPolicy.rules.length) {
      policy = link.ptoPolicy;
      break;
    }
  }
  if (!policy && employee.siteId) {
    const siteRow = await db.sitePtoPolicy.findFirst({
      where: { siteId: employee.siteId, leaveTypeId },
      select: {
        ptoPolicy: {
          select: {
            allowNegativeBalance: true,
            maxNegativeHours:     true,
            serviceMonthBasis:    true,
            rules: {
              where:  { leaveTypeId },
              select: { minTenureMonths: true, maxTenureMonths: true, maxAnnualHours: true },
            },
          },
        },
      },
    });
    if (siteRow) policy = siteRow.ptoPolicy;
  }
  return { employee, policy };
}

/** "8 hours", "1 hour", "0.5 hours". */
function hoursText(seconds: number): string {
  const h = secondsToHours(seconds);
  return `${h} ${h === 1 ? "hour" : "hours"}`;
}

/**
 * Sick leave entered straight onto a timecard is held to the balance, as a
 * request is when HR approves it (ticket 82791). Add time with a leave code
 * and the timecard's leave entry save leave already approved, so they never
 * met that check: 8 hours of Sick Leave went on for someone in California
 * with none left, under a policy that lets sick leave borrow nothing. Follows
 * the person's leave policy the same way approval does.
 *
 * <p>Sick leave only for now. Most PTO policies let a balance go below zero
 * up to a limit, and whether the timecard should follow that limit or stop at
 * zero is payroll's to decide.
 *
 * <p>Read through `tx`, so a day split across balances sees what the pieces
 * before it took.
 */
export async function assertTimecardLeaveCovered(
  tx: Prisma.TransactionClient,
  o: { employeeId: string; leaveTypeId: string; date: Date; seconds: number },
): Promise<void> {
  const type = await tx.leaveType.findUnique({
    where: { id: o.leaveTypeId },
    select: { name: true, category: true, accrualTracked: true },
  });
  if (!type || type.category !== "SICK" || !type.accrualTracked) return;

  // The year it comes off (postLeaveUsage), and a year not opened yet with
  // what it will open with, as at approval.
  const accrualYear = getYear(o.date);
  const balance = await tx.leaveBalance.findUnique({
    where: { employeeId_leaveTypeId_accrualYear: { employeeId: o.employeeId, leaveTypeId: o.leaveTypeId, accrualYear } },
    select: { balanceSeconds: true },
  });
  const ahead = accrualYear > new Date().getUTCFullYear()
    ? await pendingCarrySeconds(o.employeeId, o.leaveTypeId, accrualYear)
    : 0;
  const available = (balance?.balanceSeconds ?? 0) + ahead;

  const { policy } = await leavePolicyFor(o.employeeId, o.leaveTypeId);
  const short = borrowShortfall(policy, available, o.seconds);
  if (!short) return;

  const entry = hoursText(o.seconds);
  if (short === "NO_BORROWING") {
    throw new Error(
      available > 0
        ? `Not enough ${type.name}. This person has ${hoursText(available)} available, so ${entry} can't be added. Nothing was saved.`
        : `Not enough ${type.name}. This person has no ${type.name} hours available, so ${entry} can't be added. Nothing was saved.`,
    );
  }
  throw new Error(
    `Not enough ${type.name}. This person's leave policy lets the balance go no more than ${hoursText(hoursToSeconds(short.limitHours))} below zero, so ${entry} can't be added. Nothing was saved.`,
  );
}

export async function submitLeaveRequestCore(
  employeeId: string,
  tenantId: string | null,
  leaveRequestId: string,
) {
  const request = await db.leaveRequest.findUniqueOrThrow({
    where: { id: leaveRequestId },
  });

  if (request.employeeId !== employeeId)
    throw new Error("You can only submit your own leave requests.");

  const transition = validateLeaveTransition(request.status, "SUBMIT");
  if (!transition.valid) throw new Error(transition.error);

  const updated = await db.leaveRequest.update({
    where: { id: leaveRequestId },
    data: { status: transition.newStatus, submittedAt: new Date() },
  });

  await writeAuditLog({
    tenantId,
    actorId: employeeId,
    entityType: "LEAVE_REQUEST",
    entityId: leaveRequestId,
    action: "SUBMITTED",
    changes: { before: request.status, after: transition.newStatus },
  });

  return updated;
}

export async function cancelLeaveRequestCore(
  employeeId: string,
  tenantId: string | null,
  leaveRequestId: string,
) {
  const request = await db.leaveRequest.findUniqueOrThrow({
    where: { id: leaveRequestId },
  });

  if (request.employeeId !== employeeId)
    throw new Error("You can only cancel your own leave requests.");

  const transition = validateLeaveTransition(request.status, "CANCEL");
  if (!transition.valid) throw new Error(transition.error);

  const updated = await db.leaveRequest.update({
    where: { id: leaveRequestId },
    data: { status: transition.newStatus, cancelledAt: new Date() },
  });

  await writeAuditLog({
    tenantId,
    actorId: employeeId,
    entityType: "LEAVE_REQUEST",
    entityId: leaveRequestId,
    action: "CANCELLED",
    changes: { before: request.status, after: transition.newStatus },
  });

  // If the request was already approved (and thus debited), reverse the balance debit
  if (request.status === "APPROVED") {
    await reverseLeaveUsage(leaveRequestId);
  }

  await placeLeave(leaveRequestId);

  return updated;
}
