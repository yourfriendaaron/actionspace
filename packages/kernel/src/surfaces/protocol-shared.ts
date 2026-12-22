/**
 * What the kernel's protocol surface shares across its route groups: the
 * correlation id (`ERR-02`), the `consent` header profile (`SEC-17`), the one
 * log line a refusal writes (`SEC-05`, `JWT-08`), the OAuth error mapping
 * (`ERR-01`), the signed cookie and session reads, and the start of the
 * provider sign-in leg. The routes are mounted by `protocol-assets.ts`,
 * `protocol-authorize.ts` and `protocol-token.ts`; `protocol-surface.ts` is
 * the entry that mounts them and re-exports the names a composition imports.
 *
 * SECURITY: nothing here logs a token, header, body or secret (`SEC-05`,
 * `JWT-08`).
 */

import type { Context } from "hono";
import { randomUUID } from "node:crypto";
import { InvalidToken, codeFor, errorLogFields, logAuthFailure, securityHeaders } from "@yourfriendaaron/capability";
import type { Logger, RateLimiter } from "@yourfriendaaron/capability";
import { APP_NAME_PATTERN, kernelIdentity, KernelConfigError, KERNEL_CONFIG_ERROR } from "../identity/policy.js";
import type { SignInResult } from "../identity/sign-in.js";
import { freshLogin, stepUp } from "../identity/provider.js";
import type { SignInFailureReason, StepUpConfig } from "../identity/provider.js";
import {
  OAuthError,
  STATE_TTL_SECONDS,
  newPkcePair,
  newStateNonce,
  oauthErrorStatus,
  signState,
  verifyState,
} from "../protocol/oauth.js";
import type { OAuthErrorCode } from "../protocol/oauth.js";
import type { AuthorizeDeps } from "../protocol/authorize.js";
import type { TokenDeps } from "../protocol/token.js";
import { PageSessionUnknownUser, requirePageAccount } from "../protocol/page-token.js";
import { sessionEndedFor } from "../identity/session-cutoff.js";
import type { KernelUserRow } from "../db/identity/users.js";
import type { AdminPage, AdminReturnPath } from "./admin-shell.js";
import { isAdminReturnPath } from "./admin-shell.js";
import { kernelSurfaces } from "./config.js";
import type { SameOriginRefusal } from "./same-origin.js";

/** The consent form's field naming the document the page showed a metadata client by. */
export const CLIENT_METADATA_FINGERPRINT_FIELD = "client_metadata_fingerprint";

export interface JwksSource {
  jwks(now?: Date): Promise<{ keys: unknown[] }>;
}

export interface ProviderConfig {
  authorizeEndpoint: string;
  tokenEndpoint: string;
  clientId: string;
  /**
   * The confidential client's credential for the code exchange; PKCE does not
   * authenticate the client.
   */
  clientSecret: string;
  redirectUri: string;
  /** `openid profile offline_access`, and never a mail or calendar scope (`ADR-0015`). */
  scopes?: string[];
  /** How long the code exchange waits on the provider; `PROVIDER_EXCHANGE_DEADLINE_MS` when absent. */
  timeoutMs?: number;
  /**
   * The provider's step-up (as-fsy.6): the `acr_values` asked for and the
   * `acr` values accepted back. Absent, every confirmation is refused.
   */
  stepUp?: StepUpConfig;
}

/**
 * What a step-up callback hands the confirmation surface: the provider's ID
 * token, or `undefined` when the code exchange failed (the provider is down
 * or refused), and the signed flow the step-up began with.
 */
export interface StepUpReturn {
  /** Absent when the provider is down or the person ended the sign-in without finishing it (`cancelled`). */
  idToken: string | undefined;
  cancelled?: true;
  flow: Record<string, unknown>;
  correlationId: string;
}

/**
 * The person waits on the code exchange inside the sign-in callback; a provider
 * that never answers is a transport failure, not a hung request.
 */
