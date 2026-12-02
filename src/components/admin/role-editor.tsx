"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { createRole, updateRole, deleteRole, duplicateRole } from "@/actions/role.actions";
import { RESOURCES, ACTIONS, SCOPES, type PermissionEntry } from "@/lib/validators/role.schema";
import { LEGACY_MAP } from "@/lib/rbac/legacy-map";
import { Trash2, Copy, Save, CopyCheck, Info, ShieldCheck } from "lucide-react";
import phone from "./roles-phone.module.css";
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  ConfirmDialog,
  Input,
  Select,
  Switch,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "@/components/ui";
import { Window, WindowBlock, WindowCard } from "@/components/ui/window";

/**
 * The role editor, as the portal design's document template lays it out:
 * labelled sections stacked in one column, the permission matrix as a real
 * table, and the destructive action kept apart from the save.
 *
 * <p>The matrix is the whole screen. Every cell it draws exists in the schema,
 * but only the ones in {@link ACTIVE_CELLS} are read by a server check, so the
 * rest are disabled rather than hidden — a permission that is simply absent
 * reads as "we forgot it", and someone grants a role something the server
 * will never honour.
 */

// Only these cells map to an enforced server-side permission check.
// All others are rendered but non-functional — disable them in the UI.
const ACTIVE_CELLS = new Set(
  Object.values(LEGACY_MAP).map((t) => `${t.resource}:${t.action}:${t.scope}`)
);

const RESOURCE_LABELS: Record<string, string> = {
  punch: "Punches",
  timesheet: "Timesheets",
  timecard: "Timecards",
  leave: "Leave",
  accrual: "Accruals",
  payroll: "Payroll",
  pay: "Pay Rates",
  employee: "Employees",
  rules: "Rule Sets",
  site: "Sites",
  document: "Documents",
  report: "Reports",
  audit: "Audit Log",
  role: "Roles",
  presence: "Live Attendance",
  photo: "Time Clock Photos",
  visitor: "Visitors",
  company: "Company Data",
};

const ACTION_LABELS: Record<string, string> = {
  read: "Read",
  write: "Write",
  execute: "Execute",
};

const SCOPE_LABELS: Record<string, string> = {
  own: "Own",
  team: "Team",
  all: "All",
};

type PermInfo = { summary: string; cells: Record<string, string> };

