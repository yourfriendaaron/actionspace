/**
 * The money records (`CAP-34b`, `CAP-34d`, `DATA-12`): the rendered
 * migration and its one-per-record constraints, the least-privilege grants,
 * and the statements the store sends. The real server behaviour, the
 * constraints refusing a second row and 10 concurrent refunds, is
 * `test/live/payments.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { captureLogger } from "@yourfriendaaron/capability/testing";
import type { UnitHandle } from "@yourfriendaaron/capability";
import { PAYMENTS_SCHEMA, PAYMENTS_TABLES, createPgMoneyStore, paymentsTableGrants, paymentsTables, renderPaymentsMigration } from "../src/index.js";
import type { Queryable } from "../src/index.js";
import { checkMigrations } from "../../conformance/src/migrations.js";
import { readSql } from "../../conformance/src/role-split.js";

function recorder(answers: Record<string, unknown>[][] = []) {
  const calls: { text: string; values: readonly unknown[] | undefined }[] = [];
  const db: Queryable = {
    query: async (text, values) => {
      calls.push({ text, values });
      return { rows: answers.shift() ?? [] };
    },
  };
  return { db, calls };
}

const UNIT: UnitHandle = { handle: {} };

describe("the payments migration", () => {
  const sql = renderPaymentsMigration();

  it("creates the five money tables and the outcome watches, and no booking, job or completion table", () => {
    const created = [...sql.matchAll(/CREATE TABLE (\S+)/g)].map((match) => match[1]);
    expect(created).toEqual(Object.values(PAYMENTS_TABLES));
    expect(created.at(-1)).toBe("payments.money_outcomes");
    expect(sql).not.toMatch(/booking|\bjobs?\b|completion/i);
    expect(sql).not.toMatch(/__[A-Z_]+__/);
  });

  it("holds one payout, one live collection and one mitigation refund per record", () => {
    expect(sql).toContain("CONSTRAINT uq_payouts_payable UNIQUE (payable_type, payable_id)");
    expect(sql).toMatch(/CREATE UNIQUE INDEX uq_collections_payable_live\s+ON payments\.collections \(payable_type, payable_id\) WHERE state IN \('open', 'succeeded'\)/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX uq_refunds_mitigation\s+ON payments\.refunds \(payment_id\) WHERE source = 'mitigation'/);
  });

  it("keeps money in bigint minor units with a three-capital currency, and states as checked text", () => {
    const columns = [...sql.matchAll(/^ {2}(\w+_minor) (\w+)/gm)];
    expect(columns.map((match) => match[1])).toEqual(["amount_minor", "collected_minor", "disputed_minor", "amount_minor", "amount_minor"]);
    expect(columns.every((match) => match[2] === "bigint")).toBe(true);
    expect(sql.match(/currency ~ '\^\[A-Z\]\{3\}\$'/g)).toHaveLength(5);
    expect(sql).not.toMatch(/CREATE TYPE/);
    expect(checkMigrations([{ file: "0001_payments.sql", sql }])).toMatchObject({ ok: true, findings: [] });
  });

  it("renders another schema, and refuses one that is no identifier", () => {
    expect(renderPaymentsMigration({ schema: "funding" })).toContain("CREATE TABLE funding.payouts");
    expect(PAYMENTS_SCHEMA).toBe("payments");
    expect(() => paymentsTables("Funding")).toThrow(/lowercase identifier/);
  });
});

describe("paymentsTableGrants", () => {
  it("lets the runtime role read, insert and update every table and delete none, and the reader read", () => {
    const grants = paymentsTableGrants({ runtime: "funding_runtime", reader: "funding_reader" });
    expect(grants).toEqual([
      "GRANT USAGE ON SCHEMA payments TO funding_runtime",
      "GRANT USAGE ON SCHEMA payments TO funding_reader",
      ...Object.values(PAYMENTS_TABLES).map((table) => `GRANT SELECT, INSERT, UPDATE ON TABLE ${table} TO funding_runtime`),
      ...Object.values(PAYMENTS_TABLES).map((table) => `GRANT SELECT ON TABLE ${table} TO funding_reader`),
    ]);
    const model = readSql([
      { file: "0001_payments.sql", sql: renderPaymentsMigration() },
      { file: "role-split.sql", sql: grants.map((statement) => `${statement};\n`).join("") },
    ]);
    expect(model.undecided).toEqual([]);
  });

  it("refuses one role for both, and a name that is no identifier", () => {
    expect(() => paymentsTableGrants({ runtime: "funding_x", reader: "funding_x" })).toThrow(/distinct/);
    expect(() => paymentsTableGrants({ runtime: "x; DROP", reader: "funding_y" })).toThrow(/lowercase identifier/);
  });
});

describe("createPgMoneyStore", () => {
  const PAYMENT = {
    payment_id: "pay_1",
    collection_id: "col_1",
    payable_type: "funding.purchase_request",
    payable_id: "pr_a",
    currency: "GBP",
    collected_minor: "35000",
    disputed_minor: "0",
    state: "succeeded",
    vendor_ref: null,
    version: 1,
  };

  it("locks the payment's row before it reads the refunds, and refuses a refund above the remainder", async () => {
    const { db, calls } = recorder([[PAYMENT], [], [{ refunded: "30000" }]]);
    const store = createPgMoneyStore({ handleOf: () => db, logger: captureLogger() });
    const refused = await store.recordRefund(UNIT, { refund_id: "rf_1", payment_id: "pay_1", operation_id: "op", amount_minor: 5_001, source: "capability" });
    expect(refused).toBe("exceeds_remainder");
    expect(calls[0]?.text).toMatch(/FROM payments\.payments WHERE payment_id = \$1 FOR UPDATE/);
    expect(calls[2]?.text).toContain("state <> 'failed'");
    expect(calls).toHaveLength(3);
  });

  it("answers a disputed payment before reading anything else", async () => {
    const { db, calls } = recorder([[{ ...PAYMENT, state: "disputed", disputed_minor: "35000" }]]);
    const store = createPgMoneyStore({ handleOf: () => db, logger: captureLogger() });
    expect(await store.recordRefund(UNIT, { refund_id: "rf_1", payment_id: "pay_1", operation_id: "op", amount_minor: 1, source: "capability" })).toBe("disputed");
    expect(calls).toHaveLength(1);
  });

  it("answers a refused insert duplicate, so the unit stays usable", async () => {
    const { db, calls } = recorder([[{ payee_id: "pye_1", display_name: "S", rail: "bank", currency: "GBP", instrument_ref: "r", details_hash: "h", version: 1 }], []]);
    const store = createPgMoneyStore({ handleOf: () => db, logger: captureLogger() });
    const payout = { payout_id: "po_1", payable: { type: "funding.purchase_request", id: "pr_a" }, payee_id: "pye_1", operation_id: "op", amount_minor: 100, currency: "GBP" };
    expect(await store.recordPayout(UNIT, payout)).toBe("duplicate");
    expect(calls[0]?.text).toContain("FOR SHARE");
    expect(calls[1]?.text).toContain("ON CONFLICT DO NOTHING RETURNING *");
  });

  it("refuses an amount past the safe integer range instead of rounding it", async () => {
    const { db } = recorder([[{ ...PAYMENT, collected_minor: "9007199254740993" }]]);
    const store = createPgMoneyStore({ handleOf: () => db, logger: captureLogger() });
    await expect(store.payment(UNIT, "pay_1")).rejects.toThrow(/safe integer/);
  });
});
