/**
 * as-fsy.11: the one dispatch path. A fault-injection suite for on-request
 * mode: step 7b re-introspects the envelope before each `EffectsPort.send`,
 * and a demotion, pause, revocation or take-over after admission, or a kernel
 * that cannot be reached, holds the next effect: it is recorded `held`, kept
 * in the app's `HeldEffectStore`, and never sent. The held-effect drain then
 * sends it once the check passes. Admission is the real one
 * (`agent-admission.ts`), introspecting the
 * same in-memory envelope port, so the pipeline runs end to end.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  Indeterminate,
  Registry,
  checkDispatch,
  createHeldEffectDrain,
  createInvoker,
  createMemoryAgentLedger,
  createMemoryHeldEffectStore,
  dispatchEffect,
  holdEffect,
  liveDispatchVerdict,
} from "../src/index.js";
import type {
  AgentAuthorityPorts,
  CapabilityRuntimePorts,
  EffectContext,
  EffectsPort,
  EnvelopeIntrospection,
  ExternalEffect,
  HeldEffectStore,
  InvocationContext,
  KeepIndeterminate,
} from "../src/index.js";
import { captureLogger, createMemoryEffects } from "../src/testing.js";
import {
  AGENT_SUB,
  ENVELOPE_ID,
  REQUESTER_SUB,
  admitted,
  introspection,
  memoryEnvelope,
  memoryInbox,
} from "./agent-dispatch-helpers.js";
import type { MemoryEnvelope } from "./agent-dispatch-helpers.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

const FIRST: ExternalEffect = { provider: "mailer", target: "msg_01", idempotency_key: "firm_frm_01_welcome" };
const SECOND: ExternalEffect = { provider: "mailer", target: "msg_02", idempotency_key: "firm_frm_01_notice" };

const agentContext = () =>
  testContext({
    principal: { sub: AGENT_SUB, type: "agent" },
    acting_for: { sub: REQUESTER_SUB, type: "user" },
    envelope_id: ENVELOPE_ID,
  });

const unused = (): never => {
  throw new Error("not used by this suite");
};

function authority(envelope: MemoryEnvelope, held_effects?: HeldEffectStore): AgentAuthorityPorts {
  return {
    envelope,
    ledger: { reserve: unused, settle: unused, release: unused },
    inbox: memoryInbox(),
    token: { exchange: unused },
    ...(held_effects === undefined ? {} : { held_effects }),
  };
}

/** A capability that stages two effects; `between` runs after the first is sent. */
function setup(options: { between?: (envelope: MemoryEnvelope) => void; held?: boolean } = {}) {
  const envelope = memoryEnvelope();
  const store = createMemoryHeldEffectStore();
  const effects = createMemoryEffects({
    send: async (effect) => {
      if (effect.target === FIRST.target) options.between?.(envelope);
    },
  });
  const logger = captureLogger();
  const { ports } = testPorts({
    effects,
    logger,
    agent_authority: authority(envelope, options.held === false ? undefined : store),
  });
  const registry = new Registry();
  const cap = registry.define(
    descriptor({
      handler: async (_input: unknown, ctx: InvocationContext) => {
        await ctx.dispatch(FIRST);
        await ctx.dispatch(SECOND);
        return { firm: { id: "frm_01", name: "Northwind" } };
      },
    }),
  );
  // The real admission (`agent-admission.ts`) reads `on_confirm` from the registry.
  const invoke = () => createInvoker(ports, { registry })(cap, { name: "Northwind" }, agentContext(), meta);
  return { envelope, store, effects, logger, ports, invoke };
}

