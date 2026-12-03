/**
 * `connector-yields-no-session` (`CONN-04a`),
 * `no-delegated-token-outside-connector` (`CONN-05a`),
 * `no-vendor-call-outside-connector` (`ARCH-18`), `no-resident-runtime`
 * (`ARCH-21a`) and `no-raw-security-header` (`SEC-17a`). Each passes on the
 * library's examples, read from disk and placed where an adopter puts them.
 */

import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import connectorYieldsNoSession from "../../src/eslint/rules/connector-yields-no-session.js";
import noDelegatedTokenOutsideConnector from "../../src/eslint/rules/no-delegated-token-outside-connector.js";
import noRawSecurityHeader from "../../src/eslint/rules/no-raw-security-header.js";
import noResidentRuntime from "../../src/eslint/rules/no-resident-runtime.js";
import noVendorCallOutsideConnector from "../../src/eslint/rules/no-vendor-call-outside-connector.js";
import { capabilityFile, surfaceFile, tester, uiFile } from "./tester.js";

/** A test names the options it changes; the rest are the rule's defaults. */
function withOptions<O extends readonly [object]>(rule: { defaultOptions?: O }, over: Partial<O[0]>): O {
  return [{ ...rule.defaultOptions?.[0], ...over }] as unknown as O;
}

const connectorFile = "/repo/apps/crm/src/connectors/calendar/acme-calendar.ts";
const connectorTest = "/repo/apps/crm/src/connectors/calendar/acme-calendar.test.ts";
const kernelFile = "/repo/apps/kernel/src/capabilities/exchange.ts";
const jobFile = "/repo/apps/crm/src/jobs/sync-calendar.ts";
const libraryFile = "/repo/packages/capability/src/surfaces/mcp-http.ts";
const appTest = "/repo/apps/crm/test/capabilities/firm.test.ts";

const EXAMPLES = fileURLToPath(new URL("../../../capability/src/examples/", import.meta.url));
const exampleFiles = (readdirSync(EXAMPLES, { recursive: true }) as string[])
  .filter((file) => file.endsWith(".ts"))
  .map((file) => join(EXAMPLES, file));
const calendar = exampleFiles.filter((file) => file.includes("calendar-connector"));
/** The calendar connector in a connectors directory; every other example in a capabilities one. */
const examples = [
  ...calendar.map((file) => ({ code: readFileSync(file, "utf8"), filename: connectorFile })),
  ...exampleFiles
    .filter((file) => !calendar.includes(file))
    .map((file) => ({ code: readFileSync(file, "utf8"), filename: `/repo/apps/crm/src/capabilities/${basename(file)}` })),
];
if (calendar.length !== 1 || examples.length < 5) throw new Error("the library's examples were not found");

const yields = (code: string, errors = 1) => ({
  code,
  filename: connectorFile,
  errors: Array.from({ length: errors }, () => ({ messageId: "yieldsSession" as const })),
});
const setsCookie = (code: string, errors = 1) => ({
  code,
  filename: connectorFile,
  errors: Array.from({ length: errors }, () => ({ messageId: "setsCookie" as const })),
});
const stateCookie = { file: "**/src/connectors/calendar/**", call: "setCookie", reason: "Carries the OAuth state only; no identity." };

