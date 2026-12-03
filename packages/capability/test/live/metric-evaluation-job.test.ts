/**
 * The metric subscription evaluation job end to end on a real server: the
 * due read, the metric and `record_metric_evaluation` through the pipeline
 * with runtime-pg's ports, every unit under the metric domain's runtime role
 * with the subscriptions table under its owner policy (`DATA-21`) where the
 * live role can create roles. The kernel's exchange is a consent table here:
 * it grants a context acting for the subscriber with the requested scopes
 * the subscriber still holds, and refuses one with no consent. Every notice
 * asserted is a row in the notifications table.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  InvalidInput,
  JobStepsFailed,
  METRIC_EVALUATION,
  METRIC_NOTIFICATION_KINDS,
  createNotificationDrain,
  Registry,
  createInvoker,
  defineDueMetricSubscriptions,
  defineMetricSubscriptions,
  metricInput,
  metricOutput,
  metricResult,
  runMetricEvaluations,
} from "../../src/index.js";
import type {
  AuthzContext,
  CapabilityRuntimePorts,
  DueMetricSubscriptionRow,
  MetricEvaluationExchange,
  MetricEvaluationJobDeps,
  MetricSubscriptionCapabilities,
  RegisteredCapability,
} from "../../src/index.js";
import { buildAuthzContext, captureLogger, createCaptureMessageProvider, createMemoryFreezeStore, createTestAddressLookup } from "../../src/testing.js";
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
  createPgNotificationDrainStore,
  createPgNotificationStaging,
  createPgRateLimiter,
  createPgVisibilitySession,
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
const BYPASS = "crm:visibility.bypass";
const APP_CLIENT = "app_crm";

const suffix = randomBytes(4).toString("hex");
const ROLES = {
  invocation: `mjob_invocation_${suffix}`,
  domain: `mjob_metric_${suffix}`,
  drain: `mjob_drain_${suffix}`,
  prune: `mjob_prune_${suffix}`,
};
let rolesMade = false;
let db: IsolatedDatabase;
let dir: string | undefined;

/** The clock the capabilities and the store read; a test moves it. */
let clock = new Date("2026-10-28T08:00:00.000Z");
const now = () => new Date(clock.getTime());

/** What the metric answers, and who each call acted for. */
let value = 12;
let failMetric = false;
/** Subscribers whose metric always fails, and those whose stored input the metric refuses. */
const failingFor = new Set<string>();
const refusingFor = new Set<string>();
const askedBy: { principal: string; acting_for: string }[] = [];

/** The kernel's exchange: consent by subscriber, and the scopes each still holds. */
const consent = new Set<string>();
const held = new Map<string, readonly string[]>();
/** A due read that answers this snapshot instead, as a retried run would see it. */
let replay: readonly DueMetricSubscriptionRow[] | undefined;

let caps: MetricSubscriptionCapabilities;
let registry: Registry;
let bag: CapabilityRuntimePorts;

