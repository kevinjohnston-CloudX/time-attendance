import { findOpenPayPeriod } from "@/lib/utils/punch-helpers";
import { auth } from "@/lib/auth";
import {
  Badge,
  Card,
  LinkButton,
  PageHeader,
  exceptionTone,
  punchTone,
  leaveTone,
  statusTone,
} from "@/components/ui";
import { db } from "@/lib/db";
import Link from "next/link";
import { CalendarClock, CalendarDays, ChevronRight, ClockAlert, FilePen } from "lucide-react";
import { format, addDays } from "date-fns";
import { formatMinutes } from "@/lib/utils/duration";
import { formatTimeOfDay, parseUtcDate, toSiteClock } from "@/lib/utils/date";
import { hasOwnTime, userHasPermission } from "@/lib/rbac/check-permission";
import { BuildingFilter, OverviewPeriodFilter } from "@/components/dashboard/overview-period-filter";
import { WorkQueueList, type WorkQueueRow } from "@/components/supervisor/work-queue";
import { countMissedPunchRequests, getTeamQueues, getTimeOffAhead } from "@/lib/team/team-overview";
import { TimeOffAheadCard } from "@/components/supervisor/time-off-ahead-card";
import { getViewableSites } from "@/lib/presence/on-site.service";
import { ownCompany } from "@/lib/rbac/company";
import { Prisma } from "@prisma/client";
import { TodayPunchActions } from "@/components/dashboard/today-punch-actions";
import { BadgeShortcut } from "@/components/badge/badge-shortcut";
import {
  getExceptionsFeed,
  getPresence,
  getToday,
  getUpcoming,
} from "@/lib/dashboard/dashboard-data";
import {
  TIMESHEET_STATUS_LABEL,
  type PunchStateValue,
  type TimesheetStatusValue,
} from "@/lib/state-machines/labels";
import { personTimeZone } from "@/lib/utils/person-time-zone";
import { hoursForTimesheets } from "@/lib/payroll/timecard-hours.server";
import { NO_HOURS } from "@/lib/payroll/timecard-hours";
import { forecastsCountingTowardAvailable } from "@/lib/leave-forecast.server";

/**
 * The dashboard, as the portal design lays it out.
 *
 * <p>Six cards rather than a row of stat tiles: Today, Pay Period, Exceptions
 * and Team Presence in a two-column grid, then Coming Up and the period
 * overview across the width.
 *
 * <p>Which cards appear depends on what the viewer can do. An employee with no
 * team sees Today, Pay Period and Coming Up; the team cards come as a pair, so
 * the grid is always full rows rather than a hole where one would be.
 */

const PUNCH_STATE_LABEL: Record<string, string> = {
  WORK:  "Working",
  MEAL:  "Meal Break",
  BREAK: "On Break",
  OUT:   "Clocked Out",
};

const EXCEPTION_LABEL: Record<string, string> = {
  MISSING_PUNCH:    "Missing Punch",
  LONG_SHIFT:       "Long Shift",
  SHORT_BREAK:      "Short Break",
  MISSED_MEAL:      "Missed Meal",
  UNSCHEDULED_OT:   "Unscheduled OT",
  CONSECUTIVE_DAYS: "Consecutive Days",
  ABSENT:           "Absent",
  LATE_IN:          "Late In",
  EARLY_OUT:        "Early Out",
};

