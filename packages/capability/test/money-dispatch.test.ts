/**
 * The money guards no capability can skip (`CAP-34`, `CAP-31a`, `CAP-30g`,
 * `SEC-34a`, `SEC-21e`): a dispatch to `payments` from a capability that
 * declares no `money_movement` throws at staging and rolls back; a money
 * capability's business operation id is keyed on its payable record, the
 * same for a person and a cloud agent; a policy booking another direction is
 * refused; and the payee check refuses a payout terminally before dispatch,
 * at step 7b and in the held-effect drain.
 */
import { describe, expect, it } from "vitest";
import {
  Conflict,
  InternalError,
  PayeeRefused,
  Registry,
  createHeldEffectDrain,
  createInvoker,
  createMemoryHeldEffectStore,
  createMemoryMoneyStore,
  createMoneyChecks,
  payeeDetailsHash,
} from "../src/index.js";
import type {
  AgentLedger,
  AgentReserveInput,
  Capability,
  CapabilityRuntimePorts,
  DomainHandles,
  EnvelopeIntrospection,
  InvocationContext,
  MemoryMoneyStore,
  PayeeWrite,
} from "../src/index.js";
import { captureLogger, createMemoryEffects } from "../src/testing.js";
import type { CaptureLogger } from "../src/testing.js";
import { AGENT_SUB, ENVELOPE_ID, introspection, memoryEnvelope, memoryInbox } from "./agent-dispatch-helpers.js";
import type { MemoryEnvelope, MemoryInbox } from "./agent-dispatch-helpers.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";
import { collectContribution, moneyPolicy, paySupplier, refundContribution } from "./money-fixture.js";

const GRANTOR = "usr_grantor";
const SUPPLIER: PayeeWrite = { display_name: "Supplier One", rail: "bank", currency: "GBP", instrument_ref: "ba_ref_001", details_hash: "" };
const DELIVERY = { type: "funding.purchase_delivery", id: "dlv_1" } as const;
const PURCHASE = { type: "funding.purchase_request", id: "pr_1" } as const;
/** Money capabilities bind no REST route here, so a call arrives on `mcp`. */
const MCP = { ...meta, surface: "mcp" as const };

const unused = (): never => {
  throw new Error("not used by this suite");
};

const SCOPES = ["crm:firm.create", "funding:money.move"];
const personContext = () => testContext({ scopes: SCOPES });
const agentContext = () =>
  testContext({ scopes: SCOPES, principal: { sub: AGENT_SUB, type: "agent" }, acting_for: { sub: GRANTOR, type: "user" }, envelope_id: ENVELOPE_ID });

function mandated(snapshot: string, overrides: Partial<EnvelopeIntrospection> = {}): EnvelopeIntrospection {
  const entry = (capability: string) => ({
    capability: `crm.${capability}`,
    bounds: { per_act_minor: 100_000 },
    targets: [{ resource_type: "funding.payee", id: "pye_1", snapshot_sha256: snapshot }],
    slots: [],
    mitigation: [],
  });
  return introspection({
    mode: "mandated",
    authority_id: "mdt_01",
    requester_sub: GRANTOR,
    accountable_sub: GRANTOR,
    accountable_roles: ["funding.finance_officer"],
    requester_roles: ["funding.finance_officer"],
    required_roles: ["funding.finance_officer"],
    capabilities: ["crm.pay_supplier", "crm.collect_contribution", "crm.refund_contribution"],
    read_set: { resource_types: ["funding.purchase_delivery", "funding.purchase_request"], data_classes: ["internal"] },
    entries: [entry("pay_supplier"), entry("collect_contribution"), entry("refund_contribution")],
    mandate: { id: "mdt_01", state: "active", not_before: 0, not_after: 4_102_444_800 },
    ...overrides,
  });
}

