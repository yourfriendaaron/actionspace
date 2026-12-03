/**
 * `TitledTile`: one block on its own layer, a hairline under its header. The
 * aside holds a compact control at the header's right, never the tile's
 * width. Story data is synthetic.
 */

import { ContentSwitcher, Link, Switch } from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";

import { TitledTile } from "../titled-tile.js";

const meta = {
  component: TitledTile,
  title: "Layout/TitledTile",
} satisfies Meta<typeof TitledTile>;

export default meta;
type Story = StoryObj<typeof meta>;

const BODY = <p className="cds--type-body-01">Invoices issued this quarter, before tax.</p>;

/** A title and its body. */
export const Plain: Story = {
  args: { title: <p className="cds--type-heading-compact-02">Invoiced amount</p>, children: BODY },
};

/** A compact mode switch in the header: the switch keeps its own width. */
export const WithSwitch: Story = {
  args: {
    title: <p className="cds--type-heading-compact-02">Invoiced amount</p>,
    aside: (
      <ContentSwitcher size="sm" selectedIndex={0} onChange={() => {}}>
        <Switch name="chart" text="Chart" />
        <Switch name="table" text="Table" />
      </ContentSwitcher>
    ),
    children: BODY,
  },
};

/** A link in the header, to the records the tile summarises. */
export const WithLink: Story = {
  args: {
    title: <p className="cds--type-heading-compact-02">Overdue invoices</p>,
    aside: <Link href="#overdue">View all</Link>,
    children: BODY,
  },
};
