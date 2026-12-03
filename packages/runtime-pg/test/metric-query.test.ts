/**
 * A metric query's pure side: what it refuses before it sends a statement,
 * that the caller's visibility is in every aggregate's own WHERE, and that
 * every value it is given is bound.
 */
import { describe, expect, it } from "vitest";
import { METRIC_EVALUATION } from "@yourfriendaaron/capability";
import type { MetricPeriod } from "@yourfriendaaron/capability";
import { METRIC_QUERY_STATEMENT_TIMEOUT_MS, queryMetric } from "../src/index.js";
import type { MetricQuery } from "../src/index.js";

const sent: { text: string; values: readonly unknown[] }[] = [];
const handle = {
  query: async (text: string, values?: readonly unknown[]) => {
    sent.push({ text, values: values ?? [] });
    return { rows: [{ metric: JSON.stringify({ as_of: "2026-10-31T08:00:00.000Z", value: "3", previous: null, series: [{ bucket: "2026-10-01", value: 3 }] }) }] };
  },
};

/** The metric statements sent, without the timeout each is bounded by. */
const statements = () => sent.filter((statement) => statement.text.startsWith("WITH g AS"));
const timeouts = () => sent.filter((statement) => statement.text.includes("set_config('statement_timeout'"));

const PERIOD: MetricPeriod ={ start: "2026-10-01", end: "2026-10-31", grain: "week", time_zone: "Asia/Dubai" };
const QUERY: MetricQuery = {
  table: "billing.invoices",
  time_column: "due_at",
  aggregate: { fn: "count" },
  dimensions: { region: "region" },
  visibility: {
    predicate: { resource: "region", relations: ["member"], subject: "u-a", bypass: false },
    resource: "region",
    resource_column: "region",
    relationships: { member: { table: "billing.region_members", resource_column: "region", subject_column: "user_sub" } },
  },
  cap: 400,
};

describe("queryMetric", () => {
  it("puts the caller's visibility in the WHERE of the value, the previous value and the series", async () => {
    sent.length = 0;
    const numbers = await queryMetric(handle, PERIOD, QUERY);
    expect(numbers).toEqual({ as_of: "2026-10-31T08:00:00.000Z", value: 3, previous: null, series: [{ bucket: "2026-10-01", value: 3 }] });
    // `as_of` is the database's clock, read in the same statement as the numbers.
    expect(statements()[0]!.text).toContain("statement_timestamp()");
    const [statement] = statements();
    const predicate = "m.region IN (SELECT r.region FROM billing.region_members r WHERE r.user_sub = ";
    expect(statement!.text.split(predicate).length - 1).toBe(3);
    expect(statement!.text).toContain("date_trunc(");
    expect(statement!.text).toContain("AT TIME ZONE");
    expect(statement!.values).toEqual(expect.arrayContaining(["2026-10-01", "2026-10-31", "Asia/Dubai", "week", "7 days", "u-a", 401]));
    for (const value of ["u-a", "Asia/Dubai", "2026-10-01"]) expect(statement!.text).not.toContain(`'${value}'`);
  });

  it("sends no relationship read for the bypass holder, and admits no row with no predicate", async () => {
    sent.length = 0;
    const visibility = QUERY.visibility!;
    await queryMetric(handle, PERIOD, { ...QUERY, visibility: { ...visibility, predicate: { ...visibility.predicate!, bypass: true } } });
    await queryMetric(handle, PERIOD, { ...QUERY, visibility: { ...visibility, predicate: undefined } });
    await queryMetric(handle, PERIOD, {
      ...QUERY,
      visibility: { ...visibility, predicate: { ...visibility.predicate!, relations: ["auditor"] } },
    });
    expect(statements()[0]!.text).not.toContain("billing.region_members");
    expect(statements()[1]!.text).toContain("(FALSE)");
    expect(statements()[2]!.text).toContain("(FALSE)");
  });

  it("bounds its statement by its own timeout, at most the evaluation job's, before it sends it (ARCH-22e)", async () => {
    sent.length = 0;
    await queryMetric(handle, PERIOD, QUERY);
    await queryMetric(handle, PERIOD, { ...QUERY, statement_timeout_ms: 2_500 });
    expect(timeouts().map((statement) => statement.values)).toEqual([[METRIC_QUERY_STATEMENT_TIMEOUT_MS], [2_500]]);
    expect(sent[0]).toBe(timeouts()[0]);
    expect(METRIC_QUERY_STATEMENT_TIMEOUT_MS).toBeLessThanOrEqual(METRIC_EVALUATION.evaluation_timeout_seconds * 1000);
    for (const statement_timeout_ms of [0, -1, 1.5]) {
      await expect(queryMetric(handle, PERIOD, { ...QUERY, statement_timeout_ms })).rejects.toThrow(/statement timeout/);
    }
  });

  it("refuses what it cannot run before it sends a statement", async () => {
    sent.length = 0;
    const refused: [MetricPeriod, MetricQuery, RegExp][] = [
      [{ ...PERIOD, start: "1 Oct" }, QUERY, /YYYY-MM-DD/],
      [{ ...PERIOD, grain: "year" as never }, QUERY, /grain "year"/],
      [{ ...PERIOD, time_zone: "+04:00" }, QUERY, /IANA time zone/],
      [{ ...PERIOD, dimension: "customer" }, QUERY, /no column for the dimension "customer"/],
      [{ ...PERIOD, dimension: "toString" }, QUERY, /no column for the dimension "toString"/],
      [PERIOD, { ...QUERY, cap: 0 }, /series cap/],
      [PERIOD, { ...QUERY, table: "invoices; DROP TABLE x" }, /metric table/],
      [PERIOD, { ...QUERY, time_column: "due_at desc" }, /metric time column/],
      [PERIOD, { ...QUERY, aggregate: { fn: "sum", column: "1); --" } }, /metric aggregate column/],
      [PERIOD, { ...QUERY, aggregate: { fn: "median" as never, column: "amount" } }, /not one of count/],
      [PERIOD, { ...QUERY, where: () => [""] }, /non-empty SQL expression/],
      [
        PERIOD,
        { ...QUERY, visibility: { ...QUERY.visibility!, predicate: { ...QUERY.visibility!.predicate!, resource: "book" } } },
        /over "book", not its governing resource "region"/,
      ],
    ];
    for (const [input, query, message] of refused) {
      await expect(queryMetric(handle, input, query)).rejects.toThrow(message);
    }
    await expect(queryMetric({}, PERIOD, QUERY)).rejects.toThrow(/PostgreSQL handle/);
    expect(sent).toEqual([]);
  });
});
