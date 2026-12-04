/**
 * The PostgreSQL budget ledger (`CAP-18`): one exact row per capability,
 * principal, owner bucket, UTC day and currency, in `budget_spend_micro`. A key
 * with a bucket reads that bucket's rows, one without sums every bucket of the
 * principal, and the principal-wide key sums the same rows across
 * capabilities.
 *
 * `record` also upserts `budget_spend`, the whole-minor-unit row a release
 * before migration 0004 reads: the row keeps the spend it already held and
 * gains the rise in the ceiling of the tuple's micro-units, rounded up, so a
 * previous release's reader counts this release's spend and never less than it
 * (`DATA-07`). `hasRoom` adds that row times 1,000,000, each in its principal's
 * own bucket, less the ceiling it mirrors, so the same spend is not counted
 * twice and a cap is still compared in exact micro-units. A later migration
 * drops that table and these reads.
 *
 * Amounts are micro-units, a millionth of a minor unit (`DATA-12`), in a
 * `bigint`, so a call that costs a fraction of a minor unit is counted, not
 * floored. A reported amount is a plain decimal string, which reaches the
 * `bigint` exactly without passing through a double and throws when finer
 * than six decimal places, or a number, rounded up to a whole micro-unit once
 * its float noise is dropped (`reportedMicroUnits`), so float arithmetic never
 * under-counts the cap. A cap is whole minor units, compared in micro-units. `record` commits on its own connection, so a spend survives
 * the business rollback.
 *
 * `hasRoom` reads and never reserves (the cost is known only afterwards), so
 * N concurrent calls that each passed it can overshoot the cap by up to N
 * costs. Bounding that needs an estimate, which `CAP-18` refuses.
 *
 * `record` also books the spend to its owner, the verified user it was for,
 * in that user's `chat` or `background` share of the row, which the audit
 * drain reports to the kernel's spend record (`forwardSpendToKernel`). A row
 * keeps the first owner it was booked for; another owner's spend on it, and
 * spend for no user, is the row's unallocated rest. `ownerRoom` holds a
 * user's share for a workload to the cap the drain last stored for them from
 * the kernel's spend policy; an app the policy does not enroll holds no cap,
 * as its drain clears them, so every call has room.
 */

import { reportedMicroUnits } from "@yourfriendaaron/capability";
import type { BudgetLedger, BudgetKey, ReportedSpend, SpendCap, SpendOwner } from "@yourfriendaaron/capability";
import { assertTableName } from "./identifier.js";
import type { RuntimePgConfig } from "./types.js";
import { budgetSpendMicroTable, clockOf, spendPolicyTables } from "./types.js";

/** An owner the kernel's spend record takes: a subject within its bound, and one of its two workloads. */
function checkedOwner(owner: SpendOwner): SpendOwner {
  const subjectFits = typeof owner.budget_subject === "string" && owner.budget_subject.length > 0 && owner.budget_subject.length <= 128;
  if (!subjectFits || (owner.workload !== "chat" && owner.workload !== "background")) {
    // The subject is not echoed: it is caller-supplied text.
    throw new Error("runtime-pg: a spend owner is a subject of 1 to 128 characters and the workload chat or background (CAP-18).");
  }
  return owner;
}

/** `YYYY-MM-DD`. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export const MICRO_UNITS_PER_MINOR_UNIT = 1_000_000n;

/** The largest `bigint` the column holds. */
const BIGINT_MAX = 9_223_372_036_854_775_807n;

/** A reported amount in micro-units, as `reportedMicroUnits` counts it, within the column's `bigint`, or it throws. */
export function microUnits(value: number | string): bigint {
  const micro = reportedMicroUnits(value);
  if (micro === undefined || micro > BIGINT_MAX) {
    // The value is not echoed: a malformed string is arbitrary text.
    throw new Error(
      "runtime-pg: a reported spend is not a non-negative amount of minor units exact to six decimal places, within a bigint of micro-units (DATA-12).",
    );
  }
  return micro;
}

/** A cap is whole minor units (`CAP-18`), in micro-units here. */
function capMicroUnits(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`runtime-pg: spend cap ${String(value)} is not a non-negative whole number of minor units (DATA-12).`);
  }
  return BigInt(value) * MICRO_UNITS_PER_MINOR_UNIT;
}

/** `SUM(bigint)::bigint` arrives from the driver as a decimal string. */
function totalOf(rows: readonly Record<string, unknown>[]): bigint {
  const total = rows[0]?.["total"];
  if (typeof total === "string" && /^\d+$/.test(total)) return BigInt(total);
  if (typeof total === "number" && Number.isSafeInteger(total)) return BigInt(total);
  if (typeof total === "bigint") return total;
  throw new Error("runtime-pg: the budget ledger returned a total that is not a whole number.");
}

