// SECURITY: a metric's read path applies the caller's visibility, `contracts/security.md` "Security-sensitive paths".
/**
 * A metric's numbers over one table, in one statement on the handler's unit:
 * the value for the period, the previous period's value and the series by
 * bucket and, where asked, one dimension (`metricInput`, `metricOutput`).
 *
 * The period is two local calendar dates, both inclusive, read in the asker's
 * time zone: it runs from local midnight on `start` to local midnight after
 * `end`. The previous period is as many days, ending where this one starts.
 * Each record is bucketed by `date_trunc(grain, time AT TIME ZONE zone)`, so
 * a bucket starts at local midnight and is labelled with its local date,
 * never cut in UTC and relabelled. The time column is a `timestamptz`.
 *
 * The caller's visibility is a condition of every aggregate's own `WHERE`,
 * beside the period and the handler's conditions, never a filter over a
 * total (`CAP-19`, `AUTHZ-06`): a record is counted only where a relationship
 * row links the effective principal to the record's governing resource, or
 * the record's owner column holds the principal, or the caller holds the
 * bypass (`AUTHZ-13`). So two callers may see different totals, and no result
 * here is held for another. Row-level security is the second check behind it
 * (`DATA-21`).
 *
 * Every bucket of the period is a row, a bucket with no record holding the
 * aggregate of no rows (`count` 0, `sum` null); with a dimension, every value
 * of it the period holds has a row in every bucket. A series that would pass
 * the cap is refused as `invalid_input`, never cut. The time column, the
 * dimension columns and the columns the conditions read want an index
 * (`DATA-10`). Every table and column name is checked as an identifier
 * before it is interpolated, and every value is bound (`SEC-06`).
 */

import { InvalidInput, isTimeZone, METRIC_GRAINS } from "@yourfriendaaron/capability";
import type { MetricGrain, MetricNumbers, MetricPeriod, MetricSeriesRow, VisibilityPredicate } from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { checkRelationship } from "./search-query.js";
import type { Queryable, SearchRelationship, SearchSubjectType } from "./types.js";
import { pgOneTransaction } from "./unit-of-work.js";

/** The aggregates a metric may take: one closed set, each over the metric's own rows. */
export type MetricAggregate =
  | { readonly fn: "count" }
  | { readonly fn: "count_distinct" | "sum" | "avg" | "min" | "max"; readonly column: string };

/** Who sees which rows: `ctx.visible(resource)`, and where the relations it names live. */
export interface MetricVisibility {
  /** `ctx.visible(resource)`; `undefined` admits no row. */
  readonly predicate: VisibilityPredicate | undefined;
  /** The governing resource, as the capability's `visibility.resource` names it. */
  readonly resource: string;
  /** The column on the metric's rows holding the governing resource's id. Not read under the owner form. */
  readonly resource_column?: string;
  /** Where each relation's rows live, by relation name; a relation the predicate admits and this omits admits nothing. */
  readonly relationships?: Readonly<Record<string, SearchRelationship>>;
}

/** One metric's SQL, written once beside its capability. */
export interface MetricQuery {
  /** Schema-qualified. */
  readonly table: string;
  /** The `timestamptz` column a record is bucketed and bounded by. */
  readonly time_column: string;
  readonly aggregate: MetricAggregate;
  /** The column of each dimension the input offers, by dimension name. */
  readonly dimensions?: Readonly<Record<string, string>>;
  /** The handler's conditions over the row alias `m`, each value bound through `bind`. */
  readonly where?: (bind: (value: unknown) => string) => readonly string[];
  /** Absent only where the rows bear no visibility. */
  readonly visibility?: MetricVisibility;
  /** The output's series cap. */
  readonly cap: number;
  /**
   * The statement's own timeout, in milliseconds; default
   * `METRIC_QUERY_STATEMENT_TIMEOUT_MS`. Keep it at or under the evaluation
   * job's timeout, so a query the job gave up on is cancelled by the database
   * rather than left holding its connection. A tighter timeout already on the
   * unit stands. The bound holds only on a unit handle — `ctx.db` inside the
   * pipeline's unit, a transaction: on an autocommit handle the setting
   * reverts before the metric statement runs, and the caller runs under the
   * session's own `statement_timeout`.
   */
  readonly statement_timeout_ms?: number;
}

/** The default statement timeout of a metric query: the evaluation job's evaluation timeout. */
export const METRIC_QUERY_STATEMENT_TIMEOUT_MS = 10_000;

/** The `interval` one bucket of each grain spans. */
const STEP: Readonly<Record<MetricGrain, string>> = { day: "1 day", week: "7 days", month: "1 month", quarter: "3 months" };

/** Whether a `sub` can be a value of each subject type. PostgreSQL raises on one that cannot, so it is never sent. */
const SUBJECT_FITS: Readonly<Record<SearchSubjectType, (sub: string) => boolean>> = {
  text: () => true,
  uuid: (sub) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sub),
  bigint: (sub) => /^-?[0-9]{1,18}$/.test(sub),
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function sqlOf(handle: unknown): Queryable {
  if (typeof handle !== "object" || handle === null || !("query" in handle) || typeof handle.query !== "function") {
    throw new Error("runtime-pg: a metric query needs a PostgreSQL handle, such as the unit's ctx.db.");
  }
  return handle as Queryable;
}

