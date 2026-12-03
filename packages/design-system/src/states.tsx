/**
 * The six states every screen owes (`DSN-09`), and the version conflict
 * `DSN-15` adds, rendered on Carbon. The error
 * boundary maps `code` onto them (`ERR-03`, via `error-codes.ts`), so a screen
 * adds nothing; Carbon supplies the rendering and this file the copy.
 *
 * - The descriptor is a closed discriminated union so each state's mandatory
 *   copy cannot be omitted; `refuseIncompleteState` repeats the check for
 *   untyped paths such as a descriptor built from a JSON envelope.
 * - The title is the component's and stable per state; `detail` is the
 *   caller's (the `ERR-08` split). `empty` names its noun because its title must.
 * - A state built from a refusal carries its `code`, and the refusal's own
 *   `detail` never renders: it is written for an API or model caller. A code
 *   with a person's sentence (`errorSentences`, `DSN-15`) renders that
 *   sentence; a state whose own copy already says it (`frozen`, `overLimit`,
 *   `conflict`) renders its copy alone.
 * - `frozen`, `overLimit` and `conflict` take Carbon's `info` kind, not
 *   `warning`: none is the reader's mistake.
 * - No heading (a package cannot know the document outline) and no action slot
 *   (`DSN-10`: the screen owns its affordances), except the conflict's re-read,
 *   which `DSN-15` requires of every conflict and the screen supplies as `onReread`.
 * - Failures are `role="alert"` with no close button: they are the screen's
 *   state, and the case that must not be silent is a background refresh.
 *   Loading uses `InlineLoading`'s own assertive live region; `empty` has no role.
 * - Loading holds its indicator `INDICATOR_DELAY_MS`, so a quick load flashes
 *   nothing; its container keeps the indicator's height meanwhile.
 * - The correlation id and the re-read button sit beside the notification,
 *   not inside it, because `InlineNotification` throws on interactive
 *   children and the id carries a `CopyButton` (`DSN-07`'s diagnostic
 *   exception, `diagnostic-identifier.tsx`).
 */

import { useEffect, useState, type ReactNode } from "react";
import { Button, InlineLoading, InlineNotification, Stack, Tile } from "@carbon/react";
import { DiagnosticIdentifier } from "./diagnostic-identifier.js";
import { errorCodes, sentenceForCode, type ErrorCode } from "./error-codes.js";
import { DesignSystemRefusal, oneOf, refuseEscapeHatches } from "./refusals.js";
import { SCREEN_STATES, type ScreenStateKind } from "./screen-states.js";

export { SCREEN_STATES, type ScreenStateKind };

/** The refusal a failure state was built from: its `ERR-03` code. */
interface FromRefusal {
  /** Set when `detail` is the refusal's own; a code with a sentence renders the sentence instead. */
  code?: ErrorCode;
}

/** What the screen is in; the required fields are the copy `DSN-09` makes mandatory. */
export type ScreenStateDescriptor =
  /** Nothing to say yet; the work is in flight. */
  | { kind: "loading"; detail?: string }
  /** "What would be here and how to create the first one": both halves required. */
  | {
      kind: "empty";
      /** What would be here, as the reader would say it: "drafts", "meetings". */
      of: string;
      /** How to create the first one, as a sentence. */
      firstStep: string;
      detail?: string;
    }
  /** `403 forbidden`. Who grants access is an app fact, so it arrives as `detail`. */
  | ({ kind: "denied"; detail?: string } & FromRefusal)
  /**
   * `DSN-09` requires the correlation id. `null` claims no request reached a
   * server (`ERR-02` mints ids there), so none exists; blank strings are refused.
   */
  | ({ kind: "error"; correlationId: string | null; detail?: string } & FromRefusal)
  /** `423 locked`. Pipeline step 3: an operator froze the capability. */
  | ({ kind: "frozen"; detail?: string } & FromRefusal)
  /** `429 rate_limited` at pipeline step 3; seconds are `API-17`'s `Retry-After`. */
  | ({ kind: "overLimit"; retryAfterSeconds: number; detail?: string } & FromRefusal)
  /** `409 conflict` on a version check (`CAP-22`): the reader re-reads and confirms again. */
  | ({ kind: "conflict"; detail?: string } & FromRefusal);

export interface ScreenStateProps {
  state: ScreenStateDescriptor;
  /**
   * Required by the conflict state: reads the record again so the reader can
   * review it and confirm again (`DSN-15`). Ignored by every other state.
   */
  onReread?: () => void;
}

/**
 * Refuse a state missing what its rule requires. Types are erased on the JSON
 * path this component exists for, and a shortened sentence would pass as designed.
 */
