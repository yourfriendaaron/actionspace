/**
 * The listener every app runs on: Node's `http` or `https` server carrying
 * requests to a Hono app, so the app's surfaces share one bridge (no second
 * HTTP dependency, `WF-08`). Under Lambda the Function URL's adapter replaces it.
 *
 * SECURITY: the body is capped by declared length and by running total, and
 * the cap is the caller's to state (`maxBodyBytes`): the kernel's is 1 MiB, an
 * app's is its host's cap (`SEC-01`, `API-08`). The bridge's own refusals carry
 * the security headers (`SEC-16`, `SEC-17`) and nothing here logs a token,
 * header, body or secret (`SEC-05`).
 *
 * The bridge buffers: a request body is read whole before the app sees it, and
 * a response body is read whole before the first byte is written, so a
 * streamed response (an event stream, `API-07`) reaches the client only once
 * it ends. An app that streams runs behind an adapter that does not buffer.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { Server as TlsServer } from "node:https";
import type { TLSSocket } from "node:tls";
import type { Context, Hono } from "hono";
import { BadRequest, DomainError, InternalError, codeFor, problemDetails } from "../errors.js";
import type { Logger } from "../ports.js";
import { errorLogFields } from "../redact.js";
import { securityHeaders } from "./security-headers.js";

/** What a caller is told. The size is not quoted: it is a bound, not a budget. */
const OVERSIZED_DETAIL = "The request body is larger than this endpoint will read.";
/** What the bridge carries (`API-08`). Node's server also hands on TRACE, which `Request` refuses. */
const ALLOWED = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";
const BAD_HOST_DETAIL = "The Host header does not name a host.";

export interface ListenOptions {
  /** The interface to bind. Absent, every interface (a deployment's ingress needs them). */
  host?: string;
  port: number;
  /** Present, the listener ends TLS itself; absent, it serves plain HTTP (an ingress ends TLS). */
  tls?: { key: Buffer; cert: Buffer };
  /** The largest request body read, in bytes: the caller's bound, such as its host's cap. */
  maxBodyBytes: number;
  /** Where a 500's operator line goes (`surface_error`); absent, none is written. */
  logger?: Logger;
  /** The base of the `type` URI in the bridge's own problem documents, as the REST adapter takes it. */
  typeBaseUri: string;
  /** The correlation id for the bridge's own refusals; defaults to `cor_` and a random UUID, the form every surface honours inbound (`API-09`). */
  newCorrelationId?: () => string;
}

/** What `listen` hands each request as Hono's `c.env`. */
export interface NodeServerEnv {
  /** The socket's peer address; `undefined` once the socket has closed. */
  readonly remoteAddress: string | undefined;
}

/**
 * The peer address `listen` recorded for this request, for a surface's
 * `clientAddress` (`rest.ts`); `undefined` under any other runtime.
 */
export function nodePeerAddress(c: Context): string | undefined {
  const env = c.env as Partial<NodeServerEnv> | undefined;
  return typeof env?.remoteAddress === "string" ? env.remoteAddress : undefined;
}

export interface ListeningServer {
  readonly server: Server | TlsServer;
  readonly port: number;
  close(): Promise<void>;
}

/** The request's URL, or `undefined` when its Host header does not parse as one. */
function requestUrl(req: IncomingMessage, fallbackHost: string): string | undefined {
  const host = req.headers.host ?? fallbackHost;
  // `https` when this listener or the ingress terminated TLS, so generated URLs are self-consistent.
  const forwarded = req.headers["x-forwarded-proto"];
  const scheme =
    (req.socket as Partial<TLSSocket>).encrypted === true ||
    (typeof forwarded === "string" && forwarded.split(",")[0]?.trim() === "https")
      ? "https"
      : "http";
  // A host carrying a path, query, fragment or credentials would move the URL's authority or make `Request` throw.
  if (/[/?#@\\]/.test(host)) return undefined;
  const url = `${scheme}://${host}${req.url ?? "/"}`;
  return URL.canParse(url) ? url : undefined;
}

function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, value);
  }
  return headers;
}

function declaredLength(req: IncomingMessage): number | undefined {
  const raw = req.headers["content-length"];
  if (typeof raw !== "string") return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

async function readBody(req: IncomingMessage, maxBodyBytes: number): Promise<Buffer | undefined | "too_large" | "client_gone"> {
  const declared = declaredLength(req);
  if (declared !== undefined && declared > maxBodyBytes) return "too_large";

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      total += buffer.length;
      if (total > maxBodyBytes) return "too_large";
      chunks.push(buffer);
    }
  } catch (error) {
    // Node's own error for a client that hangs up mid-body; any other failed here.
    if (!req.complete && (error as NodeJS.ErrnoException).code === "ECONNRESET") return "client_gone";
    throw error;
  }
  return chunks.length === 0 ? undefined : Buffer.concat(chunks);
}

/**
 * The one function that touches a `ServerResponse`, named `nodeResponse` because
 * `no-foreign-framework-idiom` refuses `res.*` in a surface.
 */
function writeNodeResponse(
  nodeResponse: ServerResponse,
  status: number,
  headers: Record<string, string | string[]>,
  body: Buffer | undefined,
  close: boolean,
): void {
  // Security headers here, not middleware, because this bridge's own refusals
  // never reach the framework (`SEC-16`, `SEC-17`). The response's own headers
  // win, so the consent route keeps its `consent` policy.
  nodeResponse.writeHead(status, { ...securityHeaders("json"), ...headers });
  nodeResponse.end(body, close ? () => nodeResponse.destroy() : undefined);
}

