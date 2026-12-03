import { db } from "@/lib/db";

/**
 * Whether people may request their own leave, by their site (12/02).
 *
 * <p>Request leave is new to most buildings: only Georgia asked for time off
 * this way in NovaTime, and the rest need training first. Until HR switches
 * it on for a site (Site.employeeLeaveRequests), the people there can't file
 * a request from My Leave or the app; HR enters their leave on the timecard,
 * and supervisors can still submit it for them. A request already filed
 * stays, and can still be cancelled.
 */

export const LEAVE_REQUESTS_OFF_ERROR =
  "Leave requests aren't open at your site yet. Ask HR or your supervisor to enter your time off.";

/** Whether this person's site takes leave requests from its people. */
export async function leaveRequestsOpen(employeeId: string): Promise<boolean> {
  const e = await db.employee.findUnique({
    where: { id: employeeId },
    select: { site: { select: { employeeLeaveRequests: true } } },
  });
  return !!e?.site.employeeLeaveRequests;
}

/** Throws unless this person may request their own leave. */
export async function assertLeaveRequestsOpen(employeeId: string): Promise<void> {
  if (!(await leaveRequestsOpen(employeeId))) throw new Error(LEAVE_REQUESTS_OFF_ERROR);
}
