/**
 * A sandbox secret's value never leaves the sandbox towards the model
 * (`SEC-31a`, `SEC-04`), on Temporal's time-skipping test server over the
 * real pipeline and agent-task workflow: an agent's act runs code in the
 * memory sandbox that sends the secret to its declared host, whose reply
 * echoes it back. The host receives the value; no GenAI span attribute, no
 * model request and no task record carries it.
 */
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowBundle } from "@temporalio/worker";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { Registry, createInvoker, createMemoryAgentLedger } from "@yourfriendaaron/capability";
import type { Capability } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "../../capability/src/testing.js";
import { AGENT_RUNTIME_LOG_EVENTS, AGENT_RUNTIME_NAMES, createAgentTaskActivities, createNativeHarness } from "../src/index.js";
import type { ActTokenVerifier, NativeModelRequest, TaskEnd } from "../src/index.js";
import { createMemoryAgentAuthority, createMemoryAgentSandbox, createMemoryAgentTaskStore, endWithText, memorySandboxSecretPlaceholder, scriptedModel } from "../src/testing.js";
import type { MemorySandboxRequest } from "../src/testing.js";
import { ACCEPTED_PROFILE, AGENT_SUB, APP, PRICING, REQUESTER_SUB, envelope, taskSpec } from "./support/fixture.js";
import { WORKFLOWS, bundle, freshQueue, startWorker, timeSkippingEnvironment } from "./support/temporal.js";

const HOST = "api.example.test";
const SECRET_NAME = "API_TOKEN";
/** A fixture value, never a real credential. */
const SECRET_VALUE = "fixture-sandbox-secret-7f3a9c";
const TOOLS = [`${APP}.run_check`];
const PROFILE = { ...ACCEPTED_PROFILE, native_tools: TOOLS };

let env: TestWorkflowEnvironment;
let current: WorkflowBundle;

beforeAll(async () => {
  env = await timeSkippingEnvironment();
  current = await bundle(WORKFLOWS);
}, 120_000);

afterAll(async () => {
  await env?.teardown();
});

/** Runs the agent's code in the sandbox, towards the one host it declares with its secret. */
const runCheck = {
  name: "run_check",
  title: "Run a check",
  summary: "Runs the agent's check in the agent sandbox; its output comes back as data to read.",
  required_scope: `${APP}:checks.run`,
  side_effects: ["write"],
  audit_action: `${APP}.run_check`,
  data_class: "internal",
  surfaces: ["job"],
  resource_type: `${APP}.check`,
  resource_id: () => "check",
  idempotency: "key",
  sandbox_run: { ceiling: { cpu_seconds: 10, memory_mib: 256 }, wall_clock_s: 60, egress: [{ host: HOST, secret: SECRET_NAME }] },
  failure_states: [],
  concurrency: { none: true, reason: "a check writes nothing it could race" },
  reversal: { none: true, reason: "a check's compute is spent" },
  input: z.strictObject({ code: z.string().max(4000) }),
  output: z.object({ stdout: z.string(), exit: z.number().int() }),
  handler: async (input: { code: string }, ctx: { sandbox: (request: { code: string }) => Promise<{ stdout: string; exit: number }> }) => {
    const result = await ctx.sandbox({ code: input.code });
    return { stdout: result.stdout, exit: result.exit };
  },
} as unknown as Capability<z.ZodType, z.ZodType>;

function verifier(): ActTokenVerifier {
  return {
    async verify(token) {
      return buildAuthzContext({
        principal: { sub: AGENT_SUB, type: "agent" },
        acting_for: { sub: REQUESTER_SUB, type: "user" },
        roles: [],
        scopes: [`${APP}:checks.run`],
        claims: "fresh",
        envelope_id: token.split(":")[2] ?? "",
        token: { jti: token, iss: "https://kernel.acme.test", aud: APP, exp: 4102444800 },
      });
    },
  };
}

