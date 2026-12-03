/**
 * The metric subscription evaluation job (`ARCH-21`, `ARCH-23`): the host
 * calls `runMetricEvaluations` once a period under the job's service
 * principal, and each run evaluates the subscriptions that are due, each as
 * its subscriber. The job is a caller of capabilities and writes nothing
 * itself:
 *
 * 1. `list_due_metric_subscriptions`, under the service principal and the
 *    app's visibility bypass (`AUTHZ-13`), reads the due subscriptions in
 *    turns by subscriber, oldest first (`ARCH-22k`), with the identity each
 *    runs under (`IDN-07`).
 * 2. For each, the job exchanges for a consent-founded delegated token whose
 *    `act.sub` is the subscriber, asking for the scopes subscribing recorded
 *    and no others (`IDN-04`, `IDN-07`), invokes the metric under it, then
 *    `record_metric_evaluation` under the same token, keyed on the
 *    subscription and its fire time (`CAP-23`), with the result.
 * 3. A refused exchange (consent revoked, subject deactivated), a denied
 *    call (scope lost) or the metric refusing the stored input is a denial:
 *    the service principal records it, which ends the subscription and stages
 *    only `metric.subscription_ended`, never a value. Any other failure
 *    records the failure outcome under its own attempt key, after the run's
 *    denials, and leaves the subscription due past a backoff (`ARCH-24`).
 *
 * A run starts no evaluation past its budget and leaves the rest due
 * (`ARCH-22e`); a refusal by the job's own limiter leaves that one due for
 * the next tick (`ARCH-22c`). The fire-time key and the compare-and-set on
 * the subscription's fire time mean a retried or overlapping run records and
 * stages nothing twice (`ARCH-22g`). The timing relations are
 * `METRIC_EVALUATION`'s, and `test/metric-evaluation-job.test.ts` holds them
 * (`ARCH-22d`).
 *
 * The composition root binds the due read (runtime-pg's
 * `readDueMetricSubscriptions` on the handler's unit) and the exchange: a
 * client of the kernel's token endpoint presenting `act_sub` under the app's
 * client credentials, whose access token the app's verifier turns into the
 * context the run invokes under.
 */

import { z } from "zod";
import type { AuthzContext } from "./context.js";
import type { RegisteredCapability } from "./descriptor.js";
import { Conflict, Forbidden, InvalidInput, NotFound, RateLimited, codeFor, statusFor } from "./errors.js";
import type { Invoke, InvocationMeta } from "./pipeline.js";
import {
  METRIC_SUBSCRIPTION_RESOURCE_TYPE,
  MetricSubscriptionInputValueSchema,
  metricEvaluationFailureKey,
  metricEvaluationKey,
  metricSubscriptionInput,
} from "./metric-subscription.js";
import type { MetricDenialReason, MetricEvaluationOutcome, MetricSubscriptionRecord } from "./metric-subscription.js";
import type { Logger, UnitHandle } from "./ports.js";
import { errorLogFields } from "./redact.js";
import type { Registry } from "./registry.js";
import { defineBuilt } from "./registry.js";
import { JobStepsFailed } from "./surfaces/job.js";

/**
 * `ARCH-22b`, `ARCH-22d`, `ARCH-22e`. The evaluation job's timing and limits,
 * the named constants its relation test holds.
 */
export const METRIC_EVALUATION = Object.freeze({
  /** The job's name on its log lines. */
  job: "evaluate_metric_subscriptions",
  /** The capability that reads what is due. */
  due_capability: "list_due_metric_subscriptions",
  /** The host's schedule: one run a minute, so a scheduled hour fires within it. */
  period_seconds: 60,
  /** How early or late the host may call one run. */
  jitter_seconds: 15,
  /** The most due subscriptions one run reads; the next run takes the rest. */
  batch: 100,
  /** A run starts no evaluation past this (`ARCH-22e`); the rest stay due. */
  run_budget_seconds: 30,
  /** The longest the exchange and the metric together may take; past it the run records a failure. */
  evaluation_timeout_seconds: 10,
  /**
   * The job's deadline on one `record_metric_evaluation`. An item's worst path
   * makes two: its result under the subscriber's token, then the failure
   * under the service principal. A record past it may still commit; the fire
   * time's compare-and-set settles it on the next run (`ARCH-22g`).
   */
  record_worst_case_seconds: 10,
  /** The host's timeout for one run: the budget and one evaluation's worst case fit inside it. */
  run_allowance_seconds: 60,
  /** `CAP-17`. `record_metric_evaluation`'s per-principal limit, the default for an `external` write. */
  record_limit: 30,
  /** The window that limit counts over. */
  limit_window_seconds: 60,
  /** What a subscription's next evaluation stays clear of that window by; at least the jitter (`ARCH-22b`). */
  margin_seconds: 15,
  /**
   * The denials and failures one run records under the service principal,
   * whose one bucket every subscriber's share: two runs fit in one window, so
   * both together stay under the limit. The rest stay due.
   */
  service_records_per_run: 15,
  /**
   * A failed run's backoff, the notification drain's curve (`NTF-08a`): the
   * due read skips a row until `failed_at` plus base × 2^(attempts − 1),
   * capped at the max, so a row that always fails takes its subscriber's
   * turn once a backoff, not every tick (`ARCH-22k`).
   */
  failure_backoff_base_seconds: 60,
  failure_backoff_max_seconds: 3600,
});

