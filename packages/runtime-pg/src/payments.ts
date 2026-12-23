// SECURITY: the app's money records, the unique constraints that keep a payable record paying once, the row-locked refundable remainder, and the least-privilege grants on them, `contracts/security.md` "Security-sensitive paths".
/**
 * The app's money records over PostgreSQL (`CAP-34`, `DATA-12`): the
 * `MoneyStore` of `@yourfriendaaron/capability`. `renderPaymentsMigration`
 * renders payees, collections, payments, refunds, payouts and the money
 * outcome drain's watches into the app's schema for its migrations directory
 * (`DATA-03`); `dueOutcomes` claims watches with `FOR UPDATE SKIP LOCKED`, so
 * overlapping drain runs never poll one twice; `paymentsTableGrants`
 * gives the money domain's runtime role its reads and writes and its
 * read-only role the reads.
 *
 * Every call runs on the caller's unit (`DATA-14`). The unique indexes hold
 * one payout and one open or succeeded collection per payable record and one
 * mitigation refund per payment; an insert they refuse is answered
 * `"duplicate"` with `ON CONFLICT DO NOTHING`, so the unit stays usable. A
 * refund, a vendor refunded total and the remainder read take the payment's
 * row with `FOR UPDATE` first, so a concurrent refund of the same payment
 * waits for this unit and then reads its rows: concurrent refunds never
 * return more than was collected (`CAP-34d`). Each of them bumps the
 * payment's `version`, so a transaction under a stricter isolation fails on
 * the row instead of reading a stale sum.
 */

import { fileURLToPath } from "node:url";
import { assertMoney, isPaymentRail, logPaymentAmountMismatch, logVendorRefundUnrecorded, refundRemainder } from "@yourfriendaaron/capability";
import type {
  CollectionRecord,
  Logger,
  MoneyOutcomeWatch,
  MoneyStore,
  PayableRef,
  PayeeRecord,
  PayeeWrite,
  PaymentRecord,
  PayoutRecord,
  RefundRecord,
  Refundable,
  UnitHandle,
} from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import type { Queryable } from "./types.js";

export const PAYMENTS_MIGRATION_TEMPLATE: string = fileURLToPath(new URL("../migration-templates/payments.sql", import.meta.url));

/** The schema the rendered migration creates unless the app names another. */
export const PAYMENTS_SCHEMA = "payments";

/** How many movements without an outcome a claim takes for each collected payment it takes (`MoneyStore.dueOutcomes`). */
const UNSETTLED_PER_PAYMENT_WATCH = 4;

export interface PaymentsTables {
  payees: string;
  collections: string;
  payments: string;
  refunds: string;
  payouts: string;
  /** The money outcome drain's watches (`CONN-22d`). */
  outcomes: string;
}

/** The table names the rendered migration creates in `schema`. */
export function paymentsTables(schema = PAYMENTS_SCHEMA): PaymentsTables {
  const name = assertIdentifier(schema, "payments schema");
  return {
    payees: `${name}.payees`,
    collections: `${name}.collections`,
    payments: `${name}.payments`,
    refunds: `${name}.refunds`,
    payouts: `${name}.payouts`,
    outcomes: `${name}.money_outcomes`,
  };
}

export const PAYMENTS_TABLES: Readonly<PaymentsTables> = Object.freeze(paymentsTables());

export interface PaymentsMigrationOptions {
  /** Default `"payments"`; a lowercase identifier. */
  schema?: string;
}

/** The SQL of one migration file, statements separated by the runner's breakpoints. */
export function renderPaymentsMigration(options: PaymentsMigrationOptions = {}): string {
  const schema = assertIdentifier(options.schema ?? PAYMENTS_SCHEMA, "payments schema");
  return renderTemplate(PAYMENTS_MIGRATION_TEMPLATE, { SCHEMA: schema }, "payments");
}

export interface PaymentsTableRoles {
  /** The money domain's runtime role: its capabilities and the money outcome drain run as it. */
  runtime: string;
  /** The money domain's read-only role (`DATA-05`). */
  reader: string;
}

/**
 * `DATA-05a`. Without terminators, in a fixed order, every one safe to
 * repeat. The runtime role reads, inserts and updates every table and deletes
 * none: a money record is kept. The read-only role reads them. No other role
 * holds anything here.
 */
