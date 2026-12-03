/**
 * The spend ledger's retention delete, run by the kernel's `tick` (`CAP-18`,
 * `DATA-20`): runtime-pg's `pruneBudgetSpend` over the kernel's ledger, both
 * its tables (`kernel.budget_spend` and `kernel.budget_spend_micro`).
 *
 * Twelve months: the ledger is the only per-principal spend history and the
 * evidence for tuning a ceiling, while enforcement reads only the current day,
 * so pruning older rows cannot move a cap. A row on the UTC date exactly
 * twelve months back survives its anniversary tick.
 */

import { pruneBudgetSpend } from "@yourfriendaaron/runtime-pg";
import type { SqlClient } from "../../db-client.js";

export const BUDGET_SPEND_RETENTION_MONTHS = 12;

/** Returns the number of rows deleted; `at` is the tick's instant. */
export function createBudgetSpendRetention(client: SqlClient): (at: Date) => Promise<number> {
  return (at: Date): Promise<number> =>
    pruneBudgetSpend(
      { client: async () => client, tables: { budget_spend: "kernel.budget_spend" }, now: () => at },
      { retain_months: BUDGET_SPEND_RETENTION_MONTHS },
    );
}
