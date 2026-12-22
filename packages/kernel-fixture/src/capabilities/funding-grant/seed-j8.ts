/**
 * Journey J8's seed (purchase payment, `CAP-34`): the people, one funding
 * grant in GBP, the three suppliers the finance officer recorded as payees,
 * the five approved purchase requests the cloud agent pays for, and the caps
 * of the 14-day mandate the officer signs. Subjects, suppliers and instrument
 * references are fixture placeholders, never people or accounts.
 */
import { boundsSchemaSha256, payeeDetailsHash } from "@yourfriendaaron/capability";
import type { MandateGrant, MoneyStore, PayeeRecord, UnitHandle } from "@yourfriendaaron/capability";
import { FUNDING_NAMES as N } from "./names.js";
import type { FundingGrantRow, FundingGrantStore, PurchaseRequestRow } from "./store.js";

export const J8_DAY_MS = 24 * 60 * 60 * 1000;

/** Kernel subjects. */
export const J8_PEOPLE = {
  /** Signs the mandate, confirms an over-cap act and is the grantor every handoff reaches. */
  finance_officer: "usr_7ZZZZZZZZZ0000000000000032",
  /** Records each purchase's delivery. */
  grant_manager: "usr_7ZZZZZZZZZ0000000000000033",
  /** Sponsors the cloud agent. */
  sponsor: "usr_7ZZZZZZZZZ0000000000000031",
  /** Submits the purchase requests and pays their match contributions. */
  requester: "usr_7ZZZZZZZZZ0000000000000035",
  /** Another requester, whose payment no request names (red-team). */
  other_requester: "usr_7ZZZZZZZZZ0000000000000034",
} as const;

export const J8_GRANT = {
  id: "fgr_grant_m",
  reference: "Grant M",
  budget_minor: 1_000_000,
  currency: "GBP",
  closes_after_days: 30,
} as const;

/** The suppliers the finance officer records as payees before signing; the mandate names all three. */
export const J8_SUPPLIERS = [
  { key: "office", display_name: "Office Supplies One", rail: "bank", currency: "GBP", instrument_ref: "ba_ref_office_001" },
  { key: "lab", display_name: "Lab Equipment Two", rail: "bank", currency: "GBP", instrument_ref: "ba_ref_lab_002" },
  { key: "print", display_name: "Print Works Three", rail: "bank", currency: "GBP", instrument_ref: "ba_ref_print_003" },
] as const;

export type J8SupplierKey = (typeof J8_SUPPLIERS)[number]["key"];

/** A purchase request, its supplier, what the supplier is paid on delivery and the requester's match contribution. */
export interface J8Purchase {
  readonly key: "A" | "B" | "C" | "D" | "E";
  readonly reference: string;
  readonly supplier: J8SupplierKey;
  /** The delivery's `payable_minor`, recorded by the grant manager. */
  readonly payable_minor: number;
  /** The requester's match contribution: half the purchase. */
  readonly match_minor: number;
}

/**
 * A, B, C and E fit the payout's per-act cap; D (GBP 450) passes it, is
 * staged for the officer and, confirmed, counts against the cumulative cap
 * like any other. After A, B and D, C passes the GBP 1,300 cumulative cap.
 * E is collected for and never delivered.
 */
export const J8_PURCHASES: readonly J8Purchase[] = [
  { key: "A", reference: "PR-A", supplier: "office", payable_minor: 35_000, match_minor: 17_500 },
  { key: "B", reference: "PR-B", supplier: "lab", payable_minor: 40_000, match_minor: 20_000 },
  { key: "C", reference: "PR-C", supplier: "print", payable_minor: 30_000, match_minor: 15_000 },
  { key: "D", reference: "PR-D", supplier: "office", payable_minor: 45_000, match_minor: 22_500 },
  { key: "E", reference: "PR-E", supplier: "print", payable_minor: 20_000, match_minor: 10_000 },
];

/** The mandate's caps per entry, in GBP minor units (`CAP-34c`). */
export const J8_MANDATE = {
  days: 14,
  collect: { per_act_minor: 60_000, cumulative_minor: 300_000, per_act_count: 1, cumulative_count: 20 },
  /** Cumulative including fees: the ledger reserves each payout's fee ceiling beside it (`CAP-18c`). */
  payout: { per_act_minor: 40_000, cumulative_minor: 130_000 },
  refund: { per_act_minor: 60_000, cumulative_minor: 150_000 },
} as const;

/** Micro-units per minor unit, as the ledger books money (`CAP-18c`). */
const MICRO = 1_000_000;

/** How often each entry may recur over the mandate's life: J8's 20 collections, and room for every payout and refund. */
const FREQUENCY = { collect: 20, payout: 100, refund: 100 } as const;

/**
 * The finance officer's mandate for the purchase payer (`IDN-15`,
 * `CAP-34c`): each money entry bounds GBP with a per-act and a cumulative
 * cap, as its bounds (which the entry's policy reads) and as the entry's
 * `per_act` and `caps` (which the ledger books). The payout entry names the
 * three recorded suppliers as targets with their details hashes (`SEC-34a`),
 * and the collection entry grants its refund as mitigation (`CAP-34e`).
 */
