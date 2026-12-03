/**
 * Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document,
 * the MCP 2026-07-28 authorization revision): a client whose `client_id` is
 * an HTTPS URL on an allowlisted origin is known by the JSON document at that
 * URL, beside the pre-registered clients (`MCP-21` allows both).
 *
 * The allowlist is the composition's (`ClientMetadataConfig`), empty by
 * default: an empty list leaves every client lookup, the metadata and the
 * token endpoint exactly as they are for pre-registered clients.
 *
 * Each client is its own `kernel.app` row, kind `metadata`, whose id and
 * name are the document's URL (`metadataClientRow`): consent, codes and
 * refresh tokens name it, and an audit row names which client acted. The
 * serving process writes that row as the runtime role, whose row policies
 * admit only a metadata row with no secret.
 *
 * The allowlist entries, never the document, decide how far the client
 * reaches. An origin may carry several entries, one per app, each naming the
 * one audience a client may target there and its issuance ceiling
 * (`JWT-17`); an entry with `client_ids` admits only those exact URLs. The
 * request's RFC 8707 `resource` picks the entry (`entryForAudience`), so
 * one published client reaches each app it is allowlisted for, and its
 * codes, refresh families and approved scopes stay bound to that app.
 * The document gives what the client says of itself: its name
 * for the consent page, its exact redirect URIs (`JWT-16`) and how it
 * authenticates at `/token` (`none` or `private_key_jwt`; a shared secret is
 * impossible by construction).
 *
 * Consent is bound to the document: the approval stores the document's
 * fingerprint (`kernel.consent.client_metadata_fingerprint`), and a document
 * whose fingerprint differs finds no approval and shows the consent page
 * again.
 *
 * SECURITY: every fetch goes through `pinnedGet` (`client-metadata-fetch.ts`);
 * fetches are limited per origin through the kernel's admit log, so a burst of
 * unknown URLs on one origin cannot turn the kernel into a request generator;
 * each fetch's outcome is handed to the composition's audit sink. A document
 * that fails any check is never cached, and a refusal's description is a fixed
 * literal (`ERR-07`).
 *
 * No document or key set answers past its freshness: `/authorize`'s consent
 * and `/token`'s authentication read only a fresh one, so a key the client has
 * rotated out stops verifying when its document's freshness ends. Revalidating
 * a document this process already validated spends the client's own window
 * alone, never its origin's shared ceiling: a burst of other URLs on the
 * origin, from any caller, cannot lock a known client out, and the client's
 * own window is spent only by fetches of its one URL, which its freshness
 * bounds. With that window spent, the answer is `ClientMetadataThrottled`.
 */

import { createHash } from "node:crypto";
import type { AuditEnvelope, Logger, RateLimiter } from "@yourfriendaaron/capability";
import { fitAuditResourceId, resourceTypes } from "@yourfriendaaron/capability";
import { OAuthError } from "./oauth.js";
import { PinnedFetchRefused, pinnedGet, systemResolver } from "./client-metadata-fetch.js";
import type { FetchRefusalReason, HostResolver, ResolvedAddress } from "./client-metadata-fetch.js";
import type { ClientRow, ClientStore } from "../db/identity/protocol.js";
import { kernelIdentity } from "../identity/policy.js";
import { MAX_REDIRECT_URIS, isRegistrableRedirect } from "./redirect-uri.js";
import { resourceByName, resourceByPair, resourceForAudience, sameResource } from "../identity/resources.js";

/**
 * One allowlist entry: an origin, one app on it, and how far a client whose
 * document the origin serves may reach that app. An origin may carry one
 * entry per app; no two entries name the same origin and resource.
 */
export interface ClientMetadataOrigin {
  /** `https://host[:port]`, exactly as `URL.origin` writes it. */
  origin: string;
  /**
   * The exact `client_id` URLs this entry admits, each on `origin`. Absent,
   * any path on the origin is a client; present, no other URL on the origin
   * is fetched for this entry.
   */
  client_ids?: readonly string[];
  /** The app whose grants bound the client's tokens: a manifest app name. */
  resource: string;
  /** The one listed audience of that app the client may target, such as its `/mcp`. */
  audience: string;
  /**
   * The client's issuance ceiling (`JWT-17`): scopes of `resource`'s group.
   * A token carries no more, and no more than the person holds.
   */
  scopes: readonly string[];
  /**
   * Whether this entry's clients may sign a person in to the app with an
   * identity assertion from the kernel's trusted issuer
   * (`protocol/identity-assertion.ts`), with no consent page: the operator's
   * opt-in stands in for each person's approval. Absent or false: refused.
   */
  identity_assertion?: boolean;
}