export const PROVIDER_EXCHANGE_DEADLINE_MS = 15_000;

/** The whole sign-in result; the session envelope carries only the subject (`IDN-08`). */
export type EstablishSession = (idToken: string, correlationId?: string) => Promise<SignInResult>;

/** What `/authorize`'s request limits run on (`@yourfriendaaron/kernel/protocol/authorize-limit`). */
export interface AuthorizeLimitDeps {
  /** The pipeline's limiter, so the windows live in the kernel's one admit log. */
  limiter: RateLimiter;
  /**
   * How many `X-Forwarded-For` entries, from the right, the deployment's own
   * proxies wrote: the same number the audit address is read with. Anything
   * further left is caller-written and never read.
   */
  trustedProxyHops: number;
}

export interface ProtocolSurfaceDeps {
  signingKeys: JwksSource;
  authorize: AuthorizeDeps;
  token: TokenDeps;
  stateSecret: Buffer;
  /** Absent, the provider leg is not mounted and `GET /authorize` requires a session. */
  provider?: ProviderConfig;
  establishSession?: EstablishSession;
  now?: () => Date;
  /** Absent, the surface builds the kernel's catalogued logger, so a refusal is never unlogged. */
  logger?: Logger;
  /** Records a sign-out's session end (`kernel.end_session`), or a family a scope renewal ended (`kernel.renew_session`); absent, neither writes a row. */
  onSessionEnded?: (subject: string, correlationId?: string, kind?: "signed_out" | "renewed") => Promise<void>;
  /**
   * Records a code issued from the GET under a covering stored approval
   * (`kernel.renew_consent`); absent, the GET always shows the consent page.
   */
  onConsentRenewed?: (subject: string, clientId: string, correlationId?: string) => Promise<void>;
  /**
   * Records an approval submitted on the consent page, with the scopes it
   * granted (`kernel.submit_consent`); absent, the POST records nothing.
   */
  onConsentSubmitted?: (
    subject: string,
    clientId: string,
    grantedScopeCount: number,
    correlationId?: string,
  ) => Promise<void>;
  /** Required: a surface with no limiter does not compile, so `/authorize` is never served unlimited. */
  authorizeLimit: AuthorizeLimitDeps;
  /**
   * Completes a step-up the callback verified the state of (as-fsy.6, the
   * confirmation page). Absent, a `step_up` flow is refused like any
   * confused cookie.
   */
  onStepUp?: (c: Context, returned: StepUpReturn) => Promise<Response>;
  /**
   * Whether the RFC 8628 device flow is served: it enrolls displays alone, an
   * optional area (`contracts/scope.md`). `false`, `/device_authorization` is
   * not mounted, the device-code grant is an unsupported grant type and the
   * metadata names neither. Absent, it is served.
   */
  deviceFlow?: boolean;
  /**
   * The optional admin pages this kernel does not serve (`unservedAdminPages`):
   * a completed sign-in never returns to one. None when absent.
   */
  unservedAdminPages?: ReadonlySet<AdminPage>;
}

/** The fixed reasons a present-but-unusable session cookie logs. */
type SessionReadFailure = "session_invalid" | "session_wrong_kind" | "session_subject_missing" | "session_ended";

/** The session cookie's name, as the composition passed it (`configureKernelSurfaces`). */
export function sessionCookieName(): string {
  return kernelSurfaces().cookieNames.session;
}

export function flowCookieName(): string {
  return kernelSurfaces().cookieNames.flow;
}

/** How much of the state nonce names its cookie; the rest is still compared in constant time. */
const FLOW_ID_LENGTH = 16;

const FLOW_ID = new RegExp(`^[A-Za-z0-9_-]{${FLOW_ID_LENGTH}}$`);

/**
 * The sign-ins one browser may have in flight. A flow cookie is about 1 KB
 * with an agent client's whole request in it and every one rides each request,
 * so five and the session stay inside the 8 KB a common proxy allows a header
 * line.
 */
