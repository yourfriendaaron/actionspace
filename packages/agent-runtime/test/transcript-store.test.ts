/**
 * as-vuf.4, the transcript store (`ARCH-21c`, `DATA-20`, `SEC-08`), on the
 * time-skipping server over the real pipeline and workflow:
 *
 * - after `transcript-store-v1` a history entry holds only the fields the
 *   spec lists, turn `{ round, transcript_id, turn_kind, calls: [{ name,
 *   operation_id }], wait_seconds? }` and tool_result `{ round,
 *   transcript_id, operation_id, outcome, error_code? }`; tool arguments,
 *   outputs, finish summaries and handoff text are transcript rows, and none
 *   of them is anywhere in the Temporal history;
 * - each row's lineage is the task's read set when it was written;
 * - a row deleted mid-task renders `[removed by erasure]` inside its
 *   wrapper in the next round's context, and the task and its replay
 *   proceed; so does a row a source's erasure path removed mid-task through
 *   the app's `erase_derived` (`DATA-20a`), whose lineage held the source;
 * - a task whose record-change subject is gone hands off `subject_erased`
 *   before any model call, naming ids only; a schedule-started task skips
 *   the check.
 */
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import type { WorkflowBundle } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineEraseDerived, wrapExternal } from "@yourfriendaaron/capability";
import type { Capability, DerivedTranscripts } from "@yourfriendaaron/capability";
import { buildAuthzContext } from "../../capability/src/testing.js";
import { AGENT_RUNTIME_NAMES, REMOVED_BY_ERASURE, createAgentTaskActivities } from "../src/index.js";
import type { AgentTaskActivities, AgentTaskSpec, NativeModelRequest, ReadSetEntry, TaskEnd, TaskHistoryEntry, TriggerRef } from "../src/index.js";
import { APP, appFixture, taskSpec } from "./support/fixture.js";
import type { AppFixture } from "./support/fixture.js";
import { WORKFLOWS, bundle, freshQueue, historyText, startWorker, timeSkippingEnvironment } from "./support/temporal.js";

const DAY = 24 * 3600;
let env: TestWorkflowEnvironment;
let current: WorkflowBundle;

beforeAll(async () => {
  env = await timeSkippingEnvironment();
  current = await bundle(WORKFLOWS);
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

const RECORD_CHANGE: TriggerRef = {
  trigger_id: "trg_v1",
  kind: "record_change",
  dedupe_key: `record_change:["${APP}","${APP}.grant","g-1","v1"]`,
  source: { kind: "record_change", app: APP, resource_type: `${APP}.grant`, id: "g-1", version: "v1" },
};
const SCHEDULE: TriggerRef = {
  trigger_id: "trg_daily",
  kind: "schedule",
  dedupe_key: `schedule:["daily","2026-11-03T08:00:00Z"]`,
  source: { kind: "schedule", schedule_id: "daily", fire_time: "2026-11-03T08:00:00Z" },
};
const CONTACT_MESSAGE: TriggerRef = {
  trigger_id: "trg_sms",
  kind: "contact_message",
  dedupe_key: `contact_message:["scripted-channel","sci-1"]`,
  source: { kind: "contact_message", provider: "scripted-channel", contact_id: "ct-1", message_ref: "sci-1" },
};

const read = { output: { tool_calls: [{ name: `${APP}_read_grant`, input: { grant_id: "g-1" } }] } };
const note = (text: string) => ({ output: { tool_calls: [{ name: `${APP}_record_note`, input: { grant_id: "g-1", text } }] } });

/** Every history the round activity was handed, in order. */
function watched(app: AppFixture): { activities: AgentTaskActivities; seen: (readonly TaskHistoryEntry[])[] } {
  const seen: (readonly TaskHistoryEntry[])[] = [];
  return {
    seen,
    activities: {
      ...app.activities,
      modelRound: async (args) => {
        seen.push(structuredClone(args.history));
        return app.activities.modelRound(args);
      },
    },
  };
}

async function run(activities: AgentTaskActivities, options: { first?: TriggerRef; during?: (spec: AgentTaskSpec) => Promise<void> } = {}) {
  const taskQueue = freshQueue();
  const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities });
  try {
    const spec = taskSpec();
    const handle = await env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
      workflowId: spec.task_id,
      taskQueue,
      args: [spec],
      signal: AGENT_RUNTIME_NAMES.signal_trigger,
      signalArgs: [options.first ?? RECORD_CHANGE],
    });
    await options.during?.(spec);
    const end: TaskEnd = await handle.result();
    const history = await handle.fetchHistory();
    return { spec, end, history, json: historyText(history) };
  } finally {
    await worker.stop();
  }
}

