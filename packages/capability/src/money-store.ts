/**
 * The app's money records (`CAP-34`, `DATA-12`): payees, collections, the
 * payments they take in, refunds and payouts. `MoneyStore` is the port a
 * money capability and the money outcome drain read and write on their unit;
 * `createMemoryMoneyStore` is the memory store, and runtime-pg's
 * `createPgMoneyStore` is the PostgreSQL one over its `payments.sql` template.
 *
 * Both hold the same guarantees (`CAP-34b`): one payout per payable record,
 * one open or succeeded collection per payable record, one mitigation refund
 * per payment. A second is answered `"duplicate"`, never written. The
 * refundable remainder (`CAP-34d`) is the vendor-reported collected amount
 * less every refund not `failed` and any disputed amount, read under the
 * payment's row lock: `recordRefund` takes that lock and refuses an amount
 * above the remainder, so concurrent refunds never return more than was
 * collected. Every write bumps the payment's `version`, which the mitigation
 * refund checks under the same lock (`CAP-34e`).
 *
 * Each movement a capability records is watched (`MoneyOutcomeWatch`) on the
 * same unit, with the reservation its act holds, until the money outcome
 * drain (`money-outcome-drain.ts`) reads its final outcome from the vendor.
 *
 * The store records what a vendor reports and logs the drift a person reads
 * (`OBS-10`): a collected amount other than the collection's is recorded as
 * reported and logged `payment_amount_mismatch`; a vendor refunded total
 * above the refund rows is recorded as a `vendor` refund of the difference
 * and logged `vendor_refund_unrecorded`. Amounts are integer minor units with
 * a three-capital currency code; no row holds a card or account number
 * (`CONN-22e`): a payee holds the vendor's instrument reference.
 */

import { onMemoryHandleCommit } from "./memory-ports.js";
import { isPaymentRail } from "./payment-provider.js";
import type { MoneyState, PaymentRail } from "./payment-provider.js";
import type { Logger, UnitHandle } from "./ports.js";

/** A payment link's life: `open` until the payer pays, it expires or fails, or the app cancels it. */
export const COLLECTION_STATES = ["open", "succeeded", "failed", "expired", "cancelled"] as const;
export type CollectionState = (typeof COLLECTION_STATES)[number];

/** `capability`: a refund capability's call; `mitigation`: the mitigation drain's (`CAP-34e`); `vendor`: one the vendor reported and no row held. */
export const REFUND_SOURCES = ["capability", "mitigation", "vendor"] as const;
export type RefundSource = (typeof REFUND_SOURCES)[number];

export const REFUND_STATES = ["pending", "succeeded", "failed"] as const;
export type RefundState = (typeof REFUND_STATES)[number];

export const PAYOUT_STATES = ["pending", "succeeded", "failed"] as const;
export type PayoutState = (typeof PAYOUT_STATES)[number];

/** The record a money movement's amount, currency and counterparty are read from, and on which it is keyed. */
export interface PayableRef {
  readonly type: string;
  readonly id: string;
}

/** `SEC-34`. A party the app may pay, recorded by a person. */
export interface PayeeRecord {
  readonly payee_id: string;
  readonly display_name: string;
  readonly rail: PaymentRail;
  readonly currency: string;
  /** The vendor's reference for the payee's instrument, never the account number. */
  readonly instrument_ref: string;
  /** SHA-256 of the canonical details, computed by the caller (`payeeDetailsHash`). */
  readonly details_hash: string;
  readonly version: number;
}

export type PayeeWrite = Omit<PayeeRecord, "payee_id" | "version">;

export interface CollectionRecord {
  readonly collection_id: string;
  readonly payable: PayableRef;
  /** The business operation id, the vendor idempotency key (`CAP-31a`). */
  readonly operation_id: string;
  readonly amount_minor: number;
  readonly currency: string;
  readonly state: CollectionState;
  readonly expires_at: Date;
  readonly vendor_ref?: string;
}

export interface PaymentRecord {
  readonly payment_id: string;
  readonly collection_id: string;
  readonly payable: PayableRef;
  readonly currency: string;
  /** The gross amount the vendor reported succeeded. */
  readonly collected_minor: number;
  /** The amount under dispute or lost to one, which no refund may take. */
  readonly disputed_minor: number;
  readonly state: MoneyState;
  readonly vendor_ref?: string;
  readonly version: number;
}

