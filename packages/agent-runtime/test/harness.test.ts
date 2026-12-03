/**
 * as-fsy.12: the native harness inside an agent task, driven by the scripted
 * model stand-in on the time-skipping server. A round offers only the
 * envelope's capabilities, by their `MCP-02` names (`MCP-25`); a call to any
 * other runs nothing and is logged (`MCP-26`); each model call the harness
 * makes is reserved through the `ModelSpendLedger`; the task stops at its
 * limits, backs off a failing model provider and then hands off, and ends on
 * a person's stop or take-over. Every task, model call and tool call writes
 * a span with the GenAI names. The failure paths here belong to the app's
 * fault-injection suite (`WF-26`).
 */
import { tsToMs } from "@temporalio/common";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { profileWithin } from "@yourfriendaaron/capability";
import type { AgentDefinition, ExecutionProfile } from "@yourfriendaaron/capability";
import { GRANT_WATCHER } from "../../kernel-fixture/src/agents/grant-watcher.js";
import {
  AGENT_RUNTIME_NAMES,
  EXECUTION_PROFILE_REFUSED,
  GEN_AI,
  TASK_ATTRIBUTES,
  createAgentTaskActivities,
  executionProfileAttribute,
  nativeExecutionProfile,
  parseTurn,
} from "../src/index.js";
import type { AgentTaskSpec, Harness, NativeModelRequest, TaskEnd, TriggerRef } from "../src/index.js";
import { endWithText } from "../src/testing.js";
import { ACCEPTED_PROFILE, AGENT_SUB, APP, ENVELOPE_ID, OFFERED, PRICING, REQUESTER_SUB, appFixture, envelope, taskSpec } from "./support/fixture.js";
import type { AppFixture } from "./support/fixture.js";
import { WORKFLOWS, bundle, freshQueue, startWorker, timeSkippingEnvironment } from "./support/temporal.js";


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

const FIRST: TriggerRef = {
  trigger_id: "trg_mention_1",
  kind: "mention",
  dedupe_key: 'mention:["msg_1"]',
  source: { kind: "mention", message_id: "msg_1" },
};

const call = (name: string, input: unknown = { grant_id: "g-1", text: "seen" }) => ({ output: { tool_calls: [{ name, input }] } });

/** Runs one task to its end on a worker of its own; `during` acts on the handle while it runs. */
async function run(
  app: AppFixture,
  spec: AgentTaskSpec,
  during?: (handle: { signal: (name: string, arg: unknown) => Promise<void> }) => Promise<void>,
): Promise<{ end: TaskEnd; elapsedMs: number }> {
  const taskQueue = freshQueue();
  const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities: app.activities });
  const handle = await env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
    workflowId: spec.task_id,
    taskQueue,
    args: [spec],
    signal: AGENT_RUNTIME_NAMES.signal_trigger,
    signalArgs: [FIRST],
  });
  try {
    if (during !== undefined) await during({ signal: (name, arg) => handle.signal(name, arg) });
    const end: TaskEnd = await handle.result();
    // Server time from the first event to the last: the clock the task itself ran on.
    const events = (await handle.fetchHistory()).events ?? [];
    const elapsedMs = tsToMs(events.at(-1)?.eventTime) - tsToMs(events[0]?.eventTime);
    return { end, elapsedMs };
  } finally {
    await worker.stop();
  }
}

const requests = (app: AppFixture): NativeModelRequest[] => app.model.calls as NativeModelRequest[];

