/**
 * as-fsy.7: an agent task on Temporal's time-skipping test server. It waits
 * 14 simulated days holding nothing, wakes on a trigger or its timer, and its
 * acts reach the capability pipeline once each, keyed by the business
 * operation id (`CAP-23`), whatever the activity retries. A deploy mid-wait
 * runs a `patched()` change on the waiting task. A handoff whose requester
 * the kernel no longer holds reaches the agent's sponsor, by the kernel's
 * own post rule.
 */
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, Connection } from "@temporalio/client";
import { tsToMs } from "@temporalio/common";
import { Conflict, KernelUnreachable } from "@yourfriendaaron/capability";
import {
  AGENT_RUNTIME_NAMES,
  createTemporalTaskStarter,
  drainTriggers,
  operationIdOf,
  recordChangeTrigger,
  recordTrigger,
  triggerRef,
} from "../src/index.js";
import type { AgentTaskSpec, TaskEnd, TriggerRecord, TriggerRef } from "../src/index.js";
import { createMemoryTriggerStore, endWithText } from "../src/testing.js";
import { postInboxItem } from "../../kernel/src/domain/inbox.js";
import type { CloudAgentDirectory, InboxStore } from "../../kernel/src/domain/inbox.js";
import type { NewInboxItem } from "../../kernel/src/db/inbox/inbox.js";
import { AGENT_SUB, APP, REQUESTER_SUB, appFixture, taskSpec } from "./support/fixture.js";
import { WORKFLOWS, bundle, fixturePath, freshQueue, startWorker, timeSkippingEnvironment } from "./support/temporal.js";


const DAY = 24 * 3600;
const SPONSOR_SUB = "usr_grant_sponsor";
let env: TestWorkflowEnvironment;
let current: WorkflowBundle;
let patchedNext: WorkflowBundle;

beforeAll(async () => {
  env = await timeSkippingEnvironment();
  current = await bundle(WORKFLOWS);
  patchedNext = await bundle(fixturePath("workflows-next-patched.ts"));
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

function trigger(id: string): TriggerRef {
  return {
    trigger_id: id,
    kind: "record_change",
    dedupe_key: `record_change:["${APP}","${APP}.grant","g-1","${id}"]`,
    source: { kind: "record_change", app: APP, resource_type: `${APP}.grant`, id: "g-1", version: id },
  };
}

function start(spec: AgentTaskSpec, taskQueue: string, first = trigger("v1")) {
  return env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
    workflowId: spec.task_id,
    taskQueue,
    args: [spec],
    signal: AGENT_RUNTIME_NAMES.signal_trigger,
    signalArgs: [first],
  });
}

const note = (text: string) => ({ tool_calls: [{ name: `${APP}_record_note`, input: { grant_id: "g-1", text } }] });