function aggregateOf(aggregate: MetricAggregate): string {
  if (aggregate.fn === "count") return "count(*)";
  const column = `m.${assertIdentifier(aggregate.column, "metric aggregate column")}`;
  switch (aggregate.fn) {
    case "count_distinct":
      return `count(DISTINCT ${column})`;
    case "sum":
    case "avg":
    case "min":
    case "max":
      return `${aggregate.fn}(${column})`;
    default:
      throw new Error(`runtime-pg: the metric aggregate "${String((aggregate as { fn: unknown }).fn)}" is not one of count, count_distinct, sum, avg, min or max.`);
  }
}

/** The condition that admits the rows `visibility` lets the caller see: `undefined` for every row, `FALSE` for none. */
function visibleRows(visibility: MetricVisibility | undefined, bind: (value: unknown) => string): string | undefined {
  if (visibility === undefined) return undefined;
  const predicate = visibility.predicate;
  if (predicate === undefined) return "FALSE";
  if (predicate.resource !== visibility.resource) {
    throw new Error(
      `runtime-pg: the metric's visibility predicate is over "${predicate.resource}", not its governing resource "${visibility.resource}".`,
    );
  }
  if (predicate.bypass) return undefined;
  if (predicate.owner !== undefined) {
    return `m.${assertIdentifier(predicate.owner, "metric owner column")} = ${bind(predicate.subject)}`;
  }
  const column = assertIdentifier(visibility.resource_column ?? "", "metric governing resource column");
  const related = predicate.relations.flatMap((relation) => {
    const source = visibility.relationships?.[relation];
    if (source === undefined || !Object.hasOwn(visibility.relationships ?? {}, relation)) return [];
    const checked = checkRelationship(source);
    if (!SUBJECT_FITS[checked.subjectType](predicate.subject)) return [];
    const conditions = [
      `r.${checked.subject} = ${bind(predicate.subject)}::${checked.subjectType}`,
      ...checked.where.map(([name, admitted]) => `r.${name} = ANY(${bind(admitted)}::text[])`),
      ...(checked.revoked === undefined ? [] : [`r.${checked.revoked} IS NULL`]),
    ];
    return [`SELECT r.${checked.resource} FROM ${checked.table} r WHERE ${conditions.join(" AND ")}`];
  });
  return related.length === 0 ? "FALSE" : `m.${column} IN (${related.join(" UNION ")})`;
}

/**
 * The value, previous value and series of one metric for one parsed input
 * (`MetricPeriod`), on `handle`, the handler's `ctx.db`, with `as_of`, the
 * statement's `statement_timestamp()` in UTC. The handler wraps
 * the numbers in its declared literals with `metricResult`. The statement
 * timeout below binds only on a unit handle, a transaction: on an autocommit
 * handle the caller runs under the session's own `statement_timeout`.
 */