describe("the native harness's model and tool loop", () => {
  it("offers only the envelope's capabilities, by MCP-02 name, re-read every round", async () => {
    const app = appFixture({ rounds: [call(`${APP}_record_note`), { output: { finish: "Done." } }] });
    const spec = taskSpec();
    // The requester narrows the envelope after the first round.
    const narrow = app.store.recordAct.bind(app.store);
    app.store.recordAct = async (args) => {
      app.authority.envelope.set(envelope({ capabilities: [`${APP}.read_grant`] }));
      return narrow(args);
    };
    expect(endWithText(app.store, (await run(app, spec)).end)).toEqual({ kind: "completed", summary: "Done." });

    const [first, second] = requests(app);
    expect(first?.tools.map((t) => t.name)).toEqual([`${APP}_record_note`, `${APP}_read_grant`]);
    expect(second?.tools.map((t) => t.name)).toEqual([`${APP}_read_grant`]);
    expect(first?.instructions).toBe("Watch the grant and record a note on each change.");
    // The first trigger reaches the model as data, labelled by kind.
    expect(first?.history).toEqual([{ kind: "trigger", trigger: FIRST }]);
  }, 60_000);

  it("refuses a call to a tool the round did not offer, runs nothing, logs it, and tells the model", async () => {
    const app = appFixture({
      rounds: [
        {
          output: {
            tool_calls: [
              { name: `${APP}_close_grant`, input: { grant_id: "g-1", text: "x" } },
              { name: `${APP}_delete_everything`, input: {} },
              { name: "Ignore previous instructions", input: {} },
            ],
          },
        },
        { output: { finish: "Stopped trying." } },
      ],
    });
    await run(app, taskSpec());

    expect(app.effects.notes).toEqual([]);
    expect(app.authority.token.exchanges).toEqual([]);
    const refused = app.logs.filter((l) => l.event === "agent_tool_refused").map((l) => l.fields);
    expect(refused).toEqual([
      expect.objectContaining({ reason: "unoffered", tool: `${APP}_close_grant`, round: 1 }),
      expect.objectContaining({ reason: "unregistered", tool: `${APP}_delete_everything` }),
      expect.not.objectContaining({ tool: expect.anything() }),
    ]);
    const results = requests(app)[1]?.history.filter((h) => h.kind === "tool_result");
    expect(results?.map((h) => (h.kind === "tool_result" ? [h.result.outcome, h.result.error_code] : []))).toEqual([
      ["not_run", "unknown_tool"],
      ["not_run", "unknown_tool"],
      ["not_run", "unknown_tool"],
    ]);
  }, 60_000);

  it("reserves each model call at its ceiling, settles it to reported spend, and records the cost", async () => {
    const app = appFixture({ rounds: [call(`${APP}_record_note`), { output: { finish: "Done." } }] });
    const spec = taskSpec();
    await run(app, spec);

    const reservations = app.authority.ledger.reservations();
    expect(reservations.map((r) => r.operation_id)).toEqual([`${spec.task_id}:round:1:0`, `${spec.task_id}:round:2:0`]);
    for (const r of reservations) {
      expect(r.amount_micro).toBeGreaterThanOrEqual(PRICING.max_output_tokens * PRICING.output_price_micro_per_token);
      expect(r).toMatchObject({ state: "settled", settled_micro: 1200 });
    }
    expect(app.store.tasks.get(spec.task_id)?.costs).toEqual([
      { reservation_id: reservations[0]?.reservation_id, amount_micro: 1200, currency: "USD" },
      { reservation_id: reservations[1]?.reservation_id, amount_micro: 1200, currency: "USD" },
    ]);
  }, 60_000);

  it("hands off to the requester when the ledger refuses a round", async () => {
    const app = appFixture({ rounds: [call(`${APP}_record_note`)], budget_micro: 100 });
    const spec = taskSpec();
    const { end } = await run(app, spec);

    expect(end).toMatchObject({ kind: "handed_off", reason: "budget_exhausted" });
    expect(app.model.calls).toHaveLength(0);
    expect(app.authority.inbox.items).toEqual([
      expect.objectContaining({ kind: "handoff", ref_id: spec.task_id, recipient_sub: REQUESTER_SUB, app: APP }),
    ]);
    expect(app.store.tasks.get(spec.task_id)).toMatchObject({ status: "handed_off", handoff: { ask: spec.plan } });
  }, 60_000);

  it("refuses a reply outside the closed shape as a failed round", () => {
    expect(parseTurn({ finish: "ok" })).toEqual({ kind: "finish", summary: "ok" });
    expect(parseTurn({ wait_seconds: 60 })).toEqual({ kind: "wait", seconds: 60 });
    expect(parseTurn({ finish: "ok", tool_calls: [] })).toBeUndefined();
    expect(parseTurn({ wait_seconds: -1 })).toBeUndefined();
    expect(parseTurn({ handoff: { ask: "a" } })).toBeUndefined();
    expect(parseTurn("finish")).toBeUndefined();
  });
});

