import { request as plainRequest } from "node:http";
import type { IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { request } from "node:https";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { localCertificate } from "../../dev-stack/test/fixtures/local-certificate.js";
import { listen, nodePeerAddress } from "@yourfriendaaron/capability/node-server";
import type { ListeningServer } from "@yourfriendaaron/capability/node-server";

const { certificate, key } = localCertificate("localhost");
const MAX = 1024;
const typeBaseUri = "https://acme.test/errors";

function call(port: number, method: string, path: string, body?: Buffer): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "localhost", port, method, path, ca: certificate }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

/** A plain-HTTP call that sends `chunks` one write at a time (chunked, no content-length) and any extra headers. */
function plainCall(port: number, method: string, path: string, headers: Record<string, string>, chunks: Buffer[] = []): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = plainRequest({ host: "127.0.0.1", port, method, path, headers, setHost: !("host" in headers) }, (res) => {
      const body: Buffer[] = [];
      res.on("data", (chunk: Buffer) => body.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(body).toString() }));
    });
    // The bridge may close before the last chunk is written; the answer already holds what the test reads.
    req.on("error", reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

describe("listen", () => {
  let running: ListeningServer | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  const start = async (app: Hono): Promise<ListeningServer> => {
    running = await listen(app, { host: "127.0.0.1", port: 0, tls: { key: Buffer.from(key), cert: Buffer.from(certificate) }, maxBodyBytes: MAX, typeBaseUri, newCorrelationId: () => "corr-1" });
    return running;
  };

  it("carries a request to the app over TLS and keeps every set-cookie", async () => {
    const app = new Hono();
    app.get("/hello", () => {
      const headers = new Headers();
      headers.append("set-cookie", "a=1; HttpOnly; Secure; SameSite=Lax");
      headers.append("set-cookie", "b=2; HttpOnly; Secure; SameSite=Lax");
      return new Response("hi", { headers });
    });
    app.post("/echo", async (c) => c.text(await c.req.text()));
    const { port } = await start(app);
    const get = await call(port, "GET", "/hello");
    expect(get.status).toBe(200);
    expect(get.text).toBe("hi");
    expect(get.headers["set-cookie"]).toEqual(["a=1; HttpOnly; Secure; SameSite=Lax", "b=2; HttpOnly; Secure; SameSite=Lax"]);
    expect((await call(port, "POST", "/echo", Buffer.from("body"))).text).toBe("body");
  });

  it("refuses a body past the cap with a problem document that closes the connection", async () => {
    const app = new Hono();
    app.post("/echo", async (c) => c.text(await c.req.text()));
    const { port } = await start(app);
    const big = await call(port, "POST", "/echo", Buffer.alloc(MAX + 1));
    expect(big.status).toBe(413);
    expect(big.headers["content-type"]).toBe("application/problem+json");
    expect(big.headers.connection).toBe("close");
    expect(big.headers["x-correlation-id"]).toBe("corr-1");
    expect(big.headers["x-content-type-options"]).toBe("nosniff");
    expect(JSON.parse(big.text)).toMatchObject({ status: 413, code: "payload_too_large", correlation_id: "corr-1" });
    expect((await call(port, "POST", "/echo", Buffer.alloc(MAX))).status).toBe(200);
  });

  it("answers a throw with a generic 500 and a logged line carrying the same id", async () => {
    const lines: { event: string; fields: Record<string, string | number | boolean> }[] = [];
    const app = new Hono();
    app.get("/boom", () => {
      throw new Error("boom");
    });
    app.onError(() => {
      // A connection the app lost, not the client's.
      throw Object.assign(new Error("again"), { code: "ECONNRESET" });
    });
    running = await listen(app, {
      port: 0,
      host: "127.0.0.1",
      tls: { key: Buffer.from(key), cert: Buffer.from(certificate) },
      maxBodyBytes: MAX,
      typeBaseUri,
      newCorrelationId: () => "corr-2",
      logger: { internal: (event, fields) => lines.push({ event, fields }) },
    });
    const res = await call(running.port, "GET", "/boom");
    expect(res.status).toBe(500);
    expect(res.headers["x-correlation-id"]).toBe("corr-2");
    expect(res.text).not.toContain("boom");
    expect(lines[0]?.event).toBe("surface_error");
    expect(lines[0]?.fields.correlation_id).toBe("corr-2");
  });

  it("answers TRACE with 405 and the methods it carries, and logs no failure of its own", async () => {
    const lines: string[] = [];
    const app = new Hono();
    app.get("/hello", (c) => c.text("hi"));
    running = await listen(app, { host: "127.0.0.1", port: 0, maxBodyBytes: MAX, typeBaseUri, logger: { internal: (event) => lines.push(event) } });
    const res = await plainCall(running.port, "TRACE", "/hello", {});
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
    expect(JSON.parse(res.text)).toMatchObject({ code: "method_not_allowed", status: 405 });
    expect(lines).toEqual([]);
  });

  /** A POST whose body stops part way, then `end`; what the bridge logged once its request closed. */
  const cutOff = async (end: (req: IncomingMessage, client: Socket) => void): Promise<{ event: string; fields: Record<string, unknown> }[]> => {
    const lines: { event: string; fields: Record<string, unknown> }[] = [];
    const app = new Hono();
    app.all("*", (c) => c.text("hi"));
    running = await listen(app, { host: "127.0.0.1", port: 0, maxBodyBytes: MAX, typeBaseUri, logger: { internal: (event, fields) => lines.push({ event, fields }) } });
    const { server, port } = running;
    const client = createConnection(port, "127.0.0.1");
    client.on("error", () => undefined);
    await new Promise<void>((resolve) => {
      server.once("request", (req: IncomingMessage) => {
        req.once("data", () => end(req, client));
        req.once("close", resolve);
      });
      client.write("POST /hello HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\nabc");
    });
    // A whole request later, the bridge has read the cut-off one's end.
    await (await fetch(`http://127.0.0.1:${String(port)}/hello`)).text();
    client.destroy();
    return lines;
  };

  it("logs no failure for a client that hangs up mid-body", async () => {
    expect(await cutOff((_req, client) => client.destroy())).toEqual([]);
  });

  it("logs a body read that fails on the server's side", async () => {
    const lines = await cutOff((req) => req.destroy(new Error("the read failed")));
    expect(lines).toEqual([{ event: "surface_error", fields: expect.objectContaining({ status: 500, error_message: "the read failed" }) }]);
  });

  it("serves plain HTTP when no certificate is given", async () => {
    const app = new Hono();
    app.get("/hello", (c) => c.text(new URL(c.req.url).protocol));
    running = await listen(app, { port: 0, host: "127.0.0.1", maxBodyBytes: MAX, typeBaseUri });
    const res = await fetch(`http://127.0.0.1:${String(running.port)}/hello`);
    expect(await res.text()).toBe("http:");
  });

  it("hands the app the socket's peer address, which nodePeerAddress reads, on reads and writes alike", async () => {
    const app = new Hono();
    app.get("/peer", (c) => c.text(nodePeerAddress(c) ?? "none"));
    app.post("/peer", (c) => c.text(nodePeerAddress(c) ?? "none"));
    running = await listen(app, { port: 0, host: "127.0.0.1", maxBodyBytes: MAX, typeBaseUri });
    const base = `http://127.0.0.1:${String(running.port)}/peer`;
    expect(await (await fetch(base)).text()).toBe("127.0.0.1");
    expect(await (await fetch(base, { method: "POST", body: "x" })).text()).toBe("127.0.0.1");
    const elsewhere = new Hono().get("/", (c) => c.text(nodePeerAddress(c) ?? "none"));
    expect(await (await elsewhere.request("/")).text()).toBe("none");
  });

  it("refuses a chunked body that passes the cap with no content-length, by running total", async () => {
    const app = new Hono();
    app.post("/echo", async (c) => c.text(await c.req.text()));
    running = await listen(app, { port: 0, host: "127.0.0.1", maxBodyBytes: MAX, typeBaseUri, newCorrelationId: () => "corr-3" });
    const big = await plainCall(running.port, "POST", "/echo", {}, [Buffer.alloc(MAX / 2 + 1), Buffer.alloc(MAX / 2 + 1)]);
    expect(big.status).toBe(413);
    expect(big.headers.connection).toBe("close");
    expect(big.headers["content-type"]).toBe("application/problem+json");
    expect(JSON.parse(big.text)).toMatchObject({ status: 413, code: "payload_too_large", correlation_id: "corr-3" });
    const fits = await plainCall(running.port, "POST", "/echo", {}, [Buffer.from("a"), Buffer.from("b")]);
    expect(fits.text).toBe("ab");
  });

  it("mints a cor_ correlation id for its own refusals when none is given, so the next hop honours it", async () => {
    const app = new Hono();
    app.post("/echo", async (c) => c.text(await c.req.text()));
    running = await listen(app, { port: 0, host: "127.0.0.1", maxBodyBytes: MAX, typeBaseUri });
    const big = await plainCall(running.port, "POST", "/echo", {}, [Buffer.alloc(MAX + 1)]);
    expect(big.status).toBe(413);
    expect(big.headers["x-correlation-id"]).toMatch(/^cor_[A-Za-z0-9_-]{1,60}$/);
    expect(JSON.parse(big.text).correlation_id).toBe(big.headers["x-correlation-id"]);
  });

  it("reads an ingress's x-forwarded-proto: https as an https URL over plain HTTP", async () => {
    const app = new Hono();
    app.get("/hello", (c) => c.text(new URL(c.req.url).protocol));
    running = await listen(app, { port: 0, host: "127.0.0.1", maxBodyBytes: MAX, typeBaseUri });
    expect((await plainCall(running.port, "GET", "/hello", { "x-forwarded-proto": "https" })).text).toBe("https:");
  });

  it.each(["exa mple.test", "evil.test/x", "user@acme.test"])("answers Host %s with a problem 400 and no error line", async (host) => {
    const lines: string[] = [];
    const app = new Hono();
    app.get("/hello", (c) => c.text("hi"));
    running = await listen(app, {
      port: 0,
      host: "127.0.0.1",
      maxBodyBytes: MAX,
      typeBaseUri,
      newCorrelationId: () => "corr-4",
      logger: { internal: (event) => lines.push(event) },
    });
    const res = await plainCall(running.port, "GET", "/hello", { host });
    expect(res.status).toBe(400);
    expect(res.headers["content-type"]).toBe("application/problem+json");
    expect(JSON.parse(res.text)).toMatchObject({ status: 400, code: "bad_request", correlation_id: "corr-4" });
    expect(lines).toEqual([]);
  });

  it("brackets an IPv6 bind address in the URL a request without a Host header reads", async () => {
    const app = new Hono();
    app.get("/hello", (c) => c.text(new URL(c.req.url).host));
    try {
      running = await listen(app, { port: 0, host: "::1", maxBodyBytes: MAX, typeBaseUri });
    } catch {
      return; // No IPv6 loopback on this host.
    }
    const answer = await new Promise<Answer>((resolve, reject) => {
      // HTTP/1.0 lets a request carry no Host header, so the bridge falls back to its bind address.
      const socket = createConnection({ host: "::1", port: running?.port ?? 0 }, () => socket.end("GET /hello HTTP/1.0\r\n\r\n"));
      const chunks: Buffer[] = [];
      socket.on("data", (chunk: Buffer) => chunks.push(chunk));
      socket.on("error", reject);
      socket.on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        resolve({ status: Number(raw.split(" ")[1]), headers: {}, text: raw.slice(raw.indexOf("\r\n\r\n") + 4) });
      });
    });
    expect(answer.status).toBe(200);
    expect(answer.text).toBe(`[::1]:${String(running.port)}`);
  });
});
