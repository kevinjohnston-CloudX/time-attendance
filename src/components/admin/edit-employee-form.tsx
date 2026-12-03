"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { format } from "date-fns";
import { parseUtcDate } from "@/lib/utils/date";
import Link from "next/link";
import { updateAdditionalSupervisors, updateEmployee, updateHrSiteAccess, updateManagerDepartmentAccess } from "@/actions/admin.actions";
import { isManagerRole } from "@/lib/rbac/manager-role";
import { setTemporaryPassword } from "@/actions/password.actions";
import type { Site, Department, RuleSet, Employee } from "@prisma/client";
import {
  Banner,
  Button,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  Input,
  LinkButton,
  PageHeader,
  PinnedBar,
  SegmentedControl,
  Select,
  Toast,
  useToast,
} from "@/components/ui";
import {
  ArrowLeft,
  ArrowRight,
  Briefcase,
  Camera,
  Building2,
  Copy,
  CircleDollarSign,
  Download,
  UserX,
  ContactRound,
  ExternalLink,
  History,
  KeyRound,
  Pencil,
  ChevronRight,
  ScanLine,
  Wallet,
  QrCode,
} from "lucide-react";
import { useBreadcrumbLeaf } from "@/components/layout/breadcrumb-leaf";
import { PhotoViewer, ZoomableFace } from "@/components/presence/face";
import { PhotoEditor } from "@/components/presence/photo-editor";
import { RemovePhotoDialog } from "@/components/presence/remove-photo-dialog";
import { PersonDataWindow } from "./person-data-window";
import { AnonymiseWindow } from "./anonymise-window";
import styles from "./employee-record.module.css";
import { PayRatesTable } from "./pay-rates-table";
import type { PayRateRow } from "@/actions/pay-rate.actions";
import { TIME_ZONE_OPTIONS, timeZoneLabel } from "@/lib/utils/person-time-zone";
import { Window, WindowCard } from "@/components/ui/window";
import { languageName } from "@/lib/languages";
import { LanguagePicker } from "@/components/ui/language-picker";
import { SIGN_IN_ONLY_RULE_SET } from "@/lib/sign-in-only";
import { ROLE_RANK } from "@/lib/rbac/roles";

/**
 * The employee record. It opens to read: every section shows its values as
 * text, and one Edit button turns each value into its field where it stands.
 * Save changes writes the whole record at once; Cancel puts every field back.
 *
 * <p>One save, but not one overwrite. Only the fields that were actually
 * changed are sent, so on a record two people edit in the same afternoon a
 * one-field correction still only touches that field. That also keeps two
 * side effects honest: the badge barcode is marked as set by hand (so the
 * Oracle sync leaves it alone) only when somebody changed the barcode, and
 * the adjusted hire date is only written when somebody changed it.
 *
 * <p>Site access is its own call on the server, so it goes second, and only
 * when the checked sites differ from what was saved.
 */

/**
 * The user fields this form draws. Deliberately not Prisma's `User`, which
 * also carries the password hash: typing it that way is what let the whole
 * row be selected and serialised into the page.
 */
type UserSummary = { id: string; name: string | null; email: string | null; workEmail?: string | null };

type MoneyCols = "payRate" | "chargeRate" | "holidayRate" | "overtimeRate";
type Money = { payRate: number | null; chargeRate: number | null; holidayRate: number | null; overtimeRate: number | null };

type EmployeeWithRelations = Omit<Employee, MoneyCols> & Money & {
  user: UserSummary;
  site: Site;
  department: Department;
  ruleSet: RuleSet;
  supervisor: (Omit<Employee, MoneyCols> & Money & { user: UserSummary }) | null;
};

interface Props {
  employee: EmployeeWithRelations;
  /** A signed link to the time clock tablet's photo, or null for initials. */
  photo: string | null;
  /** Whether this viewer may replace the photo (PRESENCE_PHOTO_EDIT). */
  canEditPhoto: boolean;
  /** Whether this viewer may remove it (PRESENCE_PHOTO_REMOVE), from the photo window. */
  canRemovePhoto?: boolean;
  /** Whether this viewer may download the person's data (EMPLOYEE_DATA_EXPORT). The download checks again. */
  canExportData?: boolean;
  /** Whether to offer Anonymise: a leaver, in a company that switched it on, to someone who may. The action checks again. */
  canAnonymise?: boolean;
  sites: Site[];
  departments: (Department & { sites: { site: Pick<Site, "id" | "name"> }[] })[];
  ruleSets: RuleSet[];
  employees: { id: string; user: { name: string | null } }[];
  /** visitor: a role with no permissions (sign-in-only.ts). */
  customRoles: { id: string; name: string; isSystem: boolean; rank: number; liveAttendanceOnly?: boolean; visitor?: boolean }[];
  /** The badge the next visitor gets (a preview: it is taken at the save). */
  nextVisitorBadge?: string | null;
  /** The department every visitor is filed in. */
  visitorDepartment?: { id: string; name: string } | null;
  shifts: { id: string; name: string; startTime: string; endTime: string }[];
  holidayRules: { id: string; name: string }[];
  payCategories: { id: string; number: number; description: string | null }[];
  payTypes: { id: string; number: number; description: string | null }[];
  jobTitles: { id: string; name: string; externalId: string | null }[];
  agencies: { id: string; code: number; description: string; inactiveOn: Date | string | null; defaultMarkupPct?: number | null }[];
  logs: Array<{
    id: string;
    createdAt: string;
    actorName: string;
    action?: string;
    fields: Array<{ field: string; before: string; after: string }>;
  }>;
  hrSiteAccess: string[];
  /** A Manager's departments (manager-role.ts): with their sites, who they see besides their reports. */
  managerDepartmentAccess?: string[];
  /** Supervisors besides the supervisor of record. */
  additionalSupervisors?: { id: string; name: string; isActive: boolean }[];
  actorRole: string;
  canManageRules?: boolean;
  payRates: PayRateRow[];
}

const SYSTEM_ROLE_NAME: Record<string, string> = {
  EMPLOYEE: "Employee",
  SUPERVISOR: "Supervisor",
  PAYROLL_ADMIN: "Payroll Admin",
  HR_ADMIN: "HR Admin",
  SYSTEM_ADMIN: "System Admin",
  SUPER_ADMIN: "Super Admin",
};

const MARITAL = ["Single", "Married", "Divorced", "Widowed", "Other"];

/**
 * What a visitor does not have, as New Employee files one: no sign in, no
 * supervisor, job title or agency, no schedule or pay. Picking the Visitor
 * role fills these in and switches them off; the save does the same
 * (updateEmployee). The department, rule set and badge are filled in too.
 */
const VISITOR_FIELDS = [
  "email", "workEmail", "jobTitleId", "agencyId", "departmentId", "supervisorId",
  "wmsId", "barcode", "adpWorkerId",
  "ruleSetId", "shiftId", "holidayRuleId", "payCategoryId", "payTypeId", "payType",
] as const;
const visitorField = new Set<string>(VISITOR_FIELDS);

/** Every value the record edits, as the text its field holds. */
type Values = {
  name: string;
  /** The personal email; with the work email, either signs the person in. */
  email: string;
  workEmail: string;
  /** The free text title older records carry; shown, no longer edited. */
  jobTitle: string;
  jobTitleId: string;
  agencyId: string;
  customRoleId: string;
  siteId: string;
  /** The person's own time zone; empty means the site's. */
  timeZone: string;
  departmentId: string;
  supervisorId: string;
  status: "active" | "on-leave" | "inactive";
  /** Punching from the Punch Clock page: allowed, or the time clock only. */
  webPunch: "on" | "off";
  terminationReason: string;
  terminatedAt: string;
  /** The day the leave took effect, where not the day it is set (12/02). */
  onLeaveSince: string;
  adjustedHireDate: string;
  wmsId: string;
  barcode: string;
  adpWorkerId: string;
  ruleSetId: string;
  shiftId: string;
  holidayRuleId: string;
  payCategoryId: string;
  payTypeId: string;
  payType: string;
  payRate: string;
  chargeRate: string;
  holidayRate: string;
  overtimeRate: string;
  gender: string;
  maritalStatus: string;
  preferredLanguage: string;
  phone: string;
  phone2: string;
  emergencyContact: string;
  emergencyPhone: string;
  emergencyRelationship: string;
  address1: string;
  address2: string;
  city: string;
  state: string;
  zipCode: string;
  country: string;
};

type Key = keyof Values;

function fmtTime(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  return `${h % 12 || 12}:${m.toString().padStart(2, "0")} ${ampm}`;
}

