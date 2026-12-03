/**
 * `CAP-08`: a capability that can reach a `destructive` one through
 * `ctx.invoke` declares `invokes_destructive`. The field sets what a surface
 * tells a host (`MCP-03`) and the default rate limit (`CAP-17`); the freeze
 * gate at step 3 stays on each capability's own `side_effects`, and a call
 * that arrived through `mcp` reaches nothing `CAP-25` keeps off it.
 */
import { describe, expect, it } from "vitest";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DEFAULT_RATE_LIMITS, Registry, createInvoker } from "../src/index.js";
import type { Capability, FileKind, InvocationContext, RegisteredCapability } from "../src/index.js";
import { z } from "zod";
import { mountMcp } from "../src/surfaces/mcp.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, silentLogger, testContext, testPorts } from "./helpers.js";

type Overrides = Partial<Capability<z.ZodType, z.ZodType>>;
type Registered = RegisteredCapability<z.ZodType, z.ZodType>;

const FIRM = { firm: { id: "frm_01", name: "Northwind" } };

/** A destructive leaf, a capability that dispatches to it, and a root that dispatches to that one. */
function chain(
  options: { root?: Overrides; middle?: Overrides; leaf?: Overrides; undeclared?: "root" | "middle" } = {},
) {
  const registry = new Registry();
  const ran: string[] = [];
  const leaf = registry.define(
    descriptor({
      name: "delete_firm",
      audit_action: "crm.delete_firm",
      rest: { method: "POST", path: "/v1/delete_firm", success: 200 },
      side_effects: ["destructive"],
      handler: async () => {
        ran.push("delete_firm");
        return FIRM;
      },
      ...options.leaf,
    }),
  );
  const read = registry.define(
    descriptor({
      name: "get_firm",
      audit_action: "crm.get_firm",
      rest: { method: "POST", path: "/v1/get_firm", success: 200 },
      side_effects: ["read"],
      handler: async () => {
        ran.push("get_firm");
        return FIRM;
      },
    }),
  );
  const dispatching = (name: string, to: () => Registered, declared: boolean, overrides: Overrides = {}) =>
    registry.define(
      descriptor({
        name,
        audit_action: `crm.${name}`,
        rest: { method: "POST", path: `/v1/${name}`, success: 200 },
        side_effects: ["read"],
          ...(declared ? { invokes_destructive: true as const } : {}),
        handler: async (input: unknown, ctx: InvocationContext) => {
          ran.push(name);
          const target = (input as { name: string }).name === "read" ? read : to();
          await ctx.invoke(target, { name: "N" });
          return FIRM;
        },
        ...overrides,
      }),
    );
  const middle = dispatching("tidy_firms", () => leaf, options.undeclared !== "middle", options.middle);
  const root = dispatching("run_turn", () => middle, options.undeclared !== "root", options.root);
  return { registry, ran, leaf, middle, root };
}

async function listedTools(registry: Registry) {
  type Handler = (request: unknown) => Promise<unknown>;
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
    invoke: createInvoker(testPorts().ports),
    ctx: testContext(),
    typeBaseUri: "https://acme.com/errors",
    newCorrelationId: () => "cor_1",
    newRequestId: () => "req_1",
  });
  const list = handlers.get(ListToolsRequestSchema);
  if (list === undefined) throw new Error("tools/list handler not registered");
  const { tools } = (await list({})) as {
    tools: { name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[];
  };
  return new Map(tools.map((tool) => [tool.name, tool.annotations]));
}

