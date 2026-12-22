/**
 * The role split run by a deploy principal without CREATEROLE, as a managed
 * host's is. PostgreSQL checks that privilege before it checks whether the
 * role exists, so the bare `CREATE ROLE` is refused (`42501`) even for a role
 * that stands. The runner sends one only for a role that does not stand: the
 * split applies, twice, and a role that is missing still fails the run.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { applyMigrations, applyRoleSplit } from "../../src/index.js";
import { createIsolatedDatabase, createRuntimeRoleDatabase } from "../../src/test-support/index.js";
import type { RuntimeRoleDatabase } from "../../src/test-support/index.js";
import { liveDbConfig } from "./env.js";
import { runRoles } from "./run-roles.js";

/** Dropped after this file's databases. */
const { DEPLOYER, OWNER, RUNTIME, MISSING } = runRoles({
  DEPLOYER: "rolesplit_principal_deployer",
  OWNER: "rolesplit_principal_owner",
  RUNTIME: "rolesplit_principal_runtime",
  MISSING: "rolesplit_principal_missing",
}).roles;

const ROLE_SPLIT = `-- what a deployed database's split re-runs on every migrate
CREATE ROLE ${OWNER} NOLOGIN;
CREATE ROLE ${RUNTIME} NOLOGIN;
GRANT USAGE ON SCHEMA principal TO ${RUNTIME};
ALTER TABLE principal.one OWNER TO ${OWNER};
GRANT SELECT ON principal.one TO ${RUNTIME};`;

const made: string[] = [];
const open: RuntimeRoleDatabase[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(async () => {
  for (const db of open.splice(0)) await db.close();
  // The roles outlive every database; each owns nothing once those are gone.
  const last = await createIsolatedDatabase(liveDbConfig, { prefix: "rolesplit_principal" });
  await last.close({ dropRoles: [DEPLOYER, RUNTIME, OWNER, MISSING] });
});

function migrationsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "actionspace-role-principal-"));
  made.push(dir);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

/**
 * A database whose roles stand, as on every deploy after the first, and whose
 * code under test logs in as the deploy principal: no CREATEROLE, a member of
 * the migration owner, the owner of the runner's ledger, and holding CREATE
 * on the database, as a host's deploy principal does.
 */
async function deployedDb(): Promise<RuntimeRoleDatabase> {
  const standing = await standingRoles();
  const db = await createRuntimeRoleDatabase(liveDbConfig, {
    prefix: "rolesplit_principal",
    role: DEPLOYER,
    ddl: [
      ...(standing.has(DEPLOYER) ? [] : [`CREATE ROLE ${DEPLOYER} NOLOGIN NOCREATEROLE`]),
      ...(standing.has(OWNER) ? [] : [`CREATE ROLE ${OWNER} NOLOGIN`]),
      ...(standing.has(RUNTIME) ? [] : [`CREATE ROLE ${RUNTIME} NOLOGIN`]),
      `ALTER ROLE ${DEPLOYER} NOCREATEROLE`,
      `GRANT ${OWNER} TO ${DEPLOYER}`,
      `CREATE SCHEMA actionspace_migrations AUTHORIZATION ${DEPLOYER}`,
      `CREATE SCHEMA principal AUTHORIZATION ${OWNER}`,
      "CREATE TABLE principal.one (id text PRIMARY KEY)",
      `ALTER TABLE principal.one OWNER TO ${OWNER}`,
    ],
  });
  open.push(db);
  // The runner's `CREATE SCHEMA IF NOT EXISTS` checks CREATE on the database before it finds the ledger standing.
  await db.seed.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${DEPLOYER}`);
  return db;
}

/** The roles of this file that stand now: the ddl creates only the others. */
async function standingRoles(): Promise<Set<string>> {
  const probe = await createIsolatedDatabase(liveDbConfig, { prefix: "rolesplit_principal" });
  try {
    const { rows } = await probe.raw("SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])", [[DEPLOYER, OWNER, RUNTIME]]);
    return new Set(rows.map((row) => String(row["rolname"])));
  } finally {
    await probe.close();
  }
}

describe("a deploy principal without CREATEROLE", () => {
  it("is refused the bare CREATE ROLE of a role that stands", async () => {
    const db = await deployedDb();
    const { rows } = await db.runtime.raw("SELECT current_user AS login, rolcreaterole FROM pg_roles WHERE rolname = current_user");
    expect(rows).toEqual([{ login: DEPLOYER, rolcreaterole: false }]);
    await expect(db.runtime.raw(`CREATE ROLE ${OWNER} NOLOGIN`)).rejects.toMatchObject({ code: "42501" });
  });

  it("applies the migrations and the role split where the roles stand, and a second run changes nothing", async () => {
    const db = await deployedDb();
    const dir = migrationsDir({ "0000_two.sql": "CREATE TABLE principal.two (id text PRIMARY KEY);", "role-split.sql": ROLE_SPLIT });
    const session = await db.runtime.connect();
    try {
      const first = await applyMigrations(session, { app: "principal", dir, owner: OWNER });
      expect(first).toMatchObject({ applied: ["0000_two.sql"], ranAs: OWNER, roleSplitStatements: 5 });
      const second = await applyMigrations(session, { app: "principal", dir, owner: OWNER });
      expect(second).toMatchObject({ applied: [], roleSplitStatements: 5 });
    } finally {
      await session.release();
    }
    const owners = await db.seed.raw("SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'principal' ORDER BY tablename");
    expect(owners.rows).toEqual([
      { tablename: "one", tableowner: OWNER },
      { tablename: "two", tableowner: OWNER },
    ]);
    const reads = await db.seed.raw("SELECT has_table_privilege($1, 'principal.one', 'SELECT') AS reads", [RUNTIME]);
    expect(reads.rows).toEqual([{ reads: true }]);
  });

  it("is still refused a role that does not stand", async () => {
    const db = await deployedDb();
    await db.seed.raw(`DROP ROLE IF EXISTS ${MISSING}`);
    const dir = migrationsDir({ "role-split.sql": `${ROLE_SPLIT}\nCREATE ROLE ${MISSING} NOLOGIN;` });
    await expect(applyRoleSplit(db.runtime.client, dir)).rejects.toMatchObject({ code: "42501" });
    const { rows } = await db.seed.raw("SELECT 1 FROM pg_roles WHERE rolname = $1", [MISSING]);
    expect(rows).toEqual([]);
  });
});
