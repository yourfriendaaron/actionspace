/**
 * Test-only: one private PostgreSQL database per caller on the live tier's
 * server, created empty or as a clone of a template database
 * (`prepareTemplateDatabase`), then given the caller's DDL, and dropped
 * `WITH (FORCE)` on `close`. A clone copies no database-level grant, so
 * `grantConnect` names the roles that log in to it.
 *
 * The pool defaults to one connection so `BEGIN`…`COMMIT` through `client`/`raw`
 * stays on one session. Roles are cluster-global: a suite that creates one uses
 * a file-unique name and passes it to `close({ dropRoles })`. `close` never
 * drops the configured database or role, server databases, `postgres` or
 * `pg_*`. Identifiers are checked by `assertIdentifier` (`ARCH-06`, `SEC-06`).
 */

import { randomBytes } from "node:crypto";
import { Client, Pool } from "pg";
import type { ClientConfig, PoolClient } from "pg";
import type { Queryable, RuntimePgConnection } from "../types.js";
import type { LiveDbConfig, LiveDbSslMode } from "./live-db-config.js";
import { LiveDbConfigError, assertIdentifier, describeLiveDbConfig, liveDbConfigForDatabase } from "./live-db-config.js";

export type RawQuery = (
  text: string,
  values?: readonly unknown[],
) => Promise<{ rows: Record<string, unknown>[] }>;

const DEFAULT_DATABASE_PREFIX = "actionspace_test";

const DEFAULT_MAX_CONNECTIONS = 1;

/** Server databases, refused even as a hand-passed `name`. */
const RESERVED_DATABASES = new Set(["postgres", "template0", "template1"]);

const POOL_END_GRACE_MS = 10_000;

export interface IsolatedDatabaseOptions {
  /** Applied to the fresh database, in order. */
  readonly ddl?: readonly string[];
  readonly name?: string;
  /** Default `actionspace_test`. */
  readonly prefix?: string;
  /** Default 1 (one session). */
  readonly maxConnections?: number;
  /** A template database to clone (`CREATE DATABASE ... TEMPLATE`); default an empty database. */
  readonly template?: string;
  /** Roles granted `CONNECT` on the new database. */
  readonly grantConnect?: readonly string[];
}

export interface IsolatedDatabase {
  readonly name: string;
  readonly client: Queryable;
  readonly raw: RawQuery;
  connect(): Promise<RuntimePgConnection>;
  /**
   * End the pool, drop the database, then drop `dropRoles` (roles the caller
   * created). Idempotent and retryable; concurrent calls share one attempt.
   */
  close(options?: { readonly dropRoles?: readonly string[] }): Promise<void>;
}

function checkedDatabaseName(name: string, configured: string): string {
  const checked = assertIdentifier(name);
  if (checked === configured) {
    throw new LiveDbConfigError(
      `refusing to use "${checked}" as an isolated database: it is the configured database (LIVE_DB_NAME).`,
    );
  }
  if (RESERVED_DATABASES.has(checked)) {
    throw new LiveDbConfigError(
      `refusing to use "${checked}" as an isolated database: it belongs to the server, not to a test.`,
    );
  }
  return checked;
}

/**
 * Never the configured role, `postgres`, or a predefined `pg_*` role: the
 * server's dependency checks do not reliably refuse such a drop.
 */
function checkedRoleName(name: string, configured: string): string {
  const checked = assertIdentifier(name);
  if (checked === configured) {
    throw new LiveDbConfigError(
      `refusing to drop "${checked}" as a fixture role: it is the configured role (LIVE_DB_USER).`,
    );
  }
  if (checked === "postgres") {
    throw new LiveDbConfigError(
      `refusing to drop "${checked}" as a fixture role: it is the server's bootstrap superuser.`,
    );
  }
  if (checked.startsWith("pg_")) {
    throw new LiveDbConfigError(
      `refusing to drop "${checked}" as a fixture role: PostgreSQL reserves the "pg_" prefix for its predefined roles.`,
    );
  }
  return checked;
}

/** A positive integer pool size; pg-pool reads `max: 0` as its default of ten. */
export function assertMaxConnections(value: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new LiveDbConfigError(
      `maxConnections must be a positive integer; refusing ${String(value)}. ` +
        `Zero is not a bound (pg-pool would use its own default), and a negative, ` +
        `fractional or non-finite value is not a connection count.`,
    );
  }
  return value;
}

export function sslForMode(mode: LiveDbSslMode): boolean | { rejectUnauthorized: boolean } {
  switch (mode) {
    case "disable":
      return false;
    case "require":
      return { rejectUnauthorized: false };
    case "verify-full":
      return { rejectUnauthorized: true };
  }
}

/** `application_name` makes each connection findable in `pg_stat_activity`. */
export function driverConfig(config: LiveDbConfig, database: string, applicationName: string): ClientConfig {
  const target = liveDbConfigForDatabase(config, database);
  const base = {
    host: target.host,
    port: target.port,
    user: target.user,
    database: target.database,
    ssl: sslForMode(target.sslmode),
    connectionTimeoutMillis: 10_000,
    application_name: applicationName,
  };
  return target.password === undefined ? base : { ...base, password: target.password };
}

function adminApplicationName(database: string): string {
  return `actionspace-runtime-pg-admin/${database}`;
}

function poolApplicationName(database: string): string {
  return `actionspace-runtime-pg-pool/${database}`;
}

