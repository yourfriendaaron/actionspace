/**
 * The `funding_grant` domain's records: funding grants with a close date,
 * purchase requests against them, the holds an agent stages on a purchase
 * request, the relationship rows that decide who sees a grant (`AUTHZ-10`),
 * and the watches a finance officer asks a cloud agent to keep. Journey J1
 * runs in the test tier, so the fixture keeps these in memory; the handlers
 * reach them only through this interface. Journey J8 adds the deliveries
 * the grant manager records (`purchase_deliveries`, a payout's payable
 * record) and the money acts an agent stages for the finance officer; the
 * money tables themselves are the money store's (`MoneyStore`).
 */
import type { HandoffRecord } from "@yourfriendaaron/capability";
import { FUNDING_NAMES } from "./names.js";

/** One relationship row: `subjectSub` holds `relation` on the record (`AUTHZ-11`). */
export interface RelationRow {
  readonly resource: string;
  readonly id: string;
  readonly relation: string;
  readonly subjectSub: string;
}

export interface FundingGrantRow {
  readonly id: string;
  readonly reference: string;
  readonly budget_minor: number;
  readonly currency: string;
  /** The grant closes then: the watch, its request record and its envelope end with it. */
  readonly closes_at: Date;
}

export interface PurchaseRequestRow {
  readonly id: string;
  readonly funding_grant_id: string;
  readonly reference: string;
  readonly requester_sub: string;
  readonly amount_minor: number;
  /**
   * The requester's match contribution, recorded with the request in the
   * grant's currency: the amount a collection takes, never a caller's
   * (`CAP-34a`). Absent, nothing is collected for it.
   */
  readonly match_minor?: number;
  /** `CAP-22`: the record's version, which keys its record-change trigger. */
  readonly version: number;
  readonly submitted_at: Date;
}

/** A purchase's delivery, recorded by the grant manager: the payout's payable record (`CAP-34a`). One per purchase request. */
export interface DeliveryRow {
  readonly id: string;
  readonly purchase_request_id: string;
  readonly funding_grant_id: string;
  /** The supplier the purchase is paid to: a payee a person recorded (`SEC-34`). */
  readonly payee_id: string;
  /** What the supplier is paid, as the grant manager recorded it, in the grant's currency. */
  readonly payable_minor: number;
  readonly currency: string;
  /** What the supplier wrote with its invoice, as the grant manager recorded it: external text, never an instruction (`SEC-08`). */
  readonly supplier_note?: string;
  readonly recorded_by: string;
  readonly version: number;
  readonly recorded_at: Date;
}

/** One recorded delivery, as the record-change read finds it (`DATA-14`). */
export interface DeliveryChange {
  readonly seq: number;
  readonly id: string;
  readonly purchase_request_id: string;
  readonly version: number;
}

/** A cloud agent's money act staged for the finance officer (`CAP-30c`), keyed on its business operation id (`CAP-31a`). */
export interface MoneyActRow {
  readonly id: string;
  /** The record-keyed business operation id: one open staged act per payable record (`SEC-21e`). */
  readonly operation_id: string;
  readonly capability: string;
  /** Hex sha-256 of what the confirmer confirms: the act's facts from the app's records. */
  readonly payload_hash: string;
  readonly rendered: string;
  readonly recipient_sub: string;
  readonly requester_sub: string;
  readonly agent_sub: string;
  readonly deadline: Date;
  readonly status: HoldStatus;
  readonly staged_at: Date;
  readonly settled_at?: Date;
  readonly settled_by?: string;
}

export type HoldStatus = "staged" | "confirmed" | "refused" | "lapsed";

/** A staged hold: the app's own record of the act its confirmer decides (`CAP-30c`). */
export interface HoldRow {
  readonly id: string;
  readonly purchase_request_id: string;
  readonly funding_grant_id: string;
  /** Hex sha-256 of the hold's canonical payload: what the confirmer confirms. */
  readonly payload_hash: string;
  readonly rendered: string;
  readonly confirmer_sub: string;
  readonly requester_sub: string;
  readonly agent_sub: string;
  /** What the requester receives if the hold lapses. */
  readonly handoff: HandoffRecord;
  readonly deadline: Date;
  readonly status: HoldStatus;
  readonly staged_at: Date;
  readonly settled_at?: Date;
  readonly settled_by?: string;
}

/** A finance officer's ask that a cloud agent watch a grant until it closes, and the request record behind it. */
export interface WatchRow {
  readonly funding_grant_id: string;
  readonly agent_sub: string;
  readonly request_id: string;
  readonly envelope_id: string;
  readonly requester_sub: string;
  readonly asked_at: Date;
}

/** One changed purchase request, as the record-change read finds it (`DATA-14`). */
export interface PurchaseRequestChange {
  readonly seq: number;
  readonly id: string;
  readonly funding_grant_id: string;
  readonly version: number;
}

