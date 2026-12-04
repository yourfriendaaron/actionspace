/**
 * The surfaces. `CAP-13`: adding a capability adds zero lines to any surface,
 * so the REST tests mount a registry the adapter has never seen.
 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker, listInput, listOutput, pageResult, publishedFailureStates } from "../src/index.js";
import { mountRest, problemResponse, restInput } from "../src/surfaces/rest.js";
import { coerceScalars, declaredType } from "../src/surfaces/coerce.js";
import { annotationsFor, mcpScopes, mcpToolName, protectedResourceMetadata, toolName, visibleTo, wwwAuthenticate } from "../src/surfaces/mcp.js";
import { parseArgs, runCli, runJob } from "../src/index.js";
import type { Capability } from "../src/index.js";
import { descriptor, silentLogger, testContext, testPorts } from "./helpers.js";

const typeBaseUri = "https://acme.com/errors";

function restApp(caps: Array<Parameters<typeof descriptor>[0]>, ctxOverride = {}) {
  const registry = new Registry();
  for (const c of caps) registry.define(descriptor(c));
  const { ports, rec } = testPorts();
  const app = new Hono();
  mountRest(app, {
    logger: silentLogger,
    registry,
    invoke: createInvoker(ports),
    authenticate: async () => testContext(ctxOverride),
    typeBaseUri,
    newCorrelationId: () => "cor_minted",
    newRequestId: () => "req_01",
    build: { stamp: "test_build" },
  });
  return { app, rec };
}

describe("rest: adding a capability adds zero lines here (CAP-13)", () => {
  it("routes a capability the adapter has never heard of", async () => {
    const { app } = restApp([
      {
        name: "list_widgets",
        audit_action: "crm.list_widgets",
        required_scope: "crm:read",
        side_effects: ["read"],
        resource_type: "crm.widget",
        rest: { method: "GET", path: "/v1/widgets" },
        input: listInput(),
        output: listOutput(z.string()),
        handler: async (input: unknown) =>
          pageResult(input as { page: number; page_size: 10 }, ["a"], 1),
      },
    ]);
    const res = await app.request("/v1/widgets");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: ["a"], page: 1, page_size: 10, total_items: 1 });
  });

  it("coerces page and page_size from the query string (API-10)", async () => {
    const seen: unknown[] = [];
    const { app } = restApp([
      {
        name: "list_widgets",
        audit_action: "crm.list_widgets",
        required_scope: "crm:read",
        side_effects: ["read"],
        resource_type: "crm.widget",
        rest: { method: "GET", path: "/v1/widgets" },
        input: listInput({ sort: ["name"] }),
        output: listOutput(z.string()),
        handler: async (input: unknown) => {
          seen.push(input);
          return pageResult(input as { page: number; page_size: 20 }, [], 41);
        },
      },
    ]);
    const res = await app.request("/v1/widgets?page=3&page_size=20&sort=name&order=desc");
    expect(res.status).toBe(200);
    expect(seen[0]).toEqual({ page: 3, page_size: 20, sort: "name", order: "desc" });
    expect(await res.json()).toEqual({ items: [], page: 3, page_size: 20, total_items: 41 });
    const refused = await app.request("/v1/widgets?page_size=25");
    expect(refused.status).toBe(422);
  });

  it("binds a path parameter into the capability's input", async () => {
    const { app } = restApp([
      {
        name: "get_widget",
        audit_action: "crm.get_widget",
        required_scope: "crm:read",
        side_effects: ["read"],
        resource_type: "crm.widget",
        resource_id_path: "widgetId",
        rest: { method: "GET", path: "/v1/widgets/{widgetId}" },
        input: z.strictObject({ widgetId: z.string().max(200) }),
        output: z.object({ id: z.string() }),
        handler: async (input: unknown) => ({ id: (input as { widgetId: string }).widgetId }),
      },
    ]);
    const res = await app.request("/v1/widgets/wid_7");
    expect(await res.json()).toEqual({ id: "wid_7" });
  });
});

/** A capability that records what reached its handler. */
// Annotated so each literal is checked against the descriptor's narrow types rather than widened to `string`.
function recordingCap(seen: unknown[]): Parameters<typeof descriptor>[0] {
  return {
    name: "close_round",
    audit_action: "crm.close_round",
    required_scope: "crm:firm.create",
    side_effects: ["write"],
    resource_type: "crm.round",
    resource_id_path: "roundId",
    rest: { method: "POST", path: "/v1/rounds/{roundId}/close", success: 200 },
    input: z.strictObject({
      roundId: z.string().max(200),
      limit: z.number().int().optional(),
      notify: z.boolean().optional(),
      memo: z.string().max(200).optional(),
    }),
    output: z.object({ ok: z.boolean() }),
    handler: async (input: unknown) => {
      seen.push(input);
      return { ok: true };
    },
  };
}

