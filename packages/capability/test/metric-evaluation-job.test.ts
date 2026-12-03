/**
 * The metric subscription evaluation job without a database: each due
 * subscription run under a delegated context acting for its subscriber
 * (`IDN-04`), a refused exchange or a lost scope recorded as a denial by the
 * service principal with no value, a failure under its attempt key
 * (`ARCH-24`), the run budget (`ARCH-22e`), the job's own limit deferring
 * (`ARCH-22c`), the timing relations (`ARCH-22b`, `ARCH-22d`), and a job
 * source that holds no write (`ARCH-23`). The capabilities are the real
 * registered ones; `invoke` is a script that answers each call and keeps it.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  Conflict,
  DEFAULT_RATE_LIMITS,
  Forbidden,
  InvalidInput,
  JobStepsFailed,
  METRIC_EVALUATION,
  METRIC_SUBSCRIPTIONS_PER_USER,
  METRIC_THRESHOLD_EVERY_SECONDS,
  RateLimited,
  Registry,
  defineDueMetricSubscriptions,
  defineMetricSubscriptions,
  metricEvaluationFailureKey,
  metricEvaluationKey,
  metricEvaluationRunsPerWindow,
  metricFailureBackoffSeconds,
  metricInput,
  metricOutput,
  metricResult,
  notificationBackoffSeconds,
  runMetricEvaluations,
} from "../src/index.js";
import type {
  AuthzContext,
  DueMetricSubscription,
  InvocationMeta,
  Invoke,
  MetricEvaluationExchange,
  MetricEvaluationJobDeps,
  MetricSubscriptionStore,
  RegisteredCapability,
} from "../src/index.js";
import { buildAuthzContext, captureLogger } from "../src/testing.js";

const SCOPE = "crm:metric_subscription.manage";
const TICKETS = "crm:ticket.read";
const BYPASS = "crm:visibility.bypass";
const APP_CLIENT = "app_crm";

const unreachable: MetricSubscriptionStore = {
  create: () => Promise.reject(new Error("no store should be reached")),
  find: () => Promise.reject(new Error("no store should be reached")),
  list: () => Promise.reject(new Error("no store should be reached")),
  update: () => Promise.reject(new Error("no store should be reached")),
};

function setup() {
  const registry = new Registry();
  const output = metricOutput({ cap: 400, label: "Open tickets", definition: "Tickets still open, by the day they were opened.", owner: "Support", version: 1, unit: "", better: "down", dimensions: ["region"] });
  const metric = registry.define({
    name: "count_open_tickets",
    title: "Open tickets",
    summary: "Open tickets by region.",
    required_scope: TICKETS,
    side_effects: ["read"],
    data_class: "internal",
    resource_type: "crm.ticket",
    input: metricInput({ cap: 400, dimensions: ["region"] }),
    output,
    handler: async (_input, ctx) => metricResult(output, { value: 0, previous: null, series: [], as_of: "2026-05-01T00:00:00.000Z" }, ctx),
  }) as unknown as RegisteredCapability;
  const caps = defineMetricSubscriptions({
    registry,
    app: "crm",
    scope: SCOPE,
    metrics: [metric],
    store: unreachable,
    staging: { stage: () => Promise.reject(new Error("nothing should be staged")) },
  });
  const dueCap = defineDueMetricSubscriptions({ registry, scope: SCOPE, read: () => Promise.reject(new Error("no read")) });
  return { registry, caps, dueCap };
}

const token = { jti: "tok_job", iss: "https://os.test", aud: "https://crm.test", exp: 4102444800 };
const service: AuthzContext = buildAuthzContext({
  principal: { sub: "svc_metric_evaluation", type: "service" },
  acting_for: { sub: "svc_metric_evaluation", type: "service" },
  roles: [],
  scopes: [SCOPE, BYPASS],
  claims: "fresh",
  token,
});
const delegatedFor = (sub: string, scopes: readonly string[]): AuthzContext =>
  buildAuthzContext({
    principal: { sub: APP_CLIENT, type: "service" },
    acting_for: { sub, type: "user" },
    roles: [],
    scopes,
    claims: "fresh",
    token: { ...token, jti: `tok_${sub}` },
  });

let ids = 0;
function due(subscriber_sub: string, over: Partial<DueMetricSubscription> = {}): DueMetricSubscription {
  ids += 1;
  return {
    subscription_id: `00000000-0000-4000-8000-${String(ids).padStart(12, "0")}`,
    subscriber_sub,
    metric: "count_open_tickets",
    input: { grain: "month", dimension: "region" },
    time_zone: "Asia/Dubai",
    fire_at: "2026-10-28T05:00:00.000Z",
    attempt_count: 0,
    correlation_id: `cor_sub_${String(ids)}`,
    scopes: [SCOPE, TICKETS],
    ...over,
  };
}

interface Call {
  capability: string;
  input: Record<string, unknown>;
  ctx: AuthzContext;
  meta: InvocationMeta;
}

/** A scripted invoke: the due read answers `rows`; the metric and the record answer through `on`. */
function script(
  rows: DueMetricSubscription[],
  on: { metric?: (call: Call) => unknown; record?: (call: Call) => unknown; tick?: () => void } = {},
) {
  const calls: Call[] = [];
  const invoke = (async (cap: RegisteredCapability, input: unknown, ctx: AuthzContext, meta: InvocationMeta) => {
    const call = { capability: cap.name, input: input as Record<string, unknown>, ctx, meta };
    calls.push(call);
    on.tick?.();
    if (cap.name === METRIC_EVALUATION.due_capability) return { due: rows };
    if (cap.name === "record_metric_evaluation") {
      const answer = on.record?.(call);
      if (answer !== undefined) return answer;
      return { recorded: true };
    }
    const answer = on.metric?.(call);
    if (answer !== undefined) return answer;
    return {
      label: "Open tickets",
      unit: "",
      better: "down",
      definition: { text: "Tickets still open, by the day they were opened.", owner: "Support", version: 1 },
      as_of: "2026-05-01T00:00:00.000Z",
      visibility: "asker",
      value: 12,
      previous: 9,
      series: [],
    };
  }) as unknown as Invoke;
  return { calls, invoke };
}

