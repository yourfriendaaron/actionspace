/**
 * The money declaration rules (`CAP-34`, `CAP-34a`, `CAP-34e`, `SEC-34`):
 * `define()` refuses each broken money descriptor, and `checkMoneyMovement`
 * refuses the same declaration in a committed snapshot, so neither a live
 * registry nor a hand-edited snapshot carries one.
 */
import { describe, expect, it } from "vitest";
import { Registry } from "../../capability/src/index.js";
import type { Capability } from "../../capability/src/index.js";
import { MONEY_ID, PAYOUT, collectContribution, paySupplier, personWrite, refundContribution } from "../../capability/test/money-fixture.js";
import { z } from "zod";
import { checkMoneyMovement } from "../src/index.js";
import type { MoneySnapshotRow } from "../src/index.js";

/** A snapshot row as a test edits it. */
type Row = { name: string; [field: string]: unknown };

function registryOf(caps: readonly Capability<z.ZodType, z.ZodType>[]): Registry {
  const registry = new Registry();
  for (const cap of caps) registry.define(cap);
  return registry;
}

function soundCaps(): Capability<z.ZodType, z.ZodType>[] {
  return [
    collectContribution(),
    refundContribution(),
    paySupplier(),
    personWrite("record_supplier_payee", "funding.payee"),
    personWrite("record_purchase_delivery", "funding.purchase_delivery"),
  ];
}

function snapshot(): Row[] {
  const registry = registryOf(soundCaps());
  registry.assertReferencesResolve();
  return structuredClone(registry.serialize()) as unknown as Row[];
}

function check(rows: Row[]): ReturnType<typeof checkMoneyMovement> {
  return checkMoneyMovement({ snapshot: rows as unknown as MoneySnapshotRow[] });
}

function edited(name: string, change: (row: Row) => void): Row[] {
  const rows = snapshot();
  const row = rows.find((one) => one.name === name);
  if (row === undefined) throw new Error(name);
  change(row);
  return rows;
}

function defineAlone(cap: Capability<z.ZodType, z.ZodType>): () => void {
  return () => new Registry().define(cap);
}

const money = (row: Row): Record<string, unknown> => row.money_movement as unknown as Record<string, unknown>;

