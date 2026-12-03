import { redirect } from "next/navigation";
import { SESSION_ENDED_HREF } from "@/lib/auth.config";
import { auth } from "@/lib/auth";
import { userHasPermission } from "@/lib/rbac/check-permission";
import { getMyLeaveRequests, getMyLeaveBalances } from "@/actions/leave.actions";
import { LEAVE_STATUS_LABEL, type LeaveRequestStatusValue } from "@/lib/state-machines/labels";
import { leaveRequestsOpen } from "@/lib/leave-requests-open";
import { forecastsCountingTowardAvailable } from "@/lib/leave-forecast.server";
import {
  Badge,
  Banner,
  Card,
  EmptyState,
  LinkButton,
  PageHeader,
  StatCard,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
  Toolbar,
  leaveTone,
} from "@/components/ui";
import { format, parseISO } from "date-fns";
import { CalendarOff } from "lucide-react";
import { LeaveCalendar } from "@/components/leave/leave-calendar";
import { CancelLeaveButton } from "@/components/leave/cancel-leave-button";
import styles from "@/components/leave/my-leave.module.css";

/**
 * My Leave, as the portal design lays it out: the list template, with this
 * year's balances above it and the month view underneath.
 *
 * <p>Balances lead because the question that brings people here is almost
 * never "what did I file" — it is "how much have I got left", and that number
 * was previously three cards down and rendered smaller than the request list.
 *
 * <p>The table is every request except the cancelled ones, which is what this
 * page has always shown. A cancelled request is not a record of anything that
 * happened; leaving them in made a list of five requests look like a list of
 * nine.
 */

// @db.Date fields come back as UTC midnight — extract YYYY-MM-DD and parse as local midnight.
function fmtDate(d: Date | string, fmt: string) {
  const iso = (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);
  return format(parseISO(iso), fmt);
}

/**
 * Hours as working days of eight hours, the way leave is talked about, in
 * brackets after the hours. Nothing under a tenth of a day, where "0.0 days"
 * would say nothing the hours do not.
 */
function days(minutes: number): string {
  const d = (minutes / 480).toFixed(1);
  return d === "0.0" || d === "-0.0" ? "" : ` (${d} ${d === "1.0" ? "day" : "days"})`;
}

/** The balance row: four up on a wide screen, one up on a phone. */
const BALANCE_GRID =
  "grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,max(200px,23%)),1fr))]";

