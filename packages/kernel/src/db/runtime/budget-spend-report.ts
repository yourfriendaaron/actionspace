/**
 * The SQL store for the kernel's cross-app spend record (`CAP-18`).
 *
 * Apps push their ledgers here; the kernel never pulls. The upsert sets
 * `amount` to the reported cumulative total rather than adding to it, so a
 * redelivered report is a no-op. A day total only grows in the app's ledger,
 * so the upsert keeps the larger of the held and reported totals: a stale
 * total that two overlapping drain runs land out of order never lowers the
 * record. Rows carry identifiers and amounts only
 * (`SEC-05`). A window with no rows returns empty arrays (`CAP-21`).
 *
 * A row carries its budget owner and workload bucket (migration 0010). A row
 * reported without them is `unreported` in both: an aggregate over every owner
 * and bucket of its tuple, counted only while no dimensioned row exists for the
 * same `(app, capability, principal, day, currency)`, so no amount is counted
 * twice once an app reports the tuple by owner and bucket.
 *
 * The window that rule leaves: from the first dimensioned row of a tuple until
 * the app has reported all of them, the aggregate is no longer counted and the
 * tuple undercounts by the rows still in flight. An app that stages a tuple's
 * rows in one statement with one timestamp and drains oldest first sends them
 * together unless a drain batch ends mid-tuple, when the rest follow on its
 * next tick.
 */

import type { SqlClient } from "../../db-client.js";

/**
 * One app's cumulative amount for one `(capability, principal, UTC day,
 * currency)` tuple. `amount` is text end to end (the column is `numeric`).
 */
export interface SpendReport {
  app: string;
  capability: string;
  principal_sub: string;
  window_day: string;
  currency: string;
  amount: string;
  /** The verified effective user the app charged, or the app's `unallocated` label; absent with `bucket`. */
  budget_subject?: string | undefined;
  /** `chat`, `background` or `unallocated`; absent with `budget_subject`. */
  bucket?: string | undefined;
}

/** What a row reported without an owner and bucket holds in both columns (migration 0010). */
export const UNREPORTED = "unreported";

/** Every field is optional; an absent one does not narrow. */
export interface SpendReportFilter {
  app?: string | undefined;
  principal_sub?: string | undefined;
  currency?: string | undefined;
  /** Inclusive lower bound on `window_day` (`YYYY-MM-DD`), if given. */
  from_day?: string | undefined;
  /** Inclusive upper bound on `window_day` (`YYYY-MM-DD`), if given. */
  to_day?: string | undefined;
}

/** One app's reported total for one currency, over the filtered window. */
export interface SpendAppTotal {
  app: string;
  currency: string;
  amount: string;
}

/** One principal's reported total for one currency, over the filtered window. */
export interface SpendPrincipalTotal {
  principal_sub: string;
  currency: string;
  amount: string;
}

/** One budget owner's reported total for one app, bucket and currency. */
export interface SpendOwnerBucketTotal {
  app: string;
  budget_subject: string;
  bucket: string;
  /** False for a row with no verified owner or bucket (`unallocated` or `unreported`). */
  allocated: boolean;
  currency: string;
  amount: string;
}

/** The actual acting principal beneath one owner and bucket: the drilldown. */
export interface SpendActorTotal {
  app: string;
  budget_subject: string;
  bucket: string;
  /** As on the owner row this sits beneath. */
  allocated: boolean;
  principal_sub: string;
  currency: string;
  amount: string;
}

/** A display label for a subject the totals name; `label` is null when the kernel holds none. */
export interface SpendPrincipalLabel {
  sub: string;
  kind: "user" | "service" | "unknown";
  label: string | null;
}

/** Every array is ordered by its key columns, so output is stable. */
export interface SpendReportTotals {
  by_app: SpendAppTotal[];
  by_principal: SpendPrincipalTotal[];
  by_owner_bucket: SpendOwnerBucketTotal[];
  by_actor: SpendActorTotal[];
  principals: SpendPrincipalLabel[];
}

export interface SpendReportStore {
  /** Idempotently record one report; a redelivery of the same tuple is a no-op. */
  record(report: SpendReport): Promise<void>;
  /** Total the record per app and per principal over an optional filter. */
  query(filter: SpendReportFilter): Promise<SpendReportTotals>;
}

/** Absent filters are `null`; each predicate is `$n IS NULL OR col = $n`, so the SQL text is constant. */
function filterValues(filter: SpendReportFilter): readonly (string | null)[] {
  return [
    filter.app ?? null,
    filter.principal_sub ?? null,
    filter.currency ?? null,
    filter.from_day ?? null,
    filter.to_day ?? null,
  ];
}

/**
 * The rows a read counts: the filtered window, less any `unreported` aggregate
 * whose tuple also has dimensioned rows (those rows are its total). While an
 * app has reported only part of a tuple's rows, the tuple undercounts until
 * the rest arrive (the module comment states the bound).
 */
const COUNTED_CTE = `WITH counted AS (
  SELECT r.app, r.capability, r.principal_sub, r.budget_subject, r.bucket,
         r.window_day, r.currency, r.amount
    FROM kernel.budget_spend_report r
   WHERE ($1::text IS NULL OR r.app = $1)
     AND ($2::text IS NULL OR r.principal_sub = $2)
     AND ($3::text IS NULL OR r.currency = $3)
     AND ($4::date IS NULL OR r.window_day >= $4::date)
     AND ($5::date IS NULL OR r.window_day <= $5::date)
     AND (r.budget_subject <> 'unreported' OR NOT EXISTS (
           SELECT 1 FROM kernel.budget_spend_report d
            WHERE d.app = r.app
              AND d.capability = r.capability
              AND d.principal_sub = r.principal_sub
              AND d.window_day = r.window_day
              AND d.currency = r.currency
              AND d.budget_subject <> 'unreported'))
)`;

