/**
 * The one error shape, RFC 7807 plus `code`, `correlation_id`, `errors[]`
 * (`contracts/errors.md`). `correlation_id` is a parameter, never ambient
 * context, which breaks across queues (`ERR-02`, `AUD-07`). Nothing here
 * redacts (`ERR-07`); that is for what is logged (`redact.ts`).
 */

/** The standard code set (`ERR-03`); a code missing here cannot be returned. */
export const STATUS_BY_CODE = {
  bad_request: 400,
  invalid_token: 401,
  forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  conflict: 409,
  gone: 410,
  // `MCP-37`: a surface a newer one replaced, or one past its time.
  superseded: 410,
  expired: 410,
  payload_too_large: 413,
  unsupported_media_type: 415,
  invalid_input: 422,
  locked: 423,
  // `ERR-14`: the caller's compatibility level is below the server's.
  client_outdated: 426,
  rate_limited: 429,
  // `CAP-18`: a spend cap clears at its window's reset, not the limiter's.
  spend_cap_reached: 429,
  internal_error: 500,
  bad_gateway_upstream: 502,
  service_unavailable: 503,
  gateway_timeout_upstream: 504,
  // `ERR-03a`: unlike a timeout, nobody knows whether the call happened.
  indeterminate: 504,
} as const satisfies Record<string, number>;

export type ErrorCode = keyof typeof STATUS_BY_CODE;

/** Stable per code (`ERR-08`): consumers group by title. */
export const TITLE_BY_CODE = {
  bad_request: "Bad request",
  invalid_token: "Invalid token",
  forbidden: "Forbidden",
  not_found: "Not found",
  method_not_allowed: "Method not allowed",
  conflict: "Conflict",
  gone: "Gone",
  superseded: "Superseded",
  expired: "Expired",
  payload_too_large: "Payload too large",
  unsupported_media_type: "Unsupported media type",
  invalid_input: "Invalid input",
  locked: "Locked",
  client_outdated: "Client outdated",
  rate_limited: "Rate limited",
  spend_cap_reached: "Spend cap reached",
  internal_error: "Internal error",
  bad_gateway_upstream: "Upstream error",
  service_unavailable: "Service unavailable",
  gateway_timeout_upstream: "Upstream timeout",
  indeterminate: "Outcome unknown",
} as const satisfies Record<ErrorCode, string>;

/** `ERR-04`. */
export interface ProblemIssue {
  path: string;
  code: string;
  message: string;
}

/**
 * `ERR-13`: snake_case names to identifiers a caller needs to act on the
 * refusal. Never personal data or secrets (`ERR-07`).
 */
export type ProblemExtensions = Readonly<Record<string, string>>;

const EXTENSION_NAME = /^[a-z][a-z0-9_]*$/;

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: string;
  correlation_id: string;
  errors?: ProblemIssue[];
  /** One named member, so a name never collides with an RFC 7807 member (`ERR-13`). */
  extensions?: ProblemExtensions;
  /** `API-17`: when a retry can succeed, on every surface; REST also sends it as `Retry-After`. */
  retry_after_seconds?: number;
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && value in STATUS_BY_CODE;
}

/** An app-specific `<app>.<code>` is absent from the map and carries its own `status` (`ERR-03`). */
export class DomainError extends Error {
  readonly code: string;
  readonly status: number;
  readonly issues: ProblemIssue[] | undefined;
  /** The variation lives here, not in `title` (`ERR-08`). */
  readonly detail: string;
  /** `ERR-13`; a frozen copy. */
  readonly extensions: ProblemExtensions | undefined;

  constructor(args: {
    code: string;
    detail: string;
    status?: number;
    issues?: ProblemIssue[];
    extensions?: ProblemExtensions;
    cause?: unknown;
  }) {
    super(args.detail, args.cause === undefined ? undefined : { cause: args.cause });
    this.name = new.target.name;
    this.code = args.code;
    this.detail = args.detail;
    this.issues = args.issues;
    this.extensions = args.extensions === undefined ? undefined : checkedExtensions(args.extensions);

    const known = isErrorCode(args.code) ? STATUS_BY_CODE[args.code] : undefined;
    const status = args.status ?? known;
    if (status === undefined) {
      // Fail at the throw site rather than default to 500 (`ERR-03`).
      throw new Error(
        `Error code "${args.code}" is not in the standard set and passed no status.`,
      );
    }
    this.status = status;
  }
}

