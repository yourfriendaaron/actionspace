/**
 * The invoice-approval example's stored files end to end (`DATA-23`,
 * `SEC-23`, `SEC-29`): its migrations applied by the runner, every unit under
 * the billing domain's runtime or read-only role with the files table and the
 * invoices under row-level security, the S3-compatible store compose.yaml
 * starts behind the store adapter, and the fake scanner. Journeys F1 to F5
 * run as REST and mcp sequences, and scenarios 1, 3, 4, 5, 6, 9, 10 and 11
 * of the stored-files outcome are asserted on the audit outbox, the log lines
 * and the store itself. The files table is bound to runtime-pg's search
 * projection, so an erasure's reach into search is proven on the real table. Needs a superuser live role, since it creates roles,
 * and otherwise skips.
 *
 * The composition root is `compose()`: runtime-pg's handles, visibility
 * session, rate limiter and outbox, the example's relation store, and the
 * effects port that sends the scan and the objects' deletion after commit. A
 * test that needs the no-scan stance composes a variant with a kind of its own.
 */
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { InvalidToken, createInvoker, createS3ObjectStore, defineFileKind, newObjectKey, runJob } from "../../src/index.js";
import type { AuthzContext, CapabilityRuntimePorts, ExternalEffect, FileKind, JobDeps, Logger, ObjectStore } from "../../src/index.js";
import { mountMcp } from "../../src/surfaces/mcp.js";
import { mountRest } from "../../src/surfaces/rest.js";
import { captureLogger, createMemoryFreezeStore, createTestTokens } from "../../src/testing.js";
import type { TestTokens } from "../../src/testing.js";
import { createInvoiceApproval } from "../../src/examples/invoice-approval/app.js";
import type { InvoiceApproval } from "../../src/examples/invoice-approval/app.js";
import { APP, RESOURCE_TYPES, SCOPES } from "../../src/examples/invoice-approval/capability.js";
import { FILES_ERASED_KEY } from "../../src/examples/invoice-approval/erasure.js";
import { FILES_RESERVE_WINDOW_SECONDS, runFilesPrune } from "../../src/examples/invoice-approval/jobs/prune-invoice-files.js";
import { FILE_ID_KEY, INVOICE_FILE, INVOICE_LOG_EVENTS } from "../../src/examples/invoice-approval/files.js";
import { SCAN_RESEND_AFTER_SECONDS, runScanDrain, sendInvoiceFileEffect } from "../../src/examples/invoice-approval/scanning.js";
import type { FileScanner } from "../../src/examples/invoice-approval/scanning.js";
import { INVOICE_RELATIONSHIPS, createInvoiceRelationStore } from "../../src/examples/invoice-approval/visibility.js";
import {
  applyMigrations,
  controlTableGrants,
  createLogger,
  createPgAuditOutbox,
  createPgBudgetLedger,
  createPgDomainHandles,
  createPgRateLimiter,
  createPgSearchProjection,
  createPgStoredFiles,
  createPgVisibilitySession,
  filesTableGrants,
  pgHandleOf,
  renderFilesMigration,
  renderSearchMigration,
  RUNTIME_PG_MIGRATIONS,
  RUNTIME_PG_TABLES,
  searchTableGrants,
} from "../../../runtime-pg/src/index.js";
import type { Queryable } from "../../../runtime-pg/src/index.js";
import { createIsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { runRoles } from "../../../runtime-pg/test/live/run-roles.js";
import { canManageRoles, connectAs, NEEDS_SUPERUSER, queryAs } from "../../../runtime-pg/test/live/support.js";
import { liveS3Config } from "./env.js";

const example = fileURLToPath(new URL("../../src/examples/invoice-approval/", import.meta.url));
const AUDIENCE = "https://billing.test";
/** As `role-split.sql` creates them, under this run's names. */
const { roles: ROLES, rename } = runRoles({
  owner: "billing_migration_owner",
  invocation: "billing_app_invocation",
  runtime: "billing_runtime",
  reader: "billing_reader",
  drain: "billing_outbox_drain",
  prune: "billing_runtime_prune",
  /** The search domain's role, which `searchTableGrants` names beside billing's runtime role. */
  search: "billing_search",
});

/** Three invoices: alice and dana are members of the first, bob of the second, alice of the third, which is erased. */
const INVOICE = "01JC0000000000000000000001";
const BOBS_INVOICE = "01JC0000000000000000000002";
const ERASED_INVOICE = "01JC0000000000000000000003";
const USERS = {
  alice: { sub: "usr_alice", scopes: [SCOPES.FILE_ATTACH, SCOPES.FILE_READ, SCOPES.FILE_DELETE, SCOPES.INVOICE_ERASE] },
  bob: { sub: "usr_bob", scopes: [SCOPES.FILE_ATTACH, SCOPES.FILE_READ] },
  /** Approves the first invoice, and has only this file's run of reserves: scenario 10's bucket. */
  dana: { sub: "usr_dana", scopes: [SCOPES.FILE_ATTACH, SCOPES.FILE_READ] },
} as const;
type User = keyof typeof USERS;
const SCANNER_SERVICE = { sub: "svc_invoice_scanner", principal_type: "service", scopes: [SCOPES.FILE_SCAN, SCOPES.VISIBILITY_BYPASS] };
const DRAIN_SERVICE = { sub: "svc_invoice_scan_drain", principal_type: "service", scopes: [SCOPES.SCAN_RESEND, SCOPES.VISIBILITY_BYPASS] };
const PRUNE_SERVICE = { sub: "svc_invoice_files_prune", principal_type: "service", scopes: [SCOPES.FILE_PRUNE, SCOPES.VISIBILITY_BYPASS] };

const PDF = new TextEncoder().encode(`%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n% ${"x".repeat(5000)}\n%%EOF\n`);
const HTML = new TextEncoder().encode("<!doctype html><html><body><script>document.title = 'not a pdf'</script></body></html>");
const FILENAME = "Rechnung März 2026.pdf";

let db: IsolatedDatabase;
let dir: string | undefined;
let searchDir: string | undefined;
let rolesMade = false;
let tokens: TestTokens;
let store: ObjectStore;
/** How far behind the real time the store signs links, which a test sets to issue a link already past its lifetime. */
let signBehindSeconds = 0;
/** How far ahead of the real time the files prune measures an object's age, which a test sets to age the store's objects past the window. */
let pruneAheadSeconds = 0;
let rest: Hono;
let restNoScan: Hono;
let root: { approval: InvoiceApproval; deps: JobDeps; logger: Logger };

/** Every log line the app wrote, as its logger rendered it. */
const lines: string[] = [];
/** Every presigned link a test was handed. */
const links: string[] = [];
/** The keys of files whose rows a test erased or the prune removed: still secrets, though no row holds them. */
const goneKeys: string[] = [];
/** What the effects port sent after commit. */
const sent: ExternalEffect[] = [];
/** The fake scanner: it records the files it was sent, and is unreachable while `down`. */
const scanner: FileScanner & { down: boolean; submitted: string[] } = {
  down: false,
  submitted: [],
  submit: async ({ file_id }) => {
    if (scanner.down) throw new Error("connect ECONNREFUSED: the scanner is unreachable");
    scanner.submitted.push(file_id);
  },
};

const VISIBILITY = [{ resource: "billing.invoice", relationships: INVOICE_RELATIONSHIPS }];
const projection = createPgSearchProjection({ handleOf: pgHandleOf });

/** A no-scan kind, test-only: the stance a domain with no scanner declares. */
const NO_SCAN: FileKind = defineFileKind({
  ...INVOICE_FILE,
  scan: { none: true, reason: "test-only: the scan stance of a domain that binds no scanner" },
});

function compose(kind?: FileKind): { app: Hono; approval: InvoiceApproval; deps: JobDeps; logger: Logger } {
  const connect = () => db.connect();
  const invocation = async (): Promise<Queryable> => queryAs(connect, ROLES.invocation);
  const tables = RUNTIME_PG_TABLES;
  const handles = createPgDomainHandles({ connect, roleFor: ({ read_only }) => (read_only ? ROLES.reader : ROLES.runtime) });
  const visibilitySession = createPgVisibilitySession({ handleOf: pgHandleOf });
  const logger = createLogger({ app: APP, build: "abc123def456.lock.reg", write: (line) => void lines.push(line), events: INVOICE_LOG_EVENTS });
  const approval = createInvoiceApproval({
    store,
    files: createPgStoredFiles({
      domain: "billing",
      handleOf: pgHandleOf,
      search: { projection, resource_type: RESOURCE_TYPES.file },
      now: () => new Date(Date.now() + pruneAheadSeconds * 1000),
    }),
    logger,
    ...(kind === undefined ? {} : { kind }),
  });
  const ports: CapabilityRuntimePorts = {
    app: APP,
    build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
    freeze: createMemoryFreezeStore(),
    limiter: createPgRateLimiter({ client: invocation, connect: () => connectAs(connect, ROLES.invocation), handleOf: pgHandleOf, tables }),
    budget: createPgBudgetLedger({ client: invocation, handleOf: pgHandleOf, tables }),
    // Step 7b's sends: the scan to the fake scanner, a deletion to the store. The intent rows are this array.
    effects: {
      stage: async () => undefined,
      send: async (effect) => {
        sent.push(effect);
        await sendInvoiceFileEffect(effect, { store, scanner, logger });
      },
      record: async () => undefined,
    },
    audit: { emit: async () => undefined },
    logger,
    handles,
    visibilitySession,
    relations: createInvoiceRelationStore({ handles, session: visibilitySession }),
    outbox: createPgAuditOutbox({ client: invocation, handleOf: pgHandleOf, table: tables.audit_outbox }),
    now: () => new Date(),
    newId: () => `aud_${randomUUID()}`,
  };
  const invoke = createInvoker(ports, { registry: approval.registry });
  const verifier = tokens.verifier(logger);
  const app = new Hono();
  mountRest(app, {
    registry: approval.registry,
    invoke,
    authenticate: async (c, { correlation_id }) => {
      const token = /^Bearer +([^\s,]+)$/i.exec(c.req.header("authorization")?.trim() ?? "")?.[1];
      if (token === undefined) throw new InvalidToken(undefined, "credentials_missing");
      return verifier.verify(token, "fresh", { correlation_id });
    },
    logger,
    typeBaseUri: "https://billing.test/errors",
    newCorrelationId: () => `cor_${randomUUID()}`,
    newRequestId: () => `req_${randomUUID()}`,
    build: { stamp: "test_build" },
  });
  const deps: JobDeps = {
    registry: approval.registry,
    invoke,
    logger,
    newCorrelationId: () => `cor_${randomUUID()}`,
    newRequestId: () => `run_${randomUUID()}`,
  };
  return { app, approval, deps, logger };
}

/** Every key this run asked an upload link for. */
const ownKeys = new Set<string>();

/**
 * The store listing this run's objects alone: runs share one bucket, and the
 * files prune deletes every object it lists that no row of its own holds.
 */
function listingOwn(bucket: ObjectStore): ObjectStore {
  return {
    ...bucket,
    presignPut: (args) => {
      ownKeys.add(args.key);
      return bucket.presignPut(args);
    },
    list: async (prefix, page) => {
      const found = await bucket.list(prefix, page);
      return { ...found, objects: found.objects.filter((object) => ownKeys.has(object.key)) };
    },
  };
}

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { maxConnections: 8 });
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) return;
  // The example's migrations directory as an adopter lays it out: the numbered files and the split, side by side.
  dir = mkdtempSync(join(tmpdir(), "actionspace-invoices-"));
  for (const name of readdirSync(join(example, "migrations"))) copyFileSync(join(example, "migrations", name), join(dir, name));
  writeFileSync(join(dir, "role-split.sql"), rename(readFileSync(join(example, "role-split.sql"), "utf8")));
  const connection = await db.connect();
  try {
    await applyMigrations(connection, { app: "billing-runtime", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
    const applied = await applyMigrations(connection, { app: APP, dir, owner: ROLES.owner });
    expect(applied.applied).toEqual(["0000_invoices.sql", "0001_files.sql"]);
    // The app's search domain, where a domain that projects its files would put their entries.
    searchDir = mkdtempSync(join(tmpdir(), "actionspace-invoice-search-"));
    writeFileSync(join(searchDir, "0000_search.sql"), renderSearchMigration({ embeddingWidth: 4 }));
    const searchGrants = searchTableGrants({ search: ROLES.search, domains: [{ role: ROLES.runtime, resource_types: [RESOURCE_TYPES.file] }] });
    writeFileSync(join(searchDir, "role-split.sql"), [`CREATE ROLE ${ROLES.search} NOLOGIN`, ...searchGrants].map((line) => `${line};\n`).join(""));
    await applyMigrations(connection, { app: "billing-search", dir: searchDir, roleSplit: true });
  } finally {
    await connection.release();
  }
  await db.raw("INSERT INTO billing.invoices (id, state) VALUES ($1, 'submitted'), ($2, 'submitted'), ($3, 'submitted')", [
    INVOICE,
    BOBS_INVOICE,
    ERASED_INVOICE,
  ]);
  await db.raw(
    "INSERT INTO billing.invoice_members (invoice_id, user_sub) VALUES ($1, 'usr_alice'), ($1, 'usr_dana'), ($2, 'usr_bob'), ($3, 'usr_alice')",
    [INVOICE, BOBS_INVOICE, ERASED_INVOICE],
  );

  tokens = await createTestTokens({ audience: AUDIENCE });
  const s3 = liveS3Config();
  store = listingOwn(createS3ObjectStore({
    endpoint: s3.endpoint,
    region: s3.region,
    bucket: s3.bucket,
    access_key_id: s3.access_key_id,
    secret_access_key: s3.secret_access_key,
    logger: captureLogger(),
    now: () => new Date(Date.now() - signBehindSeconds * 1000),
  }));
  const plain = compose();
  rest = plain.app;
  root = plain;
  restNoScan = compose(NO_SCAN).app;
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  if (searchDir !== undefined) rmSync(searchDir, { recursive: true, force: true });
  await db?.close(rolesMade ? { dropRoles: Object.values(ROLES) } : {});
  // The bucket outlives the database.
  for (const key of ownKeys) await store.delete(key);
});

function needRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** One request to the REST surface as a user, under their scopes or those given. */
async function call(
  method: "GET" | "POST" | "DELETE",
  as: User,
  path: string,
  body?: unknown,
  options: { scopes?: readonly string[]; app?: Hono } = {},
): Promise<Answer> {
  const user = USERS[as];
  const token = await tokens.mint({ sub: user.sub, scopes: options.scopes ?? user.scopes });
  const response = await (options.app ?? rest).request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const answer = { status: response.status, body: (await response.json()) as Record<string, unknown> };
  const link = (answer.body["upload"] ?? answer.body["link"]) as { url?: string } | undefined;
  if (link?.url !== undefined) links.push(link.url);
  return answer;
}

interface Attached {
  id: string;
  key: string;
}

/** Reserve a file on an invoice, then send `bytes` to its upload link with the headers it names, as a browser would. */
async function attach(as: User, bytes: Uint8Array, options: { invoice?: string; app?: Hono; filename?: string } = {}): Promise<Attached> {
  const reserved = await call(
    "POST",
    as,
    `/v1/invoices/${options.invoice ?? INVOICE}/files`,
    { filename: options.filename ?? FILENAME, content_type: "application/pdf", byte_size: bytes.length },
    options.app === undefined ? {} : { app: options.app },
  );
  expect(reserved.status, JSON.stringify(reserved.body)).toBe(201);
  const file = reserved.body["file"] as { id: string; state: string };
  expect(file.state).toBe("reserved");
  const upload = reserved.body["upload"] as { url: string; headers: Record<string, string> };
  const put = await fetch(upload.url, { method: "PUT", body: bytes, headers: upload.headers });
  await put.body?.cancel();
  expect(put.status).toBe(200);
  return { id: file.id, key: await keyOf(file.id) };
}

