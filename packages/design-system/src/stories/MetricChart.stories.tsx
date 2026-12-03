/**
 * `MetricChart`: a metric's series as a line and as bars, alone and cut by a
 * dimension, the same rows in the table view, and the states. A state renders
 * before a view applies, so one story per state covers both views
 * (`metric-chart.test.tsx` holds that). Read the table beside its chart: the
 * numbers must be the same ones.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import type { MetricResult } from "@yourfriendaaron/capability";
import { MetricChart } from "../metric-chart.js";

const meta = {
  component: MetricChart,
  title: "Metrics/MetricChart",
} satisfies Meta<typeof MetricChart>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

const EMPTY = {
  of: "overdue invoices",
  firstStep: "An invoice past its due date and still unpaid counts here.",
};

/** Synthetic: overdue invoices by month over two quarters. */
const BY_MONTH: MetricResult = {
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: {
    text: "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
    owner: "Finance operations",
    version: 1,
  },
  as_of: "2026-11-04T09:30:00.000Z",
  visibility: "asker",
  value: 41,
  previous: 36,
  series: [
    { bucket: "2026-05-01", value: 9 },
    { bucket: "2026-06-01", value: 12 },
    { bucket: "2026-07-01", value: 11 },
    { bucket: "2026-08-01", value: 14 },
    { bucket: "2026-09-01", value: 13 },
    { bucket: "2026-10-01", value: 16 },
  ],
};

const REGIONS: Record<string, string> = { emea: "EMEA", amer: "Americas", apac: "Asia Pacific" };
const DIMENSION = {
  name: "Region",
  label: (value: string | null): string => (value === null ? "No region" : (REGIONS[value] ?? "Other region")),
};

/** Synthetic: the same metric by quarter and region, with records holding no region. */
const BY_REGION: MetricResult = {
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: {
    text: "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
    owner: "Finance operations",
    version: 1,
  },
  as_of: "2026-11-04T09:30:00.000Z",
  visibility: "asker",
  value: 41,
  previous: 36,
  series: [
    { bucket: "2026-04-01", dimension: "emea", value: 12 },
    { bucket: "2026-04-01", dimension: "amer", value: 15 },
    { bucket: "2026-04-01", dimension: "apac", value: 7 },
    { bucket: "2026-04-01", dimension: null, value: 2 },
    { bucket: "2026-07-01", dimension: "emea", value: 14 },
    { bucket: "2026-07-01", dimension: "amer", value: 17 },
    { bucket: "2026-07-01", dimension: "apac", value: 8 },
    { bucket: "2026-07-01", dimension: null, value: 2 },
  ],
};

const COMMON = { grain: "month", empty: EMPTY, locale: "en-GB", timeZone: "Asia/Dubai" } as const;

export const Line: Story = {
  args: { ...COMMON, kind: "line", result: BY_MONTH },
};

export const Bar: Story = {
  args: { ...COMMON, kind: "bar", result: BY_MONTH },
};

/** One line per region; records holding no region are their own line, by name. */
export const LineByRegion: Story = {
  args: { ...COMMON, kind: "line", grain: "quarter", result: BY_REGION, dimension: DIMENSION },
};

export const BarByRegion: Story = {
  args: { ...COMMON, kind: "bar", grain: "quarter", result: BY_REGION, dimension: DIMENSION },
};

/** The same rows as `Line`, switched to the table. */
export const TableView: Story = {
  args: { ...COMMON, kind: "line", result: BY_MONTH, view: "table" },
};

/** The same rows as `BarByRegion`, switched to the table. */
export const TableViewByRegion: Story = {
  args: { ...COMMON, kind: "bar", grain: "quarter", result: BY_REGION, dimension: DIMENSION, view: "table" },
};

const STATUSES: Record<string, string> = { paid: "Paid", open: "Open", overdue: "Overdue", disputed: "Disputed" };
const TONES = { paid: "success", open: "neutral", overdue: "error", disputed: "caution" } as const;

/** A status dimension: each status in Carbon's support colour for it, the same on every chart. */
const STATUS = {
  name: "Status",
  label: (value: string | null): string => (value === null ? "No status" : (STATUSES[value] ?? "Other status")),
  tone: (value: string | null) => (value === null ? "neutral" : (TONES[value as keyof typeof TONES] ?? "neutral")),
} as const;

