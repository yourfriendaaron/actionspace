/**
 * The change marks (`DATA-14`, `ARCH-21a`): one row per type a write or
 * destructive invocation changes (`DATA-24`), inserted by the capability pipeline on the capability's own
 * unit, so the mark and the write commit or roll back together. The table is
 * rendered into the app's changes schema by `renderChangeMarksMigration`; this
 * module writes and reads it.
 *
 * A cursor is a transaction-id horizon, not a sequence value. `read` answers
 * the marks at or above the cursor and below the read's own
 * `pg_snapshot_xmin(pg_current_snapshot())`, and returns that xmin. Every
 * transaction below it has finished, so a transaction that took its id early
 * and committed late is still ahead of the cursor; a long-running transaction
 * holds the horizon back and delays updates, never loses one.
 *
 * `pruneChangeMarks` removes marks older than a day on the existing tick and
 * raises the one-row watermark to the largest transaction id it deleted, in the
 * same statement as each batch's delete. A cursor at or below the watermark
 * answers every requested type, because the marks between may be gone.
 * A prune that deletes nothing leaves the watermark unchanged, so a page whose
 * cursor is newer than the newest pruned mark still gets an exact answer. A
 * read or a prune with no watermark row refuses with a `DATA-14` error rather
 * than placing a cursor against a watermark that is not there.
 *
 * No trigger and no `NOTIFY`: a trigger is outside the one pipeline that
 * writes marks, and `NOTIFY` serializes every commit (`ARCH-21a`).
 */

import { fileURLToPath } from "node:url";
import type { ChangeMarkPage, ChangeMarkQuery, ChangeMarkStore, UnitHandle } from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import { pruneLimits } from "./prune.js";
import type { PruneBatchOptions } from "./prune.js";
import { clockOf } from "./types.js";
import type { Queryable } from "./types.js";

export const CHANGE_MARKS_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/change-marks.sql", import.meta.url),
);

/** `DATA-14`. Hours a mark is kept: the spec's one day. */
export const CHANGE_MARK_RETENTION_HOURS = 24;

/** The schema the rendered migration creates unless the app names another. */
export const CHANGE_MARKS_SCHEMA = "changes";

/** `CAP-27`'s resource type, interpolated nowhere but compared by the read and the constraint. */
const RESOURCE_TYPE = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;

/** `DATA-14`: a decimal `xid8`, at most its 20 digits. */
const CURSOR = /^(?:0|[1-9][0-9]{0,19})$/;

/** The largest `xid8`, `2^64 - 1`. */
const XID8_MAX = 18446744073709551615n;

/** The change-marks domain's two tables, schema-qualified. */
export interface ChangeMarksTables {
  /** One row per type a committed write changes. */
  change_marks: string;
  /** One row: the largest transaction id a prune has deleted. */
  change_mark_watermark: string;
}

/** The table names the rendered migration creates in `schema`. */
export function changeMarksTables(schema = CHANGE_MARKS_SCHEMA): ChangeMarksTables {
  const name = assertIdentifier(schema, "change-marks schema");
  return {
    change_marks: `${name}.change_marks`,
    change_mark_watermark: `${name}.change_mark_watermark`,
  };
}

/** The table names the rendered migration creates in the default `changes` schema. */
export const CHANGE_MARK_TABLES: Readonly<ChangeMarksTables> = Object.freeze(changeMarksTables());

export interface ChangeMarksMigrationOptions {
  /** The changes domain's schema. Default `"changes"`; a lowercase identifier. */
  schema?: string;
}

/** The SQL of one migration file, statements separated by the runner's breakpoints. */
export function renderChangeMarksMigration(options: ChangeMarksMigrationOptions = {}): string {
  const schema = assertIdentifier(options.schema ?? CHANGE_MARKS_SCHEMA, "change-marks schema");
  return renderTemplate(CHANGE_MARKS_MIGRATION_TEMPLATE, { SCHEMA: schema }, "change-marks");
}

