"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { db } from "@/lib/db";
import { companyDataProtection, leaveTypeTakesNoNote } from "@/lib/privacy/data-protection";
import { auth } from "@/lib/auth";
import { withRBAC } from "@/lib/rbac/guard";
import { userHasPermission } from "@/lib/rbac/check-permission";
import { validateLeaveTransition } from "@/lib/state-machines/leave-state";
import { assertActiveForChange, assertNotSenior, employeeScope, NotFoundError } from "@/lib/rbac/scope";
import { postLeaveUsage, reverseLeaveUsage } from "@/lib/engines/accrual-engine";
import { syncLeaveSegments } from "@/lib/engines/leave-segment-builder";
import { placeLeave, recalculateAfterLeave } from "@/lib/engines/leave-recalc";
import { writeAuditLog } from "@/lib/audit/logger";
import { getSubordinateIds } from "@/lib/get-subordinate-ids";
import { availabilityFor, leaveTypeAllowed } from "@/lib/pay-code-availability";
import {
  getLeaveRequestsCore,
  getLeaveTypesCore,
  getLeaveBalancesCore,
  createLeaveRequestCore,
  submitLeaveRequestCore,
  cancelLeaveRequestCore,
  validateBalanceForApproval,
} from "@/lib/services/leave.service";
import {
  leaveRequestIdSchema,
  reviewLeaveSchema,
  submitLeaveForEmployeeSchema,
  type RequestLeaveInput,
  type LeaveRequestIdInput,
  type ReviewLeaveInput,
  type SubmitLeaveForEmployeeInput,
} from "@/lib/validators/leave.schema";
import { ownCompany } from "@/lib/rbac/company";
import { alertLeaveDecided, alertLeaveSubmitted, alertLeaveWaitingOnHr } from "@/lib/push/leave-alerts";
import { withoutVisitors } from "@/lib/utils/client-badge";
import { assertLeaveRequestsOpen } from "@/lib/leave-requests-open";

// ─── Employee actions ─────────────────────────────────────────────────────────

/** List the current employee's leave requests (most recent first). */
export const getMyLeaveRequests = withRBAC(
  "LEAVE_REQUEST_OWN",
  async ({ employeeId }, _input: void) => {
    return getLeaveRequestsCore(employeeId);
  }
);

/** List the leave types the person's own policies give them (for the request form drop-down). */
export const getLeaveTypes = withRBAC(
  "LEAVE_REQUEST_OWN",
  async ({ tenantId, employeeId }, _input: void) => {
    const [types, available] = await Promise.all([getLeaveTypesCore(tenantId), availabilityFor(employeeId)]);
    return types.filter((t) => leaveTypeAllowed(available, t.id));
  }
);

/** Get the current employee's leave balances for the current year. */
export const getMyLeaveBalances = withRBAC(
  "LEAVE_REQUEST_OWN",
  async ({ employeeId }, _input: void) => {
    return getLeaveBalancesCore(employeeId);
  }
);

/** Create a leave request in DRAFT status, where the person's site takes requests. */
export const createLeaveRequest = withRBAC(
  "LEAVE_REQUEST_OWN",
  async ({ employeeId }, input: RequestLeaveInput) => {
    await assertLeaveRequestsOpen(employeeId);
    const request = await createLeaveRequestCore(employeeId, input);
    revalidatePath("/leave");
    return request;
  }
);

/** Submit a DRAFT leave request for approval. */
export const submitLeaveRequest = withRBAC(
  "LEAVE_REQUEST_OWN",
  async ({ employeeId, tenantId }, input: LeaveRequestIdInput) => {
    const { leaveRequestId } = leaveRequestIdSchema.parse(input);
    await assertLeaveRequestsOpen(employeeId);
    const updated = await submitLeaveRequestCore(employeeId, tenantId, leaveRequestId);
    // After the response: a phone notification never slows or fails the submit.
    after(() => alertLeaveSubmitted(leaveRequestId));
    revalidatePath("/leave");
    return updated;
  }
);