const RESOURCE_INFO: Record<string, PermInfo> = {
  punch: {
    summary: "Controls who can clock in/out and who can view or modify punch records.",
    cells: {
      "write:own":  "Clock in and out for yourself via the Punch Clock.",
      "read:team":  "View your team's current punch status and punch history.",
      "write:team": "Manually add, edit, or delete punch records for your team members.",
      "write:all":  "Manually add, edit, or delete punch records for any employee.",
      "execute:team": "Change your team's timecards on rows of regular hours, where the person's site lets supervisors edit timecards: add, change and remove punches, Add time and meal waivers, each change sent to a manager or HR for approval before it counts. Pay codes, reason codes, leave and meal premiums need Write. Give Timecards Read too, to open the timecards.",
    },
  },
  timesheet: {
    summary: "Controls timesheet submission and the approval workflow.",
    cells: {
      "write:own":    "Submit your own timesheet for approval at the end of a pay period.",
      "execute:team": "Resolve exceptions and authorize overtime for your direct reports.",
      "execute:all":  "Resolve exceptions and authorize overtime for any employee across all teams.",
    },
  },
  timecard: {
    summary: "Controls who can view and edit detailed timecards (punches, segments, pay codes).",
    cells: {
      "read:team":  "View timecards for your direct reports in read-only mode.",
      "read:all":   "View timecards for any employee in read-only mode.",
      "write:team": "Edit timecards, adjust punches, and assign pay codes for your direct reports.",
      "write:all":  "Edit timecards, adjust punches, and assign pay codes for any employee.",
    },
  },
  leave: {
    summary: "Controls leave requests and the approval workflow.",
    cells: {
      "write:own":    "Submit leave requests (PTO, sick, etc.) for yourself.",
      "write:team":   "Submit leave requests on behalf of your direct reports.",
      "write:all":    "Submit leave requests on behalf of any employee.",
      "execute:team": "Approve or reject leave requests submitted by your team.",
      "execute:all":  "Approve or reject leave requests from any employee.",
    },
  },
  accrual: {
    summary: "Controls who can view PTO/sick balances and who can manually adjust them.",
    cells: {
      "read:own":   "View your own leave balances, accrual history, and forecasted hours.",
      "read:team":  "View leave balances for your assigned team members.",
      "read:all":   "View leave balances for any employee across all locations.",
      "write:all":  "Manually adjust accrual balances, carryovers, and assign policy exceptions. Restricted to HR Super Admin.",
    },
  },
  payroll: {
    summary: "Controls pay period management and payroll operations.",
    cells: {
      "write:all": "View pay periods, manage pay codes and payroll settings, and make payroll changes on open timecards. Timecard access is controlled separately under Timecards.",
      "execute:all": "Run payroll: lock and unlock pay periods, unlock and re-lock a single timecard, and export or push to ADP.",
    },
  },
  pay: {
    summary: "Controls who can see what people are paid on timecards. Without it, a timecard shows hours only.",
    cells: {
      "read:all": "See pay rates and pay (regular, overtime, double time and total) on the timecards this role can open. Pay on employee records and in reports comes with Employees Write and Reports Write.",
    },
  },
  employee: {
    summary: "Controls access to employee records.",
    cells: {
      "read:team": "See your own people's details on Team Members (name, badge, site, department, agency, supervisor, shift, hire date), read only. No pay, contact details or changes.",
      "write:all": "Add new employees, edit profiles, change roles, and deactivate or terminate employees.",
      "execute:all": "Download everything CloudTime holds about one employee, for a personal data request. Every download is recorded.",
    },
  },
  rules: {
    summary: "Controls configuration of rule sets, overtime rules, and scheduling.",
    cells: {
      "read:all": "See Rules Setup (rule sets, shifts, holiday rules, leave policies) and Company Setup's job titles, agencies, holidays, leave types, pay categories and pay types, without changing them.",
      "write:all": "Create and edit rule sets, OT rules, shift schedules, and holiday rules.",
    },
  },
  site: {
    summary: "Controls company site and location management.",
    cells: {
      "read:all": "See sites, departments and each site's leave policies in Company Setup, without changing them.",
      "write:all": "Add and edit sites, departments, and company location settings.",
    },
  },
  document: {
    summary: "Controls document upload and access.",
    cells: {
      "write:own": "Upload documents to your own employee profile.",
      "read:own":  "View documents attached to your own profile.",
      "read:all":  "View documents for any employee.",
    },
  },
  report: {
    summary: "Controls report creation and execution.",
    cells: {
      "write:all":   "Create, configure, and save custom reports.",
      "execute:all": "Run reports and schedule automated exports.",
    },
  },
  audit: {
    summary: "Controls access to the system audit trail.",
    cells: {
      "read:all": "View the full audit log showing all changes made across the system.",
    },
  },
  presence: {
    summary: "Controls who can see which employees are in the building right now, who can update their photos, and who is alerted when the gate turns somebody away.",
    cells: {
      "read:all": "See everyone at a site on Live Attendance, with their gate and time clock scans.",
      "write:all": "Update an employee's photo from Live Attendance. The photo it replaces is kept.",
      "execute:all": "Get an alert on Live Attendance when the gate turns away somebody with no shift today, and add them to today's schedule. Only in buildings where an admin has turned gate alerts on in Live Attendance.",
    },
  },
  photo: {
    summary: "Controls who can remove an employee's time clock photo. Updating a photo is Live Attendance Write.",
    cells: {
      "write:all": "Remove an employee's photo from Live Attendance, so their next scan at a time clock takes a new one. A copy of the removed photo is kept.",
    },
  },
  visitor: {
    summary: "Controls who can add visitors on Live Attendance and look after their badges.",
    cells: {
      "write:all": "Add a frequent visitor or a day pass, print the badge, renew it when it runs out, and end a visitor's access. A visitor's badge opens only the building it was made in.",
    },
  },
  company: {
    summary: "Controls exporting all of the company's data at once.",
    cells: {
      "execute:all": "Download everything CloudTime holds for the whole company in one file, to move it to another system. Every download is recorded.",
    },
  },
  role: {
    summary: "Controls role and permission management.",
    cells: {
      "write:all": "Create, edit, and delete custom roles and assign their permissions.",
    },
  },
};

