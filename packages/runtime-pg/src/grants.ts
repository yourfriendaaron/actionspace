// SECURITY: least-privilege grants on the control tables, the search and notifications domains' tables and a domain's files table, `contracts/security.md` "Security-sensitive paths".
/**
 * Least-privilege grants on the control tables, each the minimum this
 * package's statements need, for the app's `role-split.sql` (`DATA-05`); every
 * one is safe to repeat. `invocation` is the connection's role outside a unit
 * (limiter, ledger, idempotency claim/release, rows staged outside a unit);
 * each of `domains` is assumed inside a writing unit (success row, idempotency
 * `complete`), so it can complete a claim but never read a stored response;
 * `drain` alone reads the outbox; `prune` reads only the columns its deletes
 * filter on and `ctid`, the row locator its batches delete by.
 *
 * `searchTableGrants` does the same for the search domain's two tables
 * (`DATA-01`): each domain runtime role gets what `project` and its removals
 * run, by column where a column narrows it, and so reads no card and writes
 * no embedding; the search domain's runtime role reads both tables. The
 * tables' row-level security narrows a domain role further, to the rows of
 * the resource types named for it here. The search domain's role reads every
 * row, and alone holds `SELECT` on the two read views its ranked read goes
 * through. Where the app binds an embedder (`embeddings`) the search role
 * also runs the embedding fill, and gets `UPDATE` on `embedding` and
 * `model_id` alone: it writes no other column of an entry, and no domain
 * role writes those two. Of another domain the search role reads the relationship columns
 * named here and nothing else: the rows its permission check joins
 * (`AUTHZ-11`). It also gets `USAGE` on the schema `pg_trgm` is installed in,
 * since the keyword leg names the extension's operator and function there and
 * a role split closes `public` to `PUBLIC`. Given the app's migration owner,
 * it gives the owner `USAGE` on the schema `vector` is installed in, where a
 * vector index switch names pgvector's operator classes, types and functions:
 * PostgreSQL resolves no name in a schema without it, qualified or not.
 *
 * `notificationTableGrants` does the same for the notifications domain's two
 * tables (`DATA-05a`, `NTF-08`): a staging domain inserts and never reads,
 * and only the drain reads a row's parameters.
 *
 * `filesTableGrants` does the same for a domain's files table (`DATA-23`):
 * its runtime role reads and deletes rows, inserts the eight columns
 * `reserve` names and updates the three columns the state queries write, and
 * its read-only role reads. Where the table is under row-level security, the
 * policy binds both.
 */

import { CHANGE_MARK_TABLES } from "./change-marks.js";
import type { ChangeMarksTables } from "./change-marks.js";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { NOTIFICATIONS_TABLES } from "./notifications.js";
import type { NotificationsTables } from "./notifications.js";
import { checkRelationship } from "./search-query.js";
import { budgetSpendMicroTable, RUNTIME_PG_TABLES, SEARCH_TABLES, spendPolicyTables } from "./types.js";
import type { RuntimePgTables, SearchRelationship, SearchTables } from "./types.js";

export interface ControlTableRoles {
  invocation: string;
  domains: readonly string[];
  drain: string;
  prune: string;
}

export type ControlTables = RuntimePgTables & { audit_outbox: string };

function role(name: string, what: string): string {
  return assertIdentifier(name, `${what} role`);
}

