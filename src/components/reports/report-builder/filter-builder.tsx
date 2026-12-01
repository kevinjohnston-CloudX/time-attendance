"use client";

import { useCallback, useRef, useState } from "react";
import { ChevronDown, ListFilter, Plus, X } from "lucide-react";
import { Button, Input, Select } from "@/components/ui";
import { MenuHead, MenuItem, MenuPopover } from "@/components/ui/menu";
import { MultiSelectWindow } from "@/components/payroll/multi-select-filter";
import type { FilterDef } from "@/lib/validators/report.schema";

interface FilterFieldDef {
  id: string;
  label: string;
  type: string;
  operators: string[];
  options?: { value: string; label: string }[];
}

interface FilterOption {
  sites: { id: string; name: string }[];
  departments: { id: string; name: string }[];
  leaveTypes?: { id: string; name: string }[];
  payCodes?: { code: number; label: string }[];
  /** Dropdown values for other filters, by filter id (the Employees report). */
  lookups?: Record<string, { value: string; label: string }[]>;
}

/** Each condition as a sentence reads it: "Department is any of Packing, Picking". */
const OPERATOR_LABELS: Record<string, string> = {
  eq: "is",
  neq: "is not",
  in: "is any of",
  notIn: "is none of",
  gt: "is more than",
  gte: "is at least",
  lt: "is less than",
  lte: "is at most",
  between: "is between",
  contains: "contains",
  inRange: "is in the report dates",
};

/** The unit a number filter is typed in, shown after the box. */
const UNITS: Record<string, string> = { hoursWorked: "hours", rolling7Hours: "hours", lateBy: "minutes" };

/**
 * The conditions that narrow a report, each one a small card named by what
 * it filters: "Department", then "is any of" and the departments picked.
 *
 * <p>A field with a list of values (sites, departments, attendance) is
 * picked in the shared list window, as many as needed, so "these nine
 * departments" is one filter rather than nine reports. An older saved
 * filter with one value ("is" Packing) opens as "is any of" Packing, which
 * is the same condition.
 *
 * <p>Every condition has to be true together (the query has no OR), so they
 * read as a plain list. A new one starts from the field: Add a filter lists
 * what the report can be filtered by.
 */
