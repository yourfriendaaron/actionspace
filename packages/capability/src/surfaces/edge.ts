/**
 * What every surface shares at its edge: one failure answer (`ERR-01`,
 * `API-17`, `OBS-05`), the bounded body read, the idempotency key's reading
 * and the header names. A surface maps the answer onto its transport and
 * nothing more, so the retry hint reaches every caller.
 */

import type { Surface } from "../descriptor.js";
import { DomainError, InvalidToken, codeFor, problemDetails } from "../errors.js";
import type { ProblemDetails } from "../errors.js";
import type { Logger } from "../ports.js";
import { errorLogFields } from "../redact.js";

/** `API-09`. */
export const CORRELATION_HEADER = "x-correlation-id";

/**
 * The correlation id a request was given before its surface ran: the web
 * session's middleware records the one it logs under, so the surface's answer
 * and the kit's log line carry one id when the client sent none (`API-09`).
 */
const assigned = new WeakMap<Request, string>();

/** Records `id` as `request`'s correlation id; the first record stands. */
export function assignCorrelationId(request: Request, id: string): void {
  if (!assigned.has(request)) assigned.set(request, id);
}

/** The correlation id recorded for `request`, if one was. */
export function assignedCorrelationId(request: Request): string | undefined {
  return assigned.get(request);
}
/** `API-18`. */
export const CACHE_CONTROL = "private, no-store";
/** `API-17`. */
export const RETRY_AFTER_HEADER = "retry-after";

/** A failure as every surface answers it; `retryAfter` is the envelope's `retry_after_seconds`. */
export interface FailureAnswer {
  readonly envelope: ProblemDetails;
  readonly status: number;
  readonly retryAfter: number | undefined;
}

/** Builds the envelope and logs the failure the surface owns (`OBS-05a`, `OBS-05b`). */
export function failureAnswer(
  logger: Logger,
  args: { surface: Surface; err: unknown; correlation_id: string; typeBaseUri: string },
): FailureAnswer {
  const { surface, err, correlation_id, typeBaseUri } = args;
  const envelope = problemDetails({ err, correlation_id, typeBaseUri });
  logSurfaceFailure(logger, { surface, err, status: envelope.status, correlation_id });
  return { envelope, status: envelope.status, retryAfter: envelope.retry_after_seconds };
}

/** `OBS-05a`, `OBS-05b`: 5xx and 401 only; other 4xx are refusals the pipeline already audits (`AUD-03`). */
function logSurfaceFailure(
  logger: Logger,
  args: { surface: Surface; err: unknown; status: number; correlation_id: string },
): void {
  const { surface, err, status, correlation_id } = args;
  if (status >= 500) {
    logger.internal("surface_error", {
      surface,
      correlation_id,
      status,
      error_code: codeFor(err),
      ...errorLogFields(err),
    });
    return;
  }
  if (status === 401) logAuthFailure(logger, { surface, correlation_id, err });
}

/**
 * Where an authentication failure was refused: a capability surface, the web
 * session kit's cookie (`web_session`, the kernel's own session cookie too), or
 * the kernel's protocol endpoints (`protocol`).
 */
export type AuthFailureSurface = Surface | "web_session" | "protocol";

/**
 * `OBS-05b`: the one `auth_failed` line for a request refused on an
 * authentication failure, from `InvalidToken.reason` (`unverified` for any
 * other error) and a sign-in refusal's `detail`; the message is never read
 * (`JWT-08`). Every surface writes it through here, and a route that catches a
 * refusal itself calls it once per refused request, so `auth_failed` alone
 * counts refused requests (`OBS-11`).
 */
export function logAuthFailure(
  logger: Logger,
  args: { surface: AuthFailureSurface; correlation_id: string; err: unknown },
): void {
  const { surface, correlation_id, err } = args;
  const reason = err instanceof InvalidToken && err.reason !== undefined ? err.reason : "unverified";
  // `OBS-05b`: a sign-in refusal names the check that refused, from its reason's closed set.
  const detail = err instanceof InvalidToken && err.sign_in_detail !== undefined ? { detail: err.sign_in_detail } : {};
  logger.internal("auth_failed", { surface, correlation_id, reason, ...detail });
}

/** Streamed with a running count, so an oversized body is refused without buffering it. */
export async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const tooLarge = () =>
    new DomainError({ code: "payload_too_large", detail: `A request body is at most ${String(maxBytes)} bytes.` });
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * `API-13`. A key the caller sent goes on as itself; one of the wrong type goes
 * on as `""`, so step 4a refuses it, audited, rather than running unkeyed.
 */
export function idempotencyKeyFrom(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : "";
}
