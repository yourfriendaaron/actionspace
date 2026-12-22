/**
 * The search domain's tables on a real server: the rendered migration applied
 * by the runner from a migrations directory, `searchTableGrants` under created
 * roles, and `project` with its removals inside a domain's unit of work beside
 * the record's own write.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import type { UnitOfWork } from "@yourfriendaaron/capability";
import {
  applyMigrations,
  assertIdentifier,
  createPgDomainHandles,
  createPgSearchProjection,
  pgHandleOf,
  renderSearchMigration,
  searchTableGrants,
} from "../../src/index.js";
import type { SearchProjection } from "../../src/index.js";
// The pipeline's side of the report, which the package's entry does not export.
import { openUnitWatches } from "../../../capability/src/unit-watch.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, queryAs } from "./support.js";

const WIDTH = 4;
const suffix = randomBytes(4).toString("hex");
const ROLES = {
  contacts: `search_contacts_${suffix}`,
  billing: `search_billing_${suffix}`,
  search: `search_reader_${suffix}`,
  /** A domain runtime role the search grants do not name. */
  clinical: `search_clinical_${suffix}`,
};
const DOMAIN_DDL = [
  "CREATE SCHEMA contacts",
  "CREATE TABLE contacts.people (id text PRIMARY KEY, name text NOT NULL)",
  "CREATE SCHEMA clinical",
  "CREATE TABLE clinical.sites (id text PRIMARY KEY, name text NOT NULL)",
];
const DENIED = /permission denied/;

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

const DOMAINS = [
  { role: ROLES.contacts, resource_types: ["contacts.person"] },
  { role: ROLES.billing, resource_types: ["billing.invoice"] },
];

/** The runner applies the numbered file once and `role-split.sql` on every run. */
function migrate(): Promise<unknown> {
  return applyMigrations(db.client, { app: "fixture", dir, roleSplit: rolesMade });
}

beforeAll(async () => {
  db = await createPooledDb(4, DOMAIN_DDL);
  dir = mkdtempSync(join(tmpdir(), "actionspace-search-"));
  writeFileSync(join(dir, "0001_search.sql"), renderSearchMigration({ embeddingWidth: WIDTH }));
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) {
    await migrate();
    return;
  }
  for (const name of Object.values(ROLES)) {
    const role = assertIdentifier(name, "role");
    await db.raw(`CREATE ROLE ${role} NOLOGIN`);
  }
  const grants = searchTableGrants({ search: ROLES.search, domains: DOMAINS });
  writeFileSync(join(dir, "role-split.sql"), grants.map((statement) => `${statement};\n`).join(""));
  await migrate();
  const contacts = assertIdentifier(ROLES.contacts, "role");
  const clinical = assertIdentifier(ROLES.clinical, "role");
  await db.raw(`GRANT USAGE ON SCHEMA contacts TO ${contacts}`);
  await db.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE contacts.people TO ${contacts}`);
  await db.raw(`GRANT USAGE ON SCHEMA clinical TO ${clinical}`);
  await db.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE clinical.sites TO ${clinical}`);
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

/** Watches the unit carrying `handle` as the pipeline does; the reading answers whether a search write was reported. */
function searchWritten(handle: unknown): (() => boolean) | undefined {
  const read = openUnitWatches(handle, {});
  return typeof read === "function" ? () => read().search_written : undefined;
}

const handles = createPgDomainHandles({
  connect: () => db.connect(),
  roleFor: ({ domain }) => ROLES[domain as keyof typeof ROLES],
});
const search = createPgSearchProjection({ handleOf: pgHandleOf, now: () => new Date("2026-03-01T00:00:00Z") });

function begin(domain: keyof typeof ROLES = "contacts"): Promise<UnitOfWork> {
  return handles.begin({ domain, read_only: false });
}

function person(id: string, over: Partial<SearchProjection> = {}): SearchProjection {
  return {
    resource_type: "contacts.person",
    row_id: id,
    data_class: "confidential",
    title: "Ada Lovelace",
    card_text: "Ada Lovelace, partner at Analytical Engines, London",
    render_data: { firm: "Analytical Engines" },
    deep_link: `/contacts/people/${id}`,
    shared_keys: [
      { key_kind: "email", normalised_value: "ada@engines.example" },
      { key_kind: "email_domain", normalised_value: "engines.example" },
    ],
    source_updated_at: new Date("2026-02-01T00:00:00Z"),
    ...over,
  };
}

/** The record's own write and its projection, in one unit. */
async function write(id: string, over: Partial<SearchProjection> = {}): Promise<void> {
  const unit = await begin();
  await pgHandleOf(unit).query("INSERT INTO contacts.people (id, name) VALUES ($1, $2)", [id, "Ada Lovelace"]);
  await search.project(unit, person(id, over));
  await unit.commit();
}

