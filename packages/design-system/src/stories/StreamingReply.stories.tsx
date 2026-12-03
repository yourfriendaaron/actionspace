/**
 * `StreamingReply`: the agent's reply as it streams in, announced at its
 * edges and never per token. Each story renders inside the app's announcer,
 * as an app does. Read `Streaming` for the caret and the Stop button, and
 * `Stopped` and `Failed` for the partial text that stays.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { AnnouncerProvider } from "../announce.js";
import { StreamingReply, type StreamingReplyProps } from "../streaming-reply.js";

const meta = {
  component: StreamingReply,
  title: "Agent screens/StreamingReply",
} satisfies Meta<typeof StreamingReply>;

export default meta;
type Story = StoryObj<typeof meta>;

const inProvider = (props: StreamingReplyProps) => (
  <AnnouncerProvider>
    <StreamingReply {...props} />
  </AnnouncerProvider>
);

const PARTIAL = [
  "Hi Ada,",
  "",
  "Thanks for the invoice. I checked it against the purchase order and two lines",
].join("\n");

const WHOLE = [
  "Hi Ada,",
  "",
  "Thanks for the invoice. I checked it against the purchase order and two lines differ:",
  "",
  "- **Line 3** bills 12 hours; the order covers 10.",
  "- **Line 5** is a travel cost the order does not include.",
  "",
  "Could you send a corrected invoice? Everything else matches.",
].join("\n");

const STREAMING: StreamingReplyProps = { label: "Draft reply", text: PARTIAL, status: "streaming", onStop: () => {} };

/** Text arriving: the caret at its end, the Stop button under it. */
export const Streaming: Story = { args: STREAMING, render: () => inProvider(STREAMING) };

const STARTED: StreamingReplyProps = { label: "Draft reply", text: "", status: "streaming", onStop: () => {} };

/** The first moment, before any text: the caret alone. */
export const Started: Story = { args: STARTED, render: () => inProvider(STARTED) };

const COMPLETE: StreamingReplyProps = { label: "Draft reply", text: WHOLE, status: "complete" };

/** The whole reply, with no caret and no Stop. */
export const Complete: Story = { args: COMPLETE, render: () => inProvider(COMPLETE) };

const STOPPED: StreamingReplyProps = { label: "Draft reply", text: PARTIAL, status: "stopped" };

/** Stopped by the person: what was written stays. */
export const Stopped: Story = { args: STOPPED, render: () => inProvider(STOPPED) };

const FAILED: StreamingReplyProps = {
  label: "Draft reply",
  text: PARTIAL,
  status: "failed",
  error: "The connection dropped. What was written so far is kept.",
};

/** A failure: the partial text stays, the error under it. */
export const Failed: Story = { args: FAILED, render: () => inProvider(FAILED) };
