/**
 * `ApprovalCard`: one staged act waiting on the user's word, inline where the
 * agent proposed it rather than in a modal (`contracts/guides/agent.md`
 * "Showing a staged act at once"). Carbon ships no approval pattern.
 *
 * - **Nothing happens until you approve.** Pending says so, and nothing in
 *   the card acts by itself: no timer, no auto-approve.
 * - **Irreversible.** `irreversible` puts approve behind the two-step
 *   confirm (`useTwoStepConfirm`, GUIDE "Two-step confirm"); the button holds
 *   both labels' width, so it does not change size when it arms.
 * - **States.** `working` disables both buttons and shows Carbon's
 *   `InlineLoading` with the act. `failed` keeps the proposal and both
 *   buttons, with `outcome` as the error (`role="alert"`). `approved` and
 *   `denied` collapse to one resolved row with the outcome. `superseded`
 *   removes the buttons and says a newer version replaced it: an older
 *   staging's confirm must fail, never act on the newer one.
 * - **Announced, never focused on mount.** The app's announcer (`DSN-24`)
 *   says "Waiting for your approval: <title>" when the card mounts pending
 *   and the resolution when it changes. When focus was in the card as its
 *   buttons go, it moves to the resolved row, so a keyboard user is not left
 *   on the page's body.
 * - **Text.** Every text prop renders as a text node (`DSN-27`): a caller
 *   passes external text through `unwrapExternal` first.
 */

import { Button, InlineLoading, InlineNotification } from "@carbon/react";
import { useCallback, useEffect, useId, useRef, type ReactNode } from "react";

import { useAnnounce } from "./announce.js";
import { useFocusOnceRendered } from "./focus.js";
import { DesignSystemRefusal, oneOf, refuseEscapeHatches } from "./refusals.js";
import { useTwoStepConfirm } from "./two-step-confirm.js";

export const APPROVAL_STATES = ["pending", "working", "approved", "denied", "failed", "superseded"] as const;

export type ApprovalState = (typeof APPROVAL_STATES)[number];

export interface ApprovalCardProps {
  /** The act, as plain text: "Send this reply to 3 people". */
  title: string;
  /** One plain sentence of what happens when it is approved. */
  consequence: string;
  /** The preview of the act: a `DiffView`, a list, a summary. */
  children?: ReactNode;
  /** The approve button's concrete verb: "Send reply", never "OK" or "Approve" alone. */
  approveLabel: string;
  /** The deny button's words: "Don't send". */
  denyLabel: string;
  /** Approve asks for a second press (`useTwoStepConfirm`). */
  irreversible?: boolean;
  state: ApprovalState;
  /** What happened, as plain text: shown once resolved, and as the error when it failed. */
  outcome?: string;
  onApprove: () => void;
  onDeny: () => void;
}

/** Labels that name no act, so a person cannot tell what a press does. */
const VAGUE_LABELS = new Set(["ok", "okay", "approve", "yes"]);

/** The line a pending card holds under its proposal. */
const WAITING_LINE = "Nothing happens until you approve.";

function requireText(prop: string, value: unknown, why: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new DesignSystemRefusal(`<ApprovalCard ${prop}> takes a non-empty string: ${why}. Received ${JSON.stringify(value)}.`);
  }
  return value;
}

/** What the resolved row and the announcer say for a state that has ended. */
function resolution(state: ApprovalState, outcome: string | undefined): string {
  if (outcome !== undefined && outcome.trim() !== "") return String(outcome);
  if (state === "approved") return "Approved.";
  if (state === "denied") return "Declined. Nothing was done.";
  if (state === "superseded") return "A newer version replaced this one, so it can no longer be approved.";
  return "It did not go through.";
}

/** What the focus check reads of the actions' element; the DOM element in a browser. */
interface FocusHolder {
  readonly ownerDocument: { readonly activeElement: unknown; readonly body: unknown };
  contains(other: unknown): boolean;
}

const RESOLVED: ReadonlySet<ApprovalState> = new Set(["approved", "denied", "superseded"]);

