/**
 * A domain's files table on a real server (`DATA-23`): the rendered migration
 * applied by the runner under row-level security for an active visibility,
 * `filesTableGrants` under created roles, the state queries in a domain's
 * unit of work as the pipeline's visibility session leaves it, the erasure
 * in the caller's transaction, and the prune against the object store's fake.
 * A generated document (`DATA-26`) is stored ready with its lineage under the
 * same policies, a rolled-back unit leaves an orphan the prune removes, and
 * the type's remover takes the row and stages the object's deletion.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { z } from "zod";
import {
  Registry,
  SERVER_RENDERED_SCAN,
  defineDocumentTemplate,
  defineGeneratedDocuments,
  html,
  newObjectKey,
  removeDerived,
  sniffContentType,
} from "@yourfriendaaron/capability";
import type { Capability, ExternalEffect, InvocationContext, UnitOfWork } from "@yourfriendaaron/capability";
import { captureLogger, createFakeObjectStore } from "../../../capability/src/testing.js"; // Source, as the bare entry resolves: the subpath names dist/, which a test run does not build.
import {
  applyMigrations,
  assertIdentifier,
  createPgDomainHandles,
  createPgLineageStore,
  createPgSearchProjection,
  createPgStoredFiles,
  createPgVisibilitySession,
  deleteStoredObjects,
  filesTableGrants,
  lineageTableGrants,
  pgHandleOf,
  RESERVE_WINDOW_SECONDS,
  renderFilesMigration,
  renderLineageMigration,
  renderSearchMigration,
  searchTableGrants,
} from "../../src/index.js";
import type { ReserveInput } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, testClock } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  billing: `files_billing_${suffix}`,
  reader: `files_reader_${suffix}`,
  search: `files_search_${suffix}`,
};
const DOMAIN_DDL = [
  "CREATE SCHEMA billing",
  "CREATE TABLE billing.invoices (id text PRIMARY KEY)",
  "CREATE TABLE billing.invoice_approvers (invoice_id text NOT NULL, user_sub text NOT NULL, revoked_at timestamptz)",
  "CREATE INDEX idx_invoice_approvers_user_sub ON billing.invoice_approvers (user_sub, invoice_id)",
];
const VISIBILITY = [
  {
    resource: "billing.invoice",
    relationships: [
      { table: "billing.invoice_approvers", resource_column: "invoice_id", subject_column: "user_sub", revoked_column: "revoked_at" },
    ],
  },
];
const FILE_TYPE = "billing.file";
const LETTER_TYPE = "billing.letter";

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(4, DOMAIN_DDL);
  dir = mkdtempSync(join(tmpdir(), "actionspace-files-"));
  writeFileSync(join(dir, "0001_search.sql"), renderSearchMigration({ embeddingWidth: 4 }));
  writeFileSync(join(dir, "0002_files.sql"), renderFilesMigration({ domain: "billing", visibility: VISIBILITY }));
  writeFileSync(join(dir, "0003_lineage.sql"), renderLineageMigration("billing", { derived: [{ resource_type: LETTER_TYPE, table: "billing.files" }] }));
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) {
    await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });
    return;
  }
  for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
  const grants = [
    ...searchTableGrants({ search: ROLES.search, domains: [{ role: ROLES.billing, resource_types: [FILE_TYPE] }] }),
    ...filesTableGrants({ runtime: ROLES.billing, read_only: ROLES.reader }, "billing.files"),
    ...lineageTableGrants({ runtime: ROLES.billing, read_only: ROLES.reader }, "billing.lineage"),
    `GRANT SELECT ON TABLE billing.invoice_approvers TO ${ROLES.billing}`,
    `GRANT SELECT ON TABLE billing.invoice_approvers TO ${ROLES.reader}`,
  ];
  writeFileSync(join(dir, "role-split.sql"), grants.map((statement) => `${statement};\n`).join(""));
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: true });
  await db.raw("INSERT INTO billing.invoices (id) VALUES ('inv-1'), ('inv-2'), ('inv-3')");
  await db.raw("INSERT INTO billing.invoice_approvers (invoice_id, user_sub) VALUES ('inv-1', 'alice'), ('inv-2', 'bob'), ('inv-3', 'bob')");
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const handles = createPgDomainHandles({
  connect: () => db.connect(),
  roleFor: ({ read_only }) => (read_only ? ROLES.reader : ROLES.billing),
});
const session = createPgVisibilitySession({ handleOf: pgHandleOf });
const projection = createPgSearchProjection({ handleOf: pgHandleOf });
const clock = testClock("2026-10-17T12:00:00Z");
const files = createPgStoredFiles({
  domain: "billing",
  handleOf: pgHandleOf,
  search: { projection, resource_type: FILE_TYPE },
  now: clock.now,
});

/** A unit as the pipeline leaves it for a capability: the domain's role, the principal and the bypass set. */
async function begin(sub: string, options: { bypass?: boolean; read_only?: boolean } = {}): Promise<UnitOfWork> {
  const unit = await handles.begin({ domain: "billing", read_only: options.read_only ?? false });
  await session.begin({ effectiveSub: sub, bypass: options.bypass ?? false, unit });
  return unit;
}

