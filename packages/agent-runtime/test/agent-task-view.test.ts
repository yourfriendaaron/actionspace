/**
 * as-cxl.5: the live view of one agent task, `read_agent_task`, over the real
 * pipeline with in-memory ports.
 *
 * - The task's row records the cloud agent's sponsor and maintainer when
 *   `beginTask` starts it, from the task spec the kernel's envelope answer
 *   fills (`agentPeopleOf`).
 * - The requester sees each step's kind and summary, tool names, act
 *   outcomes, staged acts, waits and spend; the sponsor and maintainer the
 *   row names see the outline only (step kinds, tool names, outcomes, counts,
 *   state, spend); anyone else is answered 404 (`AUTHZ-10`, `AUTHZ-04`).
 * - The view is a projection of what the task store already holds: no model
 *   input or output reaches it and reading it writes nothing.
 * - runtime-pg's read touches `agent_tasks` (id, requester, status) and
 *   `agent_task_steps`, `agent_task_acts` and `agent_task_costs` only, its
 *   relation store reads the task's row alone, and its viewer grants reach
 *   nothing else.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DomainError, Registry, createInvoker } from "@yourfriendaaron/capability";
import type { RelationStore, UnitHandle } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "../../capability/src/testing.js";
import { AGENT_TASKS_TABLES, agentTasksTableGrants, createPgAgentTaskRelations, createPgAgentTaskView } from "../../runtime-pg/src/index.js";
import { AGENT_RUNTIME_NAMES, AGENT_TASK_RELATIONS, agentPeopleOf, defineReadAgentTask } from "../src/index.js";
import type { AgentTaskViewReader } from "../src/index.js";
import type { MemoryAgentTaskStore } from "../src/testing.js";
import { REQUESTER_SUB, appFixture, envelope, taskSpec } from "./support/fixture.js";

const TASK = "tsk_grant_watch_live";
const SPONSOR = "usr_grant_sponsor";
const MAINTAINER = "usr_grant_maintainer";
const STRANGER = "usr_other_officer";
const RESOURCE = `grants.agent_task`;
/** What the model said: kept in the transcript store, never in the view. */
const MODEL_TEXT = "The purchase request PR-77 would overrun the grant by 4,000.";

/** A task `beginTask` started from the kernel's envelope answer, as the activities leave it after three rounds: a read, a staged hold, a wait. */
async function seed(): Promise<MemoryAgentTaskStore> {
  const fixture = appFixture();
  const store = fixture.store;
  const answer = envelope({ sponsor_sub: SPONSOR, maintainer_sub: MAINTAINER });
  await fixture.activities.beginTask({ spec: taskSpec({ task_id: TASK, ...agentPeopleOf(answer) }), trigger_id: "trg_live_1" });
  const at = new Date("2026-11-04T09:00:00Z");
  // The lines `round` and `act` write: `round <n>: <turn kind>`, then `<operation id>: <outcome>`.
  await store.recordCost({ task_id: TASK, reservation_id: "res_1", amount_micro: 270, currency: "USD" });
  await store.appendStep({ task_id: TASK, step: 1, kind: "model", summary: "round 1: tool_calls", at });
  await store.recordAct({ task_id: TASK, operation_id: `${TASK}:r1:0`, capability: "read_grant", outcome: "done", at });
  await store.appendStep({ task_id: TASK, step: 2, kind: "tool", summary: `${TASK}:r1:0: done`, at });
  await store.recordCost({ task_id: TASK, reservation_id: "res_2", amount_micro: 310, currency: "USD" });
  await store.appendStep({ task_id: TASK, step: 3, kind: "model", summary: "round 2: tool_calls", at });
  await store.recordAct({ task_id: TASK, operation_id: `${TASK}:r2:0`, capability: "record_note", outcome: "staged", at });
  await store.appendStep({ task_id: TASK, step: 4, kind: "tool", summary: `${TASK}:r2:0: staged`, at });
  await store.recordCost({ task_id: TASK, reservation_id: "res_3", amount_micro: 120, currency: "EUR" });
  await store.appendStep({ task_id: TASK, step: 5, kind: "model", summary: "round 3: wait", at });
  await store.appendStep({ task_id: TASK, step: 6, kind: "wait", summary: "wait up to 3600s", at });
  await store.writeTranscript({ id: `${TASK}:s1`, task_id: TASK, round: 1, kind: "model_turn", body: { kind: "finish", summary: MODEL_TEXT }, lineage: [], at });
  return store;
}