/** A decimal `xid8`, validated before it reaches the cast. */
function cursorOf(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || !CURSOR.test(value) || BigInt(value) > XID8_MAX) {
    throw new Error(`runtime-pg: "${String(value)}" is not a decimal xid8 cursor (DATA-14).`);
  }
  return value;
}

/** The requested types, each a resource type and no duplicate. */
function typesOf(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("runtime-pg: a change read names the resource types to answer for (CAP-29).");
  const types: string[] = [];
  for (const type of value) {
    if (typeof type !== "string" || !RESOURCE_TYPE.test(type)) {
      throw new Error(`runtime-pg: "${String(type)}" is not a lowercase <domain>.<resource> name (CAP-27).`);
    }
    if (!types.includes(type)) types.push(type);
  }
  return types;
}

/**
 * The read: one snapshot's horizon, and the marks between the cursor and it.
 * A cursor at or below the watermark answers every requested type. `$1` is the
 * cursor or null; `$2` the requested types.
 */
function readChangeMarksSql(tables: ChangeMarksTables): string {
  return `WITH horizon AS MATERIALIZED (
       SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xid
     ), watermark AS (
       SELECT pruned_below FROM ${tables.change_mark_watermark}
     ), changed AS (
       SELECT DISTINCT resource_type
         FROM ${tables.change_marks}, horizon
        WHERE resource_type = ANY($2::text[])
          AND ${tables.change_marks}.xid >= $1::xid8
          AND ${tables.change_marks}.xid < horizon.xid
     )
     SELECT horizon.xid::text AS cursor,
            NOT EXISTS (SELECT pruned_below FROM watermark) AS watermark_missing,
            CASE
              WHEN $1::xid8 IS NULL THEN ARRAY[]::text[]
              WHEN $1::xid8 <= (SELECT pruned_below FROM watermark)
                THEN ARRAY(SELECT DISTINCT t FROM unnest($2::text[]) AS t ORDER BY t)
              ELSE ARRAY(SELECT resource_type FROM changed ORDER BY resource_type)
            END AS changed
       FROM horizon`;
}

export interface PgChangeMarksConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** Default `CHANGE_MARK_TABLES`; `changeMarksTables(schema)` for another schema. */
  tables?: ChangeMarksTables;
}

/**
 * The change marks over PostgreSQL: `mark` on the writing capability's unit,
 * `read` on the change read's unit. The insert names the resource type alone;
 * `id`, `xid` and `at` take the table's defaults, so `xid` is the writing
 * transaction's id.
 */
export function createPgChangeMarks(config: PgChangeMarksConfig): ChangeMarkStore {
  const tables = config.tables ?? CHANGE_MARK_TABLES;
  const marks = assertTableName(tables.change_marks, "tables.change_marks");
  const watermark = assertTableName(tables.change_mark_watermark, "tables.change_mark_watermark");
  const tablesOf = { change_marks: marks, change_mark_watermark: watermark };
  const readSql = readChangeMarksSql(tablesOf);
  return {
    async mark(args: { resource_type: string; unit: UnitHandle }): Promise<void> {
      if (typeof args.resource_type !== "string" || !RESOURCE_TYPE.test(args.resource_type)) {
        throw new Error(`runtime-pg: "${String(args.resource_type)}" is not a lowercase <domain>.<resource> name (CAP-27).`);
      }
      await config.handleOf(args.unit).query(
        `INSERT INTO ${marks} (resource_type) VALUES ($1)`,
        [args.resource_type],
      );
    },

    async read(tx: UnitHandle, query: ChangeMarkQuery): Promise<ChangeMarkPage> {
      const cursor = cursorOf(query.cursor);
      const types = typesOf(query.types);
      const result = await config.handleOf(tx).query(readSql, [cursor, types]);
      const row = result.rows[0];
      if (row === undefined || row["watermark_missing"] === true) {
        throw new Error("runtime-pg: the change marks have no watermark row (DATA-14).");
      }
      const changed = Array.isArray(row["changed"]) ? (row["changed"] as string[]).map(String) : [];
      return { cursor: String(row["cursor"]), changed };
    },
  };
}