/** Cancel a leave request (employee self-cancel: PENDING only — approved requests require supervisor action). */
export const cancelLeaveRequest = withRBAC(
  "LEAVE_REQUEST_OWN",
  async ({ employeeId, tenantId }, input: LeaveRequestIdInput) => {
    const { leaveRequestId } = leaveRequestIdSchema.parse(input);

    const request = await db.leaveRequest.findUniqueOrThrow({
      where: { id: leaveRequestId },
      select: { status: true },
    });

    if (!["DRAFT", "PENDING"].includes(request.status)) {
      throw new Error("Only pending leave requests can be cancelled. Contact your supervisor to cancel an approved request.");
    }

    const updated = await cancelLeaveRequestCore(employeeId, tenantId, leaveRequestId);
    revalidatePath("/leave");
    revalidatePath("/payroll/timecards");
    revalidatePath("/time/timesheet");
    return updated;
  }
);

// ─── Supervisor: submit leave on behalf of an employee ───────────────────────

/** Fetch active employees available for leave submission based on the actor's scope. */
export const getTeamMembersForLeave = withRBAC(
  "LEAVE_REQUEST_TEAM",
  async ({ employeeId: actorId, tenantId }, _input: void) => {
    const session = await auth();
    const canSubmitForAny = session?.user
      ? await userHasPermission(session.user, "LEAVE_REQUEST_ANY")
      : false;

    let idFilter: { id?: { in: string[] } } = {};
    if (!canSubmitForAny) {
      const subordinateIds = await getSubordinateIds(actorId, tenantId);
      if (subordinateIds.length === 0) return { employees: [], leaveTypes: [] };
      idFilter = { id: { in: subordinateIds } };
    }

    const employees = await db.employee.findMany({
      where: withoutVisitors({ isActive: true, tenantId: ownCompany(tenantId), ...idFilter }),
      select: {
        id: true,
        wmsId: true,
        user: { select: { name: true } },
        shift: {
          select: {
            startTime: true,
            endTime: true,
            workDays: true,
            mealConfig: true,
          },
        },
      },
      orderBy: { user: { name: "asc" } },
    });

    const [types, protection] = await Promise.all([
      db.leaveType.findMany({
        where: { isActive: true, tenantId: ownCompany(tenantId) },
        select: { id: true, name: true, category: true },
        orderBy: { name: "asc" },
      }),
      companyDataProtection(tenantId),
    ]);
    const leaveTypes = types.map((t) => ({ id: t.id, name: t.name, noNote: leaveTypeTakesNoNote(protection, t.category) }));

    // Not yourself: your own leave goes through My Leave and your supervisor.
    return { employees: employees.filter((e) => e.id !== actorId), leaveTypes };
  }
);

/**
 * The leave types this person may take, as their leave policies allow, for
 * the "Submit leave for an employee" window to offer. It listed every type,
 * and the server then refused the ones not on the person's policies.
 */
export const getLeaveTypesForEmployee = withRBAC(
  "LEAVE_REQUEST_TEAM",
  async ({ employeeId: actorId, tenantId }, input: { targetEmployeeId: string }) => {
    const target = await db.employee.findFirst({
      where: { id: input.targetEmployeeId, tenantId: ownCompany(tenantId) },
      select: { id: true },
    });
    if (!target) throw new Error("NOT_FOUND");
    const session = await auth();
    const canSubmitForAny = session?.user ? await userHasPermission(session.user, "LEAVE_REQUEST_ANY") : false;
    if (!canSubmitForAny && !(await getSubordinateIds(actorId, tenantId)).includes(target.id)) throw new Error("NOT_FOUND");
    const [a, types] = await Promise.all([
      availabilityFor(target.id),
      db.leaveType.findMany({ where: { isActive: true, tenantId: ownCompany(tenantId) }, select: { id: true } }),
    ]);
    return types.filter((t) => leaveTypeAllowed(a, t.id)).map((t) => t.id);
  }
);

