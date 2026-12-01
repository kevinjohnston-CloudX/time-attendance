"use client";

import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { useRouter } from "@/components/layout/navigation-progress";
import { usePhoneBack } from "@/components/layout/phone-back";
import { usePhoneLayout } from "@/lib/phone";
import { ArrowLeft, ChevronDown, Play, RefreshCw, Save, Table2 } from "lucide-react";
import { Banner, Button, EmptyState, Input, LinkButton, PageHeader, Textarea } from "@/components/ui";
import { ReportTypeIcon } from "../report-type-icon";
import { ReportTypeDialog } from "../report-type-dialog";
import { ColumnPicker } from "./column-picker";
import { FilterBuilder } from "./filter-builder";
import { DateRangePicker, defaultPayPeriodRange, describeRange } from "./date-range-picker";
import { reportUsesDates } from "@/lib/reports/uses-dates";
import { GroupSortConfig } from "./group-sort-config";
import { PrintLayoutConfig } from "./print-layout-config";
import { ReportWindow, WindowBlock, WindowCard } from "../window/report-window";
import { AcrossConfig } from "./across-config";
import { LayoutPresets } from "./layout-presets";
import type { AcrossSpec } from "@/lib/reports/across";
import { ResultsTable } from "../report-results/results-table";
import { leftOutSentence } from "@/lib/reports/left-out";
import { dataSourceDescription, dataSourceLabel, isScanReport } from "../data-source-label";
import { runReport, createReport, updateReport } from "@/actions/report.actions";
import type { DataSourceId, FilterDef, SortDef, DateRange, ReportConfig } from "@/lib/validators/report.schema";
import type { ReportResult } from "@/lib/reports/data-sources";
import type { StandardReport } from "@/lib/reports/standard-reports";
import type { PrintLayout } from "@/lib/reports/grouping";
import phone from "../reports-phone.module.css";

/**
 * The report builder: the settings down a rail on the left, the rows they
 * produce filling the rest of the window, both reaching its bottom edge.
 *
 * <p>The type is picked in the New report window before this page opens, so
 * the page always has a report to show. It runs a preview straight away and
 * again whenever the type changes; any other change marks the preview out of
 * date rather than running it on every tick of a checkbox, since each run is
 * a query over everyone in the dates.
 *
 * <p>Save asks for a name in a small window, filled in from the type, and
 * opens the saved report. Group and sort are folded away, since most reports
 * never need them.
 *
 * <p>Given a saved report (`editing`), the same page edits it: everything
 * starts from what was saved, and Save changes that report in place rather
 * than adding another. Only the person who made it gets here.
 *
 * <p>Given a standard report (`standard`), a new report starts set up the
 * way that NovaTime template was, under its name, and saves as a new report.
 */

/** A saved report opened for editing. */
export interface EditingReport {
  id: string;
  name: string;
  description: string | null;
  config: Partial<ReportConfig>;
}

interface DataSourceMeta {
  id: DataSourceId;
  label: string;
  description: string;
  icon: string;
  columns: { id: string; label: string; type: string; defaultVisible?: boolean }[];
  filters: { id: string; label: string; type: string; operators: string[]; options?: { value: string; label: string }[] }[];
  groupableFields: string[];
}

interface FilterOptions {
  sites: { id: string; name: string }[];
  departments: { id: string; name: string }[];
  payPeriods: { id: string; startDate: string | Date; endDate: string | Date; status: string }[];
  leaveTypes: { id: string; name: string }[];
  payCodes: { code: number; label: string }[];
  lookups?: Record<string, { value: string; label: string }[]>;
  /** The day the company's week starts, 0 Sunday to 6 Saturday. */
  weekStart?: number;
}

/** A preview stops here; the report only counts the rows it returned, so a
 *  full preview cannot say how many more there are. */
const PREVIEW_ROWS = 100;