/** Bounded, so teardown cannot hang a suite. */
export async function withGrace(promise: Promise<unknown>, milliseconds: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, milliseconds);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function createIsolatedDatabase(
  config: LiveDbConfig,
  options: IsolatedDatabaseOptions = {},
): Promise<IsolatedDatabase> {
  const prefix = assertIdentifier(options.prefix ?? DEFAULT_DATABASE_PREFIX);
  const generated = options.name ?? `${prefix}_${randomBytes(8).toString("hex")}`;
  const name = checkedDatabaseName(generated, config.database);
  const maxConnections = assertMaxConnections(options.maxConnections ?? DEFAULT_MAX_CONNECTIONS);
  const template = options.template === undefined ? undefined : checkedDatabaseName(options.template, config.database);
  const connectors = (options.grantConnect ?? []).map((role) => assertIdentifier(role));

  // Opened per attempt, so a failed cleanup retries on a fresh connection.
  let admin: Client | undefined;
  const adminClient = async (): Promise<Client> => {
    if (admin !== undefined) return admin;
    const client = new Client(driverConfig(config, config.database, adminApplicationName(name)));
    client.on("error", () => undefined);
    admin = client;
    try {
      await client.connect();
    } catch (cause) {
      // Identifiers only: the password never reaches the message.
      throw new LiveDbConfigError(
        `could not connect to the test-support endpoint at ${describeLiveDbConfig(config)}: ` +
          `${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    return client;
  };
  const releaseAdmin = async (): Promise<void> => {
    const client = admin;
    admin = undefined;
    if (client !== undefined) await withGrace(client.end(), POOL_END_GRACE_MS);
  };

  let created: Client;
  try {
    created = await adminClient();
  } catch (cause) {
    await releaseAdmin();
    throw cause;
  }

  let made = false;
  try {
    const database = assertIdentifier(name);
    if (template === undefined) {
      await created.query(`CREATE DATABASE ${database}`);
    } else {
      const source = assertIdentifier(template);
      await created.query(`CREATE DATABASE ${database} TEMPLATE ${source}`);
    }
    made = true;
    for (const role of connectors) {
      const grantee = assertIdentifier(role);
      await created.query(`GRANT CONNECT ON DATABASE ${database} TO ${grantee}`);
    }
  } catch (cause) {
    // A grant that failed leaves a database behind; nothing else would drop it.
    if (made) await created.query(`DROP DATABASE IF EXISTS ${assertIdentifier(name)} WITH (FORCE)`).catch(() => undefined);
    await releaseAdmin();
    throw cause instanceof Error
      ? new LiveDbConfigError(`could not create the isolated database: ${cause.message}`)
      : cause;
  }

  const pool = new Pool({
    ...driverConfig(config, name, poolApplicationName(name)),
    max: maxConnections,
    // Off: dropping an idle connection would end a transaction a suite paused mid-way.
    idleTimeoutMillis: 0,
    allowExitOnIdle: false,
  });
  // Forced teardown terminates backends on purpose; one listener per physical
  // client keeps that from becoming an uncaught exception.
  pool.on("connect", (client: PoolClient) => {
    client.on("error", () => undefined);
  });
  pool.on("error", () => undefined);

  const raw: RawQuery = async (text, values) => {
    const result = await pool.query(text, values as unknown[] | undefined);
    return { rows: result.rows as Record<string, unknown>[] };
  };

  /** Once per handle: a retry is for the database and roles, not the pool. */
  let poolEnded: Promise<void> | undefined;
  const endPoolOnce = (): Promise<void> =>
    (poolEnded ??= pool.end().then(
      () => undefined,
      () => undefined,
    ));

  let closed = false;
  let closing: Promise<void> | undefined;

  const attemptClose = async (closeOptions: {
    readonly dropRoles?: readonly string[];
  }): Promise<void> => {
    // `WITH (FORCE)` terminates any session a failed case left open.
    const ended = endPoolOnce();
    try {
      const client = await adminClient();
      const database = assertIdentifier(name);
      await client.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      // Roles survive the database; the whole list is validated before any drop.
      const roles = (closeOptions.dropRoles ?? []).map((role) => checkedRoleName(role, config.user));
      for (const role of roles) {
        const dropped = assertIdentifier(role);
        await client.query(`DROP ROLE IF EXISTS ${dropped}`);
      }
    } catch (cause) {
      // Not closed: drop the possibly dead admin connection so a later call retries.
      await releaseAdmin();
      throw cause;
    }
    // Bounded: a session still checked out would keep `end()` pending.
    await withGrace(ended, POOL_END_GRACE_MS);
    await releaseAdmin();
    closed = true;
  };

  const close = (closeOptions: { readonly dropRoles?: readonly string[] } = {}): Promise<void> => {
    if (closed) return Promise.resolve();
    // Concurrent callers share the one in-flight attempt.
    closing ??= attemptClose(closeOptions).finally(() => {
      closing = undefined;
    });
    return closing;
  };

  const database: IsolatedDatabase = {
    name,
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
    close,
  };

  try {
    for (const statement of options.ddl ?? []) await pool.query(statement);
  } catch (cause) {
    try {
      await close();
    } catch (cleanupFailure) {
      throw new AggregateError(
        [cause, cleanupFailure],
        "applying the DDL failed, and removing the database after it also failed",
      );
    }
    throw cause;
  }

  return database;
}
