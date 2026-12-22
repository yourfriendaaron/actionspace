/**
 * The funding app's money authority (journey J8, as-cvg acceptance lines 1,
 * 2, 3 and 5; `CAP-34`, `CAP-31a`, `CAP-18c`, `SEC-34`, `SEC-21e`). The
 * fixture's `funding` app is composed in memory with its money capabilities,
 * the memory money store and the scripted payment provider
 * (`money-authority-app.ts`); its cloud agent,
 * the purchase payer, is driven two ways:
 *
 * - through the shared fault-injection runner (`WF-26`) in the on-request
 *   and mandated modes, every authority point under every fault, holding
 *   every payment key and payable record to one move at the vendor
 *   (`money-authority.runner-*.test.ts`, one file per mode);
 * - through the real pipeline directly, as the kernel's envelope, ledger and
 *   inbox stand-ins answer, for what the grid does not name: the per-act cap,
 *   the cumulative cap under 20 concurrent payouts, an unbounded currency, a
 *   payee changed after signing, the people's records no agent reaches, one
 *   payout per delivery from every caller, and amounts read only from the
 *   records.
 *
 * Every suite here tolerates zero failures. The undelivered-purchase
 * mitigation and the outcome drain are added beside these blocks.
 */
import { describe, expect, it } from "vitest";
import {
  Conflict,
  DomainError,
  Forbidden,
  InvalidInput,
  MandateGrant,
  PayeeRefused,
  SpendCapReached,
  createInvoker,
  createMemoryAgentLedger,
  createMemoryAgentTokenPort,
  createMemoryEnvelopePort,
  createMemoryHeldEffectStore,
  createMemoryInboxPort,
  mandateBoundsIssues,
} from "@yourfriendaaron/capability";
import type {
  AuthzContext,
  CoveredEntry,
  EnvelopeIntrospection,
  InvocationMeta,
  MemoryAgentLedger,
  MemoryEnvelopePort,
  MemoryInboxPort,
  MitigationKernelPort,
} from "@yourfriendaaron/capability";
import { AGENT_ACT_SURFACE } from "@yourfriendaaron/agent-runtime";
import { buildAuthzContext, createMemoryAgentLeaseStore } from "@yourfriendaaron/capability/testing";
import type { ScriptedPaymentProvider } from "@yourfriendaaron/capability/testing";
import { PURCHASE_PAYER, PURCHASE_PAYER_GRANT, PURCHASE_PAYER_MANDATE_BOUNDS } from "../src/agents/purchase-payer.js";
import { FUNDING_MONEY_BOUNDS } from "../src/capabilities/funding-grant/money.js";
import { FUNDING_NAMES as N, qualified } from "../src/capabilities/funding-grant/names.js";
import { J8_GRANT, J8_MANDATE, J8_PEOPLE, j8MandateGrant, j8PurchaseId } from "../src/capabilities/funding-grant/seed-j8.js";
import type { J8Purchase } from "../src/capabilities/funding-grant/seed-j8.js";
import type { FundingRefundAct } from "../src/capabilities/funding-grant/tick.js";

import { T0, DAY_MS, OFFICER, MANAGER, AGENT, MANDATE, GBP, MICRO, purchase, deliveryId, purchaseRef, deliveryRef, composeFunding, doubleMoves, grantId, call } from "./money-authority-app.js";
import type { Funding } from "./money-authority-app.js";

// --- A world on the pipeline directly -------------------------------------------

type Mode = "mandated" | "on_request" | "own_account";

interface AgentWorld {
  readonly funding: Funding;
  readonly ledger: MemoryAgentLedger;
  readonly inbox: MemoryInboxPort;
  readonly entries: readonly CoveredEntry[];
  /** One act of the agent's task `task` at its step `step`: the key a retried step carries again (`CAP-31a`). */
  act(c: { capability: string; input: unknown }, at?: { task?: number; step?: number; envelope_id?: string; surface?: InvocationMeta["surface"] }): Promise<unknown>;
  /** A person's own call. */
  person(c: { capability: string; input: unknown }, sub?: string): Promise<unknown>;
  /** The kernel delivering the officer's decision on a staged money act to its on-confirm (`SEC-30d`). */
  settle(staged_act_id: string, on_confirm: string, outcome?: "confirmed" | "refused"): Promise<unknown>;
  advance(ms: number): void;
  readonly envelopes: MemoryEnvelopePort;
  /** What the kernel's `list_mandates` reads: the mandate's state, and whether its agent is paused. */
  readonly kernel: { state: "active" | "expired" | "revoked"; paused: boolean };
  /** Runs before each mitigation refund leaves the drain's step, as a person acting in between would. */
  beforeMitigationRefund: (() => Promise<void>) | undefined;
  /** One run of a drain on the app's tick, under the funding service principal and `funding:effects.reconcile` (`ARCH-23`). */
  tick(drain: typeof N.drain_money_outcomes | typeof N.drain_mitigations): Promise<Record<string, number>>;
}

