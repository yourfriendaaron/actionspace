/**
 * The in-memory agent ledger's money (`CAP-18c`, `OBS-10`, `CAP-31c`): a
 * payout settled above what it reserved, amount plus fee ceiling, is recorded
 * as reported and logs `money_fee_over_ceiling`; a mandate-level count cap
 * binds payouts and refunds as an entry's does; an act records only the
 * mitigation its mandate entry grants.
 * The full direction rules are pinned in the kernel's
 * `agent-ledger-money.test.ts` and its live tier.
 */

import { describe, expect, it } from "vitest";
import { MICRO_PER_MINOR, createMemoryAgentLedger } from "../src/index.js";
import type { ActReserve, MandateCap, MemoryAgentLedgerMandate, MoneyReserve } from "../src/index.js";
import { captureLogger } from "../src/testing.js";

const NOW = new Date("2026-05-07T18:54:00Z");
const AGENT = "agt_01JD0000000000000000000000";
const MANDATE = "mdt_01JD0000000000000000000001";
const GRANTOR = "usr_grantor";
/** No real account or card: an opaque canary no log line may carry. */
const CANARY = "acct_canary_4111";

const GBP_CAP: MandateCap = { window: "mandate_life", currency: "GBP", amount_micro: 100_000 * MICRO_PER_MINOR };

/** An active mandate over GBP money with wide grantor and organisation budgets, so its own caps bind. */
function world(mandate: Partial<Pick<MemoryAgentLedgerMandate, "caps" | "entries">> = {}) {
  const ledger = createMemoryAgentLedger({ now: () => NOW, organisationOf: () => "acme" });
  ledger.setMandate({
    id: MANDATE,
    chain_id: MANDATE,
    grantor_sub: GRANTOR,
    agent_ids: [AGENT],
    state: "active",
    not_before: new Date("2026-04-20T08:00:00Z"),
    chain_not_before: new Date("2026-04-20T08:00:00Z"),
    not_after: new Date("2026-08-01T00:00:00Z"),
    caps: [GBP_CAP],
    entries: [{ capability: "funding.pay_supplier", caps: [GBP_CAP] }],
    ...mandate,
  });
  for (const [kind, subject] of [
    ["grantor", GRANTOR],
    ["organisation", "acme"],
  ] as const) {
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "GBP", limit_micro: 1e15, limit_count: null });
    ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: 1_000 });
  }
  return ledger;
}

const act = (capability: string, money: MoneyReserve | undefined, over: Partial<ActReserve> = {}): ActReserve => ({
  kind: "act",
  operation_id: "bop:funding:funding.purchase_delivery:dlv_1:out",
  agent_sub: AGENT,
  envelope_id: "env_01",
  app: "funding",
  correlation_id: "cor_money",
  mandate_id: MANDATE,
  capability,
  payload_hash: "a".repeat(64),
  amounts: [],
  count: 0,
  exposure_micro: 0,
  effect_deadline: new Date(NOW.getTime() + 3_600_000),
  ...(money === undefined ? {} : { money }),
  ...over,
});

describe("money_fee_over_ceiling (CAP-18c, OBS-10)", () => {
  it("records a payout's vendor total above its reservation and logs it, carrying no canary", async () => {
    const logger = captureLogger();
    const ledger = createMemoryAgentLedger({ now: () => NOW, organisationOf: () => "acme", logger });
    ledger.setMandate({
      id: MANDATE,
      chain_id: MANDATE,
      grantor_sub: "usr_grantor",
      agent_ids: [AGENT],
      state: "active",
      not_before: new Date("2026-04-20T08:00:00Z"),
      chain_not_before: new Date("2026-04-20T08:00:00Z"),
      not_after: new Date("2026-08-01T00:00:00Z"),
      caps: [{ window: "day", currency: "EUR", amount_micro: 1e14 }],
    });
    for (const [kind, subject] of [
      ["grantor", "usr_grantor"],
      ["organisation", "acme"],
    ] as const) {
      ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "EUR", limit_micro: 1e15, limit_count: null });
    }
    const verdict = await ledger.reserve({
      kind: "act",
      operation_id: "bop:funding:payouts:pyt_1:out",
      agent_sub: AGENT,
      envelope_id: "env_01",
      app: "funding",
      correlation_id: CANARY,
      mandate_id: MANDATE,
      payload_hash: "a".repeat(64),
      amounts: [],
      count: 0,
      exposure_micro: 0,
      effect_deadline: new Date(NOW.getTime() + 3_600_000),
      money: { direction: "out", currency: "EUR", amount_minor: 10_000, fee_ceiling: { fixed_minor: 30, basis_points: 290 } },
    });
    if (!verdict.ok) throw new Error("refused");
    await ledger.settle({ reservation_id: verdict.reservation_id, vendor_total: { currency: "EUR", amount_minor: 10_400 }, correlation_id: "cor_over" });
    logger.expectEvent("money_fee_over_ceiling", { reservation_id: verdict.reservation_id, currency: "EUR", correlation_id: "cor_over" });
    expect(ledger.buckets("mandate", MANDATE)[0]).toMatchObject({ direction: "out", settled_micro: 10_400 * MICRO_PER_MINOR, reserved_micro: 0 });
    expect(JSON.stringify(logger.lines)).not.toContain(CANARY);
  });
});

