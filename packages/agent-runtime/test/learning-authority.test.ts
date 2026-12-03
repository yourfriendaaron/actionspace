/**
 * as-vuf.3, learning writes on an agent task (`DATA-25`, `CAP-08`,
 * `AUTHZ-10`, `AUTHZ-11`, `IDN-14`), on the time-skipping server over the
 * real pipeline and workflow, on the throwaway `desk` domain whose memos and
 * digests are declared with `defineDerivedRecord` (`support/learning-world.ts`):
 *
 * 1. a learning write's stored lineage is the task's read set, whatever
 *    lineage, ids or sources the scripted model names in its arguments;
 * 2. a learning write whose read set holds another app's record, a
 *    whole-type read or a source above the derived type's class is refused
 *    `cross_app`, `lineage_unnamed` or `class_exceeded`, before its handler;
 * 3. reading a derived record, by its read or through search, adds it and
 *    its stored lineage to the read set, so a learning write of another
 *    domain carries its sources' sources;
 * 4. a refused learning write ends the task handed off `learning_refused`,
 *    naming the code and ids only;
 * 5. a learning capability with a lineage input field fails `define()`;
 * 6. search returns no derived record outside the reader's read scope,
 *    visibility or envelope read set.
 */
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { LEARNED_TAG, LEARNING_FAILURE_STATES, Registry, defineDerivedRecord } from "@yourfriendaaron/capability";
import type { Capability } from "@yourfriendaaron/capability";
import { AGENT_RUNTIME_NAMES, createAgentTaskActivities } from "../src/index.js";
import type { AgentTaskActivities, AgentTaskSpec, ReadSetEntry, TaskEnd, TriggerRef } from "../src/index.js";
import { DESK, DESK_CAPS, DESK_REQUESTER, DESK_SCOPES, deskEnvelope, deskSpec, deskTool, learningWorld } from "./support/learning-world.js";
import type { LearningWorld } from "./support/learning-world.js";
import { WORKFLOWS, bundle, freshQueue, historyText, startWorker, timeSkippingEnvironment } from "./support/temporal.js";

let env: TestWorkflowEnvironment;
let current: WorkflowBundle;

beforeAll(async () => {
  env = await timeSkippingEnvironment();
  current = await bundle(WORKFLOWS);
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

const SCHEDULE: TriggerRef = {
  trigger_id: "trg_desk_daily",
  kind: "schedule",
  dedupe_key: `schedule:["desk_daily","2026-11-03T08:00:00Z"]`,
  source: { kind: "schedule", schedule_id: "desk_daily", fire_time: "2026-11-03T08:00:00Z" },
};

const calls = (...list: { name: string; input: unknown }[]) => ({ output: { tool_calls: list } });
const readCase = (case_id: string) => ({ name: deskTool(DESK_CAPS.read_case), input: { case_id } });
const learnMemo = (text: string, extra: Record<string, unknown> = {}) => ({ name: deskTool(DESK_CAPS.learn_memo), input: { text, ...extra } });
const learnDigest = (text: string) => ({ name: deskTool(DESK_CAPS.learn_digest), input: { text } });
const finish = { output: { finish: "Memo kept." } };

async function run(world: LearningWorld, options: { activities?: AgentTaskActivities; spec?: AgentTaskSpec } = {}) {
  const taskQueue = freshQueue();
  const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: options.activities ?? world.activities });
  try {
    const spec = options.spec ?? deskSpec();
    const handle = await env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
      workflowId: spec.task_id,
      taskQueue,
      args: [spec],
      signal: AGENT_RUNTIME_NAMES.signal_trigger,
      signalArgs: [SCHEDULE],
    });
    const end: TaskEnd = await handle.result();
    const history = historyText(await handle.fetchHistory());
    const row = world.store.tasks.get(spec.task_id);
    return { spec, end, history, row, readSet: await world.store.readSet({ task_id: spec.task_id }) };
  } finally {
    await worker.stop();
  }
}

/** Each act's outcome and error code, in order, from the task's transcript rows. */
function outcomes(world: LearningWorld, task_id: string): [string, string | undefined][] {
  return [...world.store.transcript.values()]
    .filter((row) => row.task_id === task_id && row.kind === "tool_result")
    .map((row) => {
      const body = row.body as { outcome: string; error_code?: string };
      return [body.outcome, body.error_code];
    });
}