/** The memory store's view read: the task row's state and requester, its steps, acts and costs. */
function memoryReader(store: MemoryAgentTaskStore, reads: string[]): AgentTaskViewReader {
  return {
    async read({ task_id }) {
      reads.push(task_id);
      const task = store.tasks.get(task_id);
      if (task === undefined) return undefined;
      return {
        task_id: task.task_id,
        requester_sub: task.requester_sub,
        status: task.status,
        steps: task.steps.map(({ step, kind, summary }) => ({ step, kind, summary })),
        acts: task.acts.map(({ operation_id, capability, outcome }) => ({ operation_id, capability, outcome })),
        costs: task.costs.map(({ amount_micro, currency }) => ({ amount_micro, currency })),
      };
    },
  };
}

/** The relations as `createPgAgentTaskRelations` reads them: the task row's three columns. */
function memoryRelations(store: MemoryAgentTaskStore): RelationStore {
  return {
    async isRelated({ resource, id, relations, subjectSub }) {
      const task = typeof id === "string" && resource === RESOURCE ? store.tasks.get(id) : undefined;
      if (task === undefined) return false;
      const held: Record<string, string | undefined> = {
        [AGENT_TASK_RELATIONS.requester]: task.requester_sub,
        [AGENT_TASK_RELATIONS.sponsor]: task.sponsor_sub,
        [AGENT_TASK_RELATIONS.maintainer]: task.maintainer_sub,
      };
      return relations.some((relation) => held[relation] === subjectSub);
    },
  };
}

async function world() {
  const store = await seed();
  const reads: string[] = [];
  const registry = new Registry();
  const cap = registry.define(defineReadAgentTask({ z, app: "grants", reader: memoryReader(store, reads) }));
  const { ports, memory } = memoryRuntimePorts({ app: "grants" });
  ports.relations = memoryRelations(store);
  ports.visibilitySession = { begin: async () => undefined };
  const invoke = createInvoker(ports, { registry });
  let calls = 0;
  const read = (sub: string, task_id = TASK) => {
    calls += 1;
    const caller = buildAuthzContext({
      principal: { sub, type: "user" },
      acting_for: { sub, type: "user" },
      roles: [],
      scopes: [`grants:${AGENT_RUNTIME_NAMES.read_agent_task_scope_action}`],
      claims: "fresh",
      token: { jti: `tok_view_${String(calls)}`, iss: "https://kernel.acme.test", aud: "grants", exp: 4102444800 },
    });
    return invoke(cap, { task_id }, caller, { correlation_id: `cor_view_${String(calls)}`, request_id: `req_view_${String(calls)}`, surface: "rest" });
  };
  return { store, memory, reads, read };
}

const OUTLINE_STEPS = [
  { n: 1, kind: "model" },
  { n: 2, kind: "tool", tool: "read_grant" },
  { n: 3, kind: "model" },
  { n: 4, kind: "tool", tool: "record_note" },
  { n: 5, kind: "model" },
  { n: 6, kind: "wait" },
];
const ACTS = [
  { capability: "read_grant", outcome: "done", staged: false },
  { capability: "record_note", outcome: "staged", staged: true },
];