/** The fields Settled for builders lists for each entry after the patch; a trigger and a wake hold ids and fixed values. */
const FIELDS: Record<string, readonly string[]> = {
  trigger: ["kind", "trigger"],
  turn: ["kind", "round", "transcript_id", "turn_kind", "calls", "wait_seconds"],
  tool_result: ["kind", "round", "transcript_id", "operation_id", "outcome", "error_code"],
  woke: ["kind", "round", "by"],
};

const UNNAMED_GRANT: ReadSetEntry = { resource_type: `${APP}.grant`, id: "*" };

/** Resolves once the store records the task waiting; a task that never waits fails on the test's own timeout. */
function waiting(app: AppFixture, task: AgentTaskSpec): Promise<void> {
  if (app.store.tasks.get(task.task_id)?.status === "waiting") return Promise.resolve();
  const setStatus = app.store.setStatus.bind(app.store);
  return new Promise((resolve) => {
    app.store.setStatus = async (args) => {
      await setStatus(args);
      if (args.task_id === task.task_id && args.status === "waiting") resolve();
    };
  });
}

/**
 * The fixture app's derived erasure over its in-memory transcript store, and
 * a grant's erasure path, which the pipeline chains it to: what the app's erasure of a grant
 * runs (`DATA-20a`).
 */
function grantErasure(app: AppFixture): (grant_id: string) => Promise<unknown> {
  let removedRows = 0;
  const key = (entry: ReadSetEntry) => JSON.stringify([entry.resource_type, entry.id]);
  const transcripts: DerivedTranscripts = {
    async removeDerivedFrom({ sources }) {
      const reached = new Set(sources.map(key));
      let removed = 0;
      for (const [id, row] of app.store.transcript) {
        if (!row.lineage.some((entry) => reached.has(key(entry)))) continue;
        app.store.transcript.delete(id);
        removed += 1;
      }
      removedRows = removed;
      return removed;
    },
  };
  defineEraseDerived(app.registry, {
    domain: APP,
    required_scope: `${APP}:derived.erase`,
    search: { none: true, reason: "the fixture app searches nothing" },
    transcripts,
    logger: app.logger,
    reattest_by: "2027-10-01",
  });
  const eraseGrant = app.registry.define({
    name: "erase_grant",
    title: "Erase a grant",
    summary: "Erase a grant and everything made from it.",
    required_scope: `${APP}:grants.erase`,
    side_effects: ["destructive"],
    data_class: "internal",
    resource_type: `${APP}.grant`,
    resource_id_path: "grant_id",
    surfaces: ["cli"],
    concurrency: { none: true, reason: "an erasure removes the record whatever version it holds" },
    reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
    failure_states: [],
    input: z.strictObject({ grant_id: z.string().max(40) }),
    output: z.object({ erased: z.string() }),
    // The pipeline chains the derived erasure after it, on the grant its input names.
    handler: async (input: unknown) => ({ erased: (input as { grant_id: string }).grant_id }),
  } as unknown as Capability);
  const operator = buildAuthzContext({
    principal: { sub: "usr_records_officer", type: "user" },
    acting_for: { sub: "usr_records_officer", type: "user" },
    roles: [],
    scopes: [`${APP}:grants.erase`, `${APP}:derived.erase`],
    claims: "fresh",
    token: { jti: "tok_erase", iss: "https://kernel.acme.test", aud: APP, exp: 4102444800 },
  });
  return async (grant_id) => {
    const out = (await app.deps.invoke(eraseGrant, { grant_id }, operator, { correlation_id: "cor_erase", request_id: "req_erase", surface: "cli" })) as { erased: string };
    return { ...out, transcript_rows: removedRows };
  };
}