describe("an agent task on the time-skipping server", () => {
  it("acts, waits 14 simulated days on a durable timer, then acts again and completes", async () => {
    const app = appFixture({
      rounds: [{ output: note("first look") }, { output: { wait_seconds: 14 * DAY } }, { output: note("no change in 14 days") }, { output: { finish: "Grant watched." } }],
    });
    const taskQueue = freshQueue();
    const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    const spec = taskSpec();
    const handle = await start(spec, taskQueue);
    const end: TaskEnd = await handle.result();
    const events = (await handle.fetchHistory()).events ?? [];
    const elapsedMs = tsToMs(events.at(-1)?.eventTime) - tsToMs(events[0]?.eventTime);
    await worker.stop();

    expect(endWithText(app.store, end)).toEqual({ kind: "completed", summary: "Grant watched." });
    expect(elapsedMs).toBeGreaterThanOrEqual(14 * DAY * 1000);
    expect(elapsedMs).toBeLessThan(15 * DAY * 1000);
    expect(app.effects.notes.map((n) => n.text)).toEqual(["first look", "no change in 14 days"]);
    // Each act's CAP-23 key is its business operation id.
    expect(app.effects.notes.map((n) => n.key)).toEqual([operationIdOf(spec.task_id, 1, 0), operationIdOf(spec.task_id, 3, 0)]);

    const row = app.store.tasks.get(spec.task_id);
    expect(row).toMatchObject({ plan: spec.plan, mode: "on_request", status: "completed", trigger_id: "v1", requester_sub: REQUESTER_SUB });
    expect(row?.acts.map((a) => [a.capability, a.outcome])).toEqual([
      ["record_note", "done"],
      ["record_note", "done"],
    ]);
    expect(row?.steps.map((s) => s.kind)).toEqual(["model", "tool", "model", "wait", "signal", "model", "tool", "model"]);
    expect(row?.costs).toHaveLength(4);
    expect(app.authority.token.exchanges).toHaveLength(2);
  }, 60_000);

  it("wakes on a trigger signalled mid-wait, and takes a repeated trigger once", async () => {
    const app = appFixture({
      rounds: [{ output: { wait_seconds: 14 * DAY } }, { output: note("grant changed") }, { output: { finish: "Noted the change." } }],
    });
    const taskQueue = freshQueue();
    const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    const spec = taskSpec();
    const handle = await start(spec, taskQueue);
    await env.sleep("9 days");
    await handle.signal(AGENT_RUNTIME_NAMES.signal_trigger, trigger("v2"));
    await handle.signal(AGENT_RUNTIME_NAMES.signal_trigger, trigger("v2"));
    expect(endWithText(app.store, await handle.result())).toEqual({ kind: "completed", summary: "Noted the change." });
    await worker.stop();

    const second = app.model.calls[1] as { history: { kind: string; by?: string }[] };
    expect(second.history.filter((h) => h.kind === "trigger")).toHaveLength(2);
    expect(second.history.at(-1)).toMatchObject({ kind: "woke", by: "trigger" });
    expect(app.effects.notes).toHaveLength(1);
  }, 60_000);

  /** Runs a task whose model answers `outputs` in turn, while a second trigger arrives during model call `during`. */
  const triggeredMidRound = async (outputs: unknown[], during: number, max_rounds: number) => {
    const read: number[] = [];
    let signal: () => Promise<unknown> = async () => undefined;
    const model = async (request: unknown) => {
      read.push((request as { history: { kind: string }[] }).history.filter((entry) => entry.kind === "trigger").length);
      if (read.length === during) await signal();
      if (read.length > outputs.length) throw new Error("The model is down.");
      return { output: outputs[read.length - 1] };
    };
    const app = appFixture({ model: Object.assign(model, { calls: [] }) as never });
    const taskQueue = freshQueue();
    const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    const base = taskSpec();
    const spec = { ...base, limits: { ...base.limits, max_rounds } };
    signal = () => env.client.workflow.getHandle(spec.task_id).signal(AGENT_RUNTIME_NAMES.signal_trigger, trigger("v2"));
    const end: TaskEnd = await (await start(spec, taskQueue)).result();
    await worker.stop();
    return { end: endWithText(app.store, end), read, posted: app.authority.inbox.items };
  };

  // Catches: a trigger the drain marked dispatched, dropped by a task whose last word came after it.
  it.each([
    ["a finish", { finish: "Grant watched." }],
    ["the agent's own handoff", { handoff: { ask: "a", collected: "c", found: "f", why_stopped: "w", recommended_step: "r" } }],
  ])("reads a trigger that arrives while the model gives %s, in another round", async (_what, first) => {
    const { end, read } = await triggeredMidRound([first, { finish: "Read the change." }], 1, 10);
    expect(end).toEqual({ kind: "completed", summary: "Read the change." });
    expect(read).toEqual([1, 2]);
  }, 60_000);

  it("hands a trigger it has no round left to read to a person, naming its record", async () => {
    const { end, read, posted } = await triggeredMidRound([note("first look"), { finish: "Grant watched." }], 2, 2);
    expect(read).toEqual([1, 1]);
    expect(end).toMatchObject({ kind: "handed_off", reason: "round_limit" });
    expect(posted).toEqual([expect.objectContaining({ handoff: expect.objectContaining({ why_stopped: expect.stringContaining(`${APP}.grant g-1`) }) })]);
  }, 60_000);

  // Catches: the agent's own words on the closing round, written before the news, posted with no word of it.
  it("names a trigger the agent's own handoff on the closing round never saw, ahead of words long enough to be cut", async () => {
    const own = { ask: "a", collected: "c", found: "f", why_stopped: "w".repeat(3000), recommended_step: "r" };
    const { posted } = await triggeredMidRound([note("first look"), { handoff: own }], 2, 2);
    expect(posted).toEqual([expect.objectContaining({ handoff: expect.objectContaining({ why_stopped: expect.stringContaining(`${APP}.grant g-1`) }) })]);
  }, 60_000);

  // Catches: news taken into a round whose model never answered, lost since it no longer waits.
  it("names a trigger it took another round for when that round's model never answers", async () => {
    const { end, read, posted } = await triggeredMidRound([{ finish: "Grant watched." }], 1, 10);
    expect(read.slice(0, 2)).toEqual([1, 2]);
    expect(end).toMatchObject({ kind: "handed_off", reason: "model_unavailable" });
    expect(posted).toEqual([expect.objectContaining({ handoff: expect.objectContaining({ why_stopped: expect.stringContaining(`${APP}.grant g-1`) }) })]);
  }, 60_000);

  /** Runs one task on `app`'s activities and gives its end, or `running` once `patience` of simulated time passed. */
  const endWithin = async (app: ReturnType<typeof appFixture>, limits: Partial<AgentTaskSpec["limits"]>, patience: string, during?: (task_id: string) => Promise<unknown>) => {
    const taskQueue = freshQueue();
    const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    const base = taskSpec();
    const handle = await start({ ...base, limits: { ...base.limits, ...limits } }, taskQueue);
    await during?.(base.task_id);
    await env.sleep(patience as never);
    const running = (await handle.describe()).status.name === "RUNNING";
    if (running) await handle.terminate();
    const end = running ? "running" : await handle.result();
    await worker.stop();
    return end;
  };

  // Catches: a repeat of a settled round's operation id retried to no end, though its spend is booked and its reply is gone.
  it.each<[string, (app: ReturnType<typeof appFixture>, once: () => boolean) => void]>([
    [
      "the task store drops the write after it",
      (app, once) => {
        const appendStep = app.store.appendStep.bind(app.store);
        app.store.appendStep = async (args) => {
          if (once()) throw new Error("The task store dropped the connection.");
          return appendStep(args);
        };
      },
    ],
    [
      "the ledger's answer to the settle is lost",
      (app, once) => {
        const settle = app.authority.ledger.settle.bind(app.authority.ledger);
        app.authority.ledger.settle = async (args) => {
          await settle(args);
          if (once()) throw new KernelUnreachable("model_spend");
        };
      },
    ],
  ])("books a new operation for its round when %s, and keeps the settled spend", async (_when, fail) => {
    const paid = { output: { finish: "Grant watched." }, spend: { currency: "USD", amount: "0.01" } };
    const app = appFixture({ model: Object.assign(async () => paid, { calls: [] }) as never });
    let failures = 1;
    fail(app, () => failures-- > 0);
    expect(await endWithin(app, { wall_clock_seconds: 600 }, "1 hour")).toMatchObject({ kind: "completed" });
    expect(app.authority.ledger.reservations().map((r) => [r.operation_id.split(":round:")[1], r.state, r.settled_micro])).toEqual([
      ["1:0", "settled", 10_000],
      ["1:1", "settled", 10_000],
    ]);
  }, 60_000);

  // Catches: a rerun whose history shrank asking the same operation id for another ceiling, refused as reused until the wall clock ends the task.
  it.each<[string, string, (app: ReturnType<typeof appFixture>, erase: () => boolean) => void]>([
    [
      "settled",
      "settled",
      (app, erase) => {
        const appendStep = app.store.appendStep.bind(app.store);
        app.store.appendStep = async (args) => {
          if (args.summary.startsWith("round 2") && erase()) throw new Error("The task store dropped the connection.");
          return appendStep(args);
        };
      },
    ],
    [
      "only reserved",
      "reserved",
      (app, erase) => {
        const settle = app.authority.ledger.settle.bind(app.authority.ledger);
        app.authority.ledger.settle = async (args) => {
          if (app.store.transcript.size > 0 && erase()) throw new KernelUnreachable("model_spend");
          await settle(args);
        };
      },
    ],
  ])("books a new operation when an erasure changes the history of a round it had %s", async (_when, state, fail) => {
    const spend = { currency: "USD", amount: "0.01" };
    const model = async ({ round }: { round: number }) => ({ output: round === 1 ? note("a long look ".repeat(200)) : { finish: "Grant watched." }, spend });
    const app = appFixture({ model: Object.assign(model, { calls: [] }) as never });
    let erased = false;
    fail(app, () => {
      if (erased) return false;
      app.store.transcript.clear();
      return (erased = true);
    });
    expect(await endWithin(app, { wall_clock_seconds: 600 }, "1 hour")).toMatchObject({ kind: "completed" });
    const second = app.authority.ledger.reservations().filter((r) => r.operation_id.includes(":round:2:"));
    expect(second.map((r) => [r.operation_id.split(":round:")[1], r.state])).toEqual([
      ["2:0", state],
      ["2:1", "settled"],
    ]);
  }, 60_000);

  it.each([
    ["the kernel never answers", new KernelUnreachable("model_spend")],
    // A conflict about anything but the round's own operation is thrown, never booked again as a new attempt.
    ["the ledger refuses with another conflict", new Conflict("currency_mismatch", "the round is in another currency than its envelope")],
  ])("hands off at its wall-clock limit when %s", async (_when, refusal) => {
    const app = appFixture({ rounds: [{ output: { finish: "Grant watched." } }] });
    app.authority.ledger.reserve = async () => {
      throw refusal;
    };
    expect(await endWithin(app, { wall_clock_seconds: 600 }, "1 hour")).toMatchObject({ kind: "handed_off", reason: "wall_clock_limit" });
  }, 60_000);

  it.each([
    ["stop", AGENT_RUNTIME_NAMES.signal_stop, "stopped"],
    ["take-over", AGENT_RUNTIME_NAMES.signal_take_over, "taken_over"],
  ])("ends on a person's %s while a model round is being retried", async (_what, signal, kind) => {
    const app = appFixture({ rounds: [{ output: { finish: "Grant watched." } }] });
    let failed: () => void = () => undefined;
    const failing = new Promise<void>((resolve) => (failed = resolve));
    app.authority.ledger.reserve = async () => {
      failed();
      throw new KernelUnreachable("model_spend");
    };
    const end = await endWithin(app, { wall_clock_seconds: 30 * DAY }, "1 hour", async (task_id) => {
      await failing;
      await env.client.workflow.getHandle(task_id).signal(signal, { by_sub: REQUESTER_SUB });
    });
    expect(end).toMatchObject({ kind, by_sub: REQUESTER_SUB });
  }, 60_000);

  // Catches: news waiting when a person takes over, which they are told nothing of and no later drain sends again.
  it("names the news it had not read in the handoff to a person who takes over", async () => {
    const app = appFixture({ rounds: [{ output: { finish: "Grant watched." } }] });
    let failed: () => void = () => undefined;
    const failing = new Promise<void>((resolve) => (failed = resolve));
    app.authority.ledger.reserve = async () => {
      failed();
      throw new KernelUnreachable("model_spend");
    };
    const end = await endWithin(app, { wall_clock_seconds: 30 * DAY }, "1 hour", async (task_id) => {
      await failing;
      const handle = env.client.workflow.getHandle(task_id);
      await handle.signal(AGENT_RUNTIME_NAMES.signal_trigger, trigger("v2"));
      await handle.signal(AGENT_RUNTIME_NAMES.signal_take_over, { by_sub: REQUESTER_SUB });
    });
    expect(end).toMatchObject({ kind: "taken_over", handoff: { why_stopped: expect.stringContaining(`${APP}.grant g-1`) } });
  }, 60_000);

  it("runs an act once when its activity is retried after the capability committed", async () => {
    const app = appFixture({ rounds: [{ output: note("once") }, { output: { finish: "Done." } }] });
    // The first record of the act fails after the pipeline committed it: Temporal retries the activity.
    const recordAct = app.store.recordAct.bind(app.store);
    let failures = 1;
    app.store.recordAct = async (args) => {
      if (failures-- > 0) throw new Error("The task store dropped the connection.");
      return recordAct(args);
    };
    const taskQueue = freshQueue();
    const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    const spec = taskSpec();
    const handle = await start(spec, taskQueue);
    expect(await handle.result()).toMatchObject({ kind: "completed" });
    await worker.stop();

    // Two token exchanges and two invocations; one handler run, replayed under the same key.
    expect(app.authority.token.exchanges).toHaveLength(2);
    expect(app.effects.notes).toEqual([{ key: operationIdOf(spec.task_id, 1, 0), text: "once" }]);
    expect(app.store.tasks.get(spec.task_id)?.acts).toHaveLength(1);
  }, 60_000);

  it("survives a deploy mid-wait: the waiting task runs the next version's patched step", async () => {
    const app = appFixture({
      rounds: [{ output: { wait_seconds: 14 * DAY } }, { output: note("after the deploy") }, { output: { finish: "Done." } }],
    });
    const taskQueue = freshQueue();
    const before = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    const spec = taskSpec();
    const handle = await start(spec, taskQueue);
    await env.sleep("3 days");
    await before.stop();
    const after = await startWorker({ env, taskQueue, workflowBundle: patchedNext, activities: app.activities });
    expect(await handle.result()).toMatchObject({ kind: "completed" });
    await after.stop();

    const steps = app.store.tasks.get(spec.task_id)?.steps.map((s) => s.summary) ?? [];
    expect(steps).toContain("patched: woke by timeout");
    expect(app.effects.notes.map((n) => n.text)).toEqual(["after the deploy"]);
  }, 60_000);

  it("recovers on a new worker after its envelope was revoked while none ran, acts no more, and hands off to the requester", async () => {
    const app = appFixture({
      rounds: [{ output: note("before") }, { output: { wait_seconds: 14 * DAY } }, { output: note("after the revocation") }],
    });
    const taskQueue = freshQueue();
    const before = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    const spec = taskSpec();
    const handle = await start(spec, taskQueue);
    await env.sleep("3 days");
    await before.stop();
    await app.authority.envelope.revoke({ envelope_id: spec.envelope_id, reason: "revoked", correlation_id: "cor_revoke" });
    const after = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    expect(await handle.result()).toMatchObject({ kind: "handed_off", reason: "envelope_inactive" });
    await after.stop();

    expect(app.effects.notes.map((n) => n.text)).toEqual(["before"]);
    expect(app.model.calls).toHaveLength(2);
    expect(app.authority.inbox.items).toEqual([
      expect.objectContaining({ kind: "handoff", ref_id: spec.task_id, recipient_sub: REQUESTER_SUB }),
    ]);
  }, 60_000);

  it("hands off to the agent's sponsor through the kernel's inbox when the kernel no longer holds the requester", async () => {
    const app = appFixture({ rounds: [{ output: note("never written") }] });
    // The kernel's own post rule over a directory whose only person is the sponsor: the requester was removed.
    const held: NewInboxItem[] = [];
    const store = {
      boundAppOf: async () => APP,
      isKernelUser: async (sub: string) => sub === SPONSOR_SUB,
      insert: async (row: NewInboxItem) => {
        held.push(row);
        return { row, inserted: true };
      },
    } as unknown as InboxStore;
    const directory: CloudAgentDirectory = {
      isCloudAgent: async (sub) => sub === AGENT_SUB,
      sponsorOf: async (agent) => (agent === AGENT_SUB ? SPONSOR_SUB : undefined),
      requestedBy: async () => true,
    };
    app.authority.inbox.post = (item) => postInboxItem(store, directory, { serviceId: "svc_fixture", item, now: new Date() });
    const spec = taskSpec();
    await app.authority.envelope.revoke({ envelope_id: spec.envelope_id, reason: "revoked", correlation_id: "cor_revoke" });
    const taskQueue = freshQueue();
    const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    expect(await (await start(spec, taskQueue)).result()).toMatchObject({ kind: "handed_off", reason: "envelope_inactive" });
    await worker.stop();

    expect(held).toEqual([
      expect.objectContaining({ kind: "handoff", refId: spec.task_id, recipientSub: SPONSOR_SUB, requesterSub: REQUESTER_SUB }),
    ]);
    expect(app.logs.map((line) => line.event)).toContain("agent_task_handoff_posted");
    expect(app.logs.map((line) => line.event)).not.toContain("agent_task_handoff_refused");
  }, 60_000);

  it("retries an act on the same operation id while the kernel cannot be reached, and acts once when it answers", async () => {
    const app = appFixture({ rounds: [{ output: note("once") }, { output: { finish: "Done." } }] });
    // The first exchange finds the kernel down; it answers from the next.
    const token = app.authority.token;
    const exchange = token.exchange.bind(token);
    token.unreachable = true;
    token.exchange = async (args) => {
      try {
        return await exchange(args);
      } finally {
        token.unreachable = false;
      }
    };
    const taskQueue = freshQueue();
    const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    const spec = taskSpec();
    expect(endWithText(app.store, await (await start(spec, taskQueue)).result())).toEqual({ kind: "completed", summary: "Done." });
    await worker.stop();

    expect(token.exchanges).toHaveLength(2);
    expect(app.effects.notes).toEqual([{ key: operationIdOf(spec.task_id, 1, 0), text: "once" }]);
    expect(app.store.tasks.get(spec.task_id)?.acts.map((a) => [a.operation_id, a.outcome])).toEqual([[operationIdOf(spec.task_id, 1, 0), "done"]]);
  }, 60_000);
});