describe("read_agent_task", () => {
  it("reads the sponsor and maintainer from the task's row, as beginTask recorded them from the envelope's answer", async () => {
    const store = await seed();
    expect(store.tasks.get(TASK)).toMatchObject({ requester_sub: REQUESTER_SUB, sponsor_sub: SPONSOR, maintainer_sub: MAINTAINER });
    // A kernel that answers neither leaves both off the spec and the row.
    expect(agentPeopleOf(envelope())).toEqual({});
    const bare = appFixture();
    await bare.activities.beginTask({ spec: taskSpec({ task_id: "tsk_no_people" }), trigger_id: "trg_bare" });
    expect(bare.store.tasks.get("tsk_no_people")?.sponsor_sub).toBeUndefined();
    expect(await memoryRelations(bare.store).isRelated({ resource: RESOURCE, id: "tsk_no_people", relations: [AGENT_TASK_RELATIONS.sponsor], subjectSub: SPONSOR })).toBe(false);
  });

  it("shows the requester each step's kind and summary, tool names, act outcomes, staged acts, waits and spend", async () => {
    const { read } = await world();
    const view = await read(REQUESTER_SUB);
    expect(view).toEqual({
      task_id: TASK,
      state: "running",
      view: "full",
      steps: [
        { n: 1, kind: "model", summary: "round 1: tool_calls" },
        { n: 2, kind: "tool", summary: `${TASK}:r1:0: done`, tool: "read_grant" },
        { n: 3, kind: "model", summary: "round 2: tool_calls" },
        { n: 4, kind: "tool", summary: `${TASK}:r2:0: staged`, tool: "record_note" },
        { n: 5, kind: "model", summary: "round 3: wait" },
        { n: 6, kind: "wait", summary: "wait up to 3600s" },
      ],
      acts: ACTS,
      waits: 1,
      counts: { steps: 6, acts: 2, staged: 1 },
      spend: [
        { amount_micro: 120, currency: "EUR" },
        { amount_micro: 580, currency: "USD" },
      ],
    });
  });

  it("shows the sponsor and the maintainer the outline only", async () => {
    const { read } = await world();
    for (const sub of [SPONSOR, MAINTAINER]) {
      const view = await read(sub);
      expect(view).toEqual({
        task_id: TASK,
        state: "running",
        view: "outline",
        steps: OUTLINE_STEPS,
        acts: ACTS,
        waits: 1,
        counts: { steps: 6, acts: 2, staged: 1 },
        spend: [
          { amount_micro: 120, currency: "EUR" },
          { amount_micro: 580, currency: "USD" },
        ],
      });
      expect(JSON.stringify(view)).not.toContain("round 1");
    }
  });

  it("answers anyone else 404, as it answers a task that does not exist, before the store is read", async () => {
    const { read, reads } = await world();
    const refusal = await read(STRANGER).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(DomainError);
    expect((refusal as DomainError).status).toBe(404);
    const missing = await read(STRANGER, "tsk_unknown").catch((error: unknown) => error);
    expect((missing as DomainError).status).toBe(404);
    expect((missing as DomainError).code).toBe((refusal as DomainError).code);
    expect(reads).toEqual([]);
  });

  it("follows the rounds as they land and stores nothing for the view", async () => {
    const { read, store, memory } = await world();
    const before = structuredClone({ task: store.tasks.get(TASK), transcript: [...store.transcript.values()] });
    const first = await read(REQUESTER_SUB);
    expect(JSON.stringify(first)).not.toContain(MODEL_TEXT);

    // The next round lands: a model step and its cost, then the task completes.
    await store.recordCost({ task_id: TASK, reservation_id: "res_4", amount_micro: 90, currency: "USD" });
    await store.appendStep({ task_id: TASK, step: 7, kind: "model", summary: "round 4: finish", at: new Date("2026-11-04T10:00:00Z") });
    await store.setStatus({ task_id: TASK, status: "completed", at: new Date("2026-11-04T10:00:01Z") });
    const next = await read(REQUESTER_SUB);
    expect(next.state).toBe("completed");
    expect(next.steps.at(-1)).toEqual({ n: 7, kind: "model", summary: "round 4: finish" });
    expect(next.spend).toContainEqual({ amount_micro: 670, currency: "USD" });

    // Reading wrote nothing: the store holds what the rounds wrote, and no audit row or change mark.
    const after = store.tasks.get(TASK);
    expect(after?.steps.length).toBe((before.task?.steps.length ?? 0) + 1);
    expect([...store.transcript.values()]).toEqual(before.transcript);
    expect(memory.rows).toEqual([]);
  });
});

