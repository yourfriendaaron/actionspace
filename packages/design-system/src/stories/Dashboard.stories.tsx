/**
 * `Dashboard`: a declared dashboard as `describe_dashboard` answers it, every
 * panel answered; every state a panel can be in, side by side, so one failing
 * metric is seen leaving the rest; the label's "What this counts" toggletip
 * open; and the whole page's states when `describe_dashboard` itself is in
 * flight or refused. Story data is synthetic.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import type { MetricResult } from "@yourfriendaaron/capability";
import { Dashboard, type DashboardDescription, type DashboardPanelShown } from "../dashboard.js";
import { PageTemplate } from "../page-template.js";

const meta = {
  component: Dashboard,
  title: "Metrics/Dashboard",
} satisfies Meta<typeof Dashboard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";
const TIME_ZONE = "Asia/Dubai";
const AS_OF = "2026-11-04T09:30:00.000Z";

const OVERDUE_DEFINITION = {
  text: "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
  owner: "Finance operations",
  version: 2,
};
const INVOICED_DEFINITION = { text: "The total of the invoices issued in the period, before tax.", owner: "Finance operations", version: 1 };
const PAID_DEFINITION = { text: "Invoices marked paid in the period, counted on the day the payment cleared.", owner: "Accounts receivable", version: 1 };

const QUARTER = { start: "2026-10-01", end: "2026-11-04", time_zone: TIME_ZONE };
const YEAR = { start: "2026-01-01", end: "2026-11-04", time_zone: TIME_ZONE };

/** `describe_dashboard`'s answer for a billing overview: three tiles, a chart and a table. */
const DESCRIPTION: DashboardDescription = {
  name: "billing_overview",
  title: "Billing overview",
  summary: "What is owed, what is late and what came in this quarter.",
  panels: [
    { metric: "overdue_invoices", label: "Overdue invoices", definition: OVERDUE_DEFINITION, view: "tile", input: { ...QUARTER, grain: "month" } },
    { metric: "invoiced_amount", label: "Invoiced amount", definition: INVOICED_DEFINITION, view: "tile", input: { ...QUARTER, grain: "month" } },
    { metric: "paid_invoices", label: "Paid invoices", definition: PAID_DEFINITION, view: "tile", input: { ...QUARTER, grain: "month" } },
    { metric: "overdue_invoices", label: "Overdue invoices", definition: OVERDUE_DEFINITION, view: "chart", input: { ...YEAR, grain: "month" } },
    { metric: "invoiced_amount", label: "Invoiced amount", definition: INVOICED_DEFINITION, view: "table", input: { ...YEAR, grain: "quarter" } },
  ],
};

const OVERDUE: MetricResult = {
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: OVERDUE_DEFINITION,
  as_of: AS_OF,
  visibility: "asker",
  value: 31,
  previous: 36,
  series: [
    { bucket: "2026-10-01", value: 22 },
    { bucket: "2026-11-01", value: 9 },
  ],
};
const OVERDUE_BY_MONTH: MetricResult = {
  ...OVERDUE,
  series: [
    { bucket: "2026-05-01", value: 9 },
    { bucket: "2026-06-01", value: 12 },
    { bucket: "2026-07-01", value: 11 },
    { bucket: "2026-08-01", value: 14 },
    { bucket: "2026-09-01", value: 13 },
    { bucket: "2026-10-01", value: 16 },
  ],
};
const INVOICED: MetricResult = {
  label: "Invoiced amount",
  unit: "EUR",
  better: "up",
  definition: INVOICED_DEFINITION,
  as_of: AS_OF,
  visibility: "all",
  value: 184_250,
  previous: 171_900,
  series: [
    { bucket: "2026-01-01", value: 162_400 },
    { bucket: "2026-04-01", value: 175_100 },
    { bucket: "2026-07-01", value: 171_900 },
    { bucket: "2026-10-01", value: 184_250 },
  ],
};
const PAID: MetricResult = {
  label: "Paid invoices",
  unit: "invoices",
  better: "up",
  definition: PAID_DEFINITION,
  as_of: AS_OF,
  visibility: "asker",
  value: 118,
  previous: 104,
  series: [],
};

