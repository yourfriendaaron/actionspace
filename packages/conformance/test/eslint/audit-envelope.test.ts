/**
 * `audit-through-library` (`AUD-01a`, `AUD-06a`, `AUD-08a`, `AUD-10`),
 * `no-hand-built-envelope` (`CAP-11`) and `auth-failure-reason-fixed`
 * (`OBS-05b`). The library's own examples and its wiring text are run as an
 * app's files and must pass.
 */

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { expect as vitestExpect, it as vitestIt } from "vitest";
import auditThroughLibrary from "../../src/eslint/rules/audit-through-library.js";
import authFailureReasonFixed, { FIXED_AUTH_FAILURE_REASONS, FIXED_SIGN_IN_REFUSAL_DETAILS } from "../../src/eslint/rules/auth-failure-reason-fixed.js";
import noHandBuiltEnvelope from "../../src/eslint/rules/no-hand-built-envelope.js";
import { AUTH_FAILURE_REASONS, SIGN_IN_REFUSAL_DETAILS } from "../../../capability/src/errors.js";
import { capabilityFile, domainFile, surfaceFile, tester } from "./tester.js";

const root = "/repo/apps/crm/src/server.ts";
const drainJob = "/repo/apps/crm/src/jobs/audit-drain.ts";
const operatorScript = "/repo/apps/crm/scripts/audit-redrive.mjs";
const otherJob = "/repo/apps/crm/src/jobs/sync-calendar.ts";
const kernelFile = "/repo/apps/kernel/src/audit/emitter.ts";
const kernelCapability = "/repo/apps/kernel/src/capabilities/grant.ts";
const jobFile = "/repo/apps/crm/src/jobs/export.ts";
const connectorFile = "/repo/apps/crm/src/connectors/tracker.ts";
const uiRoute = "/repo/apps/crm/ui/app/api/tasks/route.ts";
const top = { parserOptions: { ecmaFeatures: { globalReturn: true } } };
const appTest = "/repo/apps/crm/test/audit.test.ts";
const libraryFile = "/repo/packages/capability/src/audit-client.ts";

const CAPABILITY = fileURLToPath(new URL("../../../capability/src/", import.meta.url));
const TEMPLATES = fileURLToPath(new URL("../../../../templates/", import.meta.url));
const read = (path: string): string => readFileSync(path, "utf8");
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });

/** The library's worked examples, as an app's capability files. */
const examples = [...sources(join(CAPABILITY, "examples")), join(TEMPLATES, "capability-example.ts")].map((path) => ({
  code: read(path),
  filename: capabilityFile,
}));

/** The wiring `audit-client.ts` shows: the composition root, then the drain job. */
const wiringText = /```ts\n([\s\S]*?)```/.exec(read(join(CAPABILITY, "audit-client.ts")))?.[1] ?? "";
const wiring = wiringText
  .split("\n")
  .map((line) => line.replace(/^ \* ?/, ""))
  .join("\n")
  .split("// src/jobs/audit-drain.ts, the drain job");
if (wiring.length !== 2 || !wiring[0]?.includes("createKernelAuditEmitter") || !wiring[1]?.includes("createOutboxDrain")) {
  throw new Error("audit-client.ts no longer shows the composition root and the drain job");
}

/** An app whose outbox table and entry points carry other names. */
const renamed = {
  apps: ["**/apps/*/**"],
  kernelAudit: ["**/apps/kernel/src/audit/**"],
  tests: ["**/test/**"],
  compositionRoot: ["**/src/main.ts"],
  drain: ["**/src/worker.ts"],
  operatorScripts: ["**/scripts/redrive.mjs"],
  tables: ["audit_queue"],
};

const rootCode = `
  import { createInvoker, createKernelAuditEmitter } from "@yourfriendaaron/capability";
  import type { AuditEmitter, AuditOutbox } from "@yourfriendaaron/capability";
  import { RUNTIME_PG_TABLES, createPgAuditOutbox } from "@yourfriendaaron/runtime-pg";
  const audit: AuditEmitter = createKernelAuditEmitter({ endpoint, serviceToken, logger });
  const outbox: AuditOutbox = createPgAuditOutbox({ client, handleOf, table: RUNTIME_PG_TABLES.audit_outbox });
  export const invoke = createInvoker({ ...ports, audit, outbox });`;