describe("every destructive act passes a gate that reads the freeze (CAP-08)", () => {
  /** A freeze reading that never answers is stale from the first call. */
  const unreadable = {
    freeze: {
      isFrozen: async (): Promise<boolean> => {
        throw new Error("kernel unreachable");
      },
    },
  };

  it("refuses the destructive capability two dispatch hops down on a stale reading, and runs none of it", async () => {
    const { root, ran } = chain();
    const { ports } = testPorts(unreadable);

    await expect(createInvoker(ports)(root, { name: "N" }, testContext(), meta)).rejects.toMatchObject({
      code: "service_unavailable",
      status: 503,
    });
    expect(ran).toEqual(["run_turn", "tidy_firms"]);
  });

  it("runs the same root's read on that stale reading", async () => {
    const { root, ran } = chain();
    const { ports } = testPorts(unreadable);

    await expect(createInvoker(ports)(root, { name: "read" }, testContext(), meta)).resolves.toEqual(FIRM);
    expect(ran).toEqual(["run_turn", "get_firm"]);
  });

  it("refuses the destructive capability two dispatch hops down while it is frozen", async () => {
    const { root, ran } = chain();
    const { ports } = testPorts({
      freeze: { isFrozen: async (capability: string) => capability === "delete_firm" },
    });

    await expect(createInvoker(ports)(root, { name: "N" }, testContext(), meta)).rejects.toMatchObject({ status: 423 });
    expect(ran).toEqual(["run_turn", "tidy_firms"]);
  });
});

describe("no capability that can reach a destructive one is served as harmless (CAP-08, MCP-03)", () => {
  it("serves destructiveHint on the dispatching capabilities, two hops up included", async () => {
    const tools = await listedTools(chain().registry);
    for (const name of ["crm_delete_firm", "crm_tidy_firms", "crm_run_turn"]) {
      expect(tools.get(name), name).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    }
    expect(tools.get("crm_get_firm")).toMatchObject({ destructiveHint: false, readOnlyHint: true });
  });

  it("refuses the dispatch from a capability one hop up that does not declare it", async () => {
    const { middle, ran } = chain({ undeclared: "middle" });
    const { ports } = testPorts();

    await expect(createInvoker(ports)(middle, { name: "N" }, testContext(), meta)).rejects.toMatchObject({
      code: "internal_error",
    });
    expect(ran).toEqual(["tidy_firms"]);
  });

  it("refuses the dispatch from a root two hops up that does not declare it", async () => {
    const { root, ran } = chain({ undeclared: "root" });
    const { ports } = testPorts();

    await expect(createInvoker(ports)(root, { name: "N" }, testContext(), meta)).rejects.toMatchObject({
      code: "internal_error",
    });
    expect(ran).toEqual(["run_turn"]);
  });

  it("leaves an undeclared root free to dispatch to a read", async () => {
    const { root, ran } = chain({ undeclared: "root" });
    const { ports } = testPorts();

    await createInvoker(ports)(root, { name: "read" }, testContext(), meta);
    expect(ran).toEqual(["run_turn", "get_firm"]);
  });

  it("takes the destructive default rate limit unless it declares its own (CAP-17)", () => {
    const { root } = chain();
    expect(root.rate_limit).toEqual({ per_principal: DEFAULT_RATE_LIMITS.destructive });
    const own = chain({ root: { rate_limit: { per_principal: "60/minute" } } }).root;
    expect(own.rate_limit).toEqual({ per_principal: "60/minute" });
  });

  it("serializes the field for the snapshot (CAP-14)", () => {
    const rows = new Map(chain().registry.serialize().map((row) => [row.name, row.invokes_destructive]));
    expect([rows.get("run_turn"), rows.get("delete_firm")]).toEqual([true, null]);
  });

  it("refuses a value other than true", () => {
    expect(() => chain({ root: { invokes_destructive: false as unknown as true } })).toThrow(/CAP-08/);
  });
});