async function keyOf(id: string): Promise<string> {
  const found = await db.raw("SELECT object_key FROM billing.files WHERE id = $1", [id]);
  return String(found.rows[0]?.["object_key"]);
}

async function stateOf(id: string): Promise<string | undefined> {
  const found = await db.raw("SELECT state FROM billing.files WHERE id = $1", [id]);
  return found.rows[0]?.["state"] as string | undefined;
}

const confirm = (as: User, id: string, invoice = INVOICE, app?: Hono): Promise<Answer> =>
  call("POST", as, `/v1/files/${id}/confirmation`, { invoice_id: invoice }, app === undefined ? {} : { app });
const link = (as: User, id: string, options: { invoice?: string; scopes?: readonly string[]; app?: Hono } = {}): Promise<Answer> =>
  call("POST", as, `/v1/files/${id}/link`, { invoice_id: options.invoice ?? INVOICE }, options);
const listed = (as: User, invoice = INVOICE): Promise<Answer> => call("GET", as, `/v1/invoices/${invoice}/files`);

/** A context from a token the real verifier checked, for a service that arrives by no HTTP request. */
async function contextOf(claims: Record<string, unknown>): Promise<AuthzContext> {
  return tokens.verifier(root.logger).verify(await tokens.mint(claims), "fresh", { correlation_id: `cor_${randomUUID()}` });
}

