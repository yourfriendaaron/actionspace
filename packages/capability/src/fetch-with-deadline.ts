/**
 * The bounded outbound call (`ARCH-21b`): `fetchWithDeadline` gives one
 * `fetch` an explicit deadline inside the caller's budget, one retry on no
 * answer, `429` or `5xx` that honours `Retry-After`, and a log line naming the
 * method and the target. `createSingleFlightToken` shares one bounded fetch of
 * a credential among concurrent callers and caches it to a margin before
 * expiry.
 *
 * The deadline is one `AbortController` per attempt with a `setTimeout` that
 * is always cleared, and it covers connect, headers and the body read: the
 * response comes back with its body already read, so a target that trickles
 * bytes is cut off like one that never answers. The body is capped too: one
 * past `maxBytes`, declared or streamed, is refused instead of buffered, so a
 * target that never stops sending cannot spend the app's memory. The
 * platform's own timeouts never stop a trickling body. `AbortSignal.timeout`
 * cannot be cleared and `AbortSignal.any` can fail to fire, so neither is
 * used; the caller's own `signal` is forwarded by a listener removed when the
 * attempt ends.
 */

import type { Logger } from "./ports.js";

/** RFC 9110 §9.2.2: repeating one of these has the effect of sending it once. */
const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE", "TRACE"]);

/** The wait before the retry when the target sends no `Retry-After`. */
export const DEFAULT_RETRY_DELAY_MS = 250;

/** The most a response body may be unless the caller sets `maxBytes`. */
export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export interface OutboundRetry {
  /**
   * `idempotent` (the default) retries only a method whose repeat is harmless;
   * `all` is the caller's statement that the target deduplicates a repeat
   * (an idempotency key, a row id the target deduplicates on).
   */
  methods?: "idempotent" | "all";
  /** Default 250 ms (`DEFAULT_RETRY_DELAY_MS`); a `Retry-After` replaces it. */
  delayMs?: number;
}

export interface FetchWithDeadlineOptions extends Omit<RequestInit, "signal"> {
  /** One attempt's deadline, from sending to the last body byte. */
  deadlineMs: number;
  /**
   * Everything this call may take, the retry and its wait included, from the
   * moment it starts. Default `deadlineMs`, so a stalled first attempt spends
   * it and a fast refusal leaves the rest for the retry.
   */
  budget?: number;
  /**
   * The most a response body may be, in bytes; one past it is refused with
   * `OutboundResponseTooLarge` and never buffered whole. A declared
   * `Content-Length` over the cap is refused before the body is read, and a
   * streamed body is cancelled at the byte that passes it. Default 5 MiB
   * (`DEFAULT_MAX_RESPONSE_BYTES`).
   */
  maxBytes?: number;
  /**
   * `false` for no retry. Default `{ methods: "idempotent" }`. A retry
   * resends the body, so a retryable call takes a string, a buffer or a
   * `Request` body: a one-shot stream cannot be sent twice.
   */
  retry?: false | OutboundRetry;
  /**
   * Writes `outbound_call_failed` per failed attempt and `outbound_call_finished`.
   * Required: a failed attempt that is retried leaves no other trace.
   */
  logger: Logger;
  /** A fixed name for what is called (`kernel_audit`, `identity_token`): never a URL, which may carry a secret (`OBS-09`). */
  target: string;
  /** Rides every line as `correlation_id`. */
  correlationId?: string;
  /** The caller's own cancel; it stops the call and is never retried. */
  signal?: AbortSignal;
  /** Default `globalThis.fetch`; a connector hands in its injected one. */
  fetch?: typeof globalThis.fetch;
}

export type OutboundFailureReason = "timeout" | "network" | "budget";

/**
 * No answer inside the deadline, a network failure, or a budget spent before
 * any attempt answered. A status the target answered with is never this: the
 * response comes back for the caller to read.
 */
export class OutboundCallFailed extends Error {
  readonly method: string;
  readonly target: string;
  readonly reason: OutboundFailureReason;
  readonly attempts: number;
  constructor(method: string, target: string, reason: OutboundFailureReason, attempts: number, options?: { cause?: unknown }) {
    super(`Outbound call failed: ${method} ${target}, ${reason} after ${String(attempts)} attempt(s).`, options);
    this.name = "OutboundCallFailed";
    this.method = method;
    this.target = target;
    this.reason = reason;
    this.attempts = attempts;
  }
}

/**
 * The answer is larger than `maxBytes`: a declared `Content-Length` past the
 * cap, or a body whose bytes passed it, which is cancelled where it stands.
 * A refusal, never a failed attempt: it is not retried, and the body is never
 * read to its end or buffered whole.
 */
export class OutboundResponseTooLarge extends Error {
  readonly method: string;
  readonly target: string;
  readonly limitBytes: number;
  /** The declared length, or the bytes read when the body passed the cap. */
  readonly bytes: number;
  constructor(method: string, target: string, limitBytes: number, bytes: number) {
    super(
      `Outbound response refused: ${method} ${target} answered ${String(bytes)} bytes, over the ${String(limitBytes)}-byte cap.`,
    );
    this.name = "OutboundResponseTooLarge";
    this.method = method;
    this.target = target;
    this.limitBytes = limitBytes;
    this.bytes = bytes;
  }
}