describe("a confirmed money act waives its per-act cap alone (CAP-34c, CAP-30c)", () => {
  it("refuses an act above its entry's per-act cap, books it once confirmed, and still refuses it past the cumulative cap", async () => {
    const ledger = createMemoryAgentLedger({ now: () => NOW, organisationOf: () => "acme" });
    const capability = "funding.pay_supplier";
    ledger.setMandate({
      id: MANDATE,
      chain_id: MANDATE,
      grantor_sub: "usr_grantor",
      agent_ids: [AGENT],
      state: "active",
      not_before: new Date("2026-04-20T08:00:00Z"),
      chain_not_before: new Date("2026-04-20T08:00:00Z"),
      not_after: new Date("2026-08-01T00:00:00Z"),
      caps: [],
      entries: [
        {
          capability,
          per_act: { currency: "GBP", amount_micro: 40_000 * MICRO_PER_MINOR },
          caps: [{ window: "mandate_life", currency: "GBP", amount_micro: 100_000 * MICRO_PER_MINOR }],
        },
      ],
    });
    for (const [kind, subject] of [
      ["grantor", "usr_grantor"],
      ["organisation", "acme"],
    ] as const) {
      ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "GBP", limit_micro: 1e15, limit_count: null });
    }
    const reserve = (n: number, amount_minor: number, confirmed: boolean) =>
      ledger.reserve({
        kind: "act",
        operation_id: `bop:funding:funding.purchase_delivery:dlv_${String(n)}:out`,
        agent_sub: AGENT,
        envelope_id: "env_01",
        app: "funding",
        correlation_id: `cor_${String(n)}`,
        mandate_id: MANDATE,
        capability,
        payload_hash: String(n).repeat(64).slice(0, 64),
        amounts: [],
        count: 0,
        exposure_micro: 0,
        effect_deadline: new Date(NOW.getTime() + 3_600_000),
        money: { direction: "out", currency: "GBP", amount_minor, fee_ceiling: { fixed_minor: 25, basis_points: 0 }, ...(confirmed ? { confirmed: true as const } : {}) },
      });
    await expect(reserve(1, 45_000, false)).rejects.toMatchObject({ status: 403 });
    await expect(reserve(1, 45_000, true)).resolves.toMatchObject({ ok: true });
    await expect(reserve(2, 40_000, false)).resolves.toMatchObject({ ok: true });
    // 45,025 and 40,025 held: a confirmed 20,000 would pass the GBP 1,000 cap.
    await expect(reserve(3, 20_000, true)).resolves.toMatchObject({ ok: false });
    const bucket = ledger.buckets("mandate", `${MANDATE}/${capability}`).find((one) => one.currency === "GBP");
    expect(bucket?.reserved_micro).toBe(85_050 * MICRO_PER_MINOR);
  });
});

describe("a mandate-level count cap (CAP-18c)", () => {
  it("binds payouts and refunds as an entry's buckets do, booking one move each", async () => {
    const ledger = world({ caps: [GBP_CAP, { window: "mandate_life", count: 2 }] });
    const payout = (n: number) =>
      ledger.reserve(
        act("funding.pay_supplier", { direction: "out", currency: "GBP", amount_minor: 10_000, fee_ceiling: { fixed_minor: 25, basis_points: 0 } }, { operation_id: `bop:funding:funding.purchase_delivery:dlv_${String(n)}:out` }),
      );
    await expect(payout(1)).resolves.toMatchObject({ ok: true });
    await expect(payout(2)).resolves.toMatchObject({ ok: true });
    await expect(payout(3)).resolves.toMatchObject({ ok: false, reason: "budget_exhausted" });
    expect(ledger.buckets("mandate", MANDATE).find((one) => one.currency === "XXX")).toMatchObject({ reserved_count: 2, limit_count: 2 });
  });
});

describe("an act's recorded mitigation (CAP-31c)", () => {
  it("is refused at reserve when its mandate entry grants it not, and recorded when it does", async () => {
    const capability = "funding.collect_match_contribution";
    const ledger = world({ entries: [{ capability, caps: [GBP_CAP], mitigation: ["funding.refund_match_contribution"] }] });
    const collect = (mitigation: readonly string[]) =>
      ledger.reserve(act(capability, { direction: "in", currency: "GBP", amount_minor: 5_000 }, { count: 1, mitigation: { capabilities: mitigation } }));
    await expect(collect(["funding.collect_match_contribution"])).rejects.toMatchObject({ status: 403 });
    await expect(collect(["funding.refund_match_contribution"])).resolves.toMatchObject({ ok: true });
    expect(ledger.reservations().at(-1)?.mitigation).toEqual({ capabilities: ["funding.refund_match_contribution"] });
  });
});