function initialsOf(name: string | null): string {
  const words = (name ?? "").replace(/[^\p{L}\s'-]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  const first = words[0][0] ?? "";
  const last = words.length > 1 ? words[words.length - 1][0] ?? "" : "";
  return (first + last).toUpperCase();
}

const numbered = (c: { number: number; description: string | null }) =>
  `${c.number}${c.description ? ` · ${c.description}` : ""}`;

/** The audit log writes an empty side as a dash; a person reads "Empty". */
const shown = (v: string) => (v === "—" || v === "" ? "Empty" : v);

/** A pay code as the payroll team reads it: its number in a small mono tag, then its name. */
function Coded({ item }: { item: { number: number; description: string | null } }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <span className={styles.code}>{item.number}</span>
      {item.description && <span className="min-w-0">{item.description}</span>}
    </span>
  );
}

/**
 * A setup record's name that opens it, for someone who may edit rules. Only
 * in read mode, so leaving the page never costs unsaved changes.
 */
function SetupLink({ href, children }: { href: string | null; children: ReactNode }) {
  if (!href) return <>{children}</>;
  return (
    <Link
      href={href}
      className="inline-flex min-w-0 items-center gap-1.5 hover:underline"
      style={{ color: "var(--text-accent)" }}
    >
      {children}
      <ExternalLink className="h-3.5 w-3.5 flex-none" aria-hidden="true" />
    </Link>
  );
}

/** Whether the record is in edit mode, for the field and section helpers. */
const Editing = createContext(false);

/** One field: its value as text in read mode, its control in edit mode. */
function Field({
  label,
  htmlFor,
  read,
  children,
  hint,
  readHint,
  required,
  mono,
  className,
}: {
  label: string;
  htmlFor?: string;
  read: ReactNode;
  children: ReactNode;
  hint?: string;
  /** Shown under the value in read mode too, when it says something about the value. */
  readHint?: string;
  required?: boolean;
  mono?: boolean;
  className?: string;
}) {
  const editing = useContext(Editing);
  const empty = read === "" || read == null;
  return (
    <div className={`${styles.field}${className ? ` ${className}` : ""}`}>
      {editing ? (
        <label htmlFor={htmlFor} className={styles.label}>
          {label}
          {required && <span className={styles.required} aria-hidden="true">*</span>}
        </label>
      ) : (
        <span className={styles.label}>{label}</span>
      )}
      <div className={styles.valueCol}>
        {editing ? (
          children
        ) : (
          <span className={`${styles.value}${mono && !empty ? ` ${styles.mono}` : ""}`} data-empty={empty ? "true" : undefined}>
            {empty ? "Not set" : read}
          </span>
        )}
        {editing ? hint && <span className={styles.hint}>{hint}</span> : readHint && <span className={styles.hint}>{readHint}</span>}
      </div>
    </div>
  );
}

/** A section card with its icon, title and one quiet line; its body switches to fields while editing. */
function Section({
  title,
  subtitle,
  icon: Icon,
  children,
}: {
  title: string;
  subtitle?: string;
  icon: React.ElementType;
  children: ReactNode;
}) {
  const editing = useContext(Editing);
  return (
    <section className={styles.card} data-editing={editing ? "true" : undefined} aria-label={title}>
      <header className={styles.sectionHead}>
        <span className={styles.sectionIcon} aria-hidden="true">
          <Icon className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <h2 className={styles.sectionTitle}>{title}</h2>
          {subtitle && <p className={styles.sectionSub}>{subtitle}</p>}
        </div>
      </header>
      <div className={`${styles.sectionBody}${editing ? ` ${styles.editing}` : ""}`}>{children}</div>
    </section>
  );
}

export function EditEmployeeForm({
  employee,
  photo: photoFromServer,
  canEditPhoto,
  canRemovePhoto = false,
  canExportData = false,
  canAnonymise = false,
  sites,
  departments,
  ruleSets,
  employees,
  customRoles,
  nextVisitorBadge,
  visitorDepartment,
  shifts,
  holidayRules,
  payCategories,
  payTypes,
  jobTitles,
  agencies,
  logs,
  hrSiteAccess,
  managerDepartmentAccess = [],
  additionalSupervisors = [],
  actorRole,
  canManageRules = false,
  payRates,
}: Props) {
  const router = useRouter();
  const toast = useToast();
  // The top bar's trail ends on this person: Administration, Employees, their name.
  useBreadcrumbLeaf(employee.user.name ?? employee.employeeCode);
  const [isPending, startTransition] = useTransition();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [tempPassword, setTempPasswordValue] = useState("");
  const [tempStatus, setTempStatus] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [tempMessage, setTempMessage] = useState("");
  const [logField, setLogField] = useState("");
  const [logDays, setLogDays] = useState(0);
  const [zoomed, setZoomed] = useState<string | null>(null);
  const [editingPhoto, setEditingPhoto] = useState(false);
  const [exportingData, setExportingData] = useState(false);
  const [anonymising, setAnonymising] = useState(false);
  const [removingPhoto, setRemovingPhoto] = useState(false);
  // The photo just saved here, until the server's own link catches up.
  const [photoSaved, setPhotoSaved] = useState<{ url: string | null } | null>(null);
  const photo = photoSaved ? photoSaved.url : photoFromServer;

  // Site access is shown for HR_ADMIN, PAYROLL_ADMIN and SYSTEM_ADMIN
  const employeeIsHrOrSysAdmin = ["HR_ADMIN", "PAYROLL_ADMIN", "SYSTEM_ADMIN"].includes(employee.role);
  // Only HR_ADMIN / PAYROLL_ADMIN / SYSTEM_ADMIN actors can manage site access
  // Payroll Admins see it but do not change it, their own included.
  const canManageSiteAccess = ["HR_ADMIN", "SYSTEM_ADMIN", "SUPER_ADMIN"].includes(actorRole);

  // The role the record is on: its custom role, else the system role of the
  // same name. The select has no empty option, so this is also what it shows.
  const roleId =
    employee.customRoleId ??
    customRoles.find((r) => r.isSystem && r.name === SYSTEM_ROLE_NAME[employee.role])?.id ??
    customRoles[0]?.id ??
    "";

  const saved: Values = useMemo(
    () => ({
      name: employee.user.name ?? "",
      email: employee.user.email ?? "",
      workEmail: employee.user.workEmail ?? "",
      jobTitle: employee.jobTitle ?? "",
      jobTitleId: employee.jobTitleId ?? "",
      agencyId: employee.agencyId ?? "",
      customRoleId: roleId,
      siteId: employee.siteId,
      timeZone: employee.timeZone ?? "",
      departmentId: employee.departmentId,
      supervisorId: employee.supervisorId ?? "",
      status: !employee.isActive ? "inactive" : employee.onLeave ? "on-leave" : "active",
      webPunch: employee.webPunchEnabled ? "on" : "off",
      terminationReason: employee.terminationReason ?? "",
      // Stored as the day at midnight UTC; read as that day, not the viewer's clock.
      terminatedAt: employee.terminatedAt ? new Date(employee.terminatedAt).toISOString().slice(0, 10) : "",
      onLeaveSince: employee.onLeaveSince ? new Date(employee.onLeaveSince).toISOString().slice(0, 10) : "",
      adjustedHireDate: employee.adjustedHireDate ? format(parseUtcDate(employee.adjustedHireDate), "yyyy-MM-dd") : "",
      wmsId: employee.wmsId ?? "",
      barcode: employee.barcode ?? "",
      adpWorkerId: employee.adpWorkerId ?? "",
      ruleSetId: employee.ruleSetId,
      shiftId: employee.shiftId ?? "",
      holidayRuleId: employee.holidayRuleId ?? "",
      payCategoryId: employee.payCategoryId ?? "",
      payTypeId: employee.payTypeId ?? "",
      payType: employee.payType ?? "HOURLY",
      payRate: employee.payRate != null ? String(Number(employee.payRate)) : "",
      chargeRate: employee.chargeRate != null ? String(employee.chargeRate) : "",
      holidayRate: employee.holidayRate != null ? String(employee.holidayRate) : "",
      overtimeRate: employee.overtimeRate != null ? String(employee.overtimeRate) : "",
      gender: employee.gender ?? "",
      maritalStatus: employee.maritalStatus ?? "",
      preferredLanguage: employee.preferredLanguage ?? "",
      phone: employee.phone ?? "",
      phone2: employee.phone2 ?? "",
      emergencyContact: employee.emergencyContact ?? "",
      emergencyPhone: employee.emergencyPhone ?? "",
      emergencyRelationship: employee.emergencyRelationship ?? "",
      address1: employee.address1 ?? "",
      address2: employee.address2 ?? "",
      city: employee.city ?? "",
      state: employee.state ?? "",
      zipCode: employee.zipCode ?? "",
      country: employee.country ?? "",
    }),
    [employee, roleId],
  );
  const savedAccess = useMemo(() => new Set(hrSiteAccess), [hrSiteAccess]);
  const savedDepts = useMemo(() => new Set(managerDepartmentAccess), [managerDepartmentAccess]);
  const savedExtra = useMemo(() => additionalSupervisors.map((s) => s.id), [additionalSupervisors]);

  const [draft, setDraft] = useState<Values>(saved);
  const [draftAccess, setDraftAccess] = useState<Set<string>>(savedAccess);
  const [draftDepts, setDraftDepts] = useState<Set<string>>(savedDepts);
  const [deptSearch, setDeptSearch] = useState("");
  const [draftExtra, setDraftExtra] = useState<string[]>(savedExtra);

  // Read mode always shows what is saved; edit mode shows the draft.
  const v = editing ? draft : saved;
  const access = editing ? draftAccess : savedAccess;
  const depts = editing ? draftDepts : savedDepts;
  // An account on a role limited to Live Attendance gets the same section: its
  // ticked buildings are the ones its Live Attendance can switch between.
  // Read off the role in the form, so picking that role shows it at once.
  const pickedRole = customRoles.find((r) => r.id === v.customRoleId);
  const limitedToLiveAttendance = pickedRole?.liveAttendanceOnly ?? false;
  // A custom role at Payroll Admin's rank or above, such as Payroll Admin NL,
  // is held to its sites as Payroll Admin is (site-limit.ts).
  const adminCustomRole = !!pickedRole && !pickedRole.isSystem && pickedRole.rank >= ROLE_RANK.PAYROLL_ADMIN;
  // A Manager's card adds departments: who they see besides their reports.
  const isManager = isManagerRole(pickedRole);
  const showsSiteAccess = employeeIsHrOrSysAdmin || limitedToLiveAttendance || adminCustomRole || isManager;

  const changed = (Object.keys(saved) as Key[]).filter((k) => draft[k] !== saved[k]);
  const accessChanged =
    canManageSiteAccess &&
    showsSiteAccess &&
    (draftAccess.size !== savedAccess.size || [...draftAccess].some((id) => !savedAccess.has(id)));
  const deptsChanged =
    canManageSiteAccess &&
    isManager &&
    (draftDepts.size !== savedDepts.size || [...draftDepts].some((id) => !savedDepts.has(id)));
  const extraChanged =
    draftExtra.length !== savedExtra.length || draftExtra.some((id) => !savedExtra.includes(id));
  const changeCount = changed.length + (accessChanged ? 1 : 0) + (deptsChanged ? 1 : 0) + (extraChanged ? 1 : 0);
  const dirty = editing && changeCount > 0;

  // Leaving the page with unsaved edits asks first.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // The rail pins just under the page bar, and never taller than the window
  // leaves it, so its top and its button are always on screen. Measured
  // before the first paint and again whenever the bar or the window changes.
  // Where the bar itself does not pin (a short or narrow window), the rail
  // does not leave room for it. Until measured, the stylesheet's offset holds.
  const barRef = useRef<HTMLDivElement | null>(null);
  const [railPin, setRailPin] = useState<{ top: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    const first = barRef.current;
    if (!first) return;
    let scroller: HTMLElement | null = first.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    const measure = () => {
      // Read fresh every time: a hot reload can swap the bar's element, and a
      // detached one reports no position at all.
      const bar = barRef.current;
      if (!bar || !bar.isConnected) return;
      const pinned = getComputedStyle(bar).position === "sticky";
      // The same distance the sections start below the bar (the page's gap
      // less the bar's negative bottom margin), so the card and the first
      // section share one top line whether or not the page has scrolled.
      const below =
        parseFloat(getComputedStyle(bar.parentElement ?? bar).rowGap || "0") +
        parseFloat(getComputedStyle(bar).marginBottom || "0");
      const top = pinned ? Math.round(bar.getBoundingClientRect().height + below) : 16;
      const view = scroller?.clientHeight ?? window.innerHeight;
      // Less the rail's own 4px of shadow room on each side.
      const next = { top: top - 4, maxHeight: Math.max(240, view - top - 16) + 8 };
      setRailPin((prev) => (prev && prev.top === next.top && prev.maxHeight === next.maxHeight ? prev : next));
    };
    // Scrolling checks again too (once a frame, and only re-rendering when a
    // number moved), so a reading taken while the bar was not pinned can
    // never leave the card under it.
    let frame = 0;
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); });
    };
    measure();
    window.addEventListener("resize", measure);
    (scroller ?? window).addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    ro?.observe(first);
    if (scroller) ro?.observe(scroller);
    return () => {
      window.removeEventListener("resize", measure);
      (scroller ?? window).removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
      ro?.disconnect();
    };
  }, []);

  const isVisitorRole = (id: string) => !!customRoles.find((r) => r.id === id)?.visitor;
  const unassignedId = ruleSets.find((r) => r.name === SIGN_IN_ONLY_RULE_SET)?.id ?? "";

  function set<K extends Key>(key: K, value: Values[K]) {
    setDraft((d) => {
      const next = { ...d, [key]: value };
      // Made a visitor: filed as New Employee files one. Moved off it again
      // before saving: what was saved comes back, to be picked anew if the
      // saved record was a visitor too.
      if (key === "customRoleId" && isVisitorRole(value as string) !== isVisitorRole(d.customRoleId)) {
        if (isVisitorRole(value as string)) {
          for (const f of VISITOR_FIELDS) (next[f] as string) = "";
          next.departmentId = visitorDepartment?.id ?? d.departmentId;
          next.ruleSetId = unassignedId || d.ruleSetId;
          next.payType = d.payType;
          // "CL" asks the save for the next visitor badge, unless they have one.
          next.wmsId = /^CL\d+$/i.test(d.wmsId.trim()) ? d.wmsId : "CL";
          next.barcode = next.wmsId === d.wmsId ? d.barcode : "";
        } else if (!isVisitorRole(saved.customRoleId)) {
          for (const f of VISITOR_FIELDS) (next[f] as string) = saved[f];
        }
      }
      // A department only exists at some sites. Moving site keeps the
      // department when the new site has it, and otherwise takes the first
      // one the new site offers, as the list below shows. A visitor stays in
      // Visitors.
      if (key === "siteId" && !isVisitorRole(next.customRoleId)) {
        const offered = departments.filter((dep) => dep.sites.some((ds) => ds.site.id === value));
        if (!offered.some((dep) => dep.id === next.departmentId)) next.departmentId = offered[0]?.id ?? "";
      }
      return next;
    });
  }

  function startEditing() {
    setDraft(saved);
    setDraftAccess(new Set(savedAccess));
    setDraftDepts(new Set(savedDepts));
    setDeptSearch("");
    setDraftExtra(savedExtra);
    setError(null);
    setEditing(true);
  }

  const [askingDiscard, setAskingDiscard] = useState(false);

  function cancel() {
    if (dirty) {
      setAskingDiscard(true);
      return;
    }
    discard();
  }

  function discard() {
    setAskingDiscard(false);
    setEditing(false);
    setError(null);
  }

  function payload() {
    const out: Record<string, unknown> = { employeeId: employee.id };
    for (const k of changed) {
      const val = draft[k];
      switch (k) {
        case "status":
          out.isActive = val !== "inactive";
          out.onLeave = val === "on-leave";
          break;
        case "webPunch":
          out.webPunchEnabled = val === "on";
          break;
        case "payRate":
        case "chargeRate":
        case "holidayRate":
        case "overtimeRate":
          out[k] = val ? parseFloat(val as string) : null;
          break;
        case "customRoleId":
        case "supervisorId":
        case "shiftId":
        case "holidayRuleId":
        case "payCategoryId":
        case "payTypeId":
        case "jobTitleId":
        case "agencyId":
        case "adjustedHireDate":
        case "terminatedAt":
        case "onLeaveSince":
        case "timeZone":
        case "preferredLanguage":
          out[k] = val || null;
          break;
        default:
          out[k] = val;
      }
    }
    return out;
  }

  function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (changeCount === 0) {
      setEditing(false);
      return;
    }
    if (!draft.departmentId) {
      setError("Pick a department. The site you chose has none linked to it yet.");
      return;
    }
    setError(null);
    startTransition(async () => {
      try {
        await write();
      } catch {
        setError("The changes could not be saved. Check the connection and try again.");
      }
    });
  }

  /** Writes the record, then site access. Returns early with a message on a refusal. */
  async function write() {
    if (changed.length > 0) {
      const result = await updateEmployee(payload() as Parameters<typeof updateEmployee>[0]);
      if (!result.success) {
        setError(result.error);
        return;
      }
    }
    if (accessChanged) {
      const result = await updateHrSiteAccess({ employeeId: employee.id, siteIds: Array.from(draftAccess) });
      if (!result.success) {
        setError(
          changed.length > 0
            ? `The record was saved, but site access was not: ${result.error ?? "it could not be saved."}`
            : result.error ?? "Site access could not be saved.",
        );
        router.refresh();
        return;
      }
    }
    if (deptsChanged) {
      const result = await updateManagerDepartmentAccess({ employeeId: employee.id, departmentIds: Array.from(draftDepts) });
      if (!result.success) {
        setError(
          changed.length > 0 || accessChanged
            ? `The other changes were saved, but the manager's departments were not: ${result.error ?? "they could not be saved."}`
            : result.error ?? "The manager's departments could not be saved.",
        );
        router.refresh();
        return;
      }
    }
    if (extraChanged) {
      const result = await updateAdditionalSupervisors({ employeeId: employee.id, supervisorIds: draftExtra });
      if (!result.success) {
        setError(
          changed.length > 0 || accessChanged
            ? `The other changes were saved, but additional supervisors were not: ${result.error ?? "they could not be saved."}`
            : result.error ?? "Additional supervisors could not be saved.",
        );
        router.refresh();
        return;
      }
    }
    startTransition(() => {
      router.refresh();
      setEditing(false);
    });
    toast.flash(changeCount === 1 ? "1 change saved" : `${changeCount} changes saved`);
  }

  // ── Display lookups ───────────────────────────────────────────────
  const siteName = (id: string) => sites.find((s) => s.id === id)?.name ?? "";
  const siteZone = (id: string) => sites.find((s) => s.id === id)?.timezone ?? employee.site.timezone;
  const deptName = (id: string) =>
    departments.find((d) => d.id === id)?.name ?? (id === employee.departmentId ? employee.department.name : "");
  const extraName = (id: string) =>
    employees.find((e) => e.id === id)?.user.name ??
    additionalSupervisors.find((s) => s.id === id)?.name ??
    id;
  const supervisorName = (id: string) =>
    id
      ? employees.find((e) => e.id === id)?.user.name ??
        (id === employee.supervisorId ? employee.supervisor?.user.name ?? "" : "")
      : "";
  const roleName = (id: string) => customRoles.find((r) => r.id === id)?.name ?? SYSTEM_ROLE_NAME[employee.role] ?? "";
  /** The picked Job Title's name, else the free text title older records carry. */
  const jobTitleName = (vals: Values) =>
    jobTitles.find((jt) => jt.id === vals.jobTitleId)?.name ?? (vals.jobTitleId ? "" : vals.jobTitle);
  const agencyEnded = (a: { inactiveOn: Date | string | null }) => !!a.inactiveOn && new Date(a.inactiveOn) <= new Date();
  /** Where a Pay & Rules value opens, or null when it cannot or should not. */
  const setupHref = (area: string, id: string, known: { id: string }[]) =>
    canManageRules && id && known.some((x) => x.id === id) ? `/admin/${area}/${id}` : null;
  const agencyName = (id: string) => {
    const a = agencies.find((x) => x.id === id);
    return a ? `${a.code} (${a.description})${agencyEnded(a) ? ", inactive" : ""}` : "";
  };
  const filteredDepts = departments.filter((d) => d.sites.some((ds) => ds.site.id === v.siteId));
  /** On the Visitor role in the form: the fields a visitor does not have are switched off. */
  const visitor = isVisitorRole(v.customRoleId);
  const lockedFor = (key: Key) => visitor && visitorField.has(key);
  const tone = v.status === "inactive" ? "inactive" : v.status === "on-leave" ? "leave" : "active";
  const statusWord = v.status === "inactive" ? "Inactive" : v.status === "on-leave" ? "On leave" : "Active";

  const cityLine = [v.city, [v.state, v.zipCode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const addressText = [v.address1, v.address2, cityLine, v.country].filter(Boolean).join("\n");

  const barcodeHint =
    (employee.barcodeOverride
      ? "Set by hand, so the Oracle sync will not overwrite it."
      : employee.barcodeSyncedAt
        ? `Synced from Oracle ${format(employee.barcodeSyncedAt, "MMM d, h:mm a")}.`
        : "Not synced yet. Only needed when the badge encodes a different number than the Badge ID.") +
    " Kiosks accept either value.";

  // ── Change history ────────────────────────────────────────────────
  const allLogFieldNames = [...new Set(logs.flatMap((e) => e.fields.map((f) => f.field)))].sort();
  const logCutoff = logDays > 0 ? new Date(Date.now() - logDays * 24 * 60 * 60 * 1000) : null;
  const filteredLogs = logs
    .filter((e) => !logCutoff || new Date(e.createdAt) >= logCutoff)
    .map((e) => ({ ...e, fields: logField ? e.fields.filter((f) => f.field === logField) : e.fields }))
    .filter((e) => e.fields.length > 0);

  const text = (key: Key, extra?: Partial<React.ComponentProps<typeof Input>>) => (
    <Input
      id={`f-${key}`}
      name={key}
      value={draft[key] as string}
      onChange={(e) => set(key, e.target.value as never)}
      disabled={lockedFor(key)}
      {...extra}
    />
  );

  const pick = (key: Key, options: ReactNode) => (
    <Select
      id={`f-${key}`}
      name={key}
      value={draft[key] as string}
      onChange={(e) => set(key, e.target.value as never)}
      disabled={lockedFor(key)}
      style={{ width: "100%" }}
    >
      {options}
    </Select>
  );

  /**
   * A saved value the pick list no longer offers (a retired shift, a role or
   * pay code switched off) stays as an option, so the select shows it rather
   * than falling back to the first choice, which a save would then write.
   */
  const keep = (key: Key, offered: { id: string }[], label: string) => {
    const val = saved[key] as string;
    return val && !offered.some((o) => o.id === val) ? <option value={val}>{label}</option> : null;
  };

  const lastChange = logs[0];

  return (
    <>
      <Editing.Provider value={editing}>
      <form id="employee-record" onSubmit={save} className="flex flex-col gap-4">
        <PinnedBar barRef={barRef}>
          <PageHeader
            title={v.name || employee.user.name}
            subtitle={
              editing
                ? changeCount === 0
                  ? "Editing. Nothing changed yet."
                  : `Editing. ${changeCount === 1 ? "1 unsaved change" : `${changeCount} unsaved changes`}.`
                : [jobTitleName(v) || roleName(v.customRoleId), employee.department.name, employee.site.name]
                    .filter(Boolean)
                    .join(" · ")
            }
            actions={
              editing ? (
                <>
                  <Button type="button" hierarchy="secondary" className="ta-header-even ta-phone-hide" onClick={cancel} disabled={isPending}>
                    Cancel
                  </Button>
                  <Button pending={isPending} type="submit" className="ta-header-even ta-phone-hide" disabled={isPending || changeCount === 0}>
                    {isPending ? "Saving…" : "Save changes"}
                  </Button>
                </>
              ) : (
                <>
                  <LinkButton
                    href="/admin/employees"
                    hierarchy="tertiary"
                    className="ta-phone-hide"
                    leadingIcon={<ArrowLeft className="h-4 w-4" aria-hidden="true" />}
                  >
                    Employees
                  </LinkButton>
                  <LinkButton
                    href={`/admin/accruals/${employee.id}`}
                    hierarchy="secondary"
                    className="ta-phone-hide"
                    leadingIcon={<Wallet className="h-4 w-4" aria-hidden="true" />}
                  >
                    View Accruals
                  </LinkButton>
                  <LinkButton
                    href={`/admin/employees/${employee.id}/badge`}
                    hierarchy="secondary"
                    className="ta-phone-hide"
                    leadingIcon={<QrCode className="h-4 w-4" aria-hidden="true" />}
                  >
                    View Badge
                  </LinkButton>
                  <LinkButton
                    href={`/admin/employees?copyFrom=${employee.id}`}
                    hierarchy="secondary"
                    className="ta-phone-hide"
                    leadingIcon={<Copy className="h-4 w-4" aria-hidden="true" />}
                  >
                    Copy to new employee
                  </LinkButton>
                  {canExportData && (
                    <Button
                      type="button"
                      hierarchy="secondary"
                      className="ta-phone-hide"
                      onClick={() => setExportingData(true)}
                      leadingIcon={<Download className="h-4 w-4" aria-hidden="true" />}
                    >
                      Export data
                    </Button>
                  )}
                  {canAnonymise && (
                    <Button
                      type="button"
                      hierarchy="secondary"
                      tone="error"
                      className="ta-phone-hide"
                      onClick={() => setAnonymising(true)}
                      leadingIcon={<UserX className="h-4 w-4" aria-hidden="true" />}
                    >
                      Anonymise
                    </Button>
                  )}
                  <Button
                    type="button"
                    className="ta-header-primary"
                    onClick={startEditing}
                    leadingIcon={<Pencil className="h-4 w-4" aria-hidden="true" />}
                  >
                    Edit
                  </Button>
                </>
              )
            }
          />
        </PinnedBar>

        <div className={styles.layout}>
          {/* ── Profile rail ───────────────────────────────────────────── */}
          <aside className={styles.rail} style={railPin ?? undefined}>
            <div className={styles.card}>
              <div className={styles.profile}>
                {/* The tablet's photo over the initials: a person with no
                    photo, or one that fails to load, shows the initials. */}
                <span className={styles.portrait}>
                  <span className={styles.portraitInitials} aria-hidden="true">
                    {initialsOf(v.name || employee.user.name)}
                  </span>
                  <ZoomableFace
                    src={photo}
                    personId={employee.id}
                    name={employee.user.name ?? employee.employeeCode}
                    onZoom={setZoomed}
                  />
                </span>
                {/* In edit mode, for viewers allowed to, the photo can be
                    replaced. It is its own save, like on Live Attendance:
                    Save photo in the editor files it at once, and Cancel on
                    the record does not undo it. */}
                {editing && canEditPhoto && (
                  <div className={styles.photoEdit}>
                    <Button
                      type="button"
                      hierarchy="secondary"
                      size="sm"
                      leadingIcon={<Camera className="h-3.5 w-3.5" aria-hidden="true" />}
                      onClick={() => setEditingPhoto(true)}
                    >
                      {photo ? "Change photo" : "Add photo"}
                    </Button>
                    <span className={styles.photoHint}>Saved on its own, from the photo window</span>
                  </div>
                )}
                {/* The name, title, department and site are in the page
                    header right beside this card, so the card does not
                    repeat them. It carries the face and the status. */}
                <span className={styles.status} data-tone={tone}>
                  <span className={styles.dot} aria-hidden="true" />
                  {statusWord}
                </span>
              </div>
              {/* Assigned once or worked out from other fields, so these stay
                  as text in edit mode too. */}
              <dl className={styles.facts}>
                {/* The WMS badge people know them by, as across the app; the
                    employee code stands in for a record with no badge yet. */}
                <div className={styles.fact}>
                  <dt>Badge ID</dt>
                  <dd className={styles.mono}>{employee.wmsId ?? employee.employeeCode}</dd>
                </div>
                <div className={styles.fact}>
                  <dt>Hire date</dt>
                  <dd>{format(parseUtcDate(employee.hireDate), "MMM d, yyyy")}</dd>
                </div>
                {/* The date leave tiers are actually measured from: the override
                    when one is set, the hire date otherwise. */}
                <div className={styles.fact}>
                  <dt>Seniority date</dt>
                  <dd>
                    {format(parseUtcDate(employee.adjustedHireDate ?? employee.hireDate), "MMM d, yyyy")}
                    {employee.adjustedHireDate && <span className={styles.factNote}>Adjusted</span>}
                  </dd>
                </div>
                <div className={styles.fact}>
                  <dt>Last change</dt>
                  <dd>
                    {lastChange ? (
                      <>
                        {format(new Date(lastChange.createdAt), "MMM d, yyyy")}
                        <span className={styles.factNote}>by {lastChange.actorName}</span>
                      </>
                    ) : (
                      <span style={{ color: "var(--text-tertiary)", fontWeight: "normal" }}>No changes yet</span>
                    )}
                  </dd>
                </div>
              </dl>
              <div className={styles.railActions}>
                <Button
                  type="button"
                  hierarchy="secondary"
                  leadingIcon={<KeyRound className="h-4 w-4" aria-hidden="true" />}
                  onClick={() => {
                    setShowPasswordModal(true);
                    setTempStatus("idle");
                    setTempMessage("");
                    setTempPasswordValue("");
                  }}
                >
                  Set temporary password
                </Button>
              </div>
            </div>
            {/* On a phone the header keeps only Edit; the other ways on
                from this record are lines under the profile, as a phone's
                contact card lists its actions. */}
            {!editing && (
              <nav className="ta-phone-only" aria-label="More for this employee">
                <div className={`ta-list ${styles.phoneLinks}`}>
                  <Link href={`/admin/accruals/${employee.id}`} className="ta-list-row">
                    <Wallet className={styles.phoneLinkIcon} aria-hidden="true" />
                    <span className="ta-list-title">Accruals</span>
                    <ChevronRight className="ta-list-chevron" aria-hidden="true" />
                  </Link>
                  <Link href={`/admin/employees/${employee.id}/badge`} className="ta-list-row">
                    <QrCode className={styles.phoneLinkIcon} aria-hidden="true" />
                    <span className="ta-list-title">Badge</span>
                    <ChevronRight className="ta-list-chevron" aria-hidden="true" />
                  </Link>
                  <Link href={`/admin/employees?copyFrom=${employee.id}`} className="ta-list-row">
                    <Copy className={styles.phoneLinkIcon} aria-hidden="true" />
                    <span className="ta-list-title">Copy to a new employee</span>
                    <ChevronRight className="ta-list-chevron" aria-hidden="true" />
                  </Link>
                  {canExportData && (
                    <button type="button" onClick={() => setExportingData(true)} className="ta-list-row">
                      <Download className={styles.phoneLinkIcon} aria-hidden="true" />
                      <span className="ta-list-title">Export data</span>
                      <ChevronRight className="ta-list-chevron" aria-hidden="true" />
                    </button>
                  )}
                  {canAnonymise && (
                    <button type="button" onClick={() => setAnonymising(true)} className="ta-list-row">
                      <UserX className={styles.phoneLinkIcon} aria-hidden="true" />
                      <span className="ta-list-title">Anonymise</span>
                      <ChevronRight className="ta-list-chevron" aria-hidden="true" />
                    </button>
                  )}
                </div>
              </nav>
            )}
          </aside>

          <div className={styles.main}>
            {error && <Banner tone="error" body={error} />}

            {/* ── Employment ─────────────────────────────────────────────── */}
            <Section
              icon={Briefcase}
              title="Employment"
              subtitle="Site, department and supervisor decide whose queue this person's timesheets land in"
            >
              <div className={styles.grid}>
                <Field label="Full name" htmlFor="f-name" read={v.name} required>
                  {text("name", { required: true })}
                </Field>
                {/* Either email signs the person in, by password or Google.
                    Blank clears one; the save keeps at least one. */}
                <Field label="Work email" htmlFor="f-workEmail" read={v.workEmail} hint="Signs in. Invites go here first.">
                  {text("workEmail", { type: "email" })}
                </Field>
                <Field label="Personal email" htmlFor="f-email" read={v.email} hint="Also signs in.">
                  {text("email", { type: "email" })}
                </Field>
                {/* Picked from the company's Job Titles. A record from before
                    those existed keeps its typed title, shown until one is picked. */}
                <Field
                  label="Job title"
                  htmlFor="f-jobTitleId"
                  read={jobTitleName(v)}
                  readHint={!v.jobTitleId && v.jobTitle ? "Typed in before Job Titles existed." : undefined}
                  hint={!v.jobTitleId && v.jobTitle ? `On file as \u201c${v.jobTitle}\u201d until one is picked.` : undefined}
                >
                  {pick(
                    "jobTitleId",
                    <>
                      <option value="">None</option>
                      {jobTitles.map((jt) => (
                        <option key={jt.id} value={jt.id}>
                          {jt.name}
                          {jt.externalId ? ` (${jt.externalId})` : ""}
                        </option>
                      ))}
                    </>,
                  )}
                </Field>
                <Field label="Agency" htmlFor="f-agencyId" read={agencyName(v.agencyId)}>
                  {pick(
                    "agencyId",
                    <>
                      <option value="">None</option>
                      {/* A past agency stays listed, marked, so the record
                          shows who it really is rather than falling to None. */}
                      {agencies.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.code} ({a.description})
                          {agencyEnded(a) ? " (inactive)" : ""}
                        </option>
                      ))}
                    </>,
                  )}
                </Field>

                <Field
                  label="Role"
                  htmlFor="f-customRoleId"
                  read={roleName(v.customRoleId)}
                  hint={
                    visitor
                      ? !visitorDepartment
                        ? "Visitors are filed in a department named Visitors, and there is none. Add it before making this person a visitor."
                        : "A visitor: a badge for the security gate and nothing else. The save files them in Visitors on UNASSIGNED, and clears their emails, supervisor, job title, agency, schedule and pay."
                      : undefined
                  }
                >
                  {pick(
                    "customRoleId",
                    <>
                      {keep("customRoleId", customRoles, `${roleName(saved.customRoleId)} (no longer offered)`)}
                      {customRoles.filter((r) => r.isSystem).map((r) => (
                        <option key={r.id} value={r.id}>{r.name}</option>
                      ))}
                      {customRoles.some((r) => !r.isSystem) && (
                        <optgroup label="Custom roles">
                          {customRoles.filter((r) => !r.isSystem).map((r) => (
                            <option key={r.id} value={r.id}>{r.name}</option>
                          ))}
                        </optgroup>
                      )}
                    </>,
                  )}
                </Field>
                <Field label="Site" htmlFor="f-siteId" read={siteName(v.siteId) || employee.site.name}>
                  {pick("siteId", sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>))}
                </Field>
                <Field
                  label="Time zone"
                  htmlFor="f-timeZone"
                  read={v.timeZone ? timeZoneLabel(v.timeZone) : `Site's (${timeZoneLabel(siteZone(v.siteId))})`}
                >
                  {pick(
                    "timeZone",
                    <>
                      <option value="">Site's ({timeZoneLabel(siteZone(v.siteId))})</option>
                      {TIME_ZONE_OPTIONS.map((z) => <option key={z.value} value={z.value}>{z.label}</option>)}
                      {v.timeZone && !TIME_ZONE_OPTIONS.some((z) => z.value === v.timeZone) && <option value={v.timeZone}>{v.timeZone}</option>}
                    </>,
                  )}
                </Field>
                <Field label="Department" htmlFor="f-departmentId" read={deptName(v.departmentId)}>
                  {pick(
                    "departmentId",
                    <>
                      {filteredDepts.length === 0 && !v.departmentId && <option value="">No departments at this site</option>}
                      {/* A record can sit in a department that is not linked to
                          its site. It stays listed, so the field shows the real
                          value instead of whichever option comes first. */}
                      {v.departmentId && !filteredDepts.some((d) => d.id === v.departmentId) && (
                        <option value={v.departmentId}>{deptName(v.departmentId)} (not linked to this site)</option>
                      )}
                      {filteredDepts.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                    </>,
                  )}
                </Field>

                <Field label="Supervisor" htmlFor="f-supervisorId" read={supervisorName(v.supervisorId) || "None"}>
                  {pick(
                    "supervisorId",
                    <>
                      <option value="">None</option>
                      {/* The pick list is active people only. A saved
                          supervisor who has left stays listed, so the field
                          shows who it really is instead of falling back to
                          None (which the old form then saved). */}
                      {employee.supervisorId &&
                        employee.supervisor &&
                        !employees.some((e) => e.id === employee.supervisorId) && (
                          <option value={employee.supervisorId}>
                            {employee.supervisor.user.name}
                            {employee.supervisor.isActive ? "" : " (inactive)"}
                          </option>
                        )}
                      {employees
                        .filter((e) => e.id !== employee.id)
                        .map((e) => <option key={e.id} value={e.id}>{e.user.name}</option>)}
                    </>,
                  )}
                </Field>

                <Field
                  label="Additional supervisors"
                  htmlFor="f-additionalSupervisors"
                  read={
                    additionalSupervisors.length
                      ? additionalSupervisors.map((s) => s.name + (s.isActive ? "" : " (inactive)")).join(", ")
                      : "None"
                  }
                  hint="They see this person on their team screens, with what their own role allows. The supervisor above stays the one on record."
                >
                  <span className="flex flex-col gap-2">
                    {draftExtra.length > 0 && (
                      <span className="flex flex-wrap gap-1.5">
                        {draftExtra.map((id) => (
                          <span
                            key={id}
                            className="inline-flex items-center gap-1 rounded-full py-0.5 pl-2.5 pr-1"
                            style={{ background: "var(--surface-secondary)", font: "var(--type-body2)", color: "var(--text-primary)" }}
                          >
                            {extraName(id)}
                            <button
                              type="button"
                              onClick={() => setDraftExtra((list) => list.filter((x) => x !== id))}
                              aria-label={`Remove ${extraName(id)}`}
                              className="rounded-full px-1.5"
                              style={{ color: "var(--icon-secondary)" }}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </span>
                    )}
                    <Select
                      id="f-additionalSupervisors"
                      value=""
                      disabled={visitor}
                      onChange={(e) => {
                        const id = e.target.value;
                        if (id) setDraftExtra((list) => (list.includes(id) ? list : [...list, id]));
                      }}
                      style={{ width: "100%" }}
                    >
                      <option value="">Add a supervisor…</option>
                      {employees
                        .filter((e) => e.id !== employee.id && e.id !== draft.supervisorId && !draftExtra.includes(e.id))
                        .map((e) => <option key={e.id} value={e.id}>{e.user.name}</option>)}
                    </Select>
                  </span>
                </Field>
                {/* Read mode shows status once, on the profile card. The
                    field only appears here when it can be changed. */}
                {editing && (
                  <Field label="Status" htmlFor="f-status" read={null}>
                    {pick(
                      "status",
                      <>
                        <option value="active">Active</option>
                        <option value="on-leave">On leave</option>
                        <option value="inactive">Inactive</option>
                      </>,
                    )}
                  </Field>
                )}
                {v.status === "inactive" ? (
                  <>
                    <Field
                      label="Termination date"
                      htmlFor="f-terminatedAt"
                      read={v.terminatedAt ? format(new Date(`${v.terminatedAt}T12:00:00`), "MMM d, yyyy") : null}
                      hint="Their last day. Left blank, it is today. Made active again, it is cleared."
                    >
                      {text("terminatedAt", { type: "date" })}
                    </Field>
                    <Field label="Termination reason" htmlFor="f-terminationReason" read={v.terminationReason}>
                      {text("terminationReason")}
                    </Field>
                  </>
                ) : v.status === "on-leave" ? (
                  <Field
                    label="On leave from"
                    htmlFor="f-onLeaveSince"
                    read={v.onLeaveSince ? format(new Date(`${v.onLeaveSince}T12:00:00`), "MMM d, yyyy") : null}
                    hint="The day the leave took effect. Left blank, it is today. No PTO accrues from then until they are back."
                    readHint={v.onLeaveSince ? undefined : "Not given: no PTO accrues while they are on leave."}
                  >
                    {text("onLeaveSince", { type: "date" })}
                  </Field>
                ) : null}

                <Field
                  label="Adjusted hire date"
                  htmlFor="f-adjustedHireDate"
                  read={v.adjustedHireDate ? format(new Date(`${v.adjustedHireDate}T12:00:00`), "MMM d, yyyy") : ""}
                  hint="Overrides the hire date for leave tiers, when the leave policy counts service from the adjusted hire date."
                  readHint={v.adjustedHireDate ? undefined : "Leave tiers count from the hire date."}
                >
                  {text("adjustedHireDate", { type: "date" })}
                </Field>
              </div>
            </Section>

            {/* ── Pay & rules ────────────────────────────────────────────── */}
            <Section
              icon={CircleDollarSign}
              title="Pay & Rules"
              subtitle="The rule set calculates the hours. The pay method decides whether punches affect pay at all."
            >
              <div className={styles.grid}>
                <Field
                  label="Rule set"
                  htmlFor="f-ruleSetId"
                  read={
                    <SetupLink href={setupHref("rules-setup/rule-sets", v.ruleSetId, ruleSets)}>
                      {ruleSets.find((r) => r.id === v.ruleSetId)?.name ?? employee.ruleSet.name}
                    </SetupLink>
                  }
                >
                  {pick(
                    "ruleSetId",
                    <>
                      {keep("ruleSetId", ruleSets, `${employee.ruleSet.name} (no longer offered)`)}
                      {ruleSets.map((rs) => <option key={rs.id} value={rs.id}>{rs.name}</option>)}
                    </>,
                  )}
                </Field>
                <Field
                  label="Shift"
                  htmlFor="f-shiftId"
                  read={(() => {
                    const sh = shifts.find((x) => x.id === v.shiftId);
                    if (!sh) return v.shiftId ? "Retired shift" : "None";
                    return (
                      <span className="flex flex-col gap-0.5">
                        <SetupLink href={setupHref("rules-setup/shifts", sh.id, shifts)}>{sh.name}</SetupLink>
                        <span className={styles.subValue}>
                          {fmtTime(sh.startTime)} to {fmtTime(sh.endTime)}
                        </span>
                      </span>
                    );
                  })()}
                >
                  {pick(
                    "shiftId",
                    <>
                      <option value="">None</option>
                      {keep("shiftId", shifts, "Retired shift")}
                      {shifts.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({fmtTime(s.startTime)} to {fmtTime(s.endTime)})
                        </option>
                      ))}
                    </>,
                  )}
                </Field>
                <Field
                  label="Holiday rule"
                  htmlFor="f-holidayRuleId"
                  read={(() => {
                    const r = holidayRules.find((x) => x.id === v.holidayRuleId);
                    if (!r) return v.holidayRuleId ? "Retired holiday rule" : "None";
                    return <SetupLink href={setupHref("rules-setup/holiday-rules", r.id, holidayRules)}>{r.name}</SetupLink>;
                  })()}
                >
                  {pick(
                    "holidayRuleId",
                    <>
                      <option value="">None</option>
                      {keep("holidayRuleId", holidayRules, "Retired holiday rule")}
                      {holidayRules.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </>,
                  )}
                </Field>

                <Field
                  label="Pay category"
                  htmlFor="f-payCategoryId"
                  read={(() => {
                    const c = payCategories.find((x) => x.id === v.payCategoryId);
                    return c ? (
                      <SetupLink href={setupHref("site-settings/pay-categories", c.id, payCategories)}>
                        <Coded item={c} />
                      </SetupLink>
                    ) : v.payCategoryId ? "Retired pay category" : "None";
                  })()}
                >
                  {pick(
                    "payCategoryId",
                    <>
                      <option value="">None</option>
                      {keep("payCategoryId", payCategories, "Retired pay category")}
                      {payCategories.map((c) => <option key={c.id} value={c.id}>{numbered(c)}</option>)}
                    </>,
                  )}
                </Field>
                <Field
                  label="Pay type"
                  htmlFor="f-payTypeId"
                  read={(() => {
                    const t = payTypes.find((x) => x.id === v.payTypeId);
                    return t ? (
                      <SetupLink href={setupHref("site-settings/pay-types", t.id, payTypes)}>
                        <Coded item={t} />
                      </SetupLink>
                    ) : v.payTypeId ? "Retired pay type" : "None";
                  })()}
                >
                  {pick(
                    "payTypeId",
                    <>
                      <option value="">None</option>
                      {keep("payTypeId", payTypes, "Retired pay type")}
                      {payTypes.map((pt) => <option key={pt.id} value={pt.id}>{numbered(pt)}</option>)}
                    </>,
                  )}
                </Field>
                <Field label="Pay method" htmlFor="f-payType" read={v.payType === "SALARY" ? "Salary" : "Hourly"}>
                  {pick(
                    "payType",
                    <>
                      <option value="HOURLY">Hourly</option>
                      <option value="SALARY">Salary</option>
                    </>,
                  )}
                </Field>

                <div style={{ gridColumn: "1 / -1" }}>
                  <PayRatesTable
                    employeeId={employee.id}
                    initial={payRates}
                    salary={v.payType === "SALARY"}
                    defaultMarkupPct={agencies.find((a) => a.id === v.agencyId)?.defaultMarkupPct ?? null}
                  />
                </div>

                {/* For reference only: nothing calculates from these. The charge
                    rate is on each pay rate row, with its markup (Pay rates, above). */}
                <Field label="Holiday rate" htmlFor="f-holidayRate" read={v.holidayRate ? `$${Number(v.holidayRate).toFixed(2)}` : null}>
                  {text("holidayRate", { type: "number", min: 0, step: "0.01", inputMode: "decimal", placeholder: "0.00" })}
                </Field>
                <Field label="Overtime rate" htmlFor="f-overtimeRate" read={v.overtimeRate ? `$${Number(v.overtimeRate).toFixed(2)}` : null}>
                  {text("overtimeRate", { type: "number", min: 0, step: "0.01", inputMode: "decimal", placeholder: "0.00" })}
                </Field>
              </div>
            </Section>

            {/* ── Badges & IDs ───────────────────────────────────────────── */}
            <Section icon={ScanLine} title="Badges & IDs" subtitle="What the kiosks, the WMS and ADP know this person by, and where they punch">
              <div className={styles.grid}>
                <Field
                  label="Badge ID (WMS)"
                  htmlFor="f-wmsId"
                  read={v.wmsId}
                  mono
                  hint={
                    visitor && draft.wmsId === "CL"
                      ? `The next visitor badge${nextVisitorBadge ? `, ${nextVisitorBadge},` : ""} is given at the save.`
                      : undefined
                  }
                >
                  {text("wmsId", { placeholder: "QR code badge ID" })}
                </Field>
                <Field
                  label="Badge barcode"
                  htmlFor="f-barcode"
                  read={v.barcode}
                  mono
                  hint={barcodeHint}
                  readHint={barcodeHint}
                >
                  {text("barcode", { placeholder: "10 digit code on the badge" })}
                </Field>
                <Field label="ADP Worker ID" htmlFor="f-adpWorkerId" read={v.adpWorkerId} mono>
                  {text("adpWorkerId", { placeholder: "ADP Workforce Now ID" })}
                </Field>
                <Field
                  label="Punching from the web"
                  htmlFor="f-webPunch"
                  read={v.webPunch === "on" ? "Allowed" : "Time clock only"}
                  hint="Time clock only: the Punch Clock page shows their day but has no punch buttons. Missed punch requests still work."
                >
                  {pick(
                    "webPunch",
                    <>
                      <option value="off">Time clock only</option>
                      <option value="on">Allowed</option>
                    </>,
                  )}
                </Field>
              </div>
            </Section>

            {/* ── Personal & contact ─────────────────────────────────────── */}
            <Section icon={ContactRound} title="Personal & Contact" subtitle="Held encrypted and only read back on this screen">
              <div className={styles.grid}>
                <Field label="Phone 1" htmlFor="f-phone" read={v.phone}>
                  {text("phone", { type: "tel" })}
                </Field>
                <Field label="Phone 2" htmlFor="f-phone2" read={v.phone2}>
                  {text("phone2", { type: "tel" })}
                </Field>
                <Field label="Gender" htmlFor="f-gender" read={v.gender}>
                  {text("gender")}
                </Field>
                {/* Informational for now (lib/languages.ts). */}
                <Field label="Preferred language" htmlFor="f-preferredLanguage" read={languageName(v.preferredLanguage)}>
                  <LanguagePicker
                    id="f-preferredLanguage"
                    value={draft.preferredLanguage}
                    onChange={(code) => set("preferredLanguage", code as never)}
                  />
                </Field>
                <Field label="Marital status" htmlFor="f-maritalStatus" read={v.maritalStatus}>
                  {pick(
                    "maritalStatus",
                    <>
                      <option value="">Not set</option>
                      {MARITAL.map((m) => <option key={m} value={m}>{m}</option>)}
                      {v.maritalStatus && !MARITAL.includes(v.maritalStatus) && (
                        <option value={v.maritalStatus}>{v.maritalStatus}</option>
                      )}
                    </>,
                  )}
                </Field>
              </div>

              <div className={styles.group}>
                <h3 className={styles.groupTitle}>Emergency contact</h3>
                <div className={styles.grid}>
                  <Field label="Name" htmlFor="f-emergencyContact" read={v.emergencyContact}>
                    {text("emergencyContact")}
                  </Field>
                  <Field label="Phone" htmlFor="f-emergencyPhone" read={v.emergencyPhone}>
                    {text("emergencyPhone", { type: "tel" })}
                  </Field>
                  <Field label="Relationship" htmlFor="f-emergencyRelationship" read={v.emergencyRelationship}>
                    {text("emergencyRelationship", { placeholder: "Spouse, parent, friend" })}
                  </Field>
                </div>
              </div>

              <div className={styles.group}>
                <h3 className={styles.groupTitle}>Address</h3>
                {editing ? (
                  <div className={`${styles.grid} ${styles.editing}`}>
                    <Field label="Address line 1" htmlFor="f-address1" read="">
                      {text("address1")}
                    </Field>
                    <Field label="Address line 2" htmlFor="f-address2" read="">
                      {text("address2")}
                    </Field>
                    <Field label="City" htmlFor="f-city" read="">
                      {text("city")}
                    </Field>
                    <Field label="State or province" htmlFor="f-state" read="">
                      {text("state")}
                    </Field>
                    <Field label="Zip code" htmlFor="f-zipCode" read="">
                      {text("zipCode")}
                    </Field>
                    <Field label="Country" htmlFor="f-country" read="">
                      {text("country")}
                    </Field>
                  </div>
                ) : (
                  // Read as an address, not as seven boxes.
                  <div className={styles.grid}>
                    <Field label="Mailing address" read={addressText}>
                      {null}
                    </Field>
                  </div>
                )}
              </div>
            </Section>

            {/* ── Site access ────────────────────────────────────────────── */}
            {showsSiteAccess && (
              <Section
                icon={Building2}
                title="Site Access"
                subtitle={
                  isManager
                    ? "Who this manager sees besides the people who report to them"
                    : limitedToLiveAttendance
                    ? "Which buildings this account can see on Live Attendance"
                    : "Which sites this HR user can see employees from"
                }
              >
                {isManager ? (
                  <ManagerAccess
                    editing={editing && canManageSiteAccess}
                    sites={sites}
                    departments={departments}
                    siteIds={access}
                    departmentIds={depts}
                    search={deptSearch}
                    onSearch={setDeptSearch}
                    onSites={setDraftAccess}
                    onDepartments={setDraftDepts}
                  />
                ) : editing && canManageSiteAccess ? (
                  <div className={styles.accessEdit}>
                    <p className={styles.hint} style={{ margin: 0, font: "var(--type-body2)" }}>
                      {limitedToLiveAttendance
                        ? draftAccess.size === 0
                          ? "No buildings checked, so this account sees every building on Live Attendance."
                          : "Only the checked buildings show on Live Attendance. Uncheck them all to show every building."
                        : draftAccess.size === 0
                          ? "No sites checked, so this user sees employees at every site."
                          : "Only the checked sites are visible to this user. Uncheck them all to grant every site."}
                    </p>
                    <div className={styles.checks}>
                      {sites.map((s) => (
                        <div key={s.id} className="flex items-center py-1.5">
                          <Checkbox
                            id={`site-access-${s.id}`}
                            label={s.name}
                            checked={draftAccess.has(s.id)}
                            onChange={(next) => {
                              const updated = new Set(draftAccess);
                              if (next) updated.add(s.id);
                              else updated.delete(s.id);
                              setDraftAccess(updated);
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className={styles.grid}>
                    <Field
                      label="Visible sites"
                      read={
                        access.size === 0 ? (
                          "Every site"
                        ) : (
                          <span className={styles.chips}>
                            {sites
                              .filter((s) => access.has(s.id))
                              .map((s) => <span key={s.id} className={styles.chip}>{s.name}</span>)}
                          </span>
                        )
                      }
                    >
                      {null}
                    </Field>
                  </div>
                )}
                {editing && !canManageSiteAccess && (
                  <p className={styles.hint} style={{ margin: 0 }}>
                    Only HR Admin or System Admin users can edit site access.
                  </p>
                )}
              </Section>
            )}

            {/* ── Change history ─────────────────────────────────────────── */}
            <section className={styles.card} aria-label="Change History">
              <header className={styles.sectionHead}>
                <span className={styles.sectionIcon} aria-hidden="true">
                  <History className="h-4 w-4" />
                </span>
                <div className="min-w-0">
                  <h2 className={styles.sectionTitle}>Change History</h2>
                  <p className={styles.sectionSub}>Every field this record has had edited, newest first</p>
                </div>
              </header>
              {logs.length > 0 && (
                <div className={styles.historyBar}>
                  <Select aria-label="Field" value={logField} onChange={(e) => setLogField(e.target.value)}>
                    <option value="">All fields</option>
                    {allLogFieldNames.map((name) => <option key={name} value={name}>{name}</option>)}
                  </Select>
                  {/* Local, not a URL parameter: the whole history is already on
                      the client and nobody links to "this record, last 7 days". */}
                  <SegmentedControl
                    ariaLabel="Date range"
                    size="sm"
                    items={[
                      { value: "0", label: "All time" },
                      { value: "30", label: "30 days" },
                      { value: "7", label: "7 days" },
                    ]}
                    value={String(logDays)}
                    onChange={(val) => setLogDays(Number(val))}
                  />
                  <span className="tabular ml-auto" style={{ font: "var(--type-body2)", color: "var(--text-tertiary)" }}>
                    {filteredLogs.length} {filteredLogs.length === 1 ? "change" : "changes"}
                  </span>
                </div>
              )}
              {filteredLogs.length === 0 ? (
                <EmptyState
                  icon={<History className="h-8 w-8" />}
                  title={logs.length === 0 ? "No changes recorded yet" : "No changes in this range"}
                  body={
                    logs.length === 0
                      ? "Edits made from this screen are written to the audit log and will appear here."
                      : "Widen the date range, or switch back to all fields."
                  }
                />
              ) : (
                <ul className={styles.historyList}>
                  {/* One entry per save, not per field: the fields that moved
                      together moved for one reason. */}
                  {filteredLogs.map((entry) => (
                    <li key={entry.id} className={styles.entry}>
                      <div className={styles.entryWhen}>
                        <span>{format(new Date(entry.createdAt), "MMM d, yyyy h:mm a")}</span>
                        <span className={styles.entryWho}>{entry.actorName}</span>
                        {/* The first entry is the record being made, not a change to it. */}
                        {entry.action === "EMPLOYEE_CREATED" && (
                          <span className={styles.factNote}>Record created</span>
                        )}
                      </div>
                      <div className={styles.changes}>
                        {entry.fields.map((f, i) => (
                          <div key={i} className={styles.change}>
                            <span className={styles.changeField}>{f.field}</span>
                            <span className={styles.changeValues}>
                              <span className={styles.before}>{shown(f.before)}</span>
                              <ArrowRight className={styles.arrow} aria-label="changed to" />
                              <span>{shown(f.after)}</span>
                            </span>
                          </div>
                        ))}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>

        {/* On a phone the header scrolls away, so while editing, Cancel and
            Save stay at the bottom of the screen instead. */}
        {editing && (
          <div className="ta-phone-only">
            <div className={styles.phoneSave}>
              <span className={styles.phoneSaveCount}>
                {changeCount === 0 ? "No changes yet" : changeCount === 1 ? "1 unsaved change" : `${changeCount} unsaved changes`}
              </span>
              <div className={styles.phoneSaveButtons}>
                <Button type="button" hierarchy="secondary" onClick={cancel} disabled={isPending}>
                  Cancel
                </Button>
                <Button pending={isPending} type="submit" disabled={isPending || changeCount === 0}>
                  {isPending ? "Saving…" : "Save changes"}
                </Button>
              </div>
            </div>
          </div>
        )}
      </form>
      </Editing.Provider>

      <Toast message={toast.message} />

      {exportingData && (
        <PersonDataWindow
          employeeId={employee.id}
          name={employee.user.name ?? employee.employeeCode}
          employeeCode={employee.employeeCode}
          onClose={() => setExportingData(false)}
        />
      )}

      {anonymising && (
        <AnonymiseWindow
          employeeId={employee.id}
          onClose={() => setAnonymising(false)}
          onDone={() => {
            setAnonymising(false);
            router.refresh();
          }}
        />
      )}

      {editingPhoto && (
        <PhotoEditor
          siteId={employee.siteId}
          employeeId={employee.id}
          name={employee.user.name ?? employee.employeeCode}
          currentSrc={photo}
          onClose={() => setEditingPhoto(false)}
          onSaved={(url) => {
            setEditingPhoto(false);
            setPhotoSaved({ url });
            toast.flash("Photo saved");
            // The sidebar shows the signed-in person's own photo from the
            // layout, so a refresh keeps it in step when that is who this is.
            router.refresh();
          }}
          onRemove={
            canRemovePhoto && photo
              ? () => {
                  setEditingPhoto(false);
                  setRemovingPhoto(true);
                }
              : undefined
          }
        />
      )}
      {removingPhoto && (
        <RemovePhotoDialog
          siteId={employee.siteId}
          employeeId={employee.id}
          name={employee.user.name ?? employee.employeeCode}
          photoSrc={photo}
          onClose={() => setRemovingPhoto(false)}
          onRemoved={() => {
            setRemovingPhoto(false);
            setPhotoSaved({ url: null });
            toast.flash("Photo removed. Their next time clock scan takes a new one.");
            router.refresh();
          }}
        />
      )}

      {zoomed && (
        <PhotoViewer
          src={zoomed}
          name={employee.user.name ?? employee.employeeCode}
          detail={`${employee.wmsId ?? employee.employeeCode} · ${employee.department.name} · ${employee.site.name}`}
          onClose={() => setZoomed(null)}
        />
      )}

      {askingDiscard && (
        <ConfirmDialog
          title="Discard your changes?"
          tone="warning"
          confirmLabel="Discard changes"
          cancelLabel="Keep editing"
          onCancel={() => setAskingDiscard(false)}
          onConfirm={discard}
        >
          The changes you made to this employee are not saved. Discarding puts the record back the way it was.
        </ConfirmDialog>
      )}

      {/* ── Temporary password ───────────────────────────────────────────── */}
      {showPasswordModal && (
        <Window
          icon={<KeyRound />}
          title="Set temporary password"
          subtitle={employee.user.name ?? employee.employeeCode}
          size="sm"
          busy={tempStatus === "loading"}
          onClose={() => setShowPasswordModal(false)}
          onSubmit={async (e) => {
            e.preventDefault();
            setTempStatus("loading");
            setTempMessage("");
            const result = await setTemporaryPassword(employee.id, tempPassword);
            setTempStatus(result.success ? "done" : "error");
            setTempMessage(result.message);
            if (result.success) setTempPasswordValue("");
          }}
          foot="They are asked to change it the first time they sign in."
          actions={
            <>
              <Button type="button" hierarchy="secondary" onClick={() => setShowPasswordModal(false)} disabled={tempStatus === "loading"}>
                {tempStatus === "done" ? "Close" : "Cancel"}
              </Button>
              <Button type="submit" pending={tempStatus === "loading"} disabled={tempStatus === "loading"}>
                {tempStatus === "loading" ? "Saving…" : "Set password"}
              </Button>
            </>
          }
        >
          {tempMessage && <Banner tone={tempStatus === "error" ? "error" : "success"} body={tempMessage} />}
          <WindowCard padded>
            {/* Shown as text, not dots: whoever sets this has to read it back
                to the employee, and a masked field they cannot check is how a
                typo becomes a locked-out badge on a Monday morning. */}
            <Input
              label="Temporary password"
              type="text"
              value={tempPassword}
              onChange={(e) => setTempPasswordValue(e.target.value)}
              autoComplete="off"
              minLength={8}
              required
              hint="At least 8 characters, with an uppercase letter, a number and a symbol."
            />
          </WindowCard>
        </Window>
      )}
    </>
  );
}

/** What a Manager sees through what is checked on their card (manager-role.ts). */
export function managerScopeText(sites: number, departments: number): string {
  if (sites === 0 && departments === 0) return "Nothing checked, so this manager sees only the people who report to them.";
  if (departments === 0) return "Everyone at the checked sites, and the people who report to them.";
  if (sites === 0) return "The checked departments at every site, and the people who report to them.";
  return "The checked departments at the checked sites only, and the people who report to them.";
}

/**
 * A Manager's Site Access card: sites and departments. With sites checked,
 * the departments offered are those at them (and any already checked).
 */
function ManagerAccess({
  editing,
  sites,
  departments,
  siteIds,
  departmentIds,
  search,
  onSearch,
  onSites,
  onDepartments,
}: {
  editing: boolean;
  sites: Site[];
  departments: (Department & { sites: { site: Pick<Site, "id" | "name"> }[] })[];
  siteIds: Set<string>;
  departmentIds: Set<string>;
  search: string;
  onSearch: (q: string) => void;
  onSites: (next: Set<string>) => void;
  onDepartments: (next: Set<string>) => void;
}) {
  const summary = managerScopeText(siteIds.size, departmentIds.size);
  if (!editing) {
    const chips = (names: string[]) =>
      names.length === 0 ? "None" : <span className={styles.chips}>{names.map((n) => <span key={n} className={styles.chip}>{n}</span>)}</span>;
    const siteChips = chips(sites.filter((s) => siteIds.has(s.id)).map((s) => s.name));
    const deptChips = chips(departments.filter((d) => departmentIds.has(d.id)).map((d) => d.name).sort());
    return (
      <div className={styles.grid}>
        {/* The value in edit mode too: a Payroll Admin editing the record reads it, and only HR changes it. */}
        <Field label="Sites" read={siteChips}>{siteChips}</Field>
        <Field label="Departments" read={deptChips}>{deptChips}</Field>
        <p className={styles.hint} style={{ margin: 0, gridColumn: "1 / -1" }}>{summary}</p>
      </div>
    );
  }
  const toggle = (set: Set<string>, id: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  };
  const q = search.trim().toLowerCase();
  const offered = departments
    .filter((d) => departmentIds.has(d.id) || siteIds.size === 0 || d.sites.some((s) => siteIds.has(s.site.id)))
    .filter((d) => !q || d.name.toLowerCase().includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className={styles.accessEdit}>
      <p className={styles.hint} style={{ margin: 0, font: "var(--type-body2)" }}>{summary}</p>
      <div className={styles.subLabel}>Sites</div>
      <div className={styles.checks}>
        {sites.map((s) => (
          <div key={s.id} className="flex items-center py-1.5">
            <Checkbox id={`manager-site-${s.id}`} label={s.name} checked={siteIds.has(s.id)} onChange={(on) => onSites(toggle(siteIds, s.id, on))} />
          </div>
        ))}
      </div>
      <div className={styles.subLabel}>
        Departments{departmentIds.size > 0 ? ` (${departmentIds.size} checked)` : ""}
      </div>
      <Input
        aria-label="Find a department"
        placeholder={siteIds.size > 0 ? "Find a department at the checked sites" : "Find a department"}
        value={search}
        onChange={(e) => onSearch(e.target.value)}
        autoComplete="off"
      />
      <div className={styles.checks}>
        {offered.map((d) => (
          <div key={d.id} className="flex items-center py-1.5">
            <Checkbox id={`manager-dept-${d.id}`} label={d.name} checked={departmentIds.has(d.id)} onChange={(on) => onDepartments(toggle(departmentIds, d.id, on))} />
          </div>
        ))}
        {offered.length === 0 && <p className={styles.hint} style={{ margin: 0 }}>No departments match.</p>}
      </div>
    </div>
  );
}
