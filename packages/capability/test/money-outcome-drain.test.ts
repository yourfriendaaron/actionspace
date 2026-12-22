/**
 * The money outcome drain (`CONN-22d`, `CAP-34d`, `CAP-18c`, `CONN-19`,
 * `OBS-10`; as-cvg acceptance line 10): over the memory money store and the
 * scripted payment provider, each watched collection, payout and refund's
 * outcome is read from the port's status, 50 watches a pass, and recorded in
 * the seven money states; its reservation is settled or released once; a
 * vendor-made refund, a differing collected amount and a chargeback are
 * recorded and logged; a send whose answer was lost is resolved through
 * `reconcile`, its reservation held until then; and an outcome past its
 * window reaches the grantor as `payment_outcome_overdue`.
 * The tick's capability under `funding:effects.reconcile` is the fixture's
 * (`kernel-fixture/test/money-authority.test.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import { MONEY_OUTCOME_DRAIN, createMemoryInboxPort, createMemoryMoneyStore, drainMoneyOutcomes, moneyOutcomeTimingRelations, recordRefOf } from "../src/index.js";
import type { EffectResult, MemoryInboxPort, MemoryMoneyStore, MoneyOutcomeDrainDeps, PayableRef, UnitHandle } from "../src/index.js";
import { captureLogger, createMemoryDomainHandles, createScriptedPaymentProvider } from "../src/testing.js";
import type { CaptureLogger, ScriptedPaymentProvider, ScriptedVendorOutcome } from "../src/testing.js";

const T0 = new Date("2026-11-04T09:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GRANTOR = "usr_finance_officer";
const AGENT = "agt_payer";
const purchase = (id: string): PayableRef => ({ type: "funding.purchase_request", id });
const delivery = (id: string): PayableRef => ({ type: "funding.purchase_delivery", id });
const opIn = (payable: PayableRef) => `bop:funding:${payable.type}:${payable.id}:in`;
const opOut = (payable: PayableRef) => `bop:funding:${payable.type}:${payable.id}:out`;

interface World {
  store: MemoryMoneyStore;
  provider: ScriptedPaymentProvider;
  inbox: MemoryInboxPort;
  log: CaptureLogger;
  settles: { reservation_id: string; vendor_total?: { currency: string; amount_minor: number } }[];
  releases: string[];
  sends: string[];
  ledgerDown: boolean;
  advance(ms: number): void;
  inUnit<T>(work: (tx: UnitHandle) => Promise<T>): Promise<T>;
  run(settings?: MoneyOutcomeDrainDeps["settings"]): ReturnType<typeof drainMoneyOutcomes>;
  /** A collection opened by an agent's act and its link sent; `answer` scripts the send. */
  collect(id: string, amount_minor: number, answer?: "accepted" | "timeout" | "unavailable"): Promise<string>;
  /** A payout to a recorded payee and its send. */
  payout(id: string, amount_minor: number, answer?: "accepted" | "timeout" | "unavailable"): Promise<string>;
}

