/**
 * as-8wp.6: worker tasks and one writer per target, on Temporal's
 * time-skipping test server over the real pipeline and agent-task workflow.
 *
 * - `start_worker_task` (`<app>:agent_tasks.delegate`) starts a child
 *   workflow of the agentTask type with `ParentClosePolicy.TERMINATE`, and
 *   the worker's end returns to the orchestrator as the act's result; a
 *   worker starting a task is refused (depth 1), an 11th worker is refused
 *   (fan-out 10) (`IDN-14e`);
 * - a worker's envelope is a subset of its orchestrator's on every field,
 *   a wider ask is refused, and revoking the orchestrator's revokes its
 *   workers';
 * - a worker's reservations also book the orchestrator's task bucket and
 *   are refused past its allowance (`CAP-18b`);
 * - an act on a leased target is refused `409 conflict`, logged
 *   `agent_lease_refused`, and the task hands off; the fence increments on
 *   every acquire, a re-acquire after a wait too; a lease ends at the
 *   holder's wall-clock limit; a capability with no `resource_id_path`
 *   takes no lease (`CAP-32`).
 */
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, WORKER_ENVELOPE_LIMITS, createInvoker, createMemoryAgentLedger } from "@yourfriendaaron/capability";
import type { Capability, EnvelopeIntrospection, MemoryAgentLedger } from "@yourfriendaaron/capability";
import { buildAuthzContext, createMemoryAgentLeaseStore, memoryRuntimePorts } from "../../capability/src/testing.js";
import type { MemoryAgentLeaseStore } from "../../capability/src/testing.js";
import { mcpToolName } from "../../capability/src/surfaces/mcp.js";
import {
  AGENT_RUNTIME_LOG_EVENTS,
  AGENT_RUNTIME_NAMES,
  WORKER_TASK_MAX_DEPTH,
  WORKER_TASK_MAX_FANOUT,
  checkToolNames,
  createAgentTaskActivities,
  createNativeHarness,
  defineStartWorkerTask,
  toolNameOf,
} from "../src/index.js";
import type { ActTokenVerifier, AgentTaskSpec, NativeModel, NativeModelRequest, TaskEnd, TriggerRef } from "../src/index.js";
import { createMemoryAgentAuthority, createMemoryAgentTaskStore, endWithText } from "../src/testing.js";
import { ACCEPTED_PROFILE, PRICING, envelope, taskSpec } from "./support/fixture.js";
import { WORKFLOWS, bundle, freshQueue, historyText, startWorker, timeSkippingEnvironment } from "./support/temporal.js";

/** The app the tests run as; the last describe runs one as an app whose name holds a dash. */
let APP = "grants";
const AGENT_SUB = "agt_grant_watcher";
const REQUESTER_SUB = "usr_finance_officer";
const ORCHESTRATOR_ENVELOPE = "env_grant_watch_01";
/** The ledger's clock, pinned, so a task bucket's `utc_day` is the day the ledger books on, at any hour. */
const LEDGER_NOW = new Date("2026-03-02T12:00:00.000Z");
const LEDGER_DAY = LEDGER_NOW.toISOString().slice(0, 10);
/** The tools this suite's harness offers, which its definition accepts (`SEC-31b`). */
const tools = () => [`${APP}.start_worker_task`, `${APP}.update_grant`, `${APP}.read_grant`, `${APP}.record_note`];
const profile = () => ({ ...ACCEPTED_PROFILE, native_tools: tools(), storage: [APP] });
const scopes = () => [`${APP}:agent_tasks.delegate`, `${APP}:grants.update`, `${APP}:read`, `${APP}:notes.create`];

let env: TestWorkflowEnvironment;
let current: WorkflowBundle;

