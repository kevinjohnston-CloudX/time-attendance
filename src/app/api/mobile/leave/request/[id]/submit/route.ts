import { NextRequest, NextResponse } from "next/server";
import {
  authenticateMobile,
  requirePermission,
  AuthError,
  ForbiddenError,
} from "@/lib/mobile-auth";
import { submitLeaveRequestCore } from "@/lib/services/leave.service";
import { leaveRequestsOpen, LEAVE_REQUESTS_OFF_ERROR } from "@/lib/leave-requests-open";

/** POST — submit a DRAFT leave request */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const actor = await authenticateMobile(req);
    requirePermission(actor, "LEAVE_REQUEST_OWN");
    // Only where the person's site takes leave requests (leave-requests-open).
    if (!(await leaveRequestsOpen(actor.employeeId))) throw new ForbiddenError(LEAVE_REQUESTS_OFF_ERROR);

    const { id } = await params;
    const updated = await submitLeaveRequestCore(
      actor.employeeId,
      actor.tenantId,
      id,
    );

    return NextResponse.json({
      success: true,
      data: { id: updated.id, status: updated.status },
    });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json(
        { success: false, error: err.message },
        { status: err.status },
      );
    }
    if (err instanceof ForbiddenError) {
      return NextResponse.json(
        { success: false, error: err.message },
        { status: 403 },
      );
    }
    const message =
      err instanceof Error ? err.message : "Internal server error";
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 },
    );
  }
}
