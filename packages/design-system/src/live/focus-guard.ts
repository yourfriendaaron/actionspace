/**
 * The user's focus survives a view transition's commit.
 *
 * React records the focused element just before it calls
 * `document.startViewTransition`, and the transition runs React's DOM update a
 * frame later, in its update callback, where React puts focus back on the
 * element it recorded. A key pressed in that frame (Tab onto the next control,
 * a click) moves focus, and React then pulls it back to where it was. The
 * guard wraps the update callback: when the callback leaves focus on the
 * element React recorded although the user had moved it elsewhere in the gap,
 * and that element is still in the page, focus goes back to where the user put
 * it. A focus move the app makes itself inside the callback (a layout effect,
 * `useFocusOnceRendered`) lands on a third element and is left alone.
 *
 * `RouteTransitions` calls it, so an app under it needs no call of its own; an
 * app that starts view transitions without it calls it once at startup, before
 * its first render: `guardFocusAcrossViewTransitions(document)`.
 */

/**
 * The element shape the guard reads. `focus` is optional because
 * `Document.activeElement` is an `Element`, which declares none (an
 * `HTMLElement` or `SVGElement` does), so a DOM `Document` passes as it is and
 * the guard moves focus only to an element that has the method.
 */
export interface GuardedElement {
  readonly isConnected: boolean;
  focus?: (options?: { preventScroll?: boolean }) => void;
}

type Update = () => unknown;

/** What `startViewTransition` takes: the update callback alone, or an options object carrying it. */
export type ViewTransitionArgument = Update | { update?: Update; types?: string[] } | undefined;

/** The document shape the guard patches: what `Document` has. */
export interface GuardedDocument {
  readonly activeElement: GuardedElement | null;
  readonly body: GuardedElement | null;
  startViewTransition?: (arg?: ViewTransitionArgument) => unknown;
}

/** The wrappers this guard set, so a second caller (`RouteTransitions` besides the app's startup) adds no second one. */
const wrappers = new WeakSet<object>();
/** What each design-system wrapper of `startViewTransition` wraps, so a guard sees its own wrapper under another's. */
const wrapped = new WeakMap<object, object>();

/** Records that `wrapper` calls `start`: the press guard's wrapper declares itself here. */
export function wrapsStartViewTransition(wrapper: object, start: object): void {
  wrapped.set(wrapper, start);
}

/** Whether `start`, or a design-system wrapper it calls, is this guard's own. */
function guarded(start: object): boolean {
  for (let current: object | undefined = start; current !== undefined; current = wrapped.get(current)) {
    if (wrappers.has(current)) return true;
  }
  return false;
}

/** Wraps `doc.startViewTransition` once, however often it is called and whatever design-system guard sits above it; a document without it is left as it is. */
export function guardFocusAcrossViewTransitions(doc: GuardedDocument): void {
  const start = doc.startViewTransition;
  if (typeof start !== "function" || guarded(start)) return;
  doc.startViewTransition = function guardedStart(arg?: ViewTransitionArgument): unknown {
    const recorded = doc.activeElement;
    const update = typeof arg === "function" ? arg : arg?.update;
    if (update === undefined) return start.call(doc, arg);
    const guarded: Update = () => {
      const users = doc.activeElement;
      const result = update();
      if (
        users !== recorded &&
        users !== null &&
        users !== doc.body &&
        users.isConnected &&
        typeof users.focus === "function" &&
        doc.activeElement === recorded
      ) {
        users.focus({ preventScroll: true });
      }
      return result;
    };
    return start.call(doc, typeof arg === "function" ? guarded : { ...arg, update: guarded });
  };
  wrappers.add(doc.startViewTransition);
  wrapped.set(doc.startViewTransition, start);
}