beforeAll(async () => {
  db = await createIsolatedDatabase(liveDbConfig, { maxConnections: 4 });
  const connection = await db.connect();
  dir = mkdtempSync(join(tmpdir(), "metric-evaluation-job-"));
  writeFileSync(join(dir, "0000_notifications.sql"), renderNotificationsMigration());
  writeFileSync(join(dir, "0001_metric_subscriptions.sql"), renderMetricSubscriptionsMigration());
  try {
    await applyMigrations(connection, { app: "crm-runtime", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
    await applyMigrations(connection, { app: "crm", dir, roleSplit: false });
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
      `GRANT USAGE ON SCHEMA notifications TO ${ROLES.domain}`,
      `GRANT INSERT ON TABLE notifications.notifications TO ${ROLES.domain}`,
    ];
    for (const grant of grants) await db.raw(grant);
  }

  const client = async (): Promise<Queryable> => db.client;
  registry = new Registry();
  const output = metricOutput({ cap: 400, label: "Open tickets", definition: "Tickets still open, by the day they were opened.", owner: "Support", version: 1, unit: "", better: "down", dimensions: ["region"] });
  const tickets = registry.define({
    name: "count_open_tickets",
    title: "Open tickets",
    summary: "Open tickets by region.",
    required_scope: TICKETS,
    side_effects: ["read"],
    data_class: "internal",
    resource_type: "crm.ticket",
    input: metricInput({ cap: 400, dimensions: ["region"] }),
    output,
    handler: async (_input, ctx) => {
      askedBy.push({ principal: ctx.principal.sub, acting_for: ctx.acting_for.sub });
      if (failMetric || failingFor.has(ctx.acting_for.sub)) throw new Error("the warehouse did not answer");
      if (refusingFor.has(ctx.acting_for.sub)) {
        throw new InvalidInput([{ path: "dimension", code: "too_big", message: "The series holds more than the metric's cap of 400 rows." }]);
      }
      return metricResult(output, { value, previous: 9, series: [], as_of: "2026-05-01T00:00:00.000Z" }, ctx);
    },
  }) as unknown as RegisteredCapability;
  caps = defineMetricSubscriptions({
    registry,
    app: "crm",
    scope: SCOPE,
    metrics: [tickets],
    store: createPgMetricSubscriptions({ handleOf: pgHandleOf, now }),
    staging: createPgNotificationStaging({ handleOf: pgHandleOf, now }),
    now,
  });
  defineDueMetricSubscriptions({
    registry,
    scope: SCOPE,
    read: async (tx, options) => replay ?? (await readDueMetricSubscriptions({ handleOf: pgHandleOf }, tx, options)),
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
  value = 12;
  failMetric = false;
  failingFor.clear();
  refusingFor.clear();
  askedBy.length = 0;
  consent.clear();
  held.clear();
  replay = undefined;
  await db.raw(
    "TRUNCATE metric.subscriptions, notifications.notifications, runtime.audit_outbox, runtime.idempotency_key, runtime.rate_limit_admit",
  );
});

const token = (jti: string) => ({ jti, iss: "https://os.test", aud: "https://crm.test", exp: 4102444800 });

const user = (sub: string): AuthzContext =>
  buildAuthzContext({
    principal: { sub, type: "user" },
    acting_for: { sub, type: "user" },
    roles: ["crm.user"],
    scopes: [SCOPE, TICKETS],
    claims: "fresh",
    token: token(`tok_${randomUUID()}`),
  });

/** The job's service principal: the subscriptions' scope and the app's visibility bypass. */
const service = buildAuthzContext({
  principal: { sub: "svc_metric_evaluation", type: "service" },
  acting_for: { sub: "svc_metric_evaluation", type: "service" },
  roles: [],
  scopes: [SCOPE, BYPASS],
  claims: "fresh",
  token: token("tok_svc"),
});

/** The kernel's `act_sub` leg: consent is the proof, and the scopes are the requested ones the subscriber holds (`JWT-17`). */
const exchange: MetricEvaluationExchange = async ({ act_sub, scopes }) => {
  if (!consent.has(act_sub)) return { refused: "consent_revoked" };
  const live = held.get(act_sub) ?? [SCOPE, TICKETS];
  return {
    granted: buildAuthzContext({
      principal: { sub: APP_CLIENT, type: "service" },
      acting_for: { sub: act_sub, type: "user" },
      roles: [],
      scopes: scopes.filter((scope) => live.includes(scope)),
      claims: "fresh",
      token: token(`tok_${randomUUID()}`),
    }),
  };
};

function jobDeps(over: Partial<MetricEvaluationJobDeps> = {}): MetricEvaluationJobDeps {
  return {
    registry,
    invoke: createInvoker(bag),
    exchange,
    logger: captureLogger(),
    newCorrelationId: () => `cor_${randomUUID()}`,
    newRunId: () => `run_${randomUUID()}`,
    now: () => new Date(),
    ...over,
  };
}

const ABOVE_TEN = { kind: "threshold", direction: "above", value: 10 } as const;

async function subscribe(sub: string) {
  consent.add(sub);
  const created = await createInvoker(bag)(
    caps.subscribe,
    { metric: "count_open_tickets", input: { grain: "month", dimension: "region" }, time_zone: "Asia/Dubai", trigger: ABOVE_TEN },
    user(sub),
    { correlation_id: `cor_${randomUUID()}`, request_id: `req_${randomUUID()}`, surface: "ui" },
  );
  return created;
}

async function rows(): Promise<Record<string, unknown>[]> {
  return (await db.raw("SELECT id, subscriber_sub, state, ended_reason, attempt_count, last_error, next_fire_at FROM metric.subscriptions ORDER BY created_at, id"))
    .rows as never;
}

async function notices(): Promise<{ kind: string; recipient_sub: string; parameters: Record<string, string> }[]> {
  return (await db.raw("SELECT kind, recipient_sub, parameters FROM notifications.notifications ORDER BY id")).rows as never;
}

/** Moves the clock past every subscription made so far, so each is due. */
const passDue = () => {
  clock = new Date(clock.getTime() + 1000);
};

describe("runMetricEvaluations on a real server", () => {
  it("evaluates under a token whose act.sub is the subscriber, and stages the notice to them", async () => {
    const alice = await subscribe("usr_alice");
    passDue();
    const report = await runMetricEvaluations(service, jobDeps());
    expect(report).toMatchObject({ due: 1, evaluated: 1, denied: 0, failed: 0 });
    expect(askedBy).toEqual([{ principal: APP_CLIENT, acting_for: "usr_alice" }]);
    expect(await notices()).toEqual([
      { kind: "metric.threshold_crossed", recipient_sub: "usr_alice", parameters: { metric_label: "Open tickets", direction: "above", threshold: "10", value: "12" } },
    ]);
    const [row] = await rows();
    expect(row).toMatchObject({ id: alice.id, state: "crossed", attempt_count: 0 });
  });

  it("records a revoked consent as a denial: the subscription ends and the notice carries no value", async () => {
    await subscribe("usr_alice");
    consent.delete("usr_alice");
    passDue();
    expect(await runMetricEvaluations(service, jobDeps())).toMatchObject({ denied: 1, evaluated: 0 });
    expect(askedBy).toEqual([]);
    expect(await rows()).toEqual([expect.objectContaining({ state: "ended", ended_reason: "consent_revoked", next_fire_at: null })]);
    expect(await notices()).toEqual([{ kind: "metric.subscription_ended", recipient_sub: "usr_alice", parameters: { metric_label: "Open tickets" } }]);
  });

  it("records a lost scope as a denial with no value", async () => {
    await subscribe("usr_alice");
    held.set("usr_alice", [SCOPE]);
    passDue();
    expect(await runMetricEvaluations(service, jobDeps())).toMatchObject({ denied: 1, evaluated: 0 });
    expect(await rows()).toEqual([expect.objectContaining({ state: "ended", ended_reason: "scope_lost" })]);
    expect(await notices()).toEqual([{ kind: "metric.subscription_ended", recipient_sub: "usr_alice", parameters: { metric_label: "Open tickets" } }]);
  });

  it("records a failure under its attempt key and leaves the subscription due (ARCH-24)", async () => {
    const alice = await subscribe("usr_alice");
    failMetric = true;
    passDue();
    await expect(runMetricEvaluations(service, jobDeps())).rejects.toBeInstanceOf(JobStepsFailed);
    expect(await rows()).toEqual([
      expect.objectContaining({ state: "armed", attempt_count: 1, last_error: "internal_error", next_fire_at: new Date(alice.next_fire_at!) }),
    ]);
    expect(await notices()).toEqual([]);
    failMetric = false;
    // Inside its backoff the row is not offered; past it, the next run records it.
    expect(await runMetricEvaluations(service, jobDeps())).toMatchObject({ due: 0 });
    clock = new Date(clock.getTime() + METRIC_EVALUATION.failure_backoff_base_seconds * 1000);
    expect(await runMetricEvaluations(service, jobDeps())).toMatchObject({ evaluated: 1 });
    expect(await rows()).toEqual([expect.objectContaining({ state: "crossed", attempt_count: 0, last_error: null })]);
  });

  it("takes turns by subscriber, oldest first (ARCH-22k)", async () => {
    await subscribe("usr_alice");
    clock = new Date("2026-10-28T08:01:00.000Z");
    await subscribe("usr_alice");
    clock = new Date("2026-10-28T08:02:00.000Z");
    await subscribe("usr_bob");
    passDue();
    expect(await runMetricEvaluations(service, jobDeps())).toMatchObject({ evaluated: 3 });
    expect(askedBy.map((call) => call.acting_for)).toEqual(["usr_alice", "usr_bob", "usr_alice"]);
  });

  it("stops starting evaluations past its run budget and leaves the rest due (ARCH-22e)", async () => {
    for (const sub of ["usr_alice", "usr_bob", "usr_carol"]) await subscribe(sub);
    passDue();
    let jobClock = 0;
    const report = await runMetricEvaluations(service, jobDeps({
      // Each reading of the job's clock is twenty seconds on: the budget of 30 s is spent after the first evaluation.
      now: () => new Date((jobClock += 20_000)),
    }));
    expect(report).toMatchObject({ due: 3, evaluated: 1, left: 2 });
    const states = (await rows()).map((row) => String(row["state"])).sort();
    expect(states).toEqual(["armed", "armed", "crossed"]);
    // The next run takes the rest.
    expect(await runMetricEvaluations(service, jobDeps())).toMatchObject({ due: 2, evaluated: 2 });
  });

  it("stages nothing twice when runs overlap or a run is retried on what it read (ARCH-22g)", async () => {
    await subscribe("usr_alice");
    await subscribe("usr_bob");
    passDue();
    // The snapshot a run reads, kept to replay as a retried run would see it.
    const connection = await db.connect();
    let snapshot: readonly DueMetricSubscriptionRow[];
    try {
      snapshot = await readDueMetricSubscriptions({ handleOf: () => connection }, { handle: connection }, { at: now(), limit: 10 });
    } finally {
      await connection.release();
    }
    const runs = await Promise.allSettled([runMetricEvaluations(service, jobDeps()), runMetricEvaluations(service, jobDeps())]);
    expect(runs.map((run) => run.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await notices()).toHaveLength(2);
    replay = snapshot;
    const retried = await runMetricEvaluations(service, jobDeps());
    // Each record is answered from its fire time's key (`CAP-23`): nothing is set or staged again.
    expect(retried).toMatchObject({ due: 2, failed: 0, denied: 0 });
    replay = undefined;
    expect(await notices()).toHaveLength(2);
    expect((await notices()).map((notice) => notice.recipient_sub).sort()).toEqual(["usr_alice", "usr_bob"]);
  });
});

describe("a subscription that cannot be answered", () => {
  it("backs a failing row off, so always-failing subscribers no longer starve a due denial or a healthy subscriber (ARCH-22k)", async () => {
    // The oldest two always fail; behind them a revoked consent and a healthy subscriber.
    for (const sub of ["usr_fail_1", "usr_fail_2"]) {
      failingFor.add(sub);
      await subscribe(sub);
    }
    clock = new Date(clock.getTime() + 1000);
    await subscribe("usr_alice");
    await subscribe("usr_bob");
    consent.delete("usr_alice");
    passDue();
    // Every reading of the job's clock is ten seconds on: the 30 s budget starts two evaluations a run.
    const tight = () => {
      let jobClock = 0;
      return jobDeps({ now: () => new Date((jobClock += 10_000)) });
    };
    await expect(runMetricEvaluations(service, tight())).rejects.toBeInstanceOf(JobStepsFailed);
    expect(askedBy.map((call) => call.acting_for).sort()).toEqual(["usr_fail_1", "usr_fail_2"]);
    // The next tick: both failures are inside their backoff, so the denial and the healthy one are taken.
    askedBy.length = 0;
    expect(await runMetricEvaluations(service, tight())).toMatchObject({ due: 2, denied: 1, evaluated: 1, failed: 0 });
    expect(askedBy.map((call) => call.acting_for)).toEqual(["usr_bob"]);
    const ended = (await rows()).find((row) => row["subscriber_sub"] === "usr_alice");
    expect(ended).toMatchObject({ state: "ended", ended_reason: "consent_revoked" });
    // Alice and Bob subscribed at one instant, so either may take the first turn.
    expect((await notices()).map((notice) => [notice.kind, notice.recipient_sub]).sort()).toEqual([
      ["metric.subscription_ended", "usr_alice"],
      ["metric.threshold_crossed", "usr_bob"],
    ]);
    // Past the first backoff, the failing rows are offered again.
    clock = new Date(clock.getTime() + METRIC_EVALUATION.failure_backoff_base_seconds * 1000);
    askedBy.length = 0;
    await expect(runMetricEvaluations(service, jobDeps())).rejects.toBeInstanceOf(JobStepsFailed);
    expect(askedBy.map((call) => call.acting_for).sort()).toEqual(["usr_fail_1", "usr_fail_2"]);
  });

  it("ends a subscription whose input the metric refuses, and tells its subscriber with no value", async () => {
    refusingFor.add("usr_alice");
    await subscribe("usr_alice");
    passDue();
    expect(await runMetricEvaluations(service, jobDeps())).toMatchObject({ denied: 1, failed: 0, evaluated: 0 });
    expect(await rows()).toEqual([expect.objectContaining({ state: "ended", ended_reason: "input_refused", next_fire_at: null })]);
    expect(await notices()).toEqual([
      { kind: "metric.subscription_ended", recipient_sub: "usr_alice", parameters: { metric_label: "Open tickets", cause: "input" } },
    ]);
  });
});

describe("through the capture provider (NTF-11)", () => {
  /** The app's drain over what the runs staged, sending to the capture provider; each send is one email. */
  const provider = createCaptureMessageProvider();
  const drain = () =>
    createNotificationDrain({
      store: createPgNotificationDrainStore({ client: async () => db.client }),
      provider,
      addresses: createTestAddressLookup({ usr_alice: "alice@example.test" }),
      kinds: Object.values(METRIC_NOTIFICATION_KINDS),
      origin: "https://crm.test",
      logger: captureLogger(),
      now,
    })({ correlation_id: `cor_${randomUUID()}` });
  /** One threshold interval on, so the subscription is due again. */
  const nextInterval = () => {
    clock = new Date(clock.getTime() + 301_000);
  };
  const sent = () => provider.delivered.map((call) => ({ to: call.message.to, subject: call.message.subject }));

  beforeEach(() => {
    (provider.calls as unknown[]).length = 0;
  });

  it("sends once on crossing and once on recovery, and a retried tick sends nothing twice", async () => {
    await subscribe("usr_alice");
    passDue();
    await runMetricEvaluations(service, jobDeps());
    await drain();
    // Over the line again: no send.
    nextInterval();
    await runMetricEvaluations(service, jobDeps());
    await drain();
    // Back under it, read as the retried tick will see it.
    value = 5;
    nextInterval();
    const connection = await db.connect();
    let snapshot: readonly DueMetricSubscriptionRow[];
    try {
      snapshot = await readDueMetricSubscriptions({ handleOf: () => connection }, { handle: connection }, { at: now(), limit: 10 });
    } finally {
      await connection.release();
    }
    expect(await runMetricEvaluations(service, jobDeps())).toMatchObject({ evaluated: 1 });
    await drain();
    replay = snapshot;
    expect(await runMetricEvaluations(service, jobDeps())).toMatchObject({ due: 1, failed: 0, denied: 0 });
    replay = undefined;
    await drain();

    expect(sent()).toEqual([
      { to: "alice@example.test", subject: "Open tickets rose above 10" },
      { to: "alice@example.test", subject: "Open tickets is back below 10" },
    ]);
    expect(provider.delivered[0]?.message.text).toContain("Open tickets is 12, above the 10 you set.");
    expect(provider.delivered[1]?.message.text).toContain("Open tickets is 5, back below the 10 you set.");
    expect(provider.calls).toHaveLength(2);
    expect((await notices()).map((notice) => notice.kind)).toEqual(["metric.threshold_crossed", "metric.recovered"]);
  });

  it("sends a subscriber who lost the read scope one email that the subscription ended, with no value", async () => {
    await subscribe("usr_alice");
    held.set("usr_alice", [SCOPE]);
    passDue();
    await runMetricEvaluations(service, jobDeps());
    await drain();
    nextInterval();
    await runMetricEvaluations(service, jobDeps());
    await drain();
    expect(provider.calls).toHaveLength(1);
    const [ended] = provider.delivered;
    expect(ended?.message.to).toBe("alice@example.test");
    expect(ended?.message.subject).toBe("Your Open tickets subscription ended");
    // No value: the only digits are the link's subscription id.
    expect(`${ended?.message.subject} ${ended?.message.text.replace(/https:\/\/\S+/g, "")}`).not.toMatch(/\d/);
  });
});

describe("list_due_metric_subscriptions on a real server", () => {
  it("answers only a caller holding the visibility bypass", async () => {
    await subscribe("usr_alice");
    passDue();
    const cap = registry.find("job", METRIC_EVALUATION.due_capability)!;
    await expect(
      createInvoker(bag)(cap, {}, user("usr_alice"), { correlation_id: `cor_${randomUUID()}`, request_id: "req_1", surface: "job" }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("reads on the backoff it is given, so a shortened curve reaches the read", async () => {
    const seen: unknown[] = [];
    const own = new Registry();
    const cap = defineDueMetricSubscriptions({
      registry: own,
      scope: SCOPE,
      read: async (_tx, options) => {
        seen.push(options.backoff);
        return [];
      },
      backoff: { base_seconds: 1, max_seconds: 2 },
      now,
    });
    await createInvoker(bag)(cap as never, {}, service, { correlation_id: `cor_${randomUUID()}`, request_id: "req_1", surface: "job" });
    expect(seen).toEqual([{ base_seconds: 1, max_seconds: 2 }]);
  });
});
