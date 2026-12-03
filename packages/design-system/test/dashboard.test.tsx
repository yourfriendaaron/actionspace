/**
 * `Dashboard`: each panel is its view's component, each panel loads and fails
 * alone (`DSN-09`), a refused or failed `describe_dashboard` is the whole
 * page's state by its code, and a dashboard past the panel limit is refused.
 */

import { DASHBOARD_PANELS_MAX, METRIC_GRAINS, type MetricResult } from "@yourfriendaaron/capability";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  DASHBOARD_PANELS_LIMIT,
  Dashboard,
  type DashboardDescription,
  type DashboardPanelShown,
  type DashboardProps,
} from "../src/dashboard.js";
import { KeyNumberStrip } from "../src/key-number-strip.js";
import { MetricChart } from "../src/metric-chart.js";
import { DesignSystemRefusal } from "../src/refusals.js";
import { StatTile } from "../src/stat-tile.js";
import { ScreenState } from "../src/states.js";

const DEFINITION = {
  text: "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
  owner: "Finance operations",
  version: 1,
};
const INPUT = { start: "2026-10-01", end: "2026-11-04", grain: "month", time_zone: "Asia/Dubai" };
const panel = (metric: string, view: "tile" | "chart" | "table", label = "Overdue invoices") => ({
  metric,
  label,
  definition: DEFINITION,
  view,
  input: INPUT,
});

const DESCRIPTION: DashboardDescription = {
  name: "billing_overview",
  title: "Billing overview",
  summary: "What is owed, what is late and what came in this quarter.",
  panels: [panel("overdue_invoices", "tile"), panel("overdue_invoices", "chart"), panel("invoiced_amount", "table", "Invoiced amount")],
};

const RESULT: MetricResult = {
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: DEFINITION,
  as_of: "2026-11-04T09:30:00.000Z",
  visibility: "asker",
  value: 31,
  previous: 36,
  series: [
    { bucket: "2026-10-01", value: 20 },
    { bucket: "2026-11-01", value: 11 },
  ],
};
const AMOUNT: MetricResult = { ...RESULT, label: "Invoiced amount", unit: "EUR", better: "up" };

const COPY = {
  overdue_invoices: { empty: { of: "overdue invoices", firstStep: "An unpaid invoice past its due date counts here." } },
  invoiced_amount: { empty: { of: "invoiced amount", firstStep: "An invoice issued in this period counts here." } },
};
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";
const ANSWERED: readonly DashboardPanelShown[] = [{ result: RESULT }, { result: RESULT }, { result: AMOUNT }];

const props = (over: Partial<DashboardProps> = {}): DashboardProps => ({
  description: DESCRIPTION,
  panels: ANSWERED,
  copy: COPY,
  timeZone: "Asia/Dubai",
  locale: "en-GB",
  ...over,
});
/** Markup with React's generated ids made one, so two renders compare by what they show. */
const markupOf = (element: Parameters<typeof renderToStaticMarkup>[0]): string =>
  renderToStaticMarkup(element).replace(/_R_[a-zA-Z0-9]+_/g, "_R_");
const render = (over: Partial<DashboardProps> = {}): string => markupOf(<Dashboard {...props(over)} />);
const state = (descriptor: Parameters<typeof ScreenState>[0]["state"]): string => markupOf(<ScreenState state={descriptor} />);
/** Each panel's markup, in order. */
const panelsOf = (markup: string): string[] => markup.split('data-cf="dashboard-panel"').slice(1);

describe("each panel", () => {
  it("renders StatTile, MetricChart or the table view by its view", () => {
    const markup = render();
    const [tile, chart, table] = panelsOf(markup);
    const shared = { timeZone: "Asia/Dubai", locale: "en-GB" } as const;

    // A tile panel is a cell of the key-number strip: the StatTile as the strip draws it.
    const cell = markupOf(
      <KeyNumberStrip>
        <StatTile result={RESULT} empty={COPY.overdue_invoices.empty} {...shared} />
      </KeyNumberStrip>,
    ).replace(/^<div class="as-ds-key-numbers" data-cf="key-number-strip">(.*)<\/div>$/s, "$1");
    expect(markup).toContain('data-cf="key-number-strip"');
    expect(tile).toContain(cell);
    expect(chart).toContain('data-cf="metric-chart" data-view="chart"');
    expect(table).toContain(
      markupOf(<MetricChart result={AMOUNT} empty={COPY.invoiced_amount.empty} kind="bar" grain="month" view="table" {...shared} />),
    );
  });

  it("reads its grain from the input describe_dashboard resolved, at every grain a metric offers", () => {
    for (const grain of METRIC_GRAINS) {
      const description = { ...DESCRIPTION, panels: [{ ...panel("invoiced_amount", "table"), input: { ...INPUT, grain } }] };
      expect(() => render({ description, panels: [{ result: AMOUNT }] })).not.toThrow();
    }
    const bad = { ...DESCRIPTION, panels: [{ ...panel("invoiced_amount", "table"), input: { ...INPUT, grain: "hour" } }] };
    expect(() => render({ description: bad, panels: [{ result: AMOUNT }] })).toThrow(DesignSystemRefusal);
  });

  it("passes the screen's dimension labels to a chart cut by a dimension (DSN-07)", () => {
    const cut = { ...RESULT, series: [{ bucket: "2026-10-01", dimension: "emea", value: 20 }] };
    const description = { ...DESCRIPTION, panels: [{ ...panel("overdue_invoices", "table"), input: { ...INPUT, dimension: "region" } }] };
    expect(() => render({ description, panels: [{ result: cut }] })).toThrow(DesignSystemRefusal);
    const copy = { overdue_invoices: { ...COPY.overdue_invoices, dimension: { name: "Region", label: () => "EMEA" } } };
    const markup = render({ description, panels: [{ result: cut }], copy });
    expect(markup).toContain(">EMEA<");
    expect(markup).not.toContain(">emea<");
  });
});

