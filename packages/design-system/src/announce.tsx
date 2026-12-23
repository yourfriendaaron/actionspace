/**
 * One polite announcer per app, and a toast that speaks through it
 * (`DSN-24`). Two live regions saying the same thing make a screen reader
 * say it twice, and a live region mounted with its text already in it is
 * often not read at all; so the app holds one region, mounted empty with
 * the app, and everything that needs saying goes through `useAnnounce`.
 *
 * - `AnnouncerProvider` renders its children and one visually hidden
 *   `role="status"` region. Announcing writes the region's text directly, so
 *   it renders nothing; the same message twice is cleared first, so it is
 *   read again. Messages given close together are said one after another, in
 *   order, each left in the region for `ANNOUNCE_HOLD_MS`; one already waiting
 *   is not queued twice.
 * - `Toast` is Carbon's `ToastNotification` with `aria-live="off"`: what it
 *   says is announced once through the provider when it appears. It slides
 *   up over Carbon's `$duration-moderate-02` on the entrance curve and, when
 *   it is closed or its timeout ends, drops away over `$duration-fast-02` on
 *   the exit curve, `inert`, before it unmounts and `onClose` is called
 *   (`usePresence`, `DSN-22`). `open={false}` plays the same exit, and
 *   `open` back to `true` during it reopens the toast.
 * - With an `action` (Undo) it is Carbon's `ActionableNotification` in its
 *   toast form, `role="status"` and `aria-live="off"` like the plain one,
 *   its action button in the tab order; pressing it runs the action and
 *   closes the toast, with the same exit, unless the action says `keepOpen`.
 *   Its announcement ends "Action available: <label>.", as focus never moves
 *   to the button.
 *   An action that returns a promise holds the toast open, busy and its
 *   timeout held, until it settles: resolved, the toast closes; refused, it
 *   says what did not go through and why (`DSN-15`) and offers it again.
 * - Escape with focus inside closes either kind, through the same exit and
 *   `onClose`; Escape from elsewhere on the page leaves it.
 * - Its `timeout` pauses while the pointer is over it or focus is inside it
 *   and resumes with the time it had left.
 * - Outside a provider `useAnnounce` refuses, because a silent toast does not
 *   announce itself.
 */

import { ActionableNotification, FeatureFlags, ToastNotification } from "@carbon/react";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { SignInRedirect } from "./app/sign-in-redirect.js";
import { errorCodes, errorSentences, sentenceForCode, type ErrorCode } from "./error-codes.js";
import { useHeldTimeout } from "./held-timeout.js";
import { useSessionEnd } from "./live/use-session-end.js";
import { usePresence } from "./presence.js";
import { DesignSystemRefusal, oneOf, refuseEscapeHatches } from "./refusals.js";

/** How long the region stays empty before a message, so a repeated one is read again. */
export const ANNOUNCE_CLEAR_MS = 50;

/**
 * How long a message stays in the region before the next one waiting replaces
 * it. Changed sooner, a polite region is read as its last message alone (NVDA
 * merges a burst, VoiceOver reads the live DOM); 350 to 500 ms is the pause
 * advised between updates (Sara Soueidan, "Accessible notifications with ARIA
 * Live Regions (Part 2)"), its longer end taken for a slow machine.
 */
export const ANNOUNCE_HOLD_MS = 500;

type Announce = (message: string) => void;

const AnnouncerContext = createContext<Announce | undefined>(undefined);

export interface AnnouncerProviderProps {
  children?: ReactNode;
}

export function AnnouncerProvider(props: AnnouncerProviderProps): ReactNode {
  refuseEscapeHatches("AnnouncerProvider", props);
  const region = useRef<HTMLDivElement | null>(null);
  // Said in turn; the timer runs while the region is being cleared for the first or holds the one before it.
  const waiting = useRef<string[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const announce = useCallback<Announce>((message) => {
    const text = message.trim();
    if (region.current === null || text === "" || waiting.current.includes(text)) return;
    waiting.current.push(text);
    if (timer.current === undefined) sayNext();

    function sayNext(): void {
      timer.current = undefined;
      const node = region.current as { textContent: string } | null;
      if (node === null || waiting.current.length === 0) return;
      node.textContent = "";
      timer.current = setTimeout(() => {
        node.textContent = waiting.current.shift() ?? "";
        timer.current = setTimeout(sayNext, ANNOUNCE_HOLD_MS);
      }, ANNOUNCE_CLEAR_MS);
    }
  }, []);

  // What was said may name what the ended session read.
  useSessionEnd(() => {
    waiting.current = [];
    if (region.current !== null) (region.current as { textContent: string }).textContent = "";
  });

  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = undefined;
      waiting.current = [];
    },
    [],
  );

  return (
    <AnnouncerContext.Provider value={announce}>
      {props.children}
      <div
        ref={region}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="cds--visually-hidden"
        data-cf="announcer"
      />
    </AnnouncerContext.Provider>
  );
}