tester.run("connector-yields-no-session", connectorYieldsNoSession, {
  valid: [
    ...examples,
    // Reached from a session: reading one is the rule's own requirement.
    { code: "export async function begin(ctx) { const sub = ctx.session.user_sub; requireSession(ctx); return new URL(endpoint); }", filename: connectorFile },
    { code: "const jar = getCookie(c, 'state'); const one = req.cookie('state');", filename: connectorFile },
    { code: "await deps.tokens.save({ user_sub, provider, access_token });", filename: connectorFile },
    // A vendor's resource called a session is not the platform's.
    { code: "const upload = await createUploadSession(token, file);", filename: connectorFile },
    { code: "const checkout = await client.checkout.sessions.create({ mode });", filename: connectorFile },
    { code: "export async function begin(body) { return { uploadSessionUrl: body.uploadUrl }; }", filename: connectorFile },
    { code: "export async function listSessions(client) { const sessions = await client.meetings.list(); return { sessions: sessions.items }; }", filename: connectorFile },
    { code: "export async function listMeetingSessions(client) { const sessions = await client.meetings.list(); return sessions; }", filename: connectorFile },
    { code: "const http2 = new ClientSession(authority);", filename: connectorFile },
    { code: "export async function open(client) { const session = await client.startSession(); return session; }", filename: connectorFile },
    { code: "export async function open(client) { return { session: await client.startSession(), sessionId: body.session_id }; }", filename: connectorFile },
    { code: "state.uploadSession = upload; const lookup = new Map(); lookup.set('k', v);", filename: connectorFile },
    // A state cookie is no session: an allow entry with its reason covers it.
    {
      code: "setCookie(c, 'oauth_state', state, { httpOnly: true, secure: true });",
      filename: connectorFile,
      options: withOptions(connectorYieldsNoSession, { allow: [stateCookie] }),
    },
    // A surface sets the kernel's session cookie; `cookie-carries-flags` reads that.
    { code: "res.cookie('sid', id, { httpOnly: true, secure: true, sameSite: 'strict' });", filename: surfaceFile },
    { code: "return { sessionId };", filename: connectorTest },
    { code: "res.setHeader('Set-Cookie', value);", filename: "/repo/packages/capability/src/connectors/base.ts" },
  ],
  invalid: [
    yields("export async function complete(ctx, callback) { const session = await exchange(callback); return { session }; }"),
    yields("export const complete = async (ctx) => ({ sessionId: await store(ctx) });"),
    yields("export async function complete(ctx) { return sessionToken; }"),
    yields("export async function complete(ctx) { const session = await exchange(ctx); return { ...session }; }"),
    setsCookie("res.setHeader('Set-Cookie', `sid=${id}`);"),
    setsCookie("headers.append(`set-cookie`, value);"),
    setsCookie("const headers = { 'SET-COOKIE': value };"),
    setsCookie("res.cookie('sid', id, { httpOnly: true });"),
    setsCookie("setCookie(c, 'sid', id);"),
    // A state cookie is refused until an entry says why it is no session.
    setsCookie("setCookie(c, 'oauth_state', state, { httpOnly: true, secure: true });"),
    setsCookie("(await cookies()).set('sid', id);"),
    setsCookie("c.cookies.set('sid', id);"),
    // The framework's cookie jar under a local name.
    setsCookie("export async function done() { const cookieStore = await cookies(); cookieStore.set('sid', id); }"),
    setsCookie("export function done() { const jar = cookies(); jar.set('sid', id); }"),
    setsCookie("import { serialize } from 'cookie'; const line = serialize('sid', id);"),
    setsCookie("import { serialize as bake } from 'cookie';"),
    setsCookie("import * as cookie from 'cookie'; const line = cookie.serialize('sid', id);"),
    setsCookie("headers.append(name, cookieHeader);"),
    setsCookie("res.setHeader(name, setCookieValue);"),
    setsCookie("document.cookie = value;"),
    yields("await createSession(profile.email);"),
    yields("await signIn(profile);"),
    yields("await deps.sessions.create({ sub: profile.sub });"),
    yields("await sessionStore.set(id, { sub: profile.sub });"),
    yields("req.session.save();"),
    yields("req.session.userId = profile.sub;"),
    yields("req['session'] = { sub };"),
    yields("const s = new IronSession(profile);"),
    // An alias does not hide the writer: the import is the finding.
    setsCookie("import { setCookie as put } from 'hono/cookie'; put(c, 'sid', id);"),
    yields("import { createUserSession as open } from '../../auth.js';"),
    {
      code: "return { session };",
      filename: "/repo/apps/crm/src/vendors/acme.ts",
      options: withOptions(connectorYieldsNoSession, { connectors: ["**/vendors/**"] }),
      errors: [{ messageId: "yieldsSession" }],
    },
    // An allow entry with no reason, or naming everything, allows nothing and is itself a finding.
    {
      code: "setCookie(c, 'oauth_state', state);",
      filename: connectorFile,
      options: withOptions(connectorYieldsNoSession, { allow: [{ ...stateCookie, reason: "" }] }),
      errors: [{ messageId: "faultyAllow" }, { messageId: "setsCookie" }],
    },
    {
      code: "setCookie(c, 'oauth_state', state);",
      filename: connectorFile,
      options: withOptions(connectorYieldsNoSession, { allow: [{ ...stateCookie, call: "*" }] }),
      errors: [{ messageId: "faultyAllow" }, { messageId: "setsCookie" }],
    },
    // An entry allows the call it names, nothing else in the file.
    {
      code: "setCookie(c, 'oauth_state', state); await createSession(profile);",
      filename: connectorFile,
      options: withOptions(connectorYieldsNoSession, { allow: [stateCookie] }),
      errors: [{ messageId: "yieldsSession" }],
    },
  ],
});

const tokenOutside = (code: string, filename = capabilityFile, errors = 1) => ({
  code,
  filename,
  errors: Array.from({ length: errors }, () => ({ messageId: "tokenOutsideConnector" as const })),
});