async function world(): Promise<World> {
  let now = T0;
  const clock = () => now;
  const log = captureLogger();
  const store = createMemoryMoneyStore({ logger: log });
  const handles = createMemoryDomainHandles();
  const provider = createScriptedPaymentProvider({ now: clock });
  const inbox = createMemoryInboxPort();
  const settles: World["settles"] = [];
  const releases: string[] = [];
  const sends: string[] = [];
  let ids = 0;
  const inUnit = async <T>(work: (tx: UnitHandle) => Promise<T>): Promise<T> => {
    const unit = await handles.begin({ domain: "funding", read_only: false });
    const result = await work(unit);
    await unit.commit();
    return result;
  };
  await inUnit((tx) =>
    store.recordPayee(tx, { payee_id: "pye_1", write: { display_name: "Supplier One", rail: "bank", currency: "GBP", instrument_ref: "ba_ref_001", details_hash: "a".repeat(64) } }),
  );
  /** The app's payment effects as the fixture sends them: the same key answers what the vendor did. */
  const send = async (key: string): Promise<EffectResult> => {
    sends.push(key);
    const found = await inUnit(async () => {
      for (const row of store.state.collections.values()) if (row.operation_id === key) return { kind: "link" as const, row };
      for (const row of store.state.payouts.values()) if (row.operation_id === key) return { kind: "payout" as const, row };
      return undefined;
    });
    if (found === undefined) throw new Error(`no money row for ${key}`);
    const result =
      found.kind === "link"
        ? await provider.createPaymentLink({
            idempotency_key: key,
            record_ref: recordRefOf(found.row.payable),
            amount_minor: found.row.amount_minor,
            currency: found.row.currency,
            description: { business_short_name: "Funding", record_id: found.row.payable.id },
            expires_at: (found.row as { expires_at: Date }).expires_at,
          })
        : await provider.pay({
            idempotency_key: key,
            record_ref: recordRefOf(found.row.payable),
            amount_minor: found.row.amount_minor,
            currency: found.row.currency,
            rail: "bank",
            instrument_ref: "ba_ref_001",
            remittance: { business_short_name: "Funding", record_id: found.row.payable.id },
          });
    if (result.outcome !== "accepted") throw new Error(`the vendor answered ${result.outcome}`);
    return { vendor_ref: result.payment_id };
  };
  const w: World = {
    store,
    provider,
    inbox,
    log,
    settles,
    releases,
    sends,
    ledgerDown: false,
    advance(ms) {
      now = new Date(now.getTime() + ms);
    },
    inUnit,
    run: (settings) =>
      drainMoneyOutcomes(
        {
          app: "funding",
          store,
          handles,
          domain: "funding",
          provider,
          replay: (effect) => send(effect.idempotency_key),
          ledger: {
            settle: async (args) => {
              if (w.ledgerDown) throw new Error("kernel unreachable");
              settles.push({ reservation_id: args.reservation_id, ...(args.vendor_total === undefined ? {} : { vendor_total: args.vendor_total }) });
            },
            release: async (args) => {
              if (w.ledgerDown) throw new Error("kernel unreachable");
              releases.push(args.reservation_id);
            },
          },
          inbox,
          logger: log,
          now: clock,
          newId: (prefix) => `${prefix}_${String(++ids)}`,
          ...(settings === undefined ? {} : { settings }),
        },
        { correlation_id: `cor_drain_${String(++ids)}` },
      ),
    async collect(id, amount_minor, answer = "accepted") {
      const payable = purchase(id);
      const collection_id = `col_${id}`;
      await inUnit(async (tx) => {
        await store.openCollection(tx, { collection_id, payable, operation_id: opIn(payable), amount_minor, currency: "GBP", expires_at: new Date(now.getTime() + 3 * DAY) });
        await store.watchOutcome(tx, { kind: "collection", row_id: collection_id, reservation_id: `rsv_${collection_id}`, accountable_sub: GRANTOR, agent_sub: AGENT, watched_at: now });
      });
      await sendWith(answer, opIn(payable), "createPaymentLink", "collection", collection_id);
      return collection_id;
    },
    async payout(id, amount_minor, answer = "accepted") {
      const payable = delivery(id);
      const payout_id = `pyo_${id}`;
      await inUnit(async (tx) => {
        await store.recordPayout(tx, { payout_id, payable, payee_id: "pye_1", operation_id: opOut(payable), amount_minor, currency: "GBP" });
        await store.watchOutcome(tx, { kind: "payout", row_id: payout_id, reservation_id: `rsv_${payout_id}`, accountable_sub: GRANTOR, agent_sub: AGENT, watched_at: now });
      });
      await sendWith(answer, opOut(payable), "pay", "payout", payout_id);
      return payout_id;
    },
  };
  /** The dispatch's send and the record of its answer on the watch, as the app's effects port records it. */
  const sendWith = async (answer: "accepted" | "timeout" | "unavailable", key: string, operation: "createPaymentLink" | "pay", kind: "collection" | "payout", row_id: string) => {
    provider.respond(operation, answer);
    let vendor_ref: string | undefined;
    try {
      vendor_ref = String((await send(key))["vendor_ref"]);
    } catch {
      vendor_ref = undefined;
    }
    sends.length = 0;
    await inUnit((tx) => store.markSent(tx, { kind, row_id, ...(vendor_ref === undefined ? {} : { vendor_ref }) }));
  };
  return w;
}

const watchOf = (w: World, kind: string, row_id: string) => w.store.state.outcomes.get(`${kind}:${row_id}`);

