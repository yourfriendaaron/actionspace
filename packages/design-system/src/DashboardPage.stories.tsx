/**
 * The metrics example's described dashboard page: the billing overview as
 * `describe_dashboard` answers it, drawn by `Dashboard` over the example's
 * own calls (`packages/capability/src/examples/metrics/dashboard-page.ts`),
 * framed by `PageTemplate`. `BillingOverviewPage.stories.tsx` is the same
 * overview composed by hand, with filters and more panels than the example's
 * metrics answer. The Overview tab leads with the key numbers and
 * the trends; the "Overdue invoices" tab, counted by the overdue number, holds
 * the list view. The one primary action, "Set up an alert", opens the overdue
 * invoices page, where the subscribe control is.
 * The page asks `describe_dashboard` for the billing overview in the
 * browser's time zone, then each panel's metric with the input that answer
 * gave, one query per panel, so each loads and fails alone (`DSN-09`). A
 * refetch that fails behind an answer leaves the answer on screen, unless
 * its refusal says the reader may no longer read it (`heldOutcome`); a read
 * with no answer yet shows its refusal. Every read carries the live layer's
 * deadline and its query's signal (`DSN-20`).
 *
 * It decides nothing (`DSN-10`): which panels a reader sees is
 * `describe_dashboard`'s answer, every number is its metric's, and the words
 * a panel's empty state and its regions use are the screen's own copy. Each
 * query is keyed by its `resource_type` first, so an app that mounts
 * `LiveProvider` (`@yourfriendaaron/design-system/live`) keeps the page
 * current (`DSN-18`). It shows outcomes, never how they were got (`DSN-15`).
 *
 * Each story is one reader, answered by a stubbed `fetch` with synthetic
 * data in the shapes the routes return.
 */

import { useMemo, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider, useQueries, useQuery } from "@tanstack/react-query";
import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  BILLING_OVERVIEW,
  createDashboardPageClient,
  dashboardQueryKey,
  panelQueryKey,
  readerTimeZone,
  type PageDashboard,
  type PageDashboardPanel,
} from "../../capability/src/examples/metrics/dashboard-page.js";
import { answerOf, heldOutcome, type PageMetric, type PageWithdrawn } from "../../capability/src/examples/metrics/page.js";
import {
  Dashboard,
  type DashboardDescribed,
  type DashboardDescription,
  type DashboardPanelCopy,
  type DashboardPanelShown,
} from "./dashboard.js";
import { withDeadline } from "./live/index.js";
import { PageTemplate } from "./page-template.js";

const REGIONS: Record<string, string> = { emea: "EMEA", amer: "Americas", apac: "Asia Pacific" };
const REGION = {
  name: "Region",
  label: (value: string | null): string => (value === null ? "No region" : (REGIONS[value] ?? "Other region")),
};

/** The overdue invoices page: its list, and the subscribe control an alert is set up with. */
const OVERDUE_PAGE = "/billing/overdue-invoices";

/** The screen's words for each metric the billing overview shows (`DSN-07`). */
const COPY: Readonly<Record<string, DashboardPanelCopy>> = {
  count_overdue_invoices: {
    href: OVERDUE_PAGE,
    empty: { of: "overdue invoices", firstStep: "An invoice you work on counts here once its due date passes and it is not yet approved." },
    dimension: REGION,
  },
  count_attached_files: {
    empty: { of: "attached files", firstStep: "A file counts here once it is attached to an invoice you work on." },
  },
};

/**
 * A panel's state: its answer once one is in, even while a refetch behind it
 * fails (the refetch retries by itself, `DSN-15`), unless the refusal says
 * the reader may no longer read it; the refusal when no answer has come;
 * loading before either.
 */
function shownOf(query: { data?: PageMetric | PageWithdrawn | undefined; error: Error | null }): DashboardPanelShown {
  const outcome = heldOutcome(query);
  if (outcome === undefined) return { state: "loading" };
  return "ok" in outcome ? { result: outcome.ok } : { refusal: outcome.refused };
}

interface DashboardPageProps {
  /** The browser's `fetch`, signed in to the app. */
  fetch: typeof globalThis.fetch;
  /** The app's origin; the routes are relative to it. */
  origin: string;
}

