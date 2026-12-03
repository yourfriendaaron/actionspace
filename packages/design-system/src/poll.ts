/**
 * `pollWhenVisible`: the one way a screen polls (`DSN-20`). A fixed-interval
 * timer re-armed after a failure keeps hitting a server that is already
 * struggling, and every open tab hits it at once; this one backs off.
 *
 * - It reads at once when started on a visible page, then every `intervalMs`
 *   plus up to `jitterMs`, so open tabs drift apart.
 * - A failed read (`{ ok: false }`, or a throw) waits a full-jitter draw: a
 *   random wait from 0 to `intervalMs` doubled per failure in a row, capped
 *   at `maxBackoffMs`, so failing tabs spread over the whole window instead
 *   of retrying together. A `retryAfterMs` the server sent (`Retry-After`,
 *   `API-17`) is waited out when it is longer, up to the same cap. A success
 *   returns to the interval.
 * - A hidden page reads nothing: hiding aborts the read in flight and drops
 *   the timer; becoming visible, or the network returning, reads at once.
 * - Each read gets a signal that aborts on its deadline (`withDeadline`'s
 *   timer), when the page hides, when `readNow` supersedes it and when the
 *   poll stops. Pass it to the fetch.
 * - The clock, the random roll and the page are injectable, so a test drives
 *   the cadence; the globals serve where none is given.
 */

import { globalClock } from "./clock.js";
import { DesignSystemRefusal } from "./refusals.js";
import { deadlineMs, startDeadline, type Deadline, type DeadlineClock } from "./live/deadline.js";

export type PollResult = { ok: true } | { ok: false; retryAfterMs?: number };

/** A page event target the poll listens on: `document`, `window`, or a test's stand-in. */
export interface PollTarget {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

/** The page's document as the poll reads it: its visibility, and its `visibilitychange`. */
export interface PollDocument extends PollTarget {
  readonly visibilityState?: string;
}

export interface PollOptions {
  /** The wait between successful reads. */
  intervalMs: number;
  /** The most extra delay added to each wait; a fifth of the interval where none is given. */
  jitterMs?: number;
  /** The longest wait after failures; five minutes, or the interval if longer, where none is given. */
  maxBackoffMs?: number;
  /** The longest one read may take; `DEFAULT_READ_TIMEOUT_MS` where none is given. */
  readTimeoutMs?: number;
  /** The timers the waits run on; the global timers where none is given. */
  clock?: DeadlineClock;
  /** A roll in [0, 1] that scales the jitter; `Math.random` where none is given. */
  random?: () => number;
  /** Where `visibilitychange` fires; the global `document` where none is given. */
  documentTarget?: PollDocument;
  /** Where `online` fires; the global `window` where none is given. */
  windowTarget?: PollTarget;
  /** Whether the page is shown; the document's `visibilityState` where none is given. */
  isVisible?: () => boolean;
}

/** The returned stop, which also reads at once on request. */
export interface PollControl {
  /** Stops polling and aborts the read in flight. */
  (): void;
  /** Reads now in place of the wait, superseding a read in flight; nothing while hidden or stopped. */
  readNow(): void;
}

const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000;

function positive(name: string, value: number | undefined, fallback: number, allowZero = false): number {
  const chosen = value ?? fallback;
  if (!Number.isFinite(chosen) || chosen < 0 || (!allowZero && chosen === 0)) {
    throw new DesignSystemRefusal(
      `pollWhenVisible's ${name} is a ${allowZero ? "non-negative" : "positive"} number of milliseconds. Received ${JSON.stringify(value)}.`,
    );
  }
  return chosen;
}

/** Starts polling; the returned function stops it and aborts the read in flight. */
export function pollWhenVisible(
  read: (signal: AbortSignal) => Promise<PollResult>,
  options: PollOptions,
): PollControl {
  const intervalMs = positive("intervalMs", options.intervalMs, 0);
  const jitterMs = positive("jitterMs", options.jitterMs, Math.round(intervalMs / 5), true);
  const maxBackoffMs = Math.max(positive("maxBackoffMs", options.maxBackoffMs, DEFAULT_MAX_BACKOFF_MS), intervalMs);
  const readTimeoutMs = deadlineMs("pollWhenVisible's readTimeoutMs", options.readTimeoutMs);
  const clock = options.clock ?? globalClock;
  const random = options.random ?? Math.random;
  const page = options.documentTarget ?? (globalThis as unknown as { document?: PollDocument }).document;
  const browser = options.windowTarget ?? (globalThis as unknown as { window?: PollTarget }).window;
  const isVisible =
    options.isVisible ?? ((): boolean => page?.visibilityState === undefined || page.visibilityState === "visible");

  let stopped = false;
  let failures = 0;
  let timer: unknown;
  let reading: Deadline | undefined;

  const roll = (): number => Math.min(Math.max(random(), 0), 1);
  const jitter = (): number => Math.round(roll() * jitterMs);

  function cancel(): void {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    reading?.abort();
    reading = undefined;
  }

  function schedule(waitMs: number): void {
    if (stopped || !isVisible()) return;
    timer = clock.setTimeout(() => {
      timer = undefined;
      void readNow();
    }, waitMs);
  }

  async function readNow(): Promise<void> {
    if (stopped || !isVisible()) return;
    cancel();
    const deadline = startDeadline(readTimeoutMs, clock);
    reading = deadline;
    let result: PollResult;
    try {
      // The abort settles the read even when `read` ignores its signal.
      result = await Promise.race([read(deadline.signal), deadline.aborted]);
    } catch {
      result = { ok: false };
    } finally {
      deadline.end();
    }
    // Hidden, stopped or superseded: whoever aborted it decides what runs next.
    if (reading !== deadline) return;
    reading = undefined;
    if (result.ok) {
      failures = 0;
      schedule(intervalMs + jitter());
      return;
    }
    failures += 1;
    const draw = Math.round(roll() * Math.min(intervalMs * 2 ** failures, maxBackoffMs));
    const retryAfter =
      typeof result.retryAfterMs === "number" && Number.isFinite(result.retryAfterMs)
        ? Math.min(Math.max(result.retryAfterMs, 0), maxBackoffMs)
        : 0;
    schedule(Math.max(draw, retryAfter));
  }

  const onVisibility = (): void => {
    if (isVisible()) void readNow();
    else cancel();
  };
  const onOnline = (): void => {
    void readNow();
  };

  page?.addEventListener("visibilitychange", onVisibility);
  browser?.addEventListener("online", onOnline);
  void readNow();

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    cancel();
    page?.removeEventListener("visibilitychange", onVisibility);
    browser?.removeEventListener("online", onOnline);
  };
  return Object.assign(stop, {
    readNow: (): void => {
      void readNow();
    },
  });
}