describe("the money outcome drain's timing (ARCH-22d)", () => {
  it("polls 50 watches a pass, keeps a claimed one from an overlapping run, and finds each again on the next tick", () => {
    expect(MONEY_OUTCOME_DRAIN.batch).toBe(50);
    expect(Object.entries(moneyOutcomeTimingRelations()).filter(([, holds]) => !holds)).toEqual([]);
  });

  it("claims at most 50 watches a pass, the rest on the next", async () => {
    const w = await world();
    for (let n = 1; n <= 60; n += 1) await w.collect(`pr_${String(n)}`, 1_000);
    await expect(w.run()).resolves.toMatchObject({ claimed: 50, succeeded: 50 });
    expect(w.settles).toHaveLength(50);
    // The next pass takes the ten left, then the payments the first one recorded, 50 in all.
    await expect(w.run()).resolves.toMatchObject({ claimed: 50, succeeded: 10 });
    // Every link succeeded and settled once, whichever pass read it.
    expect(new Set(w.settles.map((one) => one.reservation_id)).size).toBe(60);
    expect(w.settles).toHaveLength(60);
  });
});

describe("what a pass polls first (CONN-22d)", () => {
  const watch = (w: World, kind: "payout" | "payment", count: number, watched_at: Date) =>
    w.inUnit(async (tx) => {
      for (let n = 0; n < count; n += 1) await w.store.watchOutcome(tx, { kind, row_id: `${kind}_${String(n)}`, accountable_sub: GRANTOR, watched_at });
    });
  const claim = (w: World) => w.inUnit((tx) => w.store.dueOutcomes(tx, { now: T0, limit: 50, poll_seconds: MONEY_OUTCOME_DRAIN.poll_seconds }));

  it("reads a new movement ahead of older collected payments, and leaves those a share of a long backlog", async () => {
    const w = await world();
    await watch(w, "payment", 200, new Date(T0.getTime() - DAY));
    await watch(w, "payout", 1, T0);
    const first = await claim(w);
    expect(first).toHaveLength(50);
    expect(first[0]).toMatchObject({ kind: "payout" });

    const busy = await world();
    await watch(busy, "payment", 200, T0);
    await watch(busy, "payout", 200, new Date(T0.getTime() - DAY));
    const kinds = (await claim(busy)).map((one) => one.kind);
    expect(kinds.filter((kind) => kind === "payout")).toHaveLength(40);
    expect(kinds.filter((kind) => kind === "payment")).toHaveLength(10);
  });

  it("takes each kind in turns by the person its act was for, oldest first within each (ARCH-22k)", async () => {
    const w = await world();
    await watch(w, "payout", 200, new Date(T0.getTime() - DAY));
    await watch(w, "payment", 200, new Date(T0.getTime() - DAY));
    await w.inUnit(async (tx) => {
      for (const kind of ["payout", "payment"] as const) await w.store.watchOutcome(tx, { kind, row_id: `${kind}_other`, accountable_sub: "usr_other_officer", watched_at: T0 });
    });
    const claimed = await claim(w);
    expect(claimed).toHaveLength(50);
    expect(claimed.filter((one) => one.accountable_sub === "usr_other_officer").map((one) => one.kind)).toEqual(["payout", "payment"]);
    expect(claimed.slice(0, 3).map((one) => one.row_id)).toEqual(["payout_0", "payout_other", "payout_1"]);
  });
});