/** Create and submit a leave request on behalf of a team member. */
export const createLeaveRequestForEmployee = withRBAC(
  "LEAVE_REQUEST_TEAM",
  async (ctx, input: SubmitLeaveForEmployeeInput) => {
    const { employeeId: actorId, tenantId } = ctx;
    const { targetEmployeeId, leaveTypeId, selectedDays, note } =
      submitLeaveForEmployeeSchema.parse(input);

    // Verify target belongs to same tenant
    const target = await db.employee.findUniqueOrThrow({
      where: { id: targetEmployeeId },
      select: { supervisorId: true, tenantId: true },
    });
    if (target.tenantId !== tenantId) throw new Error("NOT_FOUND");
    // Your own leave goes through My Leave, so your supervisor sees it first.
    if (targetEmployeeId === actorId) throw new Error("Request your own leave from My Leave.");

    // For team scope: must be in the subordinate tree. For any scope: bypass.
    const session = await auth();
    const canSubmitForAny = session?.user
      ? await userHasPermission(session.user, "LEAVE_REQUEST_ANY")
      : false;
    if (!canSubmitForAny) {
      const subordinateIds = await getSubordinateIds(actorId, tenantId);
      if (!subordinateIds.includes(targetEmployeeId)) {
        throw new Error("You can only submit leave for your direct or indirect reports.");
      }
    }
    await assertNotSenior(ctx, targetEmployeeId, "LEAVE_REQUEST_ANY");

    // Create DRAFT → submit → supervisor-approve (moves to PENDING_HR)
    const request = await createLeaveRequestCore(targetEmployeeId, { leaveTypeId, selectedDays, note });
    await submitLeaveRequestCore(targetEmployeeId, tenantId ?? "", request.id);
    await db.leaveRequest.update({
      where: { id: request.id },
      data: { status: "PENDING_HR", reviewedAt: new Date(), reviewedById: actorId },
    });

    await writeAuditLog({
      tenantId,
      actorId,
      entityType: "LEAVE_REQUEST",
      entityId: request.id,
      action: "CREATED",
      changes: { note: `Submitted on behalf of employee by supervisor` },
    });
    after(() => alertLeaveWaitingOnHr(request.id, actorId));

    revalidatePath("/supervisor/leave");
    revalidatePath("/approvals");
    revalidatePath("/leave");
    return { success: true as const };
  }
);

// ─── Supervisor / HR actions ──────────────────────────────────────────────────

/** An inactive employee's timecards take no leave: approving, posting or reversing it would change them. */
async function assertLeaveOwnerActive(employeeId: string) {
  const owner = await db.employee.findUnique({ where: { id: employeeId }, select: { isActive: true } });
  assertActiveForChange(owner?.isActive ?? false);
}

/** Supervisor approves a PENDING leave request — moves it to PENDING_HR for HR review. */
/**
 * A leave request the caller may review: inside their company, for payroll
 * and HR anyone in it, for a supervisor their own team, and never their own.
 */
async function reviewableRequest(
  ctx: { employeeId: string; tenantId: string | null; role: string },
  leaveRequestId: string,
) {
  const request = await db.leaveRequest.findFirst({
    where: { id: leaveRequestId, employee: await employeeScope(ctx, "LEAVE_APPROVE_ANY") },
  });
  if (!request) throw new NotFoundError("This leave request isn't available to you. It may have been removed, or be outside the sites you can see. Reload the page and try again.");
  if (request.employeeId === ctx.employeeId) throw new Error("You can't review your own leave request");
  await assertNotSenior(ctx, request.employeeId, "LEAVE_APPROVE_ANY");
  return request;
}

export const approveLeaveRequest = withRBAC(
  "LEAVE_APPROVE_TEAM",
  async (ctx, input: ReviewLeaveInput) => {
    const { employeeId: reviewerId, tenantId } = ctx;
    const { leaveRequestId, reviewNote } = reviewLeaveSchema.parse(input);

    const request = await reviewableRequest(ctx, leaveRequestId);
    // Leave on the timecards of someone who has left is refused before anything
    // changes, so a request is never approved without its hours.
    await assertLeaveOwnerActive(request.employeeId);
    // The supervisor's step only: Pending to waiting for HR. The final
    // approval is HR's, through hrApproveLeaveRequest, which also checks the
    // balance. Calling this twice used to skip HR altogether.
    if (request.status === "PENDING_HR") throw new Error("A supervisor already approved this request; it's waiting for HR. Reload the page to see where it stands.");

    const transition = validateLeaveTransition(request.status, "APPROVE");
    if (!transition.valid) throw new Error(transition.error);

    const updated = await db.leaveRequest.update({
      where: { id: leaveRequestId },
      data: {
        status: transition.newStatus,
        reviewedAt: new Date(),
        reviewedById: reviewerId,
        reviewNote,
      },
    });

    await writeAuditLog({
      tenantId,
      actorId: reviewerId,
      entityType: "LEAVE_REQUEST",
      entityId: leaveRequestId,
      action: "APPROVED",
      changes: { before: request.status, after: transition.newStatus },
    });
    after(() => alertLeaveWaitingOnHr(leaveRequestId, reviewerId));

    revalidatePath("/supervisor/leave");
    revalidatePath("/approvals");
    revalidatePath("/leave");
    return updated;
  }
);

