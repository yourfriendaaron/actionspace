/**
 * The money records in memory (`CAP-34b`, `CAP-34d`, `OBS-10`): one payout,
 * one open or succeeded collection and one mitigation refund per record; the
 * refundable remainder; concurrent refunds bounded by what was collected; the
 * vendor's drift recorded and logged; a rolled-back unit leaving nothing.
 * The PostgreSQL store's same guarantees are `runtime-pg/test/live/payments.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { createMemoryMoneyStore, refundRemainder } from "../src/index.js";
import type { MemoryMoneyStore, PayableRef, PayeeWrite, PaymentRecord, UnitOfWork } from "../src/index.js";
import { captureLogger, createMemoryDomainHandles } from "../src/testing.js";
import type { CaptureLogger } from "../src/testing.js";

const PURCHASE: PayableRef = { type: "funding.purchase_request", id: "pr_a" };
const SUPPLIER: PayeeWrite = {
  display_name: "Supplier One",
  rail: "bank",
  currency: "GBP",
  instrument_ref: "ba_ref_001",
  details_hash: "a".repeat(64),
};
const EXPIRES = new Date("2026-11-18T12:00:00Z");

interface World {
  store: MemoryMoneyStore;
  log: CaptureLogger;
  inUnit<T>(work: (unit: UnitOfWork) => Promise<T>, end?: "commit" | "rollback"): Promise<T>;
}

function world(): World {
  const log = captureLogger();
  const store = createMemoryMoneyStore({ logger: log });
  const handles = createMemoryDomainHandles();
  return {
    store,
    log,
    async inUnit(work, end = "commit") {
      const unit = await handles.begin({ domain: "funding", read_only: false });
      const result = await work(unit);
      await unit[end]();
      return result;
    },
  };
}

async function collected(w: World, amount = 35_000, payable = PURCHASE): Promise<PaymentRecord> {
  return w.inUnit(async (tx) => {
    const opened = await w.store.openCollection(tx, {
      collection_id: `col_${payable.id}`,
      payable,
      operation_id: `bop:funding:purchase_request:${payable.id}:in`,
      amount_minor: amount,
      currency: "GBP",
      expires_at: EXPIRES,
    });
    if (opened === "duplicate") throw new Error("duplicate");
    const payment = await w.store.recordCollected(tx, { collection_id: opened.collection_id, payment_id: `pay_${payable.id}`, collected_minor: amount, currency: "GBP" });
    if (typeof payment === "string") throw new Error(payment);
    return payment;
  });
}

describe("one payable record pays at most once", () => {
  it("refuses a second payout for one payable record, whatever the first's state", async () => {
    const w = world();
    await w.inUnit((tx) => w.store.recordPayee(tx, { payee_id: "pye_1", write: SUPPLIER }));
    const args = { payee_id: "pye_1", operation_id: "bop:funding:purchase_request:pr_a:out", amount_minor: 35_000, currency: "GBP", payable: PURCHASE };
    const first = await w.inUnit((tx) => w.store.recordPayout(tx, { payout_id: "po_1", ...args }));
    expect(first).toMatchObject({ state: "pending", details_hash: SUPPLIER.details_hash });
    expect(await w.inUnit((tx) => w.store.recordPayout(tx, { payout_id: "po_2", ...args }))).toBe("duplicate");
    await w.inUnit((tx) => w.store.markPayout(tx, { payout_id: "po_1", to: "failed" }));
    expect(await w.inUnit((tx) => w.store.recordPayout(tx, { payout_id: "po_3", ...args }))).toBe("duplicate");
    expect(w.store.state.payouts.size).toBe(1);
  });

  it("pays a payee only in its currency, and only a recorded payee", async () => {
    const w = world();
    await w.inUnit((tx) => w.store.recordPayee(tx, { payee_id: "pye_1", write: SUPPLIER }));
    const args = { payout_id: "po_1", operation_id: "op", amount_minor: 100, payable: PURCHASE };
    expect(await w.inUnit((tx) => w.store.recordPayout(tx, { ...args, payee_id: "pye_1", currency: "EUR" }))).toBe("currency_mismatch");
    expect(await w.inUnit((tx) => w.store.recordPayout(tx, { ...args, payee_id: "pye_x", currency: "GBP" }))).toBe("payee_not_found");
  });

  it("refuses a second open or succeeded collection for one payable record; a failed one does not block a new one", async () => {
    const w = world();
    const open = (collection_id: string) =>
      w.inUnit((tx) => w.store.openCollection(tx, { collection_id, payable: PURCHASE, operation_id: "op", amount_minor: 35_000, currency: "GBP", expires_at: EXPIRES }));
    expect(await open("col_1")).toMatchObject({ state: "open" });
    expect(await open("col_2")).toBe("duplicate");
    expect(await w.inUnit((tx) => w.store.markCollection(tx, { collection_id: "col_1", to: "failed" }))).toBe(true);
    expect(await open("col_3")).toMatchObject({ state: "open" });
    await w.inUnit((tx) => w.store.recordCollected(tx, { collection_id: "col_3", payment_id: "pay_1", collected_minor: 35_000, currency: "GBP" }));
    expect(await open("col_4")).toBe("duplicate");
    expect((await w.inUnit((tx) => w.store.collectionsFor(tx, PURCHASE))).map((row) => [row.collection_id, row.state])).toEqual([
      ["col_1", "failed"],
      ["col_3", "succeeded"],
    ]);
  });

  it("refuses a second mitigation refund for one payment", async () => {
    const w = world();
    await collected(w);
    const refund = (refund_id: string, amount_minor: number) =>
      w.inUnit((tx) => w.store.recordRefund(tx, { refund_id, payment_id: "pay_pr_a", operation_id: "bop:funding:purchase_request:pr_a:refund", amount_minor, source: "mitigation" }));
    expect(await refund("rf_1", 10_000)).toMatchObject({ source: "mitigation", state: "pending", currency: "GBP" });
    expect(await refund("rf_2", 10_000)).toBe("duplicate");
  });
});

describe("the refundable remainder", () => {
  it("is collected minus every non-failed refund minus any disputed amount", async () => {
    const w = world();
    await collected(w, 35_000);
    const refund = (refund_id: string, amount_minor: number) =>
      w.inUnit((tx) => w.store.recordRefund(tx, { refund_id, payment_id: "pay_pr_a", operation_id: `op_${refund_id}`, amount_minor, source: "capability" }));
    await refund("rf_1", 5_000);
    await refund("rf_2", 7_000);
    await w.inUnit((tx) => w.store.markRefund(tx, { refund_id: "rf_2", to: "failed" }));
    await refund("rf_3", 3_000);
    await w.inUnit((tx) => w.store.markRefund(tx, { refund_id: "rf_3", to: "succeeded" }));
    expect(await w.inUnit((tx) => w.store.refundable(tx, "pay_pr_a"))).toMatchObject({ refunded_minor: 8_000, remainder_minor: 27_000 });
    expect(await refund("rf_4", 27_001)).toBe("exceeds_remainder");
    await w.inUnit((tx) => w.store.recordPaymentState(tx, { payment_id: "pay_pr_a", state: "disputed", disputed_minor: 20_000 }));
    expect(await w.inUnit((tx) => w.store.refundable(tx, "pay_pr_a"))).toMatchObject({ remainder_minor: 7_000 });
    expect(await refund("rf_5", 1)).toBe("disputed");
    // A state alone keeps the amount; one passed beside it replaces it.
    await w.inUnit((tx) => w.store.recordPaymentState(tx, { payment_id: "pay_pr_a", state: "succeeded" }));
    expect(await w.inUnit((tx) => w.store.refundable(tx, "pay_pr_a"))).toMatchObject({ remainder_minor: 7_000 });
    await w.inUnit((tx) => w.store.recordPaymentState(tx, { payment_id: "pay_pr_a", state: "succeeded", disputed_minor: 0 }));
    expect(await w.inUnit((tx) => w.store.refundable(tx, "pay_pr_a"))).toMatchObject({ remainder_minor: 27_000 });
    expect(refundRemainder(100, 80, 50)).toBe(0);
  });

  it("refuses a refund once the remainder is spent, and of an unknown payment", async () => {
    const w = world();
    await collected(w, 100);
    await w.inUnit((tx) => w.store.recordRefund(tx, { refund_id: "rf_0", payment_id: "pay_pr_a", operation_id: "op", amount_minor: 100, source: "capability" }));
    expect(await w.inUnit((tx) => w.store.recordRefund(tx, { refund_id: "rf_1", payment_id: "pay_pr_a", operation_id: "op", amount_minor: 1, source: "capability" }))).toBe("exceeds_remainder");
    expect(await w.inUnit((tx) => w.store.recordRefund(tx, { refund_id: "rf_2", payment_id: "pay_x", operation_id: "op", amount_minor: 1, source: "capability" }))).toBe("not_found");
  });

  it("never returns more than was collected under 10 concurrent refunds", async () => {
    const w = world();
    await collected(w, 35_000);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_unused, i) =>
        w.inUnit((tx) => w.store.recordRefund(tx, { refund_id: `rf_${String(i)}`, payment_id: "pay_pr_a", operation_id: `op_${String(i)}`, amount_minor: 5_000, source: "capability" })),
      ),
    );
    expect(results.filter((result) => typeof result === "object")).toHaveLength(7);
    expect(results.filter((result) => result === "exceeds_remainder")).toHaveLength(3);
    expect(await w.inUnit((tx) => w.store.refundable(tx, "pay_pr_a"))).toMatchObject({ refunded_minor: 35_000, remainder_minor: 0 });
  });

  it("bumps the payment's version on every refund, so a mitigation's version check sees one", async () => {
    const w = world();
    const payment = await collected(w);
    await w.inUnit((tx) => w.store.recordRefund(tx, { refund_id: "rf_1", payment_id: payment.payment_id, operation_id: "op", amount_minor: 1, source: "capability" }));
    expect((await w.inUnit((tx) => w.store.refundable(tx, payment.payment_id)))?.payment.version).toBe(payment.version + 1);
  });
});

describe("what the vendor reports", () => {
  it("records a vendor-made refund with source vendor, once, and logs vendor_refund_unrecorded", async () => {
    const w = world();
    await collected(w, 35_000);
    await w.inUnit((tx) => w.store.recordRefund(tx, { refund_id: "rf_1", payment_id: "pay_pr_a", operation_id: "op", amount_minor: 5_000, source: "capability" }));
    expect(await w.inUnit((tx) => w.store.recordVendorRefunded(tx, { payment_id: "pay_pr_a", refund_id: "rf_v1", refunded_minor: 5_000 }))).toBeUndefined();
    const vendor = await w.inUnit((tx) => w.store.recordVendorRefunded(tx, { payment_id: "pay_pr_a", refund_id: "rf_v2", refunded_minor: 12_000 }));
    expect(vendor).toEqual({ refund_id: "rf_v2", payment_id: "pay_pr_a", amount_minor: 7_000, currency: "GBP", source: "vendor", state: "succeeded" });
    w.log.expectEvent("vendor_refund_unrecorded", { payment_id: "pay_pr_a", refund_id: "rf_v2", amount_minor: 7_000 });
    expect(await w.inUnit((tx) => w.store.recordVendorRefunded(tx, { payment_id: "pay_pr_a", refund_id: "rf_v3", refunded_minor: 12_000 }))).toBeUndefined();
    expect(w.log.events("vendor_refund_unrecorded")).toHaveLength(1);
    expect(await w.inUnit((tx) => w.store.refundable(tx, "pay_pr_a"))).toMatchObject({ remainder_minor: 23_000 });
  });

  it("records a differing collected amount as reported and logs payment_amount_mismatch once", async () => {
    const w = world();
    await w.inUnit((tx) => w.store.openCollection(tx, { collection_id: "col_1", payable: PURCHASE, operation_id: "op", amount_minor: 35_000, currency: "GBP", expires_at: EXPIRES }));
    const report = (collected_minor: number) => w.inUnit((tx) => w.store.recordCollected(tx, { collection_id: "col_1", payment_id: "pay_1", collected_minor, currency: "GBP" }));
    expect(await report(34_000)).toMatchObject({ collected_minor: 34_000, state: "succeeded" });
    expect(await report(34_000)).toMatchObject({ collected_minor: 34_000 });
    const line = w.log.expectEvent("payment_amount_mismatch", { payment_id: "pay_1", collection_id: "col_1", expected_minor: 35_000, collected_minor: 34_000 });
    expect(line.level).toBe("error");
    expect(w.log.events("payment_amount_mismatch")).toHaveLength(1);
    expect(await w.inUnit((tx) => w.store.recordCollected(tx, { collection_id: "col_1", payment_id: "pay_1", collected_minor: 34_000, currency: "EUR" }))).toBe("currency_mismatch");
    expect(await w.inUnit((tx) => w.store.refundable(tx, "pay_1"))).toMatchObject({ remainder_minor: 34_000 });
  });
});

describe("the memory store's units", () => {
  it("leaves nothing of a rolled-back unit", async () => {
    const w = world();
    const payment = await collected(w);
    await w.inUnit(async (tx) => {
      await w.store.recordRefund(tx, { refund_id: "rf_1", payment_id: payment.payment_id, operation_id: "op", amount_minor: 100, source: "capability" });
      await w.store.recordRefund(tx, { refund_id: "rf_2", payment_id: payment.payment_id, operation_id: "op", amount_minor: 100, source: "capability" });
      await w.store.recordPayee(tx, { payee_id: "pye_1", write: SUPPLIER });
    }, "rollback");
    expect(w.store.state.refunds.size).toBe(0);
    expect(w.store.state.payees.size).toBe(0);
    expect(w.store.state.payments.get(payment.payment_id)).toEqual(payment);
  });

  it("updates a payee at its version and refuses a rail, currency or amount outside the rules", async () => {
    const w = world();
    await w.inUnit((tx) => w.store.recordPayee(tx, { payee_id: "pye_1", write: SUPPLIER }));
    expect(await w.inUnit((tx) => w.store.recordPayee(tx, { payee_id: "pye_1", write: SUPPLIER }))).toBe("duplicate");
    expect(await w.inUnit((tx) => w.store.updatePayee(tx, { payee_id: "pye_1", expected_version: 2, write: SUPPLIER }))).toBe("stale");
    expect(await w.inUnit((tx) => w.store.updatePayee(tx, { payee_id: "pye_1", expected_version: 1, write: { ...SUPPLIER, details_hash: "b".repeat(64) } }))).toMatchObject({ version: 2 });
    await expect(w.inUnit((tx) => w.store.recordPayee(tx, { payee_id: "pye_2", write: { ...SUPPLIER, currency: "gbp" } }))).rejects.toThrow(/ISO 4217/);
    await expect(w.inUnit((tx) => w.store.recordPayee(tx, { payee_id: "pye_2", write: { ...SUPPLIER, rail: "wire" as "bank" } }))).rejects.toThrow(/rail/);
    await expect(
      w.inUnit((tx) => w.store.openCollection(tx, { collection_id: "c", payable: PURCHASE, operation_id: "op", amount_minor: 1.5, currency: "GBP", expires_at: EXPIRES })),
    ).rejects.toThrow(/minor units/);
  });

  it("refuses a payee whose name, instrument reference or details hash is longer than the PostgreSQL table's cap", async () => {
    const w = world();
    await expect(w.inUnit((tx) => w.store.recordPayee(tx, { payee_id: "pye_1", write: { ...SUPPLIER, display_name: "S".repeat(201) } }))).rejects.toThrow(/display_name/);
    await expect(w.inUnit((tx) => w.store.recordPayee(tx, { payee_id: "pye_1", write: { ...SUPPLIER, instrument_ref: "i".repeat(201) } }))).rejects.toThrow(/instrument_ref/);
    await expect(w.inUnit((tx) => w.store.recordPayee(tx, { payee_id: "pye_1", write: { ...SUPPLIER, details_hash: "d".repeat(129) } }))).rejects.toThrow(/details_hash/);
    await expect(w.inUnit((tx) => w.store.updatePayee(tx, { payee_id: "pye_1", expected_version: 0, write: { ...SUPPLIER, display_name: "S".repeat(201) } }))).rejects.toThrow(/display_name/);
    expect(w.store.state.payees.size).toBe(0);
    // At each cap the payee is recorded.
    expect(await w.inUnit((tx) => w.store.recordPayee(tx, { payee_id: "pye_1", write: { ...SUPPLIER, display_name: "S".repeat(200), instrument_ref: "i".repeat(200), details_hash: "d".repeat(128) } }))).toMatchObject({ payee_id: "pye_1" });
  });
});
