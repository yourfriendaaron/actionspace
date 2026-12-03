/**
 * A domain's lineage table on a real server (`DATA-25`): the rendered
 * migration applied by the runner beside a derived type's own table under
 * the stock owner policy, `lineageTableGrants` under created roles, the
 * store's statements in a domain's unit of work as the pipeline's visibility
 * session leaves it, the agent worker's lineage read under its own role and
 * grants, the derived walk in the caller's transaction, and the
 * conformance checks over the files the runner applied.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { Registry, removeDerived } from "@yourfriendaaron/capability";
import type { InvocationContext, UnitOfWork } from "@yourfriendaaron/capability";
import {
  applyMigrations,
  assertIdentifier,
  createPgDomainHandles,
  createPgDerivedLineageReader,
  createPgLineageStore,
  lineageReaderGrants,
  createPgVisibilitySession,
  lineageTable,
  lineageTableGrants,
  pgHandleOf,
  renderLineageMigration,
  renderOwnerPolicy,
} from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { checkMigrations } from "../../../conformance/src/migrations.js";
import type { MigrationSource } from "../../../conformance/src/migrations.js";
import { checkRoleSplit } from "../../../conformance/src/role-split.js";
import { checkRowLevelSecurity } from "../../../conformance/src/row-level-security.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  runtime: `lineage_learn_${suffix}`,
  reader: `lineage_reader_${suffix}`,
  worker: `lineage_worker_${suffix}`,
};
const DOMAIN_DDL = ["CREATE SCHEMA learn"];
const NOTE = "learn.note";
const FIRM = { resource_type: "learn.firm", id: "frm-1" };

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(4, DOMAIN_DDL);
  dir = mkdtempSync(join(tmpdir(), "actionspace-lineage-"));
  writeFileSync(
    join(dir, "0001_notes.sql"),
    [
      "CREATE TABLE learn.notes (id text PRIMARY KEY, owner_sub text NOT NULL, body text NOT NULL);",
      "--> statement-breakpoint",
      "CREATE INDEX idx_notes_owner_sub ON learn.notes (owner_sub);",
      "--> statement-breakpoint",
      renderOwnerPolicy({ table: "learn.notes", column: "owner_sub" }),
    ].join("\n"),
  );
  writeFileSync(join(dir, "0002_lineage.sql"), renderLineageMigration("learn", { derived: [{ resource_type: NOTE, table: "learn.notes" }] }));
  rolesMade = await canManageRoles(db.raw);
  if (!rolesMade) {
    await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });
    return;
  }
  for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
  const grants = [
    `GRANT SELECT, INSERT, DELETE ON TABLE learn.notes TO ${ROLES.runtime}`,
    `GRANT SELECT ON TABLE learn.notes TO ${ROLES.reader}`,
    ...lineageTableGrants({ runtime: ROLES.runtime, read_only: ROLES.reader }, lineageTable("learn")),
    ...lineageReaderGrants(ROLES.worker, "learn"),
  ];
  writeFileSync(join(dir, "role-split.sql"), grants.map((statement) => `${statement};\n`).join(""));
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: true });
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
  roleFor: ({ read_only }) => (read_only ? ROLES.reader : ROLES.runtime),
});
const session = createPgVisibilitySession({ handleOf: pgHandleOf });
const store = createPgLineageStore({ handleOf: pgHandleOf });

/** A unit as the pipeline leaves it for a capability: the domain's role, the principal and the bypass set. */
async function as<T>(sub: string, run: (unit: UnitOfWork) => Promise<T>, options: { bypass?: boolean; read_only?: boolean } = {}): Promise<T> {
  const unit = await handles.begin({ domain: "learn", read_only: options.read_only ?? false });
  await session.begin({ effectiveSub: sub, bypass: options.bypass ?? false, unit });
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
/** A learned note owned by `owner`, with its lineage rows, on one unit as a learning write leaves them. */
async function learn(owner: string, sources: { resource_type: string; id: string }[]): Promise<string> {
  next += 1;
  const id = `nte-${suffix}-${String(next)}`;
  await as(owner, async (unit) => {
    await pgHandleOf(unit).query("INSERT INTO learn.notes (id, owner_sub, body) VALUES ($1, $2, 'learned')", [id, owner]);
    const derived = sources.filter((source) => source.resource_type === NOTE);
    const stored = await store.sourcesOf({ domain: "learn", records: derived, unit });
    await store.record({ domain: "learn", record: { resource_type: NOTE, id }, sources: [...sources, ...stored], unit });
  });
  return id;
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const found = await db.raw(sql, values);
  return Number(found.rows[0]?.["n"] ?? 0);
}

describe("the rendered lineage migration", () => {
  it("applies through the runner as the lineage table under row-level security, indexed by source", async () => {
    const table = await db.raw(
      "SELECT c.relrowsecurity AS bound FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'learn' AND c.relname = 'lineage'",
    );
    expect(table.rows[0]?.["bound"]).toBe(true);
    const found = await db.raw("SELECT indexname FROM pg_indexes WHERE schemaname = 'learn' AND tablename = 'lineage' ORDER BY indexname");
    expect(found.rows.map((row) => row["indexname"])).toEqual(["idx_lineage_source_type_source_id", "pk_lineage"]);
  });

  it("passes the conformance migration, row-level-security and role-split checks on the files the runner applied", (ctx) => {
    needsRoles(ctx);
    const migrations: MigrationSource[] = readdirSync(dir)
      .filter((file) => /^\d{4}_.*\.sql$/.test(file))
      .sort()
      .map((file) => ({ file, sql: readFileSync(join(dir, file), "utf8") }));
    const roleSplit = { file: "role-split.sql", sql: readFileSync(join(dir, "role-split.sql"), "utf8") };
    expect(checkMigrations(migrations)).toMatchObject({ ok: true, findings: [] });
    const snapshot = JSON.stringify([
      { name: "get_note", resource_type: NOTE, visibility: { owner: "owner_sub" } },
      { name: "list_lineage", resource_type: "learn.lineage", visibility: { resource: "learn.lineage", relation: ["derived"], list: true } },
    ]);
    expect(checkRowLevelSecurity({ snapshot, roleSplit, migrations }).findings).toEqual([]);
    expect(checkRoleSplit({ roleSplit, migrations, domains: ["learn"] }).findings).toEqual([]);
  });
});

describe("row-level security through the derived record's own visibility (DATA-21, AUTHZ-10)", () => {
  it("admits the note's owner and the bypass to its rows, and no one else", async (ctx) => {
    needsRoles(ctx);
    const id = await learn("alice", [FIRM]);
    const direct = (unit: UnitOfWork) => pgHandleOf(unit).query("SELECT source_type, source_id FROM learn.lineage WHERE record_id = $1", [id]);
    expect((await as("alice", direct)).rows).toEqual([{ source_type: "learn.firm", source_id: "frm-1" }]);
    expect((await as("alice", direct, { read_only: true })).rows).toHaveLength(1);
    expect((await as("mallory", direct)).rows).toEqual([]);
    expect((await as("mallory", direct, { read_only: true })).rows).toEqual([]);
    expect(await as("mallory", (unit) => store.derivedFrom({ domain: "learn", sources: [FIRM], unit }))).not.toContainEqual({ resource_type: NOTE, id });
    expect((await as("mallory", direct, { bypass: true })).rows).toHaveLength(1);
  });

  it("refuses a row written for a record the writer does not reach, and a whole-type source", async (ctx) => {
    needsRoles(ctx);
    const id = await learn("alice", [FIRM]);
    await expect(
      as("mallory", (unit) => store.record({ domain: "learn", record: { resource_type: NOTE, id }, sources: [{ resource_type: "learn.firm", id: "frm-2" }], unit })),
    ).rejects.toThrow(/row-level security/);
    await expect(
      as("alice", (unit) => store.record({ domain: "learn", record: { resource_type: NOTE, id }, sources: [{ resource_type: "learn.firm", id: "*" }], unit })),
    ).rejects.toThrow(/ck_lineage_source_named/);
    expect(await count("SELECT count(*)::int AS n FROM learn.lineage WHERE record_id = $1", [id])).toBe(1);
  });
});

describe("the lineage table grants", () => {
  it("give the domain's runtime role, which runs its erasure, DELETE, and the reader SELECT alone", async (ctx) => {
    needsRoles(ctx);
    const privilege = async (role: string, what: string) =>
      (await db.raw("SELECT has_table_privilege($1, 'learn.lineage', $2) AS held", [role, what])).rows[0]?.["held"];
    expect(await privilege(ROLES.runtime, "DELETE")).toBe(true);
    expect(await privilege(ROLES.runtime, "INSERT")).toBe(true);
    expect(await privilege(ROLES.runtime, "UPDATE")).toBe(false);
    expect(await privilege(ROLES.reader, "SELECT")).toBe(true);
    expect(await privilege(ROLES.reader, "DELETE")).toBe(false);
    const id = await learn("alice", [FIRM]);
    expect(await as("alice", (unit) => store.forget({ domain: "learn", records: [{ resource_type: NOTE, id }], unit }))).toBe(1);
  });
});

describe("flattened lineage and the derived walk (DATA-25, DATA-20a)", () => {
  const registry = new Registry();
  let failRemover = false;
  registry.registerDerivedType({
    domain: "learn",
    resource_type: NOTE,
    data_class: "internal",
    remover: async (ids, ctx) => {
      if (failRemover) return 0;
      const gone = await pgHandleOf({ handle: ctx.db }).query("WITH d AS (DELETE FROM learn.notes WHERE id = ANY ($1::text[]) RETURNING 1) SELECT count(*)::int AS n FROM d", [
        [...ids],
      ]);
      return Number(gone.rows[0]?.["n"] ?? 0);
    },
  });
  const walk = (unit: UnitOfWork, erased: { resource_type: string; id: string }[]) =>
    removeDerived({ db: unit.handle } as InvocationContext, { registry, store, domain: "learn", erased });

  it("finds a record two levels down with one lookup by the first source, and the walk removes it with its rows", async (ctx) => {
    needsRoles(ctx);
    const source = { resource_type: "learn.firm", id: `frm-${suffix}` };
    const first = await learn("alice", [source]);
    const second = await learn("alice", [{ resource_type: NOTE, id: first }]);
    const third = await learn("alice", [{ resource_type: NOTE, id: second }]);
    const found = await as("alice", (unit) => store.derivedFrom({ domain: "learn", sources: [source], unit }));
    expect(found.map((entry) => entry.id).sort()).toEqual([first, second, third].sort());

    expect(await as("alice", (unit) => walk(unit, [source]))).toEqual([{ resource_type: NOTE, removed: 3 }]);
    expect(await count("SELECT count(*)::int AS n FROM learn.notes WHERE id = ANY ($1::text[])", [[first, second, third]])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM learn.lineage WHERE record_id = ANY ($1::text[])", [[first, second, third]])).toBe(0);
  });

  it("rolls the whole walk back when a remover removes none of the records the lineage named", async (ctx) => {
    needsRoles(ctx);
    const source = { resource_type: "learn.firm", id: `frm-kept-${suffix}` };
    const id = await learn("alice", [source]);
    failRemover = true;
    try {
      await expect(as("alice", (unit) => walk(unit, [source]))).rejects.toThrow(/removed none of the 1 records/);
    } finally {
      failRemover = false;
    }
    expect(await count("SELECT count(*)::int AS n FROM learn.notes WHERE id = $1", [id])).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM learn.lineage WHERE record_id = $1", [id])).toBe(1);
  });
});

describe("the agent worker's lineage read (DATA-25, DATA-05a)", () => {
  /** The worker's pool, as its role: no principal's session and no bypass. */
  const asWorker = {
    async query(text: string, values?: readonly unknown[]) {
      const connection = await db.connect();
      try {
        await connection.query("BEGIN");
        await connection.query(`SET LOCAL ROLE ${assertIdentifier(ROLES.worker, "role")}`);
        const found = await connection.query(text, values);
        await connection.query("COMMIT");
        return found;
      } catch (error) {
        await connection.query("ROLLBACK");
        throw error;
      } finally {
        await connection.release();
      }
    },
  };
  const reader = createPgDerivedLineageReader({ db: asWorker });

  it("returns a derived record's stored lineage, flattened, for the records it names and no other", async (ctx) => {
    needsRoles(ctx);
    const first = await learn("alice", [FIRM]);
    const second = await learn("alice", [{ resource_type: NOTE, id: first }, { resource_type: "learn.firm", id: "frm-2" }]);
    // Another owner's note: the worker reads it only by naming it, and it never answers for another record.
    await learn("carol", [{ resource_type: "learn.firm", id: "frm-9" }]);
    expect(await reader.sourcesOf({ domain: "learn", records: [{ resource_type: NOTE, id: second }] })).toEqual([
      { resource_type: "learn.firm", id: "frm-1" },
      { resource_type: "learn.firm", id: "frm-2" },
      { resource_type: NOTE, id: first },
    ]);
    expect(await reader.sourcesOf({ domain: "learn", records: [{ resource_type: NOTE, id: first }] })).toEqual([FIRM]);
    expect(await reader.sourcesOf({ domain: "learn", records: [{ resource_type: NOTE, id: "nte-absent" }] })).toEqual([]);
    expect(await reader.sourcesOf({ domain: "learn", records: [] })).toEqual([]);
  });

  it("holds no privilege on the lineage table or the derived records, and EXECUTE on the lookup alone", async (ctx) => {
    needsRoles(ctx);
    const table = async (name: string, what: string) =>
      (await db.raw("SELECT has_table_privilege($1, $2, $3) AS held", [ROLES.worker, name, what])).rows[0]?.["held"];
    for (const what of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      expect(await table("learn.lineage", what)).toBe(false);
      expect(await table("learn.notes", what)).toBe(false);
    }
    const execute = async (role: string) =>
      (await db.raw("SELECT has_function_privilege($1, 'learn.lineage_sources_of(text[], text[])', 'EXECUTE') AS held", [role])).rows[0]?.["held"];
    expect(await execute(ROLES.worker)).toBe(true);
    // Revoked from PUBLIC: a domain's own roles do not hold it.
    expect(await execute(ROLES.reader)).toBe(false);
    await expect(asWorker.query("SELECT * FROM learn.lineage")).rejects.toThrow(/permission denied/);
    await expect(asWorker.query("SELECT * FROM learn.notes")).rejects.toThrow(/permission denied/);
  });
});