export interface ClientMetadataConfig {
  /** Empty (the default): no client is known by a metadata document. */
  origins: readonly ClientMetadataOrigin[];
  /** A document's byte cap; the draft recommends 5 KB. */
  maxDocumentBytes?: number;
  /** A `jwks_uri` key set's byte cap. */
  maxKeySetBytes?: number;
  /** The deadline of one fetch, resolution to last byte. */
  timeoutMs?: number;
  /** The longest a document is reused, whatever its `Cache-Control` says. */
  cacheCeilingSeconds?: number;
  /** How long a document with no `max-age` is reused, within the ceiling. */
  defaultCacheSeconds?: number;
  /** Fetches per origin, in the limiter's `<n>/<unit>,...` form: the ceiling over all its clients. */
  fetchLimit?: string;
  /** Fetches per client_id URL, under the origin's ceiling, so one client cannot spend its origin's window. */
  clientFetchLimit?: string;
  /** How many documents the cache holds before it drops the oldest. */
  maxCachedDocuments?: number;
}

export const DEFAULT_CLIENT_METADATA_LIMITS = Object.freeze({
  maxDocumentBytes: 5 * 1024,
  maxKeySetBytes: 64 * 1024,
  timeoutMs: 5_000,
  cacheCeilingSeconds: 60 * 60,
  defaultCacheSeconds: 5 * 60,
  fetchLimit: "30/minute,300/hour",
  clientFetchLimit: "6/minute,60/hour",
  maxCachedDocuments: 1_000,
});

/** The admit log's `capability` value for the per-origin fetch rows (no registry name has a `.`). */
export const CLIENT_METADATA_FETCH_LIMIT_KEY = "kernel.client_metadata_fetch";

/** The admit log's `capability` value for the per-client_id fetch rows. */
export const CLIENT_METADATA_CLIENT_FETCH_LIMIT_KEY = "kernel.client_metadata_fetch_client";

/** True when the composition allowlists at least one origin. */
export function clientMetadataEnabled(config: ClientMetadataConfig | undefined): boolean {
  return config !== undefined && config.origins.length > 0;
}

/** Why a metadata client was refused: a fixed code for the audit row and the tests. */
export type ClientMetadataRefusalReason =
  | FetchRefusalReason
  | "malformed_client_id"
  | "not_allowlisted"
  | "malformed_document"
  | "client_id_mismatch"
  | "auth_method"
  | "client_id_taken";

const REFUSAL_DESCRIPTIONS: Readonly<Record<ClientMetadataRefusalReason, string>> = {
  not_https: "The client_id metadata document must be served over HTTPS.",
  malformed_client_id: "The client_id is not a valid client metadata document URL.",
  not_allowlisted: "The client_id is not on an allowlisted origin.",
  resolve_failed: "The client metadata document's host could not be resolved.",
  special_use_address: "The client metadata document's host resolves to a non-public address.",
  connect_failed: "The client metadata document could not be fetched.",
  redirect: "The client metadata document answered with a redirect.",
  http_status: "The client metadata document could not be fetched.",
  content_type: "The client metadata document is not JSON.",
  oversize: "The client metadata document is too large.",
  timeout: "The client metadata document took too long to fetch.",
  malformed_document: "The client metadata document is not valid.",
  client_id_mismatch: "The client metadata document names another client_id.",
  auth_method: "The client metadata document names an unsupported authentication method.",
  client_id_taken: "The client_id is held by a registered client.",
};

/**
 * A client known by its metadata document was refused. `unauthorized_client`
 * at `/authorize`, where the surface shows it as a body and never redirects
 * (RFC 6749 §4.1.2.1); the token endpoint answers `invalid_client`.
 */
export class ClientMetadataRefused extends OAuthError {
  readonly reason: ClientMetadataRefusalReason;

  constructor(reason: ClientMetadataRefusalReason) {
    super("unauthorized_client", REFUSAL_DESCRIPTIONS[reason]);
    this.name = "ClientMetadataRefused";
    this.reason = reason;
  }
}

/**
 * A spent fetch window, the origin's or the client's own: no fresh document
 * can be read, so nothing is decided on one. `temporarily_unavailable` with
 * `Retry-After`: `429` at `/authorize`, as `AuthorizeThrottled` is, and `503`
 * at `/token` and `/revoke`, where the wait is the kernel's, not the caller's.
 */
export class ClientMetadataThrottled extends OAuthError {
  /** Which window refused: the origin's shared ceiling or the client's own. */
  readonly window: "origin" | "client";
  readonly retryAfterSeconds: number;

