/**
 * After a mandate ends or its agent is paused, a mandated act's recorded
 * mitigation runs (`CAP-31c`, `JWT-17`, `ARCH-22`): the fixture's `funding`
 * app, composed in memory with a test-local mandatable capability that holds
 * a slot for the agent and its cleanup act that releases one. Each mandated
 * act's reservation records the mitigation authority its mandate grants; the
 * app's mitigation drain polls `list_mandates` for ended mandates and paused
 * agents with open mitigations, opens `open_mitigation_envelope` (`act.sub`
 * the grantor, that entry and the original target only, through the pause
 * and the mandate's end), reads the target's version and runs the act under
 * it. A version that moved is never overwritten: the sponsor receives the
 * handoff, logged `agent_mitigation_handed_off`.
 *
 * The kernel side is a stand-in over the memory ledger and envelope port,
 * answering as `list_mandates` and `open_mitigation_envelope` do; the
 * kernel's own rules are its suites'.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  Conflict,
  MITIGATION_DRAIN,
  PLATFORM_EVENTS,
  createInvoker,
  createMemoryAgentLedger,
  createMemoryAgentTokenPort,
  createMemoryEnvelopePort,
  createMemoryHeldEffectStore,
  createMemoryInboxPort,
  createMitigationDrain,
  mitigationTimingRelations,
} from "@yourfriendaaron/capability";
import type {
  EnvelopeIntrospection,
  InvocationMeta,
  MandatePolicy,
  MandateState,
  MitigationKernelPort,
  MitigationStep,
} from "@yourfriendaaron/capability";
import { AGENT_ACT_SURFACE, AGENT_RUNTIME_LOG_EVENTS } from "@yourfriendaaron/agent-runtime";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { createFundingGrantRegistry, fundingRelations } from "../src/capabilities/funding-grant/funding-grant.js";
import { FUNDING_NAMES as N, qualified } from "../src/capabilities/funding-grant/names.js";
import { J1_PEOPLE, seedFundingGrant } from "../src/capabilities/funding-grant/seed.js";
import { createFundingGrantStore } from "../src/capabilities/funding-grant/store.js";

const T0 = new Date("2026-11-03T09:00:00.000Z");
const AGENT = "agt_slot_keeper";
const GRANTOR = J1_PEOPLE.finance_officer;
const ENVELOPE = "env_slot_act";
const MANDATE = "mdt_slots";
const HOLD = "hold_slot";
const RELEASE = "release_slot";
const RESOURCE = "funding.slot";

/** A hold moves one count against the mandate. */
const holdPolicy: MandatePolicy<{ slot_id: string }> = {
  bounds: { type: "object", properties: {} },
  evaluate: () => ({ within: true, reserve: { amounts: [], count: 1, exposure_micro: 0 } }),
  compare: () => "equal",
};

const mandateEntry = { capability: qualified(HOLD), bounds: {}, targets: [], slots: [], mitigation: [qualified(RELEASE)] };

function actEnvelope(): EnvelopeIntrospection {
  return {
    active: true,
    envelope_id: ENVELOPE,
    agent_sub: AGENT,
    mode: "mandated",
    request_id: MANDATE,
    requester_sub: GRANTOR,
    authority_id: MANDATE,
    accountable_sub: GRANTOR,
    accountable_roles: [N.role_finance_officer],
    tenant: "fixture",
    capabilities: [qualified(HOLD)],
    read_set: { resource_types: [RESOURCE], data_classes: ["internal"] },
    exp: Math.floor(T0.getTime() / 1000) + 30 * 86_400,
    paused: false,
    requester_roles: [N.role_finance_officer],
    required_roles: [N.role_finance_officer],
    entries: [mandateEntry],
    mandate: { id: MANDATE, state: "active", not_before: 0, not_after: 4_102_444_800 },
  };
}