/** The app's announcer: say a sentence to a screen reader, politely. */
export function useAnnounce(): Announce {
  const announce = useContext(AnnouncerContext);
  if (announce === undefined) {
    throw new DesignSystemRefusal(
      "useAnnounce and Toast speak through the app's one announcer and must be rendered inside <AnnouncerProvider> (DSN-24).",
    );
  }
  return announce;
}

const TOAST_KINDS = ["success", "info", "warning", "error"] as const;

/** The one act a toast offers, such as Undo, drawn as Carbon's action button. */
export interface ToastAction {
  /** The button's text: the verb for what it does ("Undo"). */
  label: string;
  /**
   * Runs when the person presses it. A returned promise is its request: while it runs the toast stays
   * open, the button reads `busyLabel` and takes no second press, and the timeout is held. Resolved, the
   * toast closes with its exit (unless `keepOpen`) and announces the sentence it resolved to, if any
   * ("Restored."); rejected (or thrown), the toast shows the refusal as a sentence and offers the action
   * again, its timeout held until the person acts or closes it.
   */
  onClick: () => void | Promise<unknown>;
  /** The button's text while its request runs, as an "-ing" verb ("Undoing…"); "Working…" unless given. */
  busyLabel?: string;
  /**
   * The app's own sentence for a refusal: an app's own code, or a standard one it words its own way (a
   * `conflict` that means "That was already changed."). `undefined` leaves it to the package: an
   * `ERR-03` code reads its `errorSentences` line, and anything else, or a `refusalSentence` that throws,
   * reads `internal_error`'s, never the error's own text.
   */
  refusalSentence?: (thrown: unknown) => string | undefined;
  /**
   * Keeps the toast open once the action is done, its action offered again and its timeout counting
   * afresh; the person closes it with its close control or Escape, and the screen with `open={false}`.
   */
  keepOpen?: boolean;
}

/** The busy label of an action that names none. */
const BUSY_LABEL = "Working…";

/** A value with a `then`, as a returned promise is. */
export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

/**
 * The sentence a refused action shows (`DSN-15`): the action's own `refusalSentence` when it gives one,
 * else a rejection carrying an `ERR-03` code (an `ApiError`, or any refusal envelope) reads that code's
 * sentence, and anything else `internal_error`'s. `null` for a `SignInRedirect`: the browser is on its
 * way to sign-in, so the toast shows no refusal, as a screen does (`failureOf`).
 */
function refusalText(thrown: unknown, own: ToastAction["refusalSentence"]): string | null {
  if (thrown instanceof SignInRedirect) return null;
  let mine: string | undefined;
  try {
    mine = own?.(thrown);
  } catch {
    // An app's wording that fails is no reason to keep the refusal from the person.
    return errorSentences.internal_error;
  }
  if (mine !== undefined) return mine;
  const code = typeof thrown === "object" && thrown !== null ? (thrown as { code?: unknown }).code : undefined;
  if (typeof code === "string" && (errorCodes as readonly string[]).includes(code)) {
    const sentence = sentenceForCode(code as ErrorCode);
    if (sentence !== undefined) return sentence;
  }
  return errorSentences.internal_error;
}

/** What the toast's busy action button is: the one member read, so the package needs no DOM library. */
interface ButtonHolder {
  querySelector(selector: string): { setAttribute(name: string, value: string): void; removeAttribute(name: string): void } | null;
}

export interface ToastProps {
  kind: (typeof TOAST_KINDS)[number];
  /** The outcome, as a sentence the person reads. */
  title: string;
  subtitle?: string;
  /** An act on the outcome, such as Undo: Carbon's actionable toast, its button in the tab order. */
  action?: ToastAction;
  /**
   * Whether it shows; `true` unless given. Turning it `false` plays the exit and then calls `onClose`, as
   * closing itself does, so a screen that clears its toast (on Back) gets the exit; turning it `true` again
   * during the exit reopens it.
   */
  open?: boolean;
  /** Called when the person closes it, its action closes it, its timeout ends or `open` turns false, once its exit has played and it has unmounted. */
  onClose?: () => void;
  /** Milliseconds before it closes itself, paused while the pointer is over it or focus is inside it; it stays where none is given. */
  timeout?: number;
}