/** The panels whose view `keep` accepts, with their answers, in declared order. */
function onlyViews(
  description: DashboardDescription,
  answers: readonly DashboardPanelShown[],
  keep: (view: string) => boolean,
): { description: DashboardDescription; panels: DashboardPanelShown[] } {
  const kept = description.panels.flatMap((panel, index) => (keep(panel.view) ? [index] : []));
  return {
    description: { ...description, panels: kept.map((index) => description.panels[index]!) },
    panels: kept.map((index) => answers[index] ?? { state: "loading" }),
  };
}

function BillingOverview(props: DashboardPageProps): ReactNode {
  const { fetch, origin } = props;
  // Every read waits under the live layer's deadline (`DSN-20`).
  const client = useMemo(() => createDashboardPageClient({ fetch: withDeadline(fetch), origin }), [fetch, origin]);
  const [timeZone] = useState(readerTimeZone);
  const described = useQuery({
    queryKey: dashboardQueryKey(BILLING_OVERVIEW, timeZone),
    // Each read rejects on a passing refusal, so a failed refetch keeps what the page shows, and
    // resolves a withdrawing one, which replaces it;
    // its signal aborts it when a newer read supersedes it.
    queryFn: ({ signal }) => answerOf(client.describe(BILLING_OVERVIEW, timeZone, signal)),
  });
  const held = heldOutcome(described);
  const answer = held !== undefined && "ok" in held ? held.ok : undefined;
  const panels: readonly PageDashboardPanel[] = answer?.panels ?? [];
  const answers = useQueries({
    queries: panels.map((panel) => ({
      queryKey: panelQueryKey(panel),
      queryFn: ({ signal }: { signal: AbortSignal }) => answerOf(client.panel(panel, signal)),
    })),
  });
  const description: DashboardDescribed = held === undefined ? { state: "loading" } : "ok" in held ? held.ok : { refusal: held.refused };
  const shown = answers.map(shownOf);
  const shared = { copy: COPY, timeZone, locale: "en-GB", titled: false } as const;
  const frame = {
    title: "Billing overview",
    breadcrumbs: [{ label: "Billing", href: `${origin}/billing` }],
    primaryAction: { label: "Set up an alert", href: `${origin}${OVERDUE_PAGE}` },
  };
  if ("state" in description || "refusal" in description) {
    return (
      <PageTemplate {...frame}>
        <Dashboard description={description} panels={shown} {...shared} />
      </PageTemplate>
    );
  }
  const overview = onlyViews(description, shown, (view) => view !== "table");
  const list = onlyViews(description, shown, (view) => view === "table");
  // The overdue tab is counted by the overdue tile's number, once it is in.
  const tile = description.panels.findIndex((panel) => panel.metric === "count_overdue_invoices" && panel.view === "tile");
  const counted = tile === -1 ? undefined : shown[tile];
  const count = counted !== undefined && "result" in counted ? (counted.result.value ?? undefined) : undefined;
  return (
    <PageTemplate
      {...frame}
      summary={description.summary}
      tabs={[
        { label: "Overview", panel: <Dashboard {...overview} {...shared} /> },
        ...(list.panels.length === 0
          ? []
          : [
              {
                label: "Overdue invoices",
                ...(count === undefined ? {} : { count, countLabel: "invoices" }),
                panel: <Dashboard {...list} {...shared} />,
              },
            ]),
      ]}
    />
  );
}

/** The described dashboard page. Not exported: every named export of a story file is a story. */
function DashboardPage(props: DashboardPageProps): ReactNode {
  // The app's own query client; one per story here, so no story reads another's answers.
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return (
    <QueryClientProvider client={queryClient}>
      <BillingOverview {...props} />
    </QueryClientProvider>
  );
}

const meta = {
  component: DashboardPage,
  title: "Metrics/DashboardPage",
} satisfies Meta<typeof DashboardPage>;

export default meta;
type Story = StoryObj<typeof meta>;

const ORIGIN = "https://billing.example";
const AS_OF = "2026-11-04T09:30:00.000Z";
const QUARTER = { start: "2026-10-01", end: "2026-11-04" };

const OVERDUE_DEFINITION = {
  text: "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
  owner: "Finance operations",
  version: 1,
};
const FILES_DEFINITION = {
  text: "Files attached to an invoice and shown on its file list, counted in the period their upload began.",
  owner: "Finance operations",
  version: 1,
};

