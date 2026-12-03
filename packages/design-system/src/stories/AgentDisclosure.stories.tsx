/**
 * `AgentDisclosure` (`DSN-13`). `NoConsoleYet` and `WithAuditConsole` cover the
 * audit record with and without a console, so the linked shape is reviewed too.
 * `OpenOntoTheReasoning` and `OpenOntoTheSources` are the popover open, the
 * two baselines that hold its layout and the copy link's face.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { AgentDisclosure, Reasoning } from "../disclosure.js";
import { AILabel, Stack, Tile } from "@carbon/react";

const meta = {
  component: AgentDisclosure,
  title: "Agent disclosure/AgentDisclosure",
} satisfies Meta<typeof AgentDisclosure>;

export default meta;
type Story = StoryObj<typeof meta>;

const base = {
  decision: "Approved the request",
  reason: "It met the conditions the caller declared, and no other record was read.",
  correlationId: "cor_01HQX9K3M2N4P5R6S7T8V9W0X1",
};

/** No console: the audit record is the copy link alone. */
export const NoConsoleYet: Story = {
  args: base,
};

/** What it renders once an audit console exists to link into. */
export const WithAuditConsole: Story = {
  args: { ...base, auditConsoleUrl: "https://console.example.com" },
};

/** The app supplies its own word where "AI" is too blunt to be useful. */
export const AppWording: Story = {
  args: { ...base, text: "Reviewed by an agent" },
};

/** The closed row with a long reason behind it: the capture shows the row, and the reason waits in the popover until it opens. */
export const LongReason: Story = {
  args: {
    ...base,
    reason:
      "Three of the four declared conditions were satisfied directly, the fourth was satisfied by an earlier record the request named, and the one field that did not match was outside the tolerance the rule allows. Approving rather than escalating kept the request on its original schedule.",
  },
};

/**
 * The popover open on first paint, which the component never is: Carbon's
 * `AILabel` takes `defaultOpen` and the package's own popover body, with the
 * props `AgentDisclosure` gives it.
 */
export const OpenOntoTheReasoning: Story = {
  args: base,
  render: () => (
    <AILabel
      className="as-ds-agent-label"
      aiText="AI"
      textLabel={base.decision}
      kind="inline"
      size="sm"
      autoAlign
      defaultOpen
    >
      <Reasoning
        reason={base.reason}
        correlationId={base.correlationId}
        auditConsoleUrl="https://console.example.com"
      />
    </AILabel>
  ),
};

const sources = [
  { title: "Annual report 2026", url: "https://www.example.com/reports/2026" },
  { title: "Filing 10-K", url: "http://sec.example.org/filing/10k" },
];

/** The reason with the pages it rests on, opened so the list's layout is the baseline. */
export const OpenOntoTheSources: Story = {
  args: { ...base, sources },
  render: () => (
    <AILabel
      className="as-ds-agent-label"
      aiText="AI"
      textLabel={base.decision}
      kind="inline"
      size="sm"
      autoAlign
      defaultOpen
    >
      <Reasoning
        reason={base.reason}
        correlationId={base.correlationId}
        auditConsoleUrl="https://console.example.com"
        sources={sources}
      />
    </AILabel>
  ),
};

/** In place: judge whether it sits quietly beside the result until wanted. */
export const InContext: Story = {
  // `args` too: the story type requires the component's required props.
  args: base,
  render: () => (
    <Tile>
      <Stack gap={4}>
        <strong>Result 2041</strong>
        <p>Approved, and the outcome recorded against the request.</p>
        <AgentDisclosure {...base} text="Decided by an agent" />
      </Stack>
    </Tile>
  ),
};