beforeAll(async () => {
  env = await timeSkippingEnvironment();
  current = await bundle(WORKFLOWS);
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

type Line = { tool_calls: { name: string; input: unknown }[] } | { finish: string } | { wait_seconds: number };

/**
 * One script per kind of task, keyed by round: an orchestrator's history
 * starts with its trigger, a worker's with none, so concurrent tasks read
 * their own lines.
 */
function twoScripts(orchestrator: readonly Line[], worker: readonly Line[]): NativeModel & { calls: NativeModelRequest[] } {
  const calls: NativeModelRequest[] = [];
  const model = async (request: NativeModelRequest) => {
    calls.push(request);
    const script = request.history.some((entry) => entry.kind === "trigger") ? orchestrator : worker;
    const output = script[request.round - 1];
    if (output === undefined) throw new Error(`no line for round ${String(request.round)}`);
    return { output, spend: { currency: "USD", amount: "0.0001" }, usage: { input_tokens: 10, output_tokens: 10 } };
  };
  return Object.assign(model, { calls });
}

const tool = (name: string, input: unknown) => ({ name: toolNameOf(APP, name), input });

function capabilities(writes: string[]): Capability<z.ZodType, z.ZodType>[] {
  const common = {
    data_class: "internal",
    surfaces: ["job", "mcp"],
    failure_states: [],
    concurrency: { none: true, reason: "the fixture keeps no versions" },
    reversal: { none: true, reason: "the fixture has no undo" },
  } as const;
  const update = {
    ...common,
    name: "update_grant",
    title: "Update a grant",
    summary: "Updates a grant's note field.",
    required_scope: `${APP}:grants.update`,
    side_effects: ["write"],
    audit_action: `${APP}.update_grant`,
    resource_type: `${APP}.grant`,
    // A target record: an agent task's act takes its lease (`CAP-32`).
    resource_id_path: "grant_id",
    idempotency: "key",
    input: z.strictObject({ grant_id: z.string().max(40), text: z.string().max(200) }),
    output: z.object({ ok: z.boolean() }),
    handler: async (input: unknown) => {
      writes.push((input as { grant_id: string }).grant_id);
      return { ok: true };
    },
  } as Capability<z.ZodType, z.ZodType>;
  const note = {
    ...common,
    name: "record_note",
    title: "Record a note",
    summary: "Records a note.",
    required_scope: `${APP}:notes.create`,
    side_effects: ["write"],
    audit_action: `${APP}.record_note`,
    resource_type: `${APP}.note`,
    idempotency: "key",
    input: z.strictObject({ text: z.string().max(200) }),
    output: z.object({ ok: z.boolean() }),
    handler: async () => ({ ok: true }),
  } as Capability<z.ZodType, z.ZodType>;
  const read = {
    ...common,
    name: "read_grant",
    title: "Read a grant",
    summary: "Reads a grant's state.",
    required_scope: `${APP}:read`,
    side_effects: ["read"],
    audit_action: `${APP}.read_grant`,
    resource_type: `${APP}.grant`,
    resource_id_path: "grant_id",
    input: z.strictObject({ grant_id: z.string().max(40) }),
    output: z.object({ state: z.string().max(40) }),
    handler: async () => ({ state: "open" }),
  } as Capability<z.ZodType, z.ZodType>;
  return [update, note, read];
}

/** The exchanged token names its envelope, as the kernel's would: a worker's act is admitted under the worker's. */
function verifier(): ActTokenVerifier {
  return {
    async verify(token) {
      const envelope_id = token.split(":")[2] ?? "";
      return buildAuthzContext({
        principal: { sub: AGENT_SUB, type: "agent" },
        acting_for: { sub: REQUESTER_SUB, type: "user" },
        roles: [],
        scopes: scopes(),
        claims: "fresh",
        envelope_id,
        token: { jti: token, iss: "https://kernel.acme.test", aud: APP, exp: 4102444800 },
      });
    },
  };
}

interface WorkerFixture {
  readonly authority: ReturnType<typeof createMemoryAgentAuthority>;
  readonly ledger: MemoryAgentLedger;
  readonly leases: MemoryAgentLeaseStore;
  readonly store: ReturnType<typeof createMemoryAgentTaskStore>;
  readonly logs: { event: string; fields: Record<string, string | number | boolean> }[];
  readonly rows: { action: string; result: string; denied_reason?: string | undefined }[];
  readonly writes: string[];
  readonly activities: ReturnType<typeof createAgentTaskActivities>;
}

function fixture(model: NativeModel, options: { envelope?: Partial<EnvelopeIntrospection>; offered?: readonly string[] } = {}): WorkerFixture {
  const writes: string[] = [];
  const authority = createMemoryAgentAuthority({
    envelopes: [
      envelope({
        capabilities: [`${APP}.start_worker_task`, `${APP}.update_grant`, `${APP}.read_grant`, `${APP}.record_note`],
        read_set: { resource_types: [`${APP}.grant`, `${APP}.note`, `${APP}.agent_task`], data_classes: ["internal"] },
        ...options.envelope,
      }),
    ],
  });
  const ledger = createMemoryAgentLedger({ now: () => LEDGER_NOW });
  ledger.setBudget(AGENT_SUB, "USD", 1_000_000_000);
  const leases = createMemoryAgentLeaseStore();
  const registry = new Registry();
  registry.registerAgentDefinitions([{ name: "test-agent", read_set: { resource_types: [] } }]);
  for (const cap of capabilities(writes)) registry.define(cap);
  // The kernel opens the orchestrator task's bucket with its first worker's envelope; a test that set one keeps it.
  const kernelEnvelope = {
    openWorker: async (asked: Parameters<typeof authority.envelope.openWorker>[0]) => {
      if (ledger.buckets("task", asked.orchestrator_task_id).length === 0) {
        ledger.openTaskBucket(asked.orchestrator_task_id, { window_kind: "utc_day", window_start: LEDGER_DAY, currency: "USD", limit_micro: 100_000_000, limit_count: null });
      }
      return authority.envelope.openWorker(asked);
    },
    introspect: authority.envelope.introspect,
  };
  registry.define(defineStartWorkerTask({ z, app: APP, envelope: kernelEnvelope, registry }) as unknown as Capability<z.ZodType, z.ZodType>);
  const { ports, memory } = memoryRuntimePorts({ app: APP, events: AGENT_RUNTIME_LOG_EVENTS });
  const agentAuthority = { ...authority, ledger, leases };
  ports.agent_authority = agentAuthority;
  const store = createMemoryAgentTaskStore();
  const harness = createNativeHarness({ model, model_name: "scripted-1", provider: "scripted", instructions: "Split the work.", pricing: PRICING, ledger, logger: ports.logger,
    offered_capabilities: options.offered ?? tools(),
    database: APP,
    retention_days: 30,
  });
  const activities = createAgentTaskActivities({
    registry,
    invoke: createInvoker(ports, { registry }),
    verifier: verifier(),
    authority: agentAuthority,
    store,
    harness,
    logger: ports.logger,
  });
  return {
    authority,
    ledger,
    leases,
    store,
    logs: memory.logs,
    rows: memory.rows as unknown as WorkerFixture["rows"],
    writes,
    activities,
  };
}

function trigger(id: string): TriggerRef {
  return { trigger_id: id, kind: "mention", dedupe_key: `mention:["${id}"]`, source: { kind: "mention", message_id: id } };
}

async function run(app: WorkerFixture, spec: AgentTaskSpec = taskSpec({ app: APP, execution_profile: profile() })): Promise<{ end: TaskEnd; spec: AgentTaskSpec; events: unknown[] }> {
  const taskQueue = freshQueue();
  const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
  try {
    const handle = await env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
      workflowId: spec.task_id,
      taskQueue,
      args: [spec],
      signal: AGENT_RUNTIME_NAMES.signal_trigger,
      signalArgs: [trigger(`trg_${spec.task_id}`)],
    });
    const end: TaskEnd = await handle.result();
    const events = (await handle.fetchHistory()).events ?? [];
    return { end, spec, events };
  } finally {
    await worker.stop();
  }
}