describe("the trigger drain against Temporal", () => {
  it("keeps triggers recorded while Temporal is unreachable, then starts one task per trigger once it answers", async () => {
    const app = appFixture({ rounds: [{ output: { wait_seconds: 14 * DAY } }, { output: { finish: "Seen." } }] });
    const taskQueue = freshQueue();
    const store = createMemoryTriggerStore();
    for (const id of ["a", "b"]) {
      await recordTrigger(
        store,
        recordChangeTrigger({ agent_sub: AGENT_SUB, change: { app: APP, resource_type: `${APP}.grant`, id: `g-${id}`, version: "1" }, correlation_id: `cor_${id}` }),
        { logger: app.logger, newId: () => `trg_${id}_${taskQueue}` },
      );
    }
    const specs = new Map<string, AgentTaskSpec>();
    const route = async (t: TriggerRecord) => {
      const spec = specs.get(t.trigger_id) ?? taskSpec();
      specs.set(t.trigger_id, spec);
      return spec;
    };

    // Nothing listens on the discard port: every call fails as an engine outage does.
    const unreachable = new Client({ connection: Connection.lazy({ address: "127.0.0.1:9", connectTimeout: "1 second" }) });
    const down = await drainTriggers({ store, starter: createTemporalTaskStarter({ client: unreachable, taskQueue }), route, logger: app.logger });
    expect(down).toEqual({ dispatched: 0, ignored: 0, deferred: 2, failed: 0 });
    expect(store.rows.map((r) => [r.dispatched_at, r.attempts])).toEqual([
      [undefined, 1],
      [undefined, 0],
    ]);

    const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
    const starter = createTemporalTaskStarter({ client: env.client, taskQueue });
    expect(await drainTriggers({ store, starter, route, logger: app.logger })).toMatchObject({ dispatched: 2, deferred: 0 });
    expect(await drainTriggers({ store, starter, route, logger: app.logger })).toMatchObject({ dispatched: 0 });

    // A drain that crashed after the start but before marking it signals the same task again: still one trigger.
    const [first] = store.rows;
    if (first === undefined) throw new Error("two triggers are recorded");
    const firstSpec = specs.get(first.trigger_id);
    if (firstSpec === undefined) throw new Error("the first trigger was routed");
    expect(await starter.startOrSignal({ spec: firstSpec, trigger: triggerRef(first) })).toBe("started_or_signalled");

    const handle = env.client.workflow.getHandle(firstSpec.task_id);
    expect(await handle.result()).toMatchObject({ kind: "completed" });
    expect(await env.client.workflow.getHandle(specs.get(store.rows[1]?.trigger_id ?? "")?.task_id ?? "").result()).toMatchObject({ kind: "completed" });
    // An ended task is not started again.
    expect(await starter.startOrSignal({ spec: firstSpec, trigger: triggerRef(first) })).toBe("closed");
    await worker.stop();

    const finalRound = app.model.calls.filter((c) => (c as { history: { kind: string }[] }).history.some((h) => h.kind === "woke"));
    for (const call of finalRound) {
      expect((call as { history: { kind: string }[] }).history.filter((h) => h.kind === "trigger")).toHaveLength(1);
    }
    expect(app.store.tasks.size).toBe(2);
  }, 60_000);
});
