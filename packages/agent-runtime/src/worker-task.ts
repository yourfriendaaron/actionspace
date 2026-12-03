/**
 * Worker tasks (`IDN-14e`): an agent task, the orchestrator, starts a worker
 * task through `start_worker_task`, an app capability under
 * `<app>:agent_tasks.delegate`. Its handler asks the kernel for the worker's
 * envelope (`open_worker_envelope`), narrowed from the orchestrator's; the
 * agent-task workflow then starts the worker as a Temporal child workflow of
 * the same type that ends with its orchestrator, and the worker's end comes
 * back as the act's result.
 *
 * Depth is 1: a worker's act is refused here, and the kernel refuses a
 * worker's envelope as a parent. Fan-out is at most 10 per orchestrator: the
 * workflow refuses an 11th before it acts, and the kernel refuses it too.
 */
import type { z as Zod } from "zod";
import { BoundedJsonObject, Conflict, DomainError, Forbidden, policiesOf } from "@yourfriendaaron/capability";
import type { AdmissionRegistry, Capability, DeclaredReadSet, EnvelopePort, WorkerEntryAsk } from "@yourfriendaaron/capability";
import { AGENT_RUNTIME_NAMES } from "./names.js";
import type { StartedWorker } from "./worker-limits.js";

/** The worker's task id: its orchestrator's act's business operation, so a retried act names the same worker. */
export function workerTaskIdOf(operation_id: string): string {
  return `${operation_id}:worker`;
}

/**
 * The `start_worker_task` capability. `z` is the app's own zod; `envelope`
 * its kernel envelope port, which opens the worker's envelope.
 */
export function defineStartWorkerTask(args: {
  z: typeof Zod;
  app: string;
  envelope: Pick<EnvelopePort, "openWorker" | "introspect">;
  /** The app's registry, read at each call: an asked entry's bounds are held to its capability's `compare` before the kernel is asked. */
  registry: AdmissionRegistry;
}): Capability<
  Zod.ZodType<{
    plan: string;
    capabilities?: string[] | undefined;
    read_set?: DeclaredReadSet | undefined;
    allowance?: { currency: string; limit_micro: number } | undefined;
    entries?: WorkerEntryAsk[] | undefined;
  }>,
  Zod.ZodType<StartedWorker>
