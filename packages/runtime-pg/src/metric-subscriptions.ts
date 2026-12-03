// SECURITY: a subscription is its subscriber's alone, applied inside every statement, `contracts/security.md` "Security-sensitive paths".
/**
 * The metric domain's subscriptions over PostgreSQL: the migration template,
 * the store `defineMetricSubscriptions` writes through, the evaluation job's
 * due read and a subject's erasure.
 *
 * `renderMetricSubscriptionsMigration` renders the schema for the app's
 * migrations directory, where it is committed as a numbered file and applied
 * by the runner (`DATA-03`), with `DATA-21`'s stock owner policy on
 * `subscriber_sub` (`renderOwnerPolicy`); this package's own migrations never
 * create it, so an app that offers no metric subscription carries none.
 *
 * `createPgMetricSubscriptions` is the `MetricSubscriptionStore` on the
 * handler's unit, run as the metric domain's runtime role. Every read and
 * update applies the caller's `ctx.visible` inside its `WHERE`: the
 * subscriber's own rows, or every row under the bypass; no predicate admits
 * none. The row-level policy is the second check behind it. A create takes a
 * transaction-scoped advisory lock on the subscriber before it counts, so two
 * concurrent subscribes never pass the cap together. An update compares and
 * sets in one statement: the caller's version, or the fire time and failed
 * runs an evaluation read, so an overlapping evaluation sets nothing.
 *
 * `readDueMetricSubscriptions` is the evaluation job's read, under the bypass
 * (`AUTHZ-13`): the subscriptions due at `at`, in turns by subscriber, oldest
 * first within each (`ARCH-22k`), a failed one only past its backoff, with
 * the identity each runs under (`IDN-07`). The job reads through a capability that calls it; it writes
 * nothing itself.
 */

import { fileURLToPath } from "node:url";
import { METRIC_EVALUATION } from "@yourfriendaaron/capability";
import type {
  MetricFailureBackoff,
  MetricSubscriptionEndReason,
  MetricSubscriptionExpected,
  MetricSubscriptionInputValue,
  MetricSubscriptionOrigin,
  MetricSubscriptionPatch,
  MetricSubscriptionRecord,
  MetricSubscriptionState,
  MetricSubscriptionStore,
  MetricSubscriptionTrigger,
  NewMetricSubscription,
  UnitHandle,
  VisibilityPredicate,
} from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import { clockOf } from "./types.js";
import type { Queryable } from "./types.js";
import { renderOwnerPolicy } from "./visibility-session.js";

export const METRIC_SUBSCRIPTIONS_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/metric-subscriptions.sql", import.meta.url),
);

/** The id default's upgrade of an app whose metric-subscriptions migration predates `uuidv7()`. */
export const METRIC_SUBSCRIPTIONS_UUIDV7_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/metric-subscriptions-uuidv7.sql", import.meta.url),
);

/** The metric domain's one table, schema-qualified. */
export interface MetricSubscriptionsTables {
  /** One row per metric subscription. */
  subscriptions: string;
}

/** The table names the rendered migration creates in `schema`. */
export function metricSubscriptionsTables(schema = "metric"): MetricSubscriptionsTables {
  const name = assertIdentifier(schema, "metric schema");
  return { subscriptions: `${name}.subscriptions` };
}

/** The table names the rendered migration creates in the default `metric` schema. */
export const METRIC_SUBSCRIPTIONS_TABLES: Readonly<MetricSubscriptionsTables> = Object.freeze(metricSubscriptionsTables());

/** The column the owner visibility form and the policy read (`AUTHZ-10`, `DATA-21`). */
export const METRIC_SUBSCRIPTION_OWNER_COLUMN = "subscriber_sub";

export interface MetricSubscriptionsMigrationOptions {
  /** The metric domain's schema. Default `"metric"`; a lowercase identifier. */
  schema?: string;
  /** As `createPgVisibilitySession` was given them. */
  subjectSetting?: string;
  bypassSetting?: string;
}

/** The SQL of one migration file: the table, its indexes and its owner policy, separated by the runner's breakpoints. */
export function renderMetricSubscriptionsMigration(options: MetricSubscriptionsMigrationOptions = {}): string {
  const schema = assertIdentifier(options.schema ?? "metric", "metric schema");
  const table = renderTemplate(METRIC_SUBSCRIPTIONS_MIGRATION_TEMPLATE, { SCHEMA: schema }, "metric subscriptions");
  const policy = renderOwnerPolicy({
    table: metricSubscriptionsTables(schema).subscriptions,
    column: METRIC_SUBSCRIPTION_OWNER_COLUMN,
    ...(options.subjectSetting === undefined ? {} : { subjectSetting: options.subjectSetting }),
    ...(options.bypassSetting === undefined ? {} : { bypassSetting: options.bypassSetting }),
  });
  return `${table.trimEnd()}\n--> statement-breakpoint\n${policy}`;
}

