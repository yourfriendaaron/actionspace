/**
 * One input table, four surfaces: the same parsed value reaches the handler.
 * `CAP-13` and `MCP-15` claim parity structurally; this runs one input
 * through every projection. Assertions read from the handler, not the
 * response, since surfaces could agree on output and differ on input. Audit
 * action spelling is `CAP-09`'s and tested there.
 */

import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker, runCli, runJob } from "../src/index.js";
import { mountRest } from "../src/surfaces/rest.js";
import { mcpHttpHandler, mountMcp, toolName } from "../src/surfaces/mcp.js";
import { Conflict, RateLimited, ServiceUnavailable, SpendCapReached } from "../src/errors.js";
import { createTestTokens } from "../src/testing.js";
import { descriptor, silentLogger, testContext, testPorts } from "./helpers.js";

const typeBaseUri = "https://acme.com/errors";
const CAPABILITY = "close_round";

/** The one capability every vector runs through; records its handler's input. */
function buildRegistry(seen: unknown[]): Registry {
  const registry = new Registry();
  registry.define(
    descriptor({
      name: CAPABILITY,
      title: "Close a round",
      summary: "Close a funding round.",
      audit_action: "crm.close_round",
      required_scope: "crm:firm.create",
      side_effects: ["write"],
      resource_type: "crm.round",
      surfaces: ["rest", "mcp", "cli", "job"],
      resource_id_path: "roundId",
      rest: { method: "POST", path: "/v1/rounds/{roundId}/close", success: 200 },
      input: z.strictObject({
        roundId: z.string().max(200),
        limit: z.number().int().min(1).max(200).optional(),
        notify: z.boolean().optional(),
        memo: z.string().max(200).optional(),
      }),
      output: z.object({ ok: z.boolean() }),
      handler: async (input: unknown) => {
        seen.push(input);
        return { ok: true };
      },
    }),
  );
  return registry;
}

interface Run {
  seen: unknown[];
  results: string[];
  outcome: string;
}

interface Vector {
  title: string;
  rest: { url: string; body?: Record<string, unknown> };
  mcp: Record<string, unknown>;
  cli: readonly string[];
  job: Record<string, unknown>;
  expected: Record<string, unknown>;
}

function harness(): {
  registry: Registry;
  invoke: ReturnType<typeof createInvoker>;
  seen: unknown[];
  results: () => string[];
} {
  const seen: unknown[] = [];
  const registry = buildRegistry(seen);
  const { ports, rec } = testPorts();
  return {
    registry,
    invoke: createInvoker(ports),
    seen,
    results: () => rec.rows.map((row) => row.result),
  };
}

async function viaRest(v: Vector): Promise<Run> {
  const { registry, invoke, seen, results } = harness();
  const app = new Hono();
  mountRest(app, {
    logger: silentLogger,
    registry,
    invoke,
    authenticate: async () => testContext(),
    typeBaseUri,
    newCorrelationId: () => "cor_1",
    newRequestId: () => "req_1",
    build: { stamp: "test_build" },
  });
  const init =
    v.rest.body === undefined
      ? { method: "POST" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(v.rest.body),
        };
  const res = await app.request(v.rest.url, init);
  return { seen, results: results(), outcome: `status ${String(res.status)}` };
}