const startWorkerTask = (input: Record<string, unknown> = {}) =>
  tool("start_worker_task", { plan: "Read grant G-1.", capabilities: [`${APP}.read_grant`], ...input });

describe("worker tasks (IDN-14e)", () => {
  it("keeps the runtime's limits equal to the kernel's: depth 1, fan-out 10", () => {
    expect([WORKER_TASK_MAX_DEPTH, WORKER_TASK_MAX_FANOUT]).toEqual([WORKER_ENVELOPE_LIMITS.depth, WORKER_ENVELOPE_LIMITS.fanout]);
  });

  it("starts a child agentTask that terminates with its orchestrator, under a narrowed envelope, and returns its end to the orchestrator", async () => {
    const model = twoScripts(
      [{ tool_calls: [startWorkerTask()] }, { finish: "Orchestrated." }],
      [{ tool_calls: [tool("read_grant", { grant_id: "g-1" })] }, { finish: "Grant G-1 is open." }],
    );
    const app = fixture(model);
    const { end, spec, events } = await run(app);
    expect(endWithText(app.store, end)).toEqual({ kind: "completed", summary: "Orchestrated." });

    const started = events
      .map((event) => (event as { startChildWorkflowExecutionInitiatedEventAttributes?: Record<string, unknown> }).startChildWorkflowExecutionInitiatedEventAttributes)
      .filter((attrs) => attrs !== undefined && attrs !== null);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ workflowType: { name: AGENT_RUNTIME_NAMES.workflow }, parentClosePolicy: 1 });

    // The worker's envelope names the orchestrator's, carries only what was asked, and keeps its mode.
    const [opened] = app.authority.envelope.workerOpens;
    expect(opened).toMatchObject({ parent_envelope_id: ORCHESTRATOR_ENVELOPE, orchestrator_task_id: spec.task_id, capabilities: [`${APP}.read_grant`] });
    const workerEnvelope = [...app.authority.envelope.parents.keys()][0] ?? "";
    expect(app.authority.envelope.parents.get(workerEnvelope)).toBe(ORCHESTRATOR_ENVELOPE);
    const read = await app.authority.envelope.introspect({ envelope_id: workerEnvelope, correlation_id: "cor_test" });
    expect(read).toMatchObject({ active: true, mode: "on_request", capabilities: [`${APP}.read_grant`] });

    // The worker's end came back as the act's result, which the orchestrator's next round read.
    const second = model.calls.filter((call) => call.history.some((entry) => entry.kind === "trigger")).at(-1);
    const result = second?.history.find((entry) => entry.kind === "tool_result");
    expect(result).toMatchObject({
      result: { outcome: "done", output: { envelope_id: workerEnvelope, end: { kind: "completed", summary: "Grant G-1 is open." } } },
    });
    const workerRow = [...app.store.tasks.values()].find((row) => row.task_id !== spec.task_id);
    expect(workerRow).toMatchObject({ envelope_id: workerEnvelope, status: "completed" });
    expect(workerRow?.acts.map((act) => [act.capability, act.outcome])).toEqual([["read_grant", "done"]]);
  }, 60_000);

  it("keeps a worker's plan off its row and out of both histories after transcript-store-v1: its handoff reads it from the turn row (ARCH-21c)", async () => {
    const PLAN = "A plan only the orchestrator's turn row holds.";
    // The worker runs out of rounds and hands off, the path that shows the plan.
    const model = twoScripts(
      [{ tool_calls: [startWorkerTask({ plan: PLAN })] }, { finish: "Orchestrated." }],
      [{ tool_calls: [tool("read_grant", { grant_id: "g-1" })] }, { tool_calls: [tool("read_grant", { grant_id: "g-1" })] }],
    );
    const app = fixture(model);
    const { end, spec } = await run(app, taskSpec({ app: APP, execution_profile: profile(), limits: { max_rounds: 2, wall_clock_seconds: 3600 } }));
    expect(endWithText(app.store, end)).toEqual({ kind: "completed", summary: "Orchestrated." });
    const workerRow = [...app.store.tasks.values()].find((row) => row.task_id !== spec.task_id);
    // The worker's row holds no plan text: the column is beyond any erasure.
    expect(workerRow?.plan).toBe("");
    expect(workerRow).toMatchObject({ status: "handed_off" });
    // Its handoff still shows the plan, read from the orchestrator's turn row its start names.
    expect(workerRow?.handoff).toMatchObject({ ask: PLAN });
    const orchestrator = await env.client.workflow.getHandle(spec.task_id).fetchHistory();
    const worker = await env.client.workflow.getHandle(workerRow?.task_id ?? "").fetchHistory();
    for (const history of [orchestrator, worker]) {
      for (const text of [PLAN, "Orchestrated."]) expect(historyText(history)).not.toContain(text);
    }
    // The worker's start names the turn row and the call that hold the plan.
    const input = worker.events?.[0]?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0]?.data ?? new Uint8Array();
    expect(JSON.parse(new TextDecoder().decode(input))).toMatchObject({ plan: "", plan_ref: { task_id: spec.task_id, transcript_id: `${spec.task_id}:s1`, index: 0 } });
    // The orchestrator's model still reads the worker's end, from the rows.
    expect(JSON.stringify(model.calls.at(-1)?.history)).toContain('"handed_off"');
  }, 60_000);

  it("refuses a worker that starts a task (depth 1)", async () => {
    const model = twoScripts(
      [{ tool_calls: [startWorkerTask({ capabilities: [`${APP}.start_worker_task`, `${APP}.read_grant`] })] }, { finish: "Done." }],
      [{ tool_calls: [startWorkerTask()] }, { finish: "Could not delegate." }],
    );
    const app = fixture(model);
    const { end, spec } = await run(app);
    expect(end).toMatchObject({ kind: "completed" });
    const workerRow = [...app.store.tasks.values()].find((row) => row.task_id !== spec.task_id);
    expect(workerRow?.acts.map((act) => [act.capability, act.outcome])).toEqual([["start_worker_task", "refused"]]);
    // Only the orchestrator's worker opened an envelope.
    expect(app.authority.envelope.workerOpens).toHaveLength(1);
    expect(app.rows.filter((row) => row.action === `${APP}.start_worker_task`).map((row) => row.result)).toEqual(["success", "error"]);
  }, 60_000);

  it("refuses an orchestrator's 11th worker (fan-out 10)", async () => {
    const model = twoScripts(
      [{ tool_calls: Array.from({ length: WORKER_TASK_MAX_FANOUT + 1 }, () => startWorkerTask()) }, { finish: "Fanned out." }],
      [{ finish: "Worker done." }],
    );
    const app = fixture(model);
    const { end, events } = await run(app);
    expect(end).toMatchObject({ kind: "completed" });
    const started = events.filter((event) => (event as Record<string, unknown>)["startChildWorkflowExecutionInitiatedEventAttributes"] != null);
    expect(started).toHaveLength(WORKER_TASK_MAX_FANOUT);
    expect(app.authority.envelope.workerOpens).toHaveLength(WORKER_TASK_MAX_FANOUT);
    const last = model.calls.filter((call) => call.history.some((entry) => entry.kind === "trigger")).at(-1);
    const outcomes = (last?.history ?? []).filter((entry) => entry.kind === "tool_result").map((entry) => entry.kind === "tool_result" && [entry.result.outcome, entry.result.error_code]);
    expect(outcomes.filter((one) => one !== false && one[0] === "done")).toHaveLength(WORKER_TASK_MAX_FANOUT);
    expect(outcomes.filter((one) => one !== false && one[0] === "refused")).toEqual([["refused", "conflict"]]);
  }, 90_000);

  it("narrows a worker's envelope on every field, refuses a wider ask, and revokes it with its orchestrator's", async () => {
    const app = fixture(twoScripts([], []));
    const port = app.authority.envelope;
    const base = { parent_envelope_id: ORCHESTRATOR_ENVELOPE, task_id: "tsk_w", orchestrator_task_id: "tsk_o", correlation_id: "cor_w" };
    const narrowed = await port.openWorker({
      ...base,
      capabilities: [`${APP}.read_grant`],
      read_set: { resource_types: [`${APP}.grant`], data_classes: ["internal"] },
      exp: 4102444000,
    });
    expect(narrowed).toMatchObject({ mode: "on_request", authority_id: "areq_grant_watch_01", capabilities: [`${APP}.read_grant`], exp: 4102444000 });
    for (const wider of [
      { capabilities: [`${APP}.close_grant`] },
      { read_set: { resource_types: [`${APP}.secret`], data_classes: ["internal" as const] } },
      { read_set: { resource_types: [`${APP}.grant`], data_classes: ["restricted" as const] } },
      { exp: 4102444801 },
    ]) {
      await expect(port.openWorker({ ...base, task_id: `tsk_w_${String(Math.random()).slice(2)}`, ...wider })).rejects.toMatchObject({ status: 422 });
    }
    // Depth 1: a worker's envelope founds no worker.
    await expect(port.openWorker({ ...base, task_id: "tsk_w_nested", parent_envelope_id: narrowed.envelope_id })).rejects.toMatchObject({ status: 409 });
    await port.revoke({ envelope_id: ORCHESTRATOR_ENVELOPE, reason: "revoked", correlation_id: "cor_w" });
    expect(await port.introspect({ envelope_id: narrowed.envelope_id, correlation_id: "cor_w" })).toMatchObject({ active: false });
  });

  it("books a worker's rounds against its orchestrator's task bucket, refused past its allowance", async () => {
    const spec = taskSpec({ app: APP, execution_profile: profile() });
    // Ample: the worker's round books the bucket beside the agent's own.
    const ample = fixture(twoScripts([{ tool_calls: [startWorkerTask()] }, { finish: "Done." }], [{ finish: "Worker done." }]));
    ample.ledger.openTaskBucket(spec.task_id, { window_kind: "utc_day", window_start: LEDGER_DAY, currency: "USD", limit_micro: 1_000_000, limit_count: null });
    await run(ample, spec);
    const [bucket] = ample.ledger.buckets("task", spec.task_id);
    expect(bucket?.settled_micro).toBeGreaterThan(0);
    expect(bucket?.reserved_micro).toBe(0);
    // Below one round's ceiling: the worker's first round is refused and it hands off; the orchestrator's own rounds book no task bucket.
    const tight = fixture(twoScripts([{ tool_calls: [startWorkerTask()] }, { finish: "Done." }], [{ finish: "Worker done." }]));
    const second = taskSpec({ app: APP, execution_profile: profile() });
    tight.ledger.openTaskBucket(second.task_id, { window_kind: "utc_day", window_start: LEDGER_DAY, currency: "USD", limit_micro: 10, limit_count: null });
    const { end } = await run(tight, second);
    expect(end).toMatchObject({ kind: "completed" });
    const workerRow = [...tight.store.tasks.values()].find((row) => row.task_id !== second.task_id);
    expect(workerRow).toMatchObject({ status: "handed_off" });
    expect(tight.ledger.buckets("task", second.task_id)[0]).toMatchObject({ reserved_micro: 0, settled_micro: 0 });
  }, 90_000);
});