/** Without terminators, in a fixed order. */
export function controlTableGrants(
  roles: ControlTableRoles,
  tables: ControlTables = RUNTIME_PG_TABLES,
): string[] {
  const invocation = role(roles.invocation, "invocation");
  const domains = roles.domains.map((name) => role(name, "domain runtime"));
  const drain = role(roles.drain, "drain");
  const prune = role(roles.prune, "prune");
  const admit = assertTableName(tables.rate_limit_admit, "tables.rate_limit_admit");
  const spend = assertTableName(tables.budget_spend, "tables.budget_spend");
  const micro = assertTableName(budgetSpendMicroTable(tables), "tables.budget_spend_micro");
  const idem = assertTableName(tables.idempotency_key, "tables.idempotency_key");
  const outbox = assertTableName(tables.audit_outbox, "audit outbox table");
  const policyNames = spendPolicyTables(tables);
  const policyCap = assertTableName(policyNames.cap, "tables.spend_policy_cap");
  const policyRevision = assertTableName(policyNames.revision, "tables.spend_policy_revision");

  const everyone = [invocation, ...domains, drain, prune];
  if (new Set(everyone).size !== everyone.length) {
    throw new Error("runtime-pg: control-table roles must be distinct, or one would hold another's grants.");
  }
  const schemas = [...new Set([admit, spend, micro, idem, outbox, policyCap, policyRevision].map((table) => table.split(".")[0]))];

  return [
    ...schemas.flatMap((schema) => everyone.map((to) => `GRANT USAGE ON SCHEMA ${schema} TO ${to}`)),

    `GRANT SELECT, INSERT, DELETE ON TABLE ${admit} TO ${invocation}`,
    `GRANT SELECT, INSERT ON TABLE ${spend} TO ${invocation}`,
    `GRANT UPDATE (amount) ON TABLE ${spend} TO ${invocation}`,
    `GRANT SELECT, INSERT ON TABLE ${micro} TO ${invocation}`,
    `GRANT UPDATE (amount, budget_subject, chat_amount, background_amount) ON TABLE ${micro} TO ${invocation}`,
    `GRANT SELECT ON TABLE ${policyCap} TO ${invocation}`,
    `GRANT SELECT, INSERT, DELETE ON TABLE ${idem} TO ${invocation}`,
    `GRANT UPDATE (intent_hash, claim_token, status, output, unobserved, claimed_at, lease_expires_at, completed_at) ON TABLE ${idem} TO ${invocation}`,
    `GRANT INSERT ON TABLE ${outbox} TO ${invocation}`,

    ...domains.flatMap((to) => [
      `GRANT SELECT (capability, principal_sub, key, claim_token, status) ON TABLE ${idem} TO ${to}`,
      `GRANT UPDATE (status, output, unobserved, completed_at, lease_expires_at) ON TABLE ${idem} TO ${to}`,
      `GRANT INSERT ON TABLE ${outbox} TO ${to}`,
    ]),

    `GRANT SELECT, DELETE ON TABLE ${outbox} TO ${drain}`,
    `GRANT UPDATE (delivered_at, quarantined_at, quarantine_status, quarantine_count, redriven_at, settled_at, settle_reason, settle_correlation_id) ON TABLE ${outbox} TO ${drain}`,
    // The spend feed (`CAP-18`): it reads the ledger, marks what the kernel recorded, and stores the enrolled app's policy.
    `GRANT SELECT ON TABLE ${micro} TO ${drain}`,
    `GRANT UPDATE (reported_amount) ON TABLE ${micro} TO ${drain}`,
    `GRANT SELECT, INSERT, DELETE ON TABLE ${policyCap} TO ${drain}`,
    `GRANT UPDATE (currency, amount) ON TABLE ${policyCap} TO ${drain}`,
    `GRANT SELECT, INSERT ON TABLE ${policyRevision} TO ${drain}`,
    `GRANT UPDATE (revision, confirmed_revision, synced_at) ON TABLE ${policyRevision} TO ${drain}`,

    `GRANT SELECT (admitted_at) ON TABLE ${admit} TO ${prune}`,
    `GRANT DELETE ON TABLE ${admit} TO ${prune}`,
    `GRANT SELECT (window_day) ON TABLE ${spend} TO ${prune}`,
    `GRANT DELETE ON TABLE ${spend} TO ${prune}`,
    `GRANT SELECT (window_day) ON TABLE ${micro} TO ${prune}`,
    `GRANT DELETE ON TABLE ${micro} TO ${prune}`,
    `GRANT SELECT (ctid, status, completed_at, lease_expires_at) ON TABLE ${idem} TO ${prune}`,
    `GRANT DELETE ON TABLE ${idem} TO ${prune}`,
  ];
}

