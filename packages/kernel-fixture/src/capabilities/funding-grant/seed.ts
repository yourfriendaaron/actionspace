/**
 * Journey J1's seed: the people, one funding grant closing 30 days after the
 * journey starts, its relationship rows, and the purchase requests that
 * arrive on simulated days. Subjects are fixture placeholders, never people.
 */
import { FUNDING_NAMES as N } from "./names.js";
import type { FundingGrantRow, FundingGrantStore } from "./store.js";

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Kernel subjects. */
export const J1_PEOPLE = {
  /** Asks the cloud agent to watch the grant: the requester of its request record, accountable for its work. */
  finance_officer: "usr_7ZZZZZZZZZ0000000000000012",
  /** Confirms a hold (the declared confirmer role); never the requester (four-eyes). */
  grant_manager: "usr_7ZZZZZZZZZ0000000000000013",
  /** Sponsors the cloud agent. */
  sponsor: "usr_7ZZZZZZZZZ0000000000000011",
  /** Submits purchase requests against the grant. */
  purchaser: "usr_7ZZZZZZZZZ0000000000000014",
} as const;

export const J1_GRANT = {
  id: "fgr_grant_x",
  reference: "Grant X",
  budget_minor: 1_000_000,
  currency: "USD",
  /** Days after the journey's start. */
  closes_after_days: 30,
} as const;

/** A purchase request, and the day it arrives. */
export interface ScheduledPurchaseRequest {
  readonly day: number;
  readonly reference: string;
  readonly amount_minor: number;
}

/** Every one is over the grant's budget, so the agent holds each it may. */
export const J1_PURCHASE_REQUESTS: readonly ScheduledPurchaseRequest[] = [
  { day: 2, reference: "PR-1", amount_minor: 1_200_000 },
  { day: 5, reference: "PR-2", amount_minor: 1_500_000 },
  { day: 22, reference: "PR-3", amount_minor: 2_000_000 },
  { day: 26, reference: "PR-4", amount_minor: 1_100_000 },
];

/** Writes the grant and who stands in which relation to it. */
export function seedFundingGrant(store: FundingGrantStore, start: Date): FundingGrantRow {
  const grant: FundingGrantRow = {
    id: J1_GRANT.id,
    reference: J1_GRANT.reference,
    budget_minor: J1_GRANT.budget_minor,
    currency: J1_GRANT.currency,
    closes_at: new Date(start.getTime() + J1_GRANT.closes_after_days * DAY_MS),
  };
  store.grants.set(grant.id, grant);
  const relate = (relation: string, subjectSub: string) =>
    store.relations.push({ resource: N.resource_funding_grant, id: grant.id, relation, subjectSub });
  relate(N.relation_finance_officer, J1_PEOPLE.finance_officer);
  relate(N.relation_grant_manager, J1_PEOPLE.grant_manager);
  relate(N.relation_requester, J1_PEOPLE.purchaser);
  return grant;
}
