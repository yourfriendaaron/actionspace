/**
 * The app the agent-task tests run against: a small `grants` app on the real
 * capability pipeline with in-memory ports, a cloud agent with an envelope
 * over two of its three capabilities, the kernel ports in memory, and the
 * scripted model behind the native harness. Every act's handler run is
 * counted, so a test can prove an act happened once.
 */
import { z } from "zod";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { Registry, createInvoker, listInput, listOutput, pageResult, pageWindow } from "@yourfriendaaron/capability";
import type { Capability, EnvelopeIntrospection, ExecutionProfile, Logger, PageSize } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "../../../capability/src/testing.js";
import { AGENT_RUNTIME_LOG_EVENTS, createAgentTaskActivities, createNativeHarness } from "../../src/index.js";
import type { ActTokenVerifier, AgentTaskActivityDeps, AgentTaskSpec, NativeModel } from "../../src/index.js";
import { createMemoryAgentAuthority, createMemoryAgentTaskStore, scriptedModel } from "../../src/testing.js";
import type { ScriptedLine } from "../../src/testing.js";

export const APP = "grants";
export const AGENT_SUB = "agt_grant_watcher";
export const REQUESTER_SUB = "usr_finance_officer";
export const ENVELOPE_ID = "env_grant_watch_01";

/** The definition's offered capabilities: the native harness's tools. */
export const OFFERED = [`${APP}.record_note`, `${APP}.read_grant`, `${APP}.close_grant`];

/** The widest profile the definition accepts (`SEC-31b`): exactly the native harness's here. */
export const ACCEPTED_PROFILE: ExecutionProfile = {
  native_tools: OFFERED,
  network: ["scripted"],
  credential_destinations: [],
  storage: [APP],
  retention_days: 30,
};

let tasks = 0;

/** A fresh task id and correlation id per call, so tests on one server never share a workflow. */
export function taskSpec(overrides: Partial<AgentTaskSpec> = {}): AgentTaskSpec {
  tasks += 1;
  return {
    task_id: `tsk_${String(Date.now())}_${String(tasks)}`,
    app: APP,
    agent: { sub: AGENT_SUB, name: "grant_watcher", version: "1.0.0", definition_hash: "a".repeat(64) },
    mode: "on_request",
    envelope_id: ENVELOPE_ID,
    request_id: "areq_grant_watch_01",
    requester_sub: REQUESTER_SUB,
    correlation_id: `cor_task_${String(tasks)}`,
    plan: "Watch grant G-1 until it closes and note each change.",
    limits: { max_rounds: 10, wall_clock_seconds: 30 * 24 * 3600 },
    model_backoff: { initial_seconds: 30, max_seconds: 600, max_attempts: 4 },
    execution_profile: ACCEPTED_PROFILE,
    ...overrides,
  };
}

export function envelope(overrides: Partial<EnvelopeIntrospection> = {}): EnvelopeIntrospection {
  return {
    active: true,
    envelope_id: ENVELOPE_ID,
    agent_sub: AGENT_SUB,
    mode: "on_request",
    request_id: "areq_grant_watch_01",
    requester_sub: REQUESTER_SUB,
    tenant: "acme",
    capabilities: [`${APP}.record_note`, `${APP}.read_grant`],
    read_set: { resource_types: [`${APP}.grant`, `${APP}.note`], data_classes: ["internal"] },
    exp: 4102444800,
    paused: false,
    requester_roles: ["grants.finance"],
    required_roles: ["grants.finance"],
    ...overrides,
  };
}

/** One handler run per act that took effect. */
export interface Effects {
  notes: { key: string | undefined; text: string }[];
  reads: number;
}

function capabilities(effects: Effects, grantList?: number): Capability<z.ZodType, z.ZodType>[] {
  const common = {
    data_class: "internal",
    surfaces: ["job", "mcp"],
    failure_states: [],
    concurrency: { none: true, reason: "an appended note has no prior version" },
    reversal: { none: true, reason: "the fixture has no undo" },
  } as const;
  const note: Capability<z.ZodType, z.ZodType> = {
    ...common,
    name: "record_note",
    title: "Record a note on a grant",
    summary: "Records a note on a grant.",
    required_scope: `${APP}:notes.create`,
    side_effects: ["write"],
    audit_action: `${APP}.record_note`,
    resource_type: `${APP}.note`,
    idempotency: "key",
    input: z.strictObject({ grant_id: z.string().max(40), text: z.string().max(200) }),
    output: z.object({ note_id: z.string().max(40) }),
    handler: async (input: unknown, ctx) => {
      effects.notes.push({ key: ctx.idempotency_key, text: (input as { text: string }).text });
      return { note_id: `note_${String(effects.notes.length)}` };
    },
  } as Capability<z.ZodType, z.ZodType>;
  const read: Capability<z.ZodType, z.ZodType> = {
    ...common,
    name: "read_grant",
    title: "Read a grant",
    summary: "Reads a grant's state.",
    required_scope: `${APP}:read`,
    side_effects: ["read"],
    audit_action: `${APP}.read_grant`,
    resource_type: `${APP}.grant`,
    input: z.strictObject({ grant_id: z.string().max(40) }),
    output: z.object({ state: z.string().max(40) }),
    handler: async () => {
      effects.reads += 1;
      return { state: "open" };
    },
  } as Capability<z.ZodType, z.ZodType>;
  const close: Capability<z.ZodType, z.ZodType> = {
    ...note,
    name: "close_grant",
    title: "Close a grant",
    summary: "Closes a grant.",
    required_scope: `${APP}:grants.close`,
    audit_action: `${APP}.close_grant`,
    resource_type: `${APP}.grant`,
  } as Capability<z.ZodType, z.ZodType>;
  if (grantList === undefined) return [note, read, close];
  const list: Capability<z.ZodType, z.ZodType> = {
    ...read,
    summary: "Lists the grants under a grant programme.",
    input: listInput({ filters: { grant_id: z.string().max(40) } }),
    output: listOutput(z.object({ id: z.string().max(40) })),
    handler: async (input: unknown) => {
      effects.reads += 1;
      const window = input as { grant_id: string; page: number; page_size: PageSize };
      const { limit, offset } = pageWindow(window);
      // `g-empty` names a programme with no grants: its first page is the whole set.
      const total = window.grant_id === "g-empty" ? 0 : grantList;
      const ids = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => ({ id: `${window.grant_id}-${String(offset + i + 1)}` }));
      return pageResult(window, ids, total);
    },
  } as Capability<z.ZodType, z.ZodType>;
  return [note, list, close];
}