export interface RefundRecord {
  readonly refund_id: string;
  readonly payment_id: string;
  /** Absent on a `vendor` refund, which no operation of the app made. */
  readonly operation_id?: string;
  readonly amount_minor: number;
  readonly currency: string;
  readonly source: RefundSource;
  readonly state: RefundState;
  readonly vendor_ref?: string;
}

export interface PayoutRecord {
  readonly payout_id: string;
  readonly payable: PayableRef;
  readonly payee_id: string;
  /** The payee's details hash when the payout was recorded. */
  readonly details_hash: string;
  readonly operation_id: string;
  readonly amount_minor: number;
  readonly currency: string;
  readonly state: PayoutState;
  readonly vendor_ref?: string;
}

/** `CAP-34d`. What a payment may still return, read under its row lock. */
export interface Refundable {
  readonly payment: PaymentRecord;
  /** Every refund not `failed`. */
  readonly refunded_minor: number;
  /** `collected_minor - refunded_minor - disputed_minor`, never below 0. */
  readonly remainder_minor: number;
}

export type RefundRefusal = "not_found" | "disputed" | "exceeds_remainder" | "duplicate";

/** What a money outcome watch follows (`CONN-22d`): a sent movement's row, or a collected payment after it. */
export const MONEY_OUTCOME_KINDS = ["collection", "payout", "refund", "payment"] as const;
export type MoneyOutcomeKind = (typeof MONEY_OUTCOME_KINDS)[number];

/** How many movements without an outcome a claim takes for each collected payment it takes (`MoneyStore.dueOutcomes`). */
const UNSETTLED_PER_PAYMENT_WATCH = 4;

/**
 * `CONN-22d`, `DATA-14`. One movement the money outcome drain polls until its
 * outcome is final, written on the unit that records its row. A collection,
 * payout or refund is polled once its send was accepted (its row then holds
 * the vendor's id) or went unobserved (`unobserved`, asked by `reconcile`);
 * a payment once its collection succeeded, for refunds and disputes the
 * vendor reports later.
 */
export interface MoneyOutcomeWatch {
  readonly kind: MoneyOutcomeKind;
  /** The collection, payout, refund or payment watched. */
  readonly row_id: string;
  /** The mandated act's ledger reservation, held until the outcome settles or releases it. */
  readonly reservation_id?: string;
  /** Whom an overdue outcome reaches: the person the act was for, a mandated act's grantor. */
  readonly accountable_sub: string;
  /** The cloud agent whose act it was: an overdue item falls back to its sponsor. */
  readonly agent_sub?: string;
  readonly watched_at: Date;
  /** Its send went unobserved: the vendor is asked by `reconcile` before its status. */
  readonly unobserved: boolean;
  /** When its `payment_outcome_overdue` item was posted. */
  readonly overdue_at?: Date;
}

export type MoneyOutcomeWatchWrite = Omit<MoneyOutcomeWatch, "unobserved" | "overdue_at">;

export interface MoneyStore {
  /** `SEC-34`. Answers `"duplicate"` when the id is taken. */
  recordPayee(tx: UnitHandle, args: { payee_id: string; write: PayeeWrite }): Promise<PayeeRecord | "duplicate">;
  /** `CAP-22`. Replaces a payee's details at `expected_version`. */
  updatePayee(tx: UnitHandle, args: { payee_id: string; expected_version: number; write: PayeeWrite }): Promise<PayeeRecord | "not_found" | "stale">;
  payee(tx: UnitHandle, payee_id: string): Promise<PayeeRecord | undefined>;

  /** `CAP-34b`. `"duplicate"` while the payable record has an open or succeeded collection, or the id is taken. */
  openCollection(
    tx: UnitHandle,
    args: { collection_id: string; payable: PayableRef; operation_id: string; amount_minor: number; currency: string; expires_at: Date },
  ): Promise<CollectionRecord | "duplicate">;
  collection(tx: UnitHandle, collection_id: string): Promise<CollectionRecord | undefined>;
  /** Every collection of the payable record, oldest first. */
  collectionsFor(tx: UnitHandle, payable: PayableRef): Promise<readonly CollectionRecord[]>;
  /** Moves an `open` collection to `to`; false when it is not open. */
  markCollection(tx: UnitHandle, args: { collection_id: string; to: "failed" | "expired" | "cancelled"; vendor_ref?: string }): Promise<boolean>;

