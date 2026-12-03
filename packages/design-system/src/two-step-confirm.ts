/**
 * The two-step confirm, the guard Carbon's `Button` does not ship. The first
 * press arms it and the second, inside a window, confirms; both land on the
 * same button, so the confirm sits exactly where the first press did and
 * nothing else on the page moves between them.
 *
 * - **The guard.** A press within `guardMs` of arming is ignored, so a double
 *   click confirms nothing: the second click of a double click lands inside it.
 *   A held Enter or Space's repeated keydowns are swallowed, so holding the key
 *   presses once and never runs on past the guard into a confirm.
 * - **Cancel.** Escape, the button losing focus, the window passing, or the
 *   hook's `cancel()` (a "Keep it" button beside it) disarms it; a later
 *   press arms again from the start. A press after the
 *   window disarms even when its timer has not run yet.
 * - **Announced.** The status line is an `aria-live` region whose text is the
 *   armed instruction while armed and empty otherwise, so a screen reader hears
 *   that a second press is needed.
 *
 * It is a hook over `createTwoStepConfirm`, not a component: the button is
 * Carbon's own (`DSN-01`, `DSN-14`), with its kind and size the app's. The
 * machine holds the timing and nothing of React, so its tests drive a clock.
 */

import { useLayoutEffect, useRef, useState } from "react";
import { globalClock, type Clock } from "./clock.js";
import { DesignSystemRefusal } from "./refusals.js";

/** Long enough to swallow the second click of a double click; short enough that a deliberate second press is never refused. */
export const TWO_STEP_GUARD_MS = 400;

/** How long an armed confirm waits for its second press. */
export const TWO_STEP_WINDOW_MS = 5000;

/** What a press did. */
export type TwoStepPress = "armed" | "ignored" | "confirmed";

/** The timer the machine runs on; the global one where none is given. */
export type TwoStepClock = Clock;

export interface TwoStepConfirmOptions {
  /** Runs once, on the confirming press. */
  onConfirm: () => void;
  /** Called with the new state on each arm and disarm. */
  onChange?: (armed: boolean) => void;
  guardMs?: number;
  windowMs?: number;
  clock?: TwoStepClock;
}

export interface TwoStepConfirmMachine {
  readonly armed: boolean;
  press(): TwoStepPress;
  /** Escape, blur and the window's end all land here. */
  cancel(): void;
  /** Clears the window's timer, as an unmount does. */
  dispose(): void;
}

export function createTwoStepConfirm(options: TwoStepConfirmOptions): TwoStepConfirmMachine {
  const guardMs = options.guardMs ?? TWO_STEP_GUARD_MS;
  const windowMs = options.windowMs ?? TWO_STEP_WINDOW_MS;
  if (!Number.isFinite(guardMs) || guardMs < 0 || !Number.isFinite(windowMs) || windowMs <= guardMs) {
    throw new DesignSystemRefusal(
      `A two-step confirm takes a guard of zero or more milliseconds and a window longer than it. Received guardMs ${guardMs} and windowMs ${windowMs}.`,
    );
  }
  const clock = options.clock ?? globalClock;
  let armedAt: number | undefined;
  let timer: unknown;

  const disarm = (): void => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    if (armedAt === undefined) return;
    armedAt = undefined;
    options.onChange?.(false);
  };

  return {
    get armed() {
      return armedAt !== undefined;
    },
    press() {
      if (armedAt === undefined) {
        armedAt = clock.now();
        timer = clock.setTimeout(disarm, windowMs);
        options.onChange?.(true);
        return "armed";
      }
      const since = clock.now() - armedAt;
      if (since < guardMs) return "ignored";
      // The window's timer can run late on a busy page; the window still holds.
      if (since >= windowMs) {
        disarm();
        return "ignored";
      }
      disarm();
      options.onConfirm();
      return "confirmed";
    },
    cancel: disarm,
    dispose() {
      if (timer !== undefined) clock.clearTimeout(timer);
      timer = undefined;
      armedAt = undefined;
    },
  };
}

export interface TwoStepConfirmCopy {
  /** The button's text before the first press: the act, "Delete invoice". */
  label: string;
  /** Its text while armed: "Confirm delete". */
  confirmLabel: string;
  /** What the live region says while armed: "Press Confirm delete again to delete the invoice." */
  armedStatus: string;
}

export interface TwoStepConfirm {
  readonly armed: boolean;
  /**
   * Disarms it, moving no focus: a "Keep it" button beside the armed confirm
   * calls it, since a press that does not move focus (Safari's, a tap's)
   * never blurs the confirm. A no-op while disarmed.
   */
  readonly cancel: () => void;
  /** Spread on Carbon's `Button`. */
  readonly buttonProps: {
    readonly children: string;
    readonly onClick: () => void;
    readonly onBlur: () => void;
    readonly onKeyDown: (event: { readonly key: string; readonly repeat?: boolean; preventDefault?(): void }) => void;
  };
  /** Spread on an element beside the button, hidden with Carbon's `cds--visually-hidden`. */
  readonly statusProps: {
    readonly role: "status";
    readonly "aria-live": "polite";
    readonly children: string;
  };
}

function requireCopy(copy: TwoStepConfirmCopy): void {
  for (const field of ["label", "confirmLabel", "armedStatus"] as const) {
    const value: unknown = copy[field];
    if (typeof value !== "string" || value.trim() === "") {
      throw new DesignSystemRefusal(
        `useTwoStepConfirm takes a non-empty ${field}: a button or status line with no text tells nobody what a press does.`,
      );
    }
  }
}

/**
 * The two-step confirm for one Carbon `Button`; see the module header. The
 * machine is created when the button mounts and keeps the first render's
 * `guardMs`, `windowMs` and `clock`; later changes to those three are not read. Only
 * `onConfirm` and `onChange` are taken fresh, from the latest options.
 */
export function useTwoStepConfirm(
  copy: TwoStepConfirmCopy,
  options: TwoStepConfirmOptions,
): TwoStepConfirm {
  requireCopy(copy);
  const [armed, setArmed] = useState(false);
  const latest = useRef(options);
  // After each commit, so a press always reads the options last rendered.
  useLayoutEffect(() => {
    latest.current = options;
  });
  // Created when the button mounts, from the first render's options, and
  // disposed when it unmounts; a remount gets a fresh machine.
  const machine = useRef<TwoStepConfirmMachine | null>(null);
  useLayoutEffect(() => {
    const created = createTwoStepConfirm({
      ...latest.current,
      onConfirm: () => latest.current.onConfirm(),
      onChange: (next) => {
        setArmed(next);
        latest.current.onChange?.(next);
      },
    });
    machine.current = created;
    return () => {
      created.dispose();
      if (machine.current === created) machine.current = null;
    };
  }, []);

  const current = {
    press: () => machine.current?.press(),
    cancel: () => machine.current?.cancel(),
  };
  return {
    armed,
    cancel: current.cancel,
    buttonProps: {
      children: armed ? copy.confirmLabel : copy.label,
      onClick: () => {
        current.press();
      },
      onBlur: () => current.cancel(),
      onKeyDown: (event) => {
        if (event.key === "Escape") current.cancel();
        // A held key's auto-repeat would click on past the guard: only its first keydown presses.
        else if (event.repeat === true && (event.key === "Enter" || event.key === " ")) event.preventDefault?.();
      },
    },
    statusProps: { role: "status", "aria-live": "polite", children: armed ? copy.armedStatus : "" },
  };
}
