/**
 * A dashboard: a set of panels declared in an app's code, each one metric
 * shown as a stat tile, chart or table over a preset period, that a person
 * opens as one page and an agent reads through `describe_dashboard`.
 *
 * `defineDashboards` checks every panel against its metric at definition and
 * defines one read capability, `describe_dashboard`, under the app's
 * `<app>:dashboard.read` scope (`JWT-13`). It answers inputs, not numbers:
 * each panel's metric name, label and definition, the view, and the exact
 * metric input its preset resolves to today in the reader's time zone. The
 * reader then calls each metric with that input, so every number goes
 * through the metric's own scope, visibility, rate limit and audit.
 *
 * A panel whose metric's scope the reader does not hold is left out, as
 * `tools/list` leaves out a tool the caller cannot call. A dashboard with no
 * panel left answers `forbidden`: its name is public in the tool
 * description, so the refusal is a scope one (`AUTHZ-04`).
 *
 * Never composed by a user at run time: no table, record or editor.
 */

import { z } from "zod";
import type { RegisteredCapability } from "./descriptor.js";
import { Forbidden } from "./errors.js";
import { METRIC_PERIODS, localToday, resolvePeriod } from "./metric-periods.js";
import type { MetricPresetPeriod } from "./metric-periods.js";
import { TIME_ZONE_MAX, bucketCount, isTimeZone, metricOf } from "./metric.js";
import type { MetricGrain } from "./metric.js";
import { MetricSubscriptionInputValueSchema } from "./metric-subscription.js";
import type { MetricSubscriptionInputValue } from "./metric-subscription.js";
import type { Registry } from "./registry.js";
import { defineBuilt } from "./registry.js";

/** How a panel shows its metric. */
export const DASHBOARD_VIEWS = ["tile", "chart", "table"] as const;
export type DashboardView = (typeof DASHBOARD_VIEWS)[number];

/** The most panels a dashboard holds: a page costs one read plus one metric call per panel (the spec's standing tolerance). */
export const DASHBOARD_PANELS_MAX = 12;

/** A dashboard's name: snake case, as its capability names are (`CAP-12`). */
const DASHBOARD_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const DASHBOARD_NAME_MAX = 64;

/** The metric input fields a panel's preset, grain and dimension set; a filter takes none of their names. */
const PANEL_FIELDS: readonly string[] = ["start", "end", "grain", "time_zone", "dimension"];

/** One panel: one registered metric and how to show it. */
export interface DashboardPanel {
  readonly metric: RegisteredCapability;
  readonly view: DashboardView;
  readonly period: MetricPresetPeriod;
  /** A grain the metric offers. */
  readonly grain: MetricGrain;
  /** One of the metric's declared dimensions. */
  readonly dimension?: string;
  /** Fixed values for the metric's declared filters. */
  readonly filters?: Readonly<Record<string, MetricSubscriptionInputValue>>;
}

/** One dashboard, declared once in the app's code. */
export interface Dashboard {
  /** Snake case; the value `describe_dashboard` takes. */
  readonly name: string;
  readonly title: string;
  /** One line: what the dashboard is for. */
  readonly summary: string;
  /** 1 to `DASHBOARD_PANELS_MAX`. */
  readonly panels: readonly DashboardPanel[];
}

export interface DefineDashboardsOptions {
  /** The app's name: the prefix of its scope, resource type and audit action. */
  readonly app: string;
  readonly now?: () => Date;
}

/** A registry `defineDashboards` already ran on. */
const defined = new WeakSet<Registry>();

/** The longest span each preset can take: its whole period, at every month, quarter and year of a 28-year weekday cycle. */
function longestBuckets(period: MetricPresetPeriod, grain: MetricGrain): number {
  let longest = 0;
  for (let year = 2000; year < 2028; year += 1) {
    for (let month = 1; month <= 12; month += 1) {
      const lastOfMonth = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
      // A "this" period's longest case is today on its last day; `last_quarter` is always whole.
      const { start, end } =
        period === "this_month"
          ? resolvePeriod("this_month", lastOfMonth)
          : period === "this_year"
            ? resolvePeriod("this_year", `${String(year)}-12-31`)
            : resolvePeriod("this_quarter", lastOfMonth);
      longest = Math.max(longest, bucketCount(start, end, grain));
    }
  }
  return longest;
}

