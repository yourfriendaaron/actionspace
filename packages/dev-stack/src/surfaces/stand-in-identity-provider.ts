// SECURITY: an identity provider that checks no credential; its start refusal, loopback bind and exact-match registration are what confine it to local, `contracts/security.md` "Security-sensitive paths".
/**
 * The local stand-in identity provider (`contracts/guides/environments.md`
 * "The local real stack"): an OpenID Connect provider on `node:http` that signs a seeded identity
 * in through the standard endpoints the kernel's relying-party integration
 * consumes (`contracts/guides/kernel-runsheet.md` Stage 2, item 4): discovery,
 * authorization code with PKCE `S256`, token and JWKS.
 *
 * SECURITY:
 * - It starts only for a manifest whose `environment` is `local` and whose
 *   `identity_provider` is `local_stand_in` (`assertStandInAllowed`).
 * - It binds `127.0.0.1` and answers only requests addressed to that
 *   authority. Its issuer is the bound address, never a request header.
 * - It holds no password and no secret (`IDN-10`): the person picks a seeded
 *   identity. A `client_secret` a confidential client sends is not read.
 * - The chooser page issues a single-use, short-lived login challenge, which
 *   the one submission it accepts must spend: a cross-site form composed
 *   elsewhere cannot sign a seeded identity in.
 * - Its signing key is generated at start, is not extractable and is never
 *   written anywhere.
 * - The one registration is closed and exact-match (`JWT-16`): the manifest's
 *   `identity_provider.relying_party`, one client id and one redirect URI,
 *   compared string for string.
 * - Events carry identifiers only: never a code, token, header or body
 *   (`SEC-05`).
 *
 * Step-up (as-fsy.6): the stand-in holds no session, so every authorization
 * request is a fresh login at the chooser, whatever `max_age` or `prompt`
 * asks. `auth_time` is the moment the identity was chosen, and `acr` the
 * first requested `acr_values` entry the stand-in supports, else
 * `STAND_IN_ACR.single_factor`; `omitAcr` stands in for a provider that
 * returns none.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from "jose";
import type { JWK } from "jose";
import { securityHeaders } from "@yourfriendaaron/capability";
import type { EnvironmentManifest, EnvironmentManifestRelyingParty } from "@yourfriendaaron/capability";
import {
  DEFAULT_STAND_IN_EMAIL_DOMAIN,
  StandInRefused,
  assertStandInAllowed,
  standInIdentities,
} from "../identity-provider/config.js";
import type { StandInIdentity } from "../identity-provider/config.js";
import { chooserPage, refusalPage } from "../identity-provider/pages.js";

/** The one signing algorithm: what Microsoft and Google sign ID tokens with, so a relying party's pin holds locally. */
export const STAND_IN_SIGNING_ALGORITHM = "RS256";

export const STAND_IN_LOOPBACK_HOST = "127.0.0.1";

export const STAND_IN_PATHS = {
  discovery: "/.well-known/openid-configuration",
  authorization: "/authorize",
  token: "/token",
  jwks: "/jwks",
} as const;

/** Seconds. A code is exchanged by the kernel's callback at once; the ID token is read once and discarded; the chooser's login challenge is spent by the one submission the page it was issued on makes. */
export const STAND_IN_LIFETIME_SECONDS = { authorization_code: 60, id_token: 300, login_challenge: 300 } as const;

/**
 * The authentication context classes the stand-in reports. Placeholders: the
 * stand-in checks no factor, so these only name what a real provider would
 * have checked.
 */
export const STAND_IN_ACR = {
  single_factor: "urn:actionspace:stand-in:acr:single-factor",
  phishing_resistant: "urn:actionspace:stand-in:acr:phishing-resistant",
} as const;

/** Claims the stand-in owns; `additionalClaims` cannot set them. */
export const STAND_IN_PROTOCOL_CLAIMS = [
  "iss",
  "sub",
  "aud",
  "azp",
  "exp",
  "iat",
  "nbf",
  "jti",
  "nonce",
  "auth_time",
  "acr",
  "amr",
  "at_hash",
  "c_hash",
] as const;

