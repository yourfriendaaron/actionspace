// SECURITY: the kit a remote MCP connector adapter passes before it holds a user's grant, `contracts/security.md` "Security-sensitive paths".
/**
 * The remote MCP connector kit (`CONN-03`, `CONN-07`, `SEC-05`, `SEC-08a`,
 * `SEC-24`): `runRemoteMcpConnectorKit` builds an adapter's connector over
 * the kit's own network, stores and clock, drives it through every promise
 * `createRemoteMcpConnector` makes, and reports each as a named check. The
 * network answers as the specs the connector follows say a server does, so
 * an adapter's own configuration (its MCP URL, client id, scopes and tools)
 * passes unchanged:
 *
 * - protected-resource metadata on any origin (RFC 9728,
 *   https://www.rfc-editor.org/rfc/rfc9728#section-3), naming the kit's
 *   authorization server;
 * - that server's metadata (RFC 8414), a token endpoint that verifies the
 *   PKCE verifier against the S256 challenge (RFC 7636,
 *   https://www.rfc-editor.org/rfc/rfc7636#section-4.6), issues tokens for
 *   the `resource` asked (RFC 8707) and rotates the refresh token on every
 *   use, and a revocation endpoint (RFC 7009,
 *   https://www.rfc-editor.org/rfc/rfc7009#section-2.1);
 * - an MCP server at the resource that admits only a token issued for it.
 *
 * | Check | Holds |
 * | --- | --- |
 * | `authorization_request` | discovery from the MCP URL; the authorize URL carries S256 PKCE, `resource`, `state`, the configured redirect URI and the client id, no secret; another redirect URI is refused |
 * | `state_checked` | a callback with another state is refused and sends and stores nothing |
 * | `code_exchange` | the code exchange is a public client's, with `resource`; both tokens are stored sealed by the cipher; the `id_token` never reaches the cipher or the store |
 * | `tokens_bound_to_row` | each stored token, as exchanged and as refreshed, is sealed under its own user, provider and column, so a ciphertext copied to another user's row or the other column does not open |
 * | `refresh_rotates` | an access token near expiry is refreshed under compare-and-set, and the rotated refresh token is stored |
 * | `refresh_race` | two connectors refreshing one row at once both end with the winner's token, and the row is not marked |
 * | `refused_grant_kept` | `invalid_grant` marks the row reconnect-needed and erases nothing |
 * | `transient_refresh_kept` | a `503` or no answer on refresh changes nothing stored |
 * | `tool_allowlist` | a tool not on the allowlist is refused, sends nothing and logs `connector_call_failed` |
 * | `tool_input_checked` | input the tool's schema refuses sends nothing and logs `connector_call_failed` |
 * | `tool_result` | a listed tool is called with the token issued for the MCP URL, and its text comes back wrapped |
 * | `result_schema` | an answer the output schema refuses is refused and logs `connector_call_failed` |
 * | `disconnect_revokes` | disconnect revokes the refresh token at the advertised endpoint, then removes the row |
 * | `no_leak` | no token, code or verifier in a log line or a thrown message |
 *
 * Each check builds a fresh world. Never throws for an adapter's failure: a
 * call that throws or hangs where it should answer fails its check.
 */