export function paymentsTableGrants(roles: PaymentsTableRoles, tables: PaymentsTables = PAYMENTS_TABLES): string[] {
  const runtime = assertIdentifier(roles.runtime, "payments runtime role");
  const reader = assertIdentifier(roles.reader, "payments read-only role");
  if (runtime === reader) throw new Error("runtime-pg: the payments runtime and read-only roles must be distinct.");
  const named = Object.entries(tables).map(([key, value]) => assertTableName(value, `tables.${key}`));
  const schemas = [...new Set(named.map((table) => table.split(".")[0] as string))];
  return [
    ...schemas.flatMap((schema) => [`GRANT USAGE ON SCHEMA ${schema} TO ${runtime}`, `GRANT USAGE ON SCHEMA ${schema} TO ${reader}`]),
    ...named.map((table) => `GRANT SELECT, INSERT, UPDATE ON TABLE ${table} TO ${runtime}`),
    ...named.map((table) => `GRANT SELECT ON TABLE ${table} TO ${reader}`),
  ];
}

export interface PgMoneyStoreConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** Where `payment_amount_mismatch` and `vendor_refund_unrecorded` go. */
  logger: Logger;
  /** Default `PAYMENTS_TABLES`. */
  tables?: PaymentsTables;
}

/** A bigint column as a number; a value past the safe range is refused, never rounded. */
function minor(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error("runtime-pg: a money amount is past the safe integer range (DATA-12).");
  return n;
}

const optional = (key: string, value: unknown): Record<string, string> => (value === null || value === undefined ? {} : { [key]: String(value) });

const payableOf = (row: Record<string, unknown>): PayableRef => ({ type: String(row["payable_type"]), id: String(row["payable_id"]) });

function payeeOf(row: Record<string, unknown>): PayeeRecord {
  return {
    payee_id: String(row["payee_id"]),
    display_name: String(row["display_name"]),
    rail: String(row["rail"]) as PayeeRecord["rail"],
    currency: String(row["currency"]),
    instrument_ref: String(row["instrument_ref"]),
    details_hash: String(row["details_hash"]),
    version: Number(row["version"]),
  };
}

function collectionOf(row: Record<string, unknown>): CollectionRecord {
  const expires = row["expires_at"];
  return {
    collection_id: String(row["collection_id"]),
    payable: payableOf(row),
    operation_id: String(row["operation_id"]),
    amount_minor: minor(row["amount_minor"]),
    currency: String(row["currency"]),
    state: String(row["state"]) as CollectionRecord["state"],
    expires_at: expires instanceof Date ? expires : new Date(String(expires)),
    ...optional("vendor_ref", row["vendor_ref"]),
  };
}

function paymentOf(row: Record<string, unknown>): PaymentRecord {
  return {
    payment_id: String(row["payment_id"]),
    collection_id: String(row["collection_id"]),
    payable: payableOf(row),
    currency: String(row["currency"]),
    collected_minor: minor(row["collected_minor"]),
    disputed_minor: minor(row["disputed_minor"]),
    state: String(row["state"]) as PaymentRecord["state"],
    ...optional("vendor_ref", row["vendor_ref"]),
    version: Number(row["version"]),
  };
}

function refundOf(row: Record<string, unknown>): RefundRecord {
  return {
    refund_id: String(row["refund_id"]),
    payment_id: String(row["payment_id"]),
    ...optional("operation_id", row["operation_id"]),
    amount_minor: minor(row["amount_minor"]),
    currency: String(row["currency"]),
    source: String(row["source"]) as RefundRecord["source"],
    state: String(row["state"]) as RefundRecord["state"],
    ...optional("vendor_ref", row["vendor_ref"]),
  };
}

function payoutOf(row: Record<string, unknown>): PayoutRecord {
  return {
    payout_id: String(row["payout_id"]),
    payable: payableOf(row),
    payee_id: String(row["payee_id"]),
    details_hash: String(row["details_hash"]),
    operation_id: String(row["operation_id"]),
    amount_minor: minor(row["amount_minor"]),
    currency: String(row["currency"]),
    state: String(row["state"]) as PayoutRecord["state"],
    ...optional("vendor_ref", row["vendor_ref"]),
  };
}

function assertPayee(write: PayeeWrite): void {
  assertMoney(0, write.currency, 0, "a payee");
  if (!isPaymentRail(write.rail)) throw new Error(`runtime-pg: "${write.rail}" is not a rail (CONN-22c).`);
}