export interface SearchDomainRole {
  /** The domain's runtime role. */
  role: string;
  /** The searchable resource types the domain declares, each `<domain>.<resource>`; the role reaches rows of these alone. */
  resource_types: readonly string[];
}

export interface SearchTableRoles {
  /** The search domain's runtime role. */
  search: string;
  /** Every domain that declares a searchable resource type. */
  domains: readonly SearchDomainRole[];
  /** Every relation the search permission check joins, as `createPgSearch` is given them. */
  relationships?: readonly SearchRelationship[];
  /** The schema `pg_trgm` is installed in, as `keywordLeg` is given it. Default `"public"`; a lowercase identifier. */
  trigramSchema?: string;
  /**
   * Present where the app binds an embedder. The search domain's role then
   * also runs the embedding fill: it gets `UPDATE` on `embedding` and
   * `model_id` and on no other column, and `USAGE` on the schema `vector` is
   * installed in (`vectorSchema`, default `"public"`), whose operator the
   * vector leg names and whose type the fill casts to.
   */
  embeddings?: { vectorSchema?: string };
  /**
   * The app's migration owner, which takes `renderVectorIndexSwitch`'s files.
   * It gets `USAGE` on the schema `vector` is installed in
   * (`embeddings.vectorSchema`, default `"public"`) and no other grant here.
   */
  owner?: string;
}

export interface NotificationTableRoles {
  /** The notifications domain's runtime role: the preference capabilities and the status read. */
  notifications: string;
  /** The notifications domain's read-only role (`DATA-05`): the status columns and preferences, nothing more. */
  reader: string;
  /** Every domain runtime role that stages a notification. */
  domains: readonly string[];
  /** The notification drain's role, the one role reading a row's parameters. */
  drain: string;
  /** The role the batched prune and a subject's erasure run as: the one role deleting a preference. */
  prune: string;
}

/** What the staging call inserts; the status, attempts and outcome are the drain's. */
const NOTIFICATION_STAGED =
  "recipient_sub, kind, staging_capability, origin_sub, principal_sub, correlation_id, record_type, record_id, parameters, idempotency_key, staged_at, expires_at, envelope_id, agent_sub";
/** What the status read and erasure see: no parameters, no origin. */
const NOTIFICATION_STATUS =
  "id, kind, recipient_sub, record_type, record_id, status, attempt_count, staged_at, expires_at, outcome_at";
/** What the drain records on a row. */
const NOTIFICATION_OUTCOME = "status, attempt_count, next_attempt_at, retry_from, outcome_at, refusal_status";

/**
 * `DATA-05a`, `NTF-03`, `NTF-08`. Without terminators, in a fixed order, every
 * one safe to repeat. Each staging domain's runtime role inserts the staging
 * columns and reads nothing of the table, its own rows included; the drain
 * alone reads whole rows, and records outcomes; the notifications domain's
 * role reads the status columns and reads, inserts and updates
 * (`opted_out`, `updated_at`) preferences, deleting none, and its read-only
 * role reads the status columns and preferences, each under the preferences'
 * row-level policy to the caller's own (`NTF-06`); the prune role reads the
 * retention column and `ctid` and deletes, and erases a subject: it reads
 * `recipient_sub` and `user_sub` and deletes their rows.
 */