/**
 * `Retry-After` as delta-seconds or an HTTP date (RFC 9110 §10.2.3), in
 * milliseconds from `nowMs`; `undefined` when absent or unreadable.
 */
export function retryAfterMs(header: string | null, nowMs: number): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // An HTTP date names its day and month; `Date.parse` would read "1.5" or "-1" as a date in 2001.
  if (!/[A-Za-z]/.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

const retryableStatus = (status: number): boolean => status === 429 || (status >= 500 && status <= 599);

type Attempt =
  | { kind: "answered"; response: Response }
  | { kind: "tooLarge"; bytes: number }
  | { kind: "failed"; reason: "timeout" | "network"; error: unknown }
  | { kind: "cancelled"; error: unknown };

/** What a bounded body read produced: the bytes, or the count that passed the cap. */
type BodyRead = { kind: "read"; body: Uint8Array<ArrayBuffer> } | { kind: "tooLarge"; bytes: number };

/** Resolves after `ms`, or rejects as soon as `signal` aborts; the timer is always cleared. */
function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * One `fetch` bounded by `deadlineMs` and the caller's `budget`, retried once
 * on no answer, `429` or `5xx` while the budget allows (`ARCH-21b`). Resolves
 * with the target's response, its body already read inside the deadline and
 * inside `maxBytes`, for any status; rejects with `OutboundResponseTooLarge`
 * when the body is past the cap, with `OutboundCallFailed` when no attempt
 * answered, or with the caller's abort reason when `signal` aborts.
 */
export async function fetchWithDeadline(input: string | URL | Request, options: FetchWithDeadlineOptions): Promise<Response> {
  const {
    deadlineMs,
    budget,
    maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
    retry,
    logger,
    target,
    correlationId,
    signal,
    fetch: injected,
    ...init
  } = options;
  const doFetch = injected ?? globalThis.fetch;
  const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const startedMs = Date.now();
  const endMs = startedMs + (budget ?? deadlineMs);
  const retries =
    retry !== false && (retry?.methods === "all" || IDEMPOTENT_METHODS.has(method)) ? 1 : 0;
  const tag = correlationId === undefined ? {} : { correlation_id: correlationId };

  if (!(deadlineMs > 0) || !(endMs > startedMs)) {
    throw new RangeError(`fetchWithDeadline: ${target} needs a positive deadlineMs and budget (ARCH-21b).`);
  }

  for (let attempt = 1; ; attempt += 1) {
    const attemptStartMs = Date.now();
    const remainingMs = endMs - attemptStartMs;
    if (remainingMs <= 0) throw new OutboundCallFailed(method, target, "budget", attempt - 1);
    const result = await attemptOnce(doFetch, input, init, Math.min(deadlineMs, remainingMs), maxBytes, signal);
    const durationMs = Date.now() - attemptStartMs;
    if (result.kind === "cancelled") throw result.error;

    if (result.kind === "tooLarge") {
      logger.internal("outbound_call_failed", {
        method,
        target,
        reason: "too_large",
        attempt,
        will_retry: false,
        limit_bytes: maxBytes,
        bytes: result.bytes,
        duration_ms: durationMs,
        ...tag,
      });
      throw new OutboundResponseTooLarge(method, target, maxBytes, result.bytes);
    }

    if (result.kind === "answered" && !retryableStatus(result.response.status)) {
      logger.internal("outbound_call_finished", {
        method, target, status: result.response.status, attempt, duration_ms: durationMs, ...tag,
      });
      return result.response;
    }

    const afterMs =
      result.kind === "answered" ? retryAfterMs(result.response.headers.get("retry-after"), Date.now()) : undefined;
    const delayMs = afterMs ?? (retry === false ? 0 : (retry?.delayMs ?? DEFAULT_RETRY_DELAY_MS));
    // A wait that would end at or past the budget is no retry: the caller gets this answer now.
    const willRetry = attempt <= retries && Date.now() + delayMs < endMs;
    logger.internal("outbound_call_failed", {
      method,
      target,
      reason: result.kind === "answered" ? "status" : result.reason,
      ...(result.kind === "answered" ? { status: result.response.status } : {}),
      attempt,
      will_retry: willRetry,
      ...(afterMs === undefined ? {} : { retry_after_seconds: Math.ceil(afterMs / 1000) }),
      duration_ms: durationMs,
      ...tag,
    });

    if (!willRetry) {
      if (result.kind === "answered") return result.response;
      throw new OutboundCallFailed(method, target, result.reason, attempt, { cause: result.error });
    }
    await wait(delayMs, signal);
  }
}

/** One attempt: a fresh controller, a cleared timer, and the body read before the deadline and the cap. */
async function attemptOnce(
  doFetch: typeof globalThis.fetch,
  input: string | URL | Request,
  init: RequestInit,
  deadlineMs: number,
  maxBytes: number,
  callerSignal: AbortSignal | undefined,
): Promise<Attempt> {
  // Read through a function: the caller can abort while this attempt waits.
  const cancelled = (): boolean => callerSignal?.aborted === true;
  if (cancelled()) return { kind: "cancelled", error: callerSignal?.reason };
  // A request body is a one-shot stream; a `Request` is cloned so the retry can send it again. Cloned
  // before the timer and the listener are armed: a used `Request` throws here and leaves neither behind.
  const request = input instanceof Request ? input.clone() : input;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException(`deadline of ${String(deadlineMs)} ms passed`, "TimeoutError"));
  }, deadlineMs);
  const onCallerAbort = (): void => controller.abort(callerSignal?.reason);
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  try {
    // The abort settles the race even when an injected fetch ignores the signal.
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    aborted.catch(() => undefined);
    const response = await Promise.race([doFetch(request, { ...init, signal: controller.signal }), aborted]);
    const declared = declaredBytes(response);
    if (response.body !== null && declared !== undefined && declared > maxBytes) {
      // Refused on the header: the body is never read, and the abort below releases it.
      return { kind: "tooLarge", bytes: declared };
    }
    const read: BodyRead =
      response.body === null
        ? { kind: "read", body: new Uint8Array(0) }
        : await readBounded(response.body, maxBytes, aborted);
    if (read.kind === "tooLarge") return read;
    return {
      kind: "answered",
      response: new Response(nullBodyStatus(response.status) ? null : read.body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      }),
    };
  } catch (error) {
    if (timedOut) return { kind: "failed", reason: "timeout", error };
    if (cancelled()) return { kind: "cancelled", error: callerSignal?.reason };
    return { kind: "failed", reason: "network", error };
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
    // A body left unread past the deadline is released, not held open.
    if (!controller.signal.aborted) controller.abort();
  }
}

