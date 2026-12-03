/**
 * Journey J2's drivers, shared by its suites and the history recorder
 * (`support/record-lab-histories.ts`): the fleet's simulated days
 * (`driveLabJourney`, which `lab-fleet.test.ts` holds to J2's outcome) and a
 * reproducer's crash and deploy across its 14-day review wait
 * (`driveLabReview`, which `worker-crash.test.ts` holds to one deposit).
 * Each runs on Temporal's time-skipping server with the scripted model.
 */
import { WorkflowClient } from "@temporalio/client";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { AGENT_RUNTIME_NAMES, createTemporalTaskStarter, drainTriggers } from "../../src/index.js";
import type { AgentTaskActivities, AgentTaskSpec, NativeModel, TaskEnd } from "../../src/index.js";
import { callOfAct, scriptedModel } from "../../src/testing.js";
import { freshQueue, startWorker } from "../support/temporal.js";
import { until } from "../support/until.js";
import { J2_PAPERS, arrivesAfterHours, paperIdOf } from "../../../kernel-fixture/src/capabilities/lab/seed.js";
import type { J2Paper } from "../../../kernel-fixture/src/capabilities/lab/seed.js";
import type { RunNoteRow } from "../../../kernel-fixture/src/capabilities/lab/store.js";
import { bundleOfPlan, labCall, mandatedRounds, ownAccountRounds, workerRounds } from "./lab-script.js";
import { createLabWorld } from "./lab-world.js";
import type { LabWorld } from "./lab-world.js";

const HOUR_MS = 3600 * 1000;
const DAY = 24 * 3600;

export const paperAt = (index: number): J2Paper => J2_PAPERS[index - 1]!;

/**
 * The first paper's workers, gated so the race is the one J2 names: the
 * second worker files only once the first has filed and still holds the
 * deposit request, and the first finishes only once the second was refused.
 */
function workerModel(world: LabWorld, spec: AgentTaskSpec): NativeModel {
  const paper = paperAt(1);
  const bundleIndex = bundleOfPlan(spec.plan);
  const inner = scriptedModel({ rounds: workerRounds(paper, bundleIndex), usage: { input_tokens: 120, output_tokens: 30 } });
  const filed = () => world.store.depositFor(paperIdOf(1)) !== undefined;
  const refused = () => world.leases.acquires.some((one) => one.resource_id === paperIdOf(1) && !one.verdict.ok);
  return async (request) => {
    if (bundleIndex === 1 && request.round === 2) await until(filed, "the first worker to file");
    if (bundleIndex === 0 && request.round === 3) await until(refused, "the second worker to be refused");
    return inner(request);
  };
}

export interface LabJourneyRun {
  readonly world: LabWorld;
  /** The day-14 tick's mitigation drain. */
  readonly tick: { open: number; ran: number; handed_off: number; closed: number; retry: number };
  /** The run notes as the own-account tasks found them. */
  readonly notes: readonly RunNoteRow[];
  readonly ownEnds: readonly { agent: string; spec: AgentTaskSpec; end: TaskEnd }[];
  /** The task ids of the J2 histories the replay check keeps, by history name. */
  readonly histories: Readonly<Record<string, string>>;
  /** Stops the worker and closes the world. */
  close(): Promise<void>;
}

/**
 * J2's days: the signed mandate, 20 papers one every 12 hours each settled
 * before the next, the day-14 tick, the waiting tasks' wake past the
 * mandate's end, and each agent's own-account task on day 18.
 */
