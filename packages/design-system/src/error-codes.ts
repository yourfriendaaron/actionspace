/**
 * The `ERR-03` code → screen-state map (`DSN-09`) every app's error boundary
 * shares; React-free so a test reads it without a DOM. Keyed on `code`, never
 * `status`: `indeterminate` shares 504 with `gateway_timeout_upstream`
 * (`ERR-03a`), and the two must not share a screen.
 */

import type { ScreenStateKind } from "./screen-states.js";

/**
 * `ERR-03`'s standard code set. A copy of `@yourfriendaaron/capability`'s
 * `STATUS_BY_CODE` keys, because this package does not depend on capability;
 * `packages/conformance/test/error-codes.test.ts` pins the two equal.
 */
export const errorCodes = [
  "bad_request",
  "invalid_token",
  "forbidden",
  "not_found",
  "method_not_allowed",
  "conflict",
  "gone",
  "superseded",
  "expired",
  "payload_too_large",
  "unsupported_media_type",
  "invalid_input",
  "locked",
  "client_outdated",
  "rate_limited",
  "spend_cap_reached",
  "internal_error",
  "bad_gateway_upstream",
  "service_unavailable",
  "gateway_timeout_upstream",
  "indeterminate",
] as const;

export type ErrorCode = (typeof errorCodes)[number];

/**
 * Codes with a state of their own; every other code renders `error`. `forbidden`
 * is a missing capability (a hidden resource is `not_found`, `AUTHZ-04`), `locked`
 * an operator's freeze (`AUTHZ-08`), `rate_limited` a limit that clears (`CAP-17`,
 * `API-17`), `conflict` a version that moved under the reader (`CAP-22`), who
 * re-reads and confirms again. `spend_cap_reached` (`CAP-18`) is not over the
 * limit: it renders `error` with its sentence, or an app words it in its own
 * screen. `not_found` stays generic: empty means "nothing here yet".
 * `client_outdated` (`ERR-14`) maps to no state at all: the live layer reloads
 * before a screen renders, so a visible refusal would be a flash the reader
 * cannot act on.
 */
export const stateByCode: Readonly<Partial<Record<ErrorCode, ScreenStateKind | null>>> = {
  forbidden: "denied",
  conflict: "conflict",
  locked: "frozen",
  client_outdated: null,
  rate_limited: "overLimit",
};

/** The state an error boundary renders for a failure code; `null` where none is shown. */
export function stateForCode(code: ErrorCode): ScreenStateKind | null {
  const state = stateByCode[code];
  return state === undefined ? "error" : state;
}

/**
 * The sentence a person reads for each code (`DSN-15`), in place of the
 * refusal's `detail`, which is written for an API or model caller. Each says
 * what the person can do. `client_outdated` has none: no screen shows it.
 * A screen state that already says it (`frozen` for `locked`, `overLimit` for
 * `rate_limited`, `conflict` for `conflict`) renders its own copy instead.
 */
export const errorSentences: Readonly<Record<Exclude<ErrorCode, "client_outdated">, string>> = {
  bad_request: "Something in that request was not right. Reload the page and try again.",
  invalid_token: "Your session has ended. Sign in again to carry on.",
  forbidden: "If you need this, ask whoever manages your access.",
  not_found: "It may have been removed, or the link may be wrong.",
  method_not_allowed: "That cannot be done here. Reload the page and try again.",
  conflict: "Someone else changed this while you had it open. Read the latest version, then confirm again.",
  gone: "This has been removed and is no longer available.",
  superseded: "A newer version replaced this. Use the latest one.",
  expired: "This is no longer open. Ask for it again to carry on.",
  payload_too_large: "That is too large to send. Try a smaller file or less text.",
  unsupported_media_type: "That kind of file cannot be used here. Try another format.",
  invalid_input: "Some of what you entered cannot be used. Check it and try again.",
  locked: "This is paused on purpose and will work again when the pause is lifted.",
  rate_limited: "There have been too many requests for now. Wait a moment, then try again.",
  spend_cap_reached: "This has reached its spending limit. Someone who manages the account can raise it.",
  internal_error: "The fault is on our side. Try again, and if it keeps happening, ask for help.",
  bad_gateway_upstream: "A service this relies on did not answer properly. Try again in a moment.",
  service_unavailable: "This is busy right now. Try again in a moment.",
  gateway_timeout_upstream: "A service this relies on took too long to answer. Try again in a moment.",
  indeterminate:
    "We could not confirm whether that went through. Check before trying again, so it is not done twice.",
};

/** The person's sentence for a code; nothing for a code no screen shows. */
export function sentenceForCode(code: ErrorCode): string | undefined {
  return code === "client_outdated" ? undefined : errorSentences[code];
}

/** A refusal as a screen reads it from the error envelope (`ERR-02`): the fields its state is built from. */
export interface ScreenRefusal {
  readonly code: string;
  readonly correlation_id: string | null;
  readonly retry_after_seconds?: number;
}

/**
 * The states a refusal maps to, each a `ScreenStateDescriptor` member; spelled
 * here so this module does not import the React one that imports it.
 */
export type RefusalScreenState =
  | { kind: "denied"; code?: ErrorCode }
  | { kind: "frozen"; code?: ErrorCode }
  | { kind: "overLimit"; retryAfterSeconds: number; code?: ErrorCode }
  | { kind: "error"; correlationId: string | null; code?: ErrorCode };

/**
 * A refusal as the state the screen shows for its code (`DSN-09`): a standard
 * code carries itself, so `ScreenState` renders its sentence for the person
 * and never the refusal's `detail` (`DSN-15`); an app's own code is the error
 * state with its correlation id. An over-the-limit refusal without
 * `retry_after_seconds` waits a minute.
 */
export function screenStateForRefusal(refusal: ScreenRefusal): RefusalScreenState {
  const known = (errorCodes as readonly string[]).includes(refusal.code);
  const kind = known ? stateForCode(refusal.code as ErrorCode) : "error";
  const code = known ? { code: refusal.code as ErrorCode } : {};
  if (kind === "denied" || kind === "frozen") return { kind, ...code };
  if (kind === "overLimit") return { kind, retryAfterSeconds: refusal.retry_after_seconds ?? 60, ...code };
  return { kind: "error", correlationId: refusal.correlation_id, ...code };
}