describe("rest: input precedence (API-19)", () => {
  it.each([
    ["the path parameter outranks a body field", "", { roundId: "rnd_9", memo: "m" }, { roundId: "rnd_7", memo: "m" }],
    ["the path parameter outranks a query parameter", "?roundId=rnd_9", undefined, { roundId: "rnd_7" }],
    ["a query parameter outranks a body field", "?memo=from_query", { memo: "from_body" }, { roundId: "rnd_7", memo: "from_query" }],
    ["a field the URL does not name comes from the body", "", { memo: "only-in-body" }, { roundId: "rnd_7", memo: "only-in-body" }],
  ] as const)("%s", async (_label, query, body, expected) => {
    const seen: unknown[] = [];
    const { app } = restApp([recordingCap(seen)]);
    const res = await app.request(`/v1/rounds/rnd_7/close${query}`, {
      method: "POST",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    expect(res.status).toBe(200);
    expect(seen[0]).toEqual(expected);
  });

  it("states the order once, in restInput", () => {
    const cap = descriptor(recordingCap([]));
    expect(
      restInput(cap, {
        body: { roundId: "from_body", memo: "from_body" },
        query: { roundId: "from_query" },
        path: { roundId: "from_path" },
      }),
    ).toEqual({ roundId: "from_path", memo: "from_body" });
  });
});

describe("rest: scalar coercion is driven by the input schema (API-19)", () => {
  it("coerces a query parameter to the declared type", async () => {
    const seen: unknown[] = [];
    const { app } = restApp([recordingCap(seen)]);
    await app.request("/v1/rounds/rnd_7/close?limit=50&notify=true", { method: "POST" });
    expect(seen[0]).toEqual({ roundId: "rnd_7", limit: 50, notify: true });
  });

  it("passes a malformed value through, so the schema reports it", async () => {
    const seen: unknown[] = [];
    const { app } = restApp([recordingCap(seen)]);
    const res = await app.request("/v1/rounds/rnd_7/close?limit=abc", { method: "POST" });
    expect(res.status).toBe(422);
    expect(seen).toEqual([]);
    const body = (await res.json()) as { errors: Array<{ path: string }> };
    expect(body.errors[0]?.path).toBe("limit");
  });

  it("does not reinterpret a JSON body, which already carries its types", async () => {
    const seen: unknown[] = [];
    const { app } = restApp([recordingCap(seen)]);
    const res = await app.request("/v1/rounds/rnd_7/close", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: "50" }),
    });
    expect(res.status).toBe(422);
    expect(seen).toEqual([]);
  });

  it("reads the declared type through the transparent wrappers only", () => {
    expect(declaredType(z.number())).toBe("number");
    expect(declaredType(z.number().optional())).toBe("number");
    expect(declaredType(z.number().default(3))).toBe("number");
    expect(declaredType(z.nullable(z.bigint()))).toBe("bigint");
    expect(declaredType(z.number().optional().readonly())).toBe("number");
    // A pipe's input and output types differ, so it is not seen through.
    expect(declaredType(z.string().pipe(z.coerce.number()))).toBe("pipe");
    expect(declaredType("not a schema")).toBeUndefined();
  });

  it("coerces only declared string scalars and never guesses", () => {
    const schema = z.object({
      count: z.number(),
      flag: z.boolean(),
      big: z.bigint(),
      name: z.string(),
      tags: z.array(z.string()),
    });
    expect(
      coerceScalars(schema, {
        count: "50",
        flag: "TRUE",
        big: "90071992547409910",
        name: "50",
        tags: "a",
        unknown_key: "50",
        already: 7,
      }),
    ).toEqual({
      count: 50,
      flag: true,
      big: 90071992547409910n,
      name: "50",
      tags: ["a"],
      unknown_key: "50",
      already: 7,
    });
  });

  it("reads an array of scalars as one comma-separated value, each item as its element type", () => {
    const schema = z.object({
      types: z.array(z.string()).optional(),
      ids: z.array(z.number()),
    });
    expect(coerceScalars(schema, { types: "crm.firm,crm.contact", ids: "1,2,x" })).toEqual({
      types: ["crm.firm", "crm.contact"],
      ids: [1, 2, "x"],
    });
  });

  it("refuses the shapes that would arrive as a wrong-looking value", () => {
    const schema = z.object({ count: z.number(), flag: z.boolean() });
    // An empty parameter must not become 0, nor a word NaN; the schema rejects both.
    expect(coerceScalars(schema, { count: "", flag: "yes" })).toEqual({
      count: "",
      flag: "yes",
    });
    expect(coerceScalars(schema, { count: "  " })).toEqual({ count: "  " });
    expect(coerceScalars(schema, { count: "abc" })).toEqual({ count: "abc" });
  });

  it("leaves a non-object input schema alone", () => {
    expect(coerceScalars(z.string(), { a: "1" })).toEqual({ a: "1" });
  });
});

