/**
 * `MCP-03`, `CAP-08`, `CAP-24`: what the agent surface tells a host about a
 * tool, and the declarations behind it. A deprecated tool names a successor
 * only where the caller can reach it, a capability that composes a write is
 * served as one, and `external` sits beside `read` or `write`.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { Registry, createInvoker } from "../src/index.js";
import type { Capability, InvocationContext } from "../src/index.js";
import { mountMcp, toolDescription } from "../src/surfaces/mcp.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, silentLogger, testContext, testPorts } from "./helpers.js";

const typeBaseUri = "https://acme.com/errors";

interface ListedTool {
  name: string;
  description: string;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

/** The tools `tools/list` answers the context with, as the surface serves them. */
function mounted(registry: Registry): () => Promise<Map<string, ListedTool>> {
  const handlers = new Map<unknown, (request: unknown) => unknown>();
  const low = {
    registerCapabilities: () => {},
    setRequestHandler: (schema: unknown, handler: unknown) => {
      handlers.set(schema, handler as (request: unknown) => unknown);
    },
  };
  mountMcp({ server: low } as unknown as McpServer, {
    logger: silentLogger,
    app: "crm",
    registry,
    invoke: createInvoker(testPorts().ports),
    ctx: testContext(),
    typeBaseUri,
    newCorrelationId: () => "cor_1",
    newRequestId: () => "req_1",
  });
  const list = handlers.get(ListToolsRequestSchema);
  if (list === undefined) throw new Error("tools/list handler not registered");
  return async () => {
    const { tools } = (await list({})) as { tools: ListedTool[] };
    return new Map(tools.map((tool) => [tool.name, tool]));
  };
}

const deprecated = (overrides: Partial<Capability> = {}): Capability =>
  descriptor({
    name: "register_firm",
    lifecycle: "deprecated",
    rest: { method: "POST", path: "/v1/firm-registrations" },
    ...overrides,
  });

describe("a deprecated tool names its successor only where the caller reaches it (CAP-24, MCP-25)", () => {
  it("names the successor when the caller's catalog holds it", async () => {
    const registry = new Registry();
    registry.define(descriptor());
    registry.define(deprecated({ replaced_by: "create_firm" }));

    const tools = await mounted(registry)();
    expect(tools.get("crm_register_firm")?.description).toMatch(/^Deprecated: use `crm_create_firm`\. Create/);
  });

  it("says Deprecated alone when the successor is outside the caller's scopes", async () => {
    const registry = new Registry();
    registry.define(descriptor({ required_scope: "crm:firm.retire" }));
    registry.define(deprecated({ replaced_by: "create_firm" }));

    const tools = await mounted(registry)();
    expect(tools.has("crm_create_firm")).toBe(false);
    expect(tools.get("crm_register_firm")?.description).toMatch(/^Deprecated\. Create/);
    expect(tools.get("crm_register_firm")?.description).not.toContain("crm_create_firm");
  });

  it("says Deprecated alone when nothing replaces it, or when the caller reaches nothing", () => {
    const registry = new Registry();
    const cap = registry.define(deprecated());
    expect(toolDescription("crm", cap, [cap])).toMatch(/^Deprecated\. Create/);

    const replaced = registry.define(
      deprecated({ name: "move_firm", replaced_by: "create_firm", rest: { method: "POST", path: "/v1/firm-moves" } }),
    );
    expect(toolDescription("crm", replaced, [])).toMatch(/^Deprecated\. Create/);
  });
});

describe("a capability that composes a write is served as one (MCP-03, CAP-08)", () => {
  /** A write a caller composes through `ctx.invoke`, and a cap that reaches it. */
  function composing(sideEffects: readonly ("read" | "write")[], surface?: "mcp" | "rest") {
    const registry = new Registry();
    const createNote = registry.define(
      descriptor({
        name: "create_note",
        summary: "Create a note.",
        rest: { method: "POST", path: "/v1/notes" },
      }),
    );
    const cap = registry.define(
      descriptor({
        name: surface === "rest" ? "summarize_note" : "read_note",
        summary: "Read a note, staging a copy of it for the caller.",
        required_scope: "crm:read",
        side_effects: [...sideEffects],
        rest: { method: "POST", path: surface === "rest" ? "/v1/notes/summarize" : "/v1/notes/read" },
        handler: async (_input: unknown, ctx: InvocationContext) =>
          ctx.invoke(createNote, { name: "N" }),
      }),
    );
    return { registry, cap };
  }

  it("reads readOnlyHint false once the composing descriptor declares write", async () => {
    const { registry } = composing(["read", "write"]);
    const tools = await mounted(registry)();
    expect(tools.get("crm_read_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
  });

  it("refuses the composition on mcp when the caller declares it read-only, and logs it", async () => {
    const logger = captureLogger();
    const { ports } = testPorts({ logger });
    const { cap } = composing(["read"]);

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), { ...meta, surface: "mcp" }),
    ).rejects.toThrow(/requires write on the caller.*read-only \(CAP-08, MCP-03\)/);
    logger.expectEvent("nested_invocation_refused", {
      capability: "read_note",
      callee: "create_note",
      correlation_id: meta.correlation_id,
      reason: "write_undeclared",
    });
  });

  it("runs it on a surface where no host reads the annotation", async () => {
    const { ports } = testPorts();
    const { cap } = composing(["read"], "rest");

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), { ...meta, surface: "rest" }),
    ).resolves.toMatchObject({ firm: { name: "N" } });
  });
});

describe('"external" sits beside a read or a write (CAP-08, MCP-03)', () => {
  it("refuses it alone, or beside effects that say neither", () => {
    for (const side_effects of [["external"], ["external", "idempotent"]] as const) {
      expect(() => new Registry().define(descriptor({ side_effects: [...side_effects] }))).toThrow(
        /side_effects "external" is owed beside "read" or "write"/,
      );
    }
  });

  it("accepts it beside a read or a write", () => {
    expect(() => new Registry().define(descriptor({ side_effects: ["read", "external"] }))).not.toThrow();
    expect(() => new Registry().define(descriptor({ side_effects: ["write", "external"] }))).not.toThrow();
  });

  it("serves neither the read nor the write as read-only", async () => {
    const registry = new Registry();
    registry.define(
      descriptor({
        name: "read_firm",
        required_scope: "crm:read",
        side_effects: ["read", "external"],
        rest: { method: "POST", path: "/v1/firms/read" },
      }),
    );
    registry.define(
      descriptor({
        name: "send_firm",
        side_effects: ["write", "external"],
        rest: { method: "POST", path: "/v1/firms/send" },
      }),
    );

    const tools = await mounted(registry)();
    expect(tools.get("crm_read_firm")?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
    expect(tools.get("crm_send_firm")?.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
  });
});
