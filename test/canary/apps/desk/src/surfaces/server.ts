/* eslint-disable actionspace/no-foreign-framework-idiom -- Hono's middleware continuation and the Node HTTP bridge, not Express */
/**
 * desk's server: its REST surface, the built UI under `dist-ui`, and a
 * person's browser session through the kernel with the web sign-in kit
 * (`IDN-09` 9b): `/auth/login`, `/auth/callback` and `/auth/logout`, its
 * session cookie committed on every response, assets included.
 *
 * SECURITY: the access token never leaves the server's memory and the sealed
 * cookie; the browser never receives one. Every document and asset carries
 * the app posture and every API answer the JSON one (`SEC-16`, `SEC-17`).
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, normalize } from "node:path";
import { Hono } from "hono";
import type { Context } from "hono";
import { errorLogFields, securityHeaders } from "@yourfriendaaron/capability";
import type { AuthzContext, Invoke, Logger, Registry } from "@yourfriendaaron/capability";
import type { KernelVerifier } from "@yourfriendaaron/capability/jwt";
import { mountRest } from "@yourfriendaaron/capability/rest";
import { createWebSession } from "@yourfriendaaron/capability/web-session";
import { SCOPES } from "../capabilities/desk/notes.js";

export interface DeskServerOptions {
  /** desk's own origin, its token audience. */
  origin: string;
  /** The kernel desk signs people in through: its base URL, desk's web client, and the resource its tokens are for. */
  kernel: { dialUrl: string; clientId: string; clientSecret: string; resource: string };
  /** The kernel verifier every session's access token is verified with on each call (`JWT-06`). */
  verifier: KernelVerifier;
  /** SECRET. 32 bytes; seals the session cookies. */
  sessionKey: Buffer;
  /** The kit's kernel fetch, clock and token deadline; the kit's own where absent. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  tokenDeadlineMs?: number;
  /** The capability runtime mountRest serves. */
  runtime: { registry: Registry; invoke: Invoke };
  /** The built UI. */
  uiDir: string;
  build: string;
  logger: Logger;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/** A file under the built UI, or `undefined` when it is missing or the path would escape it. */
function assetOf(uiDir: string, path: string): { body: Buffer; type: string } | undefined {
  const relative = normalize(path).replace(/^([/\\])+/, "");
  if (relative.startsWith("..") || relative.includes("\0")) return undefined;
  try {
    return { body: readFileSync(join(uiDir, relative)), type: CONTENT_TYPES[relative.slice(relative.lastIndexOf("."))] ?? "application/octet-stream" };
    // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- a missing UI file is not found, so the static answer is its 404
  } catch {
    return undefined;
  }
}

/** The paths the UI never answers: the API and the sign-in kit's. */
const NOT_UI = /^\/(?:v1|auth)\//;

export function createDeskApp(options: DeskServerOptions): Hono {
  const { logger } = options;
  const { verifier } = options;
  const webSession = createWebSession({
    app: "desk",
    origin: options.origin,
    redirectUri: `${options.origin}/auth/callback`,
    kernel: { ...options.kernel, scopes: [SCOPES.NOTES_READ, SCOPES.NOTES_WRITE] },
    key: options.sessionKey,
    logger,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.tokenDeadlineMs === undefined ? {} : { tokenDeadlineMs: options.tokenDeadlineMs }),
  });
  const person = (c: Context, correlationId?: string): Promise<AuthzContext> =>
    webSession.authenticate(c, (token) => verifier.verify(token, "fresh", correlationId === undefined ? {} : { correlation_id: correlationId }));

  const app = new Hono();
  app.use("*", async (c, next) => {
    await next();
    const json = c.req.path.startsWith("/v1/") || c.req.path === "/health";
    for (const [name, value] of Object.entries(securityHeaders(json ? "json" : "app"))) {
      if (!c.res.headers.has(name)) c.header(name, value);
    }
  });
  app.use("*", webSession.middleware());
  webSession.mount(app);

  app.use("*", async (c, next) => {
    const path = c.req.path;
    if (NOT_UI.test(path)) return next();
    if (path === "/health") return c.text("ok");
    if (path === "/") {
      // A person's page needs their session; a signed-out browser is sent to sign in.
      await person(c);
      const index = assetOf(options.uiDir, "index.html");
      if (index === undefined) return c.text("the UI is not built", 503);
      return c.body(index.body.toString("utf8"), 200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    }
    const asset = assetOf(options.uiDir, path);
    if (asset === undefined) return c.text("not found", 404);
    const bytes = asset.body.buffer.slice(asset.body.byteOffset, asset.body.byteOffset + asset.body.byteLength) as ArrayBuffer;
    return c.body(bytes, 200, {
      "content-type": asset.type,
      "cache-control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store",
    });
  });

  mountRest(app, {
    registry: options.runtime.registry,
    invoke: options.runtime.invoke,
    authenticate: (c, request) => person(c, request.correlation_id),
    logger,
    typeBaseUri: `${options.origin}/errors`,
    newCorrelationId: () => `cor_${crypto.randomUUID()}`,
    newRequestId: () => `req_${crypto.randomUUID()}`,
    build: { stamp: options.build },
  });
  return app;
}

function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, value);
  }
  return headers;
}

async function bodyOf(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length === 0 ? undefined : Buffer.concat(chunks);
}

export interface DeskListener {
  close(): Promise<void>;
}

/** Serves `app` over TLS on the loopback interface at `port`. */
export async function listenDesk(app: Hono, options: { port: number; tls: { key: Buffer; cert: Buffer }; logger: Logger }): Promise<DeskListener> {
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      try {
        const method = req.method ?? "GET";
        const body = method === "GET" || method === "HEAD" ? undefined : await bodyOf(req);
        const response = await app.fetch(
          new Request(`https://${req.headers.host ?? `localhost:${String(options.port)}`}${req.url ?? "/"}`, {
            method,
            headers: headersOf(req),
            ...(body === undefined ? {} : { body: new Uint8Array(body) }),
          }),
        );
        const out: Record<string, string | string[]> = {};
        response.headers.forEach((value, name) => {
          if (name !== "set-cookie") out[name] = value;
        });
        const cookies = response.headers.getSetCookie();
        if (cookies.length > 0) out["set-cookie"] = cookies;
        const payload = response.body === null ? undefined : Buffer.from(await response.arrayBuffer());
        res.writeHead(response.status, out);
        res.end(payload);
      } catch (error) {
        options.logger.internal("surface_error", { surface: "rest", ...errorLogFields(error) });
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("desk server error");
      }
    })();
  };
  const server = createServer({ key: options.tls.key, cert: options.tls.cert }, handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error === undefined || error === null ? resolve() : reject(error)));
      }),
  };
}
