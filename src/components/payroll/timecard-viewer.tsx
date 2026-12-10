"use client";

import React, { useState, useTransition, useEffect, useLayoutEffect, useRef } from "react";
import { floatingPortal, useOutsidePress } from "@/components/ui/floating-layer";
import { useSearchParams } from "next/navigation";
import { useNavigationTarget, useRouter } from "@/components/layout/navigation-progress";
import {
  format,
  addDays,
  eachDayOfInterval,
  parseISO,
  isSameDay,
} from "date-fns";

const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
import { fromSiteClock, MAX_OVERNIGHT_MS, parseUtcDate, timeZoneAbbrev, toSiteClock } from "@/lib/utils/date";
import { onRegularRow as onRegularRowRule, punchChangeRefusal, type EditItemInput, type RowPunch } from "@/lib/timecards/supervisor-edit-rules";
import { submitTimecardEdits, reviseTimecardEdit, withdrawTimecardEdit } from "@/actions/timecard-edit.actions";
import { EditRequestsPanel, type EditRequestView } from "@/components/payroll/edit-requests-panel";
import { periodLastDay } from "@/lib/pay-period-display";
import type { PayFrequency } from "@prisma/client";
import { minutesToHoursDecimal } from "@/lib/utils/duration";
import { agencyParam, agencySummary } from "@/lib/agency-filter";
import { PAID_LEAVE_BUCKETS, dayHours, effectiveBucket, missedPunchDays as missedPunchDaysOf, timecardHours } from "@/lib/payroll/timecard-hours";
import { FilterMultiChip } from "@/components/ui/filter-multi-chip";

/** No agency picked: everybody. One array, so a default does not change on every render. */
const NO_AGENCIES: string[] = [];

/** The list's Employment filter: on their record, Active (working), On leave, or Inactive. */
type Employment = "active" | "leave" | "inactive";
const EMPLOYMENT_OPTIONS: { id: Employment; name: string }[] = [
  { id: "active", name: "Active" },
  { id: "leave", name: "On leave" },
  { id: "inactive", name: "Inactive" },
];
/** What the list opens on: everyone still employed, working or on leave. */
const DEFAULT_EMPLOYMENT: Employment[] = ["active", "leave"];
const sameEmployment = (a: Employment[], b: Employment[]) => a.length === b.length && a.every((x) => b.includes(x));
function employmentOf(emp: { isActive: boolean; onLeave?: boolean }): Employment {
  return !emp.isActive ? "inactive" : emp.onLeave ? "leave" : "active";
}
import {
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  FilterSelectChip,
  Input,
  PageHeader,
  SearchInput,
  SegmentedControl,
  Select,
  TH,
  THead,
  TR,
  Textarea,
  statusTone,
  type BannerTone,
} from "@/components/ui";
import {
  PAY_BUCKET_LABEL,
  ALL_PAY_BUCKETS,
  type PayBucketValue,
} from "@/lib/utils/pay-bucket";
import {
  TIMESHEET_STATUS_LABEL,
  PUNCH_TYPE_LABEL,
  type TimesheetStatusValue,
  type PunchTypeValue,
} from "@/lib/state-machines/labels";
import { correctPunch, deletePunch } from "@/actions/punch.actions";
import {
  toggleMealWaiver,
  toggleMealPremiumWaiver,
  setHolidayRemoved,
  authorizeTimecardOt,
  recalculateSegmentsAdmin,
} from "@/actions/timesheet.actions";
import {
  removePayrollLeaveEntry,
  getLeaveTypesForTimecard,
  saveTimesheetNote,
  addManualPunchPair,
  addManualPunches,
  deleteManualPunchPair,
  addManualHoursEntry,
} from "@/actions/timecard-entry.actions";
import { setSegmentPayCode, setSegmentPayBucket, setAbsentDayPayBucket, setAbsentDayPayCode } from "@/actions/pay-code.actions";
import { setDayReasonCode } from "@/actions/reason-code.actions";
import { ensureTimesheet } from "@/actions/timecard.actions";
import { AddTimecardEntry } from "@/components/payroll/add-timecard-entry";
import {
  ChevronRight,
  ChevronLeft,
  Pencil,
  Trash2,
  Plus,
  X,
  Calendar,
  UserCircle,
  StickyNote,
  RefreshCw,
  SlidersHorizontal,
  Users,
  UtensilsCrossed,
} from "lucide-react";
import { RefusedScansNotice } from "@/components/payroll/refused-scans-notice";
import { TimecardLockControl } from "@/components/payroll/timecard-lock-control";
import grid from "./timecard.module.css";
import { phoneGridCss, type GridColumn } from "./timecard-phone-grid";
import { isPhone, usePhoneLayout } from "@/lib/phone";
import { usePhoneBack } from "@/components/layout/phone-back";
import { shiftMeal } from "@/lib/shift-meal";
import { roundedHoursNote } from "@/lib/utils/hours-entry";
import { Overlay } from "@/components/ui/overlay";
import { Window, WindowBlock, WindowCard } from "@/components/ui/window";
import { byRoundedTime } from "@/lib/utils/punch-order";

/**
 * The Timecards workspace, as the portal design lays it out.
 *
 * <p>Two of the design's templates meet on this screen. The employee picker is
 * the list template — a toolbar carrying the view segments, the search box and
 * the record count, then the filters that are actually applied as chips you can
 * clear one at a time. The sheet beside it is the timesheet grid: two header
 * rows, a vertical rule between the punches and the hours the engine calculated
 * from them, and the grouped summary underneath.
 *
 * <p>The two live inside one full-height pane rather than stacked down a
 * scrolling page because the job here is comparing a row of hours against the
 * punches that produced it, and a picker that scrolls away takes the next
 * employee with it.
 *
 * <p>Nothing in here calculates. Every figure on screen is read back from the
 * segments and buckets the rules engine wrote; the editable cells queue changes
 * and Save Changes sends them. That separation is why a restyle of this file
 * cannot move a payroll number.
 */

// ─── Serialized prop types (dates as ISO strings) ────────────────────────────

type EmployeeListItem = {
  employeeId: string;
  name: string;
  employeeCode: string;
  wmsId?: string | null;
  department: string;
  siteId: string | null;
  siteName: string | null;
  isActive: boolean;
  /** Active, but on leave: the Employment filter's "On leave". */
  onLeave?: boolean;
  payType?: string | null;
  /** The day they started, "yyyy-MM-dd": no day before it is an absence. */
  startedOn?: string;
  /** Their last day if terminated, "yyyy-MM-dd": no day after it is an absence. */
  endedOn?: string | null;
  // optional period-dependent fields (present when loaded via batch payroll view)
  timesheetId?: string;
  status?: string;
  totalMinutes?: number;
  exceptionTypes?: string[];
};

type PayPeriodOption = {
  id: string;
  startDate: string;
  endDate: string;
  status: string;
};

type TimecardPunch = {
  id: string;
  punchType: string;
  roundedTime: string;
  source: string;
  /** On a clock in, its shift's pay code (shift-clock-in). */
  payCodeId?: string | null;
  /**
   * A pair Add time made from a number of hours: kept from 12:00 AM, so its
   * times are not ones anybody punched, and the timecard shows none.
   */
  hoursOnly?: boolean;
  /** Entered by the person viewing: typed in, or their correction (source MANUAL, approved by them). */
  enteredByYou?: boolean;
  /**
   * A supervisor's change to it waiting for HR (11/11): shown at its new time,
   * struck through for a removal, or, for one added, a punch not yet saved
   * (its id "edit:" and the change's).
   */
  submitted?: { kind: "add" | "change" | "remove"; itemId: string; was?: string; request?: boolean };
};

type TimecardSegment = {
  id: string;
  segmentType: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  segmentDate: string;
  payBucket: string;
  payBucketOverride: string | null;
  isPaid: boolean;
  leaveRequest?: {
    id: string;
    leaveType: {
      name: string;
      category: string;
      payCode: { id: string; code: number; label: string } | null;
    };
  } | null;
  payCode?: {
    id: string;
    code: number;
    label: string;
    /** Off: a code payroll does not pay (FMLA). The ADP file leaves it out. */
    isPaid?: boolean;
  } | null;
};

type PayCodeOption = {
  id: string;
  code: number;
  label: string;
};

type ReasonCodeOption = {
  id: string;
  code: string;
  label: string;
  color?: string | null;
};

type TimesheetNoteItem = {
  id: string;
  noteDate: string;
  note: string;
  createdById: string;
  createdByName: string | null;
  createdAt: string;
};

type LeaveTypeOption = {
  id: string;
  name: string;
  category: string;
  isPaid: boolean;
};

type TimecardException = {
  id: string;
  exceptionType: string;
  occurredAt: string;
};

type TimecardDetail = {
  timesheetId: string;
  status: string;
  otAuthorized: boolean;
  exceptionCount: number;
  exceptions: TimecardException[];
  payPeriod: { startDate: string; endDate: string; status: string };
  employee: {
    user: { name: string | null } | null;
    department: { name: string };
    employeeCode: string;
    wmsId: string | null;
    payRate: number | null;
    payType: string | null;
    startedOn: string;
    endedOn?: string | null;
    shift: { mealConfig: { autoDeduct?: boolean; minMealMinutes?: number; maxMealMinutes?: number; meals?: { workAtLeastHours: number; deductMinutes: number }[] } | null } | null;
    ruleSet: { overtimeRequiresAuth: boolean; allowTimesheetOtAuth: boolean; defaultPayCodeId: string | null };
  };
  punches: TimecardPunch[];
  segments: TimecardSegment[];
  mealWaivers: { id: string; segmentDate: string; reason: string | null }[];
  mealPremiumWaivers: { id: string; segmentDate: string; segmentStart: string }[];
  /** Holidays HR took off this timecard (ticket 84982). */
  holidayRemovals?: { holidayDate: string; reason: string; removedByName: string; removedAt: string }[];
  notes: TimesheetNoteItem[];
  dayReasons: { segmentDate: string; reasonCodeId: string; reasonCode: { id: string; code: string; label: string; color?: string | null } }[];
};

type PayFrequencyValue = "WEEKLY" | "BIWEEKLY" | "SEMIMONTHLY" | "MONTHLY";

const PAY_FREQUENCY_LABEL: Record<PayFrequencyValue, string> = {
  WEEKLY: "Weekly",
  BIWEEKLY: "Biweekly",
  SEMIMONTHLY: "Semimonthly",
  MONTHLY: "Monthly",
};

