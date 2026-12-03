/**
 * `DiagnosticIdentifier`, `DSN-07`'s diagnostic exception: the id elided in the
 * middle with the copy affordance beside it. It adds no colour of its own, so a
 * theme that washes it out is a Carbon finding.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { Stack, Tile } from "@carbon/react";
import { DiagnosticIdentifier, type DiagnosticIdentifierConfig } from "../diagnostic-identifier.js";

const meta = {
  component: DiagnosticIdentifier,
  title: "Diagnostic identifier/DiagnosticIdentifier",
} satisfies Meta<typeof DiagnosticIdentifier>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

const ELIDED: DiagnosticIdentifierConfig = {
  label: "correlation id",
  behaviour: { mode: "elided" },
};

/** The default surface: a long id, middle-elided, whole on the clipboard. */
export const Default: Story = {
  args: { value: CORRELATION_ID, config: ELIDED },
};

/** A short id fits within the edge, so nothing is elided. */
export const ShortIdentifier: Story = {
  args: { value: "cor_01HQX9", config: ELIDED },
};

/** `behaviour.mode: "full"`: a deliberate choice; the copy is unchanged. */
export const FullDisplay: Story = {
  args: {
    value: CORRELATION_ID,
    config: { label: "correlation id", behaviour: { mode: "full" } },
  },
};

/** With a console base: the record link sits beside the id, never replacing it. */
export const ConfiguredSurface: Story = {
  args: {
    value: CORRELATION_ID,
    config: {
      label: "audit record id",
      route: { auditConsoleBaseUrl: "https://console.example.com" },
      behaviour: { mode: "elided" },
    },
  },
};

/** As the error state shows it: below the message, not inside the notification. */
export const WithTheErrorMessage: Story = {
  args: { value: CORRELATION_ID, config: ELIDED },
  render: () => (
    <Tile>
      <Stack gap={3}>
        <p>Something went wrong.</p>
        <p>Quote this id if you ask for help:</p>
        <DiagnosticIdentifier value={CORRELATION_ID} config={ELIDED} />
      </Stack>
    </Tile>
  ),
};

/**
 * Inside a vertical `Stack`, a grid that stretches its items: the copy control
 * and the record link stay beside the id rather than spreading across the row.
 */
export const InAVerticalStack: Story = {
  args: { value: CORRELATION_ID, config: ELIDED },
  render: () => (
    <Stack gap={5}>
      <DiagnosticIdentifier value={CORRELATION_ID} config={ELIDED} />
      <DiagnosticIdentifier
        value={CORRELATION_ID}
        config={{
          label: "audit record id",
          route: { auditConsoleBaseUrl: "https://console.example.com" },
          behaviour: { mode: "elided" },
        }}
      />
      <DiagnosticIdentifier
        value={CORRELATION_ID}
        config={{ label: "correlation id", behaviour: { mode: "full" } }}
      />
    </Stack>
  ),
};