async function viaMcp(v: Vector): Promise<Run> {
  const { registry, invoke, seen, results } = harness();
  // Duck-typed: the dispatcher under test is the `tools/call` handler `mountMcp` registers on `server.server`.
  type CallHandler = (request: {
    params: { name: string; arguments?: unknown };
  }) => Promise<{ isError?: boolean }>;
  const handlers = new Map<unknown, CallHandler>();
  const low = {
    registerCapabilities: () => {},
    setRequestHandler: (schema: unknown, handler: unknown) => {
      handlers.set(schema, handler as CallHandler);
    },
  };
  mountMcp({ server: low } as unknown as McpServer, {
    logger: silentLogger,
    app: "crm",
    registry,
    invoke,
    ctx: testContext(),
    typeBaseUri,
    newCorrelationId: () => "cor_1",
    newRequestId: () => "req_1",
  });
  const call = handlers.get(CallToolRequestSchema);
  if (call === undefined) throw new Error("the agent surface registered no tools/call handler");
  const cap = registry.all()[0];
  if (cap === undefined) throw new Error("the registry defined no capability");
  let outcome: string;
  try {
    const result = await call({ params: { name: toolName("crm", cap), arguments: v.mcp } });
    outcome = result.isError === true ? "tool error" : "tool ok";
  } catch (err) {
    // `MCP-22`: invalid input is an `isError` result, so this is any protocol error.
    outcome = `rpc error ${String((err as { code?: unknown }).code)}`;
  }
  return { seen, results: results(), outcome };
}

async function viaCli(v: Vector): Promise<Run> {
  const { registry, invoke, seen, results } = harness();
  const result = await runCli([CAPABILITY, ...v.cli], {
    logger: silentLogger,
    registry,
    invoke,
    authenticate: async () => testContext(),
    typeBaseUri,
    newCorrelationId: () => "cor_1",
    newRequestId: () => "req_1",
    write: () => {},
    writeError: () => {},
  });
  return { seen, results: results(), outcome: `exit ${String(result.exitCode)}` };
}

async function viaJob(v: Vector): Promise<Run> {
  const { registry, invoke, seen, results } = harness();
  let outcome = "job ok";
  try {
    await runJob({ capability: CAPABILITY, input: v.job, ctx: testContext(), correlation_id: "cor_1" }, {
      logger: silentLogger,
      registry,
      invoke,
      newCorrelationId: () => "cor_1",
      newRequestId: () => "req_1",
    });
  } catch {
    // The job surface throws what the pipeline threw; recorded and asserted below.
    outcome = "job threw";
  }
  return { seen, results: results(), outcome };
}

/**
 * One logical invocation per row, written four ways. `roundId` is the address
 * field; `limit`, `notify` and `memo` cover a number, a boolean and a non-URL field.
 */
const VECTORS: readonly Vector[] = [
  {
    title: "the resource id, from the address alone",
    rest: { url: "/v1/rounds/rnd_7/close" },
    mcp: { roundId: "rnd_7" },
    cli: ["--roundId", "rnd_7"],
    job: { roundId: "rnd_7" },
    expected: { roundId: "rnd_7" },
  },
  {
    title: "a declared number, arriving as a string on two of the four",
    rest: { url: "/v1/rounds/rnd_7/close?limit=50" },
    mcp: { roundId: "rnd_7", limit: 50 },
    cli: ["--roundId", "rnd_7", "--limit", "50"],
    job: { roundId: "rnd_7", limit: 50 },
    expected: { roundId: "rnd_7", limit: 50 },
  },
  {
    title: "a declared boolean, including the CLI's bare-flag form",
    rest: { url: "/v1/rounds/rnd_7/close?notify=true" },
    mcp: { roundId: "rnd_7", notify: true },
    cli: ["--roundId", "rnd_7", "--notify"],
    job: { roundId: "rnd_7", notify: true },
    expected: { roundId: "rnd_7", notify: true },
  },
  {
    title: "a body that names a different round loses to the address",
    rest: { url: "/v1/rounds/rnd_7/close", body: { roundId: "rnd_9", memo: "m" } },
    mcp: { roundId: "rnd_7", memo: "m" },
    cli: ["--roundId", "rnd_7", "--memo", "m"],
    job: { roundId: "rnd_7", memo: "m" },
    expected: { roundId: "rnd_7", memo: "m" },
  },
  {
    title: "every part of the request at once",
    rest: {
      url: "/v1/rounds/rnd_7/close?limit=200&notify=false",
      body: { roundId: "rnd_9", memo: "quarter close" },
    },
    mcp: { roundId: "rnd_7", limit: 200, notify: false, memo: "quarter close" },
    cli: ["--roundId", "rnd_7", "--limit", "200", "--notify", "false", "--memo", "quarter close"],
    job: { roundId: "rnd_7", limit: 200, notify: false, memo: "quarter close" },
    expected: { roundId: "rnd_7", limit: 200, notify: false, memo: "quarter close" },
  },
];

