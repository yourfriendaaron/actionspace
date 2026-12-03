/**
 * The billing overview page's calls without a server: the client asks
 * `describe_dashboard` in the reader's own zone, then each panel's metric
 * with the exact input that answer gave, one call per panel so each fails
 * alone; a refusal comes back by its code; the routes and query keys are the
 * ones the example's capabilities declare; and the page's module holds no
 * business logic: its imports reach only the leaf modules (`DSN-10`).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
// The deadline a browser page's fetch carries (`DSN-20`), as the page's own fetch would.
import { withDeadline } from "../../design-system/src/live/deadline.js";
import { createInvoker } from "../src/index.js";
import { SCOPES } from "../src/examples/invoice-approval/capability.js";
import { createMetricsApp } from "../src/examples/metrics/app.js";
import type { MetricsPorts } from "../src/examples/metrics/app.js";
import { DASHBOARD_READ_SCOPE } from "../src/examples/metrics/capability.js";
import {
  BILLING_OVERVIEW,
  DASHBOARD_METRIC_ROUTES,
  DASHBOARD_ROUTE,
  createDashboardPageClient,
  dashboardQueryKey,
  panelQuery,
  panelQueryKey,
  readerTimeZone,
} from "../src/examples/metrics/dashboard-page.js";
import type { PageDashboard } from "../src/examples/metrics/dashboard-page.js";
import { meta, testContext, testPorts } from "./helpers.js";

const unused = (): never => {
  throw new Error("not reached by the page's calls");
};

const AS_OF = "2026-11-04T09:30:00.000Z";
const NOW = new Date("2026-11-04T09:30:00Z");

/** The metrics answer zero: these tests read the calls the page makes, never a row. */
const PORTS = {
  count: async () => ({ value: 0, previous: 0, series: [], as_of: AS_OF }),
  countAttachedFiles: async () => ({ value: 0, previous: 0, series: [], as_of: AS_OF }),
  subscriptions: { create: unused, find: unused, list: unused, update: unused },
  staging: { stage: unused },
  due: async () => [],
  erasure: { subscriptions: unused, notifications: unused },
  notifications: {} as MetricsPorts["notifications"],
  now: () => NOW,
} satisfies MetricsPorts;

const { registry, capabilities } = createMetricsApp(PORTS);

