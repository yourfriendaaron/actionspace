/* eslint-disable actionspace/no-sql-interpolation -- the run's roles and database are asserted identifiers the test-support names */
/**
 * The fixture kernel's one bring-up on a real database, as a deploy runs it:
 * an isolated database with the run's own role split, the kernel composed
 * from the caller's settings, `migrate` and `reconcile` as the migration
 * owner, the cold start on the owner role's pool, then what `main serve`
 * builds before it listens: the runtime as the runtime role, with an active
 * signing key. Test-only; the live suites and the journeys' stack each start
 * the kernel through it.
 *
 * The roles are named after the run's database. Roles are cluster-global, so
 * a fixed name would be shared with every other run: a run killed before its
 * close leaves a database owning objects under that role, and every later
 * close then fails at DROP ROLE (2BP01); two runs at once would drop each
 * other's roles.
 */

import { runColdStart } from "@yourfriendaaron/kernel/commands/cold-start";
import type { ColdStartManifest } from "@yourfriendaaron/kernel/commands/cold-start";
import { createStaticCredential } from "@yourfriendaaron/kernel/adapters/static-credential/credential";
import { migrate } from "@yourfriendaaron/kernel/commands/migrate";
import { reconcile } from "@yourfriendaaron/kernel/commands/reconcile";
import { resetKernelComposition } from "@yourfriendaaron/kernel/composition";
import { openPool } from "@yourfriendaaron/kernel/database";
import type { createKernelLogger } from "@yourfriendaaron/kernel/log-events";
import { createPool, ensureSigningKey, provider } from "@yourfriendaaron/kernel/main";
import { createKernelRuntime } from "@yourfriendaaron/kernel/runtime";
import type { KernelRuntime } from "@yourfriendaaron/kernel/runtime";
import { resetKernelSurfaces } from "@yourfriendaaron/kernel/surfaces/config";
import { createIsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { IsolatedDatabase, LiveDbConfig } from "@yourfriendaaron/runtime-pg/test-support";
import { composeFixtureKernel } from "../src/kernel.js";
import type { FixtureKernelSettings } from "../src/kernel.js";

type Logger = ReturnType<typeof createKernelLogger>;

export interface FixtureRoles {
  readonly owner: string;
  readonly runtime: string;
  readonly operator: string;
}

/** What the caller's settings are built on: this run's database. */
export interface FixtureDatabase {
  /** The runtime role's connection URL, what the kernel serves on. */
  readonly databaseUrl: string;
  /** The configured login's URL, what the migration runner connects with. */
  readonly migrationDatabaseUrl: string;
  readonly databaseRoles: NonNullable<FixtureKernelSettings["databaseRoles"]>;
}

export interface FixtureKernelOptions {
  readonly live: LiveDbConfig;
  /** The isolated database's name prefix. */
  readonly prefix: string;
  readonly maxConnections?: number;
  /** The logger the deploy's steps and the runtime write to. */
  readonly logger: Logger;
  /** Whether the runtime is given the composed identity provider, as `main serve` gives it (default true). */
  readonly provider?: boolean;
  /** The runtime's clock (default the wall clock). */
  readonly now?: () => Date;
  settings(database: FixtureDatabase): FixtureKernelSettings;
}

export interface FixtureKernel {
  readonly db: IsolatedDatabase;
  readonly roles: FixtureRoles;
  /** The settings the kernel was composed with. */
  readonly settings: FixtureKernelSettings;
  /** A pool as the owner role: the cold start's, and the caller's for seeding. */
  readonly owner: ReturnType<typeof openPool>["db"];
  readonly coldStart: ColdStartManifest;
  readonly runtime: KernelRuntime;
  /** The runtime role's pool the runtime serves on. */
  readonly runtimeDb: ReturnType<typeof createPool>["db"];
  /** A URL on the run's database, as one role of the split when named. */
  databaseUrl(role?: string): string;
  /** Ends both pools, resets the composition and surfaces, and drops the database and the run's roles. Idempotent. */
  close(): Promise<void>;
}

export async function startFixtureKernel(options: FixtureKernelOptions): Promise<FixtureKernel> {
  const { live, logger } = options;
  const db = await createIsolatedDatabase(live, {
    prefix: options.prefix,
    ...(options.maxConnections === undefined ? {} : { maxConnections: options.maxConnections }),
  });
  const roles: FixtureRoles = { owner: `${db.name}_owner`, runtime: `${db.name}_runtime`, operator: `${db.name}_operator` };
  const closers: (() => Promise<void> | void)[] = [
    () => db.close({ dropRoles: Object.values(roles) }),
    () => {
      resetKernelComposition();
      resetKernelSurfaces();
    },
  ];
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const step of closers.reverse()) await step();
  };

  const databaseUrl = (role?: string): string => {
    const url = new URL(`postgresql://${live.host}:${String(live.port)}/${db.name}`);
    url.username = encodeURIComponent(live.user);
    if (live.password !== undefined) url.password = encodeURIComponent(live.password);
    url.searchParams.set("sslmode", live.sslmode);
    // The role's privileges, and the search path the role split names for the runtime login.
    if (role !== undefined) url.searchParams.set("options", `-c role=${role} -c search_path=kernel,public`);
    return url.toString();
  };

  try {
    for (const role of Object.values(roles)) await db.raw(`CREATE ROLE ${role} NOLOGIN`);
    // The migration runner assumes the owner, which needs CREATE on the database.
    await db.raw(`GRANT CREATE ON DATABASE ${db.name} TO ${roles.owner}`);

    const settings = options.settings({
      databaseUrl: databaseUrl(roles.runtime),
      migrationDatabaseUrl: databaseUrl(),
      databaseRoles: { ...roles, readOnly: null },
    });
    await composeFixtureKernel(settings);

    // The deploy's steps, in order, on an empty database.
    await migrate(logger);
    await reconcile(logger);
    const owner = openPool({ url: databaseUrl(roles.owner), credential: createStaticCredential(), logger });
    closers.push(owner.close);
    const coldStart = await runColdStart({ db: owner.db });

    const pool = createPool(logger);
    closers.push(pool.close);
    const runtime = await createKernelRuntime({
      db: pool.db,
      ...(options.provider === false ? {} : { provider: provider() }),
      ...(options.now === undefined ? {} : { now: options.now }),
      logger,
    });
    await ensureSigningKey(runtime);

    return { db, roles, settings, owner: owner.db, coldStart, runtime, runtimeDb: pool.db, databaseUrl, close };
  } catch (cause) {
    await close();
    throw cause;
  }
}