describe("the dispatch check at step 7b", () => {
  it("re-introspects before each send and sends while the envelope holds", async () => {
    const { envelope, effects, invoke } = setup();
    await invoke();
    // Admission, then one live check per effect.
    expect(envelope.introspections).toEqual([ENVELOPE_ID, ENVELOPE_ID, ENVELOPE_ID]);
    expect(effects.sent).toEqual([FIRST, SECOND]);
    expect(effects.outcomes.map((o) => o.outcome)).toEqual(["sent", "sent"]);
  });

  it.each([
    ["requester_demoted", (envelope: MemoryEnvelope): void => envelope.demote()],
    ["agent_paused", (envelope: MemoryEnvelope): void => envelope.pause()],
    ["envelope_inactive", (envelope: MemoryEnvelope): void => void envelope.revoke({ envelope_id: ENVELOPE_ID, reason: "revoked", correlation_id: "c" })],
    ["kernel_unreachable", (envelope: MemoryEnvelope): void => {
      envelope.unreachable = true;
    }],
  ] as const)("holds the next effect once %s after admission", async (reason, change) => {
    const { effects, store, logger, invoke } = setup({ between: change });
    const out = await invoke();

    // The committed work stands; only the second effect is kept back.
    expect(out).toEqual({ firm: { id: "frm_01", name: "Northwind" } });
    expect(effects.sent).toEqual([FIRST]);
    expect(effects.outcomes).toEqual([
      { effect: FIRST, outcome: "sent" },
      { effect: SECOND, outcome: "held" },
    ]);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]?.effect).toMatchObject({
      app: "crm",
      capability: "create_firm",
      effect: SECOND,
      envelope_id: ENVELOPE_ID,
      agent_sub: AGENT_SUB,
      requester_sub: REQUESTER_SUB,
      reason,
      correlation_id: meta.correlation_id,
    });
    expect(logger.lines.filter((line) => line.event === "effect_held")).toEqual([
      expect.objectContaining({ level: "warn", fields: expect.objectContaining({ provider: "mailer", reason }) }),
    ]);
  });

  it("holds the next effect after a human take-over revokes the envelope", async () => {
    // The harness calls `EnvelopePort.revoke` when a person takes the task over.
    const { envelope, effects, store, invoke } = setup({
      between: (port) => void port.revoke({ envelope_id: ENVELOPE_ID, reason: "take_over", correlation_id: "c" }),
    });
    await invoke();
    expect(envelope.revocations).toEqual([{ envelope_id: ENVELOPE_ID, reason: "take_over" }]);
    expect(effects.sent).toEqual([FIRST]);
    expect(store.rows[0]?.effect.reason).toBe("envelope_inactive");
  });

  it("records a held effect and logs it when the app keeps no held-effect store", async () => {
    const { effects, logger, invoke } = setup({ held: false, between: (envelope) => envelope.pause() });
    await invoke();
    expect(effects.sent).toEqual([FIRST]);
    expect(effects.outcomes[1]).toEqual({ effect: SECOND, outcome: "held" });
    expect(logger.lines.some((line) => line.event === "effect_outcome_record_failed" && line.fields.outcome === "held")).toBe(true);
  });

  // `CAP-35`. Catches: a held effect refusing `respond`, or a retry sending what the check held.
  it("answers respond with a held effect's result absent, first call and same-key retry, and sends nothing held", async () => {
    const envelope = memoryEnvelope();
    const PAGER: ExternalEffect = { provider: "pager", target: "pg_01", idempotency_key: "firm_frm_01_page" };
    const effects = createMemoryEffects({
      send: async (effect) => {
        envelope.demote();
        return { receipt: `${effect.provider} ok` };
      },
    });
    const { ports } = testPorts({ effects, logger: captureLogger(), agent_authority: authority(envelope, createMemoryHeldEffectStore()) });
    const registry = new Registry();
    const cap = registry.define(
      descriptor({
        output: z.object({ firm: z.object({ id: z.string(), name: z.string() }), receipts: z.array(z.string()) }),
        effect_results: { mailer: z.object({ receipt: z.string() }), pager: z.object({ receipt: z.string() }) },
        respond: ((output: { firm: unknown }, results: Record<string, { receipt: string } | undefined>) => ({
          ...output,
          receipts: Object.keys(results).sort(),
        })) as never,
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await ctx.dispatch(FIRST);
          await ctx.dispatch(PAGER);
          return { firm: { id: "frm_01", name: "Northwind" }, receipts: [] };
        },
      }),
    );
    const invoke = () =>
      createInvoker(ports, { registry })(cap, { name: "Northwind" }, agentContext(), { ...meta, idempotency_key: "idem_held_01" });

    const expected = { firm: { id: "frm_01", name: "Northwind" }, receipts: ["mailer"] };
    expect(await invoke()).toEqual(expected);
    // Admission refuses a demoted requester before any replay, so the retry runs once it is restored.
    envelope.restore();
    expect(await invoke()).toEqual(expected);
    expect(effects.sent).toEqual([FIRST]);
    expect(effects.outcomes.map((o) => o.outcome)).toEqual(["sent", "held"]);
  });

  // `CAP-35a`. Catches: a respond failure with every effect held answered 504 "the call was made" when no call left.
  it("answers a respond failure with every effect held as step 6's 500, naming no call", async () => {
    const envelope = memoryEnvelope();
    const effects = createMemoryEffects();
    const { ports } = testPorts({ effects, logger: captureLogger(), agent_authority: authority(envelope, createMemoryHeldEffectStore()) });
    const registry = new Registry();
    const cap = registry.define(
      descriptor({
        effect_results: { mailer: z.object({ receipt: z.string() }) },
        respond: (() => {
          throw new Error("respond broke");
        }) as never,
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await ctx.dispatch(FIRST);
          envelope.demote();
          return { firm: { id: "frm_01", name: "Northwind" } };
        },
      }),
    );

    const refused = await createInvoker(ports, { registry })(cap, { name: "Northwind" }, agentContext(), meta).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(refused).toMatchObject({ status: 500, code: "internal_error" });
    expect(String((refused as Error).message)).not.toMatch(/was made/);
    expect(effects.sent).toEqual([]);
    expect(effects.outcomes.map((o) => o.outcome)).toEqual(["held"]);
  });

  it("sends a held effect from the drain once the check passes again", async () => {
    const { envelope, effects, store, ports, invoke } = setup({ between: (port) => port.demote() });
    await invoke();
    expect(effects.sent).toEqual([FIRST]);

    const inbox = memoryInbox();
    const drain = createHeldEffectDrain({
      store,
      effects,
      envelope,
      inbox,
      budget: ports.budget,
      logger: captureLogger(),
      now: () => new Date("2026-05-08T19:00:00.000Z"),
    });
    expect(await drain({ correlation_id: "cor_drain_1" })).toMatchObject({ still_held: 1, sent: 0 });
    expect(effects.sent).toEqual([FIRST]);

    envelope.restore();
    const later = createHeldEffectDrain({
      store,
      effects,
      envelope,
      inbox,
      budget: ports.budget,
      logger: captureLogger(),
      now: () => new Date("2026-05-08T19:10:00.000Z"),
    });
    expect(await later({ correlation_id: "cor_drain_2" })).toMatchObject({ sent: 1 });
    expect(effects.sent).toEqual([FIRST, SECOND]);
    expect(effects.outcomes.at(-1)).toEqual({ effect: SECOND, outcome: "sent" });
    expect(store.rows[0]?.resolved?.outcome).toBe("sent");
  });
});

