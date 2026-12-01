import { redirect } from "next/navigation";
import { SESSION_ENDED_HREF } from "@/lib/auth.config";
import { auth } from "@/lib/auth";
import { Banner, LinkButton, PageHeader } from "@/components/ui";
import { userHasPermission } from "@/lib/rbac/check-permission";
import { getDataSourceDefinitions, getFilterOptions } from "@/actions/report.actions";
import { ReportBuilder } from "@/components/reports/report-builder/report-builder";
import { standardReport, offeredStandards } from "@/lib/reports/standard-reports";

/**
 * The report builder route.
 *
 * <p>The page header lives inside {@link ReportBuilder} rather than here: its
 * actions are Preview and Save, and both act on state that only exists in the
 * client component. A header rendered here would either duplicate that one or
 * carry buttons it cannot wire up.
 */
export default async function NewReportPage({
  searchParams,
}: {
  searchParams: Promise<{ source?: string; standard?: string }>;
}) {
  const session = await auth();
  if (!session?.user) redirect(SESSION_ENDED_HREF);
  if (!await userHasPermission(session.user, "REPORT_MANAGE")) redirect("/dashboard");

  const [dsResult, filterResult] = await Promise.all([
    getDataSourceDefinitions(undefined as never),
    getFilterOptions(undefined as never),
  ]);

  if (!dsResult.success || !filterResult.success) {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader pinned title="New report" />
        <Banner
          tone="error"
          title="This page could not be loaded"
          body="The report types and the lists of sites and departments did not load. Nothing was saved. Reload the page to try again."
          actions={
            <LinkButton href="/reports" size="sm">
              Back to reports
            </LinkButton>
          }
        />
      </div>
    );
  }

  // The type, or a standard report built on one, is picked in the New report
  // window before this page opens. With neither, or one that is not on offer,
  // that window is where it goes back to, rather than a builder with nothing
  // to build.
  const params = (await searchParams) ?? {};
  // Only one this person is offered: its type, and every column of it (no pay without "See pay rates").
  const standard = offeredStandards(dsResult.data).find((r) => r.id === standardReport(params.standard)?.id);
  const initialSource = dsResult.data.find((ds) => ds.id === (standard?.source ?? params.source))?.id;
  if (!initialSource) redirect("/reports?new=1");

  return (
    <ReportBuilder
      dataSources={dsResult.data}
      filterOptions={filterResult.data}
      initialSource={initialSource}
      standard={standard?.source === initialSource ? standard : undefined}
    />
  );
}
