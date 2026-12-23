/**
 * What every implementation here is told: a connection factory (never a held
 * client, `ARCH-21`), the app's narrowing of `UnitOfWork.handle`, and
 * schema-qualified table names, validated because they are interpolated.
 */

import { fileURLToPath } from "node:url";
import type { UnitOfWork } from "@yourfriendaaron/capability";

/**
 * The query shape `pg`'s `Client` and `Pool` both satisfy. `command` is the
 * driver's command tag: an adapter that passes it on lets a commit PostgreSQL
 * turned into a rollback be refused instead of reported as kept.
 */
export interface Queryable {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; command?: string }>;
}

/** One connection held across a transaction; a pool's `query` may switch sessions. */
export interface RuntimePgConnection {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; command?: string }>;
  /** Idempotent. */
  release(): Promise<void>;
}

/** All schema-qualified. */
export interface RuntimePgTables {
  /** The sliding-window log of admits (`CAP-17`). */
  rate_limit_admit: string;
  /**
   * Budget spend per principal per UTC day in whole minor units: the row a
   * release before migration 0004 reads. The ledger writes it beside the exact
   * `budget_spend_micro` row as the tuple's ceiling, until the contract
   * migration drops it (`CAP-18`, `DATA-12`, `DATA-07`).
   */
  budget_spend: string;
  /**
   * Budget spend per principal, owner bucket and UTC day in micro-units, the
   * table the ledger writes. Default `<budget_spend>_micro`.
   */
  budget_spend_micro?: string;
  /**
   * The spend policy an enrolled app enforces, a cap per user and workload,
   * as the drain last stored it (`CAP-18`). Default `spend_policy_cap` in the
   * schema of `budget_spend`.
   */
  spend_policy_cap?: string;
  /** The stored policy's revision and its receipt. Default `spend_policy_revision` in the schema of `budget_spend`. */
  spend_policy_revision?: string;
  /** Idempotency claims, leases and stored responses (`API-13`, `CAP-23`). */
  idempotency_key: string;
}

/** The micro-unit spend table of `tables`: as named, or `<budget_spend>_micro`. */
export function budgetSpendMicroTable(tables: Pick<RuntimePgTables, "budget_spend" | "budget_spend_micro">): string {
  return tables.budget_spend_micro ?? `${tables.budget_spend}_micro`;
}

/** The spend-policy tables of `tables`: as named, or beside `budget_spend` in its schema. */
export function spendPolicyTables(
  tables: Pick<RuntimePgTables, "budget_spend" | "spend_policy_cap" | "spend_policy_revision">,
): { cap: string; revision: string } {
  const dot = tables.budget_spend.lastIndexOf(".");
  const schema = dot < 0 ? "" : tables.budget_spend.slice(0, dot + 1);
  return {
    cap: tables.spend_policy_cap ?? `${schema}spend_policy_cap`,
    revision: tables.spend_policy_revision ?? `${schema}spend_policy_revision`,
  };
}

/**
 * The table names the control-table migrations create; `job_subject_lease`
 * holds `claimSubject`'s leases (`ARCH-22l`), `effect_intent` the effects
 * port's intent rows (`DATA-14`, `CAP-35`).
 */
export const RUNTIME_PG_TABLES: Readonly<RuntimePgTables & { audit_outbox: string; job_subject_lease: string; effect_intent: string }> = Object.freeze({
  rate_limit_admit: "runtime.rate_limit_admit",
  budget_spend: "runtime.budget_spend",
  budget_spend_micro: "runtime.budget_spend_micro",
  spend_policy_cap: "runtime.spend_policy_cap",
  spend_policy_revision: "runtime.spend_policy_revision",
  idempotency_key: "runtime.idempotency_key",
  audit_outbox: "runtime.audit_outbox",
  job_subject_lease: "runtime.job_subject_lease",
  effect_intent: "runtime.effect_intent",
});

/** The search domain's two tables, schema-qualified (`DATA-01`). */
export interface SearchTables {
  /** One search entry per record, or per chunk of a long one. */
  search_entries: string;
  /** Each record's shared keys, hung off its first entry. */
  shared_keys: string;
  /** Which domain runtime role owns each searchable resource type; the row-level security reads it. */
  resource_types: string;
  /** The view the search domain's ranked read reaches the search table through. */
  search_entries_read: string;
  /** The view it reaches the shared-keys table through. */
  shared_keys_read: string;
}

/** The table names the rendered search migration creates in the default `search` schema. */
export const SEARCH_TABLES: Readonly<SearchTables> = Object.freeze({
  search_entries: "search.search_entries",
  shared_keys: "search.shared_keys",
  resource_types: "search.resource_types",
  search_entries_read: "search.search_entries_read",
  shared_keys_read: "search.shared_keys_read",
});

export type { SearchRelationship, SearchSubjectType } from "@yourfriendaaron/capability";

export const RUNTIME_PG_MIGRATIONS: string = fileURLToPath(new URL("../migrations/", import.meta.url));

export interface RuntimePgConfig {
  /** For statement-level work outside a unit of work. Called per operation. */
  client: () => Promise<Queryable>;
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitOfWork) => Queryable;
  tables: RuntimePgTables;
  /** Injected so window boundaries and the ledger's day are pinnable in a test. */
  now?: () => Date;
}

export function clockOf(config: { now?: () => Date }): () => Date {
  return config.now ?? (() => new Date());
}