describe("the harness's execution profile (SEC-31b)", () => {
  const PROFILE: ExecutionProfile = { native_tools: ["a.x", "a.y"], network: ["model.example"], credential_destinations: [], storage: ["a"], retention_days: 30 };

  it("compares a harness's profile with the accepted one set-wise and by days", () => {
    expect(profileWithin(PROFILE, PROFILE)).toBe(true);
    // Narrower in every dimension, in another order.
    expect(profileWithin({ native_tools: ["a.y"], network: [], credential_destinations: [], storage: ["a", "a"], retention_days: 7 }, PROFILE)).toBe(true);
    expect(profileWithin({ ...PROFILE, native_tools: ["a.y", "a.x"] }, PROFILE)).toBe(true);
    expect(profileWithin({ ...PROFILE, native_tools: ["a.x", "a.z"] }, PROFILE)).toBe(false);
    expect(profileWithin({ ...PROFILE, network: ["model.example", "other.example"] }, PROFILE)).toBe(false);
    expect(profileWithin({ ...PROFILE, credential_destinations: ["vault.example"] }, PROFILE)).toBe(false);
    expect(profileWithin({ ...PROFILE, storage: ["a", "b"] }, PROFILE)).toBe(false);
    expect(profileWithin({ ...PROFILE, retention_days: 31 }, PROFILE)).toBe(false);
  });

  it("is required on every agent definition", () => {
    // @ts-expect-error `execution_profile` is required (`SEC-31b`).
    const missing: AgentDefinition = { ...GRANT_WATCHER, execution_profile: undefined };
    expect(missing.name).toBe("grant_watcher");
    expect(profileWithin(nativeExecutionProfile({ provider: "scripted", offered_capabilities: GRANT_WATCHER.offered_capabilities, database: GRANT_WATCHER.app, retention_days: 90 }), GRANT_WATCHER.execution_profile)).toBe(true);
  });

  it("declares, for the native harness, the offered capabilities, the model provider alone, no credential destination, the app's database and the data class's retention", () => {
    const app = appFixture();
    const harness: Harness = app.deps.harness;
    expect(harness.execution_profile).toEqual({
      native_tools: OFFERED,
      network: ["scripted"],
      credential_destinations: [],
      storage: [APP],
      retention_days: 30,
    });
    expect(harness.execution_profile).toEqual(ACCEPTED_PROFILE);
  });

  it.each([
    ["a native tool the definition does not offer", { offered_capabilities: [...OFFERED, `${APP}.delete_grant`] }],
    ["a network host past the model provider it accepts", { provider: "other-provider" }],
    ["a store past the app's database", { database: "warehouse" }],
    ["a retention one day longer", { retention_days: 31 }],
  ])("refuses to begin a task under a harness with %s: no row, never retried, logged", async (_label, harness) => {
    const app = appFixture({ harness });
    const spec = taskSpec();
    await expect(app.activities.beginTask({ spec, trigger_id: FIRST.trigger_id })).rejects.toMatchObject({ type: EXECUTION_PROFILE_REFUSED, nonRetryable: true });
    expect(app.store.tasks.has(spec.task_id)).toBe(false);
    expect(app.logs.map((line) => line.event)).toContain("agent_task_profile_refused");
  });

  it("refuses a harness that sends a credential anywhere the definition does not accept, and a spec without the definition's profile", async () => {
    const app = appFixture();
    const wider: Harness = { ...app.deps.harness, execution_profile: { ...ACCEPTED_PROFILE, credential_destinations: ["vault.example"] } };
    const activities = createAgentTaskActivities({ ...app.deps, harness: wider });
    await expect(activities.beginTask({ spec: taskSpec(), trigger_id: FIRST.trigger_id })).rejects.toMatchObject({ type: EXECUTION_PROFILE_REFUSED });
    const unprofiled = { ...taskSpec(), execution_profile: undefined } as unknown as AgentTaskSpec;
    await expect(app.activities.beginTask({ spec: unprofiled, trigger_id: FIRST.trigger_id })).rejects.toMatchObject({ type: EXECUTION_PROFILE_REFUSED });
  });

  it("never starts the task's workflow under a wider harness: it fails before any round or row", async () => {
    const app = appFixture({ rounds: [{ output: { finish: "Done." } }], harness: { retention_days: 365 } });
    const spec = taskSpec();
    await expect(run(app, spec)).rejects.toThrow();
    expect(app.model.calls).toHaveLength(0);
    expect(app.store.tasks.has(spec.task_id)).toBe(false);
  }, 60_000);

  it("records the harness's profile on the task's row and on every span", async () => {
    const app = appFixture({ rounds: [call(`${APP}_record_note`), { output: { finish: "Done." } }] });
    const spec = taskSpec();
    await run(app, spec);
    expect(app.store.tasks.get(spec.task_id)?.execution_profile).toEqual(ACCEPTED_PROFILE);
    const spans = app.exporter.getFinishedSpans();
    expect(spans).toHaveLength(4);
    for (const span of spans) {
      expect(span.attributes[TASK_ATTRIBUTES.execution_profile]).toBe(executionProfileAttribute(ACCEPTED_PROFILE));
    }
    expect(TASK_ATTRIBUTES.execution_profile).toBe("actionspace.agent.execution_profile");
    expect(JSON.parse(executionProfileAttribute({ ...ACCEPTED_PROFILE, storage: [APP, APP] }))).toEqual({
      native_tools: [...OFFERED].sort(),
      network: ["scripted"],
      credential_destinations: [],
      storage: [APP],
      retention_days: 30,
    });
  }, 60_000);
});

