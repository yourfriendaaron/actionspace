// SECURITY: the funding app's money capabilities and the one place its payment effects reach the payment port, `contracts/security.md` "Security-sensitive paths".
/**
 * The `funding` app's money (journey J8, `CAP-34`, `SEC-34`): a requester's
 * match contribution collected by payment link, a supplier paid once the
 * grant manager records the purchase's delivery, and a contribution
 * refunded, each through the payment port under the business operation id
 * keyed on its payable record (`CAP-31a`).
 *
 * - People record what money is read from: `record_supplier_payee` (the
 *   finance officer's payee, `SEC-34`) and `record_purchase_delivery` (the
 *   grant manager's delivery and its `payable_minor`). No cloud agent
 *   reaches either (`agent_reachable: false`).
 * - `collect_match_contribution` (`in`, `card_link`), `pay_supplier` (`out`,
 *   `bank`) and `refund_match_contribution` (`refund`, `card_link`) take ids
 *   and `expected_version` only, and a refund an optional smaller
 *   `amount_minor` (`CAP-34a`). Each handler reads its amount, currency and
 *   counterparty from the payable record under the version the caller read,
 *   and stages its payment effect after the record's money row, so the money
 *   tables' one-per-record guarantees hold it to one move (`CAP-34b`).
 * - On request, or mandated outside its entry's bounds, an agent's money act
 *   is staged for the finance officer it acts for (`SEC-21f`, `CAP-30c`),
 *   once per operation id: a second staging with another payload is `409`
 *   while the first is open (`SEC-21e`). The kernel delivers the officer's
 *   decision to the capability's own `settle_*` under `funding:settle`
 *   (`SEC-30d`), which records it. A payment effect leaves only from a
 *   `money_movement` capability (`CAP-34`), so the confirmed act runs when
 *   the agent asks for it again: the same operation, with the payload the
 *   officer confirmed, finds its confirmation and moves the money once.
 * - Each mandate entry bounds money per currency with a per-act and a
 *   cumulative cap (`CAP-34c`); the policy holds the per-act cap on the
 *   amount alone, and the ledger the cumulative one on amount plus fee.
 */
import { z } from "zod";
import {
  Conflict,
  DomainError,
  Forbidden,
  Indeterminate,
  InvalidInput,
  KERNEL_INBOX_PROVIDER,
  NotFound,
  PAYMENT_PROVIDER_NAME,
  SpendCapReached,
  canonicalize,
  collectionOccurrence,
  isPaymentRail,
  moneyOperationId,
  moneyOutcomeWatchOf,
  payeeDetailsHash,
  recordRefOf,
  secondsToSpendWindowReset,
  sha256Hex,
} from "@yourfriendaaron/capability";
import type {
  BoundsComparison,
  CoveredEntry,
  DomainHandles,
  EffectResult,
  ExternalEffect,
  InboxItemPost,
  InvocationContext,
  MandateEvaluation,
  MandatePolicy,
  MoneyMovementDeclaration,
  MoneyStore,
  PayableRef,
  PayeeRecord,
  PaymentRecord,
  PaymentProvider,
  PaymentResult,
  ReconcileAnswer,
  Registry,
  UnitHandle,
} from "@yourfriendaaron/capability";
import { FUNDING_NAMES as N, qualified } from "./names.js";
import type { DeliveryChange, DeliveryRow, FundingGrantRow, FundingGrantStore, MoneyActRow, PurchaseRequestRow } from "./store.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A money capability's id field: a bounded string with a pattern (`CAP-34a`). */
const MONEY_ID = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const VERSION = z.number().int().min(1);

/** How long a staged money act waits for the finance officer before it lapses. */
export const MONEY_ACT_DAYS = 7;
/** How long a payment link stays open for its payer. */
export const PAYMENT_LINK_DAYS = 3;

/** The domain the money tables live in. */
export const FUNDING_MONEY_DOMAIN = "funding";

// --- The payable records (`CAP-34`) ------------------------------------------

const PURCHASE: MoneyMovementDeclaration["payable"] = {
  resource_type: N.resource_purchase_request,
  id_path: "purchase_request_id",
  amount_path: "match_minor",
  currency_path: "currency",
  counterparty_path: "requester_sub",
};

export const FUNDING_MONEY_MOVEMENTS = {
  collect: { direction: "in", rail: "card_link", payable: PURCHASE },
  payout: {
    direction: "out",
    rail: "bank",
    payable: { resource_type: N.resource_purchase_delivery, id_path: "delivery_id", amount_path: "payable_minor", currency_path: "currency", counterparty_path: "payee_id" },
  },
  refund: { direction: "refund", rail: "card_link", payable: PURCHASE },
} as const satisfies Record<string, MoneyMovementDeclaration>;

// --- Bounds (`IDN-15`, `CAP-34c`) --------------------------------------------

/** One currency's caps: a per-act and a cumulative amount, and on a counted bound a per-act and a cumulative count. */
function currencyCaps(counted: boolean): Record<string, unknown> {
  const fields = counted ? ["per_act_minor", "cumulative_minor", "per_act_count", "cumulative_count"] : ["per_act_minor", "cumulative_minor"];
  return {
    type: "object",
    // One object per field: a schema is hashed over its RFC 8785 bytes, which refuse a repeated reference.
    properties: Object.fromEntries(fields.map((field) => [field, { type: "integer", minimum: 1 }])),
    required: fields,
    additionalProperties: false,
  };
}

/** Bounds keyed by ISO 4217 currency; a currency the bounds do not name is outside them. */
function moneyBounds(counted: boolean): Record<string, unknown> {
  return { type: "object", minProperties: 1, additionalProperties: currencyCaps(counted) };
}

/** A read reserves nothing; its entry's bounds are empty. */
const READ_BOUNDS = { type: "object", properties: {}, additionalProperties: false } as const;

/** `read_purchase_request` under a mandate (`CAP-31`): the payer reads a request and its delivery before it acts. */
export const READ_POLICY: MandatePolicy<{ purchase_request_id: string }> = {
  bounds: READ_BOUNDS,
  evaluate: () => ({ within: true, reserve: { amounts: [], count: 0, exposure_micro: 0 } }),
  compare: () => "equal",
};

/** The bounds schema of each capability a mandate over the app's money may cover, registered with the definition (`IDN-15`). */
export const FUNDING_MONEY_BOUNDS: Readonly<Record<string, Record<string, unknown>>> = {
  [qualified(N.read_purchase_request)]: { ...READ_BOUNDS, properties: {} },
  [qualified(N.collect_match_contribution)]: moneyBounds(true),
  [qualified(N.pay_supplier)]: moneyBounds(false),
  [qualified(N.refund_match_contribution)]: moneyBounds(false),
};