describe("cross-surface vectors: one input, four projections", () => {
  for (const v of VECTORS) {
    it(`${v.title}: the same parsed value reaches the handler`, async () => {
      const rest = await viaRest(v);
      const mcp = await viaMcp(v);
      const cli = await viaCli(v);
      const job = await viaJob(v);

      // Every surface succeeded, so a divergence below is in the value.
      expect([rest.outcome, mcp.outcome, cli.outcome, job.outcome]).toEqual([
        "status 200",
        "tool ok",
        "exit 0",
        "job ok",
      ]);

      expect(rest.seen).toEqual([v.expected]);
      expect([mcp.seen, cli.seen, job.seen]).toEqual([rest.seen, rest.seen, rest.seen]);

      expect([rest.results, mcp.results, cli.results, job.results]).toEqual([
        ["success"],
        ["success"],
        ["success"],
        ["success"],
      ]);
    });
  }

  it("refuses one malformed input on every surface, and runs no handler", async () => {
    const bad: Vector = {
      title: "a word where the schema declares a number",
      rest: { url: "/v1/rounds/rnd_7/close?limit=abc" },
      mcp: { roundId: "rnd_7", limit: "abc" },
      cli: ["--roundId", "rnd_7", "--limit", "abc"],
      job: { roundId: "rnd_7", limit: "abc" },
      expected: {},
    };
    const runs = [await viaRest(bad), await viaMcp(bad), await viaCli(bad), await viaJob(bad)];

    expect(runs.map((r) => r.outcome)).toEqual([
      "status 422",
      "tool error",
      "exit 1",
      "job threw",
    ]);
    for (const run of runs) {
      expect(run.seen).toEqual([]);
      expect(run.results).toEqual(["error"]);
    }
  });
});

/**
 * `API-17` parity: a failure that says when a retry can succeed carries
 * `retry_after_seconds` on every surface, through the one failure answer.
 */
