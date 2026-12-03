/**
 * `Toast`: Carbon's toast, silent itself (`aria-live="off"`) and announced
 * once through the app's `AnnouncerProvider` (`DSN-24`). Each story renders
 * inside a provider, as an app does. Read the copy: the title is the
 * outcome, the subtitle what follows from it.
 */

import { Button } from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState, type ReactNode } from "react";
import { AnnouncerProvider, Toast, type ToastProps } from "../announce.js";

const meta = {
  component: Toast,
  title: "Feedback/Toast",
} satisfies Meta<typeof Toast>;

export default meta;
type Story = StoryObj<typeof meta>;

const inProvider = (props: ToastProps) => (
  <AnnouncerProvider>
    <Toast {...props} />
  </AnnouncerProvider>
);

const SENT: ToastProps = {
  kind: "success",
  title: "Invoice sent.",
  subtitle: "The client has it now.",
};

/** The outcome of the person's own act. */
export const Success: Story = {
  args: SENT,
  render: () => inProvider(SENT),
};

const COULD_NOT: ToastProps = {
  kind: "error",
  title: "The invoice was not sent.",
  subtitle: "Nothing was charged. Try again in a moment.",
};

/** A failure the person can act on, said as what they can do (`DSN-15`). */
export const Failure: Story = {
  args: COULD_NOT,
  render: () => inProvider(COULD_NOT),
};

const MOVED: ToastProps = {
  kind: "success",
  title: "Moved the review to Thursday.",
  action: { label: "Undo", onClick: () => {} },
  timeout: 10_000,
};

/** An outcome the person can take back: its action closes it, and its timer holds while they point at it or focus is in it. */
export const WithAnAction: Story = {
  args: MOVED,
  render: () => inProvider(MOVED),
};

/** Presses the toast's action, as the person does. */
const pressAction: NonNullable<Story["play"]> = async ({ canvas, userEvent }) => {
  await userEvent.click(await canvas.findByRole("button", { name: "Undo" }));
};

const UNDOING: ToastProps = {
  ...MOVED,
  // A request the app is still deciding.
  action: { label: "Undo", busyLabel: "Undoing…", onClick: () => new Promise<never>(() => {}) },
};

/** Its action's request running: the toast holds open, its button reads the busy label and takes no second press. */
export const WithAnActionRunning: Story = {
  args: UNDOING,
  render: () => inProvider(UNDOING),
  play: pressAction,
};

const UNDO_REFUSED: ToastProps = {
  ...MOVED,
  // A refusal as the API sends it: the toast reads its code's sentence, never its detail.
  action: { label: "Undo", onClick: () => Promise.reject(Object.assign(new Error("upstream 503"), { code: "service_unavailable" })) },
};

/** Its action refused: the same toast says what did not go through and why, and offers the action again. */
export const WithAnActionRefused: Story = {
  args: UNDO_REFUSED,
  render: () => inProvider(UNDO_REFUSED),
  play: async (context) => {
    await pressAction(context);
    await context.canvas.findByText("Undo did not go through.");
  },
};

const DRAFTED: ToastProps = {
  kind: "info",
  title: "Draft saved.",
};

/** A screen that clears its toast (Back) turns `open` false: the toast plays its exit before `onClose`, instead of vanishing. */
function ClearedOnBack(): ReactNode {
  const [open, setOpen] = useState(true);
  return (
    <AnnouncerProvider>
      <Button kind="secondary" size="sm" onClick={() => setOpen(false)}>
        Back
      </Button>
      <Toast {...DRAFTED} open={open} />
    </AnnouncerProvider>
  );
}

/** Cleared by its screen: Back turns `open` false and the toast leaves through its exit. */
export const ClearedByItsScreen: Story = {
  args: DRAFTED,
  render: () => <ClearedOnBack />,
};