function refuseIncompleteState(state: ScreenStateDescriptor, onReread: unknown): void {
  const requirement = (field: string, why: string): DesignSystemRefusal =>
    new DesignSystemRefusal(
      `<ScreenState state={{ kind: "${state.kind}" }}> requires \`${field}\`. ${why}`,
    );

  if (state.kind === "empty") {
    if (typeof state.of !== "string" || state.of.trim() === "") {
      throw requirement(
        "of",
        "DSN-09: an empty state says WHAT WOULD BE HERE. Name it the way the " +
          'reader would — "drafts", "meetings" — not the way the table does.',
      );
    }
    if (typeof state.firstStep !== "string" || state.firstStep.trim() === "") {
      throw requirement(
        "firstStep",
        "DSN-09: an empty state says HOW TO CREATE THE FIRST ONE. Without it " +
          "the reader is told there is nothing here and left there.",
      );
    }
  }

  if (
    state.kind === "error" &&
    state.correlationId !== null &&
    (typeof state.correlationId !== "string" || state.correlationId.trim() === "")
  ) {
    throw requirement(
      "correlationId",
      "DSN-09: the id is what makes a support conversation thirty seconds long " +
        "instead of thirty minutes. ERR-02 threads one through every request, so " +
        "there is always one to pass. If the request never reached a server and " +
        "no id was ever minted, pass null and say so — never an empty string.",
    );
  }

  if (
    state.kind === "overLimit" &&
    (typeof state.retryAfterSeconds !== "number" ||
      !Number.isFinite(state.retryAfterSeconds) ||
      state.retryAfterSeconds < 0)
  ) {
    throw requirement(
      "retryAfterSeconds",
      "DSN-09: an over-limit state says WHEN TO RETRY, and API-17 already puts " +
        "that number in the Retry-After header. Pass a non-negative number of " +
        `seconds; received ${JSON.stringify(state.retryAfterSeconds)}.`,
    );
  }

  if (state.kind === "conflict" && typeof onReread !== "function") {
    throw new DesignSystemRefusal(
      '<ScreenState state={{ kind: "conflict" }}> requires `onReread`. DSN-15: a version ' +
        "conflict offers to read the record again and confirm again; without it the " +
        "reader is told their change failed and left there.",
    );
  }

  const code = (state as { code?: unknown }).code;
  if (code !== undefined && !(errorCodes as readonly unknown[]).includes(code)) {
    throw requirement("code", `ERR-03: \`code\` is one of the standard codes; received ${JSON.stringify(code)}.`);
  }

  if (state.detail !== undefined && (typeof state.detail !== "string" || state.detail.trim() === "")) {
    throw requirement(
      "detail",
      "DSN-09: detail is the sentence the state adds to its title, and a blank " +
        "one renders as an empty line the reader cannot tell from a failure. " +
        "Omit it rather than pass a blank.",
    );
  }
}

/**
 * A duration from seconds, rounded up so the reader never retries too early.
 * A snapshot, not a countdown: a live timer belongs to a screen with a refresh story.
 */
function whenToRetry(seconds: number): string {
  const whole = Math.ceil(seconds);
  if (whole < 1) return "a moment";
  if (whole < 60) {
    return whole === 1 ? "1 second" : `${String(whole)} seconds`;
  }
  if (whole <= 3600) {
    const minutes = Math.ceil(whole / 60);
    return minutes === 1 ? "1 minute" : `${String(minutes)} minutes`;
  }
  // Over an hour reads in hours: "in 180 minutes" makes the reader do arithmetic.
  return `${String(Math.ceil(whole / 3600))} hours`;
}

/** The stable title per state, and the body that carries its rule. */
function copyFor(state: ScreenStateDescriptor): { title: string; body: string | undefined } {
  switch (state.kind) {
    case "loading":
      return { title: "Loading…", body: undefined };
    case "empty":
      return { title: `No ${state.of} yet.`, body: state.firstStep };
    case "denied":
      return { title: "You do not have access to this.", body: undefined };
    case "error":
      // The line about the id renders beside the id, below.
      return { title: "Something went wrong.", body: undefined };
    case "frozen":
      return {
        title: "This is paused.",
        body:
          "An operator paused this deliberately, so retrying will not help. " +
          "It will work again when they lift the pause.",
      };
    case "overLimit":
      return {
        title: "Too many requests for now.",
        body: `This clears on its own — try again in ${whenToRetry(state.retryAfterSeconds)}.`,
      };
    case "conflict":
      return {
        title: "This changed while you had it open.",
        body: "Someone else saved a change first. Read the latest version, then confirm again.",
      };
  }
}

/** The code whose sentence a state's own copy already says. */
const OWN_CODE: Partial<Record<ScreenStateKind, ErrorCode>> = {
  frozen: "locked",
  overLimit: "rate_limited",
  conflict: "conflict",
};

