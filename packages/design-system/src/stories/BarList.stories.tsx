/**
 * `BarList`: named amounts with a bar each. A ranking in one hue, with links
 * to the records; a breakdown whose items are statuses, in Carbon's support
 * colours; and the empty state.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { BarList } from "../bar-list.js";

const meta = {
  component: BarList,
  title: "Metrics/BarList",
} satisfies Meta<typeof BarList>;

export default meta;
type Story = StoryObj<typeof meta>;

const DOLLARS = { style: "currency", currency: "USD", notation: "compact" } as const;
const EMPTY = { of: "overdue invoices", firstStep: "An invoice past its due date and unpaid counts here." };

/** Synthetic customers, ranked by what they owe past due. */
export const Ranking: Story = {
  args: {
    label: "Customers by overdue amount",
    empty: EMPTY,
    format: DOLLARS,
    locale: "en-GB",
    items: [
      { id: "harbor", label: "Harbor Logistics", meta: "6 invoices", value: 84_200, href: "#harbor" },
      { id: "kestrel", label: "Kestrel Foods", meta: "4 invoices", value: 61_750, href: "#kestrel" },
      { id: "lumen", label: "Lumen Health", meta: "3 invoices", value: 40_100, href: "#lumen" },
      { id: "orchid", label: "Orchid Retail", meta: "2 invoices", value: 22_900, href: "#orchid" },
      { id: "tidewater", label: "Tidewater Energy", meta: "1 invoice", value: 9_400, href: "#tidewater" },
    ],
  },
};

/** Outstanding by age: the order is the buckets', and colour carries how late. */
export const ByAge: Story = {
  args: {
    label: "Outstanding by age",
    empty: EMPTY,
    format: DOLLARS,
    locale: "en-GB",
    items: [
      { id: "current", label: "Not yet due", value: 912_000, tone: "neutral" },
      { id: "1-30", label: "1 to 30 days", value: 241_000, tone: "caution" },
      { id: "31-60", label: "31 to 60 days", value: 118_000, tone: "caution" },
      { id: "61-90", label: "61 to 90 days", value: 54_000, tone: "error" },
      { id: "90+", label: "Over 90 days", value: 37_000, tone: "error" },
    ],
  },
};

export const Empty: Story = {
  args: { label: "Customers by overdue amount", empty: EMPTY, items: [] },
};
