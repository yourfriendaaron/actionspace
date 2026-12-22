/**
 * The database credential port and the pool the kernel's process runs on.
 *
 * A credential turns the connection URL the composition reads into the
 * pool's connection settings. Two shapes: the URL itself, carrying its own
 * password (`adapters/static-credential`), or the URL's coordinates as fields
 * with a `password` function `pg` calls for every new connection, as a cloud
 * platform's managed-identity adapter does. A short-lived credential's function
 * owns its deadline, its cache and its refresh: it answers a cached secret
 * until a margin before that secret's deadline, fetches the next one once for
 * every connection opening at that moment, and never keeps a failed fetch.
 *
 * SECURITY: no connection string, password or token is logged or put in an
 * error; a driver failure is reported by its code alone (`SEC-05`).
 *
 * A full pool, one that gave no connection within its connection timeout or
 * whose server had no connection slot free (SQLSTATE `53300`), answers
 * `ServiceUnavailable` and logs `pool_exhausted` (`ARCH-21d`), so a request is
 * refused with `503` and `Retry-After`, never `500`.
 */

import { Pool } from "pg";
import type { Logger } from "@yourfriendaaron/capability";
import { openConnection } from "@yourfriendaaron/runtime-pg";
import type { KernelConnection, KernelDatabase } from "./db-client.js";

/**
 * The most connections one kernel replica's pool opens unless the composition
 * sets `poolWarmth.max`. The environment's
 * connection budget (`ARCH-25`, `templates/connection-budget.test.ts`)
 * multiplies it by the kernel's replicas.
 */
export const KERNEL_POOL_MAX = 10;

/** The URL's coordinates as fields, with a per-connection password. */
export interface DatabaseConnectionFields {
  host: string;
  port: number;
  user: string;
  database: string;
  ssl: false | { rejectUnauthorized: boolean };
  /** Called for every new connection; a short-lived credential answers from its cache. */
  password: () => Promise<string>;
}

/** The pool's connection settings: the URL as given, or fields with a password function. */
export type DatabaseConnectionSettings = { connectionString: string } | DatabaseConnectionFields;

/** The credential port (`ARCH-19`): one adapter per way a host authenticates to its database. */
export interface DatabaseCredential {
  /** Called once per pool; `logger` is the pool's, for a credential that makes outbound calls (`ARCH-21b`). */
  connection(url: string, logger: Logger): DatabaseConnectionSettings;
}

/**
 * The fewest connections a pool's max may name: one request can hold three
 * at once (unit of work, limiter, chain insert), so a smaller pool lets a
 * request wait on itself until its connection timeout.
 */
export const KERNEL_POOL_MAX_FLOOR = 3;

/**
 * How the pool is sized and kept warm: the most connections one process
 * holds, a floor of open connections, how long an idle one beyond it lives,
 * and TCP keepalive. Absent, `KERNEL_POOL_MAX` and `pg`'s defaults: no floor,
 * ten idle seconds, no keepalive. A composition that sets `max` names it by
 * its own constant in its connection budget (`ARCH-25`).
 */
export interface PoolWarmth {
  /** The most connections one process's pool holds; a whole number from `KERNEL_POOL_MAX_FLOOR`. */
  max?: number;
  min?: number;
  idleTimeoutMillis?: number;
  keepAlive?: boolean;
  keepAliveInitialDelayMillis?: number;
}

/**
 * Every pool session's timeouts, in milliseconds, sent as connection
 * parameters so they hold whatever login the credential names: PostgreSQL
 * applies a role's own `ALTER ROLE ... SET` only to a session that logs in as
 * it, never through membership or `SET ROLE`, and the kernel's roles are
 * NOLOGIN groups a host's login is a member of. A runaway statement, a wait
 * on a lock, and a transaction left open each end instead of holding a
 * connection and its locks. The migration command opens its own client
 * (`commands/migrate.ts`), so no migration runs under them.
 */
export const KERNEL_SESSION_TIMEOUTS = Object.freeze({
  statement_timeout: 30_000,
  lock_timeout: 10_000,
  idle_in_transaction_session_timeout: 60_000,
});