export function Toast(props: ToastProps): ReactNode {
  refuseEscapeHatches("Toast", props);
  const kind = oneOf("Toast", "kind", TOAST_KINDS, props.kind);
  const { title, subtitle, action, onClose, timeout } = props;
  const open = props.open !== false;
  const announce = useAnnounce();
  // Closed by itself: its close control, its action or its timeout. Opening again clears it.
  const [selfClosed, setSelfClosed] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setSelfClosed(false);
  }
  const closing = !open || selfClosed;
  const { mounted, shown, leaving, ref } = usePresence(!closing);
  const latestOnClose = useRef(onClose);
  // `onClose` answers a toast that was shown going, never one mounted closed.
  const wasMounted = useRef(mounted);
  // The action's request: running (read in the press, so a second press in the same frame sees it), and the refusal it last met.
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const live = useRef(true);
  const box = useRef<ButtonHolder | null>(null);
  const attach = useCallback(
    (element: object | null) => {
      ref(element);
      box.current = element as ButtonHolder | null;
    },
    [ref],
  );

  useEffect(() => {
    latestOnClose.current = onClose;
  });

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // A refused action is the toast's message now: what did not go through, and why.
  const shownKind = action !== undefined && refusal !== null ? "error" : kind;
  const shownTitle = action !== undefined && refusal !== null ? `${action.label} did not go through.` : title;
  const shownSubtitle = action !== undefined && refusal !== null ? refusal : subtitle;

  // The action is a button the person is never moved to, so the message names it: "Action available: Undo."
  const actionLabel = action?.label;
  useEffect(() => {
    if (!open) return;
    const message = shownSubtitle === undefined ? shownTitle : `${shownTitle} ${shownSubtitle}`;
    if (actionLabel === undefined) {
      announce(message);
      return;
    }
    announce(`${/[.!?]$/.test(message) ? message : `${message}.`} Action available: ${actionLabel}.`);
  }, [announce, open, shownTitle, shownSubtitle, actionLabel]);

  // Carbon's action button takes no props of its own: a busy one is marked unavailable on the node.
  useLayoutEffect(() => {
    const button = box.current?.querySelector(".cds--actionable-notification__action-button");
    if (busy) button?.setAttribute("aria-disabled", "true");
    else button?.removeAttribute("aria-disabled");
  }, [busy, mounted]);

  // The toast's own timer: Carbon's unmounts it at once, with no exit, and
  // never pauses. It stops while the pointer is over the toast or focus is in
  // it, so its action can be reached (WCAG 2.2.1), and runs on from the time
  // it had left. A running or refused action holds it until the person acts or closes it.
  const holdHandlers = useHeldTimeout(
    timeout,
    closing || busy || refusal !== null ? null : "open",
    () => {
      setSelfClosed(true);
    },
    closing,
  );

  // The app hears the close once the exit has played and the toast is gone.
  useEffect(() => {
    if (wasMounted.current && !mounted) latestOnClose.current?.();
    wasMounted.current = mounted;
  }, [mounted]);

  if (!mounted) {
    // Gone, it forgets its refusal, so opening it again starts from its own message.
    if (refusal !== null) setRefusal(null);
    return null;
  }
  const close = (): false => {
    setSelfClosed(true);
    // Carbon keeps it mounted, so the exit can play before it goes.
    return false;
  };
  const press = (pressed: ToastAction): void => {
    if (running.current) return;
    const done = (): void => {
      if (pressed.keepOpen === true) setRefusal(null);
      else setSelfClosed(true);
    };
    const refused = (thrown: unknown): void => {
      running.current = false;
      setBusy(false);
      const sentence = refusalText(thrown, pressed.refusalSentence);
      // A sign-in redirect shows no refusal: the browser is on its way to sign-in.
      if (sentence !== null) setRefusal(sentence);
    };
    let result: unknown;
    try {
      result = pressed.onClick();
    } catch (thrown) {
      refused(thrown);
      return;
    }
    if (!isThenable(result)) {
      done();
      return;
    }
    running.current = true;
    setBusy(true);
    result.then(
      (value: unknown) => {
        if (!live.current) return;
        running.current = false;
        setBusy(false);
        done();
        // What the action did, in its own words ("Restored.").
        if (typeof value === "string" && value !== "") announce(value);
      },
      (thrown: unknown) => {
        if (live.current) refused(thrown);
      },
    );
  };
  return (
    <div
      ref={attach}
      className={shown ? "as-ds-toast as-ds-toast--shown" : "as-ds-toast"}
      inert={leaving}
      {...holdHandlers}
      // Escape with focus inside closes either kind: Carbon's plain toast has no Escape of its own.
      onKeyDown={(event: { key: string }) => {
        if (event.key === "Escape") close();
      }}
    >
      {action === undefined ? (
        <ToastNotification
          kind={kind}
          title={title}
          {...(subtitle === undefined ? {} : { subtitle })}
          onClose={close}
          aria-live="off"
          lowContrast
        />
      ) : (
        // Carbon's toast with an action: a status, not its default alertdialog, so it neither takes focus
        // nor traps it, and without the focus sentinels that would be two invisible tab stops.
        <FeatureFlags enableFocusWrapWithoutSentinels>
          <ActionableNotification
            kind={shownKind}
            title={shownTitle}
            {...(shownSubtitle === undefined ? {} : { subtitle: shownSubtitle })}
            actionButtonLabel={busy ? (action.busyLabel ?? BUSY_LABEL) : action.label}
            onActionButtonClick={() => {
              press(action);
            }}
            onClose={close}
            closeOnEscape={false}
            role="status"
            aria-live="off"
            lowContrast
          />
        </FeatureFlags>
      )}
    </div>
  );
}