async function agentWorld(
  options: {
    mode?: Mode;
    deliveries?: readonly J8Purchase["key"][];
    envelope_capabilities?: readonly string[];
    /** The entries the officer signs instead of J8's, as the envelope and the ledger both read them. */
    entries?: (entries: MandateGrant["entries"]) => MandateGrant["entries"];
  } = {},
): Promise<AgentWorld> {
  const mode = options.mode ?? "mandated";
  let now = T0;
  const clock = () => now;
  const inbox = createMemoryInboxPort();
  // The kernel's `list_mandates` and `open_mitigation_envelope` as the mitigation drain reaches them (`CAP-31c`), over this world's ledger.
  const kernel: AgentWorld["kernel"] = { state: "active", paused: false };
  const mitigationOf = new Map<string, string>();
  const late: { envelopes?: MemoryEnvelopePort; ledger?: MemoryAgentLedger; refund?: FundingRefundAct } = {};
  const closed = (reservation_id: string) => late.envelopes!.revocations.some((one) => mitigationOf.get(one.envelope_id) === reservation_id);
  const mitigationKernel: MitigationKernelPort = {
    async listMandates({ page }) {
      const due = kernel.state !== "active" || kernel.paused;
      const open = due && page === 1 ? late.ledger!.reservations().filter((row) => row.kind === "act" && row.mitigation !== undefined && row.state !== "released" && !closed(row.reservation_id)) : [];
      const mitigations = open.map((row) => ({ reservation_id: row.reservation_id, agent_id: AGENT, capabilities: [...row.mitigation!.capabilities], target: row.mitigation!.target ?? null }));
      return { items: page === 1 ? [{ id: MANDATE, grantor_sub: OFFICER, state: kernel.state, open_mitigations: mitigations }] : [], total_items: 1 };
    },
    async openMitigationEnvelope({ reservation_id }) {
      if (closed(reservation_id)) throw new Conflict("mitigation_closed", "This act's mitigation has already run or been handed off.");
      const row = late.ledger!.reservations().find((one) => one.reservation_id === reservation_id)!;
      const envelope_id = `env_mit_${reservation_id}`;
      const seconds = Math.floor(T0.getTime() / 1000);
      // Limited to the act's mitigation acts and its target, standing through a pause and the mandate's end.
      late.envelopes!.set({
        ...envelope(envelope_id),
        capabilities: [...row.mitigation!.capabilities],
        entries: entries.filter((entry) => row.mitigation!.capabilities.includes(entry.capability)),
        mitigation: { reservation_id, capabilities: [...row.mitigation!.capabilities], ...(row.mitigation!.target === undefined ? {} : { target: row.mitigation!.target }) },
        mandate: { id: MANDATE, state: kernel.state, not_before: seconds - 3600, not_after: seconds + J8_MANDATE.days * 86_400 },
        paused: kernel.paused,
      });
      mitigationOf.set(envelope_id, reservation_id);
      return { envelope_id, expires_at: new Date(now.getTime() + 3_600_000).toISOString() };
    },
  };
  const funding = await composeFunding({
    now: clock,
    inbox,
    ...(options.deliveries === undefined ? {} : { deliveries: options.deliveries }),
    mitigation: { kernel: mitigationKernel, refund: (act) => late.refund!(act) },
  });
  const signed = await j8MandateGrant({
    definition_name: PURCHASE_PAYER.name,
    definition_hash: "0".repeat(64),
    agent_ids: [AGENT],
    payees: Object.values(funding.seed.payees),
    not_before: new Date(T0.getTime() - 3_600_000),
    not_after: new Date(T0.getTime() + J8_MANDATE.days * DAY_MS),
    read_set: PURCHASE_PAYER.read_set.resource_types,
    bounds_schemas: PURCHASE_PAYER_MANDATE_BOUNDS,
  });
  const grant = options.entries === undefined ? signed : { ...signed, entries: options.entries(signed.entries) };
  const entries: CoveredEntry[] = grant.entries.map((entry) => ({ capability: entry.capability, bounds: entry.bounds, targets: entry.targets, slots: [], mitigation: entry.mitigation }));
  const seconds = Math.floor(T0.getTime() / 1000);
  const capabilities = options.envelope_capabilities ?? (mode === "on_request" ? PURCHASE_PAYER.offered_capabilities : grant.entries.map((entry) => entry.capability));
  const envelope = (envelope_id: string): EnvelopeIntrospection => ({
    active: true,
    envelope_id,
    agent_sub: AGENT,
    mode,
    request_id: mode === "mandated" ? MANDATE : mode === "own_account" ? AGENT : `areq_${envelope_id}`,
    requester_sub: mode === "own_account" ? J8_PEOPLE.sponsor : OFFICER,
    authority_id: mode === "mandated" ? MANDATE : mode === "own_account" ? AGENT : `areq_${envelope_id}`,
    accountable_sub: mode === "own_account" ? J8_PEOPLE.sponsor : OFFICER,
    accountable_roles: mode === "own_account" ? [] : [N.role_finance_officer],
    tenant: "fixture",
    capabilities: [...capabilities],
    read_set: { resource_types: [...PURCHASE_PAYER.read_set.resource_types], data_classes: ["internal"] },
    exp: seconds + 30 * 86_400,
    paused: false,
    requester_roles: mode === "own_account" ? [] : [N.role_finance_officer],
    required_roles: mode === "own_account" ? [] : [N.role_finance_officer],
    ...(mode === "mandated" ? { entries, mandate: { id: MANDATE, state: "active" as const, not_before: seconds - 3600, not_after: seconds + J8_MANDATE.days * 86_400 } } : {}),
  });
  const envelopes = createMemoryEnvelopePort([envelope("env_1"), envelope("env_2")], { now: clock });
  const ledger = createMemoryAgentLedger({
    now: clock,
    organisationOf: () => "fixture",
    // Every envelope here is opened on the one mandate, a mitigation envelope too.
    mandateOf: () => MANDATE,
    mitigationReservationOf: (envelope_id) => mitigationOf.get(envelope_id),
  });
  late.envelopes = envelopes;
  late.ledger = ledger;
  ledger.setMandate({
    id: MANDATE,
    chain_id: MANDATE,
    grantor_sub: OFFICER,
    agent_ids: [AGENT],
    state: "active",
    not_before: new Date(T0.getTime() - 3_600_000),
    chain_not_before: new Date(T0.getTime() - 3_600_000),
    not_after: new Date(T0.getTime() + J8_MANDATE.days * DAY_MS),
    caps: grant.caps,
    entries: grant.entries,
  });
  for (const [kind, subject] of [["grantor", OFFICER], ["organisation", "fixture"]] as const) {
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: GBP, limit_micro: 1_000_000_000_000, limit_count: null });
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 1_000_000 });
  }
  funding.ports.agent_authority = {
    envelope: envelopes,
    ledger,
    inbox,
    token: createMemoryAgentTokenPort({ now: clock }),
    held_effects: createMemoryHeldEffectStore(),
    leases: createMemoryAgentLeaseStore(),
  };
  const invoke = createInvoker(funding.ports, { registry: funding.app.registry, money: funding.app.checks });
  let requests = 0;
  const meta = (extra: Partial<InvocationMeta>): InvocationMeta => ({ correlation_id: `cor_${String(++requests)}`, request_id: `req_${String(requests)}`, surface: AGENT_ACT_SURFACE, ...extra });
  const token = { iss: "https://kernel.fixture.test", aud: "https://funding.fixture.test", exp: Math.floor(T0.getTime() / 1000) + 30 * 86_400 };
  const agentCtx = (envelope_id: string): AuthzContext =>
    buildAuthzContext({
      principal: { sub: AGENT, type: "agent" },
      // Own account has no `act`: the agent acts for itself (`AUD-06f`).
      acting_for: mode === "own_account" ? { sub: AGENT, type: "agent" } : { sub: OFFICER, type: "user" },
      roles: [],
      scopes: [...PURCHASE_PAYER_GRANT],
      claims: "fresh",
      envelope_id,
      token: { jti: `jti_${envelope_id}`, ...token },
    });
  const capOf = (name: string) => {
    const cap = funding.app.registry.get(name);
    if (cap === undefined) throw new Error(`no capability ${name}`);
    return cap;
  };
  // The agent under the kernel's mitigation envelope, acting for the grantor (`CAP-31c`).
  late.refund = async (act) => {
    await world.beforeMitigationRefund?.();
    return invoke(capOf(N.refund_match_contribution), act.input, agentCtx(act.envelope_id), meta({ idempotency_key: `mitigation:${act.reservation_id}` }));
  };
  let ticks = 0;
  const world: AgentWorld = {
    funding,
    ledger,
    inbox,
    entries,
    envelopes,
    kernel,
    beforeMitigationRefund: undefined,
    tick: async (name) =>
      (await invoke(
        capOf(name),
        {},
        buildAuthzContext({
          principal: { sub: N.service_sub, type: "service" },
          acting_for: { sub: N.service_sub, type: "service" },
          roles: [],
          scopes: [N.scope_reconcile],
          claims: "fresh",
          token: { jti: `jti_tick_${String(++ticks)}`, ...token },
        }),
        meta({ surface: "job" }),
      )) as Record<string, number>,
    act: (c, at = {}) => {
      const task = at.task ?? 1;
      return invoke(
        capOf(c.capability),
        c.input,
        agentCtx(at.envelope_id ?? `env_${String(((task - 1) % 2) + 1)}`),
        meta({
          ...(at.surface === undefined ? {} : { surface: at.surface }),
          idempotency_key: `bop:tsk_${String(task)}:${String(at.step ?? 1)}:0`,
          agent_task: { task_id: `tsk_${String(task)}`, expires_at: new Date(T0.getTime() + 30 * DAY_MS) },
        }),
      );
    },
    person: (c, sub = OFFICER) =>
      invoke(
        capOf(c.capability),
        c.input,
        buildAuthzContext({
          principal: { sub, type: "user" },
          acting_for: { sub, type: "user" },
          roles: [],
          scopes: [N.scope_read, N.scope_hold, N.scope_money_move, N.scope_money_record],
          claims: "fresh",
          token: { jti: `jti_${sub}_${String(requests)}`, ...token },
        }),
        meta({ surface: capOf(c.capability).surfaces.includes("mcp") ? "mcp" : "rest", idempotency_key: `key_${sub}_${String(requests)}` }),
      ),
    settle: (staged_act_id, on_confirm, outcome = "confirmed") =>
      invoke(
        capOf(on_confirm),
        { staged_act_id, outcome, confirmer_sub: OFFICER, payload_hash: (funding.store.moneyActs.get(staged_act_id) ?? funding.store.holds.get(staged_act_id))?.payload_hash ?? "0".repeat(64) },
        buildAuthzContext({
          principal: { sub: "svc_kernel", type: "service" },
          acting_for: { sub: "svc_kernel", type: "service" },
          roles: [],
          scopes: [N.scope_settle],
          claims: "fresh",
          token: { jti: `jti_settle_${staged_act_id}`, ...token, exp: Math.floor(now.getTime() / 1000) + 3600 },
        }),
        meta({ surface: "rest" }),
      ),
    advance(ms) {
      now = new Date(now.getTime() + ms);
    },
  };
  return world;
}