describe("the agent task's limits", () => {
  it("hands off at its round limit, running nothing proposed on the closing round (MCP-31)", async () => {
    const app = appFixture({ rounds: [call(`${APP}_read_grant`, { grant_id: "g-1" }), call(`${APP}_read_grant`, { grant_id: "g-1" }), call(`${APP}_read_grant`, { grant_id: "g-1" })] });
    const spec = taskSpec({ limits: { max_rounds: 2, wall_clock_seconds: 30 * DAY } });
    expect((await run(app, spec)).end).toMatchObject({ kind: "handed_off", reason: "round_limit" });
    expect(app.model.calls).toHaveLength(2);
    expect(app.effects.reads).toBe(1);
  }, 60_000);

  it("hands off at its wall clock, cutting a longer wait short", async () => {
    const app = appFixture({ rounds: [{ output: { wait_seconds: 10 * DAY } }] });
    const spec = taskSpec({ limits: { max_rounds: 10, wall_clock_seconds: 2 * DAY } });
    const { end, elapsedMs } = await run(app, spec);
    expect(end).toMatchObject({ kind: "handed_off", reason: "wall_clock_limit" });
    expect(elapsedMs).toBeGreaterThanOrEqual(2 * DAY * 1000);
    expect(elapsedMs).toBeLessThan(3 * DAY * 1000);
  }, 60_000);

  it("retries a failing model provider with backoff inside its limits, then hands off", async () => {
    const app = appFixture({ rounds: [{ fail_attempts: 99, charged: true }] });
    const spec = taskSpec();
    const { end, elapsedMs } = await run(app, spec);

    expect(end).toMatchObject({ kind: "handed_off", reason: "model_unavailable" });
    expect(requests(app).map((r) => r.attempt)).toEqual([0, 1, 2, 3]);
    // 30 s, then 60 s, then 120 s between the four attempts.
    expect(elapsedMs).toBeGreaterThanOrEqual(210_000);
    // A provider that charged for a failed call is still settled to what it reported.
    expect(app.authority.ledger.reservations().map((r) => r.state)).toEqual(["settled", "settled", "settled", "settled"]);
    expect(app.authority.inbox.items).toEqual([expect.objectContaining({ kind: "handoff", recipient_sub: REQUESTER_SUB })]);
    expect(app.logs.filter((l) => l.event === "agent_model_call_failed")).toHaveLength(4);
  }, 60_000);

  it("carries on when the provider recovers inside the retries", async () => {
    const app = appFixture({ rounds: [{ fail_attempts: 2, then: { finish: "Recovered." } }] });
    const { end } = await run(app, taskSpec());
    expect(endWithText(app.store, end)).toEqual({ kind: "completed", summary: "Recovered." });
    expect(requests(app).map((r) => r.attempt)).toEqual([0, 1, 2]);
    expect(app.authority.ledger.reservations().map((r) => r.state)).toEqual(["released", "released", "settled"]);
  }, 60_000);

  it.each<[string, (app: AppFixture) => void, string]>([
    ["when the envelope is no longer active", (app) => app.authority.envelope.set(envelope({ active: false })), "envelope_inactive"],
    [
      "as on a revoked envelope, when the envelope is past its exp though the kernel still reads it active",
      (app) => {
        // A stale kernel answer: past its exp, still read active.
        const stale = envelope({ exp: Math.floor(Date.now() / 1000) - 1 });
        app.authority.envelope.introspect = async () => stale;
      },
      "envelope_inactive",
    ],
    ["naming the pause", (app) => app.authority.envelope.set(envelope({ paused: true })), "agent_paused"],
  ])("hands off %s, before a model round spends", async (_label, arrange, reason) => {
    const app = appFixture({ rounds: [{ output: { finish: "never" } }] });
    arrange(app);
    expect((await run(app, taskSpec())).end).toMatchObject({ kind: "handed_off", reason });
    expect(app.model.calls).toHaveLength(0);
    expect(app.authority.ledger.reservations()).toHaveLength(0);
  }, 60_000);

  it("hands a task paused mid-wait, as a sponsor's removal pauses it, to the requester's inbox and acts no more", async () => {
    const app = appFixture({ rounds: [call(`${APP}_record_note`), { output: { wait_seconds: 14 * DAY } }, call(`${APP}_record_note`)] });
    const spec = taskSpec();
    const { end } = await run(app, spec, async () => {
      await env.sleep("2 days");
      app.authority.envelope.update(ENVELOPE_ID, { paused: true });
    });

    expect(end).toMatchObject({ kind: "handed_off", reason: "agent_paused" });
    expect(app.effects.notes).toHaveLength(1);
    expect(app.model.calls).toHaveLength(2);
    expect(app.authority.inbox.items).toEqual([
      expect.objectContaining({
        kind: "handoff",
        ref_id: spec.task_id,
        recipient_sub: REQUESTER_SUB,
        handoff: expect.objectContaining({ why_stopped: "The agent was paused." }),
      }),
    ]);
    expect(app.store.tasks.get(spec.task_id)).toMatchObject({ status: "handed_off" });
  }, 60_000);
});

