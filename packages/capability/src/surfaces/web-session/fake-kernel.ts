/**
 * Test-only: an in-process stand-in for the kernel's OAuth endpoints, for the
 * web sign-in kit's journey (`IDN-09` 9b). It holds the kernel's rules the kit
 * leans on: a form body read only under its own content type, PKCE `S256`
 * checked at the code exchange with the redirect URI the code was issued for,
 * a code's five minutes (`JWT-05`), a required resource, refresh rotation on
 * every redemption, and a replayed code or retired token revoking the whole
 * family (`JWT-16`). `approve` takes any redirect URI unless `redirectUris`
 * names the registered ones, which it then matches exactly, as the kernel does.
 * Faults script the kernel's failures one token call at a time.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { buildAuthzContext } from "../../context.js";
import type { AuthzContext, ClaimStatus } from "../../context.js";
import { JWT_LIFETIME_CEILINGS } from "../../jwt.js";
import type { KernelVerifier } from "../../jwt.js";
import { InvalidToken } from "../../errors.js";

/** What the next token call answers instead of its grant. */
export type FakeKernelFault = "server_error" | "stall" | "invalid_client" | "network" | "unparseable" | "invalid_grant";

export interface FakeKernelOAuthOptions {
  /** Default `Date.now`; share the app's clock so access tokens expire on it. */
  now?: () => number;
  /** The access token's lifetime. Default 900 s, the user ceiling (`JWT-05`). */
  accessTokenSeconds?: number;
  /** The subject every sign-in resolves to. Default `usr_fake`. */
  subject?: string;
  /**
   * The redirect URIs registered for the client: `approve` throws on any other,
   * compared as whole strings (`JWT-16`). Absent, it takes any.
   */
  redirectUris?: readonly string[];
}

export interface FakeKernelCalls {
  readonly authorizationCode: number;
  readonly refresh: number;
  readonly revoke: number;
}

export interface FakeKernelOAuth {
  readonly dialUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly resource: string;
  /** Hand to the kit as its `fetch`: answers `POST /token` and `POST /revoke`. */
  readonly fetch: typeof globalThis.fetch;
  /**
   * The person approving at `/authorize`: checks the request as the kernel
   * does and returns the URL the browser is sent back to, with a code and the
   * echoed `state`. Throws on a request the kernel refuses.
   */
  approve(authorizeUrl: string): string;
  /** Token and revocation calls so far, by grant. */
  calls(): FakeKernelCalls;
  /** The next `times` token calls answer with `fault`. */
  failNext(fault: FakeKernelFault, times?: number): void;
  /** Every code, `state`, verifier, access and refresh token the fake issued or received. */
  secrets(): readonly string[];
  /** The families revoked so far, by replay or sign-out. */
  revokedFamilies(): number;
  /**
   * The `grantable_scope` every later code and refresh answer carries: the
   * scopes the person's roles could be granted. Never called, or `undefined`,
   * the answers carry none, as an older kernel's do.
   */
  grantable(scopes: readonly string[] | undefined): void;
  /**
   * The kernel verifier an app composition holds, as `createKernelVerifier`
   * builds it: an access token this fake issued and that has not expired,
   * its context stamped with the `claims` the caller passes.
   */
  readonly verifier: KernelVerifier;
  /** `verifier.verify(token, "fresh")`. */
  verify(token: string): Promise<AuthzContext>;
}

interface IssuedCode {
  readonly challenge: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  /** The refresh family the code founds, which its replay ends. */
  readonly family: string;
  readonly expiresAtMs: number;
  used: boolean;
}

interface RefreshRecord {
  readonly family: string;
  readonly scopes: readonly string[];
  retired: boolean;
}

const DIAL_URL = "https://kernel.test";
const FORM_TYPE = "application/x-www-form-urlencoded";

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function oauthError(error: string, status = 400): Response {
  return json({ error, error_description: "Refused by the fake kernel." }, status);
}