/** The wait after a subscription's `attempt`-th failed run before the due read offers it again. */
export function metricFailureBackoffSeconds(
  attempt: number,
  settings: Pick<MetricEvaluationSettings, "failure_backoff_base_seconds" | "failure_backoff_max_seconds"> = METRIC_EVALUATION,
): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 30));
  return Math.min(settings.failure_backoff_base_seconds * 2 ** exponent, settings.failure_backoff_max_seconds);
}

export type MetricEvaluationSettings = {
  -readonly [K in Exclude<keyof typeof METRIC_EVALUATION, "job" | "due_capability">]: number;
};

/** One due subscription as the due read returns it: runtime-pg's `DueMetricSubscription`. */
export interface DueMetricSubscriptionRow {
  readonly subscription: MetricSubscriptionRecord;
  /** The scheduled fire time the run is for. */
  readonly fire_at: string;
  /** `IDN-07`: who subscribed, the chain's correlation id and the scopes checked. */
  readonly principal_sub: string;
  readonly correlation_id: string;
  readonly scopes: readonly string[];
}

/** The due read on the capability's unit, under the bypass: runtime-pg's `readDueMetricSubscriptions` bound to its config. */
export type ReadDueMetricSubscriptions = (
  tx: UnitHandle,
  options: { readonly at: Date; readonly limit: number; readonly backoff: MetricFailureBackoff },
) => Promise<readonly DueMetricSubscriptionRow[]>;

/** The failed-run backoff the due read applies: `metricFailureBackoffSeconds`'s curve. */
export interface MetricFailureBackoff {
  readonly base_seconds: number;
  readonly max_seconds: number;
}

const Due = z.object({
  subscription_id: z.uuid(),
  subscriber_sub: z.string(),
  metric: z.string(),
  input: z.record(z.string(), MetricSubscriptionInputValueSchema),
  time_zone: z.string(),
  fire_at: z.iso.datetime({ offset: true }),
  attempt_count: z.number().int().nonnegative(),
  correlation_id: z.string(),
  scopes: z.array(z.string()),
});
export type DueMetricSubscription = z.infer<typeof Due>;

const DueOutput = z.object({ due: z.array(Due).max(METRIC_EVALUATION.batch) });

export interface DefineDueMetricSubscriptionsOptions {
  readonly registry: Registry;
  /** The subscriptions' one scope, which the job's service principal holds with the visibility bypass. */
  readonly scope: string;
  readonly read: ReadDueMetricSubscriptions;
  /**
   * The failed-run backoff the read applies; default `METRIC_EVALUATION`'s two
   * constants. Pass the job's own `failure_backoff_*` settings where they are
   * shortened (`MetricEvaluationJobDeps.settings`), so the read skips a failed
   * row on the curve the job runs (`ARCH-22k`).
   */
  readonly backoff?: MetricFailureBackoff;
  readonly now?: () => Date;
}

/**
 * Registers `list_due_metric_subscriptions`, the evaluation job's read. It
 * reads every subscriber's rows, so it answers only a caller holding the
 * visibility bypass (`AUTHZ-13`) and refuses any other, even on a unit whose
 * policy would hide the rows.
 */