export function notificationTableGrants(
  roles: NotificationTableRoles,
  tables: NotificationsTables = NOTIFICATIONS_TABLES,
): string[] {
  const notifications = role(roles.notifications, "notifications runtime");
  const reader = role(roles.reader, "notifications read-only");
  const domains = roles.domains.map((name) => role(name, "domain runtime"));
  const drain = role(roles.drain, "notification drain");
  const prune = role(roles.prune, "notification prune");
  const rows = assertTableName(tables.notifications, "tables.notifications");
  const preferences = assertTableName(tables.preferences, "tables.preferences");

  const everyone = [notifications, reader, ...domains, drain, prune];
  if (new Set(everyone).size !== everyone.length) {
    throw new Error("runtime-pg: notification-table roles must be distinct, or one would hold another's grants.");
  }
  const schemas = [...new Set([rows, preferences].map((table) => table.split(".")[0]))];

  return [
    ...schemas.flatMap((schema) => everyone.map((to) => `GRANT USAGE ON SCHEMA ${schema} TO ${to}`)),

    ...domains.map((to) => `GRANT INSERT (${NOTIFICATION_STAGED}) ON TABLE ${rows} TO ${to}`),

    `GRANT SELECT (${NOTIFICATION_STATUS}) ON TABLE ${rows} TO ${notifications}`,
    `GRANT SELECT, INSERT ON TABLE ${preferences} TO ${notifications}`,
    `GRANT UPDATE (opted_out, updated_at) ON TABLE ${preferences} TO ${notifications}`,

    `GRANT SELECT (${NOTIFICATION_STATUS}) ON TABLE ${rows} TO ${reader}`,
    `GRANT SELECT ON TABLE ${preferences} TO ${reader}`,

    `GRANT SELECT ON TABLE ${rows} TO ${drain}`,
    `GRANT UPDATE (${NOTIFICATION_OUTCOME}) ON TABLE ${rows} TO ${drain}`,
    `GRANT SELECT ON TABLE ${preferences} TO ${drain}`,

    `GRANT SELECT (ctid, outcome_at, recipient_sub) ON TABLE ${rows} TO ${prune}`,
    `GRANT DELETE ON TABLE ${rows} TO ${prune}`,
    `GRANT SELECT (user_sub) ON TABLE ${preferences} TO ${prune}`,
    `GRANT DELETE ON TABLE ${preferences} TO ${prune}`,
  ];
}

/** The columns `project` locates a record's entries by; none holds a record's text. */
const ENTRY_LOCATOR = "id, resource_type, row_id, chunk";
const ENTRY_CONTENT =
  "governing_resource_type, governing_resource_id, data_class, title, card_text, render_data, deep_link, source_updated_at";
/** Interpolated as a literal, so held to names that need no quoting. */
const RESOURCE_TYPE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

/**
 * Without terminators, in a fixed order: the grants, then the statements that
 * make the resource-type owner table say exactly what `roles.domains` says.
 * Every statement is safe to repeat, and the migration owner runs them all.
 */