/** The scanner's verdict, as its service identity records it through the job surface. */
async function verdict(id: string, result: "clean" | "infected"): Promise<Record<string, unknown>> {
  // A verdict starts its own chain, as the scanner's ingest does.
  const run = { capability: "record_invoice_file_scan", input: { file_id: id, verdict: result }, ctx: await contextOf(SCANNER_SERVICE) };
  return (await runJob({ ...run, correlation_id: `cor_${randomUUID()}` }, root.deps)) as Record<string, unknown>;
}

async function auditRows(action: string): Promise<Record<string, unknown>[]> {
  const found = await db.raw("SELECT envelope FROM runtime.audit_outbox WHERE envelope->>'action' = $1 ORDER BY staged_at, id", [action]);
  return found.rows.map((row) => row["envelope"] as Record<string, unknown>);
}

async function mcpClient(as: User): Promise<{ client: Client; close: () => Promise<void> }> {
  const user = USERS[as];
  const server = new McpServer({ name: APP, version: "1.0.0" });
  mountMcp(server, {
    app: APP,
    registry: root.approval.registry,
    invoke: root.deps.invoke,
    ctx: await tokens.verifier(root.logger).verify(await tokens.mint({ sub: user.sub, scopes: user.scopes }), "fresh", { correlation_id: "cor_mcp" }),
    logger: root.logger,
    typeBaseUri: "https://billing.test/errors",
    newCorrelationId: () => `cor_${randomUUID()}`,
    newRequestId: () => `req_${randomUUID()}`,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "invoice-live-test", version: "1.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, close: () => client.close() };
}

describe("the example's migrations", () => {
  it("split the roles with exactly runtime-pg's grants for the control tables and the files table", (ctx) => {
    needRoles(ctx);
    const split = rename(readFileSync(join(example, "role-split.sql"), "utf8"));
    const grants = [
      ...controlTableGrants({ invocation: ROLES.invocation, domains: [ROLES.runtime], drain: ROLES.drain, prune: ROLES.prune }),
      ...filesTableGrants({ runtime: ROLES.runtime, read_only: ROLES.reader }, "billing.files"),
    ];
    for (const grant of grants) expect(split).toContain(`${grant};`);
  });

  it("put the invoices and the files table under row-level security, the files table as runtime-pg renders it", async (ctx) => {
    needRoles(ctx);
    expect(readFileSync(join(example, "migrations", "0001_files.sql"), "utf8")).toBe(renderFilesMigration({ domain: "billing", visibility: VISIBILITY }));
    const bound = await db.raw(
      "SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'billing' AND c.relkind = 'r' ORDER BY 1",
    );
    expect(bound.rows).toEqual([
      { relname: "files", relrowsecurity: true },
      { relname: "invoice_members", relrowsecurity: false },
      { relname: "invoices", relrowsecurity: true },
    ]);
  });
});

describe("journey F1: attach a PDF, see it scanning then ready, and download it under its own name", () => {
  it("over REST", async (ctx) => {
    needRoles(ctx);
    const reserved = await call("POST", "alice", `/v1/invoices/${INVOICE}/files`, { filename: FILENAME, content_type: "application/pdf", byte_size: PDF.length });
    const early = (reserved.body["file"] as { id: string }).id;
    // Confirm before the upload: nothing is there yet.
    const tooSoon = await confirm("alice", early);
    expect(tooSoon.status).toBe(409);
    expect(tooSoon.body["code"]).toBe("billing.file_not_uploaded");

    const file = await attach("alice", PDF);
    const confirmed = await confirm("alice", file.id);
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(confirmed.body["file"]).toEqual({
      id: file.id,
      invoice_id: INVOICE,
      name: FILENAME,
      content_type: "application/pdf",
      byte_size: PDF.length,
      state: "quarantined",
    });
    expect(scanner.submitted).toContain(file.id);
    expect((await listed("alice")).body["items"]).toEqual([expect.objectContaining({ id: file.id, state: "quarantined" })]);

    expect((await verdict(file.id, "clean"))["file"]).toMatchObject({ state: "ready" });
    expect((await listed("alice")).body["items"]).toEqual([expect.objectContaining({ id: file.id, state: "ready" })]);

    const issued = await link("alice", file.id);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    const download = await fetch((issued.body["link"] as { url: string }).url);
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(PDF);
    expect(download.headers.get("content-type")).toBe("application/pdf");
    expect(download.headers.get("content-disposition")).toBe(
      `attachment; filename="Rechnung M_rz 2026.pdf"; filename*=UTF-8''Rechnung%20M%C3%A4rz%202026.pdf`,
    );
  });
});

describe("scenario 1 and journey F3: a download link is the governing invoice's permission, audited three ways", () => {
  it("issues one to a member holding the read scope, 404 to a caller with no relationship and 403 without the scope", async (ctx) => {
    needRoles(ctx);
    const file = await attach("alice", PDF);
    await confirm("alice", file.id);
    await verdict(file.id, "clean");
    const before = (await auditRows("billing.issue_invoice_file_link")).length;

    const granted = await link("alice", file.id);
    expect(granted.status).toBe(200);
    const stranger = await link("bob", file.id);
    expect(stranger.status).toBe(404);
    expect(stranger.body["code"]).toBe("not_found");
    // The list says the same: bob sees no invoice here.
    expect((await listed("bob")).status).toBe(404);
    const unscoped = await link("alice", file.id, { scopes: [SCOPES.FILE_ATTACH] });
    expect(unscoped.status).toBe(403);

    const rows = (await auditRows("billing.issue_invoice_file_link")).slice(before);
    expect(rows.map((row) => [row["result"], row["denied_reason"] ?? null, (row["acting_for"] as { sub: string }).sub])).toEqual([
      ["success", null, "usr_alice"],
      ["denied", "out_of_scope", "usr_bob"],
      ["denied", "missing_scope", "usr_alice"],
    ]);
    expect(rows[0]).toMatchObject({ resource: { type: "billing.invoice", id: INVOICE }, extra: { [FILE_ID_KEY]: file.id } });
  });

  it("issues a link the store refuses once its lifetime has passed", async (ctx) => {
    needRoles(ctx);
    const file = await attach("alice", PDF);
    await confirm("alice", file.id);
    await verdict(file.id, "clean");
    signBehindSeconds = 301;
    try {
      const stale = await link("alice", file.id);
      expect(stale.status).toBe(200);
      const refused = await fetch((stale.body["link"] as { url: string }).url);
      await refused.body?.cancel();
      expect(refused.status).toBe(403);
    } finally {
      signBehindSeconds = 0;
    }
  });
});

describe("scenario 3 and journey F2: confirm sniffs the upload and refuses a mismatch", () => {
  it("refuses an HTML file declared as a PDF with 415, rejects the row, deletes the object after commit and lists nothing", async (ctx) => {
    needRoles(ctx);
    const file = await attach("bob", HTML, { invoice: BOBS_INVOICE, filename: "statement.pdf" });
    const refused = await confirm("bob", file.id, BOBS_INVOICE);
    expect(refused.status).toBe(415);
    expect(refused.body).toMatchObject({ code: "unsupported_media_type" });
    expect(String(refused.body["detail"])).toContain("not a application/pdf file");
    expect(await stateOf(file.id)).toBe("rejected");
    expect(await store.head(file.key)).toBeNull();
    expect((await listed("bob", BOBS_INVOICE)).body).toMatchObject({ items: [], total_items: 0 });
  });

  it("refuses an object of another size than reserved with 413, rejects the row and deletes the object", async (ctx) => {
    needRoles(ctx);
    const reserved = await call("POST", "bob", `/v1/invoices/${BOBS_INVOICE}/files`, {
      filename: "statement.pdf",
      content_type: "application/pdf",
      byte_size: PDF.length + 100,
    });
    const id = (reserved.body["file"] as { id: string }).id;
    // The key the files table holds, which newObjectKey drew at reserve.
    const stored = { key: await keyOf(id) };
    // The store refuses the reserved link a body of another length (scenario 2): a lax store's object is written
    // here past it, under a link the test signs itself.
    const upload = reserved.body["upload"] as { url: string; headers: Record<string, string> };
    const short = await fetch(upload.url, { method: "PUT", body: PDF, headers: { ...upload.headers, "Content-Length": String(PDF.length) } }).catch(
      () => undefined,
    );
    await short?.body?.cancel();
    expect(short === undefined || short.status >= 400).toBe(true);
    const lax = await store.presignPut({ key: stored.key, content_length: PDF.length, content_type: "application/pdf" });
    const put = await fetch(lax.url, { method: "PUT", body: PDF, headers: lax.headers });
    await put.body?.cancel();
    expect(put.status).toBe(200);

    const refused = await confirm("bob", id, BOBS_INVOICE);
    expect(refused.status).toBe(413);
    expect(refused.body["code"]).toBe("payload_too_large");
    expect(await stateOf(id)).toBe("rejected");
    expect(await store.head(stored.key)).toBeNull();
  });
});

describe("scenario 4: no link before the clean verdict, and an infected file is blocked", () => {
  it("answers 409 file_not_ready while scanning, and blocks, deletes, audits and logs an infected file", async (ctx) => {
    needRoles(ctx);
    const file = await attach("alice", PDF);
    await confirm("alice", file.id);
    const scanning = await link("alice", file.id);
    expect(scanning.status).toBe(409);
    expect(scanning.body).toMatchObject({ code: "billing.file_not_ready" });

    expect((await verdict(file.id, "infected"))["file"]).toMatchObject({ state: "blocked" });
    expect(await stateOf(file.id)).toBe("blocked");
    expect(await store.head(file.key)).toBeNull();
    expect((await link("alice", file.id)).status).toBe(409);
    const [row] = (await auditRows("billing.record_invoice_file_scan")).filter(
      (envelope) => (envelope["resource"] as { id: string }).id === file.id,
    );
    expect(row).toMatchObject({ result: "success", extra: { "billing.scan_verdict": "infected" }, principal: { sub: SCANNER_SERVICE.sub } });
    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["event"] === "invoice_file_blocked");
    expect(logged).toEqual([expect.objectContaining({ level: "warn", file_id: file.id })]);
  });

  it("under a no-scan declaration, issues no link before confirm and one at once after it", async (ctx) => {
    needRoles(ctx);
    const file = await attach("alice", PDF, { app: restNoScan });
    expect((await link("alice", file.id, { app: restNoScan })).status).toBe(409);
    const confirmed = await confirm("alice", file.id, INVOICE, restNoScan);
    expect(confirmed.body["file"]).toMatchObject({ state: "ready" });
    expect(scanner.submitted).not.toContain(file.id);
    const issued = await link("alice", file.id, { app: restNoScan });
    expect(issued.status).toBe(200);
  });
});

describe("the scan drain", () => {
  it("sends a scan whose send after commit failed again, once the file has waited past the hold", async (ctx) => {
    needRoles(ctx);
    const file = await attach("alice", PDF);
    scanner.down = true;
    let answer: Answer;
    try {
      answer = await confirm("alice", file.id);
    } finally {
      scanner.down = false;
    }
    // The confirm committed before its send: the caller sees the file scanning, and the scan waits for the drain.
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect(answer.body["file"]).toMatchObject({ state: "quarantined" });
    expect(await stateOf(file.id)).toBe("quarantined");
    const deferred = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["event"] === "invoice_file_scan_deferred");
    expect(deferred).toEqual([expect.objectContaining({ level: "warn", file_id: file.id })]);
    expect(scanner.submitted).not.toContain(file.id);

    const drain = await contextOf(DRAIN_SERVICE);
    expect(await runScanDrain(drain, root.deps)).toEqual({ resent: 0 });
    // Past the hold, as the drain's next run finds it.
    await db.raw("ALTER TABLE billing.files DISABLE TRIGGER files_before_update");
    try {
      await db.raw("UPDATE billing.files SET updated_at = now() - make_interval(secs => $2::int) WHERE id = $1", [file.id, SCAN_RESEND_AFTER_SECONDS + 1]);
    } finally {
      await db.raw("ALTER TABLE billing.files ENABLE TRIGGER files_before_update");
    }
    expect(await runScanDrain(drain, root.deps)).toEqual({ resent: 1 });
    expect(scanner.submitted).toContain(file.id);
    expect(sent.filter((effect) => effect.target === file.id).map((effect) => effect.idempotency_key)).toEqual([`scan_${file.id}`, `scan_${file.id}`]);
    await verdict(file.id, "clean");
  });
});