function assertPanel(where: string, panel: DashboardPanel, registry: Registry, fail: (msg: string) => never): void {
  const cap = panel.metric;
  const declared = cap === undefined || cap === null ? undefined : metricOf(cap);
  if (declared === undefined) {
    fail(`${where} names "${String(cap?.name)}", which is not a metric capability: a panel shows one metric (CAP-06).`);
  }
  if (registry.get(cap.name) !== cap) {
    fail(`${where} names the metric "${cap.name}", which this registry does not hold (CAP-13).`);
  }
  const at = `${where} (${cap.name})`;
  if (!(DASHBOARD_VIEWS as readonly unknown[]).includes(panel.view)) {
    fail(`${at} has the view "${String(panel.view)}": a panel is ${DASHBOARD_VIEWS.join(", ")} (CAP-06).`);
  }
  if (!(METRIC_PERIODS as readonly unknown[]).includes(panel.period)) {
    fail(`${at} has the period "${String(panel.period)}": a panel's period is one of ${METRIC_PERIODS.join(", ")} (CAP-06).`);
  }
  if (!declared.grains.includes(panel.grain)) {
    fail(`${at} reads by "${String(panel.grain)}", a grain the metric does not offer: it offers ${declared.grains.join(", ")} (CAP-06).`);
  }
  if (panel.dimension !== undefined && !declared.dimensions.includes(panel.dimension)) {
    const offered = declared.dimensions.length === 0 ? "none" : declared.dimensions.join(", ");
    fail(`${at} is cut by "${panel.dimension}", a dimension the metric does not offer: it offers ${offered} (CAP-06).`);
  }
  const filters = panel.filters ?? {};
  const taken = Object.keys(filters).filter((name) => PANEL_FIELDS.includes(name));
  if (taken.length > 0) {
    fail(`${at} sets ${taken.map((name) => `"${name}"`).join(", ")} as a filter, which the panel's period, grain and dimension set (CAP-06).`);
  }
  const buckets = longestBuckets(panel.period, panel.grain);
  if (buckets > declared.cap) {
    fail(
      `${at}: ${panel.period} by ${panel.grain} holds up to ${String(buckets)} buckets, past the metric's series cap of ` +
        `${String(declared.cap)}: take a longer grain (CAP-06, API-10).`,
    );
  }
  // The metric's own schema judges the filters, on a probe of the preset's longest case.
  const probe = panelInput(panel, "2024-12-31", "UTC");
  const parsed = cap.input.safeParse(probe);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(input)"}: ${issue.message}`).join("; ");
    fail(`${at} asks an input the metric refuses: ${issues} (CAP-06).`);
  }
}

/** The metric input a panel asks for a reader whose local date is `today`: flat, as the metric's GET route reads it. */
function panelInput(panel: DashboardPanel, today: string, time_zone: string): Record<string, MetricSubscriptionInputValue> {
  return {
    ...panel.filters,
    ...resolvePeriod(panel.period, today),
    grain: panel.grain,
    time_zone,
    ...(panel.dimension === undefined ? {} : { dimension: panel.dimension }),
  };
}

const Panel = z.object({
  /** The metric capability's name: the tool or route the reader calls with `input`. */
  metric: z.string(),
  label: z.string(),
  definition: z.object({ text: z.string(), owner: z.string(), version: z.number().int().min(1) }),
  view: z.enum(DASHBOARD_VIEWS),
  input: z.record(z.string(), MetricSubscriptionInputValueSchema),
});

const Output = z.object({
  name: z.string(),
  title: z.string(),
  summary: z.string(),
  panels: z.array(Panel).max(DASHBOARD_PANELS_MAX),
});

/** `describe_dashboard`'s input: one of the declared names and the reader's IANA zone. */
function describeInput(names: readonly [string, ...string[]]) {
  return z.strictObject({
    name: z.enum(names),
    time_zone: z.string().max(TIME_ZONE_MAX).refine(isTimeZone, "Must be an IANA time zone name, such as Asia/Dubai or UTC."),
  });
}

/** The capability `defineDashboards` defines. */
export type DescribeDashboard = RegisteredCapability<ReturnType<typeof describeInput>, typeof Output>;

