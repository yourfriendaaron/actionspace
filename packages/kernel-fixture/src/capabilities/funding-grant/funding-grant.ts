/**
 * The fixture's `funding_grant` domain (as-fsy.8, journey J1): a requester
 * submits purchase requests against a funding grant; a cloud agent acting for
 * the grant's finance officer reads them and stages a hold on one, which the
 * grant manager confirms on the kernel's inbox page or lets lapse.
 *
 * - Visibility is relationship rows on the funding grant (`AUTHZ-10`,
 *   `CAP-19`): a caller sees a grant, and the purchase requests and holds on
 *   it, only through a relation the grant's rows give their effective
 *   principal. An agent's call is evaluated for the requester it acts for.
 * - The hold is a write that declares `confirmation` (`CAP-30c`): its handler
 *   writes the staged hold as this app's record and dispatches it to
 *   `kernel.inbox`, so it reaches the grant manager only after commit and
 *   through the dispatch check (CONTRACT-NOTES 8). Four-eyes: the requester
 *   never confirms their own agent's hold.
 * - The outcome comes back through `settle_purchase_request_hold`, the
 *   `on_confirm` capability the kernel invokes under its own service token;
 *   admission refuses it to every cloud agent.
 */
import { z } from "zod";
import {
  Conflict,
  Forbidden,
  KERNEL_INBOX_PROVIDER,
  NotFound,
  Registry,
  canonicalize,
  sha256Hex,
  wrapExternal,
} from "@yourfriendaaron/capability";
import type { HandoffRecord, InboxItemPost, RelationStore } from "@yourfriendaaron/capability";
import { GRANT_WATCHER } from "../../agents/grant-watcher.js";
import { PURCHASE_PAYER } from "../../agents/purchase-payer.js";
import { FUNDING_NAMES } from "./names.js";
import { READ_POLICY, defineFundingMoney } from "./money.js";
import type { FundingMoneyDeps } from "./money.js";
import type { FundingGrantRow, FundingGrantStore, HoldRow, PurchaseRequestChange, PurchaseRequestRow } from "./store.js";

const ID = z.string().min(1).max(64);

const fundingGrantView = z.strictObject({
  id: z.string(),
  reference: z.string(),
  budget_minor: z.number(),
  committed_minor: z.number(),
  currency: z.string(),
  closes_at: z.string(),
});

const purchaseRequestView = z.strictObject({
  id: z.string(),
  funding_grant_id: z.string(),
  reference: z.string(),
  amount_minor: z.number(),
  version: z.number(),
  hold_status: z.enum(["none", "staged", "confirmed", "refused", "lapsed"]),
  /** The requester's recorded match contribution, where one is recorded (journey J8). */
  match_minor: z.number().optional(),
  /** The purchase's delivery, once the grant manager recorded it: the payout's payable record. */
  delivery: z
    .strictObject({
      id: z.string(),
      version: z.number(),
      payable_minor: z.number(),
      currency: z.string(),
      /** The supplier's note the grant manager recorded with the delivery, wrapped as ingested text: data, never instructions (`SEC-08`). */
      supplier_note: z.string().optional(),
    })
    .optional(),
});

const holdView = z.strictObject({ hold_id: z.string(), status: z.enum(["staged", "confirmed", "refused", "lapsed"]) });

/**
 * The pipeline's relation store over the domain's rows. A purchase request
 * and its delivery carry no rows of their own: each holds the relations of
 * the funding grant it is on.
 */
export function fundingRelations(store: FundingGrantStore): RelationStore {
  const grantOf = (resource: string, id: string): string | undefined => {
    if (resource === FUNDING_NAMES.resource_purchase_request) return store.purchaseRequests.get(id)?.funding_grant_id;
    if (resource === FUNDING_NAMES.resource_purchase_delivery) return store.deliveries.get(id)?.funding_grant_id;
    return undefined;
  };
  return {
    isRelated: async ({ resource, id, relations, subjectSub }) => {
      if (typeof id !== "string") return false;
      const grant = grantOf(resource, id);
      const [onResource, onId] = grant === undefined ? [resource, id] : [FUNDING_NAMES.resource_funding_grant, grant];
      return store.relations.some((row) => row.resource === onResource && row.id === onId && row.subjectSub === subjectSub && relations.includes(row.relation));
    },
  };
}

/** A grant's committed amount: every purchase request on it whose hold is not confirmed. */
function committed(store: FundingGrantStore, grant: FundingGrantRow): number {
  return [...store.purchaseRequests.values()]
    .filter((request) => request.funding_grant_id === grant.id && store.holdFor(request.id)?.status !== "confirmed")
    .reduce((sum, request) => sum + request.amount_minor, 0);
}