/** `SUM(amount)::text` keeps money out of JS floats; grouping by currency never merges currencies. */
const BY_APP_SQL = `${COUNTED_CTE}
SELECT app, currency, SUM(amount)::text AS amount
  FROM counted
 GROUP BY app, currency
 ORDER BY app ASC, currency ASC`;

const BY_PRINCIPAL_SQL = `${COUNTED_CTE}
SELECT principal_sub, currency, SUM(amount)::text AS amount
  FROM counted
 GROUP BY principal_sub, currency
 ORDER BY principal_sub ASC, currency ASC`;

const BY_OWNER_BUCKET_SQL = `${COUNTED_CTE}
SELECT app, budget_subject, bucket, currency, SUM(amount)::text AS amount
  FROM counted
 GROUP BY app, budget_subject, bucket, currency
 ORDER BY app ASC, budget_subject ASC, bucket ASC, currency ASC`;

const BY_ACTOR_SQL = `${COUNTED_CTE}
SELECT app, budget_subject, bucket, principal_sub, currency, SUM(amount)::text AS amount
  FROM counted
 GROUP BY app, budget_subject, bucket, principal_sub, currency
 ORDER BY app ASC, budget_subject ASC, bucket ASC, principal_sub ASC, currency ASC`;

/** Labels for the subjects named above: a user's display name or email, a service's name. */
const LABELS_SQL = `SELECT s.sub,
       CASE WHEN u.subject IS NOT NULL THEN 'user'
            WHEN sp.id IS NOT NULL THEN 'service'
            ELSE 'unknown' END AS kind,
       COALESCE(u.display_name, u.email, sp.name) AS label
  FROM unnest($1::text[]) AS s(sub)
  LEFT JOIN kernel.kernel_user u ON u.subject = s.sub
  LEFT JOIN kernel.service_principal sp ON sp.id = s.sub
 ORDER BY s.sub ASC`;

/** The ledger's own labels for a row without a verified owner or bucket. */
const UNALLOCATED_LABELS: ReadonlySet<string> = new Set(["unallocated", UNREPORTED]);

/** A row is allocated only when both its owner and its bucket are verified. */
function isAllocated(budgetSubject: string, bucket: string): boolean {
  return !UNALLOCATED_LABELS.has(budgetSubject) && !UNALLOCATED_LABELS.has(bucket);
}

export function createSpendReportStore(client: SqlClient): SpendReportStore {
  return {
    async record(report: SpendReport): Promise<void> {
      await client.query(
        `INSERT INTO kernel.budget_spend_report
           (app, capability, principal_sub, budget_subject, bucket, window_day, currency, amount)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8::numeric)
         ON CONFLICT (app, capability, principal_sub, budget_subject, bucket, window_day, currency)
         DO UPDATE SET amount = GREATEST(kernel.budget_spend_report.amount, EXCLUDED.amount)`,
        [
          report.app,
          report.capability,
          report.principal_sub,
          report.budget_subject ?? UNREPORTED,
          report.bucket ?? UNREPORTED,
          report.window_day,
          report.currency,
          report.amount,
        ],
      );
    },

    async query(filter: SpendReportFilter): Promise<SpendReportTotals> {
      const values = filterValues(filter);
      const byApp = await client.query(BY_APP_SQL, values);
      const byPrincipal = await client.query(BY_PRINCIPAL_SQL, values);
      const byOwner = await client.query(BY_OWNER_BUCKET_SQL, values);
      const byActor = await client.query(BY_ACTOR_SQL, values);
      const by_owner_bucket = byOwner.rows.map((row) => {
        const budget_subject = String(row["budget_subject"]);
        const bucket = String(row["bucket"]);
        return {
          app: String(row["app"]),
          budget_subject,
          bucket,
          allocated: isAllocated(budget_subject, bucket),
          currency: String(row["currency"]),
          amount: String(row["amount"]),
        };
      });
      const by_actor = byActor.rows.map((row) => {
        const budget_subject = String(row["budget_subject"]);
        const bucket = String(row["bucket"]);
        return {
          app: String(row["app"]),
          budget_subject,
          bucket,
          allocated: isAllocated(budget_subject, bucket),
          principal_sub: String(row["principal_sub"]),
          currency: String(row["currency"]),
          amount: String(row["amount"]),
        };
      });
      const subjects = new Set<string>();
      for (const row of by_owner_bucket) {
        if (!UNALLOCATED_LABELS.has(row.budget_subject)) subjects.add(row.budget_subject);
      }
      for (const row of by_actor) subjects.add(row.principal_sub);
      const labels =
        subjects.size === 0 ? { rows: [] } : await client.query(LABELS_SQL, [[...subjects]]);
      return {
        by_app: byApp.rows.map((row) => ({
          app: String(row["app"]),
          currency: String(row["currency"]),
          amount: String(row["amount"]),
        })),
        by_principal: byPrincipal.rows.map((row) => ({
          principal_sub: String(row["principal_sub"]),
          currency: String(row["currency"]),
          amount: String(row["amount"]),
        })),
        by_owner_bucket,
        by_actor,
        principals: labels.rows.map((row) => {
          const kind = String(row["kind"]);
          return {
            sub: String(row["sub"]),
            kind: kind === "user" || kind === "service" ? kind : ("unknown" as const),
            label: row["label"] === null || row["label"] === undefined ? null : String(row["label"]),
          };
        }),
      };
    },
  };
}