function compose() {
  let now = T0;
  const clock = () => now;
  const store = createFundingGrantStore();
  seedFundingGrant(store, now);
  let ids = 0;
  const registry = createFundingGrantRegistry({ store, now: clock, newId: (prefix) => `${prefix}_${String(++ids)}` });
  const slots = new Map<string, { holder: string | null; version: number }>([
    ["slot_1", { holder: null, version: 1 }],
    ["slot_2", { holder: null, version: 1 }],
  ]);
  const slotView = z.strictObject({ slot_id: z.string(), holder: z.string().nullable(), version: z.number().int() });
  const internal = { none: true, reason: "test-local slots are reached under the envelope's read set alone", reattest_by: "2027-11-03" } as const;
  registry.define({
    name: HOLD,
    title: "Hold a slot",
    summary: "Holds a test-local slot for the caller.",
    required_scope: N.scope_hold,
    audit_action: `${N.app}.${HOLD}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: RESOURCE,
    resource_id_path: "slot_id",
    surfaces: [AGENT_ACT_SURFACE],
    visibility: internal,
    idempotency: "key",
    mandate_policy: holdPolicy,
    concurrency: { none: true, reason: "a hold is keyed on the slot; a second is the same hold" },
    reversal: { capability: RELEASE },
    failure_states: [],
    input: z.strictObject({ slot_id: z.string().min(1).max(64) }),
    output: slotView,
    handler: async (input, ctx) => {
      const slot = slots.get(input.slot_id)!;
      slot.holder = ctx.principal.sub;
      slot.version += 1;
      return { slot_id: input.slot_id, ...slot };
    },
  });
  registry.define({
    name: RELEASE,
    title: "Release a slot",
    summary: "Releases a test-local slot at the version the caller read, never over a newer one.",
    required_scope: N.scope_hold,
    audit_action: `${N.app}.${RELEASE}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: RESOURCE,
    resource_id_path: "slot_id",
    surfaces: [AGENT_ACT_SURFACE],
    visibility: internal,
    concurrency: { expected_version: "expected_version" },
    reversal: { none: true, reason: "a released test-local slot is held again instead" },
    failure_states: [{ code: "conflict", status: 409, when: "the slot changed since the caller read it" }],
    input: z.strictObject({ slot_id: z.string().min(1).max(64), expected_version: z.number().int() }),
    output: slotView,
    handler: async (input) => {
      const slot = slots.get(input.slot_id)!;
      // `CAP-22`: never over a newer version.
      if (slot.version !== input.expected_version) throw new Conflict("version_mismatch", "The slot changed since it was read.");
      slot.holder = null;
      slot.version += 1;
      return { slot_id: input.slot_id, ...slot };
    },
  });

  const envelope = createMemoryEnvelopePort([actEnvelope()], { now: clock });
  const ledger = createMemoryAgentLedger({ now: clock });
  ledger.setMandate({
    id: MANDATE,
    chain_id: MANDATE,
    grantor_sub: GRANTOR,
    agent_ids: [AGENT],
    state: "active",
    not_before: new Date(0),
    chain_not_before: new Date(0),
    not_after: new Date(T0.getTime() + 30 * 86_400_000),
    caps: [],
  });
  for (const [kind, subject] of [["grantor", GRANTOR], ["organisation", "default"]] as const) {
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 10 });
  }
  const inbox = createMemoryInboxPort();
  const { ports, memory } = memoryRuntimePorts({ app: N.app, now: clock, events: AGENT_RUNTIME_LOG_EVENTS });
  ports.relations = fundingRelations(store);
  ports.visibilitySession = { begin: async () => undefined };
  ports.agent_authority = {
    envelope,
    ledger,
    inbox,
    token: createMemoryAgentTokenPort({ now: clock }),
    held_effects: createMemoryHeldEffectStore(),
  };
  const invoke = createInvoker(ports, { registry });

  let requests = 0;
  const meta = (extra: Partial<InvocationMeta> = {}): InvocationMeta => ({
    correlation_id: `cor_${String(++requests)}`,
    request_id: `req_${String(requests)}`,
    surface: AGENT_ACT_SURFACE,
    ...extra,
  });
  /** One act of the agent for the grantor, as the kernel's token for `envelope_id` carries it (`act.sub` the grantor). */
  const act = (name: string, input: Record<string, unknown>, envelope_id: string, extra: Partial<InvocationMeta> = {}) =>
    invoke(
      registry.get(name)!,
      input,
      buildAuthzContext({
        principal: { sub: AGENT, type: "agent" },
        acting_for: { sub: GRANTOR, type: "user" },
        roles: [],
        scopes: [N.scope_hold],
        claims: "fresh",
        envelope_id,
        token: { jti: `jti_${String(requests)}`, iss: "https://kernel.fixture.test", aud: "https://funding.fixture.test", exp: Math.floor(now.getTime() / 1000) + 3600 },
      }),
      meta(extra),
    );

  // The kernel side, as `list_mandates` and `open_mitigation_envelope` answer it.
  let mandateState: MandateState = "active";
  let paused = false;
  const mitigationEnvelopes = new Map<string, string>();
  const closed = (reservation_id: string): boolean => {
    const id = mitigationEnvelopes.get(reservation_id);
    return id !== undefined && envelope.revocations.some((revocation) => revocation.envelope_id === id);
  };
  const due = () => mandateState === "expired" || mandateState === "revoked" || paused;
  const kernel: MitigationKernelPort = {
    async listMandates({ page }) {
      if (page > 1) return { items: [], total_items: 1 };
      const open = due()
        ? ledger
            .reservations()
            .filter((row) => row.kind === "act" && row.mitigation !== undefined && row.state !== "released" && !closed(row.reservation_id))
            .map((row) => ({
              reservation_id: row.reservation_id,
              agent_id: row.agent_sub,
              capabilities: [...row.mitigation!.capabilities],
              target: row.mitigation!.target === undefined ? null : { ...row.mitigation!.target },
            }))
        : [];
      return { items: [{ id: MANDATE, grantor_sub: GRANTOR, state: mandateState, ...(open.length === 0 ? {} : { open_mitigations: open }) }], total_items: 1 };
    },
    async openMitigationEnvelope({ reservation_id }) {
      const reservation = ledger.reservations().find((row) => row.reservation_id === reservation_id)!;
      if (closed(reservation_id)) throw new Conflict("mitigation_closed", "This act's mitigation has already run or been handed off.");
      const id = mitigationEnvelopes.get(reservation_id) ?? `env_mitigation_${String(mitigationEnvelopes.size + 1)}`;
      mitigationEnvelopes.set(reservation_id, id);
      const exp = Math.floor(now.getTime() / 1000) + MITIGATION_DRAIN.envelope_seconds;
      envelope.set({
        ...actEnvelope(),
        envelope_id: id,
        capabilities: [...reservation.mitigation!.capabilities],
        exp,
        paused,
        mandate: { id: MANDATE, state: mandateState, not_before: 0, not_after: 4_102_444_800 },
        mitigation: {
          reservation_id,
          capabilities: [...reservation.mitigation!.capabilities],
          ...(reservation.mitigation!.target === undefined ? {} : { target: { ...reservation.mitigation!.target } }),
        },
      });
      return { envelope_id: id, expires_at: new Date(exp * 1000).toISOString() };
    },
  };

  /** Someone else's edit between the drain's read and its act, when set. */
  let editAfterRead = false;
  const release: MitigationStep = {
    capability: qualified(RELEASE),
    async readVersion({ target, agent_sub }) {
      const slot = target === null ? undefined : slots.get(target.id);
      // Only the agent's own hold: one another holder took since is theirs.
      if (slot === undefined || slot.holder !== agent_sub) return undefined;
      const version = String(slot.version);
      if (editAfterRead) slot.version += 1;
      return version;
    },
    async run({ target, version, envelope_id }) {
      try {
        await act(RELEASE, { slot_id: target!.id, expected_version: Number(version) }, envelope_id);
        return "done";
      } catch (err) {
        if (err instanceof Conflict) return "version_mismatch";
        throw err;
      }
    },
  };
  const drain = createMitigationDrain({ kernel, envelope, inbox, steps: [release], app: N.app, logger: ports.logger, now: clock });

  return {
    slots,
    ledger,
    envelope,
    inbox,
    memory,
    act,
    drain: () => drain({ correlation_id: "cor_mitigation" }),
    endMandate(state: "revoked" | "expired") {
      mandateState = state;
      envelope.update(ENVELOPE, { mandate: { id: MANDATE, state, not_before: 0, not_after: 4_102_444_800 } });
    },
    pause() {
      paused = true;
      envelope.update(ENVELOPE, { paused: true });
    },
    editAfterRead() {
      editAfterRead = true;
    },
    advance(seconds: number) {
      now = new Date(now.getTime() + seconds * 1000);
    },
  };
}

