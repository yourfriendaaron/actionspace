/**
 * The trigger drain (`ARCH-22`): a scheduled run that takes the recorded,
 * undispatched triggers oldest first, routes each to its agent task, and
 * starts that task with the trigger or signals it if it runs. The engine
 * being unreachable only delays starts: the trigger stays recorded with its
 * attempt counted (`ARCH-24`), the run stops, and the next run starts it.
 * Given the app's timer store, a run first turns every due timer into its
 * trigger, so the tick that finds a timer due starts its task.
 *
 * Each trigger reaches at most one agent task: the route names the task id,
 * which is the workflow id, so a drain that runs again after a crash signals
 * the same task, and the task drops a trigger id it has already taken. A
 * task that has ended is not started again (`closed`).
 */
import { WorkflowExecutionAlreadyStartedError, isGrpcServiceError } from "@temporalio/client";
import type { Client } from "@temporalio/client";
import { createReconciliationDrain } from "@yourfriendaaron/capability";
import type { Capability, Logger, ReconciliationDrainDeps } from "@yourfriendaaron/capability";
import type { z as Zod } from "zod";
import { AGENT_RUNTIME_NAMES } from "./names.js";
import { fireDueTimers, triggerRef } from "./triggers.js";
import type { TimerStore, TriggerRecord, TriggerStore } from "./triggers.js";
import type { AgentTaskSpec, TriggerRef } from "./types.js";

/** The engine could not be reached: nothing about the task changed. */
export class EngineUnreachable extends Error {
  constructor(cause?: unknown) {
    super("The agent-task engine cannot be reached.", { cause });
    this.name = "EngineUnreachable";
  }
}

export interface AgentTaskStarter {
  /**
   * Starts the task with its trigger, or signals the trigger to it while it
   * runs. Answers `closed` when the task already ended. Throws
   * `EngineUnreachable` when the engine cannot be reached.
   */
  startOrSignal(args: { spec: AgentTaskSpec; trigger: TriggerRef }): Promise<"started_or_signalled" | "closed">;
}

/** The deadline of one start inside the drain's run (`ARCH-21b`). */
export const START_DEADLINE_MS = 5_000;

/** gRPC `UNAVAILABLE`, `DEADLINE_EXCEEDED`: the engine did not answer. */
const UNREACHABLE_CODES = new Set([14, 4]);

/** The Temporal starter: `signalWithStart` on the task id, refusing to start an ended one again. */
export function createTemporalTaskStarter(args: { client: Client; taskQueue?: string; deadlineMs?: number }): AgentTaskStarter {
  const taskQueue = args.taskQueue ?? AGENT_RUNTIME_NAMES.task_queue;
  const deadlineMs = args.deadlineMs ?? START_DEADLINE_MS;
  return {
    async startOrSignal({ spec, trigger }) {
      try {
        await args.client.withDeadline(Date.now() + deadlineMs, () =>
          args.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
            workflowId: spec.task_id,
            taskQueue,
            args: [spec],
            signal: AGENT_RUNTIME_NAMES.signal_trigger,
            signalArgs: [trigger],
            workflowIdReusePolicy: "REJECT_DUPLICATE",
          }),
        );
        return "started_or_signalled";
      } catch (err) {
        if (err instanceof WorkflowExecutionAlreadyStartedError) return "closed";
        if (isGrpcServiceError(err) && UNREACHABLE_CODES.has(err.code)) throw new EngineUnreachable(err);
        const cause = (err as { cause?: unknown } | null)?.cause;
        if (isGrpcServiceError(cause) && UNREACHABLE_CODES.has(cause.code)) throw new EngineUnreachable(err);
        throw err;
      }
    },
  };
}

/** The app's routing: the agent task a trigger starts or resumes, or `null` for none. */
export type TriggerRoute = (trigger: TriggerRecord) => Promise<AgentTaskSpec | null>;

export interface DrainDeps {
  readonly store: TriggerStore;
  readonly starter: AgentTaskStarter;
  readonly route: TriggerRoute;
  readonly logger: Logger;
  /** The app's armed timers: each run first records a trigger for every timer due (`fireDueTimers`). */
  readonly timers?: TimerStore;
  readonly now?: () => Date;
  /** Triggers one run takes. Default 100. */
  readonly limit?: number;
}

export interface DrainResult {
  dispatched: number;
  ignored: number;
  /** Left pending because the engine could not be reached. */
  deferred: number;
  failed: number;
}