/** HR/Payroll approves a PENDING_HR leave request — finalises approval, debits balance, creates segments. */
export const hrApproveLeaveRequest = withRBAC(
  "LEAVE_APPROVE_ANY",
  async (ctx, input: ReviewLeaveInput) => {
    const { leaveRequestId, reviewNote } = reviewLeaveSchema.parse(input);
    const { employeeId: reviewerId, tenantId } = ctx;

    const request = await reviewableRequest(ctx, leaveRequestId);
    // Leave on the timecards of someone who has left is refused before anything
    // changes, so a request is never approved without its hours.
    await assertLeaveOwnerActive(request.employeeId);

    const transition = validateLeaveTransition(request.status, "APPROVE");
    if (!transition.valid) throw new Error(transition.error);

    // The balance is checked before anything changes. It used to be checked
    // after the request was saved as approved, so a refusal left it approved
    // with nothing off the balance and nothing on the timecard.
    await validateBalanceForApproval(leaveRequestId);

    // Approved, debited and on the timecard together, or none of them.
    let placed: string[] = [];
    await db.$transaction(
      async (tx) => {
        const { count } = await tx.leaveRequest.updateMany({
          where: { id: leaveRequestId, status: request.status },
          data: {
            status: transition.newStatus,
            reviewedAt: new Date(),
            reviewedById: reviewerId,
            reviewNote,
          },
        });
        // Somebody else acted on it in the meantime.
        if (count === 0) throw new Error("This request was changed by someone else just now. Reload the page to see where it stands.");
        await postLeaveUsage(leaveRequestId, tx);
        placed = await syncLeaveSegments(leaveRequestId, tx);
      },
      { timeout: 30_000 },
    );
    // The day's other hours around the leave (a salaried day's 8 h less it).
    await recalculateAfterLeave(placed);

    await writeAuditLog({
      tenantId,
      actorId: reviewerId,
      entityType: "LEAVE_REQUEST",
      entityId: leaveRequestId,
      action: "APPROVED",
      changes: { before: request.status, after: transition.newStatus },
    });
    after(() => alertLeaveDecided(leaveRequestId));

    revalidatePath("/supervisor/leave");
    revalidatePath("/approvals");
    revalidatePath("/leave");
    revalidatePath("/payroll/timecards");
    revalidatePath("/time/timesheet");
    return { success: true as const };
  }
);

