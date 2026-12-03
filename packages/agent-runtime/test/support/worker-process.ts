/**
 * A worker in a process of its own, so a test can SIGKILL it mid-wait. It
 * runs the production worker options (workflows cached, the short sticky
 * schedule-to-start timeout) over the shipped workflow module, with the
 * fixture app's activities, or with `uncached` the same without the cache.
 * Its acts and task-store writes go to files the test reads, since its
 * memory dies with it.
 *
 * argv: server address, task queue, effects file, journal file, scripted rounds
 * (JSON), `production` or `uncached`, and the workflow module's bundle, which
 * the test builds once for every process it starts.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import type { AgentTaskStore, Invoke } from "@yourfriendaaron/capability";
import { agentWorkerOptions, createAgentTaskActivities, mergeReadSet } from "../../src/index.js";
import type { ReadSetEntry, TranscriptRow, TranscriptStore } from "../../src/index.js";
import { appFixture } from "./fixture.js";

const [address, taskQueue, effectsFile, journalFile, rounds, cache, bundleFile] = process.argv.slice(2);
if (address === undefined || taskQueue === undefined || effectsFile === undefined || journalFile === undefined || rounds === undefined || bundleFile === undefined) {
  throw new Error("worker-process: address, task queue, effects file, journal file, rounds and bundle file are required");
}

const journal = (op: string) => async (args: object) => {
  appendFileSync(journalFile, `${JSON.stringify({ op, ...args })}\n`);
};
/** The journal's lines of one write, as an earlier process of this worker left them. */
const journaled = (op: string): Record<string, unknown>[] =>
  readFileSync(journalFile, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["op"] === op);
const readSetOf = (task_id: string): ReadSetEntry[] =>
  mergeReadSet([], journaled("growReadSet").filter((line) => line["task_id"] === task_id).flatMap((line) => line["entries"] as ReadSetEntry[]));
const rowOf = (line: Record<string, unknown>): TranscriptRow => {
  const { op: _op, at, ...row } = line;
  return { ...(row as unknown as Omit<TranscriptRow, "created_at">), created_at: new Date(String(at)) };
};
// The read set and transcript live in the journal too, so a restarted process reads what the killed one wrote.
const store: AgentTaskStore & TranscriptStore = {
  create: journal("create"),
  appendStep: journal("appendStep"),
  recordAct: journal("recordAct"),
  recordCost: journal("recordCost"),
  setStatus: journal("setStatus"),
  async growReadSet({ task_id, entries }) {
    await journal("growReadSet")({ task_id, entries });
    return readSetOf(task_id);
  },
  async readSet({ task_id }) {
    return readSetOf(task_id);
  },
  async writeTranscript(row) {
    const stored = journaled("writeTranscript").find((line) => line["id"] === row.id);
    if (stored !== undefined) return rowOf(stored);
    await journal("writeTranscript")(row);
    return rowOf({ ...row });
  },
  async readTranscript({ task_id, ids }) {
    return journaled("writeTranscript").filter((line) => line["task_id"] === task_id && ids.includes(String(line["id"]))).map(rowOf);
  },
};
// One line per invocation that reached the app, keyed by its CAP-23 key.
const invoke = (async (_cap, _input, _ctx, meta) => {
  appendFileSync(effectsFile, `${meta.idempotency_key ?? "unkeyed"}\n`);
  return { note_id: "note_1" };
}) as Invoke;

const app = appFixture({ rounds: JSON.parse(rounds) as never });
const activities = createAgentTaskActivities({ ...app.deps, store, invoke });
Runtime.install({ logger: new DefaultLogger("ERROR"), telemetryOptions: { logging: { filter: { core: "ERROR", other: "ERROR" }, forward: {} } } });
const connection = await NativeConnection.connect({ address });
// The production options over the shipped workflow module, bundled once by the test in place of each process.
const { workflowsPath: _workflowsPath, ...options } = agentWorkerOptions({ connection, activities, taskQueue });
const worker = await Worker.create({
  ...options,
  workflowBundle: { codePath: bundleFile },
  // `uncached`: every workflow task replays from history, as the time-skipping server needs.
  ...(cache === "uncached" ? { maxCachedWorkflows: 0 } : {}),
});
process.stdout.write("worker-ready\n");
await worker.run();