async function entries(id: string): Promise<Record<string, unknown>[]> {
  const found = await db.raw(
    `SELECT chunk, title, card_text, data_class, render_data, deep_link, model_id, source_updated_at, deleted_at,
            governing_resource_type, governing_resource_id, embedding IS NOT NULL AS embedded
       FROM search.search_entries WHERE resource_type = 'contacts.person' AND row_id = $1 ORDER BY chunk`,
    [id],
  );
  return found.rows;
}

async function sharedKeys(id: string): Promise<string[]> {
  const found = await db.raw(
    `SELECT k.key_kind || '=' || k.normalised_value AS key
       FROM search.shared_keys k JOIN search.search_entries e ON e.id = k.search_entry_id
      WHERE e.row_id = $1 ORDER BY 1`,
    [id],
  );
  return found.rows.map((row) => String(row["key"]));
}

async function people(id: string): Promise<number> {
  const found = await db.raw("SELECT id FROM contacts.people WHERE id = $1", [id]);
  return found.rows.length;
}

async function embed(id: string): Promise<void> {
  await db.raw(
    "UPDATE search.search_entries SET embedding = '[1,0,0,0]'::vector, model_id = 'test-embedder-1' WHERE row_id = $1",
    [id],
  );
}

describe("the rendered search migration", () => {
  it("creates the search schema, the search table with its embedding column, and the shared-keys table", async () => {
    const columns = await db.raw(
      `SELECT c.relname AS "table", a.attname AS "column", format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'search' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY c.relname, a.attnum`,
    );
    const shape = (table: string): string[] =>
      columns.rows
        .filter((row) => row["table"] === table)
        .map((row) => `${String(row["column"])} ${String(row["type"])}${row["required"] === true ? " not null" : ""}`);
    expect(shape("search_entries")).toEqual([
      "id bigint not null",
      "resource_type text not null",
      "row_id text not null",
      "chunk integer not null",
      "governing_resource_type text",
      "governing_resource_id text",
      "data_class text not null",
      "title text not null",
      "card_text text not null",
      "render_data jsonb not null",
      "deep_link text not null",
      "keyword_vector tsvector",
      `embedding vector(${WIDTH})`,
      "model_id text",
      "source_updated_at timestamp with time zone not null",
      "deleted_at timestamp with time zone",
      "created_at timestamp with time zone not null",
      "updated_at timestamp with time zone not null",
    ]);
    expect(shape("shared_keys")).toEqual([
      "key_kind text not null",
      "normalised_value text not null",
      "search_entry_id bigint not null",
    ]);
  });

  it("indexes the keyword leg and its newest matches, the vector leg, what the embedding fill reads, the shared-key lookup and the foreign key", async () => {
    const found = await db.raw("SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'search' ORDER BY indexname");
    const defs = new Map(found.rows.map((row) => [String(row["indexname"]), String(row["indexdef"])]));
    expect([...defs.keys()]).toEqual([
      "idx_resource_types_owner_role",
      "idx_search_entries_embedding",
      "idx_search_entries_governing_resource",
      "idx_search_entries_keyword_vector",
      "idx_search_entries_model_id",
      "idx_search_entries_recency",
      "idx_search_entries_resource_type_row_id_chunk",
      "idx_search_entries_title",
      "idx_shared_keys_search_entry_id",
      "resource_types_pkey",
      "search_entries_pkey",
      "shared_keys_pkey",
    ]);
    expect(defs.get("idx_search_entries_keyword_vector")).toContain("USING gin (keyword_vector)");
    expect(defs.get("idx_search_entries_title")).toContain("USING gin (title gin_trgm_ops)");
    expect(defs.get("shared_keys_pkey")).toContain("(key_kind, normalised_value, search_entry_id)");
    expect(defs.get("idx_shared_keys_search_entry_id")).toContain("(search_entry_id)");
    expect(defs.get("idx_search_entries_embedding")).toContain("USING hnsw (embedding vector_cosine_ops)");
    expect(defs.get("idx_search_entries_model_id")).toContain("(model_id, resource_type)");
    expect(defs.get("idx_search_entries_recency")).toContain("(resource_type, source_updated_at, id)");
  });

  it("applies under a migration owner that is no superuser where the host has enabled the extensions", async (ctx) => {
    needsRoles(ctx);
    const owner = queryAs(() => db.connect(), ROLES.contacts);
    await expect(owner.query("CREATE EXTENSION IF NOT EXISTS vector")).resolves.toBeDefined();
    await expect(owner.query("CREATE EXTENSION IF NOT EXISTS pg_trgm")).resolves.toBeDefined();
  });

  it("refuses an embedding of another width", async () => {
    await expect(
      db.raw(
        `INSERT INTO search.search_entries (resource_type, row_id, data_class, title, card_text, deep_link, source_updated_at, embedding, model_id)
         VALUES ('contacts.person', 'wide', 'internal', 't', 'c', '/', now(), '[1,0]'::vector, 'm')`,
      ),
    ).rejects.toThrow(/expected 4 dimensions/);
  });
});

