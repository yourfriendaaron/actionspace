/**
 * `ScreenState`: `DSN-09`'s six and `DSN-15`'s conflict, one story each, and `TheSix` as the grid a
 * reviewer reads. Review the copy: `Frozen` and `OverLimit` must not read as
 * the reader's fault, and `Empty` must say what to do next. Fix copy in `states.tsx`.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { Stack } from "@carbon/react";
import { ApiError } from "../app/api.js";
import { ErrorState as AppErrorState } from "../app/states.js";
import { ScreenState } from "../states.js";

const meta = {
  component: ScreenState,
  title: "States/ScreenState",
} satisfies Meta<typeof ScreenState>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

export const Loading: Story = {
  args: { state: { kind: "loading" } },
};

/** Both required halves: what would be here, and how to create the first one. */
export const Empty: Story = {
  args: {
    state: {
      kind: "empty",
      of: "capabilities",
      firstStep: "Publish a capability and it appears here.",
    },
  },
};

/** `403`. Who grants access is an app fact, so it arrives as `detail`. */
export const Denied: Story = {
  args: {
    state: {
      kind: "denied",
      detail: "Ask an administrator to grant you the reader scope.",
    },
  },
};

/** The id truncated on the page, whole on the clipboard, never in an accessible name. */
export const ErrorState: Story = {
  args: { state: { kind: "error", correlationId: CORRELATION_ID } },
};

/** With the app's own line about what failed, beside the id. */
export const ErrorWithDetail: Story = {
  args: {
    state: {
      kind: "error",
      correlationId: CORRELATION_ID,
      detail: "The change could not be saved.",
    },
  },
};

/** `423`. Read for tone: deliberate, temporary, and not the reader's mistake. */
export const Frozen: Story = {
  args: { state: { kind: "frozen" } },
};

/** `429`, under a minute; the seconds are `API-17`'s `Retry-After`. */
export const OverLimit: Story = {
  args: { state: { kind: "overLimit", retryAfterSeconds: 45 } },
};

/** `429` again, past a minute, where the wording rounds up rather than down. */
export const OverLimitMinutes: Story = {
  args: { state: { kind: "overLimit", retryAfterSeconds: 90 } },
};

/** `409 conflict` on a version check: re-read and confirm again (`DSN-15`). Read it for tone: nobody's mistake. */
export const Conflict: Story = {
  args: { state: { kind: "conflict", code: "conflict" }, onReread: () => {} },
};

/** A refusal's raw detail never shows: its code's sentence does (`DSN-15`). */
export const ErrorFromRefusal: Story = {
  args: {
    state: {
      kind: "error",
      correlationId: CORRELATION_ID,
      code: "invalid_input",
      detail: "body.lines[2].amount: expected number, received string",
    },
  },
};

/** The app's `ErrorState` on a server fault with the screen's retry wired: Try again starts on the notification's left edge. */
export const ErrorWithRetry: Story = {
  args: { state: { kind: "error", correlationId: CORRELATION_ID } },
  render: () => (
    <AppErrorState
      error={new ApiError({ status: 500, code: "internal_error", title: "Internal error", correlationId: CORRELATION_ID })}
      onRetry={() => {}}
    />
  ),
};

/** All six on one screen. */
export const TheSix: Story = {
  // `args` too: the story type requires the component's required props.
  args: { state: { kind: "loading" } },
  render: () => (
    <Stack gap={5}>
      <ScreenState state={{ kind: "loading" }} />
      <ScreenState
        state={{
          kind: "empty",
          of: "capabilities",
          firstStep: "Publish a capability and it appears here.",
        }}
      />
      <ScreenState
        state={{ kind: "denied", detail: "Ask an administrator to grant you the reader scope." }}
      />
      <ScreenState state={{ kind: "error", correlationId: CORRELATION_ID }} />
      <ScreenState state={{ kind: "frozen" }} />
      <ScreenState state={{ kind: "overLimit", retryAfterSeconds: 45 }} />
    </Stack>
  ),
};
