/**
 * Test-only: the live tier's two-client database (`DATA-05b`). Code under
 * test runs on `runtime`, a pool logged in as the app's runtime role, so a
 * grant that role lacks fails the test as it would fail production; setup and
 * inspection run on `seed`, the configured privileged role. A job that logs
 * in as a role of its own (a drain, a prune) runs on `as(role)`.
 *
 * The database is a clone of a template (`prepareTemplateDatabase`) whose
 * `role-split.sql` created the role and its grants, or an empty one given
 * `ddl` that does. Each runtime role is given `LOGIN` with the configured
 * role's password, so every file and worker logs in with the one credential
 * the tier already holds, and its own `ALTER ROLE` defaults apply as they do
 * to a production login. Only a role the tier created is given it: one the
 * template build or the `ddl` marked (`live-roles.ts`); a role that stood on
 * the server before is refused, by name. The password reaches the server as
 * a SCRAM verifier, never as plaintext. Roles are cluster-global: a marked
 * role keeps `LOGIN` on the test server after `close`. A superuser,
 * `BYPASSRLS` or configured role is refused as a runtime role, since it would
 * pass every grant.
 */

import { Client, Pool } from "pg";
import type { PoolClient } from "pg";
import type { Queryable, RuntimePgConnection } from "../types.js";
import type { IsolatedDatabaseOptions, RawQuery } from "./isolated-database.js";
import { createIsolatedDatabase, driverConfig, withGrace } from "./isolated-database.js";
import type { LiveDbConfig } from "./live-db-config.js";
import { LiveDbConfigError, assertIdentifier } from "./live-db-config.js";
import { LIVE_ROLE_MARKER, markCreatedRoles, roleNames, rolesCreatedIn, scramSha256Verifier } from "./live-roles.js";

const POOL_END_GRACE_MS = 10_000;

const DEFAULT_RUNTIME_CONNECTIONS = 1;

/** One side of the database: a pool's query, raw rows, and a held session. */
export interface DatabaseSide {
  readonly client: Queryable;
  readonly raw: RawQuery;
  connect(): Promise<RuntimePgConnection>;
}

export interface RuntimeRoleDatabaseOptions extends Omit<IsolatedDatabaseOptions, "grantConnect"> {
  /** The runtime role code under test logs in as. */
  readonly role: string;
  /** The runtime pool's size; default 1. `maxConnections` sizes the seed side. */
  readonly runtimeConnections?: number;
}

export interface RuntimeRoleDatabase {
  readonly name: string;
  readonly role: string;
  /** Code under test: logged in as `role`. */
  readonly runtime: DatabaseSide;
  /**
   * Code under test that logs in as another role of the split, such as a
   * drain or prune job's; its pool opens on first use, sized as `runtime`.
   */
  as(role: string): DatabaseSide;
  /** Setup and inspection: the configured role. */
  readonly seed: DatabaseSide;
  /** Ends the runtime pools, then closes the database as `IsolatedDatabase.close` does. */
  close(options?: { readonly dropRoles?: readonly string[] }): Promise<void>;
}

function checkedRuntimeRole(role: string, configured: string): string {
  const checked = assertIdentifier(role);
  if (checked === configured || checked === "postgres" || checked.startsWith("pg_")) {
    throw new LiveDbConfigError(
      `refusing "${checked}" as a runtime role: it is the configured role, the bootstrap superuser or a predefined role, and would pass every grant.`,
    );
  }
  return checked;
}

function sideOf(pool: Pool): DatabaseSide {
  const raw: RawQuery = async (text, values) => {
    const result = await pool.query(text, values as unknown[] | undefined);
    return { rows: result.rows as Record<string, unknown>[] };
  };
  return {
    client: { query: raw },
    raw,
    async connect(): Promise<RuntimePgConnection> {
      const held: PoolClient = await pool.connect();
      let released = false;
      return {
        query: async (text, values) => {
          const result = await held.query(text, values as unknown[] | undefined);
          return { rows: result.rows as Record<string, unknown>[], command: result.command };
        },
        release: async () => {
          if (released) return;
          released = true;
          held.release();
        },
      };
    },
  };
}

/**
 * The role's login, its password the configured one, and the refusals. Under
 * an advisory lock taken in the configured database, since an advisory lock
 * is per database and every file, each on its own clone, alters the one
 * cluster-global role: two concurrent `ALTER ROLE`s of it fail.
 */