const drainCode = `
  import { createKernelAuditEmitter, createOutboxDrain } from "@yourfriendaaron/capability";
  import { RUNTIME_PG_TABLES, createPgAuditOutboxReader } from "@yourfriendaaron/runtime-pg";
  const reader = createPgAuditOutboxReader({ client, table: RUNTIME_PG_TABLES.audit_outbox });
  const drain = createOutboxDrain({ outbox: reader, emitter: createKernelAuditEmitter(config), logger, now });
  await runMain(async () => { await drain(); await reader.pruneDelivered(86400); });`;

const plantedEmitter = `
  import type { AuditEmitter, AuditEnvelope } from "@yourfriendaaron/capability";
  export const emitter: AuditEmitter = {
    async emit(envelope: AuditEnvelope) { await fetch(url, { method: "POST", body: JSON.stringify(envelope) }); },
  };`;

const four = Array.from({ length: 4 }, () => ({ messageId: "emitterOutsideRoot" as const }));

tester.run("audit-through-library", auditThroughLibrary, {
  valid: [
    ...examples,
    { code: wiring[0] ?? "", filename: root },
    { code: wiring[1] ?? "", filename: drainJob },
    { code: rootCode, filename: root },
    { code: drainCode, filename: drainJob },
    { code: rootCode, filename: "/repo/apps/crm/src/main.ts", options: [renamed] },
    { code: drainCode.replaceAll("audit_outbox", "audit_queue"), filename: "/repo/apps/crm/src/worker.ts", options: [renamed] },
    // An emitter of another kind is the composition root's to build.
    { code: plantedEmitter, filename: root },
    {
      code: `
        import { createPgAuditOutboxReader } from "@yourfriendaaron/runtime-pg";
        const reader = createPgAuditOutboxReader({ client, table: "runtime.audit_outbox" });
        console.table(await reader.listQuarantined());
        await reader.redriveQuarantined({ all: true });`,
      filename: operatorScript,
    },
    // A handler's whole account of its row.
    {
      code: `
        export const handler = async (input, ctx) => {
          ctx.auditExtra("billing.items_moved", 3);
          ctx.markIndeterminate({ provider: "acme", idempotency_key: key });
          return { moved: 3 };
        };`,
      filename: capabilityFile,
    },
    // The descriptor's own audit fields are not an envelope.
    { code: "define({ audit_action: 'crm.create_firm', resource_type: 'crm.firm', audit: 'none' });", filename: capabilityFile },
    // Two of the three members: a domain record.
    { code: "const step = { action: 'approve', result: 'pending', owner };", filename: domainFile },
    // The three members with nothing only an envelope has: a decision, a record, a schema.
    { code: "export function decide(principal, action, resource) { return { principal, action, resource, result: 'allow' }; }", filename: "/repo/apps/crm/src/authz/policy.ts" },
    { code: "export const approval = { id, action: 'approve', result: 'granted', principal: approver.id, decided_at };", filename: domainFile },
    { code: "export const Decision = z.object({ action: z.string(), result: z.enum(['allow', 'deny']), principal: z.string() });", filename: capabilityFile },
    // A reader's own definition of the marks, in the drain job.
    { code: "export const reader = { async pending(limit) { return rows; }, async markDelivered(id) { done.add(id); }, async markQuarantined(id, status) { held.set(id, status); }, async quarantineBacklog() { return backlog; } };", filename: drainJob },
    // The kernel's audit module is the log; tests plant; the library is not an app.
    { code: plantedEmitter, filename: kernelFile },
    { code: plantedEmitter, filename: appTest },
    { code: plantedEmitter, filename: libraryFile },
    { code: "await outbox.markDelivered(row.id);", filename: libraryFile },
    // An outbox under another name is configuration.
    { code: "const sql = `SELECT id FROM app.audit_outbox`;", filename: capabilityFile, options: [renamed] },
  ],
  invalid: [
    // A planted `AuditEmitter` implementation outside the composition root.
    {
      code: plantedEmitter,
      filename: "/repo/apps/crm/src/audit/emitter.ts",
      errors: [
        { messageId: "emitterOutsideRoot", data: { name: "AuditEmitter" } },
        { messageId: "emitterOutsideRoot", data: { name: "AuditEnvelope" } },
        { messageId: "emitterOutsideRoot", data: { name: "AuditEmitter" } },
        { messageId: "emitterOutsideRoot", data: { name: "AuditEnvelope" } },
      ],
    },
    {
      code: "import { AuditEmitter as Sink } from '@yourfriendaaron/capability'; export class Mine implements Sink { async emit() {} }",
      filename: capabilityFile,
      errors: [{ messageId: "emitterOutsideRoot", data: { name: "AuditEmitter" } }],
    },
    // Evasions: a barrel, a namespace member, a quoted member, a re-export.
    {
      code: "import { createKernelAuditEmitter } from '../lib/audit.js'; export const audit = createKernelAuditEmitter(config);",
      filename: surfaceFile,
      errors: [{ messageId: "emitterOutsideRoot" }, { messageId: "emitterOutsideRoot" }],
    },
    {
      code: "import * as cap from '@yourfriendaaron/capability'; const audit = cap.createKernelAuditEmitter(config);",
      filename: otherJob,
      errors: [{ messageId: "emitterOutsideRoot", data: { name: "createKernelAuditEmitter" } }],
    },
    {
      code: "import * as cap from '@yourfriendaaron/capability'; const audit = cap['createKernelAuditEmitter'](config);",
      filename: otherJob,
      errors: [{ messageId: "emitterOutsideRoot", data: { name: "createKernelAuditEmitter" } }],
    },
    {
      code: "export { createOutboxDrain } from '@yourfriendaaron/capability';",
      filename: "/repo/apps/crm/src/lib/audit.ts",
      errors: [{ messageId: "emitterOutsideRoot" }],
    },
    {
      code: "let sink: import('@yourfriendaaron/capability').AuditEmitter;",
      filename: capabilityFile,
      errors: [{ messageId: "emitterOutsideRoot", data: { name: "AuditEmitter" } }],
    },
    // A planted outbox read in a capability: the library reader, then SQL.
    {
      code: `
        import { createPgAuditOutboxReader } from "@yourfriendaaron/runtime-pg";
        export const handler = async () => ({ rows: await createPgAuditOutboxReader(config).pending(50) });`,
      filename: capabilityFile,
      errors: [
        { messageId: "readerOutsideDrain", data: { name: "createPgAuditOutboxReader" } },
        { messageId: "readerOutsideDrain", data: { name: "createPgAuditOutboxReader" } },
      ],
    },
    {
      code: `
        import { drainAuditOutboxToKernel } from "@yourfriendaaron/runtime-pg";
        export const handler = async () => drainAuditOutboxToKernel(config);`,
      filename: capabilityFile,
      errors: [
        { messageId: "readerOutsideDrain", data: { name: "drainAuditOutboxToKernel" } },
        { messageId: "readerOutsideDrain", data: { name: "drainAuditOutboxToKernel" } },
      ],
    },
    {
      code: "export const handler = async (input, ctx) => ({ rows: await db.query('SELECT envelope FROM runtime.audit_outbox WHERE delivered_at IS NULL') });",
      filename: capabilityFile,
      errors: [{ messageId: "outboxOutsideDrain", data: { name: "audit_outbox" } }],
    },
    {
      code: "const recent = await sql`SELECT id, envelope FROM ${schema}.audit_outbox ORDER BY staged_at DESC`;",
      filename: "/repo/apps/crm/src/db/billing/audit-view.ts",
      errors: [{ messageId: "outboxOutsideDrain" }],
    },
    {
      code: "import { RUNTIME_PG_TABLES } from '@yourfriendaaron/runtime-pg'; const table = RUNTIME_PG_TABLES.audit_outbox;",
      filename: surfaceFile,
      errors: [{ messageId: "outboxOutsideDrain" }],
    },
    // Renamed paths move the allowance with them.
    { code: plantedEmitter, filename: root, options: [renamed], errors: four },
    { code: "const sql = 'DELETE FROM app.audit_queue';", filename: capabilityFile, options: [renamed], errors: [{ messageId: "outboxOutsideDrain", data: { name: "audit_queue" } }] },
    // The composition root wires the outbox and does not read it.
    {
      code: "import { createPgAuditOutboxReader } from '@yourfriendaaron/runtime-pg';",
      filename: root,
      errors: [{ messageId: "readerOutsideDrain" }],
    },
    {
      code: "import type { StagedAuditRow } from '@yourfriendaaron/capability'; export function view(rows: StagedAuditRow[]) { return rows; }",
      filename: "/repo/apps/crm/ui/audit-table.tsx",
      errors: [{ messageId: "readerOutsideDrain" }, { messageId: "readerOutsideDrain" }],
    },
    // An envelope literal, anywhere in the app: a placeholder token id and a chosen result.
    {
      code: `
        await post({
          id: newId(), action: "crm.create_firm", result: "success", surface: "rest",
          principal: { sub: user.id, type: "user", jti: "tok_placeholder" },
        });`,
      filename: capabilityFile,
      errors: [{ messageId: "envelopeLiteral" }],
    },
    {
      code: "const row = { 'action': cap.audit_action, 'result': 'indeterminate', 'principal': p, request, external };",
      filename: root,
      errors: [{ messageId: "envelopeLiteral" }],
    },
    // Handed to an emitter or an outbox, whatever else it holds.
    {
      code: "await sink.emit({ action, result: 'success', principal: who }); await outbox.stage({ envelope: { action, result, principal }, unit });",
      filename: capabilityFile,
      errors: [{ messageId: "envelopeLiteral" }, { messageId: "envelopeLiteral" }],
    },
    // The kernel's capabilities are read like any app's: a placeholder token id.
    {
      code: "await sink.emit({ action, result: 'success', principal: { sub, type: 'user', jti: 'tok_placeholder' } });",
      filename: kernelCapability,
      errors: [{ messageId: "envelopeLiteral" }],
    },
    { code: plantedEmitter, filename: kernelCapability, errors: four },
    // The table in any case.
    {
      code: "const a = await db.query('SELECT envelope FROM RUNTIME.AUDIT_OUTBOX'); const b = sql`select id from runtime.Audit_Outbox`; const c = tables.AUDIT_OUTBOX;",
      filename: capabilityFile,
      errors: [{ messageId: "outboxOutsideDrain" }, { messageId: "outboxOutsideDrain" }, { messageId: "outboxOutsideDrain" }],
    },
    // The marks destructured and bound.
    {
      code: "const { markDelivered, pending } = reader; for (const row of await pending(100)) await markDelivered(row.id);",
      filename: drainJob,
      errors: [{ messageId: "handRolledDrain", data: { name: "markDelivered" } }],
    },
    {
      code: "const done = reader.markDelivered.bind(reader); const { markQuarantined: hold } = reader;",
      filename: otherJob,
      errors: [{ messageId: "handRolledDrain" }, { messageId: "handRolledDrain" }],
    },
    // A drain that marks rows itself, in the drain job too.
    {
      code: `
        import { createPgAuditOutboxReader } from "@yourfriendaaron/runtime-pg";
        const reader = createPgAuditOutboxReader(config);
        for (const row of await reader.pending(100)) { await reader.markDelivered(row.id); await send(row); }`,
      filename: drainJob,
      errors: [{ messageId: "handRolledDrain", data: { name: "markDelivered" } }],
    },
    {
      code: "await deps.outbox['markQuarantined'](row.id, 422);",
      filename: otherJob,
      errors: [{ messageId: "handRolledDrain", data: { name: "markQuarantined" } }],
    },
  ],
});

