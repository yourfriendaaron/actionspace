// SECURITY: This connector handles delegated OAuth tokens. Never log token values,
// the authorization code, the PKCE verifier, callback parameters or response bodies (CONN-06, SEC-05).
/**
 * One domain's OAuth MCP client of a vendor's remote MCP server (`CONN-02`).
 * An adopter's `apps/<app>/src/connectors/<domain>/<service>.ts` calls
 * `createRemoteMcpConnector` with the vendor's MCP URL, its registered public
 * client id, the redirect URIs, the scopes and the tool allowlist; nothing in
 * this module names a vendor.
 *
 * The OAuth dance is the MCP authorization spec's: protected-resource
 * metadata (RFC 9728) found from the MCP URL, authorization-server metadata
 * (RFC 8414), PKCE S256 (RFC 7636) for a public client with no secret, and
 * `resource` set to the MCP URL on every request (RFC 8707), so the access
 * token's audience is the MCP server alone. An `https` MCP URL's discovery is
 * refused where it names an address that is not `https`. A refresh writes compare-and-set
 * on the row it read and stores the rotated refresh token (`CONN-03` 3b); a
 * refused grant marks the row reconnect-needed and erases nothing; a
 * transient failure writes nothing. Any `id_token` is dropped unread
 * (`CONN-03a`, `CONN-04a`). `disconnect` revokes at the advertised endpoint
 * (RFC 7009), then removes the row.
 *
 * `callTool` reaches only a tool on the adapter's allowlist, with input its
 * schema accepts, and parses the answer against its output schema; the
 * vendor's tool list, descriptions and annotations are never read
 * (`MCP-03`). The text it returns for a model is wrapped (`SEC-08a`).
 *
 * The capability that calls a connector operation audits it (`CONN-07`).
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AuthorizationServerMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { z } from "zod";

import type { AuthzContext } from "../context.js";
import { wrapExternal } from "../external.js";
import { fetchWithDeadline, OutboundCallFailed } from "../fetch-with-deadline.js";
import type { Logger } from "../ports.js";

/** A token this close to expiry is refreshed before use. */
const REFRESH_SKEW_MS = 60_000;
const OAUTH_ATTEMPT_TTL_MS = 10 * 60_000;
const DISCOVERY_DEADLINE_MS = 10_000;
/** A code is single-use and a refresh token rotates, so neither POST is retried (`fetchWithDeadline` retries no POST). */
const TOKEN_DEADLINE_MS = 10_000;
const CALL_DEADLINE_MS = 30_000;

declare const encryptedSecret: unique symbol;
/** What `TokenCipher.encrypt` returns: the token store's type accepts no plaintext (`SEC-24`). */
export type EncryptedSecret = string & { readonly [encryptedSecret]: true };

/** One user's connection to the vendor, a row in the owning domain's schema (`CONN-03a`). */
export interface RemoteMcpTokenRow {
  user_sub: string;
  provider: string;
  access_token: EncryptedSecret;
  refresh_token: EncryptedSecret;
  scope: string;
  expires_at: number;
  /** Rises on every write: a refresh's compare-and-set reads it (`CONN-03` 3b). */
  updated_at: number;
  /** Set by a refused grant; a completed connection clears it. */
  reconnect_needed: boolean;
}

export interface RemoteMcpTokenStore {
  find(userSub: string, provider: string): Promise<RemoteMcpTokenRow | undefined>;
  /**
   * The code exchange's write: the user's row inserted or replaced, its
   * `updated_at` rising past a replaced row's (`GREATEST(EXCLUDED.updated_at,
   * stored.updated_at + 1)`), so a refresh that read the old row loses its
   * compare-and-set.
   */
  save(row: RemoteMcpTokenRow): Promise<void>;
  /**
   * A refresh's write: `row` only while the stored row's `updated_at` is still
   * `readUpdatedAt` (`UPDATE … WHERE user_sub = $1 AND provider = $2 AND
   * updated_at = $3`); answers whether it wrote.
   */
  replace(row: RemoteMcpTokenRow, readUpdatedAt: number): Promise<boolean>;
  /** The user's own disconnect: the row goes; the domain's data stays. */
  remove(userSub: string, provider: string): Promise<void>;
}