  constructor(window: "origin" | "client", retryAfterSeconds: number) {
    super(
      "temporarily_unavailable",
      window === "origin"
        ? "Too many client metadata fetches for this origin; retry later."
        : "Too many client metadata fetches for this client; retry later.",
    );
    this.name = "ClientMetadataThrottled";
    this.window = window;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** What a validated document says, with what its origin's allowlist entry grants. */
export interface MetadataClient {
  /** The document's URL, which is its `client_id` and its `kernel.app` id. */
  clientId: string;
  origin: string;
  /**
   * The allowlist entries that admit this client, in configuration order:
   * one per app it may reach. The request's resource picks one
   * (`entryForAudience`).
   */
  entries: readonly ClientMetadataOrigin[];
  /** `client_name`, or the URL's host when the document names none (the draft's §6.4). */
  clientName: string;
  /** The URL's host, which the consent page shows beside the name (§6.4). */
  host: string;
  redirectUris: readonly string[];
  authMethod: "none" | "private_key_jwt";
  /** The one algorithm a `private_key_jwt` assertion may be signed with. */
  signingAlg: string;
  jwks: { keys: readonly Record<string, unknown>[] } | undefined;
  jwksUri: string | undefined;
  /** SHA-256 of the document's canonical JSON. */
  fingerprint: string;
}

/** One fetch, as the composition's audit sink receives it. */
export interface ClientMetadataFetchOutcome {
  /** Which surface made the fetch (`AUD-06b`): the consent page or the token endpoint. */
  surface?: "ui" | "rest";
  /** The URL fetched: the `client_id`, or the document's `jwks_uri`. */
  url: string;
  clientId: string;
  origin: string;
  document: "client_metadata" | "key_set";
  result: "fetched" | "refused" | "throttled";
  reason?: ClientMetadataRefusalReason;
  /** Which window refused, when `result` is `throttled`. */
  throttledWindow?: "origin" | "client";
  fingerprint?: string;
}

/** `correlationId` is the request's, when the surface has one. */
export type ClientMetadataAuditSink = (outcome: ClientMetadataFetchOutcome, correlationId?: string) => Promise<void>;

/** What the authorize and token flows take: the process-wide resolver and this request's audit sink. */
export interface ClientMetadataAccess {
  resolver: ClientMetadataResolver;
  /** Called once per fetch attempt, never for a cache hit. */
  record?: ClientMetadataAuditSink;
}

export interface ClientMetadataResolver {
  readonly config: ClientMetadataConfig;
  /** True when the id has the shape of a URL (`<scheme>://`), so it is read as a document's, whether or not it is allowed. */
  isMetadataClientId(clientId: string): boolean;
  /**
   * The checks that need no fetch: the URL's shape and its origin on the
   * allowlist. What `/authorize` runs before sign-in, where nothing is fetched.
   */
  check(clientId: string): void;
  /** The validated document for `clientId`, fresh from the cache or from one fetch. */
  resolve(clientId: string, record?: ClientMetadataAuditSink): Promise<MetadataClient>;
  /** The key set a `private_key_jwt` document names, inline or from its `jwks_uri`. */
  keySet(client: MetadataClient, record?: ClientMetadataAuditSink): Promise<{ keys: Record<string, unknown>[] }>;
}

export interface ClientMetadataResolverOptions {
  /** The kernel's admit log, as `/authorize`'s limits take it. */
  limiter: RateLimiter;
  /** Takes each fetch's `outbound_call_failed` line (`ARCH-21b`). */
  logger: Logger;
  /** Defaults to the system resolver. */
  resolve?: HostResolver;
  /** Tests only: trust anchors for a fixture's certificate. */
  ca?: string | Buffer;
  /** Tests only: see `PinnedFetchOptions.testDial`. */
  testDial?: (pinned: ResolvedAddress) => ResolvedAddress;
  now?: () => Date;
}

/** `API-17`'s wait when the limiter names none. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;

/** The algorithms a `private_key_jwt` document may name: asymmetric only. */
export const CLIENT_ASSERTION_ALGORITHMS: readonly string[] = ["RS256", "PS256", "ES256", "EdDSA"];

/**
 * The longest `client_id` URL accepted: the id becomes the client's row id, a
 * token's `sub` and an audit row's principal, which holds 128 characters.
 */
export const MAX_METADATA_CLIENT_ID_LENGTH = 128;

/**
 * The draft's §3 rules on the URL, and a canonical spelling: the id must be
 * exactly what `URL` writes for it, so two spellings of one URL are never two
 * clients and the document's `client_id` compares by simple string equality.
 */
export function parseMetadataClientId(clientId: string): URL {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw new ClientMetadataRefused("malformed_client_id");
  }
  if (url.protocol !== "https:") throw new ClientMetadataRefused("not_https");
  if (
    url.href !== clientId ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    clientId.includes("#") ||
    url.search !== "" ||
    url.pathname === "/" ||
    clientId.length > MAX_METADATA_CLIENT_ID_LENGTH ||
    /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(url.pathname)
  ) {
    throw new ClientMetadataRefused("malformed_client_id");
  }
  return url;
}

function checkOrigins(origins: readonly ClientMetadataOrigin[]): Map<string, readonly ClientMetadataOrigin[]> {
  const byOrigin = new Map<string, ClientMetadataOrigin[]>();
  for (const entry of origins) {
    let parsed: URL;
    try {
      parsed = new URL(entry.origin);
    } catch {
      throw new Error("client metadata configuration: an allowlisted origin is not a URL");
    }
    if (parsed.protocol !== "https:" || parsed.origin !== entry.origin) {
      throw new Error("client metadata configuration: an allowlisted origin must be an exact https origin");
    }
    if (resourceByPair(entry.resource, entry.audience) === undefined) {
      throw new Error("client metadata configuration: an allowlisted origin names no listed resource and audience");
    }
    const group = kernelIdentity().scopesForApp(entry.resource);
    if (
      !Array.isArray(entry.scopes) ||
      entry.scopes.length === 0 ||
      !entry.scopes.every((scope) => typeof scope === "string" && group.includes(scope))
    ) {
      throw new Error("client metadata configuration: an allowlisted origin's scopes must be its resource's");
    }
    if (entry.identity_assertion !== undefined && typeof entry.identity_assertion !== "boolean") {
      throw new Error("client metadata configuration: an entry's identity_assertion, when given, is true or false");
    }
    const clientIds = entry.client_ids;
    if (clientIds !== undefined) {
      if (!Array.isArray(clientIds) || clientIds.length === 0) {
        throw new Error("client metadata configuration: an entry's client_ids, when given, names at least one URL");
      }
      for (const clientId of clientIds) {
        let url: URL;
        try {
          url = parseMetadataClientId(clientId);
        } catch {
          throw new Error("client metadata configuration: an entry's client_ids must each be a valid client_id URL");
        }
        if (url.origin !== entry.origin) {
          throw new Error("client metadata configuration: an entry's client_ids must each be on its origin");
        }
      }
    }
    const listed = byOrigin.get(entry.origin) ?? [];
    if (listed.some((other) => other.resource === entry.resource)) {
      throw new Error("client metadata configuration: an origin names the same resource twice");
    }
    // An entry with no client_ids admits every path on the origin, which
    // would undo the exact ids its neighbours name.
    if (listed.some((other) => (other.client_ids === undefined) !== (clientIds === undefined))) {
      throw new Error("client metadata configuration: an origin's entries all name client_ids, or none does");
    }
    listed.push(
      Object.freeze({
        ...entry,
        scopes: Object.freeze([...entry.scopes]),
        ...(clientIds === undefined ? {} : { client_ids: Object.freeze([...clientIds]) }),
      }),
    );
    byOrigin.set(entry.origin, listed);
  }
  return byOrigin;
}

/**
 * The entry a request's RFC 8707 `resource` picks among those admitting the
 * client (`JWT-16`): the one whose audience it names. With no resource, the
 * only entry, or `invalid_target` when there are several, since the app the
 * client means cannot be told. A resource no entry names is `invalid_target`.
 */
export function entryForAudience(
  client: Pick<MetadataClient, "entries">,
  resource: string | undefined,
): ClientMetadataOrigin {
  if (resource === undefined || resource === "") {
    const only = client.entries.length === 1 ? client.entries[0] : undefined;
    if (only !== undefined) return only;
    throw new OAuthError("invalid_target", "The resource parameter must name the app this client is for.");
  }
  const entry = client.entries.find((candidate) => sameResource(candidate.audience, resource));
  if (entry === undefined || resourceForAudience(resource) === undefined) {
    throw new OAuthError("invalid_target", "The client may not request a token for that resource.");
  }
  return entry;
}

/** Sorted keys at every depth, so one document has one fingerprint however it is spelled. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** No control or format characters, bounded: the name is shown to a person and audited. */
function displayable(value: string): boolean {
  return value.trim() !== "" && value.length <= 200 && !/[\p{Cc}\p{Cf}]/u.test(value);
}

/** The draft's §4.1 and the kernel's own rules; `url` is the parsed, allowlisted client id. */
export function validateMetadataDocument(
  body: Buffer,
  url: URL,
  entries: readonly ClientMetadataOrigin[],
): MetadataClient {
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new ClientMetadataRefused("malformed_document");
  }
  if (document === null || typeof document !== "object" || Array.isArray(document)) {
    throw new ClientMetadataRefused("malformed_document");
  }
  const fields = document as Record<string, unknown>;
  if (fields["client_id"] !== url.href) throw new ClientMetadataRefused("client_id_mismatch");
  // §4.1: no shared secret can exist between the two.
  if ("client_secret" in fields || "client_secret_expires_at" in fields) {
    throw new ClientMetadataRefused("auth_method");
  }
  const method = fields["token_endpoint_auth_method"] ?? "none";
  if (method !== "none" && method !== "private_key_jwt") throw new ClientMetadataRefused("auth_method");

