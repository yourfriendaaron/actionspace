/**
 * A metric subscription end to end on a real server: the five capabilities
 * through the pipeline with runtime-pg's ports, the rendered notifications
 * and metric subscriptions migrations applied by the runner, and every unit
 * under the metric domain's runtime role with the subscriptions table under
 * its owner policy (`DATA-21`) where the live role can create roles.
 * `record_metric_evaluation` runs keyed on its subscription and fire time
 * (`CAP-23`) and stages through runtime-pg's staging call (`NTF-03`), so
 * every notice asserted here is a row in the notifications table. Lives here
 * because the schemas need this package's `zod`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  METRIC_NOTIFICATION_KINDS,
  Registry,
  createInvoker,
  defineMetricSubscriptions,
  metricEvaluationFailureKey,
  metricEvaluationKey,
  metricInput,
  metricOutput,
  metricResult,
  renderNotification,
} from "../../src/index.js";
import type {
  CapabilityRuntimePorts,
  InvocationMeta,
  MetricSubscriptionCapabilities,
  NotificationKind,
  RegisteredCapability,
} from "../../src/index.js";
import { buildAuthzContext, createMemoryFreezeStore } from "../../src/testing.js";
import {
  applyMigrations,
  assertIdentifier,
  controlTableGrants,
  createLogger,
  createPgAuditOutbox,
  createPgBudgetLedger,
  createPgDomainHandles,
  createPgIdempotencyStore,
  createPgMetricSubscriptions,
  createPgNotificationStaging,
  createPgRateLimiter,
  createPgVisibilitySession,
  eraseMetricSubscriptionSubject,
  pgHandleOf,
  readDueMetricSubscriptions,
  renderMetricSubscriptionsMigration,
  renderNotificationsMigration,
  RUNTIME_PG_MIGRATIONS,
  RUNTIME_PG_TABLES,
} from "../../../runtime-pg/src/index.js";
import type { Queryable } from "../../../runtime-pg/src/index.js";
import { createIsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import type { IsolatedDatabase } from "../../../runtime-pg/src/test-support/index.js";
import { liveDbConfig } from "../../../runtime-pg/test/live/env.js";
import { canManageRoles } from "../../../runtime-pg/test/live/support.js";

const SCOPE = "crm:metric_subscription.manage";
const TICKETS = "crm:ticket.read";
const SALARIES = "crm:salary.read";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  invocation: `msub_invocation_${suffix}`,
  domain: `msub_metric_${suffix}`,
  drain: `msub_drain_${suffix}`,
  prune: `msub_prune_${suffix}`,
};
let rolesMade = false;
let db: IsolatedDatabase;
let dir: string | undefined;

/** The clock every capability and the store read; a test moves it. */
let clock = new Date("2026-10-28T08:00:00.000Z");
const now = () => new Date(clock.getTime());
const advance = (iso: string) => {
  clock = new Date(new Date(iso).getTime() + 1000);
};

/** Two metrics on the same registry: one at internal, one confidential. */
function defineMetric(registry: Registry, name: string, scope: string, data_class: "internal" | "confidential", label: string) {
  const output = metricOutput({ cap: 400, label, definition: "Tickets still open, by the day they were opened.", owner: "Support", version: 1, unit: "", better: "down", dimensions: ["region"] });
  return registry.define({
    name,
    title: label,
    summary: `${label} by region.`,
    required_scope: scope,
    side_effects: ["read"],
    data_class,
    resource_type: "crm.ticket",
    input: metricInput({ cap: 400, dimensions: ["region"] }),
    output,
    handler: async (_input, ctx) => metricResult(output, { value: 0, previous: null, series: [], as_of: "2026-05-01T00:00:00.000Z" }, ctx),
  }) as unknown as RegisteredCapability;
}

