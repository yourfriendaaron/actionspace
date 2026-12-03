/**
 * The agent ledger books money per direction (as-cvg.4, `CAP-18c`,
 * `CAP-34`): a money act's buckets carry its direction, so a mandate's caps
 * for payouts, collections and refunds are separate buckets; an `out`
 * reserves its amount plus its adapter's fee ceiling in minor units times
 * 1,000,000 micro-units and settles to the vendor's total; a settle above the
 * reservation is recorded, logged `money_fee_over_ceiling` (`OBS-10`), and
 * the bucket refuses until back under its cap; an `in` books its amount and a
 * count; a refund never passes its payment's remainder, and a mitigation
 * refund reserves past its mandate's end, its caps still holding. Driven
 * through the in-memory stand-in, which plans with the kernel's own
 * `planAgentLedgerReservation`; the kernel's rows, its concurrency and its
 * direction check are pinned in `live/agent-ledger.test.ts`.
 */

import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MICRO_PER_MINOR, Registry, createMemoryAgentLedger, finishMandatedAct, paymentFeeCeilingMinor } from "@yourfriendaaron/capability";
import type { ActReserve, MandateCap, MemoryAgentLedgerMandate, MoneyReserve } from "@yourfriendaaron/capability";
import { captureLogger, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { AGENT_LEDGER_NAMES, declareAgentLedgerCapabilities } from "../src/capabilities/agent-ledger/agent-ledger.js";
import { declareInboxCapabilities } from "../src/capabilities/inbox/inbox.js";
import { INBOX_NAMES } from "../src/domain/inbox.js";
import { KERNEL_LOG_EVENTS } from "../src/log-events.js";

const NOW = new Date("2026-05-07T18:54:00Z");
const AGENT = "agt_01JD0000000000000000000000";
const MANDATE = "mdt_01JD0000000000000000000001";
const GRANTOR = "usr_grantor";
const HASH = "a".repeat(64);
/** No real account or card: an opaque canary no log line may carry (`OBS-10`). */
const CANARY = "acct_canary_4111";

const PAY = "funding.pay_supplier";
const COLLECT = "funding.collect_match_contribution";
const REFUND = "funding.refund_match_contribution";

/** A payout of 100.00 EUR at a 0.30 + 2.9 % ceiling: 10,000 + 30 + 290 minor units. */
const AMOUNT = 10_000;
const FEE = { fixed_minor: 30, basis_points: 290 } as const;
const OUT_MINOR = AMOUNT + 30 + 290;

const out = (over: Partial<MoneyReserve> = {}): MoneyReserve => ({ direction: "out", currency: "EUR", amount_minor: AMOUNT, fee_ceiling: FEE, ...over });

function mandate(caps: readonly MandateCap[], over: Partial<MemoryAgentLedgerMandate> = {}): MemoryAgentLedgerMandate {
  return {
    id: MANDATE,
    chain_id: MANDATE,
    grantor_sub: GRANTOR,
    agent_ids: [AGENT],
    state: "active",
    not_before: new Date("2026-04-20T08:00:00Z"),
    chain_not_before: new Date("2026-04-20T08:00:00Z"),
    not_after: new Date("2026-08-01T00:00:00Z"),
    caps,
    entries: [
      { capability: PAY, caps: [] },
      { capability: COLLECT, caps: [], mitigation: [REFUND] },
      { capability: REFUND, caps: [] },
    ].map((entry) => ({ mitigation: [], ...entry })),
    ...over,
  };
}

/** A stand-in with wide grantor and organisation budgets, so the mandate's caps are the ones that bind. */
function stand(caps: readonly MandateCap[], options: { mitigationEnvelope?: () => string | undefined } = {}) {
  let at = NOW;
  let ids = 0;
  const logger = captureLogger({ events: KERNEL_LOG_EVENTS });
  const ledger = createMemoryAgentLedger({
    now: () => at,
    newId: () => `rsv_${String(++ids).padStart(4, "0")}`,
    organisationOf: () => "acme",
    mandateOf: () => MANDATE,
    mitigationReservationOf: (envelope_id) => (envelope_id === "env_mitigation" ? options.mitigationEnvelope?.() : undefined),
    logger,
  });
  ledger.setMandate(mandate(caps));
  for (const [kind, subject] of [
    ["grantor", GRANTOR],
    ["organisation", "acme"],
  ] as const) {
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "EUR", limit_micro: 1e15, limit_count: null });
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_month", currency: "XXX", limit_micro: null, limit_count: 1_000 });
  }
  return { ledger, logger, advance: (ms: number) => (at = new Date(at.getTime() + ms)), now: () => at };
}

