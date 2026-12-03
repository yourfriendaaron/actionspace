/**
 * The example's tick (`ARCH-21`): the host calls it once a minute, and it runs
 * the app's two scheduled jobs in order, each under its own service
 * principal.
 *
 * 1. `evaluate_metric_subscriptions` (`runMetricEvaluations`), under the
 *    evaluation service holding the subscriptions' scope and the visibility
 *    bypass: each due subscription is evaluated as its subscriber, through
 *    the kernel's consent-founded exchange (`exchange.ts`), and
 *    `record_metric_evaluation` stages the notice it owes.
 * 2. `deliver_notifications`, under the drain service: the notices staged so
 *    far go to the message provider, which is the capture provider locally
 *    and in tests (`NTF-11`).
 *
 * Running them in that order means a notice staged in a tick is sent in the
 * same tick. A failed job does not stop the next one: the tick runs both and
 * rejects afterwards with the first failure, so a broken evaluation never
 * holds back a notice already owed.
 */
import { z } from "zod";
import {
  METRIC_EVALUATION,
  METRIC_NOTIFICATION_KINDS,
  NOTIFICATION_DRAIN,
  createNotificationDrain,
  resourceTypes,
  runJob,
  runMetricEvaluations,
} from "../../index.js";
import type {
  AddressLookup,
  AuthzContext,
  Invoke,
  Logger,
  MessageProvider,
  MetricEvaluationExchange,
  MetricEvaluationRunReport,
  MetricEvaluationSettings,
  NotificationDrainSettings,
  NotificationDrainStore,
  RegisteredCapability,
  Registry,
} from "../../index.js";
import { DELIVER_SCOPE } from "../invoice-approval/jobs/deliver-notifications.js";

/** Every kind the app declares: the four a metric subscription stages. The drain renders the same objects. */
export const METRICS_NOTIFICATION_KINDS = Object.freeze(Object.values(METRIC_NOTIFICATION_KINDS));

export interface DeliverMetricNotificationsDeps {
  store: NotificationDrainStore;
  provider: MessageProvider;
  addresses: AddressLookup;
  /** The app's configured origin, the base of every link (`NTF-05`). */
  origin: string;
  logger: Logger;
  now: () => Date;
  /** Tests may shorten them (`NTF-11`). */
  settings?: Partial<NotificationDrainSettings>;
}

const DeliverOutput = z.object({
  sent: z.number().int().nonnegative(),
  oldest_owed_seconds: z.number().nonnegative(),
});

/**
 * Registers `deliver_notifications` over the four metric kinds. The run's
 * counts land on its one audit row (`CONN-07`); no address or body reaches a
 * row or a line (`NTF-10`).
 */
export function defineDeliverMetricNotifications(
  registry: Registry,
  deps: DeliverMetricNotificationsDeps,
): RegisteredCapability<z.ZodObject<Record<string, never>>, typeof DeliverOutput> {
  const drain = createNotificationDrain({ ...deps, kinds: METRICS_NOTIFICATION_KINDS });
  return registry.define({
    name: NOTIFICATION_DRAIN.job,
    title: "Deliver notifications",
    summary: "Deliver the staged notifications that are due.",
    required_scope: DELIVER_SCOPE,
    side_effects: ["write", "external"],
    audit_action: "notifications.deliver_notifications",
    data_class: "internal",
    resource_type: resourceTypes("notifications", "notification").notification,
    surfaces: ["job"],
    failure_states: [],
    input: z.strictObject({}),
    output: DeliverOutput,
    handler: async (_input, ctx) => {
      const report = await drain({
        correlation_id: ctx.correlation_id,
        auditExtra: (key, value) => {
          ctx.auditExtra(key, value);
        },
      });
      return { sent: report.sent, oldest_owed_seconds: report.oldest_owed_seconds };
    },
  });
}

/** One job of the tick, in the shape `@yourfriendaaron/dev-stack`'s `runSchedules` takes. */
export interface MetricsScheduledJob {
  readonly name: string;
  /** The host's schedule expression. */
  readonly cadence: string;
  readonly run: () => Promise<unknown>;
}

export interface MetricsTickDeps {
  registry: Registry;
  invoke: Invoke;
  /** The kernel's `act_sub` exchange (`createKernelExchange`). */
  exchange: MetricEvaluationExchange;
  /** The evaluation service: `METRIC_SUBSCRIPTION_SCOPE` and the visibility bypass. */
  evaluator: AuthzContext;
  /** The drain service: `DELIVER_SCOPE`. */
  deliverer: AuthzContext;
  logger: Logger;
  newCorrelationId: () => string;
  newRunId: () => string;
  now: () => Date;
  /** Tests may shorten the evaluation's limits. */
  evaluation?: Partial<MetricEvaluationSettings>;
}

const every = (seconds: number): string => `rate(${String(seconds)} seconds)`;

/** The tick's jobs, in the order it runs them. */
export function metricsSchedules(deps: MetricsTickDeps): readonly MetricsScheduledJob[] {
  return [
    {
      name: METRIC_EVALUATION.job,
      cadence: every(METRIC_EVALUATION.period_seconds),
      run: () =>
        runMetricEvaluations(deps.evaluator, {
          registry: deps.registry,
          invoke: deps.invoke,
          exchange: deps.exchange,
          logger: deps.logger,
          newCorrelationId: deps.newCorrelationId,
          newRunId: deps.newRunId,
          now: deps.now,
          ...(deps.evaluation === undefined ? {} : { settings: deps.evaluation }),
        }),
    },
    {
      name: NOTIFICATION_DRAIN.job,
      cadence: every(NOTIFICATION_DRAIN.period_seconds),
      run: () =>
        runJob(
          // A schedule starts the chain: no enqueuer, so a fresh id (`IDN-07`).
          { capability: NOTIFICATION_DRAIN.job, input: {}, ctx: deps.deliverer, correlation_id: deps.newCorrelationId() },
          {
            registry: deps.registry,
            invoke: deps.invoke,
            newCorrelationId: deps.newCorrelationId,
            newRequestId: deps.newRunId,
            logger: deps.logger,
            now: deps.now,
          },
        ),
    },
  ];
}

/** What one tick did: the evaluation's report and the drain's counts, where each finished. */
export interface MetricsTickReport {
  evaluation?: MetricEvaluationRunReport;
  delivery?: z.infer<typeof DeliverOutput>;
}

/** Runs one tick: every job in order, then rejects with the first failure, if any. */
export async function runMetricsTick(deps: MetricsTickDeps): Promise<MetricsTickReport> {
  const [evaluate, deliver] = metricsSchedules(deps) as [MetricsScheduledJob, MetricsScheduledJob];
  const report: MetricsTickReport = {};
  const failures: unknown[] = [];
  try {
    report.evaluation = (await evaluate.run()) as MetricEvaluationRunReport;
  } catch (err) {
    failures.push(err);
  }
  try {
    report.delivery = (await deliver.run()) as z.infer<typeof DeliverOutput>;
  } catch (err) {
    failures.push(err);
  }
  if (failures.length > 0) throw failures[0];
  return report;
}
