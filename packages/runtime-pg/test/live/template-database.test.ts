/**
 * The migrate-once template database on a real server (`DATA-05b`): built once
 * per migration-set hash by the real runner, as a deploy login with no
 * superuser, CREATEROLE, CREATEDB or BYPASSRLS (`DATA-28`), marked so no session connects to
 * it, cloned by each test database, and replaced when the set changes. Each
 * test owns a family no other file uses, so its stale-template sweep reaches
 * only its own builds.
 */

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  LIVE_ROLE_MARKER,
  assertIdentifier,
  createIsolatedDatabase,
  migrationSetHash,
  prepareTemplateDatabase,
  templateDatabaseName,
} from "../../src/test-support/index.js";
import type { IsolatedDatabase, TemplateDatabaseOptions } from "../../src/test-support/index.js";
import { liveDbConfig } from "./env.js";

/** File-unique: roles are cluster-global. */
const ROLE = `tpl_test_runtime_${randomBytes(6).toString("hex")}`;
const STANDING = `tpl_test_standing_${randomBytes(6).toString("hex")}`;

const families: string[] = [];
const dirs: string[] = [];
const clones: IsolatedDatabase[] = [];

/** A family of this file's own, over a fresh directory holding `files`. */
function fixture(files: Record<string, string>): { options: TemplateDatabaseOptions; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "actionspace-template-"));
  dirs.push(dir);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  const family = `tpl_test_${randomBytes(6).toString("hex")}`;
  families.push(family);
  return { options: { family, sets: [{ app: "fixture", dir }] }, dir };
}

async function admin(): Promise<IsolatedDatabase> {
  // A scratch database's seed connection reads pg_database like any other.
  const db = await createIsolatedDatabase(liveDbConfig);
  clones.push(db);
  return db;
}

async function standing(db: IsolatedDatabase, family: string): Promise<{ name: string; template: boolean; connections: boolean }[]> {
  const found = await db.raw(
    "SELECT datname, datistemplate, datallowconn FROM pg_database WHERE datname LIKE $1 ORDER BY datname",
    [`${family}\\_tpl\\_%`],
  );
  return found.rows.map((row) => ({ name: String(row["datname"]), template: row["datistemplate"] === true, connections: row["datallowconn"] === true }));
}