/**
 * The upgrade an app whose committed metric-subscriptions migration predates
 * UUIDv7 ids commits as its next migration, in the same schema: it sets the id
 * default to `uuidv7()`, which needs PostgreSQL 18. A new app commits
 * `renderMetricSubscriptionsMigration` first and this after it.
 */
export function renderMetricSubscriptionsUuidv7Migration(options: Pick<MetricSubscriptionsMigrationOptions, "schema"> = {}): string {
  const schema = assertIdentifier(options.schema ?? "metric", "metric schema");
  return renderTemplate(METRIC_SUBSCRIPTIONS_UUIDV7_MIGRATION_TEMPLATE, { SCHEMA: schema }, "metric subscriptions uuidv7");
}

export interface PgMetricSubscriptionsConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** Default `METRIC_SUBSCRIPTIONS_TABLES`; `metricSubscriptionsTables(schema)` for another schema. */
  tables?: MetricSubscriptionsTables;
  /** Stamps `updated_at`. */
  now?: () => Date;
}

const COLUMNS =
  "id, subscriber_sub, metric, input, time_zone, trigger_kind, schedule_every, schedule_hour, threshold_direction, " +
  "threshold_value, state, version, next_fire_at, last_fire_at, attempt_count, last_error, failed_at, ended_at, " +
  "ended_reason, created_at, updated_at";

function iso(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function triggerOf(row: Record<string, unknown>): MetricSubscriptionTrigger {
  return row["trigger_kind"] === "schedule"
    ? { kind: "schedule", every: row["schedule_every"] as "day" | "week" | "month", hour: Number(row["schedule_hour"]) }
    : { kind: "threshold", direction: row["threshold_direction"] as "above" | "below", value: Number(row["threshold_value"]) };
}

function recordOf(row: Record<string, unknown>): MetricSubscriptionRecord {
  return {
    id: String(row["id"]),
    subscriber_sub: String(row["subscriber_sub"]),
    metric: String(row["metric"]),
    input: row["input"] as Record<string, MetricSubscriptionInputValue>,
    time_zone: String(row["time_zone"]),
    trigger: triggerOf(row),
    state: row["state"] as MetricSubscriptionState,
    version: Number(row["version"]),
    next_fire_at: isoOrNull(row["next_fire_at"]),
    last_fire_at: isoOrNull(row["last_fire_at"]),
    attempt_count: Number(row["attempt_count"]),
    last_error: textOrNull(row["last_error"]),
    failed_at: isoOrNull(row["failed_at"]),
    ended_at: isoOrNull(row["ended_at"]),
    ended_reason: textOrNull(row["ended_reason"]) as MetricSubscriptionEndReason | null,
    created_at: iso(row["created_at"]),
    updated_at: iso(row["updated_at"]),
  };
}

/** The trigger's four columns, in the table's order. */
function triggerColumns(trigger: MetricSubscriptionTrigger): [string, string | null, number | null, string | null, string | null] {
  return trigger.kind === "schedule"
    ? ["schedule", trigger.every, trigger.hour, null, null]
    : ["threshold", null, null, trigger.direction, String(trigger.value)];
}

/**
 * `AUTHZ-10`. The caller's visibility as a condition: the subscriber's own
 * rows, every row under the bypass, none without a predicate. Binds its
 * value through `bind`.
 */
function visibleCondition(visible: VisibilityPredicate | undefined, bind: (value: unknown) => string): string {
  if (visible === undefined) return "false";
  if (visible.bypass) return "true";
  if (typeof visible.subject !== "string" || visible.subject === "") return "false";
  return `${METRIC_SUBSCRIPTION_OWNER_COLUMN} = ${bind(visible.subject)}`;
}

function binder(values: unknown[]): (value: unknown) => string {
  return (value) => {
    values.push(value);
    return `$${String(values.length)}`;
  };
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`runtime-pg: a metric subscription's ${what} must be a non-empty string.`);
  }
  return value;
}

