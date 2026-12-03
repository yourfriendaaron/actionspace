/**
 * The Azure managed-identity adapter for the database credential port
 * (`database.ts`): an Azure Database for PostgreSQL server that takes no
 * password, reached with a Microsoft Entra access token minted for the app's
 * managed identity by the platform's identity endpoint (Container Apps and App
 * Service set `IDENTITY_ENDPOINT` and `IDENTITY_HEADER`). Fetched over HTTP;
 * no Azure SDK.
 *
 * - Deadline: the endpoint names the token's expiry (`expires_on`).
 * - Cache: one token, reused until `TOKEN_REFRESH_MARGIN_MS` before it
 *   expires, so opening a connection rarely waits on the endpoint.
 * - Refresh: concurrent opens share one request (`createSingleFlightToken`),
 *   which never outlives its deadline; each attempt is bounded by
 *   `fetchWithDeadline`, and a stalled, throttled or failing endpoint is asked
 *   again once (`ARCH-21b`).
 *
 * SECRET: the identity header can mint tokens for the app's identity, and a
 * token is a database credential; neither is logged nor put in an error
 * (`SEC-05`).
 */

import { OutboundCallFailed, createSingleFlightToken, fetchWithDeadline } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import type { DatabaseConnectionFields, DatabaseCredential, PoolWarmth } from "../../database.js";

/** The Entra audience of an Azure PostgreSQL token in the public cloud; a sovereign cloud passes its own. */
export const DEFAULT_POSTGRES_TOKEN_RESOURCE = "https://ossrdbms-aad.database.windows.net";

/** Where the platform's identity endpoint is, the header that proves colocation, and the token's audience. */
export interface ManagedIdentityCoordinates {
  endpoint: string;
  header: string;
  /** Defaults to `DEFAULT_POSTGRES_TOKEN_RESOURCE`. */
  resource?: string;
}

/** A managed-identity token for PostgreSQL and the epoch milliseconds it expires at, when the endpoint names it. */
export interface PostgresToken {
  token: string;
  expiresAt: number | undefined;
}

/** How long before its expiry a cached token is replaced, so no connection opens on a token about to lapse. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

/** The token and expiry from the managed-identity endpoint's answer; `expires_on` is epoch seconds. */
export function postgresTokenFromBody(body: { access_token?: unknown; expires_on?: unknown }): PostgresToken {
  if (typeof body.access_token !== "string" || body.access_token === "") {
    throw new Error("managed-identity token response carried no access_token");
  }
  const expiresOn = Number(body.expires_on);
  return {
    token: body.access_token,
    expiresAt: Number.isFinite(expiresOn) && expiresOn > 0 ? expiresOn * 1000 : undefined,
  };
}

/**
 * How long one request to the managed-identity endpoint may take, and how many
 * are made. `pg` asks for the password after TCP and TLS, inside the pool's
 * ten-second connection timeout, so two attempts fit with room for the
 * handshake; Azure's own identity SDKs likewise time out and retry this
 * endpoint rather than wait on it.
 */
export const TOKEN_ATTEMPT_TIMEOUT_MS = 3_500;
export const TOKEN_ATTEMPTS = 2;

/** Everything one token request may take, both attempts and the wait between them included. */
export const TOKEN_BUDGET_MS = TOKEN_ATTEMPTS * TOKEN_ATTEMPT_TIMEOUT_MS;

export interface PostgresTokenRequest {
  /** Takes each attempt's `outbound_call_failed` line, target `managed_identity_token`. */
  logger: Logger;
  /** Default `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /** The shared request's deadline; it stops the call. */
  signal?: AbortSignal;
}

/**
 * A GET against the platform's managed-identity endpoint through
 * `fetchWithDeadline`: each attempt bounded by `TOKEN_ATTEMPT_TIMEOUT_MS`,
 * the whole inside `TOKEN_BUDGET_MS`, and no answer, a 429 or a 5xx tried
 * again once. A request with no bound would hold `cachedPostgresToken`'s
 * shared request, and every connection open waiting on it, for as long as the
 * endpoint stalls.
 */