type RoleData = {
  id: string;
  name: string;
  description: string | null;
  rank: number;
  isSystem: boolean;
  canViewAs: boolean;
  liveAttendanceOnly?: boolean;
  worksAtRank?: boolean;
  ownSiteOnly?: boolean;
  permissions: { resource: string; action: string; scope: string }[];
  _count: { employees: number };
};

/** The built-in role a rank brings (rankRole), by the name people see. */
const RANK_ROLE_NAME = ["Employee", "Supervisor", "Payroll Admin", "HR Admin", "HR Admin"];

type AllRole = {
  id: string;
  name: string;
  isSystem: boolean;
};

type BuiltinRoleOption = {
  key: string;
  name: string;
  permissions: { resource: string; action: string; scope: string }[];
};

/** The design's field grid: two per row, one per row once a column drops under 200px. */
const FIELD_GRID =
  "grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,max(200px,48%)),1fr))]";

/** Matrix cells are on a 9-column grid, so they take less side padding than a list table's. */
const MATRIX_CELL = { padding: "0 8px" } as const;
/** The table's column names in sentence case, never the table's capitals. */
const HEAD = { textTransform: "none", letterSpacing: "normal", font: "var(--weight-semibold) 13px/18px var(--font-sans)", color: "var(--text-secondary)" } as const;

function permKey(resource: string, action: string, scope: string) {
  return `${resource}:${action}:${scope}`;
}

function buildPermSet(permissions: PermissionEntry[]): Set<string> {
  const set = new Set<string>();
  for (const p of permissions) {
    set.add(permKey(p.resource, p.action, p.scope));
  }
  return set;
}

function permSetToArray(set: Set<string>): PermissionEntry[] {
  return Array.from(set).map((key) => {
    const [resource, action, scope] = key.split(":");
    return { resource, action, scope } as PermissionEntry;
  });
}

// When checking "all", also check "team" and "own"; when checking "team", also check "own"
const SCOPE_ORDER = ["own", "team", "all"] as const;

function autoCheckHigherScopes(
  set: Set<string>,
  resource: string,
  action: string,
  scope: string,
  checked: boolean
): Set<string> {
  const next = new Set(set);
  const scopeIdx = SCOPE_ORDER.indexOf(scope as (typeof SCOPE_ORDER)[number]);

  if (checked) {
    // Check this and all lower scopes — only if the cell is active
    for (let i = 0; i <= scopeIdx; i++) {
      const k = permKey(resource, action, SCOPE_ORDER[i]);
      if (ACTIVE_CELLS.has(k)) next.add(k);
    }
  } else {
    // Uncheck this and all higher scopes
    for (let i = scopeIdx; i < SCOPE_ORDER.length; i++) {
      next.delete(permKey(resource, action, SCOPE_ORDER[i]));
    }
  }

  return next;
}

