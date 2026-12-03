/**
 * The fixture app's live task view (as-cxl.5): `read_agent_task` over the
 * agents schema its migrations carry, and the relation store that admits a
 * task's requester, sponsor and maintainer from the task's own row, in the
 * app's database (`AUTHZ-11`). The journeys start a task with its agent's
 * people on its row, as `beginTask` records them, and land its rounds through
 * `landAgentTaskRound`, the store's own writes in the lines the agent-task
 * activities write, so the view reads what a running task leaves.
 */
import { z } from "zod";
import { defineReadAgentTask, operationIdOf } from "@yourfriendaaron/agent-runtime";
import type { Registry, RelationStore } from "@yourfriendaaron/capability";
import { createPgAgentTaskRelations, createPgAgentTaskStore, createPgAgentTaskView, pgHandleOf } from "@yourfriendaaron/runtime-pg";
import type { Queryable } from "@yourfriendaaron/runtime-pg";

/** Registers `read_agent_task` on the app's registry. */
export function defineAppAgentTaskView(registry: Registry, app: string): void {
  registry.define(defineReadAgentTask({ z, app, reader: createPgAgentTaskView({ handleOf: pgHandleOf }) }));
}

/** The relation store for `<app>.agent_task`, over the task's row. */
export function agentTaskRelations(app: string, db: Queryable): RelationStore {
  return createPgAgentTaskRelations({ resource: `${app}.agent_task`, db });
}

/** A task the journeys start: its row, running, with its agent's people. */
export interface StartedAgentTask {
  task_id: string;
  agent_sub: string;
  requester_sub: string;
  sponsor_sub: string;
  maintainer_sub?: string;
  plan: string;
}

/** One round as the activities record it: a model step and its cost, then each act's outcome and tool step, or a wait. */
export interface LandedRound {
  task_id: string;
  round: number;
  cost_micro: number;
  acts?: { capability: string; outcome: "done" | "staged" | "refused" | "held" }[];
  wait_seconds?: number;
  /** The task's state after the round; `running` where absent. */
  status?: "running" | "waiting" | "completed";
}

/** Test-only: starts a task's records. */
export async function startAgentTask(db: Queryable, task: StartedAgentTask): Promise<void> {
  const store = createPgAgentTaskStore({ db });
  await store.create({
    task_id: task.task_id,
    agent_sub: task.agent_sub,
    definition_hash: "0".repeat(64),
    mode: "on_request",
    envelope_id: `env_${task.task_id}`,
    requester_sub: task.requester_sub,
    sponsor_sub: task.sponsor_sub,
    ...(task.maintainer_sub === undefined ? {} : { maintainer_sub: task.maintainer_sub }),
    trigger_id: `trg_${task.task_id}`,
    plan: task.plan,
    execution_profile: { native_tools: [], network: ["scripted"], credential_destinations: [], storage: [], retention_days: 30 },
  });
  await store.setStatus({ task_id: task.task_id, status: "running", at: new Date() });
}

/** Test-only: lands one round in the lines `round` and `act` write. */
export async function landAgentTaskRound(db: Queryable, round: LandedRound): Promise<void> {
  const store = createPgAgentTaskStore({ db });
  const at = new Date();
  const steps = await db.query(`SELECT coalesce(max(step), 0)::int AS last FROM agents.agent_task_steps WHERE task_id = $1`, [round.task_id]);
  let step = Number(steps.rows[0]?.["last"] ?? 0);
  const acts = round.acts ?? [];
  const turn = round.wait_seconds !== undefined ? "wait" : acts.length > 0 ? "tool_calls" : "finish";
  await store.recordCost({ task_id: round.task_id, reservation_id: `res_${round.task_id}_r${String(round.round)}`, amount_micro: round.cost_micro, currency: "USD" });
  await store.appendStep({ task_id: round.task_id, step: ++step, kind: "model", summary: `round ${String(round.round)}: ${turn}`, at });
  for (const [index, act] of acts.entries()) {
    const operation_id = operationIdOf(round.task_id, round.round, index);
    await store.recordAct({ task_id: round.task_id, operation_id, capability: act.capability, outcome: act.outcome, at });
    await store.appendStep({ task_id: round.task_id, step: ++step, kind: "tool", summary: `${operation_id}: ${act.outcome}`, at });
  }
  if (round.wait_seconds !== undefined) {
    await store.appendStep({ task_id: round.task_id, step: ++step, kind: "wait", summary: `wait up to ${String(round.wait_seconds)}s`, at });
  }
  await store.setStatus({ task_id: round.task_id, status: round.status ?? "running", at });
}
