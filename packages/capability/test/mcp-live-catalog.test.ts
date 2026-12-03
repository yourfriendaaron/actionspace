/**
 * The live catalog (`liveCatalog`): with it on, every native tool stays
 * listed and three fixed tools join it, `find_tools`, `run_read` and
 * `run_write`. A runner admits a tool only when the annotations it projects
 * are no worse than the runner's own, and runs it through the one pipeline
 * (`MCP-03`, `MCP-07`, `MCP-08`, `CAP-07`, `AUD-06`, `MCP-33`), over a real
 * in-memory `Client` so the SDK's own handling runs.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker, defineFileKind, fileRef } from "../src/index.js";
import type { AuthzContext, Capability, FileKind } from "../src/index.js";
import { mountMcp } from "../src/surfaces/mcp.js";
import { descriptor, envelopeOf, silentLogger, testContext, testPorts } from "./helpers.js";

const FIND = "crm_find_tools";
const READ = "crm_run_read";
const WRITE = "crm_run_write";

const ATTACHMENT: FileKind = defineFileKind({
  name: "firm_attachment",
  resource_type: "crm.firm",
  max_bytes: 1024,
  content_types: ["application/pdf"],
  scan: { none: true, reason: "test-only: no scanner in this fixture" },
  data_class: "internal",
});

const FIRM = { firm: { id: "frm_01", name: "Northwind" } };

/** Every kind of capability a runner must sort: a read, an external read, a write, and the four native-only kinds. */
function everyKind(ran: string[]): Registry {
  const registry = new Registry();
  const cap = (name: string, overrides: Partial<Capability>) =>
    registry.define(
      descriptor({
        name,
        title: `Do ${name}`,
        audit_action: `crm.${name}`,
        rest: { method: "POST", path: `/v1/${name}`, success: 200 },
        handler: async () => {
          ran.push(name);
          return FIRM;
        },
        ...overrides,
      }),
    );
  cap("get_firm", { side_effects: ["read"], required_scope: "crm:read" });
  cap("lookup_firm", { side_effects: ["read", "external"], required_scope: "crm:read" });
  cap("create_firm", {});
  cap("delete_firm", { side_effects: ["destructive"] });
  cap("tidy_firms", { side_effects: ["write"], invokes_destructive: true });
  cap("send_firm", { side_effects: ["write", "external"] });
  cap("attach_file", {
    surfaces: ["mcp", "rest"],
    file_kind: ATTACHMENT,
    input: z.strictObject({ file: fileRef(ATTACHMENT, { host_file: true }) }),
  });
  return registry;
}