describe("checkDispatch", () => {
  const cap = new Registry().define(descriptor());
  const run = (ports: CapabilityRuntimePorts, ctx = agentContext(), admission = admitted()) =>
    checkDispatch({ ports, cap, ctx, admission, effect: FIRST, correlation_id: "cor_1" });

  it("passes anything but an agent principal without asking the kernel", async () => {
    const envelope = memoryEnvelope();
    const { ports } = testPorts({ agent_authority: authority(envelope) });
    expect(await run(ports, testContext(), { kind: "not_agent" })).toEqual({ kind: "pass" });
    expect(envelope.introspections).toEqual([]);
  });

  it("checks a token an app derived from an agent's: its own sub, the agent's envelope", async () => {
    const envelope = memoryEnvelope();
    const { ports } = testPorts({ agent_authority: authority(envelope) });
    const derived = testContext({
      principal: { sub: "svc_crm", type: "service" },
      acting_for: { sub: "usr_alice", type: "user" },
      envelope_id: introspection().envelope_id,
    });
    expect(await run(ports, derived, { kind: "not_agent" })).toEqual({ kind: "hold", reason: "envelope_inactive" });
    await run(ports, derived);
    expect(envelope.introspections.length).toBeGreaterThan(0);
  });

  it("holds an agent that reached dispatch without an admitted envelope, or with no envelope port wired", async () => {
    const { ports } = testPorts();
    expect(await run(ports, agentContext(), { kind: "not_agent" })).toEqual({ kind: "hold", reason: "envelope_inactive" });
    expect(await run(ports)).toEqual({ kind: "hold", reason: "kernel_unreachable" });
  });

  it("ends the envelope replaced_wider only for a wider replacement, never for one that itself ended (CAP-31b)", async () => {
    const entry = { capability: "crm.create_firm", bounds: { max: 1 }, targets: [], slots: [], mitigation: [] };
    const ended = memoryEnvelope({
      mode: "mandated",
      entries: [entry],
      mandate: { id: "mdt_01", state: "replaced", not_before: 0, not_after: 4_102_444_800, replacement: { id: "mdt_02", state: "revoked", entries: [entry] } },
    });
    const { ports } = testPorts({ agent_authority: authority(ended) });
    const registry = new Registry();
    registry.define(descriptor());
    const verdict = await checkDispatch({ ports, cap, ctx: agentContext(), admission: admitted(), effect: FIRST, correlation_id: "cor_1", registry });
    expect(verdict).toEqual({ kind: "hold", reason: "envelope_inactive" });
    expect(ended.revocations).toEqual([]);
  });

  it("never throws: an introspection that throws anything holds as kernel_unreachable", async () => {
    const envelope = memoryEnvelope();
    envelope.introspect = async () => {
      throw new TypeError("socket hang up");
    };
    const { ports } = testPorts({ agent_authority: authority(envelope) });
    expect(await run(ports)).toEqual({ kind: "hold", reason: "kernel_unreachable" });
    ports.now = () => {
      throw new Error("clock gone");
    };
    expect(await run(ports)).toEqual({ kind: "hold", reason: "kernel_unreachable" });
  });
});