const grantAll: MetricEvaluationExchange = async ({ act_sub, scopes }) => ({ granted: delegatedFor(act_sub, scopes) });

function deps(invoke: Invoke, over: Partial<MetricEvaluationJobDeps> = {}) {
  const { registry } = setup();
  const logger = captureLogger();
  let clock = Date.parse("2026-10-28T05:00:30.000Z");
  let n = 0;
  return {
    logger,
    deps: {
      registry,
      invoke,
      exchange: grantAll,
      logger,
      newCorrelationId: () => `cor_run_${String((n += 1))}`,
      newRunId: () => "run_1",
      now: () => new Date(clock),
      ...over,
    } satisfies MetricEvaluationJobDeps,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const records = (calls: Call[]) => calls.filter((call) => call.capability === "record_metric_evaluation");
const metrics = (calls: Call[]) => calls.filter((call) => call.capability === "count_open_tickets");

describe("runMetricEvaluations", () => {
  it("evaluates each due subscription under a token acting for its subscriber, and records under the same one (IDN-04)", async () => {
    const rows = [due("usr_alice"), due("usr_bob")];
    const { calls, invoke } = script(rows);
    const asked: { act_sub: string; scopes: readonly string[]; correlation_id: string }[] = [];
    const { deps: d, logger } = deps(invoke, {
      exchange: async (request) => {
        asked.push(request);
        return grantAll(request);
      },
    });
    const report = await runMetricEvaluations(service, d);
    expect(report).toEqual({ due: 2, evaluated: 2, stale: 0, denied: 0, failed: 0, deferred: 0, left: 0 });
    // The due read runs under the service principal; nothing else does.
    expect(calls[0]).toMatchObject({ capability: METRIC_EVALUATION.due_capability, ctx: service });
    // `IDN-07`: the exchange asks for the scopes subscribing recorded, under the subscription's correlation id.
    expect(asked).toEqual(rows.map((row) => ({ act_sub: row.subscriber_sub, scopes: row.scopes, correlation_id: row.correlation_id })));
    for (const [i, row] of rows.entries()) {
      const metric = metrics(calls)[i]!;
      const record = records(calls)[i]!;
      expect(metric.ctx.acting_for.sub).toBe(row.subscriber_sub);
      expect(metric.ctx.principal.sub).toBe(APP_CLIENT);
      expect(metric.input).toEqual({ grain: "month", dimension: "region", start: "2026-10-01", end: "2026-10-28", time_zone: "Asia/Dubai" });
      expect(record.ctx).toBe(metric.ctx);
      expect(record.meta).toMatchObject({ surface: "job", correlation_id: row.correlation_id, idempotency_key: metricEvaluationKey(row.subscription_id, row.fire_at) });
      expect(record.input).toEqual({ subscription_id: row.subscription_id, fire_at: row.fire_at, outcome: { kind: "result", value: 12, previous: 9 } });
    }
    logger.expectEvent("job_finished", { job: METRIC_EVALUATION.job, run_id: "run_1", evaluated: 2 });
  });

  it("takes the subscriptions in the order the due read gives, its turns by subscriber (ARCH-22k)", async () => {
    const rows = [due("usr_alice"), due("usr_bob"), due("usr_alice")];
    const { calls, invoke } = script(rows);
    await runMetricEvaluations(service, deps(invoke).deps);
    expect(records(calls).map((call) => call.input["subscription_id"])).toEqual(rows.map((row) => row.subscription_id));
  });

  it("records a revoked consent as a denial under the service principal, with no metric call and no value", async () => {
    const row = due("usr_alice");
    const { calls, invoke } = script([row]);
    const { deps: d } = deps(invoke, { exchange: async () => ({ refused: "consent_revoked" }) });
    const report = await runMetricEvaluations(service, d);
    expect(report).toMatchObject({ denied: 1, evaluated: 0, failed: 0 });
    expect(metrics(calls)).toEqual([]);
    expect(records(calls)).toHaveLength(1);
    const [denial] = records(calls);
    expect(denial!.ctx).toBe(service);
    expect(denial!.meta.idempotency_key).toBe(metricEvaluationKey(row.subscription_id, row.fire_at));
    expect(denial!.input).toEqual({ subscription_id: row.subscription_id, fire_at: row.fire_at, outcome: { kind: "denied", reason: "consent_revoked" } });
  });

  it("records a lost scope as a denial, whether the metric or the record refused it", async () => {
    const lost = () => {
      throw new Forbidden("missing_scope");
    };
    for (const on of [{ metric: lost }, { record: (call: Call) => (call.ctx === service ? undefined : lost()) }]) {
      const { calls, invoke } = script([due("usr_alice")], on);
      expect(await runMetricEvaluations(service, deps(invoke).deps)).toMatchObject({ denied: 1, failed: 0 });
      const denial = records(calls).at(-1)!;
      expect(denial.ctx).toBe(service);
      expect(denial.input["outcome"]).toEqual({ kind: "denied", reason: "scope_lost" });
    }
  });

  it("records any other failure under its attempt key, leaves it due and ends in job_failed (ARCH-24, OBS-05g)", async () => {
    const row = due("usr_alice", { attempt_count: 2 });
    const { calls, invoke } = script([row], {
      metric: () => {
        throw new Error("connection reset");
      },
    });
    const { deps: d, logger } = deps(invoke);
    await expect(runMetricEvaluations(service, d)).rejects.toBeInstanceOf(JobStepsFailed);
    const failure = records(calls).at(-1)!;
    expect(failure.ctx).toBe(service);
    expect(failure.meta.idempotency_key).toBe(metricEvaluationFailureKey(row.subscription_id, row.fire_at, 3));
    expect(failure.input["outcome"]).toEqual({ kind: "failed", code: "internal_error", attempt: 3 });
    logger.expectEvent("job_step_failed", { job: METRIC_EVALUATION.job, step: "evaluate", correlation_id: row.correlation_id });
    logger.expectEvent("job_failed", { failed: 1 });
  });

  it("records a timeout when the exchange and the metric outlast the evaluation's deadline", async () => {
    const { calls, invoke } = script([due("usr_alice")]);
    const { deps: d } = deps(invoke, {
      exchange: () => new Promise(() => undefined),
      settings: { evaluation_timeout_seconds: 0.01 },
    });
    await expect(runMetricEvaluations(service, d)).rejects.toBeInstanceOf(JobStepsFailed);
    expect(metrics(calls)).toEqual([]);
    expect(records(calls).at(-1)!.input["outcome"]).toEqual({ kind: "failed", code: "timeout", attempt: 1 });
  });

  it("never runs a token acting for anyone but the subscriber", async () => {
    const { calls, invoke } = script([due("usr_alice")]);
    const { deps: d } = deps(invoke, { exchange: async ({ scopes }) => ({ granted: delegatedFor("usr_mallory", scopes) }) });
    await expect(runMetricEvaluations(service, d)).rejects.toBeInstanceOf(JobStepsFailed);
    expect(metrics(calls)).toEqual([]);
    expect(records(calls).map((call) => call.ctx)).toEqual([service]);
  });

  it("starts no evaluation past its run budget and leaves the rest due (ARCH-22e)", async () => {
    const rows = [due("usr_alice"), due("usr_bob"), due("usr_carol"), due("usr_dave")];
    let advance = (_ms: number) => undefined as void;
    const { calls, invoke } = script(rows, { tick: () => advance(6_000) });
    const made = deps(invoke);
    advance = made.advance;
    const report = await runMetricEvaluations(service, made.deps);
    // Every call takes 6 s: the due read, then two per evaluation, so the budget of 30 s is spent after the second.
    expect(report).toMatchObject({ due: 4, evaluated: 2, left: 2 });
    expect(records(calls).map((call) => call.input["subscription_id"])).toEqual(rows.slice(0, 2).map((row) => row.subscription_id));
  });

  it("defers a refusal by its own limiter, records nothing for it, and logs no error (ARCH-22c)", async () => {
    const { calls, invoke } = script([due("usr_alice"), due("usr_bob")], {
      record: (call) => {
        if (call.ctx.acting_for.sub === "usr_alice") throw new RateLimited("limit", 42, true);
        return undefined;
      },
    });
    const { deps: d, logger } = deps(invoke);
    await expect(runMetricEvaluations(service, d)).rejects.toMatchObject({ code: "rate_limited", own_limit: true });
    expect(records(calls)).toHaveLength(2);
    expect(records(calls).some((call) => call.ctx === service)).toBe(false);
    logger.expectEvent("job_step_deferred", { retry_after_seconds: 42 });
    logger.expectEvent("job_deferred", { deferred: 1, evaluated: 1 });
    expect(logger.lines.filter((line) => line.level === "error")).toEqual([]);
  });

  it("leaves a fire time an overlapping run holds to that run, recording nothing for it (ARCH-22g)", async () => {
    const { calls, invoke } = script([due("usr_alice")], {
      record: () => {
        throw new Conflict("idempotency_in_flight", "A request with this idempotency key is still running.");
      },
    });
    expect(await runMetricEvaluations(service, deps(invoke).deps)).toMatchObject({ stale: 1, failed: 0, evaluated: 0 });
    expect(records(calls).some((call) => call.ctx === service)).toBe(false);
  });

  it("records at most its share of denials under the service principal and leaves the rest due (ARCH-22b)", async () => {
    const rows = Array.from({ length: METRIC_EVALUATION.service_records_per_run + 2 }, (_, i) => due(`usr_${String(i)}`));
    const { calls, invoke } = script(rows);
    const { deps: d } = deps(invoke, { exchange: async () => ({ refused: "consent_revoked" }) });
    await expect(runMetricEvaluations(service, d)).rejects.toBeInstanceOf(RateLimited);
    expect(records(calls)).toHaveLength(METRIC_EVALUATION.service_records_per_run);
  });

  it("still fails the run on a failure past the service share, logged with its own error (OBS-05g)", async () => {
    const share = METRIC_EVALUATION.service_records_per_run;
    const rows = Array.from({ length: share }, (_, i) => due(`usr_${String(i)}`));
    const broken = due("usr_broken");
    const { calls, invoke } = script([...rows, broken], {
      metric: () => {
        throw new Error("connection reset");
      },
    });
    const { deps: d, logger } = deps(invoke, {
      exchange: async ({ act_sub, scopes }) => (act_sub === "usr_broken" ? { granted: delegatedFor(act_sub, scopes) } : { refused: "consent_revoked" }),
    });
    await expect(runMetricEvaluations(service, d)).rejects.toBeInstanceOf(JobStepsFailed);
    expect(records(calls)).toHaveLength(share);
    logger.expectEvent("job_step_failed", { correlation_id: broken.correlation_id, error_code: "internal_error" });
    logger.expectEvent("job_failed", { failed: 1 });
  });

  it("records a metric's refusal of the stored input as a denial that ends it, with no value", async () => {
    const row = due("usr_alice");
    const { calls, invoke } = script([row], {
      metric: () => {
        throw new InvalidInput([{ path: "end", code: "too_big", message: "The series holds more than the metric's cap." }]);
      },
    });
    expect(await runMetricEvaluations(service, deps(invoke).deps)).toMatchObject({ denied: 1, failed: 0 });
    const [denial] = records(calls);
    expect(denial!.ctx).toBe(service);
    expect(denial!.meta.idempotency_key).toBe(metricEvaluationKey(row.subscription_id, row.fire_at));
    expect(denial!.input["outcome"]).toEqual({ kind: "denied", reason: "input_refused" });
  });

  it("records the run's denials before its failures, so a failure never spends a denial's share", async () => {
    const failing = due("usr_alice");
    const revoked = due("usr_bob");
    const { calls, invoke } = script([failing, revoked], {
      metric: () => {
        throw new Error("connection reset");
      },
    });
    const { deps: d } = deps(invoke, {
      exchange: async ({ act_sub, scopes }) => (act_sub === "usr_bob" ? { refused: "consent_revoked" } : { granted: delegatedFor(act_sub, scopes) }),
    });
    await expect(runMetricEvaluations(service, d)).rejects.toBeInstanceOf(JobStepsFailed);
    expect(records(calls).map((call) => [call.input["subscription_id"], (call.input["outcome"] as { kind: string }).kind])).toEqual([
      [revoked.subscription_id, "denied"],
      [failing.subscription_id, "failed"],
    ]);
  });

  it("holds each record to its deadline, so one item's worst case is the timeout and two records (ARCH-22e)", async () => {
    const row = due("usr_alice");
    const { calls, invoke } = script([row], { record: () => new Promise(() => undefined) });
    const { deps: d, logger } = deps(invoke, { settings: { record_worst_case_seconds: 0.01 } });
    await expect(runMetricEvaluations(service, d)).rejects.toBeInstanceOf(JobStepsFailed);
    expect(records(calls).map((call) => call.ctx.principal.sub)).toEqual([APP_CLIENT, "svc_metric_evaluation"]);
    expect(records(calls)[1]!.input["outcome"]).toEqual({ kind: "failed", code: "timeout", attempt: 1 });
    logger.expectEvent("job_step_failed", { correlation_id: row.correlation_id });
  });
});

describe("list_due_metric_subscriptions", () => {
  it("is the job's alone, a read under the subscriptions' scope", () => {
    const { dueCap } = setup();
    expect(dueCap).toMatchObject({ surfaces: ["job"], side_effects: ["read"], required_scope: SCOPE, visibility: { owner: "subscriber_sub", list: true } });
  });
});

describe("the evaluation job's timing relations (ARCH-22b, ARCH-22d, ARCH-22e)", () => {
  const E = METRIC_EVALUATION;
  it("hold the period, jitter, run budget and rate-limit margin", () => {
    // `ARCH-22b`: the margin covers the jitter, and a subscription is never evaluated again inside the limit's window and margin.
    expect(E.margin_seconds).toBeGreaterThanOrEqual(E.jitter_seconds);
    expect(METRIC_THRESHOLD_EVERY_SECONDS).toBeGreaterThanOrEqual(E.limit_window_seconds + E.margin_seconds);
    expect(METRIC_THRESHOLD_EVERY_SECONDS).toBeGreaterThanOrEqual(E.period_seconds);
    // So, absent a change that re-arms it, one subscriber's token records at most one evaluation per subscription in a window, under its limit.
    expect(METRIC_SUBSCRIPTIONS_PER_USER).toBeLessThanOrEqual(E.record_limit);
    // The service principal's one bucket: every run a window can hold, each at its share, stays under the limit.
    expect(E.jitter_seconds).toBeLessThan(E.period_seconds);
    expect(metricEvaluationRunsPerWindow(E) * E.service_records_per_run).toBeLessThanOrEqual(E.record_limit);
    // `ARCH-22e`: the budget and one evaluation's worst case fit the run's allowance: the timeout, then two records
    // (the result under the subscriber's token, then the failure under the service principal), each to its deadline.
    expect(E.run_budget_seconds + E.evaluation_timeout_seconds + 2 * E.record_worst_case_seconds).toBeLessThanOrEqual(E.run_allowance_seconds);
    expect(E.run_budget_seconds).toBeLessThan(E.period_seconds - E.jitter_seconds);
    // `ARCH-22k`: a failed row waits the drain's backoff, at least one tick, before it takes its subscriber's turn again.
    expect(E.failure_backoff_base_seconds).toBeGreaterThanOrEqual(E.period_seconds);
    expect(E.failure_backoff_max_seconds).toBeGreaterThanOrEqual(E.failure_backoff_base_seconds);
    for (const attempt of [1, 2, 3, 6, 7, 40]) expect(metricFailureBackoffSeconds(attempt)).toBe(notificationBackoffSeconds(attempt));
    expect(metricFailureBackoffSeconds(40)).toBe(E.failure_backoff_max_seconds);
  });

  it("states the limit record_metric_evaluation is registered with", () => {
    const { caps } = setup();
    expect(caps.recordEvaluation.rate_limit).toEqual({ per_principal: DEFAULT_RATE_LIMITS.external });
    expect(DEFAULT_RATE_LIMITS.external).toBe(`${String(E.record_limit)}/minute`);
    expect(E.limit_window_seconds).toBe(60);
  });
});

describe("the job's source (ARCH-23)", () => {
  it("holds no write: it reaches the database and the notifications only through capabilities", () => {
    const source = readFileSync(new URL("../src/metric-evaluation-job.ts", import.meta.url), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const write of [/\.query\(/, /\bINSERT\b/i, /\bUPDATE\b/i, /\bDELETE\b/i, /\.stage\(/, /\.update\(/, /\.create\(/, /\bstaging\b/, /\bstore\b/]) {
      expect(code).not.toMatch(write);
    }
  });
});
