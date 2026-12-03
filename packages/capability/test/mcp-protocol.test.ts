/**
 * The agent surface's protocol behavior: `MCP-22`'s JSON-RPC error table,
 * version negotiation as the pinned SDK performs it, the advertised
 * capabilities, the mount-time refusals (`MCP-02`, `MCP-05`) and the log line
 * for an unexpected failure.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  LATEST_PROTOCOL_VERSION,
  McpError,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Conflict, Forbidden, InvalidInput, NotFound } from "../src/errors.js";
import { Registry } from "../src/index.js";
import type { Invoke } from "../src/index.js";
import { mountMcp, parseMcpBody } from "../src/surfaces/mcp.js";
import { descriptor, envelopeOf, silentLogger, testContext } from "./helpers.js";

const TYPE_BASE_URI = "https://acme.com/errors";
const TOOL = "crm_create_firm";

function registryWith(overrides: Parameters<typeof descriptor>[0] = {}): Registry {
  const registry = new Registry();
  registry.define(descriptor(overrides));
  return registry;
}

/** A server whose pipeline is a stub, so each row's failure is thrown directly. */
function serverWith(args: { invoke?: Invoke; registry?: Registry; logs?: unknown[] } = {}) {
  const server = new McpServer({ name: "crm", version: "1.0.0" });
  mountMcp(server, {
    app: "crm",
    registry: args.registry ?? registryWith(),
    invoke: args.invoke ?? ((async () => ({ firm: { id: "frm_01", name: "x" } })) as Invoke),
    ctx: testContext(),
    typeBaseUri: TYPE_BASE_URI,
    newCorrelationId: () => "cor_mcp_1",
    newRequestId: () => "req_mcp_1",
    logger: {
      internal: (event, fields) => {
        args.logs?.push({ event, ...fields });
      },
    },
  });
  return server;
}

