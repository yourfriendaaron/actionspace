/**
 * `StreamingReply`: the agent's reply as it streams in (`preview: "text"`,
 * `CAP-13`; `contracts/guides/agent.md` "Streaming the model's text"). Carbon
 * ships no streaming text.
 *
 * - **Prose.** The text so far renders through `AgentProse` (`DSN-27`), so a
 *   partial reply is the same safe subset a finished one is.
 * - **Announced at its edges, never per token.** The reply is not a live
 *   region: it carries `aria-busy` while it streams, and the app's announcer
 *   (`DSN-24`) says when it starts ("Writing <label>"), completes ("<label>
 *   complete, N words") and stops. A failure is the error under the reply, a
 *   `role="alert"` that speaks for itself. A reply that mounts already
 *   finished, as a past one on a reloaded page does, says nothing.
 * - **Stop keeps what was written.** The Stop button shows while the reply
 *   streams and `onStop` is given; the partial text stays on stop and on
 *   failure. When Stop had focus and goes, focus moves to the reply.
 * - **The caret.** A block at the end of the text while it streams, drawn by
 *   `styles.scss` as a decoration with no text, so a screen reader never
 *   reads it; it takes no width, so its going moves no line (`DSN-22`), and
 *   it holds still under `prefers-reduced-motion`.
 */

import { Button, InlineNotification } from "@carbon/react";
import { useCallback, useEffect, useRef, type ReactNode } from "react";

import { AgentProse } from "./agent-text.js";
import { useAnnounce } from "./announce.js";
import { useFocusOnceRendered } from "./focus.js";
import { DesignSystemRefusal, oneOf, refuseEscapeHatches } from "./refusals.js";

export const STREAMING_STATUSES = ["streaming", "complete", "stopped", "failed"] as const;

export type StreamingStatus = (typeof STREAMING_STATUSES)[number];

export interface StreamingReplyProps {
  /** All the reply's text so far, in the `AgentProse` subset. */
  text: string;
  status: StreamingStatus;
  /** Stops the stream; the Stop button shows only while streaming and when this is given. */
  onStop?: () => void;
  /** What went wrong, as plain text, shown when `status` is `failed`. */
  error?: string;
  /** The reply's accessible name: "Draft reply". */
  label: string;
}

/** The words in a reply: runs holding a letter or a digit, so Markdown's marks are not counted. */
function words(text: string): number {
  return text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

/** What the announcer says when the reply reaches `status`; nothing for a failure, which is an alert. */
function boundary(status: StreamingStatus, label: string, text: string): string | undefined {
  if (status === "streaming") return `Writing ${label}`;
  if (status === "complete") {
    const count = words(text);
    return `${label} complete, ${String(count)} ${count === 1 ? "word" : "words"}`;
  }
  if (status === "stopped") return `${label} stopped`;
  return undefined;
}

export function StreamingReply(props: StreamingReplyProps): ReactNode {
  refuseEscapeHatches("StreamingReply", props);
  const status = oneOf("StreamingReply", "status", STREAMING_STATUSES, props.status);
  if (typeof props.label !== "string" || props.label.trim() === "") {
    throw new DesignSystemRefusal(
      `<StreamingReply label> takes a non-empty string: it names the reply to a screen reader. Received ${JSON.stringify(props.label)}.`,
    );
  }
  const { label, onStop } = props;
  const text = String(props.text);
  const announce = useAnnounce();
  const { ref: replyRef, request } = useFocusOnceRendered<HTMLElement>();

  // The status the announcer last spoke for; a reply that mounts finished starts there.
  const spoken = useRef<StreamingStatus | undefined>(status === "streaming" ? undefined : status);
  useEffect(() => {
    if (spoken.current === status) return;
    spoken.current = status;
    const message = boundary(status, label, text);
    if (message !== undefined) announce(message);
  }, [announce, label, status, text]);

  // Stop leaving while it holds focus would drop focus on the page's body.
  const stopRef = useCallback(
    (element: HTMLButtonElement | null) => {
      if (element === null) return;
      // What the check reads of the button; the DOM element in a browser.
      const node = element as unknown as { readonly ownerDocument: { readonly activeElement: unknown } };
      return () => {
        if (node.ownerDocument.activeElement === node) request();
      };
    },
    [request],
  );

  const streaming = status === "streaming";
  return (
    <div className="as-ds-streaming-reply" data-cf="streaming-reply" data-status={status}>
      <article
        ref={replyRef}
        tabIndex={-1}
        aria-label={label}
        className="as-ds-streaming-reply__body"
        {...(streaming ? { "aria-busy": true } : {})}
      >
        <AgentProse text={text} />
      </article>
      {status === "failed" ? (
        <InlineNotification
          kind="error"
          role="alert"
          lowContrast
          hideCloseButton
          title={props.error === undefined || props.error.trim() === "" ? `${label} stopped before it finished.` : String(props.error)}
        />
      ) : null}
      {streaming && onStop !== undefined ? (
        <div className="as-ds-streaming-reply__actions">
          <Button ref={stopRef} kind="ghost" size="sm" onClick={() => onStop()}>
            Stop
          </Button>
        </div>
      ) : null}
    </div>
  );
}
