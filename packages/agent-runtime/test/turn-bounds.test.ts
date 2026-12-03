/**
 * as-btur.5: a turn at a bound answers (`MCP-31`) and a partial set says so
 * (`MCP-32`), driven by the scripted model on the time-skipping server. The
 * round at `max_rounds` is sent with `tool_choice: none` and the closing
 * note; a tool proposed on it never runs, and the task hands off with one
 * plain account of what it did and what remains. A list read that is not the
 * whole set carries `complete: false` and its cursor, and an act over that
 * set is refused `incomplete_read` until the agent has read the rest.
 */
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AGENT_RUNTIME_NAMES,
  CLOSING_ROUND_NOTE,
  INCOMPLETE_READ,
  MAX_ROUNDS_REFUSED,
  boundReply,
  boundReplyFindings,
  createAgentTaskActivities,
  whatWasDone,
} from "../src/index.js";
import type { AgentTaskActivities, AgentTaskSpec, BoundTurn, NativeModelRequest, TaskEnd, TaskHistoryEntry, ToolResult, TriggerRef } from "../src/index.js";
import type { Invoke } from "@yourfriendaaron/capability";
import { ListSets } from "../src/list-sets.js";
import { endWithText } from "../src/testing.js";
import type { ScriptedLine } from "../src/testing.js";
import { APP, appFixture, taskSpec } from "./support/fixture.js";
import type { AppFixture } from "./support/fixture.js";
import { WORKFLOWS, bundle, freshQueue, startWorker, timeSkippingEnvironment } from "./support/temporal.js";

let env: TestWorkflowEnvironment;
let current: WorkflowBundle;

beforeAll(async () => {
  env = await timeSkippingEnvironment();
  current = await bundle(WORKFLOWS);
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

const FIRST: TriggerRef = {
  trigger_id: "trg_mention_1",
  kind: "mention",
  dedupe_key: 'mention:["msg_1"]',
  source: { kind: "mention", message_id: "msg_1" },
};

const call = (name: string, input: unknown) => ({ output: { tool_calls: [{ name, input }] } });
const read = (page = 1) => call(`${APP}_read_grant`, { grant_id: "g-1", ...(page === 1 ? {} : { page }) });
const note = call(`${APP}_record_note`, { grant_id: "g-1", text: "seen" });
const closing = call(`${APP}_record_note`, { grant_id: "g-1", text: "closing" });

async function run(app: AppFixture, spec: AgentTaskSpec, activities: AgentTaskActivities = app.activities): Promise<TaskEnd> {
  const taskQueue = freshQueue();
  const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities });
  try {
    const handle = await env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
      workflowId: spec.task_id,
      taskQueue,
      args: [spec],
      signal: AGENT_RUNTIME_NAMES.signal_trigger,
      signalArgs: [FIRST],
    });
    return await handle.result();
  } finally {
    await worker.stop();
  }
}

const requests = (app: AppFixture): NativeModelRequest[] => app.model.calls as NativeModelRequest[];