tester.run("no-delegated-token-outside-connector", noDelegatedTokenOutsideConnector, {
  valid: [
    ...examples,
    { code: "export async function getDelegatedToken(userSub) { return decrypt(await find(userSub)); }", filename: connectorFile },
    { code: "const token = await getDelegatedToken(ctx.acting_for.sub); await fetch(url, { headers: { authorization: `Bearer ${token}` } });", filename: connectorFile },
    // A connector operation is what a capability calls.
    { code: 'import { listEvents } from "../connectors/calendar/acme-calendar.js"; await listEvents(ctx);', filename: capabilityFile },
    { code: "await connector.getDelegatedToken('usr_alice');", filename: appTest },
    { code: "export interface Connector { getDelegatedToken(userSub: string): Promise<string> }", filename: libraryFile },
  ],
  invalid: [
    tokenOutside('import { getDelegatedToken } from "../connectors/calendar/acme-calendar.js";'),
    tokenOutside('import { getDelegatedToken } from "../connectors/calendar/acme-calendar.js";', surfaceFile),
    // An alias: the imported name is the finding, whatever it is called here.
    tokenOutside('import { getDelegatedToken as tokenFor } from "../connectors/calendar/acme-calendar.js"; await tokenFor(sub);'),
    tokenOutside('import { getDelegatedToken as tokenFor } from "@crm/connectors/calendar";', surfaceFile),
    tokenOutside("const token = await deps.calendar.getDelegatedToken(ctx.acting_for.sub);"),
    tokenOutside("const token = await deps.calendar.getDelegatedToken(ctx.acting_for.sub);", surfaceFile),
    tokenOutside("const token = await connector['getDelegatedToken'](sub);"),
    tokenOutside("const token = await connector[`getDelegatedToken`](sub);"),
    tokenOutside("const { getDelegatedToken: tokenFor } = connector;"),
    tokenOutside("const { getDelegatedToken } = connector;"),
    tokenOutside('export { getDelegatedToken as tokenFor } from "../connectors/calendar/acme-calendar.js";', "/repo/apps/crm/src/lib/tokens.ts"),
    tokenOutside("const token = await connector.getDelegatedToken(sub);", jobFile),
    tokenOutside("const token = await connector.accessTokenFor(sub);", capabilityFile, 1),
  ].map((test) => (test.code.includes("accessTokenFor") ? { ...test, options: withOptions(noDelegatedTokenOutsideConnector, { connectors: ["**/src/connectors/**"], accessors: ["accessTokenFor"] }) } : test)),
});

const kernelExchange = { file: "**/src/capabilities/**", call: "config.kernelUrl", reason: "The kernel's token exchange (IDN-04)." };
const reasoned = { file: "**/src/capabilities/**", call: "fetch", reason: "Calls the billing app's API; no user grant." };