/** `describe_dashboard`'s real answer for a reader holding `scopes`, through the pipeline. */
async function described(scopes: string[], time_zone: string): Promise<PageDashboard> {
  const { ports } = testPorts();
  return (await createInvoker(ports)(
    capabilities.describeDashboard,
    { name: BILLING_OVERVIEW, time_zone },
    testContext({ scopes }),
    meta,
  )) as PageDashboard;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const METRIC = {
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: { text: "Invoices past due.", owner: "Finance operations", version: 1 },
  as_of: AS_OF,
  visibility: "asker",
  value: 4,
  previous: 2,
  series: [],
};

/** A fetch that answers by path and records every URL asked, in order. */
function recording(answer: (url: URL) => Response | Promise<Response>): { fetch: typeof globalThis.fetch; asked: URL[] } {
  const asked: URL[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    asked.push(url);
    return answer(url);
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}

describe("the billing overview page's calls", () => {
  it("asks describe_dashboard for billing_overview in the browser's time zone", async () => {
    const zone = readerTimeZone();
    expect(zone).toBe(new Intl.DateTimeFormat().resolvedOptions().timeZone);
    const answer = await described([DASHBOARD_READ_SCOPE, SCOPES.INVOICE_READ, SCOPES.FILE_READ], zone);
    const { fetch, asked } = recording(() => json(200, answer));
    const client = createDashboardPageClient({ fetch, origin: "https://billing.test" });

    const outcome = await client.describe(BILLING_OVERVIEW, zone);

    expect(outcome).toEqual({ ok: answer });
    expect(asked.map((u) => u.pathname)).toEqual(["/v1/dashboards/billing_overview"]);
    expect(Object.fromEntries(asked[0]!.searchParams)).toEqual({ time_zone: zone });
  });

  it("then calls each panel's metric with the input describe_dashboard returned, one call per panel", async () => {
    const answer = await described([DASHBOARD_READ_SCOPE, SCOPES.INVOICE_READ, SCOPES.FILE_READ], "Asia/Dubai");
    expect(answer.panels).toHaveLength(5);
    const { fetch, asked } = recording(() => json(200, METRIC));
    const client = createDashboardPageClient({ fetch, origin: "https://billing.test" });

    for (const panel of answer.panels) expect(await client.panel(panel)).toEqual({ ok: METRIC });

    expect(asked.map((u) => u.pathname)).toEqual([
      "/v1/metrics/overdue-invoices",
      "/v1/metrics/overdue-invoices",
      "/v1/metrics/overdue-invoices",
      "/v1/metrics/attached-files",
      "/v1/metrics/attached-files",
    ]);
    // Each query is the panel's input as written, nothing added or dropped.
    asked.forEach((url, i) => {
      expect(Object.fromEntries(url.searchParams)).toEqual(Object.fromEntries(panelQuery(answer.panels[i]!.input)));
    });
    expect(Object.fromEntries(asked[1]!.searchParams)).toEqual({
      start: "2026-10-01",
      end: "2026-11-04",
      grain: "week",
      time_zone: "Asia/Dubai",
      dimension: "region",
    });
  });

  it("shows a reader without billing:file.read only the overdue panels, as describe_dashboard answers them", async () => {
    const answer = await described([DASHBOARD_READ_SCOPE, SCOPES.INVOICE_READ], "UTC");
    const { fetch, asked } = recording(() => json(200, METRIC));
    const client = createDashboardPageClient({ fetch, origin: "https://billing.test" });
    for (const panel of answer.panels) await client.panel(panel);
    expect(new Set(asked.map((u) => u.pathname))).toEqual(new Set(["/v1/metrics/overdue-invoices"]));
  });

  it("lets each panel fail alone: one refused metric leaves the others answered", async () => {
    const answer = await described([DASHBOARD_READ_SCOPE, SCOPES.INVOICE_READ, SCOPES.FILE_READ], "UTC");
    const { fetch } = recording((url) =>
      url.pathname === "/v1/metrics/attached-files"
        ? json(403, { code: "forbidden", detail: "You may not read invoice files.", correlation_id: "cor_1" })
        : json(200, METRIC),
    );
    const client = createDashboardPageClient({ fetch, origin: "https://billing.test" });

    const outcomes = await Promise.all(answer.panels.map((panel) => client.panel(panel)));

    expect(outcomes.map((o) => ("ok" in o ? "ok" : o.refused.code))).toEqual(["ok", "ok", "ok", "forbidden", "forbidden"]);
    expect(outcomes[3]).toEqual({
      refused: { status: 403, code: "forbidden", detail: "You may not read invoice files.", correlation_id: "cor_1" },
    });
  });

  it("maps a refused describe_dashboard to its code, and an unreached app to service_unavailable", async () => {
    const refusing = createDashboardPageClient({
      fetch: recording(() => json(403, { code: "forbidden", detail: "You may read none of this dashboard's metrics.", correlation_id: "cor_2" })).fetch,
      origin: "https://billing.test",
    });
    expect(await refusing.describe(BILLING_OVERVIEW, "UTC")).toEqual({
      refused: { status: 403, code: "forbidden", detail: "You may read none of this dashboard's metrics.", correlation_id: "cor_2" },
    });
    const limited = createDashboardPageClient({
      fetch: recording(() => json(429, { code: "rate_limited", detail: "Slow down.", correlation_id: "cor_3", retry_after_seconds: 12 })).fetch,
      origin: "https://billing.test",
    });
    expect(await limited.panel({ metric: "count_overdue_invoices", input: {} })).toMatchObject({
      refused: { code: "rate_limited", retry_after_seconds: 12 },
    });
    const unreached = createDashboardPageClient({
      fetch: (async () => {
        throw new TypeError("network down");
      }) as typeof globalThis.fetch,
      origin: "https://billing.test",
    });
    expect(await unreached.describe(BILLING_OVERVIEW, "UTC")).toEqual({
      refused: { status: 0, code: "service_unavailable", detail: "The app could not be reached.", correlation_id: null },
    });
  });

  it("aborts a panel read a newer read superseded, and rejects it rather than showing a refusal", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error));
      });
    }) as typeof globalThis.fetch;
    const client = createDashboardPageClient({ fetch, origin: "https://billing.test" });
    const superseded = new AbortController();
    const read = client.panel({ metric: "count_overdue_invoices", input: {} }, superseded.signal);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    superseded.abort();
    expect(signals[0]?.aborted).toBe(true);
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
  });

  it("refuses a read past the fetch's deadline as the app taking too long", async () => {
    // The live layer's deadline, on a clock the test fires once the request is out.
    const fired: (() => void)[] = [];
    const clock = { setTimeout: (run: () => void) => fired.push(run), clearTimeout: () => {} };
    let asked = 0;
    const never = (async () => {
      asked += 1;
      return new Promise<Response>(() => {});
    }) as typeof globalThis.fetch;
    const client = createDashboardPageClient({ fetch: withDeadline(never, { timeoutMs: 1_000, clock }), origin: "https://billing.test" });
    const read = client.describe(BILLING_OVERVIEW, "UTC");
    await vi.waitFor(() => expect(asked).toBe(1));
    for (const run of fired) run();
    expect(await read).toEqual({
      refused: { status: 0, code: "gateway_timeout_upstream", detail: "The app took too long to answer.", correlation_id: null },
    });
  });

  it("fails a panel whose metric it has no route for, alone and with no request", async () => {
    const { fetch, asked } = recording(() => json(200, METRIC));
    const client = createDashboardPageClient({ fetch, origin: "https://billing.test" });
    const outcome = await client.panel({ metric: "count_paid_invoices", input: {} });
    expect(outcome).toMatchObject({ refused: { code: "internal_error", correlation_id: null } });
    // The reader is never shown the capability's name (DSN-07).
    expect(JSON.stringify(outcome)).not.toContain("count_paid_invoices");
    expect(asked).toEqual([]);
  });

  it("writes a list as one comma-separated value and leaves an absent value out", () => {
    expect(Object.fromEntries(panelQuery({ region: ["emea", "apac"], grain: "week", archived: false, owner: null }))).toEqual({
      region: "emea,apac",
      grain: "week",
      archived: "false",
    });
  });
});