describe("a sandbox secret after a sandbox run (SEC-31a)", () => {
  it("reaches the declared host, and no GenAI span attribute, model request or task record", async () => {
    const code = JSON.stringify([{ fetch: HOST, authorization: `Bearer ${memorySandboxSecretPlaceholder(SECRET_NAME)}`, body: memorySandboxSecretPlaceholder(SECRET_NAME) }, { print: "checked" }]);
    const model = scriptedModel({
      rounds: [{ output: { tool_calls: [{ name: `${APP}_run_check`, input: { code } }] } }, { output: { finish: "Checked." } }],
      usage: { input_tokens: 120, output_tokens: 30 },
    });
    const requests: NativeModelRequest[] = [];
    const received: MemorySandboxRequest[] = [];

    const authority = createMemoryAgentAuthority({ envelopes: [envelope({ capabilities: TOOLS, read_set: { resource_types: [`${APP}.check`], data_classes: ["internal"] } })] });
    const ledger = createMemoryAgentLedger({ now: () => new Date() });
    ledger.setBudget(AGENT_SUB, "USD", 1_000_000_000);
    // An on-request run books one count against the organisation's sandbox budget (`CAP-18b`).
    for (const subject of ["acme", "default"]) ledger.setAgentBudget({ kind: "organisation", subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 10 });
    const registry = new Registry();
    registry.registerAgentDefinitions([{ name: "test-agent", read_set: { resource_types: [] } }]);
    registry.define(runCheck);
    const { ports, memory } = memoryRuntimePorts({ app: APP, events: AGENT_RUNTIME_LOG_EVENTS });
    ports.agent_authority = { ...authority, ledger };
    ports.agent_sandbox = createMemoryAgentSandbox({
      secrets: { read: (name) => (name === SECRET_NAME ? SECRET_VALUE : undefined) },
      logger: ports.logger,
      // The host echoes what it received, the secret with it.
      network: (request) => {
        received.push(request);
        return `${request.authorization ?? ""} ${request.body ?? ""}`;
      },
    });
    const exporter = new InMemorySpanExporter();
    const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }).getTracer("sandbox-secret-test");
    const store = createMemoryAgentTaskStore();
    const harness = createNativeHarness({
      model: (request) => {
        requests.push(request);
        return model(request);
      },
      model_name: "scripted-1",
      provider: "scripted",
      instructions: "Run the check.",
      pricing: PRICING,
      ledger,
      logger: ports.logger,
      tracer,
      offered_capabilities: TOOLS,
      database: APP,
      retention_days: 30,
    });
    const activities = createAgentTaskActivities({ registry, invoke: createInvoker(ports, { registry }), verifier: verifier(), authority, store, harness, logger: ports.logger, tracer });

    const spec = taskSpec({ execution_profile: PROFILE });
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
      const end: TaskEnd = await handle.result();
      expect(endWithText(store, end)).toEqual({ kind: "completed", summary: "Checked." });
    } finally {
      await worker.stop();
    }

    // The run sent the secret to its host, and the reply carried it back into the sandbox.
    expect(received).toEqual([{ host: HOST, authorization: `Bearer ${SECRET_VALUE}`, body: SECRET_VALUE }]);
    // The model read the run's output, with the placeholder where the value was.
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]?.history)).toContain(memorySandboxSecretPlaceholder(SECRET_NAME));
    expect(JSON.stringify(requests)).not.toContain(SECRET_VALUE);

    const spans = exporter.getFinishedSpans();
    expect(spans.map((span) => span.name)).toContain(`execute_tool ${APP}_run_check`);
    for (const span of spans) {
      expect(JSON.stringify(span.attributes)).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(span.events.map((event) => event.attributes ?? {}))).not.toContain(SECRET_VALUE);
    }
    expect(JSON.stringify([...store.tasks.values()])).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(memory.logs)).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(memory.rows)).not.toContain(SECRET_VALUE);
  }, 120_000);
});
