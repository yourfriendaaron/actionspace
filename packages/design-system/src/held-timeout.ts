/**
 * A timeout that stops while the pointer is over its element or focus is in
 * it, and runs on from the time it had left, so what the element offers can
 * be reached before it goes (WCAG 2.2.1). `Toast` counts its seconds with
 * it, the calendar's Undo toast among them.
 *
 * The pointer and focus hold apart: the pointer leaving while focus is still
 * inside keeps the timeout held, and focus moving between controls inside
 * does not let it go.
 */

import { useEffect, useMemo, useRef, useState } from "react";

/** The handlers the element whose hover and focus hold the timeout spreads onto itself. */
export interface HoldHandlers {
  onPointerEnter(): void;
  onPointerLeave(): void;
  onFocus(): void;
  onBlur(event: { currentTarget: unknown; relatedTarget: unknown }): void;
}

/** How long the run has left, for the run and the `ms` it was counted from; a spent run has fired. */
interface TimeLeft {
  run: unknown;
  ms: number | undefined;
  left: number;
  spent: boolean;
}

/** No run is counting. */
const IDLE: TimeLeft = { run: null, ms: undefined, left: 0, spent: false };

/**
 * Calls `onTimeout` once `ms` has passed outside the holds, once per run.
 * `run` names one count: a new value, or a new `ms`, starts from the full
 * `ms`, and `null` or an `ms` that is not above zero counts nothing and ends
 * the run, so the same value given again later counts afresh.
 *
 * `gone` says the element is on its way out. One made inert, or removed, under
 * the pointer hears no `pointerleave`, so its holds end with it: opened again,
 * it is held by what comes to it then.
 */
export function useHeldTimeout(ms: number | undefined, run: unknown, onTimeout: () => void, gone = false): HoldHandlers {
  const [held, setHeld] = useState(false);
  // Read in the handlers, so a pointer leaving straight after focus came in sees it.
  const holds = useRef({ pointed: false, focused: false });
  const left = useRef<TimeLeft>(IDLE);
  const latestOnTimeout = useRef(onTimeout);

  useEffect(() => {
    latestOnTimeout.current = onTimeout;
  });

  useEffect(() => {
    if (ms === undefined || ms <= 0 || run === null) {
      left.current = IDLE;
      return undefined;
    }
    if (left.current.run !== run || left.current.ms !== ms) left.current = { run, ms, left: ms, spent: false };
    if (held || left.current.spent) return undefined;
    const started = Date.now();
    let fired = false;
    const timer = setTimeout(() => {
      fired = true;
      left.current = { run, ms, left: 0, spent: true };
      latestOnTimeout.current();
    }, left.current.left);
    return () => {
      clearTimeout(timer);
      if (!fired) left.current = { run, ms, left: Math.max(0, left.current.left - (Date.now() - started)), spent: false };
    };
  }, [ms, run, held]);

  if (gone && held) setHeld(false);
  useEffect(() => {
    if (gone) holds.current = { pointed: false, focused: false };
  }, [gone]);

  // One identity for the handlers, so a memoised node that spreads them is not drawn again for them.
  return useMemo(() => {
    const hold = (change: Partial<{ pointed: boolean; focused: boolean }>): void => {
      holds.current = { ...holds.current, ...change };
      setHeld(holds.current.pointed || holds.current.focused);
    };
    return {
      onPointerEnter: () => {
        hold({ pointed: true });
      },
      onPointerLeave: () => {
        hold({ pointed: false });
      },
      onFocus: () => {
        hold({ focused: true });
      },
      onBlur: (event) => {
        // The package builds without the DOM library: the element is typed by the one member read.
        const element = event.currentTarget as { contains(other: unknown): boolean };
        if (!element.contains(event.relatedTarget)) hold({ focused: false });
      },
    };
  }, []);
}