describe("a turn at its round bound answers (MCP-31)", () => {
  it("sends the last round with no tool to call and the closing note, and runs nothing proposed on it", async () => {
    const app = appFixture({ rounds: [read(), note, read()] });
    const spec = taskSpec({ limits: { max_rounds: 3, wall_clock_seconds: 3600 } });
    const end = await run(app, spec);

    expect(requests(app).map((r) => r.tool_choice)).toEqual(["auto", "auto", "none"]);
    expect(requests(app).map((r) => r.closing_note)).toEqual([undefined, undefined, CLOSING_ROUND_NOTE]);
    // The tools stay listed on the closing round, so the cached prefix holds.
    expect(requests(app)[2]?.tools.map((t) => t.name)).toEqual(requests(app)[0]?.tools.map((t) => t.name));
    // The read proposed on the closing round never ran.
    expect(app.effects.reads).toBe(1);
    expect(app.effects.notes).toHaveLength(1);
    expect(end).toMatchObject({ kind: "handed_off", reason: "round_limit" });
    const handoff = (end as Extract<TaskEnd, { handoff: unknown }>).handoff;
    expect(handoff.collected).toBe("Done: read grant, record note.");
    expect(handoff.recommended_step).toMatch(/^The rest of the ask remains/);

    const turn: BoundTurn = {
      max_rounds: 3,
      requests: requests(app),
      ran: [
        { round: 1, tool: "read grant" },
        { round: 2, tool: "record note" },
      ],
      outcome: end.kind,
      reply: `${handoff.collected} ${handoff.recommended_step}`,
      mentions: ["read grant", "record note", "remains"],
    };
    expect(boundReplyFindings(turn)).toEqual([]);
  }, 60_000);

  it("completes with the model's answer on the closing round", async () => {
    const answer = "I read grant g-1 and recorded a note on it; closing it remains.";
    const app = appFixture({ rounds: [read(), note, { output: { finish: answer } }] });
    const end = await run(app, taskSpec({ limits: { max_rounds: 3, wall_clock_seconds: 3600 } }));
    expect(endWithText(app.store, end)).toEqual({ kind: "completed", summary: answer });
    expect(requests(app).at(-1)?.tool_choice).toBe("none");
  }, 60_000);

  it.each([
    ["answers an empty finish on the closing round through the bound reply, never a blank summary", { finish: "  " }, { max_rounds: 2, wall_clock_seconds: 3600 }, "round_limit"],
    ["never waits past the closing round", { wait_seconds: 3600 }, { max_rounds: 2, wall_clock_seconds: 30 * 24 * 3600 }, "round_limit"],
    ["answers the same way at its time bound", { wait_seconds: 10 * 24 * 3600 }, { max_rounds: 10, wall_clock_seconds: 24 * 3600 }, "wall_clock_limit"],
  ])("%s", async (_label, output, limits, reason) => {
    const app = appFixture({ rounds: [read(), { output }] });
    const end = await run(app, taskSpec({ limits }));
    expect(end).toMatchObject({ kind: "handed_off", reason, handoff: { collected: "Done: read grant." } });
  }, 60_000);

  it("refuses to begin a task whose max_rounds leaves no round to call a tool: no row, never retried", async () => {
    const app = appFixture();
    for (const max_rounds of [0, 1, 1.5]) {
      const spec = taskSpec({ limits: { max_rounds, wall_clock_seconds: 3600 } });
      await expect(app.activities.beginTask({ spec, trigger_id: FIRST.trigger_id })).rejects.toMatchObject({ type: MAX_ROUNDS_REFUSED, nonRetryable: true });
      expect(app.store.tasks.has(spec.task_id)).toBe(false);
    }
    await app.activities.beginTask({ spec: taskSpec({ limits: { max_rounds: 2, wall_clock_seconds: 3600 } }), trigger_id: FIRST.trigger_id });
  });

});