afterAll(async () => {
  for (const clone of clones) await clone.close();
  const sweep = await createIsolatedDatabase(liveDbConfig);
  try {
    for (const family of families) {
      for (const { name } of await standing(sweep, family)) {
        const database = assertIdentifier(name);
        await sweep.raw(`ALTER DATABASE ${database} WITH IS_TEMPLATE false`);
        await sweep.raw(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      }
    }
    // The fixture role is cluster-global; its grants went with the databases above.
    for (const role of [ROLE, STANDING, ...families.map((family) => `${family}_deploy`)]) {
      await sweep.raw(`DROP ROLE IF EXISTS ${assertIdentifier(role)}`);
    }
  } finally {
    await sweep.close();
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const FIRST = "CREATE SCHEMA fixture;\n--> statement-breakpoint\nCREATE TABLE fixture.one (id text PRIMARY KEY);";
const SPLIT = `CREATE ROLE ${ROLE} NOLOGIN;\nGRANT USAGE ON SCHEMA fixture TO ${ROLE};\nGRANT SELECT ON TABLE fixture.one TO ${ROLE};`;

describe("DATA-05b, the template database", () => {
  it("marks each role its build created as the live tier's, and leaves a role that stood before unmarked", async () => {
    const db = await admin();
    await db.raw(`CREATE ROLE ${assertIdentifier(STANDING)} NOLOGIN`);
    const { options } = fixture({
      "0001_first.sql": FIRST,
      "role-split.sql": `${SPLIT}\nCREATE ROLE ${STANDING} NOLOGIN;\nGRANT USAGE ON SCHEMA fixture TO ${STANDING};`,
    });
    await prepareTemplateDatabase(liveDbConfig, options);
    const marks = await db.raw("SELECT rolname, shobj_description(oid, 'pg_authid') AS marker FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname", [[ROLE, STANDING]]);
    expect(Object.fromEntries(marks.rows.map((row) => [row["rolname"], row["marker"]]))).toEqual({ [ROLE]: LIVE_ROLE_MARKER, [STANDING]: null });
  });

  it("is built once per migration set, migrated by the runner, and marked so nothing connects to it", async () => {
    const { options } = fixture({ "0000_first.sql": FIRST, "role-split.sql": SPLIT });
    const first = await prepareTemplateDatabase(liveDbConfig, options);
    expect(first.built).toBe(true);
    expect(first.name).toBe(templateDatabaseName(options));
    expect(first.hash).toBe(migrationSetHash(options.sets));
    const again = await prepareTemplateDatabase(liveDbConfig, options);
    expect(again).toEqual({ name: first.name, hash: first.hash, built: false, dropped: [] });

    const db = await admin();
    expect(await standing(db, options.family)).toEqual([{ name: first.name, template: true, connections: false }]);
  });

  it("is cloned with its migrations, its ledger and its grants, and the clone grants CONNECT to the roles named", async () => {
    const { options } = fixture({ "0000_first.sql": FIRST, "role-split.sql": SPLIT });
    const { name } = await prepareTemplateDatabase(liveDbConfig, options);
    const clone = await createIsolatedDatabase(liveDbConfig, { template: name, grantConnect: [ROLE] });
    clones.push(clone);
    const ledger = await clone.raw("SELECT filename FROM actionspace_migrations.applied WHERE app = 'fixture'");
    expect(ledger.rows.map((row) => row["filename"])).toEqual(["0000_first.sql"]);
    const grants = await clone.raw(
      "SELECT has_table_privilege($1, 'fixture.one', 'SELECT') AS reads, has_database_privilege($1, current_database(), 'CONNECT') AS connects",
      [ROLE],
    );
    expect(grants.rows[0]).toEqual({ reads: true, connects: true });
  });

  it("a changed migration set drops the stale template and builds a new one", async () => {
    const { options, dir } = fixture({ "0000_first.sql": FIRST, "role-split.sql": SPLIT });
    const old = await prepareTemplateDatabase(liveDbConfig, options);

    writeFileSync(join(dir, "0001_second.sql"), "CREATE TABLE fixture.two (id text PRIMARY KEY);");
    const next = await prepareTemplateDatabase(liveDbConfig, options);
    expect(next.name).not.toBe(old.name);
    expect(next.built).toBe(true);
    expect(next.dropped).toEqual([old.name]);

    const db = await admin();
    expect(await standing(db, options.family)).toEqual([{ name: next.name, template: true, connections: false }]);
    const clone = await createIsolatedDatabase(liveDbConfig, { template: next.name });
    clones.push(clone);
    const tables = await clone.raw("SELECT tablename FROM pg_tables WHERE schemaname = 'fixture' ORDER BY tablename");
    expect(tables.rows.map((row) => row["tablename"])).toEqual(["one", "two"]);
  });

  it("migrates as the deploy login, which owns what the files create and holds no superuser, CREATEROLE, CREATEDB or BYPASSRLS", async () => {
    const { options } = fixture({ "0000_first.sql": FIRST, "role-split.sql": SPLIT });
    const { name } = await prepareTemplateDatabase(liveDbConfig, options);
    const clone = await createIsolatedDatabase(liveDbConfig, { template: name });
    clones.push(clone);
    const owner = await clone.raw(
      `SELECT r.rolname, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls
         FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'fixture'`,
    );
    expect(owner.rows[0]).toEqual({ rolname: `${options.family}_deploy`, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false });
  });

  it("fails a build whose role split needs what a deploy login lacks, and passes it once the administrator's provision holds it", async () => {
    const needsAdmin = `ALTER ROLE ${ROLE} SET statement_timeout = '7s'`;
    const { options } = fixture({ "0000_first.sql": FIRST, "role-split.sql": `${SPLIT}\n${needsAdmin};` });
    await expect(prepareTemplateDatabase(liveDbConfig, options)).rejects.toThrow(/permission denied/);
    const db = await admin();
    expect(await standing(db, options.family)).toEqual([]);

    const { options: provisioned } = fixture({ "0000_first.sql": FIRST, "role-split.sql": SPLIT });
    const built = await prepareTemplateDatabase(liveDbConfig, { ...provisioned, provision: [needsAdmin] });
    expect(built.built).toBe(true);
    const setting = await db.raw("SELECT setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole WHERE r.rolname = $1 AND s.setdatabase = 0", [ROLE]);
    expect(setting.rows[0]?.["setconfig"]).toEqual(["statement_timeout=7s"]);
  });

  it("assumes a set's owner, which then owns what the numbered files create", async () => {
    const owner = `tpl_test_owner_${randomBytes(6).toString("hex")}`;
    const { options } = fixture({ "0000_first.sql": FIRST, "role-split.sql": `CREATE ROLE ${owner} NOLOGIN;\n${SPLIT}` });
    const set = options.sets[0]!;
    const { name } = await prepareTemplateDatabase(liveDbConfig, { ...options, sets: [{ ...set, owner }] });
    const clone = await createIsolatedDatabase(liveDbConfig, { template: name });
    clones.push(clone);
    try {
      const found = await clone.raw("SELECT tableowner FROM pg_tables WHERE schemaname = 'fixture' AND tablename = 'one'");
      expect(found.rows[0]).toEqual({ tableowner: owner });
    } finally {
      await clone.close();
      clones.pop();
      const families_ = families.at(-1)!;
      const sweep = await admin();
      for (const { name: tpl } of await standing(sweep, families_)) {
        await sweep.raw(`ALTER DATABASE ${assertIdentifier(tpl)} WITH IS_TEMPLATE false`);
        await sweep.raw(`DROP DATABASE IF EXISTS ${assertIdentifier(tpl)} WITH (FORCE)`);
      }
      await sweep.raw(`DROP ROLE IF EXISTS ${assertIdentifier(`${families_}_deploy`)}`);
      await sweep.raw(`DROP ROLE IF EXISTS ${assertIdentifier(owner)}`);
    }
  });

  it("rebuilds a template whose build died part-way, since it was never marked", async () => {
    const { options } = fixture({ "0000_first.sql": FIRST });
    const name = assertIdentifier(templateDatabaseName(options));
    const db = await admin();
    await db.raw(`CREATE DATABASE ${name}`);
    const rebuilt = await prepareTemplateDatabase(liveDbConfig, options);
    expect(rebuilt.built).toBe(true);
    expect(await standing(db, options.family)).toEqual([{ name, template: true, connections: false }]);
  });
});