async function as<T>(sub: string, run: (unit: UnitOfWork) => Promise<T>, options: { bypass?: boolean; read_only?: boolean } = {}): Promise<T> {
  const unit = await begin(sub, options);
  try {
    const result = await run(unit);
    await unit.commit();
    return result;
  } catch (error) {
    await unit.rollback();
    throw error;
  }
}

let next = 0;
function input(over: Partial<ReserveInput> = {}): ReserveInput {
  next += 1;
  return {
    id: `file-${suffix}-${next}`,
    governing: { type: "billing.invoice", id: "inv-1" },
    object_key: newObjectKey("billing"),
    declared_content_type: "application/pdf",
    byte_size: 1024,
    filename: "Quarterly plan.pdf",
    data_class: "confidential",
    ...over,
  };
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const found = await db.raw(sql, values);
  return Number(found.rows[0]?.["n"] ?? 0);
}

describe("the rendered files migration", () => {
  it("applies through the runner as the files table under row-level security, indexed for the prune and the governing record", async () => {
    const table = await db.raw(
      "SELECT c.relrowsecurity AS bound FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'billing' AND c.relname = 'files'",
    );
    expect(table.rows[0]?.["bound"]).toBe(true);
    const found = await db.raw("SELECT indexname FROM pg_indexes WHERE schemaname = 'billing' AND tablename = 'files' ORDER BY indexname");
    expect(found.rows.map((row) => row["indexname"])).toEqual([
      "files_pkey",
      "idx_files_deleted_at",
      "idx_files_governing_resource",
      "idx_files_object_key",
      "idx_files_reserved_created_at",
    ]);
    // The visibility policy, and the derived erasure's read and delete policies the lineage migration renders for the letter type (DATA-20a).
    const policies = await db.raw("SELECT policyname, cmd FROM pg_policies WHERE schemaname = 'billing' AND tablename = 'files' ORDER BY policyname");
    expect(policies.rows).toEqual([
      { policyname: "erased_read_letter", cmd: "SELECT" },
      { policyname: "erased_removed_letter", cmd: "DELETE" },
      { policyname: "files_visible", cmd: "ALL" },
    ]);
  });
});

