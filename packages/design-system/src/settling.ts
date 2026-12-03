/**
 * Which animations a wait for settled motion waits out (`DSN-22`), in one
 * place: `usePresence` holds an element through its exit on it, and
 * `motionSettled` holds a check until no animation on the page meets it.
 *
 * An animation is waited on while it plays or is about to (`running`, or
 * `pending` on its way to playing) on the document's timeline, and ends. A
 * paused animation never finishes on its own, a scroll-driven one
 * (`animation-timeline: scroll()` or `view()`) moves only as its scroller
 * scrolls, and an infinite one (a skeleton's shimmer) never ends, so none of
 * them is waited on.
 *
 * `motionSettled` sends this function's source into the page, so it reads
 * nothing outside its own arguments.
 */

/** What the wait reads of an animation; a browser's `Animation`. */
export interface SettlingAnimation {
  readonly playState: string;
  readonly pending: boolean;
  readonly timeline: object | null;
  readonly effect: { getComputedTiming(): { endTime?: number | string } } | null;
}

/** Whether a wait for settled motion waits on `animation`; `documentTimeline` is the page's `DocumentTimeline`. */
export function awaitsAnimation(animation: SettlingAnimation, documentTimeline: unknown): boolean {
  if (animation.playState !== "running" && !animation.pending) return false;
  if (typeof documentTimeline !== "function" || !(animation.timeline instanceof documentTimeline)) return false;
  return animation.effect?.getComputedTiming().endTime !== Infinity;
}