export function RoleEditor({
  role,
  builtinRoles = [],
  onClose,
}: {
  role?: RoleData;
  allRoles: AllRole[];
  builtinRoles?: BuiltinRoleOption[];
  onClose: () => void;
}) {
  const router = useRouter();
  const isEditing = !!role;
  const isSystem = role?.isSystem ?? false;

  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [rank, setRank] = useState(role?.rank ?? 0);
  const [canViewAs, setCanViewAs] = useState(role?.canViewAs ?? false);
  const [liveAttendanceOnly, setLiveAttendanceOnly] = useState(role?.liveAttendanceOnly ?? false);
  const [worksAtRank, setWorksAtRank] = useState(role?.worksAtRank ?? false);
  const [ownSiteOnly, setOwnSiteOnly] = useState(role?.ownSiteOnly ?? false);
  const rankRoleName = RANK_ROLE_NAME[Math.min(Math.max(Math.trunc(rank) || 0, 0), 4)];
  const [permSet, setPermSet] = useState<Set<string>>(
    buildPermSet((role?.permissions ?? []) as PermissionEntry[])
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedBuiltinKey, setSelectedBuiltinKey] = useState("");
  const [expandedResource, setExpandedResource] = useState<string | null>(null);

  // The questions this window asks, in the app's own window (a bottom sheet
  // on a phone) rather than the browser's confirm and prompt boxes.
  const [askingReplace, setAskingReplace] = useState(false);
  const [askingDelete, setAskingDelete] = useState(false);
  const [copyName, setCopyName] = useState<string | null>(null);

  function handleMimicBuiltin() {
    const source = builtinRoles.find((r) => r.key === selectedBuiltinKey);
    if (!source) return;
    if (permSet.size > 0) return setAskingReplace(true);
    setPermSet(buildPermSet(source.permissions as PermissionEntry[]));
  }

  function replaceFromBuiltin() {
    const source = builtinRoles.find((r) => r.key === selectedBuiltinKey);
    if (source) setPermSet(buildPermSet(source.permissions as PermissionEntry[]));
    setAskingReplace(false);
  }

  function handleToggle(resource: string, action: string, scope: string) {
    const key = permKey(resource, action, scope);
    if (!ACTIVE_CELLS.has(key)) return;
    const checked = !permSet.has(key);
    setPermSet(autoCheckHigherScopes(permSet, resource, action, scope, checked));
  }

  async function handleSave() {
    setSaving(true);
    setError(null);

    const permissions = permSetToArray(permSet);

    try {
      if (isEditing) {
        const res = await updateRole({
          id: role!.id,
          name: isSystem ? undefined : name,
          description: description || null,
          rank,
          canViewAs: liveAttendanceOnly ? false : canViewAs,
          liveAttendanceOnly: isSystem ? undefined : liveAttendanceOnly,
          worksAtRank: isSystem ? undefined : worksAtRank && !liveAttendanceOnly,
          ownSiteOnly: isSystem ? undefined : ownSiteOnly,
          permissions,
        });
        if (!res.success) {
          setError(res.error);
          setSaving(false);
          return;
        }
      } else {
        const res = await createRole({
          name,
          description,
          rank,
          canViewAs: liveAttendanceOnly ? false : canViewAs,
          liveAttendanceOnly,
          worksAtRank: worksAtRank && !liveAttendanceOnly,
          ownSiteOnly,
          permissions,
        });
        if (!res.success) {
          setError(res.error);
          setSaving(false);
          return;
        }
      }
      router.refresh();
      onClose();
    } catch {
      setError("An unexpected error occurred");
    }
    setSaving(false);
  }

  async function handleDelete() {
    if (!role) return;
    setAskingDelete(false);

    const res = await deleteRole({ id: role.id });
    if (!res.success) {
      setError(res.error);
      return;
    }
    router.refresh();
    onClose();
  }

  async function handleDuplicate() {
    if (!role) return;
    const newName = copyName?.trim();
    if (!newName) return;
    setCopyName(null);

    const res = await duplicateRole({ id: role.id, name: newName });
    if (!res.success) {
      setError(res.error);
      return;
    }
    router.refresh();
    onClose();
  }

  return (
    <Window
      icon={<ShieldCheck />}
      title={isEditing ? role.name : "New role"}
      subtitle={
        isEditing
          ? isSystem
            ? "A built-in role. Its name is fixed, its permissions can change."
            : "What people with this role can see and do."
          : "Name it, then pick what people with this role can see and do."
      }
      width={920}
      busy={saving}
      onClose={onClose}
      foot={
        isEditing ? (
          <span className="flex flex-wrap gap-2">
            {!isSystem && (
              <Button hierarchy="secondary" size="sm" tone="error" onClick={() => setAskingDelete(true)} leadingIcon={<Trash2 className="h-4 w-4" />}>
                Delete
              </Button>
            )}
            <Button hierarchy="secondary" size="sm" onClick={() => setCopyName(`${role.name} (Copy)`)} leadingIcon={<Copy className="h-4 w-4" />}>
              Duplicate
            </Button>
          </span>
        ) : null
      }
      actions={
        <>
          <Button hierarchy="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button pending={saving} onClick={handleSave} disabled={saving || !name.trim()} leadingIcon={<Save className="h-4 w-4" />}>
            {saving ? "Saving…" : isEditing ? "Save changes" : "Create role"}
          </Button>
        </>
      }
    >
      {error && <Banner tone="error" body={error} />}
      <WindowCard>
        <WindowBlock label="Details">
          <div className={FIELD_GRID}>
            <Input
              label="Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={isSystem}
              hint={isSystem ? "Built-in roles cannot be renamed." : undefined}
              placeholder="For example: Shift lead"
            />
            <Input
              label="Rank"
              type="number"
              value={rank}
              onChange={(e) => setRank(Number(e.target.value))}
              min={0}
              max={4}
              hint="From 0 (Employee) to 4 (System Admin). Higher means more senior."
            />
          </div>

          <Input
            label="Description"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What this role is for"
          />
        </WindowBlock>

        <WindowBlock label="Access">

          <div
            className={`${phone.switchRow} flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3`}
            style={{ border: "1px solid var(--stroke-secondary)" }}
          >
            <div className="flex min-w-[240px] flex-1 flex-col gap-0.5">
              <span className="wms-label">Allow View as</span>
              <span style={{ font: "var(--type-body2)", color: "var(--text-tertiary)", textWrap: "pretty" }}>
                People with this role can look at CloudTime as a lower ranked role sees it.
              </span>
            </div>
            <Switch checked={canViewAs && !liveAttendanceOnly} onChange={setCanViewAs} disabled={liveAttendanceOnly} />
          </div>

          {!isSystem && (
            <div
              className={`${phone.switchRow} flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3`}
              style={{
                border: `1px solid ${liveAttendanceOnly ? "var(--stroke-warning)" : "var(--stroke-secondary)"}`,
                background: liveAttendanceOnly ? "var(--surface-warning)" : undefined,
              }}
            >
              <div className="flex min-w-[240px] flex-1 flex-col gap-0.5">
                <span className="wms-label">Limit to Live Attendance</span>
                <span style={{ font: "var(--type-body2)", color: "var(--text-tertiary)", textWrap: "pretty" }}>
                  {liveAttendanceOnly
                    ? "People with this role can only open Live Attendance. Every other page, their own timesheet and punch clock included, is blocked. They can still print and export from Live Attendance. Of the permissions below, only Live Attendance Write (photos), Live Attendance Execute (gate alerts) and Time Clock Photos Write (remove) still apply."
                    : "For a shared screen or a team that only watches the building. People with this role can open Live Attendance and nothing else."}
                </span>
              </div>
              <Switch checked={liveAttendanceOnly} onChange={setLiveAttendanceOnly} />
            </div>
          )}

          {!isSystem && (
            <div
              className={`${phone.switchRow} flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3`}
              style={{ border: "1px solid var(--stroke-secondary)" }}
            >
              <div className="flex min-w-[240px] flex-1 flex-col gap-0.5">
                <span className="wms-label">Built-in role access</span>
                <span style={{ font: "var(--type-body2)", color: "var(--text-tertiary)", textWrap: "pretty" }}>
                  {liveAttendanceOnly
                    ? "Not available while the role is limited to Live Attendance."
                    : rank < 1
                      ? "Rank 0 is Employee, so this adds nothing until the rank is raised."
                      : worksAtRank
                        ? `People with this role also get what a ${rankRoleName} gets across CloudTime, such as team screens and web punch.`
                        : `Off, people with this role count as an Employee outside the permissions below. On, they also get what a ${rankRoleName} gets.`}
                </span>
              </div>
              <Switch checked={worksAtRank && !liveAttendanceOnly} onChange={setWorksAtRank} disabled={liveAttendanceOnly} />
            </div>
          )}

          {!isSystem && (
            <div
              className={`${phone.switchRow} flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3`}
              style={{ border: "1px solid var(--stroke-secondary)" }}
            >
              <div className="flex min-w-[240px] flex-1 flex-col gap-0.5">
                <span className="wms-label">Own site only</span>
                <span style={{ font: "var(--type-body2)", color: "var(--text-tertiary)", textWrap: "pretty" }}>
                  {ownSiteOnly
                    ? "People with this role reach only the site on their own employee record, unless Site access on their record names other sites."
                    : "Off, people with this role and no sites ticked on their record reach every site."}
                </span>
              </div>
              <Switch checked={ownSiteOnly} onChange={setOwnSiteOnly} />
            </div>
          )}

          {builtinRoles.length > 0 && (
            <div
              className="flex flex-col gap-2 rounded-lg px-4 py-3"
              style={{
                border: "1px solid var(--stroke-secondary)",
                background: "var(--surface-secondary)",
              }}
            >
              <span className="wms-label">Start from a built-in role</span>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={selectedBuiltinKey}
                  onChange={(e) => setSelectedBuiltinKey(e.target.value)}
                  style={{ flex: "1 1 220px" }}
                >
                  <option value="">Select a built-in role</option>
                  {builtinRoles.map((r) => (
                    <option key={r.key} value={r.key}>{r.name}</option>
                  ))}
                </Select>
                <Button
                  hierarchy="secondary"
                  onClick={handleMimicBuiltin}
                  disabled={!selectedBuiltinKey}
                  leadingIcon={<CopyCheck className="h-4 w-4" />}
                >
                  Load permissions
                </Button>
              </div>
              <span style={{ font: "var(--type-caption1)", color: "var(--text-tertiary)" }}>
                Every box ticked below is replaced with that role&apos;s permissions.
              </span>
            </div>
          )}

        </WindowBlock>
      </WindowCard>

      <WindowCard>
        <WindowBlock label="Permissions" note="Own is the person's own records, Team is the people they supervise, All is everyone. Greyed boxes are not enforced yet.">
          <div className="flex flex-col gap-2">
            {/* On a phone, one card per resource: its name, then Read, Write
                and Execute, each with Own, Team and All. The grid below needs
                about 500px, and swiping it to reach Write took the names off
                screen. Both tick through handleToggle, so the same cells can
                be ticked and the same higher scopes follow. */}
            <div className="ta-phone-only">
              <div className={phone.perms}>
                {RESOURCES.map((resource) => {
                  const info = RESOURCE_INFO[resource];
                  const isExpanded = expandedResource === resource;
                  return (
                    <section key={resource} className={phone.resource} aria-label={RESOURCE_LABELS[resource]}>
                      <div className={phone.resourceHead}>
                        <span>{RESOURCE_LABELS[resource]}</span>
                        {info && (
                          <Button
                            hierarchy="tertiary"
                            size="sm"
                            iconOnly
                            aria-expanded={isExpanded}
                            aria-label={`About ${RESOURCE_LABELS[resource]}`}
                            onClick={() => setExpandedResource(isExpanded ? null : resource)}
                          >
                            <Info className="h-4 w-4" style={{ color: "var(--icon-tertiary)" }} />
                          </Button>
                        )}
                      </div>
                      {isExpanded && info && <p className={phone.resourceInfo}>{info.summary}</p>}
                      {ACTIONS.map((action) => (
                        <div key={action} className={phone.actionRow}>
                          <span className={phone.actionName}>{ACTION_LABELS[action]}</span>
                          {SCOPES.map((scope) => {
                            const key = permKey(resource, action, scope);
                            const isActive = ACTIVE_CELLS.has(key);
                            return (
                              <span key={scope} className={phone.scope} data-off={isActive ? undefined : "true"}>
                                <Checkbox
                                  checked={permSet.has(key)}
                                  disabled={!isActive}
                                  onChange={() => handleToggle(resource, action, scope)}
                                  label={SCOPE_LABELS[scope]}
                                />
                              </span>
                            );
                          })}
                        </div>
                      ))}
                    </section>
                  );
                })}
              </div>
            </div>
            <div className="ta-desktop-only">
            <div
              className="rounded-lg"
              style={{ border: "1px solid var(--stroke-secondary)", overflow: "hidden" }}
            >
              <Table>
                <THead>
                  <TR>
                    <TH style={HEAD}>Resource</TH>
                    {ACTIONS.map((action) => (
                      <TH
                        key={action}
                        colSpan={SCOPES.length}
                        align="center"
                        style={{ ...MATRIX_CELL, ...HEAD, borderLeft: "1px solid var(--stroke-secondary)" }}
                      >
                        {ACTION_LABELS[action]}
                      </TH>
                    ))}
                  </TR>
                  <TR>
                    {/* The scope row repeats under every action, so it carries no
                        uppercase weight of its own — it labels the column below,
                        not a second header. */}
                    <TH />
                    {ACTIONS.map((action) =>
                      SCOPES.map((scope) => (
                        <TH
                          key={`${action}-${scope}`}
                          align="center"
                          style={{
                            ...MATRIX_CELL,
                            textTransform: "none",
                            letterSpacing: "normal",
                            font: "var(--type-body2)",
                            color: "var(--text-tertiary)",
                            borderLeft:
                              scope === "own" ? "1px solid var(--stroke-secondary)" : undefined,
                          }}
                        >
                          {SCOPE_LABELS[scope]}
                        </TH>
                      ))
                    )}
                  </TR>
                </THead>
                <TBody>
                  {RESOURCES.map((resource) => {
                    const info = RESOURCE_INFO[resource];
                    const isExpanded = expandedResource === resource;
                    const totalCols = 1 + ACTIONS.length * SCOPES.length;
                    return (
                      <React.Fragment key={resource}>
                        <TR>
                          <TD style={{ fontWeight: "var(--weight-medium)" }}>
                            <span className="flex items-center gap-1.5">
                              {RESOURCE_LABELS[resource]}
                              {info && (
                                <Button
                                  hierarchy="tertiary"
                                  size="sm"
                                  iconOnly
                                  aria-expanded={isExpanded}
                                  onClick={() => setExpandedResource(isExpanded ? null : resource)}
                                  title="About this permission"
                                >
                                  <Info
                                    className="h-3.5 w-3.5"
                                    style={{ color: "var(--icon-tertiary)" }}
                                  />
                                </Button>
                              )}
                            </span>
                          </TD>
                          {ACTIONS.map((action) =>
                            SCOPES.map((scope) => {
                              const key = permKey(resource, action, scope);
                              const checked = permSet.has(key);
                              const isActive = ACTIVE_CELLS.has(key);
                              return (
                                <TD
                                  key={`${resource}-${action}-${scope}`}
                                  align="center"
                                  style={{
                                    ...MATRIX_CELL,
                                    borderLeft:
                                      scope === "own"
                                        ? "1px solid var(--stroke-secondary)"
                                        : undefined,
                                    background: isActive ? undefined : "var(--surface-secondary)",
                                  }}
                                >
                                  <span
                                    className="inline-flex"
                                    title={
                                      isActive
                                        ? undefined
                                        : "Not enforced yet. Nothing in the system checks this permission."
                                    }
                                  >
                                    <Checkbox
                                      checked={checked}
                                      disabled={!isActive}
                                      onChange={() => handleToggle(resource, action, scope)}
                                    />
                                  </span>
                                </TD>
                              );
                            })
                          )}
                        </TR>
                        {isExpanded && info && (
                          <TR>
                            <TD
                              colSpan={totalCols}
                              style={{
                                height: "auto",
                                padding: "10px 14px 12px",
                                background: "var(--surface-info)",
                              }}
                            >
                              <p
                                className="mb-2"
                                style={{ margin: 0, font: "var(--type-body2)", color: "var(--text-secondary)" }}
                              >
                                {info.summary}
                              </p>
                              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                                {Object.entries(info.cells).map(([cellKey, desc]) => {
                                  const [action, scope] = cellKey.split(":");
                                  return (
                                    <li key={cellKey} className="flex items-start gap-2">
                                      <Badge tone="neutral" size="sm">
                                        {ACTION_LABELS[action]} / {SCOPE_LABELS[scope]}
                                      </Badge>
                                      <span
                                        style={{
                                          font: "var(--type-body2)",
                                          color: "var(--text-secondary)",
                                          textWrap: "pretty",
                                        }}
                                      >
                                        {desc}
                                      </span>
                                    </li>
                                  );
                                })}
                              </ul>
                            </TD>
                          </TR>
                        )}
                      </React.Fragment>
                    );
                  })}
                </TBody>
              </Table>
            </div>
            </div>
          </div>
        </WindowBlock>
      </WindowCard>

      {askingReplace && (
        <ConfirmDialog
          title="Replace the permissions?"
          tone="warning"
          confirmLabel="Replace permissions"
          onConfirm={replaceFromBuiltin}
          onCancel={() => setAskingReplace(false)}
        >
          Every permission ticked now is replaced with those of{" "}
          {builtinRoles.find((r) => r.key === selectedBuiltinKey)?.name ?? "that role"}.
        </ConfirmDialog>
      )}
      {askingDelete && role && (
        <ConfirmDialog
          title="Delete this role?"
          subtitle={role.name}
          confirmLabel="Delete role"
          hint="This cannot be undone."
          onConfirm={() => void handleDelete()}
          onCancel={() => setAskingDelete(false)}
        >
          Its permissions and settings are deleted with it. A role can only be deleted once nobody has it.
        </ConfirmDialog>
      )}
      {copyName !== null && role && (
        <ConfirmDialog
          title="Duplicate this role"
          subtitle={role.name}
          tone="info"
          confirmLabel="Duplicate role"
          confirmDisabled={!copyName.trim()}
          onConfirm={() => void handleDuplicate()}
          onCancel={() => setCopyName(null)}
        >
          <p>The copy starts with the same permissions and settings.</p>
          <Input label="Name for the copy" value={copyName} onChange={(e) => setCopyName(e.target.value)} />
        </ConfirmDialog>
      )}
    </Window>
  );
}
