/**
 * Something that appears or leaves animates instead of changing in one frame
 * (`DSN-22`): `usePresence(value)` keeps an element mounted while its exit
 * plays and draws it closed for one commit before it opens, so a CSS
 * transition between its closed and open styles runs both ways.
 *
 * - `value` is what the element shows: a record, `true`, or nothing (`null`,
 *   `undefined` or `false`). While it is nothing the element leaves: still
 *   mounted, `shown` false, `leaving` true, and `value` the last thing it
 *   showed, until every finite animation and transition on the element and
 *   inside it has finished. Then it unmounts.
 * - An element that mounts with something to show is drawn closed on its
 *   first commit (`shown` false) and open from the next, with the closed
 *   style computed between them, so mounting open still enters. A first
 *   render with `{ appear: false }` draws it open at once: content on the
 *   page from the start does not animate in.
 * - `settled` turns true once it is open and the animations its entrance
 *   started have finished (at once with none, or on an open first render
 *   under `{ appear: false }`), and false again as it leaves: what clips its
 *   content to animate it can stop clipping then, so a menu inside shows.
 * - A value given again while the element leaves reopens it from wherever
 *   the exit had reached.
 * - The exit waits on the element's own animations (`getAnimations`), the
 *   ones `motionSettled` waits on (`awaitsAnimation`, `src/settling.ts`:
 *   playing on the document's timeline and finite, so neither a paused nor a
 *   scroll-driven one holds it), read again as each settles and on every
 *   frame, so one paused or cancelled part way ends the wait, never on a
 *   timer: under
 *   `prefers-reduced-motion: reduce` the stylesheet runs no enter or exit,
 *   and the element unmounts once a pressed control's own colour feedback
 *   inside it (Carbon's 70-110 ms) has ended. An infinite animation
 *   inside it (a skeleton's shimmer) is not waited on. Where the platform
 *   has no `getAnimations` (a server render, a test DOM) nothing is waited
 *   on either.
 * - A leaving element is `inert` in the wrappers built on this, so a press
 *   cannot act on what is going away.
 * - Destructure the result (`const { mounted, shown, ref } = usePresence(v)`):
 *   React's compiler lint (`react-hooks/refs`) takes an object whose member
 *   is passed as a JSX `ref` for a ref, and flags every other read of it
 *   during render, `presence.shown` included, whatever the member is named.
 * - A unit test in a DOM with no `getAnimations` holds the element leaving
 *   with `holdAnimation` from `./testing` (`src/testing/animations.ts`).
 */

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { awaitsAnimation, type SettlingAnimation } from "./settling.js";

/** Where the element is in its life: unmounted, drawn closed to enter, open, or playing its exit. */
type Phase = "closed" | "entering" | "open" | "leaving";

export interface PresenceOptions {
  /** Whether an element mounted by the first render enters; `true` unless given. */
  appear?: boolean;
}

export interface Presence<T> {
  /** Whether to render the element: it is open, entering or leaving. */
  mounted: boolean;
  /** Whether to draw it in its open style: false on the commit that mounts it and while it leaves. */
  shown: boolean;
  /** Whether it is open and its entrance has ended: what may now overflow it, such as a menu, need not be clipped. */
  settled: boolean;
  /** Whether it is mounted and playing its exit. */
  leaving: boolean;
  /** What to render: the value given, or while leaving the last one it showed. */
  value: T | null;
  /** The element whose animations and transitions, its subtree's included, the exit waits out. */
  ref: (element: object | null) => void;
}

/** What the exit reads of an animation; a browser's `Animation`. */
interface Timed extends SettlingAnimation {
  readonly finished: Promise<unknown>;
}

/** What presence reads of its element; a browser's `Element`, typed by use so a test DOM's element fits. */
interface Animated {
  getAnimations?(options: { subtree: boolean }): Timed[];
  getBoundingClientRect?(): unknown;
}