export async function queryMetric(handle: unknown, input: MetricPeriod, query: MetricQuery): Promise<MetricNumbers> {
  const db = sqlOf(handle);
  if (typeof input.start !== "string" || !DATE.test(input.start) || typeof input.end !== "string" || !DATE.test(input.end)) {
    throw new Error("runtime-pg: a metric period's start and end are YYYY-MM-DD dates.");
  }
  if (!(METRIC_GRAINS as readonly unknown[]).includes(input.grain)) {
    throw new Error(`runtime-pg: the metric grain "${String(input.grain)}" is not one of ${METRIC_GRAINS.join(", ")}.`);
  }
  if (!isTimeZone(input.time_zone)) {
    throw new Error(`runtime-pg: "${String(input.time_zone)}" is not an IANA time zone name.`);
  }
  if (!Number.isInteger(query.cap) || query.cap < 1) {
    throw new Error(`runtime-pg: the metric's series cap "${String(query.cap)}" is not a whole number from 1.`);
  }
  const timeout = query.statement_timeout_ms ?? METRIC_QUERY_STATEMENT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1) {
    throw new Error(`runtime-pg: the metric's statement timeout "${String(timeout)}" is not a whole number of milliseconds from 1.`);
  }
  const table = assertTableName(query.table, "metric table");
  const time = `m.${assertIdentifier(query.time_column, "metric time column")}`;
  const aggregate = aggregateOf(query.aggregate);
  let dimension: string | undefined;
  if (input.dimension !== undefined) {
    const columns = query.dimensions ?? {};
    const column = Object.hasOwn(columns, input.dimension) ? columns[input.dimension] : undefined;
    if (column === undefined) {
      throw new Error(`runtime-pg: the metric declares no column for the dimension "${input.dimension}".`);
    }
    dimension = `m.${assertIdentifier(column, "metric dimension column")}`;
  }

  const values: unknown[] = [];
  const bind = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };
  const start = `${bind(input.start)}::date`;
  const end = `${bind(input.end)}::date`;
  const zone = `${bind(input.time_zone)}::text`;
  const grain = `${bind(input.grain)}::text`;
  const step = `${bind(STEP[input.grain])}::interval`;
  const from = `(${start}::timestamp AT TIME ZONE ${zone})`;
  const until = `((${end} + 1)::timestamp AT TIME ZONE ${zone})`;
  const previousFrom = `((${start} - (${end} - ${start} + 1))::timestamp AT TIME ZONE ${zone})`;

  // The caller's visibility and the handler's conditions are in every aggregate's own WHERE.
  const visible = visibleRows(query.visibility, bind);
  const conditions = [...(visible === undefined ? [] : [visible]), ...(query.where?.(bind) ?? [])];
  for (const condition of conditions) {
    if (typeof condition !== "string" || condition.trim() === "") {
      throw new Error("runtime-pg: a metric condition is a non-empty SQL expression.");
    }
  }
  const held = (lower: string, upper: string): string =>
    [...conditions.map((condition) => `(${condition})`), `${time} >= ${lower}`, `${time} < ${upper}`].join(" AND ");

  const buckets = `generate_series(date_trunc(${grain}, ${start}::timestamp), ${end}::timestamp, ${step}) AS b(bucket)`;
  const nothing = `(SELECT ${aggregate} FROM ${table} m WHERE FALSE)`;
  const grouped = `SELECT date_trunc(${grain}, ${time} AT TIME ZONE ${zone}) AS bucket${dimension === undefined ? "" : `, ${dimension}::text AS dimension`}, ${aggregate} AS value
      FROM ${table} m WHERE ${held(from, until)} GROUP BY 1${dimension === undefined ? "" : ", 2"}`;
  const limit = bind(query.cap + 1);
  const series =
    dimension === undefined
      ? `SELECT to_char(b.bucket, 'YYYY-MM-DD') AS bucket, CASE WHEN g.bucket IS NULL THEN ${nothing} ELSE g.value END AS value
           FROM ${buckets} LEFT JOIN g ON g.bucket = b.bucket
          ORDER BY b.bucket LIMIT ${limit}`
      : `SELECT to_char(b.bucket, 'YYYY-MM-DD') AS bucket, d.dimension, CASE WHEN g.bucket IS NULL THEN ${nothing} ELSE g.value END AS value
           FROM ${buckets} CROSS JOIN (SELECT DISTINCT dimension FROM g) d
           LEFT JOIN g ON g.bucket = b.bucket AND g.dimension IS NOT DISTINCT FROM d.dimension
          ORDER BY b.bucket, d.dimension NULLS LAST LIMIT ${limit}`;
  // One statement, so the value, the previous value and the series are read in one snapshot,
  // and `as_of` is that statement's start on the database's clock, not the app server's.
  const statement = `WITH g AS (${grouped})
    SELECT json_build_object(
      'as_of', to_char(statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'value', (SELECT ${aggregate} FROM ${table} m WHERE ${held(from, until)}),
      'previous', (SELECT ${aggregate} FROM ${table} m WHERE ${held(previousFrom, from)}),
      'series', (SELECT COALESCE(json_agg(s), '[]'::json) FROM (${series}) s)
    ) AS metric`;
  // The statement's own bound, unless the unit's own is tighter (`ARCH-22e`): a transaction-local
  // setting, so it and the statement share one transaction even on a read unit that releases
  // its connection between statements (`DATA-14`). The handle must be the issued handle or one
  // wrapped with `forwardGroup`, or the setting runs apart from the statement.
  const found = await pgOneTransaction(db, async (session) => {
    await session.query(
      `SELECT set_config('statement_timeout',
         CASE WHEN current_setting('statement_timeout') = '0'
                OR current_setting('statement_timeout')::interval > make_interval(secs => $1::float8 / 1000)
              THEN $1::text ELSE current_setting('statement_timeout') END, true)`,
      [timeout],
    );
    return session.query(statement, values);
  });
  const raw = found.rows[0]?.["metric"];
  const metric = (typeof raw === "string" ? JSON.parse(raw) : raw) as {
    as_of: string;
    value: unknown;
    previous: unknown;
    series: { bucket: string; dimension?: string | null; value: unknown }[];
  };
  if (typeof metric.as_of !== "string") throw new Error("runtime-pg: the metric statement returned no as_of.");
  if (metric.series.length > query.cap) {
    throw new InvalidInput([
      {
        path: dimension === undefined ? "end" : "dimension",
        code: "too_big",
        message: `The series holds more than the metric's cap of ${String(query.cap)} rows: shorten the period, take a longer grain or drop the dimension.`,
      },
    ]);
  }
  return {
    as_of: metric.as_of,
    value: numberOf(metric.value),
    previous: numberOf(metric.previous),
    series: metric.series.map((row): MetricSeriesRow => ({
      bucket: row.bucket,
      ...(dimension === undefined ? {} : { dimension: row.dimension ?? null }),
      value: numberOf(row.value),
    })),
  };
}

/** A `numeric` comes back from JSON as a number, from a driver as text. */
function numberOf(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) throw new Error(`runtime-pg: the metric aggregate returned "${String(value)}", not a number.`);
  return number;
}