  const redirectUris = fields["redirect_uris"];
  if (
    !isStringArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.length > MAX_REDIRECT_URIS ||
    // The rule a registered client's redirects meet: HTTPS, or http on a loopback host.
    !redirectUris.every(isRegistrableRedirect)
  ) {
    throw new ClientMetadataRefused("malformed_document");
  }
  const name = fields["client_name"];
  if (name !== undefined && (typeof name !== "string" || !displayable(name))) {
    throw new ClientMetadataRefused("malformed_document");
  }
  const grantTypes = fields["grant_types"];
  if (grantTypes !== undefined && (!isStringArray(grantTypes) || !grantTypes.includes("authorization_code"))) {
    throw new ClientMetadataRefused("malformed_document");
  }
  const responseTypes = fields["response_types"];
  if (responseTypes !== undefined && (!isStringArray(responseTypes) || !responseTypes.includes("code"))) {
    throw new ClientMetadataRefused("malformed_document");
  }

  let signingAlg = "RS256";
  let jwks: MetadataClient["jwks"];
  let jwksUri: string | undefined;
  if (method === "private_key_jwt") {
    const alg = fields["token_endpoint_auth_signing_alg"] ?? "RS256";
    if (typeof alg !== "string" || !CLIENT_ASSERTION_ALGORITHMS.includes(alg)) {
      throw new ClientMetadataRefused("auth_method");
    }
    signingAlg = alg;
    const inline = fields["jwks"];
    const uri = fields["jwks_uri"];
    // Exactly one key source (RFC 7591 §2).
    if ((inline === undefined) === (uri === undefined)) throw new ClientMetadataRefused("malformed_document");
    if (inline !== undefined) {
      const keys = (inline as { keys?: unknown } | null)?.keys;
      if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key) => key !== null && typeof key === "object")) {
        throw new ClientMetadataRefused("malformed_document");
      }
      jwks = { keys: keys as Record<string, unknown>[] };
    } else {
      // The key set is fetched under the same rules, from the document's own origin only.
      if (typeof uri !== "string") throw new ClientMetadataRefused("malformed_document");
      let parsed: URL;
      try {
        parsed = new URL(uri);
      } catch {
        throw new ClientMetadataRefused("malformed_document");
      }
      if (parsed.protocol !== "https:" || parsed.origin !== url.origin || parsed.hash !== "") {
        throw new ClientMetadataRefused("malformed_document");
      }
      jwksUri = parsed.href;
    }
  }

  return Object.freeze({
    clientId: url.href,
    origin: url.origin,
    entries,
    clientName: typeof name === "string" ? name : url.host,
    host: url.host,
    redirectUris: Object.freeze([...redirectUris]),
    authMethod: method,
    signingAlg,
    jwks,
    jwksUri,
    fingerprint: createHash("sha256").update(canonicalJson(document), "utf8").digest("hex"),
  });
}