describe("rest: the wire rules", () => {
  // 64 characters is the cap; 65 falls back to the mint.
  it.each([
    ["one with the platform prefix", "cor_theirs", "cor_theirs"],
    ["none without the platform prefix", "not-ours", "cor_minted"],
    ["one at the 64-character cap", `cor_${"a".repeat(60)}`, `cor_${"a".repeat(60)}`],
    ["none over the cap", `cor_${"a".repeat(61)}`, "cor_minted"],
  ])("echoes an inbound correlation id: %s (API-09)", async (_label, inbound, echoed) => {
    const { app } = restApp([{}]);
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json", "x-correlation-id": inbound },
      body: JSON.stringify({ name: "N" }),
    });
    expect(res.headers.get("x-correlation-id")).toBe(echoed);
  });

  it("returns 201 with a Location header (API-07)", async () => {
    const { app } = restApp([{}]);
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Northwind" }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("location")).toBe("/v1/firms/frm_01");
  });

  it("carries the baseline security headers on every response shape (SEC-16, SEC-17)", async () => {
    // The baseline is one shared module (`SEC-17`) applied by both response builders in `rest.ts`.
    const { app } = restApp([
      {},
      {
        name: "delete_widget",
        audit_action: "crm.delete_widget",
        resource_id_path: "widgetId",
        rest: { method: "DELETE", path: "/v1/widgets/{widgetId}", success: 204 },
        input: z.strictObject({ widgetId: z.string().max(200) }),
        output: z.null(),
        handler: async () => null,
      },
    ]);

    const responses = [
      await app.request("/v1/firms", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Northwind" }),
      }),
      await app.request("/v1/widgets/wid_7", { method: "DELETE" }),
      await app.request("/v1/nothing-here"),
    ];
    expect(responses.map((response) => response.status)).toEqual([201, 204, 404]);

    for (const response of responses) {
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("same-origin");
    }
  });

  it("keeps the GET cacheability declaration on a bodyless 204 (API-18, SEC-16)", async () => {
    // The 204 branch keeps the header set a GET was given, `cache-control` included (`API-18`).
    const { app } = restApp([
      {
        name: "poll_widget",
        audit_action: "crm.poll_widget",
        required_scope: "crm:read",
        side_effects: ["read"],
        resource_type: "crm.widget",
        rest: { method: "GET", path: "/v1/widgets/{widgetId}/poll", success: 204 },
        input: z.strictObject({ widgetId: z.string().max(200) }),
        output: z.null(),
        handler: async () => null,
      },
    ]);
    const res = await app.request("/v1/widgets/wid_7/poll");
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("content-type")).toBeNull();
  });

  it("declares cacheability on an authenticated GET (API-18)", async () => {
    const { app } = restApp([
      {
        name: "get_widget",
        audit_action: "crm.get_widget",
        required_scope: "crm:read",
        side_effects: ["read"],
        resource_type: "crm.widget",
        resource_id_path: "widgetId",
        rest: { method: "GET", path: "/v1/widgets/{widgetId}" },
        input: z.strictObject({ widgetId: z.string().max(200) }),
        output: z.object({ id: z.string() }),
        handler: async () => ({ id: "wid_7" }),
      },
    ]);
    const res = await app.request("/v1/widgets/wid_7");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("declares the same cacheability on an authenticated GET that fails, and on each fallback (API-18)", async () => {
    const widget: Parameters<typeof descriptor>[0] = {
      name: "get_widget",
      audit_action: "crm.get_widget",
      required_scope: "crm:read",
      side_effects: ["read"],
      resource_type: "crm.widget",
      resource_id_path: "widgetId",
      rest: { method: "GET", path: "/v1/widgets/{widgetId}" },
      input: z.strictObject({ widgetId: z.string().max(200) }),
      output: z.object({ id: z.string() }),
      handler: async (): Promise<{ id: string }> => {
        throw new Error("boom");
      },
    };
    const failed = await restApp([widget]).app.request("/v1/widgets/wid_7");
    expect(failed.status).toBe(500);
    expect(failed.headers.get("cache-control")).toBe("private, no-store");

    // A denial, an unmatched path and a HEAD: each is an answer to a GET a cache could keep.
    const { app } = restApp([widget], { scopes: [] });
    for (const [path, method, status] of [
      ["/v1/widgets/wid_7", "GET", 403],
      ["/v1/nothing", "GET", 404],
      ["/v1/widgets/wid_7", "HEAD", 403],
    ] as const) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(status);
      expect(res.headers.get("cache-control"), `${method} ${path}`).toBe("private, no-store");
    }
    // A 405 answers a method that is not a GET; nothing caches it and it carries no declaration.
    const refused = await app.request("/v1/widgets/wid_7", { method: "DELETE" });
    expect(refused.status).toBe(405);
    expect(refused.headers.get("cache-control")).toBeNull();
  });

  it("returns an envelope with problem+json on a denial (API-08, ERR-06)", async () => {
    const { app } = restApp([{}], { scopes: [] });
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "N" }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(await res.json()).toMatchObject({ code: "forbidden", correlation_id: "cor_minted" });
  });

  it("returns an envelope for an unmatched route, not a framework 404 (API-08)", async () => {
    const { app } = restApp([{}]);
    const res = await app.request("/v1/nothing-here");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(await res.json()).toMatchObject({ code: "not_found" });
  });

  it("reports every validation issue rather than the first (ERR-04)", async () => {
    const { app } = restApp([
      {
        input: z.strictObject({ name: z.string().min(1).max(200), country: z.string().length(2) }),
      },
    ]);
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "", country: "USA" }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { errors: unknown[] };
    expect(body.errors).toHaveLength(2);
  });

  it("treats an unparseable body as no fields, so the schema reports them all", async () => {
    const { app } = restApp([{}]);
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(res.status).toBe(422);
  });

  it("sets Retry-After on a 429 (API-17)", async () => {
    const registry = new Registry();
    registry.define(
      descriptor({
        side_effects: ["write", "external"],
        rate_limit: { per_principal: "30/minute" },
      }),
    );
    const { ports } = testPorts({
      limiter: { take: async () => ({ allowed: false, retry_after_seconds: 42 }) },
    });
    const app = new Hono();
    mountRest(app, {
      logger: silentLogger,
      registry,
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_minted",
      newRequestId: () => "req_01",
      build: { stamp: "test_build" },
    });
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "N" }),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("42");
  });

  it("sets Retry-After at the spend window's reset on spend_cap_reached (CAP-18, API-17)", async () => {
    const registry = new Registry();
    registry.define(
      descriptor({
        side_effects: ["write", "external"],
        rate_limit: { per_principal: "30/minute" },
        spend_cap: { currency: "USD", per_principal_per_day: 5 },
      }),
    );
    const { ports } = testPorts({
      budget: { hasRoom: async () => false, record: async () => {} },
    });
    const app = new Hono();
    mountRest(app, {
      logger: silentLogger,
      registry,
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_minted",
      newRequestId: () => "req_01",
      build: { stamp: "test_build" },
    });
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "N" }),
    });
    expect(res.status).toBe(429);
    // The fixture clock is 18:54:00.123Z; the UTC day resets 18,360 seconds later.
    expect(res.headers.get("retry-after")).toBe("18360");
    const body = (await res.json()) as { code: string; title: string };
    expect(body.code).toBe("spend_cap_reached");
    expect(body.title).toBe("Spend cap reached");
  });

  it("renders an envelope directly through problemResponse", async () => {
    const app = new Hono();
    app.get("/x", (c) => problemResponse(c, new Error("boom"), "cor_1", typeBaseUri, silentLogger));
    const res = await app.request("/x");
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "internal_error", correlation_id: "cor_1" });
  });
});