export interface PruneChangeMarksConfig {
  /** A connection outside a transaction, so each batch commits on its own. Called once per run. */
  client: () => Promise<Queryable>;
  /** Default `CHANGE_MARK_TABLES`. */
  tables?: ChangeMarksTables;
  now?: () => Date;
}

/**
 * One batch: delete the marks at or before the cutoff whose transaction is
 * below this statement's horizon, then raise the watermark to the largest
 * transaction id it deleted, never above, in one statement. Raising the
 * watermark is what makes the delete safe: a cursor at or below the watermark
 * answers every requested type, so a caller that may have passed a pruned
 * mark can never skip it. A batch that deletes nothing leaves the watermark
 * where it was, so a cursor newer than the newest pruned mark still gets an
 * exact answer. `$1` is the cutoff, `$2` the batch's row limit.
 */
function pruneChangeMarksSql(tables: ChangeMarksTables): string {
  return `WITH horizon AS MATERIALIZED (
       SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xid
     ), watermark AS (
       SELECT pruned_below FROM ${tables.change_mark_watermark}
     ), gone AS (
       DELETE FROM ${tables.change_marks}
        WHERE ctid = ANY(ARRAY(
                SELECT ctid FROM ${tables.change_marks}
                 WHERE at <= $1::timestamptz
                   AND ${tables.change_marks}.xid < (SELECT xid FROM horizon)
                 ORDER BY at
                 LIMIT $2::int))
          AND at <= $1::timestamptz
          AND ${tables.change_marks}.xid < (SELECT xid FROM horizon)
        RETURNING xid
     ), bump AS (
       UPDATE ${tables.change_mark_watermark}
          SET pruned_below = GREATEST(pruned_below, (SELECT max(xid) FROM gone))
        WHERE pruned_below < (SELECT max(xid) FROM gone)
        RETURNING 1
     )
     SELECT count(*)::int AS n,
            (EXISTS (SELECT 1 FROM gone) AND NOT EXISTS (SELECT pruned_below FROM watermark)) AS watermark_missing
       FROM gone`;
}

/**
 * `DATA-14`. Deletes marks older than `retain_hours` (default
 * `CHANGE_MARK_RETENTION_HOURS`), oldest first, in bounded batches, and
 * raises the watermark to each batch's largest deleted transaction id. A mark
 * whose writing transaction is still in progress is kept: deleting it would
 * leave a cursor that had already passed it with nothing to answer. Returns
 * rows removed.
 *
 * Run it on the existing tick, as the prune role: the watermark update and the
 * delete are one statement, so no session can see a pruned mark below a
 * watermark that has not covered it.
 */
export async function pruneChangeMarks(
  config: PruneChangeMarksConfig,
  options: PruneBatchOptions & { retain_hours?: number } = {},
): Promise<number> {
  const tables = config.tables ?? CHANGE_MARK_TABLES;
  const marks = assertTableName(tables.change_marks, "tables.change_marks");
  const watermark = assertTableName(tables.change_mark_watermark, "tables.change_mark_watermark");
  const hours = options.retain_hours ?? CHANGE_MARK_RETENTION_HOURS;
  if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0) {
    throw new Error("runtime-pg: retain_hours is a number of hours >= 0.");
  }
  const cutoff = new Date(clockOf(config)().getTime() - hours * 3_600_000);
  const sql = pruneChangeMarksSql({ change_marks: marks, change_mark_watermark: watermark });
  const { batchSize, maxRows } = pruneLimits(options);
  const db = await config.client();
  let total = 0;
  for (;;) {
    const limit = Math.min(batchSize, maxRows - total);
    if (limit < 1) return total;
    const result = await db.query(sql, [cutoff, limit]);
    const removed = Number(result.rows[0]?.["n"] ?? 0);
    if (removed > 0 && result.rows[0]?.["watermark_missing"] === true) {
      throw new Error("runtime-pg: the prune deleted change marks with no watermark row to raise (DATA-14).");
    }
    total += removed;
    if (removed < limit) return total;
  }
}
