/**
 * `deployPrincipal` (`DATA-28`): the control-table migrations and their grants
 * run as a login with no SUPERUSER, CREATEROLE, CREATEDB or BYPASSRLS, as a
 * managed host's deploy does, and a migration that needs one of those fails
 * here instead of at the first deploy.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations, controlTableGrants, effectIntentGrants, jobSubjectLeaseGrants, RUNTIME_PG_MIGRATIONS } from "../../src/index.js";
import { createIsolatedDatabase, deployPrincipal } from "../../src/test-support/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { liveDbConfig } from "./env.js";
import { LIVE_ROLES } from "./template.js";
import { liveTemplate } from "./support.js";

const LOGIN = `deploy_principal_${randomBytes(4).toString("hex")}`;
const PRIVILEGED_LOGIN = `${LOGIN}_cr`;
const PRIVILEGED_OWNER = `${LOGIN}_cr_owner`;
const PREDEFINED_LOGIN = `${LOGIN}_pg`;
const PREDEFINED_OWNER = `${LOGIN}_pg_owner`;

let db: IsolatedDatabase;
let deploy: Client;
const dirs: string[] = [];

function migrationsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "actionspace-deploy-principal-"));
  dirs.push(dir);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

beforeAll(async () => {
  // The live split's roles stand once the template is built: provisioned, as a host provisions them once.
  await liveTemplate();
  db = await createIsolatedDatabase(liveDbConfig, { prefix: "deploy_principal" });
  deploy = new Client({ connectionString: await deployPrincipal(liveDbConfig, { login: LOGIN, database: db.name, memberOf: [LIVE_ROLES.owner] }) });
  deploy.on("error", () => undefined);
  await deploy.connect();
});

afterAll(async () => {
  await deploy?.end().catch(() => undefined);
  await db?.close({ dropRoles: [LOGIN] });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("migrations under the deploy principal (DATA-28)", () => {
  it("logs in as a login with no superuser, CREATEROLE, CREATEDB or BYPASSRLS", async () => {
    const { rows } = await deploy.query(
      "SELECT current_user AS login, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = current_user",
    );
    expect(rows).toEqual([{ login: LOGIN, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false }]);
  });

  it("applies the control-table migrations as the owner and their grants, and a second run changes nothing", async () => {
    const owner = LIVE_ROLES.owner;
    const first = await applyMigrations(deploy, { app: "runtime-pg", dir: RUNTIME_PG_MIGRATIONS, owner, roleSplit: false });
    expect(first.ranAs).toBe(owner);
    expect(first.applied).toEqual(readdirSync(RUNTIME_PG_MIGRATIONS).filter((file) => file.endsWith(".sql")).sort());
    const grants = controlTableGrants({
      invocation: LIVE_ROLES.invocation,
      domains: [LIVE_ROLES.domain],
      drain: LIVE_ROLES.drain,
      prune: LIVE_ROLES.prune,
    }).concat(jobSubjectLeaseGrants({ job: LIVE_ROLES.invocation }), effectIntentGrants({ invocation: LIVE_ROLES.invocation, domains: [LIVE_ROLES.domain], prune: LIVE_ROLES.prune, erasure: [LIVE_ROLES.domain] }));
    const split = migrationsDir({ "role-split.sql": grants.map((grant) => `${grant};`).join("\n") });
    expect(await applyMigrations(deploy, { app: "runtime-pg-grants", dir: split, owner })).toMatchObject({ roleSplitStatements: grants.length });
    expect((await applyMigrations(deploy, { app: "runtime-pg", dir: RUNTIME_PG_MIGRATIONS, owner, roleSplit: false })).applied).toEqual([]);
    const owners = await db.raw("SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'runtime'");
    expect(owners.rows).toEqual([{ tableowner: owner }]);
  });

  it("fails a migration that needs a privilege the deploy principal lacks", async () => {
    const dir = migrationsDir({ "0000_role.sql": `CREATE ROLE ${LOGIN}_needs_createrole NOLOGIN;` });
    await expect(applyMigrations(deploy, { app: "needs-createrole", dir, roleSplit: false })).rejects.toThrow(/permission denied to create role/);
  });

  it("refuses the configured role as the deploy login", async () => {
    await expect(deployPrincipal(liveDbConfig, { login: liveDbConfig.user, database: db.name })).rejects.toThrow(/configured role/);
  });

  it("refuses a login whose assumed owner holds CREATEROLE, since the migrations run as that owner", async () => {
    const other = await createIsolatedDatabase(liveDbConfig, { prefix: "deploy_principal_cr" });
    try {
      await other.raw(`CREATE ROLE ${PRIVILEGED_OWNER} NOLOGIN CREATEROLE`);
      await expect(
        deployPrincipal(liveDbConfig, { login: PRIVILEGED_LOGIN, database: other.name, memberOf: [PRIVILEGED_OWNER] }),
      ).rejects.toThrow(new RegExp(`can reach ${PRIVILEGED_OWNER}`));
    } finally {
      await other.close({ dropRoles: [PRIVILEGED_LOGIN, PRIVILEGED_OWNER] });
    }
  });

  it("refuses a login whose assumed owner is a member of a predefined role other than pg_database_owner", async () => {
    const other = await createIsolatedDatabase(liveDbConfig, { prefix: "deploy_principal_pg" });
    try {
      await other.raw(`CREATE ROLE ${PREDEFINED_OWNER} NOLOGIN`);
      await other.raw(`GRANT pg_read_all_data TO ${PREDEFINED_OWNER}`);
      await expect(
        deployPrincipal(liveDbConfig, { login: PREDEFINED_LOGIN, database: other.name, memberOf: [PREDEFINED_OWNER] }),
      ).rejects.toThrow(/can reach pg_read_all_data/);
    } finally {
      await other.close({ dropRoles: [PREDEFINED_LOGIN, PREDEFINED_OWNER] });
    }
  });
});