let caps: MetricSubscriptionCapabilities;
let bag: CapabilityRuntimePorts;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { maxConnections: 4 });
  const connection = await db.connect();
  dir = mkdtempSync(join(tmpdir(), "metric-subscriptions-"));
  writeFileSync(join(dir, "0000_notifications.sql"), renderNotificationsMigration());
  writeFileSync(join(dir, "0001_metric_subscriptions.sql"), renderMetricSubscriptionsMigration());
  try {
    await applyMigrations(connection, { app: "crm-runtime", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
    const report = await applyMigrations(connection, { app: "crm", dir, roleSplit: false });
    expect(report.applied).toEqual(["0000_notifications.sql", "0001_metric_subscriptions.sql"]);
  } finally {
    await connection.release();
  }
  if (await canManageRoles(db.raw)) {
    rolesMade = true;
    for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
    const grants = [
      ...controlTableGrants({ invocation: ROLES.invocation, domains: [ROLES.domain], drain: ROLES.drain, prune: ROLES.prune }),
      `GRANT USAGE ON SCHEMA metric TO ${ROLES.domain}`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE metric.subscriptions TO ${ROLES.domain}`,
      // A staging domain inserts its notices and reads none (`DATA-05a`).
      `GRANT USAGE ON SCHEMA notifications TO ${ROLES.domain}`,
      `GRANT INSERT ON TABLE notifications.notifications TO ${ROLES.domain}`,
    ];
    for (const grant of grants) await db.raw(grant);
  }

  const client = async (): Promise<Queryable> => db.client;
  const registry = new Registry();
  const tickets = defineMetric(registry, "count_open_tickets", TICKETS, "internal", "Open tickets");
  const salaries = defineMetric(registry, "count_salary_reviews", SALARIES, "confidential", "Salary reviews");
  caps = defineMetricSubscriptions({
    registry,
    app: "crm",
    scope: SCOPE,
    metrics: [tickets, salaries],
    store: createPgMetricSubscriptions({ handleOf: pgHandleOf, now }),
    staging: createPgNotificationStaging({ handleOf: pgHandleOf, now }),
    now,
  });
  bag = {
    app: "crm",
    build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2",
    freeze: createMemoryFreezeStore(),
    limiter: createPgRateLimiter({ client, connect: () => db.connect(), handleOf: pgHandleOf, tables: RUNTIME_PG_TABLES }),
    budget: createPgBudgetLedger({ client, handleOf: pgHandleOf, tables: RUNTIME_PG_TABLES }),
    audit: { emit: async () => undefined },
    logger: createLogger({ app: "crm", build: "abc123def456.lock.reg", write: () => undefined }),
    handles: createPgDomainHandles({
      connect: () => db.connect(),
      ...(rolesMade ? { roleFor: () => ROLES.domain } : {}),
    }),
    visibilitySession: createPgVisibilitySession({ handleOf: pgHandleOf }),
    outbox: createPgAuditOutbox({ client, handleOf: pgHandleOf, table: RUNTIME_PG_TABLES.audit_outbox }),
    idempotency: createPgIdempotencyStore({ client, handleOf: pgHandleOf, tables: RUNTIME_PG_TABLES }),
    now: () => new Date(),
    newId: () => `aud_${randomUUID()}`,
  };
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close(rolesMade ? { dropRoles: Object.values(ROLES) } : {});
});

beforeEach(async () => {
  clock = new Date("2026-10-28T08:00:00.000Z");
  await db.raw(
    "TRUNCATE metric.subscriptions, notifications.notifications, runtime.audit_outbox, runtime.idempotency_key, runtime.rate_limit_admit",
  );
});

const user = (sub: string, scopes: readonly string[] = [SCOPE, TICKETS, SALARIES]) =>
  buildAuthzContext({
    principal: { sub, type: "user" },
    acting_for: { sub, type: "user" },
    roles: ["crm.user"],
    scopes,
    claims: "fresh",
    token: { jti: `tok_${randomUUID()}`, iss: "https://os.test", aud: "https://crm.test", exp: 4102444800 },
  });

const meta = (surface: InvocationMeta["surface"], idempotency_key?: string): InvocationMeta => ({
  correlation_id: `cor_${randomUUID()}`,
  request_id: `req_${randomUUID()}`,
  surface,
  ...(idempotency_key === undefined ? {} : { idempotency_key }),
});

const invoke = () => createInvoker(bag);

const ABOVE_TEN = { kind: "threshold", direction: "above", value: 10 } as const;

async function subscribe(sub: string, metric = "count_open_tickets", trigger: object = ABOVE_TEN) {
  return invoke()(caps.subscribe, { metric, input: { grain: "quarter", dimension: "region" }, time_zone: "Asia/Dubai", trigger }, user(sub), meta("ui"));
}

/** One evaluation as the job records it: under the subscriber's token, keyed on the subscription and its fire time. */
async function record(sub: string, subscription_id: string, fire_at: string, outcome: object, key = metricEvaluationKey(subscription_id, fire_at)) {
  return invoke()(caps.recordEvaluation, { subscription_id, fire_at, outcome }, user(sub), meta("job", key));
}

/** Records a result at the subscription's next fire time, the clock just past it. */
async function evaluate(sub: string, subscription_id: string, value: number | null, previous: number | null = null) {
  const { items } = await invoke()(caps.listOwn, {}, user(sub), meta("ui"));
  const due = items.find((item) => item.id === subscription_id)!.next_fire_at!;
  advance(due);
  return record(sub, subscription_id, due, { kind: "result", value, previous });
}

async function notices(): Promise<{ kind: string; recipient_sub: string; parameters: Record<string, string>; record_id: string }[]> {
  const rows = await db.raw("SELECT kind, recipient_sub, parameters, record_id FROM notifications.notifications ORDER BY id");
  return rows.rows as never;
}

describe("a subscription belongs to its subscriber alone", () => {
  it("records the subscriber, the identity chain and the scopes checked (IDN-07)", async () => {
    const created = await subscribe("usr_alice");
    expect(created).toMatchObject({ subscriber_sub: "usr_alice", state: "armed", version: 1, metric: "count_open_tickets" });
    const row = await db.raw("SELECT principal_sub, correlation_id, scopes FROM metric.subscriptions WHERE id = $1", [created.id]);
    expect(row.rows[0]).toEqual({ principal_sub: "usr_alice", correlation_id: expect.stringMatching(/^cor_/), scopes: [TICKETS, SCOPE].sort() });
  });

  it("answers another principal 404 on every capability, and lists none of it", async () => {
    const alice = await subscribe("usr_alice");
    const bob = user("usr_bob");
    await expect(invoke()(caps.change, { subscription_id: alice.id, expected_version: 1, trigger: ABOVE_TEN }, bob, meta("ui"))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(invoke()(caps.end, { subscription_id: alice.id, expected_version: 1 }, bob, meta("ui"))).rejects.toMatchObject({ code: "not_found" });
    await expect(record("usr_bob", alice.id, alice.next_fire_at!, { kind: "result", value: 50, previous: null })).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await invoke()(caps.listOwn, {}, bob, meta("ui"))).toMatchObject({ items: [], total_items: 0 });
    expect(await notices()).toEqual([]);
    // Alice's own calls still reach it, so the 404 was the owner check and nothing else.
    expect((await invoke()(caps.listOwn, {}, user("usr_alice"), meta("ui"))).total_items).toBe(1);
  });

  it("hides another's row from the runtime role itself, under the owner policy (DATA-21)", async (context) => {
    if (!rolesMade) context.skip();
    const alice = await subscribe("usr_alice");
    const connection = await db.connect();
    try {
      await connection.query("BEGIN");
      await connection.query(`SET LOCAL ROLE ${ROLES.domain}`);
      await connection.query("SELECT set_config('app.effective_sub', 'usr_bob', true), set_config('app.visibility_bypass', 'off', true)");
      expect((await connection.query("SELECT id FROM metric.subscriptions")).rows).toEqual([]);
      await connection.query("SELECT set_config('app.effective_sub', 'usr_alice', true)");
      expect((await connection.query("SELECT id FROM metric.subscriptions")).rows).toEqual([{ id: alice.id }]);
      await connection.query("ROLLBACK");
    } finally {
      await connection.release();
    }
  });

  it("refuses a subscriber who may not read the metric", async () => {
    await expect(
      invoke()(caps.subscribe, { metric: "count_salary_reviews", input: { grain: "day" }, time_zone: "UTC", trigger: ABOVE_TEN }, user("usr_carol", [SCOPE, TICKETS]), meta("ui")),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("refuses an input the metric itself refuses", async () => {
    await expect(
      invoke()(caps.subscribe, { metric: "count_open_tickets", input: { grain: "decade" }, time_zone: "UTC", trigger: ABOVE_TEN }, user("usr_alice"), meta("ui")),
    ).rejects.toMatchObject({ code: "invalid_input", issues: [expect.objectContaining({ path: "input.grain" })] });
  });
});

describe("the per-user cap", () => {
  it("refuses the 21st subscription, and takes one again once one is ended", async () => {
    const held = [];
    for (let i = 0; i < 20; i += 1) held.push(await subscribe("usr_alice"));
    await expect(subscribe("usr_alice")).rejects.toMatchObject({ code: "crm.metric_subscription_limit", status: 422 });
    // Another user's cap is their own.
    await expect(subscribe("usr_bob")).resolves.toMatchObject({ subscriber_sub: "usr_bob" });
    const ended = await invoke()(caps.end, { subscription_id: held[0]!.id, expected_version: 1 }, user("usr_alice"), meta("ui"));
    expect(ended).toMatchObject({ state: "ended", ended_reason: "subscriber_ended", next_fire_at: null });
    await expect(subscribe("usr_alice")).resolves.toMatchObject({ state: "armed" });
    const listed = await invoke()(caps.listOwn, { state: "active", page_size: 50 }, user("usr_alice"), meta("ui"));
    expect(listed.total_items).toBe(20);
  });
});

describe("record_metric_evaluation", () => {
  it("is keyed on the subscription and its fire time: a repeat stages nothing", async () => {
    const alice = await subscribe("usr_alice");
    advance(alice.next_fire_at!);
    const first = await record("usr_alice", alice.id, alice.next_fire_at!, { kind: "result", value: 12, previous: null });
    expect(first).toMatchObject({ recorded: true, notified: "metric.threshold_crossed", state: "crossed" });
    const again = await record("usr_alice", alice.id, alice.next_fire_at!, { kind: "result", value: 12, previous: null });
    expect(again).toEqual(first);
    expect((await notices()).map((row) => row.kind)).toEqual(["metric.threshold_crossed"]);
    // The same fire time under another key is refused: an evaluation carries its own.
    await expect(record("usr_alice", alice.id, alice.next_fire_at!, { kind: "result", value: 12, previous: null }, "other-key")).rejects.toMatchObject({
      code: "crm.metric_evaluation_unkeyed",
    });
    const keys = await db.raw("SELECT key FROM runtime.idempotency_key WHERE capability = 'record_metric_evaluation'");
    expect(keys.rows.map((row) => row["key"])).toContain(metricEvaluationKey(alice.id, alice.next_fire_at!));
  });

  it("a stale fire time records and stages nothing", async () => {
    const alice = await subscribe("usr_alice");
    await evaluate("usr_alice", alice.id, 5);
    // The fire time's key holds its first result: another result under it is refused, never recorded.
    await expect(record("usr_alice", alice.id, alice.next_fire_at!, { kind: "result", value: 50, previous: null })).rejects.toMatchObject({
      code: "conflict",
    });
    const older = new Date(new Date(alice.next_fire_at!).getTime() - 60_000).toISOString();
    await expect(record("usr_alice", alice.id, older, { kind: "result", value: 50, previous: null })).rejects.toMatchObject({ code: "conflict" });
    expect(await notices()).toEqual([]);
  });

  it("a fire time not yet due claims no key, so the run due it still records", async () => {
    const alice = await subscribe("usr_alice");
    const later = new Date(new Date(alice.next_fire_at!).getTime() + 60_000).toISOString();
    await expect(record("usr_alice", alice.id, later, { kind: "result", value: 50, previous: null })).rejects.toMatchObject({ code: "conflict" });
    const keys = await db.raw("SELECT key FROM runtime.idempotency_key WHERE capability = 'record_metric_evaluation'");
    expect(keys.rows.map((row) => row["key"])).not.toContain(metricEvaluationKey(alice.id, later));
    expect(await record("usr_alice", alice.id, alice.next_fire_at!, { kind: "result", value: 50, previous: null })).toMatchObject({ recorded: true });
  });

  it("crossing, holding and recovering stage exactly crossed then recovered", async () => {
    const alice = await subscribe("usr_alice");
    const told: (string | null)[] = [];
    for (const value of [7, 11, 14, 30, 9, 8]) told.push((await evaluate("usr_alice", alice.id, value)).notified);
    expect(told).toEqual([null, "metric.threshold_crossed", null, null, "metric.recovered", null]);
    const rows = await notices();
    expect(rows.map((row) => row.kind)).toEqual(["metric.threshold_crossed", "metric.recovered"]);
    expect(rows.every((row) => row.recipient_sub === "usr_alice" && row.record_id === alice.id)).toBe(true);
    expect(rows[0]!.parameters).toEqual({ metric_label: "Open tickets", direction: "above", threshold: "10", value: "11" });
  });

  it("a threshold set already past the line stages one crossed", async () => {
    const alice = await subscribe("usr_alice");
    for (const value of [40, 41, 45]) await evaluate("usr_alice", alice.id, value);
    expect((await notices()).map((row) => row.kind)).toEqual(["metric.threshold_crossed"]);
  });

  it("a denial ends the subscription and stages one subscription_ended with no value", async () => {
    const alice = await subscribe("usr_alice");
    await evaluate("usr_alice", alice.id, 20);
    const { items } = await invoke()(caps.listOwn, {}, user("usr_alice"), meta("ui"));
    const due = items[0]!.next_fire_at!;
    advance(due);
    // The subscriber lost the metric's scope: its token still carries the subscription's.
    const denied = await record("usr_alice", alice.id, due, { kind: "denied", reason: "scope_lost" });
    expect(denied).toMatchObject({ recorded: true, state: "ended", next_fire_at: null, notified: "metric.subscription_ended" });
    const rows = await notices();
    expect(rows.map((row) => row.kind)).toEqual(["metric.threshold_crossed", "metric.subscription_ended"]);
    expect(rows[1]!.parameters).toEqual({ metric_label: "Open tickets" });
    expect((await invoke()(caps.listOwn, { state: "ended" }, user("usr_alice"), meta("ui"))).items[0]).toMatchObject({ ended_reason: "scope_lost" });
    // Ended, it is never due again.
    expect(await readDue()).toEqual([]);
  });

  it("a denial with no subscriber token is recorded by the evaluation service under the bypass, and told to the subscriber", async () => {
    const alice = await subscribe("usr_alice");
    advance(alice.next_fire_at!);
    const service = buildAuthzContext({
      principal: { sub: "svc_metric_evaluation", type: "service" },
      acting_for: { sub: "svc_metric_evaluation", type: "service" },
      roles: [],
      scopes: [SCOPE, "crm:visibility.bypass"],
      claims: "fresh",
      token: { jti: `tok_${randomUUID()}`, iss: "https://os.test", aud: "https://crm.test", exp: 4102444800 },
    });
    const outcome = { kind: "denied", reason: "consent_revoked" };
    const denied = await invoke()(
      caps.recordEvaluation,
      { subscription_id: alice.id, fire_at: alice.next_fire_at, outcome },
      service,
      meta("job", metricEvaluationKey(alice.id, alice.next_fire_at!)),
    );
    expect(denied).toMatchObject({ subscriber_sub: "usr_alice", state: "ended", notified: "metric.subscription_ended" });
    // `NTF-01`: the recipient is the subscriber the row recorded, never the caller.
    expect((await notices()).map((row) => row.recipient_sub)).toEqual(["usr_alice"]);
  });

  it("a metric above internal stages a body with no value", async () => {
    const alice = await subscribe("usr_alice", "count_salary_reviews");
    await evaluate("usr_alice", alice.id, 12, 4);
    const [row] = await notices();
    expect(row).toMatchObject({ kind: "metric.threshold_crossed", parameters: { metric_label: "Salary reviews", direction: "above" } });
    const body = renderNotification(METRIC_NOTIFICATION_KINDS.threshold_crossed as NotificationKind, {
      parameters: row!.parameters,
      record_id: row!.record_id,
      origin: "https://crm.test",
    });
    expect(`${body.subject}\n${body.text}`).not.toMatch(/\d/);
    expect(body.link).toBe(`https://crm.test/metric-subscriptions/${alice.id}`);
  });

  it("a scheduled subscription notifies with the value and the change, then is due at its next local hour", async () => {
    const alice = await subscribe("usr_alice", "count_open_tickets", { kind: "schedule", every: "day", hour: 9 });
    // 08:00 UTC is 12:00 in Dubai: the next 09:00 there is 05:00 UTC tomorrow.
    expect(alice.next_fire_at).toBe("2026-10-29T05:00:00.000Z");
    const told = await evaluate("usr_alice", alice.id, 12, 9);
    expect(told).toMatchObject({ notified: "metric.scheduled", next_fire_at: "2026-10-30T05:00:00.000Z" });
    expect((await notices())[0]!.parameters).toEqual({ metric_label: "Open tickets", value: "12", change: "up 3 from 9" });
  });

  it("records a failed run on the row and leaves its fire time due (ARCH-24)", async () => {
    const alice = await subscribe("usr_alice");
    advance(alice.next_fire_at!);
    const failed = await record(
      "usr_alice",
      alice.id,
      alice.next_fire_at!,
      { kind: "failed", code: "internal_error", attempt: 1 },
      metricEvaluationFailureKey(alice.id, alice.next_fire_at!, 1),
    );
    expect(failed).toMatchObject({ recorded: true, next_fire_at: alice.next_fire_at, notified: null });
    const row = await db.raw("SELECT attempt_count, last_error, failed_at IS NOT NULL AS failed FROM metric.subscriptions");
    expect(row.rows[0]).toEqual({ attempt_count: 1, last_error: "internal_error", failed: true });
    await record("usr_alice", alice.id, alice.next_fire_at!, { kind: "result", value: 3, previous: null });
    const cleared = await db.raw("SELECT attempt_count, last_error, failed_at FROM metric.subscriptions");
    expect(cleared.rows[0]).toEqual({ attempt_count: 0, last_error: null, failed_at: null });
  });
});