export const STAND_IN_AUTHORIZE_REFUSALS = [
  "malformed_request",
  "unknown_client",
  "redirect_uri_mismatch",
  "unsupported_response_type",
  "unsupported_response_mode",
  "openid_scope_missing",
  "pkce_challenge_missing",
  "pkce_method_not_s256",
  "max_age_invalid",
  "login_challenge_invalid",
  "unknown_identity",
] as const;
export type StandInAuthorizeRefusal = (typeof STAND_IN_AUTHORIZE_REFUSALS)[number];

export const STAND_IN_TOKEN_REFUSALS = [
  "malformed_request",
  "unsupported_grant_type",
  "unknown_client",
  "code_missing",
  "code_unknown_or_used",
  "code_expired",
  "redirect_uri_mismatch",
  "pkce_verifier_missing",
  "pkce_verifier_mismatch",
] as const;
export type StandInTokenRefusal = (typeof STAND_IN_TOKEN_REFUSALS)[number];

/**
 * What the stand-in reports. Identifiers and closed reason names only: a
 * `client_id` appears only once it has matched the registration, a failed
 * request reports its error's class name and system code, and no event
 * carries a code, a token, a header or a body.
 */
export type StandInEvent =
  | { event: "stand_in.listening"; issuer: string }
  | { event: "stand_in.authorize_refused"; reason: StandInAuthorizeRefusal }
  | { event: "stand_in.code_issued"; client_id: string; identity: string }
  | { event: "stand_in.token_refused"; reason: StandInTokenRefusal }
  | { event: "stand_in.token_issued"; client_id: string; identity: string; token_id: string }
  | { event: "stand_in.request_failed"; error_name: string; error_code?: string };

export interface StandInIdentityProviderOptions {
  /**
   * The manifest `loadEnvironmentManifest` returned. Its
   * `identity_provider.relying_party` is the stand-in's one registration.
   */
  manifest: Readonly<EnvironmentManifest>;
  /** The loopback port: a fixed, machine-local value (`WF-22`). `0` takes a free one, for a test. */
  port: number;
  /** The domain of every seeded address. Defaults to `DEFAULT_STAND_IN_EMAIL_DOMAIN`. */
  emailDomain?: string | undefined;
  /**
   * Provider-specific claims an adopter's relying-party code reads beyond
   * generic OpenID Connect (a recorded deviation, kernel runsheet Stage 2,
   * item 4), as `oid` and `tid` for a Microsoft tenant or `hd` for a Google
   * one. Called once per seeded identity at start. It may replace `name`,
   * `preferred_username`, `email` and `email_verified`, never a protocol
   * claim (`STAND_IN_PROTOCOL_CLAIMS`).
   */
  additionalClaims?: ((identity: StandInIdentity) => Readonly<Record<string, unknown>>) | undefined;
  /** Receives each event. A throw from it fails the request that raised the event, or the start (`ERR-11`). */
  onEvent?: ((event: StandInEvent) => void) | undefined;
  /** Issue ID tokens with no `acr`, as a provider that reports no authentication context does. */
  omitAcr?: boolean | undefined;
}

export interface StandInIdentityProvider {
  /** `http://127.0.0.1:<port>`: the `iss` of every ID token and the base of every endpoint. */
  readonly issuer: string;
  readonly port: number;
  readonly endpoints: {
    readonly discovery: string;
    readonly authorization: string;
    readonly token: string;
    readonly jwks: string;
  };
  /** The manifest's `identity_provider.relying_party`. */
  readonly relyingParty: Readonly<EnvironmentManifestRelyingParty>;
  readonly identities: readonly StandInIdentity[];
  /** Stops listening, drops every open connection and outstanding code. */
  close(): Promise<void>;
}

const BODY_LIMIT_BYTES = 16 * 1024;
const OUTSTANDING_CODE_LIMIT = 256;
const OUTSTANDING_LOGIN_CHALLENGE_LIMIT = 256;
const FORM = "application/x-www-form-urlencoded";

/** The chooser's single-use, short-lived cross-site request check, as one hidden field's name. */
const LOGIN_CHALLENGE_FIELD = "login_challenge";

/** RFC 7636 §4.2: an `S256` challenge is 43 base64url characters. */
const CHALLENGE_SHAPE = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636 §4.1. */
const VERIFIER_SHAPE = /^[A-Za-z0-9._~-]{43,128}$/;

/** The request fields the chooser carries through to its submission. */
const AUTHORIZE_FIELDS = [
  "client_id",
  "redirect_uri",
  "response_type",
  "response_mode",
  "scope",
  "state",
  "nonce",
  "code_challenge",
  "code_challenge_method",
  "max_age",
  "acr_values",
  "prompt",
] as const;

