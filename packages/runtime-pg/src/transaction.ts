/**
 * Transactions on a database that lends one connection per unit of work
 * (`ARCH-21`, `DATA-14`): `beginTransaction` and `inTransaction` for a
 * statement group with no unit to ride (`AUD-10`), and `enclosedIn`, which
 * turns every unit on a database into a savepoint inside one enclosing
 * transaction, so a command's several invocations commit together or not at
 * all. `connectionsOf` hands such a database to `createPgDomainHandles`.
 */

import { commitOn } from "./commit.js";
import type { Queryable, RuntimePgConnection } from "./types.js";

/** One connection, held until its owner says it is done with it. */
export interface HeldConnection {
  readonly client: Queryable;
  /** Return it to the pool. Idempotent: a released connection is released once. */
  release(): Promise<void>;
}

/**
 * An app's database. `query` is for a statement that commits on its own;
 * `connect` is for a unit of work, the only thing that may hold a connection
 * across statements.
 */
export interface PgDatabase {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  connect(): Promise<HeldConnection>;
}

/** A transaction on one connection, with the two operations that end it. */
export interface PgTransaction {
  readonly client: Queryable;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/**
 * Opens a transaction on its own connection. The exits are exclusive and each
 * releases the connection exactly once; a failed `BEGIN` releases it too.
 */
export async function beginTransaction(db: PgDatabase): Promise<PgTransaction> {
  const connection = await db.connect();
  try {
    await connection.client.query("BEGIN");
  } catch (err) {
    await connection.release();
    throw err;
  }

  let ended = false;
  const end = async (command: "COMMIT" | "ROLLBACK"): Promise<void> => {
    if (ended) return;
    ended = true;
    try {
      if (command === "COMMIT") await commitOn(connection.client);
      else await connection.client.query(command);
    } catch (error) {
      if (command === "COMMIT") {
        // A failed COMMIT can leave the connection mid-transaction; end it before
        // the connection returns to the pool.
        await connection.client.query("ROLLBACK").catch(() => undefined);
      }
      throw error;
    } finally {
      await connection.release();
    }
  };

  return {
    client: connection.client,
    commit: () => end("COMMIT"),
    rollback: () => end("ROLLBACK"),
  };
}

/**
 * Runs `fn` in one transaction, committing on success and rolling back on a
 * throw: for writes with no unit of work to ride (`AUD-10`) that still need a
 * lock held to commit.
 */
export async function inTransaction<T>(db: PgDatabase, fn: (client: Queryable) => Promise<T>): Promise<T> {
  const tx = await beginTransaction(db);
  try {
    const result = await fn(tx.client);
    await tx.commit();
    return result;
  } catch (err) {
    // The transaction may already be aborted; the original error is the one to surface.
    await tx.rollback().catch(() => undefined);
    throw err;
  }
}

/** Transaction control the enclosed connection does not translate, refused rather than passed through. */
const TRANSACTION_CONTROL = /^\s*(BEGIN|START|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE|PREPARE)\b/i;

/**
 * One savepoint name for every nested unit: PostgreSQL resolves a reused name
 * to the most recent savepoint, which is always the unit ending, since units
 * end in stack order.
 */
const SAVEPOINT = "SAVEPOINT enclosed_unit";
const RELEASE = "RELEASE SAVEPOINT enclosed_unit";
const ROLLBACK_TO = "ROLLBACK TO SAVEPOINT enclosed_unit";

/** What a unit sends for its own savepoint (`UnitOfWork.savepoint`): one name, as units end theirs in stack order too. */
export const UNIT_SAVEPOINT = {
  take: "SAVEPOINT unit_part",
  release: "RELEASE SAVEPOINT unit_part",
  rollback: "ROLLBACK TO SAVEPOINT unit_part",
} as const;
const UNIT_SAVEPOINT_STATEMENTS: readonly string[] = Object.values(UNIT_SAVEPOINT);

/** The role and the named settings as they stand, one row per name. */
const SAVE_STATE = "SELECT name, current_setting(name, true) AS value FROM unnest($1::text[]) AS name";
/** Each named setting put back, transaction-local, as `SET LOCAL` would. */
const RESTORE_STATE = "SELECT set_config(name, value, true) FROM unnest($1::text[], $2::text[]) AS state(name, value)";

/**
 * A database whose every unit of work is a savepoint inside one enclosing
 * transaction, so several invocations, each with its own unit and audit row,
 * commit together or not at all when the owner of `outer` ends it.
 *
 * Each `connect()` lends the enclosing connection; on it, the exact `BEGIN`,
 * `COMMIT` and `ROLLBACK` a unit sends become `SAVEPOINT`, `RELEASE` and
 * `ROLLBACK TO`, and a unit's own savepoint passes through. Any other
 * transaction-control statement is refused, as is a unit ending out of order: one connection holds one stack of savepoints, so
 * units may nest but never interleave. A connection released inside its
 * savepoint rolls back to it.
 *
 * A savepoint cannot be read-only: the enclosed connection refuses a unit's
 * `BEGIN READ ONLY`, so units on an enclosing connection run with
 * `readOnly: "ignored"` on their `createPgDomainHandles`.
 *
 * A unit's `SET LOCAL ROLE` and its transaction-local settings outlive a
 * `RELEASE`, so the release puts back the role and the `restore` settings
 * (by default the visibility session's two) as they stood when the unit
 * began: a later unit or the owner's own statement never runs as the domain
 * role, or the subject, of a unit that has ended. A setting unset when the
 * unit began comes back as the empty string. `ROLLBACK TO` undoes them by
 * itself.
 *
 * The owner keeps `outer`'s own `COMMIT`/`ROLLBACK`; nothing here can end it.
 */
export function enclosedIn(
  outer: Queryable,
  options: { restore?: readonly string[] } = {},
): PgDatabase {
  // Names and values are bound parameters, never SQL text.
  const restore = options.restore ?? ["app.effective_sub", "app.visibility_bypass"];
  const open: { unit: object; saved: string[] }[] = [];

  const names = ["role", ...restore];

  const saveState = async (): Promise<string[]> => {
    const read = await outer.query(SAVE_STATE, [names]);
    const byName = new Map(read.rows.map((row) => [String(row["name"]), row["value"]]));
    return names.map((name) => {
      const value = byName.get(name);
      return typeof value === "string" ? value : "";
    });
  };

  const end = async (unit: object, how: "release" | "rollback"): Promise<void> => {
    const top = open[open.length - 1];
    if (top?.unit !== unit) {
      throw new Error(
        "an enclosed unit ended out of order; units on one enclosing connection nest and never interleave",
      );
    }
    open.pop();
    if (how === "rollback") await outer.query(ROLLBACK_TO);
    await outer.query(RELEASE);
    if (how === "release") {
      // `role` reads `none` when no role was set, which `set_config` takes as `SET ROLE NONE`.
      const values = top.saved.map((value, at) => (at === 0 && value === "" ? "none" : value));
      await outer.query(RESTORE_STATE, [names, values]);
    }
  };

  return {
    query: (text, values) => {
      if (TRANSACTION_CONTROL.test(text)) {
        return Promise.reject(new Error("transaction control is the enclosing transaction owner's alone"));
      }
      return outer.query(text, values);
    },
    async connect(): Promise<HeldConnection> {
      let unit: object | undefined;
      let released = false;
      const client: Queryable = {
        async query(text, values) {
          if (released) throw new Error("this enclosed connection was released");
          const verb = text.trim().toUpperCase();
          if (verb === "BEGIN" && unit === undefined) {
            const opened = {};
            const saved = await saveState();
            await outer.query(SAVEPOINT);
            unit = opened;
            open.push({ unit: opened, saved });
            return { rows: [] };
          }
          if ((verb === "COMMIT" || verb === "ROLLBACK") && unit !== undefined) {
            const ending = unit;
            unit = undefined;
            await end(ending, verb === "COMMIT" ? "release" : "rollback");
            return { rows: [] };
          }
          // A savepoint inside the unit's own is on the same stack, and the unit ends it first.
          if (TRANSACTION_CONTROL.test(text) && !(unit !== undefined && UNIT_SAVEPOINT_STATEMENTS.includes(text))) {
            throw new Error(`the enclosed connection refuses "${verb.split(/\s+/)[0] ?? ""}" here`);
          }
          return outer.query(text, values);
        },
      };
      return {
        client,
        async release() {
          if (released) return;
          released = true;
          if (unit !== undefined) {
            const ending = unit;
            unit = undefined;
            await end(ending, "rollback");
          }
        },
      };
    },
  };
}

/** `db`'s connections in the shape `createPgDomainHandles` and the rate limiter take. */
export function connectionsOf(db: PgDatabase): () => Promise<RuntimePgConnection> {
  return async () => {
    const connection = await db.connect();
    return {
      query: (text, values) => connection.client.query(text, values),
      release: () => connection.release(),
    };
  };
}