describe("every surface carries the retry hint", () => {
  const RESOURCE = "https://crm.acme.com";
  const failing = (err: Error) => {
    const registry = new Registry();
    registry.define(
      descriptor({
        handler: async () => {
          throw err;
        },
      }),
    );
    const { ports } = testPorts({ now: () => new Date() });
    return { registry, invoke: createInvoker(ports) };
  };
  const common = { typeBaseUri, newCorrelationId: () => "cor_1", newRequestId: () => "req_1", logger: silentLogger, build: { stamp: "test_build" } };

  async function restRetry(err: Error): Promise<{ header: string | null; body: unknown }> {
    const { registry, invoke } = failing(err);
    const app = new Hono();
    mountRest(app, { ...common, registry, invoke, authenticate: async () => testContext() });
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "k-1" },
      body: JSON.stringify({ name: "Northwind" }),
    });
    return { header: res.headers.get("retry-after"), body: ((await res.json()) as Record<string, unknown>)["retry_after_seconds"] };
  }

  async function mcpRetry(err: Error): Promise<unknown> {
    const { registry, invoke } = failing(err);
    const server = new McpServer({ name: "crm", version: "1.0.0" });
    mountMcp(server, { ...common, app: "crm", registry, invoke, ctx: testContext() });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "cross-surface", version: "1.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      const result = (await client.callTool({ name: "crm_create_firm", arguments: { name: "Northwind" }, _meta: { idempotency_key: "k-1" } })) as CallToolResult;
      const text = result.content[0]?.type === "text" ? result.content[0].text : "{}";
      return (JSON.parse(text) as Record<string, unknown>)["retry_after_seconds"];
    } finally {
      await client.close();
      await server.close();
    }
  }

  async function mcpHttpRetry(err: Error): Promise<unknown> {
    const { registry, invoke } = failing(err);
    const tokens = await createTestTokens({ audience: RESOURCE });
    const handle = mcpHttpHandler({
      ...common,
      app: "crm",
      version: "1.0.0",
      registry,
      invoke,
      verifier: tokens.verifier(silentLogger),
      allowedOrigins: [],
      resourceMetadataUrl: `${RESOURCE}/.well-known/oauth-protected-resource`,
    });
    const token = await tokens.mint({ sub: "usr_alice", scopes: ["crm:firm.create"] });
    const res = await handle(
      new Request(`${RESOURCE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "crm_create_firm", arguments: { name: "Northwind" }, _meta: { idempotency_key: "k-1" } },
        }),
      }),
    );
    const rpc = (await res.json()) as { result?: CallToolResult };
    const first = rpc.result?.content[0];
    return (JSON.parse(first?.type === "text" ? first.text : "{}") as Record<string, unknown>)["retry_after_seconds"];
  }

  async function cliRetry(err: Error): Promise<unknown> {
    const { registry, invoke } = failing(err);
    const errs: string[] = [];
    await runCli(["create_firm", "--name", "Northwind", "--idempotency-key", "k-1"], {
      ...common,
      registry,
      invoke,
      authenticate: async () => testContext(),
      write: () => {},
      writeError: (line) => errs.push(line),
    });
    return (JSON.parse(errs.join("")) as Record<string, unknown>)["retry_after_seconds"];
  }

  it.each<[string, Error, number]>([
    ["a rate limit", new RateLimited("Over the limit.", 42), 42],
    ["a reached spend cap", new SpendCapReached("The daily spend cap is reached.", 3600), 3600],
    ["an unreadable control plane", new ServiceUnavailable(), 5],
    ["an idempotency key in flight", new Conflict("idempotency_in_flight", "Still running."), 1],
  ])("%s: rest, mcp, mcp over HTTP and cli all carry it", async (_name, err, seconds) => {
    expect(await restRetry(err)).toEqual({ header: String(seconds), body: seconds });
    expect(await mcpRetry(err)).toBe(seconds);
    expect(await mcpHttpRetry(err)).toBe(seconds);
    expect(await cliRetry(err)).toBe(seconds);
  });
});

/** `API-09`, `ERR-02`: the CLI honours an inbound correlation id with the platform prefix, as the other surfaces do. */
describe("cli: an inbound correlation id", () => {
  async function run(args: readonly string[]): Promise<{ row: string | undefined; envelope: string | undefined; seen: unknown[] }> {
    const seen: unknown[] = [];
    const registry = buildRegistry(seen);
    const { ports, rec } = testPorts();
    const errs: string[] = [];
    await runCli([CAPABILITY, "--roundId", "rnd_7", ...args], {
      logger: silentLogger,
      registry,
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_minted",
      newRequestId: () => "req_1",
      write: () => {},
      writeError: (line) => errs.push(line),
    });
    const envelope = errs.length === 0 ? undefined : (JSON.parse(errs.join("")) as { correlation_id: string }).correlation_id;
    return { row: rec.rows[0]?.request.correlation_id, envelope, seen };
  }

  it("threads a well-formed one into the audit row, and never into the input", async () => {
    const out = await run(["--correlation-id", "cor_from_caller", "--idempotency-key", "k-1"]);
    expect(out.row).toBe("cor_from_caller");
    expect(out.seen).toEqual([{ roundId: "rnd_7" }]);
  });

  it("mints its own for a malformed one", async () => {
    const out = await run(["--correlation-id", "not a correlation id", "--idempotency-key", "k-1"]);
    expect(out.row).toBe("cor_minted");
  });

  it("answers a failure under the inbound id", async () => {
    const out = await run(["--correlation-id", "cor_from_caller", "--memo", "x".repeat(300)]);
    expect(out.envelope).toBe("cor_from_caller");
  });
});