export async function drainTriggers(deps: DrainDeps): Promise<DrainResult> {
  const now = deps.now ?? (() => new Date());
  const result: DrainResult = { dispatched: 0, ignored: 0, deferred: 0, failed: 0 };
  if (deps.timers !== undefined) await fireDueTimers({ timers: deps.timers, triggers: deps.store, logger: deps.logger, now });
  const due = await deps.store.pending({ limit: deps.limit ?? 100 });
  for (const [index, trigger] of due.entries()) {
    const ids = { trigger_id: trigger.trigger_id, correlation_id: trigger.correlation_id };
    let spec: AgentTaskSpec | null = null;
    try {
      spec = await deps.route(trigger);
      if (spec === null) {
        await deps.store.markDispatched({ trigger_id: trigger.trigger_id, task_id: null, at: now() });
        deps.logger.internal("agent_trigger_ignored", ids);
        result.ignored += 1;
        continue;
      }
      const outcome = await deps.starter.startOrSignal({ spec, trigger: triggerRef(trigger) });
      await deps.store.markDispatched({ trigger_id: trigger.trigger_id, task_id: spec.task_id, at: now() });
      deps.logger.internal("agent_trigger_dispatched", { ...ids, task_id: spec.task_id, outcome });
      result.dispatched += 1;
    } catch (err) {
      const task_id = spec?.task_id ?? "";
      if (err instanceof EngineUnreachable) {
        await deps.store.markFailed({ trigger_id: trigger.trigger_id, error: "engine_unreachable", at: now() });
        deps.logger.internal("agent_trigger_deferred", { ...ids, task_id });
        // The rest stay recorded for the next run: the engine is down for them too.
        result.deferred += due.length - index;
        break;
      }
      await deps.store.markFailed({ trigger_id: trigger.trigger_id, error: err instanceof Error ? err.name : "unknown", at: now() });
      deps.logger.internal("agent_trigger_failed", { ...ids, task_id, error_name: err instanceof Error ? err.name : "unknown" });
      result.failed += 1;
    }
  }
  deps.logger.internal("agent_trigger_drain_finished", { ...result });
  return result;
}

/**
 * The reconciliation drain's capability (`CONN-19`, `ARCH-22`, `ARCH-23`):
 * `reconcile_effect`, under `<app>:effects.reconcile`, which the app's tick
 * invokes under its service principal. Each run asks the provider for every
 * indeterminate effect due an ask and settles or releases its reservation
 * (`createReconciliationDrain` in `@yourfriendaaron/capability`); its counts
 * land on the run's one audit row. `z` is the app's own zod.
 */
export function defineReconcileEffect(args: {
  z: typeof Zod;
  app: string;
  drain: ReconciliationDrainDeps;
}): Capability<
  Zod.ZodType<Record<string, never>>,
  Zod.ZodType<{ claimed: number; sent: number; failed: number; unknown: number; unresolved: number }>
> {
  const { z, app } = args;
  const name = AGENT_RUNTIME_NAMES.reconcile_effect_capability;
  const run = createReconciliationDrain(args.drain);
  const input = z.strictObject({});
  const count = z.number().int().nonnegative();
  const output = z.object({ claimed: count, sent: count, failed: count, unknown: count, unresolved: count });
  const capability: Capability<typeof input, typeof output> = {
    name,
    title: "Reconcile indeterminate effects",
    summary:
      "Ask each provider for the outcome of the agent effects whose result went unobserved, and settle or release their reservations; one still unknown past its window goes to the grantor's inbox.",
    required_scope: `${app}:${AGENT_RUNTIME_NAMES.reconcile_effect_scope_action}`,
    side_effects: ["write", "external"],
    audit_action: `${app}.${name}`,
    data_class: "internal",
    resource_type: `${app}.${AGENT_RUNTIME_NAMES.reconcile_effect_resource}`,
    surfaces: ["job"],
    failure_states: [],
    input,
    output,
    handler: async (_input, ctx) => {
      const report = await run({ correlation_id: ctx.correlation_id });
      for (const key of ["claimed", "sent", "failed", "unknown", "unresolved", "unrecorded", "deferred"] as const) {
        ctx.auditExtra(`${app}.reconcile_${key}`, report[key]);
      }
      return { claimed: report.claimed, sent: report.sent, failed: report.failed, unknown: report.unknown, unresolved: report.unresolved };
    },
  };
  return capability;
}