describe("liveDispatchVerdict", () => {
  const expected = { envelope_id: ENVELOPE_ID, agent_sub: AGENT_SUB, now: new Date("2026-05-08T18:54:00Z") };

  it("reads inactive first, then pause, then a missing required role", () => {
    expect(liveDispatchVerdict(introspection(), expected)).toEqual({ kind: "pass" });
    expect(liveDispatchVerdict(introspection({ active: false, paused: true }), expected).kind).toBe("hold");
    expect(liveDispatchVerdict(introspection({ active: false, paused: true }), expected)).toMatchObject({ reason: "envelope_inactive" });
    expect(liveDispatchVerdict(introspection({ paused: true, requester_roles: [] }), expected)).toMatchObject({ reason: "agent_paused" });
    expect(liveDispatchVerdict(introspection({ required_roles: ["crm.user", "crm.admin"] }), expected)).toMatchObject({
      reason: "requester_demoted",
    });
  });

  it("passes a mitigation envelope whose grantor lost a required role, since its mandate has ended (CAP-31c)", () => {
    const mitigation = { reservation_id: "rsv_01", capabilities: ["crm.create_firm"] };
    const demoted = { mode: "mandated" as const, required_roles: ["crm.user", "crm.admin"], mandate: { id: "mdt_01", state: "expired" as const, not_before: 0, not_after: 4_102_444_800 } };
    expect(liveDispatchVerdict(introspection({ ...demoted, mitigation }), expected)).toEqual({ kind: "pass" });
    expect(liveDispatchVerdict(introspection({ ...demoted, mandate: { id: "mdt_01", state: "active", not_before: 0, not_after: 4_102_444_800 } }), expected)).toMatchObject({
      reason: "requester_demoted",
    });
  });

  it("reads an answer for another envelope or agent, or one past its exp, as inactive", () => {
    for (const changed of [{ envelope_id: "env_other" }, { agent_sub: "agt_other" }, { exp: expected.now.getTime() / 1000 }]) {
      expect(liveDispatchVerdict(introspection(changed), expected)).toEqual({ kind: "hold", reason: "envelope_inactive" });
    }
  });
});