export default async function MyLeavePage() {
  const session = await auth();
  if (!session?.user) redirect(SESSION_ENDED_HREF);
  if (!await userHasPermission(session.user, "LEAVE_REQUEST_OWN")) redirect("/dashboard");

  const [requestsResult, balancesResult, canRequest, stillToEarn] = await Promise.all([
    getMyLeaveRequests(),
    getMyLeaveBalances(),
    // Off until the person's site has been trained (leave-requests-open):
    // balances and requests already filed still show, with no Request Leave.
    session.user.employeeId ? leaveRequestsOpen(session.user.employeeId) : false,
    // What each balance will still earn this year, where its policy counts
    // that toward Available: the year's total less what has been used (12/02).
    session.user.employeeId ? forecastsCountingTowardAvailable(session.user.employeeId) : new Map<string, number>(),
  ]);

  if (!requestsResult.success || !balancesResult.success) redirect("/dashboard");

  const requests = requestsResult.data;
  const balances = balancesResult.data;

  // Hours left is the balance itself: HR's approval already took approved
  // leave off it, and subtracting it here again showed 0.00 to someone with
  // 24 hours left. Booked and pending are shown beside it, for the balance's
  // own year only (leave next year comes off next year's), and pending counts
  // a request waiting for HR as well as one waiting for the supervisor.
  const byTypeYear = (leaveTypeId: string, startDate: Date | string) =>
    `${leaveTypeId}:${new Date(startDate).getUTCFullYear()}`;
  const approvedByType: Record<string, number> = {};
  const pendingByType: Record<string, number> = {};
  for (const r of requests) {
    const k = byTypeYear(r.leaveTypeId, r.startDate);
    if (r.status === "APPROVED") {
      approvedByType[k] = (approvedByType[k] ?? 0) + r.durationMinutes;
    } else if (r.status === "PENDING" || r.status === "PENDING_HR") {
      pendingByType[k] = (pendingByType[k] ?? 0) + r.durationMinutes;
    }
  }

  const listed = requests.filter((req) => req.status !== "CANCELLED");

  // A supervisor's note only exists once somebody has reviewed a request, and
  // on a list of three that is usually nobody. Carrying the column anyway gives
  // the table a whole column of em dashes.
  const showNotes = listed.some((req) => req.reviewNote);

  // Serialize dates for client component — send as YYYY-MM-DD so the client
  // can parse them as local midnight (avoids UTC-offset day shift).
  const calendarRequests = requests.map((r) => ({
    id: r.id,
    status: r.status,
    startDate: (r.startDate instanceof Date ? r.startDate.toISOString() : String(r.startDate)).slice(0, 10),
    endDate:   (r.endDate   instanceof Date ? r.endDate.toISOString()   : String(r.endDate)).slice(0, 10),
    leaveType: { name: r.leaveType.name },
    durationMinutes: r.durationMinutes,
    selectedDays: r.selectedDays,
  }));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader pinned
        title="My Leave"
        subtitle="Balances, requests and upcoming time off"
        actions={
          canRequest ? (
            <LinkButton href="/leave/request" hierarchy="primary">
              Request Leave
            </LinkButton>
          ) : undefined
        }
      />

      {!canRequest && (
        <Banner
          tone="info"
          title="Leave requests aren't open at your site yet"
          body="To take time off, ask HR or your supervisor. They'll enter it on your timecard."
        />
      )}

      {balances.length > 0 && (
        <div className={`${styles.balances} ${BALANCE_GRID}`}>
          {balances.map((b) => {
            // The year's total, earned or still to be: hours left plus used.
            const totalMinutes     = (b.balanceSeconds + b.usedSeconds) / 60 + (stillToEarn.get(b.leaveTypeId) ?? 0);
            const approvedMinutes  = approvedByType[`${b.leaveTypeId}:${b.accrualYear}`] ?? 0;
            const pendingMinutes   = pendingByType[`${b.leaveTypeId}:${b.accrualYear}`] ?? 0;
            const toEarn = stillToEarn.get(b.leaveTypeId) ?? 0;
            const remainingMinutes = Math.max(0, b.balanceSeconds / 60 + toEarn);
            const booked = [
              approvedMinutes > 0 ? `${(approvedMinutes / 60).toFixed(2)} h booked` : null,
              pendingMinutes  > 0 ? `${(pendingMinutes  / 60).toFixed(2)} h pending` : null,
              // Counted above, though not earned yet: it posts each pay period.
              toEarn > 0 ? `includes ${(toEarn / 60).toFixed(2)} h still to earn this year` : null,
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <StatCard
                key={b.id}
                label={b.leaveType.name}
                value={(remainingMinutes / 60).toFixed(2)}
                sub={`hours left${days(remainingMinutes)}${booked ? ` · ${booked}` : ""}`}
              >
                {/* The year at a glance: what there was, and what has gone. */}
                <dl
                  className="flex flex-col gap-1 pt-2.5"
                  style={{ margin: 0, borderTop: "1px solid var(--stroke-divider)", font: "var(--type-body2)" }}
                >
                  <div className="flex items-baseline justify-between gap-3">
                    <dt style={{ color: "var(--text-tertiary)" }}>Total this year</dt>
                    <dd className="tabular" style={{ margin: 0, color: "var(--text-secondary)" }}>
                      {(totalMinutes / 60).toFixed(2)} h{days(totalMinutes)}
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-3">
                    <dt style={{ color: "var(--text-tertiary)" }}>Used</dt>
                    <dd className="tabular" style={{ margin: 0, color: "var(--text-secondary)" }}>
                      {(b.usedSeconds / 3600).toFixed(2)} h
                    </dd>
                  </div>
                </dl>
              </StatCard>
            );
          })}
        </div>
      )}

      {/* No view tabs and no search: this list is your own requests and runs to
          a handful of rows. The count still earns its place — it is the only
          thing that says whether the table below is short or empty. */}
      <Toolbar count={listed.length} countLabel="request" />

      <Card padding={0}>
        {listed.length === 0 ? (
          <EmptyState
            icon={<CalendarOff className="h-8 w-8" />}
            // "No requests" and "nothing left after the cancelled ones came
            // out" are different answers, and only one of them means you have
            // not asked for your time off yet.
            title={requests.length > 0 ? "No open leave requests" : "No leave requests"}
            body={
              requests.length > 0
                ? "Every request you have filed was cancelled. Cancelled requests are not listed here."
                : canRequest
                  ? "Requests you file appear here with their status, and stay visible until they are posted to payroll."
                  : "Leave HR or your supervisor enters for you shows on your timecard."
            }
            action={
              canRequest ? (
                <LinkButton href="/leave/request" hierarchy="primary" size="sm">
                  Request Leave
                </LinkButton>
              ) : undefined
            }
          />
        ) : (
          // One card per request on a phone (my-leave.module.css).
          <div className={styles.requests}>
          <Table>
            <THead>
              <TR>
                <TH>Leave Type</TH>
                <TH>Dates</TH>
                <TH numeric>Hours</TH>
                <TH>Filed</TH>
                {showNotes && <TH>Review Note</TH>}
                <TH>Status</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {listed.map((req) => (
                <TR key={req.id}>
                  <TD className={styles.type} style={{ fontWeight: "var(--weight-medium)" }}>{req.leaveType.name}</TD>
                  <TD className={styles.dates} style={{ color: "var(--text-secondary)" }}>
                    {/* One day is that day, not "Feb 20 – Feb 20". */}
                    {fmtDate(req.startDate, "yyyy-MM-dd") === fmtDate(req.endDate, "yyyy-MM-dd")
                      ? fmtDate(req.startDate, "EEE, MMM d, yyyy")
                      : `${fmtDate(req.startDate, "MMM d")} – ${fmtDate(req.endDate, "MMM d, yyyy")}`}
                  </TD>
                  <TD numeric className={styles.hours}>{(req.durationMinutes / 60).toFixed(2)}</TD>
                  {/* createdAt is a real timestamp, not @db.Date, so it is
                      formatted in site time rather than pulled apart as UTC. */}
                  <TD className={styles.filed} style={{ color: "var(--text-secondary)" }}>
                    {format(req.createdAt, "MMM d, yyyy")}
                  </TD>
                  {showNotes && (
                    <TD className={req.reviewNote ? styles.note : "ta-phone-hide"} style={{ color: "var(--text-secondary)" }} title={req.reviewNote ?? undefined}>
                      {/* The clamp is on a block inside the cell: the table
                          sizes to max-content, so a max-width on the td itself
                          is ignored and one long note widens the whole list. */}
                      <div className="max-w-[280px] truncate">{req.reviewNote ?? "—"}</div>
                    </TD>
                  )}
                  <TD className={styles.status}>
                    <Badge tone={leaveTone(req.status)} size="sm">
                      {LEAVE_STATUS_LABEL[req.status as LeaveRequestStatusValue]}
                    </Badge>
                  </TD>
                  <TD align="right" className={styles.cancel}>
                    {/* Self-cancel stops at PENDING. Once a supervisor has
                        approved it the hours are already off the balance, and
                        putting them back is their action, not this button. */}
                    {req.status === "PENDING" && <CancelLeaveButton leaveRequestId={req.id} />}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
          </div>
        )}
      </Card>

      <Card title="Leave Calendar" subtitle="Your booked and pending days, month by month">
        <LeaveCalendar requests={calendarRequests} />
      </Card>
    </div>
  );
}
