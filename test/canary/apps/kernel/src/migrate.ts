/**
 * The deploy's migrate, run before a release starts, on the migration login
 * (`DATA-03`, `DATA-05`): runtime-pg's control tables, the kernel package's
 * migrations and its role split, then each declared app's migrations
 * (`ARCH-26`) the environment holds (production leaves out an app declared
 * not to deploy), after which the runner re-applies the app's role-split.sql, and
 * last the control-table grants of each app that runs the capability runtime
 * on them. Every run applies the role splits and grants again, so a second run must leave every grant as the first left it.
 * One session: the runner's `SET ROLE`, advisory lock and per-file
 * transactions are session state.
 */

import { join } from "node:path";
import { Client } from "pg";
import { logMigrateApplied, migrateKernel } from "@yourfriendaaron/kernel/commands/migrate";
import { DEFAULT_KERNEL_DATABASE_ROLES } from "@yourfriendaaron/kernel/commands/role-split";
import { createKernelLogger } from "@yourfriendaaron/kernel/log-events";
import { applyMigrations, controlTableGrants, runMain, RUNTIME_PG_MIGRATIONS } from "@yourfriendaaron/runtime-pg";
import type { ControlTableRoles } from "@yourfriendaaron/runtime-pg";
import type { DeclaredEnvironment } from "@yourfriendaaron/kernel/declared-apps";
import { DECLARED_APPS, migratedApps, rolePrefix, runsOnControlTables } from "./config/apps.js";
import { migrationDatabaseUrl } from "./config/database.js";

/** An app's roles on the control tables: its pool's login role invokes, and its drain and prune run as their own. */
const controlRoles = (app: string): ControlTableRoles => ({
  invocation: `${rolePrefix(app)}_runtime`,
  domains: [],
  drain: `${rolePrefix(app)}_audit_drain`,
  prune: `${rolePrefix(app)}_runtime_prune`,
});

/** The environment the migrate runs for, the command line's one argument: production leaves out an app declared not to deploy. */
function environment(): DeclaredEnvironment {
  const given = process.argv[2];
  if (given !== "local" && given !== "production") throw new Error("name the environment: node migrate.js local|production");
  return given;
}

const logger = createKernelLogger();

async function main(): Promise<void> {
  const apps = migratedApps(DECLARED_APPS, environment());
  const client = new Client({ connectionString: migrationDatabaseUrl() });
  await client.connect();
  try {
    await applyMigrations(client, {
      app: "kernel-runtime",
      dir: RUNTIME_PG_MIGRATIONS,
      owner: DEFAULT_KERNEL_DATABASE_ROLES.owner,
      roleSplit: false,
    });
    logMigrateApplied(logger, await migrateKernel(client));
    for (const app of apps) {
      await applyMigrations(client, { app: app.name, dir: join(app.directory, "migrations"), owner: `${rolePrefix(app.name)}_migration_owner` });
    }
    // The database's one set of control tables is the kernel owner's; an app whose server runs the capability runtime
    // on them gets what runtime-pg's ports run as each (DATA-05), granted by the migration login after the app's split
    // made the roles. Every run grants them again, which changes nothing.
    for (const app of apps.filter(runsOnControlTables)) {
      for (const statement of controlTableGrants(controlRoles(app.name))) await client.query(statement);
    }
  } finally {
    await client.end();
  }
}

await runMain(main, { logger, event: "migrate_failed" });
