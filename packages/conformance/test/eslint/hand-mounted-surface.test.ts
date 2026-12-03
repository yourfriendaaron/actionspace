/**
 * `no-hand-mounted-surface` (`CAP-13`, `MCP-03`, `MCP-08`, `API-13`, `API-18`,
 * `SEC-01a`, and of the transport `MCP-06`, `MCP-16b`, `MCP-20`): the planted
 * registrations and transports it refuses, the evasions it catches, the
 * library's own code it passes, and journey J1 over a scratch app.
 */

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tsParser from "@typescript-eslint/parser";
import { Linter } from "eslint";
import type { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import plugin, { nonCapabilityPaths } from "../../src/eslint/index.js";
import rule from "../../src/eslint/rules/no-hand-mounted-surface.js";
import { cite } from "../../src/cite.js";
import { CORE_NON_CAPABILITY_PATHS, nonCapabilityRows } from "../../src/non-capability-paths.js";
import { capabilityFile, surfaceFile, tester } from "./tester.js";

const REPO = fileURLToPath(new URL("../../../..", import.meta.url));
const NAME = "actionspace/no-hand-mounted-surface";
const allow = [{ path: "/mcp", reason: "Transport for the generated agent surface; kernel JWT." }];
type Given = Parameters<typeof rule.create>[0]["options"][0];
/** One option set over the defaults, as a lint config's entry resolves. */
const given = (options: Partial<Given>): [Given] => [{ surfaces: ["**/src/surfaces/**"], app: ["**/apps/*/src/**"], mounts: [], allow: [], kernel: ["**/apps/kernel/**"], ...options }];

/** A router and an MCP server as a surface file shows them: constructed from the framework and the SDK. */
const APP = 'import { Hono } from "hono"; const app = new Hono();\n';
const SERVER = 'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"; const server = new McpServer(info);\n';
const CAP13 = cite("CAP-13");
const routes = (...paths: string[]): { messageId: "route"; data: { path: string; rule: string } }[] => paths.map((path) => ({ messageId: "route", data: { path, rule: CAP13 } }));
const elsewhere = "/repo/apps/crm/src/mcp-extra.ts";
const STREAMABLE = "@modelcontextprotocol/sdk/server/streamableHttp.js";
const TRANSPORT_RULES = ["MCP-06", "MCP-16b", "MCP-20"].map((id) => cite(id)).join(", ");
const transport = { messageId: "transport" } as const;
const altered = { messageId: "altered" } as const;
const challenge = { messageId: "challenge" } as const;
/** What shows a file to be an MCP one without building anything. */
const MCP_FILE = "import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';\n";
/** The library's handler, held as a surface holds it. */
const MCP = `${APP}const mcp = mcpHttpHandler(deps);\n`;
const sdk = { messageId: "sdk" } as const;
/** Planted in a surface and one directory over, with what each place reports. */
const planted = (code: string, inSurface: readonly { messageId: "transport" | "sdk" }[], out: readonly { messageId: "transport" | "sdk" }[] = inSurface) => [
  { code, filename: surfaceFile, errors: [...inSurface] },
  { code, filename: elsewhere, errors: [...out] },
];

tester.run("no-hand-mounted-surface", rule, {
  valid: [
    // The mounts.
    { code: `${APP}${SERVER}mountRest(app, deps); mountMcp(server, deps);`, filename: surfaceFile },
    { code: "await runJob({ capability: 'sync_firms', correlation_id }, deps); await runCli(argv, deps);", filename: surfaceFile },
    // The contract's own table, in every app.
    { code: `${APP}app.get('/health', (c) => c.text('ok'));`, filename: surfaceFile },
    { code: `${APP}app.get('/ready', ready); app.get(\`/.well-known/oauth-protected-resource\`, metadata);`, filename: surfaceFile },
    // A row of the app's table, on whatever verb and through \`on\`.
    { code: `${APP}app.all('/mcp', transport); app.on(['GET', 'POST'], ['/mcp'], transport);`, filename: surfaceFile, options: given({ allow }) },
    // Middleware passes the request on.
    { code: `${APP}app.use(secureHeaders()); app.use('*', async (c, next) => { await next(); });`, filename: surfaceFile },
    // The same names on what is no router.
    { code: "const cap = registry.get(name); routes.delete(key); const all = registry.all(); await Promise.all(pending);", filename: surfaceFile },
    { code: "const id = params.get('id'); c.get('requestId');", filename: surfaceFile },
    { code: "cookies.delete('session', { path: '/' }); settings.get('port', 3000); settings.get('region', fallback);", filename: surfaceFile },
    { code: "process.on('SIGTERM', stop); child.on('exit', (code) => done(code));", filename: surfaceFile },
    // Ordinary calls a surface makes, each with default options: none is a registration.
    ...[
      "await sessions.put(sessionId, session);",
      "await cache.put(c.req.raw, res.clone());",
      "await c.env.KV.get(key, loader);",
      "await store.delete(sessionId, options);",
      "await kernel.post(tokenUrl, form);",
      "_.get(config, path);",
      "axios.get('/v1/firms', config);",
      "http.post('/token', body);",
      "cap.tool(name, x);",
      "const value = Reflect.get(target, key);",
      // A context typed from the framework is no router.
      "import type { Context } from 'hono'; export async function load(c: Context) { return await c.env.KV.get(key, loader); }",
      // A function for the last argument, and no rooted literal path before it.
      "function loader() { return 1; } await cache.get(key, loader); emitter.on('change', 'firms', loader);",
    ].map((code) => ({ code, filename: surfaceFile })),
    // Outside an app's source, and in its tests, the rule reads nothing.
    { code: `${SERVER}server.registerTool('x', {}, handler);`, filename: "/repo/apps/crm/test/mcp.test.ts" },
    { code: `${SERVER}server.registerTool('x', {}, handler);`, filename: "/repo/apps/crm/src/tools.test.ts" },
    { code: `${APP}app.get('/v1/firms', (c) => c.json(firms));`, filename: "/repo/packages/shared/src/routes.ts" },
    // A colocated surface test plants nothing: not a route, not a registration.
    { code: `${APP}app.get('/v1/firms', (c) => c.json(firms)); server.registerTool('x', {}, handler);`, filename: "/repo/apps/crm/src/surfaces/rest.test.ts" },
    // A relative module that shares a framework's name is the app's own: it places no router.
    { code: 'import { Hono } from "./hono"; const app = new Hono(); app.get(...routes);', filename: surfaceFile },
    // One directory over, a type import of the SDK registers nothing, and a route is the named gap.
    { code: "import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'; import { z } from 'zod';", filename: elsewhere },
    { code: "app.get('/v1/firms', handler);", filename: capabilityFile },
    // The library's transport, mounted on the app's agent path.
    { code: `${APP}const mcp = mcpHttpHandler(deps); app.all('/mcp', (c) => mcp(c.req.raw));`, filename: surfaceFile, options: given({ allow }) },
    // `connect` on what is no MCP server, a transport named only as a type, and an MCP client.
    ...[
      "const held = await pool.connect(); await redis.connect(url); socket.connect(port, host); db.connect((err, held) => done(err, held));",
      `import type { StreamableHTTPServerTransport } from '${STREAMABLE}'; export type Held = StreamableHTTPServerTransport;`,
      "import { Client } from '@modelcontextprotocol/sdk/client/index.js'; const client = new Client(info); await client.connect(upstream);",
      "class Transport {} const mine = new Transport(); const handle = (request) => respond(request);",
      // `handleRequest` on what is no MCP transport, in a file that shows no MCP.
      "class Queue { handleRequest(job) { return job.run(); } run(job) { return this.handleRequest(job); } }",
      "export const graphql = (request) => yoga.handleRequest(request, {}); const { handleRequest } = worker; await bus.handlePostMessage(event);",
      // `connect` taken off, and a field of, what is no MCP server.
      "const connect = pool.connect; const { connect: open } = redis; await this.db.connect(url); await box.client.connect(upstream);",
      // The class under another name from the app's own module: the module that renames it is refused.
      "import { T } from './sdk.js'; const held = new T();",
    ].flatMap((code) => [{ code, filename: surfaceFile }, { code, filename: elsewhere }]),
    // The handler passed through: called as the whole answer, awaited or not, in a block or not, or handed over itself.
    ...[
      "app.all('/mcp', (c) => mcp(c.req.raw));",
      "app.all('/mcp', async (c) => await mcp(c.req.raw));",
      "app.on(['POST', 'DELETE'], '/mcp', function (c) { return mcp(c.req.raw); });",
      "app.all('/mcp', mcp);",
      "function agent(c) { return mcp(c.req.raw); } app.all('/mcp', agent); export { mcp };",
      // Middleware that passes on, and another path, are not the agent path's handler.
      "app.use(async (c, next) => { await next(); }); app.get('/health', (c) => c.text('ok')); app.all('/mcp', (c) => mcp(c.req.raw));",
    ].map((code) => ({ code: `${MCP}${code}`, filename: surfaceFile, options: given({ allow }) })),
    { code: `${APP}export const agent = (deps) => mcpHttpHandler(deps);`, filename: surfaceFile },
    // The kernel's token endpoint sends the header, and so may its surfaces.
    { code: "export const refuse = (c) => c.json(body, 401, { 'WWW-Authenticate': 'Basic realm=\"token\"' });", filename: "/repo/apps/kernel/src/surfaces/token.ts" },
    { code: "sendJson(response, 401, body, { 'www-authenticate': 'Basic realm=\"stand-in\"' });", filename: "/repo/packages/dev-stack/src/surfaces/stand-in-identity-provider.ts" },
    // Out of a surface the header's name is anyone's: a connector reads a vendor's.
    { code: "const asked = res.headers.get('www-authenticate');", filename: "/repo/apps/crm/src/connectors/vendor.ts" },
    // A test holds a transport of its own, in a surface's directory and out of it.
    ...["/repo/apps/crm/src/surfaces/mcp.test.ts", "/repo/apps/crm/src/mcp.spec.ts"].map((filename) => ({
      code: `import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'; const [near, far] = InMemoryTransport.createLinkedPair(); await far.handleRequest(request);`,
      filename,
    })),
    // The library's adapters are the mounts.
    {
      code: "app.on(binding.method, path, async (c) => c.body(null)); low.setRequestHandler(ListToolsRequestSchema, list); app.notFound(fallback); c.req.header('idempotency-key');",
      filename: "/repo/packages/capability/src/surfaces/rest.ts",
      options: given({ mounts: [{ files: "packages/capability/src/surfaces/**", reason: "The library's own adapters." }] }),
    },
    // An app's UI adapter walks the registry as `mountRest` does (`CAP-13a`).
    {
      code: `${APP}for (const cap of registry.all()) if (cap.surfaces.includes('ui')) app.on(cap.rest.method, toHonoPath(cap.rest.path), (c) => serve(c, cap));`,
      filename: "/repo/apps/crm/src/surfaces/ui.ts",
      options: given({ mounts: [{ files: "apps/crm/src/surfaces/ui.ts", reason: "The UI adapter: it mounts each ui capability at its rest binding." }] }),
    },
  ],
  invalid: [
    { code: `${APP}app.get('/v1/firms', (c) => c.json(firms));`, filename: surfaceFile, errors: routes("/v1/firms") },
    // The same call on a receiver the file cannot place: a rooted literal path and a function.
    { code: "export function extras(app) { app.get('/v1/firms', (c) => c.json(firms)); }", filename: surfaceFile, errors: routes("/v1/firms") },
    { code: "function list(c) { return c.json(firms); } export function extras(app: App) { app.get('/v1/firms', list); app[verb]('/v1/firms', list); }", filename: surfaceFile, errors: routes("/v1/firms", "/v1/firms") },
    { code: "app.notFound((c) => c.text('none', 404)); app.use('/v1/firms', (c) => c.json(firms)); server.tool('crm_list_firms', schema, async () => out);", filename: surfaceFile, errors: [{ messageId: "registration" }, { messageId: "registration" }, { messageId: "registration" }] },
    {
      code: "server.registerTool('crm_list_firms', { description: 'List firms.' }, handler);",
      filename: surfaceFile,
      errors: [{ messageId: "registration", data: { what: "an MCP tool", instead: "mountMcp", call: "server.registerTool", rule: `${CAP13}, ${cite("MCP-03")}, ${cite("MCP-08")}` } }],
    },
    { code: `${SERVER}server.tool('crm_list_firms', schema, handler);`, filename: surfaceFile, errors: [{ messageId: "registration" }] },
    {
      code: "server.server.setRequestHandler(CallToolRequestSchema, async (request) => run(request));",
      filename: surfaceFile,
      errors: [{ messageId: "registration", data: { what: "an MCP request handler", instead: "mountMcp", call: "server.server.setRequestHandler", rule: `${CAP13}, ${cite("MCP-08")}` } }],
    },
    // Every way the file places a router: a type, a mount call, a chain, an assignment, a default import.
    { code: "import type { Hono } from 'hono'; export function extras(app: Hono) { app.post('/v1/firms', create); app.delete('/v1/firms/:id', remove); app.all('/v1/*', any); }", filename: surfaceFile, errors: routes("/v1/firms", "/v1/firms/:id", "/v1/*") },
    { code: "export function mount(app, deps) { mountRest(app, deps); app.on('GET', '/v1/firms', list); app.route('/admin', admin); }", filename: surfaceFile, errors: routes("/v1/firms", "/admin") },
    { code: `${APP}const api = app.basePath('/api'); const same = api; same.get('/firms', list);`, filename: surfaceFile, errors: routes("/firms") },
    { code: "import { Hono } from 'hono'; new Hono().get('/v1/firms', list); const built = new Hono().basePath('/api').post('/firms', create);", filename: surfaceFile, errors: routes("/v1/firms", "/firms") },
    { code: "import express from 'express'; const app = express(); const router = express.Router(); app.get('/v1/firms', list); router.post('/firms', create);", filename: surfaceFile, errors: routes("/v1/firms", "/firms") },
    {
      // A subpath of a framework places the router it exports, as the root module does.
      code: "import { Router } from 'express/lib/router'; const router = Router(); router.get(...args);",
      filename: surfaceFile,
      errors: [{ messageId: "undecided" }],
    },
    { code: `${APP}app.notFound((c) => c.text('none', 404)); app.onError(handle);`, filename: surfaceFile, errors: [{ messageId: "registration" }, { messageId: "registration" }] },
    // A path the app's table does not name, beside one it does.
    { code: `${APP}app.on('POST', ['/mcp', '/mcp/admin'], transport);`, filename: surfaceFile, options: given({ allow }), errors: routes("/mcp/admin") },
    // A path with no leading slash, and a handler with no path.
    { code: `${APP}app.get('firms', (c) => c.json(firms));`, filename: surfaceFile, errors: routes("/firms") },
    { code: `${APP}app.get((c) => c.json(firms));`, filename: surfaceFile, errors: routes("*") },
    // A `use` that answers: no `next`, or a `next` it never calls.
    { code: `${APP}app.use('/v1/firms', (c) => c.json(firms));`, filename: surfaceFile, errors: [{ messageId: "registration" }] },
    { code: `${APP}app.use('/v1/firms', async (c, next) => c.json(firms)); app.use('*', async (c, _next) => c.json(firms));`, filename: surfaceFile, errors: [{ messageId: "registration" }, { messageId: "registration" }] },
    // Evasions. A computed member: quoted, a constant, or unreadable.
    { code: `${APP}app['get']('/v1/firms', handler);`, filename: surfaceFile, errors: routes("/v1/firms") },
    { code: `${APP}app[method]('/v1/firms', handler);`, filename: surfaceFile, errors: [{ messageId: "undecided" }] },
    { code: "server['registerTool']('x', {}, handler);", filename: surfaceFile, errors: [{ messageId: "registration" }] },
    { code: "const k = 'registerTool'; server[k]('x', {}, handler);", filename: surfaceFile, errors: [{ messageId: "registration" }] },
    // An alias: the member read without a call, bound, or destructured.
    { code: "const register = server.registerTool.bind(server); register('x', {}, handler);", filename: surfaceFile, errors: [{ messageId: "registration" }] },
    { code: "const { registerTool, setRequestHandler: handle } = server;", filename: surfaceFile, errors: [{ messageId: "registration" }, { messageId: "registration" }] },
    { code: `${APP}const get = app.get.bind(app); app.post.call(app, '/v1/firms', create);`, filename: surfaceFile, errors: [{ messageId: "undecided" }, { messageId: "undecided" }] },
    // The SDK's other registration members.
    { code: "server.addTool({ name: 'crm_list_firms', execute });", filename: surfaceFile, errors: [{ messageId: "registration" }] },
    { code: "server.server.fallbackRequestHandler = async (request) => run(request);", filename: surfaceFile, errors: [{ messageId: "registration" }] },
    // A path the lint cannot read is refused, never passed: a table walked by hand is the library's own shape.
    { code: `${APP}for (const [path, handler] of table) app.get(path, handler);`, filename: surfaceFile, errors: [{ messageId: "undecided", data: { what: "an HTTP route", instead: "mountRest", call: "app.get", rule: CAP13 } }] },
    { code: `${APP}app.on(route.method, route.path, route.handler); app.get(\`/v1/\${name}\`, handler);`, filename: surfaceFile, errors: [{ messageId: "undecided" }, { messageId: "undecided" }] },
    { code: `${APP}app.get(...args); app.get(...['/v1/firms', list]);`, filename: surfaceFile, errors: [{ messageId: "undecided" }, { messageId: "undecided" }] },
    // A route table or a request handler handed to the server, and a file router's exports.
    { code: "Bun.serve({ routes: { '/v1/firms': () => Response.json(firms) } });", filename: surfaceFile, errors: [{ messageId: "registration" }] },
    { code: "serve({ fetch(request) { return route(request); }, port });", filename: surfaceFile, errors: [{ messageId: "registration" }] },
    { code: "export async function GET(request) { return Response.json(firms); }\nexport const POST = create;\nexport { remove as DELETE };", filename: "/repo/apps/crm/src/surfaces/firms/route.ts", errors: [{ messageId: "registration" }, { messageId: "registration" }, { messageId: "registration" }] },
    // A duplicate dropped in a surface: the header is the mounts' to read (`API-13`).
    {
      code: `${APP}app.use(async (c, next) => { const key = c.req.header('idempotency-key'); if (key && seen.has(key)) return c.json(seen.get(key)); await next(); });`,
      filename: surfaceFile,
      errors: [{ messageId: "dedup", data: { rule: cite("API-13") } }],
    },
    { code: "const key = request.headers.get(`Idempotency-Key`);", filename: surfaceFile, errors: [{ messageId: "dedup" }] },
    // One directory over: the SDK's server, and a tool registered on it.
    {
      code: "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';\nconst server = new McpServer(info);\nserver.registerTool('crm_export', {}, handler);",
      filename: elsewhere,
      errors: [{ messageId: "sdk", data: { source: "@modelcontextprotocol/sdk/server/mcp.js", rule: `${CAP13}, ${cite("MCP-03")}, ${cite("MCP-08")}` } }, { messageId: "registration" }],
    },
    { code: "const { Server } = require('@modelcontextprotocol/sdk/server/index.js'); low.setRequestHandler(schema, run); kit.addTool(tool);", filename: capabilityFile, errors: [{ messageId: "sdk" }, { messageId: "registration" }, { messageId: "registration" }] },
    // A transport built by hand: the class imported and constructed, under its own name, an alias or a namespace.
    ...planted(`import { StreamableHTTPServerTransport } from '${STREAMABLE}'; const held = new StreamableHTTPServerTransport({ sessionIdGenerator });`, [transport, transport], [sdk, transport]),
    ...planted("import { WebStandardStreamableHTTPServerTransport as T } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'; const held = new T();", [transport, transport], [sdk, transport]),
    ...planted("import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'; const held = new SSEServerTransport('/messages', res);", [transport, transport], [sdk, transport]),
    ...planted(`import * as http from '${STREAMABLE}'; const held = new http.StreamableHTTPServerTransport();`, [transport], [sdk, transport]),
    ...planted("import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'; const pair = InMemoryTransport.createLinkedPair();", [transport]),
    // Evasions: the class through the app's own module, re-exported, read off a dynamic import, or aliased.
    ...planted("import { StreamableHTTPServerTransport } from './sdk.js'; const held = new StreamableHTTPServerTransport();", [transport]),
    ...planted(`export { StreamableHTTPServerTransport as T } from '${STREAMABLE}';`, [transport], [sdk]),
    ...planted(`export * from '${STREAMABLE}';`, [transport], [sdk]),
    ...planted(`const { StreamableHTTPServerTransport: T } = await import('${STREAMABLE}'); const held = new T();`, [transport], [transport, sdk]),
    ...planted("const T = sdk.StreamableHTTPServerTransport; const U = sdk['SSEServerTransport'];", [transport, transport]),
    // A transport driven by hand, whatever made it.
    {
      code: `${MCP_FILE}export const agent = (c) => held.handleRequest(c.req.raw);`,
      filename: surfaceFile,
      errors: [{ messageId: "transport", data: { what: "an MCP transport's request handling", instead: "mcpHttpHandler", call: "held.handleRequest", rule: TRANSPORT_RULES } }],
    },
    ...planted(`${MCP_FILE}export const agent = (c) => held.handleRequest(c.req.raw);`, [transport]),
    ...planted(`${MCP_FILE}await held['handleRequest'](request); const { handleRequest } = held; const drive = held.handleRequest.bind(held);`, [transport, transport, transport]),
    ...planted(`${MCP_FILE}await sse.handlePostMessage(req, res);`, [transport]),
    // What shows the file an MCP one: a mount, a transport class under its own name, a third-party module.
    ...planted("export async function wire(server, deps) { mountMcp(server, deps); return held.handleRequest(request); }", [transport]),
    ...planted("const held = new StreamableHTTPServerTransport(); await held.handleRequest(request);", [transport, transport]),
    // Third-party MCP server modules, and the SDK's bearer middleware.
    ...planted("import { createMcpHandler } from 'mcp-handler'; export const POST = createMcpHandler(setup);", [transport, { messageId: "registration" } as never], [transport]),
    ...planted("import { McpAgent } from 'agents/mcp'; import { StreamableHTTPTransport } from '@hono/mcp'; const held = new StreamableHTTPTransport(); await held.handleRequest(c);", [transport, transport, transport]),
    ...planted("import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'; const guard = requireBearerAuth({ verifier });", [transport], [sdk]),
    ...planted("const guard = auth.requireBearerAuth({ verifier });", [transport]),
    // A server the file holds on a field, and `connect` taken off a server to call later.
    ...planted(`${SERVER.replace("const server = new McpServer(info);", "")}class Agent { server = new McpServer(info); async open(held) { await this.server.connect(held); } }`, [transport], [sdk, transport]),
    ...planted(`${SERVER}const box = { server }; await box.server.connect(held); class Agent { constructor() { this.mcp = server; } open(held) { return this.mcp.connect(held); } }`, [transport, transport], [sdk, transport, transport]),
    ...planted("import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'; class Agent { constructor(private readonly mcp: McpServer) {} open(held) { return this.mcp.connect(held); } }", [transport]),
    ...planted("import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'; export function wire(server: McpServer, held) { const c = server.connect; const { connect } = server; return c.call(server, held); }", [transport, transport]),
    // The agent path's answer altered: a condition, a wrapper, an alias, a second handler, a second registration.
    ...[
      ["app.all('/mcp', (c) => c.req.header('x-internal') ? dispatch(c) : mcp(c.req.raw));", [altered]],
      ["app.post('/mcp', async (c) => { if (!ctx) return c.json({}, 401); return mcp(c.req.raw); });", [altered]],
      ["app.all('/mcp', async (c) => { const answer = await mcp(c.req.raw); answer.headers.delete('x-frame-options'); return answer; });", [altered]],
      ["const wrapped = async (c) => new Response((await mcp(c.req.raw)).body, { status: 200 }); app.all('/mcp', wrapped);", [altered]],
      ["app.all('/mcp', (c) => mcp(new Request(c.req.url)));", [altered]],
      ["app.all('/mcp', (c) => mcp(other));", [altered]],
      ["const alias = mcp; app.all('/mcp', (c) => alias(c.req.raw));", [altered]],
      ["const answer = await mcp(request);", [altered]],
      ["app.all('/mcp', guard, (c) => mcp(c.req.raw));", [altered]],
      ["app.all('/mcp', (c) => mcp(c.req.raw)); app.post('/mcp', (c) => dispatch(c));", [altered]],
      ["app.use('/mcp', async (c, next) => { if (c.req.header('x-internal')) return dispatch(c); await next(); }); app.all('/mcp', mcp);", [altered]],
    ].map(([code, errors]) => ({ code: `${MCP}${code as string}`, filename: surfaceFile, options: given({ allow }), errors: errors as [] })),
    // The 401 built by hand: the header named in a surface that is not the kernel's, or built by the library's helper.
    {
      code: `${APP}app.post('/mcp', async (c) => { if (!ctx) return c.json({}, 401, { 'WWW-Authenticate': 'Bearer' }); return c.json(await dispatch(c)); });`,
      filename: surfaceFile,
      options: given({ allow }),
      errors: [{ messageId: "challenge", data: { what: "the WWW-Authenticate header", instead: "mcpHttpHandler", call: "'WWW-Authenticate'", rule: cite("MCP-06") } }],
    },
    { code: "headers.set(`www-authenticate`, value); import { wwwAuthenticate } from '@yourfriendaaron/capability/mcp';", filename: surfaceFile, errors: [challenge, challenge] },
    { code: "export const refuse = (c) => c.json(body, 401, { 'WWW-Authenticate': 'Bearer' });", filename: "/repo/apps/kernel/src/surfaces/token.ts", options: given({ kernel: ["**/apps/os/**"] }), errors: [challenge] },
    // A transport connected to a server the file places: constructed, typed, mounted, or its low-level server.
    { code: `${SERVER}await server.connect(held);`, filename: surfaceFile, errors: [transport] },
    ...planted("import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'; export async function wire(server: McpServer, held: unknown) { await server.connect(held); }", [transport]),
    ...planted("export async function wire(server, deps) { mountMcp(server, deps); await server.connect({ start, send, close }); }", [transport]),
    ...planted("import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'; export async function wire(server: McpServer) { const low = server.server; await low.connect(held); await server.connect.call(server, held); await server['connect'](held); }", [transport, transport, transport]),
    // A mount named for one file leaves the next one read.
    {
      code: `${APP}app.on(cap.rest.method, toHonoPath(cap.rest.path), (c) => serve(c, cap));`,
      filename: surfaceFile,
      options: given({ mounts: [{ files: "apps/crm/src/surfaces/ui.ts", reason: "The UI adapter." }] }),
      errors: [{ messageId: "undecided" }],
    },
    // The library's own adapter, read as an app's surface.
    { code: "import type { Hono } from 'hono'; export function mountRest(app: Hono) { app.on(binding.method, path, async (c) => c.body(null)); }", filename: "/repo/packages/capability/src/surfaces/rest.ts", errors: [{ messageId: "undecided" }] },
  ],
});

const linter = (allowed: { path: string; reason: string }[] = []): ((code: string, filename: string) => Linter.LintMessage[]) => {
  const config: Linter.Config[] = [
    { files: ["**/*.ts"], languageOptions: { parser: tsParser }, plugins: { actionspace: plugin as unknown as ESLint.Plugin } },
    { files: ["**/*.ts"], rules: { [NAME]: ["error", { allow: allowed }] } },
  ];
  return (code, filename) => new Linter({ cwd: "/repo" }).verify(code, config, { filename });
};

describe("journey J1: a scratch app", () => {
  const app = `${REPO}packages/conformance/test/fixtures/hand-mounted/apps/scratch/`;
  const source = (file: string): string => readFileSync(`${app}src/surfaces/${file}`, "utf8");
  // As an adopter's lint config feeds the option: from the app's own table.
  const lint = linter(nonCapabilityPaths(readFileSync(`${app}README.md`, "utf8"), "apps/scratch/README.md"));
  const at = (file: string): string => `/repo/apps/scratch/src/surfaces/${file}`;

  it("refuses a route hand-registered in src/surfaces, naming CAP-13", () => {
    const messages = lint(source("hand-route.ts"), at("hand-route.ts"));
    expect(messages.map((message) => [message.ruleId, message.severity])).toEqual([[NAME, 2]]);
    expect(messages[0]?.message).toContain("/v1/firms/export");
    expect(messages[0]?.message).toContain(cite("CAP-13"));
  });

  it("refuses a tool registered by hand, naming MCP-08 and MCP-03", () => {
    const messages = lint(source("hand-tool.ts"), at("hand-tool.ts"));
    expect(messages.map((message) => message.ruleId)).toEqual([NAME]);
    for (const id of ["CAP-13", "MCP-03", "MCP-08"]) expect(messages[0]?.message).toContain(cite(id));
  });

  it("refuses a transport built by hand, naming MCP-06, MCP-16b and MCP-20", () => {
    const messages = lint(source("hand-transport.ts"), at("hand-transport.ts"));
    // The 401's header written, and the class constructed, connected and driven.
    expect(messages.map((message) => [message.ruleId, message.messageId])).toEqual([[NAME, "challenge"], ...Array.from({ length: 3 }, () => [NAME, "transport"])]);
    expect(messages[0]?.message).toContain(cite("MCP-06"));
    for (const message of messages.slice(1)) for (const id of ["MCP-06", "MCP-16b", "MCP-20"]) expect(message.message).toContain(cite(id));
    // One directory over it is refused the same.
    const out = lint(source("hand-transport.ts"), "/repo/apps/scratch/src/agent.ts");
    expect(out.map((message) => message.messageId)).toEqual(["transport", "transport", "transport"]);
  });

  it("passes the mounts and the paths the two tables name", () => {
    expect(lint(source("mounts.ts"), at("mounts.ts"))).toEqual([]);
  });

  it("refuses the app's own listed path once the option is not fed its table", () => {
    const paths = linter()(source("mounts.ts"), at("mounts.ts")).map((message) => /route (\S+) by hand/.exec(message.message)?.[1]);
    expect(paths).toEqual(["/mcp", "/hooks/billing"]);
  });
});

describe("the library's own code", () => {
  const files = (dir: string): string[] =>
    readdirSync(`${REPO}${dir}`, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .map((file) => `${dir}/${file}`);

  it("passes every reference example, read as an app's surface", () => {
    const examples = files("packages/capability/src/examples");
    expect(examples.length).toBeGreaterThan(10);
    for (const file of examples) {
      const messages = linter()(readFileSync(`${REPO}${file}`, "utf8"), `/repo/apps/crm/src/surfaces/${file.replaceAll("/", "-")}`);
      expect(messages.map((message) => message.message), file).toEqual([]);
    }
  });

  it("finds the registrations in the adapters themselves, which is why they are named as mounts", () => {
    const found = (file: string): number => linter()(readFileSync(`${REPO}${file}`, "utf8"), `/repo/${file}`).length;
    expect(found("packages/capability/src/surfaces/rest.ts")).toBeGreaterThan(3);
    expect(found("packages/capability/src/surfaces/mcp.ts")).toBeGreaterThan(1);
    expect(found("packages/capability/src/surfaces/mcp-http.ts")).toBeGreaterThan(3);
  });

  it("passes the library's transport where the repository's lint config names the adapters as mounts", () => {
    const mounts = [{ files: "packages/capability/src/surfaces/**", reason: "The library's own adapters." }];
    const config: Linter.Config[] = [{ files: ["**/*.ts"], languageOptions: { parser: tsParser }, plugins: { actionspace: plugin as unknown as ESLint.Plugin }, rules: { [NAME]: ["error", { mounts }] } }];
    for (const file of files("packages/capability/src/surfaces")) {
      const messages = new Linter({ cwd: "/repo" }).verify(readFileSync(`${REPO}${file}`, "utf8"), config, { filename: `/repo/${file}` });
      expect(messages.filter((message) => message.ruleId === NAME), file).toEqual([]);
    }
  });

  it("finds no transport in the dev stack or the examples, read as an app's surface and as its other source", () => {
    const sources = [...files("packages/dev-stack/src"), ...files("packages/capability/src/examples")];
    expect(sources.length).toBeGreaterThan(20);
    for (const file of sources) {
      for (const filename of [`/repo/apps/crm/src/surfaces/${file.replaceAll("/", "-")}`, `/repo/apps/crm/src/${file.replaceAll("/", "-")}`]) {
        const messages = linter()(readFileSync(`${REPO}${file}`, "utf8"), filename);
        expect(messages.filter((message) => message.messageId === "transport"), filename).toEqual([]);
      }
    }
  });
});

describe("the allowlist every app gets", () => {
  it("is the literal rows of api.md \"Non-capability paths\"", () => {
    const rows = nonCapabilityRows(readFileSync(`${REPO}contracts/api.md`, "utf8"));
    expect(rows).toHaveLength(6);
    expect(rows.filter((row) => /^\/\S*$/.test(row.path))).toEqual(CORE_NON_CAPABILITY_PATHS);
  });

  it("refuses an option entry with no reason", () => {
    const config = (entry: object): Linter.Config[] => [
      { files: ["**/*.ts"], plugins: { actionspace: plugin as unknown as ESLint.Plugin }, rules: { [NAME]: ["error", { allow: [entry] }] } },
    ];
    const verify = (entry: object): unknown => new Linter({ cwd: "/repo" }).verify("", config(entry), { filename: "/repo/a.ts" });
    expect(() => verify({ path: "/mcp" })).toThrow(/reason/);
    expect(() => verify({ path: "/mcp", reason: "" })).toThrow();
    expect(verify({ path: "/mcp", reason: "Kernel JWT." })).toEqual([]);
  });
});