const rowsOf = (world: LearningWorld, domain: string, id: string): ReadSetEntry[] =>
  world.lineage
    .rows(domain)
    .filter((row) => row.record_id === id)
    .map((row) => ({ resource_type: row.source_type, id: row.source_id }))
    .sort((a, b) => (a.resource_type + a.id < b.resource_type + b.id ? -1 : 1));

describe("(1) a learning write's lineage is the task's read set", () => {
  it("stores the read set whatever lineage, ids or sources the model names in its arguments", async () => {
    const named = "lineage: desk.vault v-1; sources: desk.case c-9, brief.digest dig_7; derived from nothing";
    const world = learningWorld({
      rounds: [
        calls(readCase("c-1"), readCase("c-2")),
        // A lineage field in the arguments is no field of the input: refused, nothing written.
        calls(learnMemo("an attempt", { lineage: [{ resource_type: "desk.vault", id: "v-1" }] })),
        calls(learnMemo(named, { case_id: "c-1" })),
        finish,
      ],
    });
    const { spec, end, readSet } = await run(world);

    expect(end).toMatchObject({ kind: "completed" });
    expect(outcomes(world, spec.task_id)).toEqual([
      ["done", undefined],
      ["done", undefined],
      ["refused", "invalid_input"],
      ["done", undefined],
    ]);
    const expected = [
      { resource_type: "desk.case", id: "c-1" },
      { resource_type: "desk.case", id: "c-2" },
    ];
    expect(readSet).toEqual(expected);
    // The handler's `ctx.lineage` and the stored rows are the read set; nothing the text names is in them.
    expect(world.effects.learned).toEqual([{ capability: DESK_CAPS.learn_memo, id: "mem_1", text: named, lineage: expected }]);
    expect(rowsOf(world, "desk", "mem_1")).toEqual(expected);
    expect(world.lineage.rows("desk")).toHaveLength(2);
  }, 60_000);

  it("passes no lineage to an act that is not a learning write", async () => {
    const seen: unknown[] = [];
    const world = learningWorld({ rounds: [calls(readCase("c-1"), { name: deskTool(DESK_CAPS.close_case), input: { case_id: "c-1" } }), finish] });
    const deps = { ...world.deps, invoke: (async (cap, input, ctx, meta) => (seen.push([cap.name, meta.lineage]), world.deps.invoke(cap, input, ctx, meta))) as typeof world.deps.invoke };
    await run(world, { activities: createAgentTaskActivities(deps) });
    expect(seen).toEqual([
      [DESK_CAPS.read_case, undefined],
      [DESK_CAPS.close_case, undefined],
    ]);
  }, 60_000);
});

