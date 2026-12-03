/**
 * `StatTile`: the value and its change, coloured by whether the move is good
 * news for the metric, and the states. Read the change for its words as well
 * as its colour: the words must say which way it moved.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import type { MetricResult } from "@yourfriendaaron/capability";
import { Sparkline } from "../sparkline.js";
import { StatTile } from "../stat-tile.js";

const meta = {
  component: StatTile,
  title: "Metrics/StatTile",
} satisfies Meta<typeof StatTile>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

const EMPTY = {
  of: "invoiced amount",
  firstStep: "An invoice issued in this period counts here.",
};

/** Synthetic: fewer overdue invoices than the previous quarter, which is good news. */
const OVERDUE: MetricResult = {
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
  value: 31,
  previous: 36,
  series: [],
};

const COMMON = { empty: EMPTY, locale: "en-GB", timeZone: "Asia/Dubai" } as const;

/** Down, and down is better: the good-news tag. */
export const Better: Story = {
  args: { ...COMMON, result: OVERDUE },
};

/** Up, and down is better: the bad-news tag. */
export const Worse: Story = {
  args: { ...COMMON, result: { ...OVERDUE, value: 41 } },
};

/** A metric with no better direction takes the neutral tag whichever way it moves. */
export const NoBetterDirection: Story = {
  args: { ...COMMON, result: { ...OVERDUE, label: "Invoices issued", better: "none", value: 120, previous: 104 } },
};

/** Synthetic: the amount collected over twelve months, in US dollars. */
const COLLECTED: MetricResult = {
  label: "Collected",
  unit: "",
  better: "up",
  definition: { text: "Payments received against invoices, by the day they cleared.", owner: "Finance operations", version: 1 },
  as_of: "2026-11-04T09:30:00.000Z",
  visibility: "asker",
  value: 4_112_400,
  previous: 3_874_000,
  series: [298, 305, 331, 312, 340, 352, 338, 361, 349, 372, 368, 386].map((thousands, month) => ({
    bucket: `${String(month < 2 ? 2025 : 2026)}-${String(((month + 10) % 12) + 1).padStart(2, "0")}-01`,
    value: thousands * 1000,
  })),
};

/** A currency in compact notation, with its trend under it: the key-number strip's cell. */
export const CurrencyWithTrend: Story = {
  args: {
    ...COMMON,
    result: COLLECTED,
    format: { style: "currency", currency: "USD", notation: "compact" },
    trend: <Sparkline result={COLLECTED} />,
  },
};

export const NoChange: Story = {
  args: { ...COMMON, result: { ...OVERDUE, value: 36 } },
};

/** Nothing to compare with: no change line. */
export const NoPrevious: Story = {
  args: { ...COMMON, result: { ...OVERDUE, previous: null } },
};

export const Loading: Story = {
  args: { ...COMMON, state: { kind: "loading" } },
  // A kept story renders the same markup, and its baseline holds these pixels (`visual-baselines.test.ts`).
  tags: ["no-baseline"],
};

/** A sum over no invoices has no value. */
export const Empty: Story = {
  args: {
    ...COMMON,
    result: {
      label: "Invoiced amount",
      unit: "EUR",
      better: "up",
      definition: { text: "The total of the invoices issued in the period, before tax.", owner: "Finance operations", version: 1 },
      as_of: "2026-11-04T09:30:00.000Z",
      visibility: "asker",
      value: null,
      previous: null,
      series: [],
    },
  },
};

export const ErrorState: Story = {
  args: { ...COMMON, state: { kind: "error", correlationId: CORRELATION_ID } },
  // A kept story renders the same markup, and its baseline holds these pixels (`visual-baselines.test.ts`).
  tags: ["no-baseline"],
};

export const Denied: Story = {
  args: {
    ...COMMON,
    state: { kind: "denied", detail: "Ask an administrator for access to the invoice metrics." },
  },
};

/**
 * The label's "What this counts" toggletip, opened: the definition, its owner
 * and version, what the reader's count covers and when it was true, in the
 * reader's zone. The one place the tile says when (`DSN-15`).
 */
export const WhatThisCounts: Story = {
  args: { ...COMMON, result: OVERDUE },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "What this counts" }));
  },
};