/** One currency's caps as an entry's bounds hold them, or `undefined` when the currency is unbounded. */
export interface CurrencyCaps {
  readonly per_act_minor: number;
  readonly cumulative_minor: number;
  readonly per_act_count?: number;
  readonly cumulative_count?: number;
}

function capsOf(bounds: Readonly<Record<string, unknown>>, currency: string): CurrencyCaps | undefined {
  const caps = bounds[currency];
  if (typeof caps !== "object" || caps === null) return undefined;
  const { per_act_minor, cumulative_minor } = caps as Record<string, unknown>;
  return typeof per_act_minor === "number" && typeof cumulative_minor === "number" ? (caps as CurrencyCaps) : undefined;
}

/** A smaller cap is narrower; a currency added, or any cap raised beside one lowered, is not. */
export function compareMoneyBounds(old: Readonly<Record<string, unknown>>, next: Readonly<Record<string, unknown>>): BoundsComparison {
  let narrower = false;
  let wider = false;
  for (const currency of new Set([...Object.keys(old), ...Object.keys(next)])) {
    const [a, b] = [old[currency], next[currency]];
    if (b === undefined) {
      narrower = true;
      continue;
    }
    if (a === undefined) {
      wider = true;
      continue;
    }
    if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return "incomparable";
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const [x, y] = [(a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]];
      if (typeof x !== "number" || typeof y !== "number") return "incomparable";
      if (y < x) narrower = true;
      if (y > x) wider = true;
    }
  }
  if (narrower && wider) return "incomparable";
  return wider ? "wider" : narrower ? "narrower" : "equal";
}

// --- What the app wires ------------------------------------------------------

export interface FundingMoneyDeps {
  readonly store: FundingGrantStore;
  /** The money tables (`MoneyStore`): the memory store here, runtime-pg's in production. */
  readonly money: MoneyStore;
  /** The adapter's declared fee ceilings: an `out` reserves its amount plus its rail's and currency's (`CAP-18c`). */
  readonly provider: Pick<PaymentProvider, "fee_ceilings">;
  readonly now: () => Date;
  readonly newId: (prefix: string) => string;
}

type Facts = Readonly<Record<string, string | number>>;

const moneyActView = z.strictObject({
  operation_id: z.string(),
  /** `staged` while the act waits for the finance officer; `sent` once its payment effect left, now or before; `failed` once its row ended failed. */
  status: z.enum(["staged", "confirmed", "refused", "lapsed", "sent", "failed"]),
  staged_act_id: z.string().optional(),
  amount_minor: z.number().int(),
  currency: z.string(),
});
type MoneyActView = z.infer<typeof moneyActView>;

const settledView = z.strictObject({ staged_act_id: z.string(), status: z.enum(["staged", "confirmed", "refused", "lapsed"]) });

/** A person's record written: its id and version. */
const recordView = z.strictObject({ id: z.string(), version: z.number().int() });

const money = (minor: number, currency: string) => `${(minor / 100).toFixed(2)} ${currency}`;

/** `CAP-34d`. A refund above the remainder: `422`. */
export class RefundExceedsRemainder extends DomainError {
  constructor() {
    super({ code: "funding.refund_exceeds_remainder", status: 422, detail: "The refund is above what the payment may still return." });
  }
}

/** `CAP-34d`. A disputed payment refuses every refund, and the task hands off: `409`. */
export class PaymentDisputed extends DomainError {
  constructor() {
    super({ code: "funding.payment_disputed", status: 409, detail: "The payment is disputed: no refund is made while it stands." });
  }
}

/** `CAP-34e`. A mitigation refund of a purchase that was delivered or whose supplier was paid: `409`, and the mitigation hands off. */
export class PurchaseDelivered extends Conflict {
  constructor() {
    super("purchase_delivered", "The purchase was delivered or its supplier paid: its contribution is not refunded at the mandate's end.");
    this.name = "PurchaseDelivered";
  }
}

/** The fee ceiling an `out` on `rail` in `currency` reserves; none declared is a payout the adapter cannot make. */
function feeCeilingOf(provider: FundingMoneyDeps["provider"], rail: "bank" | "card_link", currency: string) {
  const ceiling = provider.fee_ceilings.find((one) => one.rail === rail && one.currency === currency);
  return ceiling === undefined ? undefined : { fixed_minor: ceiling.fixed_minor, basis_points: ceiling.basis_points };
}

const outside = (reason: string): MandateEvaluation => ({ within: false, reason });

export interface FundingMoneyPolicies {
  readonly collect: MandatePolicy<{ purchase_request_id: string }>;
  readonly payout: MandatePolicy<{ delivery_id: string }>;
  readonly refund: MandatePolicy<{ purchase_request_id: string; amount_minor?: number | undefined }>;
}

/** What a staged collection's confirmer confirms: the purchase's facts from the app's records (`SEC-21a`). */
function collectFacts(request: PurchaseRequestRow, grant: FundingGrantRow, amount_minor: number): Facts {
  return { purchase_request_id: request.id, version: request.version, amount_minor, currency: grant.currency, payer_sub: request.requester_sub };
}

/** What a staged payout's confirmer confirms: the delivery's amount and its payee as recorded. */
function payoutFacts(delivery: DeliveryRow, payee: Pick<PayeeRecord, "payee_id" | "details_hash">): Facts {
  return {
    delivery_id: delivery.id,
    version: delivery.version,
    amount_minor: delivery.payable_minor,
    currency: delivery.currency,
    payee_id: payee.payee_id,
    payee_details_sha256: payee.details_hash,
  };
}

/** What a staged refund's confirmer confirms. */
function refundFacts(request: PurchaseRequestRow, payment: Pick<PaymentRecord, "payment_id" | "currency">, amount_minor: number): Facts {
  return { purchase_request_id: request.id, version: request.version, payment_id: payment.payment_id, amount_minor, currency: payment.currency };
}

/** The hash a staged money act carries: what its confirmer is shown is what the kernel binds the confirmation to. */
async function factsHash(capability: string, facts: Facts): Promise<string> {
  return sha256Hex(canonicalize({ capability, ...facts }));
}

