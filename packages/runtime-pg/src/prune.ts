/**
 * The bounded batch the outbox and idempotency prunes delete in. Each batch
 * is one `DELETE` of at most `batch_size` rows, located by `ctid` from a read
 * that walks the retention predicate's partial index, so each commits on its
 * own and no single transaction holds back vacuum (`ARCH-21`). A call loops
 * until a batch comes back short or `max_rows` is reached.
 *
 * The `DELETE` repeats the predicate beside the `ctid` match: a row a
 * concurrent claim or drain changed after the read is either a new version
 * at another `ctid` or no longer matches, and is left alone.
 */

import type { Queryable } from "./types.js";

export interface PruneBatchOptions {
  /** Rows one `DELETE` removes at most. Default 1000. */
  batch_size?: number;
  /**
   * Rows one call removes at most. Default 1,000,000. A call that returns this
   * many may have left older rows for the next run.
   */
  max_rows?: number;
}

export const DEFAULT_PRUNE_BATCH_SIZE = 1000;
export const DEFAULT_PRUNE_MAX_ROWS = 1_000_000;

function positiveCount(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`runtime-pg: ${what} must be a whole number >= 1.`);
  }
  return value;
}

export function pruneLimits(options: PruneBatchOptions = {}): { batchSize: number; maxRows: number } {
  return {
    batchSize: positiveCount(options.batch_size ?? DEFAULT_PRUNE_BATCH_SIZE, "batch_size"),
    maxRows: positiveCount(options.max_rows ?? DEFAULT_PRUNE_MAX_ROWS, "max_rows"),
  };
}

/**
 * One batch: `$1` is the cutoff, `$2` the batch's row limit. `predicate`
 * names only `$1` and the table's own columns, and `order` is the column its
 * partial index is on.
 */
export function pruneBatchSql(table: string, predicate: string, order: string): string {
  return `WITH gone AS (
       DELETE FROM ${table}
        WHERE ctid = ANY(ARRAY(SELECT ctid FROM ${table} WHERE ${predicate} ORDER BY ${order} LIMIT $2::int))
          AND ${predicate}
        RETURNING 1
     ) SELECT count(*)::int AS n FROM gone`;
}

/** Runs each statement's batches in turn under one `max_rows`; returns the rows removed. */
export async function pruneInBatches(
  db: Queryable,
  statements: readonly string[],
  cutoff: Date,
  options: PruneBatchOptions = {},
): Promise<number> {
  const { batchSize, maxRows } = pruneLimits(options);
  let total = 0;
  for (const sql of statements) {
    for (;;) {
      const limit = Math.min(batchSize, maxRows - total);
      if (limit < 1) return total;
      const result = await db.query(sql, [cutoff, limit]);
      const removed = Number(result.rows[0]?.["n"] ?? 0);
      total += removed;
      if (removed < limit) break;
    }
  }
  return total;
}
