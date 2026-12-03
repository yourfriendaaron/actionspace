/**
 * The idempotency table's retention delete, run by the kernel's `tick`
 * (`API-13`, `DATA-20`): runtime-pg's `pruneIdempotencyKeys` over the
 * kernel's table. A completed row is dated by its completion and a dead claim
 * by its lease's end, so a long-running claim keeps its replay record for the
 * full window after it completes.
 */

import { pruneIdempotencyKeys } from "@yourfriendaaron/runtime-pg";
import type { SqlClient } from "../../db-client.js";

/** `API-13`'s replay window: at least 24 hours, or a legitimate retry re-runs. */
export const IDEMPOTENCY_RETENTION_HOURS = 24;

/** Returns the number of rows deleted; `at` is the tick's instant. */
export function createIdempotencyRetention(client: SqlClient): (at: Date) => Promise<number> {
  return (at: Date): Promise<number> =>
    pruneIdempotencyKeys({
      client: async () => client,
      tables: { idempotency_key: "kernel.idempotency_key" },
      retention_seconds: IDEMPOTENCY_RETENTION_HOURS * 60 * 60,
      now: () => at,
    });
}