/** The money capabilities' policies (`CAP-31`, `CAP-34c`), each reading the app's records as they stand (`CAP-22`). */
export function fundingMoneyPolicies(deps: FundingMoneyDeps): FundingMoneyPolicies {
  const { store } = deps;
  const schema = (capability: string) => FUNDING_MONEY_BOUNDS[qualified(capability)] as Record<string, unknown>;
  /**
   * `CAP-30c`, `CAP-34c`: the finance officer confirmed this very act, the
   * same operation with the same facts, above its per-act cap. It is booked
   * like any other, the per-act cap waived and every cumulative cap holding.
   */
  const confirmed = async (capability: string, operation_id: string, facts: Facts): Promise<boolean> => {
    const hash = await factsHash(capability, facts);
    return [...store.moneyActs.values()].some((act) => act.operation_id === operation_id && act.status === "confirmed" && act.payload_hash === hash);
  };
  const perAct = (entry: CoveredEntry, currency: string, amount_minor: number, waived: boolean): CurrencyCaps | MandateEvaluation => {
    const caps = capsOf(entry.bounds, currency);
    if (caps === undefined) return outside(`the mandate bounds no ${currency}`);
    if (!waived && amount_minor > caps.per_act_minor) return outside("the amount passes the entry's per_act_minor");
    return caps;
  };
  const collect: MandatePolicy<{ purchase_request_id: string }> = {
    bounds: schema(N.collect_match_contribution),
    evaluate: async (input, entry, read) => {
      const request = store.purchaseRequests.get(input.purchase_request_id);
      const grant = request === undefined ? undefined : store.grants.get(request.funding_grant_id);
      if (request?.match_minor === undefined || grant === undefined) return outside("the purchase request records no match contribution");
      // The collection's occurrence, as the pipeline keys it: one past the record's ended collections (`CAP-31a`).
      const payable = { type: N.resource_purchase_request, id: request.id };
      const operation_id =
        read.operation_id ?? moneyOperationId({ app: N.app, direction: "in", payable, occurrence: await collectionOccurrence(deps.money, { handle: read.db }, payable) });
      const waived = await confirmed(N.collect_match_contribution, operation_id, collectFacts(request, grant, request.match_minor));
      const caps = perAct(entry, grant.currency, request.match_minor, waived);
      if ("within" in caps) return caps;
      const money = { direction: "in" as const, currency: grant.currency, amount_minor: request.match_minor, ...(waived ? { confirmed: true as const } : {}) };
      return { within: true, reserve: { amounts: [], count: 1, exposure_micro: 0, money } };
    },
    compare: compareMoneyBounds,
  };
  const payout: MandatePolicy<{ delivery_id: string }> = {
    bounds: schema(N.pay_supplier),
    evaluate: async (input, entry, read) => {
      const delivery = store.deliveries.get(input.delivery_id);
      if (delivery === undefined) return outside("the delivery is not recorded");
      const payee = await deps.money.payee({ handle: read.db }, delivery.payee_id);
      if (payee === undefined) return outside("the delivery's payee is not recorded");
      const operation_id = read.operation_id ?? moneyOperationId({ app: N.app, direction: "out", payable: { type: N.resource_purchase_delivery, id: delivery.id } });
      const waived = await confirmed(N.pay_supplier, operation_id, payoutFacts(delivery, payee));
      const caps = perAct(entry, delivery.currency, delivery.payable_minor, waived);
      if ("within" in caps) return caps;
      const fee_ceiling = feeCeilingOf(deps.provider, "bank", delivery.currency);
      if (fee_ceiling === undefined) return outside(`the payment provider declares no bank fee ceiling for ${delivery.currency}`);
      const money = { direction: "out" as const, currency: delivery.currency, amount_minor: delivery.payable_minor, fee_ceiling, ...(waived ? { confirmed: true as const } : {}) };
      return { within: true, reserve: { amounts: [], count: 0, exposure_micro: 0, money } };
    },
    compare: compareMoneyBounds,
  };
  const refund: MandatePolicy<{ purchase_request_id: string; amount_minor?: number | undefined }> = {
    bounds: schema(N.refund_match_contribution),
    evaluate: async (input, entry, read) => {
      const tx: UnitHandle = { handle: read.db };
      const payment = await deps.money.paymentFor(tx, { type: N.resource_purchase_request, id: input.purchase_request_id });
      if (payment === undefined) return outside("nothing was collected for the purchase request");
      const refundable = await deps.money.refundable(tx, payment.payment_id);
      if (refundable === undefined || payment.state === "disputed" || payment.disputed_minor > 0) return outside("the payment is disputed");
      const amount_minor = input.amount_minor ?? refundable.remainder_minor;
      if (amount_minor < 1 || amount_minor > refundable.remainder_minor) return outside("the refund is above the payment's remainder");
      const request = store.purchaseRequests.get(input.purchase_request_id);
      // The operation the act runs under: a mitigation refund's `:refund:mitigation`, else one past the payment's capability refunds (`CAP-31a`).
      const made = (await deps.money.refundsFor(tx, payment.payment_id)).filter((one) => one.source === "capability").length;
      const operation_id =
        read.operation_id ??
        moneyOperationId({ app: N.app, direction: "refund", payable: { type: N.resource_purchase_request, id: input.purchase_request_id }, occurrence: made + 1 });
      const waived = request !== undefined && (await confirmed(N.refund_match_contribution, operation_id, refundFacts(request, payment, amount_minor)));
      const caps = perAct(entry, payment.currency, amount_minor, waived);
      if ("within" in caps) return caps;
      const money = { direction: "refund" as const, currency: payment.currency, amount_minor, refundable_minor: refundable.remainder_minor, ...(waived ? { confirmed: true as const } : {}) };
      return { within: true, reserve: { amounts: [], count: 0, exposure_micro: 0, money } };
    },
    compare: compareMoneyBounds,
  };
  return { collect, payout, refund };
}

/** The pipeline's ctx, as a money handler reads it. */
type MoneyCtx = Pick<InvocationContext, "principal" | "acting_for" | "db" | "dispatch" | "money_operation_id" | "mandate">;

/** `CONN-22`: a payment link stays open `PAYMENT_LINK_DAYS`, and never past the mandate it was opened under. */
function linkExpiry(ctx: Pick<MoneyCtx, "mandate">, now: Date): Date {
  const open = now.getTime() + PAYMENT_LINK_DAYS * DAY_MS;
  const end = ctx.mandate?.not_after?.getTime();
  return new Date(end === undefined ? open : Math.min(open, end));
}

/**
 * An agent's money act runs only inside its mandate's bounds; on request, or
 * outside them, it is staged for the person it acts for (`SEC-21f`).
 */
function stagesFor(ctx: MoneyCtx): boolean {
  return ctx.principal.type === "agent" && ctx.mandate?.within !== true;
}

/**
 * `CAP-34c`, `CAP-18c`: under a mandate, a confirmed act moves money only on
 * a ledger reservation. One its policy still answers outside, for a currency
 * the mandate bounds not or a rail with no fee ceiling, booked nothing: it is
 * refused as the ledger's refusal is, and the task hands off. On request
 * (no mandate) the officer's confirmation is the act's authority.
 */
function refuseUnbooked(ctx: MoneyCtx, now: Date): void {
  if (ctx.mandate !== undefined && ctx.mandate.within !== true) {
    throw new SpendCapReached("The confirmed act is outside what the mandate bounds, so no reservation holds it; nothing was sent.", secondsToSpendWindowReset(now));
  }
}