export const MAX_SIGN_IN_FLOWS = 5;

/** The flow cookie of the sign-in `state` names: one each, so two tabs signing in at once both complete. */
export function flowCookieFor(state: string): string {
  return `${flowCookieName()}.${state.slice(0, FLOW_ID_LENGTH)}`;
}

/** The names of the flow cookies the request holds, in the order sent; the bare name is one too, so a sign-in begun by a release that sets it completes. */
export function heldFlowCookies(c: Context): string[] {
  const bare = flowCookieName();
  const names = presentedCookies(c)
    .map(([name]) => name)
    .filter((name) => name === bare || (name.startsWith(`${bare}.`) && FLOW_ID.test(name.slice(bare.length + 1))));
  return [...new Set(names)];
}

/** Set a sign-in's flow cookie, clearing the oldest others past `MAX_SIGN_IN_FLOWS`. */
function setFlowCookie(c: Context, deps: ProtocolSurfaceDeps, stateNonce: string, signed: string): void {
  const now = nowOf(deps);
  const issuedAt = (name: string): number => {
    try {
      return Number(verifyState(deps.stateSecret, readCookie(c, name) ?? "", { now })["iat"]);
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- an expired or altered cookie is an expected answer: it counts as the oldest
    } catch {
      return 0;
    }
  };
  // A browser sends the older cookie first, which settles two begun in one second.
  const oldestFirst = heldFlowCookies(c)
    .map((name) => ({ name, at: issuedAt(name) }))
    .sort((a, b) => a.at - b.at);
  for (const { name } of oldestFirst.slice(0, Math.max(0, oldestFirst.length - (MAX_SIGN_IN_FLOWS - 1)))) clearCookie(c, name);
  setCookie(c, flowCookieFor(stateNonce), signed, STATE_TTL_SECONDS);
}

export function kernelIssuer(): string {
  const issuer = kernelIdentity().issuer();
  if (issuer.endsWith("/")) {
    throw new KernelConfigError(`${KERNEL_CONFIG_ERROR}: the kernel identity's issuer must not end with a slash`);
  }
  return issuer;
}

/**
 * The response header carrying the correlation id (`ERR-02`); `ERR-01` keeps
 * the OAuth body RFC-shaped.
 */
export const CORRELATION_HEADER = "X-Correlation-Id";

/** The fixed places `GET /authorize/callback` can refuse; never a request value (`SEC-05`). */
export type CallbackRefusalStage =
  | "unconfigured"
  | "flow_state"
  | "state_verify"
  | "state_nonce"
  | "code_missing"
  | "exchange"
  | "session";

export type ProtocolRefusalStage = CallbackRefusalStage | "authorize" | "token" | "revoke" | "device";

type ProviderExchangeFailure =
  | "provider_exchange_failed"
  | "provider_exchange_transport_failed";

/** The callback's pre-exchange reasons, as literals the closed-schema test enumerates. */
type CallbackPreExchangeReason =
  | "not_configured"
  /** None of `code`, `state` or `error`: a request that presents nothing, such as a link scanner following the sign-in leg. */
  | "no_params"
  | "missing_flow_cookie"
  | "missing_state"
  | "state_invalid"
  | "state_wrong_kind"
  | "nonce_mismatch"
  | "missing_code";

/** Every fixed reason a protocol refusal can name; never a caller's value (`SEC-05`). */
export type ProtocolRefusalReason =
  | OAuthErrorCode
  | "client_auth_throttled"
  | "authorize_caller_throttled"
  | "authorize_person_throttled"
  | "client_metadata_throttled"
  | "account_standing_unavailable"
  /** A signed-in person holds no scope on the app an agent client asks for: the no-access page. */
  | "no_access"
  | ProviderExchangeFailure
  | CallbackPreExchangeReason
  | SameOriginRefusal
  | SignInFailureReason;

