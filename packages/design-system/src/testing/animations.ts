/**
 * Holding an element's motion in a test DOM (`DSN-22`): a test DOM has no
 * `getAnimations`, so `usePresence` and what is built on it (`Collapse`,
 * `Toast`, `RecordModal`, `RecordSidePanel`) find nothing to wait on and
 * unmount a leaving element on the commit that closes it.
 * `holdAnimation(element)` makes the element report one running, finite
 * transition on the document's timeline, as a browser's does while it
 * plays, until the test calls `finish()`: the element stays leaving (or
 * entering, not yet `settled`) in between, so a unit test sees that state.
 *
 * It needs a test DOM with `document.timeline` and a global
 * `DocumentTimeline`, as happy-dom has: `usePresence` waits only on a
 * transition on the document's timeline. jsdom has neither, so there the
 * held transition is not waited on and the element unmounts at once.
 *
 * Hold the element before the render that closes it, since the exit reads
 * the element's animations as it starts. Holding one element twice holds it
 * until both are finished. `finish()` runs inside React's `act`, arriving by
 * dynamic import as `typeInto`'s does; the test sets
 * `IS_REACT_ACT_ENVIRONMENT`.
 */

/** A transition a test holds: one the element reports until `finish()` ends it. */
export interface HeldAnimation {
  /** Ends it, as a browser does when the transition completes, and lets React commit what follows. */
  finish(): Promise<void>;
}

interface Held {
  playState: string;
  readonly pending: boolean;
  readonly timeline: object | null;
  readonly effect: { getComputedTiming(): { endTime: number } };
  readonly finished: Promise<void>;
}

type GetAnimations = (options?: { subtree?: boolean }) => unknown[];

/** The transitions held on each element, read by the `getAnimations` installed on it. */
const holds = new WeakMap<object, Held[]>();

/** The document timeline a test DOM gives the element, which `usePresence` checks a transition runs on. */
function timelineOf(element: object): object | null {
  const owner = (element as { ownerDocument?: { timeline?: object } }).ownerDocument;
  const fallback = (globalThis as { document?: { timeline?: object } }).document;
  return owner?.timeline ?? fallback?.timeline ?? null;
}

/** Makes `element` report one running transition until the returned hold's `finish()`. */
export function holdAnimation(element: object | null | undefined): HeldAnimation {
  if (element === null || element === undefined) {
    throw new Error("holdAnimation needs the element whose motion the test holds, and none was rendered");
  }
  let held = holds.get(element);
  if (held === undefined) {
    const list: Held[] = [];
    held = list;
    holds.set(element, list);
    const own = (element as { getAnimations?: GetAnimations }).getAnimations?.bind(element);
    Object.defineProperty(element, "getAnimations", {
      configurable: true,
      value: (options?: { subtree?: boolean }) => [...(own?.(options) ?? []), ...list],
    });
  }
  let resolve = (): void => {};
  const animation: Held = {
    playState: "running",
    pending: false,
    timeline: timelineOf(element),
    effect: { getComputedTiming: () => ({ endTime: 240 }) },
    finished: new Promise<void>((done) => {
      resolve = done;
    }),
  };
  held.push(animation);
  const list = held;
  return {
    async finish() {
      const { act } = await import("react");
      await act(async () => {
        animation.playState = "finished";
        const at = list.indexOf(animation);
        if (at !== -1) list.splice(at, 1);
        resolve();
        await animation.finished;
      });
    },
  };
}
