/**
 * `ApprovalCard`: one staged act waiting on the person's word, inline where
 * the agent proposed it. Each story renders inside the app's announcer, as an
 * app does. Read `Pending` for the card with its preview, `Irreversible` for
 * the two-step approve, and the rest for each state it moves through.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { AnnouncerProvider } from "../announce.js";
import { ApprovalCard, type ApprovalCardProps } from "../approval-card.js";
import { DiffView } from "../diff-view.js";

const meta = {
  component: ApprovalCard,
  title: "Agent screens/ApprovalCard",
} satisfies Meta<typeof ApprovalCard>;

export default meta;
type Story = StoryObj<typeof meta>;

const inProvider = (props: ApprovalCardProps) => (
  <AnnouncerProvider>
    <ApprovalCard {...props} />
  </AnnouncerProvider>
);

const PREVIEW = (
  <DiffView
    label="Event description"
    before={["Where: Room 4B", "When: Thursday 10:00"].join("\n")}
    after={["Where: Room 2A", "When: Thursday 10:00", "Lunch is provided."].join("\n")}
  />
);

const BASE: ApprovalCardProps = {
  title: "Update the event for 12 people",
  consequence: "Everyone invited gets an updated invitation with the new room.",
  approveLabel: "Update event",
  denyLabel: "Don't update",
  state: "pending",
  onApprove: () => {},
  onDeny: () => {},
};

const PENDING: ApprovalCardProps = { ...BASE, children: PREVIEW };

/** Waiting on the person, with the change it will make. */
export const Pending: Story = { args: PENDING, render: () => inProvider(PENDING) };

const IRREVERSIBLE: ApprovalCardProps = {
  ...BASE,
  title: "Send this reply to 3 people",
  consequence: "Ada, Alan and Grace receive the reply from your address. A sent email cannot be recalled.",
  approveLabel: "Send reply",
  denyLabel: "Don't send",
  irreversible: true,
};

/** An act that cannot be undone: approve asks for a second press. */
export const Irreversible: Story = { args: IRREVERSIBLE, render: () => inProvider(IRREVERSIBLE) };

const WORKING: ApprovalCardProps = { ...PENDING, state: "working" };

/** Approved and running: both buttons held, the act in progress. */
export const Working: Story = { args: WORKING, render: () => inProvider(WORKING) };

const FAILED: ApprovalCardProps = {
  ...PENDING,
  state: "failed",
  outcome: "The calendar did not accept the change. Nothing was sent; try again.",
};

/** It did not go through: the proposal and both buttons stay, the error above them. */
export const Failed: Story = { args: FAILED, render: () => inProvider(FAILED) };

const APPROVED: ApprovalCardProps = { ...PENDING, state: "approved", outcome: "Updated. 12 people have the new room." };

/** Done: one row with what happened. */
export const Approved: Story = { args: APPROVED, render: () => inProvider(APPROVED) };

const DENIED: ApprovalCardProps = { ...PENDING, state: "denied", outcome: "Not updated. The event is unchanged." };

/** Declined: one row saying nothing was done. */
export const Denied: Story = { args: DENIED, render: () => inProvider(DENIED) };

const SUPERSEDED: ApprovalCardProps = { ...PENDING, state: "superseded" };

/** A newer version of the act replaced this one: no buttons, so it can never act. */
export const Superseded: Story = { args: SUPERSEDED, render: () => inProvider(SUPERSEDED) };