export function defineDueMetricSubscriptions(
  options: DefineDueMetricSubscriptionsOptions,
): RegisteredCapability<z.ZodObject<Record<string, never>>, typeof DueOutput> {
  const now = options.now ?? (() => new Date());
  if (typeof options.read !== "function") {
    throw new Error("defineDueMetricSubscriptions: read is the app's due read (readDueMetricSubscriptions).");
  }
  return defineBuilt({
    name: METRIC_EVALUATION.due_capability,
    title: "List due metric subscriptions",
    summary: "List the metric subscriptions due for evaluation, in turns by subscriber, oldest first. For the evaluation job.",
    required_scope: options.scope,
    visibility: { owner: "subscriber_sub", list: true },
    side_effects: ["read"],
    data_class: "internal",
    resource_type: METRIC_SUBSCRIPTION_RESOURCE_TYPE,
    surfaces: ["job"],
    failure_states: [{ code: "forbidden", status: 403, when: "the caller does not hold the visibility bypass" }],
    input: z.strictObject({}),
    output: DueOutput,
    handler: async (_input, ctx) => {
      if (ctx.visible(METRIC_SUBSCRIPTION_RESOURCE_TYPE)?.bypass !== true) {
        throw new Forbidden("missing_scope", "Only the evaluation job, holding the visibility bypass, reads what is due.");
      }
      const rows = await options.read({ handle: ctx.db }, {
        at: now(),
        limit: METRIC_EVALUATION.batch,
        backoff: options.backoff ?? {
          base_seconds: METRIC_EVALUATION.failure_backoff_base_seconds,
          max_seconds: METRIC_EVALUATION.failure_backoff_max_seconds,
        },
      });
      return {
        due: rows.map((row) => ({
          subscription_id: row.subscription.id,
          subscriber_sub: row.subscription.subscriber_sub,
          metric: row.subscription.metric,
          input: row.subscription.input,
          time_zone: row.subscription.time_zone,
          fire_at: row.fire_at,
          attempt_count: row.subscription.attempt_count,
          correlation_id: row.correlation_id,
          scopes: [...row.scopes],
        })),
      };
    },
  }, options.registry);
}

/** What the kernel answered an exchange: the delegated context, or the refusal that is a denial. */
export type MetricEvaluationGrant =
  | { readonly granted: AuthzContext }
  | { readonly refused: Exclude<MetricDenialReason, "scope_lost" | "input_refused"> };

/**
 * `IDN-04`. Exchanges for a consent-founded delegated token for `act_sub`
 * asking for `scopes`, verified into the context the run invokes under. A
 * refusal for missing or revoked consent, or a deactivated subject, resolves
 * `refused`; anything else (no answer, a 5xx) throws.
 */
export type MetricEvaluationExchange = (request: {
  readonly act_sub: string;
  readonly scopes: readonly string[];
  readonly correlation_id: string;
}) => Promise<MetricEvaluationGrant>;

export interface MetricEvaluationJobDeps {
  registry: Registry;
  invoke: Invoke;
  exchange: MetricEvaluationExchange;
  logger: Logger;
  newCorrelationId: () => string;
  /** The run's `run_id`, also its invocations' `request_id`. */
  newRunId: () => string;
  now: () => Date;
  /** Tests may shorten them. */
  settings?: Partial<MetricEvaluationSettings>;
}

/** What one run did, by outcome; `left` is what the budget or the service's share left due. */
export interface MetricEvaluationRunReport {
  due: number;
  evaluated: number;
  /** Recorded nothing: another run had already recorded the fire time. */
  stale: number;
  denied: number;
  failed: number;
  deferred: number;
  left: number;
}

class EvaluationTimeout extends Error {
  readonly code = "timeout";
  constructor(what = "The exchange and the metric") {
    super(`${what} took longer than the job's deadline.`);
    this.name = "EvaluationTimeout";
  }
}

