/**
 * The per-wait deadline every UI read carries (`DSN-20`), joined to the
 * caller's own signal: a read or a save that hangs fails rather than
 * spinning. `withDeadline` wraps a fetch with it, for the live client and for
 * any read an app makes outside one; `pollWhenVisible` puts each of its reads
 * under the same deadline.
 *
 * - One controller per request, aborted by the timer or by the caller's
 *   signal (a `Request`'s own where the init has none), forwarded by a
 *   listener removed when the request ends.
 * - The abort settles the fetch and every body read even when the fetch
 *   ignores its signal; it aborts with a `TimeoutError`.
 * - The timer starts again when the response arrives and on each body chunk,
 *   so the deadline bounds every wait, not the whole exchange: a stream that
 *   keeps sending (a model's answer) runs as long as it sends, and one that
 *   stalls fails. It is cleared when the body is read to its end, fails, is
 *   cancelled or the request aborts; a body nobody reads is cut off at the
 *   deadline.
 * - `AbortSignal.any` can fail to fire and holds no timer to clear, so it is
 *   not used.
 */

import { globalClock } from "../clock.js";
import { DEFAULT_READ_TIMEOUT_MS } from "../read-timeout.js";
import { DesignSystemRefusal } from "../refusals.js";

/** The request surface a deadline wraps; `fetch` in a browser. */
export type LiveFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * The page's own `fetch`, read on every call, so one a test or a tool puts on
 * the page later is the one used. Package-internal: the app runtime's API
 * client hands it to `withDeadline`, and `createLiveClient` sends through it
 * when the app gives no `fetch`.
 */
export const pageFetch: LiveFetch = (input, init) => globalThis.fetch(input, init);

/**
 * Whether `input` goes to `origin`, the page's own. The URL parser decides,
 * as `fetch` resolves it: a path does, a protocol-relative `//host` does not.
 * With no origin known, or an opaque one (`"null"`), only a URL that
 * resolves to the page itself does. Package-internal: the session gate and
 * the live client touch only the app's own calls.
 */
export function ownOrigin(input: string | URL | Request, origin: string | undefined): boolean {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const base = origin === undefined || origin === "null" ? OPAQUE_PAGE : origin;
  try {
    return new URL(href, base).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

/** The stand-in base a page with no usable origin resolves against; no request goes to it. */
const OPAQUE_PAGE = "http://page.invalid";

/** The timer a deadline runs on; the global timers where none is given. */
export interface DeadlineClock {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface DeadlineOptions {
  /** The longest each wait may take; `DEFAULT_READ_TIMEOUT_MS` where none is given. */
  timeoutMs?: number;
  clock?: DeadlineClock;
}

/** Statuses whose response has no body (Fetch: null body status). */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304]);

/** The deadline in milliseconds, refused unless it is a positive number. */
export function deadlineMs(owner: string, value: number | undefined): number {
  const chosen = value ?? DEFAULT_READ_TIMEOUT_MS;
  if (!Number.isFinite(chosen) || chosen <= 0) {
    throw new DesignSystemRefusal(
      `${owner} is a positive number of milliseconds. Received ${JSON.stringify(value)}.`,
    );
  }
  return chosen;
}

/** One wait's deadline: its signal, a promise that rejects when it aborts, and the timer's controls. */
export interface Deadline {
  readonly signal: AbortSignal;
  /** Rejects with the abort's reason; race each wait against it. */
  readonly aborted: Promise<never>;
  /** Starts the timer again: the next wait has the whole deadline. */
  arm(): void;
  /** Clears the timer and the caller's listener; the signal no longer aborts. */
  end(): void;
  /** Aborts at once with `reason`. */
  abort(reason?: unknown): void;
}

/**
 * A deadline of `timeoutMs` joined to `caller`, armed. Package-internal: the
 * one timer behind `withDeadline` and `pollWhenVisible`.
 */
export function startDeadline(timeoutMs: number, clock: DeadlineClock, caller?: AbortSignal): Deadline {
  const controller = new AbortController();
  let timer: unknown;
  let ended = false;
  const end = (): void => {
    if (ended) return;
    ended = true;
    clock.clearTimeout(timer);
    caller?.removeEventListener("abort", onCallerAbort);
  };
  const arm = (): void => {
    if (ended) return;
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = clock.setTimeout(() => {
      controller.abort(
        new DOMException(`The request waited past its ${String(timeoutMs)} ms deadline.`, "TimeoutError"),
      );
    }, timeoutMs);
  };
  function onCallerAbort(): void {
    controller.abort(caller?.reason);
  }
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => {
        end();
        reject(controller.signal.reason);
      },
      { once: true },
    );
  });
  aborted.catch(() => undefined);
  if (caller?.aborted === true) controller.abort(caller.reason);
  else {
    caller?.addEventListener("abort", onCallerAbort, { once: true });
    arm();
  }
  return { signal: controller.signal, aborted, arm, end, abort: (reason) => controller.abort(reason) };
}

/** `fetch` with every wait under the deadline, joined to the caller's signal. */
export function withDeadline(fetch: LiveFetch, options: DeadlineOptions = {}): LiveFetch {
  const timeoutMs = deadlineMs("withDeadline's timeoutMs", options.timeoutMs);
  const clock = options.clock ?? globalClock;
  return async (input, init = {}) => {
    const own =
      init.signal ?? (typeof Request !== "undefined" && input instanceof Request ? input.signal : undefined);
    if (own?.aborted === true) throw own.reason;
    const deadline = startDeadline(timeoutMs, clock, own ?? undefined);
    let response: Response;
    try {
      response = await Promise.race([fetch(input, { ...init, signal: deadline.signal }), deadline.aborted]);
    } catch (error) {
      deadline.end();
      throw error;
    }
    // An injected fetch may answer with no body property at all, and a null-body status cannot carry one.
    if (response.body == null || NULL_BODY_STATUSES.has(response.status)) {
      deadline.end();
      return response;
    }
    deadline.arm();
    try {
      return rewrapped(response, response.body, deadline);
    } catch (error) {
      // A locked body, or a Response the platform will not build: the timer and listener go with it.
      deadline.end();
      throw error;
    }
  };
}

/** The response with its body read under the deadline, re-armed on each chunk. */
function rewrapped(response: Response, source: ReadableStream<Uint8Array>, deadline: Deadline): Response {
  const reader = source.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(stream) {
      try {
        const chunk = await Promise.race([reader.read(), deadline.aborted]);
        if (chunk.done) {
          deadline.end();
          stream.close();
        } else {
          deadline.arm();
          stream.enqueue(chunk.value);
        }
      } catch (error) {
        deadline.end();
        reader.cancel(error).catch(() => undefined);
        stream.error(error);
      }
    },
    cancel(reason) {
      deadline.end();
      return reader.cancel(reason);
    },
  });
  const copy = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  // A constructed Response forgets where it came from; the caller still needs that to judge a redirect.
  Object.defineProperty(copy, "url", { value: response.url });
  Object.defineProperty(copy, "redirected", { value: response.redirected });
  return copy;
}