  /**
   * `CAP-34d`. Records the vendor-reported succeeded amount of a collection:
   * the collection becomes `succeeded` and its one payment is written, or its
   * collected amount replaced. An amount other than the collection's is
   * recorded as reported and logged `payment_amount_mismatch`, once per
   * change; another currency records nothing.
   */
  recordCollected(
    tx: UnitHandle,
    args: { collection_id: string; payment_id: string; collected_minor: number; currency: string; vendor_ref?: string },
  ): Promise<PaymentRecord | "not_found" | "currency_mismatch">;
  payment(tx: UnitHandle, payment_id: string): Promise<PaymentRecord | undefined>;
  /** The payment the payable record's collection took in, if any. */
  paymentFor(tx: UnitHandle, payable: PayableRef): Promise<PaymentRecord | undefined>;
  /**
   * Records the vendor's state for the payment, and `disputed_minor` as the
   * amount no refund may take. Absent, `disputed` records the whole collected
   * amount and any other state keeps what the row holds, so a dispute's end
   * frees the amount only when the caller passes 0.
   */
  recordPaymentState(tx: UnitHandle, args: { payment_id: string; state: MoneyState; disputed_minor?: number }): Promise<PaymentRecord | "not_found">;

  /** `CAP-34d`. Locks the payment's row for the rest of `tx` and reads its remainder. */
  refundable(tx: UnitHandle, payment_id: string): Promise<Refundable | undefined>;
  /**
   * `CAP-34d`, `CAP-34b`. Under the payment's row lock, records a `pending`
   * refund of `amount_minor` in the payment's currency. Refused on a disputed
   * payment, above the remainder, and for a second mitigation refund.
   */
  recordRefund(
    tx: UnitHandle,
    args: { refund_id: string; payment_id: string; operation_id: string; amount_minor: number; source: "capability" | "mitigation" },
  ): Promise<RefundRecord | RefundRefusal>;
  /** Moves a `pending` refund to `to`; false when it is not pending. */
  markRefund(tx: UnitHandle, args: { refund_id: string; to: "succeeded" | "failed"; vendor_ref?: string }): Promise<boolean>;
  refundsFor(tx: UnitHandle, payment_id: string): Promise<readonly RefundRecord[]>;
  /**
   * `CAP-34d`. Under the payment's row lock, compares the vendor's refunded
   * total with the refunds not `failed`; a total above them is recorded as a
   * `succeeded` refund of the difference with source `vendor`, logged
   * `vendor_refund_unrecorded`, and returned.
   */
  recordVendorRefunded(tx: UnitHandle, args: { payment_id: string; refund_id: string; refunded_minor: number }): Promise<RefundRecord | undefined | "not_found">;

  /**
   * `CAP-34b`. A `pending` payout to the payee, in its currency.
   * `"duplicate"` when the payable record has a payout, whatever its state:
   * a payout is final.
   */
  recordPayout(
    tx: UnitHandle,
    args: { payout_id: string; payable: PayableRef; payee_id: string; operation_id: string; amount_minor: number; currency: string },
  ): Promise<PayoutRecord | "duplicate" | "payee_not_found" | "currency_mismatch">;
  payoutFor(tx: UnitHandle, payable: PayableRef): Promise<PayoutRecord | undefined>;
  /** Moves a `pending` payout to `to`; false when it is not pending. */
  markPayout(tx: UnitHandle, args: { payout_id: string; to: "succeeded" | "failed"; vendor_ref?: string }): Promise<boolean>;
  payout(tx: UnitHandle, payout_id: string): Promise<PayoutRecord | undefined>;
  refund(tx: UnitHandle, refund_id: string): Promise<RefundRecord | undefined>;

