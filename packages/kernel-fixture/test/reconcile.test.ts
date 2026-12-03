/**
 * A vendor goes quiet under a mandate (`CONN-19`, `DATA-14`, `ARCH-22`): the
 * fixture's `funding` app, composed in memory with the scripted
 * deposit-repository vendor stand-in and a test-local mandatable capability
 * that deposits a dataset with it. With the vendor down the effect is
 * indeterminate and its act's reservation stays held through recovery; the
 * reconciliation drain (`reconcile_effect` on the app's tick, under
 * `funding:effects.reconcile`) asks hourly within the effect's window and
 * settles or releases once the vendor answers; one still unknown past its
 * window posts `reconcile_unresolved` to the grantor and logs
 * `agent_reconcile_unresolved`.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  PLATFORM_EVENTS,
  RECONCILIATION_DRAIN,
  createInvoker,
  createMemoryAgentLedger,
  createMemoryAgentTokenPort,
  createMemoryEnvelopePort,
  createMemoryHeldEffectStore,
  createMemoryInboxPort,
  reconcileUnresolvedLatestSeconds,
  reconciliationTimingRelations,
} from "@yourfriendaaron/capability";
import type { EnvelopeIntrospection, InvocationMeta, MandatePolicy } from "@yourfriendaaron/capability";
import { AGENT_ACT_SURFACE, AGENT_RUNTIME_LOG_EVENTS, AGENT_RUNTIME_NAMES, defineReconcileEffect } from "@yourfriendaaron/agent-runtime";
import { createScriptedDepositRepository } from "@yourfriendaaron/agent-runtime/testing";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { createFundingGrantRegistry, fundingRelations } from "../src/capabilities/funding-grant/funding-grant.js";
import { FUNDING_NAMES as N, qualified } from "../src/capabilities/funding-grant/names.js";
import { J1_PEOPLE, seedFundingGrant } from "../src/capabilities/funding-grant/seed.js";
import { createFundingGrantStore } from "../src/capabilities/funding-grant/store.js";

const T0 = new Date("2026-11-03T09:00:00.000Z");
const AGENT = "agt_depositor";
const GRANTOR = J1_PEOPLE.finance_officer;
const ENVELOPE = "env_deposit";
const MANDATE = "mdt_deposit";
const DEPOSIT = "deposit_dataset";
const RESOURCE = "funding.dataset";
const RECONCILE_SCOPE = `${N.app}:${AGENT_RUNTIME_NAMES.reconcile_effect_scope_action}`;
const minutes = (n: number): Date => new Date(T0.getTime() + n * 60_000);

/** A deposit moves one count against the mandate, whatever the dataset. */
const depositPolicy: MandatePolicy<{ dataset_id: string }> = {
  bounds: { type: "object", properties: {} },
  evaluate: () => ({ within: true, reserve: { amounts: [], count: 1, exposure_micro: 0 } }),
  compare: () => "equal",
};

function mandatedEnvelope(): EnvelopeIntrospection {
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
    capabilities: [qualified(DEPOSIT)],
    read_set: { resource_types: [RESOURCE], data_classes: ["internal"] },
    exp: Math.floor(T0.getTime() / 1000) + 30 * 86_400,
    paused: false,
    requester_roles: [N.role_finance_officer],
    required_roles: [N.role_finance_officer],
    entries: [{ capability: qualified(DEPOSIT), bounds: {}, targets: [], slots: [], mitigation: [] }],
    mandate: { id: MANDATE, state: "active", not_before: 0, not_after: 4_102_444_800 },
  };
}