async function connected(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-protocol-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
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

const throwing = (err: unknown): Invoke =>
  (async () => {
    throw err;
  }) as Invoke;

describe("MCP-22: the JSON-RPC error table", () => {
  it("unknown tool: -32601 not_found, its detail saying to refresh the connector", async () => {
    const client = await connected(serverWith());
    const err = await rpcError(client.callTool({ name: "crm_nope", arguments: {} }));
    expect(err.code).toBe(-32601);
    expect(err.data).toMatchObject({ code: "not_found", correlation_id: "cor_mcp_1" });
    // A host holding an earlier tool list learns the fix; with the live catalog off there is no find_tools to name.
    expect((err.data as { detail: string }).detail).toMatch(/refresh this connector's tools\.$/);
    expect((err.data as { detail: string }).detail).not.toContain("find_tools");
  });

  it("invalid input says to refresh the connector for the tool's current input schema", async () => {
    const client = await connected(serverWith({ invoke: throwing(new InvalidInput([{ path: "name", code: "too_small", message: "too short" }])) }));
    const result = await client.callTool({ name: TOOL, arguments: { name: "x" } });
    expect(envelopeOf(result)).toMatchObject({ detail: "The request failed validation. If the tool changed, ask the person to refresh this connector's tools for its current input schema." });
  });

  it("unknown method: -32601 not_found", async () => {
    const client = await connected(serverWith());
    const err = await rpcError(client.listResources());
    expect(err.code).toBe(-32601);
    expect(err.data).toMatchObject({ code: "not_found" });
  });

  const issues = [{ path: "name", code: "too_small", message: "too short" }];
  // Invalid input is covered end to end, with its audit row, in `mcp-real-transport.test.ts`.
  it.each([
    ["invalid input", new InvalidInput(issues), { code: "invalid_input", errors: issues }],
    ["an expected business refusal", new Conflict("stale", "moved"), { code: "conflict", status: 409 }],
  ])("%s stays an isError tool result with the envelope", async (_name, refusal, envelope) => {
    const client = await connected(serverWith({ invoke: throwing(refusal) }));
    const result = await client.callTool({ name: TOOL, arguments: { name: "x" } });
    expect(result.isError).toBe(true);
    expect(envelopeOf(result)).toMatchObject(envelope);
  });

  // A missing row is -32002, never -32601 or -32001.
  it.each([
    ["requested row missing", new NotFound("firm", "frm_9"), -32002, { code: "not_found", status: 404 }],
    ["scope denied", new Forbidden("missing_scope"), -32603, { code: "forbidden", status: 403 }],
  ])("%s: a JSON-RPC error %i with the envelope", async (_name, refusal, code, data) => {
    const client = await connected(serverWith({ invoke: throwing(refusal) }));
    const err = await rpcError(client.callTool({ name: TOOL, arguments: { name: "x" } }));
    expect(err.code).toBe(code);
    expect(err.data).toMatchObject(data);
  });

  it("internal fault: -32603 internal_error, generic detail, logged by class and correlation id", async () => {
    const logs: unknown[] = [];
    const secret = ["postgres://app:", "pw-not-real", "@db/crm"].join("");
    const client = await connected(
      serverWith({ invoke: throwing(new TypeError(`boom ${secret}`)), logs }),
    );
    const err = await rpcError(client.callTool({ name: TOOL, arguments: { name: "x" } }));
    expect(err.code).toBe(-32603);
    expect(err.data).toMatchObject({ code: "internal_error", status: 500 });
    expect(JSON.stringify(err.data)).not.toContain("boom");
    expect(logs).toEqual([
      {
        event: "surface_error",
        surface: "mcp",
        correlation_id: "cor_mcp_1",
        status: 500,
        error_code: "internal_error",
        error_name: "TypeError",
        error_message: "boom postgres://app:[REDACTED]@db/crm",
      },
    ]);
  });

  it("unparseable body: -32700 bad_request; malformed request: -32600 bad_request", () => {
    const args = { correlation_id: "cor_1", typeBaseUri: TYPE_BASE_URI };
    const parse = parseMcpBody("{not json", args);
    expect(parse).toMatchObject({
      ok: false,
      status: 400,
      body: { jsonrpc: "2.0", id: null, error: { code: -32700, data: { code: "bad_request" } } },
    });
    for (const body of ['{"hello":"world"}', "[]", '[{"jsonrpc":"2.0","id":1,"method":"ping"},3]']) {
      expect(parseMcpBody(body, args)).toMatchObject({
        ok: false,
        body: { error: { code: -32600, data: { code: "bad_request", status: 400 } } },
      });
    }
    expect(parseMcpBody('{"jsonrpc":"2.0","id":1,"method":"ping"}', args)).toEqual({
      ok: true,
      body: { jsonrpc: "2.0", id: 1, method: "ping" },
    });
  });
});

describe("protocol version negotiation (the pinned SDK's Server)", () => {
  async function initializeWith(protocolVersion: string): Promise<unknown> {
    const server = serverWith();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const reply = new Promise<JSONRPCMessage>((resolve) => {
      clientTransport.onmessage = resolve;
    });
    await clientTransport.start();
    await clientTransport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion, capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    return ((await reply) as { result?: { protocolVersion?: string } }).result?.protocolVersion;
  }

  it("pins the range contracts/mcp.md MCP-23 cites", () => {
    // An SDK upgrade that moves either end must amend the contract in the same change.
    expect(LATEST_PROTOCOL_VERSION).toBe("2025-11-25");
    expect(SUPPORTED_PROTOCOL_VERSIONS.at(-1)).toBe("2024-10-07");
  });

  it("echoes every supported version the client asks for", async () => {
    for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
      expect(await initializeWith(version)).toBe(version);
    }
  });

  it("answers an unsupported version with its latest", async () => {
    expect(await initializeWith("1999-01-01")).toBe(LATEST_PROTOCOL_VERSION);
  });

  it("refuses a request whose MCP-Protocol-Version header it does not support", async () => {
    const server = serverWith();
    // Stateless (no session id generator), JSON responses.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    const post = (version: string) =>
      transport.handleRequest(
        new Request("https://crm.acme.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": version,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }),
      );
    const refused = await post("1999-01-01");
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: { code: number } }).error.code).toBe(-32000);
  });

  it("the SDK transport answers an unparseable body -32700", async () => {
    const server = serverWith();
    // Stateless (no session id generator), JSON responses.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    const res = await transport.handleRequest(
      new Request("https://crm.acme.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: "{not json",
      }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });
});

