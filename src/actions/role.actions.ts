"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { withRBAC } from "@/lib/rbac/guard";
import { writeAuditLog } from "@/lib/audit/logger";
import { invalidateRoleCache } from "@/lib/rbac/permission-resolver";
import { currentIdentity } from "@/lib/rbac/current";
import { COMPANY_TOP_RANK, rankRole } from "@/lib/rbac/roles";
import {
  createRoleSchema,
  updateRoleSchema,
  type CreateRoleInput,
  type UpdateRoleInput,
} from "@/lib/validators/role.schema";
import { ownCompany } from "@/lib/rbac/company";
import { LEGACY_MAP } from "@/lib/rbac/legacy-map";
import { checkPermission } from "@/lib/rbac/check-permission";
import type { Permission } from "@/lib/rbac/permissions";

/**
 * A role limited to Live Attendance never also gets View As: previewing other
 * roles is a way out of the one page, and the limit exists to leave none.
 */
/**
 * A role that works at its rank is never also limited to Live Attendance:
 * the built-in role it brings opens other pages' screens, which the limit
 * exists to keep shut. Built-in roles carry their own and take neither switch.
 */
function assertRoleSwitches(o: { isSystem?: boolean; worksAtRank?: boolean; ownSiteOnly?: boolean; liveAttendanceOnly?: boolean }) {
  if (o.isSystem && (o.worksAtRank || o.ownSiteOnly)) {
    throw new Error("Built-in roles keep their own access. Copy the role to use these settings.");
  }
  if (o.worksAtRank && o.liveAttendanceOnly) {
    throw new Error("A role limited to Live Attendance can't also work at its rank. Turn one of them off.");
  }
}

/**
 * Everyone on a role takes the built-in role it now brings, so switching
 * Works at its rank, or changing the rank while it is on, reaches people
 * already on it and not only the next one given it. They see it from their
 * next sign in. Off, they stand as Employee again, as before it was on.
 */
async function restampPeople(tenantId: string, roleId: string, built: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await db.employee.updateMany({ where: { tenantId, customRoleId: roleId }, data: { role: built as any } });
}

function viewAsFor(liveAttendanceOnly: boolean | undefined, canViewAs: boolean | undefined) {
  return liveAttendanceOnly ? false : canViewAs;
}

/**
 * Who may set a role's rank, and touch a role at all.
 *
 * <p>Nobody gives a role a rank at or above their own, and nobody touches a
 * role ranked above them; a super admin excepted. A System Admin is the top of
 * their company, so they may keep a role at their own rank (their own role's
 * description and permissions stay theirs to edit). Without this a System
 * Admin raised their own role to 100, which outranked the super admin, and
 * reset the super admin's password (security audit 2026-11, C1).
 */
async function assertRankAllowed(rank: number, existing?: { rank: number }) {
  const me = await currentIdentity();
  if (!me) throw new Error("FORBIDDEN");
  if (rank > COMPANY_TOP_RANK) throw new Error("A role's rank goes from 0 (Employee) to 4 (System Admin).");
  if (me.isSuperAdmin) return;
  const top = me.rank >= COMPANY_TOP_RANK;
  if (existing && existing.rank > me.rank) throw new Error("Only someone more senior can change this role.");
  if (existing && existing.rank === me.rank && !top) throw new Error("Only someone more senior can change a role at your own rank.");
  const unchanged = existing && rank === existing.rank;
  if (!unchanged && (rank > me.rank || (rank === me.rank && !top))) {
    throw new Error("You can only give a role a rank below your own.");
  }
}

const cell = (p: { resource: string; action: string; scope: string }) => `${p.resource}:${p.action}:${p.scope}`;
const PERMISSION_OF = new Map(Object.entries(LEGACY_MAP).map(([key, t]) => [cell(t), key as Permission]));
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Below the top of the company, nobody gives a role a permission their own
 * role lacks. The rank check keeps an HR Admin off their own role and System
 * Admin's, but they could still build a junior role with Company Data export
 * or Pay Rates and put someone on it (11/17, when HR Admins got Roles &
 * Permissions). Permissions the role already had are left alone, so editing
 * one that holds something you lack does not force you to take it away. A
 * cell no server check reads grants nothing and passes.
 */