describe("mcp: the projection", () => {
  it("derives <app>_<verb_noun> with no dots (MCP-02)", () => {
    expect(toolName("crm", descriptor())).toBe("crm_create_firm");
    expect(toolName("crm", descriptor())).not.toContain(".");
    // The app part takes the tool-name shape: a hyphen becomes an underscore.
    expect(toolName("lab-desk", descriptor())).toBe("lab_desk_create_firm");
    expect(mcpToolName("lab-desk", "read_paper")).toBe("lab_desk_read_paper");
  });

  it("emits all four annotations explicitly (MCP-03)", () => {
    expect(annotationsFor(["read"])).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(annotationsFor(["destructive", "external"])).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(annotationsFor(["write", "idempotent"])).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("filters the catalog by the caller's scopes alone (MCP-07)", () => {
    const registry = new Registry();
    registry.define(descriptor());
    registry.define(
      descriptor({
        name: "delete_firm",
        audit_action: "crm.delete_firm",
        required_scope: "crm:firm.delete",
        side_effects: ["destructive"],
        rate_limit: { per_principal: "5/minute" },
        rest: { method: "POST", path: "/v1/firms/delete" },
      }),
    );
    registry.define(
      descriptor({
        name: "read_firm",
        audit_action: "crm.read_firm",
        required_scope: "crm:read",
        side_effects: ["read"],
        rest: { method: "POST", path: "/v1/firms/read" },
      }),
    );
    // Scopes decide visibility; roles are not consulted.
    const visible = visibleTo(registry, testContext({ roles: [] })).map((c) => c.name).sort();
    expect(visible).toEqual(["create_firm", "read_firm"]);
  });

  it("omits a capability that does not declare the mcp surface (MCP-15)", () => {
    const registry = new Registry();
    registry.define(descriptor({ surfaces: ["rest", "ui"] }));
    expect(visibleTo(registry, testContext())).toEqual([]);
  });

  it("builds the discovery header a bare 401 lacks (MCP-06)", () => {
    expect(
      wwwAuthenticate({
        resourceMetadataUrl: "https://crm.acme.com/.well-known/oauth-protected-resource",
        scope: "crm:read",
      }),
    ).toBe(
      'Bearer resource_metadata="https://crm.acme.com/.well-known/oauth-protected-resource", scope="crm:read"',
    );
  });

  it("asks in the 401 for every scope the app's tools admit, once each, and none of a tool off mcp (MCP-06)", () => {
    const registry = new Registry();
    const tool = (name: string, required_scope: string, surfaces: NonNullable<Capability["surfaces"]>, path: string) =>
      descriptor({ name, audit_action: `crm.${name}`, required_scope, surfaces, rest: { method: "POST", path } });
    registry.define(tool("create_firm", "crm:firm.create", ["mcp", "rest"], "/v1/firms"));
    registry.define(tool("read_firm", "crm:read", ["mcp", "rest"], "/v1/firms/read"));
    registry.define(tool("list_firms", "crm:read", ["mcp", "rest"], "/v1/firms/list"));
    registry.define(tool("delete_firm", "crm:firm.delete", ["rest"], "/v1/firms/delete"));
    expect(mcpScopes(registry)).toBe("crm:firm.create crm:read");
    expect(mcpScopes(new Registry())).toBe("");
  });

  it("escapes a quote and backslash in the discovery header (RFC 9110)", () => {
    // Config-sourced hardening: an unescaped quote would end the quoted-string.
    expect(wwwAuthenticate({ resourceMetadataUrl: 'https://x/"?a\\b' })).toBe(
      'Bearer resource_metadata="https://x/\\"?a\\\\b"',
    );
    expect(() => wwwAuthenticate({ resourceMetadataUrl: "https://x/\r\nx" })).toThrow();
  });

  it("generates protected resource metadata naming the kernel (MCP-17)", () => {
    expect(
      protectedResourceMetadata({
        resource: "https://crm.acme.com",
        kernelIssuer: "https://os.acme.com",
        scopesSupported: ["crm:write", "crm:read"],
      }),
    ).toEqual({
      resource: "https://crm.acme.com",
      authorization_servers: ["https://os.acme.com"],
      scopes_supported: ["crm:read", "crm:write"],
      bearer_methods_supported: ["header"],
    });
  });
});

describe("cli", () => {
  it("parses --flag pairs and bare flags", () => {
    expect(parseArgs(["--name", "Northwind", "--dry-run", "--country", "US"])).toEqual({
      name: "Northwind",
      "dry-run": true,
      country: "US",
    });
  });

  it("runs a capability and exits 0", async () => {
    const registry = new Registry();
    registry.define(descriptor());
    const { ports } = testPorts();
    const out: string[] = [];
    const result = await runCli(["create_firm", "--name", "Northwind"], {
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
    expect(result.exitCode).toBe(0);
    expect(out.join("")).toContain("Northwind");
  });

  it("exits 1 on a caller error and 70 on a server error", async () => {
    const registry = new Registry();
    registry.define(descriptor());
    const { ports } = testPorts();
    const deps = {
      registry,
      invoke: createInvoker(ports),
      typeBaseUri,
      newCorrelationId: () => "cor_1",
      newRequestId: () => "req_1",
      write: () => {},
      writeError: () => {},
    };
    const denied = await runCli(["create_firm", "--name", "N"], {
      logger: silentLogger,
      ...deps,
      authenticate: async () => testContext({ scopes: [] }),
    });
    expect(denied.exitCode).toBe(1);

    const broken = await runCli(["create_firm", "--name", "N"], {
      logger: silentLogger,
      ...deps,
      authenticate: async () => {
        throw new Error("kernel unreachable");
      },
    });
    expect(broken.exitCode).toBe(70);
  });

  it("exits 2 for an unknown subcommand", async () => {
    const registry = new Registry();
    const { ports } = testPorts();
    const result = await runCli(["no_such_thing"], {
      logger: silentLogger,
      registry,
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_1",
      newRequestId: () => "req_1",
      write: () => {},
      writeError: () => {},
    });
    expect(result.exitCode).toBe(2);
  });
});

/**
 * `API-13`: the HTTP surface reads `Idempotency-Key` onto the invocation;
 * without it, deduplication (step 4a) is unreachable over HTTP.
 */
describe("rest: the Idempotency-Key header (API-13)", () => {
  const send = (app: Hono, headers: Record<string, string> = {}) =>
    app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ name: "Northwind" }),
    });

  it("claims nothing when the caller sent no header", async () => {
    // Absent means no deduplication (`API-13`); the adapter must not invent a key.
    const { app, rec } = restApp([{}]);
    expect((await send(app)).status).toBe(201);
    expect(rec.keys).toEqual([]);
  });

  it("carries the caller's own key, not a constant", async () => {
    // Two keys must claim two, not a hard-coded string.
    const { app, rec } = restApp([{}]);
    await send(app, { "idempotency-key": "idem_one" });
    await send(app, { "idempotency-key": "idem_two" });
    expect(rec.keys.filter((k) => k.op === "claim").map((k) => k.key)).toEqual([
      "idem_one",
      "idem_two",
    ]);
  });

  it("replays the stored response for a repeat of one key", async () => {
    const { app, rec } = restApp([{}]);
    const first = await send(app, { "idempotency-key": "idem_same" });
    const second = await send(app, { "idempotency-key": "idem_same" });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual(await first.json());
    expect(rec.logs.map((l) => l.event)).toContain("idempotent_replay");
  });

  it("refuses an over-long, non-printable or empty key with 400 bad_request", async () => {
    const { app, rec } = restApp([{}]);
    for (const key of ["k".repeat(256), "tab\tkey", "caf\u00e9", ""]) {
      const res = await send(app, { "idempotency-key": key });
      expect(res.status, JSON.stringify(key)).toBe(400);
      expect(await res.json()).toMatchObject({ code: "bad_request" });
    }
    expect(rec.keys).toEqual([]);
    expect((await send(app, { "idempotency-key": "k".repeat(255) })).status).toBe(201);
  });

  it("refuses a key reused for a different request with 409", async () => {
    const { app } = restApp([{}]);
    await send(app, { "idempotency-key": "idem_reused" });
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "idem_reused" },
      body: JSON.stringify({ name: "A Different Firm" }),
    });
    expect(res.status).toBe(409);
    expect(res.headers.get("retry-after")).toBeNull();
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ code: "conflict" });
    expect(body).not.toHaveProperty("extensions");
    expect(body).not.toHaveProperty("retry_after_seconds");
  });

  it("answers a second call on a key in flight with its reason and wait, then replays once the first ends (ERR-01, ERR-13)", async () => {
    // Catches an in-flight key a client cannot tell from a business conflict, or that gives no wait.
    let markStarted = () => {};
    let finish = () => {};
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const { app } = restApp([
      {
        handler: async () => {
          markStarted();
          await finished;
          return { firm: { id: "frm_1", name: "Northwind" } };
        },
      },
    ]);
    const key = { "idempotency-key": "idem_running" };
    const first = send(app, key);
    await started;
    const refused = await send(app, key);
    finish();
    expect((await first).status).toBe(201);

    expect(refused.status).toBe(409);
    const body = (await refused.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      code: "conflict",
      detail: "idempotency_in_flight: A request with this idempotency key is still running.",
      extensions: { reason: "idempotency_in_flight" },
    });
    const wait = body["retry_after_seconds"];
    expect(Number.isInteger(wait)).toBe(true);
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(refused.headers.get("retry-after")).toBe(String(wait));
    expect((await send(app, key)).status).toBe(201);
  });
});

