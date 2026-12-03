/**
 * Money capability descriptors for the money tests (`CAP-34`, `SEC-34`): a
 * collection with its refund, a payout, and the person's payee and delivery
 * writes. Handlers are the test's to supply.
 */
import { z } from "zod";
import type { Capability, MandatePolicy, MoneyDirection, MoneyMovementDeclaration } from "../src/index.js";

export const MONEY_ID = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

export const CONFIRMATION = { confirmer_role: "funding.finance_officer", four_eyes: false, on_confirm: "settle_money_act" } as const;

/** A policy inside its bounds that books `direction`. */
export function moneyPolicy(direction: MoneyDirection, amount_minor = 1_000): MandatePolicy {
  return {
    bounds: { type: "object", properties: { per_act_minor: { type: "integer" } } },
    evaluate: () => ({ within: true, reserve: { amounts: [], count: 1, exposure_micro: 0, money: { direction, currency: "GBP", amount_minor } } }),
    compare: () => "equal",
  };
}

const PURCHASE = {
  resource_type: "funding.purchase_request",
  id_path: "purchase_request_id",
  amount_path: "match_minor",
  currency_path: "currency",
  counterparty_path: "payer_contact_id",
} as const;

export const COLLECT: MoneyMovementDeclaration = { direction: "in", rail: "card_link", payable: PURCHASE };
export const REFUND: MoneyMovementDeclaration = { direction: "refund", rail: "card_link", payable: PURCHASE };
export const PAYOUT: MoneyMovementDeclaration = {
  direction: "out",
  rail: "bank",
  payable: { resource_type: "funding.purchase_delivery", id_path: "delivery_id", amount_path: "payable_minor", currency_path: "currency", counterparty_path: "payee_id" },
};

const OUTPUT = z.object({ operation_id: z.string() });

function money(movement: MoneyMovementDeclaration, name: string, input: z.ZodType, overrides: Partial<Capability>): Capability<z.ZodType, z.ZodType> {
  return {
    name,
    title: name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
    summary: `The ${movement.direction} money movement on one payable record.`,
    required_scope: "funding:money.move",
    side_effects: ["write", "external"],
    audit_action: `funding.${name}`,
    data_class: "internal",
    resource_type: movement.payable.resource_type as `${string}.${string}`,
    resource_id_path: movement.payable.id_path,
    idempotency: "key",
    concurrency: { expected_version: "expected_version" },
    confirmation: CONFIRMATION,
    mandate_policy: moneyPolicy(movement.direction),
    money_movement: movement,
    failure_states: [],
    input,
    output: OUTPUT,
    handler: async (_input: unknown, ctx) => ({ operation_id: ctx.money_operation_id ?? "" }),
    ...overrides,
  } as Capability<z.ZodType, z.ZodType>;
}

export function collectContribution(overrides: Partial<Capability> = {}): Capability<z.ZodType, z.ZodType> {
  return money(COLLECT, "collect_contribution", z.strictObject({ purchase_request_id: MONEY_ID, expected_version: z.number().int() }), {
    reversal: { capability: "refund_contribution" },
    ...overrides,
  });
}

export function refundContribution(overrides: Partial<Capability> = {}): Capability<z.ZodType, z.ZodType> {
  return money(
    REFUND,
    "refund_contribution",
    z.strictObject({ purchase_request_id: MONEY_ID, expected_version: z.number().int(), amount_minor: z.number().int().positive().optional() }),
    { reversal: { none: true, reason: "a refund is final at the vendor" }, ...overrides },
  );
}

export function paySupplier(overrides: Partial<Capability> = {}): Capability<z.ZodType, z.ZodType> {
  return money(PAYOUT, "pay_supplier", z.strictObject({ delivery_id: MONEY_ID, expected_version: z.number().int() }), {
    reversal: { none: true, reason: "a payout is final" },
    ...overrides,
  });
}

/** A person's write on `resource_type`: never an agent's. */
export function personWrite(name: string, resource_type: `${string}.${string}`, overrides: Partial<Capability> = {}): Capability<z.ZodType, z.ZodType> {
  return {
    name,
    title: name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
    summary: `Records one ${resource_type}.`,
    required_scope: "funding:money.record",
    side_effects: ["write"],
    audit_action: `funding.${name}`,
    data_class: "internal",
    resource_type,
    agent_reachable: false,
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: `/v1/${name.replace(/_/g, "-")}`, success: 201 },
    failure_states: [],
    input: z.strictObject({ label: z.string().min(1).max(80) }),
    output: OUTPUT,
    handler: async () => ({ operation_id: "" }),
    ...overrides,
  } as Capability<z.ZodType, z.ZodType>;
}