interface World {
  ports: CapabilityRuntimePorts;
  registry: Registry;
  store: MemoryMoneyStore;
  logger: CaptureLogger;
  effects: ReturnType<typeof createMemoryEffects>;
  envelope: MemoryEnvelope;
  inbox: MemoryInbox;
  held: ReturnType<typeof createMemoryHeldEffectStore>;
  reserves: AgentReserveInput[];
  /** Each release the ledger took: `held:<id>` keeps the reservation indeterminate, `<id>` frees it. */
  releases: string[];
  money: ReturnType<typeof createMoneyChecks>;
  handles: DomainHandles;
  inUnit<T>(work: (tx: { handle: unknown }) => Promise<T>): Promise<T>;
  invoke(cap: { readonly name: string }, input: unknown, ctx?: ReturnType<typeof testContext>, key?: string): Promise<unknown>;
}

async function world(options: { snapshot?: string; send?: () => Promise<void> } = {}): Promise<World> {
  const logger = captureLogger();
  const store = createMemoryMoneyStore({ logger });
  const signed = await payeeDetailsHash(SUPPLIER);
  const envelope = memoryEnvelope(mandated(options.snapshot ?? signed));
  const inbox = memoryInbox();
  const held = createMemoryHeldEffectStore();
  const effects = createMemoryEffects(options.send === undefined ? {} : { send: options.send });
  const reserves: AgentReserveInput[] = [];
  const releases: string[] = [];
  const ledger = {
    reserve: async (input: AgentReserveInput) => {
      reserves.push(input);
      return { ok: true, reservation_id: `rsv_${String(reserves.length)}` };
    },
    settle: async () => undefined,
    release: async (args: { reservation_id: string; indeterminate?: boolean }) => {
      releases.push(args.indeterminate === true ? `held:${args.reservation_id}` : args.reservation_id);
    },
  } as unknown as AgentLedger;
  const { ports } = testPorts({ effects, logger, agent_authority: { envelope, ledger, inbox, token: { exchange: unused }, held_effects: held } });
  const handles = ports.handles!;
  const registry = new Registry();
  const money = createMoneyChecks({ app: "crm", store, handles, domain: "funding", registry, logger });
  const inUnit = async <T>(work: (tx: { handle: unknown }) => Promise<T>): Promise<T> => {
    const unit = await handles.begin({ domain: "funding", read_only: false });
    const result = await work(unit);
    await unit.commit();
    return result;
  };
  await inUnit(async (tx) => {
    const recorded = await store.recordPayee(tx, { payee_id: "pye_1", write: { ...SUPPLIER, details_hash: signed } });
    if (recorded === "duplicate") throw new Error("duplicate payee");
  });
  return {
    ports,
    registry,
    store,
    logger,
    effects,
    envelope,
    inbox,
    held,
    reserves,
    releases,
    money,
    handles,
    inUnit,
    invoke: (cap, input, ctx = personContext(), key) =>
      createInvoker(ports, { registry, money })(registry.get(cap.name)!, input, ctx, key === undefined ? MCP : { ...MCP, idempotency_key: key }),
  };
}

/** A payout handler: records the payout to the delivery's payee and stages its payment effect under its own operation id. */
function payoutHandler(w: () => World) {
  return async (input: { delivery_id: string }, ctx: InvocationContext) => {
    const operation_id = ctx.money_operation_id!;
    const tx = { handle: ctx.db };
    const payee = await w().store.payee(tx, "pye_1");
    const payout = await w().store.recordPayout(tx, {
      payout_id: `po_${input.delivery_id}`,
      payable: { ...DELIVERY, id: input.delivery_id },
      payee_id: "pye_1",
      operation_id,
      amount_minor: 1_000,
      currency: payee!.currency,
    });
    if (typeof payout === "string") throw new Conflict(payout, "The delivery has a payout.");
    await ctx.dispatch({ provider: "payments", target: `${DELIVERY.type}:${input.delivery_id}`, idempotency_key: operation_id });
    return { operation_id };
  };
}