describe("checkMoneyMovement and define(): a money capability's declaration (CAP-34)", () => {
  it("passes a collection with its refund, a payout, and the person's payee and delivery writes", () => {
    const verdict = check(snapshot());
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it.each([
    ['idempotency "key"', { idempotency: undefined }, /idempotency "key"/, (row: Row): void => {
      row.idempotency = null;
    }, /no idempotency: "key"/],
    [
      "concurrency { expected_version }",
      { concurrency: { none: true, reason: "no version" } },
      /concurrency: \{ expected_version/,
      (row: Row): void => {
        row.concurrency = { none: true, reason: "no version" };
      },
      /no concurrency/,
    ],
    ["confirmation", { confirmation: undefined }, /without confirmation/, (row: Row): void => {
      money(row)["confirmation"] = false;
    }, /no confirmation/],
    ["a mandate_policy", { mandate_policy: undefined }, /without a mandate_policy/, (row: Row): void => {
      money(row)["mandate_policy"] = false;
    }, /no mandate_policy/],
  ] as const)("refuses a money capability without %s", (_label, override, defined, edit, found) => {
    expect(defineAlone(paySupplier(override as Partial<Capability>))).toThrow(defined);
    const verdict = check(edited("pay_supplier", edit));
    expect(verdict.ok).toBe(false);
    expect(verdict.report).toMatch(found);
  });

  it.each([
    ["no direction", { ...PAYOUT, direction: undefined }, /direction: in, out or refund/, "direction", /no direction/],
    ["another direction", { ...PAYOUT, direction: "sideways" }, /direction: in, out or refund/, "direction", /no direction/],
    ["no rail", { ...PAYOUT, rail: undefined }, /rail: card_link or bank/, "rail", /no rail/],
    ["another rail", { ...PAYOUT, rail: "crypto" }, /rail: card_link or bank/, "rail", /no rail/],
  ] as const)("refuses a money_movement with %s", (_label, movement, defined, field, found) => {
    expect(defineAlone(paySupplier({ money_movement: movement as never }))).toThrow(defined);
    const verdict = check(edited("pay_supplier", (row) => (money(row)[field] = field === "rail" ? "crypto" : undefined)));
    expect(verdict.report).toMatch(found);
  });

  it.each(["resource_type", "id_path", "amount_path", "currency_path", "counterparty_path"])("refuses a payable record without %s", (path) => {
    const payable = { ...PAYOUT.payable, [path]: "" };
    expect(defineAlone(paySupplier({ money_movement: { ...PAYOUT, payable } as never }))).toThrow(new RegExp(`declares ${path}`));
    const verdict = check(edited("pay_supplier", (row) => delete (money(row)["payable"] as Record<string, unknown>)[path]));
    expect(verdict.report).toMatch(new RegExp(`no payable record ${path}`));
  });

  it("refuses a payable id_path that names no input field", () => {
    expect(defineAlone(paySupplier({ money_movement: { ...PAYOUT, payable: { ...PAYOUT.payable, id_path: "other_id" } } }))).toThrow(/names no input field/);
  });
});

describe("the input allowlist: ids, expected_version and, on refund alone, amount_minor (CAP-34a)", () => {
  const VERSION = z.number().int();

  it.each([
    ["an amount on a payout", z.strictObject({ delivery_id: MONEY_ID, expected_version: VERSION, amount_minor: z.number().int().positive() }), /amount_minor is taken on a refund alone/],
    ["a destination account", z.strictObject({ delivery_id: MONEY_ID, expected_version: VERSION, account_number: z.string().max(34) }), /account_number is neither an id/],
    ["an unbounded id", z.strictObject({ delivery_id: z.string(), expected_version: VERSION }), /input schema leaves/],
    ["free text named as an id", z.strictObject({ delivery_id: MONEY_ID, expected_version: VERSION, note_id: z.string().max(500) }), /note_id is neither an id/],
    ["an open object", z.looseObject({ delivery_id: MONEY_ID, expected_version: VERSION }), /input schema leaves/],
  ])("refuses %s", (_label, input, message) => {
    expect(defineAlone(paySupplier({ input }))).toThrow(message);
    const json = z.toJSONSchema(input, { io: "input" }) as Record<string, unknown>;
    const verdict = check(edited("pay_supplier", (row) => (row.input = json)));
    expect(verdict.report).toMatch(/takes an input outside the allowlist/);
  });

  it.each([
    ["a refund amount that may be zero", z.number().int().nonnegative().optional(), /amount_minor is a positive integer/],
    ["a refund amount that may be a fraction", z.number().positive().optional(), /amount_minor is a positive integer/],
    ["a required refund amount", z.number().int().positive(), /amount_minor is optional/],
  ])("refuses %s", (_label, amount, message) => {
    const input = z.strictObject({ purchase_request_id: MONEY_ID, expected_version: VERSION, amount_minor: amount });
    expect(defineAlone(refundContribution({ input }))).toThrow(message);
    const json = z.toJSONSchema(input, { io: "input" }) as Record<string, unknown>;
    expect(check(edited("refund_contribution", (row) => (row.input = json))).report).toMatch(message);
  });

  it("names an open object's extra fields in the snapshot check", () => {
    const json = z.toJSONSchema(z.looseObject({ delivery_id: MONEY_ID, expected_version: VERSION }), { io: "input" }) as Record<string, unknown>;
    expect(check(edited("pay_supplier", (row) => (row.input = json))).report).toMatch(/admits fields it does not name/);
  });

  it("takes a refund's optional positive integer amount_minor", () => {
    expect(defineAlone(refundContribution())).not.toThrow();
  });
});

describe("refunds are reversal (CAP-34e)", () => {
  it("refuses an in that names no refund capability as its reversal", () => {
    expect(defineAlone(collectContribution({ reversal: { none: true, reason: "never refunded" } }))).toThrow(/names its refund capability as reversal/);
    const registry = registryOf([
      collectContribution({ reversal: { capability: "pay_supplier" } }),
      paySupplier(),
    ]);
    expect(() => registry.assertReferencesResolve()).toThrow(/collect_contribution\.reversal names "pay_supplier", which is no refund money capability/);
    const verdict = check(edited("collect_contribution", (row) => (row.reversal = { capability: "pay_supplier" })));
    expect(verdict.report).toMatch(/names no refund money capability as its reversal/);
    expect(verdict.findings.map((f) => f.rules)).toEqual([["CAP-34e"]]);
  });

  it("refuses an out without reversal { none: true, reason }", () => {
    expect(defineAlone(paySupplier({ reversal: { capability: "refund_contribution" } }))).toThrow(/reversal: \{ none: true, reason \}/);
    const verdict = check(edited("pay_supplier", (row) => (row.reversal = { capability: "refund_contribution" })));
    expect(verdict.report).toMatch(/no reversal: \{ none: true, reason \}/);
  });
});

describe("payees and deliveries are a person's (SEC-34)", () => {
  it("refuses a payee write a cloud agent reaches, at define() and in the snapshot", () => {
    expect(defineAlone(personWrite("record_supplier_payee", "funding.payee", { agent_reachable: undefined, surfaces: undefined } as unknown as Partial<Capability>))).toThrow(
      /writing <domain>\.payee records is a person's: it declares agent_reachable: false \(SEC-34\)/,
    );
    const verdict = check(edited("record_supplier_payee", (row) => delete row.agent_reachable));
    expect(verdict.findings.map((f) => f.subject)).toEqual(["record_supplier_payee"]);
    expect(verdict.report).toMatch(/writes a payee, and a cloud agent can reach it/);
  });

  it("refuses a delivery write a cloud agent reaches: the record a payout's amount is read from", () => {
    const verdict = check(edited("record_purchase_delivery", (row) => delete row.agent_reachable));
    expect(verdict.findings.map((f) => [f.subject, f.rules])).toEqual([["record_purchase_delivery", ["SEC-34"]]]);
    expect(verdict.report).toMatch(/writes funding\.purchase_delivery, the record a payout's amount is read from/);
  });

  it("reads what a write touches as define() and the registry do: a payee's or a delivery's is refused, any other's is not", () => {
    const touching = (type: string) => (row: Row) => {
      row.name = "book_shipment";
      row.resource_type = "funding.shipment";
      row.touches = [type];
      delete row.agent_reachable;
    };
    const verdictOf = (type: string) => check(edited("record_purchase_delivery", touching(type)));
    expect(verdictOf("funding.purchase_delivery").findings.map((f) => [f.subject, f.rules])).toEqual([["book_shipment", ["SEC-34"]]]);
    expect(verdictOf("funding.purchase_delivery").report).toMatch(/book_shipment writes funding\.purchase_delivery, the record a payout's amount is read from/);
    expect(verdictOf("funding.payee").report).toMatch(/book_shipment writes a payee, and a cloud agent can reach it/);
    expect(verdictOf("funding.pallet").findings).toEqual([]);
  });

  it("reads a removal as define() and the registry do: a payee's is refused, a delivery's is not", () => {
    const removal = { side_effects: ["destructive"], reversal: { none: true, reason: "an erasure" }, concurrency: { none: true, reason: "an erasure takes the last version" }, agent_reachable: undefined, surfaces: undefined } as unknown as Partial<Capability>;
    expect(defineAlone(personWrite("remove_supplier_payee", "funding.payee", removal))).toThrow(/declares agent_reachable: false \(SEC-34\)/);
    const registry = registryOf([...soundCaps(), personWrite("remove_purchase_delivery", "funding.purchase_delivery", removal)]);
    expect(() => registry.assertReferencesResolve()).not.toThrow();
    const removed = (name: string) => (row: Row) => {
      row.side_effects = ["destructive"];
      delete row.agent_reachable;
      row.name = name;
    };
    const payeeRemoval = check(edited("record_supplier_payee", removed("remove_supplier_payee")));
    expect(payeeRemoval.findings.map((f) => [f.subject, f.rules])).toEqual([["remove_supplier_payee", ["SEC-34"]]]);
    expect(payeeRemoval.report).toMatch(/removes a payee, and a cloud agent can reach it/);
    expect(check(edited("record_purchase_delivery", removed("remove_purchase_delivery"))).findings).toEqual([]);
  });
});
