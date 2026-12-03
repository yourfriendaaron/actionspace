/**
 * A metric's numbers on a real server: a period in Asia/Dubai bucketed at
 * local midnight, never in UTC, and the caller's visibility applied inside
 * every aggregate against live relationship rows, so two callers get the
 * totals of their own rows.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InvalidInput } from "@yourfriendaaron/capability";
import type { MetricPeriod, VisibilityPredicate } from "@yourfriendaaron/capability";
import { queryMetric } from "../../src/index.js";
import type { MetricQuery, SearchRelationship } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { createPooledDb } from "./support.js";

const DDL = [
  "CREATE SCHEMA billing",
  `CREATE TABLE billing.invoices (
     id text PRIMARY KEY,
     region text,
     owner_sub text NOT NULL,
     amount_minor bigint NOT NULL,
     due_at timestamptz NOT NULL
   )`,
  "CREATE INDEX idx_invoices_due_at ON billing.invoices (due_at)",
  "CREATE INDEX idx_invoices_region ON billing.invoices (region)",
  `CREATE TABLE billing.region_members (
     region text NOT NULL,
     user_sub text NOT NULL,
     revoked_at timestamptz,
     PRIMARY KEY (region, user_sub)
   )`,
  "CREATE INDEX idx_region_members_user_sub ON billing.region_members (user_sub)",
];

const MEMBERS: SearchRelationship = {
  table: "billing.region_members",
  resource_column: "region",
  subject_column: "user_sub",
  revoked_column: "revoked_at",
};

/**
 * Asia/Dubai is UTC+4 all year: local midnight on 1 October is 20:00 UTC on
 * 30 September. Each row's local date is in its comment.
 */
const INVOICES: readonly [id: string, region: string | null, owner: string, amount: number, due: string][] = [
  ["inv-prev", "emea", "u-a", 100, "2026-09-30T19:59:59Z"], // 30 Sep 23:59:59, the previous period
  ["inv-1", "emea", "u-a", 200, "2026-09-30T20:00:00Z"], // 1 Oct 00:00, 30 Sep in UTC
  ["inv-2", "apac", "u-b", 300, "2026-10-01T19:59:59Z"], // 1 Oct 23:59:59
  ["inv-3", "emea", "u-b", 400, "2026-10-01T20:00:00Z"], // 2 Oct 00:00, 1 Oct in UTC
  ["inv-4", "apac", "u-a", 500, "2026-10-03T19:59:59Z"], // 3 Oct 23:59:59
  ["inv-5", null, "u-a", 600, "2026-10-03T12:00:00Z"], // 3 Oct, no region
  ["inv-next", "emea", "u-a", 700, "2026-10-03T20:00:00Z"], // 4 Oct 00:00, past the period
];

const DUBAI: MetricPeriod = { start: "2026-10-01", end: "2026-10-03", grain: "day", time_zone: "Asia/Dubai" };

const member = (subject: string, bypass = false): VisibilityPredicate => ({
  resource: "region",
  relations: ["member"],
  subject,
  bypass,
});

const count = (predicate: VisibilityPredicate | undefined, over: Partial<MetricQuery> = {}): MetricQuery => ({
  table: "billing.invoices",
  time_column: "due_at",
  aggregate: { fn: "count" },
  dimensions: { region: "region" },
  visibility: { predicate, resource: "region", resource_column: "region", relationships: { member: MEMBERS } },
  cap: 400,
  ...over,
});

let db: IsolatedDatabase;

beforeAll(async () => {
  db = await createPooledDb(1, DDL);
  for (const [id, region, owner, amount, due] of INVOICES) {
    await db.raw("INSERT INTO billing.invoices (id, region, owner_sub, amount_minor, due_at) VALUES ($1, $2, $3, $4, $5)", [
      id,
      region,
      owner,
      amount,
      due,
    ]);
  }
  await db.raw(
    `INSERT INTO billing.region_members (region, user_sub, revoked_at) VALUES
       ('emea', 'u-a', NULL), ('emea', 'u-b', NULL), ('apac', 'u-b', NULL), ('apac', 'u-a', now())`,
  );
});

afterAll(async () => {
  await db?.close();
});

