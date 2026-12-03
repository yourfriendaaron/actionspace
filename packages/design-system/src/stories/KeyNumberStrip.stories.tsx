/**
 * `KeyNumberStrip`: a page's headline numbers in one row on one layer, each a
 * `StatTile` drawn as a cell. The cells share the width and wrap one to a row
 * on a phone. Story data is synthetic.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import type { MetricResult } from "@yourfriendaaron/capability";

import { KeyNumberStrip } from "../key-number-strip.js";
import { StatTile } from "../stat-tile.js";

const meta = {
  component: KeyNumberStrip,
  title: "Metrics/KeyNumberStrip",
} satisfies Meta<typeof KeyNumberStrip>;

export default meta;
type Story = StoryObj<typeof meta>;

const AS_OF = "2026-11-04T09:30:00.000Z";
const EMPTY = { of: "invoices", firstStep: "An invoice issued in this period counts here." };
const COMMON = { empty: EMPTY, locale: "en-GB", timeZone: "Asia/Dubai" } as const;

const OVERDUE: MetricResult = {
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: { text: "Invoices not yet approved whose due date has passed.", owner: "Finance operations", version: 1 },
  as_of: AS_OF,
  visibility: "asker",
  value: 31,
  previous: 36,
  series: [],
};
const INVOICED: MetricResult = {
  label: "Invoiced amount",
  unit: "EUR",
  better: "up",
  definition: { text: "The total of the invoices issued in the period, before tax.", owner: "Finance operations", version: 1 },
  as_of: AS_OF,
  visibility: "asker",
  value: 184_250,
  previous: 171_900,
  series: [],
};
const PAID: MetricResult = {
  label: "Paid invoices",
  unit: "invoices",
  better: "up",
  definition: { text: "Invoices marked paid in the period.", owner: "Accounts receivable", version: 1 },
  as_of: AS_OF,
  visibility: "asker",
  value: 212,
  previous: 212,
  series: [],
};

/** Three numbers, each label a link to the records behind it. */
export const ThreeNumbers: Story = {
  args: {
    children: (
      <>
        <StatTile {...COMMON} result={OVERDUE} href="#overdue" />
        <StatTile {...COMMON} result={INVOICED} href="#invoiced" />
        <StatTile {...COMMON} result={PAID} href="#paid" />
      </>
    ),
  },
};

/** One cell still loading: the others stand. */
export const OneLoading: Story = {
  args: {
    children: (
      <>
        <StatTile {...COMMON} result={OVERDUE} />
        <StatTile {...COMMON} state={{ kind: "loading" }} />
      </>
    ),
  },
};