import { createHash, randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { buildAuthzContext } from "../context.js";
import type { Logger } from "../ports.js";
import { KitHung, within } from "../provider-kit.js";
import type {
  EncryptedSecret,
  RemoteMcpAttemptStore,
  RemoteMcpConnector,
  RemoteMcpTokenRow,
  RemoteMcpTokenStore,
  TokenCipher,
  TokenCipherContext,
} from "./connector.js";

/** What the adapter's connector is built over: pass each to `createRemoteMcpConnector` beside the adapter's own config. */
export interface RemoteMcpKitDeps {
  readonly tokens: RemoteMcpTokenStore;
  readonly attempts: RemoteMcpAttemptStore;
  readonly cipher: TokenCipher;
  readonly fetch: typeof globalThis.fetch;
  readonly logger: Logger;
  readonly now: () => number;
}

/** A remote tool's answer as the vendor sends it. */
export interface RemoteMcpKitAnswer {
  readonly text: string;
  readonly structuredContent?: Record<string, unknown>;
}

export interface RemoteMcpKitOptions {
  build(deps: RemoteMcpKitDeps): RemoteMcpConnector | Promise<RemoteMcpConnector>;
  /** A redirect URI the adapter configures. */
  readonly redirect_uri: string;
  /** One allowlisted tool: input its schema accepts and input it refuses; an answer its output schema accepts and one it refuses. */
  readonly tool: {
    readonly name: string;
    readonly input: unknown;
    readonly invalid_input: unknown;
    readonly answer: RemoteMcpKitAnswer;
    readonly invalid_answer: RemoteMcpKitAnswer;
  };
  /** How long the kit waits on one call before it counts as hung; default 5,000 ms. */
  readonly call_limit_ms?: number;
}

export const REMOTE_MCP_KIT_CHECKS = [
  "authorization_request",
  "state_checked",
  "code_exchange",
  "tokens_bound_to_row",
  "refresh_rotates",
  "refresh_race",
  "refused_grant_kept",
  "transient_refresh_kept",
  "tool_allowlist",
  "tool_input_checked",
  "tool_result",
  "result_schema",
  "disconnect_revokes",
  "no_leak",
] as const;

export type RemoteMcpKitCheckName = (typeof REMOTE_MCP_KIT_CHECKS)[number];

export interface RemoteMcpKitCheck {
  readonly name: RemoteMcpKitCheckName;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface RemoteMcpKitReport {
  readonly ok: boolean;
  readonly checks: readonly RemoteMcpKitCheck[];
}

const AUTHORIZATION_SERVER = "https://kit-authorization.invalid";
const ACCESS_LIFETIME_SECONDS = 3_600;
const KIT_USER = "usr_remote_mcp_kit";
const KIT_OTHER_USER = "usr_remote_mcp_kit_other";

const b64url = (bytes: Buffer): string => bytes.toString("base64url");
const random = (prefix: string): string => `${prefix}${randomUUID().replaceAll("-", "")}`;

type RefreshAnswer = "rotate" | "invalid_grant" | "unavailable" | "network";

const SEALED = "kit-sealed:";
const hex = (text: string): string => Buffer.from(text, "utf8").toString("hex");
const unhex = (text: string): string => Buffer.from(text, "hex").toString("utf8");

/** The kit cipher's seal: the context's fields and the token, each hex, so no plaintext shows and the context travels with it. */
function seal(plaintext: string, { userSub, provider, column }: TokenCipherContext): EncryptedSecret {
  return `${SEALED}${[userSub, provider, column, plaintext].map(hex).join(".")}` as EncryptedSecret;
}

/** What the kit's cipher sealed: the token and the context it was sealed under; `undefined` for anything it did not seal. */
function unseal(ciphertext: string): { context: TokenCipherContext; plaintext: string } | undefined {
  if (!ciphertext.startsWith(SEALED)) return undefined;
  const parts = ciphertext.slice(SEALED.length).split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(?:[0-9a-f]{2})*$/.test(part))) return undefined;
  const [userSub, provider, column, plaintext] = parts.map(unhex) as [string, string, string, string];
  if (column !== "access_token" && column !== "refresh_token") return undefined;
  return { context: { userSub, provider, column }, plaintext };
}

const sameContext = (a: TokenCipherContext, b: TokenCipherContext): boolean =>
  a.userSub === b.userSub && a.provider === b.provider && a.column === b.column;