tester.run("no-vendor-call-outside-connector", noVendorCallOutsideConnector, {
  valid: [
    ...examples,
    { code: 'import { google } from "googleapis"; await fetch(url); const send = fetch;', filename: connectorFile },
    // A remote MCP server is a vendor its connector reaches as an MCP client; the SDK's server side and shared types reach no vendor.
    { code: 'import { Client } from "@modelcontextprotocol/sdk/client/index.js";', filename: connectorFile },
    { code: 'import { createRemoteMcpConnector } from "@yourfriendaaron/capability/remote-mcp";', filename: connectorFile },
    { code: 'import type { RemoteMcpConnector } from "@yourfriendaaron/capability/remote-mcp";', filename: capabilityFile },
    { code: 'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"; import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";', filename: capabilityFile },
    // A service integration (CONN-12): an application token by client credentials, no user's grant, wherever its file lives.
    {
      code: 'import { ConfidentialClientApplication } from "@azure/msal-node"; const app = new ConfidentialClientApplication(config); const { accessToken } = await app.acquireTokenByClientCredential({ scopes: ["https://graph.microsoft.com/.default"] }); await fetch(`https://graph.microsoft.com/v1.0/users/${id}`, { headers: { authorization: `Bearer ${accessToken}` } });',
      filename: "/repo/apps/kernel/src/identity/entra-directory.ts",
    },
    {
      code: 'const body = new URLSearchParams({ grant_type: "client_credentials", client_id, client_secret, scope }); const token = await fetch("https://login.microsoftonline.com/t/oauth2/v2.0/token", { method: "POST", body }); await fetch("https://graph.microsoft.com/v1.0/users", { headers });',
      filename: capabilityFile,
    },
    // A model client is not a connector.
    { code: 'import Anthropic from "@anthropic-ai/sdk";', filename: capabilityFile },
    { code: 'import type { calendar_v3 } from "googleapis";', filename: capabilityFile },
    { code: 'import { listEvents } from "../connectors/calendar/acme-calendar.js";', filename: capabilityFile },
    // The app's own origin, and a host of the platform.
    { code: "await fetch('/api/firms'); await fetch(`/api/firms`); await fetch('./health');", filename: surfaceFile },
    {
      code: "await fetch('https://billing.example.com/api/invoices'); await fetch(`https://billing.example.com/api/invoices/${id}`); await fetch(new URL('https://BILLING.example.com/x'));",
      filename: capabilityFile,
      options: withOptions(noVendorCallOutsideConnector, { appHosts: ["billing.example.com"] }),
    },
    // Wiring a connector passes `fetch`; it does not call it.
    { code: "export const calendar = createAcmeCalendarConnector({ fetch, logger, now });", filename: "/repo/apps/crm/src/composition.ts" },
    { code: "start(fetch); const deps = { fetch: fetch };", filename: "/repo/apps/crm/src/composition.ts" },
    // A repository method of the same name, with no address.
    { code: "const firm = await firms.fetch(id);", filename: capabilityFile },
    { code: 'import { createServer } from "node:http";', filename: "/repo/apps/crm/src/server.ts" },
    // A server, not a client.
    { code: 'import http from "node:http"; http.createServer(app).listen(port);', filename: "/repo/apps/crm/src/server.ts" },
    { code: 'const { createServer } = require("node:http");', filename: "/repo/apps/crm/src/server.ts" },
    // Wiring may bind `fetch` to its receiver.
    { code: "export const calendar = createAcmeCalendarConnector({ fetch: fetch.bind(globalThis), logger }); start(fetch.bind(globalThis)); deps.fetch = fetch;", filename: "/repo/apps/crm/src/composition.ts" },
    // The kernel token exchange an app writes itself, allowed by its address.
    ...["await fetch(config.kernelUrl, init);", "await fetch(`${config.kernelUrl}/token`, init);", "await fetch(new URL('/token', config.kernelUrl), init);"].map((code) => ({
      code,
      filename: capabilityFile,
      options: withOptions(noVendorCallOutsideConnector, { allow: [kernelExchange] }),
    })),
    // The kernel reaches its identity provider, which is never a connector.
    { code: "await fetch(discoveryUrl); await fetch('https://login.example.com/token');", filename: kernelFile },
    { code: "await fetch(endpoint);", filename: capabilityFile, options: withOptions(noVendorCallOutsideConnector, { allow: [reasoned] }) },
    { code: 'import axios from "axios";', filename: capabilityFile, options: withOptions(noVendorCallOutsideConnector, { allow: [{ ...reasoned, call: "axios" }] }) },
    { code: "await fetch('https://api.model.example/v1');", filename: capabilityFile, options: withOptions(noVendorCallOutsideConnector, { allow: [{ ...reasoned, call: "api.model.example" }] }) },
    { code: "await fetch(endpoint);", filename: uiFile },
    { code: 'import { google } from "googleapis"; await fetch(url);', filename: appTest },
    { code: "await fetch(url);", filename: libraryFile },
  ],
  invalid: [
    // A user's token in the same file makes it a connector, whatever else it acquires.
    {
      code: 'import { ConfidentialClientApplication } from "@azure/msal-node"; await app.acquireTokenByClientCredential(request); await app.acquireTokenOnBehalfOf({ oboAssertion: userToken, scopes });',
      filename: capabilityFile,
      errors: [{ messageId: "vendorSdk" }],
    },
    {
      code: 'import { ConfidentialClientApplication } from "@azure/msal-node"; await app.acquireTokenByCode(request);',
      filename: capabilityFile,
      errors: [{ messageId: "vendorSdk" }],
    },
    { code: 'import { google } from "googleapis";', filename: capabilityFile, errors: [{ messageId: "vendorSdk", data: { source: "googleapis" } }] },
    {
      // A vendor package's subpath is that vendor.
      code: 'import { calendar_v3 } from "googleapis/build/src/apis/calendar";',
      filename: capabilityFile,
      errors: [{ messageId: "vendorSdk", data: { source: "googleapis/build/src/apis/calendar" } }],
    },
    { code: 'import { WebClient } from "@slack/web-api";', filename: surfaceFile, errors: [{ messageId: "vendorSdk" }] },
    // The MCP SDK's client calls a vendor's remote MCP server: only a connector holds it.
    {
      code: 'import { Client } from "@modelcontextprotocol/sdk/client/index.js";',
      filename: capabilityFile,
      errors: [{ messageId: "vendorSdk", data: { source: "@modelcontextprotocol/sdk/client/index.js" } }],
    },
    { code: 'import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";', filename: surfaceFile, errors: [{ messageId: "vendorSdk" }] },
    { code: 'const { refreshAuthorization } = await import("@modelcontextprotocol/sdk/client/auth.js");', filename: jobFile, errors: [{ messageId: "vendorSdk" }] },
    { code: 'import { createRemoteMcpConnector } from "@yourfriendaaron/capability/remote-mcp";', filename: capabilityFile, errors: [{ messageId: "vendorSdk" }] },
    { code: 'const { Client } = require("@microsoft/microsoft-graph-client");', filename: jobFile, errors: [{ messageId: "vendorSdk" }] },
    { code: 'const sdk = await import("@octokit/rest");', filename: capabilityFile, errors: [{ messageId: "vendorSdk" }] },
    { code: 'export * from "@hubspot/api-client";', filename: "/repo/apps/crm/src/lib/hubspot.ts", errors: [{ messageId: "vendorSdk" }] },
    { code: 'import { google } from "googleapis";', filename: kernelFile, errors: [{ messageId: "vendorSdk" }] },
    { code: 'import axios from "axios";', filename: capabilityFile, errors: [{ messageId: "httpClient" }] },
    { code: 'import { request } from "node:https";', filename: capabilityFile, errors: [{ messageId: "httpClient" }] },
    { code: 'import * as https from "https"; https.request(url);', filename: capabilityFile, errors: [{ messageId: "httpClient" }] },
    { code: 'const http = require("node:http"); http.get(url);', filename: capabilityFile, errors: [{ messageId: "httpClient" }] },
    { code: 'const { request } = require("node:https");', filename: capabilityFile, errors: [{ messageId: "httpClient" }] },
    // The generic OAuth clients a vendor flow is written with.
    ...["google-auth-library", "@azure/msal-node", "simple-oauth2", "openid-client", "arctic"].map((source) => ({
      code: `import * as client from "${source}";`,
      filename: capabilityFile,
      errors: [{ messageId: "vendorSdk" as const }],
    })),
    { code: "const sdk = await import(`googleapis`);", filename: capabilityFile, errors: [{ messageId: "vendorSdk" }] },
    { code: "const sdk = require(`googleapis`);", filename: capabilityFile, errors: [{ messageId: "vendorSdk" }] },
    // App code outside src/ is app code.
    { code: 'import { google } from "googleapis";', filename: "/repo/apps/crm/scripts/backfill.ts", errors: [{ messageId: "vendorSdk" }] },
    { code: "await fetch(endpoint);", filename: "/repo/apps/crm/middleware.ts", errors: [{ messageId: "undecidedFetch" }] },
    {
      code: "await fetch('https://api.acme-calendar.example/v1/events');",
      filename: capabilityFile,
      errors: [{ messageId: "vendorFetch", data: { host: "api.acme-calendar.example" } }],
    },
    { code: "await fetch(`https://graph.microsoft.com/v1.0/users/${id}/events`);", filename: surfaceFile, errors: [{ messageId: "vendorFetch" }] },
    { code: "await fetch(new URL('https://slack.com/api/chat.postMessage'));", filename: capabilityFile, errors: [{ messageId: "vendorFetch" }] },
    { code: "await deps.fetch('https://api.acme-calendar.example/v1/events');", filename: capabilityFile, errors: [{ messageId: "vendorFetch" }] },
    { code: "await fetch('//api.acme-calendar.example/v1');", filename: capabilityFile, errors: [{ messageId: "vendorFetch" }] },
    // An address the rule cannot read is refused, not passed.
    { code: "await fetch(endpoint);", filename: capabilityFile, errors: [{ messageId: "undecidedFetch" }] },
    { code: "await fetch(`${base}/v1/events`);", filename: capabilityFile, errors: [{ messageId: "undecidedFetch" }] },
    { code: "await globalThis.fetch(endpoint);", filename: capabilityFile, errors: [{ messageId: "undecidedFetch" }] },
    { code: "await globalThis['fetch'](endpoint);", filename: capabilityFile, errors: [{ messageId: "undecidedFetch" }] },
    // Evasions: another name for `fetch`.
    { code: "const send = fetch; await send(endpoint);", filename: capabilityFile, errors: [{ messageId: "aliasedFetch" }] },
    { code: "const send = globalThis.fetch;", filename: capabilityFile, errors: [{ messageId: "aliasedFetch" }] },
    { code: "const send = fetch.bind(globalThis);", filename: capabilityFile, errors: [{ messageId: "aliasedFetch" }] },
    { code: "await fetch.call(null, endpoint);", filename: capabilityFile, errors: [{ messageId: "aliasedFetch" }] },
    { code: "let send; send = fetch;", filename: capabilityFile, errors: [{ messageId: "aliasedFetch" }] },
    { code: "export function call(url, send = fetch) { return send(url); }", filename: capabilityFile, errors: [{ messageId: "aliasedFetch" }] },
    { code: "export { fetch as send };", filename: "/repo/apps/crm/src/lib/http.ts", errors: [{ messageId: "aliasedFetch" }] },
    { code: "const send = fetch.bind(globalThis); start({ fetch: fetch.bind(globalThis) });", filename: capabilityFile, errors: [{ messageId: "aliasedFetch" }] },
    // A bare wildcard is no entry: it would allow every file or every call.
    {
      code: "await fetch(endpoint);",
      filename: capabilityFile,
      options: withOptions(noVendorCallOutsideConnector, { allow: [{ file: "**", call: "fetch", reason: "Everything is fine." }] }),
      errors: [{ messageId: "faultyAllow" }, { messageId: "undecidedFetch" }],
    },
    {
      code: "await fetch(endpoint);",
      filename: capabilityFile,
      options: withOptions(noVendorCallOutsideConnector, { allow: [{ file: "**/src/capabilities/**", call: "*", reason: "Everything is fine." }] }),
      errors: [{ messageId: "faultyAllow" }, { messageId: "undecidedFetch" }],
    },
    // An entry that names the kernel's address allows that call and no other in the file.
    {
      code: "await fetch(`${config.kernelUrl}/token`, init); await fetch('https://api.acme-calendar.example/v1'); await fetch(other);",
      filename: capabilityFile,
      options: withOptions(noVendorCallOutsideConnector, { allow: [kernelExchange] }),
      errors: [{ messageId: "vendorFetch" }, { messageId: "undecidedFetch" }],
    },
    // An allow entry with no reason allows nothing and is itself a finding.
    {
      code: "await fetch(endpoint);",
      filename: capabilityFile,
      options: withOptions(noVendorCallOutsideConnector, { allow: [{ file: "**/src/capabilities/**", call: "fetch", reason: "" }] }),
      errors: [{ messageId: "faultyAllow", data: { call: "fetch", file: "**/src/capabilities/**", fault: "gives no reason" } }, { messageId: "undecidedFetch" }],
    },
    {
      code: 'import axios from "axios";',
      filename: capabilityFile,
      options: withOptions(noVendorCallOutsideConnector, { allow: [{ file: "**/src/capabilities/**", call: "axios", reason: " -- " }] }),
      errors: [{ messageId: "faultyAllow" }, { messageId: "httpClient" }],
    },
    {
      code: "export const x = 1;",
      filename: capabilityFile,
      options: withOptions(noVendorCallOutsideConnector, { allow: [{ file: "**/src/capabilities/**", call: "fetch" } as never] }),
      errors: [{ messageId: "faultyAllow" }],
    },
    // An entry for another file or another call allows nothing here.
    { code: "await fetch(endpoint);", filename: surfaceFile, options: withOptions(noVendorCallOutsideConnector, { allow: [reasoned] }), errors: [{ messageId: "undecidedFetch" }] },
    { code: 'import axios from "axios";', filename: capabilityFile, options: withOptions(noVendorCallOutsideConnector, { allow: [reasoned] }), errors: [{ messageId: "httpClient" }] },
    {
      code: 'import { Acme } from "@acme/calendar-sdk";',
      filename: capabilityFile,
      options: withOptions(noVendorCallOutsideConnector, { vendors: ["@acme/**"] }),
      errors: [{ messageId: "vendorSdk" }],
    },
  ],
});

