/**
 * The money records on a real server (`CAP-34b`, `CAP-34d`, `DATA-05`):
 * `payments.sql` applied by the runner with `paymentsTableGrants` under
 * created roles, and `createPgMoneyStore` on units under the runtime role.
 * The database itself refuses a second payout for one payable record, a
 * second open or succeeded collection for one and a second mitigation refund
 * for one payment; a failed collection leaves room for a new one; the
 * refundable remainder is read under the payment's row lock, so 10
 * concurrent refunds never return more than was collected; a vendor-made
 * refund is recorded with source `vendor`.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestContext } from "vitest";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import type { DomainHandles, PayableRef, PaymentRecord, UnitOfWork } from "@yourfriendaaron/capability";
import { applyMigrations, assertIdentifier, createPgDomainHandles, createPgMoneyStore, paymentsTableGrants, pgHandleOf, renderPaymentsMigration } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { canManageRoles, createPooledDb, NEEDS_SUPERUSER, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = { runtime: `pay_runtime_${suffix}`, reader: `pay_reader_${suffix}`, other: `pay_other_${suffix}` };
const DENIED = /permission denied/;
const PURCHASE: PayableRef = { type: "funding.purchase_request", id: "pr_a" };
const EXPIRES = new Date("2026-11-18T12:00:00Z");
const HASH = "a".repeat(64);

let db: IsolatedDatabase;
let dir: string;
let rolesMade = false;

beforeAll(async () => {
  db = await createPooledDb(12);
  dir = mkdtempSync(join(tmpdir(), "actionspace-payments-"));
  writeFileSync(join(dir, "0001_payments.sql"), renderPaymentsMigration());
  rolesMade = await canManageRoles(db.raw);
  if (rolesMade) {
    for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${assertIdentifier(name, "role")} NOLOGIN`);
    const grants = paymentsTableGrants({ runtime: ROLES.runtime, reader: ROLES.reader });
    writeFileSync(join(dir, "role-split.sql"), grants.map((statement) => `${statement};\n`).join(""));
  }
  await applyMigrations(db.client, { app: "fixture", dir, roleSplit: rolesMade });
  // Without a superuser the units run as the connecting role, and the grants' case skips.
  handles = createPgDomainHandles({ connect: () => db.connect(), ...(rolesMade ? { roleFor: () => ROLES.runtime } : {}) });
});

afterAll(async () => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  await db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] });
});

beforeEach(async () => {
  await db.raw("TRUNCATE payments.payees, payments.collections, payments.payments, payments.refunds, payments.payouts, payments.money_outcomes CASCADE");
});

function needsRoles(ctx: TestContext): void {
  if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
}

const log = captureLogger();
let handles: DomainHandles;
const store = createPgMoneyStore({ handleOf: pgHandleOf, logger: log });

async function inUnit<T>(work: (unit: UnitOfWork) => Promise<T>): Promise<T> {
  const unit = await handles.begin({ domain: "funding", read_only: false });
  try {
    const result = await work(unit);
    await unit.commit();
    return result;
  } catch (error) {
    await unit.rollback();
    throw error;
  }
}

async function collected(amount = 35_000): Promise<PaymentRecord> {
  return inUnit(async (tx) => {
    const opened = await store.openCollection(tx, { collection_id: "col_1", payable: PURCHASE, operation_id: "bop:funding:purchase_request:pr_a:in", amount_minor: amount, currency: "GBP", expires_at: EXPIRES });
    if (opened === "duplicate") throw new Error("duplicate");
    const payment = await store.recordCollected(tx, { collection_id: "col_1", payment_id: "pay_1", collected_minor: amount, currency: "GBP" });
    if (typeof payment === "string") throw new Error(payment);
    return payment;
  });
}

describe("the payments migration", () => {
  it("creates the five money tables and the outcome watches, and no booking, job or completion table", async () => {
    const tables = await db.raw("SELECT tablename FROM pg_tables WHERE schemaname = 'payments' ORDER BY tablename");
    expect(tables.rows.map((row) => row["tablename"])).toEqual(["collections", "money_outcomes", "payees", "payments", "payouts", "refunds"]);
  });

  it("refuses a second payout for one payable record, by uq_payouts_payable", async () => {
    await db.raw("INSERT INTO payments.payees (payee_id, display_name, rail, currency, instrument_ref, details_hash) VALUES ('pye_1', 'Supplier', 'bank', 'GBP', 'ba_ref', $1)", [HASH]);
    const insert = (payout_id: string) =>
      db.raw(
        `INSERT INTO payments.payouts (payout_id, payable_type, payable_id, payee_id, details_hash, operation_id, amount_minor, currency, state)
         VALUES ($1, 'funding.purchase_request', 'pr_a', 'pye_1', $2, 'op', 100, 'GBP', 'failed')`,
        [payout_id, HASH],
      );
    await insert("po_1");
    await expect(insert("po_2")).rejects.toThrow(/uq_payouts_payable/);
  });

  it("refuses a second open or succeeded collection for one payable record, by uq_collections_payable_live; a failed one does not block a new one", async () => {
    const insert = (collection_id: string, state: string) =>
      db.raw(
        `INSERT INTO payments.collections (collection_id, payable_type, payable_id, operation_id, amount_minor, currency, state, expires_at)
         VALUES ($1, 'funding.purchase_request', 'pr_a', 'op', 100, 'GBP', $2, $3::timestamptz)`,
        [collection_id, state, EXPIRES],
      );
    await insert("col_1", "failed");
    await insert("col_2", "expired");
    await insert("col_3", "open");
    await expect(insert("col_4", "open")).rejects.toThrow(/uq_collections_payable_live/);
    await expect(insert("col_5", "succeeded")).rejects.toThrow(/uq_collections_payable_live/);
    await db.raw("UPDATE payments.collections SET state = 'succeeded' WHERE collection_id = 'col_3'");
    await expect(insert("col_6", "open")).rejects.toThrow(/uq_collections_payable_live/);
    await insert("col_7", "cancelled");
  });

  it("refuses a second mitigation refund for one payment, by uq_refunds_mitigation, and allows other refunds beside it", async () => {
    await collected();
    const insert = (refund_id: string, source: string) =>
      db.raw(
        `INSERT INTO payments.refunds (refund_id, payment_id, operation_id, amount_minor, currency, source)
         VALUES ($1, 'pay_1', 'op', 100, 'GBP', $2)`,
        [refund_id, source],
      );
    await insert("rf_1", "mitigation");
    await expect(insert("rf_2", "mitigation")).rejects.toThrow(/uq_refunds_mitigation/);
    await insert("rf_3", "capability");
    await insert("rf_4", "capability");
  });

  it("refuses a currency that is not three capitals, a fractional or non-positive amount, and a state outside the list", async () => {
    const insert = (currency: string, amount: string, state: string) =>
      db.raw(
        `INSERT INTO payments.collections (collection_id, payable_type, payable_id, operation_id, amount_minor, currency, state, expires_at)
         VALUES ('col_x', 'funding.purchase_request', 'pr_x', 'op', $2::numeric, $1, $3, now())`,
        [currency, amount, state],
      );
    await expect(insert("gbp", "100", "open")).rejects.toThrow(/ck_collections_currency/);
    await expect(insert("GBP", "0", "open")).rejects.toThrow(/ck_collections_amount_minor/);
    await expect(insert("GBP", "100", "paid")).rejects.toThrow(/ck_collections_state/);
    const columns = await db.raw("SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'payments' AND column_name LIKE '%\\_minor'");
    expect(columns.rows.length).toBe(5);
    expect(columns.rows.every((row) => row["data_type"] === "bigint")).toBe(true);
  });
});

describe("the grants", () => {
  it("let the runtime role write and never delete, the reader only read, and any other role nothing", async (ctx) => {
    needsRoles(ctx);
    await collected();
    const runtime = queryAs(() => db.connect(), ROLES.runtime);
    const reader = queryAs(() => db.connect(), ROLES.reader);
    const other = queryAs(() => db.connect(), ROLES.other);
    await expect(runtime.query("DELETE FROM payments.payments")).rejects.toThrow(DENIED);
    expect((await reader.query("SELECT payment_id FROM payments.payments")).rows).toHaveLength(1);
    await expect(reader.query("UPDATE payments.payments SET version = 9")).rejects.toThrow(DENIED);
    await expect(other.query("SELECT 1 FROM payments.payees")).rejects.toThrow(DENIED);
  });
});

describe("createPgMoneyStore", () => {
  it("answers a second payout, open collection and mitigation refund duplicate, and the unit stays usable", async () => {
    await inUnit(async (tx) => {
      await store.recordPayee(tx, { payee_id: "pye_1", write: { display_name: "Supplier", rail: "bank", currency: "GBP", instrument_ref: "ba_ref", details_hash: HASH } });
      const payout = { payable: PURCHASE, payee_id: "pye_1", operation_id: "bop:funding:purchase_request:pr_a:out", amount_minor: 35_000, currency: "GBP" };
      expect(await store.recordPayout(tx, { payout_id: "po_1", ...payout })).toMatchObject({ state: "pending", details_hash: HASH });
      expect(await store.recordPayout(tx, { payout_id: "po_2", ...payout })).toBe("duplicate");
      expect(await store.recordPayout(tx, { payout_id: "po_3", ...payout, currency: "EUR" })).toBe("currency_mismatch");
      const open = (collection_id: string) => store.openCollection(tx, { collection_id, payable: PURCHASE, operation_id: "op", amount_minor: 35_000, currency: "GBP", expires_at: EXPIRES });
      expect(await open("col_1")).toMatchObject({ state: "open" });
      expect(await open("col_2")).toBe("duplicate");
      expect(await store.markCollection(tx, { collection_id: "col_1", to: "failed" })).toBe(true);
      expect(await open("col_3")).toMatchObject({ state: "open" });
      expect(await store.payoutFor(tx, PURCHASE)).toMatchObject({ payout_id: "po_1" });
    });
    const payment = await inUnit((tx) => store.recordCollected(tx, { collection_id: "col_3", payment_id: "pay_1", collected_minor: 35_000, currency: "GBP" }));
    expect(payment).toMatchObject({ state: "succeeded", collected_minor: 35_000, version: 1 });
    const mitigation = (refund_id: string) =>
      inUnit((tx) => store.recordRefund(tx, { refund_id, payment_id: "pay_1", operation_id: "bop:funding:purchase_request:pr_a:refund", amount_minor: 1_000, source: "mitigation" }));
    expect(await mitigation("rf_1")).toMatchObject({ source: "mitigation", state: "pending", currency: "GBP" });
    expect(await mitigation("rf_2")).toBe("duplicate");
  });

  it("reads the remainder as collected minus every non-failed refund minus any disputed amount", async () => {
    await collected(35_000);
    const refund = (refund_id: string, amount_minor: number) =>
      inUnit((tx) => store.recordRefund(tx, { refund_id, payment_id: "pay_1", operation_id: `op_${refund_id}`, amount_minor, source: "capability" }));
    await refund("rf_1", 5_000);
    await refund("rf_2", 7_000);
    await inUnit((tx) => store.markRefund(tx, { refund_id: "rf_2", to: "failed" }));
    await refund("rf_3", 3_000);
    await inUnit((tx) => store.markRefund(tx, { refund_id: "rf_3", to: "succeeded" }));
    expect(await inUnit((tx) => store.refundable(tx, "pay_1"))).toMatchObject({ refunded_minor: 8_000, remainder_minor: 27_000 });
    expect(await refund("rf_4", 27_001)).toBe("exceeds_remainder");
    await inUnit((tx) => store.recordPaymentState(tx, { payment_id: "pay_1", state: "disputed", disputed_minor: 20_000 }));
    expect(await inUnit((tx) => store.refundable(tx, "pay_1"))).toMatchObject({ remainder_minor: 7_000 });
    expect(await refund("rf_5", 1)).toBe("disputed");
    // A state alone keeps the amount; one passed beside it replaces it.
    await inUnit((tx) => store.recordPaymentState(tx, { payment_id: "pay_1", state: "succeeded" }));
    expect(await inUnit((tx) => store.refundable(tx, "pay_1"))).toMatchObject({ remainder_minor: 7_000 });
    await inUnit((tx) => store.recordPaymentState(tx, { payment_id: "pay_1", state: "succeeded", disputed_minor: 0 }));
    expect(await inUnit((tx) => store.refundable(tx, "pay_1"))).toMatchObject({ remainder_minor: 27_000 });
  });

  it("holds the payment's row for the rest of the unit once the remainder is read", async () => {
    await collected();
    const first = await handles.begin({ domain: "funding", read_only: false });
    await store.refundable(first, "pay_1");
    let second = false;
    const waiting = inUnit((tx) => store.recordRefund(tx, { refund_id: "rf_1", payment_id: "pay_1", operation_id: "op", amount_minor: 100, source: "capability" })).then((result) => {
      second = true;
      return result;
    });
    // The second refund's unit waits on the payment's row lock until the first ends.
    await vi.waitFor(async () => {
      const waiting = await db.raw("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
      expect(Number(waiting.rows[0]?.["n"])).toBe(1);
    }, { timeout: 10_000 });
    expect(second).toBe(false);
    await first.commit();
    expect(await waiting).toMatchObject({ refund_id: "rf_1" });
  });

  it("never returns more than was collected under 10 concurrent refunds", async () => {
    await collected(35_000);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_unused, i) =>
        inUnit((tx) => store.recordRefund(tx, { refund_id: `rf_${String(i)}`, payment_id: "pay_1", operation_id: `op_${String(i)}`, amount_minor: 5_000, source: "capability" })),
      ),
    );
    expect(results.filter((result) => typeof result === "object")).toHaveLength(7);
    expect(results.filter((result) => result === "exceeds_remainder")).toHaveLength(3);
    const sum = await db.raw("SELECT sum(amount_minor)::bigint AS total FROM payments.refunds WHERE payment_id = 'pay_1'");
    expect(Number(sum.rows[0]?.["total"])).toBe(35_000);
    expect(await inUnit((tx) => store.refundable(tx, "pay_1"))).toMatchObject({ remainder_minor: 0, payment: { version: 8 } });
  });

  it("records a vendor-made refund with source vendor, once, and a differing collected amount as reported", async () => {
    await collected(35_000);
    await inUnit((tx) => store.recordRefund(tx, { refund_id: "rf_1", payment_id: "pay_1", operation_id: "op", amount_minor: 5_000, source: "capability" }));
    const vendor = await inUnit((tx) => store.recordVendorRefunded(tx, { payment_id: "pay_1", refund_id: "rf_v1", refunded_minor: 12_000 }));
    expect(vendor).toEqual({ refund_id: "rf_v1", payment_id: "pay_1", amount_minor: 7_000, currency: "GBP", source: "vendor", state: "succeeded" });
    log.expectEvent("vendor_refund_unrecorded", { payment_id: "pay_1", refund_id: "rf_v1", amount_minor: 7_000 });
    expect(await inUnit((tx) => store.recordVendorRefunded(tx, { payment_id: "pay_1", refund_id: "rf_v2", refunded_minor: 12_000 }))).toBeUndefined();
    const reported = await inUnit((tx) => store.recordCollected(tx, { collection_id: "col_1", payment_id: "pay_1", collected_minor: 34_000, currency: "GBP" }));
    expect(reported).toMatchObject({ collected_minor: 34_000 });
    log.expectEvent("payment_amount_mismatch", { payment_id: "pay_1", collection_id: "col_1", expected_minor: 35_000, collected_minor: 34_000 });
    expect(await inUnit((tx) => store.refundable(tx, "pay_1"))).toMatchObject({ refunded_minor: 12_000, remainder_minor: 22_000 });
  });
});

describe("the money outcome watches (CONN-22d)", () => {
  const T = new Date("2026-11-04T09:00:00Z");
  const watch = (row_id: string, kind: "collection" | "payout" = "collection") =>
    inUnit((tx) => store.watchOutcome(tx, { kind, row_id, reservation_id: `rsv_${row_id}`, accountable_sub: "usr_officer", agent_sub: "agt_payer", watched_at: T }));

  it("records a send's vendor id on its row, never replacing one, or that its answer was lost", async () => {
    await collected();
    await watch("col_1");
    expect(await inUnit((tx) => store.markSent(tx, { kind: "collection", row_id: "col_1", vendor_ref: "spl_1" }))).toBe(true);
    await inUnit((tx) => store.markSent(tx, { kind: "collection", row_id: "col_1", vendor_ref: "spl_other" }));
    expect(await inUnit((tx) => store.collection(tx, "col_1"))).toMatchObject({ vendor_ref: "spl_1" });
    await inUnit((tx) => store.markSent(tx, { kind: "collection", row_id: "col_1" }));
    const [claimed] = await inUnit((tx) => store.dueOutcomes(tx, { now: T, limit: 10, poll_seconds: 200 }));
    expect(claimed).toEqual({ kind: "collection", row_id: "col_1", reservation_id: "rsv_col_1", accountable_sub: "usr_officer", agent_sub: "agt_payer", watched_at: T, unobserved: true });
    // A second watch of the same row is ignored; an unwatched row is not marked.
    await watch("col_1");
    expect(await inUnit((tx) => store.markSent(tx, { kind: "payout", row_id: "pyo_none", vendor_ref: "spo_1" }))).toBe(false);
  });

  it("claims each due watch once under overlapping runs, moves its next poll on, and skips one that ended", async () => {
    for (let n = 1; n <= 6; n += 1) await watch(`col_${String(n)}`);
    const first = await handles.begin({ domain: "funding", read_only: false });
    const second = await handles.begin({ domain: "funding", read_only: false });
    const a = await store.dueOutcomes(first, { now: T, limit: 4, poll_seconds: 200 });
    const b = await store.dueOutcomes(second, { now: T, limit: 4, poll_seconds: 200 });
    await first.commit();
    await second.commit();
    expect(a).toHaveLength(4);
    expect(b).toHaveLength(2);
    expect(new Set([...a, ...b].map((one) => one.row_id)).size).toBe(6);
    // Not due again until its next poll; an ended watch is never due.
    expect(await inUnit((tx) => store.dueOutcomes(tx, { now: new Date(T.getTime() + 199_000), limit: 10, poll_seconds: 200 }))).toEqual([]);
    await inUnit((tx) => store.updateOutcome(tx, { kind: "collection", row_id: "col_1", ended_at: T }));
    await inUnit((tx) => store.updateOutcome(tx, { kind: "collection", row_id: "col_2", overdue_at: T }));
    const later = await inUnit((tx) => store.dueOutcomes(tx, { now: new Date(T.getTime() + 200_000), limit: 10, poll_seconds: 200 }));
    expect(later.map((one) => one.row_id).sort()).toEqual(["col_2", "col_3", "col_4", "col_5", "col_6"]);
    expect(later.find((one) => one.row_id === "col_2")?.overdue_at).toEqual(T);
  });

  it("claims movements without an outcome first, and one collected payment after every four", async () => {
    const watched = (kind: "payout" | "payment", count: number, watched_at: Date) =>
      inUnit(async (tx) => {
        for (let n = 0; n < count; n += 1) await store.watchOutcome(tx, { kind, row_id: `${kind}_${String(n)}`, accountable_sub: "usr_officer", watched_at });
      });
    const claim = () => inUnit((tx) => store.dueOutcomes(tx, { now: T, limit: 10, poll_seconds: 200 }));
    await watched("payment", 30, new Date(T.getTime() - 86_400_000));
    await watched("payout", 12, T);
    const kinds = async () => (await claim()).map((one) => one.kind);
    expect(await kinds()).toEqual(["payout", "payout", "payout", "payout", "payment", "payout", "payout", "payout", "payout", "payment"]);
    expect(await kinds()).toEqual(["payout", "payout", "payout", "payout", "payment", "payment", "payment", "payment", "payment", "payment"]);
  });

  it("claims each kind in turns by the person its act was for, oldest first within each (ARCH-22k)", async () => {
    await inUnit(async (tx) => {
      for (const kind of ["payout", "payment"] as const) {
        for (let n = 0; n < 9; n += 1) {
          await store.watchOutcome(tx, { kind, row_id: `${kind}_${String(n)}`, accountable_sub: "usr_officer", watched_at: new Date(T.getTime() - 86_400_000) });
        }
        await store.watchOutcome(tx, { kind, row_id: `${kind}_other`, accountable_sub: "usr_other_officer", watched_at: T });
      }
    });
    const claimed = await inUnit((tx) => store.dueOutcomes(tx, { now: T, limit: 10, poll_seconds: 200 }));
    expect(claimed.map((one) => one.row_id)).toEqual([
      "payout_0", "payout_other", "payout_1", "payout_2", "payment_0", "payout_3", "payout_4", "payout_5", "payout_6", "payment_other",
    ]);
  });
});