export function searchTableGrants(roles: SearchTableRoles, tables: SearchTables = SEARCH_TABLES): string[] {
  const search = role(roles.search, "search runtime");
  const domains = roles.domains.map((domain) => role(domain.role, "domain runtime"));
  const entries = assertTableName(tables.search_entries, "tables.search_entries");
  const keys = assertTableName(tables.shared_keys, "tables.shared_keys");
  const types = assertTableName(tables.resource_types, "tables.resource_types");
  const entriesRead = assertTableName(tables.search_entries_read, "tables.search_entries_read");
  const keysRead = assertTableName(tables.shared_keys_read, "tables.shared_keys_read");

  const everyone = [search, ...domains];
  const owner = roles.owner === undefined ? undefined : role(roles.owner, "migration owner");
  const named = owner === undefined ? everyone : [...everyone, owner];
  if (new Set(named).size !== named.length) {
    throw new Error("runtime-pg: search-table roles must be distinct, or one would hold another's grants.");
  }
  const owned = roles.domains.flatMap((domain) =>
    domain.resource_types.map((type): [string, string] => {
      if (typeof type !== "string" || !RESOURCE_TYPE.test(type)) {
        throw new Error(`runtime-pg: resource type "${String(type)}" is not a lowercase <domain>.<resource> name.`);
      }
      return [type, domain.role];
    }),
  );
  if (new Set(owned.map(([type]) => type)).size !== owned.length) {
    throw new Error("runtime-pg: a searchable resource type has one owning role; one is named twice.");
  }
  const schemas = [...new Set([entries, keys, types, entriesRead, keysRead].map((table) => table.split(".")[0]))];
  // The columns of each relationship table, across every relation read from it.
  const related = new Map<string, Set<string>>();
  for (const source of roles.relationships ?? []) {
    const relation = checkRelationship(source);
    const columns = related.get(relation.table) ?? new Set<string>();
    for (const column of relation.columns) columns.add(column);
    related.set(relation.table, columns);
  }
  const relatedSchemas = [...new Set([...related.keys()].map((table) => table.split(".")[0] ?? ""))].filter(
    (schema) => !schemas.includes(schema),
  );
  const trigram = assertIdentifier(roles.trigramSchema ?? "public", "trigram schema");
  // Once: the search role already holds USAGE where the extension shares a schema named above.
  const trigramSchemas = schemas.includes(trigram) || relatedSchemas.includes(trigram) ? [] : [trigram];
  const vector = roles.embeddings === undefined ? undefined : assertIdentifier(roles.embeddings.vectorSchema ?? "public", "vector schema");
  const vectorSchemas =
    vector === undefined || [...schemas, ...relatedSchemas, ...trigramSchemas].includes(vector) ? [] : [vector];
  // The owner owns the search schemas; the extension's schema it reaches by this grant alone.
  const ownerVector = vector ?? "public";
  const ownerSchemas = owner === undefined || schemas.includes(ownerVector) ? [] : [ownerVector];

  return [
    ...schemas.flatMap((schema) => everyone.map((to) => `GRANT USAGE ON SCHEMA ${schema} TO ${to}`)),
    ...relatedSchemas.map((schema) => `GRANT USAGE ON SCHEMA ${schema} TO ${search}`),
    // The keyword leg resolves pg_trgm's operator and function by schema; USAGE there grants no table.
    ...trigramSchemas.map((schema) => `GRANT USAGE ON SCHEMA ${schema} TO ${search}`),
    // The vector leg resolves pgvector's operator and type by schema, and the fill casts to the type.
    ...vectorSchemas.map((schema) => `GRANT USAGE ON SCHEMA ${schema} TO ${search}`),
    // A vector index switch, run as the owner, names pgvector's operator classes, types and functions by schema.
    ...ownerSchemas.map((schema) => `GRANT USAGE ON SCHEMA ${schema} TO ${owner}`),
    ...[...related].map(
      ([table, columns]) => `GRANT SELECT (${[...columns].join(", ")}) ON TABLE ${table} TO ${search}`,
    ),

    // Every policy on the two tables asks the owner table, so every role that reads them may; each sees its own rows of it.
    // A domain role's is by column: the search domain's role alone holds a whole-table SELECT in its schema (`DATA-05a`).
    `GRANT SELECT ON TABLE ${types} TO ${search}`,
    ...domains.map((to) => `GRANT SELECT (resource_type, owner_role) ON TABLE ${types} TO ${to}`),
    `GRANT SELECT ON TABLE ${entries} TO ${search}`,
    `GRANT SELECT ON TABLE ${keys} TO ${search}`,
    `GRANT SELECT ON TABLE ${entriesRead} TO ${search}`,
    `GRANT SELECT ON TABLE ${keysRead} TO ${search}`,
    // The embedding fill: two columns, and the row-level security admits the role that holds this grant.
    ...(vector === undefined ? [] : [`GRANT UPDATE (embedding, model_id) ON TABLE ${entries} TO ${search}`]),

    ...domains.flatMap((to) => [
      `GRANT SELECT (${ENTRY_LOCATOR}) ON TABLE ${entries} TO ${to}`,
      `GRANT INSERT (resource_type, row_id, chunk, ${ENTRY_CONTENT}) ON TABLE ${entries} TO ${to}`,
      `GRANT UPDATE (${ENTRY_CONTENT}, deleted_at) ON TABLE ${entries} TO ${to}`,
      `GRANT DELETE ON TABLE ${entries} TO ${to}`,
      `GRANT SELECT (search_entry_id) ON TABLE ${keys} TO ${to}`,
      `GRANT INSERT, DELETE ON TABLE ${keys} TO ${to}`,
    ]),

    owned.length === 0
      ? `DELETE FROM ${types}`
      : `DELETE FROM ${types} WHERE resource_type NOT IN (${owned.map(([type]) => `'${type}'`).join(", ")})`,
    ...owned.map(
      ([type, owner]) =>
        `INSERT INTO ${types} (resource_type, owner_role) VALUES ('${type}', '${owner}') ON CONFLICT (resource_type) DO UPDATE SET owner_role = EXCLUDED.owner_role`,
    ),
  ];
}

