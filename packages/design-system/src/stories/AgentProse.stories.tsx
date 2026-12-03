/**
 * `AgentProse`: a model's reply in GitHub-flavoured Markdown, rendered as
 * elements and never as HTML (`DSN-27`). Read `Reply` for everyday prose,
 * `GitHubMarkdown` for tables, task lists, strikethrough, quotes, bare links,
 * images and footnotes (its table is wider than a phone, so it scrolls in its
 * own group at 375 px), `HeadingLevels` for headings at the level the page
 * sets, and `Refused` for what renders as plain text: HTML and a link outside
 * the protocol allowlist.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { AgentProse } from "../agent-text.js";

const meta = {
  component: AgentProse,
  title: "Agent text/AgentProse",
} satisfies Meta<typeof AgentProse>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Everyday prose: a heading as styled text, emphasis, lists, code and a link. */
export const Reply: Story = {
  args: {
    text: [
      "## What I did",
      "I sent **three** reminders and left the *disputed* invoice alone.",
      "",
      "- Invoice `INV-1042`, due 1 March",
      "- Invoice `INV-1043`, due 4 March",
      "",
      "1. Review the dispute",
      "2. Confirm the credit note",
      "",
      "The list is on [the billing page](https://billing.example.com/invoices).",
    ].join("\n"),
  },
};

/** The GitHub additions: a table wider than a phone, tasks, strikethrough, a quote, bare links, an image and a footnote. */
export const GitHubMarkdown: Story = {
  args: {
    text: [
      "| Invoice | Customer | Issued | Due | Amount | Status |",
      "| :-- | :-- | :-- | :-- | --: | :-: |",
      "| INV-1042 | Northwind Traders | 1 February | 1 March | 1,240.00 | Overdue |",
      "| INV-1043 | Contoso Pharmaceuticals | 4 February | 4 March | 86.50 | Disputed |",
      "",
      "- [x] Sent ~~two~~ three reminders[^1]",
      "- [ ] Confirm the credit note",
      "",
      "> The customer says the March invoice was paid by card.",
      "",
      "Statements are at https://billing.example.com/statements, or write to billing@example.com.",
      "",
      "![Overdue invoices by week](https://cdn.example.com/charts/overdue.png)",
      "",
      "3. Third step, numbered from three",
      "4. Fourth step",
      "",
      "[^1]: Each one by email, a week apart.",
    ].join("\n"),
  },
};

/** Headings as real heading elements: the reply's top heading takes the page's level 3. */
export const HeadingLevels: Story = {
  args: {
    headingLevel: 3,
    text: ["# Summary", "Two invoices are overdue.", "", "## Next steps", "Confirm the credit note."].join("\n"),
  },
};

/** HTML and a script link in a reply render as the text they are. */
export const Refused: Story = {
  args: {
    text: 'Click <b onclick="steal()">here</b> or [this link](javascript:steal%28%29).',
  },
};