/** `CAP-19`, `DATA-21`. The store `defineMetricSubscriptions` writes through. */
export function createPgMetricSubscriptions(config: PgMetricSubscriptionsConfig): MetricSubscriptionStore {
  const table = assertTableName((config.tables ?? METRIC_SUBSCRIPTIONS_TABLES).subscriptions, "tables.subscriptions");
  const clock = clockOf(config);
  return {
    async create(tx, subscription: NewMetricSubscription, limit) {
      const db = config.handleOf(tx);
      const subscriber = text(subscription.subscriber_sub, "subscriber_sub");
      // Held to the end of the unit, so a concurrent subscribe counts after this one commits.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${table}:${subscriber}`]);
      const held = await db.query(
        `SELECT count(*)::int AS n FROM ${table} WHERE subscriber_sub = $1 AND state <> 'ended'`,
        [subscriber],
      );
      if (Number(held.rows[0]?.["n"] ?? 0) >= limit) return "limit_reached";
      const [kind, every, hour, direction, threshold] = triggerColumns(subscription.trigger);
      // The table is a validated identifier and the column list a constant; every value is bound (`SEC-06`).
      const statement = `INSERT INTO ${table}
                (subscriber_sub, principal_sub, correlation_id, scopes, metric, input, time_zone,
                 trigger_kind, schedule_every, schedule_hour, threshold_direction, threshold_value, next_fire_at)
         VALUES ($1, $2, $3, $4::text[], $5, $6::jsonb, $7, $8, $9, $10, $11, $12::numeric, $13::timestamptz)
         RETURNING ${COLUMNS}`;
      const created = await db.query(
        statement,
        [
          subscriber,
          text(subscription.principal_sub, "principal_sub"),
          text(subscription.correlation_id, "correlation_id"),
          [...subscription.scopes],
          text(subscription.metric, "metric"),
          JSON.stringify(subscription.input),
          text(subscription.time_zone, "time_zone"),
          kind,
          every,
          hour,
          direction,
          threshold,
          subscription.next_fire_at,
        ],
      );
      return recordOf(created.rows[0] as Record<string, unknown>);
    },

    async find(tx, visible, id) {
      const values: unknown[] = [id];
      const statement = `SELECT ${COLUMNS} FROM ${table} WHERE id = $1::uuid AND ${visibleCondition(visible, binder(values))}`;
      const found = await config.handleOf(tx).query(statement, values);
      const row = found.rows[0];
      return row === undefined ? undefined : recordOf(row);
    },

    async list(tx, visible, query) {
      const values: unknown[] = [];
      const bind = binder(values);
      const conditions = [visibleCondition(visible, bind)];
      if (query.state === "active") conditions.push("state <> 'ended'");
      if (query.state === "ended") conditions.push("state = 'ended'");
      const where = conditions.join(" AND ");
      const db = config.handleOf(tx);
      const counted = `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`;
      const total = await db.query(counted, values);
      const paged = `SELECT ${COLUMNS} FROM ${table} WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ${bind(query.limit)} OFFSET ${bind(query.offset)}`;
      const page = await db.query(paged, values);
      return { items: page.rows.map(recordOf), total: Number(total.rows[0]?.["n"] ?? 0) };
    },

    async update(tx, visible, id, expected: MetricSubscriptionExpected, patch: MetricSubscriptionPatch) {
      const values: unknown[] = [id];
      const bind = binder(values);
      const sets: string[] = [];
      const set = (column: string, value: unknown, cast = ""): void => {
        sets.push(`${column} = ${bind(value)}${cast}`);
      };
      if (patch.input !== undefined) set("input", JSON.stringify(patch.input), "::jsonb");
      if (patch.time_zone !== undefined) set("time_zone", text(patch.time_zone, "time_zone"));
      if (patch.trigger !== undefined) {
        const [kind, every, hour, direction, threshold] = triggerColumns(patch.trigger);
        set("trigger_kind", kind);
        set("schedule_every", every);
        set("schedule_hour", hour, "::smallint");
        set("threshold_direction", direction);
        set("threshold_value", threshold, "::numeric");
      }
      if (patch.state !== undefined) set("state", patch.state);
      if (patch.next_fire_at !== undefined) set("next_fire_at", patch.next_fire_at, "::timestamptz");
      if (patch.last_fire_at !== undefined) set("last_fire_at", patch.last_fire_at, "::timestamptz");
      if (patch.attempt_count !== undefined) set("attempt_count", patch.attempt_count, "::int");
      if (patch.last_error !== undefined) set("last_error", patch.last_error);
      if (patch.failed_at !== undefined) set("failed_at", patch.failed_at, "::timestamptz");
      if (patch.ended_at !== undefined) set("ended_at", patch.ended_at, "::timestamptz");
      if (patch.ended_reason !== undefined) set("ended_reason", patch.ended_reason);
      set("updated_at", clock(), "::timestamptz");
      const compared =
        "version" in expected
          ? `version = ${bind(expected.version)}::int`
          : `next_fire_at = ${bind(expected.fire_at)}::timestamptz AND attempt_count = ${bind(expected.attempt_count)}::int AND state <> 'ended'`;
      // Every column set is named above, never from input; every value is bound (`SEC-06`).
      const statement = `UPDATE ${table} SET ${sets.join(", ")}, version = version + 1
          WHERE id = $1::uuid AND ${compared} AND ${visibleCondition(visible, bind)}
          RETURNING ${COLUMNS}`;
      const updated = await config.handleOf(tx).query(statement, values);
      const row = updated.rows[0];
      return row === undefined ? undefined : recordOf(row);
    },
  };
}

