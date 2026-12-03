/**
 * A dashboard (`CAP-06`, `AUTHZ-04`, `JWT-13`): `defineDashboards` refuses a
 * panel its metric cannot answer at definition, and `describe_dashboard`
 * answers the panels the reader may read, each with the metric input its
 * preset resolves to today in the reader's zone, and no number.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DASHBOARD_PANELS_MAX,
  METRIC_PERIODS,
  Registry,
  createInvoker,
  defineDashboards,
  metricInput,
  metricOutput,
  metricResult,
} from "../src/index.js";
import type { Capability, Dashboard, DashboardPanel, RegisteredCapability } from "../src/index.js";
import { toolDescription } from "../src/surfaces/mcp.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const OVERDUE = {
  cap: 400,
  label: "Overdue invoices",
  definition: "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
  owner: "Finance operations",
  version: 2,
  unit: "invoices",
  better: "down",
  dimensions: ["region"],
} as const;

const FILES = {
  cap: 60,
  label: "Attached files",
  definition: "Files attached to invoices you can see, counted in the week they were attached.",
  owner: "Finance operations",
  version: 1,
  unit: "files",
  better: "none",
  dimensions: [],
  grains: ["week", "month"],
} as const;

const AS_OF = "2026-11-04T09:30:00.000Z";

function metric(name: string, scope: string, input: z.ZodType, output: z.ZodType, path: string): Capability {
  const cap = descriptor({
    name,
    title: "Count something",
    summary: "Count the records you can see, for a period.",
    required_scope: scope,
    side_effects: ["read"],
    resource_type: "billing.invoice",
    surfaces: ["rest", "mcp", "cli", "job"],
    rest: { method: "GET", path },
    input,
    output,
    handler: async (_input, ctx) => metricResult(output, { value: 0, previous: 0, series: [], as_of: AS_OF }, ctx),
  }) as unknown as Record<string, unknown>;
  for (const field of ["audit_action", "idempotency", "concurrency", "reversal"]) delete cap[field];
  return cap as unknown as Capability;
}

/** A fixture registry: two metrics under two scopes, and one capability that is not a metric. */
function fixture() {
  const registry = new Registry();
  const overdue = registry.define(
    metric(
      "count_overdue_invoices",
      "billing:invoice.read",
      metricInput({ ...OVERDUE, filters: { currency: z.enum(["EUR", "USD"]).optional() } }),
      metricOutput(OVERDUE),
      "/v1/metrics/overdue-invoices",
    ),
  );
  const files = registry.define(
    metric("count_attached_files", "billing:file.read", metricInput(FILES), metricOutput(FILES), "/v1/metrics/attached-files"),
  );
  const plain = registry.define(descriptor());
  return { registry, overdue, files, plain };
}

function overview(f: { overdue: RegisteredCapability; files: RegisteredCapability }): Dashboard {
  return {
    name: "billing_overview",
    title: "Billing overview",
    summary: "Overdue invoices and the files attached to them.",
    panels: [
      { metric: f.overdue, view: "tile", period: "this_quarter", grain: "quarter" },
      { metric: f.overdue, view: "chart", period: "this_quarter", grain: "week", dimension: "region" },
      { metric: f.overdue, view: "table", period: "this_year", grain: "month", dimension: "region", filters: { currency: "EUR" } },
      { metric: f.files, view: "tile", period: "this_month", grain: "month" },
      { metric: f.files, view: "chart", period: "last_quarter", grain: "week" },
    ],
  };
}

const NOW = new Date("2026-09-30T22:30:00Z");