describe("a dispatch to payments from an undeclared capability (CAP-34)", () => {
  it("throws at staging, rolls back, answers 500 internal and logs money_effect_undeclared, even when the handler catches it", async () => {
    let w!: World;
    w = await world();
    const cap = w.registry.define(
      descriptor({
        handler: async (_input: unknown, ctx: InvocationContext) => {
          await w.store.openCollection({ handle: ctx.db }, {
            collection_id: "col_1",
            payable: PURCHASE,
            operation_id: "bop:crm:funding.purchase_request:pr_1:in",
            amount_minor: 1_000,
            currency: "GBP",
            expires_at: new Date("2026-12-01T00:00:00Z"),
          });
          await ctx.dispatch({ provider: "payments", target: "funding.purchase_request:pr_1", idempotency_key: "k_1" }).catch(() => undefined);
          return { firm: { id: "frm_01", name: "Northwind" } };
        },
      }),
    );
    const err = await createInvoker(w.ports, { registry: w.registry, money: w.money })(cap, { name: "Northwind" }, personContext(), meta).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InternalError);
    expect(err).toMatchObject({ code: "internal_error", status: 500 });
    expect(w.store.state.collections.size).toBe(0);
    expect(w.effects.staged).toEqual([]);
    expect(w.effects.sent).toEqual([]);
    w.logger.expectEvent("money_effect_undeclared", { capability: "create_firm", provider: "payments", reason: "undeclared" });
  });

  it("refuses a money capability's payment effect under another key or record", async () => {
    let w!: World;
    w = await world();
    w.registry.define(
      paySupplier({
        handler: async (input: { delivery_id: string }, ctx: InvocationContext) => {
          await ctx.dispatch({ provider: "payments", target: `${DELIVERY.type}:${input.delivery_id}`, idempotency_key: "a_fresh_key" });
          return { operation_id: "" };
        },
      } as Partial<Capability>),
    );
    await expect(w.invoke(paySupplier(), { delivery_id: "dlv_1", expected_version: 1 })).rejects.toBeInstanceOf(InternalError);
    w.logger.expectEvent("money_effect_undeclared", { reason: "key_mismatch" });
  });

  it("refuses at boot a registry holding a money capability with no money checks wired", async () => {
    const w = await world();
    w.registry.define(paySupplier());
    expect(() => createInvoker(w.ports, { registry: w.registry })).toThrow(/pay_supplier needs the app's money checks \(options\.money, CAP-34\)/);
  });
});