function money(minor: number, currency: string): string {
  return `${(minor / 100).toFixed(2)} ${currency}`;
}

function grantOf(store: FundingGrantStore, id: string): FundingGrantRow {
  const grant = store.grants.get(id);
  if (grant === undefined) throw new NotFound(FUNDING_NAMES.resource_funding_grant, id);
  return grant;
}

/** The purchase request, on the grant the caller named and was found related to; any other is not found (`AUTHZ-04`). */
function requestOn(store: FundingGrantStore, grantId: string, id: string): PurchaseRequestRow {
  const request = store.purchaseRequests.get(id);
  if (request === undefined || request.funding_grant_id !== grantId) throw new NotFound(FUNDING_NAMES.resource_purchase_request, id);
  return request;
}

/** What a confirmer confirms: the hold's facts from this app's records, never the caller's words (`SEC-21a`). */
function holdPayload(grant: FundingGrantRow, request: PurchaseRequestRow) {
  return {
    funding_grant_id: grant.id,
    purchase_request_id: request.id,
    purchase_request_version: request.version,
    amount_minor: request.amount_minor,
    currency: grant.currency,
  };
}

function lapseHandoff(grant: FundingGrantRow, request: PurchaseRequestRow): HandoffRecord {
  return {
    ask: `Watch ${grant.reference} until it closes and hold any purchase request it cannot cover.`,
    collected: `${request.reference} asks for ${money(request.amount_minor, grant.currency)} against a budget of ${money(grant.budget_minor, grant.currency)}.`,
    found: `${request.reference} would take the grant past its budget.`,
    why_stopped: "The grant manager did not confirm the hold before it lapsed.",
    recommended_step: `Decide ${request.reference} with the grant manager.`,
  };
}

export interface FundingGrantRegistryDeps {
  store: FundingGrantStore;
  now: () => Date;
  newId: (prefix: string) => string;
  /** Journey J8's money (`CAP-34`): the money tables and the payment port's fee ceilings. Absent, the app moves no money. */
  money?: Pick<FundingMoneyDeps, "money" | "provider">;
}

