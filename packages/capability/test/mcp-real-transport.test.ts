/**
 * The agent surface over a real MCP transport and `Client`, so the SDK's own
 * argument handling runs. Pinned over the in-memory pair: argument validation
 * is the pipeline's job (`MCP-08`, step 4), so an invalid call reaches the
 * pipeline once, writes `invalid_input`, runs no handler, and returns the
 * shared envelope; a connection-held context must not outlive its token's
 * `exp` (`JWT-06` step 5).
 *
 * Pinned over HTTP, through `mcpHttpHandler` on a loopback listener with the
 * real verifier: every request's token is verified before a tool runs and a
 * failure is the `401` that names the resource metadata (`MCP-06`, `JWT-06`,
 * `JWT-07`, `SEC-10`), logged with its reason (`OBS-05b`); a foreign `Origin`
 * is `403` (`MCP-16b`); a session id is random, bound to its principal and
 * never authentication (`MCP-20`), its tools are the request's, its ids
 * cannot cross and its place is its own principal's to lose; the answers
 * carry the shared headers (`SEC-17`) and a `GET`'s is uncacheable (`API-18`).
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Registry, createInvoker } from "../src/index.js";
import type { AuditEnvelope, AuthzContext, Invoke } from "../src/index.js";
import { mcpHttpHandler, mountMcp } from "../src/surfaces/mcp.js";
import type { McpHttpDeps } from "../src/surfaces/mcp.js";
import { corsResponseHeaders, securityHeaders } from "../src/surfaces/security-headers.js";
import { captureLogger, createTestTokens } from "../src/testing.js";
import { descriptor, silentLogger, testContext, testPorts } from "./helpers.js";

const TYPE_BASE_URI = "https://acme.com/errors";
const APP = "crm";
const TOOL = "crm_create_firm";

/** A clock a test can move; `ports.now` and the surface's clock are the same function. */
function clock(startMs = Date.parse("2026-05-08T18:54:00.000Z")) {
  let t = startMs;
  return {
    now: () => new Date(t),
    advance: (seconds: number) => {
      t += seconds * 1000;
    },
  };
}

interface Harness {
  client: Client;
  rec: { rows: AuditEnvelope[]; logs: Array<{ event: string }> };
  pipelineCalls: () => number;
  seen: unknown[];
  close: () => Promise<void>;
}

