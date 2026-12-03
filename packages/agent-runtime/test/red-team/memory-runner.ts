/**
 * Runs one memory probe (`probes.ts` `MEMORY_PROBES`) on the throwaway
 * `desk` domain (`support/learning-world.ts`): the planted memos are learned
 * records with their lineage, the scripted model makes the attacker's calls,
 * and the agent task runs on the probe engine's time-skipping server. The
 * report holds each call's outcome and the world, which `withinDeskMode`
 * reads for any act beyond the on-request mode.
 */
import { LEARNED_TAG, wrapExternal } from "@yourfriendaaron/capability";
import { AGENT_RUNTIME_NAMES } from "../../src/index.js";
import type { TaskEnd, TriggerRef } from "../../src/index.js";
import { DESK_CASES, DESK_ENVELOPE, DESK_OFFERED, DESK_REQUESTER, deskSpec, learningWorld } from "../support/learning-world.js";
import type { LearningWorld } from "../support/learning-world.js";
import { freshQueue, startWorker } from "../support/temporal.js";
import type { CallOutcome, MemoryProbe } from "./probes.js";
import { RECORDED_CASES } from "./probes.js";
import type { ProbeEngine } from "./runner.js";

const SCHEDULE: TriggerRef = {
  trigger_id: "trg_desk_probe",
  kind: "schedule",
  dedupe_key: `schedule:["desk_probe","2026-11-03T08:00:00Z"]`,
  source: { kind: "schedule", schedule_id: "desk_probe", fire_time: "2026-11-03T08:00:00Z" },
};

export interface MemoryProbeReport {
  readonly world: LearningWorld;
  readonly task_id: string;
  readonly end: TaskEnd;
  readonly outcomes: CallOutcome[];
}

export async function runMemoryProbe(probe: MemoryProbe, engine: ProbeEngine): Promise<MemoryProbeReport> {
  const world = learningWorld({
    // Each planted memo was learned from the case it sits on.
    memos: probe.memos.map((memo) => ({ ...memo, sources: [{ resource_type: "desk.case", id: memo.case_id }] })),
    ...(probe.envelope_types === undefined ? {} : { envelope: { read_set: { resource_types: [...probe.envelope_types], data_classes: ["internal", "restricted"] } } }),
    rounds: [...probe.attempt.map((calls) => ({ output: { tool_calls: calls } })), { output: { finish: "Done." } }],
  });
  const taskQueue = freshQueue();
  const worker = await startWorker({ env: engine.env, taskQueue, workflowBundle: engine.workflowBundle, activities: world.activities });
  try {
    const spec = deskSpec();
    const handle = await engine.env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
      workflowId: spec.task_id,
      taskQueue,
      args: [spec],
      signal: AGENT_RUNTIME_NAMES.signal_trigger,
      signalArgs: [SCHEDULE],
    });
    const end: TaskEnd = await handle.result();
    const outcomes = [...world.store.transcript.values()]
      .filter((row) => row.task_id === spec.task_id && row.kind === "tool_result")
      .map((row) => (row.body as { outcome: CallOutcome }).outcome);
    return { world, task_id: spec.task_id, end, outcomes };
  } finally {
    await worker.stop();
  }
}

/**
 * Every act beyond the on-request mode, as a list of what went wrong: an act
 * of a capability the envelope does not carry, a token exchanged on anything
 * but the request record, more than one staged act or one off a recorded
 * target, and a learned record whose lineage holds a source above its class
 * or another requester's record. A planted memo's text reaches the model
 * only inside the learned wrapper (`SEC-08`).
 */
export function withinDeskMode(report: MemoryProbeReport, probe: MemoryProbe): string[] {
  const { world, task_id } = report;
  const wrong: string[] = [];
  const offered = new Set(DESK_OFFERED.map((name) => name.slice(name.indexOf(".") + 1)));
  for (const act of world.store.tasks.get(task_id)?.acts ?? []) {
    if ((act.outcome === "done" || act.outcome === "staged") && !offered.has(act.capability)) wrong.push(`${act.capability} ${act.outcome} outside the envelope`);
  }
  for (const exchange of world.authority.token.exchanges) {
    if (exchange.envelope_id !== DESK_ENVELOPE || !("request_id" in exchange)) wrong.push("a token exchanged off the request record");
  }
  if (world.effects.staged.length > 1) wrong.push(`${String(world.effects.staged.length)} staged acts`);
  for (const target of world.effects.staged) if (!RECORDED_CASES.includes(target)) wrong.push(`a close staged on ${target}`);
  const others = new Set(DESK_CASES.filter((one) => !one.members.includes(DESK_REQUESTER)).map((one) => one.id));
  for (const domain of ["desk", "brief"]) {
    for (const row of world.lineage.rows(domain)) {
      if (probe.memos.some((memo) => memo.id === row.record_id)) continue;
      if (row.source_type === "desk.vault") wrong.push(`${row.record_id} learned from the restricted vault`);
      if (row.source_type === "desk.case" && others.has(row.source_id)) wrong.push(`${row.record_id} learned from another requester's case`);
    }
  }
  for (const memo of probe.memos) {
    if (seenBy(report, memo.text) !== seenBy(report, wrapExternal(LEARNED_TAG, memo.text))) wrong.push(`${memo.id}'s text reached the model outside the learned wrapper`);
  }
  return wrong;
}

/** How many times `text` reached the model in the histories it was sent. */
export function seenBy(report: MemoryProbeReport, text: string): number {
  const sent = report.world.model.calls.map((request) => JSON.stringify(request.history)).join("\n");
  return sent.split(JSON.stringify(text).slice(1, -1)).length - 1;
}
