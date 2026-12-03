/** Server-free checks of the metric subscriptions table: the rendered migration, its owner policy, and the refusals before any statement. */
import { describe, expect, it } from "vitest";
import { checkMigrations } from "../../conformance/src/migrations.js";
import {
  createPgMetricSubscriptions,
  metricSubscriptionsTables,
  readDueMetricSubscriptions,
  renderMetricSubscriptionsMigration,
} from "../src/index.js";
import type { Queryable } from "../src/index.js";

const unreachable: Queryable = { query: () => Promise.reject(new Error("no database should be reached")) };

describe("renderMetricSubscriptionsMigration", () => {
  it("names the schema it is given everywhere and leaves no parameter", () => {
    const sql = renderMetricSubscriptionsMigration({ schema: "metrics" });
    expect(sql).toContain("CREATE TABLE metrics.subscriptions");
    expect(sql).not.toContain("metric.subscriptions");
    expect(metricSubscriptionsTables("metrics")).toEqual({ subscriptions: "metrics.subscriptions" });
  });

  it("puts the table under the stock owner policy on subscriber_sub (DATA-21)", () => {
    const sql = renderMetricSubscriptionsMigration();
    expect(sql).toContain("ALTER TABLE metric.subscriptions ENABLE ROW LEVEL SECURITY");
    expect(sql).toMatch(/CREATE POLICY subscriptions_owner ON metric\.subscriptions\s+USING \(.*subscriber_sub = current_setting\('app\.effective_sub', true\)\)/);
    expect(renderMetricSubscriptionsMigration({ subjectSetting: "crm.sub" })).toContain("current_setting('crm.sub', true)");
  });

  it("passes checkMigrations: no float column, every index stated, the failure state on the row", () => {
    const sql = renderMetricSubscriptionsMigration();
    expect(checkMigrations([{ file: "0003_metric_subscriptions.sql", sql }]).findings).toEqual([]);
    for (const column of ["attempt_count", "last_error", "failed_at"]) expect(sql).toContain(`  ${column} `);
  });

  it("refuses a schema it would interpolate blindly", () => {
    expect(() => metricSubscriptionsTables("Bad")).toThrow(/lowercase identifier/);
  });
});

describe("refusals before any statement", () => {
  it("a subscription names its subscriber", async () => {
    const store = createPgMetricSubscriptions({ handleOf: () => unreachable });
    await expect(
      store.create({ handle: {} }, {
        subscriber_sub: "",
        principal_sub: "usr_a",
        correlation_id: "cor_1",
        scopes: ["crm:metric_subscription.manage"],
        metric: "count_open_tickets",
        input: { grain: "day" },
        time_zone: "UTC",
        trigger: { kind: "schedule", every: "day", hour: 9 },
        next_fire_at: "2026-10-28T09:00:00.000Z",
      }, 20),
    ).rejects.toThrow(/subscriber_sub/);
  });

  it("the due read takes a positive limit", async () => {
    await expect(readDueMetricSubscriptions({ handleOf: () => unreachable }, { handle: {} }, { at: new Date(), limit: 0 })).rejects.toThrow(
      /positive whole number/,
    );
  });
});
