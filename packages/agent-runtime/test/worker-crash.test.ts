/**
 * as-fsy.7: an agent task survives its worker being killed mid-wait. The
 * worker is a process of its own, killed with SIGKILL while the task waits;
 * a new worker process finishes the task at its last completed step, and
 * each act reached the app once.
 *
 * Twice: on the time-skipping server across a 14-day wait, with workers that
 * cache no workflow; and on a real Temporal dev server with the production
 * worker options, where the dead worker had the task cached and the short
 * sticky schedule-to-start timeout moves it to the new worker (spec
 * "Unknowns: Temporal self-hosting"). The time-skipping server never moves
 * a task off a dead worker's sticky queue, which is why its workers cache
 * nothing.
 *
 * The cases run at once, each on a server of its own: skipping time is
 * global to one time-skipping server, so the two time-skipping cases never
 * share one, and each case kills only the worker processes it started.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import type { ExpectStatic } from "vitest";
import { AGENT_RUNTIME_NAMES, operationIdOf } from "../src/index.js";
import type { TaskEnd, TriggerRef } from "../src/index.js";
import { endWithText } from "../src/testing.js";
import { APP, taskSpec } from "./support/fixture.js";
import { WORKFLOWS, bundle, devServerEnvironment, fixturePath, freshQueue, timeSkippingEnvironment } from "./support/temporal.js";
import { LAB_NAMES as N } from "../../kernel-fixture/src/capabilities/lab/names.js";
import { paperIdOf } from "../../kernel-fixture/src/capabilities/lab/seed.js";
import { driveLabReview } from "./journey/lab-journey.js";

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const DAY = 24 * 3600;

let skipping: TestWorkflowEnvironment;
/** The J2 case's own time-skipping server, so its simulated clock moves with no other case. */
let labSkipping: TestWorkflowEnvironment;
let dev: TestWorkflowEnvironment;
let current: WorkflowBundle;
/** The shipped workflow module's bundle, which every worker process loads instead of bundling its own. */
let bundleFile: string;

beforeAll(async () => {
  [skipping, labSkipping, dev, current] = await Promise.all([timeSkippingEnvironment(), timeSkippingEnvironment(), devServerEnvironment(), bundle(WORKFLOWS)]);
  const dir = mkdtempSync(join(tmpdir(), "agent-task-bundle-"));
  dirs.push(dir);
  bundleFile = join(dir, "workflows.js");
  writeFileSync(bundleFile, current.code);
}, 120_000);

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all([skipping?.teardown(), labSkipping?.teardown(), dev?.teardown()]);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const TRIGGER: TriggerRef = {
  trigger_id: "trg_crash",
  kind: "schedule",
  dedupe_key: 'schedule:["sch_crash","2026-11-02T00:00:00.000Z"]',
  source: { kind: "schedule", schedule_id: "sch_crash", fire_time: "2026-11-02T00:00:00.000Z" },
};

interface Run {
  env: TestWorkflowEnvironment;
  taskQueue: string;
  effects: string;
  journal: string;
  rounds: unknown[];
  cache: "production" | "uncached";
  /** The worker processes this case started; the case kills them when it finishes. */
  children: ChildProcess[];
  expect: ExpectStatic;
}

function spawnWorker(run: Run): Promise<ChildProcess> {
  const args = [run.env.address, run.taskQueue, run.effects, run.journal, JSON.stringify(run.rounds), run.cache, bundleFile];
  const child = spawn(process.execPath, ["--import", here("./support/ts-loader.mjs"), here("./support/worker-process.ts"), ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  run.children.push(child);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("worker-ready")) resolve(child);
    });
    child.on("exit", (code) => reject(new Error(`worker process exited ${String(code)}: ${stderr.slice(-2000)}`)));
  });
}

async function kill(child: ChildProcess): Promise<void> {
  child.removeAllListeners("exit");
  const dead = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await dead;
}

function journal(path: string): { op: string; status?: string; id?: string; body?: unknown }[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { op: string; status?: string });
}

/** A recorded end with its finish summary, read from the transcript row a worker process wrote to the journal. */
function endInJournal(path: string, end: TaskEnd): TaskEnd {
  if (!("transcript_id" in end)) return end;
  const body = journal(path).find((line) => line.op === "writeTranscript" && line.id === end.transcript_id)?.body as { kind?: string; summary?: string } | undefined;
  return body?.kind === "finish" && body.summary !== undefined ? { kind: "completed", summary: body.summary } : end;
}

function files(): { effects: string; journal: string } {
  const dir = mkdtempSync(join(tmpdir(), "agent-task-crash-"));
  dirs.push(dir);
  const out = { effects: join(dir, "effects.log"), journal: join(dir, "journal.log") };
  writeFileSync(out.effects, "");
  writeFileSync(out.journal, "");
  return out;
}

const note = (text: string) => ({ output: { tool_calls: [{ name: `${APP}_record_note`, input: { grant_id: "g-1", text } }] } });