describe("a mandated act's mitigation runs after its authority ends (CAP-31c)", () => {
  it("holds the timing relations its envelope and tick depend on (ARCH-22)", () => {
    expect(mitigationTimingRelations()).toEqual({ run_fits_in_a_period: true, envelope_outlives_a_run: true, envelope_spans_a_retry: true });
  });

  it("records on each mandated act's reservation the mitigation authority its mandate grants, on the act's target", async () => {
    const app = compose();
    await app.act(HOLD, { slot_id: "slot_1" }, ENVELOPE, { idempotency_key: "bop:tsk_slots:1:0" });
    expect(app.ledger.reservations()).toMatchObject([
      { kind: "act", state: "settled", mitigation: { capabilities: [qualified(RELEASE)], target: { resource_type: RESOURCE, id: "slot_1" } } },
    ]);
    // Nothing is due while the mandate stands and the agent runs.
    expect(await app.drain()).toMatchObject({ open: 0, ran: 0 });
  });

  it.each([
    ["the mandate is revoked", (app: ReturnType<typeof compose>) => app.endMandate("revoked")],
    ["the mandate expired", (app: ReturnType<typeof compose>) => app.endMandate("expired")],
    ["the agent is paused", (app: ReturnType<typeof compose>) => app.pause()],
  ])("runs the recorded mitigation once %s, under an envelope for the grantor that stands through it, then closes it", async (_label, end) => {
    const app = compose();
    await app.act(HOLD, { slot_id: "slot_1" }, ENVELOPE, { idempotency_key: "bop:tsk_slots:1:0" });
    end(app);
    // The act's own envelope no longer admits the agent.
    await expect(app.act(HOLD, { slot_id: "slot_2" }, ENVELOPE, { idempotency_key: "bop:tsk_slots:2:0" })).rejects.toMatchObject({ status: 503 });

    expect(await app.drain()).toMatchObject({ open: 1, ran: 1, handed_off: 0, closed: 1 });
    expect(app.slots.get("slot_1")).toEqual({ holder: null, version: 3 });
    expect(app.envelope.revocations).toEqual([expect.objectContaining({ envelope_id: "env_mitigation_1", reason: "revoked" })]);
    expect(app.memory.logs.find((line) => line.event === "agent_mitigation_ran")?.fields).toMatchObject({ capability: qualified(RELEASE), agent_sub: AGENT });
    // Closed: not open again, and nothing handed off.
    expect(await app.drain()).toMatchObject({ open: 0 });
    expect(app.inbox.items).toEqual([]);
  });

  it("leaves a hold another holder took since alone: nothing of the agent's is left to clean up", async () => {
    const app = compose();
    await app.act(HOLD, { slot_id: "slot_1" }, ENVELOPE, { idempotency_key: "bop:tsk_slots:1:0" });
    // The agent's hold lapsed, and another holder took the slot at the same version.
    app.slots.set("slot_1", { holder: "agt_another_holder", version: 2 });
    app.endMandate("revoked");

    expect(await app.drain()).toMatchObject({ open: 1, ran: 0, handed_off: 0 });
    expect(app.slots.get("slot_1")).toEqual({ holder: "agt_another_holder", version: 2 });
    expect(app.inbox.items).toEqual([]);
  });

  it("limits the mitigation envelope to that entry's acts and the act's original target", async () => {
    const app = compose();
    await app.act(HOLD, { slot_id: "slot_1" }, ENVELOPE, { idempotency_key: "bop:tsk_slots:1:0" });
    app.endMandate("revoked");
    app.editAfterRead();
    // Open the envelope by a run whose act is handed off, so it stays for these checks.
    await app.drain();
    const mitigation = "env_mitigation_1";
    app.envelope.update(mitigation, { active: true });
    await expect(app.act(HOLD, { slot_id: "slot_1" }, mitigation, { idempotency_key: "bop:tsk_slots:3:0" })).rejects.toMatchObject({ status: 403 });
    await expect(app.act(RELEASE, { slot_id: "slot_2", expected_version: 1 }, mitigation)).rejects.toMatchObject({ status: 403 });
    expect(app.slots.get("slot_2")).toEqual({ holder: null, version: 1 });
  });

  it("never overwrites a target whose version moved: the sponsor receives the handoff, logged agent_mitigation_handed_off", async () => {
    const app = compose();
    await app.act(HOLD, { slot_id: "slot_1" }, ENVELOPE, { idempotency_key: "bop:tsk_slots:1:0" });
    app.endMandate("revoked");
    app.editAfterRead();

    expect(await app.drain()).toMatchObject({ open: 1, ran: 0, handed_off: 1, closed: 1 });
    // The newer version stands; the slot is still held.
    expect(app.slots.get("slot_1")).toEqual({ holder: AGENT, version: 3 });
    expect(app.inbox.items).toEqual([
      expect.objectContaining({ kind: "handoff", app: N.app, path: "mitigation", agent_sub: AGENT, handoff: expect.objectContaining({ why_stopped: expect.stringContaining("never overwrites") }) }),
    ]);
    const line = app.memory.logs.find((entry) => entry.event === "agent_mitigation_handed_off");
    expect(line?.fields).toMatchObject({ capability: qualified(RELEASE), agent_sub: AGENT, reason: "version_mismatch" });
    expect(PLATFORM_EVENTS.agent_mitigation_handed_off.level).toBe("warn");
    expect(await app.drain()).toMatchObject({ open: 0 });
  });
});