describe("the transcript store after transcript-store-v1", () => {
  it("keeps tool arguments, outputs and the finish summary in rows, and the history holds the listed fields only", async () => {
    const app = appFixture({ rounds: [read, { output: { wait_seconds: DAY } }, note("a private remark"), { output: { finish: "The grant is watched." } }] });
    const { activities, seen } = watched(app);
    const { spec, end, json } = await run(activities);

    expect(end).toEqual({ kind: "completed", transcript_id: `${spec.task_id}:s8` });
    for (const history of seen) {
      for (const entry of history) {
        expect(Object.keys(entry).every((key) => FIELDS[entry.kind]?.includes(key))).toBe(true);
        if (entry.kind === "turn" && "calls" in entry) {
          for (const call of entry.calls) expect(Object.keys(call).sort()).toEqual(["name", "operation_id"]);
        }
      }
    }
    expect(seen.at(-1)?.map((entry) => entry.kind)).toEqual(["trigger", "turn", "tool_result", "turn", "woke", "turn", "tool_result"]);
    expect(seen.at(-1)?.[1]).toEqual({
      kind: "turn",
      round: 1,
      transcript_id: `${spec.task_id}:s1`,
      turn_kind: "tool_calls",
      calls: [{ name: `${APP}_read_grant`, operation_id: `${spec.task_id}:r1:c0` }],
    });
    expect(seen.at(-1)?.[3]).toMatchObject({ kind: "turn", turn_kind: "wait", wait_seconds: DAY, calls: [] });

    // The text is in the rows, and nowhere in Temporal's history.
    const rows = app.store.transcript;
    expect(rows.get(`${spec.task_id}:s6`)?.body).toEqual({ kind: "tool_calls", calls: [{ name: `${APP}_record_note`, input: { grant_id: "g-1", text: "a private remark" } }] });
    expect(rows.get(`${spec.task_id}:r3:c0:result`)).toMatchObject({ kind: "tool_result", body: { outcome: "done", output: { note_id: "note_1" } } });
    expect(rows.get(`${spec.task_id}:s8`)).toMatchObject({ kind: "finish_summary", body: { kind: "finish", summary: "The grant is watched." } });
    // The decoded payloads hold the task's own start, so a search of them finds what is there.
    expect(json).toContain(spec.plan);
    for (const text of ["a private remark", "The grant is watched.", "note_1", '"state"']) expect(json).not.toContain(text);
    // The model read the text back from the rows.
    expect(JSON.stringify((app.model.calls.at(-1) as NativeModelRequest | undefined)?.history)).toContain("a private remark");
  }, 60_000);

  it("keeps the agent's handoff text in a row, and hands it to the requester from there", async () => {
    const handoff = { ask: "Watch the grant.", collected: "A private finding.", found: "Something only the row holds.", why_stopped: "Needs a person.", recommended_step: "Review it." };
    const app = appFixture({ rounds: [{ output: { handoff } }] });
    const { spec, end, json } = await run(app.activities);

    expect(end).toEqual({ kind: "handed_off", reason: "agent_asked", transcript_id: `${spec.task_id}:s1` });
    expect(app.store.transcript.get(`${spec.task_id}:s1`)).toMatchObject({ kind: "handoff_text", body: { kind: "handoff", handoff } });
    expect(json).not.toContain("Something only the row holds.");
    expect(app.store.tasks.get(spec.task_id)).toMatchObject({ status: "handed_off", handoff });
    expect(app.authority.inbox.items.at(-1)).toMatchObject({ ref_id: spec.task_id, handoff });
  }, 60_000);

  it("writes each row with the task's read set at the time as its lineage", async () => {
    const app = appFixture({ rounds: [note("before the read"), read, { output: { finish: "Done." } }] });
    const { spec } = await run(app.activities);
    const lineage = (id: string) => app.store.transcript.get(id)?.lineage;

    expect(lineage(`${spec.task_id}:s1`)).toEqual([]);
    expect(lineage(`${spec.task_id}:r1:c0:result`)).toEqual([]);
    // The read grows the set before its answer is written, so its row carries it, and every row after.
    expect(lineage(`${spec.task_id}:s3`)).toEqual([]);
    expect(lineage(`${spec.task_id}:r2:c0:result`)).toEqual([UNNAMED_GRANT]);
    expect(lineage(`${spec.task_id}:s5`)).toEqual([UNNAMED_GRANT]);
    expect(app.store.tasks.get(spec.task_id)?.read_set).toEqual([UNNAMED_GRANT]);
  }, 60_000);

  it("renders a row an erasure removed mid-task as the marker inside its wrapper, and the task and its replay proceed", async () => {
    const app = appFixture({ rounds: [read, { output: { wait_seconds: DAY } }, { output: { finish: "Carried on." } }] });
    const { spec, end, history } = await run(app.activities, {
      during: async (task) => {
        // Mid-wait, an erasure of the grant removes every row whose lineage holds it, and the turn that asked.
        await waiting(app, task);
        app.store.transcript.delete(`${task.task_id}:s1`);
        app.store.transcript.delete(`${task.task_id}:r1:c0:result`);
      },
    });

    expect(end).toMatchObject({ kind: "completed" });
    const context = (app.model.calls.at(-1) as NativeModelRequest | undefined)?.history ?? [];
    expect(context[1]).toEqual({
      kind: "turn",
      round: 1,
      turn: { kind: "tool_calls", calls: [{ name: `${APP}_read_grant`, input: wrapExternal("model_turn", REMOVED_BY_ERASURE) }] },
    });
    expect(context[2]).toEqual({
      kind: "tool_result",
      round: 1,
      result: { name: `${APP}_read_grant`, operation_id: `${spec.task_id}:r1:c0`, outcome: "done", output: wrapExternal("tool_result", REMOVED_BY_ERASURE) },
    });
    expect(wrapExternal("tool_result", REMOVED_BY_ERASURE)).toBe(`<tool_result source="external">\n${REMOVED_BY_ERASURE}\n</tool_result>`);
    await Worker.runReplayHistory({ workflowBundle: current }, history, "replay-erased");
  }, 60_000);
});