export interface OpenPoolOptions {
  url: string;
  credential: DatabaseCredential;
  warmth?: PoolWarmth;
  logger: Logger;
}

/** The driver's SQLSTATE or errno name, never the message, which can carry the connection string (`SEC-05`). */
export function driverErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : undefined;
}

/** The pool's max: the warmth's when set, `KERNEL_POOL_MAX` otherwise; throws on one the pool could not serve a request with. */
function poolMax(warmth: PoolWarmth | undefined): number {
  const max = warmth?.max ?? KERNEL_POOL_MAX;
  if (!Number.isInteger(max)) {
    throw new Error(`The pool's max must be a whole number of connections; got ${String(max)}.`);
  }
  if (max < KERNEL_POOL_MAX_FLOOR) {
    throw new Error(
      `The pool's max must be at least ${String(KERNEL_POOL_MAX_FLOOR)}, the connections one request can hold at once; got ${String(max)}.`,
    );
  }
  // Only a max the composition names: a min above the default bumps into no refusal it did not already have.
  const min = warmth?.min;
  if (warmth?.max !== undefined && min !== undefined && min > max) {
    throw new Error(`The pool's min (${String(min)}) must not exceed its max (${String(max)}).`);
  }
  return max;
}

/** The pool as the runtime's `KernelDatabase`, connected as the credential says, every session under `KERNEL_SESSION_TIMEOUTS`. */
export function openPool(options: OpenPoolOptions): { db: KernelDatabase; close: () => Promise<void> } {
  const { logger } = options;
  const max = poolMax(options.warmth);
  const pool = new Pool({
    ...options.credential.connection(options.url, logger),
    ...KERNEL_SESSION_TIMEOUTS,
    connectionTimeoutMillis: 10_000,
    ...options.warmth,
    // A request can hold up to three connections at once (unit of work, limiter,
    // chain insert), so the pool is bounded with a timeout: exhaustion becomes a
    // refused request instead of a silent deadlock.
    max,
  });

  // Without a listener, the idle-client `error` pg.Pool emits when the backend
  // closes a connection (maintenance, failover) is an uncaught exception. pg has
  // already evicted the client; log only the code (`SEC-05`).
  pool.on("error", (error: unknown) => {
    const code = driverErrorCode(error);
    logger.internal("pool.idle_client_error", code === undefined ? {} : { code });
  });
  // `command` goes on with the rows: PostgreSQL answers `COMMIT` on an aborted
  // transaction with a rollback and no error, and only this tag tells the two apart.
  const db: KernelDatabase = {
    async query(text, values) {
      const result = await openConnection(() => pool.query(text, values === undefined ? undefined : [...values]), logger);
      return { rows: result.rows as Record<string, unknown>[], command: result.command };
    },
    async connect(): Promise<KernelConnection> {
      const client = await openConnection(() => pool.connect(), logger);
      let released = false;
      return {
        client: {
          async query(text, values) {
            const result = await client.query(text, values === undefined ? undefined : [...values]);
            return { rows: result.rows as Record<string, unknown>[], command: result.command };
          },
        },
        // Idempotent: `pg` throws on a second release.
        async release() {
          if (released) return;
          released = true;
          client.release();
        },
      };
    },
  };
  return { db, close: () => pool.end() };
}

/**
 * Closes the listener at shutdown and answers whether it closed. A failed close
 * is logged by its code and answered `false`, never raised: the pool is closed
 * after it either way.
 */
export async function closeListener(server: { close(): Promise<void> }, logger: Logger): Promise<boolean> {
  try {
    await server.close();
    return true;
  } catch (error) {
    const code = driverErrorCode(error);
    logger.internal("listener_close_failed", code === undefined ? {} : { code });
    return false;
  }
}

/** Closes the pool at shutdown. A failed close is logged by its code and rethrown. */
export async function closePool(close: () => Promise<void>, logger: Logger): Promise<void> {
  try {
    await close();
  } catch (error) {
    const code = driverErrorCode(error);
    logger.internal("pool_close_failed", code === undefined ? {} : { code });
    throw error;
  }
}