export function fakeKernelOAuth(options: FakeKernelOAuthOptions = {}): FakeKernelOAuth {
  const now = options.now ?? Date.now;
  const accessSeconds = options.accessTokenSeconds ?? 900;
  const subject = options.subject ?? "usr_fake";
  const clientId = "web_fake";
  const clientSecret = randomBytes(32).toString("hex");
  const resource = "https://app.test";
  const codes = new Map<string, IssuedCode>();
  const refreshTokens = new Map<string, RefreshRecord>();
  const revoked = new Set<string>();
  const access = new Map<string, { jti: string; exp: number; scopes: readonly string[] }>();
  const secrets: string[] = [];
  const faults: FakeKernelFault[] = [];
  let authorizationCode = 0;
  let refresh = 0;
  let revoke = 0;
  let grantable: readonly string[] | undefined;

  function issue(family: string, scopes: readonly string[]): Response {
    const jti = randomUUID();
    const exp = Math.floor(now() / 1000) + accessSeconds;
    // Opaque to the app: only this fake's `verify` reads what it names.
    const accessToken = randomBytes(48).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    access.set(accessToken, { jti, exp, scopes });
    refreshTokens.set(refreshToken, { family, scopes, retired: false });
    secrets.push(accessToken, refreshToken);
    return json(
      {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: accessSeconds,
        scope: scopes.join(" "),
        refresh_token: refreshToken,
        jti,
        ...(grantable === undefined ? {} : { grantable_scope: grantable.join(" ") }),
      },
      200,
    );
  }

  function clientAuthenticated(form: URLSearchParams): boolean {
    return form.get("client_id") === clientId && form.get("client_secret") === clientSecret;
  }

  function token(form: URLSearchParams): Response {
    if (!clientAuthenticated(form)) return oauthError("invalid_client", 401);
    if (form.get("resource") !== resource) return oauthError("invalid_target");
    const grant = form.get("grant_type");
    if (grant === "authorization_code") {
      authorizationCode += 1;
      const code = form.get("code") ?? "";
      const verifier = form.get("code_verifier") ?? "";
      secrets.push(code, verifier);
      const issued = codes.get(code);
      if (issued === undefined || revoked.has(issued.family)) return oauthError("invalid_grant");
      if (issued.used || form.get("redirect_uri") !== issued.redirectUri) {
        revoked.add(issued.family);
        return oauthError("invalid_grant");
      }
      if (now() >= issued.expiresAtMs) return oauthError("invalid_grant");
      if (createHash("sha256").update(verifier, "utf8").digest("base64url") !== issued.challenge) {
        revoked.add(issued.family);
        return oauthError("invalid_grant");
      }
      issued.used = true;
      return issue(issued.family, issued.scopes);
    }
    if (grant === "refresh_token") {
      refresh += 1;
      const presented = refreshTokens.get(form.get("refresh_token") ?? "");
      if (presented === undefined || revoked.has(presented.family)) return oauthError("invalid_grant");
      if (presented.retired) {
        // Reuse detection: a retired token presented again ends the family (`JWT-16`).
        revoked.add(presented.family);
        return oauthError("invalid_grant");
      }
      presented.retired = true;
      return issue(presented.family, presented.scopes);
    }
    return oauthError("unsupported_grant_type");
  }

  async function answer(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = await request.text();
    // The kernel's parser finds no field in a body of another type, so its caller fails authentication.
    const type = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    const form = new URLSearchParams(type === FORM_TYPE ? body : "");
    if (request.method !== "POST" || url.origin !== DIAL_URL) return new Response(null, { status: 404 });
    if (url.pathname === "/revoke") {
      revoke += 1;
      if (!clientAuthenticated(form)) return oauthError("invalid_client", 401);
      const held = refreshTokens.get(form.get("token") ?? "");
      if (held !== undefined) revoked.add(held.family);
      return new Response(null, { status: 200 });
    }
    if (url.pathname !== "/token") return new Response(null, { status: 404 });
    const fault = faults.shift();
    if (fault === undefined) return token(form);
    if (form.get("grant_type") === "refresh_token") refresh += 1;
    else authorizationCode += 1;
    switch (fault) {
      case "server_error":
        return oauthError("server_error", 500);
      case "invalid_client":
        return oauthError("invalid_client", 401);
      case "invalid_grant":
        return oauthError("invalid_grant");
      case "unparseable":
        return new Response("<html>not a token answer</html>", { status: 200, headers: { "content-type": "text/html" } });
      case "network":
        throw new TypeError("fetch failed");
      case "stall":
        return new Promise<Response>((_, reject) => {
          const signal = init?.signal ?? request.signal;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
    }
  }

  function verified(token: string, claims: ClaimStatus): Promise<AuthzContext> {
    const held = access.get(token);
    if (held === undefined) return Promise.reject(new InvalidToken(undefined, "signature_invalid"));
    if (Math.floor(now() / 1000) >= held.exp) return Promise.reject(new InvalidToken(undefined, "expired"));
    const principal = { sub: subject, type: "user" as const };
    return Promise.resolve(
      buildAuthzContext({
        principal,
        acting_for: principal,
        roles: [],
        scopes: [...held.scopes],
        claims,
        token: { jti: held.jti, iss: DIAL_URL, aud: resource, exp: held.exp },
      }),
    );
  }

  return {
    dialUrl: DIAL_URL,
    clientId,
    clientSecret,
    resource,
    fetch: answer as typeof globalThis.fetch,
    approve(authorizeUrl) {
      const url = new URL(authorizeUrl);
      const params = url.searchParams;
      if (`${url.origin}${url.pathname}` !== `${DIAL_URL}/authorize`) throw new Error("not the kernel's authorize endpoint");
      if (params.get("response_type") !== "code") throw new Error("response_type must be code");
      if (params.get("client_id") !== clientId) throw new Error("unknown client");
      if (params.get("code_challenge_method") !== "S256") throw new Error("PKCE S256 is required (JWT-16)");
      if (params.get("resource") !== resource) throw new Error("the resource must be named (JWT-16)");
      const challenge = params.get("code_challenge");
      const redirectUri = params.get("redirect_uri");
      const state = params.get("state");
      if (challenge === null || challenge === "" || redirectUri === null || state === null || state === "") {
        throw new Error("code_challenge, redirect_uri and state are required");
      }
      if (options.redirectUris !== undefined && !options.redirectUris.includes(redirectUri)) {
        throw new Error("the redirect_uri is not registered for this client (JWT-16)");
      }
      const code = randomBytes(24).toString("base64url");
      codes.set(code, {
        challenge,
        redirectUri,
        scopes: (params.get("scope") ?? "").split(" ").filter((s) => s !== ""),
        family: randomUUID(),
        expiresAtMs: now() + JWT_LIFETIME_CEILINGS.authorization_code * 1000,
        used: false,
      });
      secrets.push(code, state);
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", state);
      return back.toString();
    },
    calls: () => ({ authorizationCode, refresh, revoke }),
    failNext(fault, times = 1) {
      for (let i = 0; i < times; i += 1) faults.push(fault);
    },
    secrets: () => [...secrets],
    revokedFamilies: () => revoked.size,
    grantable(scopes) {
      grantable = scopes;
    },
    verifier: { verify: (token, claims) => verified(token, claims) },
    verify: (token) => verified(token, "fresh"),
  };
}