describe("the business operation id is keyed on the payable record (CAP-31a)", () => {
  it("is bop:<app>:<resource_type>:<record_id>:<direction> for a person's call and a cloud agent's, and the ledger books it", async () => {
    const w = await world();
    const collect = w.registry.define(collectContribution());
    w.registry.define(refundContribution());
    const id = "bop:crm:funding.purchase_request:pr_1:in";
    await expect(w.invoke(collect, { purchase_request_id: "pr_1", expected_version: 1 })).resolves.toEqual({ operation_id: id });
    await expect(w.invoke(collect, { purchase_request_id: "pr_1", expected_version: 1 }, agentContext(), "bop:tsk_01:3:0")).resolves.toEqual({
      operation_id: id,
    });
    // Another task's step on the same record books the same operation, whatever its own key.
    await expect(w.invoke(collect, { purchase_request_id: "pr_1", expected_version: 1 }, agentContext(), "bop:tsk_02:1:0")).resolves.toEqual({
      operation_id: id,
    });
    expect(w.reserves.map((one) => (one as { operation_id?: string }).operation_id)).toEqual([id, id]);
  });

  it("gives a refund its occurrence: one past the payment's capability refunds, and mitigation for the mitigation refund", async () => {
    const w = await world();
    const payment = await w.inUnit(async (tx) => {
      const opened = await w.store.openCollection(tx, {
        collection_id: "col_1",
        payable: PURCHASE,
        operation_id: "bop:crm:funding.purchase_request:pr_1:in",
        amount_minor: 5_000,
        currency: "GBP",
        expires_at: new Date("2026-12-01T00:00:00Z"),
      });
      if (opened === "duplicate") throw new Error("duplicate");
      const paid = await w.store.recordCollected(tx, { collection_id: "col_1", payment_id: "pay_1", collected_minor: 5_000, currency: "GBP" });
      if (typeof paid === "string") throw new Error(paid);
      return paid;
    });
    const refund = refundContribution().money_movement!;
    const idOf = (mitigation = false) => w.inUnit((tx) => w.money.operationId({ movement: refund, payable: PURCHASE, db: tx.handle, mitigation }));
    await expect(idOf()).resolves.toBe("bop:crm:funding.purchase_request:pr_1:refund:1");
    await w.inUnit((tx) =>
      w.store.recordRefund(tx, { refund_id: "rf_1", payment_id: payment.payment_id, operation_id: "bop:crm:funding.purchase_request:pr_1:refund:1", amount_minor: 1_000, source: "capability" }),
    );
    await expect(idOf()).resolves.toBe("bop:crm:funding.purchase_request:pr_1:refund:2");
    await expect(idOf(true)).resolves.toBe("bop:crm:funding.purchase_request:pr_1:refund:mitigation");
  });

  it("refuses a second staging for a record with an open staged act, 409 conflict (SEC-21e)", async () => {
    let w!: World;
    w = await world();
    // The app's staged acts, keyed on the record-keyed operation id: an open one stays what its confirmer was shown.
    const staged = new Map<string, string>();
    w.registry.define(
      paySupplier({
        handler: async (input: { delivery_id: string; expected_version: number }, ctx: InvocationContext) => {
          const id = ctx.money_operation_id!;
          const payload = JSON.stringify(input);
          const open = staged.get(id);
          if (open !== undefined && open !== payload) throw new Conflict("staged_act_open", "Another version of this act is staged and still open.");
          staged.set(id, payload);
          return { operation_id: id };
        },
      } as Partial<Capability>),
    );
    await w.invoke(paySupplier(), { delivery_id: "dlv_1", expected_version: 1 }, agentContext(), "bop:tsk_01:1:0");
    const second = await w.invoke(paySupplier(), { delivery_id: "dlv_1", expected_version: 2 }, agentContext(), "bop:tsk_02:1:0").catch((e: unknown) => e);
    expect(second).toBeInstanceOf(Conflict);
    expect(second).toMatchObject({ status: 409 });
    expect([...staged.keys()]).toEqual(["bop:crm:funding.purchase_delivery:dlv_1:out"]);
  });

  it("refuses a mandate_policy that books another direction than its money_movement", async () => {
    const w = await world();
    w.registry.define(collectContribution({ mandate_policy: moneyPolicy("out") }));
    await expect(w.invoke(collectContribution(), { purchase_request_id: "pr_1", expected_version: 1 }, agentContext(), "bop:tsk_01:1:0")).rejects.toBeInstanceOf(
      InternalError,
    );
    expect(w.reserves).toEqual([]);
    w.logger.expectEvent("money_effect_undeclared", { capability: "collect_contribution", reason: "policy_direction" });
  });
});