/** The card row the design uses: two up, one up when narrow. */
const CARD_GRID =
  "grid gap-4 items-stretch [grid-template-columns:repeat(auto-fit,minmax(min(100%,max(340px,44%)),1fr))]";

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ overviewPeriodId?: string; site?: string }>;
}) {
  const session = await auth();
  const employeeId = session?.user?.employeeId ?? null;
  const tenantId = (session?.user as { tenantId?: string } | undefined)?.tenantId;
  const now = new Date();
  const year = now.getFullYear();
  const { overviewPeriodId, site } = (await searchParams) ?? {};

  // Three rounds, each waiting only on what it needs: what is open now and who
  // this is, then everything that hangs off the open period, then the counts
  // for the period the overview is showing.
  const [anyOpenPeriod, allLeaveBalances, myLeaveRequests, me, hasPayrollAccess, canApproveTeam, canPunch, canRequestLeave, ownTime, canSeeTeamPeople, canSeeTeamTimecards, canSeeTeamPunches, canApproveHr] = await Promise.all([
    // Only for a login with no employee record of its own (see payPeriod).
    tenantId && !employeeId
      ? db.payPeriod.findFirst({
          where: {
            tenantId,
            ruleSetId: { not: null },
            startDate: { lte: now },
            endDate:   { gt: now },
            status: "OPEN",
          },
          select: { id: true, tenantId: true, ruleSetId: true, startDate: true, endDate: true, status: true },
        })
      : null,

    employeeId
      ? db.leaveBalance.findMany({
          // Leave that keeps no balance (Comp Time) has no number to show.
          where: { employeeId, accrualYear: year, leaveType: { accrualTracked: true } },
          include: { leaveType: { select: { name: true } } },
          orderBy: { leaveType: { name: "asc" } },
        })
      : [],

    // Shown beside the balance, never taken off it: approval already did.
    employeeId
      ? db.leaveRequest.findMany({
          where: {
            employeeId,
            status: { in: ["APPROVED", "PENDING", "PENDING_HR"] },
            startDate: { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) },
          },
          select: { leaveTypeId: true, durationMinutes: true, status: true },
        })
      : [],

    employeeId
      ? db.employee.findUnique({
          where: { id: employeeId },
          select: { timeZone: true, webPunchEnabled: true, ruleSetId: true, siteId: true, site: { select: { name: true, timezone: true } } },
        })
      : null,

    // ── What this person is allowed to see ──────────────────────────────────
    session?.user ? userHasPermission(session.user, "PAY_PERIOD_MANAGE") : false,
    session?.user ? userHasPermission(session.user, "TIMESHEET_APPROVE_TEAM") : false,
    // A view-only role (an agency viewer) has no punch of its own, so no
    // Punch Clock or Clock In: the punch itself would only be refused.
    session?.user ? userHasPermission(session.user, "PUNCH_OWN") : false,
    session?.user ? userHasPermission(session.user, "LEAVE_REQUEST_OWN") : false,
    // A sign in only login (sign-in-only.ts) has no time of its own: no Today
    // or Pay Period card, and its people in their place.
    session?.user ? hasOwnTime(session.user) : false,
    session?.user ? userHasPermission(session.user, "EMPLOYEE_VIEW_TEAM") : false,
    session?.user ? userHasPermission(session.user, "TIMECARD_VIEW_TEAM") : false,
    session?.user ? userHasPermission(session.user, "PUNCH_VIEW_TEAM") : false,
    // HR's own step: leave a supervisor approved, waiting on HR.
    session?.user ? userHasPermission(session.user, "LEAVE_APPROVE_ANY") : false,
  ]);

  // What each balance will still earn this year, where its policy counts that
  // toward Available: the year's total less what has been used (12/02).
  const stillToEarn =
    employeeId && allLeaveBalances.length > 0 ? await forecastsCountingTowardAvailable(employeeId, now) : new Map<string, number>();

  // The building's own clock, for the dates and times this page prints. The
  // server's clock is UTC in production, so formatting the instant directly showed
  // the Live time four or five hours ahead and the next day's date after 8 PM.
  // Same zone and fallback as Team Overview.
  const siteZone = personTimeZone(me);
  const siteNow = toSiteClock(now, siteZone);

  // This person's own pay period: their rule set's, on their building's day,
  // as their timecard is filed. It used to be whichever rule set's open period
  // the database returned first, so most people's card read 0.00 hours and
  // showed another schedule's dates. A login with no employee record (a super
  // admin inside a company) keeps any open period, for the overview.
  const payPeriod = me && tenantId
    ? await findOpenPayPeriod(tenantId, me.ruleSetId, { timezone: siteZone })
    : anyOpenPeriod;

  // ── The building the company-wide cards count ─────────────────────────────
  // Payroll, HR and the admins see the whole company, so Team Presence, the
  // exception counts and the overview follow one building picker. It opens on
  // your own building; "All buildings" is every building you may see. Team
  // Presence used to count the whole company under your own building's name.
  const viewableSites =
    hasPayrollAccess && tenantId
      ? await getViewableSites(tenantId, { employeeId: employeeId ?? "", role: session?.user?.role ?? "" })
      : [];
  const siteChoice =
    site === "all" ? null : (viewableSites.find((s) => s.id === (site ?? me?.siteId))?.id ?? null);
  // "All" is null (no filter) unless this person is held to some buildings.
  const heldToSome =
    viewableSites.length > 0 &&
    viewableSites.length < (await db.site.count({ where: { tenantId: ownCompany(tenantId), isActive: true } }));
  const siteIds = siteChoice ? [siteChoice] : heldToSome ? viewableSites.map((s) => s.id) : null;
  const siteLabel = siteChoice ? (viewableSites.find((s) => s.id === siteChoice)?.name ?? null) : "All buildings";
  const siteOptions = [
    { id: "all", label: "All buildings" },
    ...viewableSites.map((s) => ({ id: s.id, label: s.name })),
  ];
  const siteQs = siteChoice ? `&siteId=${siteChoice}` : "";
  const siteSql = siteIds ? Prisma.sql`AND emp."siteId" IN (${Prisma.join(siteIds.length ? siteIds : ["-"])})` : Prisma.empty;
  const siteWhere = siteIds ? { siteId: { in: siteIds } } : {};
  const approvalsReach = hasPayrollAccess ? (heldToSome ? viewableSites.map((s) => s.id) : true) : false;

  // ── The cards, and the periods either side of this one ────────────────────
  const [currentTimesheet, today, exceptionsFeed, presence, upcoming, prevPP, nextPP, companyExceptions, queues, missedPunchRequests, unsentLeave, timeOffAhead] = await Promise.all([
    payPeriod && employeeId
      ? db.timesheet.findFirst({
          where: { employeeId, payPeriodId: payPeriod.id },
          select: { id: true, status: true },
        })
      : null,
    employeeId && ownTime ? getToday(employeeId, now, siteZone) : null,
    // A supervisor's own people, by name. Company wide the newest five names
    // said nothing (3,856 open on live), so payroll gets counts by type.
    // Every open one, not only this period's: a team with exceptions left in
    // last period read "Every timecard in range is clean."
    canApproveTeam && tenantId && !hasPayrollAccess
      ? getExceptionsFeed(employeeId, tenantId, false, null)
      : null,
    canApproveTeam && tenantId
      ? getPresence(tenantId, hasPayrollAccess ? null : employeeId, now, hasPayrollAccess ? siteIds : null)
      : // A view-only login (an agency viewer) sees who of its people is in,
        // read only, as their punches already are to it.
        !ownTime && canSeeTeamPunches && tenantId && employeeId
        ? getPresence(tenantId, employeeId, now)
        : null,
    tenantId
      ? getUpcoming(
          employeeId,
          tenantId,
          now,
          payPeriod ? parseUtcDate(payPeriod.endDate) : null,
          siteZone,
          // Approvals are due only from someone who approves; a login with no
          // time of its own and none to approve has no pay period to close.
          canApproveTeam ? "Pay period closes, approvals due" : ownTime ? "Pay period closes" : null,
        )
      : [],
    hasPayrollAccess && tenantId && payPeriod
      ? db.payPeriod.findFirst({
          // By start date: a period's end is stored as the next one's start,
          // so "ends before this starts" skipped the period just before.
          where: { tenantId, ruleSetId: payPeriod.ruleSetId, startDate: { lt: payPeriod.startDate } },
          orderBy: { startDate: "desc" },
          select: { id: true, startDate: true, endDate: true },
        })
      : null,
    hasPayrollAccess && tenantId && payPeriod
      ? db.payPeriod.findFirst({
          where: { tenantId, ruleSetId: payPeriod.ruleSetId, startDate: { gt: payPeriod.startDate } },
          orderBy: { startDate: "asc" },
          select: { id: true, startDate: true, endDate: true },
        })
      : null,    // Every open exception in the building, by type, as the Exceptions page
    // counts them with no pay period chosen, so each line opens that list.
    hasPayrollAccess && canApproveTeam && tenantId
      ? db.exception.groupBy({
          by: ["exceptionType"],
          where: {
            resolvedAt: null,
            exceptionType: { not: "SCAN_DISCREPANCY" },
            timesheet: { employee: { tenantId: ownCompany(tenantId), ...siteWhere } },
          },
          _count: { _all: true },
        })
      : null,
    // ── Waiting on you: the decisions, as the Approvals screen counts them ──
    // Held to some sites, those sites' decisions only, as Approvals lists them.
    canApproveTeam && tenantId ? getTeamQueues(tenantId, employeeId, approvalsReach, now) : null,
    canApproveTeam && tenantId ? countMissedPunchRequests(tenantId, employeeId, approvalsReach) : 0,
    // Your own: a leave request saved but never sent.
    employeeId ? db.leaveRequest.count({ where: { employeeId, status: "DRAFT" } }) : 0,
    // Who on a supervisor's team is off in the next two weeks, as Team
    // Overview shows it. Company wide it would be every absence; Team
    // Calendar is the place for that.
    canApproveTeam && !hasPayrollAccess && tenantId
      ? getTimeOffAhead(tenantId, employeeId, false, now)
      : null,
  ]);

  // ── Period overview (PAY_PERIOD_MANAGE only) ─────────────────────────────
  let overviewFilterOptions: { id: string; label: string }[] = [];
  let selectedOverviewPeriodId = payPeriod?.id ?? "";
  let exceptionCounts: { exceptionType: string; _count: { _all: number } }[] = [];
  let leaveStatusCounts: { status: string; _count: { _all: number } }[] = [];
  let timesheetStatusCounts: { status: string; _count: { _all: number } }[] = [];

  if (hasPayrollAccess && tenantId) {
    type PeriodOption = { id: string; startDate: Date; endDate: Date; label: string };
    const allPeriods: PeriodOption[] = [
      prevPP && {
        ...prevPP,
        label: `${format(parseUtcDate(prevPP.startDate), "MMM d")} – ${format(addDays(parseUtcDate(prevPP.endDate), -1), "MMM d")} (Previous)`,
      },
      payPeriod && {
        id: payPeriod.id,
        startDate: payPeriod.startDate,
        endDate: payPeriod.endDate,
        label: `${format(parseUtcDate(payPeriod.startDate), "MMM d")} – ${format(addDays(parseUtcDate(payPeriod.endDate), -1), "MMM d")} (Current)`,
      },
      nextPP && {
        ...nextPP,
        label: `${format(parseUtcDate(nextPP.startDate), "MMM d")} – ${format(addDays(parseUtcDate(nextPP.endDate), -1), "MMM d")} (Next)`,
      },
    ].filter(Boolean) as PeriodOption[];

    overviewFilterOptions = allPeriods.map(({ id, label }) => ({ id, label }));

    const selectedPeriod =
      allPeriods.find((p) => p.id === overviewPeriodId) ??
      allPeriods.find((p) => p.id === payPeriod?.id) ??
      allPeriods[0];

    selectedOverviewPeriodId = selectedPeriod?.id ?? "";

    if (selectedPeriod) {
      [exceptionCounts, leaveStatusCounts, timesheetStatusCounts] = await Promise.all([
        db.$queryRaw<{ exceptionType: string; cnt: bigint }[]>`
          SELECT e."exceptionType", COUNT(*)::int AS cnt
          FROM "exceptions" e
          JOIN "timesheets" ts  ON ts.id  = e."timesheetId"
          JOIN "pay_periods" pp ON pp.id  = ts."payPeriodId"
          JOIN "employees"  emp ON emp.id = ts."employeeId"
          WHERE e."resolvedAt"   IS NULL
            AND pp."tenantId"    = ${tenantId}
            AND pp."startDate"   = ${selectedPeriod.startDate}
            AND emp."tenantId"   = ${tenantId}
            ${siteSql}
            AND e."exceptionType" != 'SCAN_DISCREPANCY'
          GROUP BY e."exceptionType"
        `.then((rows) =>
          rows.map((r) => ({ exceptionType: r.exceptionType, _count: { _all: Number(r.cnt) } }))
        ).catch(() => []),
        db.leaveRequest.groupBy({
          by: ["status"],
          where: {
            employee: { tenantId, ...siteWhere },
            startDate: { gte: selectedPeriod.startDate, lte: selectedPeriod.endDate },
          },
          _count: { _all: true },
        }),
        db.timesheet.groupBy({
          by: ["status"],
          where: {
            payPeriod: { tenantId, startDate: selectedPeriod.startDate },
            employee:  { tenantId, ...siteWhere },
          },
          _count: { _all: true },
        }),
      ]);
    }
  }

  // ── Pay period overview, from the three counts above ─────────────────────
  // One colour per badge tone, as the dot beside each line.
  const TONE_DOT: Record<string, string> = {
    error: "var(--fill-error)",
    warning: "var(--fill-warning)",
    success: "var(--fill-success)",
    info: "var(--fill-accent)",
    purple: "var(--fill-accent)",
    neutral: "var(--icon-tertiary)",
  };
  const periodQs = selectedOverviewPeriodId ? `&payPeriodId=${selectedOverviewPeriodId}` : "";

  const exceptionRows = [...exceptionCounts]
    .sort((a, b) => b._count._all - a._count._all)
    .map((ec) => ({
      key: ec.exceptionType,
      label: EXCEPTION_LABEL[ec.exceptionType] ?? ec.exceptionType,
      count: ec._count._all,
      color: TONE_DOT[exceptionTone(ec.exceptionType)],
      href: `/supervisor/exceptions?exceptionType=${ec.exceptionType}${periodQs}${siteQs}`,
    }));
  const exceptionTotal = exceptionRows.reduce((n, r) => n + r.count, 0);

  const companyExceptionRows: OverviewRow[] = (companyExceptions ?? [])
    .map((g) => ({
      key: g.exceptionType,
      label: EXCEPTION_LABEL[g.exceptionType] ?? g.exceptionType,
      count: g._count._all,
      color: TONE_DOT[exceptionTone(g.exceptionType)],
      href: `/supervisor/exceptions?exceptionType=${g.exceptionType}${siteQs}`,
    }))
    .sort((a, b) => b.count - a.count);
  const companyExceptionTotal = companyExceptionRows.reduce((n, r) => n + r.count, 0);

  // The two waiting steps always show, so "nothing waiting" reads as an
  // answer. The rest only when something is in them.
  const leaveCount = (st: string) => leaveStatusCounts.find((l) => l.status === st)?._count._all ?? 0;
  const LEAVE_LINES: { status: string; label: string; href?: string; always?: boolean }[] = [
    { status: "PENDING", label: "Waiting on supervisor", href: "/approvals?view=leave&tab=pending", always: true },
    { status: "PENDING_HR", label: "Waiting on HR", href: "/approvals?view=leave&tab=hr-pending", always: true },
    { status: "APPROVED", label: "Approved", href: "/approvals?view=leave&tab=upcoming" },
    { status: "POSTED", label: "Posted to timesheets" },
    { status: "DRAFT", label: "Draft, not sent" },
    { status: "REJECTED", label: "Rejected" },
    { status: "CANCELLED", label: "Cancelled" },
  ];
  const leaveTotal = leaveStatusCounts.reduce((n, l) => n + l._count._all, 0);
  const leaveWaiting = leaveCount("PENDING") + leaveCount("PENDING_HR");
  const leaveRows =
    leaveTotal === 0
      ? []
      : LEAVE_LINES.filter((l) => l.always || leaveCount(l.status) > 0).map((l) => ({
          key: l.status,
          label: l.label,
          count: leaveCount(l.status),
          color: TONE_DOT[leaveTone(l.status)],
          href: l.href,
        }));

  // Grouped the way the pay period page filters. These count every pay rule's
  // period on these dates, and a pay period page is one rule's period, so the
  // lines do not link: one would open a fraction of the number beside it.
  const timesheetTotal = timesheetStatusCounts.reduce((n, t) => n + t._count._all, 0);
  const timesheetLocked = timesheetStatusCounts.find((t) => t.status === "LOCKED")?._count._all ?? 0;
  const timesheetRows = [
    { key: "open", label: "Open", count: timesheetTotal - timesheetLocked, color: "var(--icon-tertiary)", hint: "Editable until the period is locked" },
    { key: "locked", label: "Locked", count: timesheetLocked, color: "var(--fill-success)" },
  ];

  // ── Waiting on you ────────────────────────────────────────────────────────
  // The bell is a dot now, so the counts live here. Exceptions have their own
  // card below and are left out; there is no timesheet approval step in use.
  const waitingRows: WorkQueueRow[] = [
    ...(queues
      ? [
          {
            key: "leave",
            icon: <CalendarClock className="h-[17px] w-[17px]" />,
            label: "Leave requests to decide",
            detail: hasPayrollAccess ? "Waiting on a supervisor's decision" : "Time off your team has asked for",
            phoneLabel: "Leave to decide",
            phoneDetail: hasPayrollAccess ? "Waiting on a supervisor" : "Time off your team asked for",
            count: queues.leavePending,
            href: "/approvals?view=leave&tab=pending",
            actionable: true,
            tone: "warning" as const,
          },
          ...(canApproveHr
            ? [
                {
                  key: "hr",
                  icon: <CalendarDays className="h-[17px] w-[17px]" />,
                  label: "Leave awaiting HR approval",
                  detail: "Approved by a supervisor and waiting on the HR decision",
                  phoneLabel: "Leave waiting on HR",
                  phoneDetail: "Approved by a supervisor",
                  count: queues.leaveWithHr,
                  href: "/approvals?view=leave&tab=hr-pending",
                  actionable: true,
                  tone: "warning" as const,
                },
              ]
            : []),
          {
            key: "missed",
            icon: <ClockAlert className="h-[17px] w-[17px]" />,
            label: "Missed punch requests",
            detail: "Punches people say they missed, to approve or reject",
            phoneLabel: "Missed punch requests",
            phoneDetail: "To approve or reject",
            count: missedPunchRequests,
            href: "/supervisor/exceptions?exceptionType=MISSING_PUNCH",
            actionable: true,
            tone: "warning" as const,
          },
        ]
      : []),
    ...(unsentLeave > 0
      ? [
          {
            key: "drafts",
            icon: <FilePen className="h-[17px] w-[17px]" />,
            label: "Unsent leave requests",
            detail: "Saved but never sent to your supervisor",
            phoneLabel: "Unsent leave requests",
            phoneDetail: "Saved but never sent",
            count: unsentLeave,
            href: "/leave",
            actionable: true,
            tone: "warning" as const,
          },
        ]
      : []),
  ];
  const waitingTotal = waitingRows.reduce((n, r) => n + r.count, 0);

  // ── Header line ───────────────────────────────────────────────────────────
  const periodLabel = payPeriod
    ? `${format(parseUtcDate(payPeriod.startDate), "MMM d")} – ${format(addDays(parseUtcDate(payPeriod.endDate), -1), "MMM d")}`
    : null;
  const daysLeft = payPeriod
    ? Math.ceil(
        (parseUtcDate(payPeriod.endDate).getTime() -
          new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) /
          86_400_000,
      )
    : 0;

  const subtitle = [
    format(siteNow, "EEEE, d MMMM yyyy"),
    me?.site?.name,
    periodLabel && `Pay period ${periodLabel}`,
  ]
    .filter(Boolean)
    .join(" · ");

  // ── Pay period hours ──────────────────────────────────────────────────────
  // As the timecard shows them, counted from its lines (lib/payroll/timecard-hours).
  // Total and Overtime are the timecard's own figures; Time off is the leave
  // inside that total (PTO, sick, holiday...), so nothing reads as added twice.
  const periodHours = currentTimesheet
    ? ((await hoursForTimesheets([currentTimesheet.id])).get(currentTimesheet.id) ?? NO_HOURS)
    : NO_HOURS;
  const totalMin = periodHours.total;
  const otMin = periodHours.ot;
  const dtMin = periodHours.dt;
  const timeOffMin = periodHours.leave;

  /** How far through the period we are — the width of the bar under the stats. */
  const elapsedPct = payPeriod
    ? Math.min(
        100,
        Math.max(
          0,
          ((now.getTime() - parseUtcDate(payPeriod.startDate).getTime()) /
            (parseUtcDate(payPeriod.endDate).getTime() -
              parseUtcDate(payPeriod.startDate).getTime())) *
            100,
        ),
      )
    : 0;

  // Team Presence: beside your own day's cards, or for a login with no time of
  // its own, beside the card listing its people.
  const presenceCard = presence && (
    <Card
      title="Team Presence"
      subtitle={`Live · ${format(siteNow, "MMM d, h:mm a")} · ${hasPayrollAccess ? siteLabel : canApproveTeam ? "Your team" : "Your people"}`}
    >
      <div className="flex flex-col gap-3">
        <div className="ta-dash-presence grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(126px,1fr))]">
          {[
            { label: "On the clock", value: presence.onClock, bg: "var(--surface-success)", color: "var(--text-success)" },
            { label: "On meal", value: presence.onMeal, bg: "var(--surface-warning)", color: "var(--text-warning)" },
            { label: "Not in", value: presence.notIn, bg: "var(--surface-card)", color: "var(--text-primary)" },
            { label: "On leave", value: presence.onLeave, bg: "var(--surface-info)", color: "var(--text-accent)" },
          ].map((p) => (
            <div
              key={p.label}
              className="ta-dash-stat flex flex-col gap-0.5 rounded-lg px-3 py-2.5"
              style={{ border: "1px solid var(--stroke-divider)", background: p.bg }}
            >
              <span className="wms-overline">{p.label}</span>
              <span
                className="tabular"
                style={{
                  font: "var(--weight-semibold) 22px/28px var(--font-sans)",
                  color: p.color,
                }}
              >
                {p.value}
              </span>
            </div>
          ))}
        </div>

        <div className="flex flex-col">
          {presence.byDept.map((d) => {
            const inPct = d.total ? (d.inCount / d.total) * 100 : 0;
            const mealPct = d.total ? (d.mealCount / d.total) * 100 : 0;
            return (
              <div
                key={d.dept}
                className="flex items-center gap-3 py-2"
                style={{ borderBottom: "1px solid var(--stroke-divider)" }}
              >
                <span
                  className="w-[82px] flex-none truncate"
                  style={{ font: "var(--type-body1)", fontWeight: "var(--weight-medium)" }}
                  title={d.dept}
                >
                  {d.dept}
                </span>
                <div
                  className="flex h-2 flex-1 overflow-hidden rounded-full"
                  style={{ background: "var(--ta-track)" }}
                >
                  <div style={{ width: `${inPct}%`, background: "var(--fill-success)" }} />
                  <div style={{ width: `${mealPct}%`, background: "var(--fill-warning)" }} />
                </div>
                <span
                  className="tabular flex-none whitespace-nowrap text-right"
                  style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}
                >
                  {d.inCount} / {d.total} in
                </span>
              </div>
            );
          })}
        </div>

        <div
          className="flex flex-wrap items-center gap-4"
          style={{ font: "var(--type-caption1)", color: "var(--text-secondary)" }}
        >
          {[
            { label: "On the clock", bg: "var(--fill-success)" },
            { label: "On meal", bg: "var(--fill-warning)" },
            { label: "Not in", bg: "var(--ta-track)" },
          ].map((l) => (
            <span key={l.label} className="inline-flex items-center gap-1.5">
              <span style={{ width: 10, height: 8, borderRadius: 2, background: l.bg }} />
              {l.label}
            </span>
          ))}
        </div>
      </div>
    </Card>
  );

  return (
    <div className="flex flex-col gap-4">
      <PageHeader pinned
        title="Dashboard"
        subtitle={subtitle}
        phoneTitle={greeting(siteNow.getHours(), session?.user?.name)}
        phoneSubtitle={format(siteNow, "EEEE, MMMM d")}
        actions={
          viewableSites.length > 1 || (employeeId && canPunch) ? (
            <div className="flex items-center gap-2">
              {viewableSites.length > 1 && (
                <BuildingFilter options={siteOptions} selectedId={siteChoice ?? "all"} />
              )}
              {employeeId && canPunch && (
                <LinkButton href="/time/punch" hierarchy="secondary" className="ta-dash-punch">
                  Punch Clock
                </LinkButton>
              )}
            </div>
          ) : undefined
        }
      />

      {/* The badge first on a phone: the app opens here, at the door. */}
      {employeeId && <BadgeShortcut />}

      {/* ── Row 1: your day ── */}
      <div className={CARD_GRID}>
        {!ownTime && (canSeeTeamPeople || canSeeTeamTimecards || canSeeTeamPunches) && (
          <Card title="Your people" subtitle="View only">
            <div className="flex flex-col gap-3.5">
              <p style={{ margin: 0, font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                The people you can see, their timecards and their punches. Nothing here can be changed from this login.
              </p>
              <div className="flex flex-wrap gap-2">
                {canSeeTeamPeople && <LinkButton href="/supervisor/team" hierarchy="secondary">Team Members</LinkButton>}
                {canSeeTeamTimecards && <LinkButton href="/payroll/timecards" hierarchy="secondary">Timecards</LinkButton>}
                {canSeeTeamPunches && <LinkButton href="/supervisor/punch-history" hierarchy="secondary">Team Punch History</LinkButton>}
              </div>
            </div>
          </Card>
        )}
        {!ownTime && presenceCard}
        {today && (
          <Card
            title="Today"
            subtitle={
              today.shift
                ? `${format(siteNow, "EEE d MMM")} · Shift ${formatTimeOfDay(today.shift.start)} – ${formatTimeOfDay(today.shift.end)}`
                : format(siteNow, "EEE d MMM")
            }
          >
            <div className="flex flex-col gap-3.5">
              <div className="flex items-baseline gap-2.5">
                <span
                  className="tabular"
                  style={{
                    font: "var(--weight-bold) 40px/44px var(--font-sans)",
                    letterSpacing: "-0.03em",
                    color: "var(--text-primary)",
                  }}
                >
                  {(today.workedMinutes / 60).toFixed(2)}
                </span>
                <span style={{ font: "var(--type-body1)", color: "var(--text-secondary)" }}>
                  hours today
                </span>
                <span className="ml-auto">
                  <Badge tone={punchTone(today.state)} dot>
                    {PUNCH_STATE_LABEL[today.state] ?? today.state}
                  </Badge>
                </span>
              </div>

              <p style={{ margin: 0, font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                {today.since}
              </p>

              {/* Clock In here only for those allowed to punch from the web;
                  the rest punch at the time clock (Employee.webPunchEnabled). */}
              {canPunch && me?.webPunchEnabled && <TodayPunchActions state={today.state as PunchStateValue} />}

              {today.punches.length > 0 && (
                <div
                  className="flex flex-col gap-1.5 pt-2.5"
                  style={{ borderTop: "1px solid var(--stroke-divider)" }}
                >
                  {today.punches.map((p) => (
                    <div
                      key={p.id}
                      className="flex items-center gap-2.5"
                      style={{ font: "var(--type-body2)" }}
                    >
                      <span className="tabular w-[74px]" style={{ color: "var(--text-secondary)" }}>
                        {format(toSiteClock(p.time, siteZone), "hh:mm a")}
                      </span>
                      <span className="flex-1">{p.label}</span>
                      <span style={{ color: "var(--text-tertiary)" }}>{p.source}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Card>
        )}

        {employeeId && ownTime && (
          <Card
            title="Pay Period"
            subtitle={
              periodLabel
                ? `${periodLabel} · ${daysLeft > 0 ? `Closes in ${daysLeft} day${daysLeft === 1 ? "" : "s"}` : "Closes today"}`
                : "No active period"
            }
          >
            <div className="flex flex-col gap-3.5">
              <div className="grid grid-cols-3 gap-3">
                {[
                  { label: "Total", min: totalMin },
                  { label: "Overtime", min: otMin },
                  { label: "Time off", min: timeOffMin },
                ].map((s) => (
                  <div key={s.label} className="flex flex-col gap-0.5">
                    <span className="wms-overline">{s.label}</span>
                    <span
                      className="tabular"
                      style={{
                        font: "var(--weight-semibold) 20px/26px var(--font-sans)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {(s.min / 60).toFixed(2)}
                    </span>
                  </div>
                ))}
              </div>

              {/* Time elapsed in the period, not hours approved. The two read
                  the same at a glance, so this bar means one of them only. */}
              <div
                className="h-1.5 overflow-hidden rounded-full"
                style={{ background: "var(--ta-track)" }}
                role="presentation"
              >
                <div
                  style={{ width: `${elapsedPct}%`, height: "100%", background: "var(--fill-accent)" }}
                />
              </div>

              {dtMin > 0 && (
                <p
                  className="tabular"
                  style={{ margin: 0, font: "var(--type-body2)", color: "var(--text-error)" }}
                >
                  {formatMinutes(dtMin)} double time
                </p>
              )}

              {allLeaveBalances.length > 0 && (
                <div
                  className="flex flex-col gap-2 pt-3"
                  style={{ borderTop: "1px solid var(--stroke-divider)" }}
                >
                  <span className="wms-overline">PTO Balances</span>
                  {allLeaveBalances.map((b) => {
                    const approved = myLeaveRequests
                      .filter((r) => r.leaveTypeId === b.leaveTypeId && r.status === "APPROVED")
                      .reduce((sum, r) => sum + r.durationMinutes, 0);
                    const pending = myLeaveRequests
                      .filter((r) => r.leaveTypeId === b.leaveTypeId && r.status !== "APPROVED")
                      .reduce((sum, r) => sum + r.durationMinutes, 0);
                    // Approved leave already came off the balance at approval;
                    // what is still to be earned this year counts, where the
                    // policy says so, as on the accruals page.
                    const remaining = b.balanceSeconds / 60 + (stillToEarn.get(b.leaveTypeId) ?? 0);
                    const note =
                      pending > 0
                        ? `${(pending / 60).toFixed(1)} h pending`
                        : approved > 0
                          ? `${(approved / 60).toFixed(1)} h booked`
                          : "";
                    return (
                      <div
                        key={b.id}
                        className="flex items-center gap-2.5"
                        style={{ font: "var(--type-body1)" }}
                      >
                        <span className="flex-1">{b.leaveType.name}</span>
                        <span
                          className="tabular"
                          style={{
                            fontWeight: "var(--weight-medium)",
                            color: remaining < 0 ? "var(--text-error)" : "var(--text-primary)",
                          }}
                        >
                          {(remaining / 60).toFixed(1)} h
                        </span>
                        <span style={{ color: "var(--text-tertiary)", font: "var(--type-body2)" }}>
                          {note}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}

              {currentTimesheet && (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 pt-3"
                  style={{ borderTop: "1px solid var(--stroke-divider)" }}
                >
                  <Badge tone={statusTone(currentTimesheet.status)} size="sm">
                    {TIMESHEET_STATUS_LABEL[currentTimesheet.status as TimesheetStatusValue]}
                  </Badge>
                  <LinkButton
                    href={`/time/timesheet/${currentTimesheet.id}`}
                    hierarchy="secondary"
                    size="sm"
                    className="ta-card-link"
                  >
                    Open Timesheet
                  </LinkButton>
                </div>
              )}
            </div>
          </Card>
        )}

      </div>

      {waitingRows.length > 0 && (
        <Card
          title="Waiting on You"
          subtitle={
            waitingTotal === 0
              ? "Nothing is waiting on you"
              : `${waitingTotal.toLocaleString()} ${waitingTotal === 1 ? "item" : "items"}${hasPayrollAccess ? " · All buildings" : ""}`
          }
          padding={0}
        >
          <WorkQueueList rows={waitingRows} />
        </Card>
      )}

      {/* ── Row 2: your team ── */}
      {(companyExceptions || exceptionsFeed || (ownTime && presence)) && (
        <div className={CARD_GRID}>
          {companyExceptions && (
            <Card title="Exceptions" subtitle={`Open, every pay period · ${siteLabel}`}>
              <div className="flex flex-col gap-3">
                <p className="m-0 flex items-baseline gap-2">
                  <span className="tabular" style={{ font: "var(--type-h1)", color: "var(--text-primary)" }}>
                    {companyExceptionTotal.toLocaleString()}
                  </span>
                  <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                    {companyExceptionTotal === 1 ? "open exception" : "open exceptions"}
                  </span>
                </p>
                <CountRows rows={companyExceptionRows} empty="Every timecard is clean." />
                <div>
                  <LinkButton href={`/supervisor/exceptions${siteQs ? `?${siteQs.slice(1)}` : ""}`} hierarchy="secondary" size="sm" className="ta-card-link">
                    Open Exceptions
                  </LinkButton>
                </div>
              </div>
            </Card>
          )}

          {exceptionsFeed && (
            <Card
              title="Exceptions"
              subtitle={
                exceptionsFeed.total === 0
                  ? "Your team"
                  : `${exceptionsFeed.total.toLocaleString()} open · newest first · Your team`
              }
            >
              <div className="flex flex-col">
                {exceptionsFeed.rows.length === 0 ? (
                  <p style={{ margin: 0, font: "var(--type-body1)", color: "var(--text-tertiary)" }}>
                    Every timecard is clean.
                  </p>
                ) : (
                  exceptionsFeed.rows.map((e) => (
                    <div
                      key={e.id}
                      className="flex items-center gap-2.5 py-2"
                      style={{ borderBottom: "1px solid var(--stroke-divider)" }}
                    >
                      <span className="min-w-0 flex-1 truncate" style={{ font: "var(--type-body1)" }}>
                        {e.name}
                      </span>
                      <span
                        className="tabular"
                        style={{ font: "var(--type-body2)", color: "var(--text-tertiary)" }}
                      >
                        {format(e.date, "EEE MMM d")}
                      </span>
                      <Badge tone={exceptionTone(e.type)} size="sm">
                        {EXCEPTION_LABEL[e.type] ?? e.type}
                      </Badge>
                    </div>
                  ))
                )}
                <div className="pt-2.5">
                  <LinkButton href="/supervisor/exceptions" hierarchy="secondary" size="sm" className="ta-card-link">
                    Open Exceptions
                  </LinkButton>
                </div>
              </div>
            </Card>
          )}

          {ownTime && presenceCard}
        </div>
      )}

      {/* ── Row 3: what is coming ── */}
      {(upcoming.length > 0 || timeOffAhead) && (
        <div className={CARD_GRID}>
          {upcoming.length > 0 && (
            <Card title="Coming Up" subtitle="Next 30 days">
              <div className="flex flex-col">
                {upcoming.map((u) => (
                  <div
                    key={u.key}
                    className="flex items-center gap-3 py-2"
                    style={{ borderBottom: "1px solid var(--stroke-divider)" }}
                  >
                    <span
                      className="tabular w-[66px] flex-none"
                      style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}
                    >
                      {format(u.date, "MMM d")}
                    </span>
                    <span
                      className="min-w-0 flex-1"
                      style={{ font: "var(--type-body1)", textWrap: "pretty" }}
                    >
                      {u.what}
                    </span>
                    <Badge tone={u.tone} size="sm">
                      {u.kind}
                    </Badge>
                  </div>
                ))}
                {(canRequestLeave || canApproveTeam) && (
                  <div className="ta-card-links flex gap-2 pt-2.5">
                    {canRequestLeave && (
                      <LinkButton href="/leave" hierarchy="secondary" size="sm">
                        My Leave
                      </LinkButton>
                    )}
                    {/* Time Off Ahead beside it carries the same link. */}
                    {canApproveTeam && !timeOffAhead && (
                      <LinkButton href="/approvals?view=leave" hierarchy="tertiary" size="sm">
                        Team Calendar
                      </LinkButton>
                    )}
                  </div>
                )}
              </div>
            </Card>
          )}
          {timeOffAhead && <TimeOffAheadCard timeOff={timeOffAhead} now={now} />}
        </div>
      )}

      {/* ── Pay period overview ── */}
      {hasPayrollAccess && (
        <Card
          title="Pay Period Overview"
          subtitle="Exceptions, time off and timesheets for the selected pay period"
          padding={0}
          actions={
            overviewFilterOptions.length > 0 ? (
              <OverviewPeriodFilter
                options={overviewFilterOptions}
                selectedId={selectedOverviewPeriodId}
              />
            ) : undefined
          }
        >
          <div className="grid md:grid-cols-3 [&>*+*]:border-t [&>*+*]:border-[var(--stroke-divider)] md:[&>*+*]:border-t-0 md:[&>*+*]:border-l">
            <OverviewColumn
              title="Exceptions"
              link={{
                href: `/supervisor/exceptions?${selectedOverviewPeriodId ? `payPeriodId=${selectedOverviewPeriodId}` : ""}${siteQs}`,
                label: "Review exceptions",
              }}
              figure={exceptionTotal}
              caption={exceptionTotal === 1 ? "open exception" : "open exceptions"}
              empty="No open exceptions"
              rows={exceptionRows}
            />
            <OverviewColumn
              title="Time Off"
              link={{ href: "/approvals?view=leave", label: "Open leave requests" }}
              figure={leaveWaiting}
              caption="waiting for approval"
              detail={
                leaveTotal > 0
                  ? `${leaveTotal.toLocaleString()} ${leaveTotal === 1 ? "request starts" : "requests start"} in this period`
                  : undefined
              }
              empty="No time off starts in this period"
              rows={leaveRows}
            />
            <OverviewColumn
              title="Timesheets"
              link={{ href: "/payroll/pay-periods", label: "Open pay periods" }}
              figure={timesheetLocked}
              caption={timesheetTotal > 0 ? `of ${timesheetTotal.toLocaleString()} locked` : "timesheets"}
              // Open is the empty track, so the bar fills only as periods are
              // locked. Drawn grey, 728 of 728 read as done.
              bar={timesheetTotal > 0 ? timesheetRows.filter((r) => r.key !== "open") : undefined}
              barTotal={timesheetTotal}
              empty="No timesheets for this period yet"
              rows={timesheetTotal > 0 ? timesheetRows : []}
            />
          </div>
        </Card>
      )}
    </div>
  );
}

/** Home on a phone opens on the person, by the site's clock: "Good morning, Juan". */
function greeting(hour: number, name: string | null | undefined): string {
  const part = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const first = name?.trim().split(/\s+/)[0];
  return first ? `${part}, ${first}` : part;
}

/** A line under one of the overview's three answers. */
type OverviewRow = {
  key: string;
  label: string;
  count: number;
  color: string;
  href?: string;
  /** Says whose move it is, on hover. */
  hint?: string;
};

/**
 * One column of the pay period overview: the answer first, as one large
 * figure, then the lines it is made of. Every column draws the same row
 * height so the three read as one table across.
 */
function OverviewColumn({
  title,
  link,
  figure,
  caption,
  detail,
  bar,
  barTotal = 0,
  empty,
  rows,
}: {
  title: string;
  link?: { href: string; label: string };
  figure: number;
  caption: string;
  detail?: string;
  bar?: OverviewRow[];
  barTotal?: number;
  empty: string;
  rows: OverviewRow[];
}) {
  return (
    <section className="flex min-w-0 flex-col gap-3 p-4" aria-label={title}>
      <div className="flex h-7 items-center justify-between gap-2">
        <span className="wms-overline whitespace-nowrap">{title}</span>
        {link && (
          <LinkButton href={link.href} hierarchy="tertiary" size="sm">
            {link.label}
          </LinkButton>
        )}
      </div>

      <div className="flex flex-col gap-1">
        <p className="m-0 flex items-baseline gap-2">
          <span className="tabular" style={{ font: "var(--type-h1)", color: "var(--text-primary)" }}>
            {figure.toLocaleString()}
          </span>
          <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>{caption}</span>
        </p>
        {detail && <p className="m-0" style={{ font: "var(--type-caption1)", color: "var(--text-tertiary)" }}>{detail}</p>}
        {bar && barTotal > 0 && (
          <div
            className="mt-1.5 flex h-2 w-full overflow-hidden rounded-full"
            style={{ background: "var(--ta-track)", gap: 2 }}
            role="img"
            aria-label={bar.map((r) => `${r.label} ${r.count}`).join(", ")}
          >
            {bar
              .filter((r) => r.count > 0)
              .map((r) => (
                <span key={r.key} className="block h-full" style={{ width: `${(r.count / barTotal) * 100}%`, background: r.color }} />
              ))}
          </div>
        )}
      </div>

      <CountRows rows={rows} empty={empty} />
    </section>
  );
}

/**
 * Count lines, one per kind, each opening the list it counts: the overview's
 * columns and the company-wide Exceptions card draw the same rows.
 */
function CountRows({ rows, empty }: { rows: OverviewRow[]; empty: string }) {
  return rows.length === 0 ? (
    <p className="m-0 flex h-9 items-center" style={{ font: "var(--type-body2)", color: "var(--text-tertiary)" }}>
      {empty}
    </p>
  ) : (
    <ul className="m-0 flex list-none flex-col p-0" style={{ boxShadow: "inset 0 1px 0 var(--stroke-divider)" }}>
      {rows.map((r) => {
        const inner = (
          <>
            <span className="h-2 w-2 flex-none rounded-full" style={{ background: r.count ? r.color : "var(--ta-track)" }} aria-hidden />
            <span
              className="min-w-0 flex-1 truncate whitespace-nowrap"
              style={{ font: "var(--type-body2)", color: r.count ? "var(--text-secondary)" : "var(--text-tertiary)" }}
            >
              {r.label}
            </span>
            <span
              className="tabular flex-none"
              style={{
                font: "var(--type-body2)",
                fontWeight: "var(--weight-semibold)",
                color: r.count ? "var(--text-primary)" : "var(--text-tertiary)",
              }}
            >
              {r.count.toLocaleString()}
            </span>
            <ChevronRight
              className="h-3.5 w-3.5 flex-none"
              style={{ color: "var(--icon-tertiary)", visibility: r.href ? "visible" : "hidden" }}
              aria-hidden
            />
          </>
        );
        return (
          <li key={r.key} style={{ boxShadow: "inset 0 -1px 0 var(--stroke-divider)" }}>
            {r.href ? (
              <Link
                href={r.href}
                title={r.hint}
                className="ta-hoverable -mx-2 flex h-9 items-center gap-2.5 rounded-md px-2"
                style={{ textDecoration: "none" }}
              >
                {inner}
              </Link>
            ) : (
              <div title={r.hint} className="-mx-2 flex h-9 items-center gap-2.5 px-2">
                {inner}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