/** `describe_dashboard`'s answer in `time_zone`, for a reader who may or may not read invoice files. */
function overview(time_zone: string, files: boolean): PageDashboard {
  const overdue = { metric: "count_overdue_invoices", label: "Overdue invoices", definition: OVERDUE_DEFINITION };
  const attached = { metric: "count_attached_files", label: "Attached files", definition: FILES_DEFINITION };
  const at = { ...QUARTER, time_zone };
  return {
    name: BILLING_OVERVIEW,
    title: "Billing overview",
    summary: "Overdue invoices this quarter, by region, and the files attached to invoices.",
    panels: [
      { ...overdue, view: "tile", input: { ...at, grain: "quarter" } },
      { ...overdue, view: "chart", input: { ...at, grain: "week", dimension: "region" } },
      { ...overdue, view: "table", input: { ...at, grain: "month", dimension: "region" } },
      ...(files
        ? ([
            { ...attached, view: "tile", input: { ...at, grain: "quarter" } },
            { ...attached, view: "chart", input: { ...at, grain: "week" } },
          ] as const)
        : []),
    ],
  };
}

const WEEKS = ["2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02"];

/** Synthetic overdue counts by week and region, for a reader who works on invoices in all three. */
const OVERDUE_BY_WEEK: Record<string, readonly number[]> = {
  emea: [2, 3, 2, 1, 1, 0],
  amer: [1, 2, 3, 2, 1, 1],
  apac: [1, 0, 1, 2, 1, 0],
};
const FILES_BY_WEEK = [4, 7, 5, 9, 6, 3];

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/** Each metric's answer for one reader's regions, in the shape its GET route returns. */
function metricAnswer(path: string, query: URLSearchParams, regions: readonly string[]): PageMetric {
  const grain = query.get("grain");
  const byRegion = query.get("dimension") === "region";
  if (path === "/v1/metrics/attached-files") {
    // A reader sees the files on the invoices they see: one region's share here.
    const share = regions.length / 3;
    const weeks = FILES_BY_WEEK.map((n) => Math.round(n * share));
    return {
      label: "Attached files",
      unit: "files",
      better: "none",
      definition: FILES_DEFINITION,
      as_of: AS_OF,
      visibility: "asker",
      value: sum(weeks),
      previous: Math.round(29 * share),
      series: grain === "week" ? WEEKS.map((bucket, i) => ({ bucket, value: weeks[i]! })) : [{ bucket: "2026-10-01", value: sum(weeks) }],
    };
  }
  const weekly = regions.map((region) => ({ region, weeks: OVERDUE_BY_WEEK[region]! }));
  const total = sum(weekly.map((r) => sum(r.weeks)));
  const series =
    grain === "week"
      ? WEEKS.flatMap((bucket, i) => weekly.map((r) => ({ bucket, dimension: r.region, value: r.weeks[i]! })))
      : grain === "month"
        ? weekly.flatMap((r) => [
            { bucket: "2026-10-01", dimension: r.region, value: sum(r.weeks.slice(0, 5)) },
            { bucket: "2026-11-01", dimension: r.region, value: r.weeks[5]! },
          ])
        : [{ bucket: "2026-10-01", value: total }];
  return {
    label: "Overdue invoices",
    unit: "invoices",
    better: "down",
    definition: OVERDUE_DEFINITION,
    as_of: AS_OF,
    visibility: "asker",
    value: total,
    previous: Math.round(19 * (regions.length / 3)),
    series: byRegion ? series : series.map(({ bucket, value }) => ({ bucket, value })),
  };
}

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/** The app's routes for one reader: the regions their invoices are in, and whether they may read invoice files. */
function reader(regions: readonly string[], files: boolean): typeof globalThis.fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === `/v1/dashboards/${BILLING_OVERVIEW}`) return json(overview(url.searchParams.get("time_zone") ?? "UTC", files));
    return json(metricAnswer(url.pathname, url.searchParams, regions));
  }) as typeof globalThis.fetch;
}

/** dashboard-view: the overdue tile, chart and table by region, and the attached-files tile and chart. */
export const Overview: Story = { args: { fetch: reader(["emea", "amer", "apac"], true), origin: ORIGIN } };

/** dashboard-visibility: a reader who works on EMEA's invoices alone; every panel counts only that region. */
export const OneRegion: Story = { args: { fetch: reader(["emea"], true), origin: ORIGIN } };

/** dashboard-scope: a reader who may read invoices but not their files sees the overdue panels alone. */
export const OverdueOnly: Story = { args: { fetch: reader(["emea", "amer", "apac"], false), origin: ORIGIN } };