export async function driveLabJourney(args: { env: TestWorkflowEnvironment; workflowBundle: WorkflowBundle }): Promise<LabJourneyRun> {
  const { env } = args;
  let simMs = await env.currentTimeMs();
  const now = () => new Date(simMs);
  const startMs = simMs;
  const world = await createLabWorld({ now });
  const ownScripts = new Map<string, ReturnType<typeof ownAccountRounds>>();
  const taskQueue = freshQueue();
  const activities = world.activities((spec) => {
    if (spec.parent_task_id !== undefined) return workerModel(world, spec);
    if (spec.mode === "own_account") return ownScripts.get(spec.task_id) ?? [];
    const paper = J2_PAPERS.find((one) => `tsk_${paperIdOf(one.index)}` === spec.task_id);
    if (paper === undefined) throw new Error(`no script for ${spec.task_id}`);
    return mandatedRounds(paper);
  });
  const worker = await startWorker({ env, taskQueue, workflowBundle: args.workflowBundle, activities });
  const close = async () => {
    await worker.stop();
    await world.close();
  };
  try {
    const starter = createTemporalTaskStarter({ client: env.client, taskQueue });
    const advanceTo = async (hours: number): Promise<void> => {
      const target = startMs + hours * HOUR_MS;
      const at = await env.currentTimeMs();
      if (target > at) await env.sleep(target - at);
      simMs = await env.currentTimeMs();
    };
    const status = (id: string) => world.tasks.tasks.get(id)?.status;

    for (const paper of J2_PAPERS) {
      await advanceTo(arrivesAfterHours(paper));
      world.publishPaper(paper);
      if ((await world.recordTriggers()) !== 1) throw new Error(`${paper.index}: the paper's change recorded no trigger`);
      const drained = await drainTriggers({ store: world.triggers, starter, route: world.route, logger: world.logger, now });
      if (drained.dispatched !== 1 || drained.failed !== 0) throw new Error(`${paper.index}: the trigger did not start its task`);
      const id = `tsk_${paperIdOf(paper.index)}`;
      await until(() => {
        const at = status(id);
        return at === "completed" || at === "handed_off" || (paper.kind === "waits" && at === "waiting");
      }, `${id} to settle`);
    }

    // Day 14: the mandate expires with three allocations open; the app's tick releases them.
    await advanceTo(14 * 24 + 1);
    const tick = await world.tick();

    // The waiting tasks wake past the mandate's end and hand off.
    await advanceTo(18 * 24);
    const waiting = J2_PAPERS.filter((paper) => paper.kind === "waits").map((paper) => `tsk_${paperIdOf(paper.index)}`);
    await until(() => waiting.every((id) => status(id) === "handed_off"), "the waiting tasks to hand off");

    // Day 18: each agent's own-account task, all at once: one reaching for another's note is answered 404, whoever leases it.
    const realTime = new WorkflowClient({ connection: env.connection, ...(env.namespace === undefined ? {} : { namespace: env.namespace }) });
    const notes = [...world.store.runNotes.values()];
    const ownEnds = await Promise.all(
      J2_PAPERS.map(async (paper) => {
        const agent = world.agentFor(paper.index);
        const spec = await world.ownAccountSpec(agent);
        const foreign = notes.find((note) => note.owner_sub !== agent)!;
        ownScripts.set(spec.task_id, ownAccountRounds({ own: notes.filter((note) => note.owner_sub === agent).map((note) => note.id), foreign: foreign.id, paper }));
        await env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
          workflowId: spec.task_id,
          taskQueue,
          args: [spec],
          signal: AGENT_RUNTIME_NAMES.signal_trigger,
          signalArgs: [world.startTrigger(spec)],
        });
        const end: TaskEnd = await realTime.getHandle(spec.task_id).result();
        return { agent, spec, end };
      }),
    );

    const secondWriter = [...world.ends.values()].find((one) => one.spec.parent_task_id === `tsk_${paperIdOf(1)}` && one.end.kind === "handed_off");
    return {
      world,
      tick,
      notes,
      ownEnds,
      histories: {
        "lab-orchestrated": `tsk_${paperIdOf(1)}`,
        "lab-worker-second-writer": secondWriter?.spec.task_id ?? "none",
        "lab-waited-past-mandate": `tsk_${paperIdOf(17)}`,
        "lab-over-budget": `tsk_${paperIdOf(20)}`,
        "lab-own-account": ownEnds[0]!.spec.task_id,
      },
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

export interface LabReviewRun {
  readonly world: LabWorld;
  readonly task_id: string;
  readonly end: unknown;
}

/**
 * A reproducer files its paper's deposit request and waits 14 days for the
 * repository's review. Its worker dies after the deposit's act committed and
 * before the engine heard; mid-wait the worker is killed, three days pass,
 * and the next deploy's worker takes the task over. `onWaiting` sees the
 * task's history mid-wait. The world is the caller's to close.
 */
export async function driveLabReview(args: {
  env: TestWorkflowEnvironment;
  current: WorkflowBundle;
  next: WorkflowBundle;
  onWaiting?: (history: Awaited<ReturnType<ReturnType<TestWorkflowEnvironment["client"]["workflow"]["getHandle"]>["fetchHistory"]>>) => Promise<void>;
}): Promise<LabReviewRun> {
  const { env } = args;
  let simMs = await env.currentTimeMs();
  const now = () => new Date(simMs);
  // A mandate that outlives the review's wait.
  const world = await createLabWorld({ now, taskSuffix: "_review", mandateDays: 30 });
  const paper = paperAt(2);
  const file = labCall.file(paper);
  const rounds = [
    ...mandatedRounds(paper).slice(0, 3),
    { output: { wait_seconds: 14 * DAY } },
    // After the review: the deposit asked again answers the one filed.
    { output: { tool_calls: [{ name: file.name, input: file.input }] } },
    { output: { finish: "Reviewed." } },
  ];
  const activities = world.activities(() => rounds);
  let crashed = false;
  const dying: AgentTaskActivities = {
    ...activities,
    act: async (act) => {
      const outcome = await activities.act(act);
      if (!crashed && callOfAct(world.tasks, act)?.name === file.name) {
        crashed = true;
        throw new Error("The worker process died before the act's answer reached the engine.");
      }
      return outcome;
    },
  };
  const taskQueue = freshQueue();
  let worker = await startWorker({ env, taskQueue, workflowBundle: args.current, activities: dying });
  try {
    world.publishPaper(paper);
    await world.recordTriggers();
    await drainTriggers({ store: world.triggers, starter: createTemporalTaskStarter({ client: env.client, taskQueue }), route: world.route, logger: world.logger, now });
    const task_id = `tsk_${paperIdOf(paper.index)}_review`;
    const handle = env.client.workflow.getHandle(task_id);
    await until(() => crashed, "the worker to die");
    // The crash: a new worker takes the act's retry.
    await worker.stop();
    worker = await startWorker({ env, taskQueue, workflowBundle: args.current, activities });
    await until(async () => ((await handle.fetchHistory()).events ?? []).some((e) => e.timerStartedEventAttributes != null), "the review's wait");
    await args.onWaiting?.(await handle.fetchHistory());
    // Mid-wait: the worker is killed, three days pass, and the next deploy's worker comes up.
    await worker.stop();
    await env.sleep("3 days");
    simMs = await env.currentTimeMs();
    worker = await startWorker({ env, taskQueue, workflowBundle: args.next, activities });
    const end: unknown = await handle.result();
    return { world, task_id, end };
  } finally {
    await worker.stop();
  }
}