/**
 * The protocol refusals that are authentication failures (`OBS-05b`), each as
 * the refusal its `auth_failed` line carries: the sign-in callback's checks,
 * the provider's code exchange, and the provider's id token failing
 * verification. A callback that presents none of its parameters carries no
 * credential, so it is `credentials_missing`, which the alert leaves out
 * (`OBS-11`). A reason absent here is no authentication failure: a
 * configuration gap, a verified person the sign-in policy refuses, or a
 * failure inside the kernel.
 */
const AUTH_FAILURES: Partial<Record<ProtocolRefusalReason, () => InvalidToken>> = {
  no_params: () => new InvalidToken(undefined, "credentials_missing"),
  missing_flow_cookie: () => InvalidToken.signIn("callback_invalid", "login_envelope_invalid"),
  state_invalid: () => InvalidToken.signIn("callback_invalid", "login_envelope_invalid"),
  state_wrong_kind: () => InvalidToken.signIn("callback_invalid", "login_envelope_invalid"),
  missing_state: () => InvalidToken.signIn("callback_invalid", "missing_params"),
  missing_code: () => InvalidToken.signIn("callback_invalid", "missing_params"),
  nonce_mismatch: () => InvalidToken.signIn("callback_invalid", "state_mismatch"),
  provider_exchange_failed: () => InvalidToken.signIn("code_exchange_failed", "non_ok"),
  provider_exchange_transport_failed: () => InvalidToken.signIn("code_exchange_failed", "unreachable"),
  signature_invalid: () => new InvalidToken(undefined, "signature_invalid"),
  algorithm_rejected: () => new InvalidToken(undefined, "signature_invalid"),
  token_expired: () => new InvalidToken(undefined, "expired"),
  malformed_token: () => new InvalidToken(undefined, "malformed"),
  jwks_unavailable: () => new InvalidToken(undefined, "key_set_unavailable"),
  audience_mismatch: () => new InvalidToken(undefined, "claims_invalid"),
  issuer_mismatch: () => new InvalidToken(undefined, "claims_invalid"),
  token_not_yet_valid: () => new InvalidToken(undefined, "claims_invalid"),
  missing_subject: () => new InvalidToken(undefined, "claims_invalid"),
  missing_email: () => new InvalidToken(undefined, "claims_invalid"),
  step_up_claim_missing: () => new InvalidToken(undefined, "claims_invalid"),
  fresh_login_auth_time_missing: () => new InvalidToken(undefined, "claims_invalid"),
  fresh_login_auth_time_stale: () => new InvalidToken(undefined, "claims_invalid"),
};

function authFailureOf(reason: ProtocolRefusalReason): InvalidToken | undefined {
  return AUTH_FAILURES[reason]?.();
}

/**
 * Thirty minutes, for the signed session envelope and its cookie. Longer than
 * the flow's ten because a person reads the consent screen; the code and token
 * lifetimes are the security clock.
 */
export const SESSION_TTL_SECONDS = 30 * 60;

export function nowOf(deps: ProtocolSurfaceDeps): Date {
  return (deps.now ?? (() => new Date()))();
}

/**
 * The shared `consent` header profile (`SEC-17`): no script, no external
 * origin, only same-origin styles and fonts. Applied per route; the listener
 * applies the baseline again for responses that never reach a route.
 */
export function setSecurityHeaders(c: Context): void {
  const baseline: Record<string, string> = securityHeaders("consent");
  for (const name of Object.keys(baseline)) {
    c.header(name, baseline[name]);
  }
}

const CORRELATION_PREFIX = "cor_";

/**
 * An inbound correlation id is attacker-chosen text, so it is honored only in
 * this shape (within the audit column's 64 characters); anything else is
 * replaced with a fresh id.
 */
const INBOUND_CORRELATION_PATTERN = /^cor_[A-Za-z0-9_-]{1,60}$/;

function newCorrelationId(): string {
  return `${CORRELATION_PREFIX}${randomUUID()}`;
}