/** Reject a PENDING or APPROVED leave request. */
export const rejectLeaveRequest = withRBAC(
  "LEAVE_APPROVE_TEAM",
  async (ctx, input: ReviewLeaveInput) => {
    const { leaveRequestId, reviewNote } = reviewLeaveSchema.parse(input);
    const { employeeId: reviewerId, tenantId } = ctx;

    const request = await reviewableRequest(ctx, leaveRequestId);

    const transition = validateLeaveTransition(request.status, "REJECT");
    if (!transition.valid) throw new Error(transition.error);

    // Only from the status it was read in, and an approved request gets its
    // hours back in the same step. Two reviewers on one queue: one approved,
    // the other's Reject then left it Rejected with its hours still taken off.
    const updated = await db.$transaction(async (tx) => {
      const { count } = await tx.leaveRequest.updateMany({
        where: { id: leaveRequestId, status: request.status },
        data: {
          status: transition.newStatus,
          reviewedAt: new Date(),
          reviewedById: reviewerId,
          reviewNote,
        },
      });
      if (count === 0) throw new Error("This request was changed by someone else just now. Reload the page to see where it stands.");
      if (request.status === "APPROVED") await reverseLeaveUsage(leaveRequestId, tx);
      return tx.leaveRequest.findUniqueOrThrow({ where: { id: leaveRequestId } });
    });

    await writeAuditLog({
      tenantId,
      actorId: reviewerId,
      entityType: "LEAVE_REQUEST",
      entityId: leaveRequestId,
      action: "REJECTED",
      changes: { before: request.status, after: transition.newStatus },
    });

    await placeLeave(leaveRequestId);
    after(() => alertLeaveDecided(leaveRequestId));

    revalidatePath("/supervisor/leave");
    revalidatePath("/approvals");
    revalidatePath("/leave");
    revalidatePath("/payroll/timecards");
    revalidatePath("/time/timesheet");
    return updated;
  }
);

/** Reverse an APPROVED leave request back to PENDING, undoing the balance debit. */
export const reverseLeaveApproval = withRBAC(
  "LEAVE_APPROVE_TEAM",
  async (ctx, input: LeaveRequestIdInput) => {
    const { leaveRequestId } = leaveRequestIdSchema.parse(input);
    const { employeeId: reviewerId, tenantId } = ctx;

    const request = await reviewableRequest(ctx, leaveRequestId);
    // Leave on the timecards of someone who has left is refused before anything
    // changes, so a request is never approved without its hours.
    await assertLeaveOwnerActive(request.employeeId);

    const transition = validateLeaveTransition(request.status, "REVERT");
    if (!transition.valid) throw new Error(transition.error);

    // Undo the balance debit that was posted on approval
    await reverseLeaveUsage(leaveRequestId);

    await db.leaveRequest.update({
      where: { id: leaveRequestId },
      data: {
        status: transition.newStatus,
        reviewedAt: null,
        reviewedById: null,
        reviewNote: null,
      },
    });

    await writeAuditLog({
      tenantId,
      actorId: reviewerId,
      entityType: "LEAVE_REQUEST",
      entityId: leaveRequestId,
      action: "UPDATED",
      changes: { before: request.status, after: transition.newStatus, note: "Approval reversed to pending" },
    });

    // Remove leave segments — they should not exist while the request is pending
    await placeLeave(leaveRequestId);

    revalidatePath("/supervisor/leave");
    revalidatePath("/approvals");
    revalidatePath("/leave");
    revalidatePath("/payroll/timecards");
    revalidatePath("/time/timesheet");
    return { success: true as const };
  }
);

/**
 * Post an APPROVED leave request — debit the balance.
 * Typically called by Payroll when processing a period.
 */
export const postLeaveRequest = withRBAC(
  "LEAVE_APPROVE_ANY",
  async (ctx, input: LeaveRequestIdInput) => {
    const { leaveRequestId } = leaveRequestIdSchema.parse(input);
    const { employeeId: actorId, tenantId } = ctx;

    const request = await reviewableRequest(ctx, leaveRequestId);
    // Leave on the timecards of someone who has left is refused before anything
    // changes, so a request is never approved without its hours.
    await assertLeaveOwnerActive(request.employeeId);

    const transition = validateLeaveTransition(request.status, "POST");
    if (!transition.valid) throw new Error(transition.error);

    // Posted and debited together: a request already debited at approval is not debited again.
    await db.$transaction(async (tx) => {
      await tx.leaveRequest.update({
        where: { id: leaveRequestId },
        data: { status: transition.newStatus, postedAt: new Date() },
      });
      await postLeaveUsage(leaveRequestId, tx);
    });

    await writeAuditLog({
      tenantId,
      actorId,
      entityType: "LEAVE_REQUEST",
      entityId: leaveRequestId,
      action: "POSTED",
      changes: { before: request.status, after: transition.newStatus },
    });

    revalidatePath("/supervisor/leave");
    revalidatePath("/approvals");
    revalidatePath("/leave");
    revalidatePath("/payroll/timecards");
    return { leaveRequestId };
  }
);