describe("the seven money states (CONN-22d)", () => {
  it("records a pending link as still open, then succeeded with its payment, settling its reservation once at the collected amount", async () => {
    const w = await world();
    const col = await w.collect("pr_a", 35_000);
    w.provider.outcomes(recordRefOf(purchase("pr_a")), "pending", "succeeded");
    await expect(w.run()).resolves.toMatchObject({ claimed: 1, pending: 1, succeeded: 0 });
    expect(w.store.state.collections.get(col)?.state).toBe("open");
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await expect(w.run()).resolves.toMatchObject({ succeeded: 1 });
    expect(w.store.state.collections.get(col)?.state).toBe("succeeded");
    const payment = [...w.store.state.payments.values()].find((one) => one.collection_id === col);
    expect(payment).toMatchObject({ collected_minor: 35_000, state: "succeeded" });
    expect(w.settles).toEqual([{ reservation_id: `rsv_${col}`, vendor_total: { currency: "GBP", amount_minor: 35_000 } }]);
    // The collection's watch ended; its payment is watched for what the vendor reports later.
    expect(watchOf(w, "collection", col)?.ended_at).toEqual(new Date(T0.getTime() + MONEY_OUTCOME_DRAIN.poll_seconds * 1000));
    expect(watchOf(w, "payment", payment!.payment_id)?.ended_at).toBeUndefined();
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    expect(w.settles).toHaveLength(1);
    w.log.expectEvent("payment_outcome_recorded", { kind: "collection", row_id: col, state: "succeeded" });
  });

  it.each([
    ["failed", "failed"],
    ["expired", "expired"],
  ] as const)("records a %s link and releases its reservation once", async (vendor, state) => {
    const w = await world();
    const col = await w.collect("pr_a", 35_000);
    w.provider.outcomes(recordRefOf(purchase("pr_a")), vendor);
    await expect(w.run()).resolves.toMatchObject({ failed: 1 });
    expect(w.store.state.collections.get(col)?.state).toBe(state);
    expect(w.releases).toEqual([`rsv_${col}`]);
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    expect(w.releases).toHaveLength(1);
    expect(w.settles).toEqual([]);
  });

  it("settles a payout at the vendor's total, amount plus fee, once; a failed one is released", async () => {
    const w = await world();
    const paid = await w.payout("dlv_a", 35_000);
    const refused = await w.payout("dlv_b", 40_000);
    w.provider.outcomes(recordRefOf(delivery("dlv_a")), { state: "succeeded", fee_minor: 20 });
    w.provider.outcomes(recordRefOf(delivery("dlv_b")), "failed");
    await expect(w.run()).resolves.toMatchObject({ succeeded: 1, failed: 1 });
    expect(w.store.state.payouts.get(paid)?.state).toBe("succeeded");
    expect(w.store.state.payouts.get(refused)?.state).toBe("failed");
    expect(w.settles).toEqual([{ reservation_id: `rsv_${paid}`, vendor_total: { currency: "GBP", amount_minor: 35_020 } }]);
    expect(w.releases).toEqual([`rsv_${refused}`]);
  });

  it("records refunded and partially refunded payments, a refund settled once the vendor's total covers it", async () => {
    const w = await world();
    const col = await w.collect("pr_a", 35_000);
    await w.run();
    const payment = [...w.store.state.payments.values()].find((one) => one.collection_id === col)!;
    // A refund the app made, sent and accepted by the vendor.
    await w.inUnit(async (tx) => {
      const refund = await w.store.recordRefund(tx, { refund_id: "rfd_1", payment_id: payment.payment_id, operation_id: "bop:funding:funding.purchase_request:pr_a:refund:1", amount_minor: 5_000, source: "capability" });
      if (typeof refund === "string") throw new Error(refund);
      await w.store.watchOutcome(tx, { kind: "refund", row_id: "rfd_1", reservation_id: "rsv_rfd_1", accountable_sub: GRANTOR, watched_at: T0 });
    });
    const refunded = await w.provider.refund({ idempotency_key: "bop:funding:funding.purchase_request:pr_a:refund:1", record_ref: recordRefOf(purchase("pr_a")), payment_id: payment.vendor_ref!, amount_minor: 5_000, currency: "GBP" });
    expect(refunded.outcome).toBe("accepted");
    await w.inUnit((tx) => w.store.markSent(tx, { kind: "refund", row_id: "rfd_1", vendor_ref: (refunded as { refund_id: string }).refund_id }));
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    expect(w.store.state.refunds.get("rfd_1")?.state).toBe("succeeded");
    expect(w.store.state.payments.get(payment.payment_id)?.state).toBe("partially_refunded");
    expect(w.settles.filter((one) => one.reservation_id === "rsv_rfd_1")).toEqual([{ reservation_id: "rsv_rfd_1", vendor_total: { currency: "GBP", amount_minor: 5_000 } }]);
    // The vendor reports the rest refunded too.
    w.provider.outcomes(recordRefOf(purchase("pr_a")), "refunded");
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    expect(w.store.state.payments.get(payment.payment_id)?.state).toBe("refunded");
    expect(watchOf(w, "payment", payment.payment_id)?.ended_at).toEqual(new Date(T0.getTime() + 2 * MONEY_OUTCOME_DRAIN.poll_seconds * 1000));
  });

  it("records a vendor-made refund with source vendor, once, and logs vendor_refund_unrecorded", async () => {
    const w = await world();
    const col = await w.collect("pr_a", 35_000);
    w.provider.outcomes(recordRefOf(purchase("pr_a")), "succeeded", { state: "partially_refunded", amount_minor: 35_000, refunded_minor: 7_000 });
    await w.run();
    const payment = [...w.store.state.payments.values()].find((one) => one.collection_id === col)!;
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await expect(w.run()).resolves.toMatchObject({ recorded: 1 });
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    const vendor = [...w.store.state.refunds.values()].filter((one) => one.payment_id === payment.payment_id);
    expect(vendor.map((one) => [one.source, one.amount_minor, one.state])).toEqual([["vendor", 7_000, "succeeded"]]);
    expect(w.log.events("vendor_refund_unrecorded")).toHaveLength(1);
    w.log.expectEvent("vendor_refund_unrecorded", { payment_id: payment.payment_id, amount_minor: 7_000 });
  });

  it("leaves the app's refund pending while the vendor's total covers only refunds the vendor made itself", async () => {
    const w = await world();
    const collection_id = await w.collect("pr_a", 35_000);
    const paymentOf = () => [...w.store.state.payments.values()].find((one) => one.collection_id === collection_id)!;
    /** The vendor's total from its next read on: the read here spends the state its script still repeats. */
    const refunded = async (refunded_minor: number) => {
      w.provider.outcomes(recordRefOf(purchase("pr_a")), { state: "partially_refunded", amount_minor: 35_000, refunded_minor });
      await w.provider.status({ payment_id: paymentOf().vendor_ref!, rail: "card_link" });
    };
    const poll = async () => {
      w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
      await w.run();
    };
    const refund = (refund_id: string, amount_minor: number) =>
      w.inUnit(async (tx) => {
        const payment = paymentOf();
        await w.store.recordRefund(tx, { refund_id, payment_id: payment.payment_id, operation_id: `op:${refund_id}`, amount_minor, source: "capability" });
        await w.store.watchOutcome(tx, { kind: "refund", row_id: refund_id, reservation_id: `rsv_${refund_id}`, accountable_sub: GRANTOR, watched_at: T0 });
        await w.store.markSent(tx, { kind: "refund", row_id: refund_id, vendor_ref: `re_${refund_id}` });
      });
    const states = () => Object.fromEntries([...w.store.state.refunds.values()].filter((row) => row.source !== "vendor").map((row) => [row.refund_id, row.state]));
    w.provider.outcomes(recordRefOf(purchase("pr_a")), "succeeded");
    await w.run();
    await refunded(7_000);
    await poll();
    // The vendor's 7,000 came first: it covers none of the app's 5,000.
    await refund("rfd_1", 5_000);
    await poll();
    expect(states()).toEqual({ rfd_1: "pending" });
    expect(w.settles.map((one) => one.reservation_id)).not.toContain("rsv_rfd_1");
    await refunded(12_000);
    await poll();
    expect(states()).toEqual({ rfd_1: "succeeded" });
    // The vendor makes 2,000 more after that refund, and another of the app's waits behind both.
    await refunded(14_000);
    await poll();
    await refund("rfd_2", 3_000);
    await poll();
    expect(states()).toEqual({ rfd_1: "succeeded", rfd_2: "pending" });
    await refunded(17_000);
    await poll();
    expect(states()).toEqual({ rfd_1: "succeeded", rfd_2: "succeeded" });
  });

  it("records a succeeded amount other than the link's as reported and logs payment_amount_mismatch", async () => {
    const w = await world();
    const col = await w.collect("pr_a", 35_000);
    w.provider.outcomes(recordRefOf(purchase("pr_a")), { state: "succeeded", amount_minor: 34_000 });
    await w.run();
    const payment = [...w.store.state.payments.values()].find((one) => one.collection_id === col)!;
    expect(payment.collected_minor).toBe(34_000);
    // The reservation settles at what the vendor collected.
    expect(w.settles).toEqual([{ reservation_id: `rsv_${col}`, vendor_total: { currency: "GBP", amount_minor: 34_000 } }]);
    w.log.expectEvent("payment_amount_mismatch", { payment_id: payment.payment_id, collection_id: col, expected_minor: 35_000, collected_minor: 34_000 });
  });

  it("records a chargeback disputed, which refuses every refund, and logs payment_disputed once", async () => {
    const w = await world();
    const col = await w.collect("pr_a", 35_000);
    w.provider.outcomes(recordRefOf(purchase("pr_a")), "succeeded", "disputed");
    await w.run();
    const payment = [...w.store.state.payments.values()].find((one) => one.collection_id === col)!;
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    expect(w.store.state.payments.get(payment.payment_id)).toMatchObject({ state: "disputed", disputed_minor: 35_000 });
    expect(w.log.events("payment_disputed")).toHaveLength(1);
    w.log.expectEvent("payment_disputed", { payment_id: payment.payment_id });
    const refused = await w.inUnit((tx) => w.store.recordRefund(tx, { refund_id: "rfd_x", payment_id: payment.payment_id, operation_id: "bop:x:refund:1", amount_minor: 1_000, source: "capability" }));
    expect(refused).toBe("disputed");
  });

  /** A payment of 35,000 the vendor has reported disputed, and what one refund of 1,000 answers after the vendor's next state. */
  const afterDispute = async (next: ScriptedVendorOutcome) => {
    const w = await world();
    const col = await w.collect("pr_a", 35_000);
    w.provider.outcomes(recordRefOf(purchase("pr_a")), "succeeded", "disputed", next);
    await w.run();
    const payment_id = [...w.store.state.payments.values()].find((one) => one.collection_id === col)!.payment_id;
    for (let poll = 0; poll < 2; poll += 1) {
      w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
      await w.run();
    }
    const refund = await w.inUnit((tx) => w.store.recordRefund(tx, { refund_id: "rfd_x", payment_id, operation_id: "bop:x:refund:1", amount_minor: 1_000, source: "capability" }));
    return { payment: w.store.state.payments.get(payment_id), refund };
  };

  it("frees the disputed amount once the vendor reports the payment succeeded with nothing disputed", async () => {
    const { payment, refund } = await afterDispute("succeeded");
    expect(payment).toMatchObject({ state: "succeeded", disputed_minor: 0 });
    expect(refund).toMatchObject({ refund_id: "rfd_x", state: "pending" });
  });

  it.each<{ next: ScriptedVendorOutcome; state: string; refund: string }>([
    { next: { state: "succeeded", disputed_minor: 35_000 }, state: "succeeded", refund: "exceeds_remainder" },
    { next: "refunded", state: "refunded", refund: "exceeds_remainder" },
    { next: "failed", state: "disputed", refund: "disputed" },
    { next: "disputed", state: "disputed", refund: "disputed" },
  ])("keeps a lost dispute's amount out of every refund when the vendor then reports $next", async ({ next, state, refund: answer }) => {
    const { payment, refund } = await afterDispute(next);
    expect(payment).toMatchObject({ state, disputed_minor: 35_000 });
    expect(refund).toBe(answer);
  });

  it("records a dispute lost between two polls, reported beside a succeeded payment", async () => {
    const w = await world();
    const col = await w.collect("pr_a", 35_000);
    w.provider.outcomes(recordRefOf(purchase("pr_a")), "succeeded", { state: "succeeded", disputed_minor: 35_000 });
    await w.run();
    const payment_id = [...w.store.state.payments.values()].find((one) => one.collection_id === col)!.payment_id;
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    expect(await w.inUnit((tx) => w.store.refundable(tx, payment_id))).toMatchObject({ remainder_minor: 0 });
  });

  it("keeps a dispute recorded while the vendor's earlier status was still being read", async () => {
    const w = await world();
    const col = await w.collect("pr_a", 35_000);
    w.provider.outcomes(recordRefOf(purchase("pr_a")), "succeeded");
    await w.run();
    const payment_id = [...w.store.state.payments.values()].find((one) => one.collection_id === col)!.payment_id;
    const read = w.provider.status.bind(w.provider);
    vi.spyOn(w.provider, "status").mockImplementationOnce(async (request) => {
      const answered = await read(request);
      await w.inUnit((tx) => w.store.recordPaymentState(tx, { payment_id, state: "disputed" }));
      return answered;
    });
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    expect(w.store.state.payments.get(payment_id)).toMatchObject({ state: "disputed", disputed_minor: 35_000 });
  });
});