/** A refusal the bridge answers itself: the problem document under the correlation id. */
function refuse(
  nodeResponse: ServerResponse,
  err: DomainError,
  correlation_id: string,
  typeBaseUri: string,
  close: boolean,
  extra: Record<string, string> = {},
): void {
  const body = problemDetails({ err, correlation_id, typeBaseUri });
  const headers: Record<string, string> = { "content-type": "application/problem+json", "x-correlation-id": correlation_id, ...extra };
  if (close) headers.connection = "close";
  writeNodeResponse(nodeResponse, body.status, headers, Buffer.from(JSON.stringify(body)), close);
}

/**
 * Refuse an oversized body, by declared length or by running total, with the
 * `payload_too_large` 413 envelope (`API-08`), and close the connection: the
 * unread bytes would otherwise be parsed as the next keep-alive request.
 */
function refuseOversizedBody(nodeResponse: ServerResponse, correlation_id: string, typeBaseUri: string): void {
  refuse(nodeResponse, new DomainError({ code: "payload_too_large", detail: OVERSIZED_DETAIL }), correlation_id, typeBaseUri, true);
}

/**
 * The last-resort 500 for a throw this bridge could not classify: the generic
 * envelope and a correlation id only (`ERR-01`, `ERR-02`, `SEC-05`).
 */
function refuseUnhandledFailure(nodeResponse: ServerResponse, correlation_id: string, typeBaseUri: string): void {
  refuse(nodeResponse, new InternalError(), correlation_id, typeBaseUri, false);
}

/** Bind `app` to a port and serve it until `close()`. */
export async function listen(app: Hono, options: ListenOptions): Promise<ListeningServer> {
  const newCorrelationId = options.newCorrelationId ?? (() => `cor_${randomUUID()}`);
  const boundHost = options.host ?? "127.0.0.1";
  // An IPv6 literal is bracketed in a URL's authority; the port is the bound one, once bound.
  let fallbackHost = `${boundHost.includes(":") ? `[${boundHost}]` : boundHost}:${String(options.port)}`;

  const handle = (req: IncomingMessage, nodeResponse: ServerResponse): void => {
    void (async () => {
      const writeResponse = async (response: Response): Promise<void> => {
        const headers: Record<string, string | string[]> = {};
        response.headers.forEach((value, name) => {
          if (name !== "set-cookie") headers[name] = value;
        });
        // One `Set-Cookie` line per cookie: a callback may clear one and set another.
        const cookies = response.headers.getSetCookie();
        if (cookies.length > 0) headers["set-cookie"] = cookies;
        const body = response.body === null ? undefined : Buffer.from(await response.arrayBuffer());
        writeNodeResponse(nodeResponse, response.status, headers, body, false);
      };
      try {
        const headers = requestHeaders(req);
        const url = requestUrl(req, fallbackHost);
        if (url === undefined) {
          // A fact about the request, not a bridge bug: answered, not logged. The
          // body stays unread, so the connection closes.
          refuse(nodeResponse, new BadRequest(BAD_HOST_DETAIL), newCorrelationId(), options.typeBaseUri, true);
          return;
        }
        const method = req.method ?? "GET";
        if (method === "TRACE") {
          const err = new DomainError({ code: "method_not_allowed", detail: `Allowed: ${ALLOWED}.` });
          refuse(nodeResponse, err, newCorrelationId(), options.typeBaseUri, true, { allow: ALLOWED });
          return;
        }
        // The socket's peer, for a per-address limit: `nodePeerAddress` reads it back.
        const env: NodeServerEnv = { remoteAddress: req.socket.remoteAddress };
        // GET and HEAD carry no body (`API-19`).
        if (method === "GET" || method === "HEAD") {
          await writeResponse(await app.fetch(new Request(url, { method, headers }), env));
          return;
        }
        const body = await readBody(req, options.maxBodyBytes);
        // No one is left to answer, and nothing here failed.
        if (body === "client_gone") return;
        if (body === "too_large") {
          refuseOversizedBody(nodeResponse, newCorrelationId(), options.typeBaseUri);
          return;
        }
        await writeResponse(
          await app.fetch(new Request(url, { method, headers, ...(body === undefined ? {} : { body: new Uint8Array(body) }) }), env),
        );
      } catch (error) {
        // A bridge bug, not a fact about the request: the client gets the envelope
        // and an id; the operator line carries the same id and the redacted error
        // (`ERR-02`, `SEC-05`).
        const correlation_id = newCorrelationId();
        options.logger?.internal("surface_error", {
          surface: "rest",
          correlation_id,
          status: 500,
          error_code: codeFor(error),
          ...errorLogFields(error),
        });
        refuseUnhandledFailure(nodeResponse, correlation_id, options.typeBaseUri);
      }
    })();
  };
  const server: Server | TlsServer =
    options.tls === undefined ? createServer(handle) : createTlsServer({ key: options.tls.key, cert: options.tls.cert }, handle);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const bound = (): void => {
      server.removeListener("error", reject);
      resolve();
    };
    if (options.host === undefined) server.listen(options.port, bound);
    else server.listen(options.port, options.host, bound);
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : options.port;
  fallbackHost = `${boundHost.includes(":") ? `[${boundHost}]` : boundHost}:${String(port)}`;
  return {
    server,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err === undefined || err === null ? resolve() : reject(err)));
      }),
  };
}