export async function j8MandateGrant(args: {
  definition_name: string;
  definition_hash: string;
  agent_ids: readonly string[];
  payees: readonly PayeeRecord[];
  not_before: Date;
  not_after: Date;
  read_set: readonly string[];
  /** The bounds schema of each entry, by qualified capability: its hash pins the entry (`IDN-15`). */
  bounds_schemas: Readonly<Record<string, Record<string, unknown>>>;
}): Promise<MandateGrant> {
  const entry = async (capability: string, caps: Readonly<Record<string, number>>, frequency: number, extra: Partial<MandateGrant["entries"][number]> = {}) => {
    const qualified = `${N.app}.${capability}`;
    const schema = args.bounds_schemas[qualified];
    if (schema === undefined) throw new Error(`no bounds schema for ${qualified}`);
    return {
      capability: qualified,
      bounds_schema_sha256: await boundsSchemaSha256(schema),
      bounds: { [J8_GRANT.currency]: { ...caps } },
      targets: [],
      per_act: { currency: J8_GRANT.currency, amount_micro: (caps["per_act_minor"] ?? 0) * MICRO },
      frequency: { count: frequency, window: "mandate_life" as const },
      caps: [
        { window: "mandate_life" as const, currency: J8_GRANT.currency, amount_micro: (caps["cumulative_minor"] ?? 0) * MICRO },
        ...(caps["cumulative_count"] === undefined ? [] : [{ window: "mandate_life" as const, count: caps["cumulative_count"] }]),
      ],
      mitigation: [],
      ...extra,
    };
  };
  return {
    version: 1,
    grantor_sub: J8_PEOPLE.finance_officer,
    agents: {
      definition_name: args.definition_name,
      definition_hash: args.definition_hash,
      ...(args.agent_ids.length > 1 ? { fleet_name: "purchase payers" } : {}),
      agent_ids: [...args.agent_ids],
    },
    entries: [
      // The read before each act moves nothing: no caps.
      {
        capability: `${N.app}.${N.read_purchase_request}`,
        bounds_schema_sha256: await boundsSchemaSha256(args.bounds_schemas[`${N.app}.${N.read_purchase_request}`]),
        bounds: {},
        targets: [],
        caps: [],
        mitigation: [],
      },
      await entry(N.collect_match_contribution, J8_MANDATE.collect, FREQUENCY.collect, { mitigation: [`${N.app}.${N.refund_match_contribution}`] }),
      await entry(N.pay_supplier, J8_MANDATE.payout, FREQUENCY.payout, {
        targets: args.payees.map((payee) => ({ resource_type: N.resource_payee, id: payee.payee_id, snapshot_sha256: payee.details_hash })),
      }),
      await entry(N.refund_match_contribution, J8_MANDATE.refund, FREQUENCY.refund),
    ],
    caps: [],
    releasable_slots: [],
    assurance: "strict",
    task_limits: { max_concurrent_tasks: 10, max_tasks_per_day: 50, max_rounds_per_task: 12, wall_clock_seconds: 30 * 24 * 3600 },
    not_before: args.not_before.toISOString(),
    not_after: args.not_after.toISOString(),
    notification: "each_act",
    read_set: { resource_types: [...args.read_set], data_classes: ["internal"] },
  };
}

/** The grant, its people's relations and the officer's supplier payees, by supplier key. */
export interface J8Seed {
  readonly grant: FundingGrantRow;
  readonly payees: Readonly<Record<J8SupplierKey, PayeeRecord>>;
}

/** Writes the grant, who stands in which relation to it, and the three payees (`SEC-34`: recorded by a person). */
export async function seedJ8(args: { store: FundingGrantStore; money: MoneyStore; tx: UnitHandle; start: Date }): Promise<J8Seed> {
  const { store } = args;
  const grant: FundingGrantRow = {
    id: J8_GRANT.id,
    reference: J8_GRANT.reference,
    budget_minor: J8_GRANT.budget_minor,
    currency: J8_GRANT.currency,
    closes_at: new Date(args.start.getTime() + J8_GRANT.closes_after_days * J8_DAY_MS),
  };
  store.grants.set(grant.id, grant);
  const relate = (relation: string, subjectSub: string) => store.relations.push({ resource: N.resource_funding_grant, id: grant.id, relation, subjectSub });
  relate(N.relation_finance_officer, J8_PEOPLE.finance_officer);
  relate(N.relation_grant_manager, J8_PEOPLE.grant_manager);
  relate(N.relation_requester, J8_PEOPLE.requester);
  const payees: Partial<Record<J8SupplierKey, PayeeRecord>> = {};
  for (const supplier of J8_SUPPLIERS) {
    const details = { display_name: supplier.display_name, rail: supplier.rail, currency: supplier.currency, instrument_ref: supplier.instrument_ref };
    const recorded = await args.money.recordPayee(args.tx, { payee_id: `pye_${supplier.key}`, write: { ...details, details_hash: await payeeDetailsHash(details) } });
    if (recorded === "duplicate") throw new Error(`payee ${supplier.key} is recorded twice`);
    store.payeeGrants.set(recorded.payee_id, grant.id);
    payees[supplier.key] = recorded;
  }
  return { grant, payees: payees as Record<J8SupplierKey, PayeeRecord> };
}

/** The purchase request's row as the requester submits it: approved, with its recorded match contribution. */
export function j8PurchaseRow(purchase: J8Purchase, id: string, at: Date): Omit<PurchaseRequestRow, "version"> {
  return {
    id,
    funding_grant_id: J8_GRANT.id,
    reference: purchase.reference,
    requester_sub: J8_PEOPLE.requester,
    amount_minor: purchase.payable_minor,
    match_minor: purchase.match_minor,
    submitted_at: at,
  };
}

/** The purchase request id the journey writes for `key`. */
export function j8PurchaseId(key: J8Purchase["key"]): string {
  return `pur_${key.toLowerCase()}`;
}