describe("the page's routes and query keys", () => {
  it("maps every metric the dashboard shows to the route and resource type its capability declares", async () => {
    const answer = await described([DASHBOARD_READ_SCOPE, SCOPES.INVOICE_READ, SCOPES.FILE_READ], "UTC");
    const shown = new Set(answer.panels.map((p) => p.metric));
    expect(Object.keys(DASHBOARD_METRIC_ROUTES).sort()).toEqual([...shown].sort());
    for (const [name, route] of Object.entries(DASHBOARD_METRIC_ROUTES)) {
      const cap = registry.get(name);
      expect(cap?.rest).toMatchObject({ method: "GET", path: route.path });
      expect(cap?.resource_type).toBe(route.resource_type);
    }
    expect(capabilities.describeDashboard.rest?.path).toBe(`${DASHBOARD_ROUTE.path}{name}`);
    expect(capabilities.describeDashboard.resource_type).toBe(DASHBOARD_ROUTE.resource_type);
  });

  it("keys each call by its resource type first, the convention the live layer invalidates by (DSN-18)", () => {
    expect(dashboardQueryKey(BILLING_OVERVIEW, "UTC")).toEqual(["billing.dashboard", "billing_overview", "UTC"]);
    const input = { start: "2026-10-01", end: "2026-11-04", grain: "week", time_zone: "UTC" };
    expect(panelQueryKey({ metric: "count_attached_files", input })).toEqual(["billing.file", "count_attached_files", input]);
    expect(panelQueryKey({ metric: "count_overdue_invoices", input })[0]).toBe("billing.invoice");
  });
});

describe("the page's module", () => {
  /** The runtime imports of a module's source: `import type` is erased and carries no code. */
  const runtimeImports = (path: string): string[] =>
    [...readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8").matchAll(/^import (?!type )[^;]*?from "([^"]+)";/gms)].map(
      (m) => m[1]!,
    );

  it("holds no business logic: its imports reach only page.ts and the leaf metric-periods.ts, which imports nothing", () => {
    expect(runtimeImports("../src/examples/metrics/dashboard-page.ts")).toEqual(["./page.js"]);
    expect(runtimeImports("../src/examples/metrics/page.ts")).toEqual(["../../metric-periods.js"]);
    expect(runtimeImports("../src/metric-periods.ts")).toEqual([]);
  });
});
