/**
 * `PageTemplate`: a page's frame under the app header. The breadcrumb, the
 * title with its status mark, the one-line summary, the page actions at the
 * right with exactly one filled button, and tabs with their counts. Read it at
 * a phone's width too: the actions wrap under the title. Story data is
 * synthetic.
 */

import { Column, Grid } from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ReactNode } from "react";

import { PageTemplate } from "../page-template.js";

const meta = {
  component: PageTemplate,
  title: "Shell/PageTemplate",
} satisfies Meta<typeof PageTemplate>;

export default meta;
type Story = StoryObj<typeof meta>;

const CRUMBS = [{ label: "Billing", href: "#billing" }];

/** A tab panel's content on Carbon's grid, as a page lays it out. */
const OnGrid = (props: { children: ReactNode }): ReactNode => (
  <Grid>
    <Column sm={4} md={8} lg={16}>
      {props.children}
    </Column>
  </Grid>
);

/** Every part: crumb, status, summary, actions and tabs with counts. */
export const WithTabs: Story = {
  args: {
    title: "Billing overview",
    breadcrumbs: CRUMBS,
    status: { label: "31 overdue", outcome: "bad" },
    summary: "What is owed, what is late and what came in this quarter.",
    primaryAction: { label: "Set up an alert", href: "#alerts" },
    secondaryActions: [{ label: "Export", href: "#export" }],
    tabs: [
      {
        label: "Overview",
        panel: (
          <OnGrid>
            <p className="cds--type-body-01">The overview panel.</p>
          </OnGrid>
        ),
      },
      {
        label: "Overdue invoices",
        count: 31,
        countLabel: "invoices",
        panel: (
          <OnGrid>
            <p className="cds--type-body-01">The overdue list.</p>
          </OnGrid>
        ),
      },
    ],
  },
};

/** No tabs: the content follows the header. */
export const WithContent: Story = {
  args: {
    title: "Invoice INV-2041",
    breadcrumbs: [...CRUMBS, { label: "Invoices", href: "#invoices" }],
    status: { label: "Paid", outcome: "good" },
    primaryAction: { label: "Send receipt", onClick: () => {} },
    children: (
      <Grid>
        <Column sm={4} md={8} lg={16}>
          <p className="cds--type-body-01">The invoice record.</p>
        </Column>
      </Grid>
    ),
  },
};

/** The least a page carries: its title and its content. */
export const TitleOnly: Story = {
  args: {
    title: "Settings",
    children: (
      <Grid>
        <Column sm={4} md={8} lg={16}>
          <p className="cds--type-body-01">The page's content.</p>
        </Column>
      </Grid>
    ),
  },
};
