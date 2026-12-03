/**
 * The live view of one agent task, `read_agent_task`, under
 * `<app>:agent_tasks.read`: a projection of what the agent-task store already
 * holds, its steps, acts and model costs and the task row's state, polled by
 * the app's UI as rounds land. No model input or output is kept for it: a
 * step's summary is the line the activities wrote, never a transcript row.
 *
 * Who sees it is relationship-based and enforced by the pipeline
 * (`AUTHZ-10`): the task's requester, and the cloud agent's sponsor and
 * maintainer, snapshotted on the task's row when it started, so the app's
 * relation store resolves all three in its own database (`AUTHZ-11`). Anyone
 * else is answered `404`, never `403`. The requester sees each step's
 * summary; the sponsor and maintainer see the outline only (step kinds, tool
 * names, outcomes, counts, state and spend), because the summaries were
 * written from reads under the requester's visibility.
 */
import type { z as Zod } from "zod";
import { NotFound } from "@yourfriendaaron/capability";
import type { AgentTaskStatus, Capability, EnvelopeIntrospection, UnitHandle } from "@yourfriendaaron/capability";
import { AGENT_RUNTIME_NAMES } from "./names.js";
import type { AgentTaskSpec } from "./types.js";

/** The relations that admit a caller to an agent task's view, each a column of the task's row. */
export const AGENT_TASK_RELATIONS = {
  /** The task row's `requester_sub`: the person accountable for it. */
  requester: "requester",
  /** The row's `sponsor_sub`: the cloud agent's sponsor when the task started. */
  sponsor: "sponsor",
  /** The row's `maintainer_sub`: the cloud agent's maintainer when the task started. */
  maintainer: "maintainer",
} as const;

/**
 * The agent's people as the kernel answered its envelope, for the task spec
 * an app's trigger route builds: spread it in, and the task's row records
 * them at start. A kernel that answers neither leaves both absent, and the
 * task's view is then its requester's alone.
 */
export function agentPeopleOf(envelope: Pick<EnvelopeIntrospection, "sponsor_sub" | "maintainer_sub">): Pick<AgentTaskSpec, "sponsor_sub" | "maintainer_sub"> {
  return {
    ...(envelope.sponsor_sub === undefined ? {} : { sponsor_sub: envelope.sponsor_sub }),
    ...(envelope.maintainer_sub === undefined ? {} : { maintainer_sub: envelope.maintainer_sub }),
  };
}

type StepKind = "model" | "tool" | "wait" | "signal";
type ActOutcomeLabel = "done" | "staged" | "refused" | "held";

/** One agent task as the view reads it: the task row's state and requester, and its steps, acts and costs. */
export interface AgentTaskRecord {
  readonly task_id: string;
  readonly requester_sub: string;
  readonly status: AgentTaskStatus;
  /** By step number. */
  readonly steps: readonly { readonly step: number; readonly kind: StepKind; readonly summary: string }[];
  /** In the order they were recorded. */
  readonly acts: readonly { readonly operation_id: string; readonly capability: string; readonly outcome: ActOutcomeLabel }[];
  readonly costs: readonly { readonly amount_micro: number; readonly currency: string }[];
}

/**
 * What the view reads: `agent_tasks` for the state and requester, and
 * `agent_task_steps`, `agent_task_acts` and `agent_task_costs`, nothing else.
 * runtime-pg's `createPgAgentTaskView` is the PostgreSQL one.
 */
export interface AgentTaskViewReader {
  read(args: { task_id: string; unit: UnitHandle }): Promise<AgentTaskRecord | undefined>;
}

/** The view's answer. `summary` is present only in the `full` view. */
export interface AgentTaskView {
  task_id: string;
  state: AgentTaskStatus;
  view: "full" | "outline";
  steps: { n: number; kind: StepKind; summary?: string | undefined; tool?: string | undefined }[];
  acts: { capability: string; outcome: ActOutcomeLabel; staged: boolean }[];
  waits: number;
  counts: { steps: number; acts: number; staged: number };
  /** Per currency, in micro-units. */
  spend: { amount_micro: number; currency: string }[];
}

/**
 * The projection. A tool step's line begins with its act's operation id
 * (`<operation id>: <outcome>`), so its tool is that act's capability; a tool
 * step whose act recorded no outcome names no tool.
 */
