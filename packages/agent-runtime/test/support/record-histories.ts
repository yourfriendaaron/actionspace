/**
 * Records the agent-task histories the replay check runs against
 * (`test/histories/`). Run it when the committed histories should change,
 * which is when a workflow change is meant to land without `patched()`
 * because nothing recorded by the old code is still running:
 *
 *   node --import ./test/support/ts-loader.mjs ./test/support/record-histories.ts [scenario...]
 *
 * from `packages/agent-runtime`, naming the scenarios to record; with none
 * named, or a name that matches no scenario, it prints the available names
 * and exits non-zero, before starting the server. A new history
 * recorded after a patch names its own scenario, so the histories of the code
 * before it stay as committed. Each scenario runs the current workflow on
 * the time-skipping server with the fixture app and writes the history with
 * `historyToJSON` (never `JSON.stringify`: the history is protobuf).
 */
import { writeFileSync } from "node:fs";
import { historyToJSON } from "@temporalio/common/lib/proto-utils";
import type { Invoke } from "@yourfriendaaron/capability";
import { AGENT_RUNTIME_NAMES, createAgentTaskActivities } from "../../src/index.js";
import type { AgentTaskSpec, TriggerRef } from "../../src/index.js";
import { APP, appFixture, taskSpec } from "./fixture.js";
import { WORKFLOWS, bundle, fixturePath, freshQueue, startWorker, timeSkippingEnvironment } from "./temporal.js";

const DAY = 24 * 3600;
const note = (text: string) => ({ output: { tool_calls: [{ name: `${APP}_record_note`, input: { grant_id: "g-1", text } }] } });
const trigger = (id: string): TriggerRef => ({
  trigger_id: id,
  kind: "record_change",
  dedupe_key: `record_change:["${APP}","${APP}.grant","g-1","${id}"]`,
  source: { kind: "record_change", app: APP, resource_type: `${APP}.grant`, id: "g-1", version: id },
});
// The pipeline's answer, without it: a history holds what the act returned, not how.
const invoke = (async () => ({ note_id: "note_1" })) as Invoke;

interface Scenario {
  name: string;
  rounds: unknown[];
  spec?: Partial<AgentTaskSpec>;
  /** Still running when its history is taken: terminated after, so it holds no timer on the server. */
  running?: boolean;
  /** The workflow code it runs; default the current. A fixture's records a history from before a patch. */
  workflows?: string;
  /** `MCP-32`: read_grant lists this many grants through the real pipeline, and record_note is the act over that set. */
  grant_list?: number;
  /** Changes the app before its worker starts; `signal` sends a trigger to the task. */
  prepare?: (app: ReturnType<typeof appFixture>, signal: (one: TriggerRef) => Promise<void>) => void;
  /** What happens once the task started; resolves when the history should be taken. */
  drive: (handle: { signal: (name: string, arg: unknown) => Promise<void>; result: () => Promise<unknown> }) => Promise<void>;
}