/** The inbound `CORRELATION_HEADER` when well-formed, else a fresh id (`ERR-02`). */
export function requestCorrelationId(c: Context): string {
  const inbound = c.req.header(CORRELATION_HEADER);
  if (inbound !== undefined && INBOUND_CORRELATION_PATTERN.test(inbound)) return inbound;
  return newCorrelationId();
}

/**
 * Stamp the correlation id and `Cache-Control: private, no-store` (`API-18`): a per-request id must
 * never be served from a shared cache. Static assets are never stamped.
 */
export function beginProtocolRequest(c: Context): string {
  const correlationId = requestCorrelationId(c);
  c.header(CORRELATION_HEADER, correlationId);
  c.header("Cache-Control", "private, no-store");
  return correlationId;
}

/**
 * The one log line a refusal produces: allowlisted stage and reason plus the correlation id (`SEC-05`, `JWT-08`).
 * An `OAuthError`'s description names the check that refused; it is a sentence the kernel wrote and the client
 * already reads as `error_description`, so it carries no request content.
 */
export function logRefusal(
  stage: ProtocolRefusalStage,
  reason: ProtocolRefusalReason,
  correlationId: string,
  log: Logger,
  refusal?: OAuthError,
  cause?: unknown,
): void {
  // `OBS-05b`: an authentication failure also writes its one `auth_failed`, which the alert counts (`OBS-11`).
  const failure = cause instanceof InvalidToken ? cause : authFailureOf(reason);
  if (failure !== undefined) logAuthFailure(log, { surface: "protocol", correlation_id: correlationId, err: failure });
  log.internal("kernel.protocol.refused", {
    stage,
    reason,
    ...(refusal === undefined ? {} : { description: refusal.message }),
    correlation_id: correlationId,
  });
}