/** The animations on an element and inside it that `motionSettled` would wait on. */
function awaitedAnimations(element: Animated | null): Timed[] {
  if (element === null || typeof element.getAnimations !== "function") return [];
  const { DocumentTimeline } = globalThis as { DocumentTimeline?: unknown };
  return element.getAnimations({ subtree: true }).filter((animation) => awaitsAnimation(animation, DocumentTimeline));
}

/** What the wait reads of the page's frame clock; absent in a test DOM without it. */
interface FrameClock {
  requestAnimationFrame?(run: () => void): number;
  cancelAnimationFrame?(handle: number): void;
}

/**
 * Calls `done` once nothing on or inside `element` is awaited, at once when
 * nothing is. The animations are read again when one settles and on every
 * frame, as `motionSettled` polls, so one paused, cancelled or replaced after
 * the wait began ends it instead of holding it for good. Returns the cancel.
 */
function untilStill(element: Animated | null, done: () => void): (() => void) | undefined {
  const clock = globalThis as FrameClock;
  const hooked = new WeakSet<Timed>();
  let live = true;
  let frame: number | undefined;
  const check = (): void => {
    if (!live) return;
    const running = awaitedAnimations(element);
    if (running.length === 0) {
      live = false;
      if (frame !== undefined) clock.cancelAnimationFrame?.(frame);
      done();
      return;
    }
    for (const animation of running) {
      if (hooked.has(animation)) continue;
      hooked.add(animation);
      // A cancelled animation rejects `finished`: it has stopped either way.
      animation.finished.then(check, check);
    }
    if (frame === undefined && clock.requestAnimationFrame !== undefined) {
      frame = clock.requestAnimationFrame(() => {
        frame = undefined;
        check();
      });
    }
  };
  check();
  if (!live) return undefined;
  return () => {
    live = false;
    if (frame !== undefined) clock.cancelAnimationFrame?.(frame);
  };
}

const isPresent = <T>(value: T | null | undefined | false): value is T =>
  value !== null && value !== undefined && value !== false;

export function usePresence<T>(value: T | null | undefined | false, options: PresenceOptions = {}): Presence<T> {
  const present = isPresent(value);
  const [phase, setPhase] = useState<Phase>(() => {
    if (!present) return "closed";
    return options.appear === false ? "open" : "entering";
  });
  const [held, setHeld] = useState<T | null>(present ? value : null);
  // Open on the first render with no entrance is settled from the start.
  const [entered, setEntered] = useState(() => present && options.appear === false);
  const element = useRef<Animated | null>(null);

  // Settled during render, so the commit that changes `value` already draws its phase.
  let next = phase;
  if (present && phase === "closed") next = "entering";
  else if (present && phase === "leaving") next = "open";
  else if (!present && (phase === "open" || phase === "entering")) next = "leaving";
  if (next !== phase) setPhase(next);
  if (present && held !== value) setHeld(value);
  if (next === "closed" && held !== null) setHeld(null);
  if (next !== "open" && entered) setEntered(false);

  useLayoutEffect(() => {
    if (phase !== "entering") return;
    // The closed style is computed before the open one is drawn, so the change between them is a transition.
    element.current?.getBoundingClientRect?.();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the second render is the point: closed is committed and measured, then open is drawn before the first paint (a layout effect's measure-then-render)
    setPhase((current) => (current === "entering" ? "open" : current));
  }, [phase]);

  // Open is settled once the entrance it started has ended: the same animations an exit waits on.
  useLayoutEffect(() => {
    if (phase !== "open") return undefined;
    return untilStill(element.current, () => setEntered(true));
  }, [phase]);

  useLayoutEffect(() => {
    if (phase !== "leaving") return undefined;
    return untilStill(element.current, () => setPhase((current) => (current === "leaving" ? "closed" : current)));
  }, [phase]);

  const ref = useCallback((node: object | null) => {
    element.current = node;
  }, []);

  return {
    mounted: next !== "closed",
    shown: next === "open",
    settled: next === "open" && entered,
    leaving: next === "leaving",
    value: present ? value : held,
    ref,
  };
}