function operationOf(ctx: MoneyCtx): string {
  const id = ctx.money_operation_id;
  // The pipeline sets it on every money capability; without it there is no key to move money once under.
  if (id === undefined) throw new Error("a money capability runs with its business operation id (CAP-31a)");
  return id;
}

/** Defines the money capabilities, their on-confirms and the people's records on `registry`. */
export function defineFundingMoney(registry: Registry, deps: FundingMoneyDeps): void {
  const { store } = deps;
  const policies = fundingMoneyPolicies(deps);
  const onGrant = (relations: readonly string[]) => ({ resource: N.resource_funding_grant, relation: relations, id: "funding_grant_id" }) as const;
  // A purchase request and its delivery hold their grant's relations (`fundingRelations`).
  const onRequest = { resource: N.resource_purchase_request, relation: [N.relation_finance_officer], id: "purchase_request_id" } as const;
  const onDelivery = { resource: N.resource_purchase_delivery, relation: [N.relation_finance_officer], id: "delivery_id" } as const;
  const officer = [N.relation_finance_officer];
  const confirmation = (on_confirm: string) => ({ confirmer_role: N.role_finance_officer, four_eyes: false, on_confirm }) as const;

  const grantOf = (id: string): FundingGrantRow => {
    const grant = store.grants.get(id);
    if (grant === undefined) throw new NotFound(N.resource_funding_grant, id);
    return grant;
  };
  /** The record and the grant it is on; one answer whether either is missing (`AUTHZ-04`). */
  const requestOf = (id: string): { request: PurchaseRequestRow; grant: FundingGrantRow } => {
    const request = store.purchaseRequests.get(id);
    const grant = request === undefined ? undefined : store.grants.get(request.funding_grant_id);
    if (request === undefined || grant === undefined) throw new NotFound(N.resource_purchase_request, id);
    return { request, grant };
  };
  const deliveryOf = (id: string): DeliveryRow => {
    const delivery = store.deliveries.get(id);
    if (delivery === undefined || !store.grants.has(delivery.funding_grant_id)) throw new NotFound(N.resource_purchase_delivery, id);
    return delivery;
  };
  /** The payee a grant pays: one recorded on another grant answers as one that is not recorded (`AUTHZ-04`). */
  const payeeOn = async (ctx: MoneyCtx, id: string, fundingGrantId: string) => {
    const payee = await deps.money.payee(tx(ctx), id);
    if (payee === undefined || (store.payeeGrants.get(id) ?? fundingGrantId) !== fundingGrantId) throw new NotFound(N.resource_payee, id);
    return payee;
  };
  /** `CAP-22`: the payable record as the caller read it, or `409`. */
  const atVersion = (record: { version: number }, expected: number): void => {
    if (record.version !== expected) throw new Conflict("version_mismatch", "The record changed since it was read.");
  };
  const view = (operation_id: string, status: MoneyActView["status"], amount_minor: number, currency: string, staged?: MoneyActRow): MoneyActView => ({
    operation_id,
    status,
    amount_minor,
    currency,
    ...(staged === undefined ? {} : { staged_act_id: staged.id }),
  });

  /**
   * `SEC-21e`, `CAP-30c`. Stages the act for the finance officer it acts for,
   * or finds the act staged for this operation: open with the same payload,
   * it answers itself; confirmed with the same payload, the act runs.
   * `facts` are the record's, never the caller's words (`SEC-21a`).
   */
  const stage = async (capability: string, facts: Facts, rendered: string, ctx: MoneyCtx): Promise<{ act: MoneyActRow; inserted: boolean }> => {
    const at = deps.now();
    const id = deps.newId("mny");
    const row = store.stageMoneyAct({
      id,
      operation_id: operationOf(ctx),
      capability,
      payload_hash: await factsHash(capability, facts),
      rendered,
      recipient_sub: ctx.acting_for.sub,
      requester_sub: ctx.acting_for.sub,
      agent_sub: ctx.principal.sub,
      deadline: new Date(at.getTime() + MONEY_ACT_DAYS * DAY_MS),
      status: "staged",
      staged_at: at,
    });
    if (row === undefined) throw new Conflict("staged_act_open", "Another version of this act is staged and still open.");
    return { act: row, inserted: row.id === id };
  };
  /** A refused inbox dispatch rolls the invocation back: the staged act is not kept either. */
  const unstage =
    (act: MoneyActRow) =>
    (err: unknown): never => {
      store.moneyActs.delete(act.id);
      throw err;
    };
  const tx = (ctx: MoneyCtx): UnitHandle => ({ handle: ctx.db });
  const paymentEffect = (payable: PayableRef, ctx: MoneyCtx): ExternalEffect => ({
    provider: PAYMENT_PROVIDER_NAME,
    target: recordRefOf(payable),
    idempotency_key: operationOf(ctx),
  });
  const moneyFailures = [
    { code: "conflict", status: 409, when: "the payable record changed since it was read, or another version of the act is staged" },
    { code: "not_found", status: 404, when: "the record is not on the funding grant" },
  ] as const;
  const common = {
    side_effects: ["write", "external"],
    data_class: "internal",
    idempotency: "key",
    concurrency: { expected_version: "expected_version" },
  } as const;

  registry.define({
    ...common,
    name: N.collect_match_contribution,
    title: "Collect a match contribution",
    summary: "Opens a payment link for the requester's recorded match contribution on a purchase request; the link is single-use and expires.",
    required_scope: N.scope_money_move,
    audit_action: `${N.app}.${N.collect_match_contribution}`,
    resource_type: N.resource_purchase_request,
    resource_id_path: "purchase_request_id",
    visibility: onRequest,
    money_movement: FUNDING_MONEY_MOVEMENTS.collect,
    mandate_policy: policies.collect,
    confirmation: confirmation(N.settle_collect_match_contribution),
    reversal: { capability: N.refund_match_contribution },
    failure_states: [...moneyFailures],
    input: z.strictObject({ purchase_request_id: MONEY_ID, expected_version: VERSION }),
    output: moneyActView,
    handler: async (input, ctx) => {
      const { request, grant } = requestOf(input.purchase_request_id);
      atVersion(request, input.expected_version);
      const amount = request.match_minor;
      if (amount === undefined) throw new Conflict("no_contribution", "The purchase request records no match contribution.");
      const operation_id = operationOf(ctx);
      if (stagesFor(ctx)) {
        const facts = collectFacts(request, grant, amount);
        const { act, inserted } = await stage(N.collect_match_contribution, facts, `Collect ${request.reference}'s match contribution of ${money(amount, grant.currency)} by payment link.`, ctx);
        // After commit, through the dispatch check, to the kernel's inbox (`CAP-30c`).
        if (inserted) await ctx.dispatch({ provider: KERNEL_INBOX_PROVIDER, target: act.id, idempotency_key: `inbox:${act.id}` }).catch(unstage(act));
        if (act.status !== "confirmed") return view(operation_id, act.status, amount, grant.currency, act);
        refuseUnbooked(ctx, deps.now());
      }
      const payable = { type: N.resource_purchase_request, id: request.id };
      const live = (await deps.money.collectionsFor(tx(ctx), payable)).find((one) => one.state === "open" || one.state === "succeeded");
      // `CAP-34b`: one open or succeeded collection per purchase request; a repeat answers the first.
      if (live !== undefined) return view(live.operation_id, "sent", live.amount_minor, live.currency);
      const opened = await deps.money.openCollection(tx(ctx), {
        collection_id: deps.newId("col"),
        payable,
        operation_id,
        amount_minor: amount,
        currency: grant.currency,
        expires_at: linkExpiry(ctx, deps.now()),
      });
      if (opened === "duplicate") return view(operation_id, "sent", amount, grant.currency);
      // `CONN-22d`: its outcome is polled with the act's reservation until final.
      await deps.money.watchOutcome(tx(ctx), moneyOutcomeWatchOf(ctx, "collection", opened.collection_id, deps.now()));
      await ctx.dispatch(paymentEffect(payable, ctx));
      return view(operation_id, "sent", amount, grant.currency);
    },
  });

  registry.define({
    ...common,
    name: N.pay_supplier,
    title: "Pay a supplier",
    summary: "Pays a purchase's supplier the amount the grant manager recorded on its delivery, to the payee the delivery names; once per delivery.",
    required_scope: N.scope_money_move,
    audit_action: `${N.app}.${N.pay_supplier}`,
    resource_type: N.resource_purchase_delivery,
    resource_id_path: "delivery_id",
    visibility: onDelivery,
    money_movement: FUNDING_MONEY_MOVEMENTS.payout,
    mandate_policy: policies.payout,
    confirmation: confirmation(N.settle_pay_supplier),
    reversal: { none: true, reason: "a payout is final: the app never claws it back (CAP-34e)" },
    failure_states: [...moneyFailures],
    input: z.strictObject({ delivery_id: MONEY_ID, expected_version: VERSION }),
    output: moneyActView,
    handler: async (input, ctx) => {
      const delivery = deliveryOf(input.delivery_id);
      atVersion(delivery, input.expected_version);
      const payee = await payeeOn(ctx, delivery.payee_id, delivery.funding_grant_id);
      const operation_id = operationOf(ctx);
      const request = store.purchaseRequests.get(delivery.purchase_request_id);
      if (stagesFor(ctx)) {
        const facts = payoutFacts(delivery, payee);
        const rendered = `Pay ${payee.display_name} ${money(delivery.payable_minor, delivery.currency)} for ${request?.reference ?? delivery.purchase_request_id}.`;
        const { act, inserted } = await stage(N.pay_supplier, facts, rendered, ctx);
        // After commit, through the dispatch check, to the kernel's inbox (`CAP-30c`).
        if (inserted) await ctx.dispatch({ provider: KERNEL_INBOX_PROVIDER, target: act.id, idempotency_key: `inbox:${act.id}` }).catch(unstage(act));
        if (act.status !== "confirmed") return view(operation_id, act.status, delivery.payable_minor, delivery.currency, act);
        refuseUnbooked(ctx, deps.now());
      }
      const payable = { type: N.resource_purchase_delivery, id: delivery.id };
      // `CAP-34b`: one payout per delivery, whatever its state: a payout is final. A repeat answers the row's state.
      const paid = await deps.money.payoutFor(tx(ctx), payable);
      if (paid !== undefined) return view(paid.operation_id, paid.state === "failed" ? "failed" : "sent", paid.amount_minor, paid.currency);
      const recorded = await deps.money.recordPayout(tx(ctx), {
        payout_id: deps.newId("pyo"),
        payable,
        payee_id: payee.payee_id,
        operation_id,
        amount_minor: delivery.payable_minor,
        currency: delivery.currency,
      });
      if (recorded === "duplicate") return view(operation_id, "sent", delivery.payable_minor, delivery.currency);
      if (recorded === "payee_not_found") throw new NotFound(N.resource_payee, payee.payee_id);
      if (recorded === "currency_mismatch") throw new Conflict("payee_currency", "The delivery's currency is not its payee's.");
      await deps.money.watchOutcome(tx(ctx), moneyOutcomeWatchOf(ctx, "payout", recorded.payout_id, deps.now()));
      // `SEC-34a`: the payee check runs before this leaves (`preDispatch`).
      await ctx.dispatch(paymentEffect(payable, ctx));
      return view(operation_id, "sent", delivery.payable_minor, delivery.currency);
    },
  });

  registry.define({
    ...common,
    name: N.refund_match_contribution,
    title: "Refund a match contribution",
    summary: "Refunds a purchase request's collected match contribution: what the payment may still return, or a smaller amount within it.",
    required_scope: N.scope_money_move,
    audit_action: `${N.app}.${N.refund_match_contribution}`,
    resource_type: N.resource_purchase_request,
    resource_id_path: "purchase_request_id",
    visibility: onRequest,
    money_movement: FUNDING_MONEY_MOVEMENTS.refund,
    mandate_policy: policies.refund,
    confirmation: confirmation(N.settle_refund_match_contribution),
    reversal: { none: true, reason: "a refund is final at the vendor" },
    failure_states: [
      ...moneyFailures,
      { code: "funding.refund_exceeds_remainder", status: 422, when: "the amount is above what the payment may still return" },
      { code: "funding.payment_disputed", status: 409, when: "the payment is disputed" },
    ],
    input: z.strictObject({
      purchase_request_id: MONEY_ID,
      expected_version: VERSION,
      amount_minor: z.number().int().positive().max(2_000_000_000).optional(),
    }),
    output: moneyActView,
    handler: async (input, ctx) => {
      const { request } = requestOf(input.purchase_request_id);
      const operation_id = operationOf(ctx);
      // `CAP-34e`: the mitigation drain's refund at the mandate's end, its version the payment's.
      const mitigation = operation_id === moneyOperationId({ app: N.app, direction: "refund", payable: { type: N.resource_purchase_request, id: request.id }, occurrence: "mitigation" });
      if (!mitigation) atVersion(request, input.expected_version);
      const payable = { type: N.resource_purchase_request, id: request.id };
      const payment = await deps.money.paymentFor(tx(ctx), payable);
      if (payment === undefined) throw new Conflict("nothing_collected", "Nothing was collected for the purchase request.");
      // `CAP-34d`: the remainder under the payment's row lock, for the rest of this unit.
      const refundable = await deps.money.refundable(tx(ctx), payment.payment_id);
      if (refundable === undefined) throw new Conflict("nothing_collected", "Nothing was collected for the purchase request.");
      if (mitigation) {
        // Under the same lock: the payment as the drain's step read it, and a purchase with no delivery record and no payout row.
        atVersion(refundable.payment, input.expected_version);
        const delivery = store.deliveryFor(request.id);
        const paid = delivery === undefined ? undefined : await deps.money.payoutFor(tx(ctx), { type: N.resource_purchase_delivery, id: delivery.id });
        if (delivery !== undefined || paid !== undefined) throw new PurchaseDelivered();
      }
      if (refundable.payment.state === "disputed" || refundable.payment.disputed_minor > 0) throw new PaymentDisputed();
      // A mitigation refund returns the whole remainder.
      const amount = mitigation ? refundable.remainder_minor : (input.amount_minor ?? refundable.remainder_minor);
      if (amount < 1 || amount > refundable.remainder_minor) throw new RefundExceedsRemainder();
      if (stagesFor(ctx)) {
        const facts = refundFacts(request, payment, amount);
        const { act, inserted } = await stage(N.refund_match_contribution, facts, `Refund ${money(amount, payment.currency)} of ${request.reference}'s match contribution.`, ctx);
        // After commit, through the dispatch check, to the kernel's inbox (`CAP-30c`).
        if (inserted) await ctx.dispatch({ provider: KERNEL_INBOX_PROVIDER, target: act.id, idempotency_key: `inbox:${act.id}` }).catch(unstage(act));
        if (act.status !== "confirmed") return view(operation_id, act.status, amount, payment.currency, act);
        refuseUnbooked(ctx, deps.now());
      }
      const recorded = await deps.money.recordRefund(tx(ctx), {
        refund_id: deps.newId("rfd"),
        payment_id: payment.payment_id,
        operation_id,
        amount_minor: amount,
        source: mitigation ? "mitigation" : "capability",
      });
      if (recorded === "disputed") throw new PaymentDisputed();
      if (recorded === "exceeds_remainder") throw new RefundExceedsRemainder();
      if (recorded === "not_found") throw new Conflict("nothing_collected", "Nothing was collected for the purchase request.");
      if (recorded === "duplicate") {
        // A repeat under this operation answers the row it already recorded, its real state.
        const held = (await deps.money.refundsFor(tx(ctx), payment.payment_id)).find((one) => one.operation_id === operation_id);
        return view(operation_id, held?.state === "failed" ? "failed" : "sent", amount, payment.currency);
      }
      await deps.money.watchOutcome(tx(ctx), moneyOutcomeWatchOf(ctx, "refund", recorded.refund_id, deps.now()));
      await ctx.dispatch(paymentEffect(payable, ctx));
      return view(operation_id, "sent", amount, payment.currency);
    },
  });

  // --- Each money capability's own on-confirm (`SEC-30d`).
  for (const [settle, staging] of [
    [N.settle_collect_match_contribution, N.collect_match_contribution],
    [N.settle_pay_supplier, N.pay_supplier],
    [N.settle_refund_match_contribution, N.refund_match_contribution],
  ] as const) {
    registry.define({
      name: settle,
      title: `Settle a staged ${staging.replace(/_/g, " ")}`,
      summary: "Records the finance officer's decision on a staged money act, or its lapse, as the kernel delivers it; the agent's next ask runs a confirmed act once.",
      required_scope: N.scope_settle,
      audit_action: `${N.app}.${settle}`,
      side_effects: ["write"],
      data_class: "internal",
      resource_type: N.resource_money_act,
      resource_id: ({ output }) => output.staged_act_id,
      visibility: {
        none: true,
        reason: "the kernel's own service delivers the outcome of a money act this app staged; the act id and payload hash are checked against the app's record",
        reattest_by: "2027-11-04",
      },
      surfaces: ["rest"],
      rest: { method: "POST", path: `/v1/money-acts/${staging.replace(/_/g, "-")}/settle` },
      concurrency: { none: true, reason: "a staged act settles once; a repeat answers the first outcome" },
      reversal: { none: true, reason: "a confirmation or lapse is the confirmer's record, never undone by the app" },
      failure_states: [{ code: "conflict", status: 409, when: "the outcome names another payload than the act staged" }],
      input: z.strictObject({
        staged_act_id: MONEY_ID,
        outcome: z.enum(["confirmed", "refused", "lapsed"]),
        confirmer_sub: z.string().max(64).optional(),
        payload_hash: z.string().max(64).regex(/^[0-9a-f]{64}$/),
      }),
      output: settledView,
      handler: async (input) => {
        const act = store.moneyActs.get(input.staged_act_id);
        if (act === undefined || act.capability !== staging) throw new NotFound(N.resource_money_act, input.staged_act_id);
        if (act.payload_hash !== input.payload_hash) throw new Conflict("staged_act_payload_changed", "The outcome names another payload than the act staged.");
        const at = deps.now();
        // A confirmation after the deadline is a lapse: the act the confirmer saw is no longer open.
        const outcome = input.outcome === "confirmed" && act.deadline.getTime() <= at.getTime() ? "lapsed" : input.outcome;
        const settled = store.settleMoneyAct(act.id, { status: outcome, at, ...(input.confirmer_sub === undefined ? {} : { by: input.confirmer_sub }) })!;
        return { staged_act_id: settled.id, status: settled.status };
      },
    });
  }

  // --- The people's records: what every amount and destination is read from (`SEC-34`, `CAP-34a`).
  registry.define({
    name: N.record_supplier_payee,
    title: "Record a supplier payee",
    summary: "Records a supplier the app may pay, with its rail, currency and the vendor's instrument reference, or changes one at the version read.",
    required_scope: N.scope_money_record,
    audit_action: `${N.app}.${N.record_supplier_payee}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: N.resource_payee,
    resource_id: ({ output }) => output.id,
    visibility: onGrant(officer),
    agent_reachable: false,
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/supplier-payees" },
    concurrency: { expected_version: "expected_version" },
    reversal: { none: true, reason: "a payee is changed by recording it again; a mandate that named it keeps its snapshot" },
    failure_states: [
      { code: "conflict", status: 409, when: "the payee changed since it was read" },
      { code: "not_found", status: 404, when: "the payee is not recorded, no grant funds it, or a grant the caller is no officer of funds it: the one it was created on, or a delivery's it is paid for" },
    ],
    input: z.strictObject({
      funding_grant_id: MONEY_ID,
      payee_id: MONEY_ID.optional(),
      expected_version: VERSION.optional(),
      display_name: z.string().min(1).max(80),
      rail: z.enum(["bank", "card_link"]),
      currency: z.string().length(3).regex(/^[A-Z]{3}$/),
      instrument_ref: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
    }),
    output: recordView,
    handler: async (input, ctx) => {
      const grant = grantOf(input.funding_grant_id);
      if (!isPaymentRail(input.rail)) throw new Conflict("rail", "Not a payment rail.");
      const details = { display_name: input.display_name, rail: input.rail, currency: input.currency, instrument_ref: input.instrument_ref };
      const write = { ...details, details_hash: await payeeDetailsHash(details) };
      if (input.payee_id === undefined) {
        const recorded = await deps.money.recordPayee(tx(ctx), { payee_id: deps.newId("pye"), write });
        if (recorded === "duplicate") throw new Conflict("payee_exists", "A payee with that id exists.");
        store.payeeGrants.set(recorded.payee_id, grant.id);
        return { id: recorded.payee_id, version: recorded.version };
      }
      // The grant the payee was created on and those whose deliveries it is paid for govern it, never the one the caller names.
      const created = store.payeeGrants.get(input.payee_id);
      const paid = [...store.deliveries.values()].filter((delivery) => delivery.payee_id === input.payee_id).map((delivery) => delivery.funding_grant_id);
      const governing = [...(created === undefined ? [] : [created]), ...paid];
      const outside = governing.some((id) => !officer.some((relation) => store.related(id, relation).includes(ctx.acting_for.sub)));
      if (governing.length === 0 || outside) throw new NotFound(N.resource_payee, input.payee_id);
      const changed = await deps.money.updatePayee(tx(ctx), { payee_id: input.payee_id, expected_version: input.expected_version ?? 0, write });
      if (changed === "not_found") throw new NotFound(N.resource_payee, input.payee_id);
      if (changed === "stale") throw new Conflict("version_mismatch", "The payee changed since it was read.");
      return { id: changed.payee_id, version: changed.version };
    },
  });

  registry.define({
    name: N.record_purchase_delivery,
    title: "Record a purchase's delivery",
    summary: "Records that a purchase request was delivered, the supplier payee it is paid to and the amount payable; once per purchase request.",
    required_scope: N.scope_money_record,
    audit_action: `${N.app}.${N.record_purchase_delivery}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: N.resource_purchase_delivery,
    resource_id: ({ output }) => output.id,
    visibility: onGrant([N.relation_grant_manager]),
    agent_reachable: false,
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/purchase-deliveries" },
    concurrency: { none: true, reason: "a create: a purchase request carries one delivery" },
    reversal: { none: true, reason: "a recorded delivery is corrected by a person outside this fixture" },
    failure_states: [
      { code: "conflict", status: 409, when: "the purchase request has a delivery" },
      { code: "not_found", status: 404, when: "the purchase request or the payee is not recorded, or another grant funds the payee" },
    ],
    input: z.strictObject({
      funding_grant_id: MONEY_ID,
      purchase_request_id: MONEY_ID,
      payee_id: MONEY_ID,
      payable_minor: z.number().int().min(1).max(2_000_000_000),
      supplier_note: z.string().min(1).max(500).optional(),
    }),
    output: recordView,
    handler: async (input, ctx) => {
      const grant = grantOf(input.funding_grant_id);
      const { request } = requestOf(input.purchase_request_id);
      if (request.funding_grant_id !== grant.id) throw new NotFound(N.resource_purchase_request, input.purchase_request_id);
      const payee = await payeeOn(ctx, input.payee_id, grant.id);
      // A payout leaves on the bank rail alone: the payment port's `pay` takes no other (`CONN-22c`).
      if (payee.rail !== "bank") {
        throw new InvalidInput([{ path: "payee_id", code: "payee_rail", message: "A purchase's supplier is paid by bank transfer; this payee is on another rail." }]);
      }
      if (payee.currency !== grant.currency) throw new Forbidden("business_rule", "The payee is paid in another currency than the grant's.");
      const delivery = store.insertDelivery({
        id: deps.newId("dlv"),
        purchase_request_id: request.id,
        funding_grant_id: grant.id,
        payee_id: payee.payee_id,
        payable_minor: input.payable_minor,
        currency: grant.currency,
        ...(input.supplier_note === undefined ? {} : { supplier_note: input.supplier_note }),
        recorded_by: ctx.acting_for.sub,
        recorded_at: deps.now(),
      });
      if (delivery === undefined) throw new Conflict("delivery_recorded", "The purchase request has a delivery.");
      return { id: delivery.id, version: delivery.version };
    },
  });
}

