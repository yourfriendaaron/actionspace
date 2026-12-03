/**
 * The kernel's `FreezeStore` over `kernel.frozen_capability` (`AUTHZ-08`).
 *
 * No cache: the pipeline caches each answer and computes the staleness refusal
 * from the age of its own copy, so an inner cache would make that age a lie.
 * A name with no row is `false`, never an error. `createFreezeStates` answers
 * many names in one query, for an app's whole read.
 *
 * `createFreezeThrows` and `createFreezeReleases` are the write half, each run
 * on the invocation's unit so the row and its audit row commit together
 * (`AUD-10`). They are two stores so the stop's path holds no delete
 * (`CAP-08`). `createFreezeListing` is the administrator's read of every
 * freeze in force, a third store that writes nothing. A freeze is identified by
 * its name and the instant it was thrown, to the millisecond: the instant a
 * caller reads back is the one a release has to name.
 */

import type { FreezeStore } from "@yourfriendaaron/capability";
import type { SqlClient } from "../../db-client.js";

export function createFreezeStore(client: SqlClient): FreezeStore {
  return {
    async isFrozen(capabilityName: string): Promise<boolean> {
      // `SELECT 1`: nothing downstream reads `frozen_at`.
      const found = await client.query(
        "SELECT 1 AS frozen FROM kernel.frozen_capability WHERE name = $1",
        [capabilityName],
      );
      return found.rows.length > 0;
    },
  };
}

/** What `read_freeze_state` reads through: an app's whole answer, in one query. */
export interface FreezeStates {
  /** The names among `names` that are frozen. */
  frozenAmong(names: readonly string[]): Promise<ReadonlySet<string>>;
}

export function createFreezeStates(client: SqlClient): FreezeStates {
  return {
    async frozenAmong(names) {
      if (names.length === 0) return new Set();
      const found = await client.query("SELECT name FROM kernel.frozen_capability WHERE name = ANY($1)", [[...names]]);
      return new Set(found.rows.map((row) => String(row["name"])));
    },
  };
}

/** One freeze in force: the capability's name and the instant it was thrown (ISO 8601, milliseconds). */
export interface FreezeRecord {
  name: string;
  frozenAt: string;
}

/** What `freeze_capability` writes through: an insert and no delete. */
export interface FreezeThrows {
  /** Insert the freeze, or return the one already in force; `created` says which. */
  insertFreeze(capabilityName: string): Promise<FreezeRecord & { created: boolean }>;
}

/** What `unfreeze_capability` writes through. */
export interface FreezeReleases {
  /** The freeze in force on a name, or `undefined`. */
  findFreeze(capabilityName: string): Promise<FreezeRecord | undefined>;
  /** Delete the freeze thrown at exactly `frozenAt`; `false` when no such row exists. */
  deleteFreeze(capabilityName: string, frozenAt: string): Promise<boolean>;
}

/** What `list_frozen_capabilities` reads through. */
export interface FreezeListing {
  /** Every freeze in force, newest first. */
  listFreezes(): Promise<FreezeRecord[]>;
}

function instantOf(value: unknown): string {
  const instant = value instanceof Date ? value : new Date(String(value));
  return instant.toISOString();
}

async function findFreezeRow(client: SqlClient, capabilityName: string): Promise<FreezeRecord | undefined> {
  const found = await client.query(
    "SELECT frozen_at FROM kernel.frozen_capability WHERE name = $1",
    [capabilityName],
  );
  const row = found.rows[0];
  return row === undefined ? undefined : { name: capabilityName, frozenAt: instantOf(row["frozen_at"]) };
}

export function createFreezeThrows(client: SqlClient): FreezeThrows {
  return {
    async insertFreeze(capabilityName) {
      // `DO NOTHING`, never an update: a freeze in force keeps the instant it
      // was thrown, and the runtime role holds no UPDATE here.
      const inserted = await client.query(
        `INSERT INTO kernel.frozen_capability (name, frozen_at)
         VALUES ($1, date_trunc('milliseconds', now()))
         ON CONFLICT (name) DO NOTHING
         RETURNING frozen_at`,
        [capabilityName],
      );
      const row = inserted.rows[0];
      if (row !== undefined) {
        return { name: capabilityName, frozenAt: instantOf(row["frozen_at"]), created: true };
      }
      const existing = await findFreezeRow(client, capabilityName);
      if (existing === undefined) {
        throw new Error("the freeze row was neither inserted nor found");
      }
      return { ...existing, created: false };
    },
  };
}

export function createFreezeReleases(client: SqlClient): FreezeReleases {
  return {
    findFreeze: (capabilityName) => findFreezeRow(client, capabilityName),
    async deleteFreeze(capabilityName, frozenAt) {
      // Truncated on the row's side: a row an administrator inserted by SQL
      // carries microseconds the instant read back does not.
      const deleted = await client.query(
        `DELETE FROM kernel.frozen_capability
         WHERE name = $1 AND date_trunc('milliseconds', frozen_at) = $2::timestamptz
         RETURNING name`,
        [capabilityName, frozenAt],
      );
      return deleted.rows.length > 0;
    },
  };
}

export function createFreezeListing(client: SqlClient): FreezeListing {
  return {
    async listFreezes() {
      // Bounded by the catalogue: the product writes a row only for a
      // registered name, one row per name.
      const found = await client.query(
        "SELECT name, frozen_at FROM kernel.frozen_capability ORDER BY frozen_at DESC, name ASC",
        [],
      );
      return found.rows.map((row) => ({ name: String(row["name"]), frozenAt: instantOf(row["frozen_at"]) }));
    },
  };
}