describe("row-level security under visibility (scenario 7)", () => {
  it("returns no row to a direct read as the domain runtime role for a principal with no relationship", async (ctx) => {
    needsRoles(ctx);
    const file = input();
    await as("alice", (unit) => files.reserve(unit, file));

    const direct = (unit: UnitOfWork) => pgHandleOf(unit).query("SELECT id, filename FROM billing.files WHERE id = $1", [file.id]);
    expect((await as("mallory", direct)).rows).toEqual([]);
    expect((await as("bob", direct)).rows).toEqual([]);
    expect(await as("mallory", (unit) => files.get(unit, file.id))).toBeUndefined();
    expect((await as("mallory", direct, { read_only: true })).rows).toEqual([]);
    expect((await as("alice", direct)).rows).toHaveLength(1);
    expect((await as("alice", direct, { read_only: true })).rows).toHaveLength(1);
    expect((await as("mallory", direct, { bypass: true })).rows).toHaveLength(1);

    // A relationship ended in place hides the file on the next statement.
    await db.raw("UPDATE billing.invoice_approvers SET revoked_at = now() WHERE invoice_id = 'inv-1' AND user_sub = 'alice'");
    try {
      expect((await as("alice", direct)).rows).toEqual([]);
    } finally {
      await db.raw("UPDATE billing.invoice_approvers SET revoked_at = NULL WHERE invoice_id = 'inv-1' AND user_sub = 'alice'");
    }
  });

  it("refuses a reserve, a confirm and an erase under a record the principal is not related to", async (ctx) => {
    needsRoles(ctx);
    await expect(as("mallory", (unit) => files.reserve(unit, input()))).rejects.toThrow(/row-level security/);
    await expect(as("alice", (unit) => files.reserve(unit, input({ governing: { type: "billing.invoice", id: "inv-2" } })))).rejects.toThrow(
      /row-level security/,
    );
    const file = input();
    await as("alice", (unit) => files.reserve(unit, file));
    expect(await as("mallory", (unit) => files.confirm(unit, file.id, { state: "ready", sniffed_content_type: "application/pdf" }))).toBeUndefined();
    expect(await as("mallory", (unit) => files.erase(unit, { id: file.id }))).toEqual({ erased: 0, object_keys: [] });
    expect(await count("SELECT count(*)::int AS n FROM billing.files WHERE id = $1 AND state = 'reserved'", [file.id])).toBe(1);
  });
});

describe("the files table grants", () => {
  it("refuse the runtime role a row inserted already ready", async (ctx) => {
    needsRoles(ctx);
    const sql = `INSERT INTO billing.files
        (id, governing_resource_type, governing_resource_id, object_key, declared_content_type, byte_size, filename, data_class, state)
      VALUES ('file-direct', 'billing.invoice', 'inv-1', $1, 'application/pdf', 1024, 'direct.pdf', 'confidential', 'ready')`;
    await expect(as("alice", (unit) => pgHandleOf(unit).query(sql, [newObjectKey("billing")]))).rejects.toThrow(/permission denied/);
  });
});