describe("a send whose answer was lost (CONN-19)", () => {
  it("resolves an indeterminate payout through reconcile, its reservation held until then, then settles it once", async () => {
    const w = await world();
    // The vendor acts, but its answer is lost: the row knows no vendor id, and the watch marks it for reconcile.
    const pyo = await w.payout("dlv_b", 40_000, "timeout");
    expect(w.store.state.payouts.get(pyo)?.vendor_ref).toBeUndefined();
    expect(watchOf(w, "payout", pyo)?.watch.unobserved).toBe(true);
    w.provider.respond("reconcile", "unknown");
    await expect(w.run()).resolves.toMatchObject({ pending: 1 });
    expect(w.settles).toEqual([]);
    expect(w.releases).toEqual([]);
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await expect(w.run()).resolves.toMatchObject({ succeeded: 1 });
    // The same key, asked again, answered the vendor's own payout: nothing moved twice.
    expect(w.sends).toEqual([opOut(delivery("dlv_b"))]);
    expect(w.provider.movesPerKey(opOut(delivery("dlv_b")))).toBe(1);
    expect(w.store.state.payouts.get(pyo)).toMatchObject({ state: "succeeded" });
    expect(w.store.state.payouts.get(pyo)?.vendor_ref).toMatch(/^spo_/);
    expect(w.settles).toEqual([{ reservation_id: `rsv_${pyo}`, vendor_total: { currency: "GBP", amount_minor: 40_000 } }]);
  });

  it("fails a send the vendor never took and releases its reservation; a ledger that cannot be reached is finished on the next poll", async () => {
    const w = await world();
    const pyo = await w.payout("dlv_c", 30_000, "unavailable");
    w.ledgerDown = true;
    await expect(w.run()).resolves.toMatchObject({ unrecorded: 1 });
    w.log.expectEvent("payment_outcome_unrecorded", { kind: "payout", row_id: pyo, step: "ledger" });
    expect(w.store.state.payouts.get(pyo)?.state).toBe("pending");
    w.ledgerDown = false;
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await expect(w.run()).resolves.toMatchObject({ failed: 1 });
    expect(w.store.state.payouts.get(pyo)?.state).toBe("failed");
    expect(w.releases).toEqual([`rsv_${pyo}`]);
    expect(w.provider.movesPerRecord(recordRefOf(delivery("dlv_c")))).toBe(0);
  });

  it("leaves a movement whose send has not happened alone: no reconcile, no status, no outcome", async () => {
    const w = await world();
    const payable = delivery("dlv_held");
    await w.inUnit(async (tx) => {
      await w.store.recordPayout(tx, { payout_id: "pyo_held", payable, payee_id: "pye_1", operation_id: opOut(payable), amount_minor: 1_000, currency: "GBP" });
      await w.store.watchOutcome(tx, { kind: "payout", row_id: "pyo_held", reservation_id: "rsv_held", accountable_sub: GRANTOR, watched_at: T0 });
    });
    await expect(w.run()).resolves.toMatchObject({ claimed: 1, pending: 1 });
    expect(w.provider.calls).toEqual([]);
    expect([...w.settles, ...w.releases]).toEqual([]);
  });
});