interface AuthorizeRequest {
  scope: string[];
  state: string | undefined;
  nonce: string | undefined;
  codeChallenge: string;
  /** `acr_values`, space-separated, in preference order. */
  acrValues: string[];
  /** The fields as received, for the chooser's hidden inputs. */
  fields: Record<string, string>;
}

type AuthorizeOutcome =
  | { kind: "request"; request: AuthorizeRequest }
  /** Not sent back: the client or the redirect URI is not the registered one. */
  | { kind: "page"; reason: StandInAuthorizeRefusal; detail: string }
  /** Sent back to the registered redirect URI as an OAuth error. */
  | { kind: "redirect"; reason: StandInAuthorizeRefusal; error: string; state: string | undefined };

interface IssuedCode {
  identity: StandInIdentity;
  scope: string[];
  nonce: string | undefined;
  codeChallenge: string;
  /** Seconds since the epoch: when the identity was chosen. */
  authTime: number;
  acr: string | undefined;
  expiresAt: number;
}

interface TokenRefusal {
  status: 400 | 401;
  error: "invalid_request" | "invalid_client" | "invalid_grant" | "unsupported_grant_type";
  reason: StandInTokenRefusal;
}

const AUTHORIZE_PAGE_DETAIL = {
  malformed_request: "The authorization request is malformed.",
  unknown_client: "The client is not the one registered with the stand-in.",
  redirect_uri_mismatch: "The redirect URI is not the one registered with the stand-in.",
  login_challenge_invalid: "The sign-in page is stale: open it again and resubmit.",
  unknown_identity: "That is not a seeded identity.",
} as const;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** One value per parameter (RFC 6749 §3.1); `null` when any is repeated. */
function singleValued(params: URLSearchParams): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const [name, value] of params) {
    if (out.has(name)) return null;
    out.set(name, value);
  }
  return out;
}

function send(
  response: ServerResponse,
  status: number,
  headers: Readonly<Record<string, string>>,
  body: string,
): void {
  response.writeHead(status, { ...headers, "cache-control": "no-store" });
  response.end(body);
}

function sendJson(response: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  send(
    response,
    status,
    { ...securityHeaders("json"), "content-type": "application/json; charset=utf-8", ...extra },
    JSON.stringify(body),
  );
}

function sendStatus(response: ServerResponse, status: number, extra: Record<string, string> = {}): void {
  sendJson(response, status, { error: status === 404 ? "not_found" : "invalid_request" }, extra);
}