/** The inbox post for a staged money act, read from the app's record (`withInboxEffects`'s `load`). */
export function moneyActInboxPost(store: FundingGrantStore, id: string, correlationId: string): InboxItemPost | undefined {
  const act = store.moneyActs.get(id);
  if (act === undefined) return undefined;
  return {
    kind: "staged_act",
    app: N.app,
    ref_id: act.id,
    payload_hash: act.payload_hash,
    rendered: act.rendered,
    recipient_sub: act.recipient_sub,
    deadline: act.deadline,
    handoff: {
      ask: act.rendered,
      collected: "The agent staged this money act for you to confirm.",
      found: "Nothing moved: the act waits for your confirmation.",
      why_stopped: "The act was not confirmed before it lapsed.",
      recommended_step: "Decide the payment yourself.",
    },
    agent_sub: act.agent_sub,
    requester_sub: act.requester_sub,
    capability: act.capability,
    correlation_id: correlationId,
  };
}

/** The deliveries written after `afterSeq`, oldest first: the record-change read a trigger source takes (`DATA-14`). */
export function deliveryChanges(store: FundingGrantStore, afterSeq: number): readonly DeliveryChange[] {
  return store.deliveryChanges.filter((change) => change.seq > afterSeq);
}

/**
 * The app's payment effects (`CONN-22`): what a staged `payments` effect asks
 * of the port, read from the money row its operation id names. The effect's
 * target is the payable record (`record_ref`) and its key the business
 * operation id, the vendor idempotency key on every retry. A vendor refusal
 * fails the effect; a `retryable` answer is an outcome not observed
 * (`Indeterminate`), so the money row's watch is marked for the money
 * outcome drain's `reconcile`, its reservation held (`CONN-19`, `CONN-22d`).
 * Description and remittance are typed slots only (`SEC-34b`).
 */
