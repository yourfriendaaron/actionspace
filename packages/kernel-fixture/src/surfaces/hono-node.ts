/* eslint-disable actionspace/no-foreign-framework-idiom -- this file is the Node HTTP bridge itself; no handler here writes a response directly */
/**
 * A minimal `node:http(s)` bridge for a Hono app, as the fixture's app server
 * needs one. The kernel's own bridge is the package's (`surface/server.ts`);
 * this fixture has no host runtime and no request-body budget beyond the test.
 */

import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Hono } from "hono";
import { errorLogFields } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";

export interface HonoNodeOptions {
  app: Hono;
  port: number;
  host?: string;
  tls?: { key: Buffer; cert: Buffer };
  /** Receives `surface_error` before a request's 500 (`OBS-05a`). */
  logger: Logger;
}

export interface HonoNodeServer {
  port: number;
  close(): Promise<void>;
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

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length === 0 ? undefined : Buffer.concat(chunks);
}

export async function startHonoNode(options: HonoNodeOptions): Promise<HonoNodeServer> {
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      try {
        const host = req.headers.host ?? `localhost:${String(options.port)}`;
        const url = `${options.tls === undefined ? "http" : "https"}://${host}${req.url ?? "/"}`;
        const method = req.method ?? "GET";
        const headers = headersOf(req);
        const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
        const response = await options.app.fetch(
          new Request(url, { method, headers, ...(body === undefined ? {} : { body }) }),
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
        res.end("fixture server error");
      }
    })();
  };

  const server: Server =
    options.tls === undefined
      ? createHttpServer(handler)
      : createHttpsServer({ key: options.tls.key, cert: options.tls.cert }, handler);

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
  return {
    port: typeof address === "object" && address !== null ? address.port : options.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined || error === null ? resolve() : reject(error)));
      }),
  };
}