export async function fetchPostgresToken(
  coordinates: ManagedIdentityCoordinates,
  request: PostgresTokenRequest,
): Promise<PostgresToken> {
  const url = new URL(coordinates.endpoint);
  const resource = coordinates.resource ?? DEFAULT_POSTGRES_TOKEN_RESOURCE;
  const target = resource === DEFAULT_POSTGRES_TOKEN_RESOURCE ? "PostgreSQL" : resource;
  url.searchParams.set("resource", resource);
  url.searchParams.set("api-version", "2019-08-01");
  let response: Response;
  try {
    response = await fetchWithDeadline(url, {
      method: "GET",
      headers: { "X-IDENTITY-HEADER": coordinates.header },
      deadlineMs: TOKEN_ATTEMPT_TIMEOUT_MS,
      budget: TOKEN_BUDGET_MS,
      logger: request.logger,
      target: "managed_identity_token",
      ...(request.fetch === undefined ? {} : { fetch: request.fetch }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
  } catch (error) {
    if (!(error instanceof OutboundCallFailed)) throw error;
    throw new Error(
      `managed-identity token request gave no answer in ${String(error.attempts)} attempts; the app cannot authenticate to ${target}`,
      { cause: error },
    );
  }
  if (response.ok) {
    return postgresTokenFromBody((await response.json()) as { access_token?: unknown; expires_on?: unknown });
  }
  // The status, never the body: an error body may carry a token (`SEC-05`).
  throw new Error(
    `managed-identity token request failed with ${String(response.status)}; the app cannot authenticate to ${target}`,
  );
}

/**
 * The pool's per-connection `password` function: one token, reused until
 * `TOKEN_REFRESH_MARGIN_MS` before it expires, so opening a connection rarely
 * waits on the identity endpoint, whose occasional stall would otherwise spend
 * the pool's connection timeout. Concurrent opens share one request, which
 * `TOKEN_BUDGET_MS` bounds (`createSingleFlightToken`); a failed request or a
 * token with no expiry is not kept.
 */
export function cachedPostgresToken(
  fetchToken: (signal: AbortSignal) => Promise<PostgresToken>,
  now: () => number = Date.now,
): () => Promise<string> {
  return createSingleFlightToken({
    fetch: async (signal) => {
      const fresh = await fetchToken(signal);
      // No expiry: held as already lapsed, so the next open asks afresh.
      return { value: fresh.token, expiresAtMs: fresh.expiresAt ?? 0 };
    },
    deadlineMs: TOKEN_BUDGET_MS,
    marginMs: TOKEN_REFRESH_MARGIN_MS,
    now,
  });
}

/**
 * Keeps a connection warm: the pool never drops below one, and an idle one
 * beyond it lives two minutes, so steady traffic and the once-a-minute jobs
 * reuse a connection instead of paying a token fetch and a TLS handshake per
 * call. TCP keepalive from one minute keeps the held connection inside Azure's
 * four-minute idle drop on outbound connections. The composition passes it as
 * the pool's warmth.
 */
export const POOL_WARMTH = {
  min: 1,
  idleTimeoutMillis: 120_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 60_000,
} as const satisfies PoolWarmth;

/**
 * Explicit pool fields for the managed-identity branch. node-postgres#2513: a
 * `connectionString` with no password overwrites a `password` function with
 * `undefined`, so the token callback never runs. `rejectUnauthorized: true`
 * matches pg's `sslmode=require` behaviour.
 */
export function connectionFields(url: string): {
  host: string;
  port: number;
  user: string;
  database: string;
  ssl: false | { rejectUnauthorized: boolean };
} {
  const parsed = new URL(url);
  const sslmode = parsed.searchParams.get("sslmode") ?? "require";
  return {
    host: parsed.hostname,
    port: parsed.port === "" ? 5432 : Number(parsed.port),
    user: decodeURIComponent(parsed.username),
    database: decodeURIComponent(parsed.pathname.replace(/^\//, "")),
    ssl: sslmode === "disable" ? false : { rejectUnauthorized: true },
  };
}

/**
 * The credential: the URL's coordinates as fields (it carries no password),
 * and one cached token per pool, its requests logged on the pool's logger.
 */
export function createManagedIdentityCredential(
  coordinates: ManagedIdentityCoordinates,
  fetchImpl?: typeof globalThis.fetch,
): DatabaseCredential {
  return {
    connection(url: string, logger: Logger): DatabaseConnectionFields {
      const fetchToken = (signal: AbortSignal): Promise<PostgresToken> =>
        fetchPostgresToken(coordinates, { logger, signal, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) });
      return { ...connectionFields(url), password: cachedPostgresToken(fetchToken) };
    },
  };
}
