/**
 * The kernel's migration command (`DATA-03`, `DATA-05`): applies
 * `migrations/` under the package's own ledger key, then the role split
 * rendered for the composition's role names, in one transaction under the
 * same ledger key's lock (`applyKernelRoleSplit`). One client, not a pool: the
 * runner's `SET ROLE`, its advisory lock and its per-file transactions are
 * session state. The connection string is never logged (`SEC-05`).
 *
 * The first file is the baseline (`0001_kernel_baseline.sql`). On an empty
 * database it runs; on a database whose kernel schema an earlier history
 * built, the runner adopts it only when every owned table, index and
 * constraint equals `baseline/0001_kernel_baseline.objects.json`, and
 * refuses the run before any DDL otherwise. The two checks that hold the
 * service binding and the policy receipts to one app name are the one part
 * adoption reads live: `0004_app_name_checks.sql` drops both, so the app name
 * they hold is not part of the schema an adopted database ends with. A host
 * whose own ledger already records that history keeps it, frozen, under its
 * own key.
 *
 * NO MANIFEST CHECK: the files and the role split carry no issuer, audience
 * or redirect URI, so no manifest can change what this writes.
 */

import { readFileSync } from "node:fs";
import { Client } from "pg";
import { applyMigrations, applyRoleSplit, assertIdentifier } from "@yourfriendaaron/runtime-pg";
import type { BaselineAdoption, MigrateReport, Queryable, SchemaObjects } from "@yourfriendaaron/runtime-pg";
import type { Logger } from "@yourfriendaaron/capability";
import { kernelComposition, requireComposed } from "../composition.js";
import { processLogger } from "../main.js";
import { DEFAULT_KERNEL_DATABASE_ROLES, kernelRoleSplit } from "./role-split.js";
import type { KernelDatabaseRoles } from "./role-split.js";

/** The package's migrations, reached identically from `src/` and `dist/`. */
export const KERNEL_MIGRATIONS_DIR: URL = new URL("../../migrations/", import.meta.url);

/** The package's key in the migration ledger, beside any key a host's own history holds. */
export const KERNEL_MIGRATIONS_APP = "@yourfriendaaron/kernel";

/** The baseline's filename; it sorts first. */
export const KERNEL_BASELINE_FILE = "0001_kernel_baseline.sql";

/** What the baseline creates, as `describeSchemaObjects` reads it after the baseline ran on an empty database. */
export const KERNEL_BASELINE_OBJECTS_FILE: URL = new URL("../../baseline/0001_kernel_baseline.objects.json", import.meta.url);

/** The baseline and its owned objects, for `applyMigrations`. */
export function kernelBaseline(): BaselineAdoption {
  const objects = JSON.parse(readFileSync(KERNEL_BASELINE_OBJECTS_FILE, "utf8")) as SchemaObjects;
  return { file: KERNEL_BASELINE_FILE, objects };
}

/** The two baseline checks that hold a table to one app name. */
const APP_NAME_CHECKS: readonly string[] = ["ck_service_app_binding_app", "ck_spend_policy_sync_app"];

/**
 * The one shape those checks are written in, as `pg_get_constraintdef` prints
 * it: the app name is the only part of the definition that is not fixed.
 */
const APP_NAME_CHECK_SHAPE = /^CHECK \(\(app_name = '(?:[^']|'')*'::text\)\)$/;

/** The two checks as the live catalog states them, in the shape adoption compares. */
const LIVE_APP_NAME_CHECKS_SQL = `SELECT t.relname AS table_name, k.conname AS name, pg_get_constraintdef(k.oid) AS definition
  FROM pg_constraint k
  JOIN pg_class t ON t.oid = k.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
 WHERE n.nspname = $1 AND t.relname = ANY($2::text[]) AND k.conname = ANY($3::text[]) AND k.contype = 'c'`;

/**
 * The baseline's objects with its two app-name checks taken as the live schema
 * states them, when both are that one shape: an earlier history that built the
 * schema for another app adopts, because 0004 drops both checks and the app
 * name in them never reaches the migrated schema. A live check of any other
 * shape, or a missing one, stands as committed, so the comparison refuses it
 * with every other difference.
 */
async function adoptionBaseline(db: Queryable): Promise<BaselineAdoption> {
  const baseline = kernelBaseline();
  const owned = baseline.objects.constraints.filter((constraint) => APP_NAME_CHECKS.includes(constraint.name));
  const tables = [...new Set(owned.map((constraint) => constraint.table))];
  const { rows } = await db.query(LIVE_APP_NAME_CHECKS_SQL, [baseline.objects.schema, tables, [...APP_NAME_CHECKS]]);
  const live = new Map(rows.map((row) => [`${String(row["table_name"])}.${String(row["name"])}`, String(row["definition"])]));
  const constraints = baseline.objects.constraints.map((constraint) => {
    const liveDefinition = live.get(`${constraint.table}.${constraint.name}`);
    return liveDefinition !== undefined &&
      APP_NAME_CHECK_SHAPE.test(constraint.definition) &&
      APP_NAME_CHECK_SHAPE.test(liveDefinition)
      ? { ...constraint, definition: liveDefinition }
      : constraint;
  });
  return { file: baseline.file, objects: { ...baseline.objects, constraints } };
}