/**
 * RFC 9111 freshness, bounded: `no-store` or `no-cache` is not reused,
 * `max-age` is honoured up to the ceiling, and a response with neither is
 * reused for the default.
 */
export function freshnessSeconds(
  cacheControl: string | undefined,
  limits: { cacheCeilingSeconds: number; defaultCacheSeconds: number },
): number {
  const directives = (cacheControl ?? "")
    .toLowerCase()
    .split(",")
    .map((part) => part.trim());
  if (directives.includes("no-store") || directives.includes("no-cache")) return 0;
  const maxAge = directives.find((part) => part.startsWith("max-age="));
  const seconds = maxAge === undefined ? limits.defaultCacheSeconds : Number(maxAge.slice("max-age=".length));
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(Math.floor(seconds), limits.cacheCeilingSeconds);
}

/**
 * A validated value and the end of its freshness. Past `expiresAt` the value
 * never answers; the entry stays only to mark the key as one this process
 * validated, whose revalidation spends the client's own window alone.
 */
interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/** The process-wide resolver: one per kernel, built at composition. */
export function createClientMetadataResolver(
  config: ClientMetadataConfig,
  options: ClientMetadataResolverOptions,
): ClientMetadataResolver {
  const allowlist = checkOrigins(config.origins);
  const limits = {
    maxDocumentBytes: config.maxDocumentBytes ?? DEFAULT_CLIENT_METADATA_LIMITS.maxDocumentBytes,
    maxKeySetBytes: config.maxKeySetBytes ?? DEFAULT_CLIENT_METADATA_LIMITS.maxKeySetBytes,
    timeoutMs: config.timeoutMs ?? DEFAULT_CLIENT_METADATA_LIMITS.timeoutMs,
    cacheCeilingSeconds: config.cacheCeilingSeconds ?? DEFAULT_CLIENT_METADATA_LIMITS.cacheCeilingSeconds,
    defaultCacheSeconds: config.defaultCacheSeconds ?? DEFAULT_CLIENT_METADATA_LIMITS.defaultCacheSeconds,
    fetchLimit: config.fetchLimit ?? DEFAULT_CLIENT_METADATA_LIMITS.fetchLimit,
    clientFetchLimit: config.clientFetchLimit ?? DEFAULT_CLIENT_METADATA_LIMITS.clientFetchLimit,
    maxCachedDocuments: config.maxCachedDocuments ?? DEFAULT_CLIENT_METADATA_LIMITS.maxCachedDocuments,
  };
  const now = () => (options.now ?? (() => new Date()))().getTime();
  const documents = new Map<string, CacheEntry<MetadataClient>>();
  const keySets = new Map<string, CacheEntry<{ keys: Record<string, unknown>[] }>>();
  const inFlight = new Map<string, Promise<MetadataClient>>();
  const keySetsInFlight = new Map<string, Promise<{ keys: Record<string, unknown>[] }>>();

  /**
   * Holds a loaded value for its freshness. A freshness of zero keeps
   * nothing, so a `no-store` document is never known past its read.
   */
  function remember<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, seconds: number): void {
    cache.delete(key);
    if (seconds <= 0) return;
    while (cache.size >= limits.maxCachedDocuments) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(key, { value, expiresAt: now() + seconds * 1000 });
  }

  /** The entry's value while it is fresh; past its freshness, nothing. */
  function fresh<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
    const entry = cache.get(key);
    return entry !== undefined && entry.expiresAt > now() ? entry.value : undefined;
  }

  /**
   * One cached read: a fresh entry answers, a load already running is shared,
   * and only a true miss loads. Concurrent misses share one fetch, so one
   * window spend and one audit row, never one per caller. The load is told
   * whether the key is one this process validated (`known`), and names its
   * own freshness. A refused load forgets the key; a throttled one keeps it.
   */
  function memo<T>(
    cache: Map<string, CacheEntry<T>>,
    pending: Map<string, Promise<T>>,
    key: string,
    load: (known: boolean) => Promise<{ value: T; seconds: number }>,
  ): Promise<T> {
    const hit = fresh(cache, key);
    if (hit !== undefined) return Promise.resolve(hit);
    const shared = pending.get(key);
    if (shared !== undefined) return shared;
    const work = load(cache.has(key))
      .then(({ value, seconds }) => {
        remember(cache, key, value, seconds);
        return value;
      })
      .catch((error: unknown) => {
        if (error instanceof ClientMetadataRefused) cache.delete(key);
        throw error;
      })
      .finally(() => pending.delete(key));
    pending.set(key, work);
    return work;
  }

  /** One admitted fetch, its outcome recorded whatever it is. */
  async function fetchRecorded(
    target: URL,
    maxBytes: number,
    base: Omit<ClientMetadataFetchOutcome, "result" | "reason" | "fingerprint">,
    record: ClientMetadataAuditSink | undefined,
    known: boolean,
  ): Promise<{ body: Buffer; cacheControl: string | undefined }> {
    // The client's own window first, so a client past it spends none of its origin's.
    // Keyed on the pair (origin, client id): one client's fetches never count
    // against another client's window on the same origin.
    const ownWindow = await options.limiter.take({
      capability: CLIENT_METADATA_CLIENT_FETCH_LIMIT_KEY,
      principalSub: `${base.origin}|${base.clientId}`,
      limit: limits.clientFetchLimit,
    });
    // A revalidation of what this process validated adds no new URL, so the
    // origin's ceiling, which bounds new URLs, is not spent and cannot refuse it.
    const taken = ownWindow.allowed && !known
      ? await options.limiter.take({
          capability: CLIENT_METADATA_FETCH_LIMIT_KEY,
          principalSub: base.origin,
          limit: limits.fetchLimit,
        })
      : ownWindow;
    if (!taken.allowed) {
      // The window that refused is named, in the row and the answer alike.
      const window: "origin" | "client" = taken === ownWindow ? "client" : "origin";
      await record?.({ ...base, result: "throttled", throttledWindow: window });
      throw new ClientMetadataThrottled(window, taken.retry_after_seconds ?? DEFAULT_RETRY_AFTER_SECONDS);
    }
    try {
      return await pinnedGet(target, {
        maxBytes,
        timeoutMs: limits.timeoutMs,
        resolve: options.resolve ?? systemResolver,
        logger: options.logger,
        ...(options.ca === undefined ? {} : { ca: options.ca }),
        ...(options.testDial === undefined ? {} : { testDial: options.testDial }),
      });
    } catch (error) {
      if (!(error instanceof PinnedFetchRefused)) throw error;
      await record?.({ ...base, result: "refused", reason: error.reason });
      throw new ClientMetadataRefused(error.reason);
    }
  }

  async function fetchDocument(
    url: URL,
    entries: readonly ClientMetadataOrigin[],
    record: ClientMetadataAuditSink | undefined,
    known: boolean,
  ): Promise<{ value: MetadataClient; seconds: number }> {
    const base = {
      url: url.href,
      clientId: url.href,
      origin: url.origin,
      document: "client_metadata",
    } as const;
    const fetched = await fetchRecorded(url, limits.maxDocumentBytes, base, record, known);
    let client: MetadataClient;
    try {
      client = validateMetadataDocument(fetched.body, url, entries);
    } catch (error) {
      if (error instanceof ClientMetadataRefused) {
        await record?.({ ...base, result: "refused", reason: error.reason });
      }
      throw error;
    }
    await record?.({ ...base, result: "fetched", fingerprint: client.fingerprint });
    return { value: client, seconds: freshnessSeconds(fetched.cacheControl, limits) };
  }

  /**
   * The entries on the URL's origin that admit it: every entry with no
   * `client_ids`, and each whose list names it exactly. None is
   * `not_allowlisted`, decided before anything is fetched.
   */
  function allowedFor(clientId: string): { url: URL; entries: readonly ClientMetadataOrigin[] } {
    const url = parseMetadataClientId(clientId);
    const entries = (allowlist.get(url.origin) ?? []).filter(
      (entry) => entry.client_ids === undefined || entry.client_ids.includes(url.href),
    );
    if (entries.length === 0) throw new ClientMetadataRefused("not_allowlisted");
    return { url, entries: Object.freeze(entries) };
  }

  async function fetchKeySet(
    client: MetadataClient,
    jwksUri: string,
    record: ClientMetadataAuditSink | undefined,
    known: boolean,
  ): Promise<{ value: { keys: Record<string, unknown>[] }; seconds: number }> {
    const base = {
      url: jwksUri,
      clientId: client.clientId,
      origin: client.origin,
      document: "key_set",
    } as const;
    const fetched = await fetchRecorded(new URL(jwksUri), limits.maxKeySetBytes, base, record, known);
    let keys: unknown;
    try {
      keys = (JSON.parse(fetched.body.toString("utf8")) as { keys?: unknown }).keys;
    } catch {
      keys = undefined;
    }
    if (!Array.isArray(keys) || !keys.every((item) => item !== null && typeof item === "object")) {
      await record?.({ ...base, result: "refused", reason: "malformed_document" });
      throw new ClientMetadataRefused("malformed_document");
    }
    await record?.({ ...base, result: "fetched" });
    return {
      value: { keys: keys as Record<string, unknown>[] },
      seconds: freshnessSeconds(fetched.cacheControl, limits),
    };
  }

  return {
    config,
    isMetadataClientId: (clientId) => /^[a-z][a-z0-9+.-]*:\/\//i.test(clientId),
    check(clientId) {
      allowedFor(clientId);
    },
    async resolve(clientId, record) {
      const { url, entries } = allowedFor(clientId);
      return memo(documents, inFlight, url.href, (known) => fetchDocument(url, entries, record, known));
    },
    async keySet(client, record) {
      if (client.jwks !== undefined) return { keys: [...client.jwks.keys] };
      const jwksUri = client.jwksUri;
      if (jwksUri === undefined) throw new ClientMetadataRefused("auth_method");
      // A key set is cached under the document's fingerprint and its URI, so a
      // changed document does not inherit the old keys.
      return memo(keySets, keySetsInFlight, `${client.fingerprint}|${jwksUri}`, (known) =>
        fetchKeySet(client, jwksUri, record, known),
      );
    },
  };
}