/**
 * Checks every dashboard against its metrics and defines `describe_dashboard`
 * on `registry`. Called at most once per registry; with no dashboard it
 * defines nothing and returns `undefined`.
 */
export function defineDashboards(
  registry: Registry,
  dashboards: readonly Dashboard[],
  options: DefineDashboardsOptions,
): DescribeDashboard | undefined {
  const fail = (msg: string): never => {
    throw new Error(`defineDashboards: ${msg}`);
  };
  const { app } = options;
  const now = options.now ?? (() => new Date());
  if (defined.has(registry)) {
    fail("this registry's dashboards are already declared: an app declares all of them in one call (CAP-04).");
  }
  const names = new Set<string>();
  for (const dashboard of dashboards) {
    const { name, title, summary, panels } = dashboard;
    if (typeof name !== "string" || name.length > DASHBOARD_NAME_MAX || !DASHBOARD_NAME.test(name)) {
      fail(`the dashboard name "${String(name)}" is not snake case of at most ${String(DASHBOARD_NAME_MAX)} characters (CAP-12).`);
    }
    if (names.has(name)) fail(`the dashboard "${name}" is declared twice (CAP-04).`);
    names.add(name);
    if (typeof title !== "string" || title.trim() === "") fail(`the dashboard "${name}" has no title (CAP-05).`);
    if (typeof summary !== "string" || summary.trim() === "" || /[\r\n]/.test(summary)) {
      fail(`the dashboard "${name}" has no one-line summary (CAP-05).`);
    }
    if (!Array.isArray(panels) || panels.length === 0 || panels.length > DASHBOARD_PANELS_MAX) {
      fail(
        `the dashboard "${name}" holds ${String(panels?.length ?? 0)} panels: a dashboard holds 1 to ${String(DASHBOARD_PANELS_MAX)}, ` +
          "one metric call each (CAP-17).",
      );
    }
    panels.forEach((panel, index) => assertPanel(`the dashboard "${name}" panel ${String(index + 1)}`, panel, registry, fail));
  }
  // The registry is marked only once its dashboards are declared on it: a call that refused, here or in the
  // registry's own define, defined nothing, so a retry reports the same refusal.
  if (dashboards.length === 0) {
    defined.add(registry);
    return undefined;
  }
  const byName = new Map(dashboards.map((dashboard) => [dashboard.name, dashboard]));
  const listing = dashboards.map((d) => `${d.name}: ${d.title}. ${d.summary}`).join("\n");

  const capability = defineBuilt(
    {
      name: "describe_dashboard",
      title: "Describe a dashboard",
      summary:
        "Read one of this app's dashboards: its title, summary and the panels you may read, each with its metric's name, " +
        "label and definition, how it is shown and the exact input to call that metric with for its period today in your " +
        "time zone. Computes no number: call each panel's metric with its input.\n\nDashboards:\n" +
        listing,
      required_scope: `${app}:dashboard.read`,
      side_effects: ["read"],
      audit_action: `${app}.describe_dashboard`,
      data_class: "internal",
      resource_type: `${app}.dashboard`,
      resource_id_path: "name",
      surfaces: ["rest", "mcp", "job", "cli"],
      rest: { method: "GET", path: "/v1/dashboards/{name}", success: 200 },
      failure_states: [{ code: "forbidden", status: 403, when: "the caller may read none of the dashboard's metrics" }],
      input: describeInput([...names] as [string, ...string[]]),
      output: Output,
      handler: async (input, ctx) => {
        const dashboard = byName.get(input.name)!;
        const today = localToday(now(), input.time_zone);
        const panels = dashboard.panels
          .filter((panel) => panel.metric.required_scope !== undefined && ctx.scopes.includes(panel.metric.required_scope))
          .map((panel) => {
            const declared = metricOf(panel.metric)!;
            return {
              metric: panel.metric.name,
              label: declared.label,
              definition: { text: declared.definition, owner: declared.owner, version: declared.version },
              view: panel.view,
              input: panelInput(panel, today, input.time_zone),
            };
          });
        if (panels.length === 0) {
          throw new Forbidden("missing_scope", "You may read none of this dashboard's metrics.");
        }
        return { name: dashboard.name, title: dashboard.title, summary: dashboard.summary, panels };
      },
    },
    registry,
  );
  defined.add(registry);
  return capability;
}