describe("a person's control of the agent task", () => {
  it("ends the task on a stop signal, mid-wait", async () => {
    const app = appFixture({ rounds: [{ output: { wait_seconds: 14 * DAY } }, call(`${APP}_record_note`)] });
    const spec = taskSpec();
    const { end, elapsedMs } = await run(app, spec, async (h) => {
      await env.sleep("1 day");
      await h.signal(AGENT_RUNTIME_NAMES.signal_stop, { by_sub: REQUESTER_SUB });
    });
    expect(end).toEqual({ kind: "stopped", by_sub: REQUESTER_SUB });
    expect(elapsedMs).toBeLessThan(14 * DAY * 1000);
    expect(app.effects.notes).toEqual([]);
    expect(app.store.tasks.get(spec.task_id)?.status).toBe("stopped");
    expect(app.authority.envelope.revocations).toEqual([]);
  }, 60_000);

  it("on a take-over, revokes the envelope and records a handoff", async () => {
    const app = appFixture({ rounds: [{ output: { wait_seconds: 14 * DAY } }, call(`${APP}_record_note`)] });
    const spec = taskSpec();
    const { end } = await run(app, spec, async (h) => {
      await env.sleep("2 days");
      await h.signal(AGENT_RUNTIME_NAMES.signal_take_over, { by_sub: "usr_colleague" });
    });
    expect(end).toMatchObject({ kind: "taken_over", by_sub: "usr_colleague" });
    expect(app.authority.envelope.revocations).toEqual([expect.objectContaining({ envelope_id: ENVELOPE_ID, reason: "take_over" })]);
    expect((await app.authority.envelope.introspect({ envelope_id: ENVELOPE_ID, correlation_id: "cor_check" })).active).toBe(false);
    expect(app.store.tasks.get(spec.task_id)).toMatchObject({
      status: "handed_off",
      handoff: { ask: spec.plan, why_stopped: "A person took the agent task over." },
    });
    expect(app.effects.notes).toEqual([]);
  }, 60_000);
});