/** Fails at the throw site, as an unmapped status does (`ERR-13`). */
function checkedExtensions(extensions: ProblemExtensions): ProblemExtensions {
  const copy: Record<string, string> = {};
  for (const [name, value] of Object.entries(extensions)) {
    if (!EXTENSION_NAME.test(name)) {
      throw new Error(`Problem extension "${name}" is not a snake_case name.`);
    }
    if (typeof value !== "string") {
      throw new Error(`Problem extension "${name}" is not a string.`);
    }
    copy[name] = value;
  }
  return Object.freeze(copy);
}

export class BadRequest extends DomainError {
  constructor(detail: string) {
    super({ code: "bad_request", detail });
  }
}

/** For the `auth_failed` log line (`OBS-05`); never token or verifier content (`JWT-08`). */
export const AUTH_FAILURE_REASONS = [
  "credentials_missing",
  "malformed",
  "expired",
  "signature_invalid",
  "key_not_found",
  "key_set_unavailable",
  "claims_invalid",
  "retained_token_expired",
  "operator_namespace",
  "session_invalid",
  "session_expired",
  "session_refresh_failed",
  "callback_invalid",
  "code_exchange_failed",
  "unverified",
] as const;

export type AuthFailureReason = (typeof AUTH_FAILURE_REASONS)[number];

/**
 * `OBS-05b`: a sign-in refusal's `auth_failed` line adds a `detail` from its
 * reason's closed set, naming the check that refused, so a coarse reason is
 * diagnosable without logging the cookie, state, code or verifier it read.
 */
export const SIGN_IN_REFUSAL_DETAILS = {
  /** The sign-in callback: its parameters, the state against the login cookie, the login cookie itself, the provider's own error. A callback with none of its parameters is `credentials_missing`. */
  callback_invalid: ["missing_params", "state_mismatch", "login_envelope_invalid", "provider_error"],
  /** The code exchange at the token endpoint: unreachable, a non-2xx answer, or a body that does not parse as a token response. */
  code_exchange_failed: ["unreachable", "non_ok", "unparseable"],
  /** Opening the session: a cookie that fails its seal, or a session the store no longer holds. A request with no cookie is `credentials_missing`. */
  session_invalid: ["session_envelope_invalid", "session_unknown"],
  /** The session's idle or absolute lifetime ran out. */
  session_expired: ["idle_timeout", "absolute_timeout"],
  /** The refresh: the grant ended (revoked, expired, reused), or the token endpoint could not answer. */
  session_refresh_failed: ["refresh_ended", "refresh_unavailable"],
} as const satisfies Partial<Record<AuthFailureReason, readonly string[]>>;

/** A reason a sign-in refusal carries (`OBS-05b`). */
export type SignInRefusalReason = keyof typeof SIGN_IN_REFUSAL_DETAILS;

/** The check that refused, from its reason's closed set. */
export type SignInRefusalDetail<R extends SignInRefusalReason = SignInRefusalReason> = (typeof SIGN_IN_REFUSAL_DETAILS)[R][number];

/** `reason` goes to the log only; `problemDetails` never reads it (`JWT-07`). */
export class InvalidToken extends DomainError {
  readonly reason?: AuthFailureReason;
  /** `OBS-05b`: the check a sign-in refusal failed, logged as `detail`; never in the envelope. */
  readonly sign_in_detail?: SignInRefusalDetail;
  constructor(detail = "The token could not be verified.", reason?: AuthFailureReason) {
    super({ code: "invalid_token", detail });
    if (reason !== undefined) this.reason = reason;
  }

  /** A sign-in refusal: its reason and the check that refused, from the reason's closed set (`OBS-05b`). */
  static signIn<R extends SignInRefusalReason>(reason: R, check: SignInRefusalDetail<R>, detail = "The sign-in could not be completed."): InvalidToken {
    const refused = new InvalidToken(detail, reason);
    (refused as { sign_in_detail?: SignInRefusalDetail }).sign_in_detail = check;
    return refused;
  }
}

/** A caller who may not learn a resource exists gets `NotFound` instead (`AUTHZ-03`, `AUTHZ-04`). */
export class Forbidden extends DomainError {
  readonly reason: DeniedReason;
  constructor(reason: DeniedReason, detail = "The caller lacks this capability.") {
    super({ code: "forbidden", detail });
    this.reason = reason;
  }
}

export class NotFound extends DomainError {
  constructor(resourceType: string, id?: string) {
    super({
      code: "not_found",
      detail: id === undefined
        ? `No ${resourceType} matched.`
        : `No ${resourceType} with id ${id}.`,
    });
  }
}

/** The `Conflict` code of a request whose idempotency key another run still holds (`API-13`), and its `extensions.reason` (`ERR-13`). */
const IDEMPOTENCY_IN_FLIGHT = "idempotency_in_flight";

/** One second, the shortest wait `Retry-After` can state: the claim does not say when its holder ends. */
const IN_FLIGHT_RETRY_AFTER_SECONDS = 1;