describe("scenario 10: the reserve's per-principal rate limit", () => {
  it("refuses the 31st reserve in a minute with 429 rate_limited, audited", async (ctx) => {
    needRoles(ctx);
    const body = { filename: "batch.pdf", content_type: "application/pdf", byte_size: 1024 };
    for (let n = 0; n < 30; n += 1) expect((await call("POST", "dana", `/v1/invoices/${INVOICE}/files`, body)).status).toBe(201);
    const refused = await call("POST", "dana", `/v1/invoices/${INVOICE}/files`, body);
    expect(refused.status).toBe(429);
    expect(refused.body["code"]).toBe("rate_limited");
    const rows = (await auditRows("billing.reserve_invoice_file")).filter((row) => (row["acting_for"] as { sub: string }).sub === "usr_dana");
    expect(rows.at(-1)).toMatchObject({ result: "denied", denied_reason: "rate_limited" });
    expect(rows.filter((row) => row["result"] === "success")).toHaveLength(30);
  });
});

describe("scenario 9 and journey F5: on mcp an agent lists an invoice's files and is offered no link", () => {
  it("offers the list and no link-issuing capability, and the list carries name, type, size and state alone", async (ctx) => {
    needRoles(ctx);
    const { client, close } = await mcpClient("alice");
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("billing_list_invoice_files");
      for (const absent of ["billing_reserve_invoice_file", "billing_issue_invoice_file_link", "billing_record_invoice_file_scan"]) {
        expect(names).not.toContain(absent);
      }
      const result = await client.callTool({ name: "billing_list_invoice_files", arguments: { invoice_id: INVOICE } });
      expect(result.isError ?? false, JSON.stringify(result)).toBe(false);
      const page = (result.structuredContent ?? JSON.parse((result.content as { text: string }[])[0]?.text ?? "{}")) as {
        items: Record<string, unknown>[];
      };
      expect(page.items.length).toBeGreaterThan(0);
      for (const item of page.items) expect(Object.keys(item).sort()).toEqual(["byte_size", "content_type", "id", "invoice_id", "name", "state"]);
      expect(page.items.map((item) => item["state"])).toContain("ready");
      expect(JSON.stringify(result)).not.toMatch(/https?:\/\/|X-Amz-/);
    } finally {
      await close();
    }
  });
});