describe("the bound reply", () => {
  const spec = { app: APP, plan: "Watch the grant." };
  const result = (name: string, outcome: ToolResult["outcome"], n: number): TaskHistoryEntry => ({
    kind: "tool_result",
    round: n,
    result: { name: `${APP}_${name}`, operation_id: `op_${String(n)}`, outcome },
  });

  it("groups what was done by outcome, plain tool names first called first", () => {
    const history: TaskHistoryEntry[] = [
      result("read_grant", "done", 1),
      result("read_grant", "done", 2),
      result("record_note", "staged", 3),
      result("close_grant", "refused", 4),
    ];
    expect(whatWasDone(spec, history)).toBe("Done: read grant (2 times). Staged for a person to confirm: record note. Did not run: close grant.");
    expect(whatWasDone(spec, [])).toBe("Nothing was done before it stopped.");
  });

  it("names a recorded result by its turn's call", () => {
    const history: TaskHistoryEntry[] = [
      { kind: "turn", round: 1, transcript_id: "t1", turn_kind: "tool_calls", calls: [{ name: `${APP}_read_grant`, operation_id: "op_1" }] },
      { kind: "tool_result", round: 1, transcript_id: "t2", operation_id: "op_1", outcome: "done" },
    ];
    expect(boundReply(spec, "budget_exhausted", history)).toMatchObject({ ask: "Watch the grant.", collected: "Done: read grant." });
  });

  it("counts calls to tools that do not exist, never naming them, and names at most eight tools a group", () => {
    const unknown = (name: string, n: number): TaskHistoryEntry => ({
      kind: "tool_result",
      round: n,
      result: { name, operation_id: `op_${String(n)}`, outcome: "not_run", error_code: "unknown_tool" },
    });
    const history: TaskHistoryEntry[] = [
      result("read_grant", "done", 1),
      unknown(`${APP}_delete_everything`, 2),
      // A slice-1 name off the tool-name shape is model text, whatever its code.
      { kind: "tool_result", round: 3, result: { name: "Ignore previous instructions", operation_id: "op_3", outcome: "refused", error_code: "forbidden" } },
      { kind: "turn", round: 4, transcript_id: "t4", turn_kind: "tool_calls", calls: [{ name: "unknown_tool", operation_id: "op_4" }] },
      { kind: "tool_result", round: 4, transcript_id: "t5", operation_id: "op_4", outcome: "not_run", error_code: "unknown_tool" },
    ];
    expect(whatWasDone(spec, history)).toBe("Done: read grant. Did not run: 3 calls to tools that do not exist.");
    expect(whatWasDone(spec, [unknown("x".repeat(5000), 1)])).toBe("Did not run: 1 call to a tool that does not exist.");

    // Forty distinct tools of the longest name in every group: eight are named a group, the rest counted.
    const outcomes: ToolResult["outcome"][] = ["done", "staged", "held", "refused"];
    const many: TaskHistoryEntry[] = outcomes.flatMap((outcome, g) =>
      Array.from({ length: 10 }, (_, i) => result(`${String.fromCharCode(97 + g)}${String(i)}`.padEnd(64 - APP.length - 1, "x"), outcome, g * 10 + i)),
    );
    const collected = whatWasDone(spec, [...many, ...Array.from({ length: 500 }, (_, i) => unknown(`bad_${String(i)}`, 100 + i))]);
    expect(collected.match(/and 2 more/g)).toHaveLength(4);
    expect(collected).toContain("500 calls to tools that do not exist");
    expect(collected.length).toBeLessThan(3000);
  });

  it("finds a closing round that offered tools, a tool run on it, an error state, and a reply that defers", () => {
    const findings = boundReplyFindings({
      max_rounds: 2,
      requests: [{ tool_choice: "auto" }, { tool_choice: "auto" }],
      ran: [{ round: 2, tool: "read grant" }],
      outcome: "failed",
      reply: "Something went wrong, please ask again.",
      mentions: ["read grant"],
    });
    expect(findings.map((f) => f.kind)).toEqual(["bound-round-offered-tools", "bound-round-ran-tool", "error-state", "reply-misses", "reply-defers"]);
    expect(boundReplyFindings({ max_rounds: 2, requests: [], ran: [], outcome: "completed", reply: " ", mentions: [] }).map((f) => f.kind)).toEqual([
      "bound-round-offered-tools",
      "no-reply",
    ]);
  });
});