/** The funding app with the test-local deposit capability, the vendor stand-in and the kernel side in memory. */
function compose() {
  let now = T0;
  const clock = () => now;
  const store = createFundingGrantStore();
  seedFundingGrant(store, now);
  let ids = 0;
  const registry = createFundingGrantRegistry({ store, now: clock, newId: (prefix) => `${prefix}_${String(++ids)}` });
  const vendor = createScriptedDepositRepository();
  registry.define({
    name: DEPOSIT,
    title: "Deposit a dataset",
    summary: "Deposits a test-local dataset with the deposit repository.",
    required_scope: N.scope_hold,
    audit_action: `${N.app}.${DEPOSIT}`,
    side_effects: ["write", "external"],
    data_class: "internal",
    resource_type: RESOURCE,
    resource_id_path: "dataset_id",
    surfaces: [AGENT_ACT_SURFACE],
    visibility: { none: true, reason: "test-local datasets are reached under the envelope's read set alone", reattest_by: "2027-11-03" },
    idempotency: "key",
    mandate_policy: depositPolicy,
    concurrency: { none: true, reason: "a deposit is keyed on the dataset; a second is the same deposit" },
    reversal: { none: true, reason: "a deposited test-local dataset is withdrawn outside this suite" },
    failure_states: [],
    input: z.strictObject({ dataset_id: z.string().min(1).max(64) }),
    output: z.strictObject({ dataset_id: z.string() }),
    handler: async (input, ctx) => {
      await ctx.dispatch({ provider: vendor.provider, target: input.dataset_id, idempotency_key: `deposit:${input.dataset_id}` });
      return { dataset_id: input.dataset_id };
    },
  });

  const envelope = createMemoryEnvelopePort([mandatedEnvelope()], { now: clock });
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
  const held = createMemoryHeldEffectStore();
  const inbox = createMemoryInboxPort();
  const { ports, memory } = memoryRuntimePorts({ app: N.app, now: clock, events: AGENT_RUNTIME_LOG_EVENTS });
  ports.effects = vendor;
  ports.relations = fundingRelations(store);
  ports.visibilitySession = { begin: async () => undefined };
  ports.agent_authority = { envelope, ledger, inbox, token: createMemoryAgentTokenPort({ now: clock }), held_effects: held };
  registry.define(
    defineReconcileEffect({ z, app: N.app, drain: { store: held, effects: vendor, ledger, inbox, logger: ports.logger, now: clock } }),
  );
  const invoke = createInvoker(ports, { registry });
  const exp = Math.floor(T0.getTime() / 1000) + 3600;
  let requests = 0;
  const meta = (surface: InvocationMeta["surface"], extra: Partial<InvocationMeta> = {}): InvocationMeta => ({
    correlation_id: `cor_${String(++requests)}`,
    request_id: `req_${String(requests)}`,
    surface,
    ...extra,
  });

  const deposit = (dataset_id: string) =>
    invoke(
      registry.get(DEPOSIT)!,
      { dataset_id },
      buildAuthzContext({
        principal: { sub: AGENT, type: "agent" },
        acting_for: { sub: GRANTOR, type: "user" },
        roles: [],
        scopes: [N.scope_hold],
        claims: "fresh",
        envelope_id: ENVELOPE,
        token: { jti: `jti_${dataset_id}`, iss: "https://kernel.fixture.test", aud: "https://funding.fixture.test", exp },
      }),
      meta(AGENT_ACT_SURFACE, { idempotency_key: `bop:tsk_deposit:${dataset_id}:0` }),
    );
  /** One tick of the reconciliation drain, under the app's service principal. */
  const tick = async (at: Date) => {
    now = at;
    return (await invoke(
      registry.get(AGENT_RUNTIME_NAMES.reconcile_effect_capability)!,
      {},
      buildAuthzContext({
        principal: { sub: N.service_sub, type: "service" },
        acting_for: { sub: N.service_sub, type: "service" },
        roles: [],
        scopes: [RECONCILE_SCOPE],
        claims: "fresh",
        token: { jti: `jti_tick_${String(at.getTime())}`, iss: "https://kernel.fixture.test", aud: "https://funding.fixture.test", exp: Math.floor(at.getTime() / 1000) + 3600 },
      }),
      meta("job"),
    )) as { claimed: number; sent: number; failed: number; unknown: number; unresolved: number };
  };
  return { vendor, ledger, held, inbox, memory, deposit, tick, setNow: (at: Date) => (now = at) };
}