describe("the pre-dispatch payee check (CAP-30g, SEC-34a)", () => {
  async function payoutWorld(options: { snapshot?: string; afterStaging?: (w: World) => void } = {}): Promise<World> {
    let w!: World;
    w = await world(options);
    const pay = payoutHandler(() => w);
    w.registry.define(
      paySupplier({
        handler: async (input: { delivery_id: string }, ctx: InvocationContext) => {
          const out = await pay(input, ctx);
          options.afterStaging?.(w);
          return out;
        },
      } as Partial<Capability>),
    );
    return w;
  }

  it("sends a payout whose payee matches the mandate's snapshot", async () => {
    const w = await payoutWorld();
    await w.invoke(paySupplier(), { delivery_id: "dlv_1", expected_version: 1 }, agentContext(), "bop:tsk_01:1:0");
    expect(w.effects.sent).toEqual([{ provider: "payments", target: "funding.purchase_delivery:dlv_1", idempotency_key: "bop:crm:funding.purchase_delivery:dlv_1:out" }]);
  });

  it("refuses terminally a payee whose hash differs from the mandate snapshot: failed, never held, the task hands off", async () => {
    const w = await payoutWorld({ snapshot: "0".repeat(64) });
    const err = await w.invoke(paySupplier(), { delivery_id: "dlv_1", expected_version: 1 }, agentContext(), "bop:tsk_01:1:0").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PayeeRefused);
    expect(err).toMatchObject({ status: 409, reason: "payee_snapshot_mismatch" });
    expect(w.effects.sent).toEqual([]);
    expect(w.effects.outcomes.map((o) => o.outcome)).toEqual(["failed"]);
    // Never held, so no drain re-checks it.
    expect(w.held.rows).toEqual([]);
    w.logger.expectEvent("payout_held_payee_mismatch", {
      capability: "pay_supplier",
      provider: "payments",
      operation_id: "bop:crm:funding.purchase_delivery:dlv_1:out",
      reason: "payee_snapshot_mismatch",
    });
  });

  it("refuses terminally a payout whose currency differs from its payee's", async () => {
    let w!: World;
    w = await payoutWorld();
    const effects = w.effects;
    // The payee's currency changes after the payout was recorded, before it is sent.
    w.registry.define(
      paySupplier({
        name: "pay_supplier_then_change",
        audit_action: "funding.pay_supplier_then_change",
        handler: async (input: { delivery_id: string }, ctx: InvocationContext) => {
          const out = await payoutHandler(() => w)(input, ctx);
          await w.store.updatePayee({ handle: ctx.db }, { payee_id: "pye_1", expected_version: 1, write: { ...SUPPLIER, currency: "EUR", details_hash: await payeeDetailsHash(SUPPLIER) } });
          return out;
        },
      } as Partial<Capability>),
    );
    const err = await w.invoke(w.registry.get("pay_supplier_then_change")!, { delivery_id: "dlv_1", expected_version: 1 }).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: "currency_mismatch" });
    expect(effects.sent).toEqual([]);
    w.logger.expectEvent("payout_held_payee_mismatch", { reason: "currency_mismatch" });
  });

  it("refuses a held payout terminally in the drain, posts the inbox item at once and releases its reservation", async () => {
    // The kernel goes down after admission: at step 7b the payout is held, not checked.
    const w = await payoutWorld({ snapshot: "0".repeat(64), afterStaging: (one) => (one.envelope.unreachable = true) });
    await w.invoke(paySupplier(), { delivery_id: "dlv_1", expected_version: 1 }, agentContext(), "bop:tsk_01:1:0");
    expect(w.held.rows).toHaveLength(1);
    // The held money act's reservation rides on its row, kept indeterminate at the ledger (`CAP-18c`).
    expect(w.held.rows[0]?.effect.reservation_id).toBe("rsv_1");
    expect(w.releases).toEqual(["held:rsv_1"]);
    w.envelope.unreachable = false;
    const drainWith = (ledger: { release: AgentLedger["release"] } | undefined) =>
      createHeldEffectDrain({
        store: w.held,
        effects: w.effects,
        envelope: w.envelope,
        inbox: w.inbox,
        budget: w.ports.budget,
        logger: w.logger,
        now: w.ports.now,
        app: "crm",
        registry: w.registry,
        preDispatch: w.money.preDispatch,
        ...(ledger === undefined ? {} : { ledger }),
      });
    // A ledger that cannot be reached leaves the row for the next run, its reservation still held.
    const down = await drainWith({ release: async () => Promise.reject(new Error("kernel unreachable")) })({ correlation_id: "cor_drain_down" });
    expect(down).toMatchObject({ sent: 0, failed: 0, still_held: 1 });
    w.logger.expectEvent("held_effect_store_failed", { step: "release" });
    expect(w.held.rows[0]?.resolved).toBeUndefined();
    w.ports.now = () => new Date(Date.now() + 3_600_000);
    const report = await drainWith(w.ports.agent_authority!.ledger)({ correlation_id: "cor_drain" });
    expect(report).toMatchObject({ sent: 0, failed: 1, inbox_posted: 1, still_held: 0 });
    expect(w.releases).toEqual(["held:rsv_1", "rsv_1"]);
    expect(w.effects.sent).toEqual([]);
    expect(new Set(w.inbox.items.map((item) => item.recipient_sub))).toEqual(new Set([GRANTOR]));
    w.logger.expectEvent("payout_held_payee_mismatch", { reason: "payee_snapshot_mismatch" });
  });
});