let operations = 0;
function act(capability: string, money: MoneyReserve | undefined, over: Partial<ActReserve> = {}): ActReserve {
  return {
    kind: "act",
    operation_id: `bop:funding:${capability}:${String(++operations)}`,
    agent_sub: AGENT,
    envelope_id: "env_mandated",
    app: "funding",
    correlation_id: "cor_money",
    mandate_id: MANDATE,
    capability,
    payload_hash: HASH,
    amounts: [],
    count: 1,
    exposure_micro: 0,
    effect_deadline: new Date(NOW.getTime() + 3_600_000),
    ...(money === undefined ? {} : { money }),
    ...over,
  };
}

const WIDE: MandateCap[] = [
  { window: "day", currency: "EUR", amount_micro: 1e14 },
  { window: "mandate_life", count: 100 },
];

const shape = (b: { window_kind: string; currency: string; direction: string; reserved_micro: number; settled_micro: number; reserved_count: number; settled_count: number }) =>
  `${b.direction} ${b.window_kind} ${b.currency} r${String(b.reserved_micro)}/${String(b.reserved_count)} s${String(b.settled_micro)}/${String(b.settled_count)}`;

describe("the fee ceiling (CAP-18c)", () => {
  it("is fixed_minor + ceil(amount_minor * basis_points / 10000), in whole minor units", () => {
    expect(paymentFeeCeilingMinor(10_000, FEE)).toBe(320);
    // 10,001 * 290 / 10,000 = 290.029, rounded up.
    expect(paymentFeeCeilingMinor(10_001, FEE)).toBe(321);
    expect(paymentFeeCeilingMinor(1, { fixed_minor: 0, basis_points: 1 })).toBe(1);
    expect(paymentFeeCeilingMinor(5_000, { fixed_minor: 0, basis_points: 0 })).toBe(0);
  });
});