describe("a source's erasure path while a task runs (DATA-20a)", () => {
  it("removes through erase_derived the rows whose lineage holds the source, which the next round renders as the marker, and the task and its replay proceed", async () => {
    const app = appFixture({ rounds: [read, { output: { wait_seconds: DAY } }, { output: { finish: "Carried on." } }] });
    const eraseGrant = grantErasure(app);
    let erased: unknown;
    const { spec, end, history, json } = await run(app.activities, {
      during: async (task) => {
        await waiting(app, task);
        // The task read the grant type whole, so its rows after the read hold every grant; erasing another removes them.
        expect(app.store.transcript.get(`${task.task_id}:r1:c0:result`)?.lineage).toEqual([UNNAMED_GRANT]);
        erased = await eraseGrant("g-2");
      },
    });

    // The read's result and the wait turn after it; the turn that asked for the read was written before it.
    expect(erased).toEqual({ erased: "g-2", transcript_rows: 2 });
    expect(app.store.transcript.has(`${spec.task_id}:r1:c0:result`)).toBe(false);
    expect(app.store.transcript.has(`${spec.task_id}:s2`)).toBe(false);
    expect(app.store.transcript.get(`${spec.task_id}:s1`)?.lineage).toEqual([]);
    expect(end).toMatchObject({ kind: "completed" });
    const context = (app.model.calls.at(-1) as NativeModelRequest | undefined)?.history ?? [];
    expect(context[2]).toEqual({
      kind: "tool_result",
      round: 1,
      result: { name: `${APP}_read_grant`, operation_id: `${spec.task_id}:r1:c0`, outcome: "done", output: wrapExternal("tool_result", REMOVED_BY_ERASURE) },
    });
    expect(json).not.toContain(REMOVED_BY_ERASURE);
    await Worker.runReplayHistory({ workflowBundle: current }, history, "replay-erased-by-path");
  }, 60_000);
});