export interface FundingPaymentEffects {
  send(effect: ExternalEffect): Promise<EffectResult>;
  reconcile(idempotency_key: string): Promise<ReconcileAnswer>;
  /** A payment effect that ended `failed`, refused by the vendor or at the payee check: nothing moved, so its money row ends failed. */
  failed(effect: ExternalEffect): Promise<void>;
  /**
   * `CONN-22d`. A payment effect that was sent: its money row learns the
   * vendor's id, so the outcome drain polls its status; one whose answer was
   * lost (`indeterminate`, no id) is marked for the drain's `reconcile`.
   */
  sent(effect: ExternalEffect, vendor_ref?: string): Promise<void>;
}

/** A collection's key: `...:in` for a record's first, `...:in:<n>` for a later one (`CAP-31a`). */
const isCollectionKey = (key: string): boolean => /:in(:[1-9][0-9]*)?$/.test(key);

export function fundingPaymentEffects(args: { provider: PaymentProvider; money: MoneyStore; handles: DomainHandles }): FundingPaymentEffects {
  const { provider, money } = args;
  const read = async <T>(work: (tx: UnitHandle) => Promise<T>): Promise<T> => {
    const unit = await args.handles.begin({ domain: FUNDING_MONEY_DOMAIN, read_only: true });
    try {
      const result = await work(unit);
      await unit.commit();
      return result;
    } catch (err) {
      await unit.rollback().catch(() => undefined);
      throw err;
    }
  };
  const answered = (effect: ExternalEffect, result: PaymentResult<object>, vendor_ref: (accepted: Record<string, unknown>) => unknown): EffectResult => {
    if (result.outcome === "retryable") throw new Indeterminate({ provider: effect.provider, idempotency_key: effect.idempotency_key });
    // A refusal is final: the act is refused, never retried, and the effect is recorded failed.
    if (result.outcome === "refused") throw new Conflict("payment_refused", `The payment provider refused the movement: ${result.reason}.`);
    return { vendor_ref: String(vendor_ref(result as unknown as Record<string, unknown>)) };
  };
  return {
    async send(effect: ExternalEffect): Promise<EffectResult> {
      const at = effect.target.lastIndexOf(":");
      const payable: PayableRef = { type: effect.target.slice(0, at), id: effect.target.slice(at + 1) };
      const key = effect.idempotency_key;
      const description = { business_short_name: N.business_short_name, record_id: payable.id };
      if (isCollectionKey(key)) {
        const collection = await read(async (tx) => (await money.collectionsFor(tx, payable)).filter((one) => one.operation_id === key).at(-1));
        if (collection === undefined) throw new Error("no collection is recorded for the payment effect");
        const result = await provider.createPaymentLink({
          idempotency_key: key,
          record_ref: effect.target,
          amount_minor: collection.amount_minor,
          currency: collection.currency,
          description,
          expires_at: collection.expires_at,
        });
        return answered(effect, result, (accepted) => accepted["payment_id"]);
      }
      if (key.endsWith(":out")) {
        const found = await read(async (tx) => {
          const payout = await money.payoutFor(tx, payable);
          return payout === undefined ? undefined : { payout, payee: await money.payee(tx, payout.payee_id) };
        });
        if (found?.payee === undefined) throw new Error("no payout to a recorded payee is recorded for the payment effect");
        const result = await provider.pay({
          idempotency_key: key,
          record_ref: effect.target,
          amount_minor: found.payout.amount_minor,
          currency: found.payout.currency,
          rail: found.payee.rail,
          instrument_ref: found.payee.instrument_ref,
          remittance: description,
        });
        return answered(effect, result, (accepted) => accepted["payment_id"]);
      }
      const found = await read(async (tx) => {
        const payment = await money.paymentFor(tx, payable);
        return payment === undefined ? undefined : { payment, refund: (await money.refundsFor(tx, payment.payment_id)).find((one) => one.operation_id === key) };
      });
      if (found?.refund === undefined) throw new Error("no refund is recorded for the payment effect");
      const result = await provider.refund({
        idempotency_key: key,
        record_ref: effect.target,
        payment_id: found.payment.vendor_ref ?? found.payment.payment_id,
        amount_minor: found.refund.amount_minor,
        currency: found.payment.currency,
      });
      return answered(effect, result, (accepted) => accepted["refund_id"]);
    },
    async failed(effect) {
      if (effect.provider !== PAYMENT_PROVIDER_NAME) return;
      const at = effect.target.lastIndexOf(":");
      const payable: PayableRef = { type: effect.target.slice(0, at), id: effect.target.slice(at + 1) };
      const key = effect.idempotency_key;
      const unit = await args.handles.begin({ domain: FUNDING_MONEY_DOMAIN, read_only: false });
      try {
        if (key.endsWith(":out")) {
          const payout = await money.payoutFor(unit, payable);
          if (payout?.operation_id === key) await money.markPayout(unit, { payout_id: payout.payout_id, to: "failed" });
        } else if (isCollectionKey(key)) {
          const open = (await money.collectionsFor(unit, payable)).filter((one) => one.operation_id === key && one.state === "open");
          for (const one of open) await money.markCollection(unit, { collection_id: one.collection_id, to: "failed" });
        } else {
          const payment = await money.paymentFor(unit, payable);
          const refund = payment === undefined ? undefined : (await money.refundsFor(unit, payment.payment_id)).find((one) => one.operation_id === key);
          if (refund !== undefined) await money.markRefund(unit, { refund_id: refund.refund_id, to: "failed" });
        }
        await unit.commit();
      } catch (err) {
        await unit.rollback().catch(() => undefined);
        throw err;
      }
    },
    async sent(effect, vendor_ref) {
      if (effect.provider !== PAYMENT_PROVIDER_NAME) return;
      const at = effect.target.lastIndexOf(":");
      const payable: PayableRef = { type: effect.target.slice(0, at), id: effect.target.slice(at + 1) };
      const key = effect.idempotency_key;
      const unit = await args.handles.begin({ domain: FUNDING_MONEY_DOMAIN, read_only: false });
      try {
        const mark = (kind: "collection" | "payout" | "refund", row_id: string) => money.markSent(unit, { kind, row_id, ...(vendor_ref === undefined ? {} : { vendor_ref }) });
        if (isCollectionKey(key)) {
          const open = (await money.collectionsFor(unit, payable)).filter((one) => one.operation_id === key && one.state === "open").at(-1);
          if (open !== undefined) await mark("collection", open.collection_id);
        } else if (key.endsWith(":out")) {
          const payout = await money.payoutFor(unit, payable);
          if (payout?.operation_id === key) await mark("payout", payout.payout_id);
        } else {
          const payment = await money.paymentFor(unit, payable);
          const refund = payment === undefined ? undefined : (await money.refundsFor(unit, payment.payment_id)).find((one) => one.operation_id === key);
          if (refund !== undefined) await mark("refund", refund.refund_id);
        }
        await unit.commit();
      } catch (err) {
        await unit.rollback().catch(() => undefined);
        throw err;
      }
    },
    /** `CONN-19`: the port's answer for the effect a key names; unreachable reads as `unknown`. */
    async reconcile(idempotency_key: string): Promise<ReconcileAnswer> {
      const result = await provider.reconcile(idempotency_key);
      return result.outcome === "accepted" ? result.answer : "unknown";
    },
  };
}