export function createPgBudgetLedger(config: RuntimePgConfig): BudgetLedger {
  const legacy = assertTableName(config.tables.budget_spend, "tables.budget_spend");
  const table = assertTableName(budgetSpendMicroTable(config.tables), "tables.budget_spend_micro");
  const clock = clockOf(config);

  const ownerRoomOver = (cap: string) => async (args: { owner: SpendOwner }): Promise<boolean> => {
    const owner = checkedOwner(args.owner);
    const db = await config.client();
    // The user's override for the workload, else the platform default (`*`),
    // against what the user's rows booked for that workload today in its currency.
    const found = await db.query(
      `WITH cap AS (
         SELECT currency, amount FROM ${cap}
          WHERE workload = $2 AND subject IN ($1, '*')
          ORDER BY subject = '*' LIMIT 1)
       SELECT cap.amount::text AS cap,
              COALESCE((SELECT SUM(CASE WHEN $2 = 'chat' THEN chat_amount ELSE background_amount END)
                          FROM ${table}
                         WHERE budget_subject = $1 AND window_day = $3::date AND currency = cap.currency), 0)::text AS spent
         FROM cap`,
      [owner.budget_subject, owner.workload, utcDay(clock())],
    );
    const row = found.rows[0];
    if (row === undefined) return true;
    return BigInt(String(row["spent"])) < BigInt(String(row["cap"]));
  };

  const ownerRoom = ownerRoomOver(assertTableName(spendPolicyTables(config.tables).cap, "tables.spend_policy_cap"));

  return {
    ownerRoom,
    async hasRoom(args: { key: BudgetKey; principalSub: string; cap: SpendCap }): Promise<boolean> {
      const cap = capMicroUnits(args.cap.per_principal_per_day);
      const db = await config.client();
      // A NULL capability is the principal-wide key, a NULL bucket every bucket: one literal statement.
      const capability = "capability" in args.key ? args.key.capability : null;
      const spent = await db.query(
        `WITH mirrored AS (
           SELECT capability, principal_sub, window_day, currency,
                  CEIL(SUM(amount)::numeric / 1000000)::bigint AS units
             FROM ${table}
            WHERE principal_sub = $1 AND window_day = $2::date AND currency = $3
              AND ($4::text IS NULL OR capability = $4)
            GROUP BY capability, principal_sub, window_day, currency)
         SELECT (COALESCE((SELECT SUM(amount) FROM ${table}
                  WHERE principal_sub = $1 AND window_day = $2::date AND currency = $3
                    AND ($4::text IS NULL OR capability = $4)
                    AND ($5::text IS NULL OR bucket = $5)), 0)
               + COALESCE((SELECT SUM(GREATEST(old.amount - COALESCE(mirrored.units, 0), 0)) * 1000000
                    FROM ${legacy} AS old
                    LEFT JOIN mirrored
                      ON mirrored.capability = old.capability
                     AND mirrored.principal_sub = old.principal_sub
                     AND mirrored.window_day = old.window_day
                     AND mirrored.currency = old.currency
                   WHERE old.principal_sub = $1 AND old.window_day = $2::date AND old.currency = $3
                     AND ($4::text IS NULL OR old.capability = $4)
                     AND ($5::text IS NULL OR old.principal_sub = $5)), 0))::bigint AS total`,
        [args.principalSub, utcDay(clock()), args.cap.currency, capability, args.key.bucket ?? null],
      );
      return totalOf(spent.rows) < cap;
    },

    async record(args: {
      capability: string;
      principalSub: string;
      bucket?: string;
      owner?: SpendOwner;
      spend: ReportedSpend;
    }): Promise<void> {
      const amount = microUnits(args.spend.amount);
      const owner = args.owner === undefined ? undefined : checkedOwner(args.owner);
      const db = await config.client();
      const day = utcDay(clock());
      // One statement, so the exact row and the whole-minor-unit row a previous
      // release reads land together. The whole row gains the rise its tuple's
      // ceiling took, not the ceiling again, so a second report in the day does
      // not add the first one; the previous ceiling is the tuple's micro-units
      // before this report, and the increment is inside the micro upsert, so
      // concurrent reports never lose one another. The owner's workload share
      // grows with `amount`; a row keeps the first owner it was booked for, and
      // another owner's spend on it stays unallocated rather than misattributed.
      await db.query(
        `WITH tuple_before AS (
           SELECT COALESCE(SUM(amount), 0)::bigint AS micro
             FROM ${table}
            WHERE capability = $1 AND principal_sub = $2 AND window_day = $4::date AND currency = $5),
         micro_row AS (
           INSERT INTO ${table} AS spent
             (capability, principal_sub, bucket, window_day, currency, amount, budget_subject, chat_amount, background_amount)
           VALUES ($1, $2, $3, $4::date, $5, $6::bigint, $7::text,
                   CASE WHEN $8::text = 'chat' THEN $6::bigint ELSE 0 END,
                   CASE WHEN $8::text = 'background' THEN $6::bigint ELSE 0 END)
           ON CONFLICT (capability, principal_sub, bucket, window_day, currency)
           DO UPDATE SET amount = spent.amount + EXCLUDED.amount,
                         budget_subject = COALESCE(spent.budget_subject, EXCLUDED.budget_subject),
                         chat_amount = spent.chat_amount + CASE
                           WHEN COALESCE(spent.budget_subject, EXCLUDED.budget_subject) = EXCLUDED.budget_subject
                           THEN EXCLUDED.chat_amount ELSE 0 END,
                         background_amount = spent.background_amount + CASE
                           WHEN COALESCE(spent.budget_subject, EXCLUDED.budget_subject) = EXCLUDED.budget_subject
                           THEN EXCLUDED.background_amount ELSE 0 END
           RETURNING 1),
         whole_row AS (
           INSERT INTO ${legacy} AS whole (capability, principal_sub, window_day, currency, amount)
           SELECT $1, $2, $4::date, $5,
                  CEIL(((SELECT micro FROM tuple_before) + $6::bigint)::numeric / 1000000)::bigint
           ON CONFLICT (capability, principal_sub, window_day, currency)
           DO UPDATE SET amount = whole.amount + EXCLUDED.amount
             - CEIL((SELECT micro FROM tuple_before)::numeric / 1000000)::bigint
           RETURNING 1)
         SELECT 1`,
        [
          args.capability,
          args.principalSub,
          args.bucket ?? args.principalSub,
          day,
          args.spend.currency,
          amount.toString(),
          owner?.budget_subject ?? null,
          owner?.workload ?? null,
        ],
      );
    },
  };
}