/**
 * `idempotency_in_flight` alone is cured by a retry, so it alone carries a
 * reason and a wait, whoever throws it (`ERR-01`, `ERR-13`). Every other
 * conflict carries neither.
 */
export class Conflict extends DomainError {
  readonly retry_after_seconds: number | undefined;
  constructor(code: string, detail: string) {
    const inFlight = code === IDEMPOTENCY_IN_FLIGHT;
    super({
      code: "conflict",
      detail: `${code}: ${detail}`,
      ...(inFlight ? { extensions: { reason: IDEMPOTENCY_IN_FLIGHT } } : {}),
    });
    this.retry_after_seconds = inFlight ? IN_FLIGHT_RETRY_AFTER_SECONDS : undefined;
  }
}

/**
 * A 410: `gone`, or the `superseded` or `expired` an interaction surface
 * refuses with (`MCP-37`). A staged act's superseded surface carries the
 * surface that replaced it as `extensions.surface_id` (`MCP-36b`).
 */
export class Gone extends DomainError {
  constructor(detail: string, code: "gone" | "superseded" | "expired" = "gone", extensions?: ProblemExtensions) {
    super({ code, detail, ...(extensions === undefined ? {} : { extensions }) });
  }
}

/** `ERR-04`. */
export class InvalidInput extends DomainError {
  constructor(issues: ProblemIssue[]) {
    super({
      code: "invalid_input",
      detail: "The request failed validation.",
      issues,
    });
  }
}

export class Locked extends DomainError {
  constructor(detail = "This capability is frozen.") {
    super({ code: "locked", detail });
  }
}

/**
 * `ERR-14`: the caller's compatibility level is below the server's. Refused
 * before authentication, so an outdated tab reloads even when signed out; the
 * detail names the server's level, never token detail.
 */
export class ClientOutdated extends DomainError {
  readonly server_compat: number;
  constructor(serverCompat: number, detail?: string) {
    super({
      code: "client_outdated",
      detail:
        detail ??
        `This build is older than the server's compatibility level ${String(serverCompat)}; reload to continue.`,
    });
    this.server_compat = serverCompat;
  }
}

/**
 * `DATA-25`. The core's refusals of a learning write's lineage, beside the
 * standard set: each owns its status, and a learning capability declares all
 * three in `failure_states` (`CAP-21`). `cross_app`: a source is another
 * app's. `lineage_unnamed`: a whole-type read the runtime could not name by
 * id. `class_exceeded`: a source's class is above the derived type's.
 */
export const LINEAGE_REFUSAL_STATUS = {
  cross_app: 403,
  lineage_unnamed: 403,
  class_exceeded: 403,
} as const satisfies Record<string, number>;

export type LineageRefusalCode = keyof typeof LINEAGE_REFUSAL_STATUS;

export function isLineageRefusalCode(value: unknown): value is LineageRefusalCode {
  return typeof value === "string" && Object.hasOwn(LINEAGE_REFUSAL_STATUS, value);
}

/**
 * `DATA-25`. A learning write refused for its lineage. The problem names the
 * code and the offending source's type and id, never its content, so the
 * agent task hands off `learning_refused` with ids only.
 */
export class LearningRefused extends DomainError {
  readonly refusal: LineageRefusalCode;
  readonly source: { readonly resource_type: string; readonly id: string };
  constructor(refusal: LineageRefusalCode, source: { resource_type: string; id: string }, detail: string) {
    super({
      code: refusal,
      status: LINEAGE_REFUSAL_STATUS[refusal],
      detail,
      extensions: { source_type: source.resource_type, source_id: source.id },
    });
    this.refusal = refusal;
    this.source = Object.freeze({ resource_type: source.resource_type, id: source.id });
  }
}

/**
 * Rate limit or batch bound; `retry_after_seconds` feeds `Retry-After` (`API-17`).
 * `own_limit` is true only for the pipeline's per-principal limiter (`CAP-17`),
 * a limit no one else shares; a job defers on it (`ARCH-22c`). Every other
 * refusal, a batch bound or an upstream or shared quota, leaves it false.
 */
export class RateLimited extends DomainError {
  readonly retry_after_seconds: number;
  readonly own_limit: boolean;
  constructor(detail: string, retryAfterSeconds = 60, ownLimit = false) {
    super({ code: "rate_limited", detail });
    this.retry_after_seconds = retryAfterSeconds;
    this.own_limit = ownLimit;
  }
}

