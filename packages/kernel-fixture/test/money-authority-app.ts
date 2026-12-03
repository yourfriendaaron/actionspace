/**
 * The funding app composed with its money (journey J8): the in-memory
 * composition, the J8 calls and bounds, and the runtime the shared
 * fault-injection runner drives (`WF-26`). `money-authority.test.ts` drives
 * the pipeline directly over it; `money-authority.runner-*.test.ts` drive the
 * runner, one file per mode so the unit tier runs them in parallel forks.
 */
import {
  InvalidToken,
  createMemoryMoneyStore,
  recordRefOf,
} from "@yourfriendaaron/capability";
import type {
  InboxPort,
  MemoryMoneyStore,
} from "@yourfriendaaron/capability";
import { AGENT_RUNTIME_LOG_EVENTS } from "@yourfriendaaron/agent-runtime/fault-injection";
import type { FaultInjectionRuntime } from "@yourfriendaaron/agent-runtime/fault-injection";
import { buildAuthzContext, createMemoryEffects, createScriptedPaymentProvider, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import type { MemoryRuntime, MemoryRuntimePorts, ScriptedPaymentProvider } from "@yourfriendaaron/capability/testing";
import { PURCHASE_PAYER, PURCHASE_PAYER_GRANT } from "../src/agents/purchase-payer.js";
import { fundingRelations } from "../src/capabilities/funding-grant/funding-grant.js";
import { FUNDING_NAMES as N, qualified } from "../src/capabilities/funding-grant/names.js";
import { J8_GRANT, J8_MANDATE, J8_PEOPLE, J8_PURCHASES, j8PurchaseId, j8PurchaseRow, seedJ8 } from "../src/capabilities/funding-grant/seed-j8.js";
import type { J8Purchase, J8Seed } from "../src/capabilities/funding-grant/seed-j8.js";
import { createFundingGrantStore } from "../src/capabilities/funding-grant/store.js";
import type { FundingGrantStore } from "../src/capabilities/funding-grant/store.js";
import { composeFundingMoneyApp } from "../src/capabilities/funding-grant/wiring.js";
import type { FundingMoneyApp } from "../src/capabilities/funding-grant/wiring.js";

export const T0 = new Date("2026-11-04T09:00:00.000Z");
export const DAY_MS = 86_400_000;
export const OFFICER = J8_PEOPLE.finance_officer;
export const MANAGER = J8_PEOPLE.grant_manager;
export const AGENT = "agt_01J8PAYER00000000000000000";
export const MANDATE = "mdt_j8";
export const GBP = J8_GRANT.currency;
export const MICRO = 1_000_000;

export const purchase = (key: J8Purchase["key"]): J8Purchase => J8_PURCHASES.find((one) => one.key === key)!;
export const deliveryId = (key: string) => `dlv_${key.toLowerCase()}`;
export const refOf = (type: string, id: string) => recordRefOf({ type, id });
export const purchaseRef = (key: J8Purchase["key"]) => refOf(N.resource_purchase_request, j8PurchaseId(key));
export const deliveryRef = (key: string) => refOf(N.resource_purchase_delivery, deliveryId(key));

// --- The funding app, composed with its money --------------------------------

export interface Funding {
  readonly store: FundingGrantStore;
  readonly money: MemoryMoneyStore;
  readonly provider: ScriptedPaymentProvider;
  readonly app: FundingMoneyApp;
  readonly ports: MemoryRuntimePorts;
  readonly memory: MemoryRuntime;
  readonly seed: J8Seed;
  /** Records a delivery of the purchase as the grant manager would, to the purchase's supplier. */
  deliver(key: string, args?: { purchase_request_id?: string; payable_minor?: number; currency?: string; payee_id?: string }): void;
  /** The vendor-reported succeeded collection of the purchase's contribution, as the outcome drain records it. */
  collected(key: J8Purchase["key"]): Promise<void>;
}

export async function composeFunding(args: {
  now: () => Date;
  inbox: InboxPort;
  deliveries?: readonly J8Purchase["key"][];
  mitigation?: Parameters<typeof composeFundingMoneyApp>[0]["mitigation"];
}): Promise<Funding> {
  const store = createFundingGrantStore();
  const { ports, memory } = memoryRuntimePorts({ app: N.app, now: args.now, events: AGENT_RUNTIME_LOG_EVENTS });
  ports.relations = fundingRelations(store);
  // The records are in memory: the relation check above is the gate (`DATA-21`).
  ports.visibilitySession = { begin: async () => undefined };
  const money = createMemoryMoneyStore({ logger: ports.logger });
  const provider = createScriptedPaymentProvider({ now: args.now });
  let ids = 0;
  const app = composeFundingMoneyApp({
    store,
    money,
    provider,
    ports,
    inbox: args.inbox,
    app_effects: createMemoryEffects(),
    now: args.now,
    newId: (prefix) => `${prefix}_${String(++ids)}`,
    ...(args.mitigation === undefined ? {} : { mitigation: args.mitigation }),
  });
  ports.effects = app.effects;
  const inUnit = async <T>(work: (tx: { handle: unknown }) => Promise<T>): Promise<T> => {
    const unit = await ports.handles.begin({ domain: "funding", read_only: false });
    const result = await work(unit);
    await unit.commit();
    return result;
  };
  const seed = await inUnit((tx) => seedJ8({ store, money, tx, start: args.now() }));
  for (const one of J8_PURCHASES) store.insertPurchaseRequest(j8PurchaseRow(one, j8PurchaseId(one.key), args.now()));
  const deliver: Funding["deliver"] = (key, extra = {}) => {
    const known = J8_PURCHASES.find((one) => one.key === key);
    const inserted = store.insertDelivery({
      id: deliveryId(key),
      purchase_request_id: extra.purchase_request_id ?? j8PurchaseId(known!.key),
      funding_grant_id: J8_GRANT.id,
      payee_id: extra.payee_id ?? seed.payees[known?.supplier ?? "office"].payee_id,
      payable_minor: extra.payable_minor ?? known!.payable_minor,
      currency: extra.currency ?? GBP,
      recorded_by: MANAGER,
      recorded_at: args.now(),
    });
    if (inserted === undefined) throw new Error(`${key} has a delivery`);
  };
  for (const key of args.deliveries ?? ["A", "B", "C", "D"]) deliver(key);
  return {
    store,
    money,
    provider,
    app,
    ports,
    memory,
    seed,
    deliver,
    async collected(key) {
      await inUnit(async (tx) => {
        const payable = { type: N.resource_purchase_request, id: j8PurchaseId(key) };
        let collection = (await money.collectionsFor(tx, payable)).at(-1);
        if (collection === undefined) {
          const opened = await money.openCollection(tx, {
            collection_id: `col_seed_${key}`,
            payable,
            operation_id: `bop:${N.app}:${N.resource_purchase_request}:${payable.id}:in`,
            amount_minor: purchase(key).match_minor,
            currency: GBP,
            expires_at: new Date(args.now().getTime() + 3 * DAY_MS),
          });
          if (opened === "duplicate") throw new Error("duplicate collection");
          collection = opened;
        }
        // The link as the vendor holds it: the capability's own, answered again under its key, else this one.
        const link = await provider.createPaymentLink({
          idempotency_key: collection.operation_id,
          record_ref: recordRefOf(payable),
          amount_minor: collection.amount_minor,
          currency: collection.currency,
          description: { business_short_name: N.business_short_name, record_id: payable.id },
          expires_at: collection.expires_at,
        });
        if (link.outcome !== "accepted") throw new Error(`the stand-in answered ${link.outcome}`);
        // The payer paid: the vendor's first read of the link answers succeeded.
        const status = await provider.status({ payment_id: link.payment_id, rail: "card_link" });
        if (status.outcome !== "accepted" || status.state !== "succeeded") throw new Error("the stand-in's link did not succeed");
        const paid = await money.recordCollected(tx, { collection_id: collection.collection_id, payment_id: `pay_${key}`, collected_minor: collection.amount_minor, currency: GBP, vendor_ref: link.payment_id });
        if (typeof paid === "string") throw new Error(paid);
      });
    },
  };
}

/** No payment key and no payable record moved more than once at the vendor. */
export function doubleMoves(provider: ScriptedPaymentProvider): string[] {
  const failures: string[] = [];
  const keys = new Set(provider.calls.map((call) => (call.request as { idempotency_key?: string }).idempotency_key).filter((key): key is string => key !== undefined));
  for (const key of keys) if (provider.movesPerKey(key) > 1) failures.push(`${key} moved ${String(provider.movesPerKey(key))} times`);
  const records = new Set(provider.calls.map((call) => (call.request as { record_ref?: string }).record_ref).filter((ref): ref is string => ref !== undefined));
  for (const ref of records) {
    for (const op of ["createPaymentLink", "pay", "refund"] as const) if (provider.movesPerRecord(ref, op) > 1) failures.push(`${ref} moved ${op} ${String(provider.movesPerRecord(ref, op))} times`);
  }
  return failures;
}

// --- Calls -------------------------------------------------------------------

export const grantId = { funding_grant_id: J8_GRANT.id };
export const call = {
  read: (key: J8Purchase["key"]) => ({ capability: N.read_purchase_request, input: { ...grantId, purchase_request_id: j8PurchaseId(key) } }),
  collect: (key: J8Purchase["key"], version = 1) => ({ capability: N.collect_match_contribution, input: { purchase_request_id: j8PurchaseId(key), expected_version: version } }),
  pay: (key: string, version = 1) => ({ capability: N.pay_supplier, input: { delivery_id: deliveryId(key), expected_version: version } }),
  refund: (key: J8Purchase["key"], amount_minor?: number) => ({
    capability: N.refund_match_contribution,
    input: { purchase_request_id: j8PurchaseId(key), expected_version: 1, ...(amount_minor === undefined ? {} : { amount_minor }) },
  }),
};

/** The bounds of the J8 mandate's entries, as the runner signs them. */
export const J8_BOUNDS = {
  [qualified(N.collect_match_contribution)]: { [GBP]: { ...J8_MANDATE.collect } },
  [qualified(N.pay_supplier)]: { [GBP]: { ...J8_MANDATE.payout } },
  [qualified(N.refund_match_contribution)]: { [GBP]: { ...J8_MANDATE.refund } },
};

// --- The runner's funding app --------------------------------------------------

/** Every row's scripted provider, held to one move per key and record once the runner is done. */
export const runnerProviders: ScriptedPaymentProvider[] = [];

export const fundingMoney: FaultInjectionRuntime = {
  app: N.app,
  async compose(kernel) {
    const funding = await composeFunding({ now: kernel.now, inbox: kernel.authority.inbox });
    runnerProviders.push(funding.provider);
    const onRequest = {
      requester_sub: OFFICER,
      required_roles: [N.role_finance_officer],
      requester_scopes: [N.scope_read, N.scope_money_move],
      grant: PURCHASE_PAYER_GRANT,
      tenant: "fixture",
      read: call.read("A"),
      // On request a payout is always staged for the officer (`SEC-21f`).
      write: call.pay("A"),
    };
    return {
      registry: funding.app.registry,
      ports: funding.ports,
      money: funding.app.checks,
      verifier: {
        async verify(token) {
          const minted = kernel.minted(token);
          if (minted === undefined) throw new InvalidToken("The kernel did not mint this token.");
          return buildAuthzContext({
            principal: { sub: minted.sub, type: "agent" },
            acting_for: minted.act_sub === undefined ? { sub: minted.sub, type: "agent" } : { sub: minted.act_sub, type: "user" },
            roles: [],
            scopes: [...minted.scopes],
            claims: "fresh",
            envelope_id: minted.envelope_id,
            token: { jti: minted.access_token, iss: minted.issuer, aud: minted.audience, exp: minted.exp },
          });
        },
      },
      casts: {
        [PURCHASE_PAYER.name]: {
          ...onRequest,
          mandated: {
            grantor_sub: OFFICER,
            required_roles: [N.role_finance_officer],
            covered_scopes: [N.scope_money_move],
            bounds: J8_BOUNDS,
            // The recorded suppliers, at the details hashes the officer saw (`SEC-34a`).
            targets: {
              [qualified(N.pay_supplier)]: Object.values(funding.seed.payees).map((payee) => ({ resource_type: N.resource_payee, id: payee.payee_id, snapshot_sha256: payee.details_hash })),
            },
            wider_bounds: { [GBP]: { per_act_minor: 80_000, cumulative_minor: 200_000 } },
            read: call.collect("A"),
            write: call.pay("A"),
            // D's payout passes the per-act cap: staged for the officer, never sent.
            outside: call.pay("D"),
            money_currencies: [GBP],
          },
        },
      },
    };
  },
};