describe("the state queries", () => {
  it("move a file through its two phases, and a link-issuing read takes a ready row that is not soft-deleted alone", async (ctx) => {
    needsRoles(ctx);
    const file = input();
    const reserved = await as("alice", (unit) => files.reserve(unit, file));
    expect(reserved).toMatchObject({ id: file.id, state: "reserved", sniffed_content_type: null, byte_size: 1024, deleted_at: null });
    expect(await as("alice", (unit) => files.forLink(unit, file.id))).toBeUndefined();

    const quarantined = await as("alice", (unit) => files.confirm(unit, file.id, { state: "quarantined", sniffed_content_type: "application/pdf" }));
    expect(quarantined?.state).toBe("quarantined");
    expect(await as("alice", (unit) => files.confirm(unit, file.id, { state: "ready", sniffed_content_type: "application/pdf" }))).toBeUndefined();
    expect(await as("alice", (unit) => files.forLink(unit, file.id))).toBeUndefined();

    const ready = await as("alice", (unit) => files.mark(unit, file.id, "ready"));
    expect(ready?.state).toBe("ready");
    expect(ready!.updated_at.getTime()).toBeGreaterThan(reserved.updated_at.getTime());
    expect(await as("alice", (unit) => files.forLink(unit, file.id))).toMatchObject({ id: file.id, sniffed_content_type: "application/pdf" });

    expect(await as("alice", (unit) => files.softDelete(unit, { id: file.id }))).toBe(1);
    expect(await as("alice", (unit) => files.forLink(unit, file.id))).toBeUndefined();
    expect(await as("alice", (unit) => files.get(unit, file.id))).toBeUndefined();
    expect(await as("alice", (unit) => files.softDelete(unit, { id: file.id }))).toBe(0);
    expect(await as("alice", (unit) => files.mark(unit, file.id, "blocked"))).toBeUndefined();
  });

  it("rejects a mismatch and blocks an infected file, neither of which a link-issuing read takes", async (ctx) => {
    needsRoles(ctx);
    const rejected = input();
    const blocked = input();
    await as("alice", async (unit) => {
      await files.reserve(unit, rejected);
      await files.reserve(unit, blocked);
    });
    expect(await as("alice", (unit) => files.confirm(unit, rejected.id, { state: "rejected", sniffed_content_type: "text/html" }))).toMatchObject({
      state: "rejected",
      sniffed_content_type: "text/html",
    });
    await as("alice", (unit) => files.confirm(unit, blocked.id, { state: "quarantined", sniffed_content_type: "application/pdf" }));
    expect((await as("alice", (unit) => files.mark(unit, blocked.id, "blocked")))?.state).toBe("blocked");
    for (const id of [rejected.id, blocked.id]) expect(await as("alice", (unit) => files.forLink(unit, id))).toBeUndefined();
  });

  it("list one record's files in the states asked, a page at a time, and the quarantined ones a drain sends again", async (ctx) => {
    needsRoles(ctx);
    const governing = { type: "billing.invoice", id: "inv-3" };
    const made = [input({ governing }), input({ governing }), input({ governing })];
    await as("bob", async (unit) => {
      for (const file of made) await files.reserve(unit, file);
    });
    const [first, second] = made as [ReserveInput, ReserveInput, ReserveInput];
    await as("bob", (unit) => files.confirm(unit, first.id, { state: "quarantined", sniffed_content_type: "application/pdf" }));
    await as("bob", (unit) => files.confirm(unit, second.id, { state: "quarantined", sniffed_content_type: "application/pdf" }));

    const confirmed = await as("bob", (unit) => files.list(unit, governing, { states: ["quarantined", "ready"], limit: 1, offset: 1 }));
    expect(confirmed.total).toBe(2);
    expect(confirmed.rows.map((row) => row.id)).toEqual([second.id]);
    // Row-level security: alice is no approver of inv-3.
    expect((await as("alice", (unit) => files.list(unit, governing, { states: ["quarantined"], limit: 10, offset: 0 }))).total).toBe(0);
    await expect(as("bob", (unit) => files.list(unit, governing, { states: [], limit: 10, offset: 0 }))).rejects.toThrow(/at least one of the states/);

    // The drain reads under the bypass, across every governing record, oldest first.
    const waiting = await as("svc", (unit) => files.quarantined(unit, { older_than_seconds: 0, limit: 100 }), { bypass: true });
    const ids = waiting.map((row) => row.id);
    expect(ids.indexOf(first.id)).toBeLessThan(ids.indexOf(second.id));
    expect(await as("svc", (unit) => files.quarantined(unit, { older_than_seconds: 3600, limit: 100 }), { bypass: true })).toEqual([]);
  });
});

describe("the erasure", () => {
  async function entries(id: string): Promise<number> {
    return count("SELECT count(*)::int AS n FROM search.search_entries WHERE resource_type = $1 AND row_id = $2", [FILE_TYPE, id]);
  }

  async function projected(unit: UnitOfWork, id: string): Promise<void> {
    await projection.project(unit, {
      resource_type: FILE_TYPE,
      row_id: id,
      governing_resource: { type: "billing.invoice", id: "inv-2" },
      data_class: "confidential",
      title: "Quarterly plan.pdf",
      card_text: "Quarterly plan.pdf, attached to invoice inv-2",
      deep_link: `/billing/invoices/inv-2/files/${id}`,
      source_updated_at: new Date("2026-10-01T00:00:00Z"),
    });
  }

  it("removes the file rows and their search entries in the caller's transaction, and answers the keys whose objects go after it", async (ctx) => {
    needsRoles(ctx);
    const first = input({ governing: { type: "billing.invoice", id: "inv-2" } });
    const second = input({ governing: { type: "billing.invoice", id: "inv-2" } });
    await as("bob", async (unit) => {
      for (const file of [first, second]) {
        await files.reserve(unit, file);
        await projected(unit, file.id);
      }
    });
    expect(await entries(first.id)).toBe(1);

    // Rolled back with the record's own write, nothing goes.
    const unit = await begin("bob");
    expect(await files.erase(unit, { governing: { type: "billing.invoice", id: "inv-2" } })).toMatchObject({ erased: 2 });
    await unit.rollback();
    expect(await count("SELECT count(*)::int AS n FROM billing.files WHERE id = ANY($1)", [[first.id, second.id]])).toBe(2);
    expect(await entries(first.id)).toBe(1);

    const erased = await as("bob", (tx) => files.erase(tx, { governing: { type: "billing.invoice", id: "inv-2" } }));
    expect(erased.erased).toBe(2);
    expect([...erased.object_keys].sort()).toEqual([first.object_key, second.object_key].sort());
    expect(await count("SELECT count(*)::int AS n FROM billing.files WHERE id = ANY($1)", [[first.id, second.id]])).toBe(0);
    expect(await entries(first.id)).toBe(0);
    expect(await entries(second.id)).toBe(0);
  });

  it("takes a soft-deleted file's search entries with its soft delete", async (ctx) => {
    needsRoles(ctx);
    const file = input({ governing: { type: "billing.invoice", id: "inv-2" } });
    await as("bob", async (unit) => {
      await files.reserve(unit, file);
      await projected(unit, file.id);
    });
    expect(await as("bob", (unit) => files.softDelete(unit, { governing: { type: "billing.invoice", id: "inv-2" } }))).toBe(1);
    expect(await entries(file.id)).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM billing.files WHERE id = $1 AND deleted_at IS NOT NULL", [file.id])).toBe(1);
  });
});