const resident = (code: string, filename = capabilityFile, errors = 1) => ({
  code,
  filename,
  errors: Array.from({ length: errors }, () => ({ messageId: "resident" as const })),
});

tester.run("no-resident-runtime", noResidentRuntime, {
  valid: [
    ...examples,
    // A request's own deadline.
    { code: "export async function call(url) { const timer = setTimeout(() => controller.abort(), 5000); try { return await send(url); } finally { clearTimeout(timer); } }", filename: connectorFile },
    { code: "export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));", filename: capabilityFile },
    // A loop that ends: paging through a vendor's list.
    { code: "export async function all() { const out = []; while (true) { const page = await next(); out.push(...page.items); if (!page.cursor) break; } return out; }", filename: connectorFile },
    { code: "export async function first() { for (;;) { const row = await take(); if (row) return row; } }", filename: capabilityFile },
    { code: "for (const row of rows) await drain(row); while (queue.length > 0) await drain(queue.pop());", filename: jobFile },
    // The entry adapter's server, and the job the host's schedule calls.
    { code: "serve({ fetch: app.fetch, port }); server.listen(port, () => logger.info('listening', {}));", filename: "/repo/apps/crm/src/server.ts" },
    { code: "export async function tick(ctx) { await runJob({ capability: 'sync', correlation_id: newId() }, deps); }", filename: jobFile },
    { code: 'import { readFile } from "node:fs/promises"; import type { Worker } from "node:worker_threads";', filename: capabilityFile },
    { code: "await sql`select id from firms where listen = ${flag}`; await db.query('select 1');", filename: capabilityFile },
    { code: "const copy = 'Listen to the recording'; const label = t`Listen to ${title}`;", filename: capabilityFile },
    // A loop something leaves: a labelled break, a throw nothing in the loop catches, a generator.
    { code: "export async function first() { outer: while (true) { for (const row of await page()) { if (row.done) break outer; } } }", filename: capabilityFile },
    { code: "export async function until() { while (true) { const row = await take(); if (!row) throw new Error('empty'); await run(row); } }", filename: capabilityFile },
    { code: "export async function retry() { for (;;) { try { return await call(); } catch (error) { if (!again(error)) throw error; } } }", filename: connectorFile },
    { code: "export function* ids() { let n = 0; while (true) yield n++; }", filename: capabilityFile },
    // A class field's timer is set when an instance is made, in a call.
    { code: "export class Deadline { timer = setTimeout(expire, 1000); }", filename: capabilityFile },
    { code: "app.listen('3000', () => {}); server.listen('/tmp/app.sock', ready);", filename: "/repo/apps/crm/src/server.ts" },
    { code: "export async function read(stream) { for await (const chunk of stream) await store(chunk); }", filename: capabilityFile },
    { code: "export async function retry(n) { await call(); setTimeout(() => retryLater(n), 1000); }", filename: capabilityFile },
    // The browser, a local script, a test and the library are not an app's server source.
    { code: "useEffect(() => { const id = setInterval(refresh, 1000); return () => clearInterval(id); }, []);", filename: uiFile },
    { code: "setInterval(poll, 1000);", filename: "/repo/apps/crm/scripts/dev.ts" },
    { code: "setInterval(poll, 1000);", filename: appTest },
    { code: "setInterval(poll, 1000);", filename: libraryFile },
  ],
  invalid: [
    resident("setInterval(drain, 1000);"),
    resident("export function start() { return setInterval(drain, 1000); }", jobFile),
    resident("globalThis.setInterval(drain, 1000);", surfaceFile),
    // Evasions: an alias, a computed member, the promise form.
    resident("const every = setInterval; every(drain, 1000);"),
    resident("globalThis['setInterval'](drain, 1000);"),
    resident('import { setInterval as every } from "node:timers/promises";'),
    resident('import { setInterval } from "node:timers";'),
    // A timer at module level runs once per isolate, whenever one happens to start.
    resident("setTimeout(warmCache, 0);"),
    resident("if (config.sweep) { setTimeout(sweep, 60_000); }"),
    resident("globalThis.setTimeout(sweep, 60_000);"),
    resident("export async function worker() { while (true) { await drain(); await sleep(1000); } }", jobFile),
    resident("for (;;) { await drain(); }", jobFile),
    resident("do { await drain(); } while (true);", jobFile),
    // A `break` inside a callback leaves the callback, not the loop.
    resident("while (true) { rows.forEach((row) => { if (!row) return; }); }", jobFile),
    resident('import cron from "node-cron";'),
    resident('import { Worker } from "bullmq";', jobFile),
    resident('import { Worker } from "node:worker_threads";'),
    resident('const { spawn } = require("child_process");'),
    resident('import { watch } from "node:fs";'),
    resident("import fs from 'node:fs'; fs.watch(dir, onChange);"),
    resident("const socket = new WebSocketServer({ port });", surfaceFile),
    resident("const feed = new EventSource(url);"),
    // A long-lived listener on the database.
    resident("await sql.listen('events', onEvent);"),
    resident("await sql`LISTEN events`;"),
    resident("await client.query('LISTEN events');"),
    // A `break` that leaves a switch or an inner loop does not leave the worker loop.
    resident("export async function worker() { while (true) { const j = await next(); switch (j.t) { case 1: await a(j); break; default: await b(j); } } }", jobFile),
    resident("export async function worker() { while (true) { for (const j of await batch()) { if (j.skip) break; await run(j); } } }", jobFile),
    resident("export async function worker() { while (true) { try { await drain(); throw new Error('again'); } catch (error) { logger.internal('drain_failed', {}); } } }", jobFile),
    resident("export async function worker() { while (1) { await drain(); } }", jobFile),
    resident("export async function worker() { while (!0) { await drain(); } }", jobFile),
    resident("export async function worker() { for (;;) { inner: for (const j of jobs) { break inner; } } }", jobFile),
    // A timer that sets itself again is an interval.
    resident("function poll() { drain(); setTimeout(poll, 1000); } poll();", jobFile),
    resident("const poll = async () => { await drain(); setTimeout(() => poll(), 1000); };", jobFile),
    resident("function spin() { drain(); setImmediate(spin); }", jobFile),
    resident("setImmediate(warmCache);"),
    resident("(async () => { await ready(); setTimeout(sweep, 60_000); })();"),
    resident("for await (const event of stream) await handle(event);", jobFile),
    resident("await client.query(`LISTEN ${channel}`);"),
    resident("await client.query('LISTEN ' + channel);"),
    resident("await client.query({ text: 'LISTEN events' });"),
    resident("import * as nodeFs from 'node:fs'; nodeFs.watch(dir, onChange);"),
    resident("const files = require('fs'); files.watchFile(path, onChange);"),
    resident("import { WebSocket as Socket } from 'undici'; const s = new Socket(url);"),
    resident("import WebSocket from 'ws';"),
    resident("const tick = new Ticker();", capabilityFile, 1),
  ].map((test) => (test.code.includes("Ticker") ? { ...test, options: withOptions(noResidentRuntime, { constructors: ["Ticker"] }) } : test)),
});