export interface FilesTableRoles {
  /** The owning domain's runtime role. */
  runtime: string;
  /** The domain's read-only role, where the app grants it the table. */
  read_only?: string;
}

/** Without terminators, in a fixed order; every statement is safe to repeat. `table` as `filesTable(schema)` names it. */
export function filesTableGrants(roles: FilesTableRoles, table: string): string[] {
  const files = assertTableName(table, "files table");
  const runtime = role(roles.runtime, "domain runtime");
  const readOnly = roles.read_only === undefined ? undefined : role(roles.read_only, "domain read-only");
  if (readOnly === runtime) throw new Error("runtime-pg: files-table roles must be distinct, or one would hold another's grants.");
  const schema = files.split(".")[0];
  const everyone = readOnly === undefined ? [runtime] : [runtime, readOnly];
  return [
    ...everyone.map((to) => `GRANT USAGE ON SCHEMA ${schema} TO ${to}`),
    `GRANT SELECT, DELETE ON TABLE ${files} TO ${runtime}`,
    // `reserve` alone inserts, and `state` takes the table's default: a row is never inserted ready.
    `GRANT INSERT (id, governing_resource_type, governing_resource_id, object_key, declared_content_type, byte_size, filename, data_class) ON TABLE ${files} TO ${runtime}`,
    // `updated_at` is the trigger's to write.
    `GRANT UPDATE (state, sniffed_content_type, deleted_at) ON TABLE ${files} TO ${runtime}`,
    ...(readOnly === undefined ? [] : [`GRANT SELECT ON TABLE ${files} TO ${readOnly}`]),
  ];
}

export interface UploadTicketsTableRoles {
  /** The runtime role of the domain that takes files in: the issue, the upload route, the resolve and the prune run as it. */
  runtime: string;
}

/**
 * `SEC-29`, `MCP-33`. Without terminators, in a fixed order; every statement
 * is safe to repeat. `table` as `uploadTicketsTable(schema)` names it. The
 * runtime role inserts a row whole, moves only its state columns and deletes
 * what the prune deletes; `created_at` is the table's.
 */
export function uploadTicketsTableGrants(roles: UploadTicketsTableRoles, table: string): string[] {
  const tickets = assertTableName(table, "upload tickets table");
  const runtime = role(roles.runtime, "domain runtime");
  const schema = tickets.split(".")[0];
  return [
    `GRANT USAGE ON SCHEMA ${schema} TO ${runtime}`,
    `GRANT SELECT, DELETE ON TABLE ${tickets} TO ${runtime}`,
    `GRANT INSERT (id, ticket_hash, principal, owner, kind, file_name, media_type, size_bytes, sha256, state, expires_at, stored_id, content_type, uploaded_at, attached_at) ON TABLE ${tickets} TO ${runtime}`,
    `GRANT UPDATE (state, stored_id, content_type, uploaded_at, attached_at) ON TABLE ${tickets} TO ${runtime}`,
  ];
}

