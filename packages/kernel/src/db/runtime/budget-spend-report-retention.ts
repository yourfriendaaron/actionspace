/**
 * The cross-app spend record's retention delete, run by the kernel's `tick`
 * (`CAP-18`, `DATA-20`).
 *
 * The record mirrors each app's ledger, so it keeps the ledger prune's
 * twelve-month window (`budget-spend-retention.ts`): a row on the UTC date
 * exactly twelve months back survives.
 */

import { DEFAULT_PRUNE_BATCH_SIZE, DEFAULT_PRUNE_MAX_ROWS } from "@yourfriendaaron/runtime-pg";
import type { SqlClient } from "../../db-client.js";

export const BUDGET_SPEND_REPORT_RETENTION_MONTHS = 12;

/** The month's last UTC day: day zero of the next month. */
function lastDayOfUTCMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/**
 * The UTC date `months` before `at`, as `YYYY-MM-DD` (`window_day` is a `date`).
 * A month end clamps to the target month's last day, so 2028-02-29 keeps the
 * ledger's 2027-02-28 cutoff rather than rolling into March.
 */
function cutoffDate(at: Date, months: number): string {
  const cutoff = new Date(at.getTime());
  const day = cutoff.getUTCDate();
  cutoff.setUTCDate(1);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  cutoff.setUTCDate(Math.min(day, lastDayOfUTCMonth(cutoff.getUTCFullYear(), cutoff.getUTCMonth())));
  return cutoff.toISOString().slice(0, 10);
}

/**
 * One batch of the delete: the batch is located by `ctid`, and the count comes
 * back from the statement rather than as a list of returned rows.
 */
const PRUNE_BATCH = `WITH gone AS (
  DELETE FROM kernel.budget_spend_report AS r
   WHERE ctid = ANY(ARRAY(
           SELECT c.ctid FROM kernel.budget_spend_report AS c
            WHERE c.window_day < $1::date
            ORDER BY c.window_day LIMIT $2::int))
     AND r.window_day < $1::date
  RETURNING 1
) SELECT count(*)::int AS n FROM gone`;

/** Returns the number of rows deleted; `at` is the tick's instant. */
export function createBudgetSpendReportRetention(
  client: SqlClient,
): (at: Date) => Promise<number> {
  return async (at: Date): Promise<number> => {
    const cutoff = cutoffDate(at, BUDGET_SPEND_REPORT_RETENTION_MONTHS);
    // One batch at a time, so a tick that expires a large backlog commits per
    // batch instead of holding one long transaction (`ARCH-21`).
    let deleted = 0;
    for (;;) {
      const limit = Math.min(DEFAULT_PRUNE_BATCH_SIZE, DEFAULT_PRUNE_MAX_ROWS - deleted);
      if (limit < 1) break;
      const batch = await client.query(PRUNE_BATCH, [cutoff, limit]);
      const removed = Number((batch.rows[0] as { n: string | number } | undefined)?.n ?? 0);
      deleted += removed;
      if (removed < limit) break;
    }
    return deleted;
  };
}