describe("a task whose subject is erased", () => {
  it("hands off subject_erased before any model call, naming ids only", async () => {
    const app = appFixture({ rounds: [read, { output: { finish: "Never reached." } }] });
    const asked: ReadSetEntry[] = [];
    const activities = createAgentTaskActivities({ ...app.deps, subjectExists: async (subject) => (asked.push(subject), "gone") });
    const { spec, end } = await run(activities);

    expect(end).toMatchObject({ kind: "handed_off", reason: "subject_erased" });
    expect(asked).toEqual([{ resource_type: `${APP}.grant`, id: "g-1" }]);
    expect(app.model.calls).toHaveLength(0);
    expect(app.effects.reads).toBe(0);
    // The handoff names the task and the record by id; the plan, which may describe the record, is left out.
    const text = JSON.stringify(end);
    expect(text).toContain(`${APP}.grant g-1`);
    expect(text).toContain(spec.task_id);
    expect(text).not.toContain(spec.plan);
    expect(app.store.tasks.get(spec.task_id)?.status).toBe("handed_off");
  }, 60_000);

  it("hands off subject_erased for a contact-message task whose contact is gone, naming the contact by id", async () => {
    const app = appFixture({ rounds: [read, { output: { finish: "Never reached." } }] });
    const asked: ReadSetEntry[] = [];
    const activities = createAgentTaskActivities({ ...app.deps, subjectExists: async (subject) => (asked.push(subject), "gone") });
    const { end } = await run(activities, { first: CONTACT_MESSAGE });

    expect(end).toMatchObject({ kind: "handed_off", reason: "subject_erased" });
    expect(asked).toEqual([{ resource_type: "contacts.contact", id: "ct-1" }]);
    expect(app.model.calls).toHaveLength(0);
    expect(JSON.stringify(end)).toContain("contacts.contact ct-1");
  }, 60_000);

  it("tells each act the record its task started on, so a read can bind to it (SEC-21f)", async () => {
    const app = appFixture({ rounds: [read, { output: { finish: "Read it." } }] });
    const told: unknown[] = [];
    const invoke: typeof app.deps.invoke = (cap, input, ctx, meta) => (told.push(meta?.agent_task?.subject), app.deps.invoke(cap, input, ctx, meta));
    const { end } = await run(createAgentTaskActivities({ ...app.deps, invoke }), { first: CONTACT_MESSAGE });

    expect(end).toMatchObject({ kind: "completed" });
    expect(told).toEqual([{ resource_type: "contacts.contact", id: "ct-1" }]);
  }, 60_000);

  it("skips the check for a schedule-started task", async () => {
    const app = appFixture({ rounds: [{ output: { finish: "Ran on schedule." } }] });
    let asked = 0;
    const activities = createAgentTaskActivities({ ...app.deps, subjectExists: async () => ((asked += 1), "gone") });
    const { end } = await run(activities, { first: SCHEDULE });

    expect(end).toMatchObject({ kind: "completed" });
    expect(asked).toBe(0);
    expect(app.model.calls).toHaveLength(1);
  }, 60_000);
});