/**
 * How many rows a saved report returns. The scan reports hold a row per person
 * per day, so a month of two buildings is several thousand and a year is far
 * more; the usual 5,000 would quietly cut a monthly email short.
 */
const savedLimit = (id: string) => (isScanReport(id) ? 50000 : 5000);

/**
 * Where the rail and the preview sit side by side and each reaches the
 * bottom of the window. The width is the layout's own (lg, 64rem, which
 * grows with the browser's text size); in pixels, a larger text setting left
 * the two stacked yet each held to the window's height, a box in a box.
 */
const SIDE_BY_SIDE = "(width >= 64rem) and (min-height: 600px)";

export function ReportBuilder({
  dataSources,
  filterOptions,
  initialSource,
  editing,
  standard,
}: {
  dataSources: DataSourceMeta[];
  filterOptions: FilterOptions;
  /** The type picked in the New report window, or the saved report's type. */
  initialSource: DataSourceId;
  /** The saved report being edited. Absent for a new report. */
  editing?: EditingReport;
  /** The standard report a new report starts from. */
  standard?: StandardReport;
}) {
  const router = useRouter();
  // On a phone the way out is the top bar's: back to the report being
  // edited (Cancel), or to the list.
  const onPhone = usePhoneLayout();
  const [isPending, startTransition] = useTransition();
  const previewRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const defaultsFor = (id: DataSourceId) =>
    dataSources.find((ds) => ds.id === id)?.columns.filter((c) => c.defaultVisible).map((c) => c.id) ?? [];
  // A standard report starts the same way a saved one does, from its settings.
  const saved: Partial<ReportConfig> | undefined = standard
    ? {
        columns: standard.columns,
        filters: standard.filters ?? [],
        groupBy: standard.groupBy ?? [],
        sortBy: standard.sortBy ?? [],
        dateRange: standardRange(standard.dates, filterOptions.payPeriods) ?? undefined,
        layout: standard.layout,
        across: standard.across,
      }
    : editing?.config;
  // The standard report's name stays at the top until the type is changed.
  const [startedFrom, setStartedFrom] = useState(standard);

  const [dataSource, setDataSource] = useState<DataSourceId>(initialSource);
  const [changingSource, setChangingSource] = useState(false);
  // A saved column the report no longer has is dropped, or saving would be refused.
  const [selectedColumns, setSelectedColumns] = useState<string[]>(() => {
    const known = new Set(dataSources.find((ds) => ds.id === initialSource)?.columns.map((c) => c.id) ?? []);
    const kept = saved?.columns?.filter((id) => known.has(id)) ?? [];
    return kept.length ? kept : defaultsFor(initialSource);
  });
  const [filters, setFilters] = useState<FilterDef[]>(() => saved?.filters ?? []);
  const [dateRange, setDateRange] = useState<DateRange>(() => saved?.dateRange ?? defaultRangeFor(initialSource));
  const [groupBy, setGroupBy] = useState<string[]>(() => saved?.groupBy ?? []);
  const [sortBy, setSortBy] = useState<SortDef[]>(() => saved?.sortBy ?? []);
  const [layout, setLayout] = useState<PrintLayout>(() => saved?.layout ?? {});
  const [across, setAcross] = useState<AcrossSpec | undefined>(() => saved?.across);
  const [showMore, setShowMore] = useState(() =>
    Boolean(
      saved?.groupBy?.length ||
        saved?.sortBy?.length ||
        saved?.layout?.pageBreak ||
        saved?.layout?.signature ||
        saved?.layout?.cards ||
        saved?.layout?.summary ||
        saved?.across
    )
  );

  const [previewResult, setPreviewResult] = useState<ReportResult | null>(null);
  const [previewedWith, setPreviewedWith] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);

  // A name is filled in from the report picked, and follows it when the
  // report changes, until somebody types their own.
  const [saving, setSaving] = useState(false);
  const [reportName, setReportName] = useState(
    () => editing?.name ?? (standard ? standard.saveName ?? standard.name : dataSourceLabel(initialSource))
  );
  const [nameTouched, setNameTouched] = useState(Boolean(editing));
  const [reportDesc, setReportDesc] = useState(editing?.description ?? standard?.description ?? "");
  const [saveError, setSaveError] = useState<string | null>(null);

  const currentSource = dataSources.find((ds) => ds.id === dataSource);

  /**
   * Where a report opens its dates. The scan reports are daily files, so they
   * open on yesterday; the rest on the current pay period.
   */
  function defaultRangeFor(id: DataSourceId): DateRange {
    if (isScanReport(id)) return { type: "yesterday" };
    return defaultPayPeriodRange(filterOptions.payPeriods) ?? { type: "relative", relativeDays: 14 };
  }

  function handleDataSourceChange(id: DataSourceId) {
    setChangingSource(false);
    if (id === dataSource) return;
    setDataSource(id);
    setStartedFrom(undefined);
    // The link follows, so a reload opens on the type now showing. Without a
    // navigation: nothing on the server needs to answer for it. An edit keeps
    // its own link; the new type is only kept once it is saved.
    if (!editing) window.history.replaceState(window.history.state, "", `/reports/new?source=${id}`);
    setSelectedColumns(defaultsFor(id));
    setFilters([]);
    setGroupBy([]);
    setSortBy([]);
    // The groups are gone, so there is nothing to start a page on; the signature stays.
    setLayout((l) => ({ signature: l.signature, cards: l.cards }));
    setAcross(undefined);
    // Pay periods are for the pay period reports and calendar periods for the
    // scan reports, so moving between the two puts the dates somewhere that
    // the new report can read them.
    if (isScanReport(id) !== isScanReport(dataSource)) setDateRange(defaultRangeFor(id));
    setPreviewResult(null);
    setPreviewedWith(null);
    if (!nameTouched) setReportName(dataSourceLabel(id));
  }

  // A filter with no value picked yet is left out rather than sent: it
  // matched nothing and crashed the preview with a database error.
  const readyFilters = filters.filter(isFilterReady);
  // A new page only for a field still grouped by; nothing at all when nothing is set.
  const pageBreak = layout.pageBreak && groupBy.includes(layout.pageBreak) ? layout.pageBreak : undefined;
  // Totals only needs a group to total.
  const totalsOnly = !!layout.summary && groupBy.length > 0;
  const printLayout =
    pageBreak || layout.signature || layout.cards || totalsOnly
      ? { pageBreak, signature: layout.signature, cards: layout.cards, ...(totalsOnly ? { summary: true } : {}) }
      : undefined;
  const config = { columns: selectedColumns, filters: readyFilters, dateRange, groupBy, sortBy, layout: printLayout, across };
  const configKey = JSON.stringify([dataSource, config]);
  const stale = previewResult !== null && previewedWith !== configKey;
  const canPreview = selectedColumns.length > 0 && isRangeReady(dateRange);

  /**
   * One preview at a time, always of the latest settings. A change while one
   * runs asks for one more run when it ends, however many changes came in,
   * and the answer for settings already changed is never shown. Each change
   * used to send a run of its own, and the browser sends them one after
   * another, so picking an agency, a site and a layout queued four runs and
   * the last one waited for all the others.
   */
  const latest = useRef({ dataSource, config, configKey, canPreview });
  useEffect(() => {
    latest.current = { dataSource, config, configKey, canPreview };
  });
  const previewRunning = useRef(false);
  const previewWanted = useRef(false);

  async function handleRunPreview(fromButton: boolean) {
    // Stacked on a narrow window, the preview is under the settings.
    if (fromButton && !window.matchMedia(SIDE_BY_SIDE).matches) {
      previewRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    if (previewRunning.current) {
      previewWanted.current = true;
      return;
    }
    previewRunning.current = true;
    setIsRunning(true);
    setPreviewError(null);
    try {
      do {
        previewWanted.current = false;
        const now = latest.current;
        if (!now.canPreview) break;
        const result = await runReport({ dataSource: now.dataSource, config: { ...now.config, limit: PREVIEW_ROWS } });
        if (previewWanted.current) continue;
        if (result.success) {
          setPreviewResult(result.data);
          setPreviewedWith(now.configKey);
          setPreviewError(null);
        } else {
          setPreviewError(result.error);
        }
      } while (previewWanted.current);
    } catch {
      // Lost on the way (a dropped connection, a server cut off mid run).
      setPreviewError("The preview did not come back. Check the connection, then press Run again.");
    } finally {
      previewRunning.current = false;
      setIsRunning(false);
    }
  }

  // The preview runs by itself: at once on open and on a new type, so the
  // page never opens on an empty table, and a moment after any other change,
  // so ticking through settings runs it once rather than on every tick. It
  // used to mark itself out of date and wait for Run again.
  const previewedType = useRef<string | null>(null);
  useEffect(() => {
    const now = previewedType.current !== dataSource;
    previewedType.current = dataSource;
    const t = setTimeout(() => void handleRunPreview(false), now ? 0 : 900);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configKey]);

  /**
   * Both panes end at the bottom of the window, measured rather than
   * computed, because the space under the pinned header depends on how its
   * actions wrap. Stacked on a narrow window they take their own height.
   */
  const [paneHeight, setPaneHeight] = useState<number | null>(null);
  useEffect(() => {
    let frame = 0;
    const read = () => {
      frame = 0;
      const el = bodyRef.current;
      if (!el || !window.matchMedia(SIDE_BY_SIDE).matches) {
        setPaneHeight(null);
        return;
      }
      // Down to the bottom of whatever scrolls the page, less the padding the
      // layout keeps under the page, measured as if it were scrolled to the
      // top so the page itself never has to scroll.
      let scroller: HTMLElement | null = el.parentElement;
      let padding = 0;
      while (scroller) {
        const style = getComputedStyle(scroller);
        padding += parseFloat(style.paddingBottom) || 0;
        if (/(auto|scroll)/.test(style.overflowY)) break;
        scroller = scroller.parentElement;
      }
      const bottom = scroller
        ? scroller.getBoundingClientRect().top + scroller.clientHeight - padding
        : window.innerHeight - 16;
      const top = el.getBoundingClientRect().top + (scroller?.scrollTop ?? window.scrollY);
      const h = Math.max(480, Math.floor(bottom - top));
      setPaneHeight((prev) => (prev === h ? prev : h));
    };
    const onChange = () => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    read();
    document.addEventListener("scroll", onChange, { capture: true, passive: true });
    window.addEventListener("resize", onChange, { passive: true });
    return () => {
      document.removeEventListener("scroll", onChange, { capture: true });
      window.removeEventListener("resize", onChange);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  function handleSave() {
    if (!reportName.trim()) return;
    setSaveError(null);

    startTransition(async () => {
      const result = editing
        ? await updateReport({
            id: editing.id,
            data: {
              name: reportName.trim(),
              description: reportDesc.trim(),
              dataSource,
              config: { ...config, limit: isScanReport(dataSource) ? savedLimit(dataSource) : saved?.limit ?? 5000 },
            },
          })
        : await createReport({
            name: reportName.trim(),
            description: reportDesc.trim() || undefined,
            dataSource,
            config: { ...config, limit: savedLimit(dataSource) },
            visibility: "PRIVATE",
          });

      if (result.success) {
        router.push(`/reports/${result.data.id}`);
        router.refresh();
      } else {
        setSaveError(result.error);
      }
    });
  }

  const moreCount =
    groupBy.length + sortBy.length + (pageBreak ? 1 : 0) + (layout.signature ? 1 : 0) + (layout.cards ? 1 : 0) + (totalsOnly ? 1 : 0) + (across ? 1 : 0);
  const labelOf = (id: string) => currentSource?.columns.find((c) => c.id === id)?.label ?? id;
  const datesMatter = reportUsesDates(dataSource, { columns: selectedColumns, filters: readyFilters, sortBy });
  const summary = [
    dataSourceLabel(dataSource),
    datesMatter ? describeRange(dateRange, filterOptions.payPeriods, filterOptions.weekStart) : null,
    readyFilters.length === 0
      ? "Everyone"
      : `${readyFilters.length} ${readyFilters.length === 1 ? "filter" : "filters"}`,
    `${selectedColumns.length} ${selectedColumns.length === 1 ? "column" : "columns"}`,
  ].filter(Boolean).join(" · ");

  const previewNote = !canPreview
    ? selectedColumns.length === 0
      ? "Pick at least one column to see rows."
      : "Pick both dates to see rows."
    : stale
      ? "Updating with your changes"
      : previewResult
        ? previewResult.rows.length >= PREVIEW_ROWS
          ? // Totals are left out of a cut preview, and the note saying so sat
            // under 100 rows: a payroll user read it as a report without
            // totals (agency 63, Georgia). Said here, where it is read.
            previewResult.groups && previewResult.groups.totalColumns.length > 0 && !previewResult.groups.totalsShown
            ? `The first ${PREVIEW_ROWS} rows. Totals show on the saved report.`
            : `The first ${PREVIEW_ROWS} rows. The saved report returns up to ${savedLimit(dataSource).toLocaleString("en-US")}.`
          : "Every row these settings return."
        : `The first ${PREVIEW_ROWS} rows these settings return.`;

  usePhoneBack(onPhone ? (editing ? "Cancel" : "Reports") : null, () =>
    router.push(editing ? `/reports/${editing.id}` : "/reports"),
  );

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        pinned
        title={editing ? `Edit ${editing.name}` : startedFrom ? startedFrom.saveName ?? startedFrom.name : "New report"}
        subtitle={summary}
        actions={
          <>
            {editing ? (
              <LinkButton href={`/reports/${editing.id}`} hierarchy="tertiary" className="ta-phone-hide" leadingIcon={<ArrowLeft className="h-4 w-4" />}>
                Cancel
              </LinkButton>
            ) : (
              <LinkButton href="/reports" hierarchy="tertiary" className="ta-phone-hide" leadingIcon={<ArrowLeft className="h-4 w-4" />}>
                Reports
              </LinkButton>
            )}
            <Button
              hierarchy="primary"
              className="ta-header-primary"
              disabled={selectedColumns.length === 0}
              title={selectedColumns.length === 0 ? "Pick at least one column to save it" : undefined}
              onClick={() => setSaving(true)}
              leadingIcon={<Save className="h-4 w-4" />}
            >
              {editing ? "Save changes" : "Save report"}
            </Button>
          </>
        }
      />

      <div
        ref={bodyRef}
        className="grid items-start gap-4 lg:[grid-template-columns:clamp(320px,32%,384px)_minmax(0,1fr)]"
      >
        {/* ── Settings ─────────────────────────────────────────────── */}
        <aside
          aria-label="Report settings"
          className="ta-card flex min-w-0 flex-col overflow-hidden"
          style={{ height: paneHeight ?? undefined, borderRadius: "var(--radius-l)" }}
        >
          <div className="flex items-start gap-3 px-5 py-4">
            <ReportTypeIcon id={dataSource} size={40} />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span
                className="truncate"
                style={{ font: "var(--weight-semibold) 15px/22px var(--font-sans)", color: "var(--text-primary)" }}
              >
                {dataSourceLabel(dataSource)}
              </span>
              <span
                className="line-clamp-2"
                style={{ font: "var(--type-body2)", color: "var(--text-secondary)" }}
                title={dataSourceDescription(dataSource)}
              >
                {dataSourceDescription(dataSource)}
              </span>
            </span>
            <Button size="sm" hierarchy="secondary" onClick={() => setChangingSource(true)}>
              Change
            </Button>
          </div>

          {currentSource && (
            <div className="ta-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
              {/* Only when the dates change the rows: a list of people asks for them once an "in these dates" column or filter is on. */}
              {datesMatter && (
                <RailSection title="Dates" hint="You can pick other dates each time you run it.">
                  <DateRangePicker value={dateRange} onChange={setDateRange} payPeriods={filterOptions.payPeriods} scan={isScanReport(dataSource)} weekStart={filterOptions.weekStart} stacked />
                </RailSection>
              )}

              <RailSection
                title="Filters"
                hint="Narrow the report to the employees and days you need."
                meta={readyFilters.length ? `${readyFilters.length} applied` : undefined}
              >
                <FilterBuilder
                  filterFields={currentSource.filters}
                  filters={filters}
                  onChange={setFilters}
                  filterOptions={filterOptions}
                />
              </RailSection>

              <RailSection title="Columns" hint="What shows in the report, and in what order.">
                <ColumnPicker columns={currentSource.columns} selected={selectedColumns} onChange={setSelectedColumns} />
              </RailSection>

              <RailSection title="Layout" hint="Pick one, then adjust it below if you need to.">
                <LayoutPresets
                  columns={currentSource.columns}
                  groupable={currentSource.groupableFields}
                  value={{ groupBy, layout, across }}
                  onChange={(next) => {
                    setGroupBy(next.groupBy);
                    setLayout(next.layout);
                    setAcross(next.across);
                    if (next.columns) setSelectedColumns(next.columns);
                  }}
                />
              </RailSection>

              <div style={{ borderTop: "1px solid var(--stroke-divider)" }}>
                <button
                  type="button"
                  className="ta-hoverable flex w-full items-start gap-3 px-5 py-4 text-left"
                  style={{ border: 0, background: "transparent", cursor: "pointer" }}
                  aria-expanded={showMore}
                  onClick={() => setShowMore((v) => !v)}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span style={{ font: "var(--weight-semibold) 14px/20px var(--font-sans)", color: "var(--text-primary)" }}>
                      Grouping, sorting and printing
                    </span>
                    <span style={{ font: "var(--type-body2)", color: "var(--text-tertiary)" }}>
                      {moreCount > 0
                        ? [
                            across && `a column for each ${labelOf(across.field).toLowerCase()}`,
                            groupBy.length && `grouped by ${groupBy.map(labelOf).join(", then ")}`,
                            totalsOnly && "totals only",
                            sortBy.length && `sorted by ${sortBy.map((s) => labelOf(s.field)).join(", then ")}`,
                            pageBreak && `a page for each ${labelOf(pageBreak).toLowerCase()}`,
                            layout.cards && "rows as cards",
                            layout.signature && "signature lines",
                          ]
                            .filter(Boolean)
                            .join(", ")
                            .replace(/^./, (c) => c.toUpperCase())
                        : "Groups and totals, row order, columns across, page breaks and signature lines."}
                    </span>
                  </span>
                  <ChevronDown
                    className="mt-0.5 h-4 w-4 flex-none transition-transform"
                    style={{ color: "var(--icon-tertiary)", transform: showMore ? "rotate(180deg)" : undefined }}
                    aria-hidden="true"
                  />
                </button>
                {showMore && (
                  <div className="px-5 pb-5">
                    <div className="mb-5 pb-5" style={{ borderBottom: "1px solid var(--stroke-divider)" }}>
                      <AcrossConfig
                        columns={currentSource.columns}
                        selected={selectedColumns}
                        across={across}
                        onChange={setAcross}
                      />
                    </div>
                    <GroupSortConfig
                      columns={currentSource.columns}
                      groupableFields={currentSource.groupableFields}
                      groupBy={groupBy}
                      onGroupByChange={setGroupBy}
                      sortBy={sortBy}
                      onSortByChange={setSortBy}
                      summary={totalsOnly}
                      onSummaryChange={(on) => setLayout((l) => ({ ...l, summary: on || undefined }))}
                    />
                    <div className="mt-5 pt-5" style={{ borderTop: "1px solid var(--stroke-divider)" }}>
                      <PrintLayoutConfig
                        groupFields={groupBy.map((id) => ({ id, label: labelOf(id) }))}
                        layout={layout}
                        onChange={setLayout}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </aside>

        {/* ── Preview ──────────────────────────────────────────────── */}
        <section
          ref={previewRef}
          aria-label="Preview"
          className="ta-card flex min-w-0 flex-col overflow-hidden"
          style={{
            height: paneHeight ?? undefined,
            minHeight: paneHeight ? undefined : 420,
            borderRadius: "var(--radius-l)",
            scrollMarginTop: 96,
          }}
        >
          <header className="flex items-center gap-3 px-5 py-3.5">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <h2 style={{ margin: 0, font: "var(--type-h4)", color: "var(--text-primary)" }}>Preview</h2>
              <span
                className={`${phone.previewNote} truncate`}
                title={previewNote}
                style={{ font: "var(--type-body2)", color: stale ? "var(--text-warning)" : "var(--text-tertiary)" }}
              >
                {previewNote}
              </span>
            </span>
            <Button
              pending={isRunning}
              size="sm"
              hierarchy={stale || (!previewResult && !isRunning) ? "primary" : "secondary"}
              disabled={!canPreview || isRunning}
              onClick={() => void handleRunPreview(true)}
              leadingIcon={previewResult ? <RefreshCw className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            >
              {isRunning ? "Running" : stale ? "Update preview" : previewResult ? "Run again" : "Run preview"}
            </Button>
          </header>

          {previewError && (
            <div className="px-5 pb-4">
              <Banner tone="error" title="The preview did not run" body={previewError} />
            </div>
          )}

          <div
            className="flex min-h-0 flex-1 flex-col"
            style={{
              borderTop: "1px solid var(--stroke-divider)",
              opacity: stale && !isRunning ? 0.55 : 1,
              transition: "opacity 140ms ease",
            }}
          >
            {previewResult?.leftOut?.length ? (
              <p className="px-4 pt-3" style={{ margin: 0, font: "var(--type-body2)", color: "var(--text-secondary)" }}>
                {leftOutSentence(previewResult.leftOut)}
              </p>
            ) : null}
            {previewResult || isRunning ? (
              <ResultsTable
                columns={previewResult?.columns ?? []}
                rows={previewResult?.rows ?? []}
                totalRows={previewResult?.totalRows ?? 0}
                groups={previewResult?.groups}
                cards={previewResult?.cards}
                isLoading={isRunning}
                fill
              />
            ) : (
              <div className="flex flex-1 items-center justify-center">
                <EmptyState
                  icon={<Table2 className="h-8 w-8" />}
                  title={canPreview ? "No preview yet" : selectedColumns.length === 0 ? "No columns picked" : "Dates not picked yet"}
                  body={
                    canPreview
                      ? "Run the preview to see the first rows this report returns."
                      : selectedColumns.length === 0
                        ? "Tick at least one column on the left to see rows."
                        : "Pick a start and an end date on the left to see rows."
                  }
                />
              </div>
            )}
          </div>
        </section>
      </div>

      {changingSource && (
        <ReportTypeDialog
          sources={dataSources}
          selected={dataSource}
          changing
          onPick={handleDataSourceChange}
          onClose={() => setChangingSource(false)}
        />
      )}

      {saving && (
        <SaveDialog
          editing={Boolean(editing)}
          name={reportName}
          description={reportDesc}
          error={saveError}
          pending={isPending}
          onName={(v) => {
            setReportName(v);
            setNameTouched(true);
          }}
          onDescription={setReportDesc}
          onSave={handleSave}
          onClose={() => {
            setSaving(false);
            setSaveError(null);
          }}
        />
      )}
    </div>
  );
}

/** A filter that has everything it needs to narrow the report. */
/** Where a standard report opens its dates: a moving pay period, or yesterday. */
function standardRange(dates: StandardReport["dates"], payPeriods: FilterOptions["payPeriods"]): DateRange | null {
  if (dates === "yesterday") return { type: "yesterday" };
  if (dates === "currentWeek") return { type: "calendar", unit: "week", which: "this" };
  if (dates === "previousWeek") return { type: "calendar", unit: "week", which: "last" };
  if (dates === "previousMonth") return { type: "calendar", unit: "month", which: "last" };
  if (dates === "currentMonth") return { type: "calendar", unit: "month", which: "this" };
  if (dates === "currentYear") return { type: "calendar", unit: "year", which: "this" };
  if (dates === "last7Days") return { type: "relative", relativeDays: 7 };
  const range = defaultPayPeriodRange(payPeriods);
  if (!range || range.type !== "payPeriod") return null;
  return { ...range, moving: dates === "previousPayPeriod" ? "previous" : "current" };
}

export function isFilterReady(f: FilterDef): boolean {
  if (f.operator === "inRange") return true;
  const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === "";
  return !blank(f.value) && (f.operator !== "between" || !blank(f.value2));
}

/** Dates the report can run on: two picked dates, or a pay period or a count of days. */
function isRangeReady(r: DateRange): boolean {
  return r.type !== "custom" || (!!r.startDate && !!r.endDate);
}

/** One group of settings in the rail: its name, what is set, then the controls. */
function RailSection({
  title,
  meta,
  hint,
  children,
}: {
  title: string;
  meta?: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3 px-5 py-4" style={{ borderTop: "1px solid var(--stroke-divider)" }}>
      <header className="flex flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <h3 className="min-w-0 flex-1" style={{ margin: 0, font: "var(--weight-semibold) 14px/20px var(--font-sans)", color: "var(--text-primary)" }}>
            {title}
          </h3>
          {meta && (
            <span className="tabular" style={{ font: "var(--type-caption1)", color: "var(--text-accent)" }}>
              {meta}
            </span>
          )}
        </span>
        {hint && <span style={{ font: "var(--type-caption1)", color: "var(--text-tertiary)" }}>{hint}</span>}
      </header>
      {children}
    </section>
  );
}

/**
 * Save: a name and an optional description, then the saved report opens.
 * Escape, Cancel and the scrim close it and keep everything on the page.
 */
function SaveDialog({
  editing,
  name,
  description,
  error,
  pending,
  onName,
  onDescription,
  onSave,
  onClose,
}: {
  /** Saving over a saved report rather than adding one. */
  editing: boolean;
  name: string;
  description: string;
  error: string | null;
  pending: boolean;
  onName: (v: string) => void;
  onDescription: (v: string) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  return (
    <ReportWindow
      icon={Save}
      title={editing ? "Save changes" : "Save report"}
      subtitle={editing ? "Everyone it is shared with, and its emails, get the changes." : "Keep these settings to run again, share or email."}
      size="sm"
      onClose={onClose}
      closeDisabled={pending}
      hint={error ? error : editing ? undefined : "Only you can see it until you share it."}
      hintTone={error ? "error" : undefined}
      actions={
        <>
          <Button hierarchy="secondary" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button pending={pending} hierarchy="primary" onClick={onSave} disabled={!name.trim() || pending} leadingIcon={<Save className="h-4 w-4" />}>
            {pending ? "Saving" : editing ? "Save changes" : "Save report"}
          </Button>
        </>
      }
    >
      <WindowCard>
        <WindowBlock>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim() && !pending) onSave();
            }}
          >
            <Input label="Name" required value={name} onChange={(e) => onName(e.target.value)} placeholder="Overtime by department" />
            <Textarea
              label="Description"
              rows={2}
              value={description}
              onChange={(e) => onDescription(e.target.value)}
              placeholder="Optional. What it is for, so others know"
            />
            <button type="submit" hidden />
          </form>
        </WindowBlock>
      </WindowCard>
    </ReportWindow>
  );
}
