/**
 * The surface consumers of descriptor fields: `lifecycle` and `replaced_by`
 * (`CAP-24`), `failure_states` (`CAP-21`), the idempotency key on every
 * surface (`API-13`), and REST's default success status.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker, runCli } from "../src/index.js";
import type { Capability } from "../src/index.js";
import { mountMcp, toolDescription } from "../src/surfaces/mcp.js";
import { mountRest } from "../src/surfaces/rest.js";
import { descriptor, envelopeOf, silentLogger, testContext, testPorts } from "./helpers.js";

const typeBaseUri = "https://acme.com/errors";

/** A deprecated `register_firm` replaced by the helper's `create_firm`. */
function deprecatedPair(): Registry {
  const registry = new Registry();
  registry.define(descriptor());
  registry.define(
    descriptor({
      name: "register_firm",
      lifecycle: "deprecated",
      replaced_by: "create_firm",
      rest: { method: "POST", path: "/v1/firm-registrations" },
    }),
  );
  return registry;
}

type Handler = (request: unknown) => Promise<unknown>;

function mcpHarness(registry: Registry) {
  const { ports, rec } = testPorts();
  const handlers = new Map<unknown, Handler>();
  const low = {
    registerCapabilities: () => {},
    setRequestHandler: (schema: unknown, handler: unknown) => {
      handlers.set(schema, handler as Handler);
    },
  };
  mountMcp({ server: low } as unknown as McpServer, {
    logger: silentLogger,
    app: "crm",
    registry,
    invoke: createInvoker(ports),
    ctx: testContext(),
    typeBaseUri,
    newCorrelationId: () => "cor_1",
    newRequestId: () => "req_1",
  });
  const get = (schema: unknown): Handler => {
    const handler = handlers.get(schema);
    if (handler === undefined) throw new Error("handler not registered");
    return handler;
  };
  return { rec, list: get(ListToolsRequestSchema), call: get(CallToolRequestSchema) };
}

describe("mcp: the tool description is derived (CAP-21, CAP-24)", () => {
  it("prefixes a deprecated capability with its successor's tool name", () => {
    const registry = deprecatedPair();
    const cap = registry.get("register_firm");
    expect(cap).toBeDefined();
    expect(toolDescription("crm", cap!, registry.offeredOn("mcp"))).toMatch(/^Deprecated: use `crm_create_firm`\. Create/);
  });

  it("names the successor by its tool name in MCP-02's shape", () => {
    const registry = deprecatedPair();
    expect(toolDescription("lab-desk", registry.get("register_firm")!, registry.offeredOn("mcp"))).toMatch(/^Deprecated: use `lab_desk_create_firm`\./);
  });

  it("says Deprecated alone when nothing replaces it", () => {
    const registry = new Registry();
    const cap = registry.define(descriptor({ lifecycle: "deprecated" }));
    expect(toolDescription("crm", cap, [cap])).toMatch(/^Deprecated\. /);
  });

  it("appends declared failures and the 409 a keyed capability adds", () => {
    const registry = new Registry();
    const cap = registry.define(
      descriptor({
        failure_states: [{ code: "crm.firm_exists", status: 422, when: "the name is taken" }],
      }),
    );
    const text = toolDescription("crm", cap, [cap]);
    expect(text).toContain("`crm.firm_exists` (422): the name is taken");
    expect(text).toContain("`conflict` (409)");
  });

  it("is the summary alone for an active capability with no declared failures", () => {
    const plain = descriptor();
    delete (plain as { idempotency?: unknown }).idempotency;
    const cap = new Registry().define(plain);
    expect(toolDescription("crm", cap, [cap])).toBe(cap.summary);
  });

  it("is what tools/list publishes", async () => {
    const { list } = mcpHarness(deprecatedPair());
    const { tools } = (await list({})) as { tools: { name: string; description: string }[] };
    const old = tools.find((t) => t.name === "crm_register_firm");
    expect(old?.description).toMatch(/^Deprecated: use `crm_create_firm`\./);
  });
});

describe("mcp: the idempotency key arrives in params._meta (API-13)", () => {
  it("claims the key the agent sent", async () => {
    const registry = new Registry();
    registry.define(descriptor());
    const { call, rec } = mcpHarness(registry);
    await call({
      params: {
        name: "crm_create_firm",
        arguments: { name: "Northwind" },
        _meta: { idempotency_key: "idem_mcp" },
      },
    });
    expect(rec.keys.map((k) => [k.op, k.key])).toContainEqual(["claim", "idem_mcp"]);
  });

  // An empty or non-string key is refused like any malformed one, audited, rather than running unkeyed.
  it.each([
    ["a malformed key", "has space"],
    ["an empty key", ""],
    ["a non-string key", 42],
  ])("refuses %s with 400 bad_request before claiming it", async (_label, idempotency_key) => {
    const registry = new Registry();
    registry.define(descriptor());
    const { call, rec } = mcpHarness(registry);
    const result = (await call({
      params: { name: "crm_create_firm", arguments: { name: "Northwind" }, _meta: { idempotency_key } },
    })) as { isError?: boolean; structuredContent?: unknown };
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(envelopeOf(result)).toMatchObject({ code: "bad_request", status: 400 });
    expect(rec.keys).toEqual([]);
    expect(rec.rows.at(-1)).toMatchObject({ result: "error", error_code: "bad_request" });
  });

  it("claims nothing when the agent sent none", async () => {
    const registry = new Registry();
    registry.define(descriptor());
    const { call, rec } = mcpHarness(registry);
    await call({ params: { name: "crm_create_firm", arguments: { name: "Northwind" } } });
    expect(rec.keys).toEqual([]);
  });
});