/**
 * A spent window (`CAP-18`), a code apart from `rate_limited` so a caller can
 * tell money from request rate; `retry_after_seconds` is the time to the
 * window's reset and feeds `Retry-After` (`API-17`). `model_round` marks the
 * agent ledger's refusal of a cloud agent's model round, so the agent runtime
 * tells a spent model budget from an act outside a cap or bound.
 */
export class SpendCapReached extends DomainError {
  readonly retry_after_seconds: number;
  readonly model_round: boolean;
  constructor(detail: string, retryAfterSeconds: number, modelRound = false) {
    super({ code: "spend_cap_reached", detail });
    this.retry_after_seconds = retryAfterSeconds;
    this.model_round = modelRound;
  }
}

/** The seconds from `now` to the next UTC midnight, the spend window's reset (`CAP-18`); at least 1. */
export function secondsToSpendWindowReset(now: Date): number {
  const reset = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((reset - now.getTime()) / 1000));
}

export class InternalError extends DomainError {
  constructor(detail = "The request could not be completed.") {
    super({ code: "internal_error", detail });
  }
}

/** `AUTHZ-08`'s carve-out: `503`, not `423`, since the remedy is a retry. */
export class ServiceUnavailable extends DomainError {
  constructor(detail = "A control this operation depends on could not be read.") {
    super({ code: "service_unavailable", detail });
  }
}

/** `API-17`. A floor: `AUTHZ-08` caps the freeze cache TTL at five seconds, so a sooner retry learns nothing. */
export const SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

/** `API-17`. The seconds after which a retry can succeed, for the failures that say so. */
export function retryAfterSecondsOf(err: unknown): number | undefined {
  if (err instanceof RateLimited || err instanceof SpendCapReached || err instanceof Conflict) return err.retry_after_seconds;
  if (err instanceof ServiceUnavailable) return SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS;
  return undefined;
}

/**
 * A sent call with no answer may have taken effect (`ERR-03a`, `AUD-17`); a
 * caller told "failed" would retry under a new key and pay twice. The audit
 * row carries `provider` and `idempotency_key` (`AUD-08`).
 */
export class Indeterminate extends DomainError {
  readonly provider: string;
  readonly idempotency_key: string;
  constructor(args: {
    provider: string;
    idempotency_key: string;
    detail?: string;
  }) {
    super({
      code: "indeterminate",
      detail:
        args.detail ??
        `The call to ${args.provider} returned no outcome. It may have taken effect.`,
    });
    this.provider = args.provider;
    this.idempotency_key = args.idempotency_key;
  }
}

/** `AUD-08`, `AUTHZ-07`; the last two name which `AUTHZ-08` trigger fired. */
export const DENIED_REASONS = [
  "missing_scope",
  "out_of_scope",
  "business_rule",
  "rate_limited",
  "frozen",
  "freeze_unreadable",
  "claims_degraded",
  "other",
] as const;

export type DeniedReason = (typeof DENIED_REASONS)[number];

/** By instance: a bundled second copy lands as `internal_error`, hence peer dependencies. */
export function codeFor(err: unknown): string {
  return err instanceof DomainError ? err.code : "internal_error";
}

export function statusFor(err: unknown): number {
  return err instanceof DomainError ? err.status : 500;
}

/** Pure (`ERR-02`). `typeBaseUri` is e.g. `https://acme.com/errors`. */
export function problemDetails(args: {
  err: unknown;
  correlation_id: string;
  typeBaseUri: string;
}): ProblemDetails {
  const { err, correlation_id, typeBaseUri } = args;
  const code = codeFor(err);
  const status = statusFor(err);
  const base = typeBaseUri.endsWith("/") ? typeBaseUri.slice(0, -1) : typeBaseUri;

  // `ERR-09`: keyed on status, so a mapped `InternalError`'s detail is withheld too.
  const isDomain = err instanceof DomainError;
  const detail =
    isDomain && status !== 500
      ? err.detail
      : "The request could not be completed. Quote the correlation id.";

  const title = isErrorCode(code)
    ? TITLE_BY_CODE[code]
    : (isDomain ? "Request failed" : TITLE_BY_CODE.internal_error);

  const envelope: ProblemDetails = {
    type: `${base}/${code}`,
    title,
    status,
    detail,
    code,
    correlation_id,
  };

  if (isDomain && err.issues !== undefined && err.issues.length > 0) {
    envelope.errors = err.issues;
  }
  // `ERR-09` withholds them from a 500 with the detail.
  if (
    isDomain &&
    status !== 500 &&
    err.extensions !== undefined &&
    Object.keys(err.extensions).length > 0
  ) {
    envelope.extensions = { ...err.extensions };
  }
  const retryAfter = retryAfterSecondsOf(err);
  if (retryAfter !== undefined) envelope.retry_after_seconds = retryAfter;
  return envelope;
}