describe("a panel loads and fails alone (DSN-09)", () => {
  const cases: { name: string; shown: DashboardPanelShown; expected: string }[] = [
    { name: "loading", shown: { state: "loading" }, expected: state({ kind: "loading" }) },
    {
      name: "error",
      shown: { refusal: { code: "internal_error", correlation_id: CORRELATION_ID } },
      expected: state({ kind: "error", correlationId: CORRELATION_ID, code: "internal_error" }),
    },
    {
      name: "denied",
      shown: { refusal: { code: "forbidden", detail: "Ask an administrator for access.", correlation_id: CORRELATION_ID } },
      expected: state({ kind: "denied", code: "forbidden" }),
    },
    {
      name: "empty",
      shown: { result: { ...RESULT, value: null } },
      expected: state({ kind: "empty", ...COPY.overdue_invoices.empty }),
    },
  ];

  for (const { name, shown, expected } of cases) {
    it(`shows ${name} in the one panel and leaves the others rendered`, () => {
      const [first, second, third] = panelsOf(render({ panels: [shown, ...ANSWERED.slice(1)] }));
      expect(first).toContain(expected);
      expect(second).toContain('data-cf="metric-chart"');
      expect(third).toContain('data-cf="metric-chart" data-view="table"');
    });
  }

  it("heads a panel with no answer by its metric's label, so the reader knows which number it is", () => {
    const [, , third] = panelsOf(render({ panels: [...ANSWERED.slice(0, 2), { state: "loading" }] }));
    expect(third).toContain('<p class="cds--type-heading-compact-02">Invoiced amount</p>');
  });

  it("shows a panel refused at its metric call as denied", () => {
    const [first] = panelsOf(render({ panels: [{ refusal: { code: "forbidden", correlation_id: null } }, ...ANSWERED.slice(1)] }));
    expect(first).toContain(state({ kind: "denied", code: "forbidden" }));
  });
});

describe("the whole page's state", () => {
  it("is the refused or failed describe_dashboard, mapped by code and worded by its sentence (DSN-15)", () => {
    const refused = { refusal: { code: "forbidden", detail: "You may read none of this dashboard's metrics.", correlation_id: CORRELATION_ID } };
    expect(render({ description: refused, panels: [] })).toBe(state({ kind: "denied", code: "forbidden" }));
    expect(render({ description: refused, panels: [] })).not.toContain(refused.refusal.detail);

    const failed = { refusal: { code: "internal_error", correlation_id: CORRELATION_ID } };
    expect(render({ description: failed, panels: [] })).toBe(state({ kind: "error", correlationId: CORRELATION_ID, code: "internal_error" }));

    const limited = { refusal: { code: "rate_limited", correlation_id: CORRELATION_ID, retry_after_seconds: 30 } };
    expect(render({ description: limited, panels: [] })).toBe(state({ kind: "overLimit", retryAfterSeconds: 30, code: "rate_limited" }));

    expect(render({ description: { state: "loading" }, panels: [] })).toBe(state({ kind: "loading" }));
  });

  it("leads with the dashboard's title and summary", () => {
    const markup = render();
    expect(markup).toContain(">Billing overview<");
    expect(markup).toContain(">What is owed, what is late and what came in this quarter.<");
  });
});

describe("what the page refuses", () => {
  it("refuses more than 12 panels, the limit describe_dashboard declares", () => {
    expect(DASHBOARD_PANELS_LIMIT).toBe(DASHBOARD_PANELS_MAX);
    const many = Array.from({ length: DASHBOARD_PANELS_LIMIT + 1 }, () => panel("overdue_invoices", "tile"));
    expect(() =>
      render({ description: { ...DESCRIPTION, panels: many }, panels: many.map(() => ({ state: "loading" }) as const) }),
    ).toThrow(DesignSystemRefusal);
    const twelve = many.slice(1);
    expect(() =>
      render({ description: { ...DESCRIPTION, panels: twelve }, panels: twelve.map(() => ({ state: "loading" }) as const) }),
    ).not.toThrow();
  });

  it("refuses panel answers that do not line up with the described panels", () => {
    expect(() => render({ panels: ANSWERED.slice(1) })).toThrow(DesignSystemRefusal);
  });

  it("refuses a panel whose metric has no copy for its empty state", () => {
    expect(() => render({ copy: { overdue_invoices: COPY.overdue_invoices } })).toThrow(DesignSystemRefusal);
  });

  it("takes no className or style (DSN-14)", () => {
    expect(() => render({ className: "x" } as Partial<DashboardProps>)).toThrow(DesignSystemRefusal);
  });
});