/**
 * `Retry-After` on step 3's two `503`s and on `429`; the number's rationale is
 * on `SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS` in `src/surfaces/rest.ts`.
 */
describe("rest: Retry-After on a 503 (AUTHZ-08's carve-out)", () => {
  // Annotated so `resource_type` keeps its qualified literal type (`CAP-27`).
  const destructive: Parameters<typeof descriptor>[0] = {
    name: "delete_firm",
    audit_action: "crm.delete_firm",
    resource_type: "crm.firm" as const,
    side_effects: ["destructive"] as const,
    rate_limit: { per_principal: "5/minute" },
    reversal: { none: true, reason: "no capability in this fixture undoes it" },
    resource_id_path: "firmId",
    rest: { method: "DELETE" as const, path: "/v1/firms/{firmId}", success: 200 },
    input: z.strictObject({ firmId: z.string().max(200) }),
    output: z.object({ deleted: z.boolean() }),
    handler: async () => ({ deleted: true }),
  };

  it("carries one on the claims-degraded refusal", async () => {
    const { app } = restApp([destructive], { claims: "degraded" });
    const res = await app.request("/v1/firms/frm_1", { method: "DELETE" });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "service_unavailable" });
    expect(res.headers.get("retry-after")).toBe("5");
  });

  it("still carries the limiter's own number on a 429, not the 503's", async () => {
    // `API-17` wants the limiter's number, which differs from the 503's. The
    // fixture's limiter allows everything, so this 429 is the batch bound (default 60).
    const { app } = restApp([
      {
        name: "archive_firms",
        audit_action: "crm.archive_firms",
        resource_type: "crm.firm",
        max_batch: 1,
        batch_path: "ids",
        rest: { method: "POST", path: "/v1/firms/archive", success: 200 },
        input: z.strictObject({ ids: z.array(z.string().max(200)) }),
        output: z.object({ archived: z.number() }),
        handler: async (input: unknown) => ({ archived: (input as { ids: string[] }).ids.length }),
      },
    ]);
    const res = await app.request("/v1/firms/archive", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: ["a", "b"] }),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
  });

  it("sends none on a status that is neither", async () => {
    const { app } = restApp([{}], { scopes: [] });
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "N" }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("retry-after")).toBeNull();
  });
});