describe("searchTableGrants", () => {
  it("give each domain runtime role exactly what project and its removals run", async (ctx) => {
    needsRoles(ctx);
    const held = async (role: string): Promise<string[]> => {
      const found = await db.raw(
        `SELECT table_name || ': ' || privilege_type AS held FROM information_schema.table_privileges
          WHERE table_schema = 'search' AND grantee = $1
         UNION ALL
         SELECT table_name || ': ' || privilege_type || ' (' || string_agg(column_name::text, ', ' ORDER BY ordinal_position) || ')'
           FROM (SELECT p.*, c.ordinal_position FROM information_schema.column_privileges p
                   JOIN information_schema.columns c USING (table_schema, table_name, column_name)
                  WHERE p.table_schema = 'search' AND p.grantee = $1
                    AND NOT EXISTS (SELECT 1 FROM information_schema.table_privileges t
                                     WHERE t.table_schema = p.table_schema AND t.table_name = p.table_name
                                       AND t.grantee = p.grantee AND t.privilege_type = p.privilege_type)) narrowed
          GROUP BY table_name, privilege_type
          ORDER BY 1`,
        [role],
      );
      return found.rows.map((row) => String(row["held"]));
    };
    const domain = [
      "resource_types: SELECT (resource_type, owner_role)",
      "search_entries: DELETE",
      "search_entries: INSERT (resource_type, row_id, chunk, governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at)",
      "search_entries: SELECT (id, resource_type, row_id, chunk)",
      "search_entries: UPDATE (governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at, deleted_at)",
      "shared_keys: DELETE",
      "shared_keys: INSERT",
      "shared_keys: SELECT (search_entry_id)",
    ];
    await expect(held(ROLES.contacts)).resolves.toEqual(domain);
    await expect(held(ROLES.billing)).resolves.toEqual(domain);
    await expect(held(ROLES.search)).resolves.toEqual([
      "resource_types: SELECT",
      "search_entries: SELECT",
      "search_entries_read: SELECT",
      "shared_keys: SELECT",
      "shared_keys_read: SELECT",
    ]);
    await expect(held(ROLES.clinical)).resolves.toEqual([]);
  });

  it("let a domain read no card and write no embedding, and the search role write nothing", async (ctx) => {
    needsRoles(ctx);
    await write("grants-1");
    const domain = queryAs(() => db.connect(), ROLES.contacts);
    await expect(domain.query("SELECT card_text FROM search.search_entries")).rejects.toThrow(DENIED);
    await expect(domain.query("SELECT normalised_value FROM search.shared_keys")).rejects.toThrow(DENIED);
    await expect(
      domain.query("UPDATE search.search_entries SET embedding = NULL, model_id = NULL WHERE row_id = 'grants-1'"),
    ).rejects.toThrow(DENIED);
    await expect(domain.query("TRUNCATE search.search_entries CASCADE")).rejects.toThrow(DENIED);

    const reader = queryAs(() => db.connect(), ROLES.search);
    const read = await reader.query("SELECT card_text FROM search.search_entries WHERE row_id = 'grants-1'");
    expect(read.rows).toHaveLength(1);
    await expect(reader.query("SELECT key_kind FROM search.shared_keys")).resolves.toBeDefined();
    await expect(reader.query("UPDATE search.search_entries SET deleted_at = now()")).rejects.toThrow(DENIED);
    await expect(reader.query("DELETE FROM search.shared_keys")).rejects.toThrow(DENIED);
    await expect(reader.query("SELECT name FROM contacts.people")).rejects.toThrow(DENIED);
  });

  it("refuse a role without them, and its record's write rolls back with the failed project", async (ctx) => {
    needsRoles(ctx);
    const unit = await begin("clinical");
    await pgHandleOf(unit).query("INSERT INTO clinical.sites (id, name) VALUES ('site-1', 'Ward 4')");
    await expect(
      search.project(unit, person("site-1", { resource_type: "clinical.site", shared_keys: [] })),
    ).rejects.toThrow(DENIED);
    // PostgreSQL has aborted the transaction: a caller that swallowed the failure commits nothing, and is told so.
    await expect(unit.commit()).rejects.toThrow("rolled the transaction back at COMMIT");
    const sites = await db.raw("SELECT id FROM clinical.sites");
    expect(sites.rows).toEqual([]);
    const found = await db.raw("SELECT id FROM search.search_entries WHERE resource_type = 'clinical.site'");
    expect(found.rows).toEqual([]);
  });
});