  /** `CONN-22d`. Starts watching a movement's outcome; a second watch of the same row is ignored. */
  watchOutcome(tx: UnitHandle, watch: MoneyOutcomeWatchWrite): Promise<void>;
  /**
   * `CONN-22d`. Records a send's answer on the watched row: the vendor's id
   * once it accepted (never replacing one), or, with none, that the send went
   * unobserved. False when nothing open is watched for it.
   */
  markSent(tx: UnitHandle, args: { kind: Exclude<MoneyOutcomeKind, "payment">; row_id: string; vendor_ref?: string }): Promise<boolean>;
  /**
   * `CONN-22d`. Claims up to `limit` open watches whose next poll has come
   * and moves each one's next poll `poll_seconds` on, so overlapping runs
   * never poll one twice. Movements still without an outcome come first, and
   * after every four of them one collected payment, watched for a later
   * refund or dispute, so neither holds the other back; within each, in turns
   * by `accountable_sub`, the longest unpolled first (`ARCH-22k`). Answers
   * them in that order.
   */
  dueOutcomes(tx: UnitHandle, args: { now: Date; limit: number; poll_seconds: number }): Promise<readonly MoneyOutcomeWatch[]>;
  /** Records the overdue item's post, or ends the watch once its outcome is final. */
  updateOutcome(tx: UnitHandle, args: { kind: MoneyOutcomeKind; row_id: string; overdue_at?: Date; ended_at?: Date }): Promise<void>;
}

const CURRENCY = /^[A-Z]{3}$/;

/** Throws on an amount that is not a whole number of minor units at least `min`, or a currency that is not three capitals (`DATA-12`). */
export function assertMoney(amount_minor: number, currency: string, min: 0 | 1, what: string): void {
  if (!Number.isSafeInteger(amount_minor) || amount_minor < min) {
    throw new Error(`money store: ${what} is a whole number of minor units${min === 1 ? " above 0" : ""} (DATA-12).`);
  }
  if (!CURRENCY.test(currency)) throw new Error(`money store: "${currency}" is not an ISO 4217 code (DATA-12).`);
}

/** `CAP-34d`. */
export function refundRemainder(collected_minor: number, refunded_minor: number, disputed_minor: number): number {
  return Math.max(0, collected_minor - refunded_minor - disputed_minor);
}

/** The drift lines both stores write (`OBS-10`): ids and amounts only. */
export function logPaymentAmountMismatch(logger: Logger, args: { payment_id: string; collection_id: string; expected_minor: number; collected_minor: number }): void {
  logger.internal("payment_amount_mismatch", args);
}

export function logVendorRefundUnrecorded(logger: Logger, args: { payment_id: string; refund_id: string; amount_minor: number }): void {
  logger.internal("vendor_refund_unrecorded", args);
}

/** The text caps the PostgreSQL store's payee table checks (`SEC-34`): a name, an instrument reference and a details hash each fit its column. */
const PAYEE_TEXT_MAX = { display_name: 200, instrument_ref: 200, details_hash: 128 } as const;

function assertPayee(write: PayeeWrite): void {
  assertMoney(0, write.currency, 0, "a payee");
  if (!isPaymentRail(write.rail)) throw new Error(`money store: "${write.rail}" is not a rail (CONN-22c).`);
  for (const [field, max] of Object.entries(PAYEE_TEXT_MAX)) {
    if (write[field as keyof typeof PAYEE_TEXT_MAX].length > max) {
      throw new Error(`money store: a payee's ${field} is longer than ${String(max)} characters (SEC-34).`);
    }
  }
}

const samePayable = (a: PayableRef, b: PayableRef): boolean => a.type === b.type && a.id === b.id;

const withVendorRef = <T extends object>(row: T, vendor_ref: string | undefined): T => (vendor_ref === undefined ? row : { ...row, vendor_ref });

export interface MemoryMoneyStore extends MoneyStore {
  /** What the store holds, for a test to read. */
  readonly state: {
    readonly payees: ReadonlyMap<string, PayeeRecord>;
    readonly collections: ReadonlyMap<string, CollectionRecord>;
    readonly payments: ReadonlyMap<string, PaymentRecord>;
    readonly refunds: ReadonlyMap<string, RefundRecord>;
    readonly payouts: ReadonlyMap<string, PayoutRecord>;
    /** Every watch, open or ended, by `<kind>:<row_id>`. */
    readonly outcomes: ReadonlyMap<string, MemoryOutcomeRow>;
  };
}