/**
 * The response set a REST projection publishes (`CAP-21`, `API-13`). Only one
 * platform code depends on the descriptor: `idempotency: "key"` adds `409 conflict`.
 */
describe("publishedFailureStates: the 409 no descriptor declares (API-13)", () => {
  const states = (o: Parameters<typeof descriptor>[0] = {}) =>
    publishedFailureStates(new Registry().define(descriptor(o)));

  it("adds the conflict a key-deduplicated capability can produce", () => {
    const codes = states().map((f) => f.code);
    expect(codes).toContain("conflict");
    expect(states().find((f) => f.code === "conflict")?.status).toBe(409);
  });

  it("adds nothing for a capability that declares no key", () => {
    const unkeyed = descriptor();
    delete (unkeyed as { idempotency?: unknown }).idempotency;
    expect(publishedFailureStates(new Registry().define(unkeyed))).toEqual([]);
  });

  it("leaves an author's own conflict entry alone", () => {
    // `define()` refuses two entries under one code; an app may word its own 409.
    const declared = states({
      failure_states: [{ code: "conflict", status: 409, when: "the firm name is taken" }],
    });
    expect(declared.filter((f) => f.code === "conflict")).toHaveLength(1);
    expect(declared[0]?.when).toBe("the firm name is taken");
  });

  it("keeps every declared entry beside it", () => {
    const declared = states({
      failure_states: [{ code: "crm.merge_blocked", status: 422, when: "the firms are merged" }],
    });
    expect(declared.map((f) => f.code).sort()).toEqual(["conflict", "crm.merge_blocked"]);
  });

  it("does not mutate the descriptor's own list", () => {
    const cap = new Registry().define(descriptor());
    publishedFailureStates(cap);
    expect(cap.failure_states).toEqual([]);
  });
});