/** The app's verifier, in memory: the exchanged token's context, as the kernel verifier would build it. */
function verifier(): ActTokenVerifier {
  return {
    async verify(token) {
      return buildAuthzContext({
        principal: { sub: AGENT_SUB, type: "agent" },
        acting_for: { sub: REQUESTER_SUB, type: "user" },
        roles: [],
        scopes: [`${APP}:notes.create`, `${APP}:read`, `${APP}:grants.close`],
        claims: "fresh",
        envelope_id: ENVELOPE_ID,
        token: { jti: token, iss: "https://kernel.acme.test", aud: APP, exp: 4102444800 },
      });
    },
  };
}

export const PRICING = {
  currency: "USD",
  round_timeout_seconds: 60,
  max_output_tokens: 1000,
  input_price_micro_per_token: 1,
  output_price_micro_per_token: 5,
  chars_per_token: 4,
} as const;

export interface AppFixture {
  readonly registry: Registry;
  readonly effects: Effects;
  readonly authority: ReturnType<typeof createMemoryAgentAuthority>;
  readonly store: ReturnType<typeof createMemoryAgentTaskStore>;
  readonly logs: { event: string; fields: Record<string, string | number | boolean> }[];
  readonly logger: Logger;
  readonly exporter: InMemorySpanExporter;
  readonly model: NativeModel & { calls: unknown[] };
  readonly deps: AgentTaskActivityDeps;
  readonly activities: ReturnType<typeof createAgentTaskActivities>;
}

export function appFixture(
  options: {
    rounds?: readonly ScriptedLine[];
    model?: NativeModel & { calls: unknown[] };
    budget_micro?: number;
    /** The native harness's profile inputs, where a test widens one. */
    harness?: { provider?: string; database?: string; retention_days?: number; offered_capabilities?: readonly string[] };
    /** `MCP-32`: read_grant answers a paged list of this many grants, ten a page, instead of one grant's state. */
    grant_list?: number;
  } = {},
): AppFixture {
  const effects: Effects = { notes: [], reads: 0 };
  const registry = new Registry();
  // The grant watcher reads grants, so an erasure of one also removes its transcript rows (`DATA-20a`).
  registry.registerAgentDefinitions([{ name: "test-agent", read_set: { resource_types: [`${APP}.grant`] } }]);
  for (const cap of capabilities(effects, options.grant_list)) registry.define(cap);
  const authority = createMemoryAgentAuthority({
    envelopes: [envelope()],
    budgets: [{ agent_sub: AGENT_SUB, currency: "USD", per_day_micro: options.budget_micro ?? 1_000_000_000 }],
  });
  const { ports, memory } = memoryRuntimePorts({ app: APP, events: AGENT_RUNTIME_LOG_EVENTS });
  ports.agent_authority = { ...authority };
  const invoke = createInvoker(ports, { registry });
  const store = createMemoryAgentTaskStore();
  const exporter = new InMemorySpanExporter();
  const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }).getTracer("agent-runtime-test");
  const model = options.model ?? scriptedModel({ rounds: options.rounds ?? [], usage: { input_tokens: 120, output_tokens: 30 } });
  const harness = createNativeHarness({
    model,
    model_name: "scripted-1",
    provider: options.harness?.provider ?? "scripted",
    instructions: "Watch the grant and record a note on each change.",
    pricing: PRICING,
    ledger: authority.ledger,
    logger: ports.logger,
    tracer,
    offered_capabilities: options.harness?.offered_capabilities ?? OFFERED,
    database: options.harness?.database ?? APP,
    retention_days: options.harness?.retention_days ?? 30,
  });
  const deps: AgentTaskActivityDeps = {
    registry,
    invoke,
    verifier: verifier(),
    authority,
    store,
    harness,
    logger: ports.logger,
    tracer,
  };
  return {
    registry,
    effects,
    authority,
    store,
    logs: memory.logs,
    logger: ports.logger,
    exporter,
    model,
    deps,
    activities: createAgentTaskActivities(deps),
  };
}