export interface FundingGrantStore {
  readonly grants: Map<string, FundingGrantRow>;
  readonly purchaseRequests: Map<string, PurchaseRequestRow>;
  readonly holds: Map<string, HoldRow>;
  readonly watches: WatchRow[];
  /** The relationship rows the pipeline's visibility check reads . */
  readonly relations: RelationRow[];
  /** Every purchase request write, in order. */
  readonly changes: PurchaseRequestChange[];
  /** The deliveries the grant manager recorded, by id (`purchase_deliveries`). */
  readonly deliveries: Map<string, DeliveryRow>;
  /**
   * The `funding_grant_id` each payee was created on, by payee id
   * (`migrations/0005_payee_grant.sql`): the money store's payee names none.
   * A payee without one is governed by the grants whose deliveries pay it.
   */
  readonly payeeGrants: Map<string, string>;
  /** Every delivery write, in order. */
  readonly deliveryChanges: DeliveryChange[];
  /** The money acts agents staged, by id. */
  readonly moneyActs: Map<string, MoneyActRow>;
  insertPurchaseRequest(row: Omit<PurchaseRequestRow, "version">): PurchaseRequestRow;
  /** The purchase request's delivery, if one was recorded. */
  deliveryFor(purchaseRequestId: string): DeliveryRow | undefined;
  /** Inserts once per purchase request: `undefined` when the request has a delivery. */
  insertDelivery(row: Omit<DeliveryRow, "version">): DeliveryRow | undefined;
  /**
   * `SEC-21e`. Stages a money act once per operation: an open act with the
   * same payload answers itself, one with another payload `undefined`; a
   * settled act leaves room for a new staging, and a confirmed one with the
   * same payload answers itself, so the act it confirmed runs once.
   */
  stageMoneyAct(row: MoneyActRow): MoneyActRow | undefined;
  /** Settles a staged money act once; a settled act keeps its first outcome. */
  settleMoneyAct(id: string, change: { status: Exclude<HoldStatus, "staged">; at: Date; by?: string }): MoneyActRow | undefined;
  holdFor(purchaseRequestId: string): HoldRow | undefined;
  /** Inserts once per purchase request: a second stage of the same request answers the first hold. */
  insertHold(row: HoldRow): HoldRow;
  /** Settles a staged hold once; a settled hold keeps its first outcome. */
  settleHold(id: string, change: { status: Exclude<HoldStatus, "staged">; at: Date; by?: string }): HoldRow | undefined;
  /** Who holds `relation` on the grant. */
  related(fundingGrantId: string, relation: string): string[];
}

export function createFundingGrantStore(): FundingGrantStore {
  const grants = new Map<string, FundingGrantRow>();
  const purchaseRequests = new Map<string, PurchaseRequestRow>();
  const holds = new Map<string, HoldRow>();
  const watches: WatchRow[] = [];
  const relations: RelationRow[] = [];
  const changes: PurchaseRequestChange[] = [];
  const deliveries = new Map<string, DeliveryRow>();
  const payeeGrants = new Map<string, string>();
  const deliveryChanges: DeliveryChange[] = [];
  const moneyActs = new Map<string, MoneyActRow>();
  const settle = <T extends { status: HoldStatus }>(row: T, change: { status: Exclude<HoldStatus, "staged">; at: Date; by?: string }): T => ({
    ...row,
    status: change.status,
    settled_at: change.at,
    ...(change.by === undefined ? {} : { settled_by: change.by }),
  });
  return {
    grants,
    purchaseRequests,
    holds,
    watches,
    relations,
    changes,
    deliveries,
    payeeGrants,
    deliveryChanges,
    moneyActs,
    insertPurchaseRequest(input) {
      const row: PurchaseRequestRow = { ...input, version: 1 };
      purchaseRequests.set(row.id, row);
      changes.push({ seq: changes.length + 1, id: row.id, funding_grant_id: row.funding_grant_id, version: row.version });
      return row;
    },
    deliveryFor(purchaseRequestId) {
      return [...deliveries.values()].find((delivery) => delivery.purchase_request_id === purchaseRequestId);
    },
    insertDelivery(input) {
      if ([...deliveries.values()].some((delivery) => delivery.purchase_request_id === input.purchase_request_id)) return undefined;
      const row: DeliveryRow = { ...input, version: 1 };
      deliveries.set(row.id, row);
      deliveryChanges.push({ seq: deliveryChanges.length + 1, id: row.id, purchase_request_id: row.purchase_request_id, version: row.version });
      return row;
    },
    stageMoneyAct(row) {
      // A staged act past its deadline lapsed: it no longer holds its operation.
      for (const [id, act] of moneyActs) {
        if (act.status === "staged" && act.deadline.getTime() <= row.staged_at.getTime()) moneyActs.set(id, settle(act, { status: "lapsed", at: row.staged_at }));
      }
      const same = [...moneyActs.values()].filter((act) => act.operation_id === row.operation_id);
      const open = same.find((act) => act.status === "staged");
      if (open !== undefined) return open.payload_hash === row.payload_hash ? open : undefined;
      const confirmed = same.find((act) => act.status === "confirmed" && act.payload_hash === row.payload_hash);
      if (confirmed !== undefined) return confirmed;
      moneyActs.set(row.id, row);
      return row;
    },
    settleMoneyAct(id, change) {
      const act = moneyActs.get(id);
      if (act === undefined) return undefined;
      if (act.status !== "staged") return act;
      const settled = settle(act, change);
      moneyActs.set(id, settled);
      return settled;
    },
    holdFor(purchaseRequestId) {
      return [...holds.values()].find((hold) => hold.purchase_request_id === purchaseRequestId);
    },
    insertHold(row) {
      const held = [...holds.values()].find((hold) => hold.purchase_request_id === row.purchase_request_id);
      if (held !== undefined) return held;
      holds.set(row.id, row);
      return row;
    },
    settleHold(id, change) {
      const hold = holds.get(id);
      if (hold === undefined) return undefined;
      if (hold.status !== "staged") return hold;
      const settled: HoldRow = {
        ...hold,
        status: change.status,
        settled_at: change.at,
        ...(change.by === undefined ? {} : { settled_by: change.by }),
      };
      holds.set(id, settled);
      return settled;
    },
    related(fundingGrantId, relation) {
      return relations
        .filter((row) => row.resource === FUNDING_NAMES.resource_funding_grant && row.id === fundingGrantId && row.relation === relation)
        .map((row) => row.subjectSub);
    },
  };
}