export function ApprovalCard(props: ApprovalCardProps): ReactNode {
  refuseEscapeHatches("ApprovalCard", props);
  const state = oneOf("ApprovalCard", "state", APPROVAL_STATES, props.state);
  const title = requireText("title", props.title, "it names the act waiting on the person's word");
  const consequence = requireText("consequence", props.consequence, "it says what happens on approve");
  const approveLabel = requireText("approveLabel", props.approveLabel, "it names what a press does");
  const denyLabel = requireText("denyLabel", props.denyLabel, "it names what a press does");
  if (VAGUE_LABELS.has(approveLabel.trim().toLowerCase())) {
    throw new DesignSystemRefusal(
      `<ApprovalCard approveLabel> takes the act's own verb ("Send reply"), not ${JSON.stringify(approveLabel)}: a bare "OK" or "Approve" does not say what a press does.`,
    );
  }
  const { children, outcome, onApprove, onDeny } = props;
  const irreversible = props.irreversible === true;
  const titleId = useId();
  const announce = useAnnounce();
  const { ref: resolvedRef, request } = useFocusOnceRendered<HTMLDivElement>();
  // Set by a press in the card, so focus that a disabled button dropped still counts as the card's.
  const pressed = useRef(false);

  const confirmLabel = `Confirm: ${approveLabel}`;
  const confirm = useTwoStepConfirm(
    {
      label: approveLabel,
      confirmLabel,
      armedStatus: `Press ${confirmLabel} again. It cannot be undone.`,
    },
    {
      onConfirm: () => {
        pressed.current = true;
        onApprove();
      },
    },
  );

  // The state the announcer last spoke for; a card that mounts already decided starts there.
  const spoken = useRef<ApprovalState | undefined>(state === "pending" ? undefined : state);
  const outcomeText = state === "pending" || state === "working" ? undefined : resolution(state, outcome);
  useEffect(() => {
    if (spoken.current === state) return;
    spoken.current = state;
    // Working speaks through `InlineLoading`'s own region, a failure through its alert.
    if (state === "pending") announce(`Waiting for your approval: ${title}`);
    else if (RESOLVED.has(state)) announce(`${title}: ${outcomeText ?? ""}`);
  }, [announce, outcomeText, state, title]);

  // The buttons leaving while the card holds focus would drop it on the page's body.
  const actionsRef = useCallback(
    (element: HTMLDivElement | null) => {
      if (element === null) return;
      const node = element as unknown as FocusHolder;
      return () => {
        const active = node.ownerDocument.activeElement;
        const dropped = active === null || active === node.ownerDocument.body;
        if (node.contains(active) || (pressed.current && dropped)) request();
        pressed.current = false;
      };
    },
    [request],
  );

  if (RESOLVED.has(state)) {
    return (
      <div className="as-ds-approval-card" data-cf="approval-card" data-state={state} role="group" aria-labelledby={titleId}>
        <div ref={resolvedRef} tabIndex={-1} className="as-ds-approval-card__resolved" data-cf="approval-resolved">
          <p id={titleId} className="as-ds-approval-card__title">
            {title}
          </p>
          <p className="as-ds-approval-card__outcome">{outcomeText}</p>
        </div>
      </div>
    );
  }

  const working = state === "working";
  const approveButton = irreversible ? (
    <Button
      kind="primary"
      size="md"
      disabled={working}
      onClick={confirm.buttonProps.onClick}
      onBlur={confirm.buttonProps.onBlur}
      onKeyDown={confirm.buttonProps.onKeyDown}
    >
      {/* Both labels share one cell, so the button is the longer one's width whichever shows. */}
      <span className="as-ds-approval-card__labels">
        <span aria-hidden={confirm.armed}>{approveLabel}</span>
        <span aria-hidden={!confirm.armed}>{confirmLabel}</span>
      </span>
    </Button>
  ) : (
    <Button
      kind="primary"
      size="md"
      disabled={working}
      onClick={() => {
        pressed.current = true;
        onApprove();
      }}
    >
      {approveLabel}
    </Button>
  );

  return (
    <div className="as-ds-approval-card" data-cf="approval-card" data-state={state} role="group" aria-labelledby={titleId}>
      <p id={titleId} className="as-ds-approval-card__title">
        {title}
      </p>
      <p className="as-ds-approval-card__consequence">{consequence}</p>
      {children === undefined || children === null ? null : <div className="as-ds-approval-card__preview">{children}</div>}
      {state === "failed" ? (
        <InlineNotification kind="error" role="alert" lowContrast hideCloseButton title={resolution(state, outcome)} />
      ) : null}
      <div className="as-ds-approval-card__footer">
        <div className="as-ds-approval-card__status">
          {working ? <InlineLoading description={title} /> : null}
          {state === "pending" ? <p className="as-ds-approval-card__waiting">{WAITING_LINE}</p> : null}
        </div>
        <div ref={actionsRef} className="as-ds-approval-card__actions">
          <Button
            kind="secondary"
            size="md"
            disabled={working}
            onClick={() => {
              pressed.current = true;
              onDeny();
            }}
          >
            {denyLabel}
          </Button>
          {approveButton}
          {irreversible ? <span className="cds--visually-hidden" {...confirm.statusProps} /> : null}
        </div>
      </div>
    </div>
  );
}