async function enableLogin(config: LiveDbConfig, role: string): Promise<void> {
  const session = new Client(driverConfig(config, config.database, `actionspace-runtime-pg-login/${role}`));
  session.on("error", () => undefined);
  const lockKey = `actionspace-runtime-login:${role}`;
  try {
    await session.connect();
    await session.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey]);
    const found = await session.query(
      "SELECT rolsuper, rolbypassrls, shobj_description(oid, 'pg_authid') AS marker FROM pg_roles WHERE rolname = $1",
      [role],
    );
    const row = found.rows[0] as Record<string, unknown> | undefined;
    if (row === undefined) {
      throw new LiveDbConfigError(`the runtime role "${role}" does not exist; the template's role-split.sql, or the ddl, creates it.`);
    }
    if (row["rolsuper"] === true || row["rolbypassrls"] === true) {
      throw new LiveDbConfigError(`refusing "${role}" as a runtime role: it is a superuser or bypasses row-level security, so no grant is tested.`);
    }
    if (row["marker"] !== LIVE_ROLE_MARKER) {
      throw new LiveDbConfigError(
        `refusing to give "${role}" LOGIN: it stood on the server before the live tier's build, so it may be a real role. ` +
          `Run the tier on a server without it, drop it so the template build creates and marks it, or, ` +
          `if the tier did create it, mark it: COMMENT ON ROLE ${role} IS '${LIVE_ROLE_MARKER}'.`,
      );
    }
    const grantee = assertIdentifier(role);
    if (config.password === undefined) {
      await session.query(`ALTER ROLE ${grantee} WITH LOGIN`);
    } else {
      // A verifier, not the password: the server stores it as given, and its log never sees the plaintext.
      const verifier = scramSha256Verifier(config.password);
      if (!/^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(verifier)) {
        throw new LiveDbConfigError(`the SCRAM verifier for "${role}" is malformed.`);
      }
      // A password cannot be a bind parameter of ALTER ROLE; format() quotes the verifier as a literal.
      const statement = await session.query("SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', $1::text, $2::text) AS sql", [
        grantee,
        verifier,
      ]);
      await session.query(String((statement.rows[0] as Record<string, unknown> | undefined)?.["sql"]));
    }
  } finally {
    // Ending the session releases the lock.
    await withGrace(session.end(), POOL_END_GRACE_MS);
  }
}

function poolFor(config: LiveDbConfig, database: string, role: string, max: number): Pool {
  const pool = new Pool({
    ...driverConfig({ ...config, user: role }, database, `actionspace-runtime-pg-runtime/${database}`),
    max,
    // Off: dropping an idle connection would end a transaction a suite paused mid-way.
    idleTimeoutMillis: 0,
    allowExitOnIdle: false,
  });
  // Forced teardown terminates backends on purpose.
  pool.on("connect", (client: PoolClient) => {
    client.on("error", () => undefined);
  });
  pool.on("error", () => undefined);
  return pool;
}

export async function createRuntimeRoleDatabase(
  config: LiveDbConfig,
  options: RuntimeRoleDatabaseOptions,
): Promise<RuntimeRoleDatabase> {
  const role = checkedRuntimeRole(options.role, config.user);
  const runtimeConnections = options.runtimeConnections ?? DEFAULT_RUNTIME_CONNECTIONS;
  if (!Number.isInteger(runtimeConnections) || runtimeConnections < 1) {
    throw new LiveDbConfigError(`runtimeConnections must be a positive integer; refusing ${String(runtimeConnections)}.`);
  }
  const seed = await createIsolatedDatabase(config, {
    ...(options.name === undefined ? {} : { name: options.name }),
    ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
    ...(options.maxConnections === undefined ? {} : { maxConnections: options.maxConnections }),
    ...(options.template === undefined ? {} : { template: options.template }),
  });
  try {
    const ddl = options.ddl ?? [];
    if (ddl.length > 0) {
      // A role the ddl creates is the live tier's own, so it is marked as a template build's are.
      const before = await roleNames(seed.client);
      for (const statement of ddl) await seed.raw(statement);
      await markCreatedRoles(seed.client, before, new Set(ddl.flatMap((statement) => [...rolesCreatedIn(statement)])));
    }
    await seed.raw(`GRANT CONNECT ON DATABASE ${assertIdentifier(seed.name)} TO ${assertIdentifier(role)}`);
  } catch (cause) {
    await seed.close();
    throw cause;
  }

  const pools = new Map<string, Promise<Pool>>();
  /** A role's pool, opened once: its login enabled and, past the first, its CONNECT granted. */
  const open = (name: string, max: number): Promise<Pool> => {
    const checked = checkedRuntimeRole(name, config.user);
    let pending = pools.get(checked);
    if (pending === undefined) {
      pending = (async () => {
        if (checked !== role) await seed.raw(`GRANT CONNECT ON DATABASE ${assertIdentifier(seed.name)} TO ${assertIdentifier(checked)}`);
        await enableLogin(config, checked);
        return poolFor(config, seed.name, checked, max);
      })();
      pools.set(checked, pending);
    }
    return pending;
  };

  let runtime: Pool;
  try {
    runtime = await open(role, runtimeConnections);
  } catch (cause) {
    await seed.close();
    throw cause;
  }

  const deferredSide = (pool: Promise<Pool>): DatabaseSide => {
    const raw: RawQuery = async (text, values) => sideOf(await pool).raw(text, values);
    return { client: { query: raw }, raw, connect: async () => sideOf(await pool).connect() };
  };

  let ended: Promise<void> | undefined;
  const endPools = (): Promise<void> =>
    (ended ??= Promise.all(
      [...pools.values()].map((pending) =>
        pending.then(
          (pool) => withGrace(pool.end(), POOL_END_GRACE_MS),
          () => undefined,
        ),
      ),
    ).then(() => undefined));

  return {
    name: seed.name,
    role,
    runtime: sideOf(runtime),
    as: (other: string) => deferredSide(open(other, runtimeConnections)),
    seed: { client: seed.client, raw: seed.raw, connect: () => seed.connect() },
    async close(closeOptions = {}): Promise<void> {
      await endPools();
      await seed.close(closeOptions);
    },
  };
}