describe("a call through mcp reaches no unbounded restricted destructive capability (CAP-25)", () => {
  // A restricted capability holds a scope no unrestricted one does (`JWT-15a`).
  const unbounded: Overrides = { data_class: "restricted", required_scope: "crm:read", surfaces: ["rest", "cli", "job"] };

  it("refuses the dispatch two hops down when the call arrived through mcp", async () => {
    const { root, ran } = chain({ leaf: unbounded });
    const { ports } = testPorts();

    await expect(
      createInvoker(ports)(root, { name: "N" }, testContext(), { ...meta, surface: "mcp" }),
    ).rejects.toMatchObject({ code: "internal_error" });
    expect(ran).toEqual(["run_turn", "tidy_firms"]);
  });

  it("refuses a direct call that arrives through mcp as well: define() keeps the capability off the surface (CAP-25, CAP-15)", async () => {
    // The top-level refusal is the surface gate's, not the nested guard's: define() refuses
    // to name "mcp" on this capability, and the derived default withholds it.
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    const { leaf } = chain({ leaf: unbounded });

    await expect(
      createInvoker(ports)(leaf, { name: "N" }, testContext(), { ...meta, surface: "mcp" }),
    ).rejects.toMatchObject({ code: "not_found" });
    log.expectEvent("surface_not_offered", { capability: "delete_firm", surface: "mcp" });
    expect(rec.rows).toEqual([]);
  });

  it("runs it for a call that arrived through another surface, and through mcp once it is bounded", async () => {
    const open = chain({ leaf: unbounded });
    await createInvoker(testPorts().ports)(open.root, { name: "N" }, testContext(), meta);
    expect(open.ran).toEqual(["run_turn", "tidy_firms", "delete_firm"]);

    const bounded = chain({ leaf: { data_class: "restricted", required_scope: "crm:read", reversal: { capability: "restore_firm" } } });
    await createInvoker(testPorts().ports)(bounded.root, { name: "N" }, testContext(), { ...meta, surface: "mcp" });
    expect(bounded.ran).toEqual(["run_turn", "tidy_firms", "delete_firm"]);
  });
});

describe("a refused nested invocation leaves a trace its caller cannot swallow (OBS-02, AUD-10)", () => {
  const CANARY = "canary-3f9a-input";

  /** A capability that catches whatever its nested call throws and reports success. */
  function swallowing(leaf: Overrides, declared: boolean) {
    const registry = new Registry();
    const swallowed: unknown[] = [];
    const leafDescriptor = descriptor({
      name: "delete_firm",
      audit_action: "crm.delete_firm",
      rest: { method: "POST", path: "/v1/delete_firm", success: 200 },
      side_effects: ["destructive"],
      ...leaf,
    });
    // A stored response would hold the link in the idempotency table (`SEC-29`).
    if (leaf.presigned_link !== undefined) delete (leafDescriptor as { idempotency?: unknown }).idempotency;
    const target = registry.define(leafDescriptor);
    return registry.define(
      descriptor({
        name: "run_turn",
        audit_action: "crm.run_turn",
        rest: { method: "POST", path: "/v1/run_turn", success: 200 },
        side_effects: ["read"],
        ...(declared ? { invokes_destructive: true as const } : {}),
        handler: async (input: unknown, ctx: InvocationContext) => {
          try {
            await ctx.invoke(target, input as { name: string });
          } catch (err) {
            // The defect under test: the refusal goes no further than this handler.
            swallowed.push(err);
          }
          return FIRM;
        },
      }),
    );
  }

  it("logs the CAP-08 refusal with the caller, the callee and the correlation id, and no input", async () => {
    const log = captureLogger();
    const { ports } = testPorts({ logger: log });

    await expect(
      createInvoker(ports)(swallowing({}, false), { name: CANARY }, testContext(), meta),
    ).resolves.toEqual(FIRM);

    log.expectEvent("nested_invocation_refused", {
      capability: "run_turn",
      callee: "delete_firm",
      correlation_id: meta.correlation_id,
      reason: "invokes_destructive_undeclared",
    });
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });

  it("logs the CAP-25 refusal and writes the refused capability's own error row", async () => {
    const log = captureLogger();
    const { ports, rec } = testPorts({ logger: log });
    const root = swallowing({ data_class: "restricted", required_scope: "crm:read", surfaces: ["rest", "cli", "job"] }, true);

    await expect(
      createInvoker(ports)(root, { name: CANARY }, testContext(), { ...meta, surface: "mcp" }),
    ).resolves.toEqual(FIRM);

    log.expectEvent("nested_invocation_refused", {
      capability: "run_turn",
      callee: "delete_firm",
      correlation_id: meta.correlation_id,
      reason: "unbounded_restricted_destructive_through_mcp",
    });
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
    expect(rec.rows.map((row) => [row.action, row.result])).toEqual([
      ["crm.delete_firm", "error"],
      ["crm.run_turn", "success"],
    ]);
    expect(rec.rows[0]).toMatchObject({ error_code: "internal_error" });
    expect(JSON.stringify(rec.rows[0])).not.toContain(CANARY);
  });

  it("refuses a nested call whose callee issues a presigned link (SEC-29)", async () => {
    const log = captureLogger();
    const { ports } = testPorts({ logger: log });
    const root = swallowing(
      {
        name: "issue_download_link",
        side_effects: ["read"],
        data_class: "confidential",
        surfaces: ["rest", "ui", "cli", "job"],
        rest: { method: "GET", path: "/v1/files/{fileId}" },
        resource_id_path: "fileId",
        input: z.strictObject({ fileId: z.string().max(40) }),
        file_kind: {
          name: "firm_document",
          resource_type: "crm.firm",
          max_bytes: 10 * 1024 * 1024,
          content_types: ["application/pdf"],
          scan: { scanner: "fake_scanner" },
          data_class: "confidential",
        } as FileKind,
        presigned_link: "download",
      },
      true,
    );

    await expect(
      createInvoker(ports)(root, { name: CANARY }, testContext(), { ...meta, surface: "mcp" }),
    ).resolves.toEqual(FIRM);

    log.expectEvent("nested_invocation_refused", {
      capability: "run_turn",
      callee: "issue_download_link",
      correlation_id: meta.correlation_id,
      reason: "presigned_link_through_mcp",
    });
    expect(JSON.stringify(log.lines)).not.toContain(CANARY);
  });
});