describe("one writer per target (CAP-32)", () => {
  it("refuses a second task's act on a leased target 409, logs agent_lease_refused, and hands the task off", async () => {
    const app = fixture(twoScripts([{ tool_calls: [tool("update_grant", { grant_id: "g-1", text: "mine" })] }, { finish: "Updated." }], []));
    const later = new Date(Date.now() + 3600_000);
    await app.leases.acquire({ resource_type: `${APP}.grant`, resource_id: "g-1", task_id: "tsk_other", expires_at: later, now: new Date() });
    const { end, spec } = await run(app);
    expect(end).toMatchObject({ kind: "handed_off", reason: "target_leased" });
    expect(app.writes).toEqual([]);
    expect(AGENT_RUNTIME_LOG_EVENTS.agent_lease_refused.level).toBe("warn");
    expect(app.logs.filter((line) => line.event === "agent_lease_refused")).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ task_id: spec.task_id, resource_type: `${APP}.grant` }) }),
    ]);
    expect(app.rows.filter((row) => row.action === `${APP}.update_grant`)).toEqual([
      expect.objectContaining({ result: "denied", denied_reason: "business_rule" }),
    ]);
    expect(app.store.tasks.get(spec.task_id)?.acts).toEqual([expect.objectContaining({ capability: "update_grant", outcome: "refused" })]);
    expect(app.authority.inbox.items.filter((item) => item.kind === "handoff")).toHaveLength(1);
  }, 60_000);

  it("increments the fence on every acquire, a re-acquire after a wait too, releases during the wait, ends at the holder's limit, and takes none without resource_id_path", async () => {
    const model = twoScripts(
      [
        { tool_calls: [tool("update_grant", { grant_id: "g-2", text: "first" }), tool("record_note", { text: "no target" })] },
        { wait_seconds: 60 },
        { tool_calls: [tool("update_grant", { grant_id: "g-2", text: "second" })] },
        { finish: "Done." },
      ],
      [],
    );
    const app = fixture(model);
    // real time: the lease store and the workflow both read the wall clock, so the bounds below are the test's own start and end.
    const startedAt = Date.now();
    const spec = taskSpec({ app: APP, execution_profile: profile(), limits: { max_rounds: 10, wall_clock_seconds: 3600 } });
    // Each acquire's expiry, and what another task finds while the holder waits.
    const expiries: number[] = [];
    const duringWait: unknown[] = [];
    const { acquire, release } = app.leases;
    app.leases.acquire = async (args) => {
      if (args.task_id === spec.task_id) expiries.push(args.expires_at.getTime());
      return acquire(args);
    };
    app.leases.release = async (args) => {
      const released = await release(args);
      // Mid-task, released for the wait: another task takes the target (its lease lapses at once, so the holder retakes it).
      if (duringWait.length === 0 && released > 0) {
        duringWait.push(await acquire({ resource_type: `${APP}.grant`, resource_id: "g-2", task_id: "tsk_probe", expires_at: args.now, now: args.now }));
      }
      return released;
    };
    const { end } = await run(app, spec);
    expect(end).toMatchObject({ kind: "completed" });
    expect(app.writes).toEqual(["g-2", "g-2"]);
    expect(duringWait).toEqual([{ ok: true, fence: 2 }]);
    // One lease per target, and only for the capability that names one; the re-acquire after the wait takes the next fence.
    expect(app.leases.acquires.filter((one) => one.task_id === spec.task_id).map((one) => [one.task_id, one.resource_id, one.verdict])).toEqual([
      [spec.task_id, "g-2", { ok: true, fence: 1 }],
      [spec.task_id, "g-2", { ok: true, fence: 3 }],
    ]);
    // Every acquire ends at the task's wall-clock limit from its start, the same instant after the wait: never
    // re-derived from a later clock. The start is the workflow's, on the suite's time-skipping clock, so it
    // is bounded below by the test's own start, not equal to it.
    expect(new Set(expiries).size).toBe(1);
    expect(expiries[0]).toBeGreaterThanOrEqual(startedAt + spec.limits.wall_clock_seconds * 1000);
    // Released at the task's end.
    const [row] = app.leases.rows();
    expect(row?.fence).toBe(3);
    expect(row?.expires_at.getTime()).toBeLessThanOrEqual(Date.now());
    // A second task takes the released target at the next fence.
    const next = await app.leases.acquire({ resource_type: `${APP}.grant`, resource_id: "g-2", task_id: "tsk_next", expires_at: new Date(Date.now() + 60_000), now: new Date() });
    expect(next).toEqual({ ok: true, fence: 4 });
  }, 60_000);

  it("ends a lease at the holding task's wall-clock limit, and frees it during the holder's wait", async () => {
    const leases = createMemoryAgentLeaseStore();
    const now = new Date("2026-11-03T10:00:00Z");
    const limit = new Date(now.getTime() + 600_000);
    const target = { resource_type: `${APP}.grant`, resource_id: "g-3" };
    expect(await leases.acquire({ ...target, task_id: "tsk_a", expires_at: limit, now })).toEqual({ ok: true, fence: 1 });
    expect(await leases.acquire({ ...target, task_id: "tsk_b", expires_at: limit, now })).toEqual({ ok: false, holder_task_id: "tsk_a" });
    expect(await leases.acquire({ ...target, task_id: "tsk_b", expires_at: limit, now: limit })).toEqual({ ok: true, fence: 2 });
    expect(await leases.checkFence({ ...target, task_id: "tsk_a", fence: 1, now: limit })).toBe(false);
    expect(await leases.release({ task_id: "tsk_b", now })).toBe(1);
    expect(await leases.acquire({ ...target, task_id: "tsk_a", expires_at: limit, now })).toEqual({ ok: true, fence: 3 });
  });
});

