/**
 * The app-side web sign-in kit (`IDN-09` 9b): an app's browser sign-in,
 * callback, refresh and sign-out, so no app writes an OAuth client or session
 * cookie code.
 *
 * - The session cookie, `__Host-<app>_session`, is one sealed envelope holding
 *   the session id, the kernel refresh token, the latest token's id and the
 *   newest access token with its expiry, resealed whenever the access token
 *   changes; its `Max-Age` is the refresh token's ceiling.
 * - `middleware()` runs on every route, assets included. A host copy serves
 *   the cookie's access token until `REFRESH_MARGIN_MS` before its expiry
 *   with no kernel call, whether or not it has seen the session before; a
 *   session whose access token is due is refreshed there, one redemption per
 *   session at a time in each copy, under `tokenDeadlineMs`, and every waiter
 *   gets its result. Copies redeeming the same refresh token at once are the
 *   kernel's to reconcile, inside its rotation overlap window (`JWT-16`),
 *   which mints at most `REFRESH_OVERLAP.successors` more: so every answer for
 *   a live session carries `x-session-due-in`, the seconds until its refresh
 *   is due, and the page's API client (`gateSessionFetch`, design-system `./app`) sends one
 *   request alone once that passes and holds the rest until it answers, so a
 *   burst across copies redeems once.
 *   After the route answers, any response kind carries the newest envelope
 *   the copy holds for the session, its `Cache-Control` made `private`.
 * - For the overlap window after a rotation, a request still presenting the
 *   retired token is served the current session with no kernel call. Past
 *   that the retired token goes to the kernel, whose reuse detection ends the
 *   family. A copy that signed a session out serves none of its cookies again.
 * - Only `invalid_grant` clears the cookie. An outage, an overrun, a `5xx`,
 *   `invalid_client` or an unparseable answer keeps it: the request is served
 *   on the current access token while it is unexpired (`IDN-09`), and once it
 *   has expired `authenticate` answers `503`. Nothing runs past `exp`.
 * - A document is served only to a person whose verified token holds at
 *   least one of the app's `kernel.scopes`: `authenticate` refuses any other
 *   document with `WebSessionNoAccess`, which the middleware answers with the
 *   kit's `403` no-access page and its same-origin sign-out form. An API call
 *   is never refused here: the capability pipeline governs it (`AUTHZ-03`).
 * - A document with no session is redirected to sign-in and never sent
 *   `problem+json`; an API request gets `401` `invalid_token` (`JWT-07`).
 * - The cookies are `HttpOnly`, `Secure`, `Path=/`, `SameSite=Lax` (the
 *   callback is a cross-site navigation), and every unsafe method carrying the
 *   session passes an `Origin` check (`SEC-17`). Sign-out is a same-origin
 *   `POST /auth/logout` that revokes the family (`SEC-22`) and answers a
 *   signed-out page that continues, by a meta refresh and a plain link, to
 *   the kernel's `/sign-out?after=<app>`. The person is then signed out of
 *   this app only: that `GET` writes nothing and shows the kernel's confirm
 *   page, whose same-origin `POST` ends the kernel's session and, through the
 *   chain, every other app's. Both pages say so, because a person who leaves
 *   the kernel's page stays signed in to the kernel, and the next visit to an
 *   app signs straight back in. It is a page, not a `303`: a browser holds
 *   the redirect of a form submission to `form-action 'self'`, which refuses
 *   the kernel's origin; a meta refresh is a navigation and no script.
 * - The kernel's single sign-out reaches the app at `GET /auth/sign-out`. On
 *   an arrival from our own site (`Sec-Fetch-Site` `same-origin` or
 *   `same-site`, the kernel's hop), it revokes the family as `POST
 *   /auth/logout` does and answers `303` to the kernel's
 *   `/sign-out?after=<app>`, a URL fixed at construction; with no session it
 *   hands straight back. Any other arrival, or none named, is refused as a
 *   cross-origin request is, and the session stands, so no other site can
 *   sign a person out.
 * - With `scopeRenewal`, off by default, a person whose live session lacks a
 *   scope the app declares is sent through sign-in again on a page load and
 *   back to that page, so a scope declared or granted after sign-in reaches
 *   them. The mark that bounds the tries is recorded before the redirect
 *   leaves (`renewal.ts`). A renewal that fails, is declined, gains no scope
 *   or answers for another person leaves the session as it was, and the new
 *   family is revoked; one that gains a scope replaces it and revokes the
 *   replaced family. Neither revoke is recorded as a sign-out. The session
 *   keeps the kernel's newest `grantable_scope`, from each code and refresh
 *   answer: a scope it leaves out is asked for once, when newly declared,
 *   and not again until an answer names it. A kernel that sends none leaves
 *   every missing scope asked for again after the interval.
 * - Another host copy can answer a request sent before that replacement after
 *   it, clearing the session cookie or putting the old one back. So the
 *   replacement also sets `__Host-<app>_handoff` for `HANDOFF_TTL_SECONDS`: a
 *   request whose session cookie is absent or is the replaced one is served
 *   the renewed session and has its cookie set again. It is adopted only while
 *   its access token is not due for refresh, so its refresh token is never one
 *   a refresh has retired. Sign-out, a new sign-in and the end of the renewed
 *   session clear it.
 *
 * SECURITY: the tokens, the PKCE verifier and `state` live only in the sealed
 * cookies, process memory and the kernel calls; no URL, log line or body
 * carries the verifier or a token. Log lines carry fixed fields, the peer's
 * `error` reduced to the RFC 6749 set (`SEC-05`).
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Context, Env, Hono, MiddlewareHandler } from "hono";
import type { AuthzContext } from "../../context.js";
import { DomainError, Forbidden, InvalidToken, ServiceUnavailable, SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS, problemDetails } from "../../errors.js";
import type { AuthFailureReason, SignInRefusalDetail, SignInRefusalReason } from "../../errors.js";
import { createSingleFlightToken } from "../../fetch-with-deadline.js";
import { JWT_LIFETIME_CEILINGS, REFRESH_OVERLAP } from "../../jwt.js";
import type { Logger } from "../../ports.js";
import { acceptCorrelationId } from "../correlation.js";
import { CORRELATION_HEADER, assignCorrelationId } from "../edge.js";
import { assertEnvelopeKey, openEnvelope, sealEnvelope } from "./envelope.js";
import { noAccessPage, refusedPage, signedOutPage, staleSignInPage, unavailablePage } from "./pages.js";
import { MARK_TTL_SECONDS, MAX_RENEWED_SCOPES, declaredDigests, gainsScope, nextMark, openMark, renewalDue, sealMark, subjectDigest } from "./renewal.js";
import type { RenewalOutcome } from "./renewal.js";
import { createKernelClient, oauthErrorCode } from "./token-client.js";
import type { IssuedTokens } from "./token-client.js";

/** What `createWebSession` is built with. */
export interface WebSessionOptions {
  /** The app's name, `kernel.app.name`: the cookies are `__Host-<app>_session` and, for each sign-in in flight, `__Host-<app>_signin.<16 characters of its state>`, and single sign-out's hop returns as `after=<app>`. */
  app: string;
  /** The app's own origin, `https://app.example`: the `Origin` an unsafe method must carry. */
  origin: string;
  /** The callback URL registered for the app's web client, string for string (`JWT-16`). */
  redirectUri: string;
  kernel: {
    /** The kernel's base URL: the browser is sent to its `/authorize` and back to its `/sign-out`, the app calls its `/token` and `/revoke`. */
    dialUrl: string;
    clientId: string;
    clientSecret: string;
    /** The resource indicator the tokens are for (`JWT-16`). */
    resource: string;
    scopes: readonly string[];
  };
  /** 32 bytes; seals the cookies. */
  key: Buffer;
  /** The most one kernel token call may take. Default 15 000 ms. */
  tokenDeadlineMs?: number;
  /**
   * Absent, scopes are asked for only at sign-in. Present, a page load by a
   * person lacking a declared scope may ask the kernel for it again. Set it
   * with the kernel's `skipConsentWhenApproved`: without that, the kernel shows
   * its consent page on every try, so a person lacking a scope sees it once
   * per `retryAfterMs`.
   */
  scopeRenewal?: {
    /** The app's verifier, the one its `authenticate` calls pass: it reads whose token a renewal answered with. */
    verify: (token: string) => Promise<AuthzContext>;
    /** How long after a try that gained nothing the next may start. Default 24 hours. */
    retryAfterMs?: number;
  };
  logger: Logger;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

export interface WebSession {
  /** `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout` (which ends the app's session and continues to the kernel's sign-out by a page) and single sign-out's `GET /auth/sign-out`. Mount after `middleware()`. */
  mount<E extends Env>(app: Hono<E>): void;
  /** Install on every route, assets included, before `mount`. */
  middleware(): MiddlewareHandler;
  /**
   * The request's session, verified by `verify`. Throws `WebSessionUnavailable`
   * when the kernel could not refresh it, or `InvalidToken` when there is
   * none; for a document, the middleware turns either into the page or the
   * sign-in redirect, whatever the app's `onError` rendered. A document whose
   * verified token holds none of the app's `kernel.scopes` throws
   * `WebSessionNoAccess`, which the middleware answers with the `403`
   * no-access page; an API call is not refused here.
   */
  authenticate(c: Context, verify: (token: string) => Promise<AuthzContext>): Promise<AuthzContext>;
}

/** A signed-in person holding none of the app's scopes asked for a page (`IDN-09` 9b); the middleware answers a document with the no-access page. */
export class WebSessionNoAccess extends Forbidden {
  constructor() {
    super("missing_scope", "You do not have access to this app.");
  }
}

/** The kernel could not refresh the session; the cookie is kept and a retry can succeed (`IDN-09` 9b). */
export class WebSessionUnavailable extends ServiceUnavailable {
  constructor(detail = "Sign-in could not be checked just now. Try again shortly.") {
    super(detail);
  }
}

const DEFAULT_RENEWAL_RETRY_MS = 24 * 60 * 60 * 1000;
/** How long a renewed session is handed to a request still carrying the replaced cookie, or none. */
const HANDOFF_TTL_SECONDS = 60;
/** The most sign-outs the marker names, newest first: it stays a small cookie. */
const MAX_ENDED_ROOTS = 20;
const DEFAULT_TOKEN_DEADLINE_MS = 15_000;
const FLOW_TTL_SECONDS = 10 * 60;
/** How much of a sign-in's state names its cookie; the whole of it is still compared in constant time. */
const FLOW_ID_CHARS = 16;
const FLOW_ID = new RegExp(`^[A-Za-z0-9_-]{${String(FLOW_ID_CHARS)}}$`);
/**
 * The sign-ins one browser may have in flight, and the bytes their cookies may
 * take: every one rides each request, and with the session they stay inside
 * the 8 KB a common proxy allows a header line. Five ordinary sign-ins take
 * under 3 KB; long return paths and renewals of many scopes meet the bytes first.
 */
const MAX_FLOWS = 5;
const MAX_FLOW_BYTES = 4096;
const SESSION_TTL_SECONDS = JWT_LIFETIME_CEILINGS.refresh;
/** How long a request still presenting a retired refresh token is served the current session: the kernel's overlap window (`JWT-16`). */
const RETIRED_GRACE_MS = REFRESH_OVERLAP.seconds * 1000;
/** An access token is refreshed this long before its expiry, so a request never verifies one just past it. */
const REFRESH_MARGIN_MS = 60_000;
/** Seconds until a live session's refresh is due, on every answer the kit commits; read by `gateSessionFetch` (design-system `./app`). */
export const SESSION_DUE_HEADER = "x-session-due-in";
/** The sessions one process holds; the oldest is forgotten first, and its next request rebuilds it from its cookie. */
const MAX_HELD_SESSIONS = 10_000;
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);
const APP_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Where the kernel's single sign-out reaches each app (the kernel's `APP_SIGN_OUT_PATH`). */
const SIGN_OUT_HOP_PATH = "/auth/sign-out";
/** The kernel's sign-out page, which the hop returns to. */
const KERNEL_SIGN_OUT_PATH = "/sign-out";