const evaluationService = () =>
  buildAuthzContext({
    principal: { sub: "svc_metric_evaluation", type: "service" },
    acting_for: { sub: "svc_metric_evaluation", type: "service" },
    roles: [],
    scopes: [SCOPE, "crm:visibility.bypass"],
    claims: "fresh",
    token: { jti: `tok_${randomUUID()}`, iss: "https://os.test", aud: "https://crm.test", exp: 4102444800 },
  });

/**
 * Waits until another session is blocked on a lock, so a test's interleaving is the one it names.
 * It retries on the condition and gives up at 20 s, inside the live tier's 30 s test timeout.
 */
async function untilBlocked(): Promise<void> {
  await vi.waitFor(
    async () => {
      const waiting = await db.raw("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      expect(Number(waiting.rows[0]?.["n"]), "sessions waiting on a lock").toBeGreaterThan(0);
    },
    { timeout: 20_000, interval: 10 },
  );
}

describe("the evaluation record under the bypass and under concurrency", () => {
  it("refuses a value from the evaluation service: only the subscriber's token records one (IDN-07)", async () => {
    const alice = await subscribe("usr_alice");
    advance(alice.next_fire_at!);
    await expect(
      invoke()(
        caps.recordEvaluation,
        { subscription_id: alice.id, fire_at: alice.next_fire_at, outcome: { kind: "result", value: 999, previous: 0 } },
        evaluationService(),
        meta("job", metricEvaluationKey(alice.id, alice.next_fire_at!)),
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await notices()).toEqual([]);
    const row = await db.raw("SELECT state FROM metric.subscriptions");
    expect(row.rows[0]).toEqual({ state: "armed" });
  });

  it("leaves the fire time's key free when another run moves the row between the read and the write (ARCH-22g)", async () => {
    const alice = await subscribe("usr_alice");
    advance(alice.next_fire_at!);
    // Another run's failure record holds the row: its update is not yet committed.
    const other = await db.connect();
    let recording: Promise<unknown>;
    try {
      await other.query("BEGIN");
      await other.query("UPDATE metric.subscriptions SET attempt_count = 1, last_error = 'timeout', failed_at = now() WHERE id = $1", [alice.id]);
      recording = record("usr_alice", alice.id, alice.next_fire_at!, { kind: "result", value: 12, previous: null });
      recording.catch(() => undefined);
      await untilBlocked();
      await other.query("COMMIT");
    } finally {
      // A no-op once committed; a test that failed midway leaves no lock on the pool.
      await other.query("ROLLBACK");
      await other.release();
    }
    await expect(recording).rejects.toMatchObject({ code: "conflict" });
    expect(await notices()).toEqual([]);
    // The next run records the fire time under the same key, rather than replaying a "not recorded".
    expect(await record("usr_alice", alice.id, alice.next_fire_at!, { kind: "result", value: 12, previous: null })).toMatchObject({
      recorded: true,
      notified: "metric.threshold_crossed",
    });
  });

  it("clears the failed runs when a change moves the fire time (ARCH-24)", async () => {
    const alice = await subscribe("usr_alice");
    advance(alice.next_fire_at!);
    await record(
      "usr_alice",
      alice.id,
      alice.next_fire_at!,
      { kind: "failed", code: "internal_error", attempt: 1 },
      metricEvaluationFailureKey(alice.id, alice.next_fire_at!, 1),
    );
    const { items } = await invoke()(caps.listOwn, {}, user("usr_alice"), meta("ui"));
    await invoke()(
      caps.change,
      { subscription_id: alice.id, expected_version: items[0]!.version, trigger: { kind: "threshold", direction: "above", value: 20 } },
      user("usr_alice"),
      meta("ui"),
    );
    const row = await db.raw("SELECT attempt_count, last_error, failed_at FROM metric.subscriptions");
    expect(row.rows[0]).toEqual({ attempt_count: 0, last_error: null, failed_at: null });
  });

  it("erases a subscription whose subscribe is still in flight (DATA-20)", async () => {
    const store = (connection: Queryable) => createPgMetricSubscriptions({ handleOf: () => connection, now });
    const subscribing = await db.connect();
    const erasing = await db.connect();
    let erased: Promise<number>;
    try {
      await subscribing.query("BEGIN");
      const made = await store(subscribing).create(
        { handle: subscribing },
        {
          subscriber_sub: "usr_alice",
          principal_sub: "usr_alice",
          correlation_id: `cor_${randomUUID()}`,
          scopes: [SCOPE, TICKETS],
          metric: "count_open_tickets",
          input: { grain: "quarter" },
          time_zone: "Asia/Dubai",
          trigger: ABOVE_TEN,
          next_fire_at: clock.toISOString(),
        },
        20,
      );
      expect(made).not.toBe("limit_reached");
      await erasing.query("BEGIN");
      erased = eraseMetricSubscriptionSubject({ handleOf: () => erasing }, { handle: erasing }, "usr_alice");
      erased.catch(() => undefined);
      await untilBlocked();
      await subscribing.query("COMMIT");
      expect(await erased).toBe(1);
      await erasing.query("COMMIT");
    } finally {
      await subscribing.query("ROLLBACK");
      await erasing.query("ROLLBACK");
      await subscribing.release();
      await erasing.release();
    }
    const left = await db.raw("SELECT count(*)::int AS n FROM metric.subscriptions WHERE subscriber_sub = 'usr_alice'");
    expect(left.rows[0]).toEqual({ n: 0 });
  });
});

/** The job's due read, on a unit under the bypass as its capability would open one. */
async function readDue() {
  const connection = await db.connect();
  try {
    await connection.query("BEGIN");
    await connection.query("SELECT set_config('app.visibility_bypass', 'on', true)");
    return await readDueMetricSubscriptions({ handleOf: () => connection }, { handle: connection }, { at: new Date("2027-01-01T00:00:00Z"), limit: 10 });
  } finally {
    await connection.query("ROLLBACK");
    await connection.release();
  }
}

describe("readDueMetricSubscriptions", () => {
  it("takes due subscriptions in turns by subscriber, oldest first, with the identity each runs under", async () => {
    const a1 = await subscribe("usr_alice");
    clock = new Date("2026-10-28T08:01:00.000Z");
    const a2 = await subscribe("usr_alice");
    clock = new Date("2026-10-28T08:02:00.000Z");
    const b1 = await subscribe("usr_bob");
    const due = await readDue();
    expect(due.map((row) => row.subscription.id)).toEqual([a1.id, b1.id, a2.id]);
    expect(due[0]).toMatchObject({ fire_at: a1.next_fire_at, principal_sub: "usr_alice", scopes: [TICKETS, SCOPE].sort() });
    expect(z.string().uuid().safeParse(due[0]!.subscription.id).success).toBe(true);
  });
});