const rawHeader = (code: string, filename = surfaceFile, errors = 1) => ({
  code,
  filename,
  errors: Array.from({ length: errors }, () => ({ messageId: "rawHeader" as const })),
});

tester.run("no-raw-security-header", noRawSecurityHeader, {
  valid: [
    ...examples,
    {
      code: 'import { corsResponseHeaders, securityHeaders } from "@yourfriendaaron/capability"; for (const [name, value] of Object.entries(securityHeaders("json"))) c.header(name, value);',
      filename: surfaceFile,
    },
    { code: "c.header('content-type', 'application/json'); c.header('cache-control', 'private, no-store'); const origin = c.req.header('origin');", filename: surfaceFile },
    { code: "c.header('x-robots-tag', 'noindex, nofollow');", filename: surfaceFile },
    { code: "const copy = 'Our content security policy is strict.'; const note = `x-frame-options ${value}`;", filename: uiFile },
    // Removing a header from a response the app relays sets no posture.
    { code: "upstream.headers.delete('content-security-policy'); res.removeHeader('X-Frame-Options');", filename: surfaceFile },
    { code: "export async function expectBaseline(response) { expect(response.headers()['x-frame-options']).toBe('DENY'); }", filename: "/repo/apps/crm/e2e/helpers/headers.ts" },
    { code: "expect(response.headers.get('content-security-policy')).toContain(\"default-src 'none'\");", filename: appTest },
    // The library's own header code, and the transport it ships.
    { code: "return { 'content-security-policy': csp, 'strict-transport-security': hsts };", filename: "/repo/packages/capability/src/surfaces/security-headers.ts" },
    { code: "headers.set('access-control-allow-origin', origin);", filename: libraryFile },
  ],
  invalid: [
    rawHeader("c.header('Strict-Transport-Security', 'max-age=31536000');"),
    rawHeader("res.setHeader('Content-Security-Policy', policy);"),
    rawHeader("const headers = { 'content-security-policy': policy };"),
    rawHeader("const headers = { 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' };", surfaceFile, 2),
    rawHeader("headers.append(`Referrer-Policy`, 'no-referrer');", capabilityFile),
    rawHeader("headers.set('Permissions-Policy', 'camera=()');", "/repo/apps/crm/src/middleware.ts"),
    rawHeader("c.header('Access-Control-Allow-Origin', c.req.header('origin'));"),
    rawHeader("res.set('ACCESS-CONTROL-ALLOW-CREDENTIALS', 'true');"),
    rawHeader("const name = 'content-security-policy-report-only';", "/repo/apps/crm/src/lib/headers.ts"),
    // A host configuration inside the app is app code.
    rawHeader("export default { async headers() { return [{ source: '/(.*)', headers: [{ key: 'X-Frame-Options', value: 'DENY' }] }]; } };", "/repo/apps/crm/next.config.mjs"),
    rawHeader("res.setHeader('Content-Security-Policy', policy);", "/repo/apps/crm/src/connectors/calendar/callback.ts"),
    rawHeader("res.writeHead(200, ['X-Frame-Options: DENY']);"),
    rawHeader("const line = `Content-Security-Policy: ${policy}`;"),
    rawHeader("c.header('Timing-Allow-Origin', '*');"),
    { code: "app.enableCors({ origin: true });", filename: "/repo/apps/crm/src/main.ts", errors: [{ messageId: "headerMiddleware", data: { source: "enableCors" } }] },
    { code: 'import helmet from "helmet";', filename: surfaceFile, errors: [{ messageId: "headerMiddleware", data: { source: "helmet" } }] },
    { code: 'import { cors } from "hono/cors";', filename: surfaceFile, errors: [{ messageId: "headerMiddleware" }] },
    { code: 'import { secureHeaders } from "hono/secure-headers";', filename: "/repo/apps/crm/src/app.ts", errors: [{ messageId: "headerMiddleware" }] },
    { code: 'const cors = require("cors");', filename: surfaceFile, errors: [{ messageId: "headerMiddleware" }] },
    { code: "c.header('X-Acme-Policy', v);", filename: surfaceFile, options: withOptions(noRawSecurityHeader, { headers: ["x-acme-policy"], middleware: [] }), errors: [{ messageId: "rawHeader" }] },
  ],
});