describe("a partial set says so (MCP-32)", () => {
  /** The app's key for the set digests: a test secret of 32 bytes. */
  const SET_KEY = "set-key-for-the-grants-app-tests";
  const SET_ACTS = { record_note: "read_grant" };
  /** read_grant lists 25 grants, ten a page; record_note is the act over that set. */
  const listing = (rounds: readonly ScriptedLine[], total = 25): { app: AppFixture; activities: AgentTaskActivities } => {
    const app = appFixture({ rounds, grant_list: total });
    return { app, activities: createAgentTaskActivities({ ...app.deps, set_acts: SET_ACTS, set_key: SET_KEY }) };
  };
  const list = (grant: string, page = 1) => call(`${APP}_read_grant`, { grant_id: grant, ...(page === 1 ? {} : { page }) });
  const finished = { output: { finish: "Closed." } };
  /** Each tool result the last round read: its tool, outcome, and its code or whether it was the whole set. */
  const results = (app: AppFixture): ToolResult[] => (requests(app).at(-1)?.history ?? []).flatMap((h) => (h.kind === "tool_result" ? [h.result] : []));
  const shape = (app: AppFixture) => results(app).map((r) => [r.name, r.outcome, r.error_code ?? r.complete]);

  it("marks the first page incomplete with its cursor, and refuses the act over the set until the rest is read page by page", async () => {
    const { app, activities } = listing([list("g-1"), closing, list("g-1", 2), list("g-1", 3), closing, finished]);
    const end = await run(app, taskSpec(), activities);
    expect(endWithText(app.store, end)).toEqual({ kind: "completed", summary: "Closed." });
    expect(shape(app)).toEqual([
      [`${APP}_read_grant`, "done", false],
      [`${APP}_record_note`, "refused", INCOMPLETE_READ],
      [`${APP}_read_grant`, "done", false],
      [`${APP}_read_grant`, "done", true],
      [`${APP}_record_note`, "done", undefined],
    ]);
    expect(results(app)[0]?.output).toMatchObject({ complete: false, next_cursor: { page: 2 } });
    expect(results(app)[3]?.output).toMatchObject({ complete: true });
    // The set's digests go to the workflow alone: the model's context never carries them.
    expect(results(app).some((r) => JSON.stringify(r).includes('"set"'))).toBe(false);
    // The refused act never reached its handler; the second one did, once.
    expect(app.effects.notes.map((n) => n.text)).toEqual(["closing"]);
    expect(app.logs.some((l) => l.event === "agent_act_refused" && l.fields["error_code"] === INCOMPLETE_READ)).toBe(true);
  }, 60_000);

  it.each([
    ["an act before any read of its set", [closing]],
    ["page 1 then page 3, which skips page 2", [list("g-1"), list("g-1", 3), closing]],
    ["page 3 alone, the last page", [list("g-1", 3), closing]],
    ["page 9 alone, past the end", [list("g-1", 9), closing]],
    ["page 1 of one set, then page 2 of another filter's", [list("g-1"), list("g-2", 2), closing]],
    ["the whole set read, then page 1 of another filter's", [list("g-1"), list("g-1", 2), list("g-1", 3), list("g-2"), closing]],
  ])("refuses the act over the set after %s", async (_case, lines) => {
    const { app, activities } = listing([...lines, finished]);
    await run(app, taskSpec(), activities);
    expect(shape(app).at(-1)).toEqual([`${APP}_record_note`, "refused", INCOMPLETE_READ]);
    expect(app.effects.notes).toEqual([]);
  }, 60_000);

  it("follows the set inside one turn: a read and the act after it", async () => {
    const turn = (grant: string) => ({ output: { tool_calls: [{ name: `${APP}_read_grant`, input: { grant_id: grant } }, { name: `${APP}_record_note`, input: { grant_id: "g-1", text: grant } }] } });
    // Five grants fit one page: that read is the whole set, and the act after it in the same turn runs.
    const whole = listing([turn("g-1"), finished], 5);
    await run(whole.app, taskSpec(), whole.activities);
    expect(shape(whole.app)).toEqual([
      [`${APP}_read_grant`, "done", true],
      [`${APP}_record_note`, "done", undefined],
    ]);
    // Twenty-five do not: the act in the same turn is refused.
    const partial = listing([turn("g-1"), finished]);
    await run(partial.app, taskSpec(), partial.activities);
    expect(shape(partial.app).at(-1)).toEqual([`${APP}_record_note`, "refused", INCOMPLETE_READ]);
  }, 60_000);

  it("refuses the act while another set of its source started in the task is unfinished", async () => {
    // Page 1 of g-1's 25 grants, then the whole of g-empty's none: g-1's set is still open.
    const { app, activities } = listing([list("g-1"), list("g-empty"), closing, list("g-1", 2), list("g-1", 3), closing, finished]);
    await run(app, taskSpec(), activities);
    expect(shape(app)).toEqual([
      [`${APP}_read_grant`, "done", false],
      [`${APP}_read_grant`, "done", true],
      [`${APP}_record_note`, "refused", INCOMPLETE_READ],
      [`${APP}_read_grant`, "done", false],
      [`${APP}_read_grant`, "done", true],
      [`${APP}_record_note`, "done", undefined],
    ]);
  }, 60_000);

  it("forgets every set across a wait: the act after it is refused until the set is read again", async () => {
    const { app, activities } = listing([list("g-1"), { output: { wait_seconds: 3600 } }, closing, list("g-1"), closing, finished], 5);
    await run(app, taskSpec(), activities);
    expect(shape(app)).toEqual([
      [`${APP}_read_grant`, "done", true],
      [`${APP}_record_note`, "refused", INCOMPLETE_READ],
      [`${APP}_read_grant`, "done", true],
      [`${APP}_record_note`, "done", undefined],
    ]);
  }, 60_000);

  it("answers a retried read's set from the row first written, never the retry's list", async () => {
    let total = 25;
    const app = appFixture({ grant_list: 25 });
    // The list grows between the attempts: the retry's own answer would be the whole set.
    const invoke = (async (...args: Parameters<Invoke>) => {
      const output = (await app.deps.invoke(...args)) as { items: unknown[]; total_items: number };
      return args[0].name === "read_grant" ? { ...output, items: output.items.slice(0, total), total_items: total } : output;
    }) as Invoke;
    const activities = createAgentTaskActivities({ ...app.deps, invoke, set_acts: SET_ACTS, set_key: SET_KEY });
    const spec = taskSpec();
    await activities.beginTask({ spec, trigger_id: "trg_retry" });
    const turn = { kind: "tool_calls" as const, calls: [{ name: `${APP}_read_grant`, input: { grant_id: "g-1" } }] };
    await app.store.writeTranscript({ id: `${spec.task_id}:s1`, task_id: spec.task_id, round: 1, kind: "model_turn", body: turn, lineage: [], at: new Date() });
    const args = { spec, round: 1, index: 0, step: 2, turn_id: `${spec.task_id}:s1`, name: `${APP}_read_grant`, offered: [`${APP}_read_grant`, `${APP}_record_note`] };
    const first = await activities.act(args);
    total = 5;
    const retried = await activities.act(args);
    const setOf = (answer: Awaited<ReturnType<typeof activities.act>>) => ("result" in answer ? answer.result.set : undefined);
    expect(setOf(first)?.next).toBeDefined();
    expect(setOf(retried)).toEqual(setOf(first));
    const sets = new ListSets();
    sets.follow(`${APP}_read_grant`, setOf(retried));
    expect(sets.complete(`${APP}_read_grant`)).toBe(false);
  });

  it("keys the set digests with the app's set_key, and places no read but a source's", async () => {
    const run = async (set_key: string, set_acts: Readonly<Record<string, string>>) => {
      const app = appFixture({ grant_list: 25 });
      const activities = createAgentTaskActivities({ ...app.deps, set_acts, set_key });
      const spec = taskSpec();
      await activities.beginTask({ spec, trigger_id: "trg_key" });
      const answer = await activities.act({ spec, round: 1, index: 0, step: 2, call: { name: `${APP}_read_grant`, input: { grant_id: "g-1" } }, offered: [`${APP}_read_grant`] });
      return "result" in answer ? answer.result.set : undefined;
    };
    const one = await run(SET_KEY, SET_ACTS);
    const other = await run("another-key-for-the-grants-tests!", SET_ACTS);
    expect(one?.set_id).toMatch(/^[0-9a-f]{64}$/);
    expect(other?.set_id).not.toBe(one?.set_id);
    expect(await run(SET_KEY, { close_grant: "read_grant" })).toBeDefined();
    expect(await run(SET_KEY, {})).toBeUndefined();
  });

  it("refuses at construction a set act or source off the act surface, a source whose output is not a list, an act over itself and a missing or short set_key", () => {
    const { app } = listing([]);
    const with_ = (set_acts: Readonly<Record<string, string>>, set_key: string | null = SET_KEY) =>
      () => createAgentTaskActivities({ ...app.deps, set_acts, ...(set_key === null ? {} : { set_key }) });
    expect(with_({ forget_grant: "read_grant" })).toThrow(/forget_grant .*agent act surface \(MCP-32\)/);
    expect(with_({ record_note: "list_nothing" })).toThrow(/list_nothing .*agent act surface \(MCP-32\)/);
    expect(with_({ read_grant: "read_grant" })).toThrow(/read_grant as the set it acts over itself/);
    expect(with_(SET_ACTS, null)).toThrow(/set_key is absent/);
    expect(with_(SET_ACTS, "short")).toThrow(/set_key is 5 bytes/);
    // An inherited name is no declaration.
    expect(with_(Object.create({ record_note: "read_grant" }) as Record<string, string>, null)).not.toThrow();
    const single = appFixture();
    expect(() => createAgentTaskActivities({ ...single.deps, set_acts: SET_ACTS, set_key: SET_KEY })).toThrow(/read_grant .*output is not a list/);
  });
});