describe("the prune (scenario 5, the helper's part)", () => {
  const SERVICE = "svc-billing-prune";
  const RETENTION = 30 * 24 * 60 * 60;

  it("refuses to walk a table row-level security binds without the visibility bypass", async (ctx) => {
    needsRoles(ctx);
    const options = { store: createFakeObjectStore(), logger: captureLogger(), soft_deleted_retention_seconds: RETENTION };
    await expect(as(SERVICE, (unit) => files.prune(unit, options))).rejects.toThrow(/visibility bypass/);
  });

  it("removes an expired reservation and its object, an old orphan and a soft-deleted row past retention, and marks a vanished object missing", async (ctx) => {
    needsRoles(ctx);
    await db.raw("DELETE FROM billing.files");
    const store = createFakeObjectStore({ now: clock.now });
    const logger = captureLogger();
    const bytes = new Uint8Array([37, 80, 68, 70, 45]);

    const expired = input();
    const fresh = input();
    const vanished = input();
    const kept = input();
    const retired = input();
    const orphan = newObjectKey("billing");
    const elsewhere = newObjectKey("purchasing");
    for (const key of [expired.object_key, fresh.object_key, kept.object_key, retired.object_key, orphan, elsewhere]) store.seed(key, bytes);
    await as("alice", async (unit) => {
      for (const file of [expired, fresh, vanished, kept, retired]) await files.reserve(unit, file);
      for (const file of [vanished, kept, retired]) await files.confirm(unit, file.id, { state: "ready", sniffed_content_type: "application/pdf" });
      await files.softDelete(unit, { id: retired.id });
    });
    await db.raw("UPDATE billing.files SET created_at = now() - make_interval(secs => $2::int) WHERE id = $1", [expired.id, RESERVE_WINDOW_SECONDS + 60]);
    await db.raw("UPDATE billing.files SET deleted_at = now() - make_interval(secs => $2::int) WHERE id = $1", [retired.id, RETENTION + 60]);
    // The objects above are now older than the window; one uploaded since is not.
    clock.advance(RESERVE_WINDOW_SECONDS + 60);
    const young = newObjectKey("billing");
    store.seed(young, bytes);

    const report = await as(
      SERVICE,
      (unit) => files.prune(unit, { store, logger, soft_deleted_retention_seconds: RETENTION, page_size: 2, batch_size: 1 }),
      { bypass: true },
    );
    expect(report).toMatchObject({ expired: 1, retention_ended: 1, orphaned: 1, missing: [vanished.id] });
    expect([...report.object_keys].sort()).toEqual([expired.object_key, retired.object_key, orphan].sort());

    // The objects go once the unit has committed.
    await deleteStoredObjects(store, report.object_keys);
    expect(store.keys().sort()).toEqual([elsewhere, fresh.object_key, kept.object_key, young].sort());

    const rows = await db.raw("SELECT id, state FROM billing.files ORDER BY id");
    expect(Object.fromEntries(rows.rows.map((row) => [row["id"], row["state"]]))).toEqual({
      [fresh.id]: "reserved",
      [vanished.id]: "missing",
      [kept.id]: "ready",
    });

    const lines = logger.events("stored_file_missing");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "error", uncatalogued: false, fields: { file_id: vanished.id } });
    const logged = JSON.stringify(logger.lines);
    for (const secret of [vanished.object_key, vanished.filename, expired.object_key, orphan]) expect(logged).not.toContain(secret);

    // A second run finds nothing more: the missing row stays, logged once.
    const again = await as(SERVICE, (unit) => files.prune(unit, { store, logger, soft_deleted_retention_seconds: RETENTION }), { bypass: true });
    expect(again).toEqual({ expired: 0, retention_ended: 0, orphaned: 0, missing: [], object_keys: [] });
    expect(logger.events("stored_file_missing")).toHaveLength(1);
  });

  it("walks past a truncated listing page that carries no key, marking nothing missing on it", async (ctx) => {
    needsRoles(ctx);
    await db.raw("DELETE FROM billing.files");
    const fake = createFakeObjectStore({ now: clock.now });
    let calls = 0;
    // A store may answer a truncated page with no key in it (delete markers under a versioned prefix).
    const store = { ...fake, list: async (prefix: string, page?: { after?: string; limit?: number }) => (calls++ === 0 ? { objects: [], after: "" } : fake.list(prefix, page)) };
    const logger = captureLogger();
    const kept = input();
    const orphan = newObjectKey("billing");
    fake.seed(kept.object_key, new Uint8Array([1]));
    fake.seed(orphan, new Uint8Array([1]));
    await as("alice", async (unit) => {
      await files.reserve(unit, kept);
      await files.confirm(unit, kept.id, { state: "ready", sniffed_content_type: "application/pdf" });
    });
    clock.advance(RESERVE_WINDOW_SECONDS + 60);

    const report = await as(SERVICE, (unit) => files.prune(unit, { store, logger, soft_deleted_retention_seconds: RETENTION }), { bypass: true });
    expect(report).toMatchObject({ orphaned: 1, missing: [], object_keys: [orphan] });
    expect(calls).toBe(2);
    expect(logger.events("stored_file_missing")).toEqual([]);
  });
});