const COPY = {
  overdue_invoices: { empty: { of: "overdue invoices", firstStep: "An invoice past its due date and still unpaid counts here." } },
  invoiced_amount: { empty: { of: "invoiced amount", firstStep: "An invoice issued in this period counts here." } },
  paid_invoices: { empty: { of: "paid invoices", firstStep: "An invoice counts here once its payment clears." } },
};

const READY: DashboardPanelShown[] = [{ result: OVERDUE }, { result: INVOICED }, { result: PAID }, { result: OVERDUE_BY_MONTH }, { result: INVOICED }];

const COMMON = { description: DESCRIPTION, copy: COPY, timeZone: TIME_ZONE, locale: "en-GB" } as const;

/** Every panel answered. */
export const Ready: Story = {
  args: { ...COMMON, panels: READY },
};

/**
 * Each panel in its own state: one still loading, one empty, one failed with
 * its correlation id, one refused at its metric call, and one answered. The
 * page stands; only the failing panels say so.
 */
export const EveryPanelState: Story = {
  args: {
    ...COMMON,
    panels: [
      { state: "loading" },
      { result: { ...INVOICED, value: null, previous: null } },
      { refusal: { code: "internal_error", correlation_id: CORRELATION_ID } },
      { refusal: { code: "forbidden", detail: "Ask an administrator for access to the invoice metrics.", correlation_id: CORRELATION_ID } },
      { result: INVOICED },
    ],
  },
};

/** The first tile's "What this counts" toggletip, opened. */
export const WhatThisCounts: Story = {
  args: { ...COMMON, panels: READY },
  play: async ({ canvas, userEvent }) => {
    const [first] = canvas.getAllByRole("button", { name: "What this counts" });
    if (first !== undefined) await userEvent.click(first);
  },
};

/** `describe_dashboard` itself still in flight: the whole page loads. */
export const PageLoading: Story = {
  args: { ...COMMON, description: { state: "loading" }, panels: [] },
  // A kept story renders the same markup, and its baseline holds these pixels (`visual-baselines.test.ts`).
  tags: ["no-baseline"],
};

/** A reader who may read none of the dashboard's metrics: the whole page is denied. */
export const PageDenied: Story = {
  args: {
    ...COMMON,
    description: { refusal: { code: "forbidden", detail: "You may read none of this dashboard's metrics.", correlation_id: CORRELATION_ID } },
    panels: [],
  },
};

/** `describe_dashboard` failed: the whole page is the error, with its correlation id. */
export const PageError: Story = {
  args: { ...COMMON, description: { refusal: { code: "internal_error", correlation_id: CORRELATION_ID } }, panels: [] },
};

/**
 * In its page: a `PageTemplate` carries the title, the summary, a status mark,
 * the one primary action and the tabs, and the dashboard drops its own title
 * (`titled={false}`). Its tiles keep the header's left edge inside the tab.
 */
export const InPage: Story = {
  args: { ...COMMON, panels: READY, titled: false },
  render: () => (
    <PageTemplate
      title={DESCRIPTION.title}
      breadcrumbs={[{ label: "Billing", href: "#billing" }]}
      status={{ label: "31 overdue", outcome: "bad" }}
      summary={DESCRIPTION.summary}
      primaryAction={{ label: "Set up an alert", href: "#alerts" }}
      tabs={[
        { label: "Overview", panel: <Dashboard {...COMMON} titled={false} description={{ ...DESCRIPTION, panels: DESCRIPTION.panels.slice(0, 4) }} panels={READY.slice(0, 4)} /> },
        {
          label: "Invoiced by quarter",
          panel: (
            <Dashboard {...COMMON} titled={false} description={{ ...DESCRIPTION, panels: DESCRIPTION.panels.slice(4) }} panels={READY.slice(4)} />
          ),
        },
      ]}
    />
  ),
};
