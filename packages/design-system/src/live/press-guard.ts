/**
 * A press survives a view transition that starts before its release.
 *
 * Two things lose it while a view transition's update callback is pending.
 * The document's rendering is suppressed and every pointer hit goes to the
 * document element (CSS View Transitions 1, "rendering suppression for view
 * transitions"), so the release's `pointerup` goes to the root, and so does
 * the `click`, which fires at the nearest common ancestor of the press and the
 * release. And React stops dispatching events from its commit's
 * before-mutation phase, which runs before it starts the transition, until its
 * mutation phase, which runs inside the update callback: a click on the
 * control itself in that window reaches no handler and is never replayed. No
 * style applies while rendering is suppressed, so CSS reaches neither. While
 * the transition animates, React shrinks `::view-transition` to nothing, so a
 * release over an element no transition captured lands as usual; one over a
 * captured element (a named group) hits around it, the same loss.
 *
 * The guard follows each press. When a view transition started, or was
 * running, while it was down, and its click lands on an ancestor of the
 * pressed element (the root, or whatever the hit found around a captured
 * element), or no click comes at all, that click is stopped and the pressed
 * element is clicked once, as soon as no transition's update is pending,
 * provided it is still in the page and not disabled or inert, and the release
 * point was inside its box: dragging off still cancels. A click that reaches
 * the pressed element is left alone and nothing is added, so an act runs
 * exactly once either way. Keyboard activation sends no pointer events and is
 * untouched.
 *
 * A touch tap whose click comes in a later task than its `pointerup` is not
 * recovered.
 *
 * An app calls it once at startup, before its first render, beside
 * `guardFocusAcrossViewTransitions(document)`:
 * `guardPressAcrossViewTransitions(document, window)`.
 */

import { type ViewTransitionArgument, wrapsStartViewTransition } from "./focus-guard.js";

/** The element shape the guard reads and clicks: what `Element` has. */
export interface PressedElement {
  readonly isConnected: boolean;
  contains(other: unknown): boolean;
  closest(selector: string): unknown;
  getBoundingClientRect(): { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  click?: () => void;
}

/** The event shape the guard reads: what `PointerEvent` and `MouseEvent` have. */
export interface PressEvent {
  readonly target: unknown;
  readonly clientX: number;
  readonly clientY: number;
  readonly pointerId?: number;
  readonly isPrimary?: boolean;
  readonly button?: number;
  stopImmediatePropagation(): void;
  preventDefault(): void;
}

/** The window shape the guard listens on. */
export interface PressWindow {
  addEventListener(type: string, listener: (event: PressEvent) => void, options: { capture: boolean }): void;
  setTimeout(handler: () => void, ms: number): unknown;
}

/** The document shape the guard patches: what `Document` has. */
export interface PressDocument {
  readonly documentElement: unknown;
  startViewTransition?: (arg?: ViewTransitionArgument) => unknown;
}

/** What `Element.closest` finds on a control the user cannot act on now. */
const UNAVAILABLE = ":disabled, [inert], [aria-disabled='true']";

interface Press {
  readonly element: PressedElement;
  readonly pointerId: number | undefined;
  /** A view transition started, or was running, while the press was down. */
  crossed: boolean;
  /** Released, and over the element's box as it then stood. */
  released?: { readonly over: boolean; readonly missed: boolean };
}

function isElement(value: unknown): value is PressedElement {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<PressedElement>).contains === "function" &&
    typeof (value as Partial<PressedElement>).closest === "function" &&
    typeof (value as Partial<PressedElement>).getBoundingClientRect === "function"
  );
}

/** A settled promise's callback, for a value that may carry one. */
function whenSettled(value: unknown, settle: () => void): boolean {
  if (!(value instanceof Promise)) return false;
  void value.then(settle, settle);
  return true;
}

/** Wraps `doc.startViewTransition` once and follows presses on `win`; a document without it is left as it is. */
export function guardPressAcrossViewTransitions(doc: PressDocument, win: PressWindow): void {
  const start = doc.startViewTransition;
  if (typeof start !== "function") return;
  /** Transitions not yet finished, and those whose update callback is still pending. */
  let running = 0;
  let updating = 0;
  let press: Press | null = null;
  /** Presses to click once no update is pending, each once. */
  let due: Press[] = [];

  const click = (held: Press): void => {
    const { element } = held;
    if (!element.isConnected || typeof element.click !== "function") return;
    if (element.closest(UNAVAILABLE) !== null) return;
    element.click();
  };
  const deliver = (held: Press): void => {
    if (updating > 0) due.push(held);
    else click(held);
  };

  doc.startViewTransition = function guardedStart(arg?: ViewTransitionArgument): unknown {
    const transition = start.call(doc, arg) as { finished?: unknown; updateCallbackDone?: unknown } | null;
    running += 1;
    if (press !== null) press.crossed = true;
    if (!whenSettled(transition?.finished, () => (running -= 1))) running -= 1;
    updating += 1;
    const updated = (): void => {
      updating -= 1;
      if (updating > 0) return;
      const now = due;
      due = [];
      for (const held of now) click(held);
    };
    if (!whenSettled(transition?.updateCallbackDone, updated)) updated();
    return transition;
  };
  wrapsStartViewTransition(doc.startViewTransition, start);

  const capture = { capture: true };
  win.addEventListener(
    "pointerdown",
    (event) => {
      const target = event.target;
      press =
        event.isPrimary === false || (event.button ?? 0) !== 0 || target === doc.documentElement || !isElement(target)
          ? null
          : { element: target, pointerId: event.pointerId, crossed: running > 0 };
    },
    capture,
  );
  win.addEventListener("pointercancel", () => (press = null), capture);
  win.addEventListener(
    "pointerup",
    (event) => {
      const held = press;
      if (held === null || event.pointerId !== held.pointerId) return;
      if (running > 0) held.crossed = true;
      if (!held.crossed) {
        press = null;
        return;
      }
      // The element's box as the user sees it: while rendering is suppressed
      // the layout is still the one on screen.
      const box = held.element.getBoundingClientRect();
      const over =
        event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
      const missed = !held.element.contains(event.target);
      held.released = { over, missed };
      // The click comes in this task, if at all: once the input's own events
      // are done the press is over, and one released off the element that
      // brought no click is clicked now.
      win.setTimeout(() => {
        if (press !== held) return;
        press = null;
        if (missed && over) deliver(held);
      }, 0);
    },
    capture,
  );
  win.addEventListener(
    "click",
    (event) => {
      const held = press;
      if (held?.released === undefined) return;
      press = null;
      const target = event.target;
      // It reached the element: the act runs as it is.
      if (held.element.contains(target)) return;
      // A click on an ancestor of the element is the one a hit around it
      // made: it is the press's, so it goes to the element instead.
      if (!held.released.over || !isElement(target) || !target.contains(held.element)) return;
      event.stopImmediatePropagation();
      event.preventDefault();
      deliver(held);
    },
    capture,
  );
}