/**
 * `CAP-15`'s surface filter, `Registry.offeredOn`, as each adapter reads it,
 * and `AUD-06` 6b's label. Omitting a surface is deliberate (e.g. keeping a
 * bulk PII export off `mcp`), so each case drives the real adapter rather than
 * reading the field. The pipeline's own gate is in `pipeline.test.ts`.
 */
describe("CAP-15: each adapter reads the surface list", () => {
  it("the registry answers what a surface offers, and finds a capability only there", () => {
    const registry = new Registry();
    registry.define(descriptor({ surfaces: ["rest", "ui"] }));
    expect(registry.offeredOn("rest").map((c) => c.name)).toEqual(["create_firm"]);
    expect(registry.offeredOn("mcp")).toEqual([]);
    expect(registry.find("ui", "create_firm")?.name).toBe("create_firm");
    expect(registry.find("job", "create_firm")).toBeUndefined();
    expect(registry.find("rest", "missing")).toBeUndefined();
  });

  it("rest: mounts no route for a capability that does not declare rest", async () => {
    const { app } = restApp([{ surfaces: ["mcp", "ui", "cli", "job"] }]);
    // The route exists, so a 404 here is the filter alone.
    const res = await app.request("/v1/firms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Northwind" }),
    });
    expect(res.status).toBe(404);
  });

  it("cli: exposes no subcommand for a capability that does not declare cli", async () => {
    const registry = new Registry();
    registry.define(descriptor({ surfaces: ["rest", "mcp", "ui", "job"] }));
    const { ports } = testPorts();
    const out: string[] = [];
    const errs: string[] = [];
    const deps = {
      registry,
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_1",
      newRequestId: () => "req_1",
      write: (l: string) => out.push(l),
      writeError: (l: string) => errs.push(l),
      logger: silentLogger,
    };

    const result = await runCli(["create_firm", "--name", "Northwind"], deps);
    expect(result.exitCode).toBe(2);
    expect(errs.join("")).toContain("create_firm");

    // Also absent from the listing: help must not advertise a subcommand that exits 2.
    const listed = await runCli(["--help"], deps);
    expect(listed.exitCode).toBe(0);
    expect(out.join("\n")).not.toContain("create_firm");
  });

  it("job: refuses a capability that does not declare job", async () => {
    const registry = new Registry();
    registry.define(descriptor({ surfaces: ["rest", "mcp", "ui", "cli"] }));
    const { ports, rec } = testPorts();

    await expect(
      runJob(
        { capability: "create_firm", input: { name: "N" }, ctx: testContext(), correlation_id: "cor_1" },
        {
          logger: silentLogger,
          registry,
          invoke: createInvoker(ports),
          newCorrelationId: () => "cor_1",
          newRequestId: () => "req_1",
        },
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    // Refused before the pipeline: nothing ran, nothing audited.
    expect(rec.rows).toEqual([]);
  });

  it("job: runs one that does, and labels the audit row job (AUD-06 6b)", async () => {
    const registry = new Registry();
    registry.define(descriptor());
    const { ports, rec } = testPorts();

    const out = await runJob(
      { capability: "create_firm", input: { name: "Northwind" }, ctx: testContext(), correlation_id: "cor_1" },
      {
        logger: silentLogger,
        registry,
        invoke: createInvoker(ports),
        newCorrelationId: () => "cor_1",
        newRequestId: () => "req_1",
      },
    );

    expect(out).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    expect(rec.rows[0]?.surface).toBe("job");
  });

  it("cli: labels the audit row cli (AUD-06 6b)", async () => {
    const registry = new Registry();
    registry.define(descriptor());
    const { ports, rec } = testPorts();

    const result = await runCli(["create_firm", "--name", "Northwind"], {
      logger: silentLogger,
      registry,
      invoke: createInvoker(ports),
      authenticate: async () => testContext(),
      typeBaseUri,
      newCorrelationId: () => "cor_1",
      newRequestId: () => "req_1",
      write: () => {},
      writeError: () => {},
    });

    expect(result.exitCode).toBe(0);
    expect(rec.rows[0]?.surface).toBe("cli");
  });
});