const scenarios: Scenario[] = [
  {
    name: "completed-after-wait",
    rounds: [note("first look"), { output: { wait_seconds: 14 * DAY } }, note("no change"), { output: { finish: "Watched." } }],
    drive: async (h) => {
      await h.result();
    },
  },
  {
    name: "woke-by-trigger",
    rounds: [{ output: { wait_seconds: 14 * DAY } }, note("changed"), { output: { finish: "Noted." } }],
    drive: async (h) => {
      await env.sleep("9 days");
      await h.signal(AGENT_RUNTIME_NAMES.signal_trigger, trigger("v2"));
      await h.result();
    },
  },
  {
    name: "waiting",
    running: true,
    rounds: [note("first look"), { output: { wait_seconds: 14 * DAY } }],
    drive: async () => {
      await env.sleep("3 days");
    },
  },
  {
    name: "handed-off-model-down",
    rounds: [{ fail_attempts: 99 }],
    drive: async (h) => {
      await h.result();
    },
  },
  {
    name: "taken-over",
    rounds: [{ output: { wait_seconds: 14 * DAY } }],
    drive: async (h) => {
      await env.sleep("2 days");
      await h.signal(AGENT_RUNTIME_NAMES.signal_take_over, { by_sub: "usr_finance_officer" });
      await h.result();
    },
  },
  {
    // Before `CLOSING_ROUND_PATCH`: the round at `max_rounds` runs the note it proposes, then the task hands off `round_limit`.
    name: "round-limit-before-closing",
    workflows: fixturePath("workflows-closing-before.ts"),
    spec: { limits: { max_rounds: 2, wall_clock_seconds: 30 * DAY } },
    rounds: [{ output: { tool_calls: [{ name: `${APP}_read_grant`, input: { grant_id: "g-1" } }] } }, note("on the last round")],
    drive: async (h) => {
      await h.result();
    },
  },
  {
    // Past `CLOSING_ROUND_PATCH`: the round at `max_rounds` offers no tool, the note proposed on it never runs, and the task hands off.
    name: "closing-round",
    spec: { limits: { max_rounds: 2, wall_clock_seconds: 30 * DAY } },
    rounds: [{ output: { tool_calls: [{ name: `${APP}_read_grant`, input: { grant_id: "g-1" } }] } }, note("proposed on the closing round")],
    drive: async (h) => {
      await h.result();
    },
  },
  {
    // `MCP-32`: a list read's first page, the act over the set refused, the last page, the act; its sets are keyed digests.
    name: "list-read",
    grant_list: 15,
    rounds: [
      { output: { tool_calls: [{ name: `${APP}_read_grant`, input: { grant_id: "g-1" } }] } },
      note("on the first page"),
      { output: { tool_calls: [{ name: `${APP}_read_grant`, input: { grant_id: "g-1", page: 2 } }] } },
      note("on the whole set"),
      { output: { finish: "Noted." } },
    ],
    drive: async (h) => {
      await h.result();
    },
  },
  {
    // Past `transcript-store-v1`: a read, a wait, a note and a finish, whose history names its turns and results by id.
    name: "transcript-store-v1",
    rounds: [
      { output: { tool_calls: [{ name: `${APP}_read_grant`, input: { grant_id: "g-1" } }] } },
      { output: { wait_seconds: DAY } },
      note("read and noted"),
      { output: { finish: "Watched." } },
    ],
    drive: async (h) => {
      await h.result();
    },
  },
  {
    // Past `BOUNDED_ROUND_PATCH`: a person stops the task while its model round is retried against a kernel that never answers.
    name: "stopped-mid-round",
    rounds: [{ output: { finish: "Watched." } }],
    prepare: (app) => {
      app.authority.ledger.unreachable = true;
    },
    drive: async (h) => {
      await env.sleep("1 minute");
      await h.signal(AGENT_RUNTIME_NAMES.signal_stop, { by_sub: "usr_finance_officer" });
      await h.result();
    },
  },
  {
    // Past `LATE_TRIGGER_PATCH`: a trigger arrives while the model gives its finish, and the task reads it in another round.
    name: "late-trigger",
    rounds: [{ output: { finish: "Watched." } }, { output: { finish: "Read the change." } }],
    prepare: (app, signal) => {
      const settle = app.authority.ledger.settle.bind(app.authority.ledger);
      let sent = false;
      app.authority.ledger.settle = async (args) => {
        if (!sent) await signal(trigger("v2"));
        sent = true;
        await settle(args);
      };
    },
    drive: async (h) => {
      await h.result();
    },
  },
];

// Named scenarios only: a history committed before a patch is never recorded again by the code after
// it, so running with no names refuses rather than rewrite them all with the current marker.
const only = process.argv.slice(2);
if (only.length === 0) {
  process.stderr.write(`Name the scenarios to record: ${scenarios.map((one) => one.name).join(", ")}\n`);
  process.exit(1);
}
// A name that matches no scenario would record nothing and look done.
const unknown = only.filter((name) => !scenarios.some((one) => one.name === name));
if (unknown.length > 0) {
  process.stderr.write(`No scenario is named ${unknown.join(", ")}; the scenarios are: ${scenarios.map((one) => one.name).join(", ")}\n`);
  process.exit(1);
}

const env = await timeSkippingEnvironment();
const bundles = new Map<string, Awaited<ReturnType<typeof bundle>>>();
for (const scenario of scenarios.filter((one) => only.includes(one.name))) {
  const path = scenario.workflows ?? WORKFLOWS;
  const current = bundles.get(path) ?? (await bundle(path));
  bundles.set(path, current);
  const app = appFixture({ rounds: scenario.rounds as never, ...(scenario.grant_list === undefined ? {} : { grant_list: scenario.grant_list }) });
  const listing = { set_acts: { record_note: "read_grant" }, set_key: "set-key-for-the-recorded-history" };
  const activities = createAgentTaskActivities({ ...app.deps, ...(scenario.grant_list === undefined ? { invoke } : listing) });
  const taskQueue = freshQueue();
  const spec = taskSpec({ task_id: `tsk_history_${scenario.name}`, correlation_id: `cor_history_${scenario.name.replaceAll("-", "_")}`, ...scenario.spec });
  scenario.prepare?.(app, (one) => env.client.workflow.getHandle(spec.task_id).signal(AGENT_RUNTIME_NAMES.signal_trigger, one));
  const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities });
  const handle = await env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
    workflowId: spec.task_id,
    taskQueue,
    args: [spec],
    signal: AGENT_RUNTIME_NAMES.signal_trigger,
    signalArgs: [trigger("v1")],
  });
  await scenario.drive({ signal: (name, arg) => handle.signal(name, arg), result: () => handle.result() });
  const history = await handle.fetchHistory();
  if (scenario.running === true) await handle.terminate("recorded mid-wait");
  writeFileSync(new URL(`../histories/${scenario.name}.json`, import.meta.url), `${historyToJSON(history)}\n`);
  await worker.stop();
  process.stdout.write(`recorded ${scenario.name}\n`);
}

await env.teardown();