> {
  const { z, app } = args;
  const name = AGENT_RUNTIME_NAMES.worker_task_capability;
  const qualified = z.string().max(128).regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/);
  const readSet = z.strictObject({
    resource_types: z.array(qualified).max(64),
    data_classes: z.array(z.enum(["public", "internal", "confidential", "restricted"])).max(4),
  });
  const input = z.strictObject({
    /** What the worker is asked to do: recorded as its plan. */
    plan: z.string().min(1).max(2000),
    capabilities: z.array(qualified).min(1).max(256).optional(),
    read_set: readSet.optional(),
    allowance: z.strictObject({ currency: z.string().max(3).regex(/^[A-Z]{3}$/), limit_micro: z.number().int().nonnegative() }).optional(),
    /** Mandated: entries the worker keeps, narrowed to tighter bounds or fewer of the orchestrator's targets. */
    entries: z
      .array(
        z.strictObject({
          capability: qualified,
          bounds: BoundedJsonObject.optional(),
          targets: z.array(z.strictObject({ resource_type: qualified, id: z.string().min(1).max(200) })).max(256).optional(),
        }),
      )
      .max(64)
      .optional(),
  });
  const output = z.object({
    worker_task_id: z.string().max(200),
    envelope_id: z.string().max(64),
    capabilities: z.array(z.string().max(128)).max(256),
    read_set: readSet,
    exp: z.number().int(),
  });
  /**
   * Each asked entry with bounds: a capability of this app declaring a
   * `compare` (read from the registry at the call, so one registered later
   * counts), narrower or equal to the orchestrator's entry, else `422`; the
   * bounds of any other capability have no compare to judge them, and are
   * refused. The kernel then merges, checks structurally and against the
   * stored bounds schema (`IDN-14e`).
   */
  const holdToCompare = async (entries: readonly WorkerEntryAsk[], envelope_id: string, correlation_id: string): Promise<void> => {
    const prefix = `${app}.`;
    const judged = entries.filter((entry) => entry.bounds !== undefined);
    if (judged.length === 0) return;
    const policies = policiesOf(args.registry);
    const parent = await args.envelope.introspect({ envelope_id, correlation_id });
    for (const entry of judged) {
      const held = parent.entries?.find((one) => one.capability === entry.capability);
      const policy = entry.capability.startsWith(prefix) ? policies(entry.capability.slice(prefix.length)) : undefined;
      const comparison = held === undefined || policy === undefined || entry.bounds === undefined ? "wider" : policy.compare(held.bounds, entry.bounds);
      if (comparison !== "narrower" && comparison !== "equal") {
        throw new DomainError({ code: "invalid_input", status: 422, detail: `The worker's bounds for ${entry.capability} reach past its orchestrator's.` });
      }
    }
  };
  const capability: Capability<typeof input, typeof output> = {
    name,
    title: "Start a worker task",
    summary:
      "Starts a worker task for part of this task's work, under an authority envelope no wider than this task's; the worker's result comes back when it ends.",
    required_scope: `${app}:${AGENT_RUNTIME_NAMES.worker_task_scope_action}`,
    side_effects: ["write"],
    audit_action: `${app}.${name}`,
    data_class: "internal",
    resource_type: `${app}.${AGENT_RUNTIME_NAMES.worker_task_resource}`,
    // The worker is a new task, not a target record: no lease (`CAP-32`).
    resource_id: ({ output: started }) => started.worker_task_id,
    surfaces: ["job"],
    idempotency: "key",
    concurrency: { none: true, reason: "each worker is a new task; a retried act replays its stored answer" },
    reversal: { none: true, reason: "a started worker ends with its orchestrator, or a person stops it" },
    failure_states: [
      { code: "forbidden", status: 403, when: "The caller is no agent task." },
      { code: "conflict", status: 409, when: "The caller is itself a worker task, or its orchestrator already started 10 (depth 1, fan-out 10)." },
      { code: "invalid_input", status: 422, when: "A capability, read set, allowance or entry asked reaches past the orchestrator's, or an entry's bounds are not narrower or equal by its capability's compare." },
    ],
    input,
    output,
    handler: async (asked, ctx) => {
      const task = ctx.agent_task;
      if (task === undefined || ctx.envelope_id === undefined || ctx.idempotency_key === undefined) {
        throw new Forbidden("out_of_scope", "Only an agent task starts a worker task.");
      }
      if (task.parent_task_id !== undefined) {
        throw new Conflict("worker_cannot_delegate", "A worker task starts no task: depth is 1.");
      }
      if (args.envelope.openWorker === undefined) throw new Forbidden("other", "The app's envelope port opens no worker envelope.");
      if (asked.entries !== undefined) await holdToCompare(asked.entries, ctx.envelope_id, ctx.correlation_id);
      const worker_task_id = workerTaskIdOf(ctx.idempotency_key);
      const opened = await args.envelope.openWorker({
        parent_envelope_id: ctx.envelope_id,
        task_id: worker_task_id,
        orchestrator_task_id: task.task_id,
        ...(asked.capabilities === undefined ? {} : { capabilities: asked.capabilities }),
        ...(asked.read_set === undefined ? {} : { read_set: asked.read_set }),
        ...(asked.allowance === undefined ? {} : { allowance: asked.allowance }),
        ...(asked.entries === undefined ? {} : { entries: asked.entries }),
        correlation_id: ctx.correlation_id,
      });
      ctx.auditExtra(`${app}.worker_envelope_id`, opened.envelope_id);
      return {
        worker_task_id,
        envelope_id: opened.envelope_id,
        capabilities: [...opened.capabilities],
        read_set: { resource_types: [...opened.read_set.resource_types], data_classes: [...opened.read_set.data_classes] },
        exp: opened.exp,
      };
    },
  };
  return capability;
}
