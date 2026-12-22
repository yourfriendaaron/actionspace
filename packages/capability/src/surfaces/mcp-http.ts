// SECURITY: the agent surface's HTTP edge: every request's token, origin and session id are checked here, `contracts/security.md` "Security-sensitive paths".
/**
 * The HTTP side of the agent surface (`MCP-06`, `MCP-16b`, `MCP-20`), in the
 * order the checks run: a foreign `Origin` is `403`; a preflight is answered;
 * the bearer token is verified by the library verifier on every request
 * (`JWT-06`, `SEC-10`), a failure being `401` with the `WWW-Authenticate`
 * that names the resource metadata; only then is a session id looked at.
 *
 * Each request stands alone unless `sessions` is given, because a serverless
 * runtime keeps no memory between two requests (`ARCH-21`). With `sessions`,
 * an id is random, bound to the principal that opened it, and answers `404`
 * to any other principal as it does when unknown, which is the cold path: the
 * client opens a new one. A principal's sessions make room only for its own:
 * past its share, or with the store full, its longest unused is closed, and
 * one with a call in flight never is. A request id already in flight on a
 * session is refused, so no answer reaches another request. A cancelled call's
 * HTTP request ends at once with no answer to that call, and a call in flight
 * when its session is deleted ends as one naming an unknown session does.
 *
 * A message lists and runs tools as the context its own request verified,
 * never the one the session opened with. `GET` is `405`: the server pushes
 * nothing (`tools.listChanged` is `false`), and a stream would outlive its
 * token.
 *
 * Past this edge: `tools/list` never enters `invoke`, so it is neither
 * authorized nor audited by the pipeline; and the pipeline's refusal of the
 * `operator:` namespace (`AUD-06d`) reaches an agent as a tool result
 * carrying the `invalid_token` envelope, not as this edge's `401`.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";
import type { AuthzContext } from "../context.js";
import { admittingScopes } from "../descriptor.js";
import { BadRequest, DomainError, InvalidToken, NotFound, RateLimited } from "../errors.js";
import type { KernelVerifier } from "../jwt.js";
import type { Invoke } from "../pipeline.js";
import type { Logger } from "../ports.js";
import type { FileIntake } from "../file-intake.js";
import type { Registry } from "../registry.js";
import { acceptCorrelationId } from "./correlation.js";
import { CACHE_CONTROL, CORRELATION_HEADER, RETRY_AFTER_HEADER, failureAnswer, readBoundedText } from "./edge.js";
import { JSONRPC_CODES, parseMcpBody, protocolCodeFor } from "./mcp-errors.js";
import { bindRequestScope } from "./mcp-request.js";
import { assertCorsPolicy, corsResponseHeaders, securityHeaders } from "./security-headers.js";
import type { CorsPolicy } from "./security-headers.js";

/** `SEC-17`; nothing renders an answer as a document. */
const SECURITY_HEADERS = securityHeaders("json");

const SESSION_HEADER = "mcp-session-id";

export const DEFAULT_MCP_MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_MCP_SESSION_IDLE_SECONDS = 30 * 60;
export const DEFAULT_MCP_MAX_SESSIONS = 1024;
export const DEFAULT_MCP_MAX_SESSIONS_PER_PRINCIPAL = 16;
/** How long a client told the store is full waits. */
const SESSION_RETRY_AFTER_SECONDS = 60;
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export interface McpSessionOptions {
  /** A session unused this long is closed. */
  idleSeconds?: number;
  /** Held at once, by every principal together. */
  max?: number;
  /** One principal's share. Past it, or with the store full, its own longest unused is closed. */
  maxPerPrincipal?: number;
}