const problem = "{ type: 'https://acme.com/errors/not_found', title: 'Not found', status: 404, detail, code: 'not_found', correlation_id }";
const takesLibrary = "import { problemDetails } from '@yourfriendaaron/capability';";

tester.run("no-hand-built-envelope", noHandBuiltEnvelope, {
  valid: [
    ...examples,
    // A handler throws.
    { code: "export const cap = define({ handler: async (input, ctx) => { if (!firm) throw new NotFound('crm.firm', input.id); return { firm }; } });", filename: capabilityFile },
    { code: "async function handler(input) { const firm = await load(input.id); if (!firm) throw new NotFound('crm.firm'); return { firm }; } export const cap = define({ name, handler });", filename: capabilityFile },
    // A factory builds the error its caller throws.
    { code: "export function missing(id) { return new NotFound('crm.firm', id); }", filename: domainFile },
    // A status read reports a stored failure as data.
    { code: "export const cap = define({ handler: async () => ({ last_run, error: last.error_code }) });", filename: capabilityFile },
    // Records with a type, a title and a status, wherever they travel.
    { code: "export const task = { type: 'bug', title, status: 'open', detail };", filename: domainFile },
    { code: "return c.json(tasks.map((t) => ({ type: t.type, title: t.title, status: t.status })));", filename: surfaceFile, languageOptions: top },
    { code: "socket.send(JSON.stringify({ type: 'task', title, status: 'open' }));", filename: connectorFile },
    { code: "await http.post(url).json({ type, title, status });", filename: connectorFile },
    { code: "out.write(JSON.stringify({ type, title, status }));", filename: jobFile },
    { code: "return c.json({ type: task.type, title: task.title, status: task.status });", filename: uiRoute, languageOptions: top },
    { code: "return c.json({ type: task.type, title: task.title, status: task.status, detail: task.detail, code: task.code }, 201);", filename: uiRoute, languageOptions: top },
    // A log line's fields (OBS-09).
    { code: "logger.internal('sync_step_failed', { code: err.code, correlation_id, status: res.status });", filename: jobFile },
    { code: "deps.logger.internal('sync_step_failed', { title: 'sync', code: err.code, correlation_id, status: 502 });", filename: jobFile },
    // The content type read off a vendor's reply, and asked for.
    { code: "const isProblem = res.headers.get('content-type')?.includes('application/problem+json');", filename: connectorFile },
    { code: "const res = await fetch(url, { headers: { accept: 'application/json, application/problem+json' } });", filename: connectorFile },
    { code: "export const PROBLEM = 'application/problem+json';", filename: connectorFile },
    // A surface adapter on another framework takes the body from the library.
    {
      code: `
        import { problemDetails } from "@yourfriendaaron/capability";
        export function fail(err, correlation_id) {
          const body = problemDetails({ err, correlation_id, typeBaseUri });
          return Response.json(body, { status: body.status, headers: { "content-type": "application/problem+json" } });
        }`,
      filename: "/repo/apps/crm/src/surfaces/ui.ts",
    },
    // Readiness answers with no body; the protocol shape is not a problem body.
    { code: "export const ready = () => new Response(null, { status: 503 });", filename: surfaceFile },
    { code: "export const refuse = (c) => c.json({ error: 'invalid_grant', error_description: 'The code was used.' }, 400);", filename: "/repo/apps/kernel/src/surfaces/token.ts" },
    // An error response with no problem shape is CAP-11a's, which no lint holds.
    { code: "export const gone = (c) => c.json({ error: 'not_found', message }, 404);", filename: surfaceFile },
    // Tests plant; the library is not an app.
    { code: `expect(await res.json()).toEqual(${problem});`, filename: "/repo/apps/crm/test/rest.test.ts" },
    { code: `const envelope = ${problem};`, filename: "/repo/packages/capability/src/errors.ts" },
  ],
  invalid: [
    // The three planted shapes of a hand-built `application/problem+json` response.
    {
      code: "export const fail = (type, title, status) => new Response(JSON.stringify({ type, title, status }), { status });",
      filename: surfaceFile,
      errors: [{ messageId: "problemBody" }],
    },
    {
      code: "export const fail = (type, title, status) => new Response(JSON.stringify({ type, title, status }), { headers: { 'content-type': 'application/problem+json' } });",
      filename: surfaceFile,
      errors: [{ messageId: "problemBody" }, { messageId: "problemContentType" }],
    },
    {
      code: `export const fail = (c) => c.json(${problem}, 404, { headers: { "Content-Type": "application/problem+json" } });`,
      filename: surfaceFile,
      errors: [{ messageId: "problemBody" }, { messageId: "problemContentType" }],
    },
    {
      code: "export function fail(c, body) { c.header('content-type', 'application/problem+json'); return c.body(body, 500); }",
      filename: surfaceFile,
      errors: [{ messageId: "problemContentType" }],
    },
    // The content type through a local constant, a template, another header call.
    {
      code: "const PROBLEM = 'application/problem+json; charset=utf-8'; export const fail = (body) => new Response(body, { status: 500, headers: { 'Content-Type': PROBLEM } });",
      filename: "/repo/apps/crm/src/lib/http.ts",
      errors: [{ messageId: "problemContentType" }],
    },
    {
      code: "res.setHeader('Content-Type', `application/problem+json`); headers.set('content-type', 'application/problem+json');",
      filename: surfaceFile,
      errors: [{ messageId: "problemContentType" }, { messageId: "problemContentType" }],
    },
    // A local named for the library's builder, or an app barrel, earns no allowance.
    {
      code: "const problemDetails = 1; export const fail = (body) => new Response(body, { headers: { 'content-type': 'application/problem+json' } });",
      filename: surfaceFile,
      errors: [{ messageId: "problemContentType" }],
    },
    {
      code: "import { problemDetails } from '../lib/errors.js'; export const fail = (c, body) => { c.header('Content-Type', 'application/problem+json'); return c.body(body); };",
      filename: surfaceFile,
      errors: [{ messageId: "problemContentType" }],
    },
    // The body with no response in sight: an error status, or a URI type beside a detail.
    {
      code: `export function envelope(detail, correlation_id) { return ${problem}; }`,
      filename: "/repo/apps/crm/src/lib/errors.ts",
      errors: [{ messageId: "problemBody" }],
    },
    {
      code: "export const body = (status, detail) => ({ type: `${base}/${code}`, title: titles[code], status, detail });",
      filename: "/repo/apps/crm/src/lib/errors.ts",
      errors: [{ messageId: "problemBody" }],
    },
    // The response's own status says it is a failure.
    {
      code: "return NextResponse.json({ status: 403, code: 'forbidden', correlation_id: id, 'title': 'Forbidden' }, { status: 403 });",
      filename: uiRoute,
      languageOptions: top,
      errors: [{ messageId: "problemBody" }],
    },
    {
      code: "export const fail = (c, title, status, detail) => c.json({ title, status, detail }, status);",
      filename: surfaceFile,
      errors: [{ messageId: "problemBody" }],
    },
    {
      code: "res.status(500).send({ type: kind, title: 'Failed', status, code });",
      filename: surfaceFile,
      errors: [{ messageId: "problemBody" }],
    },
    // The body held in a local before the response takes it.
    {
      code: "const body = { type, title, status: 404, detail }; return c.json(body, 404);",
      filename: surfaceFile,
      languageOptions: top,
      errors: [{ messageId: "problemBody" }],
    },
    {
      code: "const body = { type, title, status, detail }; return new Response(JSON.stringify(body), { status: 409 });",
      filename: surfaceFile,
      languageOptions: top,
      errors: [{ messageId: "problemBody" }],
    },
    // The kernel shapes its capability errors through the library too.
    {
      code: `export const fail = (c) => c.json(${problem}, 404);`,
      filename: "/repo/apps/kernel/src/surfaces/admin.ts",
      errors: [{ messageId: "problemBody" }],
    },
    // Below the surfaces: an envelope, a response, an error returned.
    {
      code: `
        import { problemDetails } from "@yourfriendaaron/capability";
        export const cap = define({ handler: async (input, ctx) => {
          try { return await approve(input); } catch (err) { return problemDetails({ err, correlation_id: ctx.correlation_id, typeBaseUri }); }
        } });`,
      filename: capabilityFile,
      errors: [{ messageId: "envelopeInHandler", data: { name: "problemDetails" } }],
    },
    {
      code: "export const cap = define({ handler: async () => new Response('nope', { status: 403 }) });",
      filename: capabilityFile,
      errors: [{ messageId: "responseInHandler" }],
    },
    {
      code: "export function refuse() { return Response.json({ ok: false }, { status: 409 }); }",
      filename: domainFile,
      errors: [{ messageId: "responseInHandler" }],
    },
    {
      code: "export const cap = define({ handler: async (input) => { if (!input.id) return new NotFound('crm.firm'); return load(input.id); } });",
      filename: capabilityFile,
      errors: [{ messageId: "errorReturned" }],
    },
    {
      code: "export const cap = define({ handler: async (input) => { try { return await load(input.id); } catch (err) { return err; } } });",
      filename: capabilityFile,
      errors: [{ messageId: "errorReturned" }],
    },
    {
      code: "export const cap = define({ 'handler': (input) => new ValidationError(input) });",
      filename: capabilityFile,
      errors: [{ messageId: "errorReturned" }],
    },
    // A handler given by name, a returned branch, a returned local.
    {
      code: "async function handler(input, ctx) { return new NotFound('firm'); } export const cap = define({ name, handler });",
      filename: capabilityFile,
      errors: [{ messageId: "errorReturned" }],
    },
    {
      code: "const getFirm = async (input) => { try { return await load(input.id); } catch (err) { return err; } }; export const cap = define({ name, handler: getFirm });",
      filename: capabilityFile,
      errors: [{ messageId: "errorReturned" }],
    },
    {
      code: "export const cap = define({ handler: async (input) => (input.ok ? { id: 1 } : new NotFound('firm')) });",
      filename: capabilityFile,
      errors: [{ messageId: "errorReturned" }],
    },
    {
      code: "export const cap = define({ handler: async (input) => { const e = new NotFound(); return e; } });",
      filename: capabilityFile,
      errors: [{ messageId: "errorReturned" }],
    },
    // A content type beside the library's body is still refused below the surfaces.
    {
      code: `${takesLibrary} export const fail = (body) => new Response(body, { headers: { 'content-type': 'application/problem+json' } });`,
      filename: "/repo/apps/crm/src/lib/below.ts",
      options: [{ apps: ["**/apps/*/**"], tests: ["**/test/**"], handlers: ["**/src/lib/**"], library: ["@yourfriendaaron/capability"] }],
      errors: [{ messageId: "responseInHandler" }, { messageId: "problemContentType" }],
    },
  ],
});