/** Synthetic: invoiced amount by month and status, in US dollars. */
const BY_STATUS: MetricResult = {
  label: "Invoiced by status",
  unit: "",
  better: "none",
  definition: {
    text: "The amount invoiced in each month, by the invoice's status today.",
    owner: "Finance operations",
    version: 1,
  },
  as_of: "2026-11-04T09:30:00.000Z",
  visibility: "asker",
  value: 2_412_000,
  previous: 2_188_000,
  series: (
    [
      ["2026-06-01", 352_000, 0, 18_000, 6_000],
      ["2026-07-01", 371_000, 0, 24_000, 0],
      ["2026-08-01", 349_000, 12_000, 31_000, 9_000],
      ["2026-09-01", 318_000, 46_000, 42_000, 14_000],
      ["2026-10-01", 205_000, 148_000, 38_000, 11_000],
      ["2026-11-01", 41_000, 236_000, 0, 0],
    ] as const
  ).flatMap(([bucket, paid, open, overdue, disputed]) => [
    { bucket, dimension: "paid", value: paid },
    { bucket, dimension: "open", value: open },
    { bucket, dimension: "overdue", value: overdue },
    { bucket, dimension: "disputed", value: disputed },
  ]),
};

const DOLLARS = { style: "currency", currency: "USD", notation: "compact" } as const;

/** Several chart kinds in the switch: stacked bars first, for statuses that are parts of one whole. */
export const StackedByStatus: Story = {
  args: { ...COMMON, kind: "stacked", kinds: ["stacked", "bar", "area"], result: BY_STATUS, dimension: STATUS, format: DOLLARS },
};

/** The same answer switched to its table: every amount in the chart's currency format. */
export const StackedByStatusTable: Story = {
  args: { ...StackedByStatus.args, view: "table" },
};

/** One series as an area at the small height, where tiles meet three to a row. */
export const SmallArea: Story = {
  args: { ...COMMON, kind: "area", kinds: ["area", "bar", "line"], size: "sm", result: BY_MONTH },
};

/** Synthetic: invoices approved each day over sixty days. */
const BY_DAY: MetricResult = {
  ...BY_MONTH,
  label: "Invoices approved",
  better: "up",
  series: Array.from({ length: 60 }, (_, index) => ({
    bucket: new Date(Date.UTC(2026, 8, 5 + index)).toISOString().slice(0, 10),
    value: 20 + ((index * 7) % 11) - (index % 7 === 5 || index % 7 === 6 ? 14 : 0),
  })),
};

/** Sixty days as bars: every day keeps its bar and tooltip, and the axis labels only as many days as its width fits. */
export const DailyBar: Story = {
  args: { ...COMMON, kind: "bar", grain: "day", result: BY_DAY },
};

export const Loading: Story = {
  args: { ...COMMON, kind: "line", state: { kind: "loading" } },
  // A kept story renders the same markup, and its baseline holds these pixels (`visual-baselines.test.ts`).
  tags: ["no-baseline"],
};

/** A series with no value in it: what would be here and how it comes about. */
export const Empty: Story = {
  args: { ...COMMON, kind: "line", result: { ...BY_MONTH, value: 0, previous: 0, series: [] } },
};

export const ErrorState: Story = {
  args: { ...COMMON, kind: "line", state: { kind: "error", correlationId: CORRELATION_ID } },
  // A kept story renders the same markup, and its baseline holds these pixels (`visual-baselines.test.ts`).
  tags: ["no-baseline"],
};

export const Denied: Story = {
  args: {
    ...COMMON,
    kind: "line",
    state: { kind: "denied", detail: "Ask an administrator for access to the invoice metrics." },
  },
  // A kept story renders the same markup, and its baseline holds these pixels (`visual-baselines.test.ts`).
  tags: ["no-baseline"],
};

/**
 * The label's "What this counts" toggletip, opened over the chart: the
 * definition, its owner and version, what the reader's count covers and when
 * it was true, in the reader's zone (`DSN-15`).
 */
export const WhatThisCounts: Story = {
  args: { ...COMMON, kind: "line", result: { ...BY_MONTH, visibility: "all" } },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "What this counts" }));
  },
};