export function FilterBuilder({
  filterFields,
  filters,
  onChange,
  filterOptions,
}: {
  filterFields: FilterFieldDef[];
  filters: FilterDef[];
  onChange: (filters: FilterDef[]) => void;
  filterOptions?: FilterOption;
}) {
  const [adding, setAdding] = useState(false);
  const [picking, setPicking] = useState<number | null>(null);
  const addRef = useRef<HTMLSpanElement>(null);
  const closeAdd = useCallback(() => setAdding(false), []);

  function valueOptions(fieldId: string): { value: string; label: string }[] | null {
    const fieldDef = filterFields.find((f) => f.id === fieldId);
    if (fieldDef?.options) return fieldDef.options;
    if (filterOptions?.lookups?.[fieldId]) return filterOptions.lookups[fieldId];
    if (fieldId === "siteId" && filterOptions?.sites) return filterOptions.sites.map((s) => ({ value: s.id, label: s.name }));
    if (fieldId === "departmentId" && filterOptions?.departments) {
      return filterOptions.departments.map((d) => ({ value: d.id, label: d.name }));
    }
    if (fieldId === "leaveTypeId" && filterOptions?.leaveTypes) return filterOptions.leaveTypes.map((t) => ({ value: t.id, label: t.name }));
    if (fieldId === "payCodeLabel" && filterOptions?.payCodes) {
      return filterOptions.payCodes.map((p) => ({ value: p.label, label: `${p.label} (${p.code})` }));
    }
    return null;
  }

  /** The conditions a field offers: a list is picked from, any of or none of; the rest as the field says. */
  function operatorsOf(field: FilterFieldDef | undefined, current: string): string[] {
    if (!field) return [current];
    if (valueOptions(field.id)) return ["in", "notIn"];
    return field.operators.includes(current) ? field.operators : [...field.operators, current];
  }

  /** "is" with one value on a list field is "is any of" with that value. */
  function asList(f: FilterDef): FilterDef {
    if (!valueOptions(f.field)) return f;
    const many = (v: unknown) => (Array.isArray(v) ? v.map(String) : v === undefined || v === null || v === "" ? [] : [String(v)]);
    if (f.operator === "eq" || f.operator === "in") return { ...f, operator: "in", value: many(f.value) };
    if (f.operator === "neq" || f.operator === "notIn") return { ...f, operator: "notIn", value: many(f.value) };
    return f;
  }

  function add(field: FilterFieldDef) {
    setAdding(false);
    const list = !!valueOptions(field.id);
    const operator = list ? "in" : field.operators.includes("contains") ? "contains" : field.operators[0] ?? "eq";
    const next = [...filters, { field: field.id, operator: operator as FilterDef["operator"], value: list ? [] : "" }];
    onChange(next);
    // A list opens straight away: picking the field was the first half of the choice.
    if (list) setPicking(next.length - 1);
  }

  function update(index: number, updates: Partial<FilterDef>) {
    onChange(filters.map((f, i) => (i === index ? { ...asList(f), ...updates } : f)));
  }

  const remove = (index: number) => onChange(filters.filter((_, i) => i !== index));

  const picked = picking === null ? null : filters[picking];
  const pickedField = picked ? filterFields.find((f) => f.id === picked.field) : undefined;
  const pickedOptions = picked ? valueOptions(picked.field) ?? [] : [];

  return (
    <div className="flex flex-col gap-2">
      {filters.length === 0 && (
        <p style={{ margin: 0, font: "var(--type-body2)", color: "var(--text-tertiary)" }}>Everyone in these dates is included.</p>
      )}

      {filters.map((raw, index) => {
        const filter = asList(raw);
        const field = filterFields.find((f) => f.id === filter.field);
        const options = valueOptions(filter.field);
        const datesOfReport = filter.operator === "inRange";
        const unit = UNITS[filter.field];
        const chosen = options ? (filter.value as string[]) : [];
        const empty = datesOfReport
          ? false
          : options
            ? chosen.length === 0
            : String(filter.value ?? "").trim() === "" || (filter.operator === "between" && String(filter.value2 ?? "").trim() === "");
        const numberBox = (value: unknown, onValue: (v: string) => void, label: string) => (
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="min-w-0 flex-1">
              <Input
                type={field?.type === "number" ? "number" : field?.type === "date" ? "date" : "text"}
                inputMode={field?.type === "number" ? "decimal" : undefined}
                value={String(value ?? "")}
                onChange={(e) => onValue(e.target.value)}
                placeholder={field?.type === "number" ? "0" : "Type a value"}
                aria-label={label}
              />
            </span>
            {unit && <span style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>{unit}</span>}
          </span>
        );

        return (
          // A sentence down the card: "Department is any of", then what is picked.
          <div
            key={index}
            className="flex flex-col gap-2 rounded-lg px-3 pb-3 pt-2.5"
            style={{ border: "1px solid var(--stroke-secondary)", background: "var(--surface-secondary)" }}
          >
            <div className="flex min-h-8 items-center gap-2">
              <span
                className="min-w-0 flex-1 truncate"
                style={{ font: "var(--weight-semibold) 13px/18px var(--font-sans)", color: "var(--text-primary)" }}
                title={field?.label}
              >
                {field?.label ?? filter.field}
              </span>
              <Select
                value={filter.operator}
                onChange={(e) => {
                  const operator = e.target.value as FilterDef["operator"];
                  update(index, operator === "between" || filter.operator === "between" ? { operator, value2: undefined } : { operator });
                }}
                aria-label={`${field?.label ?? "Filter"} condition`}
                style={{ flex: "none", maxWidth: 150 }}
              >
                {operatorsOf(field, filter.operator).map((op) => (
                  <option key={op} value={op}>
                    {OPERATOR_LABELS[op] ?? op}
                  </option>
                ))}
              </Select>
              <button
                type="button"
                className="ta-icon-btn flex h-7 w-7 flex-none items-center justify-center rounded-md"
                style={{ border: 0, background: "transparent", color: "var(--icon-tertiary)", cursor: "pointer" }}
                title="Remove this filter"
                aria-label={`Remove the ${field?.label ?? ""} filter`}
                onClick={() => remove(index)}
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {datesOfReport ? null : options ? (
              <button
                type="button"
                onClick={() => setPicking(index)}
                title={chosen.length > 2 ? namesOf(chosen, options).join(", ") : undefined}
                className="ta-field flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2.5 text-left"
                style={{
                  border: "1px solid var(--stroke-default)",
                  background: "var(--surface-card)",
                  color: chosen.length ? "var(--text-primary)" : "var(--text-tertiary)",
                  font: "var(--type-body1)",
                  cursor: "pointer",
                }}
              >
                <span className="truncate">{chosen.length ? summaryOf(chosen, options) : `Pick ${pluralOf(field?.label ?? "values")}`}</span>
                <ListFilter className="h-4 w-4 flex-none" style={{ color: "var(--icon-tertiary)" }} aria-hidden="true" />
              </button>
            ) : filter.operator === "between" ? (
              <div className="flex items-center gap-2">
                {numberBox(filter.value, (v) => update(index, { value: v }), `${field?.label ?? "Filter"} from`)}
                <span className="flex-none" style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                  and
                </span>
                {numberBox(filter.value2, (v) => update(index, { value2: v }), `${field?.label ?? "Filter"} to`)}
              </div>
            ) : (
              <div className="flex items-center">{numberBox(filter.value, (v) => update(index, { value: v }), `${field?.label ?? "Filter"} value`)}</div>
            )}

            {empty && (
              <span style={{ font: "var(--type-caption1)", color: "var(--text-tertiary)" }}>
                {options ? "Not applied until something is picked." : "Not applied until a value is entered."}
              </span>
            )}
          </div>
        );
      })}

      <span ref={addRef} className="flex">
        <Button
          hierarchy="link"
          onClick={() => setAdding((v) => !v)}
          leadingIcon={<Plus className="h-4 w-4" />}
          trailingIcon={<ChevronDown className="h-3.5 w-3.5" />}
          disabled={filterFields.length === 0}
          aria-haspopup="menu"
          aria-expanded={adding}
        >
          Add a filter
        </Button>
      </span>
      {adding && (
        <MenuPopover anchor={addRef} onClose={closeAdd} aria-label="Filter by" className="w-[260px]">
          <MenuHead title="Filter by" />
          <div className="ta-scroll" style={{ maxHeight: 320, overflowY: "auto" }}>
            {filterFields.map((f) => (
              <MenuItem key={f.id} onClick={() => add(f)}>
                {f.label}
              </MenuItem>
            ))}
          </div>
        </MenuPopover>
      )}

      {picked && picking !== null && (
        <MultiSelectWindow
          label={titleOf(pluralOf(pickedField?.label ?? "values"))}
          options={pickedOptions.map((o) => ({ id: o.value, name: o.label }))}
          value={asList(picked).value as string[]}
          subtitle={
            asList(picked).operator === "notIn"
              ? "Tick the ones to leave out of the report."
              : "Tick the ones to include in the report."
          }
          noneTicked="None ticked, so this filter is not applied"
          onApply={(ids) => update(picking, { value: ids })}
          onClose={() => setPicking(null)}
        />
      )}
    </div>
  );
}

function namesOf(ids: string[], options: { value: string; label: string }[]): string[] {
  return ids.map((id) => options.find((o) => o.value === id)?.label ?? id);
}

/** "Packing", "Packing, Picking", "Packing, Picking and 7 more". */
function summaryOf(ids: string[], options: { value: string; label: string }[]): string {
  const names = namesOf(ids, options);
  return names.length <= 2 ? names.join(", ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

/** "Pick departments", "Pick sites", "Pick attendance". */
function pluralOf(label: string): string {
  const l = label.toLowerCase();
  if (l === "attendance" || l.endsWith("s")) return l;
  if (/[^aeiou]y$/.test(l)) return `${l.slice(0, -1)}ies`;
  return `${l}s`;
}

/** "departments" as a window title, "Departments". */
function titleOf(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