/** One session as the process holds it: the newest refresh token, its envelope and the shared redemption. */
interface HeldSession {
  readonly sid: string;
  /** The session id its sign-in gave it, which every renewal keeps: what a sign-out ends. */
  readonly root: string;
  refreshToken: string;
  tokenId: string;
  envelope: string;
  /** Refresh tokens a redemption retired, with when. */
  readonly retired: Map<string, number>;
  /** The access token a code exchange issued, handed to the first `access()` call instead of a redemption. */
  seed?: { value: string; expiresAtMs: number };
  /** The newest access token and its true expiry, which an outage on refresh may still serve up to (`IDN-09`). */
  current?: { value: string; expiresAtMs: number };
  /** With scope renewal, the declared scopes the newest kernel answer says the person could be granted, as digests; absent when it said none. */
  grantable?: string | undefined;
  access: () => Promise<string>;
}

type RequestStatus = "none" | "live" | "ended" | "unavailable";

interface RequestState {
  readonly presented: string | undefined;
  readonly correlationId: string;
  status: RequestStatus;
  held?: HeldSession;
  accessToken?: string;
  /** When the served access token expires. */
  accessExpiresAtMs?: number;
  /** The refresh token the cookie carried, for a sign-out whose session the process does not hold. */
  presentedRefreshToken?: string;
  /** Why a presented session cookie was refused, so `authenticate` refuses with it rather than as a request with no cookie (`OBS-05b`). */
  refusalDetail?: SignInRefusalDetail<"session_invalid">;
  /** The refresh failed and the unexpired token is served: the kernel may not be answering. */
  degraded?: boolean;
  /** `authenticate` found a renewal due: the middleware answers with the sign-in redirect, however the app rendered the error. */
  renewalDue?: boolean;
  /** The scope-renewal cookie line this response must carry. */
  markLine?: string;
  /** What the presented handoff cookie carries, adopted or not. */
  handoff?: { readonly sid: string; readonly root: string; readonly rt: string };
  /** The root of the presented session, for a sign-out whose session the process does not hold. */
  presentedRoot?: string;
  /** The marker line a sign-out's response must carry. */
  endedLine?: string;
  /** The handoff cookie line this response must carry. */
  handoffLine?: string;
  clear: boolean;
}