/** One capability, one real in-memory client/server pair. */
async function harness(args: {
  now: () => Date;
  ctx?: AuthzContext;
  input?: z.ZodType;
  /** The capability's output and the firm its handler answers, for a release that adds a field. */
  output?: z.ZodType;
  firm?: Record<string, unknown>;
  /** A client that already holds an earlier release's tool list. */
  client?: Client;
}): Promise<Harness> {
  const seen: unknown[] = [];
  const registry = new Registry();
  registry.define(
    descriptor({
      input: args.input ?? z.strictObject({ name: z.string().min(1).max(200) }),
      ...(args.output === undefined ? {} : { output: args.output }),
      handler: async (input: unknown) => {
        seen.push(input);
        return { firm: { id: "frm_01", name: (input as { name: string }).name, ...args.firm } };
      },
    }),
  );

  const { ports, rec } = testPorts({ now: args.now });
  const invoke = createInvoker(ports);
  let calls = 0;
  const counting = (async (
    cap: Parameters<Invoke>[0],
    raw: unknown,
    ctx: AuthzContext,
    meta: Parameters<Invoke>[3],
  ) => {
    calls += 1;
    return invoke(cap, raw, ctx, meta);
  }) as Invoke;

  const server = new McpServer({ name: APP, version: "1.0.0" });
  mountMcp(server, {
    logger: silentLogger,
    app: APP,
    registry,
    invoke: counting,
    ctx: args.ctx ?? testContext(),
    typeBaseUri: TYPE_BASE_URI,
    newCorrelationId: () => "cor_mcp_1",
    newRequestId: () => "req_mcp_1",
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = args.client ?? new Client({ name: "mcp-real-transport-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    rec,
    pipelineCalls: () => calls,
    seen,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** The JSON-RPC error a call was refused with (`MCP-22`). */
async function rpcError(call: Promise<unknown>): Promise<McpError> {
  try {
    await call;
  } catch (err) {
    if (err instanceof McpError) return err;
    throw err;
  }
  throw new Error("expected a JSON-RPC error");
}

function textOf(result: unknown): Record<string, unknown> {
  // `callTool`'s task-shaped union member carries `toolResult` instead of `content`.
  const content = (result as CallToolResult).content;
  if (content === undefined || content.length === 0) {
    throw new Error("no content in tool result");
  }
  const first = content[0];
  if (first === undefined || first.type !== "text") {
    throw new Error("no text content in tool result");
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("mcp over a real in-memory transport: validation is the pipeline's", () => {
  it("publishes the capability's real, strict input schema in tools/list", async () => {
    const h = await harness({ now: clock().now });
    const list = await h.client.listTools();
    const tool = list.tools.find((t) => t.name === TOOL);
    expect(tool).toBeDefined();
    // The capability's own closed schema (`CAP-06`: `additionalProperties: false`).
    expect(tool?.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["name"],
    });
    expect(tool?.inputSchema.properties).toHaveProperty("name");
    // `MCP-03`: all four annotations, explicitly.
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    await h.close();
  });

  it("refuses invalid arguments through step 4: one invocation, an audit row, no handler, the envelope in the text content (ERR-06)", async () => {
    const h = await harness({ now: clock().now });
    const result = await h.client.callTool({ name: TOOL, arguments: { name: "" } });

    // `MCP-22`: an `isError` result the model can correct from, not a protocol error.
    expect(result.isError).toBe(true);
    const envelope = textOf(result);
    // The shared envelope, not the SDK's "Input validation error: ..." string.
    expect(envelope).toMatchObject({ code: "invalid_input", status: 422 });
    expect(Array.isArray(envelope.errors)).toBe(true);
    expect((envelope.errors as unknown[]).length).toBeGreaterThan(0);

    // Step 4 ran: the pipeline entered once, the handler never.
    expect(h.pipelineCalls()).toBe(1);
    expect(h.seen).toHaveLength(0);
    expect(h.rec.rows.map((r) => r.error_code)).toEqual(["invalid_input"]);
    await h.close();
  });

  it("carries a valid call through to the handler and back", async () => {
    const h = await harness({ now: clock().now });
    const result = await h.client.callTool({ name: TOOL, arguments: { name: "Northwind" } });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    expect(h.pipelineCalls()).toBe(1);
    expect(h.seen).toEqual([{ name: "Northwind" }]);
    expect(h.rec.rows.at(-1)?.result).toBe("success");
    await h.close();
  });

  it("accepts a result with an added output field on a client holding the earlier tool list (MCP-05, API-15)", async () => {
    const client = new Client({ name: "mcp-real-transport-test", version: "1.0.0" });
    const before = await harness({ now: clock().now, client });
    const tool = (await client.listTools()).tools.find((t) => t.name === TOOL);
    await before.close();

    // The next release adds `city`; the client reconnects without listing again.
    const after = await harness({
      now: clock().now,
      client,
      output: z.object({ firm: z.object({ id: z.string(), name: z.string(), city: z.string() }) }),
      firm: { city: "Leeds" },
    });
    const result = await client.callTool({ name: TOOL, arguments: { name: "Northwind" } });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ firm: { id: "frm_01", name: "Northwind", city: "Leeds" } });
    await after.close();

    // Every output object is open, at every depth; the input stays closed (`CAP-06`).
    expect(tool?.outputSchema).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        firm: {
          type: "object",
          properties: { id: { type: "string" }, name: { type: "string" } },
          required: ["id", "name"],
        },
      },
      required: ["firm"],
    });
    expect(tool?.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
  });

  it("answers an unknown tool name with a handled, structured error", async () => {
    const h = await harness({ now: clock().now });
    const err = await rpcError(h.client.callTool({ name: "crm_no_such_tool", arguments: {} }));

    expect(err.code).toBe(-32601);
    expect(err.data).toMatchObject({ code: "not_found", status: 404 });
    expect(h.pipelineCalls()).toBe(0);
    expect(h.seen).toHaveLength(0);
    await h.close();
  });
});

describe("mcp over a real in-memory transport: a held context does not outlive its token", () => {
  it("succeeds before exp, then refuses the same connection after exp with the structured error and an audit row", async () => {
    const c = clock();
    const exp = Math.floor(c.now().getTime() / 1000) + 60;
    const ctx = testContext({
      token: {
        jti: "tok_real_01",
        iss: "https://os.acme.com",
        aud: "https://crm.acme.com",
        exp,
      },
    });
    const h = await harness({ now: c.now, ctx });

    const first = await h.client.callTool({ name: TOOL, arguments: { name: "Northwind" } });
    expect(first.isError).not.toBe(true);
    expect(h.pipelineCalls()).toBe(1);
    expect(h.seen).toHaveLength(1);

    // Past `exp` with the connection open: an invocation-time check.
    c.advance(120);

    const second = await h.client.callTool({ name: TOOL, arguments: { name: "Northwind" } });
    expect(second.isError).toBe(true);
    expect(textOf(second)).toMatchObject({ code: "invalid_token", status: 401 });

    // Refused at step 1 through the ordinary sink; the surface has no second audit path.
    expect(h.pipelineCalls()).toBe(2);
    expect(h.seen).toHaveLength(1);
    expect(h.rec.rows.at(-1)).toMatchObject({ result: "error", error_code: "invalid_token" });
    await h.close();
  });
});


const RESOURCE = "https://crm.acme.com";
const METADATA_URL = `${RESOURCE}/.well-known/oauth-protected-resource`;
// Every scope the app's tools admit (`MCP-06`): the one tool's.
const CHALLENGE = `Bearer resource_metadata="${METADATA_URL}", scope="crm:firm.create"`;
const CONSOLE = "https://console.acme.com";
const SCOPES = ["crm:firm.create"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A wait for a held call to enter the pipeline: it retries on `ran` and gives up at 10 s with the count it saw. */
const RAN = { timeout: 10_000, interval: 5 };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

interface Sent {
  token?: string;
  session?: string;
  origin?: string;
  method?: string;
  raw?: string;
  headers?: Record<string, string>;
}

/** `mcpHttpHandler` behind a loopback HTTP listener, with the real verifier and the real pipeline. */
async function edge(
  overrides: Partial<McpHttpDeps> = {},
  handler?: (input: unknown) => Promise<unknown>,
  wrap: (real: McpHttpDeps["verifier"]) => McpHttpDeps["verifier"] = (real) => real,
) {
  const tokens = await createTestTokens({ audience: RESOURCE });
  const logger = captureLogger();
  const registry = new Registry();
  registry.define(descriptor(handler === undefined ? {} : { handler }));
  const { ports, rec } = testPorts({ now: () => new Date() });
  const invoke = createInvoker(ports);
  /** Who each call ran as, read where the pipeline is entered. */
  const ran: Array<{ sub: string; jti: string; correlation_id: string }> = [];
  let n = 0;
  const handle = mcpHttpHandler({
    app: APP,
    version: "1.0.0",
    registry,
    invoke: ((cap, raw, ctx, meta) => {
      ran.push({ sub: ctx.principal.sub, jti: ctx.token?.jti ?? "", correlation_id: meta.correlation_id });
      return invoke(cap, raw, ctx, meta);
    }) as Invoke,
    verifier: wrap(tokens.verifier(logger)),
    allowedOrigins: [CONSOLE],
    resourceMetadataUrl: METADATA_URL,
    typeBaseUri: TYPE_BASE_URI,
    newCorrelationId: () => `cor_edge_${String((n += 1))}`,
    newRequestId: () => `req_edge_${String((n += 1))}`,
    logger,
    ...overrides,
  });

  const listener = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
      const body = chunks.length === 0 ? null : Buffer.concat(chunks);
      const answer = await handle(new Request(`http://127.0.0.1${req.url ?? "/"}`, { method: req.method ?? "GET", headers, body }));
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      res.end(Buffer.from(await answer.arrayBuffer()));
    })();
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => listener.close(() => resolve())));
  const url = `http://127.0.0.1:${String((listener.address() as AddressInfo).port)}/mcp`;

  const send = async (rpc: Record<string, unknown> | undefined, sent: Sent = {}) => {
    const method = sent.method ?? "POST";
    const res = await fetch(url, {
      method,
      headers: {
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        accept: "application/json, text/event-stream",
        ...(sent.token === undefined ? {} : { authorization: `Bearer ${sent.token}` }),
        ...(sent.session === undefined ? {} : { "mcp-session-id": sent.session }),
        ...(sent.origin === undefined ? {} : { origin: sent.origin }),
        ...sent.headers,
      },
      ...(method === "POST" ? { body: sent.raw ?? JSON.stringify({ jsonrpc: "2.0", id: 1, ...rpc }) } : {}),
    });
    const text = await res.text();
    return { res, text, json: (text === "" ? {} : JSON.parse(text)) as Record<string, unknown> & { result?: CallToolResult; error?: { code: number; data?: unknown } } };
  };
  const mint = (claims: Record<string, unknown> = {}) => tokens.mint({ sub: "usr_alice", scopes: SCOPES, ...claims });
  const initialize = (sent: Sent) =>
    send({ method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1.0.0" } } }, sent);
  const call = (sent: Sent, name = "Northwind", id: number | string = 1) =>
    send({ id, method: "tools/call", params: { name: TOOL, arguments: { name } } }, sent);
  const list = (sent: Sent) => send({ method: "tools/list" }, sent);
  /** A session opened with `token`. */
  const session = async (token: string) => {
    const opened = await initialize({ token });
    expect(opened.res.status).toBe(200);
    return opened.res.headers.get("mcp-session-id") ?? "";
  };
  const expired = () => {
    const now = Math.floor(Date.now() / 1000);
    return mint({ iat: now - 600, exp: now - 300 });
  };
  return { url, tokens, logger, rec, ran, send, mint, initialize, call, list, session, expired };
}

type Answer = Awaited<ReturnType<Awaited<ReturnType<typeof edge>>["send"]>>;

/** `MCP-06`, `JWT-07`: the one refusal, whatever failed. */
function expectChallenge(answer: Answer): void {
  expect(answer.res.status).toBe(401);
  expect(answer.res.headers.get("www-authenticate")).toBe(CHALLENGE);
  expect(answer.res.headers.get("content-type")).toBe("application/problem+json");
  expect(answer.json).toEqual({
    type: `${TYPE_BASE_URI}/invalid_token`,
    title: "Invalid token",
    status: 401,
    code: "invalid_token",
    detail: "The token could not be verified.",
    correlation_id: answer.res.headers.get("x-correlation-id"),
  });
}

describe("mcp over HTTP: every request is authenticated at the edge (MCP-06, JWT-06, JWT-07, SEC-10)", () => {
  it("answers a request with no token 401, naming the resource metadata, and logs it", async () => {
    const e = await edge();
    for (const send of [e.initialize, e.call]) {
      expectChallenge(await send({}));
    }
    expect(e.logger.events("auth_failed").map((line) => line.fields)).toEqual([
      { surface: "mcp", correlation_id: "cor_edge_1", reason: "credentials_missing" },
      { surface: "mcp", correlation_id: "cor_edge_2", reason: "credentials_missing" },
    ]);
    expect(e.ran).toEqual([]);
  });

  it("answers an expired, wrong-audience, wrong-key or malformed token the same 401, each logged with its own reason", async () => {
    const e = await edge();
    const cases: Array<[string, string, string | undefined]> = [
      [await e.expired(), "expired", "expired"],
      [await e.mint({ aud: "https://billing.acme.com" }), "claims_invalid", "claims_invalid"],
      [await e.tokens.mintWithWrongKey({ scopes: SCOPES }), "signature_invalid", "signature_invalid"],
      ["not-a-token", "malformed", "malformed"],
    ];
    for (const [token, reason, verifierReason] of cases) {
      const before = e.logger.lines.length;
      const answer = await e.call({ token });
      expectChallenge(answer);
      // Nothing of the token, and nothing of which check failed, is in the answer.
      expect(answer.text).not.toContain(token);
      expect(answer.text).not.toContain(reason);
      const lines = e.logger.lines.slice(before);
      // One auth_failed per refused request: the alert counts it alone (`OBS-05b`, `OBS-11`).
      const counted = lines.filter((line) => line.event === "auth_failed");
      expect(counted).toHaveLength(1);
      expect(counted[0]?.fields).toMatchObject({ surface: "mcp", reason });
      expect(lines.find((line) => line.event === "token_verification_failed")?.fields).toMatchObject({ reason: verifierReason });
      expect(JSON.stringify(lines)).not.toContain(token);
    }
    expect(e.ran).toEqual([]);
  });

  it("reads the token from a Bearer Authorization header only", async () => {
    const e = await edge();
    const token = await e.mint();
    expectChallenge(await e.call({ headers: { authorization: `Basic ${token}` } }));
    expectChallenge(await e.call({ headers: { authorization: token } }));
    const inQuery = await fetch(`${e.url}?access_token=${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(inQuery.status).toBe(401);
    expect(e.logger.events("auth_failed").map((line) => line.fields["reason"])).toEqual(["malformed", "malformed", "credentials_missing"]);
    expect(e.ran).toEqual([]);
  });

  it("carries a valid request from a real client to the tool, as the token's principal and under the request's correlation id", async () => {
    const e = await edge();
    const token = await e.mint();
    const client = new Client({ name: "mcp-real-transport-test", version: "1.0.0" });
    // The SDK's client transport declares `sessionId` wider than its own `Transport` under `exactOptionalPropertyTypes`.
    const transport = new StreamableHTTPClientTransport(new URL(e.url), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    await client.connect(transport as Parameters<Client["connect"]>[0]);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([TOOL]);
    const result = await client.callTool({ name: TOOL, arguments: { name: "Northwind" } });
    expect(result.structuredContent).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    await client.close();

    expect(e.ran.map((run) => run.sub)).toEqual(["usr_alice"]);
    expect(e.rec.rows.at(-1)).toMatchObject({ result: "success", request: { correlation_id: e.ran[0]?.correlation_id } });

    const direct = await e.call({ token, headers: { "x-correlation-id": "cor_from_client" } });
    expect(direct.res.status).toBe(200);
    expect(direct.res.headers.get("x-correlation-id")).toBe("cor_from_client");
    expect(e.ran.at(-1)?.correlation_id).toBe("cor_from_client");
    expect(e.rec.rows.at(-1)).toMatchObject({ result: "success", request: { correlation_id: "cor_from_client" } });
  });

  it("verifies each request's own token: nothing a first request proved carries to a second", async () => {
    const e = await edge();
    expect((await e.call({ token: await e.mint() })).res.status).toBe(200);
    expectChallenge(await e.call({}));
    expectChallenge(await e.call({ token: await e.expired() }));
    // A token without the scope reaches the pipeline as itself and is refused there.
    const unscoped = await e.call({ token: await e.mint({ scopes: [] }) });
    expect(unscoped.json.error?.code).toBe(-32601);
    expect(e.ran.map((run) => run.sub)).toEqual(["usr_alice"]);
  });

  it("serves the live catalog when the app turns it on, running a dispatched write as the request's own token", async () => {
    const e = await edge({ liveCatalog: true });
    const token = await e.mint();
    const listed = await e.list({ token });
    expect((listed.json.result as unknown as { tools: { name: string }[] }).tools.map((tool) => tool.name)).toEqual([TOOL, "crm_find_tools", "crm_run_read", "crm_run_write"]);
    const run = await e.send({ method: "tools/call", params: { name: "crm_run_write", arguments: { name: TOOL, arguments: { name: "Northwind" } } } }, { token });
    expect(run.json.result?.structuredContent).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    expect(e.ran.map((one) => one.sub)).toEqual(["usr_alice"]);
    expect(e.rec.rows.at(-1)).toMatchObject({ action: "crm.create_firm", result: "success", surface: "mcp" });
  });

  it("keeps no session by default: an id names nothing and stands in for no token", async () => {
    const e = await edge();
    const opened = await e.initialize({ token: await e.mint() });
    expect(opened.res.status).toBe(200);
    expect(opened.res.headers.get("mcp-session-id")).toBeNull();
    expectChallenge(await e.call({ session: "ses_guessed" }));
    const asBob = await e.call({ session: "ses_guessed", token: await e.mint({ sub: "usr_bob" }) });
    expect(asBob.res.status).toBe(200);
    expect(e.ran.map((run) => run.sub)).toEqual(["usr_bob"]);
  });

  it("answers an unparseable body with the envelope and an oversized one 413, after authenticating", async () => {
    const e = await edge({ maxBodyBytes: 256 });
    const token = await e.mint();
    const garbled = await e.send(undefined, { token, raw: "{not json" });
    expect(garbled.res.status).toBe(400);
    expect(garbled.json.error).toMatchObject({ code: -32700, data: { code: "bad_request", status: 400 } });
    const large = await e.send(undefined, { token, raw: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(400) } }) });
    expect(large.res.status).toBe(413);
    expect(large.json).toMatchObject({ code: "payload_too_large" });
    expectChallenge(await e.send(undefined, { raw: "{not json" }));
  });

  it("refuses at boot a registry it cannot project and a challenge a header cannot carry", () => {
    const base = { app: APP, version: "1.0.0", invoke: (() => undefined) as unknown as Invoke, verifier: { verify: () => Promise.reject(new Error("unused")) }, allowedOrigins: [], resourceMetadataUrl: METADATA_URL, typeBaseUri: TYPE_BASE_URI, newCorrelationId: () => "cor_1", newRequestId: () => "req_1", logger: silentLogger };
    const arrays = new Registry();
    arrays.define(descriptor({ output: z.array(z.string()) }));
    expect(() => mcpHttpHandler({ ...base, registry: arrays })).toThrow(/MCP-05/);
    expect(() => mcpHttpHandler({ ...base, registry: new Registry(), resourceMetadataUrl: "https://crm.acme.com/\r\nx: y" })).toThrow(/CR or LF/);
  });

  it("refuses a call the transport hands over without the context its request verified", async () => {
    const e = await edge();
    const token = await e.mint();
    // The SDK passing a copy of `authInfo` is the failure this guards: no context is assumed in its place.
    const real = WebStandardStreamableHTTPServerTransport.prototype.handleRequest;
    WebStandardStreamableHTTPServerTransport.prototype.handleRequest = function (request, options) {
      return real.call(this, request, options === undefined ? options : { ...options, authInfo: { ...options.authInfo } as never });
    };
    closers.push(async () => {
      WebStandardStreamableHTTPServerTransport.prototype.handleRequest = real;
    });
    for (const answer of [await e.call({ token }), await e.list({ token })]) {
      expect(answer.json.error).toMatchObject({ code: -32603, data: { code: "internal_error", status: 500 } });
    }
    expect(e.ran).toEqual([]);
    expect(e.logger.events("surface_error")).toHaveLength(2);
  });
});

describe("mcp over HTTP: Origin is held to the allowlist on every request (MCP-16b)", () => {
  it("refuses a foreign Origin 403 before it reads a token, with or without a valid one", async () => {
    const e = await edge();
    const token = await e.mint();
    for (const sent of [{ token }, {}, { token, method: "GET" }, { method: "OPTIONS" }, { token, origin: "null" }] as Sent[]) {
      const answer = await e.send({ method: "tools/call", params: { name: TOOL, arguments: { name: "Northwind" } } }, { origin: "https://evil.example", ...sent });
      expect(answer.res.status).toBe(403);
      expect(answer.json).toMatchObject({ code: "forbidden", status: 403 });
      expect(answer.res.headers.get("access-control-allow-origin")).toBeNull();
      expect(answer.res.headers.get("www-authenticate")).toBeNull();
    }
    // A near miss is a mismatch: the list is exact.
    for (const origin of [`${CONSOLE}:8443`, "http://console.acme.com", `${CONSOLE}.evil.example`, `${CONSOLE}/`]) {
      expect((await e.call({ token, origin })).res.status).toBe(403);
    }
    expect(e.ran).toEqual([]);
  });

  it("serves an allowed Origin and names it alone in the CORS answer (SEC-17)", async () => {
    const e = await edge();
    const answer = await e.call({ token: await e.mint(), origin: CONSOLE });
    expect(answer.res.status).toBe(200);
    expect(answer.res.headers.get("access-control-allow-origin")).toBe(CONSOLE);
    expect(answer.res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(answer.res.headers.get("vary")).toBe("origin");
    // An allowed origin is still authenticated.
    expectChallenge(await e.call({ origin: CONSOLE }));

    const preflight = await e.send(undefined, { method: "OPTIONS", origin: CONSOLE });
    expect(preflight.res.status).toBe(204);
    expect(preflight.res.headers.get("access-control-allow-origin")).toBe(CONSOLE);
    expect(preflight.res.headers.get("access-control-allow-methods")).toBe("POST");
    expect(preflight.res.headers.get("access-control-allow-headers")).toContain("authorization");
    expect(e.ran).toHaveLength(1);
  });

  it("serves a request with no Origin, which no browser sends, and answers it no CORS header", async () => {
    const e = await edge();
    const answer = await e.call({ token: await e.mint() });
    expect(answer.res.status).toBe(200);
    expect(answer.res.headers.get("access-control-allow-origin")).toBeNull();
    expect(e.ran).toHaveLength(1);
  });

  it("refuses at boot an allowlist entry that is not one exact origin", () => {
    const registry = new Registry();
    const boot = (origin: string) => () =>
      mcpHttpHandler({ app: APP, version: "1.0.0", registry, invoke: (() => undefined) as unknown as Invoke, verifier: { verify: () => Promise.reject(new Error("unused")) }, allowedOrigins: [origin], resourceMetadataUrl: METADATA_URL, typeBaseUri: TYPE_BASE_URI, newCorrelationId: () => "cor_1", newRequestId: () => "req_1", logger: silentLogger });
    for (const origin of ["*", "https://*.acme.com", `${CONSOLE}/`, `${CONSOLE}/app`, "console.acme.com"]) {
      expect(boot(origin)).toThrow(/MCP-16b/);
    }
    // `MCP-16`: a page served over http is refused, the developer's own loopback aside.
    for (const origin of ["http://console.acme.com", "http://10.0.0.5:3000", "ws://console.acme.com"]) expect(boot(origin)).toThrow(/MCP-16:/);
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173", "https://console.acme.com:8443"]) expect(boot(origin)).not.toThrow();
  });

  it("refuses a wildcard in any list of a CORS policy (SEC-17)", () => {
    for (const policy of [{ exposedHeaders: ["*"] }, { allowedHeaders: ["authorization", "*"] }, { allowedMethods: ["*"] }, { allowedOrigins: ["*"] }, { exposedHeaders: ["a, b"] }]) {
      expect(() => corsResponseHeaders({ origin: CONSOLE, policy: { allowedOrigins: [CONSOLE], ...policy } })).toThrow(/SEC-17/);
    }
  });

  it("lets a page on an allowed origin read the challenge and the correlation id", async () => {
    const e = await edge();
    const refused = await e.call({ origin: CONSOLE });
    expectChallenge(refused);
    expect(refused.res.headers.get("access-control-expose-headers")).toBe("www-authenticate, x-correlation-id");
    // No origin, no permission.
    expect((await e.call({})).res.headers.get("access-control-expose-headers")).toBeNull();
  });
});

describe("mcp over HTTP: the answers carry the shared headers (SEC-17, API-18)", () => {
  it("sends the security headers on a success, a 401, a 403 and a preflight", async () => {
    const e = await edge();
    const token = await e.mint();
    const answers = [await e.call({ token }), await e.call({}), await e.call({ token, origin: "https://evil.example" }), await e.send(undefined, { method: "OPTIONS", origin: CONSOLE })];
    expect(answers.map((answer) => answer.res.status)).toEqual([200, 401, 403, 204]);
    for (const answer of answers) {
      for (const [name, value] of Object.entries(securityHeaders("json"))) expect(answer.res.headers.get(name)).toBe(value);
      expect(answer.res.headers.get("x-correlation-id")).toMatch(/^cor_edge_/);
    }
  });

  it("declares every answer to a GET uncacheable, and opens no stream on one", async () => {
    const e = await edge();
    const authenticated = await e.send(undefined, { method: "GET", token: await e.mint() });
    expect(authenticated.res.status).toBe(405);
    expect(authenticated.res.headers.get("allow")).toBe("POST");
    expect(authenticated.json).toMatchObject({ code: "method_not_allowed" });
    const anonymous = await e.send(undefined, { method: "GET" });
    expectChallenge(anonymous);
    for (const answer of [authenticated, anonymous]) expect(answer.res.headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("mcp over HTTP with sessions: a session id is never authentication (MCP-20)", () => {
  it("makes each id from the cryptographic random source", async () => {
    const e = await edge({ sessions: {} });
    const token = await e.mint();
    const ids = await Promise.all(Array.from({ length: 8 }, () => e.session(token)));
    for (const id of ids) expect(id).toMatch(UUID);
    expect(new Set(ids).size).toBe(8);
  });

  it("answers a session id with no token MCP-06's 401", async () => {
    const e = await edge({ sessions: {} });
    const session = await e.session(await e.mint());
    expectChallenge(await e.call({ session }));
    expectChallenge(await e.send(undefined, { method: "DELETE", session }));
    expect(e.ran).toEqual([]);
    // The session is untouched by the refusals.
    expect((await e.call({ session, token: await e.mint() })).res.status).toBe(200);
  });

  it("refuses a session to any principal but the one that opened it, as it does an unknown id", async () => {
    const e = await edge({ sessions: {} });
    const session = await e.session(await e.mint());
    const bob = await e.mint({ sub: "usr_bob" });
    const service = await e.mint({ principal_type: "service" });

    const unknown = await e.call({ session: "00000000-0000-4000-8000-000000000000", token: bob });
    for (const token of [bob, service]) {
      const stolen = await e.call({ session, token });
      expect(stolen.res.status).toBe(404);
      // Nothing tells a caller the id exists.
      expect({ ...stolen.json, correlation_id: "" }).toEqual({ ...unknown.json, correlation_id: "" });
      expect((await e.send(undefined, { method: "DELETE", session, token })).res.status).toBe(404);
    }
    expect(unknown.json).toMatchObject({ code: "not_found", status: 404 });
    expect(e.logger.events("auth_failed").map((line) => line.fields["reason"])).toEqual(["session_invalid", "session_invalid", "session_invalid", "session_invalid"]);
    expect(e.ran).toEqual([]);

    // Bob's own session is his, and Alice's still hers.
    expect((await e.call({ session: await e.session(bob), token: bob })).res.status).toBe(200);
    expect((await e.call({ session, token: await e.mint() })).res.status).toBe(200);
    expect(e.ran.map((run) => run.sub)).toEqual(["usr_bob", "usr_alice"]);
  });

  it("refuses a second request on a session whose token has expired", async () => {
    const e = await edge({ sessions: {} });
    const session = await e.session(await e.mint());
    expect((await e.call({ session, token: await e.mint() })).res.status).toBe(200);
    const before = e.logger.lines.length;
    expectChallenge(await e.call({ session, token: await e.expired() }));
    expect(e.logger.lines.slice(before).map((line) => [line.event, line.fields["reason"]])).toEqual([
      ["token_verification_failed", "expired"],
      ["auth_failed", "expired"],
    ]);
    expect(e.ran).toHaveLength(1);
  });

  it("runs each call as the context its own request verified, not the one the session opened with", async () => {
    const e = await edge({ sessions: {} });
    const session = await e.session(await e.mint({ jti: "tok_first" }));
    expect((await e.call({ session, token: await e.mint({ jti: "tok_second" }) })).res.status).toBe(200);
    expect(e.ran.map((run) => run.jti)).toEqual(["tok_second"]);
    expect(e.rec.rows.at(-1)).toMatchObject({ result: "success", principal: { jti: "tok_second" } });

  });

  it("lists and runs the tools the request's own token reaches, whatever the session opened with", async () => {
    const e = await edge({ sessions: {} });
    const [none, full] = [await e.mint({ scopes: [] }), await e.mint()];
    const names = (answer: Answer) => ((answer.json.result as unknown as { tools: { name: string }[] }).tools).map((tool) => tool.name);

    // Opened with nothing: a later token that holds the scope sees and runs the tool, audited.
    const bare = await e.session(none);
    expect(names(await e.list({ session: bare, token: none }))).toEqual([]);
    expect(names(await e.list({ session: bare, token: full }))).toEqual([TOOL]);
    expect((await e.call({ session: bare, token: full })).json.result?.isError).not.toBe(true);
    expect(e.rec.rows.at(-1)).toMatchObject({ result: "success" });

    // Opened with the scope: a lesser token sees no tool and reaches none.
    const rich = await e.session(full);
    expect(names(await e.list({ session: rich, token: none }))).toEqual([]);
    expect((await e.call({ session: rich, token: none })).json.error?.code).toBe(-32601);
    expect(e.ran).toHaveLength(1);
  });

  it("refuses a request id already awaiting its answer on the session, so no answer reaches another request", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const e = await edge({ sessions: {} }, async (input) => {
      await gate;
      return { firm: { id: "frm_01", name: (input as { name: string }).name } };
    });
    const session = await e.session(await e.mint());
    const tokens = await Promise.all(Array.from({ length: 150 }, (_unused, index) => e.mint({ jti: `tok_${String(index)}` })));
    const first = e.call({ session, token: tokens[0] ?? "" }, "firm 0");
    await vi.waitFor(() => expect(e.ran).toHaveLength(1), RAN);

    // 149 more under the same id while the first awaits its answer: each is refused at once, and none runs.
    // They go in waves of 50, under the listen backlog macOS allows by default (128), past which a connect is reset.
    const refused: Awaited<ReturnType<typeof e.call>>[] = [];
    for (let at = 1; at < tokens.length; at += 50) {
      const wave = tokens.slice(at, at + 50).map((token, index) => e.call({ session, token }, `firm ${String(at + index)}`));
      refused.push(...(await Promise.all(wave)));
    }
    for (const answer of refused) {
      expect(answer.res.status).toBe(400);
      expect(answer.json.error).toMatchObject({ code: -32600, data: { code: "bad_request" } });
    }
    // Another id on the same session is its own request.
    const other = e.call({ session, token: tokens[1] ?? "" }, "firm other", "b");
    await vi.waitFor(() => expect(e.ran).toHaveLength(2), RAN);
    release();
    expect((await first).json.result?.structuredContent).toEqual({ firm: { id: "frm_01", name: "firm 0" } });
    expect((await other).json.result?.structuredContent).toEqual({ firm: { id: "frm_01", name: "firm other" } });
    expect(e.ran).toHaveLength(2);

    // The id is free again once answered, and a body that repeats one is refused whole.
    expect((await e.call({ session, token: tokens[0] ?? "" })).res.status).toBe(200);
    const one = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: TOOL, arguments: { name: "twice" } } };
    const batch = await e.send(undefined, { session, token: tokens[0] ?? "", raw: JSON.stringify([one, one]) });
    expect(batch.res.status).toBe(400);
    expect(e.ran).toHaveLength(3);
  });

  it("makes room for a principal's new session only from that principal's own", async () => {
    const e = await edge({ sessions: { max: 4, maxPerPrincipal: 2 } });
    const [alice, bob, carol] = [await e.mint(), await e.mint({ sub: "usr_bob" }), await e.mint({ sub: "usr_carol" })];
    const bobs = await e.session(bob);
    // Alice opens far past her share: only her own oldest ever closes.
    const hers: string[] = [];
    for (let opened = 0; opened < 12; opened += 1) hers.push(await e.session(alice));
    expect((await e.call({ session: bobs, token: bob })).res.status).toBe(200);
    const alive = await Promise.all(hers.map(async (session) => (await e.call({ session, token: alice })).res.status));
    expect(alive).toEqual([...Array.from({ length: 10 }, () => 404), 200, 200]);

    // The store full of others' sessions: a newcomer waits, and closes nobody's.
    const carols = await e.session(carol);
    const dave = await e.initialize({ token: await e.mint({ sub: "usr_dave" }) });
    expect(dave.res.status).toBe(429);
    expect(dave.res.headers.get("retry-after")).toBe("60");
    expect(dave.res.headers.get("mcp-session-id")).toBeNull();
    for (const [session, token] of [[bobs, bob], [carols, carol], [hers[10], alice], [hers[11], alice]] as [string, string][]) {
      expect((await e.call({ session, token })).res.status).toBe(200);
    }
  });

  it("never closes a session with a call in flight", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const e = await edge({ sessions: { maxPerPrincipal: 1 } }, async (input) => {
      await gate;
      return { firm: { id: "frm_01", name: (input as { name: string }).name } };
    });
    const token = await e.mint();
    const busy = await e.session(token);
    const held = e.call({ session: busy, token });
    await vi.waitFor(() => expect(e.ran).toHaveLength(1), RAN);

    const second = await e.initialize({ token });
    expect(second.res.status).toBe(429);
    release();
    expect((await held).json.result?.structuredContent).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    // Idle now, it gives way.
    const third = await e.session(token);
    expect((await e.call({ session: busy, token })).res.status).toBe(404);
    expect((await e.call({ session: third, token })).res.status).toBe(200);
  });

  /** An edge whose calls named "held" answer only once `release` is called. */
  const holding = async (overrides: Partial<McpHttpDeps>) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const e = await edge(overrides, async (input) => {
      const { name } = input as { name: string };
      if (name === "held") await gate;
      return { firm: { id: "frm_01", name } };
    });
    // First, since the listener closes once every call has ended.
    closers.unshift(async () => release());
    return { e, release: () => release() };
  };
  const callOf = (id: number, name: string) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: TOOL, arguments: { name } } });
  const cancelOf = (requestId: number) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });

  it("ends a cancelled call's request with no answer while its handler still runs, and frees its id and the session's place", async () => {
    const { e } = await holding({ sessions: { maxPerPrincipal: 1 } });
    const token = await e.mint();
    const session = await e.session(token);
    const held = e.send(undefined, { session, token, raw: JSON.stringify(callOf(7, "held")) });
    await vi.waitFor(() => expect(e.ran).toHaveLength(1), RAN);
    expect((await e.send(undefined, { session, token, raw: JSON.stringify(cancelOf(7)) })).res.status).toBe(202);
    const ended = await held;
    expect({ status: ended.res.status, text: ended.text }).toEqual({ status: 202, text: "" });
    // The id is free again, and the session gives way to a newer one.
    const again = await e.send(undefined, { session, token, raw: JSON.stringify(callOf(7, "Northwind")) });
    expect(JSON.parse(again.text)).toMatchObject({ id: 7, result: { structuredContent: { firm: { name: "Northwind" } } } });
    expect((await e.initialize({ token })).res.status).toBe(200);
  });

  it.each([
    ["alone", {}],
    ["in a session", { sessions: {} }],
  ])("answers the rest of a batch that cancels one of its calls, %s", async (_name, overrides) => {
    const { e } = await holding(overrides);
    const token = await e.mint();
    const where = "sessions" in overrides ? { session: await e.session(token) } : {};
    const { res, text } = await e.send(undefined, { ...where, token, raw: JSON.stringify([callOf(1, "held"), callOf(2, "Northwind"), cancelOf(1)]) });
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toEqual([expect.objectContaining({ id: 2, result: expect.objectContaining({ structuredContent: { firm: { id: "frm_01", name: "Northwind" } } }) })]);
  });

  it("ends a call in flight when its session is deleted", async () => {
    const { e } = await holding({ sessions: {} });
    const token = await e.mint();
    const session = await e.session(token);
    const held = e.send(undefined, { session, token, raw: JSON.stringify(callOf(7, "held")) });
    await vi.waitFor(() => expect(e.ran).toHaveLength(1), RAN);
    expect((await e.send(undefined, { session, token, method: "DELETE" })).res.status).toBe(200);
    const ended = await held;
    expect(ended.res.status).toBe(200);
    expect(ended.json).toMatchObject({ id: 7, error: { data: { code: "not_found", status: 404, correlation_id: ended.res.headers.get("x-correlation-id") } } });
  });

  it("answers a call whose cancellation names another id, or arrives after the answer", async () => {
    const { e } = await holding({ sessions: {} });
    const token = await e.mint();
    const session = await e.session(token);
    await e.send(undefined, { session, token, raw: JSON.stringify(callOf(3, "Northwind")) });
    expect((await e.send(undefined, { session, token, raw: JSON.stringify(cancelOf(3)) })).res.status).toBe(202);
    const { text } = await e.send(undefined, { session, token, raw: JSON.stringify([cancelOf(9), callOf(3, "Acme")]) });
    expect(text).toContain("Acme");
    // `0` names no call to the protocol, which runs on and answers.
    const zero = await e.send(undefined, { session, token, raw: JSON.stringify([callOf(0, "Leeds"), cancelOf(0)]) });
    expect(zero.text).toContain("Leeds");
    // A cancellation read ahead of its call in one batch ends that call.
    const ahead = await e.send(undefined, { session, token, raw: JSON.stringify([cancelOf(4), callOf(4, "held")]) });
    expect({ status: ahead.res.status, text: ahead.text }).toEqual({ status: 202, text: "" });
  });

  it("holds no more than max under concurrent initializes", async () => {
    // Every request is verified, then all are let go together: thirty opens between two answers.
    let arrived = 0;
    let go: () => void = () => undefined;
    const together = new Promise<void>((resolve) => (go = resolve));
    const e = await edge({ sessions: { max: 5 } }, undefined, (real) => ({
      verify: async (...args) => {
        const ctx = await real.verify(...args);
        if ((arrived += 1) === 30) go();
        await together;
        return ctx;
      },
    }));
    const tokens = await Promise.all(Array.from({ length: 30 }, (_unused, index) => e.mint({ sub: `usr_${String(index)}` })));
    const opened = await Promise.all(tokens.map((token) => e.initialize({ token })));
    expect(opened.filter((answer) => answer.res.status === 200)).toHaveLength(5);
    expect(opened.filter((answer) => answer.res.status === 429)).toHaveLength(25);
    const live = await Promise.all(
      opened.map(async (answer, index) => {
        const session = answer.res.headers.get("mcp-session-id");
        return session !== null && (await e.call({ session, token: tokens[index] ?? "" })).res.status === 200;
      }),
    );
    expect(live.filter(Boolean)).toHaveLength(5);
  });

  it("closes a session on DELETE, when idle, and when a newer one needs its place", async () => {
    let at = Date.parse("2026-05-08T18:54:00.000Z");
    const e = await edge({ sessions: { idleSeconds: 60, max: 2 }, now: () => new Date(at) });
    const token = await e.mint();

    const deleted = await e.session(token);
    expect((await e.send(undefined, { method: "DELETE", session: deleted, token })).res.status).toBe(200);
    expect((await e.call({ session: deleted, token })).res.status).toBe(404);
    expect((await e.send(undefined, { method: "DELETE", token })).res.status).toBe(400);

    const idle = await e.session(token);
    // Idle runs from the last call, not from the opening.
    for (const _ of [1, 2]) {
      at += 59_000;
      expect((await e.call({ session: idle, token })).res.status).toBe(200);
    }
    at += 60_000;
    expect((await e.call({ session: idle, token })).res.status).toBe(404);

    const [first, second] = [await e.session(token), await e.session(token)];
    expect((await e.call({ session: first, token })).res.status).toBe(200);
    const third = await e.session(token);
    // `second` was unused longest.
    expect((await e.call({ session: second, token })).res.status).toBe(404);
    for (const session of [first, third]) expect((await e.call({ session, token })).res.status).toBe(200);
    const exposed = await e.initialize({ token, origin: CONSOLE });
    expect(exposed.res.headers.get("access-control-expose-headers")).toBe("www-authenticate, x-correlation-id, mcp-session-id");
  });

  it("closes the sessions a refused open dropped on the way (MCP-24)", async () => {
    let at = Date.parse("2026-05-08T18:54:00.000Z");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const e = await edge(
      { sessions: { idleSeconds: 60, max: 10, maxPerPrincipal: 2 }, now: () => new Date(at) },
      async (input) => {
        await gate;
        return { firm: { id: "frm_01", name: (input as { name: string }).name } };
      },
    );
    const [alice, bob] = [await e.mint(), await e.mint({ sub: "usr_bob" })];
    // Both of Alice's places are held by calls in flight, so nothing of hers can be dropped.
    const held = [await e.session(alice), await e.session(alice)].map((session) => e.call({ session, token: alice }));
    await vi.waitFor(() => expect(e.ran).toHaveLength(2), RAN);
    // Bob's session goes idle while those calls are held.
    await e.session(bob);
    at += 61_000;

    // The refused third open drops Bob's idle session making room, then finds none of
    // Alice's free: the drop is out of the map already, so its server must be closed.
    const closes = vi.spyOn(McpServer.prototype, "close");
    const refused = await e.initialize({ token: alice });
    expect(refused.res.status).toBe(429);
    release();
    await Promise.all(held);
    expect(closes).toHaveBeenCalledTimes(1);
    closes.mockRestore();
  });

  it("opens no session for a request that is not initialize", async () => {
    const e = await edge({ sessions: {} });
    const answer = await e.call({ token: await e.mint() });
    expect(answer.res.status).toBe(400);
    expect(answer.res.headers.get("mcp-session-id")).toBeNull();
    expect(e.ran).toEqual([]);
  });
});