async function assertCanGrant(
  permissions: { resource: string; action: string; scope: string }[],
  kept: { resource: string; action: string; scope: string }[] = [],
) {
  const me = await currentIdentity();
  if (!me) throw new Error("FORBIDDEN");
  if (me.isSuperAdmin || me.rank >= COMPANY_TOP_RANK) return;
  const had = new Set(kept.map(cell));
  const missing: string[] = [];
  for (const p of permissions) {
    if (had.has(cell(p))) continue;
    const permission = PERMISSION_OF.get(cell(p));
    if (!permission) continue;
    if (!(await checkPermission(permission))) missing.push(`${cap(p.resource)} ${cap(p.action)} (${cap(p.scope)})`);
  }
  if (missing.length > 0) {
    throw new Error(`You can only give a role permissions your own role has. Yours doesn't have: ${missing.join(", ")}.`);
  }
}

// ─── Queries ─────────────────────────────────────────────────────────────────

export const getRoles = withRBAC(
  "ROLE_MANAGE",
  async ({ tenantId }, _input: void) => {
    const t = ownCompany(tenantId);
    return db.customRole.findMany({
      where: { tenantId: t },
      include: {
        _count: { select: { employees: true } },
      },
      orderBy: { rank: "asc" },
    });
  }
);

export const getRoleById = withRBAC(
  "ROLE_MANAGE",
  async ({ tenantId }, input: { id: string }) => {
    const role = await db.customRole.findFirst({
      where: { id: input.id, tenantId: ownCompany(tenantId) },
      include: {
        permissions: true,
        _count: { select: { employees: true } },
      },
    });
    if (!role) throw new Error("This role isn't available. It may have been deleted. Reload the page and try again.");
    return role;
  }
);

// ─── Mutations ───────────────────────────────────────────────────────────────

export const createRole = withRBAC(
  "ROLE_MANAGE",
  async ({ employeeId: actorId, tenantId }, input: CreateRoleInput) => {
    if (!tenantId) throw new Error("Tenant context required");
    const data = createRoleSchema.parse(input);
    await assertRankAllowed(data.rank);
    await assertCanGrant(data.permissions);
    assertRoleSwitches(data);

    const role = await db.customRole.create({
      data: {
        tenantId,
        name: data.name,
        description: data.description,
        rank: data.rank,
        canViewAs: viewAsFor(data.liveAttendanceOnly, data.canViewAs) ?? false,
        liveAttendanceOnly: data.liveAttendanceOnly ?? false,
        worksAtRank: data.worksAtRank ?? false,
        ownSiteOnly: data.ownSiteOnly ?? false,
        permissions: {
          create: data.permissions.map((p) => ({
            resource: p.resource,
            action: p.action,
            scope: p.scope,
          })),
        },
      },
      include: { permissions: true },
    });

    await writeAuditLog({
      tenantId,
      actorId,
      action: "CREATE",
      entityType: "ROLE",
      entityId: role.id,
      changes: { after: { name: role.name, permissions: data.permissions } },
    });

    revalidatePath("/admin/roles");
    return role;
  }
);