describe("runtime-pg's view read", () => {
  /** A unit whose handle records each statement and answers a seeded task. */
  function recordingUnit(): { unit: UnitHandle; statements: string[] } {
    const statements: string[] = [];
    const handle = {
      query: async (text: string) => {
        statements.push(text);
        if (text.includes(AGENT_TASKS_TABLES.agent_tasks)) return { rows: [{ task_id: TASK, requester_sub: REQUESTER_SUB, status: "waiting" }] };
        if (text.includes(AGENT_TASKS_TABLES.agent_task_steps)) return { rows: [{ step: 1, kind: "wait", summary: "wait up to 60s" }] };
        if (text.includes(AGENT_TASKS_TABLES.agent_task_acts)) return { rows: [] };
        return { rows: [{ amount_micro: "42", currency: "USD" }] };
      },
    };
    return { unit: { handle }, statements };
  }

  it("reads agent_tasks' id, requester and status, and agent_task_steps, agent_task_acts and agent_task_costs, and nothing else", async () => {
    const { unit, statements } = recordingUnit();
    const reader = createPgAgentTaskView({ handleOf: (held) => held.handle as never });
    const record = await reader.read({ task_id: TASK, unit });
    expect(record).toEqual({
      task_id: TASK,
      requester_sub: REQUESTER_SUB,
      status: "waiting",
      steps: [{ step: 1, kind: "wait", summary: "wait up to 60s" }],
      acts: [],
      costs: [{ amount_micro: 42, currency: "USD" }],
    });
    const allowed = [AGENT_TASKS_TABLES.agent_tasks, AGENT_TASKS_TABLES.agent_task_steps, AGENT_TASKS_TABLES.agent_task_acts, AGENT_TASKS_TABLES.agent_task_costs];
    const named = statements.flatMap((text) => [...text.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_.]*)/gi)].map((match) => match[1]));
    expect(new Set(named)).toEqual(new Set(allowed));
    expect(statements.join("\n")).not.toMatch(/transcript|plan|envelope|execution_profile|read_set|handoff|SELECT \*/i);
    expect(statements.every((text) => text.trimStart().startsWith("SELECT"))).toBe(true);
  });

  it("grants a viewer role those columns and tables only", () => {
    const grants = agentTasksTableGrants({ worker: "agents_worker", triggers: ["grants_runtime"], viewers: ["grants_viewer"] });
    expect(grants.filter((grant) => grant.endsWith(" TO grants_viewer"))).toEqual([
      "GRANT USAGE ON SCHEMA agents TO grants_viewer",
      `GRANT SELECT (task_id, requester_sub, sponsor_sub, maintainer_sub, status) ON TABLE ${AGENT_TASKS_TABLES.agent_tasks} TO grants_viewer`,
      `GRANT SELECT ON TABLE ${AGENT_TASKS_TABLES.agent_task_steps} TO grants_viewer`,
      `GRANT SELECT ON TABLE ${AGENT_TASKS_TABLES.agent_task_acts} TO grants_viewer`,
      `GRANT SELECT ON TABLE ${AGENT_TASKS_TABLES.agent_task_costs} TO grants_viewer`,
    ]);
    expect(() => agentTasksTableGrants({ worker: "same", triggers: [], viewers: ["same"] })).toThrow(/distinct/);
  });

  it("resolves the three relations from the task's row alone, and nothing for another resource or a malformed id", async () => {
    const statements: { text: string; values: readonly unknown[] }[] = [];
    // The task's row as the statement reads it; each relation is its column of the same name.
    const row: Record<string, string> = { requester: REQUESTER_SUB, sponsor: SPONSOR, maintainer: MAINTAINER };
    const db = {
      query: async (text: string, values: readonly unknown[] = []) => {
        statements.push({ text, values });
        const [id, sub, asked] = values as [string, string, string[]];
        return { rows: id === TASK && asked.some((relation) => row[relation] === sub) ? [{ "?column?": 1 }] : [] };
      },
    };
    const relations = createPgAgentTaskRelations({ resource: RESOURCE, db });
    const all = [AGENT_TASK_RELATIONS.requester, AGENT_TASK_RELATIONS.sponsor, AGENT_TASK_RELATIONS.maintainer];
    expect(await relations.isRelated({ resource: RESOURCE, id: TASK, relations: all, subjectSub: SPONSOR })).toBe(true);
    expect(await relations.isRelated({ resource: RESOURCE, id: TASK, relations: [AGENT_TASK_RELATIONS.maintainer], subjectSub: SPONSOR })).toBe(false);
    expect(await relations.isRelated({ resource: RESOURCE, id: TASK, relations: ["owner"], subjectSub: SPONSOR })).toBe(false);
    expect(await relations.isRelated({ resource: "grants.grant", id: TASK, relations: all, subjectSub: SPONSOR })).toBe(false);
    expect(await relations.isRelated({ resource: RESOURCE, id: 42, relations: all, subjectSub: SPONSOR })).toBe(false);
    // The two refused before the database: another resource and a malformed id.
    expect(statements).toHaveLength(3);
    for (const { text } of statements) {
      expect([...text.matchAll(/\bFROM\s+([a-z_][a-z0-9_.]*)/gi)].map((match) => match[1])).toEqual([AGENT_TASKS_TABLES.agent_tasks]);
      expect(text).toMatch(/requester_sub = \$2 AND 'requester' = ANY\(\$3::text\[\]\)/);
      expect(text).toMatch(/sponsor_sub = \$2 AND 'sponsor' = ANY\(\$3::text\[\]\)/);
      expect(text).toMatch(/maintainer_sub = \$2 AND 'maintainer' = ANY\(\$3::text\[\]\)/);
    }
    expect(statements[1]?.values).toEqual([TASK, SPONSOR, [AGENT_TASK_RELATIONS.maintainer]]);
  });
});
