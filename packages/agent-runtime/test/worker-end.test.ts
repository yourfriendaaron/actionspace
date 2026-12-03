/**
 * A worker task ends with its orchestrator (`IDN-14e`, `CAP-32`), on
 * Temporal's time-skipping test server over the real pipeline and
 * agent-task workflow: closing the orchestrator terminates its workers, which
 * then run no end of their own, so the orchestrator's end stops each worker
 * whose end had not come back and releases the targets it held. Another
 * task can then take the target at once, not only once the lease expires.
 */
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker, createMemoryAgentLedger } from "@yourfriendaaron/capability";
import type { Capability } from "@yourfriendaaron/capability";
import { buildAuthzContext, createMemoryAgentLeaseStore, memoryRuntimePorts } from "../../capability/src/testing.js";
import { AGENT_RUNTIME_LOG_EVENTS, AGENT_RUNTIME_NAMES, createAgentTaskActivities, createNativeHarness, defineStartWorkerTask } from "../src/index.js";
import type { ActTokenVerifier, NativeModel, NativeModelRequest, NativeModelReply, TaskEnd } from "../src/index.js";
import { createMemoryAgentAuthority, createMemoryAgentTaskStore } from "../src/testing.js";
import { ACCEPTED_PROFILE, PRICING, envelope, taskSpec } from "./support/fixture.js";
import { WORKFLOWS, bundle, freshQueue, startWorker, timeSkippingEnvironment } from "./support/temporal.js";

const APP = "grants";
const AGENT_SUB = "agt_grant_watcher";
const TOOLS = [`${APP}.start_worker_task`, `${APP}.update_grant`];
const PROFILE = { ...ACCEPTED_PROFILE, native_tools: TOOLS };
const SCOPES = [`${APP}:agent_tasks.delegate`, `${APP}:grants.update`];
/** The ledger's clock, pinned, so a task bucket's `utc_day` is the day the ledger books on, at any hour. */
const LEDGER_NOW = new Date("2026-03-02T12:00:00.000Z");
const TARGET = { resource_type: `${APP}.grant`, resource_id: "g-1" } as const;

let env: TestWorkflowEnvironment;
let current: WorkflowBundle;