/** A watch as the memory store keeps it. */
export interface MemoryOutcomeRow {
  readonly watch: MoneyOutcomeWatch;
  readonly next_poll_at: Date;
  readonly ended_at?: Date;
}

/**
 * The money store in memory, for tests and the kernel fixture: the guarantees
 * of runtime-pg's store. A write on a unit `createMemoryDomainHandles` issued
 * is undone when that unit rolls back; each call reads and writes without
 * yielding, so it holds the row lock the PostgreSQL store takes.
 */
export function createMemoryMoneyStore(options: { readonly logger: Logger }): MemoryMoneyStore {
  const { logger } = options;
  const payees = new Map<string, PayeeRecord>();
  const collections = new Map<string, CollectionRecord>();
  const payments = new Map<string, PaymentRecord>();
  const refunds = new Map<string, RefundRecord>();
  const payouts = new Map<string, PayoutRecord>();
  const outcomes = new Map<string, MemoryOutcomeRow>();
  /** Each open unit's undo steps, run newest first on rollback. */
  const undos = new WeakMap<object, (() => void)[]>();

  const put = <T>(tx: UnitHandle, table: Map<string, T>, key: string, row: T): void => {
    const had = table.has(key);
    const before = table.get(key);
    table.set(key, row);
    const undo = (): void => {
      if (had) table.set(key, before as T);
      else table.delete(key);
    };
    const handle = tx.handle;
    if (typeof handle !== "object" || handle === null) return;
    const steps = undos.get(handle);
    if (steps !== undefined) {
      steps.push(undo);
      return;
    }
    const opened = [undo];
    undos.set(handle, opened);
    onMemoryHandleCommit(
      handle,
      () => undos.delete(handle),
      () => {
        undos.delete(handle);
        for (const step of opened.reverse()) step();
      },
    );
  };

  const bump = (tx: UnitHandle, payment: PaymentRecord, change: Partial<PaymentRecord> = {}): PaymentRecord => {
    const next = { ...payment, ...change, version: payment.version + 1 };
    put(tx, payments, payment.payment_id, next);
    return next;
  };

  const refundedOf = (payment_id: string): number =>
    [...refunds.values()].filter((row) => row.payment_id === payment_id && row.state !== "failed").reduce((sum, row) => sum + row.amount_minor, 0);

  const refundableOf = (payment: PaymentRecord): Refundable => {
    const refunded_minor = refundedOf(payment.payment_id);
    return { payment, refunded_minor, remainder_minor: refundRemainder(payment.collected_minor, refunded_minor, payment.disputed_minor) };
  };

  const holdsCollection = (payable: PayableRef): boolean =>
    [...collections.values()].some((row) => samePayable(row.payable, payable) && (row.state === "open" || row.state === "succeeded"));

  const store: MoneyStore = {
    async recordPayee(tx, { payee_id, write }) {
      assertPayee(write);
      if (payees.has(payee_id)) return "duplicate";
      const row: PayeeRecord = { payee_id, ...write, version: 1 };
      put(tx, payees, payee_id, row);
      return row;
    },
    async updatePayee(tx, { payee_id, expected_version, write }) {
      assertPayee(write);
      const found = payees.get(payee_id);
      if (found === undefined) return "not_found";
      if (found.version !== expected_version) return "stale";
      const row: PayeeRecord = { payee_id, ...write, version: found.version + 1 };
      put(tx, payees, payee_id, row);
      return row;
    },
    async payee(_tx, payee_id) {
      return payees.get(payee_id);
    },

    async openCollection(tx, { collection_id, payable, operation_id, amount_minor, currency, expires_at }) {
      assertMoney(amount_minor, currency, 1, "a collection's amount");
      if (collections.has(collection_id) || holdsCollection(payable)) return "duplicate";
      const row: CollectionRecord = { collection_id, payable: { ...payable }, operation_id, amount_minor, currency, state: "open", expires_at };
      put(tx, collections, collection_id, row);
      return row;
    },
    async collection(_tx, collection_id) {
      return collections.get(collection_id);
    },
    async collectionsFor(_tx, payable) {
      return [...collections.values()].filter((row) => samePayable(row.payable, payable));
    },
    async markCollection(tx, { collection_id, to, vendor_ref }) {
      const found = collections.get(collection_id);
      if (found?.state !== "open") return false;
      put(tx, collections, collection_id, withVendorRef({ ...found, state: to }, vendor_ref));
      return true;
    },

    async recordCollected(tx, { collection_id, payment_id, collected_minor, currency, vendor_ref }) {
      assertMoney(collected_minor, currency, 0, "a collected amount");
      const collection = collections.get(collection_id);
      if (collection === undefined) return "not_found";
      if (collection.currency !== currency) return "currency_mismatch";
      if (collection.state !== "succeeded") {
        if (holdsCollection(collection.payable) && collection.state !== "open") {
          throw new Error("money store: another open or succeeded collection holds this payable record (CAP-34b).");
        }
        put(tx, collections, collection_id, withVendorRef({ ...collection, state: "succeeded" }, vendor_ref ?? collection.vendor_ref));
      }
      const existing = [...payments.values()].find((row) => row.collection_id === collection_id);
      let payment: PaymentRecord;
      if (existing === undefined) {
        payment = withVendorRef(
          { payment_id, collection_id, payable: collection.payable, currency, collected_minor, disputed_minor: 0, state: "succeeded" as MoneyState, version: 1 },
          vendor_ref,
        );
        put(tx, payments, payment_id, payment);
      } else if (existing.collected_minor !== collected_minor) {
        payment = bump(tx, existing, { collected_minor });
      } else {
        return existing;
      }
      if (collected_minor !== collection.amount_minor) {
        logPaymentAmountMismatch(logger, { payment_id: payment.payment_id, collection_id, expected_minor: collection.amount_minor, collected_minor });
      }
      return payment;
    },
    async payment(_tx, payment_id) {
      return payments.get(payment_id);
    },
    async paymentFor(_tx, payable) {
      return [...payments.values()].find((row) => samePayable(row.payable, payable));
    },
    async recordPaymentState(tx, { payment_id, state, disputed_minor }) {
      const found = payments.get(payment_id);
      if (found === undefined) return "not_found";
      const disputed = disputed_minor ?? (state === "disputed" ? found.collected_minor : found.disputed_minor);
      assertMoney(disputed, found.currency, 0, "a disputed amount");
      return bump(tx, found, { state, disputed_minor: disputed });
    },

    async refundable(_tx, payment_id) {
      const found = payments.get(payment_id);
      return found === undefined ? undefined : refundableOf(found);
    },
    async recordRefund(tx, { refund_id, payment_id, operation_id, amount_minor, source }) {
      const found = payments.get(payment_id);
      if (found === undefined) return "not_found";
      assertMoney(amount_minor, found.currency, 1, "a refund's amount");
      if (found.state === "disputed") return "disputed";
      if (refunds.has(refund_id)) return "duplicate";
      if (source === "mitigation" && [...refunds.values()].some((row) => row.payment_id === payment_id && row.source === "mitigation")) return "duplicate";
      if (amount_minor > refundableOf(found).remainder_minor) return "exceeds_remainder";
      const row: RefundRecord = { refund_id, payment_id, operation_id, amount_minor, currency: found.currency, source, state: "pending" };
      put(tx, refunds, refund_id, row);
      bump(tx, found);
      return row;
    },
    async markRefund(tx, { refund_id, to, vendor_ref }) {
      const found = refunds.get(refund_id);
      if (found?.state !== "pending") return false;
      put(tx, refunds, refund_id, withVendorRef({ ...found, state: to }, vendor_ref));
      const payment = payments.get(found.payment_id);
      if (payment !== undefined) bump(tx, payment);
      return true;
    },
    async refundsFor(_tx, payment_id) {
      return [...refunds.values()].filter((row) => row.payment_id === payment_id);
    },
    async recordVendorRefunded(tx, { payment_id, refund_id, refunded_minor }) {
      const found = payments.get(payment_id);
      if (found === undefined) return "not_found";
      assertMoney(refunded_minor, found.currency, 0, "a vendor refunded total");
      const unrecorded = refunded_minor - refundedOf(payment_id);
      if (unrecorded <= 0) return undefined;
      const row: RefundRecord = { refund_id, payment_id, amount_minor: unrecorded, currency: found.currency, source: "vendor", state: "succeeded" };
      put(tx, refunds, refund_id, row);
      bump(tx, found);
      logVendorRefundUnrecorded(logger, { payment_id, refund_id, amount_minor: unrecorded });
      return row;
    },

    async recordPayout(tx, { payout_id, payable, payee_id, operation_id, amount_minor, currency }) {
      assertMoney(amount_minor, currency, 1, "a payout's amount");
      const payee = payees.get(payee_id);
      if (payee === undefined) return "payee_not_found";
      if (payee.currency !== currency) return "currency_mismatch";
      if (payouts.has(payout_id) || [...payouts.values()].some((row) => samePayable(row.payable, payable))) return "duplicate";
      const row: PayoutRecord = {
        payout_id,
        payable: { ...payable },
        payee_id,
        details_hash: payee.details_hash,
        operation_id,
        amount_minor,
        currency,
        state: "pending",
      };
      put(tx, payouts, payout_id, row);
      return row;
    },
    async payoutFor(_tx, payable) {
      return [...payouts.values()].find((row) => samePayable(row.payable, payable));
    },
    async markPayout(tx, { payout_id, to, vendor_ref }) {
      const found = payouts.get(payout_id);
      if (found?.state !== "pending") return false;
      put(tx, payouts, payout_id, withVendorRef({ ...found, state: to }, vendor_ref));
      return true;
    },
    async payout(_tx, payout_id) {
      return payouts.get(payout_id);
    },
    async refund(_tx, refund_id) {
      return refunds.get(refund_id);
    },

    async watchOutcome(tx, watch) {
      const key = `${watch.kind}:${watch.row_id}`;
      if (outcomes.has(key)) return;
      put(tx, outcomes, key, { watch: { ...watch, unobserved: false }, next_poll_at: watch.watched_at });
    },
    async markSent(tx, { kind, row_id, vendor_ref }) {
      const key = `${kind}:${row_id}`;
      const found = outcomes.get(key);
      if (found === undefined || found.ended_at !== undefined) return false;
      if (vendor_ref === undefined) {
        put(tx, outcomes, key, { ...found, watch: { ...found.watch, unobserved: true } });
        return true;
      }
      const table: Map<string, { vendor_ref?: string }> = kind === "collection" ? collections : kind === "payout" ? payouts : refunds;
      const row = table.get(row_id);
      if (row === undefined) return false;
      if (row.vendor_ref === undefined) put(tx, table, row_id, { ...row, vendor_ref });
      return true;
    },
    async dueOutcomes(tx, { now, limit, poll_seconds }) {
      const turns = new Map<string, number>();
      let unsettled_due = 0;
      let payments_due = 0;
      const due = [...outcomes.entries()]
        .filter(([, row]) => row.ended_at === undefined && row.next_poll_at.getTime() <= now.getTime())
        .sort(([, a], [, b]) => a.next_poll_at.getTime() - b.next_poll_at.getTime())
        .map((entry) => {
          const settled = entry[1].watch.kind === "payment";
          const whose = JSON.stringify([settled, entry[1].watch.accountable_sub]);
          const turn = turns.get(whose) ?? 0;
          turns.set(whose, turn + 1);
          return { entry, settled, turn };
        })
        .sort((a, b) => a.turn - b.turn)
        .map(({ entry, settled }) => {
          return { entry, settled, rank: settled ? (payments_due += 1) * UNSETTLED_PER_PAYMENT_WATCH : (unsettled_due += 1) };
        })
        .sort((a, b) => a.rank - b.rank || Number(a.settled) - Number(b.settled))
        .slice(0, limit)
        .map(({ entry }) => entry);
      for (const [key, row] of due) put(tx, outcomes, key, { ...row, next_poll_at: new Date(now.getTime() + poll_seconds * 1000) });
      return due.map(([, row]) => row.watch);
    },
    async updateOutcome(tx, { kind, row_id, overdue_at, ended_at }) {
      const key = `${kind}:${row_id}`;
      const found = outcomes.get(key);
      if (found === undefined) return;
      put(tx, outcomes, key, {
        ...found,
        watch: overdue_at === undefined ? found.watch : { ...found.watch, overdue_at },
        ...(ended_at === undefined ? {} : { ended_at }),
      });
    },
  };

  return { ...store, state: { payees, collections, payments, refunds, payouts, outcomes } };
}