/** One subscription the evaluation job owes a run, with the identity it runs under (`IDN-07`). */
export interface DueMetricSubscription extends MetricSubscriptionOrigin {
  subscription: MetricSubscriptionRecord;
  /** The scheduled fire time the run is for: `record_metric_evaluation`'s `fire_at`. */
  fire_at: string;
}

/**
 * `ARCH-22k`. The subscriptions due at `at`, at most `limit`, taken in turns
 * by subscriber and oldest first within each, so one subscriber's many never
 * hold back another's. Reads every subscriber's rows, so it runs on a unit
 * under the bypass (`AUTHZ-13`) that a capability opened.
 */
export async function readDueMetricSubscriptions(
  config: Omit<PgMetricSubscriptionsConfig, "now">,
  tx: UnitHandle,
  options: { readonly at: Date; readonly limit: number; readonly backoff?: MetricFailureBackoff },
): Promise<DueMetricSubscription[]> {
  const table = assertTableName((config.tables ?? METRIC_SUBSCRIPTIONS_TABLES).subscriptions, "tables.subscriptions");
  if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
    throw new Error("runtime-pg: the due read's limit is a positive whole number.");
  }
  const backoff = options.backoff ?? {
    base_seconds: METRIC_EVALUATION.failure_backoff_base_seconds,
    max_seconds: METRIC_EVALUATION.failure_backoff_max_seconds,
  };
  if (!(backoff.base_seconds >= 0 && backoff.max_seconds >= backoff.base_seconds)) {
    throw new Error("runtime-pg: the due read's backoff is a base no larger than its max.");
  }
  // A failed row waits out `metricFailureBackoffSeconds` from its last failure before it is offered again.
  const statement = `SELECT ${COLUMNS}, principal_sub, correlation_id, scopes
       FROM (SELECT *, row_number() OVER (PARTITION BY subscriber_sub ORDER BY next_fire_at, id) AS turn
               FROM ${table}
              WHERE state <> 'ended' AND next_fire_at <= $1::timestamptz
                AND (attempt_count = 0 OR failed_at IS NULL
                     OR failed_at + make_interval(secs => LEAST($3::float8 * power(2, LEAST(attempt_count - 1, 30)), $4::float8))
                        <= $1::timestamptz)) due
      ORDER BY turn, next_fire_at, id
      LIMIT $2`;
  const found = await config.handleOf(tx).query(statement, [options.at, options.limit, backoff.base_seconds, backoff.max_seconds]);
  return found.rows.map((row) => {
    const subscription = recordOf(row);
    return {
      subscription,
      fire_at: subscription.next_fire_at ?? iso(options.at),
      principal_sub: String(row["principal_sub"]),
      correlation_id: String(row["correlation_id"]),
      scopes: (row["scopes"] as unknown[]).map(String),
    };
  });
}

/**
 * `DATA-20`. Hard-deletes every subscription `sub` holds, ended ones
 * included, on the erasure capability's unit. Returns rows removed.
 */
export async function eraseMetricSubscriptionSubject(
  config: Omit<PgMetricSubscriptionsConfig, "now">,
  tx: UnitHandle,
  sub: string,
): Promise<number> {
  const table = assertTableName((config.tables ?? METRIC_SUBSCRIPTIONS_TABLES).subscriptions, "tables.subscriptions");
  const subject = text(sub, "erased subject");
  // The lock a subscribe holds to its commit: a subscribe in flight commits first, and its row is deleted here.
  await config.handleOf(tx).query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${table}:${subject}`]);
  const removed = await config.handleOf(tx).query(
    `WITH gone AS (DELETE FROM ${table} WHERE subscriber_sub = $1 RETURNING 1) SELECT count(*)::int AS n FROM gone`,
    [subject],
  );
  return Number(removed.rows[0]?.["n"] ?? 0);
}
