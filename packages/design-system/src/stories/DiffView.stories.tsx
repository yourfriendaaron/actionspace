/**
 * `DiffView`: the before and after of what an agent will change, a summary
 * over its lines. Read `EventDescription` for the folds around a change,
 * `NoChanges` for the summary alone, and `LongLines` at a phone's width: a
 * line wraps rather than scrolling sideways.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { DiffView } from "../diff-view.js";

const meta = {
  component: DiffView,
  title: "Agent screens/DiffView",
} satisfies Meta<typeof DiffView>;

export default meta;
type Story = StoryObj<typeof meta>;

const BEFORE = [
  "Quarterly planning",
  "",
  "Where: Room 4B",
  "When: Thursday 10:00",
  "Who: finance and operations",
  "",
  "Agenda",
  "1. Last quarter's numbers",
  "2. Hiring plan",
  "3. Budget for the offsite",
  "4. Open questions",
  "",
  "Bring your team's forecast.",
].join("\n");

const AFTER = [
  "Quarterly planning",
  "",
  "Where: Room 2A",
  "When: Thursday 10:00",
  "Who: finance and operations",
  "",
  "Agenda",
  "1. Last quarter's numbers",
  "2. Hiring plan",
  "3. Budget for the offsite",
  "4. Open questions",
  "",
  "Bring your team's forecast.",
  "Lunch is provided.",
].join("\n");

/** One line replaced and one added, with the unchanged run between them folded. */
export const EventDescription: Story = {
  args: { label: "Event description", before: BEFORE, after: AFTER },
};

/** Nothing would change: the summary says so and every line folds. */
export const NoChanges: Story = {
  args: { label: "Event description", before: BEFORE, after: BEFORE },
};

/** A line longer than the view wraps, a long word included. */
export const LongLines: Story = {
  args: {
    label: "Reply text",
    before: "Thanks, I will look at it tomorrow.",
    after:
      "Thanks for sending this over. I have read the contract and the only change I need is in section 4, where the notice period should be thirty days rather than fourteen. https://contracts.example.com/agreements/2026/acme-master-services-agreement-v3",
    context: 1,
  },
};
