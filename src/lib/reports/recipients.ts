import { db } from "@/lib/db";

/**
 * Who a scheduled report may be emailed to: an email on the record of someone
 * in the company (work or personal), or any address at one of the company's
 * own email domains, such as a distribution list. Anything else is outside the
 * company, and a schedule was a quiet way for pay and hours data to leave it
 * every day (security audit 2026-11, M8).
 *
 * <p>The company's domains are those of its people's work emails, never a
 * public provider's: Gmail is nobody's company.
 *
 * <p>The one way out: an hours report filtered to a single agency may also go
 * to that agency's report emails (Company Setup, Agencies), so Lyneer gets its
 * own people's week and never another agency's (ticket 85067).
 */
const PUBLIC_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "gmx.com", "mail.com", "zoho.com", "yandex.com",
]);

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

/** The reports an agency may be sent: its people's days and hours, and their pay and charge. */
const AGENCY_SOURCES = new Set(["DAILY_HOURS", "HOURS_AND_PAY"]);

type FilterLike = { field?: unknown; operator?: unknown; value?: unknown };

/**
 * The single agency a report is held to, or null. Every agency filter must
 * name that one agency (filters all apply together); an empty one narrows
 * nothing, and any other shape is not read as one agency. Only hours reports
 * qualify, so an agency is never sent the Employees list. Exported for its test.
 */
export function soleAgencyId(dataSource: string, config: unknown): string | null {
  if (!AGENCY_SOURCES.has(dataSource)) return null;
  const filters = (config as { filters?: unknown } | null)?.filters;
  if (!Array.isArray(filters)) return null;
  const ids = new Set<string>();
  for (const f of filters as FilterLike[]) {
    if (f?.field !== "agencyId") continue;
    const values = f.operator === "eq" ? [f.value] : f.operator === "in" && Array.isArray(f.value) ? f.value : null;
    if (values === null) return null;
    if (values.length === 0) continue;
    if (values.length !== 1 || typeof values[0] !== "string" || !values[0]) return null;
    ids.add(values[0]);
  }
  return ids.size === 1 ? [...ids][0] : null;
}

/** The report's sole agency's emails, while that agency is active. */
async function agencyEmails(tenantId: string, report?: { dataSource: string; config: unknown }): Promise<string[]> {
  const agencyId = report ? soleAgencyId(report.dataSource, report.config) : null;
  if (!agencyId) return [];
  const agency = await db.agency.findFirst({
    where: { id: agencyId, tenantId, OR: [{ inactiveOn: null }, { inactiveOn: { gt: new Date() } }] },
    select: { reportEmails: true },
  });
  return (agency?.reportEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);
}

/**
 * The addresses that may not receive this company's reports; empty when all
 * may. With the report, its sole agency's report emails may receive it too.
 */
export async function recipientsOutsideCompany(
  tenantId: string,
  recipients: string[],
  report?: { dataSource: string; config: unknown },
): Promise<string[]> {
  const wanted = [...new Set(recipients.map((r) => r.trim().toLowerCase()).filter(Boolean))];
  if (!wanted.length) return [];
  const people = await db.$queryRaw<{ email: string | null; workEmail: string | null }[]>`
    SELECT u.email, u."workEmail" FROM users u JOIN employees e ON e."userId" = u.id
    WHERE e."tenantId" = ${tenantId}`;
  const known = new Set<string>(await agencyEmails(tenantId, report));
  const domains = new Set<string>();
  for (const p of people) {
    if (p.email) known.add(p.email.toLowerCase());
    if (p.workEmail) {
      known.add(p.workEmail.toLowerCase());
      const d = domainOf(p.workEmail);
      if (!PUBLIC_DOMAINS.has(d)) domains.add(d);
    }
  }
  return wanted.filter((r) => !known.has(r) && !domains.has(domainOf(r)));
}
