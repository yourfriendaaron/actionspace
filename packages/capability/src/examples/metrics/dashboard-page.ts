/**
 * The billing overview page's calls, with no framework in them: the page
 * (`packages/design-system/src/DashboardPage.stories.tsx` composes it
 * from `Dashboard`) shows what these return and decides nothing itself
 * (`DSN-10`).
 *
 * - It asks `describe_dashboard` for the dashboard in the reader's own time
 *   zone, the browser's, then calls each panel's metric with the exact input
 *   that answer gave, one call per panel, so each panel loads and fails alone
 *   (`DSN-09`). Every number goes through its metric's own scope, visibility,
 *   rate limit and audit; this file computes none.
 * - Every call goes through the app's REST routes (`api.md`), so the page
 *   reads what the MCP tools read. `describe_dashboard` names a panel's
 *   metric capability, not its route, so `DASHBOARD_METRIC_ROUTES` maps the
 *   example's two metrics to theirs; a test pins it to the registry.
 * - Each call's query key starts with the `resource_type` its capability
 *   declares, the convention the live layer invalidates by (`DSN-18`): an
 *   app that serves its changes and mounts `LiveProvider` keeps the page
 *   current with no code here.
 * - A refusal is the problem document's code, detail, correlation id and
 *   wait, read as the metrics page reads it (`page.ts`).
 *
 * Imports only `page.ts`, whose own one import is the leaf
 * `metric-periods.ts`, so the page's bundle carries none of the server's
 * code: the answers are written out here as the routes return them.
 */

import { routeCaller } from "./page.js";
import type { PageMetric, PageOutcome, PageRefusal } from "./page.js";

/** The example's one dashboard. */
export const BILLING_OVERVIEW = "billing_overview";

/** `describe_dashboard`'s own route and the `resource_type` it declares (`<app>.dashboard`). */
export const DASHBOARD_ROUTE = { path: "/v1/dashboards/", resource_type: "billing.dashboard" } as const;

/** Each example metric's GET route and the `resource_type` its capability declares, by capability name. */
export const DASHBOARD_METRIC_ROUTES: Readonly<Record<string, { readonly path: string; readonly resource_type: string }>> = {
  count_overdue_invoices: { path: "/v1/metrics/overdue-invoices", resource_type: "billing.invoice" },
  count_attached_files: { path: "/v1/metrics/attached-files", resource_type: "billing.file" },
};

/** A metric input field as `describe_dashboard` resolves it: a filter's, the period's, the grain or the dimension. */
export type PanelInputValue = string | number | boolean | null | (string | number)[];

/** One panel the reader may read, as `describe_dashboard` answers it. */
export interface PageDashboardPanel {
  /** The metric capability's name. */
  metric: string;
  label: string;
  definition: { text: string; owner: string; version: number };
  view: "tile" | "chart" | "table";
  /** The exact input to call the metric with, flat, as its GET route reads it. */
  input: Record<string, PanelInputValue>;
}

/** `describe_dashboard`'s answer: the title, summary and the panels the reader may read. */
export interface PageDashboard {
  name: string;
  title: string;
  summary: string;
  panels: PageDashboardPanel[];
}

/** The reader's IANA zone: the browser's own. */
export function readerTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** A panel's input as its GET route's query: an absent value is left out, a list is one comma-separated value. */
export function panelQuery(input: Readonly<Record<string, PanelInputValue>>): URLSearchParams {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(input)) {
    if (value === null) continue;
    query.set(name, Array.isArray(value) ? value.join(",") : String(value));
  }
  return query;
}

/** The query key of the dashboard's own call: its `resource_type` first (`DSN-18`). */
export function dashboardQueryKey(name: string, time_zone: string): readonly unknown[] {
  return [DASHBOARD_ROUTE.resource_type, name, time_zone];
}

/** A panel's query key: its metric's `resource_type` first, so a change to what it counts refetches it (`DSN-18`). */
export function panelQueryKey(panel: Pick<PageDashboardPanel, "metric" | "input">): readonly unknown[] {
  return [DASHBOARD_METRIC_ROUTES[panel.metric]?.resource_type ?? panel.metric, panel.metric, panel.input];
}

/** The page's calls: the dashboard once, then one per panel. Each takes its query's `signal`, so a newer read aborts it (`DSN-20`). */
export interface DashboardPageClient {
  describe(name: string, time_zone: string, signal?: AbortSignal): Promise<PageOutcome<PageDashboard>>;
  panel(panel: Pick<PageDashboardPanel, "metric" | "input">, signal?: AbortSignal): Promise<PageOutcome<PageMetric>>;
}

export interface DashboardPageClientOptions {
  /** The browser's `fetch`, signed in to the app and carrying the read deadline, as `page.ts`'s client takes it. */
  fetch: typeof globalThis.fetch;
  /** The app's origin; the routes are relative to it. */
  origin: string;
}

/**
 * A panel whose metric this page has no route for fails alone, with no
 * request made. The detail is the reader's words: a capability name is a
 * machine identifier (`DSN-07`).
 */
const UNROUTED: PageRefusal = { status: 0, code: "internal_error", detail: "This panel cannot be shown on this page yet.", correlation_id: null };

/** The billing overview page's calls over the app's REST routes. */
export function createDashboardPageClient(options: DashboardPageClientOptions): DashboardPageClient {
  const call = routeCaller(options);
  return {
    describe: (name, time_zone, signal) =>
      call(`${DASHBOARD_ROUTE.path}${encodeURIComponent(name)}?${new URLSearchParams({ time_zone })}`, { signal: signal ?? null }),
    async panel(panel, signal) {
      const route = DASHBOARD_METRIC_ROUTES[panel.metric];
      if (route === undefined) return { refused: UNROUTED };
      return call(`${route.path}?${panelQuery(panel.input)}`, { signal: signal ?? null });
    },
  };
}