export const updateRole = withRBAC(
  "ROLE_MANAGE",
  async ({ employeeId: actorId, tenantId }, input: UpdateRoleInput) => {
    if (!tenantId) throw new Error("Tenant context required");
    const data = updateRoleSchema.parse(input);

    const existing = await db.customRole.findFirst({
      where: { id: data.id, tenantId },
      include: { permissions: true },
    });
    if (!existing) throw new Error("This role isn't available. It may have been deleted. Reload the page and try again.");
    await assertRankAllowed(data.rank ?? existing.rank, existing);
    if (data.permissions) await assertCanGrant(data.permissions, existing.permissions);

    // Block rename of system roles
    if (existing.isSystem && data.name && data.name !== existing.name) {
      throw new Error("Built-in roles keep their names. To use a different name, copy the role and rename the copy.");
    }
    // The built-in roles carry whole departments; limiting one to a single
    // page would lock out every HR admin or supervisor at once.
    if (existing.isSystem && data.liveAttendanceOnly) {
      throw new Error("A built-in role cannot be limited to Live Attendance. Create a custom role for this.");
    }
    const liveAttendanceOnly = data.liveAttendanceOnly ?? existing.liveAttendanceOnly;
    const worksAtRank = data.worksAtRank ?? existing.worksAtRank;
    assertRoleSwitches({ isSystem: existing.isSystem, worksAtRank: data.worksAtRank, ownSiteOnly: data.ownSiteOnly });
    assertRoleSwitches({ worksAtRank, liveAttendanceOnly });

    // Update role fields
    const role = await db.customRole.update({
      where: { id: data.id },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(data.description !== undefined && { description: data.description }),
        ...(data.rank !== undefined && { rank: data.rank }),
        ...(data.canViewAs !== undefined && { canViewAs: viewAsFor(liveAttendanceOnly, data.canViewAs) }),
        ...(data.liveAttendanceOnly !== undefined && { liveAttendanceOnly: data.liveAttendanceOnly }),
        ...(liveAttendanceOnly && { canViewAs: false }),
        ...(data.worksAtRank !== undefined && { worksAtRank: data.worksAtRank }),
        ...(data.ownSiteOnly !== undefined && { ownSiteOnly: data.ownSiteOnly }),
      },
    });

    // The built-in role its people stand as, when that is what changed.
    if (!existing.isSystem && (worksAtRank !== existing.worksAtRank || (worksAtRank && role.rank !== existing.rank))) {
      await restampPeople(tenantId, role.id, worksAtRank ? rankRole(role.rank) : "EMPLOYEE");
    }

    // Replace permissions if provided
    if (data.permissions) {
      await db.rolePermission.deleteMany({ where: { customRoleId: data.id } });
      await db.rolePermission.createMany({
        data: data.permissions.map((p) => ({
          customRoleId: data.id,
          resource: p.resource,
          action: p.action,
          scope: p.scope,
        })),
      });
    }

    invalidateRoleCache(data.id);

    await writeAuditLog({
      tenantId,
      actorId,
      action: "UPDATE",
      entityType: "ROLE",
      entityId: role.id,
      changes: {
        before: { name: existing.name, rank: existing.rank, liveAttendanceOnly: existing.liveAttendanceOnly, worksAtRank: existing.worksAtRank, ownSiteOnly: existing.ownSiteOnly },
        after: { name: role.name, rank: role.rank, liveAttendanceOnly: role.liveAttendanceOnly, worksAtRank: role.worksAtRank, ownSiteOnly: role.ownSiteOnly, permissions: data.permissions },
      },
    });

    revalidatePath("/admin/roles");
    return role;
  }
);

export const deleteRole = withRBAC(
  "ROLE_MANAGE",
  async ({ employeeId: actorId, tenantId }, input: { id: string }) => {
    if (!tenantId) throw new Error("Tenant context required");

    const role = await db.customRole.findFirst({
      where: { id: input.id, tenantId },
      include: { _count: { select: { employees: true } } },
    });
    if (!role) throw new Error("This role isn't available. It may have been deleted. Reload the page and try again.");
    if (role.isSystem) throw new Error("Built-in roles can't be deleted.");
    await assertRankAllowed(role.rank, role);
    if (role._count.employees > 0) {
      throw new Error(
        `The role "${role.name}" cannot be deleted while ${role._count.employees} ${role._count.employees === 1 ? "employee is" : "employees are"} assigned to it.`
      );
    }

    await db.customRole.delete({ where: { id: input.id } });
    invalidateRoleCache(input.id);

    await writeAuditLog({
      tenantId,
      actorId,
      action: "DELETE",
      entityType: "ROLE",
      entityId: input.id,
      changes: { before: { name: role.name } },
    });

    revalidatePath("/admin/roles");
    return { deleted: true };
  }
);

export const duplicateRole = withRBAC(
  "ROLE_MANAGE",
  async ({ employeeId: actorId, tenantId }, input: { id: string; name: string }) => {
    if (!tenantId) throw new Error("Tenant context required");

    const source = await db.customRole.findFirst({
      where: { id: input.id, tenantId },
      include: { permissions: true },
    });
    if (!source) throw new Error("The role to copy isn't available. It may have been deleted. Reload the page and try again.");
    await assertRankAllowed(source.rank);
    await assertCanGrant(source.permissions);

    const role = await db.customRole.create({
      data: {
        tenantId,
        name: input.name,
        description: source.description,
        rank: source.rank,
        canViewAs: source.canViewAs,
        liveAttendanceOnly: source.liveAttendanceOnly,
        // A copy of a built-in role is a custom role, which these were made for;
        // copied from a custom role, they come along as they were.
        worksAtRank: source.isSystem ? false : source.worksAtRank,
        ownSiteOnly: source.isSystem ? false : source.ownSiteOnly,
        permissions: {
          create: source.permissions.map((p) => ({
            resource: p.resource,
            action: p.action,
            scope: p.scope,
          })),
        },
      },
      include: { permissions: true },
    });

    await writeAuditLog({
      tenantId,
      actorId,
      action: "CREATE",
      entityType: "ROLE",
      entityId: role.id,
      changes: { after: { name: role.name, copiedFrom: source.name } },
    });

    revalidatePath("/admin/roles");
    return role;
  }
);
