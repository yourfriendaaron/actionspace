/**
 * The kit's calls to the kernel's token and revocation endpoints, each one
 * bounded by `fetchWithDeadline` (`ARCH-21b`). The token call is never
 * retried: a refresh token rotates on redemption, so a resent redemption is
 * a replay (`JWT-16`). The revoke call retries once on no answer, `429` or
 * `5xx`: revocation is idempotent (RFC 7009), so a repeated revocation
 * changes nothing.
 *
 * Only `invalid_grant` is an ended grant. Every other failure, a network
 * error, an overrun, a `5xx`, `invalid_client` or an answer that does not
 * parse, is the kernel being unavailable (`IDN-09` 9b).
 */

import { fetchWithDeadline } from "../../fetch-with-deadline.js";
import type { OutboundRetry } from "../../fetch-with-deadline.js";
import type { Logger } from "../../ports.js";

/** RFC 6749 §4.1.2.1 and §5.2: the codes a log line may name; anything else is `other` (`SEC-05`). */
const OAUTH_ERRORS: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "unsupported_response_type",
  "server_error",
  "temporarily_unavailable",
]);

/** A provider's or the kernel's `error`, reduced to the RFC set so a log line never carries what the peer wrote. */
export function oauthErrorCode(value: unknown): string {
  return typeof value === "string" && OAUTH_ERRORS.has(value) ? value : "other";
}

export interface IssuedTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresInSeconds: number;
  /** The access token's `jti`, the one token id the session cookie records (`IDN-09`). */
  readonly tokenId: string;
  /** The answer's `grantable_scope`: what the person could be granted now. Absent from a kernel that sends none. */
  readonly grantable?: readonly string[];
}

export type TokenOutcome =
  | { readonly kind: "issued"; readonly tokens: IssuedTokens }
  | { readonly kind: "ended"; readonly oauthError: string }
  | { readonly kind: "unavailable"; readonly cause: "unreachable" | "non_ok" | "unparseable"; readonly oauthError?: string };

export interface KernelClientOptions {
  readonly dialUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly resource: string;
  readonly deadlineMs: number;
  readonly logger: Logger;
  readonly fetch?: typeof globalThis.fetch;
}

export interface KernelClient {
  authorizeUrl(params: Readonly<Record<string, string>>): string;
  token(form: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<TokenOutcome>;
  /** RFC 7009. `true` when the kernel answered `200`. `renewed` says the person did not sign out, so the kernel records no sign-out. */
  revoke(refreshToken: string, reason?: "renewed"): Promise<boolean>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The kernel's token answer; its `jti` names the access token, so the token itself is never decoded (`SEC-02`). */
function issuedOf(body: unknown): IssuedTokens | undefined {
  const fields = record(body);
  if (fields === undefined) return undefined;
  const accessToken = text(fields["access_token"]);
  const refreshToken = text(fields["refresh_token"]);
  const tokenId = text(fields["jti"]);
  const expiresIn = fields["expires_in"];
  if (accessToken === undefined || refreshToken === undefined || tokenId === undefined) return undefined;
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) return undefined;
  const grantable = fields["grantable_scope"];
  return {
    accessToken,
    refreshToken,
    expiresInSeconds: expiresIn,
    tokenId,
    ...(typeof grantable === "string" ? { grantable: grantable.split(" ").filter((scope) => scope !== "") } : {}),
  };
}

async function jsonOf(response: Response): Promise<unknown> {
  try {
    return await response.json();
  // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- a body that is not JSON is an unparseable answer, which the caller logs
  } catch {
    return undefined;
  }
}

export function createKernelClient(options: KernelClientOptions): KernelClient {
  const root = options.dialUrl.replace(/\/+$/, "");
  const credentials = { client_id: options.clientId, client_secret: options.clientSecret };

  const post = (
    path: string,
    target: string,
    form: Readonly<Record<string, string>>,
    retry: false | OutboundRetry,
    signal?: AbortSignal,
  ): Promise<Response> =>
    fetchWithDeadline(`${root}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ ...form, ...credentials }).toString(),
      deadlineMs: options.deadlineMs,
      retry,
      logger: options.logger,
      target,
      ...(signal === undefined ? {} : { signal }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });

  return {
    authorizeUrl(params) {
      return `${root}/authorize?${new URLSearchParams({ ...params, client_id: options.clientId, resource: options.resource }).toString()}`;
    },

    async token(form, signal) {
      let response: Response;
      try {
        response = await post("/token", "kernel_token", { ...form, resource: options.resource }, false, signal);
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- fetchWithDeadline logs the failed attempt; the caller logs the refusal it answers
      } catch {
        return { kind: "unavailable", cause: "unreachable" };
      }
      const body = await jsonOf(response);
      if (!response.ok) {
        const oauthError = oauthErrorCode(record(body)?.["error"]);
        if (oauthError === "invalid_grant") return { kind: "ended", oauthError };
        return { kind: "unavailable", cause: "non_ok", oauthError };
      }
      const tokens = issuedOf(body);
      return tokens === undefined ? { kind: "unavailable", cause: "unparseable" } : { kind: "issued", tokens };
    },

    async revoke(refreshToken, reason) {
      try {
        // RFC 7009: revoking a revoked token is the same answer, so one retry is safe where a resent redemption is not.
        const form = { token: refreshToken, token_type_hint: "refresh_token", ...(reason === undefined ? {} : { revocation_reason: reason }) };
        const response = await post("/revoke", "kernel_revoke", form, { methods: "all" });
        return response.ok;
      // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- fetchWithDeadline logs the failed attempt; sign-out clears the cookie either way
      } catch {
        return false;
      }
    },
  };
}