describe("cli: --idempotency-key (API-13)", () => {
  const run = async (args: string[]) => {
    const registry = new Registry();
    registry.define(descriptor());
    const { ports, rec } = testPorts();
    const out: string[] = [];
    const result = await runCli(args, {
      logger: silentLogger,
      registry,
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_1",
      newRequestId: () => "req_1",
      write: (l) => out.push(l),
      writeError: (l) => out.push(l),
    });
    return { result, rec, out };
  };

  it("claims the key and keeps the flag out of the input", async () => {
    const { result, rec } = await run([
      "create_firm",
      "--name",
      "Northwind",
      "--idempotency-key",
      "idem_cli",
    ]);
    // The strict input schema would refuse an unknown `idempotency-key` field.
    expect(result.exitCode).toBe(0);
    expect(rec.keys.map((k) => [k.op, k.key])).toContainEqual(["claim", "idem_cli"]);
  });

  it("refuses an empty or valueless flag rather than running unkeyed", async () => {
    for (const tail of [[""], []]) {
      const { result, rec, out } = await run(["create_firm", "--name", "Northwind", "--idempotency-key", ...tail]);
      expect(result.exitCode, JSON.stringify(tail)).toBe(1);
      expect(out.at(-1)).toContain('"code":"bad_request"');
      expect(rec.keys).toEqual([]);
    }
  });

  it("claims nothing without the flag", async () => {
    const { result, rec } = await run(["create_firm", "--name", "Northwind"]);
    expect(result.exitCode).toBe(0);
    expect(rec.keys).toEqual([]);
  });
});

describe("rest: lifecycle and the default status (CAP-24, API-07)", () => {
  function app(registry: Registry): Hono {
    const { ports } = testPorts();
    const hono = new Hono();
    mountRest(hono, {
      logger: silentLogger,
      registry,
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_minted",
      newRequestId: () => "req_01",
      build: { stamp: "test_build" },
    });
    return hono;
  }
  const post = (hono: Hono, path: string, body: unknown = { name: "Northwind" }) =>
    hono.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("links a deprecated route to its successor, and sends no dated header", async () => {
    const res = await post(app(deprecatedPair()), "/v1/firm-registrations");
    expect(res.status).toBe(201);
    expect(res.headers.get("link")).toBe('</v1/firms>; rel="successor-version"');
    expect(res.headers.get("deprecation")).toBeNull();
    expect(res.headers.get("sunset")).toBeNull();
  });

  it("links on a refusal from the deprecated route too", async () => {
    const res = await post(app(deprecatedPair()), "/v1/firm-registrations", { nope: 1 });
    expect(res.status).toBe(422);
    expect(res.headers.get("link")).toBe('</v1/firms>; rel="successor-version"');
  });

  it("fills the successor's path parameters from the request", async () => {
    const registry = new Registry();
    const withId = (o: Partial<Capability>) =>
      descriptor({
        resource_id_path: "firm_id",
        concurrency: { none: true, reason: "fixture" },
        input: z.strictObject({ firm_id: z.string().max(200) }),
        ...o,
      });
    registry.define(
      withId({ name: "approve_firm", rest: { method: "POST", path: "/v1/firms/{firm_id}/approval" } }),
    );
    registry.define(
      withId({
        name: "accept_firm",
        lifecycle: "deprecated",
        replaced_by: "approve_firm",
        rest: { method: "POST", path: "/v1/firms/{firm_id}/acceptance" },
      }),
    );
    const res = await post(app(registry), "/v1/firms/frm_7/acceptance", {});
    expect(res.headers.get("link")).toBe('</v1/firms/frm_7/approval>; rel="successor-version"');
  });

  it("sends no link from an active route", async () => {
    const res = await post(app(deprecatedPair()), "/v1/firms");
    expect(res.headers.get("link")).toBeNull();
  });

  it("answers a POST with no declared success status with 201", async () => {
    const registry = new Registry();
    registry.define(descriptor({ rest: { method: "POST", path: "/v1/firms" } }));
    const res = await post(app(registry), "/v1/firms");
    expect(res.status).toBe(201);
  });
});