/** Rejects past `ms`; the timer never outlives the call (`ARCH-21a`). */
async function within<T>(ms: number, work: Promise<T>, what?: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Work abandoned at the deadline still settles; its rejection is not this call's.
  work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new EvaluationTimeout(what)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A refusal by the job's own per-principal limit (`ARCH-22c`). */
function ownLimitRefusal(err: unknown): RateLimited | undefined {
  return err instanceof RateLimited && err.own_limit ? err : undefined;
}

/**
 * `ARCH-22g`. An overlapping run holds the fire time's key, or recorded it
 * with other numbers: that run owns the fire time, and this one records nothing.
 */
function recordedElsewhere(err: unknown): boolean {
  return err instanceof Conflict && /^idempotency_(in_flight|key_reused):/.test(err.message);
}

/** The code a failure records in `last_error`: the record's own schema's shape. */
function failureCode(err: unknown): string {
  const code = err instanceof EvaluationTimeout ? err.code : codeFor(err);
  return /^[a-z][a-z0-9_.]*$/.test(code) ? code.slice(0, 64) : "internal_error";
}

const MetricNumbers = z.object({ value: z.number().nullable(), previous: z.number().nullable() });

type Settled =
  | { readonly kind: "evaluated" | "stale" }
  | { readonly kind: "denied"; readonly reason: MetricDenialReason }
  | { readonly kind: "failed"; readonly error: unknown }
  | { readonly kind: "deferred"; readonly refusal: RateLimited };

/**
 * One scheduled run under `service`, the job's service principal holding the
 * subscriptions' scope and the app's visibility bypass. Resolves with the
 * run's report. A run where any evaluation failed rejects with
 * `JobStepsFailed` after `job_failed`, so a partial run never reads as a
 * clean one; one with deferrals and no failure rejects with the limiter's
 * `RateLimited` after `job_deferred` (`OBS-05g`).
 */
export async function runMetricEvaluations(service: AuthzContext, deps: MetricEvaluationJobDeps): Promise<MetricEvaluationRunReport> {
  const settings = { ...METRIC_EVALUATION, ...deps.settings };
  const job = METRIC_EVALUATION.job;
  const run_id = deps.newRunId();
  const started = deps.now().getTime();
  const elapsed = () => deps.now().getTime() - started;
  const report: MetricEvaluationRunReport = { due: 0, evaluated: 0, stale: 0, denied: 0, failed: 0, deferred: 0, left: 0 };
  let deferral: RateLimited | undefined;
  let serviceRecords = 0;
  deps.logger.internal("job_started", { job, run_id });

  const meta = (correlation_id: string, idempotency_key?: string): InvocationMeta => ({
    correlation_id,
    request_id: run_id,
    surface: "job",
    ...(idempotency_key === undefined ? {} : { idempotency_key }),
  });
  const offered = (name: string): RegisteredCapability => {
    const cap = deps.registry.find("job", name);
    if (cap === undefined) throw new NotFound("job capability", name);
    return cap;
  };
  const finish = (event: "job_finished" | "job_failed" | "job_deferred", extra: Record<string, string | number> = {}) => {
    deps.logger.internal(event, { job, run_id, ...report, duration_ms: elapsed(), ...extra });
  };

  let due: DueMetricSubscription[];
  try {
    const listed = await deps.invoke(offered(METRIC_EVALUATION.due_capability), {}, service, meta(deps.newCorrelationId()));
    due = DueOutput.parse(listed).due;
  } catch (err) {
    const refusal = ownLimitRefusal(err);
    if (refusal !== undefined) {
      finish("job_deferred", { error_code: codeFor(err), retry_after_seconds: refusal.retry_after_seconds });
      throw err;
    }
    finish("job_failed", { status: statusFor(err), error_code: codeFor(err), ...errorLogFields(err) });
    throw err;
  }
  report.due = due.length;

  /** The record under the service principal: a denial or a failure, within its share of the service's bucket. */
  const recordAsService = async (item: DueMetricSubscription, outcome: MetricEvaluationOutcome, key: string): Promise<void> => {
    if (serviceRecords >= settings.service_records_per_run) {
      throw new RateLimited("The run's share of the service principal's limit is spent.", settings.limit_window_seconds, true);
    }
    serviceRecords += 1;
    await within(settings.record_worst_case_seconds * 1000, deps.invoke(
      offered("record_metric_evaluation"),
      { subscription_id: item.subscription_id, fire_at: item.fire_at, outcome },
      service,
      meta(item.correlation_id, key),
    ), "The record");
  };

  const evaluate = async (item: DueMetricSubscription): Promise<Settled> => {
    const record = offered("record_metric_evaluation");
    const key = metricEvaluationKey(item.subscription_id, item.fire_at);
    let numbers: z.infer<typeof MetricNumbers>;
    let delegated: AuthzContext;
    try {
      const metric = offered(item.metric);
      const fetched = await within(settings.evaluation_timeout_seconds * 1000, (async () => {
        const grant = await deps.exchange({ act_sub: item.subscriber_sub, scopes: item.scopes, correlation_id: item.correlation_id });
        if ("refused" in grant) return grant;
        // `IDN-04`: the run acts for the subscriber, never anyone the exchange might have named instead.
        if (grant.granted.acting_for.sub !== item.subscriber_sub) {
          throw new Forbidden("out_of_scope", "The delegated token acts for someone other than the subscriber.");
        }
        const input = metricSubscriptionInput({ input: item.input, time_zone: item.time_zone }, new Date(item.fire_at));
        const out = await deps.invoke(metric, input, grant.granted, meta(item.correlation_id));
        return { ctx: grant.granted, numbers: MetricNumbers.parse(out) };
      })());
      if ("refused" in fetched) return { kind: "denied", reason: fetched.refused };
      delegated = fetched.ctx;
      numbers = fetched.numbers;
    } catch (err) {
      // The metric refused the stored input: no later run can answer it, so it is a denial, not a failure to retry.
      if (err instanceof InvalidInput) return { kind: "denied", reason: "input_refused" };
      return settle(err);
    }
    try {
      const recorded = await within(settings.record_worst_case_seconds * 1000, deps.invoke(
        record,
        { subscription_id: item.subscription_id, fire_at: item.fire_at, outcome: { kind: "result", ...numbers } },
        delegated,
        meta(item.correlation_id, key),
      ), "The record");
      return { kind: (recorded as { recorded: boolean }).recorded ? "evaluated" : "stale" };
    } catch (err) {
      return settle(err);
    }
  };

  /** A denied call is the subscriber's lost scope; the job's own limit defers; another run's key is that run's; anything else failed. */
  const settle = (err: unknown): Settled => {
    const refusal = ownLimitRefusal(err);
    if (refusal !== undefined) return { kind: "deferred", refusal };
    if (recordedElsewhere(err)) return { kind: "stale" };
    if (err instanceof Forbidden && err.reason === "missing_scope") return { kind: "denied", reason: "scope_lost" };
    return { kind: "failed", error: err };
  };

  /** Counts what one item came to, and logs a failure or a deferral (`OBS-05g`). */
  const tally = (item: DueMetricSubscription, settled: Settled): void => {
    report[settled.kind] += 1;
    if (settled.kind === "failed") {
      deps.logger.internal("job_step_failed", {
        job,
        step: "evaluate",
        run_id,
        correlation_id: item.correlation_id,
        error_code: codeFor(settled.error),
        ...errorLogFields(settled.error),
      });
    } else if (settled.kind === "deferred") {
      deferral ??= settled.refusal;
      deps.logger.internal("job_step_deferred", {
        job,
        step: "evaluate",
        run_id,
        correlation_id: item.correlation_id,
        error_code: codeFor(settled.refusal),
        retry_after_seconds: settled.refusal.retry_after_seconds,
      });
    }
  };

  /** Records a denial or a failure under the service principal; what the item came to. */
  const recordOutcome = async (item: DueMetricSubscription, settled: Settled): Promise<Settled> => {
    try {
      if (settled.kind === "denied") {
        await recordAsService(item, { kind: "denied", reason: settled.reason }, metricEvaluationKey(item.subscription_id, item.fire_at));
      } else if (settled.kind === "failed") {
        const attempt = item.attempt_count + 1;
        await recordAsService(
          item,
          { kind: "failed", code: failureCode(settled.error), attempt },
          metricEvaluationFailureKey(item.subscription_id, item.fire_at, attempt),
        );
      }
      return settled;
    } catch (err) {
      const refusal = ownLimitRefusal(err);
      // A failure whose record is deferred is still the run's failure, logged with its own error (`OBS-05g`).
      if (settled.kind === "failed" && refusal !== undefined) return settled;
      if (refusal !== undefined) return { kind: "deferred", refusal };
      return recordedElsewhere(err) ? { kind: "stale" } : { kind: "failed", error: err };
    }
  };

  // Denials are recorded as they are met, failures once every evaluation has run: a denial ends its
  // subscription, so the service's share goes to it before a failure that stays due either way.
  const failures: [DueMetricSubscription, Settled][] = [];
  for (const [index, item] of due.entries()) {
    if (elapsed() >= settings.run_budget_seconds * 1000) {
      report.left = due.length - index;
      break;
    }
    const settled = await evaluate(item);
    if (settled.kind === "failed") failures.push([item, settled]);
    else tally(item, await recordOutcome(item, settled));
  }
  // A failure's record starts only while one record's deadline still fits the run's allowance (`ARCH-22e`);
  // one that does not is still the run's failure, and its row stays due without a backoff.
  const recordable = () => elapsed() + settings.record_worst_case_seconds * 1000 <= settings.run_allowance_seconds * 1000;
  for (const [item, settled] of failures) {
    tally(item, recordable() ? await recordOutcome(item, settled) : settled);
  }

  if (report.failed > 0) {
    finish("job_failed");
    throw new JobStepsFailed(job, report.failed, report.left);
  }
  if (deferral !== undefined) {
    finish("job_deferred", { error_code: codeFor(deferral), retry_after_seconds: deferral.retry_after_seconds });
    throw deferral;
  }
  finish("job_finished");
  return report;
}

/** `ARCH-22b`. The runs one limit window can hold: consecutive runs come as close as the period less the jitter. */
export function metricEvaluationRunsPerWindow(settings: Pick<MetricEvaluationSettings, "period_seconds" | "jitter_seconds" | "limit_window_seconds">): number {
  return Math.floor(settings.limit_window_seconds / (settings.period_seconds - settings.jitter_seconds)) + 1;
}