describe("start_worker_task's bounds asks (IDN-14e)", () => {
  /** The capability's handler alone, over an envelope port whose orchestrator holds one entry per capability. */
  function startWith(registry: Registry) {
    const opened: unknown[] = [];
    const held = (capability: string) => ({ capability, bounds: { max_amount: 10 }, targets: [], slots: [], mitigation: [] });
    const cap = defineStartWorkerTask({
      z,
      app: APP,
      registry,
      envelope: {
        introspect: async () => envelope({ entries: [held(`${APP}.update_grant`), held(`${APP}.late_grant`), held("other.update_grant")] }),
        openWorker: async (asked) => {
          opened.push(asked);
          return { envelope_id: "env_worker", parent_envelope_id: "env_orchestrator", mode: "mandated", authority_id: "mdt_1", capabilities: [], read_set: { resource_types: [], data_classes: [] }, exp: 0 };
        },
      },
    });
    const ctx = {
      agent_task: { task_id: "tsk_orchestrator", expires_at: new Date(Date.now() + 60_000) },
      envelope_id: "env_orchestrator",
      idempotency_key: "bop:tsk_orchestrator:1:0",
      correlation_id: "cor_worker",
      auditExtra: () => undefined,
    } as unknown as Parameters<typeof cap.handler>[1];
    const ask = (capability: string) => cap.handler({ plan: "split", entries: [{ capability, bounds: { max_amount: 5 } }] }, ctx);
    return { ask, opened };
  }
  const policy = (compare: "narrower" | "wider") => ({
    bounds: { type: "object" },
    evaluate: async () => ({ within: false as const, reason: "unused" }),
    compare: () => compare,
  });

  it("refuses bounds asked on another app's capability, which no compare here can judge", async () => {
    const { ask, opened } = startWith(new Registry());
    await expect(ask("other.update_grant")).rejects.toMatchObject({ status: 422 });
    expect(opened).toEqual([]);
  });

  it("holds bounds on a capability registered after start_worker_task to its compare", async () => {
    const registry = new Registry();
    const { ask, opened } = startWith(registry);
    registry.define({ ...capabilities([]).find((one) => one.name === "update_grant")!, name: "late_grant", audit_action: `${APP}.late_grant`, mandate_policy: policy("wider") } as unknown as Capability<z.ZodType, z.ZodType>);
    await expect(ask(`${APP}.late_grant`)).rejects.toMatchObject({ status: 422 });
    expect(opened).toEqual([]);
  });
});