const sessionFile = "/repo/apps/kernel/src/surfaces/session.ts";

vitestIt("keeps the lint's reasons equal to the library's AUTH_FAILURE_REASONS", () => {
  vitestExpect([...FIXED_AUTH_FAILURE_REASONS]).toEqual([...AUTH_FAILURE_REASONS]);
});

vitestIt("keeps the lint's details equal to the library's SIGN_IN_REFUSAL_DETAILS", () => {
  vitestExpect(FIXED_SIGN_IN_REFUSAL_DETAILS).toEqual(SIGN_IN_REFUSAL_DETAILS);
});

tester.run("auth-failure-reason-fixed", authFailureReasonFixed, {
  valid: [
    // The library's own call sites, as an app's files.
    { code: read(join(CAPABILITY, "surfaces/edge.ts")), filename: sessionFile },
    { code: read(join(CAPABILITY, "jwt.ts")), filename: sessionFile },
    { code: "logger.internal('auth_failed', { surface, correlation_id, reason: 'session_expired' });", filename: sessionFile },
    { code: "deps.logger.internal('auth_failed', { reason: err.reason ?? 'unverified' });", filename: sessionFile },
    { code: "function why(err: unknown): AuthFailureReason { return 'callback_invalid'; } logger.internal('auth_failed', { reason: why(err) });", filename: sessionFile },
    { code: "export function refuse(reason: AuthFailureReason) { logger.internal('auth_failed', { reason }); }", filename: sessionFile },
    { code: "const reason: AuthFailureReason = pick(err); logger.internal('token_verification_failed', { reason });", filename: sessionFile },
    { code: "const reason = 'expired'; logger.internal('auth_failed', { reason });", filename: sessionFile },
    { code: "const extra = { detail: 'state_mismatch' }; use(extra.detail); logger.internal('auth_failed', { reason: 'callback_invalid', ...extra });", filename: sessionFile },
    // A detail from the closed set: a literal, an InvalidToken's member, a value typed to it.
    { code: "logger.internal('auth_failed', { reason: 'callback_invalid', detail: 'state_mismatch' });", filename: sessionFile },
    { code: "logger.internal('auth_failed', { reason: err.reason, detail: err.sign_in_detail });", filename: sessionFile },
    { code: "export function refuse(check: SignInRefusalDetail) { logger.internal('auth_failed', { reason: 'session_invalid', detail: check }); }", filename: sessionFile },
    // Another event's reason is its own; tests plant.
    { code: "logger.internal('job_deferred', { reason: err.message });", filename: sessionFile },
    { code: "logger.internal('auth_failed', { reason: err.message });", filename: "/repo/apps/kernel/test/session.test.ts" },
  ],
  invalid: [
    {
      code: "logger.internal('auth_failed', { reason: err.message });",
      filename: sessionFile,
      errors: [{ messageId: "computedReason", data: { event: "auth_failed" } }],
    },
    {
      code: "logger.internal('auth_failed', { reason: `callback failed: ${state}` });",
      filename: sessionFile,
      errors: [{ messageId: "computedReason" }],
    },
    {
      code: "const reason = String(err); deps.logger.internal('token_verification_failed', { correlation_id, reason });",
      filename: sessionFile,
      errors: [{ messageId: "computedReason" }],
    },
    {
      // The pattern's annotation types the object, not `message`.
      code: "const { reason, message }: { reason: AuthFailureReason; message: string } = toFailure(err); logger.internal('auth_failed', { reason: message });",
      filename: sessionFile,
      errors: [{ messageId: "computedReason" }],
    },
    {
      code: "logger.internal('auth_failed', { reason: err.message as AuthFailureReason });",
      filename: sessionFile,
      errors: [{ messageId: "computedReason" }],
    },
    {
      code: "export function refuse(reason: string) { logger.internal('auth_failed', { reason }); }",
      filename: sessionFile,
      errors: [{ messageId: "computedReason" }],
    },
    {
      code: "logger.internal('auth_failed', { reason: ok ? 'expired' : err.message });",
      filename: sessionFile,
      errors: [{ messageId: "computedReason" }],
    },
    {
      code: "logger.internal('auth_failed', { reason: 'bad_password_for_alice' });",
      filename: sessionFile,
      errors: [{ messageId: "unknownReason", data: { event: "auth_failed", reason: "bad_password_for_alice" } }],
    },
    // A detail is held to SIGN_IN_REFUSAL_DETAILS: never a message, a request's own text or a template.
    {
      code: "logger.internal('auth_failed', { reason: 'callback_invalid', detail: err.message });",
      filename: sessionFile,
      errors: [{ messageId: "computedDetail", data: { event: "auth_failed" } }],
    },
    {
      code: "logger.internal('auth_failed', { reason: 'callback_invalid', detail: url.searchParams.get('error') });",
      filename: sessionFile,
      errors: [{ messageId: "computedDetail" }],
    },
    {
      code: "const extra = failed ? { detail: `provider said ${code}` } : {}; logger.internal('auth_failed', { reason: 'callback_invalid', ...extra });",
      filename: sessionFile,
      errors: [{ messageId: "computedDetail" }],
    },
    {
      code: "logger.internal('auth_failed', { reason: 'session_invalid', detail: 'cookie_for_alice' });",
      filename: sessionFile,
      errors: [{ messageId: "unknownDetail", data: { event: "auth_failed", detail: "cookie_for_alice", reason: "the reason session_invalid" } }],
    },
    // No reason, or fields the rule cannot read.
    { code: "logger.internal('auth_failed', { surface });", filename: sessionFile, errors: [{ messageId: "noReason" }] },
    { code: "logger.internal('auth_failed', fields);", filename: sessionFile, errors: [{ messageId: "noReason" }] },
    // A detail of another reason's set.
    {
      code: "logger.internal('auth_failed', { reason: 'session_expired', detail: 'state_mismatch' });",
      filename: sessionFile,
      errors: [{ messageId: "unknownDetail", data: { event: "auth_failed", detail: "state_mismatch", reason: "the reason session_expired" } }],
    },
    // Keys as run time writes them: a computed literal key, the last write winning, a spread over a fixed reason.
    { code: "logger.internal('auth_failed', { ['reason']: err.message });", filename: sessionFile, errors: [{ messageId: "computedReason" }] },
    { code: "logger.internal('auth_failed', { reason: 'expired', reason: err.message });", filename: sessionFile, errors: [{ messageId: "computedReason" }] },
    { code: "logger.internal('auth_failed', { ['detail']: err.message, reason: 'callback_invalid' });", filename: sessionFile, errors: [{ messageId: "computedDetail" }] },
    {
      code: "const over = { reason: err.message }; logger.internal('auth_failed', { reason: 'expired', ...over });",
      filename: sessionFile,
      errors: [{ messageId: "computedReason" }],
    },
    // A spread or a computed key the rule cannot follow.
    { code: "logger.internal('auth_failed', { reason: 'expired', ...fields });", filename: sessionFile, errors: [{ messageId: "unreadableFields" }] },
    { code: "logger.internal('auth_failed', { reason: 'expired', [key]: value });", filename: sessionFile, errors: [{ messageId: "unreadableFields" }] },
    { code: "let extra = {}; logger.internal('auth_failed', { reason: 'expired', ...extra });", filename: sessionFile, errors: [{ messageId: "unreadableFields" }] },
    {
      // A destructured name is a part of its initialiser, not the whole of it.
      code: "const { inner } = { inner: { reason: 'raw_message' }, reason: 'expired' }; logger.internal('auth_failed', { ...inner });",
      filename: sessionFile,
      errors: [{ messageId: "unreadableFields" }],
    },
    // Only a const nothing writes afterwards is followed: a let may be reassigned, a const object assigned into.
    {
      code: "let reason = 'expired'; reason = err.message; logger.internal('auth_failed', { reason });",
      filename: sessionFile,
      errors: [{ messageId: "computedReason" }],
    },
    {
      code: "const extra = { detail: 'state_mismatch' }; extra.detail = err.message; logger.internal('auth_failed', { reason: 'callback_invalid', ...extra });",
      filename: sessionFile,
      errors: [{ messageId: "unreadableFields" }],
    },
    {
      code: "const extra = { reason: 'expired' }; Object.assign(extra, { reason: err.message }); logger.internal('auth_failed', { ...extra });",
      filename: sessionFile,
      errors: [{ messageId: "unreadableFields" }],
    },
    {
      code: "let reason = 'callback_invalid'; reason = pick(err); logger.internal('auth_failed', { reason: 'callback_invalid', detail: reason });",
      filename: sessionFile,
      errors: [{ messageId: "computedDetail" }],
    },
  ],
});