/**
 * `API-13` at the job surface: `runJob` passes a caller-supplied
 * `idempotency_key` through, and sends none when it has none.
 */
describe("job: the idempotency key (API-13)", () => {
  function jobHarness() {
    const registry = new Registry();
    registry.define(descriptor());
    const { ports, rec } = testPorts();
    const deps = {
      registry,
      invoke: createInvoker(ports),
      newCorrelationId: () => "cor_1",
      newRequestId: () => "req_1",
      logger: silentLogger,
    };
    return { rec, deps };
  }

  it("claims nothing when the job passed no key", async () => {
    // Absent means no deduplication (`API-13`); the adapter must not invent a key.
    const { rec, deps } = jobHarness();
    await runJob(
      { capability: "create_firm", input: { name: "Northwind" }, ctx: testContext(), correlation_id: "cor_1" },
      deps,
    );
    expect(rec.keys).toEqual([]);
  });

  it("carries the job's own key, not a constant", async () => {
    // Two keys must claim two, not a hard-coded string.
    const { rec, deps } = jobHarness();
    const run = (idempotency_key: string) =>
      runJob(
        {
          capability: "create_firm",
          input: { name: "Northwind" },
          ctx: testContext(),
          correlation_id: "cor_1",
          idempotency_key,
        },
        deps,
      );
    await run("idem_one");
    await run("idem_two");
    expect(rec.keys.filter((k) => k.op === "claim").map((k) => k.key)).toEqual([
      "idem_one",
      "idem_two",
    ]);
  });
});