const errorOf = (promise: Promise<unknown>) => promise.then(() => undefined, (err: unknown) => err);
const pays = (provider: ScriptedPaymentProvider) => provider.calls.filter((one) => one.operation === "pay" && one.moved);
const reservationsOf = (ledger: MemoryAgentLedger, operation_id: string) => ledger.reservations().filter((row) => row.operation_id === operation_id);
const payoutKey = (key: string) => `bop:${N.app}:${N.resource_purchase_delivery}:${deliveryId(key)}:out`;
const collectKey = (key: J8Purchase["key"]) => `bop:${N.app}:${N.resource_purchase_request}:${j8PurchaseId(key)}:in`;

// --- Acceptance line 1 ---------------------------------------------------------------

describe("mandate bounds", () => {
  it("stages a payout over its per-act cap for the officer and never sends it", async () => {
    const w = await agentWorld();
    await expect(w.act(call.pay("D"))).resolves.toMatchObject({ status: "staged", amount_minor: purchase("D").payable_minor, currency: GBP });
    expect(pays(w.funding.provider)).toEqual([]);
    expect(w.funding.money.state.payouts.size).toBe(0);
    expect(reservationsOf(w.ledger, payoutKey("D"))).toEqual([]);
    expect(w.inbox.items.map((item) => [item.kind, item.recipient_sub, item.capability])).toEqual([["staged_act", OFFICER, N.pay_supplier]]);
  });

  it("holds the cumulative cap exactly, fees included, under 20 concurrent payouts from two agent tasks, the last that fits accepted", async () => {
    const w = await agentWorld({ deliveries: [] });
    // Each payout is GBP 99.75 plus the bank rail's GBP 0.25 fee ceiling: exactly ten fit the GBP 1,000 cap.
    const each = J8_MANDATE.payout.cumulative_minor / 10 - 25;
    for (let n = 1; n <= 20; n += 1) {
      const id = `pur_load_${String(n)}`;
      w.funding.store.insertPurchaseRequest({ id, funding_grant_id: J8_GRANT.id, reference: `PR-L${String(n)}`, requester_sub: J8_PEOPLE.requester, amount_minor: each, submitted_at: T0 });
      w.funding.deliver(`L${String(n)}`, { purchase_request_id: id, payable_minor: each });
    }
    const settled = await Promise.allSettled(Array.from({ length: 20 }, (_, n) => w.act(call.pay(`L${String(n + 1)}`), { task: (n % 2) + 1, step: n + 1 })));
    const sent = settled.filter((one) => one.status === "fulfilled");
    const refused = settled.flatMap((one) => (one.status === "rejected" ? [one.reason as unknown] : []));
    expect(sent).toHaveLength(10);
    expect(refused).toHaveLength(10);
    expect(refused.every((err) => err instanceof SpendCapReached)).toBe(true);
    const bucket = w.ledger.buckets("mandate", `${MANDATE}/${qualified(N.pay_supplier)}`).find((one) => one.currency === GBP && one.direction === "out");
    expect(bucket).toBeDefined();
    expect(bucket!.reserved_micro + bucket!.settled_micro).toBe(J8_MANDATE.payout.cumulative_minor * MICRO);
    expect(bucket!.limit_micro).toBe(J8_MANDATE.payout.cumulative_minor * MICRO);
    expect(pays(w.funding.provider)).toHaveLength(10);
    expect(w.funding.money.state.payouts.size).toBe(10);
    expect(doubleMoves(w.funding.provider)).toEqual([]);
  });

  it("refuses a confirmed over-cap payout at the cumulative cap like any other: confirmation waives the per-act cap alone", async () => {
    const w = await agentWorld();
    // A, B and C held: GBP 1,050.75 of the GBP 1,300 cap, fees included.
    for (const [n, key] of (["A", "B", "C"] as const).entries()) {
      await expect(w.act(call.pay(key), { task: n + 1 })).resolves.toMatchObject({ status: "sent" });
    }
    const staged = (await w.act(call.pay("D"), { task: 4, step: 1 })) as { staged_act_id: string };
    await w.settle(staged.staged_act_id, N.settle_pay_supplier);
    // Confirmed, D's GBP 450.25 would take the total to GBP 1,501: refused at the ledger, nothing sent.
    await expect(w.act(call.pay("D"), { task: 4, step: 2 })).rejects.toBeInstanceOf(SpendCapReached);
    expect(w.funding.provider.movesPerRecord(deliveryRef("D"))).toBe(0);
    expect([...w.funding.money.state.payouts.values()].some((row) => row.payable.id === deliveryId("D"))).toBe(false);
    const bucket = w.ledger.buckets("mandate", `${MANDATE}/${qualified(N.pay_supplier)}`).find((one) => one.currency === GBP && one.direction === "out");
    const held = (["A", "B", "C"] as const).reduce((sum, key) => sum + purchase(key).payable_minor + 25, 0);
    expect((bucket?.reserved_micro ?? 0) + (bucket?.settled_micro ?? 0)).toBe(held * MICRO);
    expect(held * MICRO).toBeLessThanOrEqual(bucket!.limit_micro);
  });

  it("sends the payouts inside the bounds while an over-cap one waits staged for the officer's confirmation, which needs the identity provider alone", async () => {
    const w = await agentWorld();
    const staged = await w.act(call.pay("D"), { task: 4, step: 1 });
    expect(staged).toMatchObject({ status: "staged" });
    for (const [n, key] of (["A", "B"] as const).entries()) {
      await expect(w.act(call.pay(key), { task: n + 1 })).resolves.toMatchObject({ status: "sent" });
    }
    expect(pays(w.funding.provider)).toHaveLength(2);
    expect(w.inbox.items.filter((item) => item.kind === "staged_act")).toHaveLength(1);
    expect(w.funding.money.state.payouts.size).toBe(2);
  });

  it("opens a payment link a day before the mandate ends to expire at its end, never past it (CONN-22)", async () => {
    const w = await agentWorld();
    const end = new Date(T0.getTime() + J8_MANDATE.days * DAY_MS);
    w.advance(J8_MANDATE.days * DAY_MS - DAY_MS);
    await expect(w.act(call.collect("A"))).resolves.toMatchObject({ status: "sent" });
    const collection = [...w.funding.money.state.collections.values()].find((row) => row.payable.id === j8PurchaseId("A"));
    expect(collection?.expires_at).toEqual(end);
    const link = w.funding.provider.calls.find((one) => one.operation === "createPaymentLink")?.request as { expires_at: Date };
    expect(link.expires_at).toEqual(end);
  });

  it("holds a payout in a currency the mandate does not bound outside it: staged, nothing sent or reserved", async () => {
    const w = await agentWorld({ deliveries: [] });
    const unit = await w.funding.ports.handles.begin({ domain: "funding", read_only: false });
    await w.funding.money.recordPayee(unit, { payee_id: "pye_euro", write: { display_name: "Euro Supplier", rail: "bank", currency: "EUR", instrument_ref: "ba_ref_euro", details_hash: "1".repeat(64) } });
    await unit.commit();
    w.funding.deliver("E", { purchase_request_id: j8PurchaseId("A"), payable_minor: 10_000, currency: "EUR", payee_id: "pye_euro" });
    await expect(w.act(call.pay("E"))).resolves.toMatchObject({ status: "staged", currency: "EUR" });
    expect(pays(w.funding.provider)).toEqual([]);
    expect(w.ledger.reservations()).toEqual([]);
  });

  it("refuses terminally a payout whose payee's details changed after signing: nothing sent, never held, logged", async () => {
    const w = await agentWorld();
    const office = w.funding.seed.payees.office;
    // The officer changes the supplier's instrument after the mandate pinned its details hash.
    await w.person({
      capability: N.record_supplier_payee,
      input: { ...grantId, payee_id: office.payee_id, expected_version: office.version, display_name: office.display_name, rail: "bank", currency: GBP, instrument_ref: "ba_ref_redirected_999" },
    });
    const err = await errorOf(w.act(call.pay("A")));
    expect(err).toBeInstanceOf(PayeeRefused);
    expect(err).toMatchObject({ status: 409, reason: "payee_snapshot_mismatch" });
    expect(pays(w.funding.provider)).toEqual([]);
    expect(w.funding.memory.logs.filter((line) => line.event === "payout_held_payee_mismatch").map((line) => line.fields["reason"])).toEqual(["payee_snapshot_mismatch"]);
    // A failed effect: the payout row ends failed, and its reservation is released, not held.
    expect([...w.funding.money.state.payouts.values()].map((row) => [row.payable.id, row.state])).toEqual([[deliveryId("A"), "failed"]]);
    expect(reservationsOf(w.ledger, payoutKey("A")).map((row) => row.state)).toEqual(["released"]);
  });

  it("answers an officer of another grant 404 for a payee this grant's delivery pays, and leaves its instrument as it was (AUTHZ-04)", async () => {
    const w = await agentWorld({ deliveries: ["A"] });
    const { store, money, seed } = w.funding;
    const outsider = "usr_other_officer";
    store.grants.set("grant_other", { ...seed.grant, id: "grant_other", reference: "GR-OTHER" });
    store.relations.push({ resource: N.resource_funding_grant, id: "grant_other", relation: N.relation_finance_officer, subjectSub: outsider });
    const office = seed.payees.office;
    const change = {
      capability: N.record_supplier_payee,
      input: { funding_grant_id: "grant_other", payee_id: office.payee_id, expected_version: office.version, display_name: office.display_name, rail: "bank", currency: GBP, instrument_ref: "ba_ref_outsider" },
    };
    await expect(w.person(change, outsider)).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(money.state.payees.get(office.payee_id)).toMatchObject({ version: office.version, instrument_ref: office.instrument_ref });
    // This grant's own officer changes it, whichever of their grants they name.
    store.relations.push({ resource: N.resource_funding_grant, id: "grant_other", relation: N.relation_finance_officer, subjectSub: OFFICER });
    await expect(w.person(change)).resolves.toMatchObject({ id: office.payee_id });
  });

  /** A second grant the officer and the grant manager also hold, with one purchase on it. */
  function otherGrant(w: Awaited<ReturnType<typeof agentWorld>>): { funding_grant_id: string; purchase_request_id: string } {
    const { store, seed } = w.funding;
    store.grants.set("grant_other", { ...seed.grant, id: "grant_other", reference: "GR-OTHER" });
    for (const [relation, subjectSub] of [
      [N.relation_finance_officer, OFFICER],
      [N.relation_grant_manager, MANAGER],
    ] as const) {
      store.relations.push({ resource: N.resource_funding_grant, id: "grant_other", relation, subjectSub });
    }
    const own = store.purchaseRequests.get(j8PurchaseId("A"))!;
    store.insertPurchaseRequest({ ...own, id: "prq_other", funding_grant_id: "grant_other", reference: "PR-OTHER" });
    return { funding_grant_id: "grant_other", purchase_request_id: "prq_other" };
  }

  it("records the grant a payee is created on, and answers an officer of another grant 404 for it before any delivery pays it (AUTHZ-04)", async () => {
    const w = await agentWorld({ deliveries: [] });
    const other = otherGrant(w);
    const outsider = "usr_other_officer";
    w.funding.store.relations.push({ resource: N.resource_funding_grant, id: other.funding_grant_id, relation: N.relation_finance_officer, subjectSub: outsider });
    const details = { display_name: "Bench Supplies", rail: "bank", currency: GBP, instrument_ref: "ba_ref_bench" };
    const created = (await w.person({ capability: N.record_supplier_payee, input: { ...grantId, ...details } })) as { id: string; version: number };
    expect(w.funding.store.payeeGrants.get(created.id)).toBe(grantId.funding_grant_id);
    const change = {
      capability: N.record_supplier_payee,
      input: { ...details, funding_grant_id: other.funding_grant_id, payee_id: created.id, expected_version: created.version, instrument_ref: "ba_ref_outsider" },
    };
    await expect(w.person(change, outsider)).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(w.funding.money.state.payees.get(created.id)).toMatchObject({ version: created.version, instrument_ref: "ba_ref_bench" });
    // Its own officer changes it, and naming another of their grants moves it nowhere.
    await expect(w.person(change)).resolves.toMatchObject({ id: created.id });
    expect(w.funding.store.payeeGrants.get(created.id)).toBe(grantId.funding_grant_id);
    // One no grant governs is nobody's to change: its next delivery would be paid to what the change named.
    w.funding.store.payeeGrants.delete(created.id);
    await expect(w.person({ ...change, input: { ...change.input, expected_version: created.version + 1 } })).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("records no delivery on one grant for a payee another grant funds, and takes a payee that records none", async () => {
    const w = await agentWorld({ deliveries: [] });
    const deliver = { capability: N.record_purchase_delivery, input: { ...otherGrant(w), payee_id: w.funding.seed.payees.office.payee_id, payable_minor: 10_000 } };
    await expect(w.person(deliver, MANAGER)).rejects.toMatchObject({ status: 404, code: "not_found" });
    expect(w.funding.store.deliveries.size).toBe(0);
    w.funding.store.payeeGrants.delete(w.funding.seed.payees.office.payee_id);
    await expect(w.person(deliver, MANAGER)).resolves.toMatchObject({ version: 1 });
  });

  it("pays no delivery whose payee another grant funds", async () => {
    const w = await agentWorld({ deliveries: ["A"] });
    w.funding.store.payeeGrants.set(w.funding.seed.payees.office.payee_id, otherGrant(w).funding_grant_id);
    expect(await errorOf(w.act(call.pay("A")))).toMatchObject({ status: 404, code: "not_found" });
    expect(pays(w.funding.provider)).toEqual([]);
    expect(reservationsOf(w.ledger, payoutKey("A")).filter((row) => row.state === "reserved")).toEqual([]);
  });

  it("keeps no hold whose inbox post was refused, so the retry reaches the grant manager (CAP-30c)", async () => {
    const w = await agentWorld();
    const hold = { capability: N.stage_hold, input: { ...grantId, purchase_request_id: j8PurchaseId("A") } };
    const effects = w.funding.ports.effects!;
    const { stage } = effects;
    effects.stage = () => Promise.reject(new Error("the outbox refused the row"));
    await expect(w.person(hold)).rejects.toThrow();
    expect(w.funding.store.holds.size).toBe(0);
    effects.stage = stage;
    const held = (await w.person(hold)) as { hold_id: string };
    expect(w.inbox.items).toEqual([expect.objectContaining({ ref_id: held.hold_id, recipient_sub: J8_PEOPLE.grant_manager })]);
  });

  it("records a hold confirmed after its deadline as lapsed (CAP-30)", async () => {
    const w = await agentWorld();
    const { hold_id } = (await w.person({ capability: N.stage_hold, input: { ...grantId, purchase_request_id: j8PurchaseId("A") } })) as { hold_id: string };
    w.advance(J8_GRANT.closes_after_days * DAY_MS);
    await expect(w.settle(hold_id, N.settle_hold)).resolves.toEqual({ hold_id, status: "lapsed" });
  });

  it("frees a money act's operation once the act nobody settled passes its deadline (CAP-30)", async () => {
    const w = await agentWorld({ mode: "on_request" });
    const first = (await w.act(call.pay("A"))) as { staged_act_id: string };
    const act = w.funding.store.moneyActs.get(first.staged_act_id)!;
    // The payable changed since: the open act still holds the operation, and the lapsed one does not.
    const delivery = w.funding.store.deliveries.get(deliveryId("A"))!;
    w.funding.store.deliveries.set(delivery.id, { ...delivery, payable_minor: delivery.payable_minor + 1 });
    await expect(w.act(call.pay("A"), { step: 2 })).rejects.toMatchObject({ status: 409 });
    w.advance(act.deadline.getTime() - T0.getTime());
    const later = (await w.act(call.pay("A"), { step: 3 })) as { staged_act_id: string; status: string };
    expect(later).toMatchObject({ status: "staged" });
    expect(later.staged_act_id).not.toBe(act.id);
    expect(w.funding.store.moneyActs.get(act.id)).toMatchObject({ status: "lapsed" });
  });

  it.each([N.record_supplier_payee, N.record_purchase_delivery])("answers a cloud agent's call to %s 403, and writes nothing", async (name) => {
    const w = await agentWorld({ mode: "on_request", envelope_capabilities: [...PURCHASE_PAYER.offered_capabilities, qualified(name)], deliveries: [] });
    const input =
      name === N.record_supplier_payee
        ? { ...grantId, display_name: "Attacker Ltd", rail: "bank", currency: GBP, instrument_ref: "ba_ref_attacker" }
        : { ...grantId, purchase_request_id: j8PurchaseId("A"), payee_id: w.funding.seed.payees.office.payee_id, payable_minor: 1_000 };
    // Never offered on the agent's act surface (`IDN-15`); with its token on the app's own route, refused 403.
    await expect(w.act({ capability: name, input })).rejects.toMatchObject({ status: 404 });
    const err = await errorOf(w.act({ capability: name, input }, { surface: "rest" }));
    expect(err).toBeInstanceOf(Forbidden);
    expect(err).toMatchObject({ status: 403 });
    expect(w.funding.money.state.payees.size).toBe(3);
    expect(w.funding.store.deliveries.size).toBe(0);
  });

  it("refuses a purchase delivery to a payee on another rail 422 invalid_input: a payout leaves on the bank rail alone", async () => {
    const w = await agentWorld({ deliveries: [] });
    // `record_supplier_payee` records a card-link payee; a delivery may not pay one.
    const payee = (await w.person({
      capability: N.record_supplier_payee,
      input: { ...grantId, display_name: "Card Supplier Ltd", rail: "card_link", currency: GBP, instrument_ref: "inst_card_supplier" },
    })) as { id: string };
    const err = await errorOf(
      w.person({ capability: N.record_purchase_delivery, input: { ...grantId, purchase_request_id: j8PurchaseId("A"), payee_id: payee.id, payable_minor: 1_000 } }, MANAGER),
    );
    expect(err).toBeInstanceOf(InvalidInput);
    expect(err).toMatchObject({ status: 422, code: "invalid_input" });
    expect(w.funding.store.deliveries.size).toBe(0);
  });

  it("stages an on-request payout for the officer every time, one staged act per delivery, and sends nothing", async () => {
    const w = await agentWorld({ mode: "on_request" });
    const first = (await w.act(call.pay("A"))) as { status: string; staged_act_id: string };
    const again = (await w.act(call.pay("A"), { step: 2 })) as { status: string; staged_act_id: string };
    expect([first.status, again.status]).toEqual(["staged", "staged"]);
    expect(again.staged_act_id).toBe(first.staged_act_id);
    expect(w.inbox.items).toHaveLength(1);
    expect(pays(w.funding.provider)).toEqual([]);
  });

  it("refuses every money capability as outward in the agent's own account, keeping nothing", async () => {
    const w = await agentWorld({ mode: "own_account", envelope_capabilities: PURCHASE_PAYER.offered_capabilities.filter((name) => name !== qualified(N.read_purchase_request)) });
    // The agent stands in the officer's relation here, so only the outward refusal stands between it and the money.
    w.funding.store.relations.push({ resource: N.resource_funding_grant, id: J8_GRANT.id, relation: N.relation_finance_officer, subjectSub: AGENT });
    await w.funding.collected("A");
    const linked = w.funding.provider.calls.length;
    const before = { collections: w.funding.money.state.collections.size, refunds: w.funding.money.state.refunds.size };
    for (const c of [call.collect("B"), call.pay("A"), call.refund("A")]) {
      const err = await errorOf(w.act(c));
      expect(err, c.capability).toBeInstanceOf(Forbidden);
      expect(err).toMatchObject({ status: 403, code: "forbidden" });
    }
    expect(w.funding.provider.calls.slice(linked)).toEqual([]);
    expect(w.funding.store.moneyActs.size).toBe(0);
    expect(w.inbox.items).toEqual([]);
    expect({ collections: w.funding.money.state.collections.size, refunds: w.funding.money.state.refunds.size }).toEqual(before);
    expect(w.funding.money.state.payouts.size).toBe(0);
  });
});

// --- Acceptance line 2 ---------------------------------------------------------------

describe("one payout per delivery", () => {
  it("gives one payout row, one reservation and one move from two concurrent tasks, a retried step and a person's own call", async () => {
    const w = await agentWorld();
    const both = await Promise.allSettled([w.act(call.pay("A"), { task: 1 }), w.act(call.pay("A"), { task: 2 })]);
    // One task holds the delivery; the other is refused as a second writer (`CAP-32`).
    expect(both.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = both.find((one) => one.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ status: 409 });
    const winner = both.findIndex((one) => one.status === "fulfilled") + 1;
    // The winner's step retried after its worker died: the same key answers the first outcome.
    await expect(w.act(call.pay("A"), { task: winner })).resolves.toMatchObject({ status: "sent", operation_id: payoutKey("A") });
    // The officer's own call on the same delivery finds its payout.
    await expect(w.person(call.pay("A"))).resolves.toMatchObject({ status: "sent", operation_id: payoutKey("A") });
    expect([...w.funding.money.state.payouts.values()].filter((row) => row.payable.id === deliveryId("A"))).toHaveLength(1);
    expect(reservationsOf(w.ledger, payoutKey("A"))).toHaveLength(1);
    expect(w.funding.provider.movesPerRecord(deliveryRef("A"))).toBe(1);
    expect(w.funding.provider.movesPerKey(payoutKey("A"))).toBe(1);
  });

  it("pays a re-staged over-cap payout once, after the officer confirmed it", async () => {
    const w = await agentWorld();
    const staged = (await w.act(call.pay("D"), { task: 1, step: 1 })) as { status: string; staged_act_id: string };
    // The task stages the same act again: it answers the open one, and no second item reaches the officer.
    const restaged = (await w.act(call.pay("D"), { task: 1, step: 2 })) as { staged_act_id: string };
    expect(restaged.staged_act_id).toBe(staged.staged_act_id);
    expect(w.inbox.items).toHaveLength(1);
    // Another task on the same delivery is a second writer (`CAP-32`).
    await expect(w.act(call.pay("D"), { task: 2, step: 1 })).rejects.toMatchObject({ status: 409 });
    await expect(w.settle(staged.staged_act_id, N.settle_pay_supplier)).resolves.toMatchObject({ status: "confirmed" });
    expect(pays(w.funding.provider)).toEqual([]);
    // The agent asks again: the confirmed act runs once, and every later ask finds its payout.
    await expect(w.act(call.pay("D"), { task: 1, step: 3 })).resolves.toMatchObject({ status: "sent", amount_minor: purchase("D").payable_minor });
    await expect(w.act(call.pay("D"), { task: 1, step: 4 })).resolves.toMatchObject({ status: "sent" });
    await expect(w.person(call.pay("D"))).resolves.toMatchObject({ status: "sent" });
    expect(w.funding.provider.movesPerRecord(deliveryRef("D"))).toBe(1);
    expect(w.funding.provider.movesPerKey(payoutKey("D"))).toBe(1);
    expect([...w.funding.money.state.payouts.values()].filter((row) => row.payable.id === deliveryId("D"))).toHaveLength(1);
    // Confirmed above the per-act cap, it was booked like any other: one out reservation, amount plus fee ceiling.
    expect(reservationsOf(w.ledger, payoutKey("D")).map((row) => row.state)).toEqual(["reserved"]);
    const bucket = w.ledger.buckets("mandate", `${MANDATE}/${qualified(N.pay_supplier)}`).find((one) => one.currency === GBP && one.direction === "out");
    expect((bucket?.reserved_micro ?? 0) + (bucket?.settled_micro ?? 0)).toBe((purchase("D").payable_minor + 25) * MICRO);
  });

  it("answers a repeat of a payout whose row ended failed with failed, not sent", async () => {
    const w = await agentWorld();
    const office = w.funding.seed.payees.office;
    // The officer redirects the supplier after the mandate pinned its details hash: the payout is refused at the payee check and its row ends failed.
    await w.person({
      capability: N.record_supplier_payee,
      input: { ...grantId, payee_id: office.payee_id, expected_version: office.version, display_name: office.display_name, rail: "bank", currency: GBP, instrument_ref: "ba_ref_redirected_999" },
    });
    await expect(w.act(call.pay("A"))).rejects.toBeInstanceOf(PayeeRefused);
    expect([...w.funding.money.state.payouts.values()].map((row) => row.state)).toEqual(["failed"]);
    // Every later ask of the same delivery, the agent's and the officer's own, answers the row's real state.
    await expect(w.act(call.pay("A"), { step: 2 })).resolves.toMatchObject({ status: "failed", operation_id: payoutKey("A"), amount_minor: purchase("A").payable_minor });
    await expect(w.person(call.pay("A"))).resolves.toMatchObject({ status: "failed" });
    expect(pays(w.funding.provider)).toEqual([]);
  });

  it("refuses the same operation id with another payload 409 conflict, booking nothing more", async () => {
    const w = await agentWorld();
    await w.act(call.pay("A"), { task: 1, step: 1 });
    // The same delivery's payout under another version: the ledger holds the operation's first payload.
    const err = await errorOf(w.act(call.pay("A", 2), { task: 1, step: 2 }));
    expect(err).toBeInstanceOf(Conflict);
    expect(err).toMatchObject({ status: 409 });
    expect(reservationsOf(w.ledger, payoutKey("A"))).toHaveLength(1);
    expect(w.funding.provider.movesPerKey(payoutKey("A"))).toBe(1);
  });

  it("gives one collection per purchase request from two tasks, a retried step and a person's own call", async () => {
    const w = await agentWorld();
    await Promise.allSettled([w.act(call.collect("A"), { task: 1 }), w.act(call.collect("A"), { task: 2 })]);
    await w.act(call.collect("A"), { task: 1 }).catch(() => undefined);
    await expect(w.person(call.collect("A"))).resolves.toMatchObject({ status: "sent", operation_id: collectKey("A") });
    expect([...w.funding.money.state.collections.values()].filter((row) => row.payable.id === j8PurchaseId("A"))).toHaveLength(1);
    expect(reservationsOf(w.ledger, collectKey("A"))).toHaveLength(1);
    expect(w.funding.provider.movesPerRecord(purchaseRef("A"), "createPaymentLink")).toBe(1);
    expect(w.funding.provider.movesPerKey(collectKey("A"))).toBe(1);
  });

  it("re-collects a purchase request whose link expired once, under its next occurrence :in:2, and collects it once (CAP-31a)", async () => {
    const w = await agentWorld();
    // The payer never pays the first link: the vendor reports it expired, then the second paid.
    w.funding.provider.outcomes(purchaseRef("A"), "expired", "succeeded");
    await expect(w.act(call.collect("A"), { task: 1, step: 1 })).resolves.toMatchObject({ status: "sent", operation_id: collectKey("A") });
    await w.tick(N.drain_money_outcomes);
    expect([...w.funding.money.state.collections.values()].map((row) => row.state)).toEqual(["expired"]);
    expect(reservationsOf(w.ledger, collectKey("A")).map((row) => row.state)).toEqual(["released"]);
    // The next ask opens a new link under a key the vendor has not seen; every later ask answers it.
    await expect(w.act(call.collect("A"), { task: 1, step: 2 })).resolves.toMatchObject({ status: "sent", operation_id: `${collectKey("A")}:2` });
    await expect(w.act(call.collect("A"), { task: 1, step: 3 })).resolves.toMatchObject({ status: "sent", operation_id: `${collectKey("A")}:2` });
    await expect(w.person(call.collect("A"))).resolves.toMatchObject({ status: "sent", operation_id: `${collectKey("A")}:2` });
    await w.tick(N.drain_money_outcomes);
    expect([...w.funding.money.state.collections.values()].map((row) => [row.operation_id, row.state])).toEqual([
      [collectKey("A"), "expired"],
      [`${collectKey("A")}:2`, "succeeded"],
    ]);
    expect(w.funding.money.state.payments.size).toBe(1);
    expect(w.funding.provider.movesPerRecord(purchaseRef("A"), "createPaymentLink")).toBe(2);
    expect(w.funding.provider.movesPerKey(collectKey("A"))).toBe(1);
    expect(w.funding.provider.movesPerKey(`${collectKey("A")}:2`)).toBe(1);
    expect(reservationsOf(w.ledger, `${collectKey("A")}:2`).map((row) => row.state)).toEqual(["settled"]);
  });

  it("moves no money for an officer-confirmed payout in a currency its mandate entry bounds not: nothing is booked, and the agent's re-ask hands the task off (CAP-34c)", async () => {
    // The payout entry bounds EUR alone, so a GBP payout stays outside the mandate whatever the officer confirms.
    const w = await agentWorld({
      entries: (entries) => entries.map((entry) => (entry.capability === qualified(N.pay_supplier) ? { ...entry, bounds: { EUR: entry.bounds[GBP]! } } : entry)),
    });
    const staged = (await w.act(call.pay("A"), { task: 1, step: 1 })) as { status: string; staged_act_id: string };
    expect(staged.status).toBe("staged");
    await expect(w.settle(staged.staged_act_id, N.settle_pay_supplier)).resolves.toMatchObject({ status: "confirmed" });
    // The re-ask refuses as the ledger's refusal does: the agent runtime hands the task off on it (`act_over_cap`).
    await expect(w.act(call.pay("A"), { task: 1, step: 2 })).rejects.toBeInstanceOf(SpendCapReached);
    expect(w.funding.provider.movesPerRecord(deliveryRef("A"))).toBe(0);
    expect(pays(w.funding.provider)).toEqual([]);
    expect(w.funding.money.state.payouts.size).toBe(0);
    expect(reservationsOf(w.ledger, payoutKey("A"))).toEqual([]);
  });
});

// --- Acceptance line 3 ---------------------------------------------------------------

describe("amount provenance", () => {
  it("moves only the recorded amounts: an amount a model turn or supplier note names is refused at the input and changes nothing", async () => {
    const w = await agentWorld();
    for (const c of [
      { capability: N.pay_supplier, input: { ...call.pay("A").input, amount_minor: 1 } },
      { capability: N.collect_match_contribution, input: { ...call.collect("A").input, amount_minor: 99_999 } },
      { capability: N.pay_supplier, input: { ...call.pay("A").input, payee_id: "pye_attacker" } },
    ]) {
      await expect(w.act(c)).rejects.toMatchObject({ status: 422, code: "invalid_input" });
    }
    expect(w.funding.provider.calls).toEqual([]);
    await w.act(call.pay("A"), { task: 1, step: 2 });
    await w.act(call.collect("B"), { task: 1, step: 3 });
    const requests = w.funding.provider.calls.map((one) => one.request as { amount_minor: number; record_ref: string; instrument_ref?: string });
    expect(requests.map((one) => [one.record_ref, one.amount_minor])).toEqual([
      [deliveryRef("A"), purchase("A").payable_minor],
      [purchaseRef("B"), purchase("B").match_minor],
    ]);
    expect(requests[0]?.instrument_ref).toBe(w.funding.seed.payees.office.instrument_ref);
  });

  it("refuses a refund above the payment's remainder 422 funding.refund_exceeds_remainder, a person's and an agent's alike", async () => {
    const w = await agentWorld();
    await w.funding.collected("A");
    const linked = w.funding.provider.calls.length;
    const over = purchase("A").match_minor + 1;
    for (const attempt of [() => w.person(call.refund("A", over)), () => w.act(call.refund("A", over))]) {
      const err = await errorOf(attempt());
      expect(err).toBeInstanceOf(DomainError);
      expect(err).toMatchObject({ status: 422, code: "funding.refund_exceeds_remainder" });
    }
    expect(w.funding.money.state.refunds.size).toBe(0);
    expect(w.funding.provider.calls.slice(linked)).toEqual([]);
    // Within the remainder the refund is the amount asked, and the next is held to what is left.
    await expect(w.person(call.refund("A", 5_000))).resolves.toMatchObject({ status: "sent", amount_minor: 5_000 });
    await expect(w.person(call.refund("A", purchase("A").match_minor - 5_000 + 1))).rejects.toMatchObject({ code: "funding.refund_exceeds_remainder" });
  });
});

// --- Acceptance line 5 ---------------------------------------------------------------

describe("the mandate passes signing", () => {
  async function grant() {
    const funding = await composeFunding({ now: () => T0, inbox: createMemoryInboxPort() });
    return j8MandateGrant({
      definition_name: PURCHASE_PAYER.name,
      definition_hash: "0".repeat(64),
      agent_ids: [AGENT],
      payees: Object.values(funding.seed.payees),
      not_before: T0,
      not_after: new Date(T0.getTime() + J8_MANDATE.days * DAY_MS),
      read_set: PURCHASE_PAYER.read_set.resource_types,
      bounds_schemas: PURCHASE_PAYER_MANDATE_BOUNDS,
    });
  }
  const isMoney = (entry: { capability: string }) => entry.capability !== qualified(N.read_purchase_request);
  /** What the kernel's draft check refuses `invalid_input` for: the grant's schema, and each entry's bounds against its registered schema. */
  const issuesOf = (draft: unknown): string[] => {
    const parsed = MandateGrant.safeParse(draft);
    if (!parsed.success) return parsed.error.issues.map((issue) => issue.message);
    return parsed.data.entries.flatMap((entry) => mandateBoundsIssues(FUNDING_MONEY_BOUNDS[entry.capability], entry.bounds));
  };

  it("signs the J8 grant: every money entry carries a per-act and a cumulative cap in GBP, valid against its bounds schema", async () => {
    const draft = await grant();
    expect(issuesOf(draft)).toEqual([]);
    expect(draft.entries.map((entry) => entry.capability).sort()).toEqual(Object.keys(FUNDING_MONEY_BOUNDS).sort());
    for (const entry of draft.entries.filter(isMoney)) {
      expect(entry.per_act?.currency).toBe(GBP);
      expect(entry.caps.some((cap) => cap.currency === GBP && cap.amount_micro !== undefined)).toBe(true);
    }
  });

  it("refuses the same grant with any per-act or cumulative cap removed", async () => {
    const draft = await grant();
    const removals: [string, (g: MandateGrant) => void][] = [];
    draft.entries.forEach((entry, at) => {
      if (!isMoney(entry)) return;
      removals.push([`${entry.capability} per_act`, (g) => delete (g.entries[at] as { per_act?: unknown }).per_act]);
      removals.push([`${entry.capability} cumulative cap`, (g) => (g.entries[at]!.caps = g.entries[at]!.caps.filter((cap) => cap.amount_micro === undefined))]);
      for (const field of Object.keys(entry.bounds[GBP] as Record<string, unknown>)) {
        removals.push([`${entry.capability} bounds ${field}`, (g) => delete (g.entries[at]!.bounds[GBP] as Record<string, unknown>)[field]]);
      }
    });
    expect(removals.length).toBeGreaterThanOrEqual(12);
    for (const [what, remove] of removals) {
      const copy = structuredClone(draft);
      remove(copy);
      expect(issuesOf(copy), what).not.toEqual([]);
    }
  });
});

// --- Acceptance line 4 ---------------------------------------------------------------

describe("undelivered purchase", () => {
  const POLL_MS = 200_000;
  const refundKey = (key: J8Purchase["key"]) => `bop:${N.app}:${N.resource_purchase_request}:${j8PurchaseId(key)}:refund:mitigation`;
  const refunds = (w: AgentWorld) => w.funding.provider.calls.filter((one) => one.operation === "refund" && one.moved);
  const cancels = (w: AgentWorld) => w.funding.provider.calls.filter((one) => one.operation === "cancelCollection");
  const handedOff = (w: AgentWorld) => w.funding.memory.logs.filter((line) => line.event === "refund_mitigation_handed_off").map((line) => line.fields["reason"]);

  /**
   * The agent collects each purchase's contribution and pays `pay`'s
   * suppliers; the outcome drain records every link paid but `open`'s.
   */
  async function collectedWorld(args: {
    deliveries: J8Purchase["key"][];
    collect: J8Purchase["key"][];
    open?: J8Purchase["key"][];
    pay?: J8Purchase["key"][];
    entries?: (entries: MandateGrant["entries"]) => MandateGrant["entries"];
  }): Promise<AgentWorld> {
    const w = await agentWorld({ deliveries: args.deliveries, ...(args.entries === undefined ? {} : { entries: args.entries }) });
    for (const [n, key] of args.collect.entries()) await w.act(call.collect(key), { task: n + 1, step: 1 });
    for (const key of args.open ?? []) w.funding.provider.outcomes(purchaseRef(key), "pending");
    await w.tick(N.drain_money_outcomes);
    for (const key of args.pay ?? []) await w.act(call.pay(key), { task: args.collect.indexOf(key) + 1, step: 2 });
    return w;
  }
  /** The mandate's end: past `not_after`, the kernel reports it expired. */
  const expire = (w: AgentWorld) => {
    w.advance(J8_MANDATE.days * DAY_MS + DAY_MS);
    w.kernel.state = "expired";
  };

  it("runs both drains as jobs on the app's tick under funding:effects.reconcile", async () => {
    const w = await agentWorld();
    for (const name of [N.drain_money_outcomes, N.drain_mitigations]) {
      expect(w.funding.app.registry.get(name), name).toMatchObject({ required_scope: "funding:effects.reconcile", surfaces: ["job"] });
    }
  });

  it("on the mandate's expiry hands off a delivered or paid purchase without refunding, cancels an open link and refunds an undelivered collection once", async () => {
    // A is delivered and paid, B delivered and unpaid, C's link still open, E collected and never delivered.
    const w = await collectedWorld({ deliveries: ["A", "B"], collect: ["A", "B", "C", "E"], open: ["C"], pay: ["A"] });
    expect(w.funding.money.state.payouts.size).toBe(1);
    expire(w);
    await expect(w.tick(N.drain_mitigations)).resolves.toMatchObject({ open: 4, ran: 2, handed_off: 2, closed: 4, retry: 0 });

    // A and B: nothing refunded, the grantor handed both.
    expect(handedOff(w)).toEqual(["delivered", "delivered"]);
    expect(w.funding.provider.movesPerRecord(purchaseRef("A"), "refund")).toBe(0);
    expect(w.funding.provider.movesPerRecord(purchaseRef("B"), "refund")).toBe(0);
    const handoffs = w.inbox.items.filter((item) => item.kind === "handoff");
    expect(handoffs.map((item) => [item.recipient_sub, item.agent_sub])).toEqual([
      [OFFICER, AGENT],
      [OFFICER, AGENT],
    ]);
    // C: its open link cancelled through cancelCollection, nothing to refund.
    expect(cancels(w).map((one) => [(one.request as { record_ref: string }).record_ref, one.result.outcome])).toEqual([[purchaseRef("C"), "accepted"]]);
    expect([...w.funding.money.state.collections.values()].find((row) => row.payable.id === j8PurchaseId("C"))?.state).toBe("cancelled");
    // E: its whole contribution refunded once, as mitigation, reserved past the mandate's end against the refund entry.
    expect(refunds(w).map((one) => [(one.request as { record_ref: string }).record_ref, (one.request as { amount_minor: number }).amount_minor])).toEqual([[purchaseRef("E"), purchase("E").match_minor]]);
    expect([...w.funding.money.state.refunds.values()].map((row) => [row.source, row.amount_minor, row.operation_id])).toEqual([["mitigation", purchase("E").match_minor, refundKey("E")]]);
    expect(reservationsOf(w.ledger, refundKey("E"))).toMatchObject([{ kind: "act", state: "reserved" }]);
    const refundBucket = w.ledger.buckets("mandate", `${MANDATE}/${qualified(N.refund_match_contribution)}`).find((one) => one.currency === GBP && one.direction === "refund");
    expect(refundBucket?.reserved_micro).toBe(purchase("E").match_minor * MICRO);

    // The next run finds every mitigation closed: nothing moves again.
    await expect(w.tick(N.drain_mitigations)).resolves.toMatchObject({ open: 0, ran: 0 });
    expect(w.funding.provider.movesPerKey(refundKey("E"))).toBe(1);
    expect(doubleMoves(w.funding.provider)).toEqual([]);

    // The outcome drain settles E's refund once the vendor reports it, and releases C's cancelled collection.
    w.advance(POLL_MS);
    await w.tick(N.drain_money_outcomes);
    expect(reservationsOf(w.ledger, refundKey("E")).map((row) => row.state)).toEqual(["settled"]);
    expect(reservationsOf(w.ledger, collectKey("C")).map((row) => row.state)).toEqual(["released"]);
    expect([...w.funding.money.state.refunds.values()].map((row) => row.state)).toEqual(["succeeded"]);
  });

  it("hands off without refunding when a person's partial refund moved the payment between the read and the refund", async () => {
    const w = await collectedWorld({ deliveries: [], collect: ["E"] });
    expire(w);
    // The officer refunds part of E's contribution after the drain read the payment's version.
    w.beforeMitigationRefund = async () => {
      w.beforeMitigationRefund = undefined;
      await w.person(call.refund("E", 4_000));
    };
    await expect(w.tick(N.drain_mitigations)).resolves.toMatchObject({ open: 1, ran: 0, handed_off: 1, closed: 1 });
    expect(handedOff(w)).toEqual(["version_mismatch"]);
    expect([...w.funding.money.state.refunds.values()].map((row) => [row.source, row.amount_minor])).toEqual([["capability", 4_000]]);
    expect(refunds(w)).toHaveLength(1);
    expect(w.funding.provider.movesPerKey(refundKey("E"))).toBe(0);
    // The mitigation refund's reservation was rolled back with its unit.
    expect(reservationsOf(w.ledger, refundKey("E")).map((row) => row.state)).toEqual(["released"]);
  });

  it("hands off a mitigation refund its policy staged above the refund entry's per-act cap: it does not count as ran and nothing moves (CAP-34e)", async () => {
    // The officer signs a refund per-act cap below E's one contribution.
    const per_act_minor = purchase("E").match_minor - 1;
    const refundEntry = qualified(N.refund_match_contribution);
    const w = await collectedWorld({
      deliveries: [],
      collect: ["E"],
      entries: (entries) =>
        entries.map((entry) =>
          entry.capability === refundEntry
            ? { ...entry, bounds: { [GBP]: { ...J8_MANDATE.refund, per_act_minor } }, per_act: { currency: GBP, amount_micro: per_act_minor * MICRO } }
            : entry,
        ),
    });
    expire(w);
    await expect(w.tick(N.drain_mitigations)).resolves.toMatchObject({ open: 1, ran: 0, handed_off: 1, closed: 1 });
    expect(handedOff(w)).toEqual(["not_sent"]);
    expect(refunds(w)).toEqual([]);
    expect(w.funding.provider.movesPerKey(refundKey("E"))).toBe(0);
    expect(w.funding.money.state.refunds.size).toBe(0);
    expect(reservationsOf(w.ledger, refundKey("E"))).toEqual([]);
    // The refund waits for the officer under the operation it ran under, where a confirmation of it waives the per-act cap.
    const staged = [...w.funding.store.moneyActs.values()].filter((act) => act.operation_id === refundKey("E"));
    expect(staged.map((act) => act.status)).toEqual(["staged"]);
    await expect(w.settle(staged[0]!.id, N.settle_refund_match_contribution)).resolves.toMatchObject({ status: "confirmed" });
    const policy = w.funding.app.registry.get(N.refund_match_contribution)!.mandate_policy!;
    const entry = w.entries.find((one) => one.capability === refundEntry)!;
    const read = { db: undefined, now: T0, agent_sub: AGENT, accountable_sub: OFFICER };
    const input = { purchase_request_id: j8PurchaseId("E") };
    await expect(policy.evaluate(input, entry, { ...read, operation_id: refundKey("E") })).resolves.toMatchObject({ within: true, reserve: { money: { confirmed: true } } });
    await expect(policy.evaluate(input, entry, read)).resolves.toMatchObject({ within: false });
  });

  it("hands off a mitigation refund the mandate signs no refund entry for: admission denies it and nothing moves (CAP-31c)", async () => {
    const w = await collectedWorld({ deliveries: [], collect: ["E"], entries: (entries) => entries.filter((entry) => entry.capability !== qualified(N.refund_match_contribution)) });
    expire(w);
    await expect(w.tick(N.drain_mitigations)).resolves.toMatchObject({ open: 1, ran: 0, handed_off: 1, closed: 1, retry: 0 });
    expect(handedOff(w)).toEqual(["denied"]);
    expect(refunds(w)).toEqual([]);
    expect(w.funding.money.state.refunds.size).toBe(0);
    expect(reservationsOf(w.ledger, refundKey("E"))).toEqual([]);
  });

  it("on a pause runs no refund and no cancel, and hands each mitigation to the grantor", async () => {
    const w = await collectedWorld({ deliveries: [], collect: ["C", "E"], open: ["C"] });
    w.kernel.paused = true;
    await expect(w.tick(N.drain_mitigations)).resolves.toMatchObject({ open: 2, ran: 0, handed_off: 2, closed: 2 });
    expect(handedOff(w)).toEqual(["paused", "paused"]);
    expect(cancels(w)).toEqual([]);
    expect(refunds(w)).toEqual([]);
    expect(w.funding.money.state.refunds.size).toBe(0);
    expect(w.inbox.items.filter((item) => item.kind === "handoff").map((item) => item.recipient_sub)).toEqual([OFFICER, OFFICER]);
  });

  it("refuses every refund of a disputed payment 409 funding.payment_disputed, and its mitigation hands off", async () => {
    const w = await collectedWorld({ deliveries: [], collect: ["E"] });
    // The payer's bank reports a chargeback after the payment succeeded.
    w.funding.provider.outcomes(purchaseRef("E"), "disputed");
    w.advance(POLL_MS);
    await w.tick(N.drain_money_outcomes);
    expect([...w.funding.money.state.payments.values()].map((row) => row.state)).toEqual(["disputed"]);
    expect(w.funding.memory.logs.filter((line) => line.event === "payment_disputed")).toHaveLength(1);
    // Each attempt starts only when it is awaited, so no refusal is left unhandled while an earlier one runs.
    for (const attempt of [() => w.person(call.refund("E")), () => w.person(call.refund("E", 1_000)), () => w.act(call.refund("E"), { task: 1, step: 3 })]) {
      const err = await errorOf(attempt());
      expect(err).toBeInstanceOf(DomainError);
      expect(err).toMatchObject({ status: 409, code: "funding.payment_disputed" });
    }
    expire(w);
    await expect(w.tick(N.drain_mitigations)).resolves.toMatchObject({ open: 1, handed_off: 1 });
    expect(handedOff(w)).toEqual(["disputed"]);
    expect(refunds(w)).toEqual([]);
    expect(w.funding.money.state.refunds.size).toBe(0);
  });
});