export interface McpHttpDeps {
  app: string;
  /** Served as the server's version in `initialize`. */
  version: string;
  registry: Registry;
  invoke: Invoke;
  /** The library verifier; every request's bearer token goes through it (`JWT-06`). */
  verifier: KernelVerifier;
  /** The environment manifest's origins a browser client calls from; exact, and often none (`MCP-16b`). */
  allowedOrigins: readonly string[];
  /** Where `MCP-17`'s metadata is served; named in the `401` (`MCP-06`). */
  resourceMetadataUrl: string;
  typeBaseUri: string;
  newCorrelationId: () => string;
  newRequestId: () => string;
  /** Every 5xx and 401 is logged (`OBS-05`). */
  logger: Logger;
  /** Larger is `413`. */
  maxBodyBytes?: number;
  /** Absent, each request stands alone (`ARCH-21`). Given, the host keeps a client on one instance. */
  sessions?: McpSessionOptions;
  now?: () => Date;
  /** `MCP-33`: the app's file intake, where it takes host files; see `McpDeps.fileIntake`. */
  fileIntake?: Pick<FileIntake, "host_files">;
  /** The live catalog's three fixed tools beside the native ones; see `McpDeps.liveCatalog`. */
  liveCatalog?: boolean;
}

/** Mount it on the app's agent path, a row of its "Non-capability paths" table. */
export type McpHttpHandler = (request: Request) => Promise<Response>;

/** `mcp.ts`'s mount for a context carried per message; passed in, so the two modules do not import each other. */
type Mount = (
  server: McpServer,
  deps: Pick<McpHttpDeps, "app" | "registry" | "invoke" | "typeBaseUri" | "newCorrelationId" | "newRequestId" | "logger">,
) => void;

/** One server and its transport. */
interface Connection {
  server: McpServer;
  handle: (request: Request, options: Handled, correlation_id: string) => Promise<Response>;
}

/** One answer in a transport's body; a refusal read before its id has none. */
type Answered = { jsonrpc: "2.0"; id?: RequestId } & Record<string, unknown>;

type Handled = Parameters<WebStandardStreamableHTTPServerTransport["handleRequest"]>[1];

interface Session extends Connection {
  /** `MCP-20`: who opened it. */
  principal: string;
  usedAt: number;
  /** The JSON-RPC request ids awaiting an answer. */
  inFlight: Set<string>;
  /** HTTP requests being served; a session with one is never closed for room. */
  serving: number;
}

/** `MCP-20`: the acting and the effective principal; issuer and audience are the verifier's. */
function principalOf(ctx: AuthzContext): string {
  return JSON.stringify([ctx.principal.type, ctx.principal.sub, ctx.acting_for.type, ctx.acting_for.sub]);
}

/** `MCP-06`. Values are config-sourced; quoting is hardening. */
export function wwwAuthenticate(args: { resourceMetadataUrl: string; scope?: string }): string {
  const parts = [`Bearer resource_metadata="${quotedHeaderValue(args.resourceMetadataUrl)}"`];
  if (args.scope !== undefined) parts.push(`scope="${quotedHeaderValue(args.scope)}"`);
  return parts.join(", ");
}

/**
 * `MCP-06`. Every scope the app's tools admit, sorted and space-separated, so
 * a client asks once for the full set and the kernel narrows it to the
 * person's grants (`JWT-17`).
 */
export function mcpScopes(registry: Pick<Registry, "offeredOn">): string {
  return [...new Set(registry.offeredOn("mcp").flatMap((cap) => admittingScopes(cap)))].sort().join(" ");
}

/** RFC 9110 quoted-string: escape `\` and `"`, reject the CR/LF a field forbids. */
function quotedHeaderValue(value: string): string {
  if (value.includes("\r") || value.includes("\n")) {
    throw new Error("WWW-Authenticate value must not contain CR or LF");
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`McpHttpDeps.${name} must be a positive integer.`);
  return value;
}

/** The ids of the requests in a body; a notification and a response await nothing. */
function requestIds(body: unknown): string[] {
  const ids: string[] = [];
  if (body === undefined) return ids;
  for (const message of Array.isArray(body) ? body : [body]) {
    const { id, method } = message as { id?: unknown; method?: unknown };
    if (method !== undefined && id !== undefined && id !== null) ids.push(`${typeof id}:${String(id)}`);
  }
  return ids;
}

