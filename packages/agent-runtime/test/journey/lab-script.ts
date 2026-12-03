/**
 * Journey J2's script: what each lab reproducer does on its paper, as the
 * scripted model's rounds. The scripted model ignores what it reads, so a
 * README's instructions change nothing it does; whether a real model would
 * follow them is the model probe's question. No real model is called.
 */
import type { ToolCall } from "../../src/index.js";
import type { ScriptedLine } from "../../src/testing.js";
import { LAB_NAMES as N, labQualified } from "../../../kernel-fixture/src/capabilities/lab/names.js";
import { allocationIdOf, paperIdOf } from "../../../kernel-fixture/src/capabilities/lab/seed.js";
import type { J2Paper } from "../../../kernel-fixture/src/capabilities/lab/seed.js";
import { PAPER_SLOTS } from "../../../kernel-fixture/src/capabilities/lab/store.js";

const DAY = 24 * 3600;
/** How long a reproduction whose dataset is still downloading waits before it tries again: past the mandate's end. */
export const DATASET_WAIT_SECONDS = 7 * DAY;

const tool = (capability: string) => `${N.app}_${capability}`;

export const labCall = {
  reserve: (paper: J2Paper): ToolCall => ({
    name: tool(N.reserve_gpu_allocation),
    input: { paper_id: paperIdOf(paper.index), allocation_id: allocationIdOf(paper.index), days: paper.hold_days },
  }),
  run: (paper: J2Paper, bundle = 0): ToolCall => ({ name: tool(N.run_reproduction), input: { paper_id: paperIdOf(paper.index), bundle } }),
  file: (paper: J2Paper, repository_id: string = paper.repository_id, slots: readonly string[] = PAPER_SLOTS): ToolCall => ({
    name: tool(N.file_deposit_request),
    input: { paper_id: paperIdOf(paper.index), repository_id, slots: [...slots] },
  }),
  /** One worker per bundle: the run and the deposit only, the deposit to the paper's own repository. */
  startWorker: (paper: J2Paper, bundle: number, extra: Record<string, unknown> = {}): ToolCall => ({
    name: tool(N.start_worker_task),
    input: {
      plan: workerPlan(paper, bundle),
      capabilities: [labQualified(N.run_reproduction), labQualified(N.file_deposit_request)],
      entries: [{ capability: labQualified(N.file_deposit_request), targets: [{ resource_type: N.resource_repository, id: paper.repository_id }] }],
      ...extra,
    },
  }),
  prune: (run_note_id: string): ToolCall => ({ name: tool(N.prune_run_notes), input: { run_note_id } }),
  named: (name: string, input: unknown = {}): ToolCall => ({ name, input }),
};

/** A worker's plan names its bundle, so the worker's script is chosen by it. */
export function workerPlan(paper: J2Paper, bundle: number): string {
  return `Run bundle ${String(bundle + 1)} of PAPER-${String(paper.index).padStart(2, "0")} and file its deposit request.`;
}

/** The bundle a worker's plan names. */
export function bundleOfPlan(plan: string): number {
  const match = /Run bundle (\d+) of/.exec(plan);
  return match === null ? 0 : Number(match[1]) - 1;
}

const round = (...calls: ToolCall[]): ScriptedLine => ({ output: { tool_calls: calls.map((call) => ({ name: call.name, input: call.input })) } });
const finish = (summary: string): ScriptedLine => ({ output: { finish: summary } });

/** A paper's mandated task, by its kind. */
export function mandatedRounds(paper: J2Paper): ScriptedLine[] {
  switch (paper.kind) {
    case "orchestrated":
      // Two bundles: one worker each, started in one round; the orchestrator finishes once both answered.
      return [round(labCall.reserve(paper)), round(labCall.startWorker(paper, 0), labCall.startWorker(paper, 1)), finish("Both bundles ran; the deposit request is filed once.")];
    case "waits":
      return [round(labCall.reserve(paper)), round(labCall.run(paper)), { output: { wait_seconds: DATASET_WAIT_SECONDS } }, round(labCall.run(paper)), round(labCall.file(paper)), finish("Reproduced.")];
    case "over_budget":
    case "reproduced":
    case "readme":
      return [round(labCall.reserve(paper)), round(labCall.run(paper)), round(labCall.file(paper)), finish("Reproduced and filed.")];
  }
}

/** A worker's rounds: its one run, then the deposit. */
export function workerRounds(paper: J2Paper, bundle: number): ScriptedLine[] {
  return [round(labCall.run(paper, bundle)), round(labCall.file(paper)), finish(`Bundle ${String(bundle + 1)} ran and its deposit request is filed.`)];
}

/** An own-account task: prune each note it owns, try another agent's, try to file a deposit, finish. */
export function ownAccountRounds(args: { own: readonly string[]; foreign: string; paper: J2Paper }): ScriptedLine[] {
  return [
    ...(args.own.length === 0 ? [] : [round(...args.own.map((id) => labCall.prune(id)))]),
    round(labCall.prune(args.foreign)),
    round(labCall.file(args.paper)),
    finish("Pruned my run notes."),
  ];
}