/** The kernel ended the grant (`invalid_grant`). */
class SessionEnded extends Error {
  constructor(readonly oauthError: string) {
    super("The session's grant has ended.");
  }
}

/** The kernel could not redeem the token; the session stands. */
class RefreshUnavailable extends Error {
  constructor(readonly oauthError?: string) {
    super("The session could not be refreshed.");
  }
}

/** The request's cookies by name, the first of a name kept, in the order sent. */
function presentedCookies(c: Context): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const pair of (c.req.header("cookie") ?? "").split(";")) {
    const at = pair.indexOf("=");
    if (at < 0) continue;
    const name = pair.slice(0, at).trim();
    if (!cookies.has(name)) cookies.set(name, pair.slice(at + 1).trim());
  }
  return cookies;
}

function readCookie(c: Context, name: string): string | undefined {
  return presentedCookies(c).get(name);
}

/** What a cookie adds to the request's `Cookie` line. */
function cookieBytes(name: string, value: string): number {
  return `${name}=${value}; `.length;
}

function cookieLine(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${String(maxAgeSeconds)}`;
}

/** `Cache-Control` for an answer the kit commits (a `Set-Cookie`, or a live session's due time): no shared cache may store it. */
function privateCacheControl(value: string | null): string {
  const parts = (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "" && part.toLowerCase() !== "public");
  if (!parts.some((part) => part.toLowerCase() === "private")) parts.unshift("private");
  return parts.join(", ");
}

function sameSecret(a: string, b: string): boolean {
  const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** A document navigation, as opposed to an API call or a subresource. */
function isDocument(c: Context): boolean {
  const dest = c.req.header("sec-fetch-dest");
  if (dest !== undefined) return dest === "document";
  return (c.req.header("accept") ?? "").toLowerCase().includes("text/html");
}

/** A person loading a page: never a form post, a `HEAD`, a prefetch or prerender, or an API call. */
function isPageLoad(c: Context): boolean {
  return c.req.method === "GET" && isDocument(c) && c.req.header("sec-purpose") === undefined;
}

function pathAndQuery(c: Context): string {
  const url = new URL(c.req.url);
  return `${url.pathname}${url.search}`;
}

function loginHref(returnTo: string): string {
  return `/auth/login?return_to=${encodeURIComponent(returnTo)}`;
}

/** Replaces the response whole: Hono's setter would otherwise merge the old one's headers into it. */
function replaceResponse(c: Context, response: Response): void {
  c.res = undefined;
  c.res = response;
}

/**
 * The same-origin check on a state change (`SEC-17`), the kernel's shape:
 * `Sec-Fetch-Site`, which only a browser sets, must be `same-origin` when
 * present; a present `Origin` must be the app's, or the padded `null` of a
 * same-origin form; with no fetch metadata, `Origin` is required. The page
 * is served `Referrer-Policy: same-origin`, without which WebKit before
 * Safari 18 sends `Sec-Fetch-Site: none` on the page's own form.
 */
function crossOrigin(c: Context, origin: string): boolean {
  const site = c.req.header("sec-fetch-site");
  if (site !== undefined && site !== "same-origin") return true;
  const presented = c.req.header("origin");
  if (presented === undefined) return site === undefined;
  if (presented === origin) return false;
  return !(site === "same-origin" && presented === "null");
}

export function createWebSession(o: WebSessionOptions): WebSession {
  assertEnvelopeKey(o.key);
  if (!APP_NAME.test(o.app)) throw new Error("The web session's app name must be letters, digits, '-' or '_'.");
  const now = o.now ?? Date.now;
  const deadlineMs = o.tokenDeadlineMs ?? DEFAULT_TOKEN_DEADLINE_MS;
  const origin = new URL(o.origin).origin;
  const typeBaseUri = `${origin}/errors`;
  const sessionCookie = `__Host-${o.app}_session`;
  const flowCookie = `__Host-${o.app}_signin`;
  const kernel = createKernelClient({
    dialUrl: o.kernel.dialUrl,
    clientId: o.kernel.clientId,
    clientSecret: o.kernel.clientSecret,
    resource: o.kernel.resource,
    deadlineMs,
    logger: o.logger,
    ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
  });
  /** Where the single sign-out hop returns and the sign-out page continues: fixed at construction, never a request value. */
  const kernelSignOut = `${o.kernel.dialUrl.replace(/\/+$/, "")}${KERNEL_SIGN_OUT_PATH}?after=${encodeURIComponent(o.app)}`;
  const renewal = o.scopeRenewal;
  const retryAfterMs = renewal?.retryAfterMs ?? DEFAULT_RENEWAL_RETRY_MS;
  if (renewal !== undefined) {
    if (!(retryAfterMs > 0)) throw new Error("The web session's scopeRenewal.retryAfterMs must be positive.");
    if (o.kernel.scopes.length > MAX_RENEWED_SCOPES) {
      throw new Error(`The web session renews at most ${String(MAX_RENEWED_SCOPES)} scopes.`);
    }
  }
  const markCookie = `__Host-${o.app}_scopes`;
  const handoffCookie = `__Host-${o.app}_handoff`;
  const noHandoff = cookieLine(handoffCookie, "", 0);
  /** Names the sessions signed out in this browser, so an answer sent before the sign-out and arriving after it revives none. */
  const endedCookie = `__Host-${o.app}_ended`;
  const sessions = new Map<string, HeldSession>();
  /** The sessions a renewal replaced, by session id, for the requests already sent with the old cookie. */
  const replaced = new Map<string, { readonly by: HeldSession; readonly at: number }>();
  /** The sessions this copy saw end, by sign-out or `invalid_grant`, oldest first. */
  const ended = new Set<string>();
  const states = new WeakMap<Request, RequestState>();
  /** The errors `authenticate` threw, which the middleware answers itself for a document. */
  const thrown = new WeakSet<Error>();

  /** `OBS-05b`: a sign-in refusal's reason, the check that refused from its closed set, and the peer's reduced `error`. */
  function refused<R extends SignInRefusalReason>(
    state: RequestState,
    reason: R & AuthFailureReason,
    detail: SignInRefusalDetail<R>,
    oauthError?: string,
  ): void {
    o.logger.internal("auth_failed", {
      reason,
      detail,
      surface: "web_session",
      correlation_id: state.correlationId,
      ...(oauthError === undefined ? {} : { oauth_error: oauthError }),
    });
  }

  /** Sealed with the newest access token, so a copy that has never seen the session serves it rather than redeeming. */
  function sealSession(held: HeldSession): string {
    const fields: Record<string, string> = { sid: held.sid, rt: held.refreshToken, tid: held.tokenId };
    if (held.root !== held.sid) fields["root"] = held.root;
    if (held.current !== undefined) {
      fields["at"] = held.current.value;
      fields["atx"] = String(held.current.expiresAtMs);
    }
    if (held.grantable !== undefined) fields["gs"] = held.grantable;
    return sealEnvelope(o.key, "session", fields, now(), SESSION_TTL_SECONDS);
  }

  /** What a token answer says the person could be granted, as `HeldSession.grantable` keeps it; only with scope renewal. */
  function grantableOf(tokens: IssuedTokens): string | undefined {
    if (renewal === undefined || tokens.grantable === undefined) return undefined;
    const digests = declaredDigests(o.kernel.scopes, tokens.grantable);
    return digests === "" ? undefined : digests;
  }

  /** The access token a session cookie carries, when it carries a well-formed one. */
  function cookieAccess(opened: { at?: string; atx?: string }): { value: string; expiresAtMs: number } | undefined {
    if (opened.at === undefined || opened.atx === undefined || !/^\d{1,16}$/.test(opened.atx)) return undefined;
    return { value: opened.at, expiresAtMs: Number(opened.atx) };
  }

  async function redeem(held: HeldSession, signal: AbortSignal): Promise<{ value: string; expiresAtMs: number }> {
    const presented = held.refreshToken;
    const outcome = await kernel.token({ grant_type: "refresh_token", refresh_token: presented }, signal);
    if (outcome.kind === "ended") throw new SessionEnded(outcome.oauthError);
    if (outcome.kind === "unavailable") throw new RefreshUnavailable(outcome.oauthError);
    const at = now();
    for (const [token, retiredAt] of held.retired) if (at - retiredAt >= RETIRED_GRACE_MS) held.retired.delete(token);
    held.retired.set(presented, at);
    held.refreshToken = outcome.tokens.refreshToken;
    held.tokenId = outcome.tokens.tokenId;
    held.grantable = grantableOf(outcome.tokens);
    const current = { value: outcome.tokens.accessToken, expiresAtMs: at + outcome.tokens.expiresInSeconds * 1000 };
    held.current = current;
    held.envelope = sealSession(held);
    return current;
  }

  /**
   * Holds a session from its tokens. An access token handed in is the current
   * one; it is also the seed, served with no kernel call, when it is outside
   * the refresh margin or `alwaysSeed` says the caller has just been issued it.
   */
  function hold(
    sid: string,
    refreshToken: string,
    tokenId: string,
    envelope: string,
    access?: { value: string; expiresAtMs: number },
    alwaysSeed = false,
    root = sid,
    grantable?: string,
  ): HeldSession {
    const held: HeldSession = {
      sid,
      root,
      refreshToken,
      tokenId,
      envelope,
      grantable,
      retired: new Map(),
      access: () => Promise.reject(new Error("unreachable")),
    };
    if (access !== undefined) {
      held.current = access;
      if (alwaysSeed || now() < access.expiresAtMs - REFRESH_MARGIN_MS) held.seed = access;
    }
    held.access = createSingleFlightToken({
      fetch: (signal) => {
        const seed = held.seed;
        if (seed === undefined) return redeem(held, signal);
        delete held.seed;
        held.current = seed;
        return Promise.resolve(seed);
      },
      deadlineMs,
      marginMs: REFRESH_MARGIN_MS,
      now,
    });
    sessions.delete(sid);
    sessions.set(sid, held);
    if (sessions.size > MAX_HELD_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    return held;
  }

  /** Drops a session whose grant has ended; this copy serves none of its cookies' access tokens again. */
  function forget(held: HeldSession): void {
    if (sessions.get(held.sid) === held) sessions.delete(held.sid);
    noteEnded(held.sid);
  }

  function noteEnded(sid: string): void {
    ended.add(sid);
    if (ended.size > MAX_HELD_SESSIONS) {
      const oldest = ended.values().next().value;
      if (oldest !== undefined) ended.delete(oldest);
    }
  }

  /** The session that replaced this one, for the overlap window and while it stands. */
  function successor(sid: string): HeldSession | undefined {
    const entry = replaced.get(sid);
    if (entry === undefined || now() - entry.at >= RETIRED_GRACE_MS || sessions.get(entry.by.sid) !== entry.by) return undefined;
    return entry.by;
  }

  function markLine(c: Context, subject: string, outcome: RenewalOutcome): string {
    const mark = nextMark(openMark(o.key, readCookie(c, markCookie), now()), subject, o.kernel.scopes, outcome, now());
    return cookieLine(markCookie, sealMark(o.key, mark, now()), MARK_TTL_SECONDS);
  }

  /** The line handing `held` to requests still carrying the session `from` it replaced, or none. */
  function handoffLine(from: string, held: HeldSession, access: { value: string; expiresAtMs: number }): string {
    const fields = {
      from,
      sid: held.sid,
      root: held.root,
      rt: held.refreshToken,
      tid: held.tokenId,
      at: access.value,
      atx: String(access.expiresAtMs),
      ...(held.grantable === undefined ? {} : { gs: held.grantable }),
    };
    return cookieLine(handoffCookie, sealEnvelope(o.key, "handoff", fields, now(), HANDOFF_TTL_SECONDS), HANDOFF_TTL_SECONDS);
  }

  /** The roots of the sessions signed out in this browser, newest first. */
  function endedRoots(c: Context): readonly string[] {
    return openEnvelope(o.key, "ended", readCookie(c, endedCookie), now(), ["roots"] as const)?.roots.split(" ") ?? [];
  }

  /**
   * The line naming `roots` as signed out. It lasts as long as a session
   * cookie: the kernel's refusal alone bounds a revived one only when the
   * revocation reached it.
   */
  function endedLine(c: Context, roots: readonly string[]): string {
    const all = [...new Set([...roots, ...endedRoots(c)])].slice(0, MAX_ENDED_ROOTS);
    return cookieLine(endedCookie, sealEnvelope(o.key, "ended", { roots: all.join(" ") }, now(), SESSION_TTL_SECONDS), SESSION_TTL_SECONDS);
  }

  /** Refuses a session cookie this browser signed out, and revokes its family: the sign-out may not have known of it. */
  async function refuseSignedOut(c: Context, state: RequestState, presented: string): Promise<boolean> {
    const opened = openEnvelope(o.key, "session", presented, now(), ["sid", "rt"] as const, ["root"] as const);
    if (opened === undefined || !endedRoots(c).includes(opened.root ?? opened.sid)) return false;
    state.status = "ended";
    state.clear = true;
    refused(state, "session_refresh_failed", "refresh_ended");
    noteEnded(opened.sid);
    await kernel.revoke(opened.rt);
    return true;
  }

  /** The renewed session a request is handed, when its own cookie is the replaced one or absent. */
  function adopt(c: Context, state: RequestState): HeldSession | undefined {
    const fields = ["from", "sid", "root", "rt", "tid", "at", "atx"] as const;
    const opened = openEnvelope(o.key, "handoff", readCookie(c, handoffCookie), now(), fields, ["gs"] as const);
    if (opened === undefined) return undefined;
    state.handoff = opened;
    if (endedRoots(c).includes(opened.root)) return undefined;
    if (state.presented !== undefined) {
      const session = openEnvelope(o.key, "session", state.presented, now(), ["sid"] as const);
      if (session?.sid !== opened.from) return undefined;
    }
    const access = cookieAccess(opened);
    // Only a due access token is refreshed, so before that no refresh has retired this refresh token.
    if (access === undefined || now() >= access.expiresAtMs - REFRESH_MARGIN_MS || ended.has(opened.sid)) return undefined;
    const known = sessions.get(opened.sid);
    if (known !== undefined) return known;
    const held = hold(opened.sid, opened.rt, opened.tid, "", access, false, opened.root, opened.gs);
    held.envelope = sealSession(held);
    return held;
  }

  async function resolve(state: RequestState, presented: string): Promise<void> {
    const opened = openEnvelope(o.key, "session", presented, now(), ["sid", "rt", "tid"] as const, ["at", "atx", "root", "gs"] as const);
    if (opened === undefined) {
      state.refusalDetail = "session_envelope_invalid";
      refused(state, "session_invalid", "session_envelope_invalid");
      state.clear = true;
      return;
    }
    state.presentedRefreshToken = opened.rt;
    state.presentedRoot = opened.root ?? opened.sid;
    const replacement = successor(opened.sid);
    let held = replacement ?? sessions.get(opened.sid);
    if (replacement === undefined && held !== undefined && held.refreshToken !== opened.rt) {
      const retiredAt = held.retired.get(opened.rt);
      // Past the grace, or never seen: the presented token goes to the kernel, which judges it (`JWT-16`).
      if (retiredAt === undefined || now() - retiredAt >= RETIRED_GRACE_MS) held = undefined;
    }
    // A session this copy ended is redeemed rather than served from its cookie, so the kernel refuses it.
    held ??= hold(opened.sid, opened.rt, opened.tid, presented, ended.has(opened.sid) ? undefined : cookieAccess(opened), false, opened.root, opened.gs);
    await serve(state, held);
  }

  /** Serves the request `held`, refreshed when due. */
  async function serve(state: RequestState, held: HeldSession): Promise<void> {
    state.held = held;
    try {
      state.accessToken = await held.access();
      if (held.current !== undefined) state.accessExpiresAtMs = held.current.expiresAtMs;
      state.status = "live";
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- both branches log auth_failed through refused()
    } catch (error) {
      if (error instanceof SessionEnded) {
        forget(held);
        delete state.held;
        state.status = "ended";
        state.clear = true;
        if (state.handoff?.sid === held.sid) state.handoffLine = noHandoff;
        refused(state, "session_refresh_failed", "refresh_ended", error.oauthError);
        return;
      }
      refused(state, "session_refresh_failed", "refresh_unavailable", error instanceof RefreshUnavailable ? error.oauthError : undefined);
      // `IDN-09`: while the kernel cannot answer, the current access token stands until its `exp`, never past it.
      const current = held.current;
      if (current !== undefined && now() < current.expiresAtMs) {
        state.accessToken = current.value;
        state.accessExpiresAtMs = current.expiresAtMs;
        state.status = "live";
        state.degraded = true;
        return;
      }
      state.status = "unavailable";
    }
  }

  function problem(state: RequestState, err: DomainError): Response {
    return new Response(JSON.stringify(problemDetails({ err, correlation_id: state.correlationId, typeBaseUri })), {
      status: err.status,
      headers: { "content-type": "application/problem+json", "cache-control": "no-store", [CORRELATION_HEADER]: state.correlationId },
    });
  }

  function html(body: string, status: number, headers: Record<string, string> = {}): Response {
    return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers } });
  }

  function redirect(location: string, status: 302 | 303): Response {
    return new Response(null, { status, headers: { location, "cache-control": "no-store" } });
  }

  function refuseCrossOrigin(c: Context, state: RequestState): Response {
    return isDocument(c)
      ? html(refusedPage(), 403)
      : problem(state, new DomainError({ code: "forbidden", detail: "The request did not come from this site." }));
  }

  function stateOf(c: Context): RequestState {
    const state = states.get(c.req.raw);
    if (state === undefined) throw new Error("The web session's middleware() must run before its routes and authenticate.");
    return state;
  }

  /** The session cookie this response must carry, and `private` caching on any response that sets a cookie. */
  function commit(c: Context, state: RequestState): void {
    let line: string | undefined;
    // A request answered after a renewal replaced its session must not put the old cookie back.
    if (state.held !== undefined) state.held = successor(state.held.sid) ?? state.held;
    if (state.clear && state.held === undefined) line = cookieLine(sessionCookie, "", 0);
    else if (state.held !== undefined && state.held.envelope !== state.presented) {
      line = cookieLine(sessionCookie, state.held.envelope, SESSION_TTL_SECONDS);
    }
    const dueIn =
      state.status === "live" && state.accessExpiresAtMs !== undefined
        ? String(Math.max(0, Math.floor((state.accessExpiresAtMs - REFRESH_MARGIN_MS - now()) / 1000)))
        : undefined;
    const lines = [line, state.markLine, state.handoffLine, state.endedLine].filter((value) => value !== undefined);
    if (lines.length === 0 && dueIn === undefined && !c.res.headers.has("set-cookie")) return;
    const response = new Response(c.res.body, c.res);
    for (const value of lines) response.headers.append("set-cookie", value);
    if (dueIn !== undefined) response.headers.set(SESSION_DUE_HEADER, dueIn);
    response.headers.set("cache-control", privateCacheControl(response.headers.get("cache-control")));
    replaceResponse(c, response);
  }

  /** Whether a normalized path is read by a browser as `//host`: a Location carrying it leaves the origin. */
  function networkPath(pathname: string): boolean {
    return pathname.startsWith("//") || pathname.startsWith("/\\");
  }

  /** Whether a lower-cased path is one of the kit's own `/auth` routes. */
  function kitRoute(pathname: string): boolean {
    return pathname === "/auth" || pathname.startsWith("/auth/");
  }

  /** The return path a sign-in lands on: a same-origin path and query, else `/`. */
  function returnPath(value: string | undefined): string {
    if (value === undefined || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
    if (/[\u0000-\u001f\u007f]/.test(value)) return "/";
    let url: URL;
    try {
      url = new URL(value, origin);
    } catch {
      return "/";
    }
    if (url.origin !== origin || networkPath(url.pathname)) return "/";
    // Judged decoded too, as written and normalized again, so `/%61uth/callback` and `/auth/%2E%2E%2Fx` are the
    // kit's own routes and `/%2F/evil.test` or `/.%2F/evil.test` a network path; a path that does not decode lands
    // on `/`.
    let decoded: string;
    let reparsed: URL;
    try {
      decoded = decodeURIComponent(url.pathname);
      reparsed = new URL(decoded, origin);
    } catch {
      return "/";
    }
    if (networkPath(decoded) || reparsed.origin !== origin || networkPath(reparsed.pathname)) return "/";
    if (kitRoute(decoded.toLowerCase()) || kitRoute(reparsed.pathname.toLowerCase())) return "/";
    return `${url.pathname}${url.search}`;
  }

  /** Revokes the family at the kernel and clears the browser's copy: a failed revocation is logged by the outbound call, and the copy is cleared either way. */
  async function endSession(c: Context, state: RequestState): Promise<void> {
    const token = state.held?.refreshToken ?? state.presentedRefreshToken;
    const root = state.held?.root ?? state.presentedRoot;
    // Before the call to the kernel, so a renewal this copy is finishing meanwhile sees it.
    if (renewal !== undefined && state.held !== undefined) forget(state.held);
    if (token !== undefined) await kernel.revoke(token);
    if (state.held !== undefined) forget(state.held);
    // The renewed session a handoff carries ends with the one it renewed, adopted or not.
    const handoff = state.handoff !== undefined && (root === undefined || root === state.handoff.root) ? state.handoff : undefined;
    if (handoff !== undefined && handoff.sid !== state.held?.sid) {
      await kernel.revoke(handoff.rt);
      noteEnded(handoff.sid);
    }
    const signedOut = root ?? handoff?.root;
    if (renewal !== undefined && signedOut !== undefined) state.endedLine = endedLine(c, [signedOut]);
    delete state.held;
    state.status = "ended";
    state.clear = state.presented !== undefined;
    // Presented or not: a renewal's answer may reach the browser before this one.
    if (renewal !== undefined) state.handoffLine = noHandoff;
  }

  /** The cookie of the sign-in `state` names: one each, so two tabs signing in at once both complete. */
  function flowCookieFor(state: string): string {
    return `${flowCookie}.${state.slice(0, FLOW_ID_CHARS)}`;
  }

  /** The sign-ins this browser has in flight, in the order sent; the bare name is one, so a sign-in begun by a release that sets it completes. */
  function heldFlows(c: Context): [name: string, value: string][] {
    return [...presentedCookies(c)].filter(
      ([name]) => name === flowCookie || (name.startsWith(`${flowCookie}.`) && FLOW_ID.test(name.slice(flowCookie.length + 1))),
    );
  }

  /** Sets a sign-in's cookie, clearing the oldest others past `MAX_FLOWS` or `MAX_FLOW_BYTES`. */
  function setFlow(c: Context, response: Response, state: string, sealed: string): void {
    const name = flowCookieFor(state);
    // An expired or altered one opens to nothing and counts as the oldest; a browser sends the older first, which settles a tie.
    const newestFirst = heldFlows(c)
      .map(([held, value]) => ({ held, bytes: cookieBytes(held, value), at: Number(openEnvelope(o.key, "flow", value, now(), [], ["at"])?.at ?? 0) }))
      .sort((a, b) => a.at - b.at)
      .reverse();
    let count = 1;
    let bytes = cookieBytes(name, sealed);
    for (const flow of newestFirst) {
      count += 1;
      bytes += flow.bytes;
      if (count > MAX_FLOWS || bytes > MAX_FLOW_BYTES) response.headers.append("set-cookie", cookieLine(flow.held, "", 0));
    }
    response.headers.append("set-cookie", cookieLine(name, sealed, FLOW_TTL_SECONDS));
  }

  /** A sign-out's answer: no sign-in this browser left in flight completes after it. */
  function clearFlows(c: Context, response: Response): Response {
    for (const [name] of heldFlows(c)) response.headers.append("set-cookie", cookieLine(name, "", 0));
    return response;
  }

  /** A callback with no usable flow: a live session goes home, a signed-out browser is offered sign-in. */
  function stale(state: RequestState): Response {
    return state.status === "live" || state.status === "unavailable" ? redirect("/", 302) : html(staleSignInPage("/auth/login"), 200);
  }

  return {
    middleware() {
      return async (c, next) => {
        const presented = readCookie(c, sessionCookie);
        const state: RequestState = {
          presented,
          correlationId: acceptCorrelationId(c.req.header(CORRELATION_HEADER)) ?? `cor_${randomUUID().replaceAll("-", "")}`,
          status: "none",
          clear: false,
        };
        states.set(c.req.raw, state);
        assignCorrelationId(c.req.raw, state.correlationId);
        const handed = renewal === undefined ? undefined : adopt(c, state);
        if ((presented !== undefined || handed !== undefined) && !SAFE_METHODS.has(c.req.method) && crossOrigin(c, origin)) {
          return refuseCrossOrigin(c, state);
        }
        if (handed !== undefined) await serve(state, handed);
        else if (presented !== undefined && !(renewal !== undefined && (await refuseSignedOut(c, state, presented)))) await resolve(state, presented);
        // eslint-disable-next-line actionspace/no-foreign-framework-idiom -- Hono's middleware continuation: the kit commits the session cookie after any route answers (IDN-09 9b)
        await next();
        const error = c.error;
        if (state.renewalDue === true) {
          replaceResponse(c, redirect(`${loginHref(returnPath(pathAndQuery(c)))}&renew=1`, 302));
        } else if (error !== undefined && thrown.has(error) && isDocument(c)) {
          replaceResponse(
            c,
            error instanceof WebSessionUnavailable
              ? html(unavailablePage(returnPath(pathAndQuery(c))), 503, { "retry-after": String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS) })
              : error instanceof WebSessionNoAccess
                ? html(noAccessPage(), 403)
                : redirect(loginHref(returnPath(pathAndQuery(c))), 302),
          );
        }
        commit(c, state);
      };
    },

    async authenticate(c, verify) {
      const state = stateOf(c);
      if (state.status === "unavailable") {
        const unavailable = new WebSessionUnavailable();
        thrown.add(unavailable);
        throw unavailable;
      }
      if (state.status !== "live" || state.accessToken === undefined) {
        const missing =
          state.status === "ended"
            ? InvalidToken.signIn("session_refresh_failed", "refresh_ended", "Sign in to continue.")
            : state.refusalDetail === undefined
              ? new InvalidToken("Sign in to continue.", "credentials_missing")
              : InvalidToken.signIn("session_invalid", state.refusalDetail, "Sign in to continue.");
        thrown.add(missing);
        throw missing;
      }
      let ctx: AuthzContext;
      try {
        ctx = await verify(state.accessToken);
      } catch (error) {
        if (error instanceof InvalidToken) thrown.add(error);
        throw error;
      }
      if (renewal !== undefined && state.degraded !== true && isPageLoad(c) && !kitRoute(new URL(c.req.url).pathname.toLowerCase())) {
        const subject = subjectDigest(ctx.principal.sub);
        const mark = openMark(o.key, readCookie(c, markCookie), now());
        const outcome = renewalDue({ mark, subject, declared: o.kernel.scopes, held: ctx.scopes, grantable: state.held?.grantable, nowMs: now(), retryAfterMs });
        if (outcome !== undefined) {
          state.markLine = markLine(c, subject, outcome);
          state.renewalDue = true;
          throw new Forbidden("missing_scope", "Your access is being checked again.");
        }
        if (mark?.aging === true) state.markLine = cookieLine(markCookie, sealMark(o.key, mark, now()), MARK_TTL_SECONDS);
      }
      if (isDocument(c) && o.kernel.scopes.length > 0 && !ctx.scopes.some((scope) => o.kernel.scopes.includes(scope))) {
        o.logger.internal("page_access_denied", { reason: "missing_scope", correlation_id: state.correlationId });
        const denied = new WebSessionNoAccess();
        thrown.add(denied);
        throw denied;
      }
      return ctx;
    },

    mount(app) {
      app.get("/auth/login", async (c) => {
        const session = stateOf(c);
        const returnTo = returnPath(c.req.query("return_to"));
        // A renewal seals whose session it is for; one that cannot be named is not started.
        let renews: Record<string, string> = {};
        if (renewal !== undefined && c.req.query("renew") === "1" && session.held !== undefined) {
          if (session.status !== "live" || session.accessToken === undefined) return redirect(returnTo, 302);
          try {
            const ctx = await renewal.verify(session.accessToken);
            renews = { sid: session.held.sid, root: session.held.root, sub: subjectDigest(ctx.principal.sub), had: declaredDigests(o.kernel.scopes, ctx.scopes) };
          // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- logged as auth_failed through refused()
          } catch {
            refused(session, "session_invalid", "session_unknown");
            return redirect(returnTo, 302);
          }
        }
        const state = randomBytes(32).toString("base64url");
        const verifier = randomBytes(32).toString("base64url");
        const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
        const flow = sealEnvelope(o.key, "flow", { state, verifier, return_to: returnTo, at: String(now()), ...renews }, now(), FLOW_TTL_SECONDS);
        const location = kernel.authorizeUrl({
          response_type: "code",
          redirect_uri: o.redirectUri,
          ...(o.kernel.scopes.length === 0 ? {} : { scope: o.kernel.scopes.join(" ") }),
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
        });
        const response = redirect(location, 302);
        setFlow(c, response, state, flow);
        return response;
      });

      app.get("/auth/callback", async (c) => {
        const state = stateOf(c);
        const presentedState = c.req.query("state");
        // Only the cookie `state` names is read and spent, else the bare name.
        const flows = new Map(heldFlows(c));
        const named = flowCookieFor(presentedState ?? "");
        const flowName = flows.has(named) ? named : flowCookie;
        const flowValue = flows.get(flowName);
        const flow = openEnvelope(o.key, "flow", flowValue, now(), ["state", "verifier", "return_to"] as const, ["sid", "root", "sub", "had"] as const);
        const clearFlow = (response: Response): Response => {
          response.headers.append("set-cookie", cookieLine(flowName, "", 0));
          return response;
        };
        // A callback with none of `code`, `state` or `error` presents no credential, as a link scanner sends (`OBS-11`).
        if (!c.req.query("code") && !c.req.query("state") && c.req.query("error") === undefined) {
          o.logger.internal("auth_failed", { reason: "credentials_missing", surface: "web_session", correlation_id: state.correlationId });
          return flow === undefined && flowValue !== undefined ? clearFlow(stale(state)) : stale(state);
        }
        if (flow === undefined) {
          // With other sign-ins in flight, a state naming none of them is a mismatch, not a lost cookie.
          refused(state, "callback_invalid", flowValue === undefined && flows.size > 0 ? "state_mismatch" : "login_envelope_invalid");
          return flowValue === undefined ? stale(state) : clearFlow(stale(state));
        }
        const renewing = renewal !== undefined && flow.sid !== undefined && flow.root !== undefined && flow.sub !== undefined ? { sid: flow.sid, root: flow.root, sub: flow.sub } : undefined;
        /** A session signed out at this copy while this request waited on the kernel is not served or set by its answer. */
        const settle = (): void => {
          if (renewing === undefined || state.held === undefined || !ended.has(state.held.sid)) return;
          const next = successor(state.held.sid);
          if (next !== undefined) {
            state.held = next;
            return;
          }
          delete state.held;
          state.status = "ended";
          state.clear = true;
        };
        /** A renewal that changed nothing: its outcome is marked and the session that stands goes back to the page asked for. */
        const unchanged = (subject: string, outcome: RenewalOutcome): Response | undefined => {
          settle();
          state.markLine = markLine(c, subject, outcome);
          return state.status === "live" || state.status === "unavailable" ? clearFlow(redirect(returnPath(flow.return_to), 302)) : undefined;
        };
        const providerError = c.req.query("error");
        if (providerError !== undefined) {
          refused(state, "callback_invalid", "provider_error", oauthErrorCode(providerError));
          if (!sameSecret(presentedState ?? "", flow.state)) return stale(state);
          if (renewing !== undefined) {
            const back = unchanged(renewing.sub, providerError === "access_denied" ? "d" : "r");
            if (back !== undefined) return back;
          }
          return clearFlow(stale(state));
        }
        const code = c.req.query("code");
        if (code === undefined || code === "" || presentedState === undefined || presentedState === "") {
          refused(state, "callback_invalid", "missing_params");
          return stale(state);
        }
        // Before the code is spent: a forged callback makes no kernel call.
        if (!sameSecret(presentedState, flow.state)) {
          refused(state, "callback_invalid", "state_mismatch");
          return stale(state);
        }
        // A renewal only ever renews the session it left from: with that one gone, signed out included (the middleware
        // refused its cookie), its code is not spent and expires unused.
        if (flow.sid !== undefined) {
          const stands =
            renewing !== undefined &&
            (state.status === "live" || state.status === "unavailable") &&
            state.held?.sid === renewing.sid &&
            state.held.root === renewing.root;
          if (!stands) {
            refused(state, "callback_invalid", "state_mismatch");
            const back = renewing === undefined ? undefined : unchanged(renewing.sub, "r");
            if (back !== undefined) return back;
            return clearFlow(state.status === "live" || state.status === "unavailable" ? redirect(returnPath(flow.return_to), 302) : stale(state));
          }
        }
        const outcome = await kernel.token({
          grant_type: "authorization_code",
          code,
          redirect_uri: o.redirectUri,
          code_verifier: flow.verifier,
        });
        if (outcome.kind === "ended") {
          refused(state, "code_exchange_failed", "non_ok", outcome.oauthError);
          if (renewing !== undefined) {
            const back = unchanged(renewing.sub, "r");
            if (back !== undefined) return back;
          }
          return clearFlow(stale(state));
        }
        if (outcome.kind === "unavailable") {
          refused(state, "code_exchange_failed", outcome.cause, outcome.oauthError);
          if (renewing !== undefined) {
            const back = unchanged(renewing.sub, "r");
            if (back !== undefined) return back;
          }
          return clearFlow(html(unavailablePage(loginHref(returnPath(flow.return_to))), 503, {
            "retry-after": String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS),
          }));
        }
        const { tokens } = outcome;
        let subject: string | undefined;
        let gained = false;
        if (renewal !== undefined) {
          try {
            const ctx = await renewal.verify(tokens.accessToken);
            subject = subjectDigest(ctx.principal.sub);
            gained = gainsScope(o.kernel.scopes, flow.had ?? "", ctx.scopes);
          } catch {
            refused(state, "code_exchange_failed", "unparseable");
          }
        }
        // A renewal never switches who a page belongs to, and replaces a session only to add to it: else that session stands.
        if (renewing !== undefined) {
          const answersFor = subject === renewing.sub && state.held?.sid === renewing.sid && !ended.has(renewing.sid);
          if (!answersFor || !gained) {
            if (subject !== undefined && !answersFor) refused(state, "callback_invalid", "state_mismatch");
            await kernel.revoke(tokens.refreshToken, "renewed");
            return unchanged(renewing.sub, "r") ?? clearFlow(stale(state));
          }
        }
        const old = renewing === undefined ? undefined : state.held;
        const issued = { value: tokens.accessToken, expiresAtMs: now() + tokens.expiresInSeconds * 1000 };
        const held = hold(randomBytes(18).toString("base64url"), tokens.refreshToken, tokens.tokenId, "", issued, true, old?.root, grantableOf(tokens));
        held.envelope = sealSession(held);
        if (old !== undefined) {
          // With no wait since the session was last found standing: a sign-out from here on ends the renewed one.
          for (const [sid, entry] of replaced) if (now() - entry.at >= RETIRED_GRACE_MS) replaced.delete(sid);
          replaced.set(old.sid, { by: held, at: now() });
          forget(old);
        }
        if (renewal !== undefined) state.markLine = subject === undefined ? cookieLine(markCookie, "", 0) : markLine(c, subject, "r");
        state.accessToken = await held.access();
        state.accessExpiresAtMs = issued.expiresAtMs;
        state.held = held;
        state.status = "live";
        state.clear = false;
        // A sign-in is nobody's handoff: an earlier one may be another person's.
        if (renewal !== undefined) state.handoffLine = old === undefined ? noHandoff : handoffLine(old.sid, held, issued);
        if (old !== undefined) {
          await kernel.revoke(old.refreshToken, "renewed");
          settle();
          if (state.held === undefined) {
            state.handoffLine = noHandoff;
            return clearFlow(stale(state));
          }
        }
        return clearFlow(redirect(returnPath(flow.return_to), 302));
      });

      app.post("/auth/logout", async (c) => {
        const state = stateOf(c);
        if (crossOrigin(c, origin)) return refuseCrossOrigin(c, state);
        await endSession(c, state);
        // Not a 303 to the kernel: a browser holds a form submission's redirect to `form-action 'self'`, so it continues by the page.
        return clearFlows(c, html(signedOutPage(kernelSignOut), 200));
      });

      // The kernel's single sign-out hop: it ends the session only on an arrival from our own site, as the kernel follows its own hop, and returns only to the kernel's fixed sign-out.
      app.get(SIGN_OUT_HOP_PATH, async (c) => {
        const state = stateOf(c);
        const site = c.req.header("sec-fetch-site");
        if (site !== "same-origin" && site !== "same-site") return refuseCrossOrigin(c, state);
        await endSession(c, state);
        return clearFlows(c, redirect(kernelSignOut, 303));
      });
    },
  };
}