/**
 * The call a message cancels. An id of `0` or `""` names none, as in the
 * protocol: it leaves that call running, and a call ended here while it runs
 * on could answer a later one under its id.
 */
function cancelledId(message: JSONRPCMessage): RequestId | undefined {
  if (!("method" in message) || message.method !== "notifications/cancelled") return undefined;
  const id = message.params?.["requestId"];
  return (typeof id === "string" || typeof id === "number") && id !== 0 && id !== "" ? id : undefined;
}

const isInitialize = (body: unknown): boolean =>
  !Array.isArray(body) && (body as { method?: unknown }).method === "initialize";

export function createMcpHttpHandler(mount: Mount, deps: McpHttpDeps): McpHttpHandler {
  const { logger, typeBaseUri } = deps;
  const maxBodyBytes = positiveInteger(deps.maxBodyBytes ?? DEFAULT_MCP_MAX_BODY_BYTES, "maxBodyBytes");
  const idleMs = positiveInteger(deps.sessions?.idleSeconds ?? DEFAULT_MCP_SESSION_IDLE_SECONDS, "sessions.idleSeconds") * 1000;
  const maxSessions = positiveInteger(deps.sessions?.max ?? DEFAULT_MCP_MAX_SESSIONS, "sessions.max");
  const maxOwn = positiveInteger(deps.sessions?.maxPerPrincipal ?? DEFAULT_MCP_MAX_SESSIONS_PER_PRINCIPAL, "sessions.maxPerPrincipal");
  for (const origin of deps.allowedOrigins) {
    // No wildcard, pattern or path (`SEC-17`): an entry is what a browser sends.
    if (origin.includes("*") || !URL.canParse(origin) || new URL(origin).origin !== origin) {
      throw new Error(`MCP-16b: allowed origin "${origin}" is not exactly scheme://host[:port].`);
    }
    const url = new URL(origin);
    // `MCP-16`: a page served over `http` is anyone's on the network; a loopback one is the developer's own.
    if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname))) {
      throw new Error(`MCP-16: allowed origin "${origin}" is not https.`);
    }
  }
  const allowedOrigins = new Set(deps.allowedOrigins);
  // Built once, so a value a header cannot carry refuses the boot, not a request.
  const scope = mcpScopes(deps.registry);
  const challenge = wwwAuthenticate({ resourceMetadataUrl: deps.resourceMetadataUrl, ...(scope === "" ? {} : { scope }) });
  const stateful = deps.sessions !== undefined;
  const allow = stateful ? "POST, DELETE" : "POST";
  const cors: CorsPolicy = {
    allowedOrigins: deps.allowedOrigins,
    allowedMethods: stateful ? ["POST", "DELETE"] : ["POST"],
    allowedHeaders: ["authorization", "content-type", CORRELATION_HEADER, SESSION_HEADER, "mcp-protocol-version"],
    // A page on an allowed origin reads the challenge and the id to quote.
    exposedHeaders: ["www-authenticate", CORRELATION_HEADER, ...(stateful ? [SESSION_HEADER] : [])],
  };
  assertCorsPolicy(cors);
  const now = (): number => (deps.now?.() ?? new Date()).getTime();
  /** Least recently used first. */
  const sessions = new Map<string, Session>();
  /** Places taken by an `initialize` still being answered, per principal. */
  const opening = new Map<string, number>();
  let openingTotal = 0;

  const closeAll = async (closed: readonly Session[]): Promise<void> => {
    for (const session of closed) await session.server.close();
  };

  /** Drops, synchronously, every session that sat idle with nothing in flight. */
  const dropIdle = (): Session[] => {
    const at = now();
    const dropped: Session[] = [];
    for (const [id, session] of sessions) {
      if (session.serving > 0 || at - session.usedAt < idleMs) continue;
      sessions.delete(id);
      dropped.push(session);
    }
    return dropped;
  };

  /**
   * Takes a place for a session `principal` is opening, in one synchronous
   * step so concurrent opens cannot pass `max` between them. Room is made
   * only from the principal's own sessions, never one with a call in flight.
   * Every session dropped on the way lands in `dropped`, so a refusal that
   * throws still leaves the caller every drop to close, not a leaked server.
   */
  const admit = (principal: string, dropped: Session[]): void => {
    dropped.push(...dropIdle());
    const mine = (): [string, Session][] => [...sessions].filter(([, session]) => session.principal === principal);
    const full = (): boolean =>
      mine().length + (opening.get(principal) ?? 0) >= maxOwn || sessions.size + openingTotal >= maxSessions;
    while (full()) {
      const oldest = mine().find(([, session]) => session.serving === 0);
      if (oldest === undefined) {
        throw new RateLimited("No session is free; close one or retry.", SESSION_RETRY_AFTER_SECONDS);
      }
      sessions.delete(oldest[0]);
      dropped.push(oldest[1]);
    }
    opening.set(principal, (opening.get(principal) ?? 0) + 1);
    openingTotal += 1;
  };

  const settle = (principal: string): void => {
    const count = (opening.get(principal) ?? 1) - 1;
    // A zero-count entry kept would grow the map by every principal ever seen.
    if (count <= 0) opening.delete(principal);
    else opening.set(principal, count);
    openingTotal -= 1;
  };

  const connect = async (
    options: ConstructorParameters<typeof WebStandardStreamableHTTPServerTransport>[0],
  ): Promise<Connection> => {
    const server = new McpServer({ name: deps.app, version: deps.version });
    mount(server, {
      app: deps.app,
      registry: deps.registry,
      invoke: deps.invoke,
      typeBaseUri,
      newCorrelationId: deps.newCorrelationId,
      newRequestId: deps.newRequestId,
      logger,
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, ...options });
    await server.connect(transport);

    // The transport holds a POST until each of its requests is answered, and
    // the protocol answers no request it aborted, so an aborted one is settled
    // here with a placeholder that `handle` takes back out.
    const { onmessage } = transport;
    const send = transport.send.bind(transport);
    const awaiting = new Set<RequestId>();
    const ended = new Map<RequestId, "cancelled" | "closed">();
    const end = (id: RequestId, how: "cancelled" | "closed"): void => {
      if (!awaiting.delete(id)) return;
      ended.set(id, how);
      void send({ jsonrpc: "2.0", id, error: { code: JSONRPC_CODES.internal_error, message: how } });
    };
    const close = transport.close.bind(transport);
    transport.send = (message, sent) => {
      if ("id" in message && message.id !== undefined && !("method" in message)) awaiting.delete(message.id);
      return send(message, sent);
    };
    transport.onmessage = (message, extra) => {
      if (isJSONRPCRequest(message)) awaiting.add(message.id);
      onmessage?.(message, extra);
      const cancelled = cancelledId(message);
      // The protocol aborts the call one microtask after it reads the message.
      if (cancelled !== undefined) queueMicrotask(() => end(cancelled, "cancelled"));
    };
    transport.close = () => {
      for (const id of awaiting) end(id, "closed");
      return close();
    };

    const handle: Connection["handle"] = async (request, handled, correlation_id) => {
      const answer = await transport.handleRequest(request, handled);
      if (ended.size === 0 || answer.headers.get("content-type") !== "application/json") return answer;
      const body = (await answer.json()) as Answered | Answered[];
      const kept = (Array.isArray(body) ? body : [body]).flatMap((message): Answered[] => {
        const how = message.id === undefined ? undefined : ended.get(message.id);
        if (message.id === undefined || how === undefined) return [message];
        ended.delete(message.id);
        return how === "cancelled" ? [] : [sessionGone(message.id, correlation_id)];
      });
      const headers = new Headers(answer.headers);
      if (kept.length > 0) return new Response(JSON.stringify(Array.isArray(body) ? kept : kept[0]), { status: answer.status, headers });
      headers.delete("content-type");
      return new Response(null, { status: 202, headers });
    };
    return { server, handle };
  };

  const sessionGone = (id: RequestId, correlation_id: string): Answered => {
    const { envelope } = failureAnswer(logger, { surface: "mcp", err: new NotFound("session"), correlation_id, typeBaseUri });
    const code = protocolCodeFor(envelope) ?? JSONRPC_CODES.internal_error;
    return { jsonrpc: "2.0", id, error: { code, message: envelope.detail, data: envelope } };
  };

  /** `JWT-06`, on this request's own token. The message is never the token's (`JWT-07`). */
  const authenticate = async (request: Request, correlation_id: string): Promise<AuthzContext> => {
    const header = request.headers.get("authorization");
    if (header === null) throw new InvalidToken(undefined, "credentials_missing");
    const token = /^Bearer +([^\s,]+)$/i.exec(header.trim())?.[1];
    if (token === undefined) throw new InvalidToken(undefined, "malformed");
    return deps.verifier.verify(token, "fresh", { correlation_id });
  };

  /** `MCP-22`'s malformed request, for an id that cannot be told from one awaiting its answer. */
  const duplicateId = (correlation_id: string): Response => {
    const { envelope } = failureAnswer(logger, {
      surface: "mcp",
      err: new BadRequest("A request id in the body is already awaiting an answer."),
      correlation_id,
      typeBaseUri,
    });
    const body = { jsonrpc: "2.0", id: null, error: { code: JSONRPC_CODES.invalid_request, message: envelope.detail, data: envelope } };
    return new Response(JSON.stringify(body), { status: envelope.status, headers: { "content-type": "application/json" } });
  };

  /** `MCP-20`: an id another principal opened answers as an unknown one does. */
  const inSession = async (
    id: string,
    request: Request,
    options: Handled,
    ids: readonly string[],
    ctx: AuthzContext,
    correlation_id: string,
  ): Promise<Response> => {
    const idle = dropIdle();
    const session = sessions.get(id);
    const known = session !== undefined && session.principal === principalOf(ctx);
    if (session !== undefined && !known) {
      logger.internal("auth_failed", { surface: "mcp", correlation_id, reason: "session_invalid" });
    }
    if (session === undefined || !known) {
      await closeAll(idle);
      throw new NotFound("session");
    }
    // Two requests under one id share one answer slot in the transport.
    if (ids.some((requestId) => session.inFlight.has(requestId))) {
      await closeAll(idle);
      return duplicateId(correlation_id);
    }
    for (const requestId of ids) session.inFlight.add(requestId);
    session.serving += 1;
    sessions.delete(id);
    sessions.set(id, session);
    try {
      await closeAll(idle);
      return await session.handle(request, options, correlation_id);
    } finally {
      for (const requestId of ids) session.inFlight.delete(requestId);
      session.serving -= 1;
      session.usedAt = now();
    }
  };

  const openSession = async (request: Request, options: Handled, ctx: AuthzContext, correlation_id: string): Promise<Response> => {
    const principal = principalOf(ctx);
    const dropped: Session[] = [];
    try {
      admit(principal, dropped);
    } catch (refusal) {
      // A refusal still closes what it dropped: the sessions are out of the
      // map already, so skipping this would leak their servers.
      await closeAll(dropped);
      throw refusal;
    }
    let taken = true;
    const release = (): void => {
      if (taken) settle(principal);
      taken = false;
    };
    // `onsessioninitialized` is the only registration point into the session
    // map, so it is the one thing that keeps the server alive past this call.
    let registered = false;
    try {
      await closeAll(dropped);
      const opened = await connect({
        // `MCP-20`: 122 random bits from the runtime's cryptographic source.
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id: string) => {
          release();
          registered = true;
          sessions.set(id, { ...opened, principal, usedAt: now(), inFlight: new Set(), serving: 0 });
        },
        onsessionclosed: (id: string) => {
          sessions.delete(id);
        },
      });
      try {
        return await opened.handle(request, options, correlation_id);
      } finally {
        // A server that never reached the session map — an `initialize` the
        // transport refused or one whose request threw — is closed, not leaked.
        if (!registered) await opened.server.close();
      }
    } finally {
      release();
    }
  };

  const serve = async (request: Request, method: string, ctx: AuthzContext, correlation_id: string): Promise<Response> => {
    let parsedBody: unknown;
    if (method === "POST") {
      // `MCP-22`: before the transport, whose parser answers with no envelope.
      const parsed = parseMcpBody(await readBoundedText(request, maxBodyBytes), { correlation_id, typeBaseUri });
      if (!parsed.ok) {
        return new Response(JSON.stringify(parsed.body), { status: parsed.status, headers: { "content-type": "application/json" } });
      }
      parsedBody = parsed.body;
    }
    const ids = requestIds(parsedBody);
    if (new Set(ids).size !== ids.length) return duplicateId(correlation_id);
    // The token itself goes no further than the verifier (`JWT-08`).
    const authInfo = { token: "", clientId: "", scopes: [...ctx.scopes], expiresAt: ctx.token.exp };
    bindRequestScope(authInfo, { ctx, correlation_id });
    const options: Handled = { authInfo, ...(method === "POST" ? { parsedBody } : {}) };

    if (!stateful) {
      const { server, handle } = await connect({});
      try {
        return await handle(request, options, correlation_id);
      } finally {
        await server.close();
      }
    }
    const id = request.headers.get(SESSION_HEADER);
    if (id !== null) return inSession(id, request, options, ids, ctx, correlation_id);
    if (method !== "POST" || !isInitialize(parsedBody)) throw new BadRequest("Name a session, or open one with initialize.");
    return openSession(request, options, ctx, correlation_id);
  };

  return async (request) => {
    const correlation_id = acceptCorrelationId(request.headers.get(CORRELATION_HEADER) ?? undefined) ?? deps.newCorrelationId();
    const method = request.method.toUpperCase();
    const origin = request.headers.get("origin");
    const headers: Record<string, string> = {
      ...SECURITY_HEADERS,
      ...corsResponseHeaders({ origin: origin ?? undefined, policy: cors }),
      [CORRELATION_HEADER]: correlation_id,
    };
    if (method === "GET" || method === "HEAD") headers["cache-control"] = CACHE_CONTROL;
    try {
      // `MCP-16b`. A request with no `Origin` is not a browser's.
      if (origin !== null && !allowedOrigins.has(origin)) {
        throw new DomainError({ code: "forbidden", detail: "The request's origin is not allowed." });
      }
      // A preflight carries no credentials by design.
      if (method === "OPTIONS") return new Response(null, { status: 204, headers: { ...headers, allow } });
      const ctx = await authenticate(request, correlation_id);
      if (method !== "POST" && !(stateful && method === "DELETE")) {
        logger.internal("method_not_allowed", { surface: "mcp", correlation_id, method });
        headers["allow"] = allow;
        throw new DomainError({ code: "method_not_allowed", detail: `Allowed: ${allow}.` });
      }
      const answer = await serve(request, method, ctx, correlation_id);
      const merged = new Headers(answer.headers);
      for (const [name, value] of Object.entries(headers)) merged.set(name, value);
      return new Response(answer.body, { status: answer.status, headers: merged });
    } catch (err) {
      const answer = failureAnswer(logger, { surface: "mcp", err, correlation_id, typeBaseUri });
      return new Response(JSON.stringify(answer.envelope), {
        status: answer.status,
        headers: {
          ...headers,
          "content-type": "application/problem+json",
          // `MCP-06`: the same words whatever failed.
          ...(answer.status === 401 ? { "www-authenticate": challenge } : {}),
          // `API-17`.
          ...(answer.retryAfter === undefined ? {} : { [RETRY_AFTER_HEADER]: String(answer.retryAfter) }),
        },
      });
    }
  };
}