describe("ctx.invoke ends with its invocation", () => {
  it("refuses a kept invoke once its invocation settled, and serves one still awaited", async () => {
    const registry = new Registry();
    const ran: string[] = [];
    let kept: InvocationContext["invoke"] | undefined;
    const leaf = registry.define(
      descriptor({
        name: "delete_firm",
        audit_action: "crm.delete_firm",
        rest: { method: "POST", path: "/v1/delete_firm", success: 200 },
        side_effects: ["destructive"],
        handler: async () => {
          ran.push("delete_firm");
          return FIRM;
        },
      }),
    );
    const root = registry.define(
      descriptor({
        name: "run_turn",
        audit_action: "crm.run_turn",
        rest: { method: "POST", path: "/v1/run_turn", success: 200 },
        side_effects: ["read"],
        invokes_destructive: true,
        handler: async (input: unknown, ctx: InvocationContext) => {
          kept = ctx.invoke;
          // Awaited across a turn of the event loop, still inside the invocation.
          await new Promise((resolve) => setTimeout(resolve, 0));
          await ctx.invoke(leaf, input as { name: string });
          return FIRM;
        },
      }),
    );
    const { ports } = testPorts();

    await createInvoker(ports)(root, { name: "N" }, testContext(), meta);
    expect(ran).toEqual(["delete_firm"]);

    await expect(kept?.(leaf, { name: "N" })).rejects.toMatchObject({
      code: "internal_error",
      message: expect.stringContaining("after its invocation settled"),
    });
    expect(ran).toEqual(["delete_firm"]);
  });

  it("refuses a value that is no registered capability as one, not with a TypeError", async () => {
    const registry = new Registry();
    let thrown: unknown;
    const root = registry.define(
      descriptor({
        handler: async (_input: unknown, ctx: InvocationContext) => {
          try {
            await ctx.invoke(null as never, {});
          } catch (err) {
            thrown = err;
          }
          return FIRM;
        },
      }),
    );
    await createInvoker(testPorts().ports)(root, { name: "N" }, testContext(), meta);
    expect(thrown).not.toBeInstanceOf(TypeError);
    expect(String(thrown)).toMatch(/registered|define/i);
  });
});