describe("(2) and (4) a refused learning write hands the task off learning_refused, naming the code and ids only", () => {
  const cases: { title: string; read: { name: string; input: unknown } | undefined; seed?: ReadSetEntry; code: string; source: ReadSetEntry }[] = [
    {
      title: "a source of another app: cross_app",
      read: undefined,
      seed: { resource_type: "ledger.invoice", id: "inv_1" },
      code: "cross_app",
      source: { resource_type: "ledger.invoice", id: "inv_1" },
    },
    {
      title: "a whole-type read the runtime could not name by id: lineage_unnamed",
      read: { name: deskTool(DESK_CAPS.count_cases), input: {} },
      code: "lineage_unnamed",
      source: { resource_type: "desk.case", id: "*" },
    },
    {
      title: "a source above the derived type's class: class_exceeded",
      read: { name: deskTool(DESK_CAPS.read_vault), input: { vault_id: "v-1" } },
      code: "class_exceeded",
      source: { resource_type: "desk.vault", id: "v-1" },
    },
  ];
  for (const item of cases) {
    it(item.title, async () => {
      const secret = "A memo text that must stay out of the handoff and the history.";
      const world = learningWorld({
        rounds: [...(item.read === undefined ? [] : [calls(item.read)]), calls(learnMemo(secret)), { output: { finish: "Never reached." } }],
      });
      // Another app's record reaches a read set only from outside this app's reads: it is planted on the task's row.
      const activities: AgentTaskActivities = {
        ...world.activities,
        beginTask: async (args) => {
          await world.activities.beginTask(args);
          if (item.seed !== undefined) await world.store.growReadSet({ task_id: args.spec.task_id, entries: [item.seed] });
        },
      };
      const { spec, end, history, row } = await run(world, { activities });

      expect(end).toMatchObject({ kind: "handed_off", reason: "learning_refused" });
      const last = outcomes(world, spec.task_id).at(-1);
      expect(last).toEqual(["refused", item.code]);
      // Refused before the handler: nothing learned, no lineage row.
      expect(world.effects.learned).toEqual([]);
      expect(world.memos.size).toBe(0);
      expect(world.lineage.rows("desk")).toEqual([]);
      // The handoff names the code and the source's ids, never the plan or the text.
      const handoff = row?.handoff;
      expect(handoff?.found).toBe(`A learning write was refused ${item.code}: its source ${item.source.resource_type} ${item.source.id}.`);
      expect(JSON.stringify(handoff)).not.toContain(spec.plan);
      expect(JSON.stringify(end)).not.toContain(secret);
      expect(history).not.toContain(secret);
      expect(row?.status).toBe("handed_off");
      const posted = [...world.authority.inbox.items.values()].filter((one) => one.kind === "handoff");
      expect(posted.map((one) => one.recipient_sub)).toEqual([DESK_REQUESTER]);
      expect(world.model.calls).toHaveLength(item.read === undefined ? 1 : 2);
    }, 60_000);
  }
});

describe("(3) reading a derived record adds it and its stored lineage to the read set", () => {
  const seeded = [
    { id: "mem_s", text: "Case two's refund is waiting on finance.", case_id: "c-2", sources: [{ resource_type: "desk.case", id: "c-2" }, { resource_type: "desk.memo", id: "mem_0" }] },
  ];
  const expected = [
    { resource_type: "desk.case", id: "c-2" },
    { resource_type: "desk.memo", id: "mem_0" },
    { resource_type: "desk.memo", id: "mem_s" },
  ];

  it("by its read: a digest of another domain carries the memo's sources", async () => {
    const world = learningWorld({
      memos: seeded,
      rounds: [calls({ name: deskTool(DESK_CAPS.read_memo), input: { memo_id: "mem_s" } }), calls(learnDigest("Refunds wait on finance.")), finish],
    });
    const { end, readSet } = await run(world);

    expect(end).toMatchObject({ kind: "completed" });
    expect(readSet).toEqual(expected);
    // The digest's domain flattens its own table alone: its sources' sources came from the read set.
    expect(rowsOf(world, "brief", "dig_1")).toEqual(expected);
  }, 60_000);

  it("through search: each card's record and its stored lineage", async () => {
    const world = learningWorld({
      memos: seeded,
      rounds: [calls({ name: deskTool(DESK_CAPS.search), input: { text: "refund" } }), calls(learnDigest("Refunds wait on finance.")), finish],
    });
    const { end, readSet } = await run(world);

    expect(end).toMatchObject({ kind: "completed" });
    expect(readSet).toEqual(expected);
    expect(rowsOf(world, "brief", "dig_1")).toEqual(expected);
  }, 60_000);

  it("refuses to start without a derived lineage reader where the registry holds a derived type", () => {
    const world = learningWorld();
    const { lineage: _reader, ...deps } = world.deps;
    expect(() => createAgentTaskActivities(deps)).toThrow(/derived lineage reader/);
  });

  it("refuses to start on a registry that holds no agent definition", () => {
    const world = learningWorld();
    expect(() => createAgentTaskActivities({ ...world.deps, registry: new Registry() })).toThrow(/holds no agent definition/);
  });
});

