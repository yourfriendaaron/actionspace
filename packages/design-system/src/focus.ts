/**
 * `useFocusOnceRendered` (`DSN-24`): move focus to an element after the
 * commit that renders it. Focus asked for in the event that also renders the
 * target (open a panel, then focus its first field) lands on nothing, and a
 * `requestAnimationFrame` guess fails whenever the target renders later than
 * one frame: after a lazy chunk, a transition or a read. Here the target's
 * ref focuses it when React attaches it, whenever that commit comes; a
 * target already on the page is focused after the next commit of the hook's
 * component.
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

/** What focusing needs of the target; the DOM element in a browser. */
interface FocusTarget {
  readonly isConnected: boolean;
  focus(): void;
}

export interface FocusOnceRendered<T> {
  /** The target's ref: attach it to the element that is to take focus. */
  ref: (element: T | null) => void;
  /** Asks for focus; it moves once the target is rendered and on the page. */
  request(): void;
}

export function useFocusOnceRendered<T = HTMLElement>(): FocusOnceRendered<T> {
  const element = useRef<T | null>(null);
  const pending = useRef(false);
  const [, setRequests] = useState(0);

  const tryFocus = useCallback((): void => {
    const target = element.current as unknown as FocusTarget | null;
    if (!pending.current || target === null || !target.isConnected) return;
    pending.current = false;
    target.focus();
  }, []);

  // No dependency list: every commit of this component may be the one that
  // put the target on the page.
  useLayoutEffect(() => {
    tryFocus();
  });

  const ref = useCallback(
    (next: T | null): void => {
      element.current = next;
      tryFocus();
    },
    [tryFocus],
  );

  const request = useCallback((): void => {
    pending.current = true;
    // A commit of this component, so a target already rendered is focused after it.
    setRequests((count) => count + 1);
  }, []);

  return useMemo(() => ({ ref, request }), [ref, request]);
}
