/**
 * Live harness (`DATA-05b`): one database per test FILE, cloned from the live
 * template (`template.ts`), emptied before each `createLocalDb()`. Code under
 * test runs on `runtime`, logged in as the invocation role the template's
 * role split grants; `client`, `raw` and `connect` are the privileged seed
 * side, for setup and inspection. A suite that creates a (cluster-global)
 * role names it in `closeLocalDb({ dropRoles })`.
 */

import type { RuntimePgConnection, Queryable } from "../../src/types.js";
import { RUNTIME_PG_TABLES } from "../../src/types.js";
import { assertIdentifier, assertTableName } from "../../src/identifier.js";
import { createIsolatedDatabase, createRuntimeRoleDatabase, prepareTemplateDatabase } from "../../src/test-support/index.js";
import type { DatabaseSide, IsolatedDatabase, RawQuery, RuntimeRoleDatabase } from "../../src/test-support/index.js";
import { liveDbConfig } from "./env.js";
import { LIVE_ROLES, LIVE_TEMPLATE } from "./template.js";

export type { RawQuery };

/** Per file; the global setup has built it, so this finds it standing. */
let template: Promise<string> | undefined;

export function liveTemplate(): Promise<string> {
  return (template ??= prepareTemplateDatabase(liveDbConfig, LIVE_TEMPLATE).then((built) => built.name));
}

/** For suites that need real concurrency: a clone of the live template, on the seed role. The caller closes it. */
export async function createPooledDb(maxConnections: number, extraDdl: readonly string[] = []): Promise<IsolatedDatabase> {
  return createIsolatedDatabase(liveDbConfig, { template: await liveTemplate(), ddl: extraDdl, maxConnections });
}

/** A clone of the live template whose code under test logs in as `role`. The caller closes it. */
export async function createRoleDb(
  role: string = LIVE_ROLES.invocation,
  options: { readonly maxConnections?: number; readonly runtimeConnections?: number } = {},
): Promise<RuntimeRoleDatabase> {
  return createRuntimeRoleDatabase(liveDbConfig, { template: await liveTemplate(), role, ...options });
}

export interface LocalDb {
  client: Queryable;
  raw: RawQuery;
  connect: () => Promise<RuntimePgConnection>;
  /** Logged in as the invocation role: hand this to code under test. */
  runtime: DatabaseSide;
  /** Logged in as another role of the split (`LIVE_ROLES`), for a job's code under test. */
  as: (role: string) => DatabaseSide;
}

/** Per file: the module registry is per file. */
let instance: Promise<RuntimeRoleDatabase> | undefined;

/** Serializes resets so one harness's TRUNCATE never interleaves with the next. */
let resets: Promise<unknown> = Promise.resolve();


function database(): Promise<RuntimeRoleDatabase> {
  return (instance ??= createRoleDb());
}

function fresh(): Promise<RuntimeRoleDatabase> {
  const run = resets.then(async () => {
    const db = await database();
    await db.seed.raw("ROLLBACK");
    await db.seed.raw("RESET ROLE");
    await db.runtime.raw("ROLLBACK");
    const admit = assertTableName(RUNTIME_PG_TABLES.rate_limit_admit);
    const spend = assertTableName(RUNTIME_PG_TABLES.budget_spend);
    const micro = assertTableName(RUNTIME_PG_TABLES.budget_spend_micro ?? "");
    const idempotency = assertTableName(RUNTIME_PG_TABLES.idempotency_key);
    const outbox = assertTableName(RUNTIME_PG_TABLES.audit_outbox);
    const leases = assertTableName(RUNTIME_PG_TABLES.job_subject_lease);
    const intents = assertTableName(RUNTIME_PG_TABLES.effect_intent);
    const policyCap = assertTableName(RUNTIME_PG_TABLES.spend_policy_cap ?? "");
    const policyRevision = assertTableName(RUNTIME_PG_TABLES.spend_policy_revision ?? "");
    await db.seed.raw(
      `TRUNCATE ${admit}, ${spend}, ${micro}, ${idempotency}, ${outbox}, ${leases}, ${intents}, ${policyCap}, ${policyRevision} RESTART IDENTITY`,
    );
    return db;
  });
  resets = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function deferred(ready: Promise<DatabaseSide>): DatabaseSide {
  const raw: RawQuery = async (text, values) => (await ready).raw(text, values);
  return {
    client: { query: raw },
    raw,
    connect: async () => (await ready).connect(),
  };
}

/**
 * Synchronous because its callers are; the reset happens on first use, so a
 * failure surfaces in the test that triggered it.
 */
export function createLocalDb(): LocalDb {
  const ready = fresh();
  const seed = deferred(ready.then((db) => db.seed));
  return {
    ...seed,
    runtime: deferred(ready.then((db) => db.runtime)),
    as: (role) => deferred(ready.then((db) => db.as(role))),
  };
}

/** Register in `afterAll`. `dropRoles`: roles this file created; nothing else sweeps them. */
export function closeLocalDb(options: { readonly dropRoles?: readonly string[] } = {}): Promise<void> {
  const pending = instance;
  instance = undefined;
  resets = Promise.resolve();
  return pending === undefined ? Promise.resolve() : pending.then((db) => db.close(options));
}

export function testClock(start: string): { now: () => Date; advance: (seconds: number) => void } {
  let current = new Date(start).getTime();
  return {
    now: () => new Date(current),
    advance: (seconds: number) => {
      current += seconds * 1000;
    },
  };
}

/** Only a superuser can create, assume and hand ownership to roles without extra memberships. */
export async function canManageRoles(raw: RawQuery): Promise<boolean> {
  const found = await raw("SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user");
  return found.rows[0]?.["can"] === true;
}

export const NEEDS_SUPERUSER =
  "creates, assumes and hands ownership to roles, so it needs a superuser LIVE_DB_USER (the CI service's is one)";

export async function connectAs(
  connect: () => Promise<RuntimePgConnection>,
  role: string,
): Promise<RuntimePgConnection> {
  const assumed = assertIdentifier(role, "role");
  const connection = await connect();
  await connection.query(`SET ROLE ${assumed}`);
  return {
    query: (text, values) => connection.query(text, values),
    release: async () => {
      await connection.query("RESET ROLE").catch(() => undefined);
      await connection.release();
    },
  };
}

export function queryAs(connect: () => Promise<RuntimePgConnection>, role: string): Queryable {
  return {
    query: async (text, values) => {
      const connection = await connectAs(connect, role);
      try {
        return await connection.query(text, values);
      } finally {
        await connection.release();
      }
    },
  };
}