describe("the ledger per direction (CAP-18c)", () => {
  it("books out, in and refund under one mandate in separate buckets", async () => {
    const { ledger } = stand(WIDE);
    await expect(ledger.reserve(act(PAY, out()))).resolves.toMatchObject({ ok: true });
    await expect(ledger.reserve(act(COLLECT, { direction: "in", currency: "EUR", amount_minor: 5_000 }))).resolves.toMatchObject({ ok: true });
    await expect(
      ledger.reserve(act(REFUND, { direction: "refund", currency: "EUR", amount_minor: 2_000, refundable_minor: 5_000 })),
    ).resolves.toMatchObject({ ok: true });
    expect(ledger.buckets("mandate", MANDATE).map(shape).sort()).toEqual(
      [
        `out utc_day EUR r${String(OUT_MINOR * MICRO_PER_MINOR)}/0 s0/0`,
        "out mandate_life XXX r0/1 s0/0",
        `in utc_day EUR r${String(5_000 * MICRO_PER_MINOR)}/0 s0/0`,
        "in mandate_life XXX r0/1 s0/0",
        `refund utc_day EUR r${String(2_000 * MICRO_PER_MINOR)}/0 s0/0`,
        "refund mandate_life XXX r0/1 s0/0",
      ].sort(),
    );
    // The grantor's and organisation's budgets apply to each direction apart, too.
    expect(new Set(ledger.buckets("grantor", GRANTOR).map((b) => b.direction))).toEqual(new Set(["out", "in", "refund"]));
  });

  it("reserves an out at amount + fixed_minor + ceil(amount * basis_points / 10000) minor units times 1,000,000 micro-units", async () => {
    const { ledger } = stand(WIDE);
    await ledger.reserve(act(PAY, out({ amount_minor: 10_001 })));
    const day = ledger.buckets("mandate", MANDATE).find((b) => b.currency === "EUR");
    expect(day?.reserved_micro).toBe((10_001 + 30 + 291) * 1_000_000);
    expect(ledger.reservations().at(-1)).toMatchObject({ currency: "EUR", amount_micro: (10_001 + 30 + 291) * 1_000_000 });
  });

  it("settles an out to the vendor's reported total on succeeded, and releases one on failed or expired", async () => {
    const { ledger, logger } = stand(WIDE);
    const paid = await ledger.reserve(act(PAY, out()));
    const failed = await ledger.reserve(act(PAY, out()));
    const expired = await ledger.reserve(act(PAY, out()));
    if (!paid.ok || !failed.ok || !expired.ok) throw new Error("refused");
    // The vendor charged 0.25 + 2.9 %: under the ceiling, settled as reported.
    await ledger.settle({ reservation_id: paid.reservation_id, vendor_total: { currency: "EUR", amount_minor: AMOUNT + 315 }, correlation_id: "cor_paid" });
    await ledger.release({ reservation_id: failed.reservation_id, correlation_id: "cor_failed" });
    await ledger.release({ reservation_id: expired.reservation_id, correlation_id: "cor_expired" });
    expect(ledger.buckets("mandate", MANDATE).filter((b) => b.currency === "EUR").map(shape)).toEqual([`out utc_day EUR r0/0 s${String((AMOUNT + 315) * MICRO_PER_MINOR)}/0`]);
    expect(logger.events("money_fee_over_ceiling")).toEqual([]);
  });

  it("never lets 20 concurrent outs pass one cumulative cap, fees included, and accepts the last that fits", async () => {
    // Exactly seven payouts with their fee ceilings fit the day.
    const { ledger } = stand([{ window: "day", currency: "EUR", amount_micro: 7 * OUT_MINOR * MICRO_PER_MINOR }, ...WIDE.slice(1)]);
    const verdicts = await Promise.all(Array.from({ length: 20 }, () => ledger.reserve(act(PAY, out()))));
    expect(verdicts.filter((v) => v.ok)).toHaveLength(7);
    expect(verdicts.filter((v) => !v.ok).every((v) => !v.ok && v.reason === "budget_exhausted")).toBe(true);
    const day = ledger.buckets("mandate", MANDATE).find((b) => b.currency === "EUR" && b.window_kind === "utc_day")!;
    expect(day.reserved_micro + day.settled_micro).toBe(day.limit_micro);
  });

  it("records a settle above the reservation, logs money_fee_over_ceiling, and refuses the bucket's next reserve until under its cap (OBS-10)", async () => {
    const { ledger, logger, advance } = stand([{ window: "day", currency: "EUR", amount_micro: OUT_MINOR * MICRO_PER_MINOR }, ...WIDE.slice(1)]);
    const first = await ledger.reserve(act(PAY, out(), { correlation_id: CANARY }));
    if (!first.ok) throw new Error("refused");
    await ledger.settle({ reservation_id: first.reservation_id, vendor_total: { currency: "EUR", amount_minor: OUT_MINOR + 80 }, correlation_id: "cor_over" });
    const day = ledger.buckets("mandate", MANDATE).find((b) => b.currency === "EUR")!;
    expect(day.settled_micro).toBe((OUT_MINOR + 80) * MICRO_PER_MINOR);
    expect(day.settled_micro).toBeGreaterThan(day.limit_micro);
    expect(logger.events("money_fee_over_ceiling")).toEqual([
      expect.objectContaining({ level: "error", fields: { reservation_id: first.reservation_id, currency: "EUR", correlation_id: "cor_over" } }),
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
    // The smallest payout is refused while the day is over its cap.
    await expect(ledger.reserve(act(PAY, out({ amount_minor: 1, fee_ceiling: { fixed_minor: 0, basis_points: 0 } })))).resolves.toMatchObject({
      ok: false,
      reason: "budget_exhausted",
    });
    // The next day's bucket is under its cap again.
    advance(24 * 3_600_000);
    await expect(ledger.reserve(act(PAY, out(), { effect_deadline: new Date(NOW.getTime() + 25 * 3_600_000) }))).resolves.toMatchObject({ ok: true });
  });

  it("books an in at its amount and a count", async () => {
    const { ledger } = stand(WIDE);
    await expect(ledger.reserve(act(COLLECT, { direction: "in", currency: "EUR", amount_minor: 5_000 }, { count: 0 }))).resolves.toMatchObject({ ok: true });
    expect(ledger.buckets("mandate", MANDATE).map(shape).sort()).toEqual([`in mandate_life XXX r0/1 s0/0`, `in utc_day EUR r${String(5_000 * MICRO_PER_MINOR)}/0 s0/0`]);
    expect(ledger.reservations().at(-1)).toMatchObject({ count: 1, amount_micro: 5_000 * MICRO_PER_MINOR });
  });

  it("never reserves a refund above its payment's refundable remainder", async () => {
    const { ledger } = stand(WIDE);
    const refund = (amount_minor: number, refundable_minor?: number) =>
      ledger.reserve(act(REFUND, { direction: "refund", currency: "EUR", amount_minor, ...(refundable_minor === undefined ? {} : { refundable_minor }) }));
    await expect(refund(5_001, 5_000)).rejects.toMatchObject({ code: "forbidden" });
    await expect(refund(5_000)).rejects.toMatchObject({ code: "forbidden" });
    await expect(refund(5_000, 5_000)).resolves.toMatchObject({ ok: true });
    expect(ledger.buckets("mandate", MANDATE).filter((b) => b.direction === "refund" && b.currency === "EUR").map((b) => b.reserved_micro)).toEqual([5_000 * MICRO_PER_MINOR]);
  });

  it("reserves a mitigation refund with not_after waived while its cumulative cap holds, and only under a mitigation envelope whose act grants it (CAP-31c)", async () => {
    let collected: string | undefined;
    const { ledger, advance } = stand([{ window: "mandate_life", currency: "EUR", amount_micro: 6_000 * MICRO_PER_MINOR }, ...WIDE.slice(1)], {
      mitigationEnvelope: () => collected,
    });
    const collection = await ledger.reserve(
      act(COLLECT, { direction: "in", currency: "EUR", amount_minor: 5_000 }, { mitigation: { capabilities: [REFUND], target: { resource_type: "funding.payment", id: "pay_1" } } }),
    );
    if (!collection.ok) throw new Error("refused");
    collected = collection.reservation_id;
    // Past not_after, the tick has written the mandate expired.
    advance(120 * 24 * 3_600_000);
    ledger.setMandate(mandate([{ window: "mandate_life", currency: "EUR", amount_micro: 6_000 * MICRO_PER_MINOR }, ...WIDE.slice(1)], { state: "expired" }));
    const refund = (amount_minor: number, over: Partial<ActReserve> = {}, mitigation = true) =>
      ledger.reserve(
        act(REFUND, { direction: "refund", currency: "EUR", amount_minor, refundable_minor: 5_000, ...(mitigation ? { mitigation: true } : {}) }, {
          envelope_id: "env_mitigation",
          effect_deadline: new Date(NOW.getTime() + 121 * 24 * 3_600_000),
          ...over,
        }),
      );
    // An ordinary refund after the end is refused; a mitigation refund off a mitigation envelope too.
    await expect(refund(5_000, {}, false)).rejects.toMatchObject({ code: "forbidden" });
    await expect(refund(5_000, { envelope_id: "env_mandated" })).rejects.toMatchObject({ code: "forbidden" });
    // The refund books under the envelope's own mandate, never another begun member of the chain.
    ledger.setMandate(
      mandate([{ window: "mandate_life", currency: "EUR", amount_micro: 6_000 * MICRO_PER_MINOR }, ...WIDE.slice(1)], { state: "active", id: "mdt_01JD0000000000000000000000" }),
    );
    await expect(refund(1_000, { mandate_id: "mdt_01JD0000000000000000000000" })).rejects.toMatchObject({ code: "forbidden" });
    // The cumulative cap still holds: a first refund of 4,000 fits the life's 6,000; another 4,000 does not.
    await expect(refund(4_000)).resolves.toMatchObject({ ok: true });
    await expect(refund(4_000)).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    // A capability the collection's entry grants no mitigation for is refused.
    await expect(refund(1_000, { capability: PAY })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("refuses a mitigation refund whose recorded act's reservation was released, as a collection that failed (CAP-31c)", async () => {
    let collected: string | undefined;
    const { ledger, advance } = stand([{ window: "mandate_life", currency: "EUR", amount_micro: 6_000 * MICRO_PER_MINOR }, ...WIDE.slice(1)], {
      mitigationEnvelope: () => collected,
    });
    const collection = await ledger.reserve(
      act(COLLECT, { direction: "in", currency: "EUR", amount_minor: 5_000 }, { mitigation: { capabilities: [REFUND], target: { resource_type: "funding.payment", id: "pay_1" } } }),
    );
    if (!collection.ok) throw new Error("refused");
    collected = collection.reservation_id;
    advance(120 * 24 * 3_600_000);
    ledger.setMandate(mandate([{ window: "mandate_life", currency: "EUR", amount_micro: 6_000 * MICRO_PER_MINOR }, ...WIDE.slice(1)], { state: "expired" }));
    // The collection never took the money: its reservation is released, so no refund books against it.
    await ledger.release({ reservation_id: collection.reservation_id, correlation_id: "cor_failed_collection" });
    await expect(
      ledger.reserve(
        act(REFUND, { direction: "refund", currency: "EUR", amount_minor: 1_000, refundable_minor: 5_000, mitigation: true }, { envelope_id: "env_mitigation", effect_deadline: new Date(NOW.getTime() + 121 * 24 * 3_600_000) }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("refuses a vendor total in another currency, leaving the reservation held", async () => {
    const { ledger } = stand(WIDE);
    const paid = await ledger.reserve(act(PAY, out()));
    if (!paid.ok) throw new Error("refused");
    await expect(
      ledger.settle({ reservation_id: paid.reservation_id, vendor_total: { currency: "USD", amount_minor: AMOUNT }, correlation_id: "cor_usd" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(ledger.reservations().find((r) => r.reservation_id === paid.reservation_id)?.state).toBe("reserved");
  });

  it("refuses a vendor total that is not a non-negative whole number of minor units the ledger counts, as the route's MINOR schema does", async () => {
    const { ledger } = stand(WIDE);
    const paid = await ledger.reserve(act(PAY, out()));
    if (!paid.ok) throw new Error("refused");
    for (const amount_minor of [-1, 1.5, Number.MAX_SAFE_INTEGER]) {
      await expect(
        ledger.settle({ reservation_id: paid.reservation_id, vendor_total: { currency: "EUR", amount_minor }, correlation_id: "cor_bad" }),
      ).rejects.toMatchObject({ code: "conflict" });
    }
    expect(ledger.reservations().find((r) => r.reservation_id === paid.reservation_id)?.state).toBe("reserved");
  });

  it("books every other reservation out, so slice 2's buckets and their exposure caps stand as they were", async () => {
    const { ledger } = stand([{ window: "utc_month", currency: "EUR", exposure_micro: 1_000 }, ...WIDE]);
    await expect(
      ledger.reserve(act(PAY, undefined, { amounts: [{ currency: "EUR", amount_micro: 500 }], exposure_micro: 2_000 })),
    ).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    await expect(ledger.reserve(act(PAY, undefined, { amounts: [{ currency: "EUR", amount_micro: 500 }], exposure_micro: 500 }))).resolves.toMatchObject({
      ok: true,
    });
    expect(new Set(ledger.buckets("mandate", MANDATE).map((b) => b.direction))).toEqual(new Set(["out"]));
  });

  it("holds a committed money act for its vendor outcome, past recovery, where any other committed act settles at its reservation", async () => {
    const { ledger } = stand(WIDE);
    const { ports } = memoryRuntimePorts({ app: "funding", now: () => NOW });
    ports.agent_authority = { ...ports.agent_authority!, ledger };
    const payout = await ledger.reserve(act(PAY, out()));
    const plain = await ledger.reserve(act(PAY, undefined, { amounts: [{ currency: "EUR", amount_micro: 500 }] }));
    if (!payout.ok || !plain.ok) throw new Error("refused");
    const finish = (reservation_id: string, money?: "out") =>
      finishMandatedAct({
        ports,
        act: { kind: "reserved", reservation_id, mandate_id: MANDATE, ...(money === undefined ? {} : { money }) },
        outcome: "committed",
        capability: PAY,
        correlation_id: "cor_finish",
      });
    await expect(finish(payout.reservation_id, "out")).resolves.toBe(true);
    await expect(finish(plain.reservation_id)).resolves.toBe(true);
    expect(ledger.recover(new Date(NOW.getTime() + 30 * 24 * 3_600_000))).toBe(0);
    const state = (id: string) => ledger.reservations().find((r) => r.reservation_id === id);
    expect(state(payout.reservation_id)).toMatchObject({ state: "reserved", indeterminate: true });
    expect(state(plain.reservation_id)).toMatchObject({ state: "settled" });
    // The outcome drain settles it to the vendor's total.
    await ledger.settle({ reservation_id: payout.reservation_id, vendor_total: { currency: "EUR", amount_minor: AMOUNT + 300 }, correlation_id: "cor_outcome" });
    expect(state(payout.reservation_id)).toMatchObject({ state: "settled", settled_micro: (AMOUNT + 300) * MICRO_PER_MINOR });
  });
});

describe("the reserve and settle bodies for money (CAP-18c)", () => {
  const registry = new Registry();
  declareAgentLedgerCapabilities({ now: () => NOW }, registry);
  type Parser = { safeParse(v: unknown): { success: boolean; error?: { issues: { path: PropertyKey[] }[] } } };
  const reserve = registry.get(AGENT_LEDGER_NAMES.reserve)!.input as Parser;
  const settle = registry.get(AGENT_LEDGER_NAMES.settle)!.input as Parser;
  const failsAt = (parser: Parser, body: unknown) => {
    const parsed = parser.safeParse(body);
    return parsed.success ? [] : (parsed.error?.issues ?? []).map((issue) => issue.path.join("."));
  };
  const body = (money: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    operation_id: "bop:funding:payouts:pyt_1:out",
    agent_sub: AGENT,
    envelope_id: "env_01",
    app: "funding",
    kind: "act",
    mandate_id: MANDATE,
    capability: PAY,
    payload_hash: HASH,
    amounts: [],
    count: 1,
    exposure_micro: 0,
    effect_deadline: "2026-05-07T19:00:00Z",
    ...(money === undefined ? {} : { money }),
    ...over,
  });

  it("takes an out with its fee ceiling, an in, and a refund with its remainder and optional mitigation", () => {
    expect(failsAt(reserve, body({ direction: "out", currency: "EUR", amount_minor: AMOUNT, fee_ceiling: FEE }))).toEqual([]);
    expect(failsAt(reserve, body({ direction: "in", currency: "EUR", amount_minor: AMOUNT }))).toEqual([]);
    expect(failsAt(reserve, body({ direction: "refund", currency: "EUR", amount_minor: AMOUNT, refundable_minor: AMOUNT, mitigation: true }))).toEqual([]);
  });

  it("refuses a movement missing its direction's field, carrying another's, in no currency of money, or beside amounts", () => {
    expect(failsAt(reserve, body({ direction: "out", currency: "EUR", amount_minor: AMOUNT }))).toEqual(["money.fee_ceiling"]);
    expect(failsAt(reserve, body({ direction: "in", currency: "EUR", amount_minor: AMOUNT, fee_ceiling: FEE }))).toEqual(["money.fee_ceiling"]);
    expect(failsAt(reserve, body({ direction: "refund", currency: "EUR", amount_minor: AMOUNT }))).toEqual(["money.refundable_minor"]);
    expect(failsAt(reserve, body({ direction: "in", currency: "EUR", amount_minor: AMOUNT, mitigation: true }))).toEqual(["money.mitigation"]);
    expect(failsAt(reserve, body({ direction: "exposure", currency: "EUR", amount_minor: AMOUNT }))).toEqual(["money.direction"]);
    expect(failsAt(reserve, body({ direction: "in", currency: "XXX", amount_minor: AMOUNT }))).toEqual(["money.currency"]);
    expect(failsAt(reserve, body({ direction: "in", currency: "EUR", amount_minor: 0 }))).toEqual(["money.amount_minor"]);
    expect(failsAt(reserve, body({ direction: "in", currency: "EUR", amount_minor: 1.5 }))).toEqual(["money.amount_minor"]);
    expect(
      failsAt(reserve, body({ direction: "in", currency: "EUR", amount_minor: AMOUNT }, { amounts: [{ currency: "EUR", amount_micro: 1 }] })),
    ).toEqual(["amounts"]);
    expect(failsAt(reserve, { ...body({ direction: "in", currency: "EUR", amount_minor: AMOUNT }), kind: "sandbox", ceiling_count: 1 })).toContain("money");
  });

  it("settles a vendor total in minor units, alone", () => {
    const reservation_id = "rsv_01JD0000000000000000000000";
    expect(failsAt(settle, { reservation_id, vendor_total: { currency: "EUR", amount_minor: OUT_MINOR } })).toEqual([]);
    expect(failsAt(settle, { reservation_id, vendor_total: { currency: "EUR", amount_minor: OUT_MINOR }, amount_micro: 1 })).toEqual(["amounts"]);
    expect(failsAt(settle, { reservation_id, vendor_total: { currency: "EUR", amount_minor: -1 } })).toEqual(["vendor_total.amount_minor"]);
  });
});

describe("the payment_outcome_overdue inbox kind (CONN-22)", () => {
  it("is admitted by the newest ck_inbox_item_kind and by post_inbox_item's input", () => {
    const dir = new URL("../migrations/", import.meta.url);
    const files = readdirSync(dir).filter((name) => /^\d{4}_.*\.sql$/.test(name)).sort();
    let kinds: string[] = [];
    for (const file of files) {
      const check = /CONSTRAINT ck_inbox_item_kind CHECK \(\s*kind IN \(([^)]*)\)/.exec(readFileSync(new URL(file, dir), "utf8"));
      if (check !== null) kinds = [...check[1]!.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!);
    }
    expect(kinds).toContain("payment_outcome_overdue");
    const registry = new Registry();
    declareInboxCapabilities({ directory: { isCloudAgent: async () => false, sponsorOf: async () => undefined, requestedBy: async () => false } }, registry);
    const post = registry.get(INBOX_NAMES.post_capability)!.input as { safeParse(v: unknown): { success: boolean } };
    const item = {
      kind: "payment_outcome_overdue",
      app: "funding",
      ref_id: "pyt_1",
      rendered: "A payout's outcome is overdue.",
      recipient_sub: GRANTOR,
      deadline: "2026-05-10T00:00:00Z",
      correlation_id: "cor_overdue",
    };
    expect(post.safeParse(item).success).toBe(true);
  });

  it("comes in the migration whose bucket direction check admits only out, in and refund, in the unique key", () => {
    const sql = readFileSync(new URL("../migrations/0020_agent_ledger_money.sql", import.meta.url), "utf8");
    expect(sql).toMatch(/CONSTRAINT ck_agent_ledger_bucket_direction CHECK \(direction IN \('out', 'in', 'refund'\)\)/);
    expect(sql).toMatch(/UNIQUE \(kind, subject, window_kind, window_start, currency, direction\)/);
  });
});
