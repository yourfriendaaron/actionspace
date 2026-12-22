/**
 * The payment port's kit is honest and its stand-in scripts every vendor
 * outcome (`CONN-22`, `CONN-19`, `DATA-12`, `DATA-14`, `OBS-09`, as-cvg.2):
 * `runPaymentProviderKit` passes the scripted stand-in with its wire checks
 * skipped, passes the ExamplePay reference adapter over its recorded
 * exchanges with every check run, fails eight broken adapters, each by a
 * named check, and reports nine more to `on_warning`, each by a named warning. `createScriptedPaymentProvider` scripts accepted, refused,
 * unavailable, timeout, pending then succeeded, failed, expired, disputed and
 * refunded at the vendor, counts moves per key and per record, and reaches no
 * network.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaymentLinkRequest, PayoutRequest } from "../src/index.js";
import {
  PAYMENT_KIT_ACCOUNT_NUMBER,
  PAYMENT_KIT_CHECKS,
  PAYMENT_KIT_WIRE_CHECKS,
  createScriptedPaymentProvider,
  runPaymentProviderKit,
} from "../src/testing.js";
import type { PaymentKitCheckName, PaymentKitExchange, PaymentKitReport, PaymentKitWarning, PaymentKitWarningName } from "../src/testing.js";
import { EXAMPLEPAY_API_KEY, createExamplePayAdapter } from "./fixtures/examplepay-adapter.js";
import type { ExamplePayFault, ExamplePayWarnedFault } from "./fixtures/examplepay-adapter.js";

const exchanges = JSON.parse(readFileSync(new URL("./fixtures/examplepay-exchanges.json", import.meta.url), "utf8")) as PaymentKitExchange[];

const failing = (report: PaymentKitReport): PaymentKitCheckName[] => report.checks.filter((check) => !check.ok).map((check) => check.name);

function runExamplePay(fault?: ExamplePayFault): Promise<PaymentKitReport> {
  return runPaymentProviderKit({ create: (fetch, deps) => createExamplePayAdapter(fetch, deps, fault), exchanges, call_limit_ms: 2000 });
}

describe("runPaymentProviderKit", () => {
  it("passes the scripted stand-in and skips the wire checks, since a stand-in has no wire", async () => {
    const report = await runPaymentProviderKit({ create: (_fetch, deps) => createScriptedPaymentProvider({ now: deps.now }) });
    expect(report.wire).toBe(false);
    expect(report.checks.map((check) => check.name)).toEqual([...PAYMENT_KIT_CHECKS]);
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.checks.filter((check) => check.skipped).map((check) => check.name)).toEqual([...PAYMENT_KIT_WIRE_CHECKS]);
    expect(report.ok).toBe(true);
  });

  it("runs every check, the wire checks included, on an adapter given create(fetch) and recorded exchanges", async () => {
    const report = await runExamplePay();
    expect(report.wire).toBe(true);
    expect(report.checks.map((check) => check.name)).toEqual([...PAYMENT_KIT_CHECKS]);
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.checks.filter((check) => check.skipped)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it.each([
    ["a fresh key per retry", "fresh_key", ["one_key_per_retry"]],
    ["a dropped record_ref", "dropped_record_ref", ["record_ref_carried"]],
    ["a float amount", "float_amount", ["integer_minor_units"]],
    ["a wrong exponent", "wrong_exponent", ["currency_exponent"]],
    ["a refund above the remainder accepted", "refund_above_accepted", ["refund_above_remainder"]],
    ["a vendor state left unmapped", "state_unmapped", ["vendor_states_mapped"]],
    ["an account number in a thrown message", "account_thrown", ["no_leak"]],
    ["an account number in a status answer", "account_status", ["no_leak"]],
  ] as const)("fails %s by its named check", async (_name, fault, named) => {
    const report = await runExamplePay(fault);
    expect(report.ok).toBe(false);
    expect(failing(report)).toEqual(named);
    for (const name of named) expect(report.checks.find((check) => check.name === name)?.detail).toBeTruthy();
  });

  const warned = async (fault?: ExamplePayFault): Promise<{ report: PaymentKitReport; warnings: PaymentKitWarning[] }> => {
    const warnings: PaymentKitWarning[] = [];
    const report = await runPaymentProviderKit({
      create: (fetch, deps) => createExamplePayAdapter(fetch, deps, fault),
      exchanges,
      call_limit_ms: 2000,
      on_warning: (warning) => void warnings.push(warning),
    });
    return { report, warnings };
  };

  it.each<[ExamplePayWarnedFault, PaymentKitWarningName]>([
    ["refund_unanswered_refused", "refund_status_mapping"],
    ["refund_throws", "refund_status_mapping"],
    ["cancel_unanswered_refused", "cancel_status_mapping"],
    ["status_throws", "read_status_mapping"],
    ["reconcile_unanswered_failed", "read_status_mapping"],
    ["refund_fresh_key", "one_key_every_move"],
    ["payout_fresh_key", "one_key_every_move"],
    ["refund_in_major_units", "amount_every_move"],
    ["payout_in_major_units", "amount_every_move"],
  ])("warns of %s by %s and leaves every check as it was", async (fault, named) => {
    const { report, warnings } = await warned(fault);
    expect(warnings.map((warning) => warning.name)).toEqual([named]);
    expect(warnings[0]?.detail).toBeTruthy();
    expect(report).toEqual(await runExamplePay());
  });

  it("warns of nothing on the reference adapter, nor on a stand-in, which has no wire", async () => {
    expect((await warned()).warnings).toEqual([]);
    const onWarning = vi.fn();
    await runPaymentProviderKit({ create: (_fetch, deps) => createScriptedPaymentProvider({ now: deps.now }), on_warning: onWarning });
    expect(onWarning).not.toHaveBeenCalled();
  });

  it("runs the warned cases only when on_warning is given, so a run without it is no longer", async () => {
    const sent = async (on_warning?: (warning: PaymentKitWarning) => void): Promise<number> => {
      let calls = 0;
      await runPaymentProviderKit({
        create: (fetch, deps) =>
          createExamplePayAdapter((input, init) => {
            calls += 1;
            return fetch(input, init);
          }, deps),
        exchanges,
        call_limit_ms: 2000,
        ...(on_warning === undefined ? {} : { on_warning }),
      });
      return calls;
    };
    expect(await sent(() => undefined)).toBeGreaterThan(await sent());
  });

  it("never names the account number or the adapter's key in a check's detail", async () => {
    const details = JSON.stringify((await runExamplePay("account_thrown")).checks);
    expect(details).not.toContain(PAYMENT_KIT_ACCOUNT_NUMBER);
    expect(details).not.toContain(EXAMPLEPAY_API_KEY);
  });

  it("fails a recording that leaves a money state unmapped", async () => {
    const partial = exchanges.filter((exchange) => !exchange.case.startsWith("status:card_link:disputed"));
    const report = await runPaymentProviderKit({ create: (fetch, deps) => createExamplePayAdapter(fetch, deps), exchanges: partial, call_limit_ms: 2000 });
    expect(failing(report)).toEqual(["vendor_states_mapped"]);
    expect(report.checks.find((check) => check.name === "vendor_states_mapped")?.detail).toContain("disputed");
  });
});

describe("createScriptedPaymentProvider", () => {
  const NOW = new Date("2026-11-04T09:00:00.000Z");
  const link = (id: string, overrides: Partial<PaymentLinkRequest> = {}): PaymentLinkRequest => ({
    idempotency_key: `bop:funding:purchase:${id}:in`,
    record_ref: `purchase:${id}`,
    amount_minor: 10000,
    currency: "USD",
    description: { business_short_name: "Acme", record_id: id },
    expires_at: new Date(NOW.getTime() + 3600_000),
    ...overrides,
  });
  const payout = (id: string, overrides: Partial<PayoutRequest> = {}): PayoutRequest => ({
    idempotency_key: `bop:funding:delivery:${id}:out`,
    record_ref: `delivery:${id}`,
    amount_minor: 2500,
    currency: "USD",
    rail: "bank",
    instrument_ref: "inst_supplier_1",
    remittance: { business_short_name: "Acme", record_id: id },
    ...overrides,
  });
  const provider = () => createScriptedPaymentProvider({ now: () => NOW });
  const statusOf = async (scripted: ReturnType<typeof provider>, payment_id: string, rail: "card_link" | "bank" = "card_link") => {
    const result = await scripted.status({ payment_id, rail });
    if (result.outcome !== "accepted") throw new Error(`status answered ${result.outcome}`);
    return result;
  };
  const created = async (scripted: ReturnType<typeof provider>, request: PaymentLinkRequest): Promise<string> => {
    const result = await scripted.createPaymentLink(request);
    if (result.outcome !== "accepted") throw new Error(`createPaymentLink answered ${result.outcome}`);
    return result.payment_id;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("scripts accepted, refused, unavailable and timeout, and a timed-out move answers its first result on retry without moving twice", async () => {
    const scripted = provider();
    scripted.respond("pay", "refused", "unavailable", "timeout");
    expect(await scripted.pay(payout("del_1"))).toEqual({ outcome: "refused", reason: "vendor_refused", status: 422 });
    expect(await scripted.pay(payout("del_1"))).toEqual({ outcome: "retryable", status: 503 });
    expect(scripted.movesPerKey(payout("del_1").idempotency_key)).toBe(0);
    expect(await scripted.pay(payout("del_1"))).toEqual({ outcome: "retryable" });
    const retried = await scripted.pay(payout("del_1"));
    expect(retried).toMatchObject({ outcome: "accepted" });
    expect(await scripted.pay(payout("del_1"))).toEqual(retried);
    expect(scripted.movesPerKey(payout("del_1").idempotency_key)).toBe(1);
    expect(scripted.movesPerRecord("delivery:del_1")).toBe(1);
    expect(await scripted.reconcile(payout("del_1").idempotency_key)).toEqual({ outcome: "accepted", answer: "sent" });
    expect(await scripted.reconcile("bop:funding:delivery:del_never:out")).toEqual({ outcome: "accepted", answer: "failed" });
  });

  it("refuses the same key with another payload, and counts a second key for one record as a second move", async () => {
    const scripted = provider();
    await scripted.pay(payout("del_2"));
    expect(await scripted.pay(payout("del_2", { amount_minor: 2600 }))).toEqual({ outcome: "refused", reason: "key_reused", status: 422 });
    await scripted.pay(payout("del_2", { idempotency_key: "another-key" }));
    expect(scripted.movesPerKey(payout("del_2").idempotency_key)).toBe(1);
    expect(scripted.movesPerRecord("delivery:del_2", "pay")).toBe(2);
  });

  it("scripts pending then succeeded at the vendor", async () => {
    const scripted = provider();
    scripted.outcomes("purchase:pur_1", "pending", "succeeded");
    const id = await created(scripted, link("pur_1"));
    expect((await statusOf(scripted, id)).state).toBe("pending");
    expect(await statusOf(scripted, id)).toEqual({ outcome: "accepted", state: "succeeded", currency: "USD", amount_minor: 10000, refunded_minor: 0, disputed_minor: 0, fee_minor: 0 });
    expect((await statusOf(scripted, id)).state).toBe("succeeded");
  });

  it.each(["failed", "expired"] as const)("scripts %s at the vendor, and refuses a refund of it", async (state) => {
    const scripted = provider();
    scripted.outcomes("purchase:pur_f", state);
    const id = await created(scripted, link("pur_f"));
    expect((await statusOf(scripted, id)).state).toBe(state);
    expect(await scripted.refund({ idempotency_key: "rf_f", record_ref: "purchase:pur_f", payment_id: id, amount_minor: 100, currency: "USD" })).toMatchObject({ outcome: "refused" });
  });

  it("scripts disputed at the vendor, and refuses every refund", async () => {
    const scripted = provider();
    scripted.outcomes("purchase:pur_d", "disputed");
    const id = await created(scripted, link("pur_d"));
    expect(await statusOf(scripted, id)).toMatchObject({ state: "disputed", disputed_minor: 10000 });
    expect(await scripted.refund({ idempotency_key: "rf_d", record_ref: "purchase:pur_d", payment_id: id, amount_minor: 1, currency: "USD" })).toMatchObject({ outcome: "refused" });
  });

  it("scripts a refund made at the vendor, which reports refunded with no refund through the port", async () => {
    const scripted = provider();
    scripted.outcomes("purchase:pur_r", "succeeded", "refunded");
    const id = await created(scripted, link("pur_r"));
    expect((await statusOf(scripted, id)).state).toBe("succeeded");
    expect(await statusOf(scripted, id)).toMatchObject({ state: "refunded", refunded_minor: 10000 });
    expect(scripted.movesPerRecord("purchase:pur_r", "refund")).toBe(0);
  });

  it("refunds within the remainder, refuses above it and in another currency, and reports partial refunds exactly", async () => {
    const scripted = provider();
    const id = await created(scripted, link("pur_p"));
    const refund = (key: string, amount_minor: number, currency = "USD") => scripted.refund({ idempotency_key: key, record_ref: "purchase:pur_p", payment_id: id, amount_minor, currency });
    expect(await refund("rf_early", 100)).toEqual({ outcome: "refused", reason: "not_open", status: 409 });
    expect((await statusOf(scripted, id)).state).toBe("succeeded");
    expect(await refund("rf_1", 4000)).toMatchObject({ outcome: "accepted" });
    expect((await statusOf(scripted, id)).state).toBe("partially_refunded");
    expect(await refund("rf_eur", 100, "EUR")).toEqual({ outcome: "refused", reason: "currency_mismatch" });
    expect(await refund("rf_2", 6001)).toEqual({ outcome: "refused", reason: "exceeds_remainder", status: 422 });
    expect(await refund("rf_3", 6000)).toMatchObject({ outcome: "accepted" });
    expect(await statusOf(scripted, id)).toMatchObject({ state: "refunded", refunded_minor: 10000 });
    expect(scripted.movesPerRecord("purchase:pur_p", "refund")).toBe(2);
    expect(scripted.movesPerRecord("purchase:pur_p", "createPaymentLink")).toBe(1);
  });

  it("cancels an open link, which then reads expired, and refuses to cancel a paid one", async () => {
    const scripted = provider();
    const open = await created(scripted, link("pur_c"));
    expect(await scripted.cancelCollection({ idempotency_key: "cancel_c", record_ref: "purchase:pur_c", payment_id: open })).toEqual({ outcome: "accepted", payment_id: open });
    expect((await statusOf(scripted, open)).state).toBe("expired");
    const paid = await created(scripted, link("pur_paid"));
    await statusOf(scripted, paid);
    expect(await scripted.cancelCollection({ idempotency_key: "cancel_paid", record_ref: "purchase:pur_paid", payment_id: paid })).toEqual({ outcome: "refused", reason: "not_open", status: 409 });
  });

  it("refuses an undeclared currency or rail, a fractional amount and a link already expired", async () => {
    const scripted = createScriptedPaymentProvider({ now: () => NOW, currencies: ["USD"], rails: ["card_link"] });
    expect(await scripted.createPaymentLink(link("pur_x", { currency: "EUR" }))).toEqual({ outcome: "refused", reason: "unsupported_currency" });
    expect(await scripted.createPaymentLink(link("pur_y", { amount_minor: 100.5 }))).toEqual({ outcome: "refused", reason: "invalid_amount" });
    expect(await scripted.createPaymentLink(link("pur_z", { expires_at: new Date(NOW.getTime() - 1) }))).toEqual({ outcome: "refused", reason: "invalid_request" });
    expect(await scripted.pay(payout("del_x"))).toEqual({ outcome: "refused", reason: "unsupported_rail" });
    expect(scripted.fee_ceilings).toEqual([{ rail: "card_link", currency: "USD", fixed_minor: 30, basis_points: 290 }]);
  });

  it("reaches no network", async () => {
    const network = vi.fn(() => Promise.reject(new Error("the stand-in reached the network")));
    vi.stubGlobal("fetch", network);
    const scripted = provider();
    const id = await created(scripted, link("pur_n"));
    await statusOf(scripted, id);
    await scripted.refund({ idempotency_key: "rf_n", record_ref: "purchase:pur_n", payment_id: id, amount_minor: 1, currency: "USD" });
    await scripted.pay(payout("del_n"));
    await scripted.reconcile(link("pur_n").idempotency_key);
    await scripted.cancelCollection({ idempotency_key: "cancel_n", record_ref: "purchase:pur_n", payment_id: id });
    expect(network).not.toHaveBeenCalled();
  });
});