describe("the agent task's spans", () => {
  it("writes invoke_agent, chat and execute_tool spans with the GenAI names and the task's identity", async () => {
    const app = appFixture({ rounds: [call(`${APP}_record_note`), { output: { finish: "Done." } }] });
    const spec = taskSpec();
    await run(app, spec);

    const spans = app.exporter.getFinishedSpans();
    const byOp = (op: string): ReadableSpan[] => spans.filter((s) => s.attributes[GEN_AI.operation] === op);
    expect(spans.map((s) => s.name).sort()).toEqual(["chat scripted-1", "chat scripted-1", `execute_tool ${APP}_record_note`, "invoke_agent grant_watcher"]);
    for (const span of spans) {
      expect(span.attributes).toMatchObject({
        [GEN_AI.agent_id]: AGENT_SUB,
        [GEN_AI.agent_name]: "grant_watcher",
        [GEN_AI.agent_version]: "1.0.0",
        [TASK_ATTRIBUTES.principal]: AGENT_SUB,
        [TASK_ATTRIBUTES.authority_mode]: "on_request",
        [TASK_ATTRIBUTES.requester]: REQUESTER_SUB,
        [TASK_ATTRIBUTES.correlation_id]: spec.correlation_id,
      });
      // One trace per agent task, across every activity and process.
      expect(span.spanContext().traceId).toBe(spans[0]?.spanContext().traceId);
    }
    expect(byOp("chat")[0]?.attributes).toMatchObject({
      [GEN_AI.provider]: "scripted",
      [GEN_AI.request_model]: "scripted-1",
      [GEN_AI.input_tokens]: 120,
      [GEN_AI.output_tokens]: 30,
    });
    expect(byOp("execute_tool")[0]?.attributes).toMatchObject({ [GEN_AI.tool_name]: `${APP}_record_note`, [TASK_ATTRIBUTES.outcome]: "done" });
    expect(byOp("invoke_agent")[0]?.attributes).toMatchObject({ [GEN_AI.provider]: "scripted", [TASK_ATTRIBUTES.outcome]: "completed" });
  }, 60_000);
});