interface TimecardViewerProps {
  payPeriods: PayPeriodOption[];
  selectedPeriodId: string | null;
  employees: EmployeeListItem[];
  selectedEmployeeId: string | null;
  timecard: TimecardDetail | null;
  payFrequency: string;
  payCodes: PayCodeOption[];
  reasonCodes: ReasonCodeOption[];
  customStart?: string | null;
  customEnd?: string | null;
  sites: { id: string; name: string }[];
  selectedSiteId: string | null;
  departments: { id: string; name: string }[];
  selectedDepartmentId: string | null;
  /** The Agency filter's choices (lib/agency-options); none hides it. */
  agencies?: { id: string; name: string }[];
  /** The agencies picked; empty for everybody. */
  selectedAgencyIds?: string[];
  userRole: string;
  readOnly?: boolean;
  /**
   * A supervisor where the person's site lets supervisors edit timecards
   * (11/11): they change rows of regular hours as HR does, and Save sends the
   * changes to HR for approval instead of making them
   * (lib/timecards/supervisor-edits).
   */
  sendsForApproval?: boolean;
  /** A supervisor where the person's site does not (the timecard is read only to them). */
  supervisorEditsOff?: boolean;
  /** Supervisors' changes on this timecard waiting for HR, or turned down by HR. */
  editRequests?: EditRequestView[];
  /** May lock and unlock a single timecard (pay period managers). */
  canLockTimecards?: boolean;
  /** Waive a CA meal premium: HR and payroll (company-wide editors), not a Manager (11/16). */
  waivesMealPremiums?: boolean;
  /** Remove or restore a holiday on the timecard: HR and payroll, as above (ticket 84982). */
  removesHolidays?: boolean;
  /** The line under the page title, after the pay frequency: the headcount. */
  subtitle?: string;
  /** Page actions drawn at the end of the title row, after the pay period. */
  headerActions?: React.ReactNode;
  /**
   * The selected employee's time zone (their own, else their site's). Every time on the sheet is shown,
   * and every typed time read, in it, whoever is looking.
   */
  siteTimezone?: string | null;
  /** Why the timecard could not be loaded, or null: shown, and nothing can be added to it. */
  timecardLoadError?: string | null;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

export interface PunchPair {
  inPunch: TimecardPunch | null;
  outPunch: TimecardPunch | null;
}

/**
 * A day's rows: each clock in with its clock out, and a meal punched with
 * Start meal and End meal splits its shift's row in two, clock in to meal
 * start and meal end to clock out, as a meal clocked out and back in at the
 * kiosk already reads (ticket 84115: California HR reads the meal from the
 * rows). A meal start with no end after it, or one outside any shift, stays
 * a punch of its own in the opened day and in the Meal break column.
 */
export function buildPunchPairs(punches: TimecardPunch[]): PunchPair[] {
  const shifts = clockPairs(punches);
  const meals = punches
    .filter((p) => p.punchType === "MEAL_START" || p.punchType === "MEAL_END")
    .sort(byRoundedTime);
  const matched: [TimecardPunch, TimecardPunch][] = [];
  for (let i = 0; i < meals.length; i++) {
    if (meals[i].punchType === "MEAL_START" && meals[i + 1]?.punchType === "MEAL_END") {
      matched.push([meals[i], meals[i + 1]]);
      i++;
    }
  }
  if (matched.length === 0) return shifts;
  const at = (p: TimecardPunch) => new Date(p.roundedTime).getTime();
  const used = new Set<number>();
  const rows: PunchPair[] = [];
  for (const shift of shifts) {
    if (!shift.inPunch && !shift.outPunch) { rows.push(shift); continue; }
    const from = shift.inPunch ? at(shift.inPunch) : -Infinity;
    const to = shift.outPunch ? at(shift.outPunch) : Infinity;
    let open = shift.inPunch;
    matched.forEach(([start, end], k) => {
      if (used.has(k) || at(start) < from || at(end) > to) return;
      used.add(k);
      rows.push({ inPunch: open, outPunch: start });
      open = end;
    });
    rows.push({ inPunch: open, outPunch: shift.outPunch });
  }
  return rows;
}

const isMealPunch = (p: { punchType: string }) => p.punchType === "MEAL_START" || p.punchType === "MEAL_END";

/** Each clock in with the clock out after it. */
function clockPairs(punches: TimecardPunch[]): PunchPair[] {
  const clocks = punches
    .filter((p) => p.punchType === "CLOCK_IN" || p.punchType === "CLOCK_OUT")
    .sort(byRoundedTime);
  const pairs: PunchPair[] = [];
  let i = 0;
  while (i < clocks.length) {
    if (clocks[i].punchType === "CLOCK_IN") {
      const nextOutOffset = clocks.slice(i + 1).findIndex((p) => p.punchType === "CLOCK_OUT");
      if (nextOutOffset >= 0) {
        pairs.push({ inPunch: clocks[i], outPunch: clocks[i + 1 + nextOutOffset] });
        i = i + 1 + nextOutOffset + 1;
      } else {
        pairs.push({ inPunch: clocks[i], outPunch: null });
        i++;
      }
    } else {
      pairs.push({ inPunch: null, outPunch: clocks[i] });
      i++;
    }
  }
  return pairs.length > 0 ? pairs : [{ inPunch: null, outPunch: null }];
}

/** Parse a loose time string entered by the user into { hours (1–12), minutes }. */
function parseTimeInput(str: string): { hours: number; minutes: number } | null {
  const s = str.trim().replace(/\s/g, "");
  if (!s) return null;
  // "8:30" or "8:00"
  if (s.includes(":")) {
    const [hPart, mPart] = s.split(":");
    const h = parseInt(hPart, 10);
    const m = parseInt(mPart, 10);
    if (!isNaN(h) && !isNaN(m) && h >= 1 && h <= 12 && m >= 0 && m < 60) return { hours: h, minutes: m };
    return null;
  }
  // "830" → 8:30, "1230" → 12:30
  if (/^\d{3,4}$/.test(s)) {
    const m = parseInt(s.slice(-2), 10);
    const h = parseInt(s.slice(0, -2), 10);
    if (h >= 1 && h <= 12 && m >= 0 && m < 60) return { hours: h, minutes: m };
    return null;
  }
  // "8" → 8:00
  if (/^\d{1,2}$/.test(s)) {
    const h = parseInt(s, 10);
    if (h >= 1 && h <= 12) return { hours: h, minutes: 0 };
  }
  return null;
}

/**
 * A pay or reason code as a person reads it. Codes are the tenant's own data,
 * often typed in capitals ("REGULAR HOURS"), and printed as "0[REGULAR
 * HOURS]" they read as a system dump and were cut to "0[REGULA" in the grid.
 * All capital labels are put in sentence case, keeping the abbreviations
 * payroll uses as they are; a label with its own mixed case is left alone.
 */
const KEEP_UPPER = new Set(["PTO", "FMLA", "OT", "DT", "HR", "UTO", "ADP", "LOA", "STD", "LTD", "NJ", "NY", "CA", "GA", "PA", "CAN", "NL"]);
function readableLabel(label: string): string {
  if (label !== label.toUpperCase()) return label;
  return label
    .toLowerCase()
    .split(/\s+/)
    .map((w, i) =>
      KEEP_UPPER.has(w.toUpperCase()) ? w.toUpperCase() : i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w,
    )
    .join(" ");
}
/** The name on its own, for a cell. */
function payCodeName(pc: { label: string }): string {
  return readableLabel(pc.label);
}
/** The name with the code payroll exports it under, for a list to pick from. */
function payCodeOption(pc: { code: number; label: string }): string {
  return `${readableLabel(pc.label)} (${pc.code})`;
}
function reasonName(rc: { label: string }): string {
  return readableLabel(rc.label);
}

/**
 * A pay-code or reason-code dropdown inside the grid.
 *
 * <p>Amber while the pick is queued. This grid does not write on change — Save
 * Changes does — and a cell that looked identical before and after you chose a
 * code is how somebody walks away from a correction believing it landed.
 *
 * <p>Sized rather than full-width: four of these sit in a row with the punch
 * cells, and a select that filled its column would make the grid a wall of
 * boxes, which is the thing `.ta-cell` exists to avoid.
 */
function gridSelectStyle(pending: boolean, width: number): React.CSSProperties {
  // Quiet until touched (grid.ghostSelect draws the box on hover and focus):
  // a boxed dropdown on every row is what made the grid read as a
  // spreadsheet. A queued pick keeps its amber box, so it is never missed.
  return {
    width,
    height: 28,
    padding: "0 6px",
    boxSizing: "border-box",
    borderRadius: "var(--radius-s)",
    border: `1px solid ${pending ? "var(--stroke-warning)" : "transparent"}`,
    background: pending ? "var(--surface-warning)" : "transparent",
    font: "var(--type-body2)",
    cursor: "pointer",
  };
}

/** The grid's one header row: quiet, on the card's own white, one hairline under it. */
const GRID_HEAD: React.CSSProperties = {
  height: 36,
  background: "var(--surface-card)",
  color: "var(--text-tertiary)",
  borderBottom: "1px solid var(--stroke-divider)",
};

/**
 * The bare button a grid cell is made of: no chrome until the cursor is on it,
 * so a fortnight of rows reads as a column of times rather than a keyboard.
 *
 * <p>The hover fill comes from `.ta-hoverable` rather than a `hover:bg-*`
 * utility. These cells carry their colour inline from tokens, and an inline
 * style beats a utility class — the utility would have rendered a grid where no
 * time ever lit up under the cursor, on the one screen where knowing a cell is
 * editable is the whole point.
 */
// A time stays on one line ("6:49 AM", never "6:49" over "AM"), which a
// larger browser text size otherwise broke in the narrow clock columns.
const gridCellButtonClass = "ta-hoverable whitespace-nowrap rounded bg-transparent px-1 py-0.5";

/**
 * A punch time sitting in the grid.
 *
 * <p>Amber means an edit to it is queued and not yet written. That is the one
 * piece of state the grid must never lose: everything else on this screen is
 * read back from the database, and these are the cells that disagree with it.
 */
function punchCellStyle(pending: boolean, editable: boolean): React.CSSProperties {
  return {
    font: "var(--type-body1)",
    fontVariantNumeric: "tabular-nums",
    fontWeight: pending ? "var(--weight-medium)" : undefined,
    color: pending ? "var(--text-warning)" : "var(--text-primary)",
    border: 0,
    cursor: editable ? "pointer" : "default",
  };
}

/**
 * The views the design gives this screen, expressed as the timesheet statuses
 * behind them. A timecard is open until its pay period is locked.
 */
const VIEW_SEGMENTS: { value: string; label: string }[] = [
  { value: "ALL", label: "All" },
  { value: "OPEN", label: "Open" },
  { value: "LOCKED", label: "Locked" },
];

/** Every status, for the Status pill. */
const STATUS_FILTER_OPTIONS = [
  { id: "OPEN", name: "Open" },
  { id: "LOCKED", name: "Locked" },
];

const PAY_TYPE_FILTER_OPTIONS = [
  { id: "HOURLY", name: "Hourly" },
  { id: "SALARY", name: "Salary" },
];

const EXCEPTION_FILTER_OPTIONS = [
  { id: "ALL_EXCEPTIONS", name: "Has any exception" },
  { id: "MISSING_PUNCH", name: "Missed punch" },
  { id: "LONG_SHIFT", name: "Long shift" },
  { id: "SHORT_REST", name: "Short rest" },
  { id: "SHORT_BREAK", name: "Short break" },
  { id: "MISSED_MEAL", name: "Missed meal" },
  { id: "UNSCHEDULED_OT", name: "Unscheduled overtime" },
  { id: "CONSECUTIVE_DAYS", name: "Too many days in a row" },
  { id: "ABSENT", name: "Absent" },
  { id: "LATE_IN", name: "Late" },
  { id: "EARLY_OUT", name: "Left early" },
  { id: "SCAN_DISCREPANCY", name: "Scan discrepancy" },
];

// ─── Recalculate button ──────────────────────────────────────────────────────

function RecalculateButton({ timesheetId }: { timesheetId: string }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function handleRecalculate() {
    setError(null);
    startTransition(async () => {
      const result = await recalculateSegmentsAdmin({ timesheetId });
      if (!result.success) {
        setError((result as { success: false; error: string }).error);
        return;
      }
      // The save above already redraws this page (revalidatePath), so a refresh here only asked for it twice.
    });
  }

  return (
    <div className="flex items-center gap-2">
      <Button
        pending={isPending}
        hierarchy="secondary"
        size="sm"
        onClick={handleRecalculate}
        disabled={isPending}
        title="Work this timecard's hours out again from its punches"
        leadingIcon={
          <RefreshCw className={`h-3.5 w-3.5 ${isPending ? "animate-spin" : ""}`} />
        }
      >
        {isPending ? "Recalculating…" : "Recalculate hours"}
      </Button>
      {error && (
        <span style={{ font: "var(--type-body2)", color: "var(--text-error)" }}>{error}</span>
      )}
    </div>
  );
}


// ─── Summary Row Helper ─────────────────────────────────────────────────────

/**
 * One line of the grouped summary under the grid.
 *
 * <p>Only two figures are ever coloured — overtime and double time, and only
 * when they are non-zero. Those are the two numbers that cost money nobody
 * planned to spend; colouring the rest would make the row a rainbow and the
 * premiums stop standing out. The totals line takes the design's footer fill
 * instead of a colour, so it reads as a summary of the column rather than
 * another record in it.
 */
/** One labelled number on the line under the person's name. */
function PeriodFigure({ label, value, tone, strong = false }: { label: string; value: string; tone?: string; strong?: boolean }) {
  return (
    <span className={`${grid.figure} inline-flex items-baseline gap-1.5 whitespace-nowrap`}>
      <span>{label}</span>
      <span
        className="tabular"
        style={{
          color: tone ?? "var(--text-primary)",
          fontWeight: strong ? "var(--weight-semibold)" : "var(--weight-medium)",
        }}
      >
        {value}
      </span>
    </span>
  );
}

function SummaryRow({
  label,
  reg,
  ot,
  dt,
  total,
  rate,
  isBold,
  premium = 0,
  showPremium = false,
  unpaid = 0,
  showUnpaid = false,
  indent = false,
  subtotal = false,
}: {
  label: string;
  reg: number;
  ot: number;
  dt: number;
  total: number;
  rate: number | null;
  isBold?: boolean;
  /** A pay code line under its week's heading. */
  indent?: boolean;
  /** A week's own total, under its pay code lines. */
  subtotal?: boolean;
  /** Meal premium minutes: paid at the regular rate, but not hours worked, so outside Regular and Total hours. */
  premium?: number;
  showPremium?: boolean;
  /** Unpaid leave minutes: in Total hours, never in pay. */
  unpaid?: number;
  showUnpaid?: boolean;
}) {
  const fmt = (m: number) => minutesToHoursDecimal(m);
  const fmtMoney = (v: number) =>
    `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const regPay = rate ? (reg / 60) * rate : 0;
  const otPay = rate ? (ot / 60) * rate * 1.5 : 0;
  const dtPay = rate ? (dt / 60) * rate * 2 : 0;
  const premiumPay = rate ? (premium / 60) * rate : 0;
  const totalPay = regPay + otPay + dtPay + premiumPay;

  const cell: React.CSSProperties = {
    padding: "0 12px",
    height: isBold ? 40 : 34,
    font: "var(--type-body1)",
    fontVariantNumeric: "tabular-nums",
    textAlign: "right",
    color: isBold || subtotal ? "var(--text-primary)" : "var(--text-secondary)",
    fontWeight: isBold || subtotal ? "var(--weight-semibold)" : undefined,
  };
  const emphasis = (on: boolean, color: string): React.CSSProperties =>
    on ? { ...cell, color, fontWeight: "var(--weight-semibold)" } : cell;
  const strong: React.CSSProperties = {
    ...cell,
    color: "var(--text-primary)",
    fontWeight: "var(--weight-semibold)",
  };

  return (
    <tr
      style={
        isBold
          ? {
              background: "var(--surface-tertiary)",
              borderTop: "1px solid var(--stroke-secondary)",
            }
          : { borderTop: "1px solid var(--stroke-divider)" }
      }
    >
      <td style={{ ...cell, textAlign: "left", fontVariantNumeric: "normal", paddingLeft: indent ? 28 : 12 }}>{label}</td>
      {/* data-label: the caption each figure carries on a phone, where the
          summary is one labelled block per row (globals.css, .ta-rates). */}
      <td data-label="Regular" style={cell}>{reg > 0 ? fmt(reg) : "—"}</td>
      <td data-label="Overtime" style={emphasis(ot > 0, "var(--text-warning)")}>{ot > 0 ? fmt(ot) : "—"}</td>
      <td data-label="Double" style={emphasis(dt > 0, "var(--text-error)")}>{dt > 0 ? fmt(dt) : "—"}</td>
      {showUnpaid && <td data-label="Unpaid" style={cell}>{unpaid > 0 ? fmt(unpaid) : "—"}</td>}
      {showPremium && <td data-label="Meal premium" style={emphasis(premium > 0, "var(--text-warning)")}>{premium > 0 ? fmt(premium) : "—"}</td>}
      <td data-label="Total hours" style={isBold ? cell : strong}>{fmt(total)}</td>
      {rate !== null && (
        <>
          <td data-label="Rate" style={cell}>{fmtMoney(rate)}</td>
          <td data-label="Regular pay" style={cell}>{regPay > 0 ? fmtMoney(regPay) : "—"}</td>
          <td data-label="Overtime pay" style={cell}>{otPay > 0 ? fmtMoney(otPay) : "—"}</td>
          <td data-label="Double pay" style={cell}>{dtPay > 0 ? fmtMoney(dtPay) : "—"}</td>
          <td data-label="Total pay" style={isBold ? cell : strong}>{fmtMoney(totalPay)}</td>
        </>
      )}
    </tr>
  );
}

// ─── Inline punch edit cell (Excel-style: blur = save, Escape = cancel) ──────

function InlinePunchEdit({
  timeStr, amPm, error, isPending,
  onTimeChange, onAmPmToggle, onBlurSave, onCancel, onDelete,
}: {
  timeStr: string; amPm: "AM" | "PM"; error: string | null; isPending: boolean;
  onTimeChange: (v: string) => void; onAmPmToggle: () => void;
  onBlurSave: () => void; onCancel: () => void; onDelete?: (reason: string) => void;
}) {
  const deletingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [askingDelete, setAskingDelete] = useState(false);
  const [deleteReason, setDeleteReason] = useState("");
  // Refocus the input whenever a validation error appears so the user can correct without re-clicking
  useEffect(() => {
    if (error) inputRef.current?.focus();
  }, [error]);
  return (
    <div className="flex flex-col gap-0.5">
      <div className={`${grid.punchEdit} flex items-center gap-1`}>
        {/* .ta-cell is the design's grid cell: quiet until you touch it, so a
            week of rows reads as times rather than as a wall of boxes. The
            explicit width overrides the class's 100%, which would otherwise
            stretch the field across the column. */}
        <input
          ref={inputRef}
          value={timeStr}
          onChange={(e) => onTimeChange(e.target.value)}
          onBlur={() => { if (!deletingRef.current) onBlurSave(); deletingRef.current = false; }}
          onKeyDown={(e) => {
            if (e.key === "Escape") { e.preventDefault(); onCancel(); }
            if (e.key === "Enter")  { e.preventDefault(); (e.target as HTMLInputElement).blur(); }
          }}
          autoFocus
          placeholder="8:30"
          className="ta-cell"
          style={{ width: 70, minWidth: 0, height: 24, borderColor: "var(--stroke-accent)" }}
        />
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onAmPmToggle}
          style={{
            height: 24,
            padding: "0 6px",
            border: "1px solid var(--stroke-default)",
            borderRadius: "var(--radius-s)",
            background: "var(--surface-card)",
            color: "var(--text-primary)",
            font: "var(--type-button2)",
            cursor: "pointer",
          }}
        >
          {amPm}
        </button>
        {onDelete && (
          <button
            type="button"
            disabled={isPending}
            onMouseDown={() => { deletingRef.current = true; }}
            onClick={() => {
              deletingRef.current = false;
              setAskingDelete(true);
            }}
            className="rounded p-0.5 disabled:opacity-40"
            style={{ color: "var(--icon-error)", background: "transparent", border: 0, cursor: "pointer" }}
            title="Remove punch"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        )}
      </div>
      {error && (
        <span style={{ font: "var(--type-caption1)", color: "var(--text-error)" }}>{error}</span>
      )}
      {askingDelete && onDelete &&
        floatingPortal(
          <ConfirmDialog
            title="Remove this punch?"
            confirmLabel="Remove punch"
            hint="This cannot be undone."
            confirmDisabled={!deleteReason.trim()}
            onCancel={() => { setAskingDelete(false); setDeleteReason(""); }}
            onConfirm={() => {
              const reason = deleteReason.trim();
              if (!reason) return;
              setAskingDelete(false);
              setDeleteReason("");
              onDelete(reason);
            }}
          >
            <p>The punch is taken off this timecard and the hours are worked out again.</p>
            <Textarea
              label="Reason"
              required
              rows={2}
              maxLength={500}
              value={deleteReason}
              onChange={(e) => setDeleteReason(e.target.value)}
              placeholder="For example: badge scanned twice"
              hint="Kept with the punch history."
            />
          </ConfirmDialog>
        )}
    </div>
  );
}

/**
 * A panel that drops from its button on a computer and opens as a sheet on
 * a phone, drawn at the page root (over a dimmed page) so the list's own
 * layer cannot hold it under the tab bar. The panel itself carries ta-sheet.
 */
function inPlaceOrSheet(panel: React.ReactNode, scrimClass: string) {
  if (!isPhone()) return panel;
  return <Overlay className={`ta-sheet-scrim flex ${scrimClass}`} style={{ background: "var(--wms-overlay-modal)" }}>
      {panel}
    </Overlay>;
}

// ─── Component ───────────────────────────────────────────────────────────────

export function TimecardViewer({
  payPeriods,
  selectedPeriodId,
  employees,
  selectedEmployeeId,
  timecard,
  payFrequency,
  payCodes,
  reasonCodes,
  customStart,
  customEnd,
  sites,
  selectedSiteId,
  departments,
  selectedDepartmentId,
  agencies = [],
  selectedAgencyIds = NO_AGENCIES,
  userRole,
  readOnly = false,
  sendsForApproval = false,
  supervisorEditsOff = false,
  editRequests = [],
  canLockTimecards = false,
  waivesMealPremiums = true,
  removesHolidays = false,
  subtitle,
  headerActions,
  siteTimezone,
  timecardLoadError = null,
}: TimecardViewerProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  // While this screen's next page loads: another person fades only the
  // timecard; another site, department or period fades the list too.
  // Leaving for another page fades nothing, as everywhere else.
  const navTarget = useNavigationTarget();
  const navUrl =
    navTarget?.startsWith("/payroll/timecards") &&
    new URL(navTarget, "http://x").search.slice(1) !== searchParams.toString() // not already here
      ? new URL(navTarget, "http://x")
      : null;
  const navSame = (k: string) => navUrl?.searchParams.get(k) === searchParams.get(k);
  // Picking a person sends their id and leaves the period out of the address.
  const navPerson =
    navUrl !== null &&
    !!navUrl.searchParams.get("employeeId") &&
    !navSame("employeeId") &&
    navSame("siteId") &&
    navSame("departmentId") &&
    navSame("agency") &&
    (!navUrl.searchParams.has("periodId") || navSame("periodId")) &&
    !navUrl.searchParams.has("customStart");

  /**
   * On a phone, whose timecard is showing instead of the list of people.
   *
   * <p>A phone shows the list and the timecard one after the other
   * (timecard.module.css, "Phones"). The page always has somebody selected,
   * the first person when the address names nobody, so the list is where a
   * phone starts unless the address asked for a person: a "View timecard"
   * link from Exceptions opens on that timecard.
   */
  const [phoneFor, setPhoneFor] = useState<string | null>(() => {
    const asked = searchParams.get("employeeId");
    return asked && asked === selectedEmployeeId ? asked : null;
  });
  const phoneView = phoneFor === null ? "list" : phoneFor === selectedEmployeeId ? "card" : "loading";
  const phone = usePhoneLayout();
  // The way back to the list is the top bar's, as in any phone app.
  usePhoneBack(phone && phoneView !== "list" ? "Timecards" : null, () => backToList());
  /** Where the list was scrolled to, so coming back lands there. */
  const listScroll = useRef(0);
  const scrollAfterSwitch = useRef<number | null>(null);
  const pageScroller = () => document.querySelector<HTMLElement>("main.ta-page-scroll");
  useLayoutEffect(() => {
    if (scrollAfterSwitch.current === null) return;
    pageScroller()?.scrollTo({ top: scrollAfterSwitch.current });
    scrollAfterSwitch.current = null;
  }, [phoneView]);

  // Times are the employee's site time, as the clock showed them, not the
  // viewer's: a 7:30 AM clock-in in California reads 7:30 AM in New Jersey.
  // atSite turns a stored moment into that wall clock time for showing and
  // editing; toMoment turns an edited wall clock time back before saving.
  const siteTz = siteTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const atSite = (iso: string) => toSiteClock(parseISO(iso), siteTz);
  const toMoment = (clock: Date) => fromSiteClock(clock, siteTz);
  const viewerTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zoneNote = `Times in ${timeZoneAbbrev(siteTz)}${siteTz !== viewerTz ? " (employee's time)" : ""}`;
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [exceptionFilter, setExceptionFilter] = useState("ALL");
  const [payTypeFilter, setPayTypeFilter] = useState("ALL");
  // Who the list shows by employment: Active and On leave to start with, as
  // "Active employees only" did, with Inactive a tick away. None ticked is
  // everybody.
  const [employment, setEmployment] = useState<Employment[]>(DEFAULT_EMPLOYMENT);
  const employmentChanged = !sameEmployment(employment, DEFAULT_EMPLOYMENT);
  const [isPending, startTransition] = useTransition();
  const [pendingPayCodes, setPendingPayCodes] = useState<Map<string, string>>(new Map());
  const [pendingReasonCodes, setPendingReasonCodes] = useState<Map<string, string>>(new Map());
  const [pendingPunchEdits, setPendingPunchEdits] = useState<Map<string, Date>>(new Map());
  const [pendingNewPunches, setPendingNewPunches] = useState<Array<{ dayKey: string; pairIndex: number; punchType: "CLOCK_IN" | "CLOCK_OUT"; punchDate: Date }>>([]);
  const [pendingWaiverToggles, setPendingWaiverToggles] = useState<Set<string>>(new Set());
  // Holiday days to remove or restore on Save ("yyyy-MM-dd"); each toggles
  // the day's saved state (ticket 84982).
  const [pendingHolidayToggles, setPendingHolidayToggles] = useState<Set<string>>(new Set());
  // Map<segmentStart (ISO), segmentDate (yyyy-MM-dd)>
  const [pendingPremiumWaiverToggles, setPendingPremiumWaiverToggles] = useState<Map<string, string>>(new Map());
  // Punches a supervisor removes, sent to HR with the rest on Save.
  const [pendingRemovals, setPendingRemovals] = useState<Set<string>>(new Set());
  const [pendingDeletions, setPendingDeletions] = useState<Array<{ punchIds: string[]; dayKey: string; inTime: string | null; outTime: string | null }>>([]);
  // Why the queued corrections and removals were made, asked once in the save
  // bar and kept with each of them. Required whenever one is waiting.
  const [changeReason, setChangeReason] = useState("");
  const [pendingHoursEntries, setPendingHoursEntries] = useState<Array<{ dayKey: string; hours: number; payCodeId?: string }>>([]);

  // ── Pay period navigation helpers ─────────────────────────────────────
  const sortedPeriods = [...payPeriods].sort(
    (a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime()
  );
  const currentIndex = sortedPeriods.findIndex(
    (pp) => pp.id === selectedPeriodId
  );
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex < sortedPeriods.length - 1;

  // A period's last calendar day. Weekly and bi-weekly periods store the day
  // after it, semi-monthly and monthly ones the day itself, so taking a day
  // off every end date dropped the last day of every monthly period.
  const lastDayOf = (endDate: string) => periodLastDay(endDate, payFrequency as PayFrequency);

  // Find "current" pay period (the one containing today, at the site)
  const today = toSiteClock(new Date(), siteTz);
  today.setHours(0, 0, 0, 0);
  const currentPeriod = sortedPeriods.find((pp) => {
    const start = parseUtcDate(pp.startDate);
    return today >= start && today <= lastDayOf(pp.endDate);
  });

  // Month/year picker
  const [showCalendar, setShowCalendar] = useState(false);
  const [pickerYear, setPickerYear] = useState(() => {
    const sel = sortedPeriods.find((pp) => pp.id === selectedPeriodId);
    return sel ? parseUtcDate(sel.startDate).getFullYear() : new Date().getFullYear();
  });
  const calendarRef = useRef<HTMLDivElement>(null);
  // On a phone the month picker is a sheet drawn at the page root, outside calendarRef.
  const monthSheetRef = useRef<HTMLDivElement>(null);

  // All unique "YYYY-MM" keys that have at least one pay period
  const allMonthKeys = [...new Set(
    sortedPeriods.flatMap((pp) => {
      const keys: string[] = [];
      const s = parseUtcDate(pp.startDate);
      const e = parseUtcDate(pp.endDate);
      const cur = new Date(s.getFullYear(), s.getMonth(), 1);
      const end = new Date(e.getFullYear(), e.getMonth(), 1);
      while (cur <= end) {
        keys.push(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, "0")}`);
        cur.setMonth(cur.getMonth() + 1);
      }
      return keys;
    })
  )].sort();

  const monthsWithPeriods = new Set(
    allMonthKeys
      .filter((k) => k.startsWith(`${pickerYear}-`))
      .map((k) => parseInt(k.slice(5, 7)) - 1)
  );

  const selectedPp = sortedPeriods.find((pp) => pp.id === selectedPeriodId);
  const selectedMonthYear = selectedPp ? parseUtcDate(selectedPp.startDate).getFullYear() : -1;
  const selectedMonthIdx  = selectedPp ? parseUtcDate(selectedPp.startDate).getMonth() : -1;

  function handleMonthSelect(monthIdx: number) {
    const monthStart = new Date(pickerYear, monthIdx, 1);
    const monthEnd   = new Date(pickerYear, monthIdx + 1, 0);
    const match =
      sortedPeriods.find((pp) => {
        const s = parseUtcDate(pp.startDate);
        return s.getFullYear() === pickerYear && s.getMonth() === monthIdx;
      }) ??
      sortedPeriods.find((pp) => {
        const s = parseUtcDate(pp.startDate);
        const e = parseUtcDate(pp.endDate);
        return s <= monthEnd && e >= monthStart;
      });
    if (match) navigate(selectedEmployeeId, match.id);
    setShowCalendar(false);
  }

  // The Filters panel, closed by a click anywhere outside it.
  const [showFilters, setShowFilters] = useState(false);
  const filtersRef = useRef<HTMLDivElement>(null);
  // On a phone the panel is a sheet drawn at the page root, outside filtersRef.
  const filterPanelRef = useRef<HTMLDivElement>(null);
  // A press on a dropdown's list, or in a window opened from the sheet (the
  // Agency list on a phone), is not outside it: those are drawn at the page
  // root, and taking them for outside made every filter pick do nothing
  // (ticket 79224). See floating-layer.tsx.
  useOutsidePress({ open: showFilters, inside: [filtersRef, filterPanelRef], onOutside: () => setShowFilters(false), escape: true });

  // Close calendar when clicking outside
  useOutsidePress({ open: showCalendar, inside: [calendarRef, monthSheetRef], onOutside: () => setShowCalendar(false) });

  // Expandable rows
  const [expandedDays, setExpandedDays] = useState<Set<string>>(new Set());
  // The day last opened on this timecard: Add time starts there, not on today.
  // Opened on Eddie Marin's 11/23, it offered 12/04 and the time was refused
  // as overlapping Friday's punches (ticket 84115).
  const [lastOpenedDay, setLastOpenedDay] = useState<string | null>(null);

  // New entry row (always-visible blank row at table bottom)
  const [newEntryDate, setNewEntryDate] = useState(() => format(toSiteClock(new Date(), siteTz), "yyyy-MM-dd"));
  const [newEntryMode, setNewEntryMode] = useState<"time" | "hours">("time");
  const [newInTimeStr, setNewInTimeStr] = useState("");
  const [newInAmPm, setNewInAmPm] = useState<"AM" | "PM">("AM");
  const [newOutTimeStr, setNewOutTimeStr] = useState("");
  const [newOutAmPm, setNewOutAmPm] = useState<"AM" | "PM">("PM");
  const [newEntryHours, setNewEntryHours] = useState("");
  const [newEntryPayCodeId, setNewEntryPayCodeId] = useState("");
  const [newEntryReasonCodeId, setNewEntryReasonCodeId] = useState("");
  const [newEntryNote, setNewEntryNote] = useState("");
  const [newEntryError, setNewEntryError] = useState<string | null>(null);

  // Punch editing / adding
  const [addingPunch, setAddingPunch] = useState<{ dayKey: string; pairIndex: number; punchType: "CLOCK_IN" | "CLOCK_OUT"; pairedTime: Date | null } | null>(null);
  const [editingPunchId, setEditingPunchId] = useState<string | null>(null);
  const [editTimeStr, setEditTimeStr] = useState("");
  const [editAmPm, setEditAmPm] = useState<"AM" | "PM">("AM");
  const [editOriginalDate, setEditOriginalDate] = useState<Date | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  const [actionError, setActionError] = useState<string | null>(null);

  // Meal waiver
  const [waiverError, setWaiverError] = useState<string | null>(null);

  // Add entry
  const [addEntryDay, setAddEntryDay] = useState<string | null>(null);
  const [showAddEntryModal, setShowAddEntryModal] = useState(false);
  const [leaveTypes, setLeaveTypes] = useState<LeaveTypeOption[]>([]);

  // Notes modal
  const [noteDay, setNoteDay] = useState<string | null>(null);
  const [noteText, setNoteText] = useState("");
  const noteFieldRef = useRef<HTMLElement>(null);
  const [noteSaving, setNoteSaving] = useState(false);

  // Manual hours inline editor
  const [editingHours, setEditingHours] = useState<{ dayKey: string; value: string } | null>(null);
  const [hoursError, setHoursError] = useState<string | null>(null);

  // Summary
  // By pay code first: how the hours will be paid, with the period's totals
  // on its last line. The bare Totals view repeated that last line alone.
  const [summaryGroupBy, setSummaryGroupBy] = useState<"week" | "paycode">("paycode");

  // Employee pay rate for summary calculations
  const rate = timecard?.employee.payRate ?? null;

  // The period's hours, for the line under the person's name and the
  // Summary's Totals row, worked out once so the two always agree. Days
  // with a missed punch are left out, as the Summary always has: their
  // hours are not real until the punch is fixed.
  const missedPunchDays = missedPunchDaysOf(timecard?.exceptions ?? [], siteTz);
  // Unpaid leave in the period (on days not left out for a missed punch): the
  // summary then shows an Unpaid column, so every coded hour is accounted for.
  const hasUnpaidLeave = (timecard?.segments ?? []).some(
    (s) => !s.isPaid && (s.segmentType === "LEAVE" || s.segmentType === "HOLIDAY") && s.durationMinutes > 0 &&
      !missedPunchDays.has(format(parseUtcDate(s.segmentDate), "yyyy-MM-dd")),
  );
  // The same count every other screen and report makes (lib/payroll/timecard-hours).
  const periodTotals = timecardHours(
    (timecard?.segments ?? []).map((s) => ({ ...s, payCodeIsPaid: s.payCode?.isPaid ?? null })),
    missedPunchDays,
  );

  // Reset state when employee changes
  useEffect(() => {
    setExpandedDays(new Set());
    setLastOpenedDay(null);
    setEditingPunchId(null);
    setEditError(null);
    setWaiverError(null);
    setAddEntryDay(null);
    setShowAddEntryModal(false);
    setNoteDay(null);
    setNoteText("");
    setNoteSaving(false);
    setPendingPayCodes(new Map());
    setPendingReasonCodes(new Map());
    setPendingPunchEdits(new Map());
    setPendingNewPunches([]);
    setPendingWaiverToggles(new Set());
    setPendingHolidayToggles(new Set());
    setPendingDeletions([]);
    setEditingHours(null);
    setHoursError(null);
    setNewEntryMode("time");
    setNewEntryHours("");
  }, [timecard?.timesheetId]);

  // An inactive employee's timecards are closed to changes, and none is made
  // for them; the server refuses either way (inactive-timecards).
  const selectedInactive = employees.find((e) => e.employeeId === selectedEmployeeId)?.isActive === false;
  const canChange = !readOnly && !selectedInactive && !timecardLoadError && (timecard
    ? (timecard.status !== "LOCKED" && timecard.status !== "PAYROLL_APPROVED")
    : (!!selectedEmployeeId && !!selectedPeriodId));
  // Every change on the timecard; or, for a supervisor where the person's
  // site allows it, changes on rows of regular hours that go to HR for
  // approval (canSend), the first of them making the timecard if there is
  // none yet, in an open period.
  const canEdit = canChange && !sendsForApproval;
  const canSend = canChange && sendsForApproval && (!!timecard || payPeriods.find((pp) => pp.id === selectedPeriodId)?.status === "OPEN");
  const canAddTime = canEdit || (canSend && (timecard?.status ?? "OPEN") === "OPEN");
  const addTimePeriod = timecard?.payPeriod ?? payPeriods.find((pp) => pp.id === selectedPeriodId);
  const addTimeMin = format(parseUtcDate(addTimePeriod?.startDate ?? new Date().toISOString()), "yyyy-MM-dd");
  const storedEnd = format(parseUtcDate(addTimePeriod?.endDate ?? new Date().toISOString()), "yyyy-MM-dd");
  const todayKey = format(toSiteClock(new Date(), siteTz), "yyyy-MM-dd");
  // The period's own last day (a weekly period stores the day after it), for
  // everyone: an editor's limit was the stored end, so on a past week Add time
  // opened on the day after it, off the grid, and the hours saved there
  // seemed not to save (Tony, 11/19). A supervisor goes no later than today.
  const lastDayKey = addTimePeriod ? format(lastDayOf(addTimePeriod.endDate), "yyyy-MM-dd") : storedEnd;
  const addTimeMax = canEdit ? lastDayKey : todayKey < lastDayKey ? todayKey : lastDayKey;
  const regularCode = payCodes.find((pc) => pc.id === timecard?.employee.ruleSet?.defaultPayCodeId);
  // What a supervisor may send HR (lib/timecards/supervisor-edit-rules):
  // rows of regular hours (a shift's code is on its clock in), today or
  // before, not a day HR put another code on.
  const regularCodeId = timecard?.employee.ruleSet?.defaultPayCodeId ?? null;
  const onRegularCode = (clockIn: TimecardPunch | null | undefined): boolean => !clockIn?.payCodeId || clockIn.payCodeId === regularCodeId;
  const siteDay = (at: Date | string) => format(toSiteClock(new Date(at), siteTz), "yyyy-MM-dd");
  const rows: RowPunch[] = (timecard?.punches ?? []).map((p) => ({ id: p.id, punchType: p.punchType, roundedTime: new Date(p.roundedTime), payCodeId: p.payCodeId ?? null }));
  // A day with hours (or a day marker) on another code than regular hours:
  // PTO, FMLA, Salary, a code HR put on the day. It is that code's day.
  const codedDayKeys = new Set(
    (timecard?.segments ?? [])
      .filter((s) => (s.segmentType === "WORK" || s.segmentType === "LEAVE") && s.payCode && s.payCode.id !== regularCodeId && !(regularCodeId === null && s.payCode.code === 0))
      .map((s) => s.segmentDate.slice(0, 10)),
  );
  // Days with a shift or a code on another pay code: no meal waiver there.
  const otherCodeDayKeys = new Set([
    ...codedDayKeys,
    ...(timecard?.punches ?? []).filter((p) => p.punchType === "CLOCK_IN" && !onRegularCode(p)).map((p) => siteDay(p.roundedTime)),
  ]);
  // Hours entered with Add time (hoursOnly): no clock times to show, and
  // removed and added again to change (the row's bin), not retimed.
  const hoursEntryCell = (
    <span title="Hours entered with Add time, not clock times. To change them, remove the entry and add it again." style={{ color: "var(--text-disabled)" }}>—</span>
  );

  // Supervisors' changes waiting for HR, drawn on the grid where they go.
  const waitingItems = editRequests.filter((r) => r.status === "PENDING").flatMap((r) => r.items.filter((i) => i.status === "PENDING"));
  const waitingDays = new Set(waitingItems.map((i) => i.day));
  const displayPunches: TimecardPunch[] = (() => {
    if (!timecard) return [];
    const onPunch = new Map(waitingItems.filter((i) => i.punchId && (i.kind === "CHANGE_PUNCH" || i.kind === "REMOVE_PUNCH")).map((i) => [i.punchId!, i]));
    const shown = timecard.punches.map((p): TimecardPunch => {
      const i = onPunch.get(p.id);
      if (!i) return p;
      return i.kind === "CHANGE_PUNCH"
        ? { ...p, roundedTime: i.at!, submitted: { kind: "change", itemId: i.id, was: p.roundedTime } }
        : { ...p, submitted: { kind: "remove", itemId: i.id } };
    });
    const added = waitingItems.flatMap((i): TimecardPunch[] => {
      const pseudo = (id: string, punchType: string, at: string, request = false): TimecardPunch => ({ id, punchType, roundedTime: at, source: "MANUAL", submitted: { kind: "add", itemId: i.id, request } });
      if ((i.kind === "ADD_PUNCH" || i.kind === "APPROVE_REQUEST") && i.at && i.punchType) return [pseudo(`edit:${i.id}`, i.punchType, i.at, i.kind === "APPROVE_REQUEST")];
      if (i.kind === "ADD_PAIR" && i.at && i.endAt) return [pseudo(`edit:${i.id}:in`, "CLOCK_IN", i.at), pseudo(`edit:${i.id}:out`, "CLOCK_OUT", i.endAt)];
      return [];
    });
    return [...shown, ...added].sort(byRoundedTime);
  })();
  const asRow = (p: TimecardPunch): RowPunch => ({ id: p.id, punchType: p.punchType, roundedTime: new Date(p.roundedTime), payCodeId: p.payCodeId ?? null });
  /** Why a supervisor can't move this punch to `at`, or null. */
  const sendRefusal = (p: TimecardPunch, at: Date): string | null => punchChangeRefusal({
    punch: p.submitted?.kind === "add" ? undefined : rows.find((r) => r.id === p.id),
    landing: [at],
    days: [siteDay(at)],
    punches: rows,
    regularCodeId,
    today: todayKey,
    codedDays: codedDayKeys,
  });
  const supervisorMay = (p: TimecardPunch): boolean =>
    canSend && !p.hoursOnly && p.submitted?.kind !== "remove" && !p.submitted?.request && !pendingRemovals.has(p.id) &&
    siteDay(p.roundedTime) <= todayKey && (p.submitted?.kind === "add" || onRegularRowRule(asRow(p), rows, regularCodeId));
  const canChangePunch = (p: TimecardPunch): boolean => !!canEdit || supervisorMay(p);
  const canRemovePunch = (p: TimecardPunch): boolean => !!canEdit || supervisorMay(p);
  const canAddOnDay = (dayKey: string): boolean => !!canEdit || (canSend && dayKey <= todayKey && !codedDayKeys.has(dayKey));
  const canWaiveMeal = (dayKey: string): boolean => !!canEdit || (canSend && dayKey <= todayKey && !otherCodeDayKeys.has(dayKey));
  /** A punch's cell: orange while unsaved, blue while waiting for HR, struck through when removed. */
  const punchStyle = (p: TimecardPunch): React.CSSProperties => ({
    ...punchCellStyle(pendingPunchEdits.has(p.id), canChangePunch(p)),
    ...(p.submitted && !pendingPunchEdits.has(p.id) ? { color: "var(--text-accent)", fontWeight: "var(--weight-medium)" } : {}),
    ...(pendingRemovals.has(p.id) || p.submitted?.kind === "remove" ? { textDecoration: "line-through" } : {}),
  });
  const punchTitle = (p: TimecardPunch): string | undefined =>
    pendingRemovals.has(p.id) ? "Removed when you save"
      : p.submitted?.kind === "remove" ? "Removal waiting for approval"
      : p.submitted?.kind === "change" ? `Waiting for approval (was ${format(atSite(p.submitted.was!), "h:mm a")})`
      : p.submitted ? "Waiting for approval"
      : isMealPunch(p) ? PUNCH_TYPE_LABEL[p.punchType as PunchTypeValue]
      : undefined;
  /** A meal punch on a row (a shift split by its meal) reads as one, not as a clock in or out. */
  const mealMark = (p: TimecardPunch) =>
    isMealPunch(p) ? <UtensilsCrossed aria-label={PUNCH_TYPE_LABEL[p.punchType as PunchTypeValue]} className="ml-1 inline h-3 w-3 shrink-0 align-[-1px]" style={{ color: "var(--icon-tertiary)" }} /> : null;

  const canDeleteManual =
    !!canEdit &&
    ["HR_ADMIN", "SYSTEM_ADMIN", "SUPER_ADMIN"].includes(userRole);

  const filteredEmployees = employees.filter((emp) => {
    // Text search
    const q = search.toLowerCase();
    const matchesSearch =
      emp.name.toLowerCase().includes(q) ||
      emp.employeeCode.toLowerCase().includes(q) ||
      (emp.wmsId ?? "").toLowerCase().includes(q) ||
      emp.department.toLowerCase().includes(q);
    if (!matchesSearch) return false;

    // Employment: active, on leave, inactive.
    if (employment.length > 0 && !employment.includes(employmentOf(emp))) return false;

    // Pay type filter
    if (payTypeFilter === "HOURLY" && emp.payType !== "HOURLY") return false;
    if (payTypeFilter === "SALARY" && emp.payType !== "SALARY") return false;

    // Status filter (only applies when period-dependent data is present)
    const empStatus = emp.status ?? "OPEN";
    if (statusFilter === "LOCKED" && empStatus !== "LOCKED") return false;
    if (statusFilter === "OPEN" && empStatus === "LOCKED") return false;

    // Exception filter (only applies when period-dependent data is present)
    const empExceptions = emp.exceptionTypes ?? [];
    if (exceptionFilter === "ALL_EXCEPTIONS" && empExceptions.length === 0) return false;
    if (exceptionFilter !== "ALL" && exceptionFilter !== "ALL_EXCEPTIONS" && !empExceptions.includes(exceptionFilter)) return false;

    return true;
  });

  function navigate(
    employeeId?: string | null,
    periodId?: string | null,
    sid: string | null = selectedSiteId,
    did: string | null = selectedDepartmentId,
    aids: readonly string[] = selectedAgencyIds,
  ) {
    if (holdForUnsaved(() => navigate(employeeId, periodId, sid, did, aids))) return;
    const params = new URLSearchParams();
    const eid = employeeId ?? selectedEmployeeId;
    if (eid) params.set("employeeId", eid);
    if (periodId) params.set("periodId", periodId);
    if (sid) params.set("siteId", sid);
    if (did) params.set("departmentId", did);
    if (aids.length) params.set("agency", agencyParam(aids));
    router.push(`/payroll/timecards?${params.toString()}`);
  }

  /** A person tapped in the list. On a phone it also opens their timecard. */
  function openEmployee(employeeId: string) {
    if (isPhone()) {
      listScroll.current = pageScroller()?.scrollTop ?? 0;
      scrollAfterSwitch.current = 0;
      setPhoneFor(employeeId);
      if (employeeId === selectedEmployeeId) return;
    }
    // On the period on screen: without it the page went back to today's, whose
    // list leaves out someone terminated before it, and opened somebody else.
    navigate(employeeId, selectedPeriodId);
  }

  function backToList() {
    // Unsaved edits would otherwise ride along, unseen, to the next person.
    if (holdForUnsaved(backToList)) return;
    scrollAfterSwitch.current = listScroll.current;
    setPhoneFor(null);
  }

  function navigateCustomRange(start: Date, end: Date) {
    if (holdForUnsaved(() => navigateCustomRange(start, end))) return;
    const params = new URLSearchParams();
    params.set("customStart", format(start, "yyyy-MM-dd"));
    params.set("customEnd", format(end, "yyyy-MM-dd"));
    if (selectedEmployeeId) params.set("employeeId", selectedEmployeeId);
    if (selectedPeriodId) params.set("periodId", selectedPeriodId);
    if (selectedSiteId) params.set("siteId", selectedSiteId);
    if (selectedDepartmentId) params.set("departmentId", selectedDepartmentId);
    if (selectedAgencyIds.length) params.set("agency", agencyParam(selectedAgencyIds));
    router.push(`/payroll/timecards?${params.toString()}`);
    setShowCalendar(false);
  }

  // Build daily data from timecard — use custom range if provided, else full pay period.
  // For the active pay period (today falls within it), only generate rows up to today
  // so future days don't appear until they arrive — except future dates that already
  // have segments (e.g. approved leave) which are pulled forward and shown immediately.
  const customStartDate = customStart ? new Date(customStart + "T12:00:00") : null;
  const customEndDate = customEnd ? new Date(customEnd + "T12:00:00") : null;
  const days = (() => {
    let periodStart: Date;
    let periodEnd: Date;

    if (timecard) {
      periodStart = customStartDate ?? parseUtcDate(timecard.payPeriod.startDate);
      periodEnd = customEndDate ?? lastDayOf(timecard.payPeriod.endDate);
    } else if (selectedPeriodId && selectedEmployeeId) {
      // No timesheet yet — still build the day grid so absent days render
      const period = sortedPeriods.find((p) => p.id === selectedPeriodId);
      if (!period) return null;
      periodStart = parseUtcDate(period.startDate);
      periodEnd = lastDayOf(period.endDate);
    } else {
      return null;
    }

    const todayMidnight = new Date(today);
    // Salaried: the whole period, which their pre-filled salary hours cover, so
    // non-working days (e.g. Saturday) still appear. Everyone else: up to today,
    // and after it only the days that already have something on them (time off
    // HR has entered ahead, say), which are appended below. Any future entry used
    // to open the whole rest of the period, empty days and all.
    const isSalaried = timecard?.employee.payType === "SALARY";
    const effectiveEnd =
      isSalaried
        ? periodEnd
        : !customStartDate && !customEndDate && todayMidnight >= periodStart && todayMidnight < periodEnd
        ? todayMidnight
        : periodEnd;
    // Guard: if period hasn't started yet, nothing to show
    if (effectiveEnd < periodStart) return [];
    const baseDays = eachDayOfInterval({ start: periodStart, end: effectiveEnd });
    // Append dates beyond effectiveEnd that have segments: late entries inside the
    // period, and the morning after its last day, where an overnight shift that
    // started on the last day ends (the shift stays whole on this timecard).
    const extraLimit = format(customEndDate ? periodEnd : addDays(periodEnd, 1), "yyyy-MM-dd");
    if (timecard) {
      const baseDayStrs = new Set(baseDays.map((d) => format(d, "yyyy-MM-dd")));
      const futureDayStrs = new Set(
        timecard.segments
          .map((s) => format(parseUtcDate(s.segmentDate), "yyyy-MM-dd"))
          .filter((ds) => !baseDayStrs.has(ds) && ds > format(effectiveEnd, "yyyy-MM-dd") && ds <= extraLimit)
      );
      const futureDays = Array.from(futureDayStrs).sort().map((ds) => parseISO(ds));
      if (futureDays.length > 0) return [...baseDays, ...futureDays];
    }
    return baseDays;
  })();

  function segmentsForDay(day: Date): TimecardSegment[] {
    if (!timecard) return [];
    const dayStr = format(day, "yyyy-MM-dd");
    return timecard.segments.filter(
      (s) => format(parseUtcDate(s.segmentDate), "yyyy-MM-dd") === dayStr
    );
  }

  // A clock out after midnight that ends a shift the hours keep whole on the
  // day before (a hand-entered 7:00 PM to 12:30 AM) shows on that day's row,
  // beside its clock in. Read from the hours themselves: a work line of that
  // earlier day ending at the clock out's minute.
  const overnightOutDay = (() => {
    const byPunch = new Map<string, string>();
    if (!timecard) return byPunch;
    const workEndDay = new Map<number, string>();
    for (const s of timecard.segments) {
      if (s.segmentType === "WORK") workEndDay.set(new Date(s.endTime).getTime(), format(parseUtcDate(s.segmentDate), "yyyy-MM-dd"));
    }
    for (const p of timecard.punches) {
      if (p.punchType !== "CLOCK_OUT") continue;
      const minute = Math.floor(new Date(p.roundedTime).getTime() / 60_000) * 60_000;
      const day = workEndDay.get(minute);
      if (day && day < format(atSite(p.roundedTime), "yyyy-MM-dd")) byPunch.set(p.id, day);
    }
    return byPunch;
  })();

  function punchesForDay(day: Date): TimecardPunch[] {
    if (!timecard) return [];
    const dayStr = format(day, "yyyy-MM-dd");
    return displayPunches.filter(
      (p) => (overnightOutDay.get(p.id) ?? format(atSite(p.roundedTime), "yyyy-MM-dd")) === dayStr
    );
  }

  /**
   * The day's meals punched with Start meal and End meal, each as its two
   * halves ("12:20 PM –", "12:51 PM") so a narrow phone cell breaks between
   * them. The rows are built from clock ins and clock outs only, so these meals
   * were taken off the hours but showed only inside the opened day, and HR
   * read them as never recorded (ticket 84115). A meal that splits its
   * shift's row in two (buildPunchPairs) is read there and not repeated here,
   * as a meal clocked out and back in is not: what is left is a meal start
   * with no end, or one outside any shift.
   */
  function mealBreaksOn(dayPunches: TimecardPunch[], pairs: PunchPair[] = buildPunchPairs(dayPunches)): [string, string][] {
    const clock = (p: TimecardPunch) => format(atSite(p.roundedTime), "h:mm a");
    const onRows = new Set(pairs.flatMap((pr) => [pr.inPunch?.id, pr.outPunch?.id]));
    const meals = dayPunches
      .filter((p) => (p.punchType === "MEAL_START" || p.punchType === "MEAL_END") && !onRows.has(p.id))
      .sort((a, b) => parseISO(a.roundedTime).getTime() - parseISO(b.roundedTime).getTime());
    const out: [string, string][] = [];
    for (let i = 0; i < meals.length; i++) {
      const p = meals[i];
      const next = meals[i + 1];
      if (p.punchType === "MEAL_START" && next?.punchType === "MEAL_END") {
        out.push([`${clock(p)} –`, clock(next)]);
        i++;
      } else if (p.punchType === "MEAL_START") {
        out.push([`${clock(p)} –`, "no meal end"]);
      } else {
        out.push(["No meal start,", `ended ${clock(p)}`]);
      }
    }
    return out;
  }

  function toggleDay(dayKey: string) {
    setExpandedDays((prev) => {
      const next = new Set(prev);
      if (next.has(dayKey)) {
        next.delete(dayKey);
        // Cancel editing if we collapse
        setEditingPunchId(null);
      } else {
        next.add(dayKey);
      }
      return next;
    });
    if (!expandedDays.has(dayKey)) setLastOpenedDay(dayKey);
  }

  function startEditing(punch: TimecardPunch) {
    if (!canChangePunch(punch)) return;
    const d = pendingPunchEdits.get(punch.id) ?? atSite(punch.roundedTime);
    const h24 = d.getHours();
    const minutes = d.getMinutes();
    const ampm: "AM" | "PM" = h24 >= 12 ? "PM" : "AM";
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    setEditingPunchId(punch.id);
    setAddingPunch(null);
    setEditTimeStr(`${h12}:${String(minutes).padStart(2, "0")}`);
    setEditAmPm(ampm);
    setEditOriginalDate(d);
    setEditError(null);
  }

  function cancelEditing() {
    setEditingPunchId(null);
    setAddingPunch(null);
    setEditError(null);
  }

  function handleCorrectPunchBlur() {
    if (!editingPunchId || !editOriginalDate) return;
    const parsed = parseTimeInput(editTimeStr);
    if (!parsed) { cancelEditing(); return; }
    let { hours, minutes } = parsed;
    if (editAmPm === "PM" && hours !== 12) hours += 12;
    if (editAmPm === "AM" && hours === 12) hours = 0;
    if (hours === editOriginalDate.getHours() && minutes === editOriginalDate.getMinutes()) {
      cancelEditing();
      return;
    }
    const newDate = new Date(editOriginalDate);
    newDate.setHours(hours, minutes, 0, 0);
    const punchId = editingPunchId;
    // A supervisor is told here, not on saving, when the time is one they can't move it to.
    const editing = canEdit ? null : displayPunches.find((p) => p.id === punchId);
    const refusal = editing ? sendRefusal(editing, toMoment(newDate)) : null;
    if (refusal) { setEditError(refusal); return; }
    setPendingPunchEdits((prev) => { const n = new Map(prev); n.set(punchId, newDate); return n; });
    setEditingPunchId(null);
    setEditError(null);
  }

  function handleAddPunchBlur() {
    // No timecard yet is fine: the time is held as a pending change, and
    // saving creates the timecard (see handleSaveChanges). Requiring one here
    // dropped the first time typed for anyone with no punches in the period.
    if (!addingPunch || !editOriginalDate) return;
    if (!editTimeStr.trim()) { cancelEditing(); return; }
    const parsed = parseTimeInput(editTimeStr);
    if (!parsed) { cancelEditing(); return; }
    let { hours, minutes } = parsed;
    if (editAmPm === "PM" && hours !== 12) hours += 12;
    if (editAmPm === "AM" && hours === 12) hours = 0;
    const punchDate = new Date(editOriginalDate);
    punchDate.setHours(hours, minutes, 0, 0);
    const snap = addingPunch;

    // Validate against the existing paired punch captured at the time the edit was opened
    if (snap.pairedTime) {
      if (snap.punchType === "CLOCK_IN" && punchDate >= snap.pairedTime) {
        setEditError(`Clock in must be before clock out (${format(snap.pairedTime, "h:mm a")}).`);
        return;
      }
      // An AM clock out earlier than a PM clock in is the next morning, 7:00 PM
      // to 12:30 AM, for up to 16 hours (see handleAddEntry).
      const nextMorning = snap.punchType === "CLOCK_OUT" && punchDate <= snap.pairedTime
        && snap.pairedTime.getHours() >= 12 && editAmPm === "AM";
      if (nextMorning) punchDate.setDate(punchDate.getDate() + 1);
      if (snap.punchType === "CLOCK_OUT" && punchDate <= snap.pairedTime) {
        setEditError(`Clock out must be after clock in (${format(snap.pairedTime, "h:mm a")}).`);
        return;
      }
      if (nextMorning && punchDate.getTime() - snap.pairedTime.getTime() > MAX_OVERNIGHT_MS) {
        setEditError("A shift past midnight can be up to 16 hours. Check the AM and PM.");
        return;
      }
    }

    setPendingNewPunches((prev) => [...prev, { dayKey: snap.dayKey, pairIndex: snap.pairIndex, punchType: snap.punchType, punchDate }]);
    setAddingPunch(null);
    setEditError(null);
  }

  function deletePunchDirect(punchId: string, reason: string) {
    // A supervisor's removal goes to HR with the rest on Save; one of their
    // own waiting additions is simply taken back.
    if (canSend) {
      const p = displayPunches.find((x) => x.id === punchId);
      if (p?.submitted?.kind === "add") {
        const itemId = p.submitted.itemId;
        startTransition(async () => {
          const result = await withdrawTimecardEdit({ itemId });
          if (!result.success) { setEditError(result.error); return; }
          setEditingPunchId(null);
          router.refresh();
        });
        return;
      }
      setPendingRemovals((prev) => new Set(prev).add(punchId));
      setChangeReason((r) => r || reason);
      setEditingPunchId(null);
      return;
    }
    startTransition(async () => {
      const result = await deletePunch({ punchId, reason });
      if (!result.success) { setEditError(result.error); return; }
      setEditingPunchId(null);
      // The save above already redraws this page (revalidatePath), so a refresh here only asked for it twice.
    });
  }

  function queueDeleteManualPair(punchIds: string[], dayKey: string, inTime: string | null, outTime: string | null) {
    if (!canDeleteManual) return;
    setPendingDeletions((prev) => {
      const key = punchIds.join(",");
      const exists = prev.some((d) => d.punchIds.join(",") === key);
      if (exists) return prev.filter((d) => d.punchIds.join(",") !== key);
      return [...prev, { punchIds, dayKey, inTime, outTime }];
    });
  }

  function startAddingPunch(dayKey: string, pairIndex: number, punchType: "CLOCK_IN" | "CLOCK_OUT", day: Date, pairedTime: Date | null = null) {
    if (!canEdit && !canSend) return;
    setAddingPunch({ dayKey, pairIndex, punchType, pairedTime });
    setEditingPunchId(null);
    setEditTimeStr("");
    setEditAmPm(punchType === "CLOCK_IN" ? "AM" : "PM");
    setEditOriginalDate(day);
    setEditError(null);
  }

  function handleAddEntry(e: React.FormEvent) {
    e.preventDefault();
    if (!timecard && (!selectedEmployeeId || !selectedPeriodId)) return;
    setNewEntryError(null);

    const inParsed = parseTimeInput(newInTimeStr);
    const outParsed = parseTimeInput(newOutTimeStr);
    if (!inParsed) { setNewEntryError("That clock in time is not valid. Enter it like 8:30."); return; }
    if (!outParsed) { setNewEntryError("That clock out time is not valid. Enter it like 5:00."); return; }

    let inH = inParsed.hours;
    let outH = outParsed.hours;
    if (newInAmPm === "PM" && inH !== 12) inH += 12;
    if (newInAmPm === "AM" && inH === 12) inH = 0;
    if (newOutAmPm === "PM" && outH !== 12) outH += 12;
    if (newOutAmPm === "AM" && outH === 12) outH = 0;

    const inDate = new Date(
      `${newEntryDate}T${String(inH).padStart(2, "0")}:${String(inParsed.minutes).padStart(2, "0")}:00`
    );
    const outDate = new Date(
      `${newEntryDate}T${String(outH).padStart(2, "0")}:${String(outParsed.minutes).padStart(2, "0")}:00`
    );

    // A PM clock in with an earlier AM clock out is the next morning, 7:00 PM
    // to 12:30 AM, as in NovaTime; its hours stay on this date, on one row.
    // Only that, and only up to 16 hours: 11:01 AM to 11:00 AM is a typo, not
    // a 24 hour shift.
    const endsNextDay = outDate <= inDate && newInAmPm === "PM" && newOutAmPm === "AM";
    if (endsNextDay) outDate.setDate(outDate.getDate() + 1);
    if (outDate <= inDate) {
      setNewEntryError("Clock out must be after clock in.");
      return;
    }
    if (endsNextDay && outDate.getTime() - inDate.getTime() > MAX_OVERNIGHT_MS) {
      setNewEntryError("A shift past midnight can be up to 16 hours. Check the AM and PM.");
      return;
    }

    // Client-side overlap check against existing punch pairs for this date
    if (timecard) {
      const dayPunches = timecard.punches
        .filter((p) => format(atSite(p.roundedTime), "yyyy-MM-dd") === newEntryDate)
        .sort(byRoundedTime);
      for (let i = 0; i < dayPunches.length; i++) {
        if (dayPunches[i].punchType !== "CLOCK_IN") continue;
        const nextOut = dayPunches.slice(i + 1).find((p) => p.punchType === "CLOCK_OUT");
        if (!nextOut) continue;
        const existIn = atSite(dayPunches[i].roundedTime).getTime();
        const existOut = atSite(nextOut.roundedTime).getTime();
        if (inDate.getTime() < existOut && outDate.getTime() > existIn) {
          const s = format(atSite(dayPunches[i].roundedTime), "h:mm a");
          const en = format(atSite(nextOut.roundedTime), "h:mm a");
          setNewEntryError(`This overlaps the time already there, ${s} to ${en}.`);
          return;
        }
      }
    }

    if (canSend) {
      const item: EditItemInput = { kind: "ADD_PAIR", day: newEntryDate, at: toMoment(inDate).toISOString(), endAt: toMoment(outDate).toISOString() };
      sendAddTime(item);
      return;
    }
    startTransition(async () => {
      let timesheetId: string = timecard?.timesheetId ?? "";
      if (!timesheetId) {
        const ensureResult = await ensureTimesheet({ employeeId: selectedEmployeeId!, periodId: selectedPeriodId! });
        if (!ensureResult.success) {
          setNewEntryError(ensureResult.error);
          return;
        }
        timesheetId = ensureResult.data.timesheetId;
      }
      const result = await addManualPunchPair({
        timesheetId,
        date: newEntryDate,
        inTime: toMoment(inDate).toISOString(),
        outTime: toMoment(outDate).toISOString(),
        reason: "Manual entry",
        payCodeId: newEntryPayCodeId || undefined,
      });
      if (!result.success) {
        setNewEntryError(result.error ?? "Failed to add entry");
        return;
      }
      if (newEntryReasonCodeId) {
        await setDayReasonCode({
          timesheetId,
          segmentDate: newEntryDate,
          reasonCodeId: newEntryReasonCodeId,
        });
      }
      const inFormatted = format(inDate, "h:mm a");
      const outFormatted = format(outDate, "h:mm a") + (endsNextDay ? " (next day)" : "");
      const entryLines: string[] = [`  In/Out: ${inFormatted} – ${outFormatted}`];
      if (newEntryPayCodeId) {
        const codeLabel = payCodes.find((c) => c.id === newEntryPayCodeId)?.label;
        if (codeLabel) entryLines.push(`  Pay code: ${codeLabel}`);
      }
      if (newEntryReasonCodeId) {
        const reasonLabel = reasonCodes.find((r) => r.id === newEntryReasonCodeId)?.label;
        if (reasonLabel) entryLines.push(`  Reason code: ${reasonLabel}`);
      }
      if (newEntryNote.trim()) entryLines.push(`  Note: ${newEntryNote.trim()}`);
      const noteResult = await saveTimesheetNote({
        timesheetId,
        noteDate: newEntryDate,
        note: `Entry added\n${entryLines.join("\n")}`,
      });
      if (!noteResult.success) {
        console.error("saveTimesheetNote failed:", noteResult.error);
        setNewEntryError(`Entry added but note failed to save: ${noteResult.error}`);
        router.refresh();
        return;
      }
      setNewInTimeStr("");
      setNewOutTimeStr("");
      setNewEntryPayCodeId("");
      setNewEntryReasonCodeId("");
      setNewEntryNote("");
      setNewEntryError(null);
      setShowAddEntryModal(false);
      // The save above already redraws this page (revalidatePath), so a refresh here only asked for it twice.
    });
  }

  /** A supervisor's Add time, sent to HR on its own with the note as the reason. */
  function sendAddTime(item: EditItemInput) {
    startTransition(async () => {
      const result = await submitTimecardEdits({
        employeeId: selectedEmployeeId!,
        periodId: selectedPeriodId!,
        reason: newEntryNote.trim() || "Added with Add time",
        items: [item],
      });
      if (!result.success) { setNewEntryError(result.error); return; }
      setNewInTimeStr("");
      setNewOutTimeStr("");
      setNewEntryHours("");
      setNewEntryNote("");
      setNewEntryError(null);
      setShowAddEntryModal(false);
      router.refresh();
    });
  }

  function handleAddHoursEntry(e: React.FormEvent) {
    e.preventDefault();
    if (!timecard && (!selectedEmployeeId || !selectedPeriodId)) return;
    setNewEntryError(null);
    const hours = parseFloat(newEntryHours);
    // 0 is allowed: it marks the day with the pay code and adds no hours.
    // Over 24 is for leave codes (a PTO payout); the server holds worked
    // hours to 24 a day and says so.
    if (isNaN(hours) || hours < 0 || hours > 999) {
      setNewEntryError("Enter hours between 0 and 999");
      return;
    }
    if (canSend) {
      if (!(hours > 0)) { setNewEntryError("Enter the hours worked, more than 0."); return; }
      sendAddTime({ kind: "ADD_HOURS", day: newEntryDate, minutes: Math.round(hours * 60) });
      return;
    }
    startTransition(async () => {
      let timesheetId: string = timecard?.timesheetId ?? "";
      if (!timesheetId) {
        const ensureResult = await ensureTimesheet({ employeeId: selectedEmployeeId!, periodId: selectedPeriodId! });
        if (!ensureResult.success) { setNewEntryError(ensureResult.error); return; }
        timesheetId = ensureResult.data.timesheetId;
      }
      const result = await addManualHoursEntry({
        timesheetId,
        date: newEntryDate,
        hours,
        payCodeId: newEntryPayCodeId || undefined,
        note: newEntryNote.trim() || undefined,
      });
      if (!result.success) { setNewEntryError(result.error ?? "Failed to add entry"); return; }
      if (newEntryReasonCodeId) {
        await setDayReasonCode({ timesheetId, segmentDate: newEntryDate, reasonCodeId: newEntryReasonCodeId });
      }
      if (newEntryNote.trim()) {
        await saveTimesheetNote({ timesheetId, noteDate: newEntryDate, note: `Manual hours entry: ${hours}h\n  Note: ${newEntryNote.trim()}` });
      }
      setNewEntryHours("");
      setNewEntryPayCodeId("");
      setNewEntryReasonCodeId("");
      setNewEntryNote("");
      setNewEntryError(null);
      setShowAddEntryModal(false);
      router.refresh();
    });
  }

  async function handleOpenAddEntry(dayStr: string) {
    setAddEntryDay(dayStr);
    // The person's own leave types, asked each time: the list depends on
    // whose timecard is open, and the page keeps this state between people.
    const result = await getLeaveTypesForTimecard({ employeeId: selectedEmployeeId ?? undefined });
    if (result.success && result.data) {
      setLeaveTypes(result.data as LeaveTypeOption[]);
    }
  }

  function handleRemoveLeave(leaveRequestId: string) {
    startTransition(async () => {
      await removePayrollLeaveEntry({ leaveRequestId });
      // The save above already redraws this page (revalidatePath), so a refresh here only asked for it twice.
    });
  }

  function handleAuthorizeOt() {
    if (!timecard) return;
    setActionError(null);
    startTransition(async () => {
      const result = await authorizeTimecardOt({ timesheetId: timecard.timesheetId });
      if (!result.success) setActionError(result.error);
    });
  }

  function handleToggleWaiver(segmentDate: string) {
    setWaiverError(null);
    setPendingWaiverToggles((prev) => {
      const n = new Set(prev);
      if (n.has(segmentDate)) n.delete(segmentDate); else n.add(segmentDate);
      return n;
    });
  }

  function handleToggleHoliday(day: string) {
    setPendingHolidayToggles((prev) => {
      const n = new Set(prev);
      if (n.has(day)) n.delete(day); else n.add(day);
      return n;
    });
  }

  /**
   * A holiday's Remove control. The button names what a click does (Remove,
   * or Restore on a removed holiday); a change not saved yet shows as
   * Removed* or Restored*, and a click takes it back. HR and payroll only;
   * anyone else sees Removed, or nothing.
   */
  function holidayToggle(day: string) {
    const saved = holidayRemovedOn(day);
    const toggled = pendingHolidayToggles.has(day);
    if (!(removesHolidays && canEdit && timecard)) {
      return saved ? <Badge tone="error" size="sm">Removed</Badge> : null;
    }
    const look = toggled
      ? saved
        ? { text: "Restored*", title: "Not saved yet. Click to keep the holiday removed", bg: "var(--surface-success)", fg: "var(--text-success)", line: "var(--stroke-success)" }
        : { text: "Removed*", title: "Not saved yet. Click to keep the holiday", bg: "var(--surface-error)", fg: "var(--text-error)", line: "var(--stroke-error)" }
      : saved
        ? { text: "Restore", title: "Put the holiday back on this timecard", bg: "var(--fill-hover)", fg: "var(--text-secondary)", line: "transparent" }
        : { text: "Remove", title: "Take this holiday off this timecard", bg: "var(--fill-hover)", fg: "var(--text-secondary)", line: "transparent" };
    return (
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); handleToggleHoliday(day); }}
        title={look.title}
        className="inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full px-2 transition-colors"
        style={{
          font: "var(--type-body2)",
          fontWeight: toggled ? "var(--weight-medium)" : "var(--weight-regular)",
          background: look.bg,
          color: look.fg,
          border: `1px solid ${look.line}`,
          cursor: "pointer",
        }}
      >
        {look.text}
      </button>
    );
  }

  /**
   * The Pay code cell of a day paid as a holiday with no other hours (12/09).
   * It shows the holiday's code, as the summary pays it: a code picked on the
   * day before only made a 0 hour line, and the row read Unpaid time off over
   * a paid holiday (Gaudy Olivero Javier, Thanksgiving). For HR and payroll
   * the dropdown picks what goes in the holiday's place, and saving takes the
   * holiday off, with the reason typed; Remove does the same with no code.
   */
  function holidayCodeCell(
    day: string,
    holiday: { durationMinutes: number; payCode?: { id: string; code: number; label: string } | null },
    marker: { payCode?: { id: string; code: number; label: string } | null } | undefined,
  ) {
    const holidayName = holiday.payCode ? payCodeName(holiday.payCode) : "Holiday";
    const hours = minutesToHoursDecimal(holiday.durationMinutes);
    const key = `absent:${day}`;
    const pending = pendingPayCodes.has(key);
    const replacing = replacesHolidayOn(day);
    // A code picked before this change, still under the paid holiday.
    const earlier = !pending && marker?.payCode && marker.payCode.id !== holiday.payCode?.id ? marker.payCode : null;
    const caption = replacing
      ? { text: `Saving removes the ${hours} h holiday`, color: "var(--text-error)" }
      : earlier
        ? { text: `${payCodeName(earlier)} was picked, but the holiday is still paid`, color: "var(--text-warning)" }
        : null;
    const captionLine = caption && (
      <span className="block truncate" style={{ font: "var(--type-caption1)", color: caption.color }} title={caption.text}>{caption.text}</span>
    );

    if (!(removesHolidays && canEdit && timecard)) {
      return (
        <span className="block min-w-0">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate" style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>{holidayName}</span>
            {holidayToggle(day)}
          </span>
          {captionLine}
        </span>
      );
    }
    const holidayId = holiday.payCode?.id ?? "";
    const listed = payCodes.some((pc) => pc.id === holidayId);
    return (
      <span className="block min-w-0">
        <span className="flex min-w-0 items-center gap-2">
          <select
            aria-label="Pay code"
            value={pending ? (pendingPayCodes.get(key) ?? "") : holidayId}
            onChange={(e) => {
              const value = e.target.value;
              // Back to the holiday's own code: nothing to save.
              if (value === holidayId) {
                setPendingPayCodes((prev) => { const n = new Map(prev); n.delete(key); return n; });
              } else {
                handleAbsentDayPayCodeChange(timecard?.timesheetId ?? null, day, value);
              }
              // The code takes the holiday off; a Remove waiting too would do it twice.
              setPendingHolidayToggles((prev) => { if (!prev.has(day)) return prev; const n = new Set(prev); n.delete(day); return n; });
            }}
            className={`ta-field ${grid.ghostSelect}`}
            style={gridSelectStyle(pending, 168)}
          >
            {!listed && holiday.payCode && <option value={holidayId}>{payCodeOption(holiday.payCode)}</option>}
            <option value="">Absent</option>
            {payCodes.map((pc) => (
              <option key={pc.id} value={pc.id}>{payCodeOption(pc)}</option>
            ))}
          </select>
          {!pending && holidayToggle(day)}
        </span>
        {captionLine}
      </span>
    );
  }

  function handleTogglePremiumWaiver(segmentStart: string, segmentDate: string) {
    setPendingPremiumWaiverToggles((prev) => {
      const n = new Map(prev);
      if (n.has(segmentStart)) n.delete(segmentStart); else n.set(segmentStart, segmentDate);
      return n;
    });
  }

  function handlePayCodeChange(segmentId: string, payCodeId: string, dayKey?: string) {
    setPendingPayCodes((prev) => {
      const n = new Map(prev);
      n.set(segmentId, payCodeId);
      // Cascade to all other WORK segments on the same day so every pair gets the code
      if (dayKey) {
        timecard?.segments
          .filter((s) => format(parseUtcDate(s.segmentDate), "yyyy-MM-dd") === dayKey && s.segmentType === "WORK" && s.id !== segmentId)
          .forEach((s) => n.set(s.id, payCodeId));
      }
      return n;
    });
  }

  function handleAbsentDayPayCodeChange(_timesheetId: string | null, segmentDate: string, payCodeId: string) {
    setPendingPayCodes((prev) => { const n = new Map(prev); n.set(`absent:${segmentDate}`, payCodeId); return n; });
  }

  function handlePayBucketChange(segmentId: string, payBucket: string) {
    startTransition(async () => {
      await setSegmentPayBucket({ segmentId, payBucket });
      router.refresh();
    });
  }

  function handleDayReasonCodeChange(_timesheetId: string | null, segmentDate: string, reasonCodeId: string) {
    setPendingReasonCodes((prev) => { const n = new Map(prev); n.set(segmentDate, reasonCodeId); return n; });
  }

  function handleAbsentPayBucketChange(timesheetId: string, segmentDate: string, payBucket: string) {
    startTransition(async () => {
      await setAbsentDayPayBucket({ timesheetId, segmentDate, payBucket: payBucket || null });
      router.refresh();
    });
  }

  const pendingChangeCount =
    pendingPayCodes.size +
    pendingReasonCodes.size +
    pendingPunchEdits.size +
    pendingNewPunches.length +
    pendingWaiverToggles.size +
    pendingPremiumWaiverToggles.size +
    pendingDeletions.length +
    pendingHoursEntries.length +
    pendingRemovals.size +
    pendingHolidayToggles.size;
  const hasPendingChanges = pendingChangeCount > 0;
  // Whether a day's holiday is removed, as saved.
  const holidayRemovedOn = (day: string) => !!timecard?.holidayRemovals?.some((r) => r.holidayDate === day);
  // The holiday the day pays, if any (its hours and code).
  const paidHolidayOn = (day: string) => timecard?.segments.find((s) => {
    if (s.segmentType !== "HOLIDAY" || s.durationMinutes <= 0) return false;
    try { return format(parseUtcDate(s.segmentDate), "yyyy-MM-dd") === day; } catch { return false; }
  });
  // Another code, or Absent, picked on a paid holiday: saving takes the
  // holiday off (12/09), as Remove does.
  const replacesHolidayOn = (day: string) => {
    if (!pendingPayCodes.has(`absent:${day}`)) return false;
    const holiday = paidHolidayOn(day);
    return !!holiday && !holidayRemovedOn(day) && pendingPayCodes.get(`absent:${day}`) !== holiday.payCode?.id;
  };
  // Holidays being removed (not restored) on Save: each needs a reason.
  const removingHolidays = [...pendingHolidayToggles].some((day) => !holidayRemovedOn(day))
    || [...pendingPayCodes.keys()].some((key) => key.startsWith("absent:") && replacesHolidayOn(key.slice(7)));
  // A supervisor's changes all go to HR with a reason; HR's need one for a
  // changed or removed punch, or a removed holiday.
  const needsReason = canSend ? hasPendingChanges : pendingPunchEdits.size > 0 || pendingDeletions.length > 0 || removingHolidays;
  const reasonMissing = needsReason && !changeReason.trim();

  function handleDiscardChanges() {
    setPendingPayCodes(new Map());
    setPendingReasonCodes(new Map());
    setPendingPunchEdits(new Map());
    setPendingNewPunches([]);
    setPendingWaiverToggles(new Set());
    setPendingHolidayToggles(new Set());
    setPendingPremiumWaiverToggles(new Map());
    setPendingDeletions([]);
    setPendingHoursEntries([]);
    setPendingRemovals(new Set());
    setChangeReason("");
  }

  /**
   * Unsaved edits are only in this page, so leaving it loses them. Moving to
   * another person, another pay period or another page first asks, and so
   * does closing or reloading the tab. The browser's own Back button is the
   * one way out this cannot stop.
   */
  const dirty = (!!canEdit || !!canSend) && hasPendingChanges;
  const [leaveTo, setLeaveTo] = useState<(() => void) | null>(null);
  const dirtyRef = useRef(dirty);
  const leavingRef = useRef(false);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  /** True when the move was held for a yes; `go` runs if they discard. */
  function holdForUnsaved(go: () => void): boolean {
    if (!dirtyRef.current || leavingRef.current) return false;
    setLeaveTo(() => go);
    return true;
  }

  function discardAndLeave() {
    const go = leaveTo;
    setLeaveTo(null);
    handleDiscardChanges();
    // The edits are still counted until the next render, so the move this
    // runs must not be held a second time.
    leavingRef.current = true;
    go?.();
    leavingRef.current = false;
  }

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    // Links anywhere on the page, the sidebar included. Caught on the window
    // before anything else sees the click, so the page does not start to go.
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a");
      if (!a || !a.href || a.hasAttribute("download") || (a.target && a.target !== "_self")) return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      setLeaveTo(() => () => router.push(url.pathname + url.search + url.hash));
    };
    window.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("click", onClick, true);
    };
  }, [dirty, router]);

  /**
   * A supervisor's Save: every change goes to HR as one request
   * (submitTimecardEdits). A change to something already waiting puts that
   * one right (reviseTimecardEdit) rather than adding a second.
   */
  async function saveForApproval(reason: string) {
    const byId = new Map(displayPunches.map((p) => [p.id, p]));
    const items: EditItemInput[] = [];
    const problems: string[] = [];
    const run = async (r: Promise<{ success: true } | { success: false; error: string }>) => {
      const x = await r;
      if (!x.success) problems.push(x.error);
    };
    for (const id of pendingRemovals) {
      const p = byId.get(id);
      if (p?.submitted?.kind === "change") await run(withdrawTimecardEdit({ itemId: p.submitted.itemId }));
      items.push({ kind: "REMOVE_PUNCH", punchId: id });
    }
    for (const [id, d] of pendingPunchEdits) {
      const p = byId.get(id);
      const at = toMoment(d).toISOString();
      if (p?.submitted?.kind === "add") await run(reviseTimecardEdit({ itemId: p.submitted.itemId, ...(id.endsWith(":out") ? { endAt: at } : { at }) }));
      else if (p?.submitted?.kind === "change") await run(reviseTimecardEdit({ itemId: p.submitted.itemId, at }));
      else items.push({ kind: "CHANGE_PUNCH", punchId: id, at });
    }
    for (const n of pendingNewPunches) items.push({ kind: "ADD_PUNCH", punchType: n.punchType, at: toMoment(n.punchDate).toISOString() });
    for (const day of pendingWaiverToggles) {
      const waived = !!timecard?.mealWaivers.some((w) => w.segmentDate === day);
      items.push({ kind: "MEAL_WAIVER", day, waive: !waived });
    }
    for (const h of pendingHoursEntries) items.push({ kind: "ADD_HOURS", day: h.dayKey, minutes: Math.round(h.hours * 60) });
    if (items.length > 0 && selectedEmployeeId && selectedPeriodId) {
      const sent = await submitTimecardEdits({ employeeId: selectedEmployeeId, periodId: selectedPeriodId, reason, items });
      if (!sent.success) problems.push(sent.error);
      else {
        setPendingRemovals(new Set());
        setPendingNewPunches([]);
        setPendingWaiverToggles(new Set());
        setPendingHolidayToggles(new Set());
        setPendingHoursEntries([]);
      }
    }
    if (problems.length > 0) {
      setActionError(`Not sent for approval: ${[...new Set(problems)].join(" ")}`);
      router.refresh();
      return;
    }
    setPendingPunchEdits(new Map());
    setPendingRemovals(new Set());
    setChangeReason("");
    router.refresh();
  }

  function handleSaveChanges() {
    setActionError(null);
    if (reasonMissing) {
      setActionError(canSend ? "Give a reason for these changes, then save. Your manager or HR reads it." : removingHolidays ? "Give a reason for removing the holiday, then save." : "Give a reason for the changed or removed punches, then save.");
      return;
    }
    const reason = changeReason.trim();
    startTransition(async () => {
      try {
        if (canSend) {
          await saveForApproval(reason);
          return;
        }
        // Resolve timesheetId — create a timesheet on demand if the employee has none yet
        let timesheetId = timecard?.timesheetId ?? null;
        if (!timesheetId && selectedEmployeeId && selectedPeriodId) {
          const ts = await ensureTimesheet({ employeeId: selectedEmployeeId, periodId: selectedPeriodId });
          if (!ts.success) { setActionError(ts.error); return; }
          timesheetId = ts.data.timesheetId;
        }
        if (!timesheetId) return;

        // ── Collect per-day change descriptions before saving ────────
        // Reason codes only: every other change here notes its own day on the
        // server as it is saved, with the reason typed for it (change-note.ts,
        // and the meal waivers in timesheet.actions). Noting them here too put
        // each change on the day twice.
        const dayChanges = new Map<string, string[]>();
        function addChange(dayKey: string, desc: string) {
          const list = dayChanges.get(dayKey) ?? [];
          list.push(desc);
          dayChanges.set(dayKey, list);
        }

        for (const [segmentDate, reasonCodeId] of pendingReasonCodes.entries()) {
          const oldReason = timecard?.dayReasons.find((dr) => dr.segmentDate === segmentDate);
          const oldLabel = oldReason?.reasonCode.label ?? "None";
          const newLabel = reasonCodes.find((r) => r.id === reasonCodeId)?.label ?? (reasonCodeId ? "Unknown" : "Cleared");
          addChange(segmentDate, `Reason code: ${oldLabel} → ${newLabel}`);
        }
        // ─────────────────────────────────────────────────────────────

        // Each change sent, with how to take it off the pending list once it
        // is saved. When some fail, the saved ones come off and only the
        // failed ones stay: leaving them all pending meant saving again
        // repeated the ones already kept (a punch added twice, a waiver
        // toggled back off).
        const ops: { run: Promise<unknown>; saved: () => void }[] = [];
        const dropKey = <K, V>(set: (f: (m: Map<K, V>) => Map<K, V>) => void, key: K) => () =>
          set((m) => { const n = new Map(m); n.delete(key); return n; });
        const dropItem = <T,>(set: (f: (a: T[]) => T[]) => void, item: T) => () => set((a) => a.filter((x) => x !== item));
        for (const [key, payCodeId] of pendingPayCodes.entries()) {
          if (key.startsWith("absent:")) {
            const segDate = key.slice(7);
            // Skip: addManualHoursEntry will handle the pay code for this day
            if (pendingHoursEntries.some((e) => e.dayKey === segDate)) continue;
            // The reason goes with it: on a paid holiday the change removes the holiday.
            ops.push({ run: setAbsentDayPayCode({ timesheetId, segmentDate: segDate, payCodeId: payCodeId || null, ...(reason ? { reason } : {}) }), saved: dropKey(setPendingPayCodes, key) });
          } else {
            ops.push({ run: setSegmentPayCode({ segmentId: key, payCodeId: payCodeId || null }), saved: dropKey(setPendingPayCodes, key) });
          }
        }
        for (const [segmentDate, reasonCodeId] of pendingReasonCodes.entries()) {
          ops.push({ run: setDayReasonCode({ timesheetId, segmentDate, reasonCodeId: reasonCodeId || null }), saved: dropKey(setPendingReasonCodes, segmentDate) });
        }
        for (const [punchId, newDate] of pendingPunchEdits.entries()) {
          ops.push({ run: correctPunch({ originalPunchId: punchId, newPunchTime: toMoment(newDate).toISOString(), reason }), saved: dropKey(setPendingPunchEdits, punchId) });
        }
        // A day's new punches go in one request, so a clock in is never
        // recalculated without the clock out typed beside it (addManualPunches).
        for (const dayKey of new Set(pendingNewPunches.map((p) => p.dayKey))) {
          const entries = pendingNewPunches.filter((p) => p.dayKey === dayKey);
          ops.push({
            run: addManualPunches({ timesheetId, punches: entries.map((e) => ({ punchType: e.punchType, punchTime: toMoment(e.punchDate).toISOString() })) }),
            saved: () => setPendingNewPunches((a) => a.filter((x) => !entries.includes(x))),
          });
        }
        for (const segmentDate of pendingWaiverToggles) {
          ops.push({
            run: toggleMealWaiver({ timesheetId, segmentDate }),
            saved: () => setPendingWaiverToggles((t) => { const n = new Set(t); n.delete(segmentDate); return n; }),
          });
        }
        for (const holidayDate of pendingHolidayToggles) {
          const remove = !holidayRemovedOn(holidayDate);
          ops.push({
            run: setHolidayRemoved({ timesheetId, holidayDate, remove, ...(remove ? { reason } : {}) }),
            saved: () => setPendingHolidayToggles((t) => { const n = new Set(t); n.delete(holidayDate); return n; }),
          });
        }
        for (const [segmentStart, segmentDate] of pendingPremiumWaiverToggles) {
          ops.push({ run: toggleMealPremiumWaiver({ timesheetId, segmentDate, segmentStart }), saved: dropKey(setPendingPremiumWaiverToggles, segmentStart) });
        }
        for (const entry of pendingDeletions) {
          ops.push({ run: deleteManualPunchPair({ punchIds: entry.punchIds, reason }), saved: dropItem(setPendingDeletions, entry) });
        }
        for (const entry of pendingHoursEntries) {
          const { dayKey, hours, payCodeId } = entry;
          ops.push({
            run: addManualHoursEntry({ timesheetId, date: dayKey, hours, ...(payCodeId ? { payCodeId } : {}) }),
            // The day's pay code went with the hours.
            saved: () => { dropItem(setPendingHoursEntries, entry)(); dropKey(setPendingPayCodes, "absent:" + dayKey)(); },
          });
        }
        const settled = await Promise.allSettled(ops.map((o) => o.run));
        const failures: string[] = [];
        settled.forEach((r, i) => {
          const refused = r.status === "fulfilled" && typeof r.value === "object" && r.value !== null && (r.value as { success?: boolean }).success === false;
          if (r.status === "rejected") failures.push(r.reason instanceof Error ? r.reason.message : "A change could not be saved.");
          else if (refused) failures.push((r.value as { error: string }).error);
          else ops[i].saved();
        });
        if (failures.length) {
          const reasons = [...new Set(failures)].join(" ");
          const count = ops.length === 1
            ? "The change wasn't saved."
            : `${failures.length} of ${ops.length} changes weren't saved; the others were. Only the ones not saved are still pending.`;
          setActionError(`${count} ${reasons}`);
          router.refresh();
          return;
        }

        // Save one audit note per affected day (best-effort — don't block on failure)
        const noteOps = Array.from(dayChanges.entries()).map(([dayKey, changes]) =>
          saveTimesheetNote({
            timesheetId,
            noteDate: dayKey,
            note: `Changes saved\n${changes.map((c) => `  ${c}`).join("\n")}`,
          })
        );
        await Promise.all(noteOps);

        setPendingPayCodes(new Map());
        setPendingReasonCodes(new Map());
        setPendingPunchEdits(new Map());
        setPendingNewPunches([]);
        setPendingWaiverToggles(new Set());
        setPendingHolidayToggles(new Set());
        setPendingPremiumWaiverToggles(new Map());
        setPendingDeletions([]);
        setPendingHoursEntries([]);
        setChangeReason("");
        router.refresh();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "The changes could not be saved. Reload the page and try again.");
      }
    });
  }

  function handleOpenNote(dayStr: string) {
    setNoteDay(dayStr);
    setNoteText("");
  }

  function handleHoursBlur() {
    if (!editingHours) return;
    const raw = editingHours.value.trim();
    if (!raw) { setEditingHours(null); return; }
    const hours = parseFloat(raw);
    if (isNaN(hours) || hours < 0.25 || hours > 999) {
      setHoursError("Enter hours between 0.25 and 999");
      return;
    }
    const dayKey = editingHours.dayKey;
    setEditingHours(null);
    setHoursError(null);
    // Capture the pay code for this day: prefer a pending change, fall back to existing segment.
    // A supervisor adds regular hours (the server sets the code).
    const payCodeId = !canEdit ? undefined :
      pendingPayCodes.get("absent:" + dayKey) ??
      timecard?.segments.find((s) => {
        try { return format(parseUtcDate(s.segmentDate), "yyyy-MM-dd") === dayKey && !!s.payCode?.id; } catch { return false; }
      })?.payCode?.id ??
      undefined;
    setPendingHoursEntries((prev) => {
      const filtered = prev.filter((e) => e.dayKey !== dayKey);
      return [...filtered, { dayKey, hours, payCodeId }];
    });
  }

  function handleSaveNote() {
    if (!timecard || !noteDay || !noteText.trim()) return;
    setNoteSaving(true);
    startTransition(async () => {
      await saveTimesheetNote({
        timesheetId: timecard.timesheetId,
        noteDate: noteDay,
        note: noteText,
      });
      setNoteText("");
      setNoteSaving(false);
      // The save above already redraws this page (revalidatePath), so a refresh here only asked for it twice.
    });
  }

  // Meal settings come from the shift alone, as the segment builder reads them.
  const meal = shiftMeal(timecard?.employee.shift?.mealConfig);
  const effectiveAutoDeductMeal = meal.autoDeduct;
  const effectiveMealBreakAfterMinutes = meal.afterMinutes;
  // Waived premiums count: their lines carry the Waived control in the Meal column.
  const hasMealPremiums =
    (timecard?.segments.some(s => s.segmentType === "MEAL_PREMIUM") ?? false) ||
    (timecard?.mealPremiumWaivers.length ?? 0) > 0;
  // A meal punched with Start meal and End meal that is not on the rows (one
  // with no end, or outside any shift) shows its times in the column.
  const hasPunchedMeals = (days ?? []).some((day) => mealBreaksOn(punchesForDay(day)).length > 0);
  const showMealColumn = effectiveAutoDeductMeal || hasMealPremiums || hasPunchedMeals;

  // Column count for colSpan on expanded rows
  // Base: chevron + date + notes-icon + in + out + reg + ot + dt + total = 9
  // +1 if pay codes column exists, +1 if reason codes column exists, +1 if delete column shown
  // The grid's columns in order, for the phone's one block per day
  // (timecard-phone-grid.ts). Keep in step with the header row below.
  const phoneColumns: GridColumn[] = [
    "chev", "day", "in", "out", "reg", "ot", "dt", "total",
    ...(showMealColumn ? (["meal"] as const) : []),
    ...(payCodes.length > 0 ? (["pay"] as const) : []),
    ...(reasonCodes.length > 0 ? (["reason"] as const) : []),
    "notes",
    ...(canDeleteManual ? (["del"] as const) : []),
  ];
  const colCount = 9 + (payCodes.length > 0 ? 1 : 0) + (reasonCodes.length > 0 ? 1 : 0) + (showMealColumn ? 1 : 0) + (canDeleteManual ? 1 : 0);


  // Overtime the rules engine produced on a rule set that will not pay it until
  // somebody signs for it. Read twice below — once to say so, once to offer the
  // button — and the two must never disagree about whether there is any.
  const hasUnauthorizedOt = Boolean(
    timecard &&
      timecard.employee.ruleSet.overtimeRequiresAuth &&
      !timecard.otAuthorized &&
      timecard.segments.some((seg) => {
        const eb = effectiveBucket(seg);
        return (eb === "OT" || eb === "DT") && seg.durationMinutes > 0;
      }),
  );
  // Not offered on a read-only timecard: the server refuses it there anyway.
  const canAuthorizeOt =
    !readOnly && hasUnauthorizedOt && !!timecard?.employee.ruleSet.allowTimesheetOtAuth;

  /**
   * The banner over the grid: where this timecard sits, and what is stopping it.
   *
   * <p>Only shown when there is something to say. An open, clean timecard gets
   * none — the status badge beside the name already carries that, and a banner
   * on every employee you click through would be a strip of colour people learn
   * to read past, which is exactly the banner you do not want them reading past
   * on the locked one.
   */
  const sheetNotice: { tone: BannerTone; title: string; body: string } | null = (() => {
    if (!timecard) return null;

    const blockers = [
      timecard.exceptionCount > 0 &&
        `${timecard.exceptionCount} ${timecard.exceptionCount === 1 ? "exception" : "exceptions"} to fix`,
      hasUnauthorizedOt && "overtime that still needs approval",
    ].filter(Boolean) as string[];

    switch (timecard.status) {
      case "LOCKED":
        return {
          tone: "info",
          title: "Locked",
          body: canLockTimecards
            ? "This timecard is locked and cannot be edited. Unlock it to make a correction; the pay period stays locked."
            : "This timecard is locked. The hours are final and cannot be changed here.",
        };
      default:
        if (timecard.payPeriod.status === "LOCKED") {
          return {
            tone: "warning",
            title: "Unlocked for a correction",
            body: "Its pay period is still locked, so this timecard is left out of the ADP export until it is locked again.",
          };
        }
        if (blockers.length > 0) {
          return {
            tone: "warning",
            title: "Needs attention",
            body: `This timecard has ${blockers.join(" and ")}.`,
          };
        }
        if (selectedInactive) {
          return {
            tone: "info",
            title: "Inactive employee",
            body: "Their timecards can't be changed and no new ones are made. To correct one, make them active again first.",
          };
        }
        return readOnly
          ? {
              tone: "info",
              title: "Read only",
              body: "You can see these hours but your role cannot change them.",
            }
          : null;
    }
  })();

  const selectedPeriodLabel = (() => {
    const sel = sortedPeriods[currentIndex];
    if (!sel) return "No pay period";
    const s = parseUtcDate(sel.startDate);
    const e = lastDayOf(sel.endDate);
    return `${format(s, "MMM d")} – ${format(e, "MMM d, yyyy")}`;
  })();

  // The list's filters that are on, for the one "Clear all" that undoes them,
  // and how many of the ones inside Filters are, for its button. Status set
  // from the quick views counts too: it is the same filter.
  const listNarrowed =
    statusFilter !== "ALL" || payTypeFilter !== "ALL" || exceptionFilter !== "ALL" || employmentChanged || !!search.trim();
  const filtersOn =
    Number(statusFilter !== "ALL") + Number(payTypeFilter !== "ALL") + Number(exceptionFilter !== "ALL") + Number(employmentChanged) +
    // On a phone site, department and agency are picked in Filters too.
    (phone ? Number(!!selectedSiteId) + Number(!!selectedDepartmentId) + Number(selectedAgencyIds.length > 0) : 0);

  // Agency: Bergen alone (the company's own people), or everyone but Bergen
  // (the temps), or any others. Kept in the address, as site and department
  // are. Only when there are agencies to choose between.
  const agencyChip =
    agencies.length > 1 ? (
      <FilterMultiChip
        label="Agency"
        value={selectedAgencyIds}
        options={agencies}
        summary={(ids) => agencySummary(ids, agencies)}
        onChange={(ids) => navigate(null, selectedPeriodId, selectedSiteId, selectedDepartmentId, ids)}
      />
    ) : null;

  return (
    // The whole window, as a workspace: the header and the pay period control
    // on top, then the people on the left and their timecard on the right,
    // each scrolling on its own. The page itself does not scroll, so the
    // person you are on never scrolls away from the hours you are reading.
    <div
      className={`${grid.screen} flex flex-col gap-4`}
      data-phone-view={phoneView}
      style={{ height: "calc(100vh - 5rem)", minHeight: 560 }}
    >
      {/* ── One title row ──────────────────────────────────────────
          The title and what it covers on the left; on the right, who is
          listed (site, department), which pay period, and the way out to
          Pay Periods. Every number below belongs to that period, so it
          sits in the page header rather than in a toolbar of its own. */}
      <div className="shrink-0">
        <PageHeader
          title="Timecards"
          subtitle={[`${PAY_FREQUENCY_LABEL[payFrequency as PayFrequencyValue] ?? payFrequency} pay period`, subtitle]
            .filter(Boolean)
            .join(" · ")}
          actions={
            <div className={`${grid.headActions} flex flex-wrap items-center justify-end gap-2`}>
              {/* Who is listed: on a phone, only beside the list. */}
              <span className={`${grid.listOnly} contents`}>
                {sites.length > 0 && (
                  <FilterSelectChip
                    label="Site"
                    value={selectedSiteId ?? ""}
                    options={sites}
                    // The departments offered are the ones at the site, so a new
                    // site clears the department with it.
                    onChange={(v) => navigate(null, selectedPeriodId, v || null, null)}
                  />
                )}
                <FilterSelectChip
                  label="Department"
                  value={selectedDepartmentId ?? ""}
                  options={departments}
                  onChange={(v) => navigate(selectedEmployeeId, selectedPeriodId, selectedSiteId, v || null)}
                />
                {agencyChip}

              <span aria-hidden="true" className="ta-desktop-only">
                <span className="mx-1 h-5 w-px flex-none" style={{ background: "var(--stroke-divider)" }} />
              </span>
              </span>

              <div
                className={`${grid.period} flex h-8 flex-none items-center gap-0.5 rounded-lg px-0.5`}
                style={{ border: "1px solid var(--stroke-secondary)", background: "var(--surface-card)" }}
              >
                <Button
                  hierarchy="tertiary"
                  size="sm"
                  iconOnly
                  disabled={!hasPrev}
                  onClick={() => hasPrev && navigate(selectedEmployeeId, sortedPeriods[currentIndex - 1].id)}
                  title="Previous pay period"
                  aria-label="Previous pay period"
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>

                <div className={`${grid.periodLabel} relative`} ref={calendarRef}>
                  <button
                    type="button"
                    onClick={() => {
                      if (!showCalendar && selectedPp) setPickerYear(parseUtcDate(selectedPp.startDate).getFullYear());
                      setShowCalendar((v) => !v);
                    }}
                    title="Jump to a month"
                    aria-label={`Jump to a month. Showing ${selectedPeriodLabel}`}
                    aria-expanded={showCalendar}
                    className="ta-hoverable tabular flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5"
                    style={{
                      border: 0,
                      background: "transparent",
                      cursor: "pointer",
                      font: "var(--type-body1)",
                      fontWeight: "var(--weight-semibold)",
                      color: "var(--text-primary)",
                    }}
                  >
                    <Calendar className="h-4 w-4 flex-none" style={{ color: "var(--icon-tertiary)" }} aria-hidden="true" />
                    {selectedPeriodLabel}
                  </button>
                  {showCalendar && inPlaceOrSheet(
                    <div
                      ref={monthSheetRef}
                      role="dialog"
                      aria-label="Jump to a month"
                      className={`ta-modal ta-sheet absolute left-0 top-full z-50 mt-1 w-56 rounded-lg p-3 ${grid.monthSheet}`}
                    >
                      <div className={grid.monthHead}>Jump to a month</div>
                      <div className="mb-2.5 flex items-center justify-between">
                        <Button hierarchy="tertiary" size="sm" iconOnly onClick={() => setPickerYear((y) => y - 1)} aria-label="Previous year">
                          <ChevronLeft className="h-4 w-4" />
                        </Button>
                        <span className="tabular" style={{ font: "var(--type-h4)", color: "var(--text-primary)" }}>
                          {pickerYear}
                        </span>
                        <Button hierarchy="tertiary" size="sm" iconOnly onClick={() => setPickerYear((y) => y + 1)} aria-label="Next year">
                          <ChevronRight className="h-4 w-4" />
                        </Button>
                      </div>
                      {/* A month with no pay period is disabled rather than
                          hidden: the gap is information, and a grid that reflowed
                          would move January under your cursor. */}
                      <div className={`grid grid-cols-4 gap-1 ${grid.monthGrid}`}>
                        {MONTHS.map((label, idx) => {
                          const hasPeriod = monthsWithPeriods.has(idx);
                          const isSelected = pickerYear === selectedMonthYear && idx === selectedMonthIdx;
                          const isCurrentMonth = pickerYear === new Date().getFullYear() && idx === new Date().getMonth();
                          return (
                            <button
                              key={label}
                              type="button"
                              disabled={!hasPeriod}
                              onClick={() => handleMonthSelect(idx)}
                              className={hasPeriod && !isSelected ? "ta-hoverable" : undefined}
                              style={{
                                padding: "6px 0",
                                borderRadius: "var(--radius-s)",
                                border: 0,
                                font: "var(--type-button2)",
                                cursor: hasPeriod ? "pointer" : "default",
                                background: isSelected
                                  ? "var(--fill-accent)"
                                  : isCurrentMonth && hasPeriod
                                    ? "var(--surface-info)"
                                    : "transparent",
                                color: isSelected
                                  ? "var(--text-on-accent)"
                                  : !hasPeriod
                                    ? "var(--text-disabled)"
                                    : isCurrentMonth
                                      ? "var(--text-accent)"
                                      : "var(--text-primary)",
                              }}
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                    </div>,
                    grid.monthScrim
                  )}
                </div>

                <Button
                  hierarchy="tertiary"
                  size="sm"
                  iconOnly
                  disabled={!hasNext}
                  onClick={() => hasNext && navigate(selectedEmployeeId, sortedPeriods[currentIndex + 1].id)}
                  title="Next pay period"
                  aria-label="Next pay period"
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>

                <span aria-hidden="true" className="mx-0.5 h-4 w-px flex-none" style={{ background: "var(--stroke-divider)" }} />

                {/* A word, not an icon: "Today" says what it does to anyone. */}
                <Button
                  hierarchy="tertiary"
                  size="sm"
                  onClick={() => currentPeriod && navigate(selectedEmployeeId, currentPeriod.id)}
                  disabled={!currentPeriod || selectedPeriodId === currentPeriod.id}
                  title="Go to the pay period that includes today"
                >
                  Today
                </Button>
              </div>

              {/* A way out to another page, which Menu reaches on a phone. */}
              <span className="ta-phone-hide contents">{headerActions}</span>
            </div>
          }
        />
      </div>

      {phoneView === "loading" && (
        <div className="ta-phone-only">
          <p className={grid.loading} role="status">Opening timecard…</p>
        </div>
      )}

      <div className={`${grid.panes} grid min-h-0 flex-1 gap-4 [grid-template-columns:300px_minmax(0,1fr)]`}>
        {/* ── Left: who ─────────────────────────────────────────────── */}
        <aside
          className={`${grid.listPane} flex min-h-0 flex-col overflow-hidden`}
          style={{ background: "var(--surface-card)", borderRadius: "var(--radius-l)", boxShadow: "var(--shadow-card)" }}
        >
          {/* A slim top, so the list gets the height: the title and count,
              the search with one Filters button beside it, and the three
              quick views. Status, pay type, exceptions and "active only"
              open from Filters, which counts how many are on. The count by
              the title is the filtered one, not the total. */}
          <div className="flex shrink-0 flex-col gap-2 px-3 pb-2.5 pt-3" style={{ borderBottom: "1px solid var(--stroke-divider)" }}>
            <div className="flex items-baseline justify-between gap-2 px-1">
              <span style={{ font: "var(--type-h4)", color: "var(--text-primary)" }}>Employees</span>
              <span className="tabular" style={{ font: "var(--type-body2)", color: "var(--text-tertiary)" }}>
                {filteredEmployees.length.toLocaleString("en-US")}
              </span>
            </div>
            <div className="relative flex items-center gap-1.5" ref={filtersRef}>
              <div className={`${grid.searchWrap} flex min-w-0 flex-1`}>
                <SearchInput value={search} onValueChange={setSearch} placeholder="Search name or ID" width={196} />
              </div>
              <Button
                hierarchy={filtersOn > 0 ? "primary" : "secondary"}
                size="sm"
                onClick={() => setShowFilters((v) => !v)}
                aria-expanded={showFilters}
                aria-haspopup="dialog"
                leadingIcon={<SlidersHorizontal className="h-3.5 w-3.5" />}
                title="Filter by status, pay type or exceptions"
              >
                {filtersOn > 0 ? `Filters ${filtersOn}` : "Filters"}
              </Button>
              {showFilters && inPlaceOrSheet(
                <div
                  ref={filterPanelRef}
                  role="dialog"
                  aria-label="Filter employees"
                  className={`ta-modal ta-sheet absolute right-0 top-full z-30 mt-1.5 flex w-64 flex-col gap-3 rounded-lg p-3.5 ${grid.filterSheet}`}
                >
                  <div className={grid.filterHead}>Filter employees</div>
                  {/* A phone picks who is listed here rather than in two pills
                      over the pay period, which took a row of their own. */}
                  {phone && sites.length > 0 && (
                    <label className="flex flex-col gap-1">
                      <span style={{ font: "var(--type-button2)", color: "var(--text-secondary)" }}>Site</span>
                      <Select
                        value={selectedSiteId ?? ""}
                        onChange={(e) => navigate(null, selectedPeriodId, e.target.value || null, null)}
                        style={{ width: "100%" }}
                      >
                        <option value="">All sites</option>
                        {sites.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.name}
                          </option>
                        ))}
                      </Select>
                    </label>
                  )}
                  {phone && (
                    <label className="flex flex-col gap-1">
                      <span style={{ font: "var(--type-button2)", color: "var(--text-secondary)" }}>Department</span>
                      <Select
                        value={selectedDepartmentId ?? ""}
                        onChange={(e) => navigate(selectedEmployeeId, selectedPeriodId, selectedSiteId, e.target.value || null)}
                        style={{ width: "100%" }}
                      >
                        <option value="">All departments</option>
                        {departments.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.name}
                          </option>
                        ))}
                      </Select>
                    </label>
                  )}
                  {phone && agencyChip && (
                    <div className="flex flex-col gap-1">
                      <span style={{ font: "var(--type-button2)", color: "var(--text-secondary)" }}>Agency</span>
                      <span className="flex">{agencyChip}</span>
                    </div>
                  )}
                  {[
                    { label: "Status", value: statusFilter, set: setStatusFilter, all: "All statuses", options: STATUS_FILTER_OPTIONS },
                    { label: "Pay type", value: payTypeFilter, set: setPayTypeFilter, all: "All pay types", options: PAY_TYPE_FILTER_OPTIONS },
                    { label: "Exceptions", value: exceptionFilter, set: setExceptionFilter, all: "Any or none", options: EXCEPTION_FILTER_OPTIONS },
                  ].map((f) => (
                    <label key={f.label} className="flex flex-col gap-1">
                      <span style={{ font: "var(--type-button2)", color: "var(--text-secondary)" }}>{f.label}</span>
                      <Select value={f.value} onChange={(e) => f.set(e.target.value)} style={{ width: "100%" }}>
                        <option value="ALL">{f.all}</option>
                        {f.options.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.name}
                          </option>
                        ))}
                      </Select>
                    </label>
                  ))}
                  {/* Several at once; none ticked is everybody. */}
                  <fieldset className="flex flex-col gap-1.5" style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
                    <legend className="mb-1" style={{ font: "var(--type-button2)", color: "var(--text-secondary)", padding: 0 }}>
                      Employment
                    </legend>
                    {EMPLOYMENT_OPTIONS.map((o) => (
                      <Checkbox
                        key={o.id}
                        checked={employment.includes(o.id)}
                        onChange={(on) =>
                          setEmployment((cur) =>
                            EMPLOYMENT_OPTIONS.map((x) => x.id).filter((id) => (id === o.id ? on : cur.includes(id))),
                          )
                        }
                        label={o.name}
                      />
                    ))}
                  </fieldset>
                  <div className={`flex items-center justify-between gap-2 pt-1 ${grid.filterFoot}`} style={{ borderTop: "1px solid var(--stroke-divider)" }}>
                    <Button
                      hierarchy="link"
                      size="sm"
                      disabled={!listNarrowed && !(phone && (selectedSiteId || selectedDepartmentId || selectedAgencyIds.length))}
                      onClick={() => {
                        setSearch("");
                        setStatusFilter("ALL");
                        setPayTypeFilter("ALL");
                        setExceptionFilter("ALL");
                        setEmployment(DEFAULT_EMPLOYMENT);
                        // Site, department and agency are in this sheet on a phone.
                        if (phone && (selectedSiteId || selectedDepartmentId || selectedAgencyIds.length)) navigate(null, selectedPeriodId, null, null, []);
                      }}
                    >
                      Clear all
                    </Button>
                    <Button size="sm" onClick={() => setShowFilters(false)}>
                      Done
                    </Button>
                  </div>
                </div>,
                grid.filterScrim
              )}
            </div>
            {/* The views most visits start from. Status in Filters writes the
                same filter, so the two always agree. */}
            <SegmentedControl
              size="sm"
              fullWidth
              ariaLabel="Which timecards to list"
              items={VIEW_SEGMENTS}
              value={VIEW_SEGMENTS.some((v) => v.value === statusFilter) ? statusFilter : ""}
              onChange={setStatusFilter}
            />
          </div>

          <div
            className={`${grid.listScroll} ta-scroll ta-pending-region min-h-0 flex-1 overflow-y-auto pb-2`}
            aria-busy={(navUrl !== null && !navPerson) || undefined}
          >
            {filteredEmployees.length === 0 && (
              // Says which of the two empty lists this is. "No employees" after
              // narrowing to Open reads as "this site is clean", and that
              // is how a pay period gets closed on somebody's unfinished card.
              <EmptyState
                icon={<Users className="h-7 w-7" />}
                title="No employees match"
                body={
                  search.trim()
                    ? `Nothing here matches “${search.trim()}”.`
                    : "Nobody is left once these filters are applied."
                }
              />
            )}
            {(() => {
              // Grouped by site, alphabetical within each group.
              const groupMap = new Map<string, { siteName: string; employees: EmployeeListItem[] }>();
              for (const emp of filteredEmployees) {
                const key = emp.siteId ?? "__none__";
                const label = emp.siteName ?? "No site";
                if (!groupMap.has(key)) groupMap.set(key, { siteName: label, employees: [] });
                groupMap.get(key)!.employees.push(emp);
              }
              const groups = Array.from(groupMap.values()).sort((a, b) => a.siteName.localeCompare(b.siteName));
              const showHeaders = groups.length > 1 || (groups.length === 1 && groups[0].siteName !== "No site");

              return groups.map((group) => (
                <React.Fragment key={group.siteName}>
                  {showHeaders && (
                    <div
                      className="sticky top-0 z-10 flex items-baseline gap-2 px-4 pb-1.5 pt-3"
                      style={{ background: "var(--surface-card)" }}
                    >
                      <span className="truncate" style={{ font: "var(--type-caption1)", fontWeight: "var(--weight-semibold)", color: "var(--text-secondary)" }}>
                        {group.siteName}
                      </span>
                      <span className="tabular" style={{ font: "var(--type-caption1)", color: "var(--text-tertiary)" }}>
                        {group.employees.length}
                      </span>
                    </div>
                  )}
                  <div className="flex flex-col gap-0.5 px-2">
                    {group.employees.map((emp) => {
                      const isSelected = emp.employeeId === selectedEmployeeId;
                      const empStatus = emp.status ?? "OPEN";
                      const empExceptions = emp.exceptionTypes ?? [];
                      return (
                        <div
                          key={emp.employeeId}
                          onClick={() => openEmployee(emp.employeeId)}
                          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") openEmployee(emp.employeeId); }}
                          tabIndex={0}
                          role="button"
                          aria-current={isSelected ? "true" : undefined}
                          className={`${grid.listRow} ta-hoverable flex w-full cursor-pointer flex-col gap-1 rounded-lg px-3 py-2 text-left`}
                          data-active={isSelected ? "true" : undefined}
                          style={{ background: isSelected ? "var(--surface-info)" : undefined }}
                        >
                          <div className="flex w-full items-center justify-between gap-2">
                            <span
                              className="min-w-0 truncate"
                              title={emp.name}
                              style={{
                                font: "var(--type-body1)",
                                fontWeight: isSelected ? "var(--weight-semibold)" : "var(--weight-medium)",
                                color: isSelected ? "var(--text-accent)" : "var(--text-primary)",
                              }}
                            >
                              {emp.name}
                            </span>
                            {emp.totalMinutes !== undefined && (
                              <span className="tabular flex-none whitespace-nowrap" style={{ font: "var(--type-body2)", color: "var(--text-tertiary)" }}>
                                {minutesToHoursDecimal(emp.totalMinutes)} h
                              </span>
                            )}
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 truncate" style={{ font: "var(--type-caption1)", color: "var(--text-tertiary)" }}>
                              {emp.wmsId ?? emp.employeeCode} · {emp.department}
                            </span>
                            {emp.status && (
                              <span className="flex-none" data-status={empStatus}>
                                <Badge tone={statusTone(empStatus)} size="sm">
                                  {TIMESHEET_STATUS_LABEL[empStatus as TimesheetStatusValue] ?? empStatus}
                                </Badge>
                              </span>
                            )}
                          </div>
                          {empExceptions.length > 0 && (
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className="tabular inline-flex h-5 items-center whitespace-nowrap rounded-full px-2"
                                style={{
                                  background: "var(--surface-warning)",
                                  color: "var(--text-warning)",
                                  font: "var(--type-caption1)",
                                  fontWeight: "var(--weight-semibold)",
                                }}
                              >
                                {empExceptions.length} {empExceptions.length === 1 ? "exception" : "exceptions"}
                              </span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </React.Fragment>
              ));
            })()}
          </div>
        </aside>

        {/* ── Right: their timecard ─────────────────────────────────── */}
        <section
          className={`${grid.cardPane} ta-pending-region flex min-h-0 flex-col overflow-hidden`}
          aria-busy={navUrl !== null || undefined}
          style={{ background: "var(--surface-card)", borderRadius: "var(--radius-l)", boxShadow: "var(--shadow-card)" }}
        >
          {!selectedEmployeeId || !days ? (
            <div className="flex flex-1 items-center justify-center">
              <EmptyState
                icon={<Users className="h-8 w-8" />}
                title="No timecard open"
                body="Pick somebody from the list to see their punches and the hours calculated from them."
              />
            </div>
          ) : (
            <>
              {/* ── Who, where their timecard stands, and what can be done ── */}
              {(() => {
                const listEmp = employees.find((e) => e.employeeId === selectedEmployeeId);
                const displayName = timecard?.employee.user?.name ?? listEmp?.name ?? selectedEmployeeId;
                const displayCode = timecard?.employee.wmsId ?? timecard?.employee.employeeCode ?? listEmp?.wmsId ?? listEmp?.employeeCode ?? "";
                const displayDept = timecard?.employee.department.name ?? listEmp?.department ?? "";
                const displayPayType = timecard?.employee.payType ?? null;
                return (
              <div
                className={`${grid.cardHead} flex shrink-0 flex-wrap items-center justify-between gap-3 px-5 py-4`}
                style={{ borderBottom: "1px solid var(--stroke-divider)" }}
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h2
                      className={`${grid.cardName} truncate`}
                      style={{ margin: 0, font: "var(--type-h3)", fontWeight: "var(--weight-semibold)", color: "var(--text-primary)" }}
                    >
                      {displayName}
                    </h2>
                    {timecard ? (
                      <Badge tone={statusTone(timecard.status)}>
                        {TIMESHEET_STATUS_LABEL[timecard.status as TimesheetStatusValue] ?? timecard.status}
                      </Badge>
                    ) : timecardLoadError ? (
                      <span title={timecardLoadError}>
                        <Badge tone="error">Couldn&apos;t load this timecard. Reload the page.</Badge>
                      </span>
                    ) : (
                      <Badge>No punches yet</Badge>
                    )}
                    {/* Said beside the status rather than in a line over the
                        grid. It is about the viewer, not this timecard, so it
                        says "Your": "Changes need approval" stayed on every
                        timecard and read as changes still waiting after HR had
                        approved them (CXT 80091). Waiting changes are marked
                        on their own rows. */}
                    {!canEdit && (canSend ? (
                      <span title="Your changes on rows of regular hours go to a manager or HR for approval, and nothing on the timecard changes until they're approved. Pay codes, reason codes, leave and meal premiums are for managers, HR and payroll.">
                        <Badge>Your edits need approval</Badge>
                      </span>
                    ) : (
                      <span title={supervisorEditsOff ? "Supervisors can't change this person's timecard: their site doesn't allow it yet, they're salaried, or they rank above you. Ask HR or payroll." : "These hours cannot be changed from here."}>
                        <Badge>Read only</Badge>
                      </span>
                    ))}
                  </div>
                  <p className="m-0 flex flex-wrap items-center gap-x-1.5" style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                    <span>{displayCode}</span>
                    <span aria-hidden="true">·</span>
                    <span>{displayDept}</span>
                    {/* Pay type is not a status, so it takes no colour. */}
                    {displayPayType && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{displayPayType === "SALARY" ? "Salary" : "Hourly"}</span>
                      </>
                    )}
                    {selectedEmployeeId && (
                      <>
                        <span aria-hidden="true">·</span>
                        <a
                          href={`/admin/employees/${selectedEmployeeId}`}
                          onClick={(e) => { e.preventDefault(); router.push(`/admin/employees/${selectedEmployeeId}`); }}
                          className="inline-flex items-center gap-1 hover:underline"
                          style={{ color: "var(--text-accent)", fontWeight: "var(--weight-medium)" }}
                        >
                          <UserCircle className="h-3.5 w-3.5" aria-hidden="true" />
                          View profile
                        </a>
                      </>
                    )}
                    {/* Named on every sheet, and called out as site time when it
                        is not the viewer's own zone, so a California sheet read
                        in New Jersey is not taken for Eastern. */}
                    <span aria-hidden="true">·</span>
                    <span title={`Clock times are shown, and typed times read, in the employee's time zone (${siteTz}): their own when their record sets one, else their site's.`}>
                      {zoneNote}
                    </span>
                  </p>
                  {/* The period at a glance, so nobody scrolls to the Summary
                      to learn whether this person needs a look. */}
                  {timecard && (
                    <p
                      className={`${grid.figures} m-0 mt-1 flex flex-wrap items-center gap-x-4 gap-y-1`}
                      style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}
                    >
                      <PeriodFigure label="Total" value={minutesToHoursDecimal(periodTotals.total)} strong />
                      <PeriodFigure label="Regular" value={minutesToHoursDecimal(periodTotals.reg)} />
                      <PeriodFigure
                        label="Overtime"
                        value={minutesToHoursDecimal(periodTotals.ot)}
                        tone={periodTotals.ot > 0 ? "var(--text-warning)" : undefined}
                      />
                      {periodTotals.dt > 0 && (
                        <PeriodFigure label="Double" value={minutesToHoursDecimal(periodTotals.dt)} tone="var(--text-error)" />
                      )}
                      {periodTotals.premium > 0 && (
                        <PeriodFigure label="Meal premium" value={minutesToHoursDecimal(periodTotals.premium)} tone="var(--text-warning)" />
                      )}
                      <PeriodFigure
                        label={timecard.exceptionCount === 1 ? "Exception" : "Exceptions"}
                        value={String(timecard.exceptionCount)}
                        tone={timecard.exceptionCount > 0 ? "var(--text-error)" : undefined}
                      />
                      {missedPunchDays.size > 0 && (
                        <span style={{ color: "var(--text-tertiary)" }}>
                          {missedPunchDays.size === 1
                            ? "1 day with a missed punch is not counted"
                            : `${missedPunchDays.size} days with a missed punch are not counted`}
                        </span>
                      )}
                    </p>
                  )}
                </div>

                {/* The decisions first, then the tools. */}
                <div className={`${grid.cardActions} flex flex-wrap items-center gap-2`}>
                  {actionError && (
                    <p className="m-0" style={{ font: "var(--type-body2)", color: "var(--text-error)" }}>
                      {actionError}
                    </p>
                  )}
                  {canAuthorizeOt && (
                    <Button pending={isPending} size="sm" tone="warning" onClick={handleAuthorizeOt} disabled={isPending}>
                      {isPending ? "Saving…" : "Approve overtime"}
                    </Button>
                  )}
                  {canLockTimecards && timecard && (
                    <TimecardLockControl
                      timesheetId={timecard.timesheetId}
                      status={timecard.status}
                      periodStatus={timecard.payPeriod.status}
                      employeeName={displayName ?? ""}
                    />
                  )}
                  {canAddTime && (
                    <>
                      <Button
                        hierarchy="secondary"
                        size="sm"
                        leadingIcon={<Plus className="h-3.5 w-3.5" />}
                        onClick={() => {
                          // The day last opened on this timecard, else today,
                          // or the nearest day of this period to it.
                          const start = lastOpenedDay && lastOpenedDay >= addTimeMin && lastOpenedDay <= addTimeMax ? lastOpenedDay : todayKey;
                          setNewEntryDate(start < addTimeMin ? addTimeMin : start > addTimeMax ? addTimeMax : start);
                          setNewInTimeStr("");
                          setNewOutTimeStr("");
                          setNewInAmPm("AM");
                          setNewOutAmPm("PM");
                          setNewEntryHours("");
                          setNewEntryPayCodeId("");
                          setNewEntryReasonCodeId("");
                          setNewEntryNote("");
                          setNewEntryError(null);
                          setNewEntryMode("time");
                          setShowAddEntryModal(true);
                        }}
                      >
                        Add time
                      </Button>
                      {timecard && <RecalculateButton timesheetId={timecard.timesheetId} />}
                    </>
                  )}
                  {!canAddTime && canSend && timecard && <RecalculateButton timesheetId={timecard.timesheetId} />}
                </div>
              </div>
                );
              })()}

              {/* Where this timecard stands, when there is something to say,
                  as one quiet line rather than a box. See sheetNotice. */}
              {sheetNotice && (
                <div
                  className="flex shrink-0 items-start gap-2.5 px-5 py-2.5"
                  style={{
                    borderBottom: "1px solid var(--stroke-divider)",
                    background:
                      sheetNotice.tone === "error"
                        ? "var(--surface-error)"
                        : sheetNotice.tone === "warning"
                          ? "var(--surface-warning)"
                          : sheetNotice.tone === "success"
                            ? "var(--surface-success)"
                            : "var(--surface-info)",
                  }}
                  role="status"
                >
                  <span style={{ font: "var(--type-body2)", color: "var(--text-primary)" }}>
                    <strong style={{ fontWeight: "var(--weight-semibold)" }}>{sheetNotice.title}.</strong> {sheetNotice.body}
                  </span>
                </div>
              )}

              {/* Supervisors' changes waiting for HR, and those HR turned down. */}
              <EditRequestsPanel timesheetId={timecard?.timesheetId ?? null} requests={editRequests} mode={canEdit ? "decide" : canSend ? "send" : "view"} onChanged={() => router.refresh()} />

              {/* Scans refused before this person was in CloudTime, which
                  payroll can add back. Renders nothing when there are none. */}
              <RefusedScansNotice
                employeeId={selectedEmployeeId}
                payPeriodId={selectedPeriodId}
                canEdit={!!canEdit}
                onAdded={() => router.refresh()}
              />

              {/* ── Scrollable timecard table + summary ──────────────── */}
              <div className={`${grid.cardScroll} flex-1 overflow-y-auto`}>
                <style>{phoneGridCss(grid.days, phoneColumns)}</style>
                <table className={`${grid.days} w-full text-sm`}>
                  {/* Two header rows, as the timesheet template draws them. The
                      vertical rules are what make "Punches" and "Calculated
                      Hours" read as two different kinds of number rather than
                      one wide row: the left group is what somebody recorded, the
                      right group is what the rules engine made of it, and only
                      one of the two is worth arguing with.

                      Row two sticks 24px down so both rows stay visible over a
                      fortnight of scrolling — a group label that scrolls away
                      takes the meaning of the columns with it. */}
                  {/* One light header row: the column names say what each
                      group is, so the old "Time clock" and "Paid hours" row,
                      the grey band and the vertical rules between groups
                      went, and the grid reads as a list, not a spreadsheet. */}
                  <THead>
                    <TR>
                      <TH style={{ ...GRID_HEAD, width: 28, padding: "0 0 0 8px" }} />
                      <TH style={GRID_HEAD}>Day</TH>
                      <TH style={GRID_HEAD}>Clock in</TH>
                      <TH style={GRID_HEAD}>Clock out</TH>
                      <TH numeric style={{ ...GRID_HEAD, paddingLeft: 24 }}>Regular</TH>
                      <TH numeric style={GRID_HEAD}>Overtime</TH>
                      <TH numeric style={GRID_HEAD}>Double</TH>
                      <TH numeric style={{ ...GRID_HEAD, paddingRight: 32 }}>Total</TH>
                      {showMealColumn && <TH style={GRID_HEAD}>Meal break</TH>}
                      {payCodes.length > 0 && <TH style={{ ...GRID_HEAD, paddingLeft: 8, paddingRight: 8 }}>Pay code</TH>}
                      {reasonCodes.length > 0 && <TH style={{ ...GRID_HEAD, paddingLeft: 8, paddingRight: 8 }}>Reason</TH>}
                      <TH align="center" style={{ ...GRID_HEAD, width: 28, paddingLeft: 4, paddingRight: 4 }}>Notes</TH>
                      {canDeleteManual && <TH style={{ ...GRID_HEAD, width: 32, paddingLeft: 4, paddingRight: 4 }} />}
                    </TR>
                  </THead>
                  <tbody>
                    {(() => {
                      const listEmpForSalary = employees.find((e) => e.employeeId === selectedEmployeeId);
                      const isSalaryEmployee =
                        (timecard?.employee.payType ?? listEmpForSalary?.payType) === "SALARY";
                      const startDay = timecard?.employee.startedOn ?? listEmpForSalary?.startedOn;
                      const endDay = timecard?.employee.endedOn ?? listEmpForSalary?.endedOn ?? null;
                      const SALARY_VIRTUAL_MINS = 480;
                      // Pay weeks, counted from the first day on screen (the
                      // period's start, or the custom range's), the same weeks
                      // the summary's Week view adds up. Labelled only when
                      // there is more than one, so a weekly card has none.
                      const periodEntryForWeeks = timecard ? timecard.payPeriod : sortedPeriods.find((p) => p.id === selectedPeriodId);
                      const lastPeriodDay = periodEntryForWeeks ? lastDayOf(periodEntryForWeeks.endDate) : days[days.length - 1];
                      const firstDay = days[0];
                      const dayIndex = (d: Date) => Math.round((d.getTime() - firstDay.getTime()) / 86_400_000);
                      const multiWeek = !!firstDay && dayIndex(lastPeriodDay) >= 7;
                      return days.map((day) => {
                      const dayKey = format(day, "yyyy-MM-dd");
                      const dayPunches = punchesForDay(day);
                      // Only hours entered with Add time: no meal is deducted from them
                      // (segment-builder skips hoursOnly pairs), so none to waive.
                      const dayClockIns = dayPunches.filter((p) => p.punchType === "CLOCK_IN");
                      const hoursEnteredOnly = dayClockIns.length > 0 && dayClockIns.every((p) => p.hoursOnly);
                      const daySegments = segmentsForDay(day);
                      const isWeekend = [0, 6].includes(day.getDay());
                      const isExpanded = expandedDays.has(dayKey);
                      const isTodayRow = isSameDay(day, today);
                      const offset = dayIndex(day);
                      const startsWeek = multiWeek && offset % 7 === 0;
                      const weekEnd = new Date(Math.min(addDays(day, 6).getTime(), lastPeriodDay.getTime()));

                      // The day rule every timecard grid shares (lib/payroll/timecard-hours):
                      // leave and holiday under Regular, meal premium on its own line.
                      const { reg, ot, dt, total: dailyTotal } = dayHours(daySegments);

                      const pairs = buildPunchPairs(dayPunches);
                      const dayMeals = mealBreaksOn(dayPunches, pairs);
                      const mealTimes = dayMeals.length > 0 ? (
                        <div className="flex flex-col" title="Meal punched with Start meal and End meal">
                          {dayMeals.map(([from, to], i) => (
                            // One line on a desktop row, like every other cell; a phone's
                            // quarter width cell breaks between the halves.
                            <span key={i} className={phone ? "flex flex-wrap gap-x-1" : "flex flex-nowrap gap-x-1"} style={{ font: "var(--type-body2)", color: "var(--text-primary)", fontVariantNumeric: "tabular-nums" }}>
                              <span className="whitespace-nowrap">{from}</span>
                              <span className="whitespace-nowrap">{to}</span>
                            </span>
                          ))}
                        </div>
                      ) : null;
                      const firstIn = pairs[0]?.inPunch ?? undefined;
                      const lastOut = pairs[0]?.outPunch ?? undefined;

                      const leaveSegments = daySegments.filter(
                        (s) => s.segmentType === "LEAVE"
                      );
                      // The line the day row stands for (its pay code cell's): the
                      // day's other leave lines show beneath it without opening the
                      // day, so a day of FMLA and Unpaid Time Off shows both (11/12).
                      const dayRowSeg =
                        daySegments.find((s) => (s.segmentType === "WORK" || s.segmentType === "LEAVE") && s.durationMinutes > 0) ??
                        daySegments.find((s) => s.segmentType === "WORK" || s.segmentType === "LEAVE");

                      const hasActivity =
                        dayPunches.length > 0 || daySegments.length > 0;

                      // Exception-based highlighting
                      const dayStr = format(day, "yyyy-MM-dd");
                      const dayExceptions = timecard
                        ? timecard.exceptions.filter(
                            (e) =>
                              format(
                                atSite(e.occurredAt),
                                "yyyy-MM-dd"
                              ) === dayStr
                          )
                        : [];
                      const hasException = dayExceptions.length > 0;
                      const hasMissingPunch = dayExceptions.some(
                        (e) => e.exceptionType === "MISSING_PUNCH"
                      );
                      // Consider a day "absent" if it's a weekday, not today,
                      // past, has no punches and no leave segments.
                      // Salary employees get virtual 8h credit — never absent.
                      const isPast = day < today;
                      // Before they started: not absent, and no salary hours (the
                      // timecard engine's rule, startedOn in segment-builder).
                      const beforeStart = !!startDay && dayStr < startDay;
                      // After their last day: the same, for someone terminated.
                      const afterEnd = !!endDay && dayStr > endDay;
                      const isSalaryVirtualDay =
                        !timecard && isSalaryEmployee && !isWeekend && !isTodayRow && isPast && !beforeStart && !afterEnd;
                      const isAbsent =
                        !isWeekend &&
                        !isTodayRow &&
                        isPast &&
                        dayPunches.length === 0 &&
                        leaveSegments.length === 0 &&
                        daySegments.length === 0 &&
                        !isSalaryVirtualDay &&
                        !holidayRemovedOn(dayStr) &&
                        !beforeStart &&
                        !afterEnd;

                      const mainPunchIds = [firstIn?.id, lastOut?.id].filter(Boolean) as string[];
                      const isMainRowPendingDelete = mainPunchIds.length > 0 && pendingDeletions.some(
                        (d) => d.punchIds.join(",") === mainPunchIds.join(",")
                      );

                      return (
                        <React.Fragment key={dayKey}>
                          {/* The week a day belongs to, as a quiet label over its
                              first day rather than a heavy rule between weeks. */}
                          {startsWeek && (
                            <tr data-row="week">
                              <td colSpan={colCount} className="px-4 pb-1.5 pt-4" style={{ borderBottom: "1px solid var(--stroke-divider)" }}>
                                <span style={{ font: "var(--type-caption1)", fontWeight: "var(--weight-semibold)", color: "var(--text-secondary)" }}>
                                  Week {Math.floor(offset / 7) + 1}
                                </span>
                                <span className="tabular" style={{ font: "var(--type-caption1)", color: "var(--text-tertiary)" }}>
                                  {"  ·  "}
                                  {format(day, "MMM d")} to {format(weekEnd, "MMM d")}
                                </span>
                              </td>
                            </tr>
                          )}

                          {/* Day summary row. What is wrong with a day is said by
                              one small tag on its date (Absent, Missed punch,
                              Today) rather than by tinting the whole row, which
                              needed a colour legend to be read at all. */}
                          <tr
                            data-row="day"
                            // On a phone a closed day is read, not edited, and
                            // any day opens with a tap (timecard-phone-grid.ts).
                            data-open={isExpanded ? "true" : undefined}
                            className={`transition-colors ${isMainRowPendingDelete ? "opacity-40 line-through" : ""} ${
                              !isMainRowPendingDelete ? "hover:bg-[var(--ta-row-hover)]" : ""
                            } ${hasActivity ? "cursor-pointer" : ""}`}
                            style={{ borderBottom: "1px solid var(--stroke-divider)" }}
                            onClick={
                              hasActivity || phone
                                ? () => toggleDay(dayKey)
                                : undefined
                            }
                          >
                            {/* Expand chevron / activity indicator */}
                            <td className="w-7 pl-2 pr-0 text-center">
                              {hasActivity ? (
                                <ChevronRight
                                  className={`inline h-3.5 w-3.5 transition-transform ${
                                    isExpanded ? "rotate-90" : ""
                                  }`}
                                  style={{ color: "var(--icon-secondary)" }}
                                />
                              ) : isTodayRow ? (
                                <span
                                  className="inline-block h-1.5 w-1.5 rounded-full"
                                  style={{ background: "var(--fill-accent)" }}
                                />
                              ) : null}
                            </td>

                            {/* The day, as people say it, and at most one tag for
                                what needs attention on it. */}
                            <td className="px-3 py-2">
                              {(() => {
                                const tag = waitingDays.has(dayKey)
                                  ? { text: "Waiting for approval", bg: "var(--surface-info)", fg: "var(--text-accent)" }
                                  : isAbsent
                                  ? { text: "Absent", bg: "var(--surface-error)", fg: "var(--text-error)" }
                                  : hasMissingPunch
                                    ? { text: "Missed punch", bg: "var(--surface-warning)", fg: "var(--text-warning)" }
                                    : hasException
                                      ? {
                                          text:
                                            dayExceptions.length === 1
                                              ? (EXCEPTION_FILTER_OPTIONS.find((o) => o.id === dayExceptions[0].exceptionType)?.name ?? "Exception")
                                              : `${dayExceptions.length} exceptions`,
                                          bg: "var(--surface-warning)",
                                          fg: "var(--text-warning)",
                                        }
                                      : isTodayRow
                                        ? { text: "Today", bg: "var(--surface-info)", fg: "var(--text-accent)" }
                                        : null;
                                return (
                                  <span className="flex items-center gap-2 whitespace-nowrap">
                                    <span
                                      className="tabular"
                                      style={{
                                        font: "var(--type-body1)",
                                        fontWeight: isWeekend ? undefined : "var(--weight-medium)",
                                        color: isWeekend ? "var(--text-tertiary)" : "var(--text-primary)",
                                      }}
                                    >
                                      {format(day, "EEE, MMM d")}
                                    </span>
                                    {tag && (
                                      <span
                                        className="inline-flex h-5 items-center rounded-full px-2"
                                        style={{ background: tag.bg, color: tag.fg, font: "var(--type-caption1)", fontWeight: "var(--weight-semibold)" }}
                                        title={dayExceptions.map((e) => EXCEPTION_FILTER_OPTIONS.find((o) => o.id === e.exceptionType)?.name ?? e.exceptionType).join(", ") || undefined}
                                      >
                                        {tag.text}
                                      </span>
                                    )}
                                  </span>
                                );
                              })()}
                            </td>

                            {/* In time */}
                            <td
                              data-punch={firstIn?.punchType}
                              className="px-2 py-1"
                              style={{
                                font: "var(--type-body1)",
                                fontVariantNumeric: "tabular-nums",
                                color: isAbsent ? "var(--text-error)" : "var(--text-secondary)",
                              }}
                              onClick={(e) => e.stopPropagation()}
                            >
                              {addingPunch?.dayKey === dayKey && addingPunch.pairIndex === 0 && addingPunch.punchType === "CLOCK_IN" ? (
                                <InlinePunchEdit
                                  timeStr={editTimeStr} amPm={editAmPm} error={editError} isPending={isPending}
                                  onTimeChange={setEditTimeStr}
                                  onAmPmToggle={() => setEditAmPm((p) => p === "AM" ? "PM" : "AM")}
                                  onBlurSave={handleAddPunchBlur}
                                  onCancel={cancelEditing}
                                />
                              ) : firstIn && editingPunchId === firstIn.id ? (
                                <InlinePunchEdit
                                  timeStr={editTimeStr} amPm={editAmPm} error={editError} isPending={isPending}
                                  onTimeChange={setEditTimeStr}
                                  onAmPmToggle={() => setEditAmPm((p) => p === "AM" ? "PM" : "AM")}
                                  onBlurSave={handleCorrectPunchBlur}
                                  onCancel={cancelEditing}
                                  onDelete={canRemovePunch(firstIn) ? (reason) => deletePunchDirect(firstIn.id, reason) : undefined}
                                />
                              ) : firstIn?.hoursOnly ? (
                                hoursEntryCell
                              ) : firstIn ? (
                                <button
                                  type="button"
                                  onClick={() => startEditing(firstIn)}
                                  disabled={!canChangePunch(firstIn)}
                                  className={canChangePunch(firstIn) ? gridCellButtonClass : "bg-transparent"} style={punchStyle(firstIn)} title={punchTitle(firstIn)}
                                >
                                  {pendingPunchEdits.has(firstIn.id) ? format(pendingPunchEdits.get(firstIn.id)!, "h:mm a") : format(atSite(firstIn.roundedTime), "h:mm a")}{mealMark(firstIn)}
                                </button>
                              ) : (() => {
                                const pendingNewIn = pendingNewPunches.find((p) => p.dayKey === dayKey && p.pairIndex === 0 && p.punchType === "CLOCK_IN");
                                if (pendingNewIn) return (
                                  <div className="flex items-center gap-0.5">
                                    <span className="tabular" style={{ font: "var(--type-body2)", fontWeight: "var(--weight-medium)", color: "var(--text-warning)" }}>{format(pendingNewIn.punchDate, "h:mm a")}</span>
                                    <button type="button" onClick={() => setPendingNewPunches((prev) => prev.filter((p) => !(p.dayKey === dayKey && p.pairIndex === 0 && p.punchType === "CLOCK_IN")))} className="rounded bg-transparent p-0.5 ta-hoverable" style={{ border: 0, cursor: "pointer", color: "var(--icon-error)" }} title="Remove pending"><X className="h-2.5 w-2.5" /></button>
                                  </div>
                                );
                                return hasMissingPunch && canAddOnDay(dayKey) ? (
                                  <button
                                    type="button"
                                    onClick={() => startAddingPunch(dayKey, 0, "CLOCK_IN", day, lastOut ? (pendingPunchEdits.get(lastOut.id) ?? atSite(lastOut.roundedTime)) : null)}
                                    className={gridCellButtonClass}
                                    style={{ ...punchCellStyle(true, true), fontWeight: "var(--weight-medium)" }}
                                    title="Click to add the missing punch"
                                  >
                                    Missing
                                  </button>
                                ) : hasMissingPunch ? (
                                  <span style={{ font: "var(--type-body1)", fontWeight: "var(--weight-medium)", color: "var(--text-warning)" }}>Missing</span>
                                ) : canAddOnDay(dayKey) ? (
                                  <button
                                    type="button"
                                    onClick={() => startAddingPunch(dayKey, 0, "CLOCK_IN", day)}
                                    className={gridCellButtonClass}
                                    style={{ ...punchCellStyle(false, true), color: "var(--text-disabled)" }}
                                  >
                                    —
                                  </button>
                                ) : (
                                  <span style={{ color: "var(--text-disabled)" }}>—</span>
                                );
                              })()}
                            </td>

                            {/* Out time */}
                            <td
                              data-punch={lastOut?.punchType}
                              className="px-2 py-1"
                              style={{ font: "var(--type-body1)", fontVariantNumeric: "tabular-nums", color: "var(--text-secondary)" }}
                              onClick={(e) => e.stopPropagation()}
                            >
                              {addingPunch?.dayKey === dayKey && addingPunch.pairIndex === 0 && addingPunch.punchType === "CLOCK_OUT" ? (
                                <InlinePunchEdit
                                  timeStr={editTimeStr} amPm={editAmPm} error={editError} isPending={isPending}
                                  onTimeChange={setEditTimeStr}
                                  onAmPmToggle={() => setEditAmPm((p) => p === "AM" ? "PM" : "AM")}
                                  onBlurSave={handleAddPunchBlur}
                                  onCancel={cancelEditing}
                                />
                              ) : lastOut && editingPunchId === lastOut.id ? (
                                <InlinePunchEdit
                                  timeStr={editTimeStr} amPm={editAmPm} error={editError} isPending={isPending}
                                  onTimeChange={setEditTimeStr}
                                  onAmPmToggle={() => setEditAmPm((p) => p === "AM" ? "PM" : "AM")}
                                  onBlurSave={handleCorrectPunchBlur}
                                  onCancel={cancelEditing}
                                  onDelete={canRemovePunch(lastOut) ? (reason) => deletePunchDirect(lastOut.id, reason) : undefined}
                                />
                              ) : lastOut?.hoursOnly ? (
                                hoursEntryCell
                              ) : lastOut ? (
                                <button
                                  type="button"
                                  onClick={() => startEditing(lastOut)}
                                  disabled={!canChangePunch(lastOut)}
                                  className={canChangePunch(lastOut) ? gridCellButtonClass : "bg-transparent"} style={punchStyle(lastOut)} title={punchTitle(lastOut)}
                                >
                                  {pendingPunchEdits.has(lastOut.id) ? format(pendingPunchEdits.get(lastOut.id)!, "h:mm a") : format(atSite(lastOut.roundedTime), "h:mm a")}{mealMark(lastOut)}
                                </button>
                              ) : (() => {
                                const pendingNewOut = pendingNewPunches.find((p) => p.dayKey === dayKey && p.pairIndex === 0 && p.punchType === "CLOCK_OUT");
                                if (pendingNewOut) return (
                                  <div className="flex items-center gap-0.5">
                                    <span className="tabular" style={{ font: "var(--type-body2)", fontWeight: "var(--weight-medium)", color: "var(--text-warning)" }}>{format(pendingNewOut.punchDate, "h:mm a")}</span>
                                    <button type="button" onClick={() => setPendingNewPunches((prev) => prev.filter((p) => !(p.dayKey === dayKey && p.pairIndex === 0 && p.punchType === "CLOCK_OUT")))} className="rounded bg-transparent p-0.5 ta-hoverable" style={{ border: 0, cursor: "pointer", color: "var(--icon-error)" }} title="Remove pending"><X className="h-2.5 w-2.5" /></button>
                                  </div>
                                );
                                return hasMissingPunch && canAddOnDay(dayKey) && (!!canEdit || onRegularCode(firstIn)) ? (
                                  <button
                                    type="button"
                                    onClick={() => startAddingPunch(dayKey, 0, "CLOCK_OUT", day, firstIn ? (pendingPunchEdits.get(firstIn.id) ?? atSite(firstIn.roundedTime)) : null)}
                                    className={gridCellButtonClass}
                                    style={{ ...punchCellStyle(true, true), fontWeight: "var(--weight-medium)" }}
                                    title="Click to add the missing punch"
                                  >
                                    Missing
                                  </button>
                                ) : hasMissingPunch ? (
                                  <span style={{ font: "var(--type-body1)", fontWeight: "var(--weight-medium)", color: "var(--text-warning)" }}>Missing</span>
                                ) : canAddOnDay(dayKey) ? (
                                  <button
                                    type="button"
                                    onClick={() => startAddingPunch(dayKey, 0, "CLOCK_OUT", day)}
                                    className={gridCellButtonClass}
                                    style={{ ...punchCellStyle(false, true), color: "var(--text-disabled)" }}
                                  >
                                    —
                                  </button>
                                ) : null;
                              })()}
                            </td>

                            {/* Reg */}
                            {(() => {
                              const canAddHours = canAddOnDay(dayKey) && (!!timecard || canSend) && dayPunches.length === 0 && reg === 0 && !isSalaryVirtualDay && !isTodayRow;
                              const isEditingThis = editingHours?.dayKey === dayKey;
                              const pendingHours = pendingHoursEntries.find((e) => e.dayKey === dayKey)?.hours;
                              return (
                                <td
                                  className="tabular px-3 py-1.5 text-right"
                                  style={{
                                    font: "var(--type-body1)",
                                    color: isAbsent
                                      ? "var(--text-error)"
                                      : hasMissingPunch
                                        ? "var(--text-warning)"
                                        : reg > 0 || isSalaryVirtualDay
                                          ? "var(--text-secondary)"
                                          : "var(--text-disabled)",
                                  }}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {isEditingThis ? (
                                    <div className="flex flex-col items-end gap-0.5">
                                      <div className="flex items-center gap-1">
                                        <input
                                          type="text"
                                          autoFocus
                                          value={editingHours.value}
                                          onChange={(e) => setEditingHours({ dayKey, value: e.target.value })}
                                          onBlur={handleHoursBlur}
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter") { e.preventDefault(); handleHoursBlur(); }
                                            if (e.key === "Escape") { e.preventDefault(); setEditingHours(null); setHoursError(null); }
                                          }}
                                          placeholder="0.00"
                                          className="ta-cell"
                                          style={{ width: 56, minWidth: 0, height: 24, textAlign: "right", borderColor: "var(--stroke-accent)" }}
                                        />
                                        <span style={{ font: "var(--type-body2)", color: "var(--text-tertiary)" }}>h</span>
                                      </div>
                                      {hoursError && (
                                        <span style={{ font: "var(--type-caption1)", color: "var(--text-error)" }}>{hoursError}</span>
                                      )}
                                    </div>
                                  ) : pendingHours !== undefined ? (
                                    <span style={{ fontWeight: "var(--weight-medium)", color: "var(--text-warning)" }}>{pendingHours.toFixed(2)}</span>
                                  ) : canAddHours ? (
                                    <button
                                      type="button"
                                      title="Add manual hours"
                                      onClick={() => { setEditingHours({ dayKey, value: "" }); setHoursError(null); }}
                                      className={gridCellButtonClass}
                                      style={{ ...punchCellStyle(false, true), color: "inherit" }}
                                    >
                                      {isAbsent ? "0.00" : "—"}
                                    </button>
                                  ) : (
                                    isAbsent ? "0.00" : hasMissingPunch ? "—" : (reg > 0 || isSalaryVirtualDay) ? minutesToHoursDecimal(reg || SALARY_VIRTUAL_MINS) : "—"
                                  )}
                                </td>
                              );
                            })()}

                            {/* OT */}
                            <td
                              className="tabular px-3 py-1.5 text-right"
                              style={{
                                font: "var(--type-body1)",
                                fontWeight: ot > 0 && !isAbsent && !hasMissingPunch ? "var(--weight-semibold)" : undefined,
                                color: isAbsent
                                  ? "var(--text-error)"
                                  : hasMissingPunch
                                    ? "var(--text-warning)"
                                    : ot > 0
                                      ? "var(--text-warning)"
                                      : "var(--text-disabled)",
                              }}
                            >
                              {hasMissingPunch ? "—" : ot > 0 ? minutesToHoursDecimal(ot) : "—"}
                            </td>

                            {/* DT */}
                            <td
                              className="tabular px-3 py-1.5 text-right"
                              style={{
                                font: "var(--type-body1)",
                                fontWeight: dt > 0 && !isAbsent && !hasMissingPunch ? "var(--weight-semibold)" : undefined,
                                color: isAbsent
                                  ? "var(--text-error)"
                                  : hasMissingPunch
                                    ? "var(--text-warning)"
                                    : dt > 0
                                      ? "var(--text-error)"
                                      : "var(--text-disabled)",
                              }}
                            >
                              {hasMissingPunch ? "—" : dt > 0 ? minutesToHoursDecimal(dt) : "—"}
                            </td>

                            {/* Total */}
                            <td
                              className="tabular py-1.5 pl-3 pr-8 text-right"
                              style={{
                                font: "var(--type-body1)",
                                fontWeight:
                                  isAbsent || hasMissingPunch || dailyTotal > 0 || isSalaryVirtualDay
                                    ? "var(--weight-bold)"
                                    : undefined,
                                color: isAbsent
                                  ? "var(--text-error)"
                                  : hasMissingPunch
                                    ? "var(--text-warning)"
                                    : dailyTotal > 0 || isSalaryVirtualDay
                                      ? "var(--text-primary)"
                                      : "var(--text-disabled)",
                              }}
                            >
                              {isAbsent ? "0.00" : hasMissingPunch ? "—" : (dailyTotal > 0 || isSalaryVirtualDay) ? minutesToHoursDecimal(dailyTotal || SALARY_VIRTUAL_MINS) : "—"}
                            </td>

                            {/* Meal cell: the auto deduct waiver when the shift (or, with no
                                shift, the rule set) deducts meals. A meal premium is waived
                                on its own line below instead, so the day row stays quiet. */}
                            {showMealColumn && !effectiveAutoDeductMeal && (
                              <td className="px-3 py-1 text-left">
                                {dayMeals.length > 0 ? mealTimes : (
                                  <span style={{ font: "var(--type-body2)", color: "var(--text-disabled)" }}>—</span>
                                )}
                              </td>
                            )}
                            {showMealColumn && effectiveAutoDeductMeal && (() => {
                              const rawWorkMins = daySegments.filter((s) => s.segmentType === "WORK").reduce((a, s) => a + s.durationMinutes, 0);
                              const mealSeg = daySegments.find((s) => s.segmentType === "MEAL");
                              const totalWorkForThreshold = rawWorkMins + (mealSeg?.durationMinutes ?? 0);
                              const dbWaiver = timecard?.mealWaivers.find((w) => w.segmentDate === dayStr);
                              const waiverToggled = pendingWaiverToggles.has(dayStr);
                              const effectiveHasWaiver = waiverToggled ? !dbWaiver : !!dbWaiver;
                              const waiverWaiting = waitingItems.find((i) => i.kind === "MEAL_WAIVER" && i.day === dayStr);
                              return (
                                <td className="px-3 py-1 text-left" onClick={(e) => e.stopPropagation()}>
                                  {waiverWaiting ? (
                                    <span title="Waiting for approval">
                                      <Badge tone="info" size="sm">{waiverWaiting.waive ? "Waive: waiting" : "Unwaive: waiting"}</Badge>
                                    </span>
                                  ) : dayPunches.some(isMealPunch) ? (
                                    // A punched meal: nothing is deducted automatically that day
                                    // (applyAutoMealDeduction), so there is nothing to waive. One
                                    // that splits the rows is read there.
                                    mealTimes ?? <span style={{ font: "var(--type-body2)", color: "var(--text-disabled)" }}>—</span>
                                  ) : hoursEnteredOnly || totalWorkForThreshold <= effectiveMealBreakAfterMinutes ? (
                                    <span style={{ font: "var(--type-body2)", color: "var(--text-disabled)" }}>—</span>
                                  ) : effectiveHasWaiver ? (
                                    <div className="flex items-center gap-1.5">
                                      {canWaiveMeal(dayStr) ? (
                                        <button
                                          type="button"
                                          onClick={() => handleToggleWaiver(dayStr)}
                                          title="Click to remove waiver"
                                          className="inline-flex items-center rounded-full px-2 py-0.5 transition-colors"
                                          style={{
                                            font: "var(--type-body2)",
                                            fontWeight: "var(--weight-medium)",
                                            background: "var(--surface-warning)",
                                            color: "var(--text-warning)",
                                            border: `1px solid ${waiverToggled ? "var(--stroke-warning)" : "transparent"}`,
                                            cursor: "pointer",
                                          }}
                                        >
                                          {waiverToggled ? "Waived*" : "Waived"}
                                        </button>
                                      ) : (
                                        <Badge tone="warning" size="sm">Waived</Badge>
                                      )}
                                      {waiverError && (
                                        <span style={{ font: "var(--type-caption1)", color: "var(--text-error)" }}>{waiverError}</span>
                                      )}
                                    </div>
                                  ) : canWaiveMeal(dayStr) ? (
                                    <div className="flex items-center gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => handleToggleWaiver(dayStr)}
                                        className="rounded-full px-2 py-0.5 transition-colors"
                                        style={{
                                          font: "var(--type-body2)",
                                          background: waiverToggled ? "var(--surface-warning)" : "var(--fill-hover)",
                                          color: waiverToggled ? "var(--text-warning)" : "var(--text-secondary)",
                                          border: `1px solid ${waiverToggled ? "var(--stroke-warning)" : "transparent"}`,
                                          cursor: "pointer",
                                        }}
                                      >
                                        {waiverToggled ? "Waive*" : "Waive"}
                                      </button>
                                      {waiverError && (
                                        <span style={{ font: "var(--type-caption1)", color: "var(--text-error)" }}>{waiverError}</span>
                                      )}
                                    </div>
                                  ) : (
                                    <span style={{ font: "var(--type-body2)", color: "var(--text-disabled)" }}>—</span>
                                  )}
                                </td>
                              );
                            })()}

                            {/* Pay code */}
                            {payCodes.length > 0 && (
                              <td className="px-2 py-1.5"  onClick={(e) => e.stopPropagation()}>
                                {(() => {
                                  // The day's hours first: on a salaried day the day's own
                                  // code (a 0-minute line) sits beside them, and shown when it
                                  // came first in the list, the row named a code the hours,
                                  // and so the summary, were not paid under.
                                  const isCodeSeg = (s: { segmentType: string }) => s.segmentType === "WORK" || s.segmentType === "LEAVE";
                                  const workSeg = daySegments.find((s) => isCodeSeg(s) && s.durationMinutes > 0) ?? daySegments.find(isCodeSeg);
                                  // 0-duration marker = absent day with a code override
                                  const isMarker = !!workSeg && workSeg.durationMinutes === 0;
                                  const dayStr = format(day, "yyyy-MM-dd");

                                  // A paid holiday with no other hours: the holiday's code,
                                  // before any code picked on the day (12/09).
                                  const paidHoliday = daySegments.find((s) => s.segmentType === "HOLIDAY" && s.durationMinutes > 0);
                                  if (paidHoliday && (!workSeg || isMarker)) {
                                    return holidayCodeCell(dayStr, paidHoliday, isMarker ? workSeg : undefined);
                                  }

                                  // Missed-punch day: past day with punches but no work segments and no marker.
                                  // Excludes today — an open clock-in (still working) is not a missed punch.
                                  // Punches only waiting for HR are not on the timecard yet: no missed punch, so no Absent.
                                  const isMissedPunchDay = !isTodayRow && dayPunches.some((p) => p.submitted?.kind !== "add") && daySegments.filter(s => s.segmentType === "WORK").length === 0 && !isMarker;


                                  if (isAbsent || isMarker || isMissedPunchDay || (isSalaryVirtualDay && daySegments.length === 0)) {
                                    if (canEdit) {
                                      const absentKey = `absent:${dayStr}`;
                                      const absentPending = pendingPayCodes.has(absentKey);
                                      // Pre-populate missed-punch days with the rule set's default pay code
                                      // so the dropdown doesn't show "Absent" before a recalculate creates the marker.
                                      const regularId = !isMarker && isMissedPunchDay
                                        ? (timecard?.employee.ruleSet?.defaultPayCodeId ?? payCodes.find((pc) => pc.code === 0)?.id ?? "")
                                        : "";
                                      const currentValue = absentPending
                                        ? (pendingPayCodes.get(absentKey) ?? "")
                                        : isMarker
                                          ? (workSeg.payCode?.id ?? "")
                                          : regularId;
                                      return (
                                        <select
                                          value={currentValue}
                                          onChange={(e) =>
                                            handleAbsentDayPayCodeChange(timecard?.timesheetId ?? null, dayStr, e.target.value)
                                          }
                                          className={`ta-field ${grid.ghostSelect}`}
                                          style={gridSelectStyle(absentPending, 168)}
                                        >
                                          <option value="">Absent</option>
                                          {payCodes.map((pc) => (
                                            <option key={pc.id} value={pc.id}>
                                              {payCodeOption(pc)}
                                            </option>
                                          ))}
                                        </select>
                                      );
                                    }
                                    // Read-only locked view
                                    if (isMarker && workSeg.payCode) {
                                      return <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>{payCodeName(workSeg.payCode)}</span>;
                                    }
                                    return <span style={{ font: "var(--type-body2)", color: "var(--text-error)" }}>Absent</span>;
                                  }

                                  // Non-working day (weekend or not scheduled): show blank dropdown like REASON.
                                  // Skip this branch when there are actual work segments (e.g. a manually added entry).
                                  if (isWeekend && !workSeg) {
                                    if (canEdit) {
                                      const absentKey = `absent:${dayStr}`;
                                      const absentPending = pendingPayCodes.has(absentKey);
                                      const dayMarker = daySegments.find((s) => s.segmentType === "LEAVE" && s.durationMinutes === 0);
                                      return (
                                        <select
                                          value={absentPending ? (pendingPayCodes.get(absentKey) ?? "") : (dayMarker?.payCode?.id ?? "")}
                                          onChange={(e) => handleAbsentDayPayCodeChange(timecard?.timesheetId ?? null, dayStr, e.target.value)}
                                          className={`ta-field ${grid.ghostSelect}`}
                                          style={gridSelectStyle(absentPending, 168)}
                                        >
                                          <option value="">None</option>
                                          {payCodes.map((pc) => (
                                            <option key={pc.id} value={pc.id}>{payCodeOption(pc)}</option>
                                          ))}
                                        </select>
                                      );
                                    }
                                    const dayMarker = daySegments.find((s) => s.segmentType === "LEAVE" && s.durationMinutes === 0);
                                    return dayMarker?.payCode
                                      ? <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>{payCodeName(dayMarker.payCode)}</span>
                                      : null;
                                  }

                                  // Working day with no segments yet (open punch today, or future day).
                                  // Show an editable blank dropdown so the user can pre-set the code.
                                  if (!workSeg) {
                                    if (canEdit) {
                                      const absentKey = `absent:${dayStr}`;
                                      const absentPending = pendingPayCodes.has(absentKey);
                                      const defaultId = dayPunches.length > 0
                                        ? (timecard?.employee.ruleSet?.defaultPayCodeId ?? "")
                                        : "";
                                      return (
                                        <select
                                          value={absentPending ? (pendingPayCodes.get(absentKey) ?? "") : defaultId}
                                          onChange={(e) =>
                                            handleAbsentDayPayCodeChange(timecard?.timesheetId ?? null, dayStr, e.target.value)
                                          }
                                          className={`ta-field ${grid.ghostSelect}`}
                                          style={gridSelectStyle(absentPending, 168)}
                                        >
                                          <option value="">None</option>
                                          {payCodes.map((pc) => (
                                            <option key={pc.id} value={pc.id}>
                                              {payCodeOption(pc)}
                                            </option>
                                          ))}
                                        </select>
                                      );
                                    }
                                    return null;
                                  }

                                  const workSegPending = pendingPayCodes.has(workSeg.id);
                                  return canEdit ? (
                                    <select
                                      value={workSegPending ? (pendingPayCodes.get(workSeg.id) ?? "") : (workSeg.payCode?.id ?? "")}
                                      onChange={(e) => handlePayCodeChange(workSeg.id, e.target.value, dayKey)}
                                      className={`ta-field ${grid.ghostSelect}`}
                                      style={gridSelectStyle(workSegPending, 168)}
                                    >
                                      <option value="">None</option>
                                      {payCodes.map((pc) => (
                                        <option key={pc.id} value={pc.id}>
                                          {payCodeOption(pc)}
                                        </option>
                                      ))}
                                    </select>
                                  ) : workSeg.payCode ? (
                                    <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                                      {payCodeName(workSeg.payCode)}
                                    </span>
                                  ) : null;
                                })()}
                              </td>
                            )}

                            {/* Reason code */}
                            {reasonCodes.length > 0 && (
                              <td
                                className="px-2 py-1.5"
                                onClick={(e) => e.stopPropagation()}
                                style={(() => {
                                  const dr = timecard?.dayReasons.find((d) => d.segmentDate === format(day, "yyyy-MM-dd"));
                                  const color = dr?.reasonCode.color;
                                  return color ? { backgroundColor: color + "33" } : undefined;
                                })()}
                              >
                                {(() => {
                                  const dayStr = format(day, "yyyy-MM-dd");
                                  const dayReason = timecard?.dayReasons.find((dr) => dr.segmentDate === dayStr);
                                  const reasonPending = pendingReasonCodes.has(dayStr);
                                  if (canEdit) {
                                    return (
                                      <select
                                        value={reasonPending ? (pendingReasonCodes.get(dayStr) ?? "") : (dayReason?.reasonCodeId ?? "")}
                                        onChange={(e) => handleDayReasonCodeChange(timecard?.timesheetId ?? null, dayStr, e.target.value)}
                                        className={`ta-field ${grid.ghostSelect}`}
                                        style={gridSelectStyle(reasonPending, 150)}
                                      >
                                        <option value="">None</option>
                                        {reasonCodes.map((rc) => (
                                          <option key={rc.id} value={rc.id}>
                                            {reasonName(rc)}
                                          </option>
                                        ))}
                                      </select>
                                    );
                                  }
                                  return dayReason ? (
                                    <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>{reasonName(dayReason.reasonCode)}</span>
                                  ) : null;
                                })()}
                              </td>
                            )}

                            {/* Notes icon */}
                            <td className="w-7 px-1 py-1.5 text-center" onClick={(e) => e.stopPropagation()}>
                              {(() => {
                                const dayStr = format(day, "yyyy-MM-dd");
                                // If the day has manual continuation rows, those rows own the amber
                                // indicator — suppress it here so it doesn't double-highlight.
                                const hasManualContinuation = pairs.slice(1).some(
                                  (p) => p.inPunch?.source === "MANUAL" || p.outPunch?.source === "MANUAL"
                                );
                                const allNotes = timecard?.notes.filter((n) => n.noteDate === dayStr).length ?? 0;
                                const dayNoteCount = hasManualContinuation ? 0 : allNotes;
                                return (
                                  <button
                                    type="button"
                                    onClick={() => handleOpenNote(dayStr)}
                                    title={allNotes > 0 ? `${allNotes} note${allNotes !== 1 ? "s" : ""}` : "Add note"}
                                    className="relative rounded bg-transparent p-0.5 ta-hoverable"
                                    style={{
                                      border: 0,
                                      cursor: "pointer",
                                      color: dayNoteCount > 0 ? "var(--icon-warning)" : "var(--icon-tertiary)",
                                    }}
                                  >
                                    <StickyNote className="h-4 w-4" />
                                    {dayNoteCount > 1 && (
                                      <span
                                        className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full"
                                        style={{
                                          background: "var(--fill-warning)",
                                          color: "var(--text-on-accent)",
                                          font: "var(--weight-bold) 9px/1 var(--font-sans)",
                                        }}
                                      >
                                        {dayNoteCount}
                                      </span>
                                    )}
                                  </button>
                                );
                              })()}
                            </td>

                            {/* Delete manual pair — main row (first pair) */}
                            {canDeleteManual && (() => {
                              // A row ending or starting at a meal is half a shift: removing it would leave the meal
                              // without its clock in or out, so only a whole hand entered shift has the bin.
                              const isManualPair = firstIn?.source === "MANUAL" && lastOut?.source === "MANUAL" && !isMealPunch(firstIn) && !isMealPunch(lastOut);
                              const punchIds = [firstIn?.id, lastOut?.id].filter(Boolean) as string[];
                              const inTime = firstIn ? format(atSite(firstIn.roundedTime), "h:mm a") : null;
                              const outTime = lastOut ? format(atSite(lastOut.roundedTime), "h:mm a") : null;
                              const isPendingDelete = pendingDeletions.some((d) => d.punchIds.join(",") === punchIds.join(","));
                              return (
                                <td className="w-8 px-1 text-center" onClick={(e) => e.stopPropagation()}>
                                  {isManualPair && punchIds.length > 0 && (
                                    <button
                                      type="button"
                                      disabled={isPending}
                                      onClick={() => queueDeleteManualPair(punchIds, dayKey, inTime, outTime)}
                                      title={isPendingDelete ? "Undo delete" : "Delete manual entry"}
                                      className="rounded bg-transparent p-0.5 ta-hoverable disabled:opacity-50"
                                      style={{
                                        border: 0,
                                        cursor: "pointer",
                                        color: isPendingDelete ? "var(--icon-error)" : "var(--icon-disabled)",
                                      }}
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  )}
                                </td>
                              );
                            })()}
                          </tr>

                          {/* Continuation rows for additional punch pairs on the same day */}
                          {pairs.slice(1).map((pair, sliceIdx) => {
                            const pairIdx = sliceIdx + 1;
                            const pairIn = pair.inPunch;
                            const pairOut = pair.outPunch;
                            const pairWorkSeg = daySegments.find((s) => {
                              if (s.segmentType !== "WORK") return false;
                              const sStart = new Date(s.startTime).getTime();
                              // truncate to minute — computeSegments uses truncToMin on roundedTime,
                              // so sStart may be up to 59s earlier than the raw roundedTime
                              const inMs = pairIn ? Math.floor(new Date(pairIn.roundedTime).getTime() / 60_000) * 60_000 : 0;
                              const outMs = pairOut ? new Date(pairOut.roundedTime).getTime() : Infinity;
                              return sStart >= inMs && sStart < outMs;
                            }) ?? null;
                            return (
                              <tr
                                data-row="more"
                                data-open={isExpanded ? "true" : undefined}
                                key={`${dayKey}-pair${pairIdx}`}
                                style={{ borderBottom: "1px solid var(--stroke-divider)" }}
                              >
                                {/* Empty chevron */}
                                <td className="w-7 pl-2 pr-0" />
                                {/* Continuation date indicator */}
                                <td className="px-3 py-1">
                                  <span className="ml-4" style={{ color: "var(--text-disabled)" }}>↳</span>
                                </td>
                                {/* In cell */}
                                <td
                                  data-punch={pairIn?.punchType}
                                  className="px-2 py-1"
                                  style={{
                                    font: "var(--type-body1)",
                                    fontVariantNumeric: "tabular-nums",
                                    color: "var(--text-secondary)",
                                  }}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {addingPunch?.dayKey === dayKey && addingPunch.pairIndex === pairIdx && addingPunch.punchType === "CLOCK_IN" ? (
                                    <InlinePunchEdit
                                      timeStr={editTimeStr} amPm={editAmPm} error={editError} isPending={isPending}
                                      onTimeChange={setEditTimeStr}
                                      onAmPmToggle={() => setEditAmPm((p) => p === "AM" ? "PM" : "AM")}
                                      onBlurSave={handleAddPunchBlur}
                                      onCancel={cancelEditing}
                                    />
                                  ) : pairIn && editingPunchId === pairIn.id ? (
                                    <InlinePunchEdit
                                      timeStr={editTimeStr} amPm={editAmPm} error={editError} isPending={isPending}
                                      onTimeChange={setEditTimeStr}
                                      onAmPmToggle={() => setEditAmPm((p) => p === "AM" ? "PM" : "AM")}
                                      onBlurSave={handleCorrectPunchBlur}
                                      onCancel={cancelEditing}
                                      onDelete={canRemovePunch(pairIn) ? (reason) => deletePunchDirect(pairIn.id, reason) : undefined}
                                    />
                                  ) : pairIn?.hoursOnly ? (
                                hoursEntryCell
                              ) : pairIn ? (
                                    <button type="button" onClick={() => startEditing(pairIn)} disabled={!canChangePunch(pairIn)} className={canChangePunch(pairIn) ? gridCellButtonClass : "bg-transparent"} style={punchStyle(pairIn)} title={punchTitle(pairIn)}>{pendingPunchEdits.has(pairIn.id) ? format(pendingPunchEdits.get(pairIn.id)!, "h:mm a") : format(atSite(pairIn.roundedTime), "h:mm a")}{mealMark(pairIn)}</button>
                                  ) : (() => {
                                    const pendingNewPairIn = pendingNewPunches.find((p) => p.dayKey === dayKey && p.pairIndex === pairIdx && p.punchType === "CLOCK_IN");
                                    if (pendingNewPairIn) return (
                                      <div className="flex items-center gap-0.5">
                                        <span className="tabular" style={{ font: "var(--type-body2)", fontWeight: "var(--weight-medium)", color: "var(--text-warning)" }}>{format(pendingNewPairIn.punchDate, "h:mm a")}</span>
                                        <button type="button" onClick={() => setPendingNewPunches((prev) => prev.filter((p) => !(p.dayKey === dayKey && p.pairIndex === pairIdx && p.punchType === "CLOCK_IN")))} className="rounded bg-transparent p-0.5 ta-hoverable" style={{ border: 0, cursor: "pointer", color: "var(--icon-error)" }} title="Remove pending"><X className="h-2.5 w-2.5" /></button>
                                      </div>
                                    );
                                    return canAddOnDay(dayKey) ? (
                                      <button type="button" onClick={() => startAddingPunch(dayKey, pairIdx, "CLOCK_IN", day)} className={gridCellButtonClass}
                                    style={{ ...punchCellStyle(false, true), color: "var(--text-disabled)" }}>—</button>
                                    ) : (
                                      <span style={{ color: "var(--text-disabled)" }}>—</span>
                                    );
                                  })()}
                                </td>
                                {/* Out cell */}
                                <td
                                  data-punch={pairOut?.punchType}
                                  className="px-2 py-1"
                                  style={{ font: "var(--type-body1)", fontVariantNumeric: "tabular-nums", color: "var(--text-secondary)" }}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {addingPunch?.dayKey === dayKey && addingPunch.pairIndex === pairIdx && addingPunch.punchType === "CLOCK_OUT" ? (
                                    <InlinePunchEdit
                                      timeStr={editTimeStr} amPm={editAmPm} error={editError} isPending={isPending}
                                      onTimeChange={setEditTimeStr}
                                      onAmPmToggle={() => setEditAmPm((p) => p === "AM" ? "PM" : "AM")}
                                      onBlurSave={handleAddPunchBlur}
                                      onCancel={cancelEditing}
                                    />
                                  ) : pairOut && editingPunchId === pairOut.id ? (
                                    <InlinePunchEdit
                                      timeStr={editTimeStr} amPm={editAmPm} error={editError} isPending={isPending}
                                      onTimeChange={setEditTimeStr}
                                      onAmPmToggle={() => setEditAmPm((p) => p === "AM" ? "PM" : "AM")}
                                      onBlurSave={handleCorrectPunchBlur}
                                      onCancel={cancelEditing}
                                      onDelete={canRemovePunch(pairOut) ? (reason) => deletePunchDirect(pairOut.id, reason) : undefined}
                                    />
                                  ) : pairOut?.hoursOnly ? (
                                hoursEntryCell
                              ) : pairOut ? (
                                    <button type="button" onClick={() => startEditing(pairOut)} disabled={!canChangePunch(pairOut)} className={canChangePunch(pairOut) ? gridCellButtonClass : "bg-transparent"} style={punchStyle(pairOut)} title={punchTitle(pairOut)}>{pendingPunchEdits.has(pairOut.id) ? format(pendingPunchEdits.get(pairOut.id)!, "h:mm a") : format(atSite(pairOut.roundedTime), "h:mm a")}{mealMark(pairOut)}</button>
                                  ) : (() => {
                                    const pendingNewPairOut = pendingNewPunches.find((p) => p.dayKey === dayKey && p.pairIndex === pairIdx && p.punchType === "CLOCK_OUT");
                                    if (pendingNewPairOut) return (
                                      <div className="flex items-center gap-0.5">
                                        <span className="tabular" style={{ font: "var(--type-body2)", fontWeight: "var(--weight-medium)", color: "var(--text-warning)" }}>{format(pendingNewPairOut.punchDate, "h:mm a")}</span>
                                        <button type="button" onClick={() => setPendingNewPunches((prev) => prev.filter((p) => !(p.dayKey === dayKey && p.pairIndex === pairIdx && p.punchType === "CLOCK_OUT")))} className="rounded bg-transparent p-0.5 ta-hoverable" style={{ border: 0, cursor: "pointer", color: "var(--icon-error)" }} title="Remove pending"><X className="h-2.5 w-2.5" /></button>
                                      </div>
                                    );
                                    // A later pair left open reads as missing too, as the
                                    // first pair does, and adding it starts from that pair's in.
                                    if (hasMissingPunch) {
                                      return canAddOnDay(dayKey) && (!!canEdit || onRegularCode(pairIn)) ? (
                                        <button
                                          type="button"
                                          onClick={() => startAddingPunch(dayKey, pairIdx, "CLOCK_OUT", day, pairIn ? (pendingPunchEdits.get(pairIn.id) ?? atSite(pairIn.roundedTime)) : null)}
                                          className={gridCellButtonClass}
                                          style={{ ...punchCellStyle(true, true), fontWeight: "var(--weight-medium)" }}
                                          title="Click to add the missing punch"
                                        >
                                          Missing
                                        </button>
                                      ) : (
                                        <span style={{ font: "var(--type-body1)", fontWeight: "var(--weight-medium)", color: "var(--text-warning)" }}>Missing</span>
                                      );
                                    }
                                    return canAddOnDay(dayKey) ? (
                                      <button type="button" onClick={() => startAddingPunch(dayKey, pairIdx, "CLOCK_OUT", day)} className={gridCellButtonClass}
                                    style={{ ...punchCellStyle(false, true), color: "var(--text-disabled)" }}>—</button>
                                    ) : null;
                                  })()}
                                </td>
                                {/* Hours: blank for continuation rows. The engine attributes a day's
                                    hours to the day, not to each punch pair, so splitting
                                    them across these rows would invent a number. */}
                                <td
                                  className="px-3 py-1.5 text-right"
                                  style={{ font: "var(--type-body1)", color: "var(--text-disabled)" }}
                                >
                                  —
                                </td>
                                <td className="px-3 py-1.5 text-right" style={{ font: "var(--type-body1)", color: "var(--text-disabled)" }}>—</td>
                                <td className="px-3 py-1.5 text-right" style={{ font: "var(--type-body1)", color: "var(--text-disabled)" }}>—</td>
                                <td className="py-1.5 pl-3 pr-8 text-right" style={{ font: "var(--type-body1)", color: "var(--text-disabled)" }}>—</td>
                                {showMealColumn && <td />}
                                {/* Pay code DB cell */}
                                {payCodes.length > 0 && (
                                  <td className="px-2 py-1.5"  onClick={(e) => e.stopPropagation()}>
                                    {pairWorkSeg && canEdit ? (
                                      <select
                                        value={pendingPayCodes.has(pairWorkSeg.id) ? (pendingPayCodes.get(pairWorkSeg.id) ?? "") : (pairWorkSeg.payCode?.id ?? "")}
                                        onChange={(e) => handlePayCodeChange(pairWorkSeg.id, e.target.value, dayKey)}
                                        className={`ta-field ${grid.ghostSelect}`}
                                        style={gridSelectStyle(pendingPayCodes.has(pairWorkSeg.id), 168)}
                                      >
                                        <option value="">None</option>
                                        {payCodes.map((pc) => (
                                          <option key={pc.id} value={pc.id}>
                                            {payCodeOption(pc)}
                                          </option>
                                        ))}
                                      </select>
                                    ) : pairWorkSeg?.payCode ? (
                                      <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                                        {payCodeName(pairWorkSeg.payCode)}
                                      </span>
                                    ) : canEdit ? (() => {
                                      const absentKey = `absent:${dayKey}`;
                                      const absentPending = pendingPayCodes.has(absentKey);
                                      const dayMarker = daySegments.find((s) => s.segmentType === "LEAVE" && s.durationMinutes === 0);
                                      return (
                                        <select
                                          value={absentPending ? (pendingPayCodes.get(absentKey) ?? "") : (pairWorkSeg?.payCode?.id ?? dayMarker?.payCode?.id ?? "")}
                                          onChange={(e) => handleAbsentDayPayCodeChange(timecard?.timesheetId ?? null, dayKey, e.target.value)}
                                          className={`ta-field ${grid.ghostSelect}`}
                                          style={gridSelectStyle(absentPending, 168)}
                                        >
                                          <option value="">None</option>
                                          {payCodes.map((pc) => (
                                            <option key={pc.id} value={pc.id}>
                                              {payCodeOption(pc)}
                                            </option>
                                          ))}
                                        </select>
                                      );
                                    })() : null}
                                  </td>
                                )}
                                {/* Reason code — day-level, shown only on first row; blank cell for continuations */}
                                {reasonCodes.length > 0 && <td className="px-2 py-1.5" />}
                                {/* Notes icon — shown only on manual continuation rows */}
                                <td className="w-7 px-1 py-1.5 text-center" onClick={(e) => e.stopPropagation()}>
                                  {(() => {
                                    const isManualPair = pairIn?.source === "MANUAL" || pairOut?.source === "MANUAL";
                                    if (!isManualPair) return null;
                                    const contDayStr = format(day, "yyyy-MM-dd");
                                    const contNoteCount = timecard?.notes.filter((n) => n.noteDate === contDayStr).length ?? 0;
                                    return (
                                      <button
                                        type="button"
                                        onClick={() => handleOpenNote(contDayStr)}
                                        title={contNoteCount > 0 ? `${contNoteCount} note${contNoteCount !== 1 ? "s" : ""}` : "Add note"}
                                        className="relative rounded bg-transparent p-0.5 ta-hoverable"
                                        style={{
                                          border: 0,
                                          cursor: "pointer",
                                          color: contNoteCount > 0 ? "var(--icon-warning)" : "var(--icon-tertiary)",
                                        }}
                                      >
                                        <StickyNote className="h-4 w-4" />
                                      </button>
                                    );
                                  })()}
                                </td>
                                {/* Delete manual pair — continuation row */}
                                {canDeleteManual && (() => {
                                  const isManualPair = pairIn?.source === "MANUAL" && pairOut?.source === "MANUAL" && !isMealPunch(pairIn) && !isMealPunch(pairOut);
                                  const punchIds = [pairIn?.id, pairOut?.id].filter(Boolean) as string[];
                                  const inTime = pairIn ? format(atSite(pairIn.roundedTime), "h:mm a") : null;
                                  const outTime = pairOut ? format(atSite(pairOut.roundedTime), "h:mm a") : null;
                                  const isPendingDelete = pendingDeletions.some((d) => d.punchIds.join(",") === punchIds.join(","));
                                  return (
                                    <td className="w-8 px-1 text-center" onClick={(e) => e.stopPropagation()}>
                                      {isManualPair && punchIds.length > 0 && (
                                        <button
                                          type="button"
                                          disabled={isPending}
                                          onClick={() => queueDeleteManualPair(punchIds, dayKey, inTime, outTime)}
                                          title={isPendingDelete ? "Undo delete" : "Delete manual entry"}
                                          className="rounded bg-transparent p-0.5 ta-hoverable disabled:opacity-50"
                                      style={{
                                        border: 0,
                                        cursor: "pointer",
                                        color: isPendingDelete ? "var(--icon-error)" : "var(--icon-disabled)",
                                      }}
                                        >
                                          <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                      )}
                                    </td>
                                  );
                                })()}
                              </tr>
                            );
                          })}

                          {/* Leave rows: one per leave segment. Those beside another line
                              always show; the one the day row already is, when opened. */}
                          {leaveSegments.filter((seg) => isExpanded || seg.id !== dayRowSeg?.id).map((seg) => (
                            <tr
                              data-row="leave"
                              key={`${dayKey}-leave-${seg.id}`}
                              style={{
                                borderBottom: "1px solid var(--stroke-divider)",
                                background: "var(--surface-secondary)",
                              }}
                            >
                              <td className="w-7 pl-2 pr-0 py-1.5" />
                              <td className="px-3 py-1 text-left">
                                <Badge tone="purple" size="sm" style={{ paddingRight: canEdit && seg.leaveRequest?.id ? 4 : undefined }}>
                                  {seg.leaveRequest?.leaveType.name ?? PAY_BUCKET_LABEL[seg.payBucket as PayBucketValue] ?? seg.payBucket}
                                  {canEdit && seg.leaveRequest?.id && (
                                    <button
                                      type="button"
                                      disabled={isPending}
                                      onClick={() => handleRemoveLeave(seg.leaveRequest!.id)}
                                      className="rounded-full p-0.5 disabled:opacity-50"
                                      style={{ background: "transparent", border: 0, color: "inherit", cursor: "pointer", lineHeight: 0 }}
                                      title="Remove leave entry"
                                    >
                                      <X className="h-2.5 w-2.5" />
                                    </button>
                                  )}
                                </Badge>
                              </td>
                              <td
                                className="px-2 py-1"
                                style={{ font: "var(--type-body1)", color: "var(--text-disabled)" }}
                              >
                                —
                              </td>
                              <td className="px-2 py-1" style={{ font: "var(--type-body1)", color: "var(--text-disabled)" }}>—</td>
                              <td
                                className="tabular px-3 py-1.5 text-right"
                                style={{
                                  font: "var(--type-body1)",
                                  fontWeight: "var(--weight-medium)",
                                  color: "var(--text-primary)",
                                }}
                              >
                                {minutesToHoursDecimal(seg.durationMinutes)}
                              </td>
                              <td className="px-3 py-1.5 text-right" style={{ font: "var(--type-body1)", color: "var(--text-disabled)" }}>—</td>
                              <td className="px-3 py-1.5 text-right" style={{ font: "var(--type-body1)", color: "var(--text-disabled)" }}>—</td>
                              <td
                                className="tabular py-1.5 pl-3 pr-8 text-right"
                                style={{ font: "var(--type-body1)", fontWeight: "var(--weight-bold)", color: "var(--text-primary)" }}
                              >
                                {minutesToHoursDecimal(seg.durationMinutes)}
                              </td>
                              {showMealColumn && <td />}
                              {payCodes.length > 0 && (() => {
                                const leavePayCode = seg.payCode ?? seg.leaveRequest?.leaveType.payCode ?? null;
                                return (
                                  <td className="px-2 py-1" >
                                    {leavePayCode ? (
                                      <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                                        {payCodeName(leavePayCode)}
                                      </span>
                                    ) : (
                                      <span style={{ font: "var(--type-body2)", color: "var(--text-disabled)" }}>—</span>
                                    )}
                                  </td>
                                );
                              })()}
                              {reasonCodes.length > 0 && <td className="px-2 py-1.5" />}
                              <td className="w-7 px-1 py-1.5" />
                              {canDeleteManual && <td className="w-8 px-1" />}
                            </tr>
                          ))}

                          {/* The holiday line: on a day whose row already stands for
                              other hours (worked on the holiday, or salaried), and on a
                              day whose holiday was removed, so the day says what
                              happened and the holiday can be put back (ticket 84982). */}
                          {(() => {
                            const holidaySeg = daySegments.find((s) => s.segmentType === "HOLIDAY" && s.durationMinutes > 0);
                            const otherHours = daySegments.some((s) => (s.segmentType === "WORK" || s.segmentType === "LEAVE") && s.durationMinutes > 0);
                            const removal = timecard?.holidayRemovals?.find((r) => r.holidayDate === dayKey);
                            if (!removal && !(holidaySeg && otherHours)) return null;
                            const dim = { font: "var(--type-body1)", color: "var(--text-disabled)" } as const;
                            const hours = holidaySeg ? minutesToHoursDecimal(holidaySeg.durationMinutes) : null;
                            return (
                              <tr
                                data-row="holiday"
                                key={`${dayKey}-holiday`}
                                style={{ borderBottom: "1px solid var(--stroke-divider)", background: "var(--surface-secondary)" }}
                              >
                                <td className="w-7 pl-2 pr-0 py-1.5" />
                                <td className="px-3 py-1 text-left">
                                  <span className="flex items-center gap-2 whitespace-nowrap">
                                    <Badge tone="purple" size="sm">Holiday</Badge>
                                    {holidayToggle(dayKey)}
                                  </span>
                                </td>
                                <td className="px-2 py-1" style={dim}>—</td>
                                <td className="px-2 py-1" style={dim}>—</td>
                                <td className="tabular px-3 py-1.5 text-right" style={hours ? { font: "var(--type-body1)", fontWeight: "var(--weight-medium)", color: "var(--text-primary)" } : dim}>{hours ?? "—"}</td>
                                <td className="px-3 py-1.5 text-right" style={dim}>—</td>
                                <td className="px-3 py-1.5 text-right" style={dim}>—</td>
                                <td className="tabular py-1.5 pl-3 pr-8 text-right" style={hours ? { font: "var(--type-body1)", fontWeight: "var(--weight-bold)", color: "var(--text-primary)" } : dim}>{hours ?? "—"}</td>
                                {showMealColumn && <td />}
                                {payCodes.length > 0 && (
                                  <td className="px-2 py-1">
                                    {removal ? (
                                      <span
                                        className="block min-w-0 truncate"
                                        style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}
                                        title={`Reason: ${removal.reason}`}
                                      >
                                        Removed by {removal.removedByName}, {format(parseISO(removal.removedAt), "MMM d")}
                                      </span>
                                    ) : holidaySeg?.payCode ? (
                                      <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>{payCodeName(holidaySeg.payCode)}</span>
                                    ) : (
                                      <span style={{ font: "var(--type-body2)", color: "var(--text-disabled)" }}>—</span>
                                    )}
                                  </td>
                                )}
                                {reasonCodes.length > 0 && <td className="px-2 py-1.5" />}
                                <td className="w-7 px-1 py-1.5" />
                                {canDeleteManual && <td className="w-8 px-1" />}
                              </tr>
                            );
                          })()}

                          {/* Meal premium lines: one per premium, always shown (not only
                              when the day is open), since each is extra pay somebody may
                              need to waive. The waiver sits in the Meal column. */}
                          {[
                            ...daySegments
                              .filter((seg) => seg.segmentType === "MEAL_PREMIUM")
                              .map((seg) => ({ id: seg.id, startTime: seg.startTime, durationMinutes: seg.durationMinutes, payCode: seg.payCode, waivedLine: false })),
                            // A waived premium is not paid, so it has no line in the hours.
                            // It is shown on its day all the same, marked Waived, so the day
                            // says what happened and the waiver can be taken back.
                            ...(timecard?.mealPremiumWaivers ?? [])
                              .filter((w) => w.segmentDate === dayKey)
                              .map((w) => ({ id: `waiver-${w.id}`, startTime: w.segmentStart, durationMinutes: 0, payCode: null, waivedLine: true })),
                          ].map((seg) => {
                            const segStart = seg.startTime;
                            const dbWaived = seg.waivedLine || (timecard?.mealPremiumWaivers.some((w) => w.segmentStart === segStart) ?? false);
                            const toggled = pendingPremiumWaiverToggles.has(segStart);
                            const waived = toggled ? !dbWaived : dbWaived;
                            const dim = { font: "var(--type-body1)", color: "var(--text-disabled)" } as const;
                            return (
                              <tr
                                data-row="premium"
                                key={`${dayKey}-premium-${seg.id}`}
                                style={{ borderBottom: "1px solid var(--stroke-divider)", background: "var(--surface-secondary)" }}
                              >
                                <td className="w-7 pl-2 pr-0 py-1.5" />
                                <td className="px-3 py-1 text-left">
                                  <Badge tone="warning" size="sm">Meal premium</Badge>
                                </td>
                                <td className="px-2 py-1" style={dim}>—</td>
                                <td className="px-2 py-1" style={dim}>—</td>
                                {/* A premium is an hour of pay, not an hour worked: it stays out of
                                    Regular and the day's Total, and shows here on its own line. */}
                                <td className="px-3 py-1.5 text-right" style={dim}>—</td>
                                <td className="px-3 py-1.5 text-right" style={dim}>—</td>
                                <td className="px-3 py-1.5 text-right" style={dim}>—</td>
                                <td
                                  className="tabular py-1.5 pl-3 pr-8 text-right"
                                  title="Meal premium: one hour of pay at the regular rate, not counted as hours worked"
                                  style={{
                                    font: "var(--type-body1)",
                                    fontWeight: "var(--weight-medium)",
                                    color: "var(--text-warning)",
                                  }}
                                >
                                  {seg.waivedLine ? <span style={dim}>—</span> : `+${minutesToHoursDecimal(seg.durationMinutes)}`}
                                </td>
                                {showMealColumn && (
                                  <td className="px-3 py-1 text-left" onClick={(e) => e.stopPropagation()}>
                                    {effectiveAutoDeductMeal ? null : canEdit && waivesMealPremiums ? (
                                      <button
                                        type="button"
                                        onClick={() => handleTogglePremiumWaiver(segStart, dayKey)}
                                        title={waived ? "Click to remove waiver" : undefined}
                                        className="inline-flex items-center rounded-full px-2 py-0.5 transition-colors"
                                        style={{
                                          font: "var(--type-body2)",
                                          fontWeight: waived ? "var(--weight-medium)" : undefined,
                                          background: waived || toggled ? "var(--surface-warning)" : "var(--fill-hover)",
                                          color: waived || toggled ? "var(--text-warning)" : "var(--text-secondary)",
                                          border: `1px solid ${toggled ? "var(--stroke-warning)" : "transparent"}`,
                                          cursor: "pointer",
                                        }}
                                      >
                                        {waived ? (toggled ? "Waived*" : "Waived") : toggled ? "Waive*" : "Waive"}
                                      </button>
                                    ) : waived ? (
                                      <Badge tone="warning" size="sm">Waived</Badge>
                                    ) : (
                                      <span style={{ font: "var(--type-body2)", color: "var(--text-disabled)" }}>—</span>
                                    )}
                                  </td>
                                )}
                                {payCodes.length > 0 && (
                                  <td className="px-2 py-1">
                                    {seg.payCode ? (
                                      <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>{payCodeName(seg.payCode)}</span>
                                    ) : (
                                      <span style={{ font: "var(--type-body2)", color: "var(--text-disabled)" }}>—</span>
                                    )}
                                  </td>
                                )}
                                {reasonCodes.length > 0 && <td className="px-2 py-1.5" />}
                                <td className="w-7 px-1 py-1.5" />
                                {canDeleteManual && <td className="w-8 px-1" />}
                              </tr>
                            );
                          })}

                          {/* Add entry form row */}
                          {addEntryDay === format(day, "yyyy-MM-dd") && (
                            <tr data-row="wide" key={`${dayKey}-add`}>
                              <td colSpan={colCount} className="px-4 py-2">
                                <AddTimecardEntry
                                  timesheetId={timecard?.timesheetId ?? ""}
                                  date={format(day, "yyyy-MM-dd")}
                                  leaveTypes={leaveTypes}
                                  timezone={siteTz}
                                  onClose={() => setAddEntryDay(null)}
                                  onSuccess={() => {
                                    setAddEntryDay(null);
                                    router.refresh();
                                  }}
                                />
                              </td>
                            </tr>
                          )}


                          {/* Expanded punch detail row — only when there are actual punches */}
                          {isExpanded && hasActivity && dayPunches.length > 0 && (
                            <tr
                              data-row="wide"
                              key={`${dayKey}-detail`}
                              style={{
                                borderBottom: "1px solid var(--stroke-divider)",
                                background: "var(--surface-secondary)",
                              }}
                            >
                              <td colSpan={colCount} className="px-5 py-2">
                                <div className="flex flex-wrap items-start gap-2">
                                  {dayPunches
                                    .filter((p) => !pairs.some((pr) => pr.inPunch?.id === p.id || pr.outPunch?.id === p.id))
                                    .map((punch) =>
                                      editingPunchId === punch.id ? (
                                        <div
                                          key={punch.id}
                                          className="flex w-full items-center gap-2 rounded-lg p-2"
                                          style={{
                                            border: "1px solid var(--stroke-accent-focus)",
                                            background: "var(--surface-info)",
                                          }}
                                        >
                                          <span
                                            className="shrink-0"
                                            style={{
                                              font: "var(--type-body2)",
                                              fontWeight: "var(--weight-medium)",
                                              color: "var(--text-accent)",
                                            }}
                                          >
                                            {PUNCH_TYPE_LABEL[punch.punchType as PunchTypeValue] ?? punch.punchType}
                                          </span>
                                          <InlinePunchEdit
                                            timeStr={editTimeStr} amPm={editAmPm} error={editError} isPending={isPending}
                                            onTimeChange={setEditTimeStr}
                                            onAmPmToggle={() => setEditAmPm((p) => p === "AM" ? "PM" : "AM")}
                                            onBlurSave={handleCorrectPunchBlur}
                                            onCancel={cancelEditing}
                                            onDelete={canRemovePunch(punch) ? (reason) => deletePunchDirect(punch.id, reason) : undefined}
                                          />
                                        </div>
                                      ) : (
                                        <button
                                          key={punch.id}
                                          type="button"
                                          onClick={() => startEditing(punch)}
                                          disabled={!canChangePunch(punch)}
                                          className="inline-flex items-center gap-1 rounded px-2 py-1 transition-colors"
                                          style={{
                                            font: "var(--type-body2)",
                                            border: 0,
                                            cursor: canChangePunch(punch) ? "pointer" : "default",
                                            background: pendingPunchEdits.has(punch.id)
                                              ? "var(--surface-warning)"
                                              : "var(--fill-hover)",
                                            color: pendingPunchEdits.has(punch.id)
                                              ? "var(--text-warning)"
                                              : canChangePunch(punch)
                                                ? "var(--text-primary)"
                                                : "var(--text-secondary)",
                                          }}
                                        >
                                          {PUNCH_TYPE_LABEL[punch.punchType as PunchTypeValue] ?? punch.punchType}{" "}
                                          {pendingPunchEdits.has(punch.id) ? format(pendingPunchEdits.get(punch.id)!, "h:mm a") : format(atSite(punch.roundedTime), "h:mm a")}
                                          {canChangePunch(punch) && <Pencil className="h-2.5 w-2.5" />}
                                        </button>
                                      )
                                    )}
                                </div>


                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    });
                    })()}

                  </tbody>
                </table>

                {/* ── Summary with Group By ──────────────────────────── */}
                {/* Under the days, in the same scroll, so the days get the
                    height. Pinned to the left edge at the visible width: on a
                    narrow window the grid above scrolls sideways, and the
                    summary should not slide away with it. */}
                <div className="sticky left-0 w-full" style={{ borderTop: "1px solid var(--stroke-secondary)" }}>
                  {/* The summary card's header, as the timesheet template draws
                      it: title and sub on the left, "Group by" on the right.
                      Segments rather than a dropdown because there are three of
                      them and the choice is a view, not a setting. Pay Code only
                      appears when this tenant has codes to group by. */}
                  <div
                    className="flex flex-wrap items-center gap-3 px-4 py-2"
                    style={{ background: "var(--surface-tertiary)" }}
                  >
                    <div className="flex flex-col gap-0.5">
                      <span style={{ font: "var(--type-h4)", color: "var(--text-primary)" }}>
                        Summary
                      </span>
                      <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                        {summaryGroupBy === "week"
                          ? "Each week in this pay period"
                          : "Hours by the code they will be paid under"}
                      </span>
                    </div>
                    <div className="flex-1" />
                    <div className="flex items-center gap-2">
                      <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                        Group by
                      </span>
                      <SegmentedControl
                        size="sm"
                        ariaLabel="Group the summary by"
                        value={summaryGroupBy}
                        onChange={(next) =>
                          setSummaryGroupBy(next as "week" | "paycode")
                        }
                        items={[
                          { value: "paycode", label: "Pay code" },
                          { value: "week", label: "Week" },
                        ]}
                      />
                    </div>
                  </div>

                  {/* Summary table. On a phone each row is a labelled block,
                      the way an employee's pay rates are (globals.css). */}
                  <div className="ta-rates overflow-x-auto" data-mode="read">
                    <table className="w-full text-sm">
                      <THead>
                        <TR>
                          <TH>
                            {summaryGroupBy === "week" ? "Week" : "Pay code"}
                          </TH>
                          <TH numeric>Regular</TH>
                          <TH numeric>Overtime</TH>
                          <TH numeric>Double</TH>
                          {hasUnpaidLeave && <TH numeric>Unpaid</TH>}
                          {periodTotals.premium > 0 && <TH numeric>Meal premium</TH>}
                          <TH numeric>Total hours</TH>
                          {rate !== null && (
                            <>
                              <TH numeric>Rate</TH>
                              <TH numeric>Regular pay</TH>
                              <TH numeric>Overtime pay</TH>
                              <TH numeric>Double pay</TH>
                              <TH numeric>Total pay</TH>
                            </>
                          )}
                        </TR>
                      </THead>
                      <tbody>
                        {(() => {
                          // Days with a missed punch are left out of every grouping.
                          const missingPunchDates = missedPunchDays;

                          // Hours by the code they will be paid under: one line per
                          // pay code and their sum. Both views count with it, so a
                          // week's lines add up to the same figures as the whole
                          // period's (the week view used to leave paid leave out of
                          // Regular while the pay code view counted it).
                          type CodeLine = { label: string; reg: number; ot: number; dt: number; total: number; premium: number; unpaid: number };
                          const byPayCode = (segs: TimecardSegment[]) => {
                            const byCode: Record<string, CodeLine> = {};
                            for (const seg of segs) {
                              // Unpaid leave (Unpaid Time Off) has its line too, under Unpaid
                              // and in Total hours, so the summary accounts for every coded
                              // hour in the period. It adds hours, never pay. Meal breaks are
                              // unpaid but carry no pay code, and stay out.
                              if (!seg.isPaid && ((seg.segmentType !== "LEAVE" && seg.segmentType !== "HOLIDAY") || seg.durationMinutes <= 0)) continue;
                              const eb = (seg.payBucketOverride && !["REG", "OT", "DT"].includes(seg.payBucketOverride))
                                ? seg.payBucketOverride
                                : seg.payBucket;
                              const key =
                                seg.payCode
                                  ? payCodeOption(seg.payCode)
                                  : PAY_BUCKET_LABEL[eb as PayBucketValue] ?? eb;
                              const line = (byCode[key] = byCode[key] ?? { label: key, reg: 0, ot: 0, dt: 0, total: 0, premium: 0, unpaid: 0 });
                              if (seg.segmentType === "MEAL_PREMIUM") { line.premium += seg.durationMinutes; continue; }
                              // A Not paid pay code (FMLA) is unpaid too: the payroll file leaves
                              // it out, and the summary showed its hours paid as Regular (11/12).
                              if (!seg.isPaid || seg.payCode?.isPaid === false) { line.unpaid += seg.durationMinutes; line.total += seg.durationMinutes; continue; }
                              line.total += seg.durationMinutes;
                              if (eb === "REG" || PAID_LEAVE_BUCKETS.has(eb)) line.reg += seg.durationMinutes;
                              else if (eb === "OT") line.ot += seg.durationMinutes;
                              else if (eb === "DT") line.dt += seg.durationMinutes;
                            }
                            const lines = Object.values(byCode);
                            const sum = lines.reduce<CodeLine>(
                              (a, e) => ({ label: "", reg: a.reg + e.reg, ot: a.ot + e.ot, dt: a.dt + e.dt, total: a.total + e.total, premium: a.premium + e.premium, unpaid: a.unpaid + e.unpaid }),
                              { label: "", reg: 0, ot: 0, dt: 0, total: 0, premium: 0, unpaid: 0 },
                            );
                            return { lines, sum };
                          };
                          // Missed-punch days stay out: their hours are not reliable yet.
                          const countedSegs = (timecard?.segments ?? []).filter(
                            (seg) => !missingPunchDates.has(format(parseUtcDate(seg.segmentDate), "yyyy-MM-dd")),
                          );
                          const showPremium = periodTotals.premium > 0;
                          const line = (e: CodeLine, key: string, extra: { label?: string; isBold?: boolean; indent?: boolean; subtotal?: boolean } = {}) => (
                            <SummaryRow
                              key={key}
                              label={extra.label ?? e.label}
                              reg={e.reg}
                              ot={e.ot}
                              dt={e.dt}
                              total={e.total}
                              rate={rate}
                              premium={e.premium}
                              showPremium={showPremium}
                              unpaid={e.unpaid}
                              showUnpaid={hasUnpaidLeave}
                              isBold={extra.isBold}
                              indent={extra.indent}
                              subtotal={extra.subtotal}
                            />
                          );

                          if (summaryGroupBy === "week") {
                            // Split by week within the pay period, and each week by pay code
                            const periodEntry = timecard ? timecard.payPeriod : sortedPeriods.find((p) => p.id === selectedPeriodId);
                            if (!periodEntry) return null;
                            const ppStart = parseUtcDate(periodEntry.startDate);
                            const ppEnd = lastDayOf(periodEntry.endDate);
                            const weeks: { label: string; start: Date; end: Date }[] = [];
                            let wStart = ppStart;
                            while (wStart <= ppEnd) {
                              const wEnd = new Date(Math.min(wStart.getTime() + 6 * 86400000, ppEnd.getTime()));
                              weeks.push({
                                label: `${format(wStart, "MM/dd/yyyy")} – ${format(wEnd, "MM/dd/yyyy")}`,
                                start: wStart,
                                end: wEnd,
                              });
                              wStart = new Date(wEnd.getTime() + 86400000);
                            }
                            // Label, Regular, Overtime, Double, [Unpaid], [Meal premium], Total, [5 pay columns]
                            const columns = 5 + (hasUnpaidLeave ? 1 : 0) + (showPremium ? 1 : 0) + (rate !== null ? 5 : 0);

                            const grand: CodeLine = { label: "", reg: 0, ot: 0, dt: 0, total: 0, premium: 0, unpaid: 0 };
                            return (
                              <>
                                {weeks.map((week) => {
                                  const { lines, sum } = byPayCode(
                                    countedSegs.filter((seg) => {
                                      const sd = parseUtcDate(seg.segmentDate);
                                      return sd >= week.start && sd <= week.end;
                                    }),
                                  );
                                  grand.reg += sum.reg;
                                  grand.ot += sum.ot;
                                  grand.dt += sum.dt;
                                  grand.total += sum.total;
                                  grand.premium += sum.premium;
                                  grand.unpaid += sum.unpaid;
                                  return (
                                    <React.Fragment key={week.label}>
                                      <tr style={{ borderTop: "1px solid var(--stroke-secondary)" }}>
                                        <td
                                          colSpan={columns}
                                          style={{ padding: "10px 12px 4px", font: "var(--type-body2)", fontWeight: "var(--weight-semibold)", color: "var(--text-secondary)" }}
                                        >
                                          {week.label}
                                        </td>
                                      </tr>
                                      {lines.length === 0 ? (
                                        <tr>
                                          <td colSpan={columns} style={{ padding: "4px 12px 8px 28px", font: "var(--type-body2)", color: "var(--text-tertiary)" }}>
                                            No paid hours this week
                                          </td>
                                        </tr>
                                      ) : (
                                        <>
                                          {lines.map((e) => line(e, `${week.label}|${e.label}`, { indent: true }))}
                                          {line(sum, `${week.label}|total`, { label: "Week total", subtotal: true })}
                                        </>
                                      )}
                                    </React.Fragment>
                                  );
                                })}
                                {line(grand, "totals", { label: "Totals", isBold: true })}
                              </>
                            );
                          }

                          // Pay code grouping
                          const { lines, sum } = byPayCode(countedSegs);
                          return (
                            <>
                              {lines.map((e) => line(e, e.label))}
                              {line(sum, "totals", { label: "Totals", isBold: true })}
                            </>
                          );
                        })()}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
              {/* ── Unsaved changes, impossible to miss ──────────────────
                  Edits in the grid are queued, not written, so the way to
                  write them sits where the eye ends up after making one, and
                  says how many are waiting. */}
              {(canEdit || canSend) && hasPendingChanges && (
                <div
                  className={`${grid.saveBar} flex shrink-0 flex-wrap items-center gap-3 px-5 py-3`}
                  style={{ borderTop: "1px solid var(--stroke-warning)", background: "var(--surface-warning)" }}
                  role="status"
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span style={{ font: "var(--type-body1)", fontWeight: "var(--weight-semibold)", color: "var(--text-primary)" }}>
                      {pendingChangeCount} unsaved {pendingChangeCount === 1 ? "change" : "changes"}
                    </span>
                    <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                      {canSend
                        ? "These go to a manager or HR for approval with the reason you give. Nothing changes until they're approved."
                        : needsReason && removingHolidays && pendingPunchEdits.size === 0 && pendingDeletions.length === 0
                        ? "A removed holiday needs a reason. It is kept in the timecard notes for that day."
                        : needsReason
                        ? "A changed or removed punch needs a reason. It is kept with the punch history."
                        : "Save them to update this timecard, or discard them to put it back as it was."}
                    </span>
                  </span>
                  {needsReason && (
                    <span className="w-full min-w-0 sm:w-72">
                      <Input
                        size="sm"
                        aria-label={removingHolidays ? "Reason for the changes" : "Reason for the changed or removed punches"}
                        placeholder={removingHolidays ? "Reason, for example: left early" : "Reason, for example: forgot to clock out"}
                        maxLength={500}
                        required
                        value={changeReason}
                        onChange={(e) => setChangeReason(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !reasonMissing) handleSaveChanges();
                        }}
                      />
                    </span>
                  )}
                  <Button hierarchy="secondary" size="sm" onClick={handleDiscardChanges} disabled={isPending}>
                    Discard changes
                  </Button>
                  <Button pending={isPending} size="sm" onClick={handleSaveChanges} disabled={isPending || reasonMissing}>
                    {isPending ? "Saving…" : "Save changes"}
                  </Button>
                </div>
              )}

            </>
          )}
        </section>
      </div>

      {leaveTo && (
        <ConfirmDialog
          tone="warning"
          title="Discard unsaved changes?"
          subtitle={timecard?.employee.user?.name ?? undefined}
          confirmLabel="Discard changes"
          cancelLabel="Keep editing"
          onCancel={() => setLeaveTo(null)}
          onConfirm={discardAndLeave}
        >
          <p>
            {pendingChangeCount === 1 ? "1 change" : `${pendingChangeCount} changes`} to this timecard{" "}
            {pendingChangeCount === 1 ? "has" : "have"} not been saved. Leaving now loses{" "}
            {pendingChangeCount === 1 ? "it" : "them"}.
          </p>
        </ConfirmDialog>
      )}

      {noteDay && timecard && (
        <Window
          size="sm"
          icon={<StickyNote />}
          title="Notes"
          subtitle={`${timecard.employee.user?.name ?? timecard.employee.employeeCode} on ${(() => {
            try { return format(parseISO(noteDay), "EEE MM/dd/yyyy"); } catch { return noteDay; }
          })()}`}
          busy={noteSaving}
          initialFocus={canEdit || canSend ? noteFieldRef : undefined}
          foot={canEdit || canSend ? "Kept with the timecard." : undefined}
          onClose={() => { setNoteDay(null); setNoteText(""); }}
          onSubmit={
            canEdit || canSend
              ? (e) => { e.preventDefault(); handleSaveNote(); }
              : undefined
          }
          actions={
            canEdit || canSend ? (
              <>
                <Button hierarchy="secondary" onClick={() => { setNoteDay(null); setNoteText(""); }} disabled={noteSaving}>
                  Close
                </Button>
                <Button type="submit" pending={noteSaving} disabled={noteSaving || !noteText.trim()}>
                  {noteSaving ? "Saving…" : "Add note"}
                </Button>
              </>
            ) : undefined
          }
        >
          {(() => {
            const dayNotes = (timecard?.notes ?? []).filter((n) => n.noteDate === noteDay);
            return (
              <WindowCard>
                {dayNotes.length === 0 ? (
                  <EmptyState
                    icon={<StickyNote className="h-7 w-7" />}
                    title="No notes on this day"
                    body="A note explains why an entry looks the way it does, for the next person who opens this timecard."
                  />
                ) : (
                  <ul className="m-0 flex list-none flex-col p-0">
                    {dayNotes.map((n, i) => (
                      <li
                        key={n.id}
                        className="flex flex-col gap-1 px-4 py-3"
                        style={i > 0 ? { borderTop: "1px solid var(--stroke-divider)" } : undefined}
                      >
                        <div className="flex items-baseline justify-between gap-3">
                          <span
                            className="min-w-0 truncate"
                            style={{ font: "var(--weight-medium) 13px/18px var(--font-sans)", color: "var(--text-secondary)" }}
                          >
                            {n.createdByName ?? "Unknown"}
                          </span>
                          <span className="tabular flex-none whitespace-nowrap" style={{ font: "var(--type-body2)", color: "var(--text-tertiary)" }}>
                            {format(atSite(n.createdAt), "MM/dd/yyyy h:mm a")}
                          </span>
                        </div>
                        <p className="m-0 whitespace-pre-wrap" style={{ font: "var(--type-body1)", color: "var(--text-primary)" }}>
                          {n.note}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </WindowCard>
            );
          })()}
          {/* For anyone who may change this timecard, a supervisor who only
              fixes missed punches included. */}
          {(canEdit || canSend) && (
            <WindowCard padded ref={noteFieldRef}>
              <Textarea
                label="New note"
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                placeholder="For example: forgot to clock out, left at 5:00 PM"
                rows={3}
              />
            </WindowCard>
          )}
        </Window>
      )}

      {showAddEntryModal && canAddTime && (
        <Window
          width={520}
          icon={<Plus />}
          title="Add time"
          subtitle={timecard?.employee.user?.name ?? timecard?.employee.employeeCode ?? employees.find((e) => e.employeeId === selectedEmployeeId)?.name ?? selectedEmployeeId}
          busy={isPending}
          foot={newEntryError ?? "Any day in this pay period."}
          footTone={newEntryError ? "error" : undefined}
          onClose={() => { setShowAddEntryModal(false); setNewEntryError(null); }}
          onSubmit={newEntryMode === "hours" ? handleAddHoursEntry : handleAddEntry}
          actions={
            <>
              <Button
                hierarchy="secondary"
                disabled={isPending}
                onClick={() => { setShowAddEntryModal(false); setNewEntryError(null); }}
              >
                Cancel
              </Button>
              <Button
                pending={isPending}
                type="submit"
                disabled={isPending || (newEntryMode === "time" ? (!newInTimeStr || !newOutTimeStr) : !newEntryHours)}
              >
                {isPending ? "Adding…" : "Add time"}
              </Button>
            </>
          }
        >
          <WindowCard>
            {/* The field grid the document template uses: auto-fit columns
                that collapse to one at narrow widths, rather than a fixed two
                that would put a 70px AM/PM select on its own row. */}
            <WindowBlock>
              <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,max(180px,46%)),1fr))]">
                <div className="col-span-full">
                  <Input
                    label="Date"
                    type="date"
                    value={newEntryDate}
                    onChange={(e) => setNewEntryDate(e.target.value)}
                    required
                    min={addTimeMin}
                    max={addTimeMax}
                  />
                </div>

                {/* Two ways to add the same day: the times somebody worked, or
                    a flat number of hours when nobody knows what they were. */}
                <div className="col-span-full">
                  <SegmentedControl
                    fullWidth
                    ariaLabel="How to enter this day"
                    value={newEntryMode}
                    onChange={(next) => {
                      setNewEntryMode(next as "time" | "hours");
                      setNewEntryError(null);
                    }}
                    items={[
                      { value: "time", label: "Clock in and out" },
                      { value: "hours", label: "Number of hours" },
                    ]}
                  />
                </div>

                {newEntryMode === "time" ? (
                  <>
                    {/* In Time */}
                    <div className="flex items-end gap-1.5">
                      <div className="min-w-0 flex-1">
                      <Input
                        label="Clock in"
                        value={newInTimeStr}
                        onChange={(e) => setNewInTimeStr(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
                        placeholder="8:00"
                      />
                      </div>
                      <Select
                        value={newInAmPm}
                        onChange={(e) => setNewInAmPm(e.target.value as "AM" | "PM")}
                        aria-label="In time AM or PM"
                        style={{ flex: "none" }}
                      >
                        <option value="AM">AM</option>
                        <option value="PM">PM</option>
                      </Select>
                    </div>
                    {/* Out Time */}
                    <div className="flex items-end gap-1.5">
                      <div className="min-w-0 flex-1">
                      <Input
                        label="Clock out"
                        value={newOutTimeStr}
                        onChange={(e) => setNewOutTimeStr(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
                        placeholder="5:00"
                      />
                      </div>
                      <Select
                        value={newOutAmPm}
                        onChange={(e) => setNewOutAmPm(e.target.value as "AM" | "PM")}
                        aria-label="Out time AM or PM"
                        style={{ flex: "none" }}
                      >
                        <option value="AM">AM</option>
                        <option value="PM">PM</option>
                      </Select>
                    </div>
                  </>
                ) : (
                  /* Reg Hours */
                  <div className="col-span-full">
                    <Input
                      label="Regular hours"
                      type="number"
                      min={canEdit ? "0" : "0.01"}
                      max="999"
                      step="0.01"
                      value={newEntryHours}
                      onChange={(e) => setNewEntryHours(e.target.value)}
                      placeholder="8.00"
                      required
                      hint={
                        roundedHoursNote(newEntryHours) ??
                        (canEdit
                          ? "For example 8 or 7.76, up to 24. Enter 0 with a pay code to mark the day without adding hours."
                          : "For example 8 or 7.76, up to 24.")
                      }
                    />
                  </div>
                )}
              </div>
            </WindowBlock>
            <WindowBlock>
              <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,max(180px,46%)),1fr))]">
                {/* Pay Code: regular hours only, for a supervisor who fixes missed punches */}
                {!canEdit && (
                  <label className="flex flex-col gap-1.5">
                    <span style={{ font: "var(--type-button2)", color: "var(--text-secondary)" }}>
                      Pay code
                    </span>
                    <Select value="" disabled style={{ width: "100%" }} title="Supervisors add time as regular hours. HR and payroll set any other pay code.">
                      <option value="">{regularCode ? payCodeOption(regularCode) : "Regular hours"}</option>
                    </Select>
                  </label>
                )}
                {canEdit && payCodes.length > 0 && (
                  <label className="flex flex-col gap-1.5">
                    <span style={{ font: "var(--type-button2)", color: "var(--text-secondary)" }}>
                      Pay code
                    </span>
                    <Select
                      value={newEntryPayCodeId}
                      onChange={(e) => setNewEntryPayCodeId(e.target.value)}
                      style={{ width: "100%" }}
                    >
                      <option value="">Their usual pay code</option>
                      {payCodes.map((pc) => (
                        <option key={pc.id} value={pc.id}>{payCodeOption(pc)}</option>
                      ))}
                    </Select>
                  </label>
                )}
                {/* Reason code dropdown */}
                {canEdit && reasonCodes.length > 0 && (
                  <label className="flex flex-col gap-1.5">
                    <span style={{ font: "var(--type-button2)", color: "var(--text-secondary)" }}>
                      Reason
                    </span>
                    <Select
                      value={newEntryReasonCodeId}
                      onChange={(e) => setNewEntryReasonCodeId(e.target.value)}
                      style={{ width: "100%" }}
                    >
                      <option value="">None</option>
                      {reasonCodes.map((rc) => (
                        <option key={rc.id} value={rc.id}>{reasonName(rc)}</option>
                      ))}
                    </Select>
                  </label>
                )}
                {/* Saved as a timesheet note. */}
                <div className="col-span-full">
                  <Input
                    label="Note"
                    value={newEntryNote}
                    onChange={(e) => setNewEntryNote(e.target.value)}
                    placeholder="Why this time is being added (optional)"
                  />
                </div>
              </div>
            </WindowBlock>
          </WindowCard>
        </Window>
      )}
    </div>
  );
}