describe("an outcome past its window (CONN-22d)", () => {
  it("posts payment_outcome_overdue to the grantor past a card link's expiry plus an hour, once, its reservation still held", async () => {
    const w = await world();
    const col = await w.collect("pr_late", 20_000);
    w.provider.outcomes(recordRefOf(purchase("pr_late")), "pending");
    await w.run();
    // Inside the window: nothing posted.
    w.advance(3 * DAY + HOUR - 60_000);
    await w.run();
    expect(w.inbox.items).toEqual([]);
    w.advance(2 * 60_000 + MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await expect(w.run()).resolves.toMatchObject({ overdue: 1 });
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    expect(w.inbox.items.map((item) => [item.kind, item.ref_id, item.recipient_sub, item.agent_sub])).toEqual([["payment_outcome_overdue", `collection:${col}`, GRANTOR, AGENT]]);
    expect(w.log.events("payment_outcome_overdue")).toHaveLength(1);
    w.log.expectEvent("payment_outcome_overdue", { kind: "collection", row_id: col, reservation_id: `rsv_${col}` });
    expect([...w.settles, ...w.releases]).toEqual([]);
  });

  it("posts payment_outcome_overdue to the grantor for a payout still unsent past the bank window, once, settling and releasing nothing", async () => {
    const w = await world();
    const payable = delivery("dlv_unsent");
    await w.inUnit(async (tx) => {
      await w.store.recordPayout(tx, { payout_id: "pyo_unsent", payable, payee_id: "pye_1", operation_id: opOut(payable), amount_minor: 1_000, currency: "GBP" });
      await w.store.watchOutcome(tx, { kind: "payout", row_id: "pyo_unsent", reservation_id: "rsv_unsent", accountable_sub: GRANTOR, agent_sub: AGENT, watched_at: T0 });
    });
    await expect(w.run()).resolves.toMatchObject({ claimed: 1, pending: 1, overdue: 0 });
    w.advance(3 * DAY);
    await expect(w.run()).resolves.toMatchObject({ overdue: 1 });
    expect(w.inbox.items.map((item) => [item.kind, item.ref_id, item.recipient_sub, item.agent_sub])).toEqual([["payment_outcome_overdue", "payout:pyo_unsent", GRANTOR, AGENT]]);
    w.log.expectEvent("payment_outcome_overdue", { kind: "payout", row_id: "pyo_unsent", reservation_id: "rsv_unsent" });
    expect([...w.settles, ...w.releases]).toEqual([]);
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await expect(w.run()).resolves.toMatchObject({ overdue: 0, pending: 1 });
    expect(w.inbox.items).toHaveLength(1);
    expect([...w.settles, ...w.releases]).toEqual([]);
  });

  it("posts payment_outcome_overdue to the grantor for a collection still unsent past its link's expiry plus an hour, once, settling and releasing nothing", async () => {
    const w = await world();
    const payable = purchase("pr_unsent");
    await w.inUnit(async (tx) => {
      await w.store.openCollection(tx, { collection_id: "col_unsent", payable, operation_id: opIn(payable), amount_minor: 1_000, currency: "GBP", expires_at: new Date(T0.getTime() + 3 * DAY) });
      await w.store.watchOutcome(tx, { kind: "collection", row_id: "col_unsent", reservation_id: "rsv_col_unsent", accountable_sub: GRANTOR, agent_sub: AGENT, watched_at: T0 });
    });
    await expect(w.run()).resolves.toMatchObject({ claimed: 1, pending: 1, overdue: 0 });
    w.advance(3 * DAY + HOUR + MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await expect(w.run()).resolves.toMatchObject({ overdue: 1 });
    expect(w.inbox.items.map((item) => [item.kind, item.ref_id])).toEqual([["payment_outcome_overdue", "collection:col_unsent"]]);
    expect(w.provider.calls).toEqual([]);
    expect([...w.settles, ...w.releases]).toEqual([]);
  });

  it("posts payment_outcome_overdue to the grantor three days after a bank payout was sent", async () => {
    const w = await world();
    const pyo = await w.payout("dlv_slow", 30_000);
    w.provider.outcomes(recordRefOf(delivery("dlv_slow")), "pending");
    w.advance(3 * DAY - HOUR);
    await w.run();
    expect(w.inbox.items).toEqual([]);
    w.advance(2 * HOUR);
    await expect(w.run()).resolves.toMatchObject({ overdue: 1 });
    expect(w.inbox.items.map((item) => [item.kind, item.ref_id, item.recipient_sub])).toEqual([["payment_outcome_overdue", `payout:${pyo}`, GRANTOR]]);
    w.log.expectEvent("payment_outcome_overdue", { kind: "payout", row_id: pyo });
    // The vendor answers at last: settled once, the item already with the grantor.
    w.provider.outcomes(recordRefOf(delivery("dlv_slow")), "succeeded");
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    w.advance(MONEY_OUTCOME_DRAIN.poll_seconds * 1000);
    await w.run();
    expect(w.store.state.payouts.get(pyo)?.state).toBe("succeeded");
    expect(w.settles.map((one) => one.reservation_id)).toEqual([`rsv_${pyo}`]);
  });
});