describe("holdEffect", () => {
  const cap = new Registry().define(descriptor());
  const verdict = { kind: "hold", reason: "agent_paused" } as const;
  const keep = (ports: CapabilityRuntimePorts, admission = admitted()) =>
    holdEffect({ ports, cap, admission, effect: FIRST, verdict, correlation_id: "cor_1" });

  it("keeps the effect once, idempotent on its key", async () => {
    const store = createMemoryHeldEffectStore();
    const { ports } = testPorts({ agent_authority: authority(memoryEnvelope(), store) });
    expect(await keep(ports)).toBe(true);
    expect(await keep(ports)).toBe(true);
    expect(store.rows).toHaveLength(1);
  });

  it("records the row under the running app, whichever app's same-named capability the envelope lists first", async () => {
    const store = createMemoryHeldEffectStore();
    const { ports } = testPorts({
      agent_authority: authority(memoryEnvelope({ capabilities: ["desk.create_firm", "crm.create_firm"] }), store),
    });
    expect(await keep(ports)).toBe(true);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]?.effect.app).toBe("crm");
  });

  it("answers false, never throws, with no store, no admitted envelope, or a failing store", async () => {
    const failing: HeldEffectStore = { ...createMemoryHeldEffectStore(), hold: async () => Promise.reject(new Error("db down")) };
    const store = createMemoryHeldEffectStore();
    expect(await keep(testPorts({ agent_authority: authority(memoryEnvelope()) }).ports)).toBe(false);
    expect(await keep(testPorts({ agent_authority: authority(memoryEnvelope(), store) }).ports, { kind: "not_agent" })).toBe(false);
    expect(await keep(testPorts({ agent_authority: authority(memoryEnvelope(), failing) }).ports)).toBe(false);
    expect(store.rows).toHaveLength(0);
  });
});

