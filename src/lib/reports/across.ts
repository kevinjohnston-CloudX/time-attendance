import { addsUp } from "./grouping";
import { compareText } from "./query-builder";
import { dateFormat } from "@/lib/utils/date-format";

/**
 * A report with one field spread across the columns: a column for each day
 * of the week, each date of a month, or each pay code, each holding one
 * measure (paid hours) added up, as NovaTime's Daily Hours, Monthly Payroll
 * and Summary By PayCode reports lay them out.
 *
 * <p>The rows are combined by the other text columns shown (Employee, Week),
 * with the person's badge always part of it, so two people with one name
 * stay two rows. Other hours columns shown are added up beside the spread
 * ones; any other number keeps its first value.
 */

export interface AcrossSpec {
  /** The field whose values become columns. */
  field: string;
  /** The number added up under each of them. */
  value: string;
}

interface Column {
  id: string;
  label: string;
  type: string;
  exportLabel?: string;
  total?: boolean;
  groupOrder?: string;
  varies?: boolean;
  /** One of the spread columns: blank where nothing fell on it, counted in a Headcount line. */
  spread?: boolean;
}

// "Sun, Nov 22": on a grid of days the weekday is half of what it says.
const SHORT_DAY = (day: string) =>
  dateFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));

/** The column counting a line's days worked, on a grid of days. */
export const DAYS_WORKED = "daysWorked";

/** On a line of a grid, the spread columns the person was present in, for Days worked and the Headcount line. */
export const PRESENT = "presentIn";

export function spreadAcross(
  result: { columns: Column[]; rows: Record<string, unknown>[] },
  defColumns: Column[],
  spec: AcrossSpec
): { columns: Column[]; rows: Record<string, unknown>[]; leftOut: string[] } | null {
  const across = defColumns.find((c) => c.id === spec.field);
  const value = defColumns.find((c) => c.id === spec.value && c.type === "number");
  if (!across || !value) return null;

  // A clock time or a note differs every day, so as part of the key it would
  // give each day its own line: 3,641 one-day lines where 832 weeks were
  // asked for (ticket 72637). Those columns are left out, and said so.
  const varies = new Set(defColumns.filter((c) => c.varies).map((c) => c.id));
  const shown = result.columns.filter((c) => c.id === across.id || !varies.has(c.id));
  const leftOut = result.columns.filter((c) => c.id !== across.id && varies.has(c.id)).map((c) => c.label);
  const keys = shown.filter((c) => c.type !== "number" && c.id !== across.id);
  const others = shown.filter((c) => c.type === "number" && c.id !== value.id);
  const blank = `No ${across.label.toLowerCase()}`;
  const valueOf = (row: Record<string, unknown>) => {
    const v = row[across.id];
    return v === null || v === undefined || String(v).trim() === "" ? blank : String(v).trim();
  };

  // The columns: every value that has something under it, in its own order.
  const seen = new Map<string, string>();
  for (const row of result.rows) {
    if (typeof row[value.id] !== "number") continue;
    const v = valueOf(row);
    if (!seen.has(v)) seen.set(v, across.groupOrder ? String(row[across.groupOrder] ?? "") : v);
  }
  // Dates run unbroken from the first to the last, so a month reads as a
  // calendar with a column for a day nobody worked.
  if (across.type === "date") {
    const days = [...seen.keys()].filter((v) => /^\d{4}-\d{2}-\d{2}$/.test(v)).sort();
    for (let at = Date.parse(`${days[0]}T12:00:00Z`), end = Date.parse(`${days.at(-1)}T12:00:00Z`); days.length && at <= end; at += 86_400_000) {
      const day = new Date(at).toISOString().slice(0, 10);
      if (!seen.has(day)) seen.set(day, day);
    }
  }
  // A week has seven days whether or not anyone worked them all.
  if (across.id === "weekday" && across.groupOrder) {
    const sample = result.rows.find((r) => typeof r[across.groupOrder!] === "number" && typeof r.weekday === "string");
    const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    if (sample) {
      const offset = (names.indexOf(String(sample.weekday)) - Number(sample[across.groupOrder]) + 7) % 7;
      names.forEach((n, i) => {
        if (!seen.has(n)) seen.set(n, String((i - offset + 7) % 7));
      });
    }
  }
  const values = [...seen.keys()].sort((a, b) => {
    if (a === blank || b === blank) return a === blank ? 1 : -1;
    return compareText(seen.get(a) ?? a, seen.get(b) ?? b);
  });
  const columnOf = new Map(values.map((v, i) => [v, `a${i}_${value.id}`]));
  const totalId = `total_${value.id}`;

  // The rows, in the order each first appears.
  const out = new Map<string, Record<string, unknown>>();
  for (const row of result.rows) {
    const amount = row[value.id];
    if (typeof amount !== "number") continue;
    const key = JSON.stringify([...keys.map((c) => row[c.id] ?? null), row.employeeCode ?? null]);
    let line = out.get(key);
    if (!line) {
      // A day nobody's line fell on stays empty, so the grid shows who was
      // there; zero is a line with no hours (a scheduled day not worked).
      line = { ...row, [totalId]: 0 };
      for (const id of columnOf.values()) line[id] = null;
      for (const c of others) if (addsUp(c)) line[c.id] = 0;
      out.set(key, line);
    }
    const id = columnOf.get(valueOf(row))!;
    line[id] = ((line[id] as number | null) ?? 0) + amount;
    // A day counts as worked when the person was present (a clock in, a
    // missing punch included), or, on a report with no attendance, had hours.
    if (row.attendance === "Present" || (row.attendance === undefined && amount > 0)) {
      const days = (line[PRESENT] as string[] | undefined) ?? [];
      if (!days.includes(id)) line[PRESENT] = [...days, id];
    }
    line[totalId] = (line[totalId] as number) + amount;
    for (const c of others) {
      if (addsUp(c) && typeof row[c.id] === "number") line[c.id] = (line[c.id] as number) + (row[c.id] as number);
    }
  }

  // Spread over days, each line also counts the days with hours on them.
  const days = (across.type === "date" || across.id === "weekday") && value.id.endsWith("Minutes");
  const rows = [...out.values()];
  if (days) for (const line of rows) line[DAYS_WORKED] = ((line[PRESENT] as string[] | undefined) ?? []).length;

  const label = (v: string) => (across.type === "date" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? SHORT_DAY(v) : v);
  return {
    columns: [
      ...keys,
      ...values.map((v) => ({ id: columnOf.get(v)!, label: label(v), type: "number", total: value.total, spread: true })),
      ...(days ? [{ id: DAYS_WORKED, label: "Days worked", type: "number", total: true }] : []),
      // "Total hours worked", or the label alone when it is already a total.
      { id: totalId, label: /^total\b/i.test(value.label) ? value.label : `Total ${value.label.toLowerCase()}`, type: "number", total: value.total },
      ...others,
    ],
    rows,
    leftOut,
  };
}