describe("queryMetric", () => {
  it("buckets an Asia/Dubai period at local midnight", async () => {
    const all = await queryMetric(db.client, DUBAI, count(member("ops", true)));
    expect(all).toEqual({
      as_of: expect.any(String),
      value: 5,
      previous: 1,
      series: [
        { bucket: "2026-10-01", value: 2 },
        { bucket: "2026-10-02", value: 1 },
        { bucket: "2026-10-03", value: 2 },
      ],
    });
    // The same rows in UTC would put inv-1 on 30 September and inv-3 on 1 October.
    const utc = await queryMetric(db.client, { ...DUBAI, time_zone: "UTC" }, count(member("ops", true)));
    expect(utc.series).toEqual([
      { bucket: "2026-10-01", value: 2 },
      { bucket: "2026-10-02", value: 0 },
      { bucket: "2026-10-03", value: 3 },
    ]);
  });

  it("counts only the rows each caller may see, in the value, the previous value and every bucket", async () => {
    // u-a: emea only (their apac membership is revoked): inv-1 and inv-3, and inv-prev before the period.
    expect(await queryMetric(db.client, DUBAI, count(member("u-a")))).toEqual({
      as_of: expect.any(String),
      value: 2,
      previous: 1,
      series: [
        { bucket: "2026-10-01", value: 1 },
        { bucket: "2026-10-02", value: 1 },
        { bucket: "2026-10-03", value: 0 },
      ],
    });
    // u-b: emea and apac: inv-1, inv-2, inv-3, inv-4.
    expect(await queryMetric(db.client, DUBAI, count(member("u-b")))).toEqual({
      as_of: expect.any(String),
      value: 4,
      previous: 1,
      series: [
        { bucket: "2026-10-01", value: 2 },
        { bucket: "2026-10-02", value: 1 },
        { bucket: "2026-10-03", value: 1 },
      ],
    });
    // Nobody's relations, and no predicate at all, see nothing.
    for (const predicate of [member("u-c"), undefined]) {
      const none = await queryMetric(db.client, DUBAI, count(predicate));
      expect(none.value).toBe(0);
      expect(none.series.map((row) => row.value)).toEqual([0, 0, 0]);
    }
  });

  it("reads the owner form's column", async () => {
    const owned = await queryMetric(db.client, DUBAI, count({ resource: "region", relations: [], owner: "owner_sub", subject: "u-b", bypass: false }));
    expect(owned.value).toBe(2);
  });

  it("cuts the series by a dimension, every value in every bucket, under the caller's visibility", async () => {
    const byRegion = await queryMetric(db.client, { ...DUBAI, dimension: "region" }, count(member("u-b")));
    expect(byRegion.series).toEqual([
      { bucket: "2026-10-01", dimension: "apac", value: 1 },
      { bucket: "2026-10-01", dimension: "emea", value: 1 },
      { bucket: "2026-10-02", dimension: "apac", value: 0 },
      { bucket: "2026-10-02", dimension: "emea", value: 1 },
      { bucket: "2026-10-03", dimension: "apac", value: 1 },
      { bucket: "2026-10-03", dimension: "emea", value: 0 },
    ]);
    const everyone = await queryMetric(db.client, { ...DUBAI, dimension: "region" }, count(member("ops", true)));
    expect(everyone.series.filter((row) => row.bucket === "2026-10-03")).toEqual([
      { bucket: "2026-10-03", dimension: "apac", value: 1 },
      { bucket: "2026-10-03", dimension: "emea", value: 0 },
      { bucket: "2026-10-03", dimension: null, value: 1 },
    ]);
  });

  it("refuses a series past the cap as invalid input, never cutting it", async () => {
    const refused = queryMetric(db.client, { ...DUBAI, dimension: "region" }, count(member("u-b"), { cap: 5 }));
    await expect(refused).rejects.toBeInstanceOf(InvalidInput);
  });

  it("holds the aggregate of no rows in an empty bucket, and buckets a month at local midnight", async () => {
    const sum = await queryMetric(db.client, DUBAI, count(member("u-a"), { aggregate: { fn: "sum", column: "amount_minor" } }));
    expect(sum).toEqual({
      as_of: expect.any(String),
      value: 600,
      previous: 100,
      series: [
        { bucket: "2026-10-01", value: 200 },
        { bucket: "2026-10-02", value: 400 },
        { bucket: "2026-10-03", value: null },
      ],
    });
    const monthly = await queryMetric(
      db.client,
      { start: "2026-09-01", end: "2026-10-31", grain: "month", time_zone: "Asia/Dubai" },
      count(member("ops", true)),
    );
    expect(monthly.series).toEqual([
      { bucket: "2026-09-01", value: 1 },
      { bucket: "2026-10-01", value: 6 },
    ]);
  });

  it("applies the handler's conditions, each value bound", async () => {
    const large = await queryMetric(
      db.client,
      DUBAI,
      count(member("ops", true), { where: (bind) => [`m.amount_minor >= ${bind(400)}`] }),
    );
    // inv-3, inv-4 and inv-5.
    expect(large.value).toBe(3);
  });

  it("says as_of from the database's clock: within a second of statement_timestamp() read just after", async () => {
    const numbers = await queryMetric(db.client, DUBAI, count(member("ops", true)));
    const after = await db.raw("SELECT statement_timestamp() AS now");
    const now = new Date((after.rows[0] as { now: Date | string }).now);
    expect(numbers.as_of).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const gap = now.getTime() - Date.parse(numbers.as_of);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(1_000);
  });

  it("is cancelled by the database at its statement timeout, so an abandoned query holds no connection (ARCH-22e)", async () => {
    const slow = (over: Partial<MetricQuery>) => count(member("ops", true), { where: () => ["pg_sleep(0.5) IS NOT NULL"], ...over });
    const connection = await db.connect();
    try {
      await connection.query("BEGIN");
      // real time: the database's statement timeout is real, and the case bounds the cancel well below the slow query.
      const started = Date.now();
      await expect(queryMetric(connection, DUBAI, slow({ statement_timeout_ms: 200 }))).rejects.toMatchObject({ code: "57014" });
      expect(Date.now() - started).toBeLessThan(2_000);
      await connection.query("ROLLBACK");
      // A tighter timeout the unit already holds stands.
      await connection.query("BEGIN");
      await connection.query("SET LOCAL statement_timeout = '150ms'");
      const tighter = Date.now();
      await expect(queryMetric(connection, DUBAI, slow({ statement_timeout_ms: 5_000 }))).rejects.toMatchObject({ code: "57014" });
      expect(Date.now() - tighter).toBeLessThan(2_000);
    } finally {
      await connection.query("ROLLBACK");
      await connection.release();
    }
  });
});
