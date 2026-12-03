/**
 * `useTwoStepConfirm` (GUIDE "Two-step confirm", `DSN-16`): one Carbon
 * `Button` that arms on the first press and confirms on the second, and a
 * "Keep it" button beside it that backs out through the hook's `cancel()`.
 * Keep it is drawn from the start, so nothing appears or moves between the
 * two presses, and it is never disabled: a Tab from the armed confirm blurs
 * it and disarms it, and a button disabled under focus would drop focus to
 * the page.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { Button, Stack } from "@carbon/react";
import type { ReactNode } from "react";
import { useTwoStepConfirm } from "../two-step-confirm.js";

interface DiscardChangesProps {
  /** How long the armed confirm waits; the default window unless given. */
  windowMs?: number;
}

/** A record editor's discard: the confirm, Keep it beside it, and the status line. */
function DiscardChanges(props: DiscardChangesProps): ReactNode {
  const confirm = useTwoStepConfirm(
    {
      label: "Discard changes",
      confirmLabel: "Confirm discard",
      armedStatus: "Press Confirm discard again to lose your changes, or Keep it.",
    },
    { onConfirm: () => {}, ...(props.windowMs === undefined ? {} : { windowMs: props.windowMs }) },
  );
  return (
    <Stack orientation="horizontal" gap={3}>
      {/* Keep it first, so the confirm's change of text moves nothing after it. */}
      <Button kind="ghost" onClick={confirm.cancel}>
        Keep it
      </Button>
      <Button kind="danger--tertiary" {...confirm.buttonProps} />
      <span className="cds--visually-hidden" {...confirm.statusProps} />
    </Stack>
  );
}

const meta = {
  component: DiscardChanges,
  title: "Forms/TwoStepConfirm",
} satisfies Meta<typeof DiscardChanges>;

export default meta;
type Story = StoryObj<typeof meta>;

/** At rest: the act, with Keep it beside it. */
export const WithKeepIt: Story = {
  args: {},
};

/**
 * Armed by its first press: the button reads its confirm, Keep it backs out.
 * Held armed for a minute so the capture never races the window.
 */
export const Armed: Story = {
  args: { windowMs: 60_000 },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Discard changes" }));
    await canvas.findByRole("button", { name: "Confirm discard" });
  },
};