export interface RemoteMcpAttemptStore {
  save(attempt: { state: string; userSub: string; verifier: string; redirectUri: string; expiresAt: number }): Promise<void>;
  /** The attempt `state` names for this user, deleted as it is read; `undefined` for any other state. */
  consume(state: string, userSub: string): Promise<{ verifier: string; redirectUri: string; expiresAt: number } | undefined>;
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

/** One remote tool the adapter allows: its input as the app sends it, its answer as the app reads it. */
export interface RemoteMcpTool<Input extends z.ZodType = z.ZodType, Output extends z.ZodType = z.ZodType> {
  /** Every argument the app sends passes it; bound every string and array (`SEC-23`). */
  input: Input;
  /** Parses the answer's `structuredContent`, or its text content joined when it carries none. */
  output: Output;
}

export type RemoteMcpTools = Readonly<Record<string, RemoteMcpTool>>;

/** The adapter's configuration: the vendor lives here, in the adopter's connector module, never in this package. */
export interface RemoteMcpConfig<Tools extends RemoteMcpTools = RemoteMcpTools> {
  /** The token row's `provider`: a fixed name the adapter picks. */
  provider: string;
  /** The MCP server's URL, which is also the RFC 8707 resource every token is issued for. */
  resource: string;
  /** The public client id the per-(app × environment) registration returned (`CONN-08`), read through the config accessor (`SEC-04`). */
  clientId: string;
  /** The exact redirect URIs `beginConnection` accepts. */
  redirectUris: readonly string[];
  scopes: readonly string[];
  /** The allowlist: the only remote tools `callTool` reaches. */
  tools: Tools;
  /** The tag the text a tool returns is wrapped in for a model (`SEC-08a`), such as `transcript`. */
  textTag: string;
  /** Every tag the app wraps ingested text in, sealed inside the wrapper. */
  vocabulary?: readonly string[];
}

export interface RemoteMcpDeps<Tools extends RemoteMcpTools = RemoteMcpTools> {
  config: RemoteMcpConfig<Tools>;
  tokens: RemoteMcpTokenStore;
  attempts: RemoteMcpAttemptStore;
  cipher: TokenCipher;
  fetch: typeof globalThis.fetch;
  logger: Logger;
  now: () => number;
}

export type RemoteMcpErrorCode =
  | "connector_not_connected"
  | "connector_reconnect_needed"
  /** The vendor refused an OAuth request (a 4xx that is no refused grant on refresh). */
  | "connector_oauth_rejected"
  /** A state, redirect URI or vendor answer the connector cannot accept. */
  | "connector_oauth_invalid"
  /** No answer, `429` or `5xx`: retry later; nothing stored changed. */
  | "connector_unavailable"
  /** A tool not on the allowlist, or input its schema refuses: no request was sent. */
  | "connector_tool_refused"
  /** The vendor answered the tool call with an error. */
  | "connector_tool_failed"
  /** The vendor's answer fails the tool's output schema. */
  | "connector_result_invalid";

/** Every refusal the connector makes; its message names no vendor text. */
export class RemoteMcpError extends Error {
  constructor(
    readonly code: RemoteMcpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RemoteMcpError";
  }
}

export type RemoteMcpConnectionStatus = "not_connected" | "connected" | "reconnect_needed";

export interface RemoteMcpToolResult<Output> {
  /** The answer, parsed by the tool's output schema. Vendor text inside it is still ingested text (`SEC-08`). */
  output: Output;
  /** The answer's text content, wrapped with `wrapExternal` for a model. */
  text: string;
}

export interface RemoteMcpConnector<Tools extends RemoteMcpTools = RemoteMcpTools> {
  /** The vendor's authorize URL for the signed-in user (`CONN-04`); `redirectUri` must be a configured one. */
  beginConnection(ctx: AuthzContext, redirectUri: string): Promise<URL>;
  completeConnection(ctx: AuthzContext, callback: { state: string; code: string }): Promise<void>;
  /** Named only inside the connectors directory (`CONN-05a`). */
  getDelegatedToken(userSub: string): Promise<string>;
  callTool<Name extends keyof Tools & string>(
    userSub: string,
    name: Name,
    input: z.input<Tools[Name]["input"]>,
  ): Promise<RemoteMcpToolResult<z.output<Tools[Name]["output"]>>>;
  disconnect(ctx: AuthzContext): Promise<void>;
  connectionStatus(userSub: string): Promise<RemoteMcpConnectionStatus>;
}

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

interface Discovered {
  authorizationServerUrl: string;
  metadata: AuthorizationServerMetadata;
}

export function createRemoteMcpConnector<Tools extends RemoteMcpTools>(deps: RemoteMcpDeps<Tools>): RemoteMcpConnector<Tools> {
  const { config } = deps;
  const provider = config.provider;
  const resource = new URL(config.resource);
  const clientInformation = { client_id: config.clientId };
  const wrapOptions = config.vocabulary === undefined ? {} : { vocabulary: config.vocabulary };
  // A tag wrapExternal refuses fails here, at wiring, not on the first call.
  wrapExternal(config.textTag, "", wrapOptions);

  /** `OBS-05f`: identifiers only, never a token or a body (`SEC-05`). */
  function logFailure(operation: string, status: number | undefined): void {
    deps.logger.internal("connector_call_failed", {
      provider,
      operation,
      ...(status === undefined ? {} : { status }),
      attempt: 1,
      will_retry: 0,
    });
  }

  /** A `fetch` bounded by a deadline (`ARCH-21b`) that notes the status it was answered with. */
  function bounded(operation: string, deadlineMs: number, seen: { status?: number }): FetchLike {
    return async (url, init) => {
      const { signal, ...rest } = init ?? {};
      const response = await fetchWithDeadline(url, {
        ...rest,
        ...(signal == null ? {} : { signal }),
        deadlineMs,
        target: `${provider}:${operation}`,
        logger: deps.logger,
        fetch: deps.fetch,
      });
      seen.status = response.status;
      return response;
    };
  }

  /** Logs the failed call and names it; the vendor's own error text is never read into the message. */
  function failure(operation: string, error: unknown, status: number | undefined): RemoteMcpError {
    if (error instanceof RemoteMcpError) return error;
    logFailure(operation, status);
    if (error instanceof OutboundCallFailed || status === undefined || status === 429 || status >= 500) {
      return new RemoteMcpError("connector_unavailable", "The remote MCP server did not answer; retry later.");
    }
    if (operation === "refresh_token" && oauthErrorCode(error) === "invalid_grant") {
      return new RemoteMcpError("connector_reconnect_needed", "The connection needs the user to reconnect.");
    }
    if (status >= 400) return new RemoteMcpError("connector_oauth_rejected", "The remote MCP server refused the request.");
    return new RemoteMcpError("connector_oauth_invalid", "The remote MCP server returned data the connector cannot read.");
  }

  /**
   * An `https` server's metadata names `https` addresses alone (RFC 8414 §2),
   * so no token, code or user leaves in the clear. An `http` resource, a
   * server on the developer's own machine, may name either.
   */
  function requireHttps(...named: (string | undefined)[]): void {
    if (resource.protocol !== "https:") return;
    if (named.every((url) => url === undefined || (URL.canParse(url) && new URL(url).protocol === "https:"))) return;
    throw new RemoteMcpError("connector_oauth_invalid", "The MCP server's metadata names an address that is not https.");
  }

  let discovery: Promise<Discovered> | undefined;
  /** RFC 9728 then RFC 8414, once per connector: refresh and revocation read the same metadata. */
  function discover(): Promise<Discovered> {
    discovery ??= (async () => {
      const seen: { status?: number } = {};
      try {
        const fetchFn = bounded("discovery", DISCOVERY_DEADLINE_MS, seen);
        const resourceMetadata = await discoverOAuthProtectedResourceMetadata(resource, {}, fetchFn);
        // RFC 9728 §3.3: metadata naming another resource is refused, so no other server's authorization server is trusted.
        const authorizationServerUrl = resourceMetadata.authorization_servers?.[0];
        if (!sameUrl(resourceMetadata.resource, resource) || authorizationServerUrl === undefined) {
          throw new RemoteMcpError("connector_oauth_invalid", "The MCP server's resource metadata does not name this resource and an authorization server.");
        }
        requireHttps(authorizationServerUrl);
        const metadata = await discoverAuthorizationServerMetadata(authorizationServerUrl, { fetchFn });
        if (metadata === undefined) {
          throw new RemoteMcpError("connector_oauth_invalid", "The authorization server publishes no metadata.");
        }
        requireHttps(metadata.authorization_endpoint, metadata.token_endpoint, revocationEndpoint(metadata));
        return { authorizationServerUrl, metadata };
      } catch (error) {
        discovery = undefined;
        if (error instanceof RemoteMcpError) logFailure("discovery", seen.status);
        throw failure("discovery", error, seen.status);
      }
    })();
    return discovery;
  }

  /**
   * `read`: the stored row a refresh started from. Only named fields of the
   * answer are read, so an `id_token` is never touched (`CONN-03a`).
   */
  async function tokenRow(userSub: string, tokens: OAuthTokens, read?: RemoteMcpTokenRow): Promise<RemoteMcpTokenRow> {
    const expiresIn = tokens.expires_in;
    if (tokens.access_token.length === 0 || expiresIn === undefined || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new RemoteMcpError("connector_oauth_invalid", "The authorization server returned an access token with no lifetime.");
    }
    const refresh = tokens.refresh_token;
    const refreshToken =
      refresh === undefined || refresh.length === 0 ? read?.refresh_token : await deps.cipher.encrypt(refresh, sealedAs(userSub, "refresh_token"));
    if (refreshToken === undefined) {
      throw new RemoteMcpError("connector_oauth_invalid", "The authorization server returned no refresh token.");
    }
    const now = deps.now();
    return {
      user_sub: userSub,
      provider,
      access_token: await deps.cipher.encrypt(tokens.access_token, sealedAs(userSub, "access_token")),
      refresh_token: refreshToken,
      scope: tokens.scope ?? config.scopes.join(" "),
      expires_at: now + expiresIn * 1_000,
      updated_at: read === undefined ? now : nextUpdatedAt(read),
      reconnect_needed: false,
    };
  }

  const nextUpdatedAt = (read: RemoteMcpTokenRow): number => Math.max(deps.now(), read.updated_at + 1);
  /** The user the row was asked for and the configured provider, never the row's own fields: a moved row cannot vouch for itself. */
  const sealedAs = (userSub: string, column: TokenCipherContext["column"]): TokenCipherContext => ({ userSub, provider, column });

  async function refresh(userSub: string, row: RemoteMcpTokenRow): Promise<OAuthTokens> {
    const { authorizationServerUrl, metadata } = await discover();
    const seen: { status?: number } = {};
    try {
      return await refreshAuthorization(authorizationServerUrl, {
        metadata,
        clientInformation,
        refreshToken: await deps.cipher.decrypt(row.refresh_token, sealedAs(userSub, "refresh_token")),
        resource,
        fetchFn: bounded("refresh_token", TOKEN_DEADLINE_MS, seen),
      });
    } catch (error) {
      throw failure("refresh_token", error, seen.status);
    }
  }

  /**
   * `CONN-03` 3b. A refresh writes only over the row it read; a writer that
   * lost to a concurrent refresh rereads (`rereads` bounds it) and uses the
   * winner's token set. A refused grant marks reconnect-needed over that same
   * row and erases nothing; a loser's refusal of the refresh token the winner
   * rotated marks nothing once the winner has written, and is overwritten by
   * the winner's set when it lands first. A transient failure writes nothing.
   */
  async function tokenFor(userSub: string, rereads: number): Promise<string> {
    const row = await deps.tokens.find(userSub, provider);
    if (row === undefined) throw new RemoteMcpError("connector_not_connected", "No connection exists for this user.");
    if (row.reconnect_needed) throw new RemoteMcpError("connector_reconnect_needed", "The connection needs the user to reconnect.");
    if (row.expires_at > deps.now() + REFRESH_SKEW_MS) return deps.cipher.decrypt(row.access_token, sealedAs(userSub, "access_token"));

    let tokens: OAuthTokens;
    try {
      tokens = await refresh(userSub, row);
    } catch (error) {
      if (!(error instanceof RemoteMcpError && error.code === "connector_reconnect_needed")) throw error;
      const marked = await deps.tokens.replace({ ...row, reconnect_needed: true, updated_at: nextUpdatedAt(row) }, row.updated_at);
      if (marked || rereads === 0) throw error;
      return tokenFor(userSub, rereads - 1);
    }
    const next = await tokenRow(userSub, tokens, row);
    if (await deps.tokens.replace(next, row.updated_at)) return tokens.access_token;
    // A mark over the refresh token this refresh just redeemed is a rotation, not a revocation: the new set replaces it.
    const current = await deps.tokens.find(userSub, provider);
    if (
      current?.reconnect_needed === true &&
      current.refresh_token === row.refresh_token &&
      (await deps.tokens.replace({ ...next, updated_at: nextUpdatedAt(current) }, current.updated_at))
    ) {
      return tokens.access_token;
    }
    if (rereads === 0) throw new RemoteMcpError("connector_unavailable", "The connection changed during the refresh; retry.");
    return tokenFor(userSub, rereads - 1);
  }

  /** One read or refresh per user at a time in this instance; across instances the compare-and-set decides. */
  const inFlight = new Map<string, Promise<string>>();
  function getDelegatedToken(userSub: string): Promise<string> {
    const running = inFlight.get(userSub);
    if (running !== undefined) return running;
    const started = tokenFor(userSub, 1).finally(() => inFlight.delete(userSub));
    inFlight.set(userSub, started);
    return started;
  }

  /** The tool call's transport: its POSTs bounded, and no standalone stream, which one call per session never needs. */
  function mcpFetch(seen: { status?: number }): FetchLike {
    const post = bounded("call_tool", CALL_DEADLINE_MS, seen);
    return async (url, init) => ((init?.method ?? "GET").toUpperCase() === "GET" ? new Response(null, { status: 405 }) : post(url, init));
  }

  return {
    async beginConnection(ctx, redirectUri) {
      requireInteractiveUser(ctx);
      if (!config.redirectUris.includes(redirectUri)) {
        throw new RemoteMcpError("connector_oauth_invalid", "The redirect URI is not one this connector accepts.");
      }
      const { authorizationServerUrl, metadata } = await discover();
      const state = opaqueValue();
      const { authorizationUrl, codeVerifier } = await startAuthorization(authorizationServerUrl, {
        metadata,
        clientInformation,
        redirectUrl: redirectUri,
        scope: config.scopes.join(" "),
        state,
        resource,
      });
      await deps.attempts.save({
        state,
        userSub: ctx.acting_for.sub,
        verifier: codeVerifier,
        redirectUri,
        expiresAt: deps.now() + OAUTH_ATTEMPT_TTL_MS,
      });
      return authorizationUrl;
    },

    async completeConnection(ctx, callback) {
      requireInteractiveUser(ctx);
      const attempt = await deps.attempts.consume(callback.state, ctx.acting_for.sub);
      if (attempt === undefined || attempt.expiresAt <= deps.now()) {
        throw new RemoteMcpError("connector_oauth_invalid", "The OAuth callback state is invalid.");
      }
      const { authorizationServerUrl, metadata } = await discover();
      const seen: { status?: number } = {};
      let tokens: OAuthTokens;
      try {
        tokens = await exchangeAuthorization(authorizationServerUrl, {
          metadata,
          clientInformation,
          authorizationCode: callback.code,
          codeVerifier: attempt.verifier,
          redirectUri: attempt.redirectUri,
          resource,
          fetchFn: bounded("exchange_code", TOKEN_DEADLINE_MS, seen),
        });
      } catch (error) {
        throw failure("exchange_code", error, seen.status);
      }
      await deps.tokens.save(await tokenRow(ctx.acting_for.sub, tokens));
    },

    getDelegatedToken,

    async callTool(userSub, name, input) {
      const tool = Object.hasOwn(config.tools, name) ? config.tools[name] : undefined;
      if (tool === undefined) {
        logFailure("call_tool", undefined);
        throw new RemoteMcpError("connector_tool_refused", "That remote tool is not on this connector's allowlist.");
      }
      const parsed = tool.input.safeParse(input);
      if (!parsed.success) {
        logFailure("call_tool", undefined);
        throw new RemoteMcpError("connector_tool_refused", "The input does not match the tool's schema.");
      }
      const token = await getDelegatedToken(userSub);
      const seen: { status?: number } = {};
      const client = new Client({ name: "remote-mcp-connector", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(resource, {
        fetch: mcpFetch(seen),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      });
      let answer: { content?: unknown; structuredContent?: unknown; isError?: unknown };
      try {
        // The SDK's client transport declares `sessionId` wider than its own `Transport` under `exactOptionalPropertyTypes`.
        await client.connect(transport as Parameters<Client["connect"]>[0]);
        answer = (await client.callTool({ name, arguments: parsed.data as Record<string, unknown> })) as typeof answer;
      } catch (error) {
        throw failure("call_tool", error, seen.status ?? undefined);
      } finally {
        await client.close().catch(() => undefined);
      }
      if (answer.isError === true) {
        logFailure("call_tool", seen.status);
        throw new RemoteMcpError("connector_tool_failed", "The remote tool answered with an error.");
      }
      const text = textOf(answer.content);
      const output = tool.output.safeParse(answer.structuredContent ?? text);
      if (!output.success) {
        logFailure("call_tool", seen.status);
        throw new RemoteMcpError("connector_result_invalid", "The remote tool's answer does not match its output schema.");
      }
      return { output: output.data, text: wrapExternal(config.textTag, text, wrapOptions) } as RemoteMcpToolResult<never>;
    },

    async disconnect(ctx) {
      requireInteractiveUser(ctx);
      const userSub = ctx.acting_for.sub;
      const row = await deps.tokens.find(userSub, provider);
      if (row === undefined) return;
      const seen: { status?: number } = {};
      try {
        const { metadata } = await discover();
        const endpoint = revocationEndpoint(metadata);
        if (endpoint !== undefined) {
          // RFC 7009 §2.1: revoking the refresh token ends the grant; a public client names itself by client_id.
          const response = await bounded("revoke_token", TOKEN_DEADLINE_MS, seen)(endpoint, {
            method: "POST",
            // A redirect would carry the refresh token to a server the metadata never named (`SEC-05`).
            redirect: "manual",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              token: await deps.cipher.decrypt(row.refresh_token, sealedAs(userSub, "refresh_token")),
              token_type_hint: "refresh_token",
              client_id: config.clientId,
            }),
          });
          if (!response.ok) logFailure("revoke_token", response.status);
        }
      } catch (error) {
        // The user withdrew the grant: the row goes whether or not the vendor heard, so the app can no longer act on it.
        failure("revoke_token", error, seen.status);
      }
      await deps.tokens.remove(userSub, provider);
    },

    async connectionStatus(userSub) {
      const row = await deps.tokens.find(userSub, provider);
      if (row === undefined) return "not_connected";
      return row.reconnect_needed ? "reconnect_needed" : "connected";
    },
  };
}

function requireInteractiveUser(ctx: AuthzContext): void {
  if (ctx.principal.type !== "user" || ctx.principal.sub !== ctx.acting_for.sub) {
    throw new RemoteMcpError("connector_oauth_invalid", "A connection requires an interactive kernel user session.");
  }
}

/** OpenID provider metadata types no revocation endpoint, though RFC 8414 §2 lets either kind advertise one. */
function revocationEndpoint(metadata: AuthorizationServerMetadata): string | undefined {
  const endpoint = (metadata as { revocation_endpoint?: unknown }).revocation_endpoint;
  return typeof endpoint === "string" ? endpoint : undefined;
}

function sameUrl(a: string | URL, b: URL): boolean {
  try {
    return new URL(a).href === b.href;
  } catch {
    return false;
  }
}

/** The OAuth error's fixed code (RFC 6749 §5.2), read off the SDK's typed error; never logged or returned. */
function oauthErrorCode(error: unknown): string | undefined {
  const code = typeof error === "object" && error !== null ? (error as { errorCode?: unknown }).errorCode : undefined;
  return typeof code === "string" ? code : undefined;
}

/** 32 random bytes, base64url: the OAuth `state`. */
function opaqueValue(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  return Buffer.from(bytes).toString("base64url");
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => typeof block === "object" && block !== null && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}
