import { db } from "@/lib/db";
import { siteLimit } from "@/lib/rbac/site-limit";

/**
 * A report shows the sites its creator may see, whoever runs it.
 *
 * <p>A Payroll Admin held to some sites makes reports of those sites only,
 * whatever filters they pick, and a copy they duplicate is theirs and held
 * the same way. A report by someone with no site limit (HR, a System Admin)
 * shows what they set, to anyone they share it with: that is their call.
 * Read at every run, so a change to someone's site access reaches their
 * saved and emailed reports at once. Applied with the rest of a person's
 * reach in reach.ts; read here for the sites a report builder offers.
 */
export async function creatorSites(ownerUserId: string): Promise<string[] | null> {
  const owner = await db.employee.findUnique({ where: { userId: ownerUserId }, select: { id: true, role: true } });
  if (!owner) return null;
  return siteLimit({ employeeId: owner.id, role: owner.role });
}