/**
 * The line under the title: the code's sentence for a state built from a
 * refusal, never the refusal's own `detail` (`DSN-15`), and none at all for
 * a code with no sentence; otherwise the caller's.
 */
function detailFor(state: ScreenStateDescriptor): string | undefined {
  const code = (state as FromRefusal).code;
  if (code === undefined) return state.detail;
  return OWN_CODE[state.kind] === code ? undefined : sentenceForCode(code);
}

const NOTIFICATION_KIND = {
  denied: "error",
  error: "error",
  frozen: "info",
  overLimit: "info",
  conflict: "info",
} as const;

/** Names the outcome, not the glyph (Carbon defaults to "info icon"). */
const STATUS_ICON_DESCRIPTION = {
  denied: "Refused",
  error: "Failed",
  frozen: "Paused",
  overLimit: "Waiting",
  conflict: "Changed",
} as const;

/** How long a wait runs before its indicator shows: a load that settles sooner flashes nothing. */
const INDICATOR_DELAY_MS = 200;

/** The step `styles.scss` holds the container unseen for, over the same `INDICATOR_DELAY_MS`. */
const HOLD_ANIMATION = "as-ds-screen-state-hold";

/**
 * The loading state: its container at once, at the indicator's height
 * (`styles.scss`, `DSN-22`), and `InlineLoading` only once the wait has run
 * `INDICATOR_DELAY_MS`. The container's CSS hold ends at the same moment and
 * shows it too, so a capture that waits on running animations waits for the
 * indicator; the timer shows it where no stylesheet runs.
 */
function HeldLoading(props: { description: string }): ReactNode {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setShown(true);
    }, INDICATOR_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  return (
    <div
      data-cf="screen-state"
      data-state="loading"
      onAnimationEnd={(event) => {
        if (event.animationName === HOLD_ANIMATION) setShown(true);
      }}
    >
      {/* No role: `InlineLoading` carries its own live region. */}
      {shown ? <InlineLoading description={props.description} /> : null}
    </div>
  );
}

/** The shared rendering of `DSN-09`'s six states and `DSN-15`'s conflict. */
export function ScreenState(props: ScreenStateProps): ReactNode {
  refuseEscapeHatches("ScreenState", props);
  const { state, onReread } = props;

  // `oneOf` first, so an unknown kind fails rather than rendering an empty box.
  const kind = oneOf("ScreenState", "state.kind", SCREEN_STATES, (state as { kind: unknown })?.kind);
  refuseIncompleteState(state, onReread);

  const { title, body } = copyFor(state);
  const detail = detailFor(state);

  if (kind === "loading") return <HeldLoading description={state.detail ?? title} />;

  if (kind === "empty") {
    return (
      <div data-cf="screen-state" data-state={kind}>
        <Tile>
          <Stack gap={3}>
            <p data-cf="screen-state-title">{title}</p>
            {body === undefined ? null : <p data-cf="screen-state-body">{body}</p>}
            {state.detail === undefined ? null : (
              <p data-cf="screen-state-detail">{state.detail}</p>
            )}
          </Stack>
        </Tile>
      </div>
    );
  }

  return (
    <div data-cf="screen-state" data-state={kind}>
      <Stack gap={3}>
        <InlineNotification
          kind={NOTIFICATION_KIND[kind]}
          role="alert"
          lowContrast
          hideCloseButton
          title={title}
          {...(body === undefined ? {} : { subtitle: body })}
          statusIconDescription={STATUS_ICON_DESCRIPTION[kind]}
        >
          {/* Text only: `InlineNotification` refuses interactive children. */}
          {detail === undefined && !(state.kind === "error" && state.correlationId === null) ? null : (
            <Stack gap={3}>
              {/* Carbon's subtitle size: the bold title outranks the sentence under it. */}
              {detail === undefined ? null : (
                <p data-cf="screen-state-detail" className="cds--type-body-compact-01">
                  {detail}
                </p>
              )}
              {state.kind === "error" && state.correlationId === null ? (
                <p data-cf="screen-state-body" className="cds--type-helper-text-01">
                  There is no id to quote for this one.
                </p>
              ) : null}
            </Stack>
          )}
        </InlineNotification>
        {state.kind === "conflict" && onReread !== undefined ? (
          <div>
            <Button kind="primary" size="md" onClick={() => onReread()}>
              Read the latest version
            </Button>
          </div>
        ) : null}
        {state.kind === "error" && state.correlationId !== null ? (
          <Stack gap={2}>
            <p data-cf="screen-state-body" className="cds--type-helper-text-01">Quote this id if you ask for help:</p>
            <DiagnosticIdentifier
              value={state.correlationId}
              config={{ label: "correlation id", behaviour: { mode: "elided" } }}
            />
          </Stack>
        ) : null}
      </Stack>
    </div>
  );
}