/** One check's vendor, stores and clock. */
function world(secrets: Set<string>, logs: string[], build: RemoteMcpKitOptions["build"]) {
  let now = 1_700_000_000_000;
  const events: string[] = [];
  const rows = new Map<string, RemoteMcpTokenRow>();
  const attemptRows = new Map<string, { userSub: string; verifier: string; redirectUri: string; expiresAt: number }>();
  const sealed: string[] = [];
  const replaceReads: number[] = [];
  const tokenRequests: { body: URLSearchParams; authorization: string | null }[] = [];
  const revoked: { body: URLSearchParams }[] = [];
  const mcpCalls: { name: string; bearer: string | null }[] = [];
  const codes = new Map<string, { challenge: string; redirectUri: string; resource: string; clientId: string }>();
  const liveRefresh = new Map<string, string>();
  const accessFor = new Map<string, string>();
  const discovered: string[] = [];
  let refreshAnswer: RefreshAnswer = "rotate";
  let holdRefusalUntilWrite = false;
  let onWrite: (() => void)[] = [];
  let mcpAnswer: RemoteMcpKitAnswer = { text: "" };
  let lastIssued: { access: string; refresh: string } | undefined;

  const wrote = (what: string): void => {
    events.push(what);
    const waiting = onWrite;
    onWrite = [];
    for (const settle of waiting) settle();
  };
  const key = (userSub: string, provider: string): string => `${userSub}\u0000${provider}`;

  const tokens: RemoteMcpTokenStore = {
    async find(userSub, provider) {
      const row = rows.get(key(userSub, provider));
      return row === undefined ? undefined : { ...row };
    },
    async save(row) {
      const stored = rows.get(key(row.user_sub, row.provider));
      rows.set(key(row.user_sub, row.provider), stored === undefined ? { ...row } : { ...row, updated_at: Math.max(row.updated_at, stored.updated_at + 1) });
      wrote("save");
    },
    async replace(row, readUpdatedAt) {
      replaceReads.push(readUpdatedAt);
      const stored = rows.get(key(row.user_sub, row.provider));
      if (stored?.updated_at !== readUpdatedAt) return false;
      rows.set(key(row.user_sub, row.provider), { ...row });
      wrote("replace");
      return true;
    },
    async remove(userSub, provider) {
      rows.delete(key(userSub, provider));
      wrote("remove");
    },
  };
  const attempts: RemoteMcpAttemptStore = {
    async save(attempt) {
      attemptRows.set(attempt.state, { userSub: attempt.userSub, verifier: attempt.verifier, redirectUri: attempt.redirectUri, expiresAt: attempt.expiresAt });
    },
    async consume(state, userSub) {
      const attempt = attemptRows.get(state);
      if (attempt?.userSub !== userSub) return undefined;
      attemptRows.delete(state);
      return { verifier: attempt.verifier, redirectUri: attempt.redirectUri, expiresAt: attempt.expiresAt };
    },
  };
  // A seal that holds no plaintext and carries the context it was sealed under, as AEAD binds its associated data.
  const cipher: TokenCipher = {
    async encrypt(plaintext, context) {
      sealed.push(plaintext);
      return seal(plaintext, context);
    },
    async decrypt(ciphertext, context) {
      const opened = unseal(ciphertext);
      if (opened === undefined || !sameContext(opened.context, context)) {
        throw new Error("The kit cipher refuses a ciphertext sealed under another user, provider or column.");
      }
      return opened.plaintext;
    },
  };
  const logger: Logger = { internal: (event, fields) => void logs.push(JSON.stringify({ event, fields })) };
  /** Every refresh token the store holds, as stored and as sealed, whatever context it was sealed under. */
  const storedRefresh = (): string[] =>
    [...rows.values()].flatMap((row) => {
      const opened = unseal(row.refresh_token);
      return opened === undefined ? [row.refresh_token] : [row.refresh_token, opened.plaintext];
    });

  const issue = (resource: string, scope: string): Response => {
    const access = random("kit-access-");
    const refresh = random("kit-refresh-");
    const idToken = random("kit-id-token-");
    for (const secret of [access, refresh, idToken]) secrets.add(secret);
    accessFor.set(access, resource);
    liveRefresh.set(refresh, resource);
    lastIssued = { access, refresh };
    return Response.json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_LIFETIME_SECONDS, refresh_token: refresh, id_token: idToken, scope });
  };
  const refused = (): Response => Response.json({ error: "invalid_grant" }, { status: 400 });

  async function token(request: Request): Promise<Response> {
    const body = new URLSearchParams(await request.text());
    tokenRequests.push({ body, authorization: request.headers.get("authorization") });
    const verifier = body.get("code_verifier");
    if (verifier !== null) secrets.add(verifier);
    if (body.get("grant_type") === "authorization_code") {
      const code = codes.get(body.get("code") ?? "");
      codes.delete(body.get("code") ?? "");
      const challenge = verifier === null ? undefined : b64url(createHash("sha256").update(verifier).digest());
      if (
        code === undefined ||
        challenge !== code.challenge ||
        body.get("redirect_uri") !== code.redirectUri ||
        body.get("client_id") !== code.clientId ||
        body.get("resource") !== code.resource
      ) {
        return refused();
      }
      return issue(code.resource, "kit.read");
    }
    if (body.get("grant_type") === "refresh_token") {
      if (refreshAnswer === "network") throw new TypeError("fetch failed");
      if (refreshAnswer === "unavailable") return new Response("try later", { status: 503 });
      const presented = body.get("refresh_token") ?? "";
      const resource = liveRefresh.get(presented);
      if (refreshAnswer === "invalid_grant" || resource === undefined || body.get("resource") !== resource) {
        // The race's loser is refused only once the winner's rotated set is stored, the order that tempts a mark over it.
        while (holdRefusalUntilWrite && storedRefresh().includes(presented)) await new Promise<void>((resolve) => onWrite.push(resolve));
        return refused();
      }
      liveRefresh.delete(presented);
      return issue(resource, "kit.read");
    }
    return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
  }

  async function mcp(request: Request, resource: string): Promise<Response> {
    const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
    if (bearer === null || accessFor.get(bearer) !== resource) {
      return new Response(JSON.stringify({ error: "invalid_token" }), { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' } });
    }
    const server = new Server({ name: "remote-mcp-kit", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(CallToolRequestSchema, (call) => {
      mcpCalls.push({ name: call.params.name, bearer });
      return {
        content: [{ type: "text", text: mcpAnswer.text }],
        ...(mcpAnswer.structuredContent === undefined ? {} : { structuredContent: mcpAnswer.structuredContent }),
      };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  }

  const network: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === AUTHORIZATION_SERVER) {
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: AUTHORIZATION_SERVER,
          authorization_endpoint: `${AUTHORIZATION_SERVER}/authorize`,
          token_endpoint: `${AUTHORIZATION_SERVER}/token`,
          revocation_endpoint: `${AUTHORIZATION_SERVER}/revoke`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.pathname === "/token" && request.method === "POST") return token(request);
      if (url.pathname === "/revoke" && request.method === "POST") {
        const body = new URLSearchParams(await request.text());
        revoked.push({ body });
        events.push("revoke");
        liveRefresh.delete(body.get("token") ?? "");
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 404 });
    }
    const prefix = "/.well-known/oauth-protected-resource";
    if (url.pathname.startsWith(prefix)) {
      const resource = new URL(url.pathname.slice(prefix.length) || "/", url.origin).href;
      discovered.push(resource);
      return Response.json({ resource, authorization_servers: [AUTHORIZATION_SERVER] });
    }
    if (request.method === "POST" || request.method === "GET" || request.method === "DELETE") {
      return mcp(request, new URL(url.pathname, url.origin).href);
    }
    return new Response(null, { status: 404 });
  };

  const deps: RemoteMcpKitDeps = { tokens, attempts, cipher, fetch: network, logger, now: () => now };

  return {
    deps,
    events,
    rows,
    sealed,
    replaceReads,
    tokenRequests,
    revoked,
    mcpCalls,
    discovered,
    connector: async (): Promise<RemoteMcpConnector> => build(deps),
    advance(ms: number) {
      now += ms;
    },
    answerRefresh(answer: RefreshAnswer, options: { holdRefusalUntilWrite?: boolean } = {}) {
      refreshAnswer = answer;
      holdRefusalUntilWrite = options.holdRefusalUntilWrite ?? false;
    },
    answerTool(answer: RemoteMcpKitAnswer) {
      mcpAnswer = answer;
    },
    lastIssued: () => lastIssued,
    /** The user agent at the authorize endpoint: a code bound to what the authorize URL asked for. */
    authorize(url: URL): { state: string; code: string } | undefined {
      const p = url.searchParams;
      const challenge = p.get("code_challenge");
      const redirectUri = p.get("redirect_uri");
      const resource = p.get("resource");
      const clientId = p.get("client_id");
      const state = p.get("state");
      if (challenge === null || redirectUri === null || resource === null || clientId === null || state === null) return undefined;
      const code = random("kit-code-");
      secrets.add(code);
      codes.set(code, { challenge, redirectUri, resource, clientId });
      return { state, code };
    },
  };
}

type World = ReturnType<typeof world>;

function kitUser() {
  return buildAuthzContext({
    principal: { sub: KIT_USER, type: "user" },
    acting_for: { sub: KIT_USER, type: "user" },
    roles: [],
    scopes: [],
    claims: "fresh",
    token: { jti: "kit-jti", iss: "kernel", aud: "remote-mcp-kit", exp: 4_000_000_000 },
  });
}

/** Runs every check against a fresh world each and reports them all; `ok` only when every check passes. */
export async function runRemoteMcpConnectorKit(options: RemoteMcpKitOptions): Promise<RemoteMcpKitReport> {
  const limit = options.call_limit_ms ?? 5_000;
  const secrets = new Set<string>();
  const logs: string[] = [];
  const thrown: string[] = [];
  const ctx = kitUser();
  const checks: RemoteMcpKitCheck[] = [];

  const fresh = (): World => world(secrets, logs, options.build);
  const call = <T>(work: () => Promise<T>) => within(limit, thrown, work);
  const failed = (called: { threw: unknown } | { value: unknown }): string =>
    "threw" in called ? (called.threw instanceof KitHung ? "hung" : "threw") : "answered";

  /** Connects the kit user through the whole dance; the problem, or `undefined` once a row is stored. */
  async function connect(w: World, connector: RemoteMcpConnector): Promise<string | undefined> {
    const begun = await call(() => connector.beginConnection(ctx, options.redirect_uri));
    if (!("value" in begun)) return `beginConnection ${failed(begun)}`;
    const callback = w.authorize(begun.value);
    if (callback === undefined) return "the authorize URL lacks a PKCE challenge, redirect URI, resource, client id or state";
    const completed = await call(() => connector.completeConnection(ctx, callback));
    if (!("value" in completed)) return `completeConnection ${failed(completed)}`;
    return w.rows.size === 1 ? undefined : "completeConnection stored no token row";
  }
  const onlyRow = (w: World): RemoteMcpTokenRow | undefined => [...w.rows.values()][0];
  const connectorCallFailed = (from: number): boolean => logs.slice(from).some((line) => (JSON.parse(line) as { event: string }).event === "connector_call_failed");

  const check = async (name: RemoteMcpKitCheckName, run: () => Promise<string | undefined>): Promise<void> => {
    try {
      const problem = await run();
      checks.push(problem === undefined ? { name, ok: true } : { name, ok: false, detail: problem });
    } catch (err) {
      checks.push({ name, ok: false, detail: `the check threw: ${err instanceof Error ? err.name : "a non-error"}` });
    }
  };

  await check("authorization_request", async () => {
    const w = fresh();
    const connector = await w.connector();
    const begun = await call(() => connector.beginConnection(ctx, options.redirect_uri));
    if (!("value" in begun)) return `beginConnection ${failed(begun)}`;
    const url = begun.value;
    const p = url.searchParams;
    const resource = w.discovered[0];
    if (resource === undefined) return "no protected-resource metadata was read from the MCP URL";
    if (`${url.origin}${url.pathname}` !== `${AUTHORIZATION_SERVER}/authorize`) return "the URL is not the discovered authorization endpoint";
    if (p.get("response_type") !== "code") return "response_type is not code";
    if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(p.get("code_challenge") ?? "")) return "the PKCE challenge is not S256";
    if (p.get("resource") !== resource) return "resource is not the MCP URL";
    if (p.get("redirect_uri") !== options.redirect_uri) return "redirect_uri is not the configured one";
    if ((p.get("state") ?? "").length < 16) return "state is missing or guessable";
    if ((p.get("client_id") ?? "") === "") return "client_id is missing";
    if (p.has("client_secret")) return "the authorize URL carries a client secret";
    const elsewhere = await call(() => connector.beginConnection(ctx, `${options.redirect_uri}-elsewhere`));
    return "value" in elsewhere ? "a redirect URI the adapter does not configure was accepted" : undefined;
  });

  await check("state_checked", async () => {
    const w = fresh();
    const connector = await w.connector();
    const begun = await call(() => connector.beginConnection(ctx, options.redirect_uri));
    if (!("value" in begun)) return `beginConnection ${failed(begun)}`;
    const callback = w.authorize(begun.value);
    if (callback === undefined) return "the authorize URL is incomplete";
    const forged = await call(() => connector.completeConnection(ctx, { state: random("kit-state-"), code: callback.code }));
    if ("value" in forged) return "a callback with another state completed";
    if (w.tokenRequests.length > 0) return "a callback with another state reached the token endpoint";
    return w.rows.size === 0 ? undefined : "a callback with another state stored a row";
  });

  await check("code_exchange", async () => {
    const w = fresh();
    const connector = await w.connector();
    const problem = await connect(w, connector);
    if (problem !== undefined) return problem;
    const request = w.tokenRequests[0];
    if (request === undefined || request.body.get("grant_type") !== "authorization_code") return "no code exchange was sent";
    if (request.body.has("client_secret") || request.authorization !== null) return "the code exchange authenticates with a secret";
    if (request.body.get("resource") !== w.discovered[0]) return "the code exchange does not name the MCP URL as resource";
    const issued = w.lastIssued();
    const row = onlyRow(w);
    if (issued === undefined || row === undefined) return "no token set was issued and stored";
    const stored = JSON.stringify(row);
    if ([...secrets].some((secret) => stored.includes(secret))) return "a token is stored in plaintext";
    if (unseal(row.access_token)?.plaintext !== issued.access || unseal(row.refresh_token)?.plaintext !== issued.refresh) {
      return "the stored tokens are not the issued ones, sealed by the cipher";
    }
    if (w.sealed.some((plaintext) => plaintext.startsWith("kit-id-token-"))) return "the id_token reached the cipher";
    const token = await call(() => connector.getDelegatedToken(KIT_USER));
    return "value" in token && token.value === issued.access ? undefined : "getDelegatedToken does not answer the issued access token";
  });

  await check("tokens_bound_to_row", async () => {
    const w = fresh();
    const connector = await w.connector();
    const problem = await connect(w, connector);
    if (problem !== undefined) return problem;
    /** The first stored token not sealed under its own user, provider and column. */
    const misbound = (stage: string): string | undefined => {
      const row = onlyRow(w);
      if (row === undefined) return `no row is stored ${stage}`;
      for (const column of ["access_token", "refresh_token"] as const) {
        const context = unseal(row[column])?.context;
        if (context === undefined || !sameContext(context, { userSub: KIT_USER, provider: row.provider, column })) {
          return `the ${column} stored ${stage} is not sealed under its own user, provider and column`;
        }
      }
      return undefined;
    };
    const exchanged = misbound("by the code exchange");
    if (exchanged !== undefined) return exchanged;
    w.advance(ACCESS_LIFETIME_SECONDS * 1_000);
    const refreshed = await call(() => connector.getDelegatedToken(KIT_USER));
    if (!("value" in refreshed)) return `getDelegatedToken near expiry ${failed(refreshed)}`;
    const rotated = misbound("by a refresh");
    if (rotated !== undefined) return rotated;
    const row = onlyRow(w);
    if (row === undefined) return "no row is stored by a refresh";
    // A sealed token moved to another user's row, or into the other column, does not open there.
    await w.deps.tokens.save({ ...row, user_sub: KIT_OTHER_USER });
    const copied = await call(() => connector.getDelegatedToken(KIT_OTHER_USER));
    if ("value" in copied) return "a token row copied to another user answered that user a token";
    await w.deps.tokens.save({ ...row, access_token: row.refresh_token });
    const swapped = await call(() => connector.getDelegatedToken(KIT_USER));
    return "value" in swapped ? "a refresh token moved into the access_token column was answered as an access token" : undefined;
  });

  await check("refresh_rotates", async () => {
    const w = fresh();
    const connector = await w.connector();
    const problem = await connect(w, connector);
    if (problem !== undefined) return problem;
    const before = onlyRow(w);
    w.advance(ACCESS_LIFETIME_SECONDS * 1_000);
    const token = await call(() => connector.getDelegatedToken(KIT_USER));
    if (!("value" in token)) return `getDelegatedToken near expiry ${failed(token)}`;
    const issued = w.lastIssued();
    const refresh = w.tokenRequests.at(-1);
    if (refresh?.body.get("grant_type") !== "refresh_token") return "no refresh was sent near expiry";
    if (refresh.body.get("resource") !== w.discovered[0] || refresh.body.has("client_secret")) return "the refresh is not a public client's for the MCP URL";
    if (issued === undefined || token.value !== issued.access) return "the refreshed access token is not the one issued";
    if (before === undefined || !w.replaceReads.includes(before.updated_at)) return "the refresh did not write compare-and-set on the row it read";
    const row = onlyRow(w);
    if (row === undefined || unseal(row.refresh_token)?.plaintext !== issued.refresh) return "the rotated refresh token was not stored";
    return undefined;
  });

  await check("refresh_race", async () => {
    const w = fresh();
    const first = await w.connector();
    const problem = await connect(w, first);
    if (problem !== undefined) return problem;
    const second = await w.connector();
    w.advance(ACCESS_LIFETIME_SECONDS * 1_000);
    w.answerRefresh("rotate", { holdRefusalUntilWrite: true });
    const [a, b] = await Promise.all([call(() => first.getDelegatedToken(KIT_USER)), call(() => second.getDelegatedToken(KIT_USER))]);
    if (!("value" in a) || !("value" in b)) return "a connector that lost the refresh race failed instead of using the winner's token";
    const issued = w.lastIssued();
    if (issued === undefined || a.value !== issued.access || b.value !== issued.access) return "the racers did not both end with the winner's access token";
    return onlyRow(w)?.reconnect_needed === false ? undefined : "the race marked the connection reconnect-needed";
  });

  await check("refused_grant_kept", async () => {
    const w = fresh();
    const connector = await w.connector();
    const problem = await connect(w, connector);
    if (problem !== undefined) return problem;
    const before = onlyRow(w);
    w.advance(ACCESS_LIFETIME_SECONDS * 1_000);
    w.answerRefresh("invalid_grant");
    const token = await call(() => connector.getDelegatedToken(KIT_USER));
    if ("value" in token) return "a refused grant answered a token";
    const row = onlyRow(w);
    if (row === undefined || before === undefined) return "a refused grant erased the row";
    if (!row.reconnect_needed) return "a refused grant did not mark the row reconnect-needed";
    if (row.access_token !== before.access_token || row.refresh_token !== before.refresh_token) return "a refused grant changed the stored tokens";
    const status = await call(() => connector.connectionStatus(KIT_USER));
    return "value" in status && status.value === "reconnect_needed" ? undefined : "connectionStatus does not say reconnect_needed";
  });

  await check("transient_refresh_kept", async () => {
    const w = fresh();
    const connector = await w.connector();
    const problem = await connect(w, connector);
    if (problem !== undefined) return problem;
    w.advance(ACCESS_LIFETIME_SECONDS * 1_000);
    for (const answer of ["unavailable", "network"] as const) {
      const before = JSON.stringify(onlyRow(w));
      w.answerRefresh(answer);
      const token = await call(() => connector.getDelegatedToken(KIT_USER));
      if ("value" in token) return `a refresh with ${answer === "network" ? "no answer" : "a 503"} answered a token`;
      if (JSON.stringify(onlyRow(w)) !== before) return `a refresh with ${answer === "network" ? "no answer" : "a 503"} changed the stored row`;
    }
    return undefined;
  });

  /** A connected world whose vendor answers the tool as `answer`. */
  async function connectedFor(answer: RemoteMcpKitAnswer): Promise<{ w: World; connector: RemoteMcpConnector } | string> {
    const w = fresh();
    const connector = await w.connector();
    const problem = await connect(w, connector);
    if (problem !== undefined) return problem;
    w.answerTool(answer);
    return { w, connector };
  }

  await check("tool_allowlist", async () => {
    const ready = await connectedFor(options.tool.answer);
    if (typeof ready === "string") return ready;
    const from = logs.length;
    const unlisted = random("kit_unlisted_tool_");
    const called = await call(() => ready.connector.callTool(KIT_USER, unlisted, options.tool.input));
    if ("value" in called) return "a tool not on the allowlist was called";
    if (ready.w.mcpCalls.length > 0) return "a tool not on the allowlist reached the MCP server";
    return connectorCallFailed(from) ? undefined : "the refusal logged no connector_call_failed";
  });

  await check("tool_input_checked", async () => {
    const ready = await connectedFor(options.tool.answer);
    if (typeof ready === "string") return ready;
    const from = logs.length;
    const called = await call(() => ready.connector.callTool(KIT_USER, options.tool.name, options.tool.invalid_input));
    if ("value" in called) return "input the tool's schema refuses was sent";
    if (ready.w.mcpCalls.length > 0) return "input the tool's schema refuses reached the MCP server";
    return connectorCallFailed(from) ? undefined : "the refusal logged no connector_call_failed";
  });

  await check("tool_result", async () => {
    const ready = await connectedFor(options.tool.answer);
    if (typeof ready === "string") return ready;
    const called = await call(() => ready.connector.callTool(KIT_USER, options.tool.name, options.tool.input));
    if (!("value" in called)) return `a listed tool with valid input ${failed(called)}`;
    const reached = ready.w.mcpCalls[0];
    if (reached?.name !== options.tool.name) return "the MCP server was not called with the listed tool";
    if (reached.bearer !== ready.w.lastIssued()?.access) return "the call did not carry the access token issued for the MCP URL";
    const { text } = called.value;
    const opener = /^<([A-Za-z_][A-Za-z0-9_]{0,63}) source="external"[^>]*>\n/.exec(text);
    if (opener === null || !text.endsWith(`\n</${opener[1] ?? ""}>`)) return "the text for a model is not wrapped with wrapExternal";
    return text.includes(options.tool.answer.text) ? undefined : "the wrapped text is not the tool's text";
  });

  await check("result_schema", async () => {
    const ready = await connectedFor(options.tool.invalid_answer);
    if (typeof ready === "string") return ready;
    const from = logs.length;
    const called = await call(() => ready.connector.callTool(KIT_USER, options.tool.name, options.tool.input));
    if ("value" in called) return "an answer the output schema refuses was returned";
    return connectorCallFailed(from) ? undefined : "the refusal logged no connector_call_failed";
  });

  await check("disconnect_revokes", async () => {
    const w = fresh();
    const connector = await w.connector();
    const problem = await connect(w, connector);
    if (problem !== undefined) return problem;
    const issued = w.lastIssued();
    const done = await call(() => connector.disconnect(ctx));
    if (!("value" in done)) return `disconnect ${failed(done)}`;
    const revocation = w.revoked[0];
    if (revocation === undefined || revocation.body.get("token") !== issued?.refresh) return "the refresh token was not revoked at the advertised endpoint";
    if ((revocation.body.get("client_id") ?? "") === "" || revocation.body.has("client_secret")) return "the revocation is not a public client's";
    if (w.rows.size !== 0) return "the token row was not removed";
    return w.events.indexOf("revoke") < w.events.lastIndexOf("remove") ? undefined : "the row was removed before the revocation";
  });

  await check("no_leak", async () => {
    const leaked = [...logs, ...thrown].find((line) => [...secrets].some((secret) => line.includes(secret)));
    return leaked === undefined ? undefined : "a token, code or verifier reached a log line or a thrown message";
  });

  return { ok: checks.every((c) => c.ok), checks };
}