describe("defineDashboards refuses at definition", () => {
  const refuses = (panel: (f: ReturnType<typeof fixture>) => DashboardPanel, message: RegExp) => {
    const f = fixture();
    const dashboard = { ...overview(f), panels: [panel(f)] };
    expect(() => defineDashboards(f.registry, [dashboard], { app: "billing" })).toThrow(message);
  };

  it("a panel naming a capability that is not a metric", () => {
    refuses((f) => ({ metric: f.plain, view: "tile", period: "this_month", grain: "month" }), /"create_firm", which is not a metric.*CAP-06/);
  });

  it("a grain the metric does not offer", () => {
    refuses((f) => ({ metric: f.files, view: "tile", period: "this_month", grain: "day" }), /"day", a grain the metric does not offer.*CAP-06/);
  });

  it("a dimension the metric does not offer", () => {
    refuses(
      (f) => ({ metric: f.overdue, view: "table", period: "this_month", grain: "month", dimension: "customer" }),
      /"customer", a dimension the metric does not offer: it offers region.*CAP-06/,
    );
    refuses(
      (f) => ({ metric: f.files, view: "table", period: "this_month", grain: "month", dimension: "region" }),
      /it offers none.*CAP-06/,
    );
  });

  it("filter values the metric's input refuses, and a filter named for the period", () => {
    refuses(
      (f) => ({ metric: f.overdue, view: "tile", period: "this_month", grain: "month", filters: { currency: "GBP" } }),
      /an input the metric refuses: currency:.*CAP-06/,
    );
    refuses(
      (f) => ({ metric: f.overdue, view: "tile", period: "this_month", grain: "month", filters: { colour: "red" } }),
      /an input the metric refuses.*CAP-06/,
    );
    refuses(
      (f) => ({ metric: f.overdue, view: "tile", period: "this_month", grain: "month", filters: { start: "2026-01-01" } }),
      /"start" as a filter.*CAP-06/,
    );
  });

  it("a preset whose longest case passes the metric's series cap", () => {
    // A leap year starting on a Sunday touches 54 Monday weeks: a cap of 53 refuses it, 54 holds it.
    const registry = new Registry();
    const tight = { ...FILES, cap: 53 } as const;
    const cap = registry.define(metric("count_tight", "billing:file.read", metricInput(tight), metricOutput(tight), "/v1/metrics/tight"));
    const dashboard = { ...overview({ overdue: cap, files: cap }), panels: [{ metric: cap, view: "chart", period: "this_year", grain: "week" } as const] };
    expect(() => defineDashboards(registry, [dashboard], { app: "billing" })).toThrow(
      /this_year by week holds up to 54 buckets, past the metric's series cap of 53.*CAP-06, API-10/,
    );
    const roomy = new Registry();
    const wide = { ...FILES, cap: 54 } as const;
    const fits = roomy.define(metric("count_tight", "billing:file.read", metricInput(wide), metricOutput(wide), "/v1/metrics/tight"));
    expect(() =>
      defineDashboards(roomy, [{ ...dashboard, panels: [{ metric: fits, view: "chart", period: "this_year", grain: "week" }] }], { app: "billing" }),
    ).not.toThrow();
  });

  it("more than 12 panels, and none", () => {
    const f = fixture();
    const panel = overview(f).panels[0]!;
    const many = { ...overview(f), panels: Array.from({ length: DASHBOARD_PANELS_MAX + 1 }, () => panel) };
    expect(() => defineDashboards(f.registry, [many], { app: "billing" })).toThrow(/holds 13 panels: a dashboard holds 1 to 12/);
    expect(() => defineDashboards(f.registry, [{ ...overview(f), panels: [] }], { app: "billing" })).toThrow(/holds 0 panels/);
    const twelve = { ...overview(f), panels: many.panels.slice(0, DASHBOARD_PANELS_MAX) };
    expect(() => defineDashboards(f.registry, [twelve], { app: "billing" })).not.toThrow();
  });

  it("a name that is not snake case", () => {
    for (const name of ["BillingOverview", "billing-overview", "billing overview", "_billing", "billing__overview", ""]) {
      const f = fixture();
      expect(() => defineDashboards(f.registry, [{ ...overview(f), name }], { app: "billing" })).toThrow(/is not snake case.*CAP-12/);
    }
  });

  it("a second call on one registry, and a metric another registry holds", () => {
    const f = fixture();
    defineDashboards(f.registry, [overview(f)], { app: "billing" });
    expect(() => defineDashboards(f.registry, [], { app: "billing" })).toThrow(/already declared.*CAP-04/);
    const other = fixture();
    expect(() => defineDashboards(new Registry(), [overview(other)], { app: "billing" })).toThrow(/which this registry does not hold/);
  });

  it("the registry's own duplicate error on every call where the registry already holds describe_dashboard", () => {
    const f = fixture();
    f.registry.define(metric("describe_dashboard", "billing:dashboard.read", metricInput(FILES), metricOutput(FILES), "/v1/dashboards/mine"));
    expect(() => defineDashboards(f.registry, [overview(f)], { app: "billing" })).toThrow(/Duplicate capability: describe_dashboard/);
    expect(() => defineDashboards(f.registry, [overview(f)], { app: "billing" })).toThrow(/Duplicate capability: describe_dashboard/);
  });

  it("defines no describe_dashboard on a registry with no dashboards", () => {
    const f = fixture();
    expect(defineDashboards(f.registry, [], { app: "billing" })).toBeUndefined();
    expect(f.registry.get("describe_dashboard")).toBeUndefined();
    expect(() => defineDashboards(f.registry, [overview(f)], { app: "billing" })).toThrow(/already declared/);
  });
});