/** Starts the task on a first worker, kills that worker once the task waits, and finishes on a second. */
async function crashMidWait(run: Run, between: () => Promise<void>) {
  const spec = taskSpec();
  const first = await spawnWorker(run);
  const handle = await run.env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
    workflowId: spec.task_id,
    taskQueue: run.taskQueue,
    args: [spec],
    signal: AGENT_RUNTIME_NAMES.signal_trigger,
    signalArgs: [TRIGGER],
  });
  // The task waits on its timer: the act before it is done and in the history. The journal line alone is
  // written before its activity completes, and a worker killed in that gap leaves the activity running on
  // the server, which then never skips time; so the wait is on the timer in the history.
  await vi.waitFor(() => run.expect(journal(run.journal).some((e) => e.op === "setStatus" && e.status === "waiting")).toBe(true), {
    timeout: 60_000,
    interval: 50,
  });
  await vi.waitFor(
    async () => run.expect(((await handle.fetchHistory()).events ?? []).some((e) => e.timerStartedEventAttributes != null)).toBe(true),
    { timeout: 60_000, interval: 50 },
  );
  await kill(first);
  await between();
  await spawnWorker(run);
  const end: unknown = await handle.result();
  return { spec, end };
}

/** A case's worker processes, killed when the case finishes, pass or fail. */
function workersOf(onTestFinished: (fn: () => void) => void): ChildProcess[] {
  const children: ChildProcess[] = [];
  onTestFinished(() => {
    for (const child of children) child.kill("SIGKILL");
  });
  return children;
}

describe.concurrent("worker crashes", () => {
  describe("an agent task whose worker is killed mid-wait", () => {
    it("resumes after 14 simulated days on a new worker process, and acts once each", async ({ expect, onTestFinished }) => {
      const run: Run = {
        env: skipping,
        taskQueue: freshQueue(),
        ...files(),
        rounds: [note("before"), { output: { wait_seconds: 14 * DAY } }, note("after"), { output: { finish: "Survived." } }],
        cache: "uncached",
        children: workersOf(onTestFinished),
        expect,
      };
      const { spec, end } = await crashMidWait(run, () => skipping.sleep("3 days"));

      expect(endInJournal(run.journal, end as TaskEnd)).toEqual({ kind: "completed", summary: "Survived." });
      expect(readFileSync(run.effects, "utf8").trim().split("\n")).toEqual([operationIdOf(spec.task_id, 1, 0), operationIdOf(spec.task_id, 3, 0)]);
      expect(journal(run.journal).filter((e) => e.op === "recordAct")).toHaveLength(2);
    }, 120_000);

    it("moves off the dead worker's sticky queue on a real server under the production worker options", async ({ expect, onTestFinished }) => {
      const run: Run = {
        env: dev,
        taskQueue: freshQueue(),
        ...files(),
        rounds: [note("before"), { output: { wait_seconds: 2 } }, note("after"), { output: { finish: "Moved." } }],
        cache: "production",
        children: workersOf(onTestFinished),
        expect,
      };
      // real time: the case bounds the real wait, the sticky timeout and the second worker's start, with room for a busy machine.
      const started = Date.now();
      const { spec, end } = await crashMidWait(run, async () => undefined);

      expect(endInJournal(run.journal, end as TaskEnd)).toEqual({ kind: "completed", summary: "Moved." });
      expect(readFileSync(run.effects, "utf8").trim().split("\n")).toEqual([operationIdOf(spec.task_id, 1, 0), operationIdOf(spec.task_id, 3, 0)]);
      // The 2-second wait, the sticky timeout and the second worker's start, with room for a busy machine.
      expect(Date.now() - started).toBeLessThan(60_000);
    }, 120_000);
  });

  /**
   * J2's durable work (as-8wp.9, acceptance line 3): a lab reproducer files its
   * paper's deposit request and waits 14 simulated days for the repository's
   * review. Its worker dies after the deposit's act committed and before the
   * engine heard, and the act's retry replays its stored answer; mid-wait the
   * worker is killed and the next deploy's worker takes the task over. The
   * deposit is filed exactly once. The J2 world lives in this process, so the
   * workers are this process's own, stopped and replaced in place.
   */
  describe("a lab reproducer's task across a worker crash and a deploy mid 14-day wait (J2)", () => {
    it("files the deposit exactly once and finishes the review on the next deploy's worker", async ({ expect }) => {
      const next = await bundle(fixturePath("workflows-next-patched.ts"));
      // real time: a durable-work suite runs in under 60 s of wall time per workflow (standing decision).
      const wallStart = Date.now();
      const { world, task_id, end } = await driveLabReview({ env: labSkipping, current, next });
      try {
        const paper = paperIdOf(2);
        expect(endWithText(world.tasks, end as TaskEnd)).toEqual({ kind: "completed", summary: "Reviewed." });
        expect([...world.store.deposits.values()].map((deposit) => deposit.paper_id)).toEqual([paper]);
        expect([...world.repository.deposits.keys()]).toEqual([`deposit:${paper}`]);
        // The crash's retry replayed the stored answer; the review's ask answered the first filing.
        expect(world.app.logs.filter((line) => line.event === "idempotent_replay").map((line) => line.fields["capability"])).toEqual([N.file_deposit_request]);
        const task = world.tasks.tasks.get(task_id)!;
        expect(task.acts.filter((act) => act.capability === N.file_deposit_request).map((act) => act.outcome)).toEqual(["done", "done"]);
        // The deploy: the waiting task woke under the next workflow code.
        expect(task.steps.some((step) => step.summary === "patched: woke by timeout")).toBe(true);
        // Standing decision: a durable-work suite runs in under 60 s per workflow.
        expect(Date.now() - wallStart).toBeLessThan(60_000);
      } finally {
        await world.close();
      }
    }, 120_000);
  });
});
