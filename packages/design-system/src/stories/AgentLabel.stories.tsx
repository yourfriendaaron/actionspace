/**
 * `AgentLabel` (`DSN-13`). View it in both themes: a label that washes out
 * against the dark surface fails the rule while still in the markup.
 * `InANarrowContainer` holds the chip to a column narrower than its text.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { AgentLabel } from "../disclosure.js";
import { Column, Grid, Stack, Tile } from "@carbon/react";

const meta = {
  component: AgentLabel,
  title: "Agent disclosure/AgentLabel",
} satisfies Meta<typeof AgentLabel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

/** The app supplies its own word where "AI" is too blunt to be useful. */
export const AppWording: Story = {
  args: { text: "Reviewed by an agent" },
};

/** In place, where `DSN-13` requires it: does it read as a label on this result? */
export const AtThePointOfTheResult: Story = {
  render: () => (
    <Tile>
      <Stack gap={3}>
        <Stack orientation="horizontal" gap={3}>
          <AgentLabel text="Written by an agent" />
          <strong>Result 2041</strong>
        </Stack>
        <p>
          The request was approved against the conditions the caller declared. A person can
          still change the outcome before it is applied.
        </p>
      </Stack>
    </Tile>
  ),
};

const reasoning = {
  reason: "It met the conditions the caller declared, and no other record was read.",
  correlationId: "cor_01HQX9K3M2N4P5R6S7T8V9W0X1",
};

/** The bare badge opening onto its reasoning, for a result that already says what was done. */
export const OpensOntoItsReasoning: Story = {
  args: { disclosure: reasoning },
};

/**
 * Three columns narrower than the chip's one line. The chip takes its column's
 * width, wraps and grows downward, so the line below starts under it; beside a
 * neighbour it keeps to its own cell; and in a column narrower than one word,
 * the word breaks rather than the chip crossing into the next column.
 */
export const InANarrowContainer: Story = {
  render: () => (
    <Grid narrow>
      <Column sm={2} md={2} lg={2}>
        <Stack gap={3}>
          <AgentLabel text="Assembled by an agent from your sent mail and your edits." />
          <strong>Writing sample</strong>
          <AgentLabel
            text="Assembled by an agent from your sent mail and your edits."
            disclosure={reasoning}
          />
          <p>The line below the chip.</p>
        </Stack>
      </Column>
      <Column sm={2} md={3} lg={3}>
        <Stack orientation="horizontal" gap={3}>
          <AgentLabel text="Reviewed by an agent, against the declared conditions" />
          <strong>Result 2041</strong>
        </Stack>
      </Column>
      <Column sm={1} md={1} lg={1}>
        <AgentLabel text="Reviewed by an agent" />
      </Column>
    </Grid>
  ),
};