describe("advertised capabilities and mount-time refusals", () => {
  it("does not advertise tools.listChanged, which nothing emits", async () => {
    const client = await connected(serverWith());
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(false);
  });

  it("MCP-02: refuses a tool name outside the charset or over 64 characters", () => {
    for (const app of ["CRM", "crm.east", `a${"x".repeat(60)}`]) {
      const server = new McpServer({ name: "x", version: "1.0.0" });
      expect(() =>
        mountMcp(server, {
          logger: silentLogger,
          app,
          registry: registryWith(),
          invoke: throwing(new Error("unused")),
          ctx: testContext(),
          typeBaseUri: TYPE_BASE_URI,
          newCorrelationId: () => "c",
          newRequestId: () => "r",
        }),
      ).toThrow(/MCP-02/);
    }
  });

  it("MCP-02: lists and calls a hyphenated app's tools with the app part in the tool-name shape", async () => {
    const server = new McpServer({ name: "crm-east", version: "1.0.0" });
    mountMcp(server, {
      logger: silentLogger,
      app: "crm-east",
      registry: registryWith(),
      invoke: (async () => ({ firm: { id: "frm_01", name: "x" } })) as Invoke,
      ctx: testContext(),
      typeBaseUri: TYPE_BASE_URI,
      newCorrelationId: () => "c",
      newRequestId: () => "r",
    });
    const client = await connected(server);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["crm_east_create_firm"]);
    const result = await client.callTool({ name: "crm_east_create_firm", arguments: { name: "x" } });
    expect(result.isError).not.toBe(true);
    await client.close();
  });

  it("MCP-22: a strict client that knows the output schema still reads a refusal", async () => {
    const client = await connected(serverWith({ invoke: throwing(new Conflict("stale", "moved")) }));
    // Listing is what makes the SDK's client check each result against the tool's output schema.
    await client.listTools();
    const result = await client.callTool({ name: TOOL, arguments: { name: "x" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(envelopeOf(result)).toMatchObject({ code: "conflict", status: 409 });
  });

  it("MCP-05: a union or intersection of objects projects with an object root", async () => {
    const accept = z.strictObject({ response: z.literal("accept"), note: z.string().max(200).optional() });
    const decline = z.strictObject({ response: z.literal("decline"), reason: z.string().max(200) });
    const registry = new Registry();
    registry.define(descriptor({ name: "respond_invitation", input: z.discriminatedUnion("response", [accept, decline]) }));
    registry.define(
      descriptor({
        name: "annotate_invitation",
        rest: { method: "POST", path: "/v1/annotations", success: 201 },
        input: z.intersection(z.strictObject({ id: z.string().max(40) }), z.union([accept, decline])) }),
    );
    // The SDK's client parses each tool definition, so a root the protocol refuses fails the listing.
    const client = await connected(serverWith({ registry }));
    const { tools } = await client.listTools();
    const respond = tools.find((tool) => tool.name === "crm_respond_invitation")?.inputSchema as Record<string, unknown>;
    expect(respond).toMatchObject({ type: "object" });
    expect(respond["oneOf"] ?? respond["anyOf"]).toHaveLength(2);
    expect(tools.find((tool) => tool.name === "crm_annotate_invitation")?.inputSchema).toMatchObject({ type: "object" });
    expect((await client.callTool({ name: "crm_respond_invitation", arguments: { response: "accept" } })).isError).not.toBe(true);
  });

  it("MCP-05: a union with a member that is not an object is still refused", () => {
    const server = new McpServer({ name: "x", version: "1.0.0" });
    expect(() =>
      mountMcp(server, {
        logger: silentLogger,
        app: "crm",
        registry: registryWith({ input: z.union([z.strictObject({ id: z.string().max(40) }), z.string().max(40)]) }),
        invoke: throwing(new Error("unused")),
        ctx: testContext(),
        typeBaseUri: TYPE_BASE_URI,
        newCorrelationId: () => "c",
        newRequestId: () => "r",
      }),
    ).toThrow(/MCP-05/);
  });

  it("MCP-05: refuses a non-object output schema on the mcp surface", () => {
    const server = new McpServer({ name: "x", version: "1.0.0" });
    expect(() =>
      mountMcp(server, {
        logger: silentLogger,
        app: "crm",
        registry: registryWith({ output: z.array(z.string()) }),
        invoke: throwing(new Error("unused")),
        ctx: testContext(),
        typeBaseUri: TYPE_BASE_URI,
        newCorrelationId: () => "c",
        newRequestId: () => "r",
      }),
    ).toThrow(/MCP-05/);
  });
});