beforeAll(async () => {
  env = await timeSkippingEnvironment();
  current = await bundle(WORKFLOWS);
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

const tool = (name: string, input: unknown) => ({ name: `${APP}_${name}`, input });

/** A write on a target record: an agent task's act takes its lease (`CAP-32`). */
const updateGrant = {
  name: "update_grant",
  title: "Update a grant",
  summary: "Updates a grant's note field.",
  required_scope: `${APP}:grants.update`,
  side_effects: ["write"],
  audit_action: `${APP}.update_grant`,
  data_class: "internal",
  surfaces: ["job", "mcp"],
  resource_type: TARGET.resource_type,
  resource_id_path: "grant_id",
  idempotency: "key",
  failure_states: [],
  concurrency: { none: true, reason: "the fixture keeps no versions" },
  reversal: { none: true, reason: "the fixture has no undo" },
  input: z.strictObject({ grant_id: z.string().max(40), text: z.string().max(200) }),
  output: z.object({ ok: z.boolean() }),
  handler: async () => ({ ok: true }),
} as Capability<z.ZodType, z.ZodType>;

function verifier(): ActTokenVerifier {
  return {
    async verify(token) {
      return buildAuthzContext({
        principal: { sub: AGENT_SUB, type: "agent" },
        acting_for: { sub: "usr_finance_officer", type: "user" },
        roles: [],
        scopes: SCOPES,
        claims: "fresh",
        envelope_id: token.split(":")[2] ?? "",
        token: { jti: token, iss: "https://kernel.acme.test", aud: APP, exp: 4102444800 },
      });
    },
  };
}

describe("a worker task ends with its orchestrator (IDN-14e, CAP-32)", () => {
  it("stops the orchestrator while its worker holds a target: the worker's row is stopped and another task takes the target", async () => {
    // The worker writes the grant, then its next round waits on the gate, holding the lease.
    let entered!: () => void;
    const inRound = new Promise<void>((resolve) => (entered = resolve));
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const model: NativeModel = async (request: NativeModelRequest): Promise<NativeModelReply> => {
      const orchestrator = request.history.some((entry) => entry.kind === "trigger");
      const reply = (output: NativeModelReply["output"]): NativeModelReply => ({ output, spend: { currency: "USD", amount: "0.0001" }, usage: { input_tokens: 10, output_tokens: 10 } });
      if (orchestrator) return reply(request.round === 1 ? { tool_calls: [tool("start_worker_task", { plan: "Update grant G-1.", capabilities: [`${APP}.update_grant`] })] } : { finish: "Done." });
      if (request.round === 1) return reply({ tool_calls: [tool("update_grant", { grant_id: TARGET.resource_id, text: "first" })] });
      entered();
      await gate;
      return reply({ finish: "Too late." });
    };

    const authority = createMemoryAgentAuthority({
      envelopes: [envelope({ capabilities: TOOLS, read_set: { resource_types: [TARGET.resource_type, `${APP}.agent_task`], data_classes: ["internal"] } })],
    });
    const ledger = createMemoryAgentLedger({ now: () => LEDGER_NOW });
    ledger.setBudget(AGENT_SUB, "USD", 1_000_000_000);
    const leases = createMemoryAgentLeaseStore();
    const registry = new Registry();
    registry.registerAgentDefinitions([{ name: "test-agent", read_set: { resource_types: [] } }]);
    registry.define(updateGrant);
    const kernelEnvelope = {
      introspect: authority.envelope.introspect,
      openWorker: async (asked: Parameters<typeof authority.envelope.openWorker>[0]) => {
        if (ledger.buckets("task", asked.orchestrator_task_id).length === 0) {
          ledger.openTaskBucket(asked.orchestrator_task_id, { window_kind: "utc_day", window_start: LEDGER_NOW.toISOString().slice(0, 10), currency: "USD", limit_micro: 100_000_000, limit_count: null });
        }
        return authority.envelope.openWorker(asked);
      },
    };
    registry.define(defineStartWorkerTask({ z, app: APP, envelope: kernelEnvelope, registry }) as unknown as Capability<z.ZodType, z.ZodType>);
    const { ports, memory } = memoryRuntimePorts({ app: APP, events: AGENT_RUNTIME_LOG_EVENTS });
    const agentAuthority = { ...authority, ledger, leases };
    ports.agent_authority = agentAuthority;
    const store = createMemoryAgentTaskStore();
    const harness = createNativeHarness({ model, model_name: "scripted-1", provider: "scripted", instructions: "Split the work.", pricing: PRICING, ledger, logger: ports.logger, offered_capabilities: TOOLS, database: APP, retention_days: 30 });
    const activities = createAgentTaskActivities({ registry, invoke: createInvoker(ports, { registry }), verifier: verifier(), authority: agentAuthority, store, harness, logger: ports.logger });

    const spec = taskSpec({ app: APP, execution_profile: PROFILE, limits: { max_rounds: 10, wall_clock_seconds: 3600 } });
    const taskQueue = freshQueue();
    const worker = await startWorker({ env, taskQueue, workflowBundle: current, activities });
    try {
      const handle = await env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
        workflowId: spec.task_id,
        taskQueue,
        args: [spec],
        signal: AGENT_RUNTIME_NAMES.signal_trigger,
        signalArgs: [{ trigger_id: `trg_${spec.task_id}`, kind: "mention", dedupe_key: `mention:["m1"]`, source: { kind: "mention", message_id: "m1" } }],
      });
      await inRound;
      const workerTask = [...store.tasks.keys()].find((id) => id !== spec.task_id)!;
      // The worker holds the grant while its round runs.
      expect(await leases.acquire({ ...TARGET, task_id: "tsk_other", expires_at: new Date(Date.now() + 60_000), now: new Date() })).toMatchObject({ ok: false, holder_task_id: workerTask });

      await handle.signal(AGENT_RUNTIME_NAMES.signal_stop, { by_sub: "usr_finance_officer" });
      const end: TaskEnd = await handle.result();
      expect(end).toEqual({ kind: "stopped", by_sub: "usr_finance_officer" });

      // The orchestrator's end released the worker's target and stopped its row.
      expect(await leases.acquire({ ...TARGET, task_id: "tsk_other", expires_at: new Date(Date.now() + 60_000), now: new Date() })).toMatchObject({ ok: true });
      expect(store.tasks.get(workerTask)?.status).toBe("stopped");
      expect(memory.logs.filter((line) => line.event === "agent_worker_task_ended").map((line) => line.fields.worker_task_id)).toEqual([workerTask]);
      expect(memory.logs.find((line) => line.event === "agent_worker_task_started")?.fields).toMatchObject({ task_id: spec.task_id, worker_task_id: workerTask });
    } finally {
      open();
      await worker.stop();
    }
  }, 120_000);
});