describe("describe_dashboard", () => {
  const setup = () => {
    const f = fixture();
    const cap = defineDashboards(f.registry, [overview(f)], { app: "billing", now: () => NOW })!;
    const read = async (scopes: string[], time_zone = "Asia/Dubai") => {
      const { ports } = testPorts();
      return createInvoker(ports)(cap, { name: "billing_overview", time_zone }, testContext({ scopes }), meta) as Promise<{
        name: string;
        title: string;
        summary: string;
        panels: { metric: string; label: string; definition: unknown; view: string; input: Record<string, unknown> }[];
      }>;
    };
    return { ...f, cap, read };
  };

  it("is a read under <app>:dashboard.read, data class internal, on every surface but ui", () => {
    const { cap } = setup();
    expect(cap).toMatchObject({
      name: "describe_dashboard",
      required_scope: "billing:dashboard.read",
      data_class: "internal",
      side_effects: ["read"],
      audit_action: "billing.describe_dashboard",
      rest: { method: "GET", path: "/v1/dashboards/{name}" },
    });
    expect([...cap.surfaces].sort()).toEqual(["cli", "job", "mcp", "rest"]);
  });

  it("answers every panel, with its metric's name, label and definition, to a reader holding both scopes", async () => {
    const { read } = setup();
    const answer = await read(["billing:dashboard.read", "billing:invoice.read", "billing:file.read"]);
    expect(answer).toMatchObject({ name: "billing_overview", title: "Billing overview", summary: "Overdue invoices and the files attached to them." });
    expect(answer.panels.map((p) => `${p.metric} ${p.view}`)).toEqual([
      "count_overdue_invoices tile",
      "count_overdue_invoices chart",
      "count_overdue_invoices table",
      "count_attached_files tile",
      "count_attached_files chart",
    ]);
    expect(answer.panels[0]).toMatchObject({
      label: "Overdue invoices",
      definition: { text: OVERDUE.definition, owner: OVERDUE.owner, version: 2 },
    });
    expect(answer.panels[2]!.input).toEqual({
      start: "2026-01-01",
      end: "2026-10-01",
      grain: "month",
      time_zone: "Asia/Dubai",
      dimension: "region",
      currency: "EUR",
    });
    // No number: only inputs.
    expect(JSON.stringify(answer)).not.toMatch(/"value"|"series"/);
  });

  it("leaves out a panel whose metric's scope the reader does not hold", async () => {
    const { read } = setup();
    const answer = await read(["billing:dashboard.read", "billing:invoice.read"]);
    expect(answer.panels.map((p) => p.metric)).toEqual(["count_overdue_invoices", "count_overdue_invoices", "count_overdue_invoices"]);
    const files = await read(["billing:dashboard.read", "billing:file.read"]);
    expect(files.panels.map((p) => p.metric)).toEqual(["count_attached_files", "count_attached_files"]);
  });

  it("answers forbidden to a reader holding neither metric's scope, and to one without the dashboard's", async () => {
    const { read } = setup();
    await expect(read(["billing:dashboard.read"])).rejects.toMatchObject({ code: "forbidden" });
    await expect(read(["billing:invoice.read", "billing:file.read"])).rejects.toMatchObject({ code: "forbidden" });
  });

  it("resolves this_quarter in Asia/Dubai from the local quarter's first day", async () => {
    // 22:30 UTC on 30 September is 1 October in Dubai: the new quarter.
    const { read } = setup();
    const dubai = await read(["billing:dashboard.read", "billing:invoice.read"]);
    expect(dubai.panels[0]!.input).toMatchObject({ start: "2026-10-01", end: "2026-10-01", time_zone: "Asia/Dubai" });
    const utc = await read(["billing:dashboard.read", "billing:invoice.read"], "UTC");
    expect(utc.panels[0]!.input).toMatchObject({ start: "2026-07-01", end: "2026-09-30", time_zone: "UTC" });
  });

  it("refuses a dashboard name it does not declare and a zone that is not IANA's", () => {
    const { cap } = setup();
    expect(cap.input.safeParse({ name: "sales_overview", time_zone: "UTC" }).success).toBe(false);
    expect(cap.input.safeParse({ name: "billing_overview", time_zone: "+04:00" }).success).toBe(false);
  });

  it("resolves an input every panel's metric parses, for each of METRIC_PERIODS, across a year of days", async () => {
    for (const period of METRIC_PERIODS) {
      const f = fixture();
      const panels = overview(f).panels.map((panel) => ({ ...panel, period }));
      // The files metric's cap of 60 holds every period by week.
      const days = Array.from({ length: 366 }, (_, i) => new Date(Date.UTC(2028, 0, 1 + i, 12)));
      let at = days[0]!;
      const cap = defineDashboards(f.registry, [{ ...overview(f), panels }], { app: "billing", now: () => at })!;
      for (const day of days) {
        at = day;
        const { ports } = testPorts();
        const answer = (await createInvoker(ports)(
          cap,
          { name: "billing_overview", time_zone: "Pacific/Kiritimati" },
          testContext({ scopes: ["billing:dashboard.read", "billing:invoice.read", "billing:file.read"] }),
          meta,
        )) as { panels: { metric: string; input: Record<string, unknown> }[] };
        for (const panel of answer.panels) {
          const parsed = f.registry.get(panel.metric)!.input.safeParse(panel.input);
          expect(parsed.success, `${period} on ${day.toISOString()} for ${panel.metric}`).toBe(true);
        }
      }
    }
  });

  it("lists each dashboard's name, title and summary in its MCP tool description", () => {
    const f = fixture();
    const second: Dashboard = {
      name: "files_this_month",
      title: "Files this month",
      summary: "What was attached this month.",
      panels: [{ metric: f.files, view: "tile", period: "this_month", grain: "month" }],
    };
    defineDashboards(f.registry, [overview(f), second], { app: "billing" });
    const text = toolDescription("billing", f.registry.get("describe_dashboard")!, f.registry.all());
    expect(text).toContain("billing_overview: Billing overview. Overdue invoices and the files attached to them.");
    expect(text).toContain("files_this_month: Files this month. What was attached this month.");
    expect(text).toContain("`forbidden` (403)");
  });
});
