// SECURITY: This connector handles delegated OAuth tokens. Never log token values,
// callback parameters, response bodies, or the client secret (CONN-06, SEC-05).

import type { AuthzContext } from "../../context.js";
import { fetchWithDeadline } from "../../fetch-with-deadline.js";
import type { Logger } from "../../ports.js";

const PROVIDER = "acme-calendar";
/** The scopes a connection asks for; a grant short of one of them can neither read nor write the calendar. */
const REQUESTED_SCOPES = ["calendar.read", "calendar.write"] as const;
const REFRESH_SKEW_MS = 60_000;
const OAUTH_ATTEMPT_TTL_MS = 10 * 60_000;
/** The token endpoint's deadline (`ARCH-21b`); a code is single-use, so its POST is never retried. */
const TOKEN_DEADLINE_MS = 10_000;

declare const encryptedSecret: unique symbol;
export type EncryptedSecret = string & { readonly [encryptedSecret]: true };

export interface ConnectorTokenRow {
  user_sub: string;
  provider: typeof PROVIDER;
  access_token: EncryptedSecret;
  refresh_token: EncryptedSecret;
  scope: string;
  expires_at: number;
  /** Rises on every write: a refresh's compare-and-set reads it (`CONN-03` 3b). */
  updated_at: number;
  /** Set by a refused grant (`CONN-03` 3b); a completed connection clears it. */
  reconnect_needed: boolean;
}

export interface ConnectorTokenStore {
  find(userSub: string, provider: typeof PROVIDER): Promise<ConnectorTokenRow | undefined>;
  /**
   * The code exchange's write: the user's row for this provider, inserted or
   * replaced. A replaced row's `updated_at` rises past the stored one
   * (`ON CONFLICT … DO UPDATE SET updated_at = GREATEST(EXCLUDED.updated_at,
   * stored.updated_at + 1)`), so a refresh that read the row before a
   * reconnect stamped in the same millisecond loses its compare-and-set.
   */
  save(row: ConnectorTokenRow): Promise<void>;
  /**
   * A refresh's write, compare-and-set on the row it read (`CONN-03` 3b):
   * writes `row` only while the stored row's `updated_at` is still
   * `readUpdatedAt` (`UPDATE … WHERE user_sub = $1 AND provider = $2 AND
   * updated_at = $3`), and answers whether it wrote.
   */
  replace(row: ConnectorTokenRow, readUpdatedAt: number): Promise<boolean>;
}

export interface OAuthAttemptStore {
  save(attempt: {
    state: string;
    userSub: string;
    verifier: string;
    redirectUri: string;
    expiresAt: number;
  }): Promise<void>;
  consume(
    state: string,
    userSub: string,
  ): Promise<{ verifier: string; redirectUri: string; expiresAt: number } | undefined>;
}

/**
 * The row and column a sealed token belongs to. The cipher binds it as
 * associated data (for AES-GCM, the AAD), so a ciphertext copied to another
 * user's row, another provider's or the other column fails to decrypt
 * (`SEC-24`).
 */
export interface TokenCipherContext {
  readonly userSub: string;
  readonly provider: string;
  readonly column: "access_token" | "refresh_token";
}

export interface TokenCipher {
  encrypt(plaintext: string, context: TokenCipherContext): Promise<EncryptedSecret>;
  /** Refuses a ciphertext sealed under any other context. */
  decrypt(ciphertext: EncryptedSecret, context: TokenCipherContext): Promise<string>;
}

export interface AcmeCalendarConfig {
  clientId: string;
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** The exact redirect URIs `beginConnection` accepts; any other value is refused before an attempt is saved. */
  redirectUriAllowlist: readonly string[];
}