/** A search entry for a file, as a domain that projects its files writes it on the file's own unit. */
async function projectFile(id: string, invoice: string): Promise<void> {
  const handles = createPgDomainHandles({ connect: () => db.connect(), roleFor: () => ROLES.runtime });
  const unit = await handles.begin({ domain: "billing", read_only: false });
  try {
    await createPgVisibilitySession({ handleOf: pgHandleOf }).begin({ effectiveSub: "usr_alice", bypass: false, unit });
    await projection.project(unit, {
      resource_type: RESOURCE_TYPES.file,
      row_id: id,
      governing_resource: { type: RESOURCE_TYPES.invoice, id: invoice },
      data_class: "confidential",
      title: "An invoice's file",
      card_text: "A file attached to an invoice",
      deep_link: `/billing/invoices/${invoice}`,
      source_updated_at: new Date(),
    });
    await unit.commit();
  } catch (error) {
    await unit.rollback();
    throw error;
  }
}

async function entriesOf(id: string): Promise<number> {
  const found = await db.raw("SELECT count(*)::int AS n FROM search.search_entries WHERE resource_type = $1 AND row_id = $2", [RESOURCE_TYPES.file, id]);
  return Number(found.rows[0]?.["n"]);
}

/** A file reserved, uploaded, confirmed and scanned clean. */
async function readyFile(as: User, invoice = INVOICE): Promise<Attached> {
  const file = await attach(as, PDF, { invoice });
  expect((await confirm(as, file.id, invoice)).status).toBe(200);
  await verdict(file.id, "clean");
  return file;
}