describe("a generated document (DATA-26)", () => {
  const lineage = createPgLineageStore({ handleOf: pgHandleOf });
  const registry = new Registry();
  // The invoice is one of the app's records, so a letter may be derived from it.
  registry.define({
    name: "read_invoice",
    title: "Read an invoice",
    summary: "Read one invoice.",
    required_scope: "billing:read",
    side_effects: ["read"],
    data_class: "confidential",
    resource_type: "billing.invoice",
    surfaces: ["job"],
    input: z.strictObject({}),
    output: z.object({}),
    handler: async () => ({}),
  } as Capability<z.ZodType, z.ZodType>);
  const template = defineDocumentTemplate({
    name: "invoice_letter",
    file_kind: { name: "invoice_letter", resource_type: "billing.invoice", max_bytes: 64 * 1024, scan: SERVER_RENDERED_SCAN, data_class: "confidential" },
    slots: { invoice: { kind: "recorded", field: "id" }, body: { kind: "external" } },
    render: (s) => html`<!doctype html><html><body><h1>Invoice ${s.invoice}</h1>${s.body}</body></html>`,
  });
  const store = createFakeObjectStore({ now: clock.now });
  const documents = defineGeneratedDocuments(registry, {
    domain: "billing",
    resource_type: LETTER_TYPE,
    data_class: "confidential",
    files,
    store,
    lineage,
    fetch: (url, init) => store.fetch(url, init),
    logger: captureLogger(),
    object_deletion: (key) => ({ provider: "object_store", target: key, idempotency_key: `delete_${key}` }),
  });
  const fill = { invoice: { source: { resource_type: "billing.invoice", id: "inv-1" }, record: { id: "inv-1" } }, body: '"><img src=x onerror=alert(1)>' };
  const generate = (unit: UnitOfWork) =>
    documents.generate({ db: unit.handle, lineage: [{ resource_type: "billing.invoice", id: "inv-3" }] }, template, { governing_id: "inv-1", fill });
  const lineageOf = async (id: string) =>
    (await db.raw("SELECT source_type, source_id FROM billing.lineage WHERE record_type = $1 AND record_id = $2 ORDER BY source_id", [LETTER_TYPE, id])).rows;

  it("writes the object under a fresh key and the row ready after the server's sniff, with no upload link or scan, and lineage rows to its sources", async (ctx) => {
    needsRoles(ctx);
    await db.raw("DELETE FROM billing.files");
    const { file_id } = await as("alice", (unit) => generate(unit));
    const row = (await db.raw("SELECT * FROM billing.files WHERE id = $1", [file_id])).rows[0];
    expect(row).toMatchObject({ state: "ready", declared_content_type: "text/html", sniffed_content_type: "text/html", governing_resource_id: "inv-1", data_class: "confidential" });
    const key = row?.["object_key"] as string;
    expect(key).toMatch(/^billing\/[a-z2-7]{26}$/);
    const stored = await store.readRange(key, { offset: 0, length: 64 * 1024 });
    expect(sniffContentType(stored as Uint8Array)).toBe("text/html");
    expect(new TextDecoder().decode(stored as Uint8Array)).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
    expect(Number(row?.["byte_size"])).toBe(stored?.length);
    expect(await lineageOf(file_id)).toEqual([
      { source_type: "billing.invoice", source_id: "inv-1" },
      { source_type: "billing.invoice", source_id: "inv-3" },
    ]);
    // A principal not on the invoice reaches neither the file nor its lineage.
    const seen = await as("carol", async (unit) => ({
      files: (await pgHandleOf(unit).query("SELECT id FROM billing.files WHERE id = $1", [file_id])).rows.length,
      lineage: (await pgHandleOf(unit).query("SELECT record_id FROM billing.lineage WHERE record_id = $1", [file_id])).rows.length,
    }));
    expect(seen).toEqual({ files: 0, lineage: 0 });
  });

  it("leaves an orphan object when its unit rolls back, which the files prune removes", async (ctx) => {
    needsRoles(ctx);
    await db.raw("DELETE FROM billing.lineage");
    await db.raw("DELETE FROM billing.files");
    for (const key of store.keys()) await store.delete(key);
    const unit = await begin("alice");
    let file_id: string;
    try {
      ({ file_id } = await generate(unit));
    } finally {
      await unit.rollback();
    }
    expect(await count("SELECT count(*)::int AS n FROM billing.files WHERE id = $1", [file_id])).toBe(0);
    expect(await lineageOf(file_id)).toEqual([]);
    const [orphan] = store.keys();
    expect(orphan).toBeDefined();
    clock.advance(RESERVE_WINDOW_SECONDS + 60);
    const report = await as(
      "svc-billing-prune",
      (u) => files.prune(u, { store, logger: captureLogger(), soft_deleted_retention_seconds: 30 * 24 * 60 * 60 }),
      { bypass: true },
    );
    expect(report).toMatchObject({ orphaned: 1, object_keys: [orphan] });
    await deleteStoredObjects(store, report.object_keys);
    expect(store.keys()).toEqual([]);
  });

  it("is removed by its type's remover from an erased source, the row in the caller's unit and the object's deletion staged", async (ctx) => {
    needsRoles(ctx);
    expect(registry.derivedType(LETTER_TYPE)).toEqual({ domain: "billing", resource_type: LETTER_TYPE, data_class: "confidential", generated_document: true });
    const { file_id } = await as("alice", (unit) => generate(unit));
    const key = String((await db.raw("SELECT object_key FROM billing.files WHERE id = $1", [file_id])).rows[0]?.["object_key"]);
    const dispatched: ExternalEffect[] = [];
    const removed = await as("alice", (unit) =>
      removeDerived(
        { db: unit.handle, lineage: [], dispatch: async (effect: ExternalEffect) => void dispatched.push(effect) } as unknown as InvocationContext,
        { registry, store: lineage, domain: "billing", erased: [{ resource_type: "billing.invoice", id: "inv-3" }] },
      ),
    );
    expect(removed).toEqual([{ resource_type: LETTER_TYPE, removed: 1 }]);
    expect(await count("SELECT count(*)::int AS n FROM billing.files WHERE id = $1", [file_id])).toBe(0);
    expect(await lineageOf(file_id)).toEqual([]);
    expect(dispatched).toEqual([{ provider: "object_store", target: key, idempotency_key: `delete_${key}` }]);
    expect(store.keys()).toContain(key);
  });
});