export interface MigrateKernelOptions {
  /** Defaults to `DEFAULT_KERNEL_DATABASE_ROLES`. */
  roles?: KernelDatabaseRoles;
  /** The ledger's schema; the runner's default when absent. */
  trackingSchema?: string;
  /** Apply the role split after the files. Default true. */
  roleSplit?: boolean;
  /**
   * Run the files as the migration owner once that role stands. Default true;
   * a test template built by one principal, with no role split, passes false.
   */
  assumeOwner?: boolean;
  lockTimeoutMs?: number;
}

/** The runner's ledger schema when the composition names none (runtime-pg's default). */
const DEFAULT_TRACKING_SCHEMA = "actionspace_migrations";

export interface KernelRoleSplitOptions {
  /** The ledger's schema, whose lock the split runs under; the runner's default when absent. */
  trackingSchema?: string;
  /** Bounds the split's waits for locks, in milliseconds (`applyRoleSplit`). Default the runner's. */
  lockTimeoutMs?: number;
}

/**
 * Applies the role split's statements in order, in one transaction: a run
 * that fails partway leaves every grant and policy as it stood, so the
 * runtime role never holds a write on the client table without the policies
 * that restrict it, and a policy's drop and re-create are never seen apart.
 * Its locks are bounded as `applyRoleSplit` states.
 * The transaction first takes the migration runner's own lock for the
 * package's ledger key (`applyMigrations`, a session lock on the same key),
 * so a split waits for a concurrent migration or split rather than
 * interleaving with it. A role that stands is not created again, and only a
 * `CREATE ROLE` that a concurrent run on another database of the server beat
 * is tolerated, under a savepoint: a swallowed grant would silently not land.
 * `db` is one session. Returns the number of statements run.
 */
export async function applyKernelRoleSplit(
  db: Queryable,
  roles: Readonly<KernelDatabaseRoles> = DEFAULT_KERNEL_DATABASE_ROLES,
  options: KernelRoleSplitOptions = {},
): Promise<number> {
  const statements = kernelRoleSplit(roles);
  const ledger = assertIdentifier(options.trackingSchema ?? DEFAULT_TRACKING_SCHEMA, "tracking schema");
  return applyRoleSplit(db, { statements }, {
    app: KERNEL_MIGRATIONS_APP,
    // The runner's key for this ledger and app: the split and a migration run one at a time.
    advisoryLockKey: `${ledger}.applied:${KERNEL_MIGRATIONS_APP}`,
    ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
  });
}

/** Applies the package's migrations and its role split on one session. */
export async function migrateKernel(db: Queryable, options: MigrateKernelOptions = {}): Promise<MigrateReport> {
  const roles = options.roles ?? DEFAULT_KERNEL_DATABASE_ROLES;
  const report = await applyMigrations(db, {
    app: KERNEL_MIGRATIONS_APP,
    dir: KERNEL_MIGRATIONS_DIR,
    ...(options.assumeOwner === false ? {} : { owner: roles.owner }),
    roleSplit: false,
    baseline: await adoptionBaseline(db),
    ...(options.trackingSchema === undefined ? {} : { trackingSchema: options.trackingSchema }),
    ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
  });
  const roleSplitStatements =
    options.roleSplit === false
      ? 0
      : await applyKernelRoleSplit(db, roles, {
          ...(options.trackingSchema === undefined ? {} : { trackingSchema: options.trackingSchema }),
          ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
        });
  return { ...report, roleSplitStatements };
}

/** The `migrate_applied` line: the files a run applied and counted, the baseline it adopted, and the role it ran as. */
export function logMigrateApplied(logger: Logger, report: MigrateReport): void {
  logger.internal("migrate_applied", {
    applied: report.applied.join(","),
    applied_count: report.applied.length,
    already_applied: report.alreadyApplied.length,
    ...(report.adopted === undefined ? {} : { adopted: report.adopted }),
    ran_as: report.ranAs ?? "connecting principal (the role split has not run yet)",
    role_split_statements: report.roleSplitStatements,
  });
}

/** The command: connects with the composition's migration URL, migrates, and logs identifiers only. */
export async function migrate(logger: Logger = processLogger()): Promise<MigrateReport> {
  const composition = kernelComposition();
  const url = requireComposed("migrationDatabaseUrl", "the migration command has nothing to connect to")();
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const report = await migrateKernel(client, {
      roles: composition.databaseRoles,
      ...(composition.migrationTrackingSchema === undefined ? {} : { trackingSchema: composition.migrationTrackingSchema }),
    });
    logMigrateApplied(logger, report);
    return report;
  } finally {
    await client.end();
  }
}