/** The provider authorize URL; the PKCE verifier rides in the flow cookie, never the URL. */
function providerAuthorizeUrl(
  provider: ProviderConfig,
  stateNonce: string,
  challenge: string,
): string {
  const url = new URL(provider.authorizeEndpoint);
  url.searchParams.set("client_id", provider.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", provider.redirectUri);
  url.searchParams.set("response_mode", "query");
  // `ADR-0015`: identity scopes only.
  url.searchParams.set("scope", (provider.scopes ?? ["openid", "profile", "offline_access"]).join(" "));
  url.searchParams.set("state", stateNonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/** The inbox page (as-fsy.6): a person signs in there to read and decide their items. */
export const INBOX_RETURN_PATH = "/inbox";

/** A mandate's signing page (`IDN-15a`): its grantor signs in there to read and sign the draft. */
export type MandateSignPath = `/mandates/mdt_${string}/sign`;

/** Whether `value` is a well-formed signing page path, the only mandate path a sign-in returns to. */
export function isMandateSignPath(value: unknown): value is MandateSignPath {
  return typeof value === "string" && /^\/mandates\/mdt_[0-9A-HJKMNP-TV-Z]{26}\/sign$/.test(value);
}

/** An app's open page (`surfaces/app-open.ts`): the welcome's link, which signs the person in and opens the app. */
export type AppOpenPath = `/apps/${string}`;

/** Whether `value` is a well-formed open page path: `/apps/` and a name the configuration accepts (`APP_NAME_PATTERN`). */
export function isAppOpenPath(value: unknown): value is AppOpenPath {
  return typeof value === "string" && value.startsWith("/apps/") && APP_NAME_PATTERN.test(value.slice("/apps/".length));
}

/** Where a completed sign-in may return: the authorization flow, one of the kernel's admin pages, the inbox, a signing page, or an app's open page. */
export type SignInReturn = "/authorize" | AdminReturnPath | typeof INBOX_RETURN_PATH | MandateSignPath | AppOpenPath;

/** Whether a signed flow's `returnTo` is a `SignInReturn` this deployment serves; a new arm of the type is added here too. */
export function isSignInReturn(value: unknown, deps: Pick<ProtocolSurfaceDeps, "unservedAdminPages">): value is SignInReturn {
  return (
    value === "/authorize" ||
    isAdminReturnPath(value, deps.unservedAdminPages ?? new Set()) ||
    value === INBOX_RETURN_PATH ||
    isMandateSignPath(value) ||
    isAppOpenPath(value)
  );
}

/**
 * Start the provider leg: the PKCE verifier and the return target ride the
 * signed, HttpOnly flow cookie; the URL carries only an opaque nonce.
 * `fresh` asks the provider for a fresh login (`freshLogin`) and marks the
 * flow, so a callback that still finds no fresh login refuses rather than
 * asking again; the mark proves nothing, only the token's `auth_time` does.
 * `undefined` when this deployment has no provider configured.
 */
export function beginProviderSignIn(
  c: Context,
  deps: ProtocolSurfaceDeps,
  returnTo: SignInReturn,
  params: Record<string, string> = {},
  fresh = false,
): Response | undefined {
  if (deps.provider === undefined || deps.establishSession === undefined) return undefined;
  const { verifier, challenge } = newPkcePair();
  const stateNonce = newStateNonce();
  const flow = signState(
    deps.stateSecret,
    { kind: "provider", returnTo, verifier, stateNonce, params, ...(fresh ? { freshLogin: true } : {}) },
    { now: nowOf(deps) },
  );
  setFlowCookie(c, deps, stateNonce, flow);
  setSecurityHeaders(c);
  const url = new URL(providerAuthorizeUrl(deps.provider, stateNonce, challenge));
  if (fresh) for (const [name, value] of Object.entries(freshLogin())) url.searchParams.set(name, value);
  return c.redirect(url.toString(), 302);
}

/**
 * Start a step-up (as-fsy.6): a fresh login at the provider (`max_age=0`) at
 * the context the provider's config names (`acr_values`), with a `nonce` the
 * callback checks by hand. The PKCE verifier, the nonce, the start time and
 * `flow` ride the signed flow cookie; the URL carries only opaque values.
 * `undefined` when this deployment has no provider or no step-up configured.
 */
export function beginStepUp(
  c: Context,
  deps: ProtocolSurfaceDeps,
  flow: Record<string, string>,
): Response | undefined {
  const provider = deps.provider;
  if (provider?.stepUp === undefined || deps.onStepUp === undefined) return undefined;
  const { verifier, challenge } = newPkcePair();
  const stateNonce = newStateNonce();
  const nonce = newStateNonce();
  const now = nowOf(deps);
  const signed = signState(
    deps.stateSecret,
    { ...flow, kind: "step_up", verifier, stateNonce, oidcNonce: nonce, startedAt: now.toISOString() },
    { now },
  );
  setFlowCookie(c, deps, stateNonce, signed);
  setSecurityHeaders(c);
  const url = new URL(providerAuthorizeUrl(provider, stateNonce, challenge));
  for (const [name, value] of Object.entries(stepUp({ maxAge: 0, acrValues: provider.stepUp.acrValues }))) {
    url.searchParams.set(name, value);
  }
  url.searchParams.set("nonce", nonce);
  return c.redirect(url.toString(), 302);
}

/**
 * The request body's string fields. A body the parser refuses is the caller's
 * malformed request, answered as `invalid_request`, never a `server_error`.
 */
export async function parseFormBody(c: Context): Promise<Record<string, string>> {
  try {
    const form = await c.req.parseBody();
    const fields = Object.fromEntries(
      Object.entries(form).map(([name, value]) => [name, typeof value === "string" ? value : ""]),
    );
    formValues.set(c, Object.values(fields));
    return fields;
  } catch {
    throw new OAuthError("invalid_request", "The request body could not be parsed.");
  }
}

export function asOAuthError(error: unknown): OAuthError {
  return error instanceof OAuthError
    ? error
    : new OAuthError("server_error", "The authorization server could not complete the request.");
}

/** The form values each request sent, for `withoutPresented`. */
const formValues = new WeakMap<Context, string[]>();

/** The protocol's own fixed words: a caller sends them on every request, and an error naming one says nothing of the caller. */
const PROTOCOL_WORDS = new Set(["authorization_code", "code", "refresh_token", "S256"]);

/**
 * `message` with every value the request presented taken out: the query, the
 * form, the cookies and the credential. The log's redaction knows a secret by
 * its shape, and a bare authorization code or refresh token has none (`SEC-05`).
 */
function withoutPresented(c: Context, message: string): string {
  const credential = c.req.header("authorization")?.split(/\s+/)[1] ?? "";
  const presented = [
    ...Object.values(c.req.query()),
    ...(formValues.get(c) ?? []),
    ...presentedCookies(c).map(([, value]) => value),
    credential,
    ...Buffer.from(credential, "base64").toString("utf8").split(":"),
  ].filter((value) => value !== "" && !PROTOCOL_WORDS.has(value));
  let text = message;
  for (const value of new Set([...presented, ...presented.map(encodeURIComponent)].sort((a, b) => b.length - a.length))) {
    if (!text.includes(value)) continue;
    const literal = value.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
    text = text.replace(new RegExp(`(?<![A-Za-z0-9_-])${literal}(?![A-Za-z0-9_-])`, "g"), "[REDACTED]");
  }
  return text;
}

/**
 * The operator's line for a failure the protocol answers as `server_error`
 * (`OBS-06`, `ERR-11`), beside its `kernel.protocol.refused`. A refusal, one
 * the kernel decided or a token the verifier refused, writes none.
 */
export function logUnexpected(c: Context, error: unknown, correlationId: string, log: Logger): void {
  if (error instanceof OAuthError || error instanceof InvalidToken) return;
  const { error_name } = errorLogFields(error);
  log.internal("surface_error", {
    surface: "protocol",
    correlation_id: correlationId,
    status: oauthErrorStatus("server_error"),
    error_code: codeFor(error),
    // The presented values go before the shape redaction, whose cut could split one.
    ...errorLogFields(withoutPresented(c, error instanceof Error ? error.message : String(error))),
    error_name,
  });
}

export function setCookie(c: Context, name: string, value: string, maxAgeSeconds: number): void {
  c.header(
    "Set-Cookie",
    `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`,
    { append: true },
  );
}

export function clearCookie(c: Context, name: string): void {
  c.header("Set-Cookie", `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`, {
    append: true,
  });
}

/** The request's cookies in the order it sent them. */
function presentedCookies(c: Context): [name: string, value: string][] {
  return (c.req.header("cookie") ?? "").split(";").map((part) => {
    const [name = "", ...rest] = part.trim().split("=");
    return [name, rest.join("=")];
  });
}

export function readCookie(c: Context, name: string): string | undefined {
  return presentedCookies(c).find(([key]) => key === name)?.[1];
}

/**
 * `readKernelSession` for a route that acts on the session itself rather than
 * minting a page token: a held person must, with an account gate composed,
 * still be enabled at the identity provider (`IDN-09c`). A refused person
 * reads as no session, so the route sends them to sign in; a provider with no
 * answer past the grace throws `ServiceUnavailable`. A subject the kernel holds
 * no person for (an agent's session) has no provider account to ask about and
 * passes through: the route's own view shows it nothing it does not own.
 */
export async function readLiveSession(
  deps: ProtocolSurfaceDeps,
  c: Context,
  log: Logger,
  correlationId: string,
): Promise<KernelSession | undefined> {
  const read = await readSessionAndUser(deps, c, log, correlationId);
  if (read === undefined) return undefined;
  if (read.user === undefined) return read.session;
  try {
    await requirePageAccount(deps.token, read.user, (deps.token.now ?? (() => new Date()))());
  } catch (error) {
    if (error instanceof PageSessionUnknownUser) {
      logSessionRefused(c, log, correlationId, InvalidToken.signIn("session_invalid", "session_unknown"));
      return undefined;
    }
    throw error;
  }
  return read.session;
}

/** The requests whose refused session already wrote its `auth_failed`, so a route that reads the session twice writes one. */
const sessionRefusals = new WeakSet<object>();

/**
 * `OBS-05b`: the one `auth_failed` a request writes when the kernel refuses
 * its session cookie, the session's person, or the page token minted for it,
 * under `web_session` as the app kit's session refusals are. A request with no
 * session cookie writes none: it presented no credential.
 */
export function logSessionRefused(c: Context, log: Logger, correlationId: string, err: InvalidToken): void {
  if (sessionRefusals.has(c)) return;
  sessionRefusals.add(c);
  logAuthFailure(log, { surface: "web_session", correlation_id: correlationId, err });
}

/** A kernel session: its subject and when it was issued, in whole seconds. */
export interface KernelSession {
  subject: string;
  issuedAt: Date;
}

/**
 * The session subject, from the signed cookie, never a request parameter;
 * every route reads it here. A session issued at or before the person's
 * cut-off (`end_person_sessions`) reads as none, and logs
 * `session_read_failed` with reason `session_ended`.
 */
export async function readKernelSession(
  deps: ProtocolSurfaceDeps,
  c: Context,
  log: Logger,
  correlationId: string,
): Promise<KernelSession | undefined> {
  return (await readSessionAndUser(deps, c, log, correlationId))?.session;
}

async function readSessionAndUser(
  deps: ProtocolSurfaceDeps,
  c: Context,
  log: Logger,
  correlationId: string,
): Promise<{ session: KernelSession; user: KernelUserRow | undefined } | undefined> {
  const session = readSessionCookie(deps, c, log, correlationId);
  if (session === undefined) return undefined;
  // A subject the kernel holds no person for (an agent's session) has no cut-off.
  const user = await deps.token.users.findBySubject(session.subject);
  if (user !== undefined && sessionEndedFor(user, session.issuedAt)) {
    log.internal("session_read_failed", { reason: "session_ended", correlation_id: correlationId });
    logSessionRefused(c, log, correlationId, InvalidToken.signIn("session_invalid", "session_unknown"));
    return undefined;
  }
  return { session, user };
}

/**
 * The signed cookie's session, before the cut-off is asked. No
 * cookie logs nothing; a present cookie that fails to verify, is not a
 * `kind: "session"` envelope, or has no subject logs `session_read_failed`
 * with a fixed reason (`OBS-08`, `SEC-05`).
 */
function readSessionCookie(
  deps: ProtocolSurfaceDeps,
  c: Context,
  log: Logger,
  correlationId: string,
): KernelSession | undefined {
  const raw = readCookie(c, sessionCookieName());
  if (raw === undefined) return undefined;
  const failed = (reason: SessionReadFailure): undefined => {
    log.internal("session_read_failed", { reason, correlation_id: correlationId });
    logSessionRefused(c, log, correlationId, InvalidToken.signIn("session_invalid", "session_envelope_invalid"));
    return undefined;
  };
  let payload: Record<string, unknown>;
  try {
    payload = verifyState(deps.stateSecret, raw, { now: nowOf(deps) });
  // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- failed() logs session_read_failed
  } catch {
    return failed("session_invalid");
  }
  // Only a `kind: "session"` envelope is a session; a flow envelope in its
  // place names no subject this surface may use.
  if (payload["kind"] !== "session") return failed("session_wrong_kind");
  const subject = payload["sub"];
  if (typeof subject !== "string" || subject === "") return failed("session_subject_missing");
  const iat = payload["iat"];
  if (typeof iat !== "number" || !Number.isFinite(iat)) return failed("session_invalid");
  return { subject, issuedAt: new Date(iat * 1000) };
}
