/**
 * A full pool (`ARCH-21d`): a caller that waited out the pool's connection
 * timeout gets capability's `ServiceUnavailable`, so every surface answers
 * `503 service_unavailable` with `Retry-After`, never `500`, and one
 * `pool_exhausted` line is logged. No driver is named here: the pool is the
 * app's, and `isPoolExhausted` reads the rejection `pg-pool` gives a caller it
 * queued past `connectionTimeoutMillis`. A server with no free connection slot
 * (SQLSTATE `53300`, too many clients) is a full pool for the caller too: the
 * budget it shares is spent, and a retry after an interval can find a slot.
 * Any other failure to open a new connection (the server unreachable, a bad
 * credential) is not a full pool and is rethrown as it came.
 *
 * `openConnection` maps one connection factory; `guardPool` maps a database's
 * `connect` and `query`, both of which wait on the pool.
 */

import { ServiceUnavailable } from "@yourfriendaaron/capability";
import type { Logger } from "@yourfriendaaron/capability";
import type { HeldConnection, PgDatabase } from "./transaction.js";

/** `pg-pool`'s rejection of a caller that waited `connectionTimeoutMillis` for a connection to come free. */
export const POOL_WAIT_TIMEOUT_MESSAGE = "timeout exceeded when trying to connect";

/** The SQLSTATE a server answers a new connection with when it has no slot free (`too_many_connections`). */
export const SERVER_FULL_SQLSTATE = "53300";

/**
 * Whether `error` is a full pool: the pool's wait timing out, or the server
 * refusing a new connection for want of a slot. A connection that failed to
 * open for any other reason is not.
 */
export function isPoolExhausted(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message === POOL_WAIT_TIMEOUT_MESSAGE || (error as { code?: unknown }).code === SERVER_FULL_SQLSTATE;
}

/** The `ServiceUnavailable` a full pool answers with, after its `pool_exhausted` line. */
export function poolExhausted(logger: Logger | undefined): ServiceUnavailable {
  logger?.internal("pool_exhausted", {});
  return new ServiceUnavailable("The service is at capacity. Retry after the interval given.");
}

/** Awaits `connect`; a full pool becomes `ServiceUnavailable` (`ARCH-21d`), any other failure is rethrown. */
export async function openConnection<C>(connect: () => Promise<C>, logger?: Logger): Promise<C> {
  try {
    return await connect();
  } catch (error) {
    if (isPoolExhausted(error)) throw poolExhausted(logger);
    throw error;
  }
}

/** `db` with a full pool answering `ServiceUnavailable` on both `connect` and `query` (`ARCH-21d`). */
export function guardPool(db: PgDatabase, logger: Logger): PgDatabase {
  return {
    query: (text, values) => openConnection(() => db.query(text, values), logger),
    connect: (): Promise<HeldConnection> => openConnection(() => db.connect(), logger),
  };
}