/** What each runner admits, from the bead's acceptance: reads and plain writes only. */
const SPEC_DISPATCHER: Record<string, string> = {
  crm_get_firm: READ,
  crm_lookup_firm: READ,
  crm_create_firm: WRITE,
  crm_delete_firm: "native",
  crm_tidy_firms: "native",
  crm_send_firm: "native",
  crm_attach_file: "native",
};

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function connect(args: { registry: Registry; liveCatalog?: boolean; ctx?: AuthzContext; app?: string }) {
  const { ports, rec } = testPorts();
  const invoke = createInvoker(ports);
  const server = new McpServer({ name: "crm", version: "1.0.0" });
  mountMcp(server, {
    logger: silentLogger,
    app: args.app ?? "crm",
    registry: args.registry,
    invoke,
    ctx: args.ctx ?? testContext(),
    typeBaseUri: "https://acme.com/errors",
    newCorrelationId: () => "cor_1",
    newRequestId: () => "req_1",
    fileIntake: { host_files: true },
    ...(args.liveCatalog === undefined ? {} : { liveCatalog: args.liveCatalog }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-live-catalog-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    await client.close();
    await server.close();
  });
  return { client, rec };
}

async function rpcError(call: Promise<unknown>): Promise<McpError> {
  try {
    await call;
  } catch (err) {
    if (err instanceof McpError) return err;
    throw err;
  }
  throw new Error("expected a JSON-RPC error");
}

interface Entry {
  name: string;
  title: string;
  input_schema: unknown;
  tier: string;
  dispatcher: string;
}

async function catalogOf(client: Client): Promise<Map<string, Entry>> {
  const result = await client.callTool({ name: FIND, arguments: {} });
  const { tools } = result.structuredContent as { tools: Entry[] };
  return new Map(tools.map((entry) => [entry.name, entry]));
}

describe("with liveCatalog off, the surface is today's (as-es90 item 1)", () => {
  it("lists only the native tools and refuses a catalog tool's name as unknown", async () => {
    const off = await connect({ registry: everyKind([]) });
    const names = (await off.client.listTools()).tools.map((tool) => tool.name);
    expect(names.sort()).toEqual(Object.keys(SPEC_DISPATCHER).sort());
    for (const name of [FIND, READ, WRITE]) {
      expect((await rpcError(off.client.callTool({ name, arguments: {} }))).code).toBe(-32601);
    }
  });
});

describe("with liveCatalog on, the three fixed tools join every native tool (item 2)", () => {
  it("keeps each native tool as it was and adds the three with the fixed annotations and no output schema", async () => {
    const off = (await (await connect({ registry: everyKind([]) })).client.listTools()).tools;
    const on = (await (await connect({ registry: everyKind([]), liveCatalog: true })).client.listTools()).tools;
    const byName = new Map(on.map((tool) => [tool.name, tool]));
    for (const native of off) expect(byName.get(native.name)).toEqual(native);
    expect(on).toHaveLength(off.length + 3);

    // The RESEARCH.md table.
    expect(byName.get(FIND)?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(byName.get(READ)?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(byName.get(WRITE)?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    for (const name of [FIND, READ, WRITE]) expect(byName.get(name)?.outputSchema).toBeUndefined();
  });

  it("serves the three identically whatever the registry holds", async () => {
    const fixed = async (registry: Registry, ctx?: AuthzContext) =>
      (await (await connect({ registry, liveCatalog: true, ...(ctx === undefined ? {} : { ctx }) })).client.listTools()).tools.filter(
        (tool) => [FIND, READ, WRITE].includes(tool.name),
      );
    const full = await fixed(everyKind([]));
    expect(full.map((tool) => tool.name)).toEqual([FIND, READ, WRITE]);
    expect(await fixed(new Registry())).toEqual(full);
    expect(await fixed(everyKind([]), testContext({ scopes: [] }))).toEqual(full);
  });

  it("names a hyphenated app's three in MCP-02's shape", async () => {
    const tools = (await (await connect({ registry: new Registry(), liveCatalog: true, app: "lab-desk" })).client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual(["lab_desk_find_tools", "lab_desk_run_read", "lab_desk_run_write"]);
  });
});

describe("find_tools answers the caller's current catalog (item 3, MCP-07)", () => {
  it("gives each tool its name, title, input schema, tier and dispatcher, native-only ones as native", async () => {
    const { client } = await connect({ registry: everyKind([]), liveCatalog: true });
    const listed = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
    const catalog = await catalogOf(client);
    expect([...catalog.keys()].sort()).toEqual(Object.keys(SPEC_DISPATCHER).sort());
    for (const [name, entry] of catalog) {
      expect(entry).toMatchObject({ title: `Do ${name.slice("crm_".length)}`, input_schema: listed.get(name)?.inputSchema, dispatcher: SPEC_DISPATCHER[name] });
    }
    expect(catalog.get("crm_get_firm")?.tier).toBe("read");
    expect(catalog.get("crm_create_firm")?.tier).toBe("write");
    expect(catalog.get("crm_delete_firm")?.tier).toBe("destructive");
  });

  it("holds only what the caller's scopes reach, as tools/list does", async () => {
    const { client } = await connect({ registry: everyKind([]), liveCatalog: true, ctx: testContext({ scopes: ["crm:read"] }) });
    expect([...(await catalogOf(client)).keys()].sort()).toEqual(["crm_get_firm", "crm_lookup_firm"]);
  });
});

describe("a runner admits a tool from the annotations it projects (item 8, the outside check)", () => {
  /** `MCP-03`'s hints of the runner, from the RESEARCH.md table, against the tool's own. */
  const noWorse = (runner: Tool["annotations"], tool: Tool) =>
    tool._meta === undefined &&
    tool.annotations?.readOnlyHint === runner?.readOnlyHint &&
    (runner?.destructiveHint === true || tool.annotations?.destructiveHint !== true) &&
    (runner?.openWorldHint === true || tool.annotations?.openWorldHint !== true);

  it("runs a tool through a runner exactly when its projected hints are no worse than the runner's", async () => {
    const ran: string[] = [];
    const { client } = await connect({ registry: everyKind(ran), liveCatalog: true });
    const tools = (await client.listTools()).tools;
    const runners = new Map(tools.filter((tool) => [READ, WRITE].includes(tool.name)).map((tool) => [tool.name, tool.annotations]));
    const natives = tools.filter((tool) => ![FIND, READ, WRITE].includes(tool.name));

    const admitted = new Map<string, string>();
    for (const tool of natives) {
      const input = tool.name === "crm_attach_file" ? {} : { name: "Northwind" };
      for (const runner of [READ, WRITE]) {
        const before = ran.length;
        const result = await client.callTool({ name: runner, arguments: { name: tool.name, arguments: input } });
        const runs = ran.length > before || (envelopeOf(result) as { code?: string } | undefined)?.code === "invalid_input";
        expect(runs, `${runner} on ${tool.name}`).toBe(noWorse(runners.get(runner), tool));
        if (runs) admitted.set(tool.name, runner);
        else expect(envelopeOf(result)).toMatchObject({ code: "bad_request", status: 400 });
      }
    }
    // The seven kinds, pinned to the acceptance: a flag that changes a projection cannot slip a tool into a runner.
    expect(Object.fromEntries(natives.map((tool) => [tool.name, admitted.get(tool.name) ?? "native"]))).toEqual(SPEC_DISPATCHER);
  });
});

describe("run_read and run_write go through the one pipeline (items 4, 5)", () => {
  it("runs a read and a write, auditing each under the inner capability", async () => {
    const ran: string[] = [];
    const { client, rec } = await connect({ registry: everyKind(ran), liveCatalog: true });
    const read = await client.callTool({ name: READ, arguments: { name: "crm_get_firm", arguments: { name: "Northwind" } } });
    expect(read.structuredContent).toEqual(FIRM);
    const write = await client.callTool({ name: WRITE, arguments: { name: "crm_create_firm", arguments: { name: "Northwind" } } });
    expect(write.structuredContent).toEqual(FIRM);
    expect(ran).toEqual(["get_firm", "create_firm"]);
    expect(rec.rows.map((row) => [row.action, row.result, row.surface])).toEqual([
      ["crm.get_firm", "success", "mcp"],
      ["crm.create_firm", "success", "mcp"],
    ]);
  });

  it("validates the inner arguments at step 4: invalid_input audited under the inner capability, no handler", async () => {
    const ran: string[] = [];
    const { client, rec } = await connect({ registry: everyKind(ran), liveCatalog: true });
    const result = await client.callTool({ name: WRITE, arguments: { name: "crm_create_firm", arguments: { name: "" } } });
    expect(result.isError).toBe(true);
    expect(envelopeOf(result)).toMatchObject({ code: "invalid_input", status: 422 });
    expect(ran).toEqual([]);
    expect(rec.rows.map((row) => [row.action, row.error_code])).toEqual([["crm.create_firm", "invalid_input"]]);
  });

  it("refuses a tool outside its tier, naming the runner to use", async () => {
    const ran: string[] = [];
    const { client } = await connect({ registry: everyKind(ran), liveCatalog: true });
    const write = await client.callTool({ name: READ, arguments: { name: "crm_create_firm", arguments: { name: "N" } } });
    expect(write.isError).toBe(true);
    expect(envelopeOf(write)).toMatchObject({ code: "bad_request", extensions: { tool: WRITE } });
    expect((envelopeOf(write) as { detail: string }).detail).toContain(`\`${WRITE}\``);
    const read = await client.callTool({ name: WRITE, arguments: { name: "crm_get_firm", arguments: { name: "N" } } });
    expect(envelopeOf(read)).toMatchObject({ code: "bad_request", extensions: { tool: READ } });
    expect(ran).toEqual([]);
  });

  it("refuses an unknown name, or one the caller's scopes do not reach, exactly as a native call to it", async () => {
    const { client, rec } = await connect({ registry: everyKind([]), liveCatalog: true, ctx: testContext({ scopes: ["crm:read"] }) });
    // A destructive tool out of scope is unknown, never an audited tier refusal that confirms it exists.
    for (const name of ["crm_create_firm", "crm_delete_firm", "crm_nope"]) {
      const native = await rpcError(client.callTool({ name, arguments: { name: "N" } }));
      const run = await rpcError(client.callTool({ name: WRITE, arguments: { name, arguments: { name: "N" } } }));
      expect(run.code).toBe(-32601);
      expect(run.data).toEqual(native.data);
    }
    expect(rec.rows).toEqual([]);
  });

  it("refuses its own input when name or arguments is malformed", async () => {
    const { client } = await connect({ registry: everyKind([]), liveCatalog: true });
    const result = await client.callTool({ name: READ, arguments: { tool: "crm_get_firm", arguments: [] } });
    expect(result.isError).toBe(true);
    expect((envelopeOf(result) as { errors: { path: string }[] }).errors.map((issue) => issue.path).sort()).toEqual(["arguments", "name", "tool"]);
  });
});

describe("a native-only tool's refusal names it and the refresh (item 10)", () => {
  it("names the native tool and says to refresh the connector when the host lacks it", async () => {
    const ran: string[] = [];
    const { client } = await connect({ registry: everyKind(ran), liveCatalog: true });
    for (const runner of [READ, WRITE]) {
      const result = await client.callTool({ name: runner, arguments: { name: "crm_delete_firm", arguments: { name: "N" } } });
      expect(envelopeOf(result)).toMatchObject({ code: "bad_request", extensions: { tool: "crm_delete_firm" } });
      expect((envelopeOf(result) as { detail: string }).detail).toMatch(/`crm_delete_firm` by its own name.*refresh this connector/);
    }
    expect(ran).toEqual([]);
  });

  it("audits the refused attempt under the inner capability, so a reach for a destructive tool is on record (AUD-03)", async () => {
    const ran: string[] = [];
    const { client, rec } = await connect({ registry: everyKind(ran), liveCatalog: true });
    await client.callTool({ name: WRITE, arguments: { name: "crm_delete_firm", arguments: { name: "N" } } });
    await client.callTool({ name: READ, arguments: { name: "crm_create_firm", arguments: { name: "N" } } });
    expect(ran).toEqual([]);
    expect(rec.rows.map((row) => [row.action, row.result, row.error_code, row.surface])).toEqual([
      ["crm.delete_firm", "error", "bad_request", "mcp"],
      ["crm.create_firm", "error", "bad_request", "mcp"],
    ]);
  });

});

describe("refusals point to the fix (item 6)", () => {
  it("names find_tools on an unknown tool and on invalid_input, native or dispatched", async () => {
    const { client } = await connect({ registry: everyKind([]), liveCatalog: true });
    expect((await rpcError(client.callTool({ name: "crm_nope", arguments: {} }))).data).toMatchObject({ detail: expect.stringContaining(`\`${FIND}\``) });
    const native = await client.callTool({ name: "crm_create_firm", arguments: { name: "" } });
    expect(envelopeOf(native)).toMatchObject({ code: "invalid_input", detail: expect.stringContaining(`\`${FIND}\``) });
    const dispatched = await client.callTool({ name: WRITE, arguments: { name: "crm_create_firm", arguments: { name: "" } } });
    expect(envelopeOf(dispatched)).toMatchObject({ code: "invalid_input", detail: expect.stringContaining(`\`${FIND}\``) });
  });
});

describe("a capability projecting to a catalog tool's name (item 9)", () => {
  it("is refused at mount with liveCatalog on, and mounts with it off", async () => {
    for (const name of ["find_tools", "run_read", "run_write"]) {
      const registry = new Registry();
      registry.define(descriptor({ name, audit_action: `crm.${name}`, rest: { method: "POST", path: `/v1/${name}` } }));
      await expect(connect({ registry, liveCatalog: true })).rejects.toThrow(new RegExp(`"crm_${name}", a live catalog tool's name`));
      await expect(connect({ registry })).resolves.toBeDefined();
    }
  });

  it("refuses at mount an app whose name makes a catalog tool's name longer than MCP-02 allows", async () => {
    const app = "a".repeat(55);
    await expect(connect({ registry: new Registry(), liveCatalog: true, app })).rejects.toThrow(/MCP-02: live catalog tool name/);
    await expect(connect({ registry: new Registry(), app })).resolves.toBeDefined();
  });
});

describe("the three are the external mcp surface's own (item 11, MCP-25)", () => {
  it("registers nothing, so no other surface or agent turn is offered them", async () => {
    const registry = everyKind([]);
    const surfaces = ["rest", "mcp", "ui", "cli", "job"] as const;
    const offered = () => surfaces.map((surface) => registry.offeredOn(surface).map((cap) => cap.name));
    const before = offered();
    await connect({ registry, liveCatalog: true });
    expect(offered()).toEqual(before);
  });

  it("names no catalog tool in any native tool's description", async () => {
    const tools = (await (await connect({ registry: everyKind([]), liveCatalog: true })).client.listTools()).tools;
    for (const tool of tools.filter((one) => ![FIND, READ, WRITE].includes(one.name))) {
      for (const name of [FIND, READ, WRITE]) expect(tool.description).not.toContain(name);
    }
  });
});
