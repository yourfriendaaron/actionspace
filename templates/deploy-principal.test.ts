/**
 * TEMPLATE — the app's migrations proven under the deploy principal
 * (`contracts/data.md` `DATA-28`). Copy to
 * `apps/<app>/test/live/deploy-principal.test.ts` and fill in the names below.
 * It runs on the live tier, reading `LIVE_DB_*` through `test/live/env.ts`, whose configured role creates the
 * roles and the login.
 *
 * A managed host's deploy login is no superuser and holds no `CREATEROLE`,
 * `CREATEDB` or `BYPASSRLS`, so a migration that needs one passes every local
 * run as the privileged live role and fails the first deploy. Here the roles
 * the role split names are provisioned first, as the host's administrator
 * provisions them once; then runtime-pg's control tables, the app's numbered
 * migrations and its role split run as `deployPrincipal`'s login, assuming the
 * migration owner (`DATA-05`), twice. Fails when any statement needs a
 * privilege that login lacks, or a second run applies anything.
 */

import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations, readRoleSplit, roleCreatedBy, RUNTIME_PG_MIGRATIONS } from "@yourfriendaaron/runtime-pg";
import { createIsolatedDatabase, createRoleOnce, deployPrincipal } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
// FILL IN: the live tier's env accessor beside this file, the one door to `LIVE_DB_*` (`SEC-04`).
import { liveDbConfig } from "./env.js";

// FILL IN: the app's ledger key, its migrations directory (with its
// `role-split.sql`), and the migration owner its role split creates.
const APP = "app";
const MIGRATIONS = fileURLToPath(new URL("../../src/db/migrations/", import.meta.url));
const OWNER = "app_owner";

const config = liveDbConfig;
/** Cluster-global: unique to the run, dropped with the database. */
const LOGIN = `deploy_principal_${randomBytes(4).toString("hex")}`;

let db: IsolatedDatabase;
let deploy: Client;

beforeAll(async () => {
  db = await createIsolatedDatabase(config, { prefix: "deploy_principal" });
  // The host's administrator provisions the roles once; every deploy finds them standing.
  for (const statement of readRoleSplit(MIGRATIONS)?.statements ?? []) {
    if (roleCreatedBy(statement) !== undefined) await createRoleOnce(db, statement);
  }
  deploy = new Client({ connectionString: await deployPrincipal(config, { login: LOGIN, database: db.name, memberOf: [OWNER] }) });
  deploy.on("error", () => undefined);
  await deploy.connect();
});

afterAll(async () => {
  await deploy?.end().catch(() => undefined);
  await db?.close({ dropRoles: [LOGIN] });
});

describe("the migrations under the deploy principal (DATA-28)", () => {
  it("log in as a login that can reach no role, itself included, with superuser, CREATEROLE, CREATEDB or BYPASSRLS, nor postgres or a predefined role", async () => {
    // The migrations run under SET ROLE to the owner, so the owner's attributes count as the login's.
    const { rows } = await deploy.query(
      `SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles
        WHERE pg_has_role(current_user, oid, 'MEMBER') ORDER BY rolname`,
    );
    const names = rows.map((row: { rolname: string }) => row.rolname);
    expect(names).toEqual(expect.arrayContaining([LOGIN, OWNER]));
    // Owning the database makes the login pg_database_owner there; no other predefined role is reached.
    expect(names.filter((name: string) => name === "postgres" || (name.startsWith("pg_") && name !== "pg_database_owner"))).toEqual([]);
    for (const row of rows) {
      expect(row).toMatchObject({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false });
    }
  });

  it("apply the control tables, the app's migrations and its role split as the owner, and a second run applies nothing", async () => {
    const runtime = await applyMigrations(deploy, { app: `${APP}-runtime`, dir: RUNTIME_PG_MIGRATIONS, owner: OWNER, roleSplit: false });
    expect(runtime.ranAs).toBe(OWNER);
    const first = await applyMigrations(deploy, { app: APP, dir: MIGRATIONS, owner: OWNER });
    expect(first.applied.length).toBeGreaterThan(0);
    expect((await applyMigrations(deploy, { app: `${APP}-runtime`, dir: RUNTIME_PG_MIGRATIONS, owner: OWNER, roleSplit: false })).applied).toEqual([]);
    expect((await applyMigrations(deploy, { app: APP, dir: MIGRATIONS, owner: OWNER })).applied).toEqual([]);
  });
});