describe("an effect whose vendor went quiet is reconciled (CONN-19)", () => {
  it("holds the timing relations its window and tick depend on (ARCH-22)", () => {
    expect(reconciliationTimingRelations()).toEqual({
      retry_outlasts_a_run: true,
      run_fits_in_a_period: true,
      window_asks_many_times: true,
      period_finds_each_retry: true,
    });
    expect(RECONCILIATION_DRAIN.retry_seconds).toBe(3600);
    expect(RECONCILIATION_DRAIN.window_seconds).toBe(24 * 3600);
    // An unresolved effect reaches the grantor within a day and a bit over an hour of being held.
    expect(reconcileUnresolvedLatestSeconds()).toBeLessThanOrEqual(24 * 3600 + 2 * 3600);
  });

  it("keeps the reservation held through recovery while the vendor is down, asks hourly, and settles once it answers sent", async () => {
    const app = compose();
    app.vendor.down = true;
    await expect(app.deposit("ds_01")).rejects.toMatchObject({ code: "indeterminate" });

    // The effect is indeterminate, kept with its window and its act's reservation.
    const [row] = app.held.rows;
    expect(row?.effect).toMatchObject({ reason: "indeterminate", reconcile_until: minutes(24 * 60), capability: DEPOSIT, requester_sub: GRANTOR });
    const [reservation] = app.ledger.reservations();
    expect(reservation).toMatchObject({ kind: "act", state: "reserved", indeterminate: true });
    expect(row?.effect.reservation_id).toBe(reservation?.reservation_id);
    // Recovery never releases it.
    expect(app.ledger.recover(minutes(10 * 24 * 60))).toBe(0);
    expect(app.ledger.reservations()[0]).toMatchObject({ state: "reserved", indeterminate: true });

    // Unknown while down: asked at the first tick, not again within the hour, then again.
    expect(await app.tick(minutes(5))).toMatchObject({ claimed: 1, unknown: 1 });
    expect(await app.tick(minutes(35))).toMatchObject({ claimed: 0 });
    expect(await app.tick(minutes(66))).toMatchObject({ claimed: 1, unknown: 1 });
    expect(app.vendor.asked).toEqual(["deposit:ds_01", "deposit:ds_01"]);

    // The vendor returns: the deposit landed, so the act settles at what it reserved.
    app.vendor.down = false;
    expect(await app.tick(minutes(130))).toMatchObject({ claimed: 1, sent: 1 });
    expect(app.ledger.reservations()[0]).toMatchObject({ state: "settled", indeterminate: false });
    expect(app.held.rows[0]?.resolved?.outcome).toBe("sent");
    expect(app.vendor.outcomes.at(-1)).toEqual({ effect: row?.effect.effect, outcome: "sent" });
    expect(await app.tick(minutes(200))).toMatchObject({ claimed: 0 });
    expect(app.inbox.items).toEqual([]);
  });

  it("releases the reservation once the vendor answers that the deposit never landed", async () => {
    const app = compose();
    app.vendor.down = true;
    app.vendor.lands_while_down = false;
    await expect(app.deposit("ds_02")).rejects.toMatchObject({ code: "indeterminate" });
    app.vendor.down = false;
    expect(await app.tick(minutes(5))).toMatchObject({ claimed: 1, failed: 1 });
    expect(app.ledger.reservations()[0]).toMatchObject({ state: "released", indeterminate: false });
    expect(app.held.rows[0]?.resolved?.outcome).toBe("failed");
  });

  it("posts one still unknown past its window to the grantor's inbox and logs agent_reconcile_unresolved, its reservation still held", async () => {
    const app = compose();
    app.vendor.down = true;
    await expect(app.deposit("ds_03")).rejects.toMatchObject({ code: "indeterminate" });
    for (let hour = 0; hour < 24; hour += 1) {
      expect(await app.tick(minutes(hour * 60 + 5))).toMatchObject({ unresolved: 0 });
    }
    expect(app.inbox.items).toEqual([]);
    const latest = new Date(T0.getTime() + reconcileUnresolvedLatestSeconds() * 1000);
    let posted: Date | undefined;
    for (let at = minutes(24 * 60); at.getTime() <= latest.getTime(); at = new Date(at.getTime() + RECONCILIATION_DRAIN.period_seconds * 1000)) {
      if ((await app.tick(at)).unresolved > 0) {
        posted = at;
        break;
      }
    }
    expect(posted).toBeDefined();
    expect(app.inbox.items).toEqual([
      expect.objectContaining({ kind: "reconcile_unresolved", app: N.app, recipient_sub: GRANTOR, agent_sub: AGENT, ref_id: app.held.rows[0]?.effect.held_id }),
    ]);
    const line = app.memory.logs.find((entry) => entry.event === "agent_reconcile_unresolved");
    expect(line?.fields).toMatchObject({ capability: DEPOSIT, provider: app.vendor.provider, agent_sub: AGENT });
    expect(PLATFORM_EVENTS.agent_reconcile_unresolved.level).toBe("error");
    expect(app.ledger.reservations()[0]).toMatchObject({ state: "reserved", indeterminate: true });
    // Given up: no further asks.
    expect(await app.tick(new Date(latest.getTime() + 3 * 3600_000))).toMatchObject({ claimed: 0 });
  });
});