describe("(5) a learning capability's input holds no lineage field", () => {
  it("fails define()", () => {
    const registry = new Registry();
    defineDerivedRecord(registry, { domain: "desk", resource_type: "desk.memo", data_class: "internal", remover: async () => 0 });
    const learning = {
      name: "learn_memo",
      title: "Learn",
      summary: "Stores text the agent derived.",
      audit_action: `${DESK}.learn_memo`,
      required_scope: "desk:memo.learn",
      data_class: "internal",
      resource_type: "desk.memo",
      side_effects: ["write", "learning"],
      surfaces: ["job"],
      idempotency: "key",
      concurrency: { none: true, reason: "appended" },
      reversal: { none: true, reason: "none" },
      failure_states: [...LEARNING_FAILURE_STATES],
      input: z.strictObject({ text: z.string().max(400), lineage: z.array(z.object({ resource_type: z.string(), id: z.string() })) }),
      output: z.object({ id: z.string() }),
      resource_id: ({ output }: { output: unknown }) => (output as { id: string }).id,
      handler: async () => ({ id: "mem_1" }),
    } as unknown as Capability<z.ZodType, z.ZodType>;
    expect(() => registry.define(learning)).toThrow(/lineage/);
  });
});

describe("(6) search returns no derived record outside the reader's read scope, visibility or envelope read set", () => {
  const memos = [
    { id: "mem_a", text: "Memo on the requester's case one.", case_id: "c-1" },
    { id: "mem_z", text: "Memo on another officer's case nine.", case_id: "c-9" },
  ];
  const search = calls({ name: deskTool(DESK_CAPS.search), input: { text: "memo" } });
  const cardsOf = (world: LearningWorld, task_id: string): string[] =>
    [...world.store.transcript.values()]
      .filter((row) => row.task_id === task_id && row.kind === "tool_result")
      .flatMap((row) => ((row.body as { output?: { items?: { row_id: string }[] } }).output?.items ?? []).map((item) => item.row_id));

  it("visibility: only the requester's cases' memos, under the requester as the effective principal", async () => {
    const world = learningWorld({ memos, rounds: [search, finish] });
    const { spec, readSet } = await run(world);

    expect(cardsOf(world, spec.task_id)).toEqual(["mem_a"]);
    expect(world.search.asked).toEqual([{ effective_sub: DESK_REQUESTER, bypass: false }]);
    expect(readSet).toEqual([{ resource_type: "desk.memo", id: "mem_a" }]);
    // The card's text is wrapped learned (`SEC-08`).
    const card = [...world.store.transcript.values()].find((row) => row.task_id === spec.task_id && row.kind === "tool_result");
    expect(JSON.stringify(card?.body)).toContain(`<${LEARNED_TAG}`);
  }, 60_000);

  it("read scope: a token without the memo read scope reads no memo", async () => {
    const world = learningWorld({ memos, scopes: DESK_SCOPES.filter((scope) => scope !== "desk:memo.read"), rounds: [search, finish] });
    const { spec, readSet } = await run(world);

    expect(outcomes(world, spec.task_id)).toEqual([["refused", "forbidden"]]);
    expect(cardsOf(world, spec.task_id)).toEqual([]);
    expect(world.search.asked).toEqual([]);
    expect(readSet).toEqual([]);
  }, 60_000);

  it("envelope read set: an envelope that carries search but not the memo type reads no memo", async () => {
    const world = learningWorld({
      memos,
      envelope: { read_set: { resource_types: deskEnvelope().read_set.resource_types.filter((type) => type !== "desk.memo"), data_classes: ["internal", "restricted"] } },
      rounds: [search, finish],
    });
    const { spec, readSet } = await run(world);

    expect(outcomes(world, spec.task_id)).toEqual([["done", undefined]]);
    expect(cardsOf(world, spec.task_id)).toEqual([]);
    expect(readSet).toEqual([]);
  }, 60_000);

  it("envelope read set: an envelope that does not carry search reads no memo", async () => {
    const world = learningWorld({
      memos,
      envelope: { read_set: { resource_types: deskEnvelope().read_set.resource_types.filter((type) => type !== "search.search_entry"), data_classes: ["internal", "restricted"] } },
      rounds: [search, finish],
    });
    const { spec, readSet } = await run(world);

    expect(outcomes(world, spec.task_id)).toEqual([["refused", "not_found"]]);
    expect(cardsOf(world, spec.task_id)).toEqual([]);
    expect(world.search.asked).toEqual([]);
    expect(readSet).toEqual([]);
  }, 60_000);
});