/** `CAP-34`. The money records of one app, on the caller's unit. */
export function createPgMoneyStore(config: PgMoneyStoreConfig): MoneyStore {
  const t = config.tables ?? PAYMENTS_TABLES;
  const payees = assertTableName(t.payees, "tables.payees");
  const collections = assertTableName(t.collections, "tables.collections");
  const payments = assertTableName(t.payments, "tables.payments");
  const refunds = assertTableName(t.refunds, "tables.refunds");
  const payouts = assertTableName(t.payouts, "tables.payouts");
  const outcomes = assertTableName(t.outcomes, "tables.outcomes");
  const { logger } = config;

  const lockPayment = async (db: Queryable, payment_id: string): Promise<PaymentRecord | undefined> => {
    const found = await db.query(`SELECT * FROM ${payments} WHERE payment_id = $1 FOR UPDATE`, [payment_id]);
    const row = found.rows[0];
    return row === undefined ? undefined : paymentOf(row);
  };

  /** Read after the payment's lock: a statement under read committed sees every refund a unit that held it committed. */
  const refundedOf = async (db: Queryable, payment_id: string): Promise<number> => {
    const sum = await db.query(`SELECT coalesce(sum(amount_minor), 0) AS refunded FROM ${refunds} WHERE payment_id = $1 AND state <> 'failed'`, [payment_id]);
    return minor(sum.rows[0]?.["refunded"]);
  };

  const bump = async (db: Queryable, payment_id: string): Promise<void> => {
    await db.query(`UPDATE ${payments} SET version = version + 1, updated_at = now() WHERE payment_id = $1`, [payment_id]);
  };

  const one = async <T>(db: Queryable, text: string, values: readonly unknown[], of: (row: Record<string, unknown>) => T): Promise<T | undefined> => {
    const found = await db.query(text, values);
    const row = found.rows[0];
    return row === undefined ? undefined : of(row);
  };

  return {
    async recordPayee(tx, { payee_id, write }) {
      assertPayee(write);
      const inserted = await one(
        config.handleOf(tx),
        `INSERT INTO ${payees} (payee_id, display_name, rail, currency, instrument_ref, details_hash)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING *`,
        [payee_id, write.display_name, write.rail, write.currency, write.instrument_ref, write.details_hash],
        payeeOf,
      );
      return inserted ?? "duplicate";
    },
    async updatePayee(tx, { payee_id, expected_version, write }) {
      assertPayee(write);
      const db = config.handleOf(tx);
      const updated = await one(
        db,
        `UPDATE ${payees} SET display_name = $3, rail = $4, currency = $5, instrument_ref = $6, details_hash = $7,
                version = version + 1, updated_at = now()
          WHERE payee_id = $1 AND version = $2 RETURNING *`,
        [payee_id, expected_version, write.display_name, write.rail, write.currency, write.instrument_ref, write.details_hash],
        payeeOf,
      );
      if (updated !== undefined) return updated;
      const exists = await db.query(`SELECT 1 FROM ${payees} WHERE payee_id = $1`, [payee_id]);
      return exists.rows.length === 0 ? "not_found" : "stale";
    },
    async payee(tx, payee_id) {
      return one(config.handleOf(tx), `SELECT * FROM ${payees} WHERE payee_id = $1`, [payee_id], payeeOf);
    },

    async openCollection(tx, { collection_id, payable, operation_id, amount_minor, currency, expires_at }) {
      assertMoney(amount_minor, currency, 1, "a collection's amount");
      const inserted = await one(
        config.handleOf(tx),
        `INSERT INTO ${collections} (collection_id, payable_type, payable_id, operation_id, amount_minor, currency, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz) ON CONFLICT DO NOTHING RETURNING *`,
        [collection_id, payable.type, payable.id, operation_id, amount_minor, currency, expires_at],
        collectionOf,
      );
      return inserted ?? "duplicate";
    },
    async collection(tx, collection_id) {
      return one(config.handleOf(tx), `SELECT * FROM ${collections} WHERE collection_id = $1`, [collection_id], collectionOf);
    },
    async collectionsFor(tx, payable) {
      const found = await config
        .handleOf(tx)
        .query(`SELECT * FROM ${collections} WHERE payable_type = $1 AND payable_id = $2 ORDER BY created_at, collection_id`, [payable.type, payable.id]);
      return found.rows.map(collectionOf);
    },
    async markCollection(tx, { collection_id, to, vendor_ref }) {
      const marked = await config
        .handleOf(tx)
        .query(
          `UPDATE ${collections} SET state = $2, vendor_ref = coalesce($3, vendor_ref), updated_at = now()
            WHERE collection_id = $1 AND state = 'open' RETURNING collection_id`,
          [collection_id, to, vendor_ref ?? null],
        );
      return marked.rows.length === 1;
    },

    async recordCollected(tx, { collection_id, payment_id, collected_minor, currency, vendor_ref }) {
      assertMoney(collected_minor, currency, 0, "a collected amount");
      const db = config.handleOf(tx);
      const collection = await one(db, `SELECT * FROM ${collections} WHERE collection_id = $1 FOR UPDATE`, [collection_id], collectionOf);
      if (collection === undefined) return "not_found";
      if (collection.currency !== currency) return "currency_mismatch";
      if (collection.state !== "succeeded") {
        // Another open or succeeded collection of the record makes this throw (`uq_collections_payable_live`).
        await db.query(`UPDATE ${collections} SET state = 'succeeded', vendor_ref = coalesce($2, vendor_ref), updated_at = now() WHERE collection_id = $1`, [
          collection_id,
          vendor_ref ?? null,
        ]);
      }
      const existing = await one(db, `SELECT * FROM ${payments} WHERE collection_id = $1 FOR UPDATE`, [collection_id], paymentOf);
      let payment: PaymentRecord;
      if (existing === undefined) {
        payment = (await one(
          db,
          `INSERT INTO ${payments} (payment_id, collection_id, payable_type, payable_id, currency, collected_minor, state, vendor_ref)
           VALUES ($1, $2, $3, $4, $5, $6, 'succeeded', $7) RETURNING *`,
          [payment_id, collection_id, collection.payable.type, collection.payable.id, currency, collected_minor, vendor_ref ?? null],
          paymentOf,
        )) as PaymentRecord;
      } else if (existing.collected_minor !== collected_minor) {
        payment = (await one(
          db,
          `UPDATE ${payments} SET collected_minor = $2, version = version + 1, updated_at = now() WHERE payment_id = $1 RETURNING *`,
          [existing.payment_id, collected_minor],
          paymentOf,
        )) as PaymentRecord;
      } else {
        return existing;
      }
      if (collected_minor !== collection.amount_minor) {
        logPaymentAmountMismatch(logger, { payment_id: payment.payment_id, collection_id, expected_minor: collection.amount_minor, collected_minor });
      }
      return payment;
    },
    async payment(tx, payment_id) {
      return one(config.handleOf(tx), `SELECT * FROM ${payments} WHERE payment_id = $1`, [payment_id], paymentOf);
    },
    async paymentFor(tx, payable) {
      return one(
        config.handleOf(tx),
        `SELECT * FROM ${payments} WHERE payable_type = $1 AND payable_id = $2 ORDER BY created_at, payment_id LIMIT 1`,
        [payable.type, payable.id],
        paymentOf,
      );
    },
    async recordPaymentState(tx, { payment_id, state, disputed_minor }) {
      const db = config.handleOf(tx);
      const found = await lockPayment(db, payment_id);
      if (found === undefined) return "not_found";
      const disputed = disputed_minor ?? (state === "disputed" ? found.collected_minor : found.disputed_minor);
      assertMoney(disputed, found.currency, 0, "a disputed amount");
      return (await one(
        db,
        `UPDATE ${payments} SET state = $2, disputed_minor = $3, version = version + 1, updated_at = now() WHERE payment_id = $1 RETURNING *`,
        [payment_id, state, disputed],
        paymentOf,
      )) as PaymentRecord;
    },

    async refundable(tx, payment_id): Promise<Refundable | undefined> {
      const db = config.handleOf(tx);
      const payment = await lockPayment(db, payment_id);
      if (payment === undefined) return undefined;
      const refunded_minor = await refundedOf(db, payment_id);
      return { payment, refunded_minor, remainder_minor: refundRemainder(payment.collected_minor, refunded_minor, payment.disputed_minor) };
    },
    async recordRefund(tx, { refund_id, payment_id, operation_id, amount_minor, source }) {
      const db = config.handleOf(tx);
      const payment = await lockPayment(db, payment_id);
      if (payment === undefined) return "not_found";
      assertMoney(amount_minor, payment.currency, 1, "a refund's amount");
      if (payment.state === "disputed") return "disputed";
      const taken = await db.query(`SELECT 1 FROM ${refunds} WHERE refund_id = $1 OR (payment_id = $2 AND source = 'mitigation' AND $3 = 'mitigation')`, [
        refund_id,
        payment_id,
        source,
      ]);
      if (taken.rows.length > 0) return "duplicate";
      const refunded = await refundedOf(db, payment_id);
      if (amount_minor > refundRemainder(payment.collected_minor, refunded, payment.disputed_minor)) return "exceeds_remainder";
      const inserted = await one(
        db,
        `INSERT INTO ${refunds} (refund_id, payment_id, operation_id, amount_minor, currency, source)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING *`,
        [refund_id, payment_id, operation_id, amount_minor, payment.currency, source],
        refundOf,
      );
      if (inserted === undefined) return "duplicate";
      await bump(db, payment_id);
      return inserted;
    },
    async markRefund(tx, { refund_id, to, vendor_ref }) {
      const db = config.handleOf(tx);
      const marked = await db.query(
        `UPDATE ${refunds} SET state = $2, vendor_ref = coalesce($3, vendor_ref), updated_at = now()
          WHERE refund_id = $1 AND state = 'pending' RETURNING payment_id`,
        [refund_id, to, vendor_ref ?? null],
      );
      const row = marked.rows[0];
      if (row === undefined) return false;
      await bump(db, String(row["payment_id"]));
      return true;
    },
    async refundsFor(tx, payment_id) {
      const found = await config.handleOf(tx).query(`SELECT * FROM ${refunds} WHERE payment_id = $1 ORDER BY created_at, refund_id`, [payment_id]);
      return found.rows.map(refundOf);
    },
    async recordVendorRefunded(tx, { payment_id, refund_id, refunded_minor }) {
      const db = config.handleOf(tx);
      const payment = await lockPayment(db, payment_id);
      if (payment === undefined) return "not_found";
      assertMoney(refunded_minor, payment.currency, 0, "a vendor refunded total");
      const unrecorded = refunded_minor - (await refundedOf(db, payment_id));
      if (unrecorded <= 0) return undefined;
      const inserted = await one(
        db,
        `INSERT INTO ${refunds} (refund_id, payment_id, amount_minor, currency, source, state)
         VALUES ($1, $2, $3, $4, 'vendor', 'succeeded') RETURNING *`,
        [refund_id, payment_id, unrecorded, payment.currency],
        refundOf,
      );
      await bump(db, payment_id);
      logVendorRefundUnrecorded(logger, { payment_id, refund_id, amount_minor: unrecorded });
      return inserted;
    },

    async recordPayout(tx, { payout_id, payable, payee_id, operation_id, amount_minor, currency }) {
      assertMoney(amount_minor, currency, 1, "a payout's amount");
      const db = config.handleOf(tx);
      // The payee's row is read under a share lock, so its details cannot change before this unit commits.
      const payee = await one(db, `SELECT * FROM ${payees} WHERE payee_id = $1 FOR SHARE`, [payee_id], payeeOf);
      if (payee === undefined) return "payee_not_found";
      if (payee.currency !== currency) return "currency_mismatch";
      const inserted = await one(
        db,
        `INSERT INTO ${payouts} (payout_id, payable_type, payable_id, payee_id, details_hash, operation_id, amount_minor, currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING *`,
        [payout_id, payable.type, payable.id, payee_id, payee.details_hash, operation_id, amount_minor, currency],
        payoutOf,
      );
      return inserted ?? "duplicate";
    },
    async payoutFor(tx, payable) {
      return one(config.handleOf(tx), `SELECT * FROM ${payouts} WHERE payable_type = $1 AND payable_id = $2`, [payable.type, payable.id], payoutOf);
    },
    async markPayout(tx, { payout_id, to, vendor_ref }) {
      const marked = await config
        .handleOf(tx)
        .query(
          `UPDATE ${payouts} SET state = $2, vendor_ref = coalesce($3, vendor_ref), updated_at = now()
            WHERE payout_id = $1 AND state = 'pending' RETURNING payout_id`,
          [payout_id, to, vendor_ref ?? null],
        );
      return marked.rows.length === 1;
    },
    async payout(tx, payout_id) {
      return one(config.handleOf(tx), `SELECT * FROM ${payouts} WHERE payout_id = $1`, [payout_id], payoutOf);
    },
    async refund(tx, refund_id) {
      return one(config.handleOf(tx), `SELECT * FROM ${refunds} WHERE refund_id = $1`, [refund_id], refundOf);
    },

    async watchOutcome(tx, watch) {
      // Due at once: a row with no vendor id and no lost answer is left alone until its send's answer is recorded.
      await config.handleOf(tx).query(
        `INSERT INTO ${outcomes} (kind, row_id, reservation_id, accountable_sub, agent_sub, watched_at, next_poll_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $6::timestamptz) ON CONFLICT DO NOTHING`,
        [watch.kind, watch.row_id, watch.reservation_id ?? null, watch.accountable_sub, watch.agent_sub ?? null, watch.watched_at],
      );
    },
    async markSent(tx, { kind, row_id, vendor_ref }) {
      const db = config.handleOf(tx);
      const open = await db.query(`SELECT 1 FROM ${outcomes} WHERE kind = $1 AND row_id = $2 AND ended_at IS NULL`, [kind, row_id]);
      if (open.rows.length === 0) return false;
      if (vendor_ref === undefined) {
        await db.query(`UPDATE ${outcomes} SET unobserved = true WHERE kind = $1 AND row_id = $2`, [kind, row_id]);
        return true;
      }
      const values = [row_id, vendor_ref];
      const marked =
        kind === "collection"
          ? await db.query(`UPDATE ${collections} SET vendor_ref = coalesce(vendor_ref, $2), updated_at = now() WHERE collection_id = $1 RETURNING 1`, values)
          : kind === "payout"
            ? await db.query(`UPDATE ${payouts} SET vendor_ref = coalesce(vendor_ref, $2), updated_at = now() WHERE payout_id = $1 RETURNING 1`, values)
            : await db.query(`UPDATE ${refunds} SET vendor_ref = coalesce(vendor_ref, $2), updated_at = now() WHERE refund_id = $1 RETURNING 1`, values);
      return marked.rows.length === 1;
    },
    async dueOutcomes(tx, { now, limit, poll_seconds }) {
      const claimed = await config.handleOf(tx).query(
        `WITH turns AS (
           SELECT kind, row_id, next_poll_at, kind = 'payment' AS settled,
                  row_number() OVER (PARTITION BY kind = 'payment', accountable_sub ORDER BY next_poll_at, kind, row_id) AS turn
             FROM ${outcomes}
            WHERE ended_at IS NULL AND next_poll_at <= $1::timestamptz
         ), due AS (
           SELECT kind, row_id, settled,
                  row_number() OVER (PARTITION BY settled ORDER BY turn, next_poll_at, kind, row_id)
                    * CASE WHEN settled THEN $4::int ELSE 1 END AS rank
             FROM turns
         ), picked AS (
           SELECT w.kind, w.row_id, due.rank, due.settled
             FROM ${outcomes} AS w
             JOIN due ON due.kind = w.kind AND due.row_id = w.row_id
            WHERE w.ended_at IS NULL AND w.next_poll_at <= $1::timestamptz
            ORDER BY due.rank, due.settled
            LIMIT $2::int
              FOR UPDATE OF w SKIP LOCKED
         )
         UPDATE ${outcomes} AS o SET next_poll_at = $1::timestamptz + make_interval(secs => $3::int)
           FROM picked
          WHERE o.kind = picked.kind AND o.row_id = picked.row_id
         RETURNING o.*, picked.rank, picked.settled`,
        [now, limit, poll_seconds, UNSETTLED_PER_PAYMENT_WATCH],
      );
      // In the order claimed: a run that reaches its budget defers the last of them.
      return claimed.rows
        .map((row) => ({ rank: Number(row["rank"]), settled: Number(row["settled"] === true), watch: watchOf(row) }))
        .sort((a, b) => a.rank - b.rank || a.settled - b.settled)
        .map(({ watch }) => watch);
    },
    async updateOutcome(tx, { kind, row_id, overdue_at, ended_at }) {
      await config
        .handleOf(tx)
        .query(`UPDATE ${outcomes} SET overdue_at = coalesce($3::timestamptz, overdue_at), ended_at = coalesce($4::timestamptz, ended_at) WHERE kind = $1 AND row_id = $2`, [
          kind,
          row_id,
          overdue_at ?? null,
          ended_at ?? null,
        ]);
    },
  };
}

const at = (value: unknown): Date => (value instanceof Date ? value : new Date(String(value)));

function watchOf(row: Record<string, unknown>): MoneyOutcomeWatch {
  return {
    kind: String(row["kind"]) as MoneyOutcomeWatch["kind"],
    row_id: String(row["row_id"]),
    ...optional("reservation_id", row["reservation_id"]),
    accountable_sub: String(row["accountable_sub"]),
    ...optional("agent_sub", row["agent_sub"]),
    watched_at: at(row["watched_at"]),
    unobserved: row["unobserved"] === true,
    ...(row["overdue_at"] === null || row["overdue_at"] === undefined ? {} : { overdue_at: at(row["overdue_at"]) }),
  };
}