/** A client row with, for a metadata client, the document it is known by. */
export type MetadataClientRow = ClientRow & { metadata: MetadataClient };

/**
 * As a connector's row does, the row carries an app's primary audience: its
 * first entry's, so the row is stable whichever app a request targets. The
 * target is the entry the request's resource picks, never the row's.
 */
function rowAudience(client: MetadataClient): string {
  const first = client.entries[0]!;
  return resourceByName(first.resource)?.audience ?? first.audience;
}

function sameRow(row: ClientRow, client: MetadataClient): boolean {
  return (
    row.kind === "metadata" &&
    row.audience === rowAudience(client) &&
    row.redirectUris.length === client.redirectUris.length &&
    row.redirectUris.every((uri, index) => uri === client.redirectUris[index])
  );
}

/**
 * The client's own `kernel.app` row as its document now reads: read, and
 * written only when it is missing or the document moved its redirect list or
 * its origin's audience. `existing` is the row the caller already read, if any.
 * An id a registered client holds is refused, never written.
 */
export async function metadataClientRow(
  clients: Pick<ClientStore, "upsertMetadataClient">,
  existing: ClientRow | undefined,
  client: MetadataClient,
): Promise<MetadataClientRow> {
  if (existing !== undefined && existing.kind !== "metadata") throw new ClientMetadataRefused("client_id_taken");
  const row =
    existing !== undefined && sameRow(existing, client)
      ? existing
      : await clients.upsertMetadataClient({
          id: client.clientId,
          audience: rowAudience(client),
          redirectUris: client.redirectUris,
        });
  if (row === undefined) throw new ClientMetadataRefused("client_id_taken");
  return { ...row, redirectUris: [...client.redirectUris], metadata: client };
}