export class ConnectorError extends Error {
  constructor(
    readonly code:
      | "connector_not_connected"
      | "connector_reconnect_needed"
      | "connector_oauth_rejected"
      | "connector_oauth_invalid",
    message: string,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}

interface TokenResponse {
  accessToken: string;
  /** Always present on the code exchange; a refresh may omit it (RFC 6749 §6), and the stored token is kept. */
  refreshToken: string | undefined;
  scope: string;
  expiresInSeconds: number;
}

export interface AcmeCalendarConnector {
  beginConnection(ctx: AuthzContext, redirectUri: string): Promise<URL>;
  completeConnection(
    ctx: AuthzContext,
    callback: { state: string; code: string },
  ): Promise<void>;
  /** Named only inside the connectors directory (`CONN-05a`): a connector operation calls it with the `ctx.acting_for.sub` its capability was invoked for. */
  getDelegatedToken(userSub: string): Promise<string>;
}

/**
 * One domain's OAuth boundary for one vendor (CONN-02), at
 * `apps/<app>/src/connectors/<domain>/` in an adopter. Routes authenticate with
 * the kernel first (CONN-04); success here is never sign-in (CONN-04a).
 */
export function createAcmeCalendarConnector(deps: {
  config: AcmeCalendarConfig;
  tokens: ConnectorTokenStore;
  attempts: OAuthAttemptStore;
  cipher: TokenCipher;
  fetch: typeof fetch;
  logger: Logger;
  now: () => number;
  newOpaqueValue: () => string;
  challengeFor: (verifier: string) => Promise<string>;
}): AcmeCalendarConnector {
  /** `OBS-05f`: identifiers and counts only, never a token or body (`SEC-05`). */
  function logFailure(operation: string, status: number): void {
    deps.logger.internal("connector_call_failed", {
      provider: PROVIDER,
      operation,
      status,
      attempt: 1,
      will_retry: false,
    });
  }

  async function requestToken(operation: string, parameters: URLSearchParams): Promise<TokenResponse> {
    // Only the code exchange owes a refresh token in the answer; a refresh may keep the stored one (RFC 6749 §6).
    const refreshTokenRequired = operation === "exchange_code";
    const response = await fetchWithDeadline(deps.config.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: parameters,
      deadlineMs: TOKEN_DEADLINE_MS,
      target: `${PROVIDER}:${operation}`,
      logger: deps.logger,
      fetch: deps.fetch,
    });

    if (!response.ok) {
      logFailure(operation, response.status);
      // Never expose the adversarial response body; only its fixed `error` code is compared.
      if (operation === "refresh_token" && response.status === 400 && (await oauthErrorCode(response)) === "invalid_grant") {
        throw new ConnectorError("connector_reconnect_needed", "The calendar connection needs the user to reconnect.");
      }
      throw new ConnectorError("connector_oauth_rejected", "The calendar provider refused OAuth.");
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      logFailure(operation, response.status);
      throw new ConnectorError(
        "connector_oauth_invalid",
        "The calendar provider returned invalid OAuth data.",
      );
    }
    if (!isTokenPayload(body, refreshTokenRequired)) {
      logFailure(operation, response.status);
      throw new ConnectorError("connector_oauth_invalid", "The calendar provider returned invalid OAuth data.");
    }
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      scope: body.scope,
      expiresInSeconds: body.expires_in,
    };
  }

  /**
   * `read`: the stored row a refresh started from. Its refresh token is kept
   * when the answer omits a new one (RFC 6749 §6), and the new `updated_at`
   * rises past its own, so a compare-and-set on it never matches twice.
   */
  async function tokenRow(userSub: string, token: TokenResponse, read?: ConnectorTokenRow): Promise<ConnectorTokenRow> {
    const refreshToken = token.refreshToken === undefined
      ? read?.refresh_token
      : await deps.cipher.encrypt(token.refreshToken, sealedAs(userSub, "refresh_token"));
    if (refreshToken === undefined) {
      throw new ConnectorError("connector_oauth_invalid", "The calendar provider returned invalid OAuth data.");
    }
    const now = deps.now();
    // The store's type cannot accept plaintext (SEC-24).
    const accessToken = await deps.cipher.encrypt(token.accessToken, sealedAs(userSub, "access_token"));
    return {
      user_sub: userSub,
      provider: PROVIDER,
      access_token: accessToken,
      refresh_token: refreshToken,
      scope: token.scope,
      expires_at: now + token.expiresInSeconds * 1_000,
      updated_at: read === undefined ? now : nextUpdatedAt(read),
      reconnect_needed: false,
    };
  }

  const nextUpdatedAt = (read: ConnectorTokenRow): number => Math.max(deps.now(), read.updated_at + 1);
  /** The user the row was asked for and this connector's provider, never the row's own fields: a moved row cannot vouch for itself. */
  const sealedAs = (userSub: string, column: TokenCipherContext["column"]): TokenCipherContext => ({ userSub, provider: PROVIDER, column });

  /**
   * `CONN-03` 3b. A refresh writes only over the row it read; a writer that
   * lost to a concurrent refresh rereads (`rereads` bounds it) and uses the
   * winner's token set. A refused grant marks reconnect-needed over that same
   * row and erases nothing; a loser's refusal of a refresh token the winner
   * rotated marks nothing once the winner has written, and is overwritten by
   * the winner's set when it lands first. A transient failure writes nothing.
   */
  async function tokenFor(userSub: string, rereads: number): Promise<string> {
    const row = await deps.tokens.find(userSub, PROVIDER);
    if (row === undefined) {
      throw new ConnectorError("connector_not_connected", "No calendar connection exists.");
    }
    if (row.reconnect_needed) {
      throw new ConnectorError("connector_reconnect_needed", "The calendar connection needs the user to reconnect.");
    }
    if (row.expires_at > deps.now() + REFRESH_SKEW_MS) {
      return deps.cipher.decrypt(row.access_token, sealedAs(userSub, "access_token"));
    }

    let token: TokenResponse;
    try {
      token = await requestToken("refresh_token", new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: await deps.cipher.decrypt(row.refresh_token, sealedAs(userSub, "refresh_token")),
        client_id: deps.config.clientId,
        client_secret: deps.config.clientSecret,
      }));
    } catch (error) {
      if (!(error instanceof ConnectorError && error.code === "connector_reconnect_needed")) throw error;
      const marked = await deps.tokens.replace({ ...row, reconnect_needed: true, updated_at: nextUpdatedAt(row) }, row.updated_at);
      if (marked || rereads === 0) throw error;
      return tokenFor(userSub, rereads - 1);
    }
    const next = await tokenRow(userSub, token, row);
    if (await deps.tokens.replace(next, row.updated_at)) return token.accessToken;
    // A mark over the refresh token this refresh just redeemed is a rotation, not a revocation: the new set replaces it.
    const current = await deps.tokens.find(userSub, PROVIDER);
    if (
      current?.reconnect_needed === true
      && current.refresh_token === row.refresh_token
      && await deps.tokens.replace({ ...next, updated_at: nextUpdatedAt(current) }, current.updated_at)
    ) {
      return token.accessToken;
    }
    if (rereads === 0) {
      throw new ConnectorError("connector_oauth_rejected", "The calendar connection changed during the refresh; retry.");
    }
    return tokenFor(userSub, rereads - 1);
  }

  return {
    async beginConnection(ctx, redirectUri) {
      requireInteractiveUser(ctx);
      // The redirect URI is caller input: only a configured value reaches the vendor, and nothing else is saved.
      if (!deps.config.redirectUriAllowlist.includes(redirectUri)) {
        throw new ConnectorError("connector_oauth_invalid", "The redirect URI is not one this connector accepts.");
      }
      const state = deps.newOpaqueValue();
      const verifier = deps.newOpaqueValue();
      await deps.attempts.save({
        state,
        userSub: ctx.acting_for.sub,
        verifier,
        redirectUri,
        expiresAt: deps.now() + OAUTH_ATTEMPT_TTL_MS,
      });

      const url = new URL(deps.config.authorizationEndpoint);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: deps.config.clientId,
        redirect_uri: redirectUri,
        scope: REQUESTED_SCOPES.join(" "),
        state,
        code_challenge: await deps.challengeFor(verifier),
        code_challenge_method: "S256",
      }).toString();
      return url;
    },

    async completeConnection(ctx, callback) {
      requireInteractiveUser(ctx);
      const attempt = await deps.attempts.consume(callback.state, ctx.acting_for.sub);
      if (attempt === undefined || attempt.expiresAt <= deps.now()) {
        throw new ConnectorError("connector_oauth_invalid", "The OAuth callback state is invalid.");
      }

      const token = await requestToken("exchange_code", new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.code,
        redirect_uri: attempt.redirectUri,
        client_id: deps.config.clientId,
        client_secret: deps.config.clientSecret,
        code_verifier: attempt.verifier,
      }));
      // A grant short of a requested scope leaves the connector unable to read
      // or write the calendar. The refusal names none of the scope text: it is
      // provider output, and it is never logged either.
      const granted = token.scope.split(" ");
      if (!REQUESTED_SCOPES.every((scope) => granted.includes(scope))) {
        throw new ConnectorError(
          "connector_oauth_invalid",
          "The calendar provider did not grant every scope the connector asks for.",
        );
      }
      await deps.tokens.save(await tokenRow(ctx.acting_for.sub, token));
    },

    getDelegatedToken(userSub) {
      return tokenFor(userSub, 1);
    },
  };
}

function requireInteractiveUser(ctx: AuthzContext): void {
  if (ctx.principal.type !== "user" || ctx.principal.sub !== ctx.acting_for.sub) {
    throw new ConnectorError(
      "connector_oauth_invalid",
      "A calendar connection requires an interactive kernel user session.",
    );
  }
}

/** The OAuth error answer's fixed `error` code (RFC 6749 §5.2); never logged or returned. */
async function oauthErrorCode(response: Response): Promise<string | undefined> {
  const body: unknown = await response.json().catch(() => undefined);
  const code = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  return typeof code === "string" ? code : undefined;
}

function isTokenPayload(value: unknown, refreshTokenRequired: boolean): value is {
  access_token: string;
  refresh_token: string | undefined;
  scope: string;
  expires_in: number;
} {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const refreshToken = candidate.refresh_token;
  return typeof candidate.access_token === "string"
    && candidate.access_token.length > 0
    && (typeof refreshToken === "string" && refreshToken.length > 0 || (!refreshTokenRequired && refreshToken === undefined))
    && typeof candidate.scope === "string"
    && typeof candidate.expires_in === "number"
    && Number.isFinite(candidate.expires_in)
    && candidate.expires_in > 0;
}