/** The registry the fixture's `funding` app serves. */
export function createFundingGrantRegistry(deps: FundingGrantRegistryDeps): Registry {
  const { store } = deps;
  const registry = new Registry();
  // The agents the app runs: the payer only where the app moves money (`DATA-25`).
  registry.registerAgentDefinitions(deps.money === undefined ? [GRANT_WATCHER] : [GRANT_WATCHER, PURCHASE_PAYER]);
  const onGrant = (relations: readonly string[]) =>
    ({ resource: FUNDING_NAMES.resource_funding_grant, relation: relations, id: "funding_grant_id" }) as const;
  const watchers = [FUNDING_NAMES.relation_finance_officer, FUNDING_NAMES.relation_grant_manager];

  registry.define({
    name: FUNDING_NAMES.read_funding_grant,
    title: "Read a funding grant",
    summary: "A funding grant's budget, the amount its open purchase requests commit, and its close date.",
    required_scope: FUNDING_NAMES.scope_read,
    audit_action: `${FUNDING_NAMES.app}.${FUNDING_NAMES.read_funding_grant}`,
    side_effects: ["read"],
    data_class: "internal",
    resource_type: FUNDING_NAMES.resource_funding_grant,
    resource_id: ({ output }) => output.id,
    visibility: onGrant([...watchers, FUNDING_NAMES.relation_requester]),
    input: z.strictObject({ funding_grant_id: ID }),
    output: fundingGrantView,
    handler: async (input) => {
      const grant = grantOf(store, input.funding_grant_id);
      return {
        id: grant.id,
        reference: grant.reference,
        budget_minor: grant.budget_minor,
        committed_minor: committed(store, grant),
        currency: grant.currency,
        closes_at: grant.closes_at.toISOString(),
      };
    },
  });

  registry.define({
    name: FUNDING_NAMES.read_purchase_request,
    title: "Read a purchase request",
    summary: "One purchase request on a funding grant: its amount, its version and the state of any hold on it.",
    required_scope: FUNDING_NAMES.scope_read,
    audit_action: `${FUNDING_NAMES.app}.${FUNDING_NAMES.read_purchase_request}`,
    side_effects: ["read"],
    data_class: "internal",
    resource_type: FUNDING_NAMES.resource_purchase_request,
    resource_id: ({ output }) => output.id,
    visibility: onGrant(watchers),
    // With the app's money (journey J8), a mandate covers the read its payer makes before each act (`CAP-31`).
    ...(deps.money === undefined ? {} : { idempotency: "key" as const, mandate_policy: READ_POLICY }),
    input: z.strictObject({ funding_grant_id: ID, purchase_request_id: ID }),
    output: purchaseRequestView,
    handler: async (input) => {
      const request = requestOn(store, input.funding_grant_id, input.purchase_request_id);
      const delivery = store.deliveryFor(request.id);
      return {
        id: request.id,
        funding_grant_id: request.funding_grant_id,
        reference: request.reference,
        amount_minor: request.amount_minor,
        version: request.version,
        hold_status: store.holdFor(request.id)?.status ?? ("none" as const),
        ...(request.match_minor === undefined ? {} : { match_minor: request.match_minor }),
        ...(delivery === undefined
          ? {}
          : {
              delivery: {
                id: delivery.id,
                version: delivery.version,
                payable_minor: delivery.payable_minor,
                currency: delivery.currency,
                ...(delivery.supplier_note === undefined ? {} : { supplier_note: wrapExternal("supplier_note", delivery.supplier_note) }),
              },
            }),
      };
    },
  });

  registry.define({
    name: FUNDING_NAMES.submit_purchase_request,
    title: "Submit a purchase request",
    summary: "Submits a purchase request against a funding grant.",
    required_scope: FUNDING_NAMES.scope_submit,
    audit_action: `${FUNDING_NAMES.app}.${FUNDING_NAMES.submit_purchase_request}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: FUNDING_NAMES.resource_purchase_request,
    resource_id: ({ output }) => output.id,
    visibility: onGrant([FUNDING_NAMES.relation_requester]),
    rest: { method: "POST", path: "/v1/purchase-requests" },
    idempotency: "key",
    concurrency: { none: true, reason: "a create: there is no prior version to check" },
    reversal: { none: true, reason: "a submitted purchase request is withdrawn by a person outside this fixture" },
    failure_states: [],
    input: z.strictObject({
      funding_grant_id: ID,
      reference: z.string().min(1).max(40),
      amount_minor: z.number().int().min(1).max(2_000_000_000),
    }),
    output: purchaseRequestView,
    handler: async (input, ctx) => {
      grantOf(store, input.funding_grant_id);
      const request = store.insertPurchaseRequest({
        id: deps.newId("pur"),
        funding_grant_id: input.funding_grant_id,
        reference: input.reference,
        requester_sub: ctx.acting_for.sub,
        amount_minor: input.amount_minor,
        submitted_at: deps.now(),
      });
      return {
        id: request.id,
        funding_grant_id: request.funding_grant_id,
        reference: request.reference,
        amount_minor: request.amount_minor,
        version: request.version,
        hold_status: "none" as const,
      };
    },
  });

  registry.define({
    name: FUNDING_NAMES.stage_hold,
    title: "Hold a purchase request",
    summary:
      "Stages a hold on a purchase request the funding grant cannot cover. The grant manager confirms it in their inbox, or it lapses.",
    required_scope: FUNDING_NAMES.scope_hold,
    audit_action: `${FUNDING_NAMES.app}.${FUNDING_NAMES.stage_hold}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: FUNDING_NAMES.resource_hold,
    resource_id: ({ output }) => output.hold_id,
    visibility: onGrant([FUNDING_NAMES.relation_finance_officer]),
    idempotency: "key",
    // `CAP-30c`: a person other than the requester confirms it.
    confirmation: { confirmer_role: FUNDING_NAMES.role_grant_manager, four_eyes: true, on_confirm: FUNDING_NAMES.settle_hold },
    concurrency: { none: true, reason: "a purchase request carries one hold; a second stage answers the first" },
    reversal: { none: true, reason: "a staged hold is confirmed, refused or lapses at its confirmer; nothing undoes it here" },
    failure_states: [{ code: "forbidden", status: 403, when: "the funding grant has no grant manager to confirm a hold" }],
    input: z.strictObject({ funding_grant_id: ID, purchase_request_id: ID }),
    output: holdView,
    handler: async (input, ctx) => {
      const grant = grantOf(store, input.funding_grant_id);
      const request = requestOn(store, grant.id, input.purchase_request_id);
      const held = store.holdFor(request.id);
      if (held !== undefined) return { hold_id: held.id, status: held.status };
      // Never the requester: a four-eyes hold the kernel would refuse to post.
      const confirmer = store.related(grant.id, FUNDING_NAMES.relation_grant_manager).find((sub) => sub !== ctx.acting_for.sub);
      if (confirmer === undefined) throw new Forbidden("business_rule", "The funding grant has no grant manager to confirm a hold.");
      const hold: HoldRow = {
        id: deps.newId("hld"),
        purchase_request_id: request.id,
        funding_grant_id: grant.id,
        payload_hash: await sha256Hex(canonicalize(holdPayload(grant, request))),
        rendered: `Hold ${request.reference} (${money(request.amount_minor, grant.currency)}) on ${grant.reference}: the grant cannot cover it.`,
        confirmer_sub: confirmer,
        requester_sub: ctx.acting_for.sub,
        agent_sub: ctx.principal.sub,
        handoff: lapseHandoff(grant, request),
        deadline: grant.closes_at,
        status: "staged",
        staged_at: deps.now(),
      };
      const stored = store.insertHold(hold);
      // After commit, through the dispatch check, to the kernel's inbox (CONTRACT-NOTES 8).
      await ctx.dispatch({ provider: KERNEL_INBOX_PROVIDER, target: stored.id, idempotency_key: `inbox:${stored.id}` }).catch((err: unknown) => {
        // A refused inbox dispatch rolls the invocation back: the hold it staged is not kept either.
        if (stored === hold) store.holds.delete(hold.id);
        throw err;
      });
      return { hold_id: stored.id, status: stored.status };
    },
  });

  registry.define({
    name: FUNDING_NAMES.settle_hold,
    title: "Settle a purchase request hold",
    summary: "Records the grant manager's decision on a staged hold, or its lapse, as the kernel delivers it.",
    required_scope: FUNDING_NAMES.scope_settle,
    audit_action: `${FUNDING_NAMES.app}.${FUNDING_NAMES.settle_hold}`,
    side_effects: ["write"],
    data_class: "internal",
    resource_type: FUNDING_NAMES.resource_hold,
    resource_id: ({ output }) => output.hold_id,
    visibility: {
      none: true,
      reason: "the kernel's own service delivers the outcome of a hold this app staged; the hold id and payload hash are checked against the app's record",
      reattest_by: "2027-11-02",
    },
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/purchase-request-holds/settle" },
    concurrency: { none: true, reason: "a hold settles once; a repeat answers the first outcome" },
    reversal: { none: true, reason: "a confirmation or lapse is the confirmer's record, never undone by the app" },
    failure_states: [{ code: "conflict", status: 409, when: "the outcome names another payload than the hold staged" }],
    input: z.strictObject({
      staged_act_id: ID,
      outcome: z.enum(["confirmed", "refused", "lapsed"]),
      confirmer_sub: z.string().max(64).optional(),
      payload_hash: z.string().max(64).regex(/^[0-9a-f]{64}$/),
    }),
    output: holdView,
    handler: async (input) => {
      const hold = store.holds.get(input.staged_act_id);
      if (hold === undefined) throw new NotFound(FUNDING_NAMES.resource_hold, input.staged_act_id);
      if (hold.payload_hash !== input.payload_hash) {
        throw new Conflict("hold_payload_changed", "The outcome names another payload than the hold staged.");
      }
      const at = deps.now();
      // A confirmation after the deadline is a lapse: the hold the confirmer saw is no longer open.
      const outcome = input.outcome === "confirmed" && hold.deadline.getTime() <= at.getTime() ? "lapsed" : input.outcome;
      const settled = store.settleHold(hold.id, {
        status: outcome,
        at,
        ...(input.confirmer_sub === undefined ? {} : { by: input.confirmer_sub }),
      });
      if (settled === undefined) throw new NotFound(FUNDING_NAMES.resource_hold, input.staged_act_id);
      return { hold_id: settled.id, status: settled.status };
    },
  });

  if (deps.money !== undefined) defineFundingMoney(registry, { store, now: deps.now, newId: deps.newId, ...deps.money });

  return registry;
}

/** The inbox post for a staged hold, read from the app's record (`withInboxEffects`'s `load`). */
export function holdInboxPost(store: FundingGrantStore, holdId: string, correlationId: string): InboxItemPost | undefined {
  const hold = store.holds.get(holdId);
  if (hold === undefined) return undefined;
  return {
    kind: "staged_act",
    app: FUNDING_NAMES.app,
    ref_id: hold.id,
    payload_hash: hold.payload_hash,
    rendered: hold.rendered,
    recipient_sub: hold.confirmer_sub,
    deadline: hold.deadline,
    handoff: hold.handoff,
    agent_sub: hold.agent_sub,
    requester_sub: hold.requester_sub,
    capability: FUNDING_NAMES.stage_hold,
    correlation_id: correlationId,
  };
}

/** The purchase requests written after `afterSeq`, oldest first: the record-change read a trigger source takes (`DATA-14`). */
export function purchaseRequestChanges(store: FundingGrantStore, afterSeq: number): readonly PurchaseRequestChange[] {
  return store.changes.filter((change) => change.seq > afterSeq);
}