describe("an app whose name holds a dash (MCP-02)", () => {
  beforeAll(() => {
    APP = "lab-desk";
  });
  afterAll(() => {
    APP = "grants";
  });

  it("offers its tools as lab_desk_<capability>, runs a call to one, starts the worker it asks for and names it in the handoff", async () => {
    const model = twoScripts(
      [{ tool_calls: [startWorkerTask({ capabilities: ["lab-desk.read_grant"] })] }, { tool_calls: [tool("read_grant", { grant_id: "g-1" })] }],
      [{ tool_calls: [tool("read_grant", { grant_id: "g-1" })] }, { finish: "Grant G-1 is open." }],
    );
    const app = fixture(model);
    const { end, spec } = await run(app, taskSpec({ app: APP, execution_profile: profile(), limits: { max_rounds: 2, wall_clock_seconds: 3600 } }));

    expect(model.calls[0]?.tools.map((offered) => offered.name).sort()).toEqual(["lab_desk_read_grant", "lab_desk_record_note", "lab_desk_start_worker_task", "lab_desk_update_grant"]);
    // The worker started and its call to lab_desk_read_grant ran.
    const workerRow = [...app.store.tasks.values()].find((row) => row.task_id !== spec.task_id);
    expect(workerRow?.acts.map((act) => [act.capability, act.outcome])).toEqual([["read_grant", "done"]]);
    // The closing round's proposal never ran; the handoff names the worker start by its tool.
    expect(end).toMatchObject({ kind: "handed_off", reason: "round_limit", handoff: { collected: "Done: start worker task." } });
  }, 60_000);

  it("refuses at construction two offered capabilities one tool name, and a name past the shape", () => {
    expect(() => checkToolNames(["lab.desk_read_grant", "lab-desk.read_grant"], "test")).toThrow(/lab\.desk_read_grant and lab-desk\.read_grant are both offered as the tool lab_desk_read_grant/);
    expect(() => checkToolNames([`lab-desk.${"x".repeat(60)}`], "test")).toThrow(/outside/);
    // The MCP surface names the same tool: one mapping, two copies.
    for (const app of ["desk", "lab-desk", "a-b-c"]) expect(toolNameOf(app, "read_grant")).toBe(mcpToolName(app, "read_grant"));
    expect(() => fixture(twoScripts([], []), { offered: ["lab.desk_read_grant", "lab-desk.read_grant"] })).toThrow(/createNativeHarness: .* both offered/);
  });
});
