/**
 * `Collapse`: the region an expand/collapse control opens, growing and
 * shrinking to its content over Carbon's `$duration-moderate-01` (`DSN-22`).
 * It is open on its first render, so it draws open with no motion; press
 * the control to close it and again to open it. Its reminder menu opens
 * past the region's edge, unclipped, once the region is still.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { Button, Dropdown } from "@carbon/react";
import { ChevronDown, ChevronUp } from "@carbon/react/icons/index.js";
import { useState } from "react";
import { Collapse } from "../collapse.js";

const meta = {
  component: Collapse,
  title: "Layout/Collapse",
} satisfies Meta<typeof Collapse>;

export default meta;
type Story = StoryObj<typeof meta>;

const REMINDERS = ["7 days before it is due", "On the due date", "7 days after it is due", "Never"];

/** An invoice's payment terms behind their control, as a record page shows a secondary section. */
function PaymentTerms(props: { initial: boolean }) {
  const [open, setOpen] = useState(props.initial);
  return (
    <>
      <Button
        kind="ghost"
        renderIcon={open ? ChevronUp : ChevronDown}
        aria-expanded={open}
        aria-controls="payment-terms"
        onClick={() => setOpen((current) => !current)}
      >
        Payment terms
      </Button>
      <Collapse id="payment-terms" open={open}>
        <p>Net 30 from the invoice date.</p>
        <p>Paid by bank transfer to the account on the invoice.</p>
        <div style={{ maxInlineSize: "20rem", paddingBlock: "1rem" }}>
          <Dropdown
            id="reminder"
            size="sm"
            titleText="Reminder"
            label="Reminder"
            items={REMINDERS}
            initialSelectedItem={REMINDERS[0]}
          />
        </div>
      </Collapse>
    </>
  );
}

/** Open on its first render, with no motion; the control closes and opens it. */
export const OpenWithItsControl: Story = {
  args: { id: "payment-terms", open: true, children: "Net 30" },
  render: () => <PaymentTerms initial />,
};