/** A `Content-Length` that is a plain byte count, or `undefined` when absent or unreadable. */
function declaredBytes(response: Response): number | undefined {
  const value = response.headers.get("content-length")?.trim();
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

/**
 * The body read chunk by chunk inside the attempt's deadline, stopping at the
 * chunk that passes `maxBytes`: that stream is cancelled there and reported,
 * never buffered whole or read to its end.
 */
async function readBounded(body: ReadableStream<Uint8Array>, maxBytes: number, aborted: Promise<never>): Promise<BodyRead> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return { kind: "tooLarge", bytes: total };
      }
      chunks.push(value);
    }
  } catch (error) {
    // A read cut short by the deadline or the caller leaves its stream released, not held open.
    void reader.cancel().catch(() => undefined);
    throw error;
  }
  reader.releaseLock();
  return { kind: "read", body: concatBytes(chunks, total) };
}

function concatBytes(chunks: readonly Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

/** `new Response` refuses a body on these. */
const nullBodyStatus = (status: number): boolean => status === 101 || status === 204 || status === 205 || status === 304;

export interface SingleFlightTokenOptions<T> {
  /**
   * Fetches a fresh credential. It is handed a signal that aborts at the
   * deadline; pass it to the fetch (or call `fetchWithDeadline`). The
   * deadline holds even when it does not.
   */
  fetch: (signal: AbortSignal) => Promise<{ value: T; expiresAtMs: number }>;
  /** The fetch's deadline: no caller waits on a shared fetch longer than this. */
  deadlineMs: number;
  /** A credential is refetched this long before it expires. */
  marginMs: number;
  /** Default `Date.now`. */
  now?: () => number;
}

/**
 * A credential shared by every call in the process (`ARCH-21b`): concurrent
 * callers share one fetch, that fetch never outlives `deadlineMs`, and a held
 * credential is used until `marginMs` before its expiry. A failed or timed-out
 * fetch is forgotten at once, so the next caller starts a fresh one rather
 * than inherit the hang.
 */
export function createSingleFlightToken<T>(options: SingleFlightTokenOptions<T>): () => Promise<T> {
  const now = options.now ?? Date.now;
  let held: { value: T; expiresAtMs: number } | undefined;
  let pending: Promise<T> | undefined;

  const start = (): Promise<T> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const reason = new DOMException(`token fetch deadline of ${String(options.deadlineMs)} ms passed`, "TimeoutError");
        controller.abort(reason);
        reject(reason);
      }, options.deadlineMs);
    });
    let fetched: Promise<{ value: T; expiresAtMs: number }>;
    try {
      fetched = options.fetch(controller.signal);
    } catch (error) {
      // A fetch that throws before returning a promise still clears the armed timer below.
      fetched = Promise.reject(error);
    }
    const flight = Promise.race([fetched, deadline])
      .then((fresh) => {
        held = fresh;
        return fresh.value;
      })
      .finally(() => {
        clearTimeout(timer);
        pending = undefined;
      });
    return flight;
  };

  return () => {
    if (held !== undefined && now() < held.expiresAtMs - options.marginMs) return Promise.resolve(held.value);
    pending ??= start();
    return pending;
  };
}