describe("a removed file: the soft delete (DATA-20)", () => {
  it("gets 404 on link issue and leaves the list at once, and keeps its row and object for the prune", async (ctx) => {
    needRoles(ctx);
    const file = await readyFile("alice");
    const removed = await call("DELETE", "alice", `/v1/files/${file.id}?invoice_id=${INVOICE}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body).toEqual({ removed: { file_id: file.id } });
    const refused = await link("alice", file.id);
    expect(refused.status).toBe(404);
    expect(refused.body["code"]).toBe("not_found");
    const items = (await listed("alice")).body["items"] as { id: string }[];
    expect(items.map((item) => item.id)).not.toContain(file.id);
    const row = await db.raw("SELECT deleted_at FROM billing.files WHERE id = $1", [file.id]);
    expect(row.rows[0]?.["deleted_at"]).not.toBeNull();
    expect(await store.head(file.key)).not.toBeNull();
  });
});

describe("scenario 6 and journey F4: erasing an invoice erases its files", () => {
  it("removes the file rows, their search entries and their objects, and a link issued just before stops working", async (ctx) => {
    needRoles(ctx);
    const ready = await readyFile("alice", ERASED_INVOICE);
    const scanning = await attach("alice", PDF, { invoice: ERASED_INVOICE });
    await confirm("alice", scanning.id, ERASED_INVOICE);
    goneKeys.push(ready.key, scanning.key);
    for (const file of [ready, scanning]) await projectFile(file.id, ERASED_INVOICE);
    expect(await entriesOf(ready.id)).toBe(1);
    const issued = await link("alice", ready.id, { invoice: ERASED_INVOICE });
    expect(issued.status).toBe(200);
    const url = (issued.body["link"] as { url: string }).url;
    expect((await listed("alice", ERASED_INVOICE)).body["total_items"]).toBe(2);

    const erased = await call("POST", "alice", `/v1/invoices/${ERASED_INVOICE}/erasure`);
    expect(erased.status, JSON.stringify(erased.body)).toBe(200);
    expect(erased.body).toEqual({ erased: { invoice_id: ERASED_INVOICE, files: 2 } });

    const rows = await db.raw("SELECT count(*)::int AS n FROM billing.files WHERE governing_resource_id = $1", [ERASED_INVOICE]);
    expect(rows.rows[0]?.["n"]).toBe(0);
    for (const file of [ready, scanning]) {
      expect(await entriesOf(file.id)).toBe(0);
      expect(await store.head(file.key)).toBeNull();
    }
    const invoice = await db.raw(
      "SELECT (SELECT count(*)::int FROM billing.invoices WHERE id = $1) AS invoices, (SELECT count(*)::int FROM billing.invoice_members WHERE invoice_id = $1) AS members",
      [ERASED_INVOICE],
    );
    expect(invoice.rows[0]).toEqual({ invoices: 0, members: 0 });
    // Within its five minutes, the link issued before the erasure finds nothing to download.
    const stale = await fetch(url);
    await stale.body?.cancel();
    expect(stale.ok).toBe(false);
    expect((await listed("alice", ERASED_INVOICE)).status).toBe(404);
    const [row] = (await auditRows("billing.erase_invoice")).filter((envelope) => (envelope["resource"] as { id: string }).id === ERASED_INVOICE);
    expect(row).toMatchObject({ result: "success", extra: { [FILES_ERASED_KEY]: 2 }, acting_for: { sub: "usr_alice" } });
  });

  it("refuses the erasure with 404 to a caller who is not one of the invoice's members, and erases nothing", async (ctx) => {
    needRoles(ctx);
    const file = await readyFile("alice");
    const refused = await call("POST", "bob", `/v1/invoices/${INVOICE}/erasure`, undefined, { scopes: [SCOPES.INVOICE_ERASE] });
    expect(refused.status).toBe(404);
    expect(await stateOf(file.id)).toBe("ready");
    expect(await store.head(file.key)).not.toBeNull();
  });
});

describe("scenario 5: the scheduled files prune, run once", () => {
  it("removes a reservation past its window and its object, deletes an orphan, and marks a vanished object's file missing with one error line", async (ctx) => {
    needRoles(ctx);
    // A reservation nobody confirmed, past the reserve window, with what was uploaded to it.
    const stale = await attach("alice", PDF);
    goneKeys.push(stale.key);
    await db.raw("UPDATE billing.files SET created_at = now() - make_interval(secs => $2::int) WHERE id = $1", [stale.id, FILES_RESERVE_WINDOW_SECONDS + 60]);
    // An object under the domain's prefix that no row holds.
    const orphan = newObjectKey("billing");
    const upload = await store.presignPut({ key: orphan, content_length: PDF.length, content_type: "application/pdf" });
    const put = await fetch(upload.url, { method: "PUT", body: PDF, headers: upload.headers });
    await put.body?.cancel();
    expect(put.status).toBe(200);
    // A ready file whose object was deleted out of band.
    const vanished = await readyFile("alice");
    await store.delete(vanished.key);
    // A removed file, within its retention.
    const removed = await readyFile("alice");
    expect((await call("DELETE", "alice", `/v1/files/${removed.id}?invoice_id=${INVOICE}`)).status).toBe(200);
    const before = lines.length;

    // The store's clock cannot be turned back, so the prune measures its objects' ages from past the window.
    pruneAheadSeconds = FILES_RESERVE_WINDOW_SECONDS + 60;
    let report: Awaited<ReturnType<typeof runFilesPrune>>;
    try {
      report = await runFilesPrune(await contextOf(PRUNE_SERVICE), root.deps);
    } finally {
      pruneAheadSeconds = 0;
    }
    expect(report).toEqual({ expired: 1, retention_ended: 0, orphaned: 1, missing: 1 });

    expect(await stateOf(stale.id)).toBeUndefined();
    expect(await store.head(stale.key)).toBeNull();
    expect(await store.head(orphan)).toBeNull();
    expect(await stateOf(vanished.id)).toBe("missing");
    const logged = lines
      .slice(before)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line["event"] === "stored_file_missing");
    expect(logged).toEqual([expect.objectContaining({ level: "error", file_id: vanished.id })]);
    expect((await link("alice", vanished.id)).body).toMatchObject({ code: "billing.file_not_ready" });
    const [row] = (await auditRows("billing.prune_invoice_files")).slice(-1);
    expect(row).toMatchObject({
      result: "success",
      principal: { sub: PRUNE_SERVICE.sub },
      extra: { "billing.files_expired": 1, "billing.files_orphaned": 1, "billing.files_missing": 1 },
    });
    // A removed file within its retention keeps its row and its object.
    expect(await stateOf(removed.id)).toBe("ready");
    expect(await store.head(removed.key)).not.toBeNull();
    goneKeys.push(orphan);
  });
});

describe("scenario 11: no key, link, signature or filename in a log line or an audit row", () => {
  it("holds over every path above", async (ctx) => {
    needRoles(ctx);
    const files = await db.raw("SELECT object_key, filename FROM billing.files");
    const secrets = new Set<string>();
    for (const row of files.rows) {
      secrets.add(String(row["object_key"]));
      secrets.add(String(row["filename"]));
    }
    for (const key of goneKeys) secrets.add(key);
    for (const url of links) {
      secrets.add(url);
      const signature = new URL(url).searchParams.get("X-Amz-Signature");
      if (signature !== null) secrets.add(signature);
    }
    expect(links.length).toBeGreaterThan(30);
    const audit = await db.raw("SELECT envelope::text AS text FROM runtime.audit_outbox");
    const written = [...audit.rows.map((row) => String(row["text"])), ...lines];
    expect(written.length).toBeGreaterThan(30);
    for (const secret of secrets) {
      const leaked = written.find((text) => text.includes(secret));
      expect(leaked, `"${secret}" reached a log line or an audit row`).toBeUndefined();
    }
  });
});