export interface InteractionsTableRoles {
  /** The runtime role of the domain whose agent asks: the tools, the action path and the prune run as it. */
  runtime: string;
}

/**
 * `MCP-35`. Without terminators, in a fixed order; every statement is safe
 * to repeat. `table` as `interactionsTable(schema)` names it. The runtime
 * role inserts a row whole, moves only its state and answer columns and
 * deletes what the prune deletes; a spec and its subject are
 * never rewritten.
 */
export function interactionsTableGrants(roles: InteractionsTableRoles, table: string): string[] {
  const interactions = assertTableName(table, "interactions table");
  const runtime = role(roles.runtime, "domain runtime");
  const schema = interactions.split(".")[0];
  return [
    `GRANT USAGE ON SCHEMA ${schema} TO ${runtime}`,
    `GRANT SELECT, DELETE ON TABLE ${interactions} TO ${runtime}`,
    `GRANT INSERT (id, subject, context_id, tool, spec, state, issued_at, expires_at, answered_at, answer) ON TABLE ${interactions} TO ${runtime}`,
    `GRANT UPDATE (state, answered_at, answer) ON TABLE ${interactions} TO ${runtime}`,
  ];
}

export interface ChangeMarkTableRoles {
  /** Every domain runtime role whose writes leave a mark. */
  writers: readonly string[];
  /** The changes domain's runtime role, which runs the change read. */
  reader: string;
  /** The role the batched prune runs as. */
  prune: string;
}

/**
 * `DATA-05a`, `DATA-14`. Without terminators, in a fixed order, every statement
 * safe to repeat. A writer inserts the resource type alone, and takes the id
 * sequence's next value; the reader reads the columns the cursor query filters
 * on and the watermark; the prune role reads the columns and `ctid` its
 * batches delete by, deletes marks, and raises the watermark. The migration
 * owner owns both tables; no role holds more than this.
 */
export function changeMarksTableGrants(
  roles: ChangeMarkTableRoles,
  tables: Pick<ChangeMarksTables, "change_marks" | "change_mark_watermark"> = CHANGE_MARK_TABLES,
): string[] {
  const writers = roles.writers.map((name) => role(name, "domain runtime"));
  const reader = role(roles.reader, "change read");
  const prune = role(roles.prune, "change-mark prune");
  const marks = assertTableName(tables.change_marks, "tables.change_marks");
  const watermark = assertTableName(tables.change_mark_watermark, "tables.change_mark_watermark");

  const everyone = [reader, prune, ...writers];
  if (new Set(everyone).size !== everyone.length) {
    throw new Error("runtime-pg: change-mark roles must be distinct, or one would hold another's grants.");
  }
  const [schema, table] = marks.split(".") as [string, string];
  const sequence = assertTableName(`${schema}.${table}_id_seq`, "change-mark id sequence");
  const schemas = [...new Set([marks, watermark].map((name) => name.split(".")[0] as string))];

  return [
    ...schemas.flatMap((name) => everyone.map((to) => `GRANT USAGE ON SCHEMA ${name} TO ${to}`)),

    ...writers.flatMap((to) => [
      `GRANT USAGE ON SEQUENCE ${sequence} TO ${to}`,
      `GRANT INSERT (resource_type) ON TABLE ${marks} TO ${to}`,
    ]),

    `GRANT SELECT (resource_type, xid) ON TABLE ${marks} TO ${reader}`,
    `GRANT SELECT (pruned_below) ON TABLE ${watermark} TO ${reader}`,

    `GRANT SELECT (ctid, at, xid) ON TABLE ${marks} TO ${prune}`,
    `GRANT DELETE ON TABLE ${marks} TO ${prune}`,
    `GRANT SELECT (pruned_below), UPDATE (pruned_below) ON TABLE ${watermark} TO ${prune}`,
  ];
}