/** The body as form parameters, or `null`: not a form, over the limit, or a repeated parameter. */
async function readForm(request: IncomingMessage): Promise<Map<string, string> | null> {
  const contentType = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (contentType !== FORM) {
    request.resume();
    return null;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT_BYTES) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return singleValued(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
}

/** `additionalClaims` for one identity, as plain JSON without the protocol claims. */
function additionalClaimsFor(
  identity: StandInIdentity,
  additionalClaims: StandInIdentityProviderOptions["additionalClaims"],
): Record<string, unknown> {
  if (additionalClaims === undefined) return {};
  const claims: Record<string, unknown> = { ...additionalClaims(identity) };
  for (const claim of STAND_IN_PROTOCOL_CLAIMS) delete claims[claim];
  return JSON.parse(JSON.stringify(claims)) as Record<string, unknown>;
}

/**
 * Starts the stand-in on `127.0.0.1:<port>` and resolves once it listens.
 * Throws `StandInRefused` before anything is bound unless the manifest is
 * local with the `local_stand_in` identity provider.
 */
export async function startStandInIdentityProvider(
  options: StandInIdentityProviderOptions,
): Promise<StandInIdentityProvider> {
  const { manifest } = options;
  const registered = assertStandInAllowed(manifest);
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65_535) {
    throw new StandInRefused("port_invalid", "port is not an integer from 0 to 65535");
  }
  const relyingParty: Readonly<EnvironmentManifestRelyingParty> = Object.freeze({
    client_id: registered.client_id,
    redirect_uri: registered.redirect_uri,
  });
  const identities = standInIdentities(manifest, options.emailDomain ?? DEFAULT_STAND_IN_EMAIL_DOMAIN).map(
    (identity) => Object.freeze(identity),
  );
  const identityById = new Map(identities.map((identity) => [identity.id, identity]));
  const extraClaims = new Map(
    identities.map((identity) => [identity.id, additionalClaimsFor(identity, options.additionalClaims)]),
  );

  const { publicKey, privateKey } = await generateKeyPair(STAND_IN_SIGNING_ALGORITHM, {
    modulusLength: 2048,
    extractable: false,
  });
  const publicJwk = await exportJWK(publicKey);
  const keyId = await calculateJwkThumbprint(publicJwk);
  const jwks: { keys: JWK[] } = {
    keys: [{ ...publicJwk, kid: keyId, alg: STAND_IN_SIGNING_ALGORITHM, use: "sig" }],
  };

  /** Keyed by the code's SHA-256, so the code itself is held nowhere. */
  const codes = new Map<string, IssuedCode>();
  /** Keyed by the challenge's SHA-256, the same way: only its hash is held. */
  const loginChallenges = new Map<string, number>();

  const emit = (event: StandInEvent): void => {
    options.onEvent?.(event);
  };

  /** The error's class name and system code: identifiers, where its message may hold request content. */
  const identify = (error: unknown): { error_name: string; error_code?: string } => {
    const name = error instanceof Error ? error.name : typeof error;
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)
      ? { error_name: name, error_code: code }
      : { error_name: name };
  };

  // Assigned once the server listens; no request is handled before then.
  let issuer = "";
  let authority = "";

  const chooserHeaders = (): Record<string, string> => ({
    ...securityHeaders("consent"),
    // The submission answers with a redirect to the relying party, which a
    // browser also holds to `form-action`.
    "content-security-policy": `default-src 'none'; form-action 'self' ${new URL(relyingParty.redirect_uri).origin}; base-uri 'none'; frame-ancestors 'none'`,
    "content-type": "text/html; charset=utf-8",
  });

  function validateAuthorize(params: Map<string, string> | null): AuthorizeOutcome {
    if (params === null) {
      return { kind: "page", reason: "malformed_request", detail: AUTHORIZE_PAGE_DETAIL.malformed_request };
    }
    if (params.get("client_id") !== relyingParty.client_id) {
      return { kind: "page", reason: "unknown_client", detail: AUTHORIZE_PAGE_DETAIL.unknown_client };
    }
    if (params.get("redirect_uri") !== relyingParty.redirect_uri) {
      return {
        kind: "page",
        reason: "redirect_uri_mismatch",
        detail: AUTHORIZE_PAGE_DETAIL.redirect_uri_mismatch,
      };
    }
    const state = params.get("state");
    const back = (reason: StandInAuthorizeRefusal, error: string): AuthorizeOutcome => ({
      kind: "redirect",
      reason,
      error,
      state,
    });
    if (params.get("response_type") !== "code") {
      return back("unsupported_response_type", "unsupported_response_type");
    }
    const responseMode = params.get("response_mode");
    if (responseMode !== undefined && responseMode !== "query") {
      return back("unsupported_response_mode", "invalid_request");
    }
    const scope = (params.get("scope") ?? "").split(" ").filter((part) => part !== "");
    if (!scope.includes("openid")) return back("openid_scope_missing", "invalid_scope");
    const codeChallenge = params.get("code_challenge");
    if (codeChallenge === undefined || !CHALLENGE_SHAPE.test(codeChallenge)) {
      return back("pkce_challenge_missing", "invalid_request");
    }
    if (params.get("code_challenge_method") !== "S256") {
      return back("pkce_method_not_s256", "invalid_request");
    }
    const maxAge = params.get("max_age");
    if (maxAge !== undefined && !/^[0-9]{1,9}$/.test(maxAge)) return back("max_age_invalid", "invalid_request");
    const acrValues = (params.get("acr_values") ?? "").split(" ").filter((part) => part !== "");
    const fields: Record<string, string> = {};
    for (const name of AUTHORIZE_FIELDS) {
      const value = params.get(name);
      if (value !== undefined) fields[name] = value;
    }
    return {
      kind: "request",
      request: { scope, state, nonce: params.get("nonce"), codeChallenge, acrValues, fields },
    };
  }

  function redirectBack(response: ServerResponse, query: Record<string, string | undefined>): void {
    const target = new URL(relyingParty.redirect_uri);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) target.searchParams.set(name, value);
    }
    send(response, 303, { ...securityHeaders("json"), location: target.toString() }, "");
  }

  /** The validated request, or `null` once the refusal has been answered. */
  function admitAuthorize(response: ServerResponse, params: Map<string, string> | null): AuthorizeRequest | null {
    const outcome = validateAuthorize(params);
    if (outcome.kind === "request") return outcome.request;
    emit({ event: "stand_in.authorize_refused", reason: outcome.reason });
    if (outcome.kind === "page") {
      send(response, 400, chooserHeaders(), refusalPage(outcome.detail));
    } else {
      redirectBack(response, { error: outcome.error, state: outcome.state });
    }
    return null;
  }

  function issueCode(entry: IssuedCode): string {
    const now = Date.now();
    for (const [key, held] of codes) {
      if (held.expiresAt <= now) codes.delete(key);
    }
    // Insertion order is issue order, so the first key is the oldest code.
    while (codes.size >= OUTSTANDING_CODE_LIMIT) {
      const oldest = codes.keys().next();
      if (oldest.done === true) break;
      codes.delete(oldest.value);
    }
    const code = randomBytes(32).toString("base64url");
    codes.set(sha256(code).toString("base64url"), entry);
    return code;
  }

  /**
   * The chooser page's login challenge: one submission of the page it was
   * issued on, and nothing else. A cross-site form the attacker composed
   * carries no challenge from this page, and one read out of it is spent by
   * its own submission, so a login CSRF on the developer's machine needs a
   * challenge that was never shown. Bounded like the codes, so a crawl of
   * GETs cannot grow the store.
   */
  function issueLoginChallenge(): string {
    const now = Date.now();
    for (const [key, expiresAt] of loginChallenges) {
      if (expiresAt <= now) loginChallenges.delete(key);
    }
    while (loginChallenges.size >= OUTSTANDING_LOGIN_CHALLENGE_LIMIT) {
      const oldest = loginChallenges.keys().next();
      if (oldest.done === true) break;
      loginChallenges.delete(oldest.value);
    }
    const challenge = randomBytes(32).toString("base64url");
    loginChallenges.set(
      sha256(challenge).toString("base64url"),
      now + STAND_IN_LIFETIME_SECONDS.login_challenge * 1000,
    );
    return challenge;
  }

  /** Single use: a challenge is spent by being presented, whatever follows. */
  function spendLoginChallenge(presented: string | undefined): boolean {
    if (presented === undefined || presented === "") return false;
    const key = sha256(presented).toString("base64url");
    const expiresAt = loginChallenges.get(key);
    loginChallenges.delete(key);
    return expiresAt !== undefined && expiresAt > Date.now();
  }

  async function handleAuthorizeSubmission(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const params = await readForm(request);
    const admitted = admitAuthorize(response, params);
    if (admitted === null) return;
    if (!spendLoginChallenge(params?.get(LOGIN_CHALLENGE_FIELD))) {
      emit({ event: "stand_in.authorize_refused", reason: "login_challenge_invalid" });
      send(response, 400, chooserHeaders(), refusalPage(AUTHORIZE_PAGE_DETAIL.login_challenge_invalid));
      return;
    }
    const identity = identityById.get(params?.get("identity") ?? "");
    if (identity === undefined) {
      emit({ event: "stand_in.authorize_refused", reason: "unknown_identity" });
      send(response, 400, chooserHeaders(), refusalPage(AUTHORIZE_PAGE_DETAIL.unknown_identity));
      return;
    }
    const supported: readonly string[] = Object.values(STAND_IN_ACR);
    const code = issueCode({
      identity,
      scope: admitted.scope,
      nonce: admitted.nonce,
      codeChallenge: admitted.codeChallenge,
      // The chooser is a fresh login every time: this is its moment.
      authTime: Math.floor(Date.now() / 1000),
      acr:
        options.omitAcr === true
          ? undefined
          : (admitted.acrValues.find((value) => supported.includes(value)) ?? STAND_IN_ACR.single_factor),
      expiresAt: Date.now() + STAND_IN_LIFETIME_SECONDS.authorization_code * 1000,
    });
    emit({ event: "stand_in.code_issued", client_id: relyingParty.client_id, identity: identity.id });
    redirectBack(response, { code, state: admitted.state });
  }

  /** The client id of a token request: the form's, or the user of HTTP Basic. A password beside it is not read. */
  function tokenClientId(request: IncomingMessage, params: Map<string, string>): string | undefined {
    const fromForm = params.get("client_id");
    if (fromForm !== undefined) return fromForm;
    const authorization = request.headers.authorization;
    if (authorization === undefined || !authorization.toLowerCase().startsWith("basic ")) return undefined;
    const decoded = Buffer.from(authorization.slice(6).trim(), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    const user = separator === -1 ? decoded : decoded.slice(0, separator);
    // RFC 6749 §2.3.1: the client id is form-encoded inside Basic. A raw
    // separator is not a form-encoded value; the form parser decodes the rest
    // and never throws. The decoding also turns a literal "+" into a space,
    // which is what the encoding of a client id holding one produces — a
    // client id with a raw "+" in it must be sent percent-encoded (%2B).
    if (user.includes("&") || user.includes("=")) return undefined;
    return new URLSearchParams(`client_id=${user}`).get("client_id") ?? undefined;
  }

  function redeem(request: IncomingMessage, params: Map<string, string> | null): IssuedCode | TokenRefusal {
    const refuse = (
      status: TokenRefusal["status"],
      error: TokenRefusal["error"],
      reason: StandInTokenRefusal,
    ): TokenRefusal => ({ status, error, reason });

    if (params === null) return refuse(400, "invalid_request", "malformed_request");
    if (params.get("grant_type") !== "authorization_code") {
      return refuse(400, "unsupported_grant_type", "unsupported_grant_type");
    }
    if (tokenClientId(request, params) !== relyingParty.client_id) {
      return refuse(401, "invalid_client", "unknown_client");
    }
    const code = params.get("code");
    if (code === undefined || code === "") return refuse(400, "invalid_request", "code_missing");

    // Single use (`JWT-16`): the code is spent by being presented, whatever follows.
    const key = sha256(code).toString("base64url");
    const held = codes.get(key);
    codes.delete(key);
    if (held === undefined) return refuse(400, "invalid_grant", "code_unknown_or_used");
    if (held.expiresAt <= Date.now()) return refuse(400, "invalid_grant", "code_expired");
    if (params.get("redirect_uri") !== relyingParty.redirect_uri) {
      return refuse(400, "invalid_grant", "redirect_uri_mismatch");
    }
    const verifier = params.get("code_verifier");
    if (verifier === undefined || verifier === "") {
      return refuse(400, "invalid_request", "pkce_verifier_missing");
    }
    if (!VERIFIER_SHAPE.test(verifier)) return refuse(400, "invalid_grant", "pkce_verifier_mismatch");
    const expected = Buffer.from(held.codeChallenge, "base64url");
    const presented = sha256(verifier);
    if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
      return refuse(400, "invalid_grant", "pkce_verifier_mismatch");
    }
    return held;
  }

  async function handleToken(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const outcome = redeem(request, await readForm(request));
    if ("error" in outcome) {
      emit({ event: "stand_in.token_refused", reason: outcome.reason });
      sendJson(
        response,
        outcome.status,
        { error: outcome.error },
        outcome.status === 401 ? { "www-authenticate": 'Basic realm="stand-in"' } : {},
      );
      return;
    }
    const { identity, scope, nonce, authTime, acr } = outcome;
    const now = Math.floor(Date.now() / 1000);
    const tokenId = randomUUID();
    const claims: Record<string, unknown> = {};
    if (scope.includes("profile")) {
      claims["name"] = identity.name;
      claims["preferred_username"] = identity.email;
    }
    if (scope.includes("email")) {
      claims["email"] = identity.email;
      claims["email_verified"] = true;
    }
    for (const [name, value] of Object.entries(extraClaims.get(identity.id) ?? {})) claims[name] = value;
    claims["auth_time"] = authTime;
    if (acr !== undefined) claims["acr"] = acr;
    if (nonce !== undefined) claims["nonce"] = nonce;
    const idToken = await new SignJWT(claims)
      .setProtectedHeader({ alg: STAND_IN_SIGNING_ALGORITHM, kid: keyId, typ: "JWT" })
      .setIssuer(issuer)
      .setSubject(identity.sub)
      .setAudience(relyingParty.client_id)
      .setIssuedAt(now)
      .setExpirationTime(now + STAND_IN_LIFETIME_SECONDS.id_token)
      .setJti(tokenId)
      .sign(privateKey);
    emit({
      event: "stand_in.token_issued",
      client_id: relyingParty.client_id,
      identity: identity.id,
      token_id: tokenId,
    });
    sendJson(response, 200, {
      // Opaque and accepted nowhere: the stand-in serves no resource. Present because the token response requires it.
      access_token: randomBytes(32).toString("base64url"),
      token_type: "Bearer",
      expires_in: STAND_IN_LIFETIME_SECONDS.id_token,
      scope: scope.join(" "),
      id_token: idToken,
    });
  }

  function discoveryDocument(): Record<string, unknown> {
    return {
      issuer,
      authorization_endpoint: `${issuer}${STAND_IN_PATHS.authorization}`,
      token_endpoint: `${issuer}${STAND_IN_PATHS.token}`,
      jwks_uri: `${issuer}${STAND_IN_PATHS.jwks}`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: [STAND_IN_SIGNING_ALGORITHM],
      scopes_supported: ["openid", "profile", "email", "offline_access"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
      acr_values_supported: Object.values(STAND_IN_ACR),
      claims_supported: [
        "iss",
        "sub",
        "aud",
        "exp",
        "iat",
        "jti",
        "auth_time",
        "acr",
        "nonce",
        "name",
        "preferred_username",
        "email",
        "email_verified",
      ],
    };
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Compared, never used: a request addressed to another name (a rebound DNS name) is not answered.
    if (request.headers.host !== authority) {
      request.resume();
      sendStatus(response, 421);
      return;
    }
    const url = new URL(request.url ?? "/", issuer);
    const method = request.method ?? "";
    const readOnly = method === "GET" || method === "HEAD";
    switch (url.pathname) {
      case STAND_IN_PATHS.discovery:
        if (!readOnly) return sendStatus(response, 405, { allow: "GET, HEAD" });
        return sendJson(response, 200, discoveryDocument());
      case STAND_IN_PATHS.jwks:
        if (!readOnly) return sendStatus(response, 405, { allow: "GET, HEAD" });
        return sendJson(response, 200, jwks);
      case STAND_IN_PATHS.authorization: {
        if (method === "POST") return handleAuthorizeSubmission(request, response);
        if (!readOnly) return sendStatus(response, 405, { allow: "GET, HEAD, POST" });
        const admitted = admitAuthorize(response, singleValued(url.searchParams));
        if (admitted === null) return;
        return send(
          response,
          200,
          chooserHeaders(),
          chooserPage(identities, { ...admitted.fields, [LOGIN_CHALLENGE_FIELD]: issueLoginChallenge() }),
        );
      }
      case STAND_IN_PATHS.token:
        if (method !== "POST") return sendStatus(response, 405, { allow: "POST" });
        return handleToken(request, response);
      default:
        request.resume();
        return sendStatus(response, 404);
    }
  }

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      // Only the error's class name and system code: its message may hold request content.
      try {
        emit({ event: "stand_in.request_failed", ...identify(error) });
      // eslint-disable-next-line actionspace/no-empty-catch -- the listener's own throw is the one report that failed, and the request still gets its answer
      } catch {
        // A throwing listener does not keep the answer from the request (`ERR-11`).
      }
      if (response.headersSent) response.destroy();
      else sendJson(response, 500, { error: "server_error" });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, STAND_IN_LOOPBACK_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  authority = `${STAND_IN_LOOPBACK_HOST}:${String(port)}`;
  issuer = `http://${authority}`;

  const close = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      codes.clear();
      loginChallenges.clear();
      server.close((error) => {
        if (error === undefined) resolve();
        else reject(error);
      });
      server.closeAllConnections();
    });

  try {
    emit({ event: "stand_in.listening", issuer });
  } catch (error) {
    await close();
    throw error;
  }

  return Object.freeze({
    issuer,
    port,
    endpoints: Object.freeze({
      discovery: `${issuer}${STAND_IN_PATHS.discovery}`,
      authorization: `${issuer}${STAND_IN_PATHS.authorization}`,
      token: `${issuer}${STAND_IN_PATHS.token}`,
      jwks: `${issuer}${STAND_IN_PATHS.jwks}`,
    }),
    relyingParty,
    identities: Object.freeze(identities),
    close,
  });
}
