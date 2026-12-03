/**
 * `Sparkline`: a metric's series as a small single-hue area, the trend under
 * a key number. A rising series and a falling one; a cut series is refused
 * (`sparkline.test.tsx`).
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import type { MetricResult } from "@yourfriendaaron/capability";
import { Sparkline } from "../sparkline.js";

const meta = {
  component: Sparkline,
  title: "Metrics/Sparkline",
} satisfies Meta<typeof Sparkline>;

export default meta;
type Story = StoryObj<typeof meta>;

const MONTHS = ["2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"];

/** Synthetic: twelve months of one metric. */
function monthly(label: string, values: readonly number[]): MetricResult {
  return {
    label,
    unit: "days",
    better: "down",
    definition: { text: "Average days from an invoice's issue to its payment.", owner: "Finance operations", version: 1 },
    as_of: "2026-11-04T09:30:00.000Z",
    visibility: "asker",
    value: values.at(-1) ?? null,
    previous: values.at(-2) ?? null,
    series: MONTHS.map((month, index) => ({ bucket: `${month}-01`, value: values[index] ?? null })),
  };
}

export const Rising: Story = {
  args: { result: monthly("Collected", [298, 305, 331, 312, 340, 352, 338, 361, 349, 372, 368, 386]) },
};

export const Falling: Story = {
  args: { result: monthly("Days sales outstanding", [52, 50, 51, 49, 47, 46, 47, 45, 44, 43, 42, 41]) },
};