/** The audit action for a metadata fetch: pre-authentication, so its token id is null (`AUD-06` 6d). */
export const CLIENT_METADATA_FETCH_ACTION = "kernel.fetch_client_metadata";

const clientMetadataResources = resourceTypes("kernel", "client_metadata");

const TRANSPORT_FAILURES: ReadonlySet<ClientMetadataRefusalReason> = new Set([
  "resolve_failed",
  "connect_failed",
  "http_status",
  "timeout",
]);

export interface ClientMetadataFetchRow {
  id: string;
  ts: string;
  app: string;
  build_stamp: string;
  requestId: string;
  correlationId: string;
  outcome: ClientMetadataFetchOutcome;
}

/**
 * The audit row for one fetch. The principal is the client, by its URL; the
 * resource is the URL fetched, or its digest when it is longer than the log
 * holds. A transport failure is `error`, a policy refusal or a spent window
 * `denied`.
 */
export function clientMetadataFetchEnvelope(row: ClientMetadataFetchRow): AuditEnvelope {
  const { outcome } = row;
  const resourceId = fitAuditResourceId(outcome.url);
  const verdict =
    outcome.result === "fetched"
      ? { result: "success" as const }
      : outcome.result === "throttled"
        ? { result: "denied" as const, denied_reason: "rate_limited" as const }
        : outcome.reason !== undefined && TRANSPORT_FAILURES.has(outcome.reason)
          ? { result: "error" as const, error_code: `client_metadata_${outcome.reason}` }
          : { result: "denied" as const, denied_reason: "business_rule" as const };
  const said =
    outcome.result === "fetched"
      ? `${outcome.document} fetched from ${outcome.origin}`
      : outcome.result === "throttled"
        ? `${outcome.document} fetch for ${outcome.origin} refused: the ${outcome.throttledWindow === "client" ? "client's" : "origin's"} window is spent`
        : `${outcome.document} fetch for ${outcome.origin} refused: ${outcome.reason ?? "unspecified"}`;
  return {
    id: row.id,
    ts: row.ts,
    app: row.app,
    build_stamp: row.build_stamp,
    action: CLIENT_METADATA_FETCH_ACTION,
    ...verdict,
    surface: outcome.surface ?? "ui",
    principal: { sub: outcome.clientId, type: "service", jti: null },
    acting_for: { sub: outcome.clientId, type: "service" },
    resource: { type: clientMetadataResources.client_metadata, id: resourceId },
    request: { id: row.requestId, correlation_id: row.correlationId },
    reason: said.slice(0, 256),
    ...(outcome.fingerprint === undefined ? {} : { extra: { fingerprint: outcome.fingerprint } }),
  };
}