describe("row-level security between two granted domains", () => {
  const RLS_ENTRIES = /new row violates row-level security policy for table "search_entries"/;
  const RLS_KEYS = /new row violates row-level security policy for table "shared_keys"/;
  const invoice = (id: string, over: Partial<SearchProjection> = {}): SearchProjection =>
    person(id, {
      resource_type: "billing.invoice",
      title: "Invoice 7",
      deep_link: `/billing/invoices/${id}`,
      shared_keys: [{ key_kind: "email", normalised_value: "pay@acme.example" }],
      ...over,
    });
  const contacts = () => queryAs(() => db.connect(), ROLES.contacts);
  let invoiceEntry: unknown;

  async function failure(run: Promise<unknown>): Promise<string> {
    return run.then(
      () => "no failure",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
  }

  /** Billing's record as the database holds it, read past every policy. */
  async function invoiceRow(): Promise<Record<string, unknown>[]> {
    const found = await db.raw(
      `SELECT e.title, e.deleted_at, e.governing_resource_type, k.key_kind, k.normalised_value
         FROM search.search_entries e LEFT JOIN search.shared_keys k ON k.search_entry_id = e.id
        WHERE e.resource_type = 'billing.invoice' AND e.row_id = 'inv-1'`,
    );
    return found.rows;
  }
  const INTACT = [
    { title: "Invoice 7", deleted_at: null, governing_resource_type: null, key_kind: "email", normalised_value: "pay@acme.example" },
  ];

  beforeAll(async () => {
    if (!rolesMade) return;
    const unit = await begin("billing");
    await search.project(unit, invoice("inv-1"));
    await unit.commit();
    await write("rls-own");
    const found = await db.raw("SELECT id FROM search.search_entries WHERE resource_type = 'billing.invoice' AND row_id = 'inv-1'");
    invoiceEntry = found.rows[0]?.["id"];
  });

  it("binds every runtime role: enabled and unforced on the three tables, with no policy the constant true", async () => {
    const tables = await db.raw(
      `SELECT c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'search' AND c.relkind = 'r' ORDER BY 1`,
    );
    expect(tables.rows).toEqual([
      { name: "resource_types", enabled: true, forced: false },
      { name: "search_entries", enabled: true, forced: false },
      { name: "shared_keys", enabled: true, forced: false },
    ]);
    const policies = await db.raw(
      "SELECT policyname, cmd, permissive, qual, with_check FROM pg_policies WHERE schemaname = 'search' ORDER BY policyname",
    );
    expect(policies.rows.map((row) => `${String(row["policyname"])} ${String(row["cmd"])} ${String(row["permissive"])}`)).toEqual([
      "resource_types_owner SELECT PERMISSIVE",
      "search_entries_fill UPDATE PERMISSIVE",
      "search_entries_owner ALL PERMISSIVE",
      "search_entries_reader SELECT PERMISSIVE",
      "shared_keys_owner ALL PERMISSIVE",
      "shared_keys_reader SELECT PERMISSIVE",
    ]);
    for (const row of policies.rows) {
      expect(String(row["qual"])).toMatch(/CURRENT_USER/i);
      if (row["cmd"] === "ALL") expect(String(row["with_check"])).toMatch(/owner_role = CURRENT_USER/i);
    }
    const indexed = await db.raw("SELECT indexdef FROM pg_indexes WHERE schemaname = 'search' AND tablename = 'resource_types' ORDER BY indexname");
    expect(indexed.rows.map((row) => String(row["indexdef"]).replace(/^.* USING /, ""))).toEqual(["btree (owner_role)", "btree (resource_type)"]);
  });

  it("shows a domain role its own resource types and entries, and none of another domain's", async (ctx) => {
    needsRoles(ctx);
    const types = await contacts().query("SELECT resource_type FROM search.resource_types");
    expect(types.rows).toEqual([{ resource_type: "contacts.person" }]);
    const seen = await contacts().query("SELECT DISTINCT resource_type FROM search.search_entries");
    expect(seen.rows).toEqual([{ resource_type: "contacts.person" }]);
    const located = await contacts().query(
      "SELECT id, resource_type, row_id, chunk FROM search.search_entries WHERE resource_type = 'billing.invoice'",
    );
    expect(located.rows).toEqual([]);
    const byId = await contacts().query("SELECT id FROM search.search_entries WHERE id = $1", [invoiceEntry]);
    expect(byId.rows).toEqual([]);
  });

  it("lets a domain role update and delete no entry another domain wrote: each affects zero rows", async (ctx) => {
    needsRoles(ctx);
    const updated = await contacts().query(
      `UPDATE search.search_entries
          SET deleted_at = now(), title = 'Forged', governing_resource_type = 'contacts.firm', governing_resource_id = 'firm-1'
        WHERE resource_type = 'billing.invoice' RETURNING id`,
    );
    expect(updated.rows).toEqual([]);
    const byId = await contacts().query("UPDATE search.search_entries SET deleted_at = now() WHERE id = $1 RETURNING id", [invoiceEntry]);
    expect(byId.rows).toEqual([]);
    const deleted = await contacts().query("DELETE FROM search.search_entries WHERE resource_type = 'billing.invoice' RETURNING id");
    expect(deleted.rows).toEqual([]);

    const unit = await begin();
    await expect(search.markDeleted(unit, { resource_type: "billing.invoice", row_id: "inv-1" })).resolves.toBe(0);
    await expect(search.remove(unit, { resource_type: "billing.invoice", row_id: "inv-1" })).resolves.toBe(0);
    await unit.commit();
    expect(await invoiceRow()).toEqual(INTACT);
  });

  it("refuses an entry under another domain's resource type the same whether or not the row exists", async (ctx) => {
    needsRoles(ctx);
    const insert = (rowId: string): Promise<string> =>
      failure(
        contacts().query(
          `INSERT INTO search.search_entries (resource_type, row_id, chunk, data_class, title, card_text, deep_link, source_updated_at)
           VALUES ('billing.invoice', $1, 0, 'public', 'Forged', 'Forged', '/', now())`,
          [rowId],
        ),
      );
    const existing = await insert("inv-1");
    const absent = await insert("inv-none");
    expect(existing).toMatch(RLS_ENTRIES);
    expect(absent).toBe(existing);

    const projected = async (rowId: string): Promise<string> => {
      const unit = await begin();
      const message = await failure(search.project(unit, invoice(rowId, { title: "Forged" })));
      await unit.rollback();
      return message;
    };
    const projectedExisting = await projected("inv-1");
    expect(projectedExisting).toMatch(RLS_ENTRIES);
    expect(await projected("inv-none")).toBe(projectedExisting);

    const forged = await db.raw("SELECT row_id FROM search.search_entries WHERE resource_type = 'billing.invoice' ORDER BY row_id");
    expect(forged.rows).toEqual([{ row_id: "inv-1" }]);
    expect(await invoiceRow()).toEqual(INTACT);
  });

  it("refuses a resource type no role is named for", async (ctx) => {
    needsRoles(ctx);
    const unit = await begin();
    await expect(search.project(unit, person("firm-1", { resource_type: "contacts.firm" }))).rejects.toThrow(RLS_ENTRIES);
    await unit.rollback();
  });

  it("lets a domain role read, delete and guess-confirm no shared key of another domain's entry", async (ctx) => {
    needsRoles(ctx);
    const read = await contacts().query("SELECT search_entry_id FROM search.shared_keys WHERE search_entry_id = $1", [invoiceEntry]);
    expect(read.rows).toEqual([]);
    const deleted = await contacts().query("DELETE FROM search.shared_keys WHERE search_entry_id = $1 RETURNING search_entry_id", [invoiceEntry]);
    expect(deleted.rows).toEqual([]);

    const guess = (value: string): Promise<string> =>
      failure(
        contacts().query("INSERT INTO search.shared_keys (search_entry_id, key_kind, normalised_value) VALUES ($1, 'email', $2)", [
          invoiceEntry,
          value,
        ]),
      );
    const held = await guess("pay@acme.example");
    const notHeld = await guess("nobody@acme.example");
    expect(held).toMatch(RLS_KEYS);
    expect(notHeld).toBe(held);
    expect(await invoiceRow()).toEqual(INTACT);
  });

  it("lets the search role read every row of both tables and write nothing", async (ctx) => {
    needsRoles(ctx);
    const reader = queryAs(() => db.connect(), ROLES.search);
    const all = await db.raw(
      "SELECT (SELECT count(*)::int FROM search.search_entries) AS entries, (SELECT count(*)::int FROM search.shared_keys) AS keys",
    );
    const read = await reader.query(
      "SELECT (SELECT count(*)::int FROM search.search_entries) AS entries, (SELECT count(*)::int FROM search.shared_keys) AS keys",
    );
    expect(read.rows).toEqual(all.rows);
    const types = await reader.query("SELECT DISTINCT resource_type FROM search.search_entries ORDER BY 1");
    expect(types.rows).toEqual([{ resource_type: "billing.invoice" }, { resource_type: "contacts.person" }]);
    await expect(
      reader.query(
        `INSERT INTO search.search_entries (resource_type, row_id, data_class, title, card_text, deep_link, source_updated_at)
         VALUES ('billing.invoice', 'inv-2', 'public', 't', 'c', '/', now())`,
      ),
    ).rejects.toThrow(DENIED);
    await expect(reader.query("UPDATE search.search_entries SET title = 'x'")).rejects.toThrow(DENIED);
    await expect(reader.query("DELETE FROM search.search_entries")).rejects.toThrow(DENIED);
    await expect(
      reader.query("INSERT INTO search.shared_keys (search_entry_id, key_kind, normalised_value) VALUES ($1, 'email', 'x@y.example')", [invoiceEntry]),
    ).rejects.toThrow(DENIED);
    await expect(reader.query("DELETE FROM search.shared_keys")).rejects.toThrow(DENIED);
    // It owns no resource type, so the owner table shows it none.
    await expect(reader.query("SELECT resource_type FROM search.resource_types")).resolves.toMatchObject({ rows: [] });
  });

  it("keeps the owner table as the role split states it on every run, and no runtime role writes it", async (ctx) => {
    needsRoles(ctx);
    await db.raw(`INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('contacts.retired', $1)`, [ROLES.contacts]);
    await db.raw(`UPDATE search.resource_types SET owner_role = $1 WHERE resource_type = 'billing.invoice'`, [ROLES.contacts]);
    await migrate();
    await migrate();
    const found = await db.raw("SELECT resource_type, owner_role FROM search.resource_types ORDER BY 1");
    expect(found.rows).toEqual([
      { resource_type: "billing.invoice", owner_role: ROLES.billing },
      { resource_type: "contacts.person", owner_role: ROLES.contacts },
    ]);
    await expect(
      contacts().query("INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('billing.invoice', current_user)"),
    ).rejects.toThrow(DENIED);
    await expect(contacts().query("UPDATE search.resource_types SET owner_role = current_user")).rejects.toThrow(DENIED);
    await expect(contacts().query("DELETE FROM search.resource_types")).rejects.toThrow(DENIED);
  });

  it("keeps the owner of a resource type from a domain role wrongly granted every write on resource_types", async (ctx) => {
    needsRoles(ctx);
    const role = assertIdentifier(ROLES.contacts, "role");
    const owners = async () =>
      (await db.raw("SELECT resource_type, owner_role FROM search.resource_types ORDER BY resource_type")).rows;
    const before = await owners();
    expect(before).toEqual([
      { resource_type: "billing.invoice", owner_role: ROLES.billing },
      { resource_type: "contacts.person", owner_role: ROLES.contacts },
    ]);
    await db.raw(`GRANT INSERT, UPDATE, DELETE ON TABLE search.resource_types TO ${role}`);
    try {
      // No policy admits a write, so an update or delete sees no row and an insert is refused.
      const REFUSED = /new row violates row-level security policy for table "resource_types"/;
      const taken = await contacts().query(
        "UPDATE search.resource_types SET owner_role = current_user WHERE resource_type = 'billing.invoice' RETURNING resource_type",
      );
      expect(taken.rows).toEqual([]);
      const own = await contacts().query("UPDATE search.resource_types SET resource_type = 'billing.invoice2' RETURNING resource_type");
      expect(own.rows).toEqual([]);
      const deleted = await contacts().query("DELETE FROM search.resource_types RETURNING resource_type");
      expect(deleted.rows).toEqual([]);
      await expect(
        contacts().query("INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('billing.credit_note', current_user)"),
      ).rejects.toThrow(REFUSED);
      await expect(
        contacts().query(
          `INSERT INTO search.resource_types (resource_type, owner_role) VALUES ('billing.invoice', current_user)
           ON CONFLICT (resource_type) DO UPDATE SET owner_role = EXCLUDED.owner_role`,
        ),
      ).rejects.toThrow(REFUSED);
      expect(await owners()).toEqual(before);
    } finally {
      await db.raw(`REVOKE INSERT, UPDATE, DELETE ON TABLE search.resource_types FROM ${role}`);
    }
  });
});

describe("project", () => {
  it("commits an entry and its shared keys with the record's own write", async (ctx) => {
    needsRoles(ctx);
    const unit = await begin();
    await pgHandleOf(unit).query("INSERT INTO contacts.people (id, name) VALUES ('commit-1', 'Ada Lovelace')");
    await search.project(
      unit,
      person("commit-1", { governing_resource: { type: "contacts.firm", id: "firm-9" } }),
    );
    // Uncommitted: another connection sees neither the record nor its entry.
    expect(await people("commit-1")).toBe(0);
    expect(await entries("commit-1")).toEqual([]);
    await unit.commit();

    expect(await people("commit-1")).toBe(1);
    expect(await entries("commit-1")).toEqual([
      {
        chunk: 0,
        title: "Ada Lovelace",
        card_text: "Ada Lovelace, partner at Analytical Engines, London",
        data_class: "confidential",
        render_data: { firm: "Analytical Engines" },
        deep_link: "/contacts/people/commit-1",
        model_id: null,
        source_updated_at: new Date("2026-02-01T00:00:00Z"),
        deleted_at: null,
        governing_resource_type: "contacts.firm",
        governing_resource_id: "firm-9",
        embedded: false,
      },
    ]);
    expect(await sharedKeys("commit-1")).toEqual(["email=ada@engines.example", "email_domain=engines.example"]);
    const byKeyword = await db.raw(
      "SELECT row_id FROM search.search_entries WHERE row_id = 'commit-1' AND keyword_vector @@ to_tsquery('simple', 'analytical & london')",
    );
    expect(byKeyword.rows).toHaveLength(1);
  });

  it("rolls an entry and its shared keys back with the record's own write", async (ctx) => {
    needsRoles(ctx);
    const unit = await begin();
    await pgHandleOf(unit).query("INSERT INTO contacts.people (id, name) VALUES ('rollback-1', 'Ada Lovelace')");
    await search.project(unit, person("rollback-1"));
    await unit.rollback();
    expect(await people("rollback-1")).toBe(0);
    expect(await entries("rollback-1")).toEqual([]);
    expect(await sharedKeys("rollback-1")).toEqual([]);
  });

  it("rolls the record's write back when the database refuses the entry", async (ctx) => {
    needsRoles(ctx);
    const unit = await begin();
    await pgHandleOf(unit).query("INSERT INTO contacts.people (id, name) VALUES ('refused-1', 'Ada Lovelace')");
    // A null byte is text PostgreSQL does not store.
    await expect(search.project(unit, person("refused-1", { title: "Ada\u0000" }))).rejects.toThrow();
    await expect(unit.commit()).rejects.toThrow("rolled the transaction back at COMMIT");
    expect(await people("refused-1")).toBe(0);
    expect(await entries("refused-1")).toEqual([]);
  });

  it("replaces the record's shared keys and keeps the embedding while the card text stands", async (ctx) => {
    needsRoles(ctx);
    await write("again-1");
    await embed("again-1");
    const unit = await begin();
    await search.project(
      unit,
      person("again-1", {
        title: "Ada King",
        shared_keys: [
          { key_kind: "email", normalised_value: "ada@king.example" },
          { key_kind: "email", normalised_value: "ada@king.example" },
        ],
      }),
    );
    await unit.commit();
    expect(await sharedKeys("again-1")).toEqual(["email=ada@king.example"]);
    expect(await entries("again-1")).toMatchObject([{ title: "Ada King", embedded: true, model_id: "test-embedder-1" }]);
  });

  it("empties a stale embedding when the card text changed", async (ctx) => {
    needsRoles(ctx);
    await write("stale-1");
    await embed("stale-1");
    const unit = await begin();
    await search.project(unit, person("stale-1", { card_text: "Ada King, founder at King Works, Leeds" }));
    await unit.commit();
    expect(await entries("stale-1")).toMatchObject([
      { card_text: "Ada King, founder at King Works, Leeds", embedded: false, model_id: null },
    ]);
  });

  it("re-projects under a search_path that omits the schema pgvector lives in", async (ctx) => {
    needsRoles(ctx);
    await write("path-1");
    await embed("path-1");
    const where = await db.raw("SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'");
    expect(where.rows).toEqual([{ schema: "public" }]);
    // Under this path the vector type's own equality operator does not resolve.
    const probe = await db.connect();
    try {
      await probe.query("BEGIN");
      await probe.query("SET LOCAL search_path = pg_catalog");
      await expect(
        probe.query("SELECT embedding = embedding AS same FROM search.search_entries WHERE row_id = 'path-1'"),
      ).rejects.toThrow(/operator does not exist/);
    } finally {
      await probe.query("ROLLBACK");
      await probe.release();
    }

    const unit = await begin();
    await pgHandleOf(unit).query("SET LOCAL search_path = pg_catalog");
    await search.project(unit, person("path-1", { card_text: "Ada King, founder at King Works, Leeds" }));
    await search.project(unit, person("path-1", { title: "Ada King", card_text: "Ada King, founder at King Works, Leeds" }));
    await unit.commit();
    expect(await entries("path-1")).toMatchObject([
      { title: "Ada King", card_text: "Ada King, founder at King Works, Leeds", embedded: false, model_id: null },
    ]);
  });

  it("writes a long record as one entry per chunk, each carrying the card, and drops chunks it no longer has", async (ctx) => {
    needsRoles(ctx);
    await write("long-1", { chunks: ["First note.", "Second note.", "Third note."] });
    const card = "Ada Lovelace, partner at Analytical Engines, London";
    expect((await entries("long-1")).map((row) => row["card_text"])).toEqual([
      `${card}\n\nFirst note.`,
      `${card}\n\nSecond note.`,
      `${card}\n\nThird note.`,
    ]);
    expect(await sharedKeys("long-1")).toHaveLength(2);

    const unit = await begin();
    await search.project(unit, person("long-1", { chunks: ["First note.", "Rewritten."] }));
    await unit.commit();
    expect((await entries("long-1")).map((row) => row["card_text"])).toEqual([
      `${card}\n\nFirst note.`,
      `${card}\n\nRewritten.`,
    ]);
    expect(await sharedKeys("long-1")).toHaveLength(2);
  });
});

describe("the removals", () => {
  it("a soft delete marks the entry and keeps it, and projecting the record again clears the mark", async (ctx) => {
    needsRoles(ctx);
    await write("soft-1", { chunks: ["First note.", "Second note."] });
    const unit = await begin();
    await expect(search.markDeleted(unit, { resource_type: "contacts.person", row_id: "soft-1" })).resolves.toBe(2);
    await unit.commit();
    const marked = await entries("soft-1");
    expect(marked.map((row) => row["deleted_at"])).toEqual([
      new Date("2026-03-01T00:00:00Z"),
      new Date("2026-03-01T00:00:00Z"),
    ]);
    expect(await sharedKeys("soft-1")).toHaveLength(2);

    const again = await begin();
    await search.project(again, person("soft-1"));
    await again.commit();
    expect(await entries("soft-1")).toMatchObject([{ chunk: 0, deleted_at: null }]);
  });

  it("a soft delete rolls back with the record's own write", async (ctx) => {
    needsRoles(ctx);
    await write("soft-2");
    const unit = await begin();
    await search.markDeleted(unit, { resource_type: "contacts.person", row_id: "soft-2" });
    await unit.rollback();
    expect(await entries("soft-2")).toMatchObject([{ deleted_at: null }]);
  });

  it("a hard delete removes the entry, its shared keys and its embedding", async (ctx) => {
    needsRoles(ctx);
    await write("hard-1", { chunks: ["First note.", "Second note."] });
    await write("hard-2");
    await embed("hard-1");
    const before = await db.raw("SELECT count(*)::int AS n FROM search.shared_keys");

    const unit = await begin();
    await pgHandleOf(unit).query("DELETE FROM contacts.people WHERE id = 'hard-1'");
    await expect(search.remove(unit, { resource_type: "contacts.person", row_id: "hard-1" })).resolves.toBe(2);
    await unit.commit();

    expect(await people("hard-1")).toBe(0);
    const left = await db.raw(
      "SELECT count(*)::int AS entries, count(embedding)::int AS embeddings FROM search.search_entries WHERE row_id = 'hard-1'",
    );
    expect(left.rows).toEqual([{ entries: 0, embeddings: 0 }]);
    const after = await db.raw("SELECT count(*)::int AS n FROM search.shared_keys");
    expect(Number(after.rows[0]?.["n"])).toBe(Number(before.rows[0]?.["n"]) - 2);
    // Another record's entry and keys stand.
    expect(await entries("hard-2")).toHaveLength(1);
    expect(await sharedKeys("hard-2")).toHaveLength(2);
  });
});

describe("the report the pipeline reads (CAP-20)", () => {
  it("lands on the unit each of the three writes ran on, and on no other unit", async (ctx) => {
    needsRoles(ctx);
    const record = { resource_type: "contacts.person", row_id: "report-1" };
    const writes: [string, (unit: UnitOfWork) => Promise<unknown>][] = [
      ["project", (unit) => search.project(unit, person("report-1"))],
      ["markDeleted", (unit) => search.markDeleted(unit, record)],
      ["remove", (unit) => search.remove(unit, record)],
    ];
    for (const [name, write] of writes) {
      const [own, other] = [await begin(), await begin()];
      const [onOwn, onOther] = [searchWritten(own.handle), searchWritten(other.handle)];
      try {
        // As a handler hands it over: a fresh object carrying the unit's handle.
        await write({ ...own });
        expect(onOwn?.(), name).toBe(true);
        expect(onOther?.(), name).toBe(false);
      } finally {
        await other.rollback();
        await own.commit();
      }
    }
    expect(await entries("report-1")).toEqual([]);
  });

  it("stands when the handler rolls back a savepoint around the write: the unit reads as written and holds no entry", async (ctx) => {
    needsRoles(ctx);
    const unit = await begin();
    const written = searchWritten(unit.handle);
    if (written === undefined) throw new Error("the unit's handle is not watchable");
    await pgHandleOf(unit).query("SAVEPOINT around_the_write");
    await search.project(unit, person("report-3"));
    await pgHandleOf(unit).query("ROLLBACK TO SAVEPOINT around_the_write");
    expect(written()).toBe(true);
    await unit.commit();
    expect(await entries("report-3")).toEqual([]);
  });

  it("is not made by a write the database refused", async (ctx) => {
    needsRoles(ctx);
    const unit = await begin();
    const written = searchWritten(unit.handle);
    // No role is named for this resource type, so row-level security refuses the entry.
    await expect(search.project(unit, person("report-2", { resource_type: "contacts.firm" }))).rejects.toThrow();
    expect(written?.()).toBe(false);
    await unit.rollback();
  });
});