describe("a store that fails at dispatch reaches the log line by error name and code (OBS-06, OBS-09)", () => {
  // What a database client throws: its message quotes the statement and the row.
  const CANARY = "canary-4d2a-row";
  const down = async (): Promise<never> => {
    const cause = Object.assign(new Error(`null value in row (${CANARY})`), { code: "23502" });
    throw Object.assign(new Error(`Failed query: insert into effects values ('${CANARY}')`, { cause }), { name: "QueryError" });
  };
  const unobserved = async (effect: ExternalEffect): Promise<never> => {
    throw new Indeterminate({ provider: effect.provider, idempotency_key: effect.idempotency_key });
  };
  const failingStore = (): HeldEffectStore => ({ ...createMemoryHeldEffectStore(), hold: down, markIndeterminate: down });
  const now = (): Date => new Date("2026-05-08T18:54:00Z");
  const cap = new Registry().define(descriptor());

  it.each<[string, string, Partial<EffectsPort>, (ports: CapabilityRuntimePorts) => KeepIndeterminate]>([
    ["the outcome's record", "sent", { record: down }, () => ({ kind: "none" })],
    ["step 7b's hold", "indeterminate", { send: unobserved }, (ports) => ({ kind: "hold", ports, cap, admission: admitted() })],
    ["the drain's mark", "indeterminate", { send: unobserved }, () => ({ kind: "mark", store: failingStore(), held_id: "hld_01", now })],
    ["the intent row's keep", "indeterminate", { send: unobserved, keep: down }, () => ({ kind: "intent", now })],
  ])("%s", async (_site, outcome, failing, keep) => {
    const logger = captureLogger();
    const effects: EffectsPort = { ...createMemoryEffects(), ...failing };
    const { ports } = testPorts({ effects, logger, agent_authority: authority(memoryEnvelope(), failingStore()) });
    const context = { correlation_id: "cor_1" } as EffectContext;
    await dispatchEffect({ effect: FIRST, ports: { effects, logger }, context, keep: keep(ports), capability: "crm.create_firm", correlation_id: "cor_1" });
    expect(logger.events("effect_outcome_record_failed").map((line) => line.fields)).toEqual([
      { capability: "crm.create_firm", correlation_id: "cor_1", provider: FIRST.provider, outcome, error_name: "QueryError", error_code: "23502" },
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });

  it.each([
    ["the held row", { hold: down }, {}],
    ["the held outcome's record", {}, { record: down }],
  ] as const)("%s, at step 7b", async (_site, store, effects) => {
    const envelope = memoryEnvelope();
    const logger = captureLogger();
    const port: EffectsPort = { ...createMemoryEffects(), ...effects };
    const { ports } = testPorts({ effects: port, logger, agent_authority: authority(envelope, { ...createMemoryHeldEffectStore(), ...store }) });
    const registry = new Registry();
    const holding = registry.define(
      descriptor({
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await ctx.dispatch(FIRST);
          envelope.pause();
          return { firm: { id: "frm_01", name: "Northwind" } };
        },
      }),
    );
    await createInvoker(ports, { registry })(holding, { name: "Northwind" }, agentContext(), meta);
    logger.expectEvent("effect_outcome_record_failed", { outcome: "held", error_name: "QueryError", error_code: "23502" });
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });
});

describe("the live check for the mandated and own-account modes (as-8wp.5, CAP-30)", () => {
  const now = new Date("2026-05-08T18:54:00Z");
  const expected = { envelope_id: ENVELOPE_ID, agent_sub: AGENT_SUB, now, app: "crm" };
  const entry = { capability: "crm.create_firm", bounds: { max: 1 }, targets: [], slots: [], mitigation: [] };
  const mandated = (overrides: Parameters<typeof introspection>[0] = {}) =>
    introspection({
      mode: "mandated",
      authority_id: "mdt_01",
      accountable_sub: "usr_grantor",
      accountable_roles: ["crm.manager"],
      requester_roles: ["crm.manager"],
      required_roles: ["crm.manager"],
      entries: [entry],
      mandate: { id: "mdt_01", state: "active", not_before: 0, not_after: 4_102_444_800 },
      ...overrides,
    });
  const policies = (comparison: "narrower" | "wider") => (name: string) =>
    name === "create_firm"
      ? { bounds: {}, evaluate: () => ({ within: true as const, reserve: { amounts: [], count: 0, exposure_micro: 0 } }), compare: () => comparison }
      : undefined;

  it("passes a mandated envelope on its active mandate, and holds once the mandate is revoked or the grantor demoted", () => {
    expect(liveDispatchVerdict(mandated(), expected)).toEqual({ kind: "pass" });
    expect(liveDispatchVerdict(mandated({ mandate: { id: "mdt_01", state: "revoked", not_before: 0, not_after: 4_102_444_800 } }), expected)).toEqual({
      kind: "hold",
      reason: "envelope_inactive",
    });
    // The grantor's roles now, against the roles the mandate relied on.
    expect(liveDispatchVerdict(mandated({ accountable_roles: [] }), expected)).toEqual({ kind: "hold", reason: "requester_demoted" });
  });

  it("holds once the mandate is one second past not_after, its state still active before the tick runs, and passes a mitigation envelope's effect (IDN-15, CAP-31c)", () => {
    const lapsed = { id: "mdt_01", state: "active" as const, not_before: 0, not_after: now.getTime() / 1000 - 1 };
    expect(liveDispatchVerdict(mandated({ mandate: lapsed }), expected)).toEqual({ kind: "hold", reason: "envelope_inactive" });
    const mitigation = { reservation_id: "rsv_01", capabilities: ["crm.create_firm"] };
    expect(liveDispatchVerdict(mandated({ mandate: lapsed, mitigation }), expected)).toEqual({ kind: "pass" });
  });

  it("holds under a replacement it cannot compare, or one wider than the envelope, and passes a narrower one", () => {
    const replaced = mandated({
      mandate: { id: "mdt_01", state: "replaced", not_before: 0, not_after: 4_102_444_800, replacement: { id: "mdt_02", state: "active", entries: [entry] } },
    });
    expect(liveDispatchVerdict(replaced, expected)).toEqual({ kind: "hold", reason: "envelope_inactive" });
    expect(liveDispatchVerdict(replaced, { ...expected, policies: policies("wider") })).toEqual({ kind: "hold", reason: "envelope_inactive" });
    expect(liveDispatchVerdict(replaced, { ...expected, policies: policies("narrower") })).toEqual({ kind: "pass" });
    // A drain's check names no app or no policies: a replacement, wider or not, never stands for it, so its held effect stays held.
    const { app: _app, ...appless } = { ...expected, policies: policies("wider") };
    expect(liveDispatchVerdict(replaced, appless)).toEqual({ kind: "hold", reason: "envelope_inactive" });
    expect(liveDispatchVerdict(replaced, { envelope_id: expected.envelope_id, agent_sub: expected.agent_sub, now: expected.now })).toEqual({
      kind: "hold",
      reason: "envelope_inactive",
    });
  });

  it("holds any effect that reaches dispatch under an own-account envelope", () => {
    expect(liveDispatchVerdict(introspection({ mode: "own_account", required_roles: [], requester_roles: [] }), expected)).toEqual({
      kind: "hold",
      reason: "envelope_inactive",
    });
  });

  it.each([
    ["its mandate is revoked", (state: EnvelopeIntrospection) => ({ ...state, mandate: { id: "mdt_01", state: "revoked" as const, not_before: 0, not_after: 4_102_444_800 } })],
    ["its grantor is demoted", (state: EnvelopeIntrospection) => ({ ...state, accountable_roles: [] })],
  ])("holds a mandated act's next effect when %s between admission and dispatch", async (_label, change) => {
    const envelope = memoryEnvelope(mandated({ requester_sub: REQUESTER_SUB, accountable_sub: REQUESTER_SUB }));
    const ledger = createMemoryAgentLedger({ now: () => now });
    ledger.setMandate({
      id: "mdt_01",
      chain_id: "mdt_01",
      grantor_sub: REQUESTER_SUB,
      agent_ids: [AGENT_SUB],
      state: "active",
      not_before: new Date(0),
      chain_not_before: new Date(0),
      not_after: new Date(now.getTime() + 86_400_000),
      caps: [],
    });
    for (const [kind, subject] of [["grantor", REQUESTER_SUB], ["organisation", "default"]] as const) {
      ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 10 });
    }
    const store = createMemoryHeldEffectStore();
    const effects = createMemoryEffects({
      send: async (effect) => {
        if (effect.target === FIRST.target) envelope.state = change(envelope.state);
      },
    });
    const { ports } = testPorts({ effects, agent_authority: { ...authority(envelope, store), ledger } });
    ports.now = () => now;
    const registry = new Registry();
    const cap = registry.define(
      descriptor({
        mandate_policy: {
          bounds: {},
          evaluate: () => ({ within: true, reserve: { amounts: [], count: 1, exposure_micro: 0 } }),
          compare: () => "equal",
        },
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await ctx.dispatch(FIRST);
          await ctx.dispatch(SECOND);
          return { firm: { id: "frm_01", name: "Northwind" } };
        },
      }),
    );
    await createInvoker(ports, { registry })(cap, { name: "Northwind" }, agentContext(), { ...meta, idempotency_key: "bop:tsk_01:2:0" });
    expect(effects.sent).toEqual([FIRST]);
    expect(store.rows.map((row) => row.effect.effect)).toEqual([SECOND]);
    // The act happened: its reservation settles even though an effect waits (`CAP-18b`).
    expect(ledger.reservations()).toMatchObject([{ kind: "act", state: "settled" }]);
  });
});