/**
 * How long spend rows stay: the last `retain_days` UTC days (today included),
 * or every day from the UTC date `retain_months` calendar months before now
 * on (that date included; a month end clamps to the target month's last day).
 *
 * The bound is by day alone: `pruneBudgetSpend` does not ask whether the
 * spend feed (`spend-feed.ts`) has reported a day before deleting it. So the
 * retention must exceed the longest kernel outage the app tolerates, or a day
 * the feed could not report in time is removed unreported and its spend never
 * reaches the kernel.
 */
export type BudgetSpendRetention = { retain_days: number } | { retain_months: number };

/** The month's last UTC day: day zero of the next month. */
function lastDayOfUTCMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/** The oldest UTC day kept, as `YYYY-MM-DD` (`window_day` is a `date`). */
function oldestDayKept(now: Date, retention: BudgetSpendRetention): string {
  if ("retain_months" in retention) {
    if (!Number.isSafeInteger(retention.retain_months) || retention.retain_months < 1) {
      throw new Error("runtime-pg: retain_months must be a whole number >= 1.");
    }
    const cutoff = new Date(now.getTime());
    // Month ends roll over (`setUTCMonth` alone would make March 31 minus one
    // month March 3), so the day is clamped to the target month's last day.
    const day = cutoff.getUTCDate();
    cutoff.setUTCDate(1);
    cutoff.setUTCMonth(cutoff.getUTCMonth() - retention.retain_months);
    cutoff.setUTCDate(Math.min(day, lastDayOfUTCMonth(cutoff.getUTCFullYear(), cutoff.getUTCMonth())));
    return cutoff.toISOString().slice(0, 10);
  }
  if (!Number.isSafeInteger(retention.retain_days) || retention.retain_days < 1) {
    throw new Error("runtime-pg: retain_days must be a whole number >= 1.");
  }
  const today = new Date(`${utcDay(now)}T00:00:00.000Z`);
  return utcDay(new Date(today.getTime() - (retention.retain_days - 1) * 86_400_000));
}

/**
 * Deletes every day before the oldest `retention` keeps, from both spend
 * tables; a row on that day survives. Returns rows removed.
 *
 * A day is removed whether or not the spend feed has reported it
 * (`BudgetSpendRetention`): a day whose report was still owed when it passed
 * the retention is lost unreported, so the retention must exceed the longest
 * kernel outage the app tolerates.
 */
export async function pruneBudgetSpend(
  config: Pick<RuntimePgConfig, "client" | "now"> & {
    tables: Pick<RuntimePgConfig["tables"], "budget_spend" | "budget_spend_micro">;
  },
  options: BudgetSpendRetention,
): Promise<number> {
  const legacy = assertTableName(config.tables.budget_spend, "tables.budget_spend");
  const table = assertTableName(budgetSpendMicroTable(config.tables), "tables.budget_spend_micro");
  const oldestKept = oldestDayKept(clockOf(config)(), options);
  const db = await config.client();
  const pruned = await db.query(
    `WITH gone AS (DELETE FROM ${table} WHERE window_day < $1::date RETURNING 1),
          gone_legacy AS (DELETE FROM ${legacy} WHERE window_day < $1::date RETURNING 1)
     SELECT ((SELECT count(*) FROM gone) + (SELECT count(*) FROM gone_legacy))::int AS n`,
    [oldestKept],
  );
  return Number(pruned.rows[0]?.["n"] ?? 0);
}