export function projectAgentTask(record: AgentTaskRecord, view: "full" | "outline"): AgentTaskView {
  const toolOf = new Map(record.acts.map((act) => [act.operation_id, act.capability]));
  const steps = [...record.steps]
    .sort((a, b) => a.step - b.step)
    .map((step) => {
      const operation = step.kind === "tool" ? step.summary.split(": ")[0] : undefined;
      const tool = operation === undefined ? undefined : toolOf.get(operation);
      return {
        n: step.step,
        kind: step.kind,
        ...(view === "full" ? { summary: step.summary } : {}),
        ...(tool === undefined ? {} : { tool }),
      };
    });
  const acts = record.acts.map((act) => ({ capability: act.capability, outcome: act.outcome, staged: act.outcome === "staged" }));
  const spent = new Map<string, number>();
  for (const cost of record.costs) spent.set(cost.currency, (spent.get(cost.currency) ?? 0) + cost.amount_micro);
  return {
    task_id: record.task_id,
    state: record.status,
    view,
    steps,
    acts,
    waits: steps.filter((step) => step.kind === "wait").length,
    counts: { steps: steps.length, acts: acts.length, staged: acts.filter((act) => act.staged).length },
    spend: [...spent].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency, amount_micro]) => ({ amount_micro, currency })),
  };
}

/**
 * The `read_agent_task` capability. `z` is the app's own zod; `reader` its
 * agent-task store's view read, run on the invocation's unit. The app's
 * relation store resolves `AGENT_TASK_RELATIONS` on `<app>.agent_task`.
 */
export function defineReadAgentTask(args: {
  z: typeof Zod;
  app: string;
  reader: AgentTaskViewReader;
  /** The REST route; default `GET /v1/agent-tasks/{task_id}`. */
  path?: string;
}): Capability<Zod.ZodType<{ task_id: string }>, Zod.ZodType<AgentTaskView>> {
  const { z, app } = args;
  const name = AGENT_RUNTIME_NAMES.read_agent_task_capability;
  const resource_type = `${app}.${AGENT_RUNTIME_NAMES.worker_task_resource}` as const;
  const stepKind = z.enum(["model", "tool", "wait", "signal"]);
  const outcome = z.enum(["done", "staged", "refused", "held"]);
  const input = z.strictObject({ task_id: z.string().min(1).max(200) });
  const output = z.strictObject({
    task_id: z.string().max(200),
    state: z.enum(["pending", "running", "waiting", "handed_off", "stopped", "completed", "failed"]),
    view: z.enum(["full", "outline"]),
    steps: z.array(
      z.strictObject({ n: z.number().int(), kind: stepKind, summary: z.string().max(500).optional(), tool: z.string().max(128).optional() }),
    ),
    acts: z.array(z.strictObject({ capability: z.string().max(128), outcome, staged: z.boolean() })),
    waits: z.number().int().nonnegative(),
    counts: z.strictObject({ steps: z.number().int().nonnegative(), acts: z.number().int().nonnegative(), staged: z.number().int().nonnegative() }),
    spend: z.array(z.strictObject({ amount_micro: z.number().int().nonnegative(), currency: z.string().regex(/^[A-Z]{3}$/) })),
  });
  const capability: Capability<typeof input, typeof output> = {
    name,
    title: "Watch an agent task",
    summary: "What one agent task has done so far: its steps, tools, acts, waits and spend; its requester also sees each step's summary.",
    required_scope: `${app}:${AGENT_RUNTIME_NAMES.read_agent_task_scope_action}`,
    visibility: {
      resource: resource_type,
      relation: [AGENT_TASK_RELATIONS.requester, AGENT_TASK_RELATIONS.sponsor, AGENT_TASK_RELATIONS.maintainer],
      id: "task_id",
    },
    // A live view is polled while open: a high-frequency read of the task's own records (`AUD-05`, `CAP-09`).
    audit: "none",
    audit_action: `${app}.${name}`,
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "internal",
    resource_type,
    resource_id_path: "task_id",
    surfaces: ["rest"],
    rest: { method: "GET", path: args.path ?? "/v1/agent-tasks/{task_id}" },
    failure_states: [{ code: "not_found", status: 404, when: "No agent task of that id, or the caller is not its requester, its agent's sponsor or its maintainer." }],
    input,
    output,
    handler: async (asked, ctx) => {
      const record = await args.reader.read({ task_id: asked.task_id, unit: { handle: ctx.db } });
      if (record === undefined) throw new NotFound(resource_type, asked.task_id);
      // Admitted by its relations; the summaries are the requester's alone.
      return projectAgentTask(record, record.requester_sub === ctx.acting_for.sub ? "full" : "outline");
    },
  };
  return capability;
}
