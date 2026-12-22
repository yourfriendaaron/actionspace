/**
 * Reads an app's `role-split.sql` with its migrations and holds the grants to
 * `DATA-05a` (each table granted by name; no role but the one owner with more
 * than DML, a second domain schema or a table, the search, notification and change-mark grants aside; a
 * runtime and a read-only role per domain), `DATA-01a` (a schema per registry domain; no foreign key
 * across schemas) and `AUD-02a` (nothing beyond `SELECT` and `INSERT` on an
 * audit table, but the one pruning role's `DELETE`).
 *
 * The files are read in the order the runner applies them: the migrations,
 * then `role-split.sql`. A `REVOKE` takes back what an earlier statement
 * granted, so the verdict is on the end state. A table is keyed by schema and
 * name, an unqualified one resolved through the file's search path (`readSql`). A role's reach is its own grants,
 * `PUBLIC`'s, and those of every role it is a member of and inherits from
 * (`WITH INHERIT FALSE` and `NOINHERIT` do not inherit).
 *
 * The owner is the one role the files make owner of a schema or table. It may
 * be granted anything, and it is no domain's runtime or read-only role. Two
 * owners are a finding, and then neither is exempt.
 *
 * The schemas a role is held to one of are those the migrations create tables
 * in and those the registry's domains name. A registry domain always counts.
 * A control schema is one `controlSchemas` names, or one no domain holds whose
 * created tables are all runtime-pg's control tables, and is not counted; a
 * control table in one is exempt by table. A domain's table under a control
 * table's name is counted. A schema no file here creates a table in is not
 * counted. Counting is for the one-schema rule alone: every table a role
 * other than the owner is granted, created here or not, is held to DML and no
 * grant to `PUBLIC`, and every schema a grant names, and every database, to
 * no `CREATE` but the owner's, `PUBLIC`'s included, and every database to no owner
 * but the migration owner. A role granted `budget_spend`
 * in a schema no domain holds is a finding unless it holds the same grants on
 * `budget_spend_micro` there, as `controlTableGrants` renders them: the
 * ledger's statements for that role run on both. Likewise a role granted
 * `UPDATE (amount)` on `budget_spend_micro` (the ledger's writer) holds the
 * owner columns and `SELECT` on `spend_policy_cap`, and one granted
 * `UPDATE (delivered_at)` on `audit_outbox` (the drain) holds the spend
 * feed's grants on the ledger and the policy tables, in the same schema; a
 * domain's own schema (the kernel's) is not held to them. No role but the
 * owner holds `UPDATE` on the whole of a control table
 * (`CONTROL_UPDATE_COLUMNS`: `budget_spend`, `budget_spend_micro`,
 * `idempotency_key`, `audit_outbox`, `effect_intent`, `spend_policy_cap`,
 * `spend_policy_revision`), in any schema, nor `UPDATE` on the
 * whole of `kernel.notifications` or `kernel.preferences` or `INSERT` on the
 * whole of `kernel.notifications`: they are granted by column, and the role
 * split re-runs after every migration, so a whole-table grant there undoes a
 * migration's revoke (kernel 0022) on every deploy.
 *
 * The search domain is the registry domain named `search`, and its schema is
 * the one second schema a role may reach. A grant is kept as whole-table or
 * column-level, because a whole-table `SELECT` on a search table reads every
 * row of it. So does any privilege, column-level included, on a view in the
 * search schema, which reads as its owner: a view is what a `CREATE VIEW`
 * names, and any name granted on there that no migration creates as a table.
 * Three roles reach the search schema and another:
 * - A domain's runtime role: it holds more than `SELECT` in one other schema,
 *   a registry domain's, no whole-table `SELECT` on a search table and
 *   nothing on a search view, so `INSERT`, `UPDATE`, `DELETE` and column
 *   `SELECT` on the tables. One role per domain does.
 * - The search runtime role, the one `searchRuntimeRole` names: outside the
 *   search schema it holds `SELECT` alone, on tables `relationshipTables`
 *   lists, in any number of domains.
 * - A login that holds no table grant of its own and inherits one of those.
 * Each is a role of its own domain alone when a domain's two roles are
 * counted. Any other reach across the search schema is a finding, a role's
 * own grants, `PUBLIC`'s and its memberships' together: a whole-table `SELECT`
 * on a search table or a grant on a search view beside a grant in another
 * schema, a role that holds
 * `SELECT` alone in its domain, a schema that is no registry domain's, a
 * third schema, more than `SELECT` or an unlisted table for the search
 * runtime role. Without a search domain no role reaches a second schema.
 * `searchRuntimeRole` is refused where the registry names no search domain or
 * no file names the role; a `relationshipTables` entry is refused where the
 * registry names no search domain, no migration creates it as a table of
 * another registry domain, or it is an audit table.
 *
 * The notifications domain is the registry domain named `notifications`, and
 * its `notifications` table is the one table of it a role of another domain
 * reaches: a role with more than `SELECT` in another registry domain's schema
 * may hold `INSERT` on the staging columns runtime-pg's
 * `notificationTableGrants` names, by column, and nothing else in the
 * notifications schema, own or inherited; a role that only reads and deletes
 * in every other domain it reaches, a job's prune role, may hold instead the
 * notifications prune's grants, `DELETE` and `SELECT (ctid, outcome_at,
 * recipient_sub)` on the notifications table and `DELETE` and
 * `SELECT (user_sub)` on the preferences, and no write there, the staging
 * `INSERT` included. Such a role is not counted among the notifications
 * domain's roles. One role with grants of its own reads the
 * notifications table beyond its status columns and the prune's `ctid`, whole
 * or by column, the drain's; a second is a finding (`NTF-08`). The
 * preferences' row-level policy reads every row for a role that holds
 * `UPDATE` on the notifications table's `status` or `DELETE` on the
 * preferences, so a role other than that reader holding the first, a second
 * role holding the second, a holder of either also inserting or updating a
 * preference, or one role holding both, is a finding (`NTF-06`); so is a
 * second role holding `DELETE` on the notifications table, the prune's.
 * These `NTF-08` and `NTF-06` checks hold the notifications tables alike
 * where the registry names no notifications domain, as for an app whose
 * capabilities name none: they hold the one schema, under any name and
 * whether `controlSchemas` names it or not, that the files create or grant
 * both a `notifications` and a `preferences` table in. It is refused as
 * undecided (`unreadable`) when two schemas hold that pair, when the
 * registry names the notifications domain and another schema holds the
 * pair, or when a control schema other than the held one holds one table of
 * the pair alone; a domain schema with a table of either name of its own is
 * not. In a control schema the staging rule does not apply, and a role that holds
 * `DELETE` in that schema beside a write in a registry domain, reading and
 * deleting alone elsewhere, is held to the prune's grants there as above.
 *
 * The changes domain is the registry domain named `changes`, the change
 * read's, and its `change_marks` table is the one table of it a role of
 * another domain reaches: a role with more than `SELECT` in another registry
 * domain's schema may hold `INSERT (resource_type)` on it, as runtime-pg's
 * `changeMarksTableGrants` renders it for a writer, and nothing else in the
 * changes schema, own or inherited. Such a role is not counted among the
 * changes domain's roles, whose tables only the change read's role and the
 * prune's read (`CAP-29`).
 *
 * An audit table is one named in `auditTables`, or named `audit`, `audit_log`,
 * `audit_logs`, `audit_entry`, `audit_entries`, `audit_event` or
 * `audit_events`, or a partition of one. One role holds its `DELETE`; a member
 * of that role, inheriting or not, that holds any grant of its own is a
 * second. A login with no grant that is only a member is the pruning job's.
 * Where `auditOwed` is set (the kernel) and none is found, the check refuses,
 * as it does an `auditTables` entry no file names.
 *
 * A dollar-quoted body is read without its comments and, unless it runs
 * `EXECUTE`, without its literals: a foreign key it adds is held as any other.
 *
 * It refuses, naming the file, what it cannot decide: a missing file, one with
 * no `GRANT`, a `GRANT` or `REVOKE` it cannot parse, a grantee such as
 * `CURRENT_USER`, a database owner it cannot read, a `DO` with a
 * single-quoted body, and a dollar-quoted body that grants,
 * revokes, changes an owner, a policy or row-level security, creates a
 * materialized view, or names `SUPERUSER` or `BYPASSRLS`.
 *
 * Left to `checkRoleSplitReach`: `REPLICATION`, the server file and program
 * roles, `WITH GRANT OPTION`, `session_replication_role`, a second domain
 * reached by `SET ROLE` alone, and an audit table renamed or inherited from.
 *
 * Not seen: a `SECURITY DEFINER` function or a view that writes for its
 * caller, a view outside the search schema that selects from a search table, a role renamed after its grant, a search path a role or a database sets,
 * `REASSIGN OWNED BY`, what a `CREATEROLE` role grants itself, a table whose
 * owner no file states, a grant made outside these files, an audit table
 * under another name that `auditTables` does not list, whether a table
 * `relationshipTables` lists holds relationships, whether the role
 * `searchRuntimeRole` names is the one the search capability runs as, whether
 * the one whole reader of the notifications table is the drain's role, and
 * which login the host hands the app.
 */

import type { Check } from "./check.js";
import { cite } from "./cite.js";
import type { MigrationSource } from "./migrations.js";
import { PUBLIC, ROLE_SPLIT_FILE, columnReach, domainSchema, nameOf, ownersOf, readSql, rolesOf, rolesReached, rowsWithoutDomain, schemaOf, sqlFiles, sqlOf, tableReach, undecidedFindings } from "./sql-model.js";
import { MIGRATION_DIRECTORIES } from "./migration-files.js";
import { createTable, parseSql } from "./sql.js";
import type { RoleSplitOwn, SqlModel } from "./sql-model.js";

export { ROLE_SPLIT_FILE, readSql, registryDomains } from "./sql-model.js";
export type { SqlModel } from "./sql-model.js";

const DML = ["SELECT", "INSERT", "UPDATE", "DELETE"];
/** runtime-pg's control tables, by their default names. */
const CONTROL_TABLES = [
  "rate_limit_admit", "budget_spend", "budget_spend_micro", "spend_policy_cap", "spend_policy_revision",
  "idempotency_key", "audit_outbox", "job_subject_lease", "effect_intent",
];
/** The columns `controlTableGrants` and `effectIntentGrants` grant UPDATE on, every role's together: no role is granted UPDATE on a control table whole. */
export const CONTROL_UPDATE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  budget_spend: ["amount"],
  budget_spend_micro: ["amount", "budget_subject", "chat_amount", "background_amount", "reported_amount"],
  spend_policy_cap: ["currency", "amount"],
  spend_policy_revision: ["revision", "confirmed_revision", "synced_at"],
  idempotency_key: ["intent_hash", "claim_token", "status", "output", "unobserved", "claimed_at", "lease_expires_at", "completed_at"],
  audit_outbox: ["delivered_at", "quarantined_at", "quarantine_status", "quarantine_count", "redriven_at", "settled_at", "settle_reason", "settle_correlation_id"],
  effect_intent: ["outcome", "result", "refusal", "recorded_at", "capability", "correlation_id", "kept_at", "reconcile_until", "next_ask_at"],
};
/** The kernel's own tables kernel 0022 revokes whole-table grants on, each privilege with the columns the kernel's role split grants it on. */
const KERNEL_BY_COLUMN: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  "kernel.notifications": {
    UPDATE: ["status", "attempt_count", "next_attempt_at", "retry_from", "outcome_at", "refusal_status"],
    INSERT: ["recipient_sub", "kind", "staging_capability", "origin_sub", "principal_sub", "correlation_id", "record_type", "record_id", "parameters", "idempotency_key", "staged_at", "expires_at", "envelope_id", "agent_sub"],
  },
  "kernel.preferences": { UPDATE: ["opted_out", "updated_at"] },
};
const CONTROL_COMPANIONS: readonly (readonly [string, string])[] = [["budget_spend", "budget_spend_micro"]];
/** A grant that marks a role's part in runtime-pg, and what `controlTableGrants` renders with it for that part, in the marking table's schema. */
const CONTROL_OWED: readonly { table: string; privilege: string; column: string; owes: readonly { table: string; privilege: string; columns?: readonly string[] }[] }[] = [
  // The ledger's writer books a spend's owner and reads the stored caps (`CAP-18d`).
  {
    table: "budget_spend_micro", privilege: "UPDATE", column: "amount",
    owes: [
      { table: "budget_spend_micro", privilege: "UPDATE", columns: ["budget_subject", "chat_amount", "background_amount"] },
      { table: "spend_policy_cap", privilege: "SELECT" },
    ],
  },
  // The audit drain also runs the spend feed: it reads the ledger, marks what the kernel recorded and stores the policy.
  {
    table: "audit_outbox", privilege: "UPDATE", column: "delivered_at",
    owes: [
      { table: "budget_spend_micro", privilege: "SELECT" },
      { table: "budget_spend_micro", privilege: "UPDATE", columns: ["reported_amount"] },
      ...["SELECT", "INSERT", "DELETE"].map((privilege) => ({ table: "spend_policy_cap", privilege })),
      { table: "spend_policy_cap", privilege: "UPDATE", columns: ["currency", "amount"] },
      ...["SELECT", "INSERT"].map((privilege) => ({ table: "spend_policy_revision", privilege })),
      { table: "spend_policy_revision", privilege: "UPDATE", columns: ["revision", "confirmed_revision", "synced_at"] },
    ],
  },
];
const AUDIT_TABLES = ["audit", "audit_log", "audit_logs", "audit_entry", "audit_entries", "audit_event", "audit_events"];
/** A role as a finding names it. */
const shown = (role: string): string => (role === PUBLIC ? "PUBLIC" : role);
/** The registry domain whose schema holds the search tables. */
const SEARCH_DOMAIN = "search";
/** The registry domain whose schema holds the notifications table, and that table's name in it. */
const NOTIFICATIONS_DOMAIN = "notifications";
const NOTIFICATIONS_TABLE = "notifications";
/** The columns a staging domain's runtime role inserts, as runtime-pg's `notificationTableGrants` renders them. */
const NOTIFICATION_STAGED = [
  "recipient_sub", "kind", "staging_capability", "origin_sub", "principal_sub", "correlation_id",
  "record_type", "record_id", "parameters", "idempotency_key", "staged_at", "expires_at", "envelope_id", "agent_sub",
];
/** The columns of the notifications table a role other than the drain's reads: the status columns `notificationTableGrants` renders, and the prune's `ctid`. */
const NOTIFICATION_STATUS = [
  "id", "kind", "recipient_sub", "record_type", "record_id", "status", "attempt_count", "staged_at", "expires_at", "outcome_at", "ctid",
];
/** The columns the notifications prune role reads on the notifications table and on the preferences, as runtime-pg's `notificationTableGrants` renders them. */
const NOTIFICATION_PRUNED = ["ctid", "outcome_at", "recipient_sub"];
const PREFERENCE_PRUNED = ["user_sub"];
/** The registry domain whose schema holds the change marks, and the marks table's name in it (`CAP-29`). */
const CHANGES_DOMAIN = "changes";
const CHANGE_MARKS_TABLE = "change_marks";
/** The one column a writing domain's runtime role inserts, as runtime-pg's `changeMarksTableGrants` renders it. */
const CHANGE_MARKED = ["resource_type"];
/** PostgreSQL's predefined roles that reach every table. */
const WIDE_ROLES = ["pg_read_all_data", "pg_write_all_data", "pg_maintain"];


export type RoleSplitFindingKind =
  | "unreadable"
  | "wide_grant"
  | "two_schemas"
  | "beyond_dml"
  | "owner"
  | "control_schema_domain"
  | "control_companion_missing"
  | "control_update_whole"
  | "domain_role_missing"
  | "domain_schema_missing"
  | "cross_schema_fk"
  | "audit_mutable"
  | "audit_delete"
  | "audit_table_unknown"
  | "relationship_table_unknown"
  | "search_role_unknown"
  | "notification_reader"
  | "preference_bypass";

export interface RoleSplitFinding {
  kind: RoleSplitFindingKind;
  /** The sub-rule the finding cites. */
  rule: "DATA-05a" | "DATA-01a" | "AUD-02a";
  /** `[rule]`. */
  rules: string[];
  file: string;
  message: string;
}

export interface RoleSplitInput {
  /** `role-split.sql`; absent where the app has none. */
  roleSplit?: MigrationSource | undefined;
  /** Where the file belongs, for the finding that it is absent. */
  expected?: string;
  /** The numbered migrations, in filename order. */
  migrations: readonly MigrationSource[];
  /** `readSql` over `migrations` and `roleSplit`, where the caller built it for another check too; built here when absent. */
  model?: SqlModel;
  /** The registry's domains (`registryDomains`). */
  domains: readonly string[];
  /** Audit tables whose name does not say so, as `schema.table`. */
  auditTables?: readonly string[];
  /** Schemas holding control tables under names of the app's own. */
  controlSchemas?: readonly string[];
  /** The tables of other domains the search runtime role reads, as `schema.table`. */
  relationshipTables?: readonly string[];
  /** The search domain's runtime role, the one role that reads a relationship table. */
  searchRuntimeRole?: string | undefined;
  /** The kernel: an audit table must be found. */
  auditOwed?: boolean;
}

export interface RoleSplitVerdict {
  ok: boolean;
  findings: RoleSplitFinding[];
  report: string;
}


/** Every table the files create, alter or grant on. */
const tablesOf = (model: SqlModel): Set<string> => new Set([...model.tables.keys(), ...[...model.tableGrants.values()].flatMap((held) => [...held.keys()])]);

/** A table key `named` lists, whole or by its name, or whose name says it is an audit table. */
export const isAuditName = (key: string, named: readonly string[]): boolean => named.includes(key) || named.includes(nameOf(key)) || AUDIT_TABLES.includes(nameOf(key));

/** The audit tables: those `named`, those whose name says so, and every partition of one. */
export function auditTablesOf(model: SqlModel, named: readonly string[]): Set<string> {
  const audit = new Set([...tablesOf(model)].filter((key) => isAuditName(key, named)));
  for (let grown = true; grown; ) {
    grown = false;
    for (const [key, table] of model.tables) {
      if (table.partitionOf !== undefined && audit.has(table.partitionOf) && !audit.has(key)) {
        audit.add(key);
        grown = true;
      }
    }
  }
  return audit;
}

/** The registry domains' schemas, runtime-pg's control tables and the schemas that hold nothing else. */
export function schemasOf(
  model: SqlModel,
  input: Pick<RoleSplitInput, "domains" | "controlSchemas">,
): { domainSchemas: Set<string>; controlTables: Set<string>; controlSchemas: Set<string> } {
  const created = [...model.tables.entries()].filter(([, table]) => table.file !== undefined);
  // The schemas a role is held to one of. A registry domain always counts; a control schema's control tables are exempt by table.
  const domainSchemas = new Set(input.domains.flatMap((domain) => [domain, domainSchema(domain)]));
  const controlTables = new Set(created.filter(([, table]) => CONTROL_TABLES.includes(table.name)).map(([key]) => key));
  // A control schema: one `controlSchemas` names, or one no registry domain holds whose created tables are all runtime-pg's control tables.
  const controlSchemas = new Set<string>(input.controlSchemas ?? []);
  for (const schema of new Set(created.map(([, table]) => table.schema))) {
    const tables = created.filter(([, table]) => table.schema === schema);
    if (!domainSchemas.has(schema) && tables.length > 0 && tables.every(([key]) => controlTables.has(key))) controlSchemas.add(schema);
  }
  return { domainSchemas, controlTables, controlSchemas };
}

export function checkRoleSplit(input: RoleSplitInput): RoleSplitVerdict {
  const findings: RoleSplitFinding[] = [];
  const add = (kind: RoleSplitFindingKind, rule: RoleSplitFinding["rule"], file: string, text: string): void => {
    findings.push({ kind, rule, rules: [rule], file, message: `${file}: ${text} (${cite(rule)})` });
  };
  const file = input.roleSplit?.file ?? input.expected ?? ROLE_SPLIT_FILE;
  const model = input.model ?? readSql([...input.migrations, ...(input.roleSplit === undefined ? [] : [input.roleSplit])]);
  const created = [...model.tables.entries()].filter(([, table]) => table.file !== undefined);

  // DATA-01a: a schema per domain, no foreign key across schemas.
  for (const domain of input.domains) {
    const schema = domainSchema(domain);
    const held = [domain, schema].some((name) => model.schemas.has(name) || created.some(([, table]) => table.schema === name));
    if (!held) {
      add("domain_schema_missing", "DATA-01a", input.migrations[0]?.file ?? file, `the registry names the domain "${domain}" and no migration creates the schema ${schema}; a domain's tables sit in its own schema`);
    }
  }
  for (const fk of model.foreignKeys) {
    if (schemaOf(fk.to) !== schemaOf(fk.from)) {
      add("cross_schema_fk", "DATA-01a", fk.file, `${fk.from} holds a foreign key to ${fk.to}, in another schema; a domain reaches another through its capability, never its tables`);
    }
  }

  if (input.roleSplit === undefined) {
    add("unreadable", "DATA-05a", file, "the file is not there, so no grant can be read; the roles and grants live in it, beside the numbered migrations");
    return verdict(findings);
  }
  if ((model.grantStatements.get(file) ?? 0) === 0) {
    add("unreadable", "DATA-05a", file, "the file holds no GRANT a parse can read; a parse that reads nothing is not a pass");
    return verdict(findings);
  }
  for (const entry of undecidedFindings(model, "DATA-05a")) findings.push({ kind: "unreadable", rule: "DATA-05a", ...entry });
  for (const { file: where, what } of model.wide) {
    add("wide_grant", "DATA-05a", where, `the file ${what}, which hands a role tables outside its contract; grant each table by name`);
  }

  for (const entry of model.memberships.filter((membership) => WIDE_ROLES.includes(membership.of))) {
    add("wide_grant", "DATA-05a", file, `the role ${shown(entry.member)} is a member of ${entry.of}, which reaches every table; grant each table by name`);
  }

  const { domainSchemas, controlTables, controlSchemas } = schemasOf(model, input);
  for (const schema of controlSchemas) {
    if (domainSchemas.has(schema)) add("control_schema_domain", "DATA-05a", file, `the controlSchemas option names ${schema}, which is a registry domain; a domain's schema is always held to the rule`);
  }
  // DATA-05a: a role granted a control table holds what controlTableGrants renders on its companion, which every statement of that role also reaches.
  const ownGrants = (role: string, key: string): { whole: Set<string>; columns: Map<string, Set<string>> } => ({
    whole: model.wholeTableGrants.get(role)?.get(key) ?? new Set<string>(),
    columns: model.columnGrants.get(role)?.get(key) ?? new Map<string, Set<string>>(),
  });
  for (const role of rolesOf(model)) {
    const keys = new Set([...(model.wholeTableGrants.get(role)?.keys() ?? []), ...(model.columnGrants.get(role)?.keys() ?? [])]);
    for (const key of keys) {
      const companion = CONTROL_COMPANIONS.find(([table]) => table === nameOf(key))?.[1];
      if (companion === undefined || domainSchemas.has(schemaOf(key))) continue;
      const to = `${schemaOf(key)}.${companion}`;
      const held = ownGrants(role, key);
      const owed = ownGrants(role, to);
      const missing = [
        ...[...held.whole].filter((privilege) => !owed.whole.has(privilege)),
        ...[...held.columns].flatMap(([privilege, columns]) => {
          if (owed.whole.has(privilege)) return [];
          const lacking = [...columns].filter((column) => !(owed.columns.get(privilege)?.has(column) ?? false));
          return lacking.length === 0 ? [] : [`${privilege} (${lacking.join(", ")})`];
        }),
      ];
      if (missing.length > 0) {
        add("control_companion_missing", "DATA-05a", file, `the role ${role} is granted ${key} and not ${missing.join(", ")} on ${to}, which runtime-pg's statements for that role also run; add the grants controlTableGrants renders for ${to}`);
      }
    }
    for (const key of keys) {
      if (domainSchemas.has(schemaOf(key))) continue;
      const held = ownGrants(role, key);
      for (const part of CONTROL_OWED.filter((entry) => entry.table === nameOf(key))) {
        if (!held.whole.has(part.privilege) && !(held.columns.get(part.privilege)?.has(part.column) ?? false)) continue;
        const marked = `${part.privilege} (${part.column}) on ${key}`;
        for (const owed of part.owes) {
          const to = `${schemaOf(key)}.${owed.table}`;
          const has = ownGrants(role, to);
          if (has.whole.has(owed.privilege)) continue;
          const lacking = owed.columns === undefined ? [] : owed.columns.filter((column) => !(has.columns.get(owed.privilege)?.has(column) ?? false));
          if (owed.columns !== undefined && lacking.length === 0) continue;
          const what = owed.columns === undefined ? owed.privilege : `${owed.privilege} (${lacking.join(", ")})`;
          add("control_companion_missing", "DATA-05a", file, `the role ${role} holds ${marked} and not ${what} on ${to}, which runtime-pg's statements for that role also run; add the grants controlTableGrants renders for ${to}`);
        }
      }
    }
  }
  // Only a control table in a control schema is exempt; a domain's table under a control table's name is counted.
  const exempt = new Set([...controlTables].filter((key) => controlSchemas.has(schemaOf(key))));
  const counted = new Set<string>([...created.map(([, table]) => table.schema), ...domainSchemas]);
  for (const schema of controlSchemas) if (!domainSchemas.has(schema)) counted.delete(schema);
  const isCounted = (key: string): boolean => counted.has(schemaOf(key)) && !exempt.has(key);
  const roles = rolesOf(model);
  const everyTable = tablesOf(model);
  const named = (input.auditTables ?? []).map((name) => name.toLowerCase());
  const audit = auditTablesOf(model, named);
  // The search grants (DATA-05a): the search schema is the one second schema, one named role reads a relationship table, and only a listed table is one.
  const searchSchema = input.domains.includes(SEARCH_DOMAIN) ? SEARCH_DOMAIN : undefined;
  const searchRuntime = searchSchema === undefined || !roles.includes(input.searchRuntimeRole ?? "") ? undefined : input.searchRuntimeRole;
  if (input.searchRuntimeRole !== undefined && searchRuntime === undefined) {
    add("search_role_unknown", "DATA-05a", file, searchSchema === undefined
      ? `the searchRuntimeRole option names ${input.searchRuntimeRole}, and the registry names no ${SEARCH_DOMAIN} domain for it to be the runtime role of`
      : `the searchRuntimeRole option names ${input.searchRuntimeRole}, and no migration or grant names that role`);
  }
  const relationship = new Set<string>();
  for (const name of (input.relationshipTables ?? []).map((entry) => entry.toLowerCase())) {
    const schema = schemaOf(name);
    if (searchSchema === undefined) {
      add("relationship_table_unknown", "DATA-05a", file, `the relationshipTables option names ${name}, and the registry names no ${SEARCH_DOMAIN} domain whose runtime role would read it`);
    } else if (!created.some(([key]) => key === name)) {
      add("relationship_table_unknown", "DATA-05a", file, `the relationshipTables option names ${name}, and no migration creates that table; name it as schema.table`);
    } else if (schema === searchSchema || !domainSchemas.has(schema) || exempt.has(name)) {
      add("relationship_table_unknown", "DATA-05a", file, `the relationshipTables option names ${name}, which is not a table of another registry domain; a relationship table is one of a domain the search runtime role reads`);
    } else if (audit.has(name)) {
      add("relationship_table_unknown", "DATA-05a", file, `the relationshipTables option names ${name}, which is an audit table; the search runtime role reads a domain's relationships, never its audit log`);
    } else relationship.add(name);
  }
  /** A view in the search schema reads as its owner, past row-level security; a name no migration creates as a table is taken for one. */
  const isView = (key: string): boolean => model.views.has(key) || !created.some(([name]) => name === key);
  /** The roles admitted across the search schema: each domain's runtime role, by its schema, and the search runtime role with the logins that inherit it. */
  const projecting = new Map<string, string[]>();
  const searching: string[] = [];
  const ownTables = (role: string): [string, Set<string>][] => [...(model.tableGrants.get(role) ?? [])].filter(([key]) => isCounted(key));
  /** Every table a role is granted, created here or not: the DML and PUBLIC checks hold them all, and only the one-schema count reads `counted`. */
  const heldTables = (role: string): [string, Set<string>][] => [...(model.tableGrants.get(role) ?? [])];
  // One owner: it alone may hold more than DML, and it lends itself to no role that holds a grant.
  const owners = ownersOf(model);
  const owner = owners.size === 1 ? [...owners][0] : undefined;
  if (owners.size > 1) add("owner", "DATA-05a", file, `the schemas and tables have ${owners.size} owners, ${[...owners].sort().join(" and ")}; one migration owner role per app`);

  // DATA-05a: runtime-pg's control tables, and the kernel's notification and preference rows, are written by column alone; the role split re-grants after every migration.
  for (const role of rolesOf(model)) {
    if (role === owner) continue;
    for (const [key, held] of model.wholeTableGrants.get(role) ?? []) {
      const control = CONTROL_UPDATE_COLUMNS[nameOf(key)];
      const byColumn = KERNEL_BY_COLUMN[key] ?? (control === undefined ? {} : { UPDATE: control });
      for (const [privilege, columns] of Object.entries(byColumn)) {
        if (!held.has(privilege)) continue;
        add(
          "control_update_whole",
          "DATA-05a",
          file,
          `the role ${role} holds ${privilege} on the whole of ${key}, which the runtime writes by column; grant it by column, never on the whole table: ${privilege} (${columns.join(", ")}) is the set ${control === undefined ? "the kernel's role split" : "controlTableGrants"} grants, and an app that writes more columns adds them to it. The role split re-runs after every migration, so a whole-table grant here undoes a migration that revoked it (kernel 0022) on every deploy`,
        );
      }
    }
  }

  for (const [key] of heldTables(PUBLIC)) {
    add("wide_grant", "DATA-05a", file, `${key} is granted to PUBLIC, so every role reaches it; grant it to its domain's roles by name`);
  }
  for (const [schema, held] of model.schemaGrants.get(PUBLIC) ?? []) {
    if (held.has("CREATE")) add("beyond_dml", "DATA-05a", file, `CREATE on the schema ${schema} is granted to PUBLIC, so every role has DDL there; only the migration owner has DDL`);
  }
  // CREATE on a database creates schemas in it, which is DDL whatever the role's table grants.
  for (const [role, databases] of model.databaseGrants) {
    if (role === owner) continue;
    for (const [database, held] of databases) {
      if (!held.has("CREATE")) continue;
      const what = role === PUBLIC ? `CREATE on the database ${database} is granted to PUBLIC, so every role has DDL there` : `the role ${role} is granted CREATE on the database ${database}`;
      add("beyond_dml", "DATA-05a", file, `${what}; only the migration owner has DDL`);
    }
  }
  for (const [database, role] of model.databaseOwners) {
    if (role !== owner) add("beyond_dml", "DATA-05a", file, `the role ${role} owns the database ${database}, which is DDL there; only the migration owner has DDL`);
  }
  // The notification grant (DATA-05a, NTF-08): a domain runtime role inserts the staging columns of the notifications table and reaches nothing else in its schema.
  const notificationsSchema = input.domains.includes(NOTIFICATIONS_DOMAIN) ? domainSchema(NOTIFICATIONS_DOMAIN) : undefined;
  // The NTF-06 and NTF-08 checks, and the prune's column limit, hold the schema of the notifications tables: the registry's notifications domain, or else the one schema, under any name and whether controlSchemas names it or not, that the files create or grant both a notifications and a preferences table in. Any other schema holding the pair, or a control schema holding one table of it, leaves the drain's undecided.
  const PAIR = [NOTIFICATIONS_TABLE, "preferences"];
  const tableSchemas = [...new Set([...everyTable].map(schemaOf))].sort();
  const pairs = tableSchemas.filter((schema) => PAIR.every((table) => everyTable.has(`${schema}.${table}`)));
  if (notificationsSchema !== undefined) {
    for (const schema of pairs.filter((name) => name !== notificationsSchema)) {
      add("unreadable", "DATA-05a", file, `the schema ${schema} holds a notifications and a preferences table beside the notifications domain's, so which ones the drain and the prune run against is not decided; hold the notifications tables in the ${notificationsSchema} schema alone`);
    }
  } else if (pairs.length > 1) {
    add("unreadable", "DATA-05a", file, `the schemas ${pairs.join(" and ")} each hold a notifications and a preferences table, so which one the drain and the prune run against is not decided; hold the notifications tables in one schema`);
  }
  const heldSchema = notificationsSchema ?? (pairs.length === 1 ? pairs[0] : undefined);
  // A lone table of the pair in a control schema is a notifications schema half held: the check cannot tell which preferences the drain's policy reads.
  for (const schema of tableSchemas.filter((name) => controlSchemas.has(name) && !domainSchemas.has(name) && name !== heldSchema)) {
    const [have, missing] = everyTable.has(`${schema}.${NOTIFICATIONS_TABLE}`) ? PAIR : [...PAIR].reverse();
    if (!everyTable.has(`${schema}.${have}`) || everyTable.has(`${schema}.${missing}`)) continue;
    const beside = heldSchema === undefined ? "" : `, beside the notifications tables in ${heldSchema}`;
    add("unreadable", "DATA-05a", file, `the control schema ${schema} holds a ${have} table and no ${missing} table${beside}, so the check cannot tell which tables the drain and the prune run against; create both in one schema${heldSchema === undefined ? "" : `, ${heldSchema}`}, or rename the lone table`);
  }
  const notificationsTable = `${heldSchema}.${NOTIFICATIONS_TABLE}`;
  const staging = new Set<string>();
  const notificationReported = new Set<string>();
  // The change-mark grant (DATA-05a, CAP-29): a domain runtime role inserts the resource type of a mark and reaches nothing else in the changes schema.
  const changesSchema = input.domains.includes(CHANGES_DOMAIN) ? domainSchema(CHANGES_DOMAIN) : undefined;
  const changeMarksTable = `${changesSchema}.${CHANGE_MARKS_TABLE}`;
  const marking = new Set<string>();
  const changesReported = new Set<string>();
  /** The role holds more than SELECT in a registry domain's schema that is none of the shared grants' schemas. */
  const writesADomain = (reach: readonly [string, Set<string>][]): boolean =>
    reach.some(([key, held]) => schemaOf(key) !== notificationsSchema && schemaOf(key) !== changesSchema && domainSchemas.has(schemaOf(key)) && [...held].some((privilege) => privilege !== "SELECT"));
  for (const role of roles) {
    if (model.roles.get(role)?.has("SUPERUSER") === true) add("beyond_dml", "DATA-05a", file, `the role ${role} is a SUPERUSER, which no grant bounds`);
    if (role === owner) continue;
    let reach = [...tableReach(model, role, true)].filter(([key]) => isCounted(key));
    // A control schema is not counted, so its notifications tables are read from the role's whole reach.
    const notified =
      notificationsSchema !== undefined
        ? reach.filter(([key]) => schemaOf(key) === notificationsSchema)
        : heldSchema === undefined
          ? []
          : [...tableReach(model, role, true)].filter(([key]) => schemaOf(key) === heldSchema);
    // A prune role, one that only reads and deletes in every other domain it reaches, may hold the notifications prune's grants on both notifications tables instead of the staging INSERT: DELETE, and SELECT of the columns notificationTableGrants gives the prune. The NTF-06 and NTF-08 checks below hold what it reads and writes there.
    const prunes = reach.every(([key, held]) => schemaOf(key) === heldSchema || [...held].every((privilege) => privilege === "SELECT" || privilege === "DELETE"));
    // In a control schema the staging rule does not apply; a role holding the prune's DELETE there beside a write in a registry domain is held to the prune's grants alone.
    const prunesHeld = notificationsSchema === undefined && prunes && notified.some(([, held]) => held.has("DELETE"));
    const runsElsewhere = notified.length > 0 && writesADomain(reach) && (notificationsSchema !== undefined || prunesHeld);
    if (runsElsewhere) {
      const prunedColumns = (key: string): readonly string[] | undefined =>
        !prunes ? undefined : key === notificationsTable ? NOTIFICATION_PRUNED : key === `${heldSchema}.preferences` ? PREFERENCE_PRUNED : undefined;
      const wrong = notified.flatMap(([key, held]) => {
        const columns = prunedColumns(key);
        const rest = [...held]
          .filter((privilege) => !(privilege === "INSERT" && key === notificationsTable && columns === undefined))
          .filter((privilege) => columns === undefined || (privilege !== "DELETE" && privilege !== "SELECT"))
          .sort();
        const out = key === notificationsTable ? rest.map((privilege) => `${privilege} on ${key}`) : rest.length === 0 ? [] : [`${rest.join(", ")} on ${key}`];
        if (columns !== undefined && held.has("SELECT")) {
          if (tableReach(model, role, true, true).get(key)?.has("SELECT") === true) out.push(`SELECT on the whole of ${key}`);
          const read = [...columnReach(model, role, true, key, "SELECT")].filter((column) => !columns.includes(column)).sort();
          if (read.length > 0) out.push(`SELECT (${read.join(", ")}) on ${key}`);
        }
        if (key === notificationsTable && columns === undefined) {
          if (tableReach(model, role, true, true).get(key)?.has("INSERT") === true) out.push(`INSERT on the whole of ${key}`);
          const beyond = [...columnReach(model, role, true, key, "INSERT")].filter((column) => !NOTIFICATION_STAGED.includes(column)).sort();
          if (beyond.length > 0) out.push(`INSERT (${beyond.join(", ")}) on ${key}`);
        }
        return out;
      });
      if (wrong.length === 0) staging.add(role);
      else {
        notificationReported.add(role);
        const owed =
          notificationsSchema !== undefined
            ? `a domain's runtime role holds INSERT of the staging columns on ${notificationsTable} alone in the ${notificationsSchema} schema, and only the drain's role reads it`
            : `a role that deletes in the ${heldSchema} schema and writes another domain holds the notifications prune's grants alone there: DELETE, SELECT (${NOTIFICATION_PRUNED.join(", ")}) on ${notificationsTable} and SELECT (${PREFERENCE_PRUNED.join(", ")}) on ${heldSchema}.preferences`;
        add("two_schemas", "DATA-05a", file, `the role ${role} holds ${wrong.join(" and ")}, its own or inherited, beside more than SELECT in another domain's schema; ${owed}`);
      }
      reach = reach.filter(([key]) => schemaOf(key) !== notificationsSchema);
    }
    const marked = reach.filter(([key]) => changesSchema !== undefined && schemaOf(key) === changesSchema);
    // A preference write leaves a mark too (set_notification_preference, CAP-29); the drain's and the prune's notifications grants write no preference, so they do not count. A staging role's notifications grants are already out of reach here, so its own domain's write is the one that counts.
    const writesAPreference = notificationsSchema !== undefined && reach.some(([key, held]) => key === `${notificationsSchema}.preferences` && (held.has("INSERT") || held.has("UPDATE")));
    if (marked.length > 0 && (writesADomain(reach) || writesAPreference)) {
      const wrong = marked.flatMap(([key, held]) => {
        if (key !== changeMarksTable) return [`${[...held].sort().join(", ")} on ${key}`];
        const out = [...held].filter((privilege) => privilege !== "INSERT").sort().map((privilege) => `${privilege} on ${key}`);
        if (tableReach(model, role, true, true).get(key)?.has("INSERT") === true) out.push(`INSERT on the whole of ${key}`);
        const beyond = [...columnReach(model, role, true, key, "INSERT")].filter((column) => !CHANGE_MARKED.includes(column)).sort();
        if (beyond.length > 0) out.push(`INSERT (${beyond.join(", ")}) on ${key}`);
        return out;
      });
      if (wrong.length === 0) marking.add(role);
      else {
        changesReported.add(role);
        add("two_schemas", "DATA-05a", file, `the role ${role} holds ${wrong.join(" and ")}, its own or inherited, beside more than SELECT in another domain's schema; a domain's runtime role holds INSERT (${CHANGE_MARKED.join(", ")}) on ${changeMarksTable} alone in the ${changesSchema} schema, and only the change read's and the prune's roles read the marks`);
      }
      reach = reach.filter(([key]) => schemaOf(key) !== changesSchema);
    }
    const schemas = new Set(reach.map(([key]) => schemaOf(key)));
    const elsewhere = reach.filter(([key]) => schemaOf(key) !== searchSchema);
    const others = [...new Set(elsewhere.map(([key]) => schemaOf(key)))].sort();
    if (searchSchema === undefined || !schemas.has(searchSchema)) {
      if (schemas.size > 1) {
        add("two_schemas", "DATA-05a", file, `the role ${role} holds table grants in ${[...schemas].sort().join(" and ")}, its own or inherited; a role reaches one domain schema`);
      }
    } else if (others.length > 0) {
      const writes = elsewhere.filter(([, held]) => [...held].some((privilege) => privilege !== "SELECT")).map(([key]) => key).sort();
      const unlisted = elsewhere.filter(([key]) => !relationship.has(key)).map(([key]) => key).sort();
      const whole = [...tableReach(model, role, true, true)].filter(([key, held]) => schemaOf(key) === searchSchema && isCounted(key) && !isView(key) && held.has("SELECT")).map(([key]) => key).sort();
      const views = reach.filter(([key]) => schemaOf(key) === searchSchema && isView(key)).map(([key]) => key).sort();
      const readsAll = [...(whole.length > 0 ? [`SELECT on the whole of ${whole.join(" and ")}`] : []), ...(views.length > 0 ? [`a grant on the view ${views.join(" and ")}`] : [])].join(" and ");
      // A login that holds no table grant of its own is the role it inherits.
      const isSearchRuntime = searchRuntime !== undefined && (role === searchRuntime || (ownTables(role).length === 0 && rolesReached(model, role, true).has(searchRuntime)));
      if (isSearchRuntime) {
        if (writes.length === 0 && unlisted.length === 0) searching.push(role);
        else if (writes.length > 0) {
          add("two_schemas", "DATA-05a", file, `the search runtime role ${role} holds more than SELECT on ${writes.join(" and ")}, its own or inherited; outside the ${searchSchema} schema it holds SELECT alone, on a listed relationship table`);
        } else {
          add("two_schemas", "DATA-05a", file, `the search runtime role ${role} holds SELECT on ${unlisted.join(" and ")}, its own or inherited, which the relationshipTables option does not list; outside the ${searchSchema} schema it reads another domain's relationship tables alone`);
        }
      } else if (readsAll !== "") {
        add("two_schemas", "DATA-05a", file, `the role ${role} holds ${readsAll} and table grants in ${others.join(" and ")}, its own or inherited; a whole-table SELECT on a search table, and any grant on a view in the ${searchSchema} schema, reads every domain's rows, so a domain's runtime role holds column SELECT on the tables at most, and only the role the searchRuntimeRole option names reads another domain's relationship table`);
      } else if (writes.length > 0 && others.length === 1 && domainSchemas.has(others[0] as string)) {
        projecting.set(others[0] as string, [...(projecting.get(others[0] as string) ?? []), role]);
      } else if (writes.length === 0) {
        add("two_schemas", "DATA-05a", file, `the role ${role} holds table grants in the ${searchSchema} schema and SELECT alone in ${others.join(" and ")}, its own or inherited; a read-only role holds nothing in the ${searchSchema} schema, and only the role the searchRuntimeRole option names reads another domain's relationship table`);
      } else {
        add("two_schemas", "DATA-05a", file, `the role ${role} holds table grants in the ${searchSchema} schema and in ${others.join(" and ")}, its own or inherited; a domain's runtime role reaches the schema of its one registry domain and the search tables`);
      }
    }
    for (const [key, held] of heldTables(role)) {
      const beyond = [...held].filter((privilege) => !DML.includes(privilege));
      if (beyond.length > 0) add("beyond_dml", "DATA-05a", file, `the role ${role} is granted ${beyond.join(", ")} on ${key}; a role other than the migration owner has DML at most`);
    }
    for (const [schema, held] of model.schemaGrants.get(role) ?? []) {
      if (held.has("CREATE")) add("beyond_dml", "DATA-05a", file, `the role ${role} is granted CREATE on the schema ${schema}; only the migration owner has DDL`);
    }
    if ((model.tableGrants.get(role)?.size ?? 0) === 0) continue;
    const owned = [...rolesReached(model, role, false)].filter((name) => owners.has(name));
    if (owned.length > 0) {
      add("owner", "DATA-05a", file, `the role ${role} holds table grants and ${owned.includes(role) ? "owns a table or schema" : `is a member of the owner ${owned.join(", ")}`}, so the application connection can drop a table`);
    }
  }

  // A login that holds no grant of its own and is only a member is not a second role.
  const granted = (names: readonly string[]): string[] => names.filter((role) => ownTables(role).length > 0);
  for (const [schema, names] of projecting) {
    if (granted(names).length > 1) {
      add("two_schemas", "DATA-05a", file, `the roles ${granted(names).join(" and ")} each hold more than SELECT in ${schema} and table grants in the ${SEARCH_DOMAIN} schema; one runtime role per domain schema reaches the search tables`);
    }
  }
  const guests = new Set([...projecting.values()].flat());

  for (const domain of input.domains) {
    const inSchema = (key: string): boolean => [domain, domainSchema(domain)].includes(schemaOf(key)) && !exempt.has(key);
    if (!created.some(([key]) => inSchema(key))) continue;
    // The owner is neither: the app connects as a role that cannot drop a table. Nor is a role the search grants admit from another domain.
    const holders = roles
      .filter((role) => role !== owner && !(domain === searchSchema ? guests.has(role) : searching.includes(role)) && !(domain === NOTIFICATIONS_DOMAIN && (staging.has(role) || notificationReported.has(role))) && !(domain === CHANGES_DOMAIN && (marking.has(role) || changesReported.has(role))))
      .map((role) => [...(model.tableGrants.get(role) ?? [])].filter(([key]) => inSchema(key)).flatMap(([, held]) => [...held]))
      .filter((held) => held.length > 0);
    const reader = holders.findIndex((held) => held.every((privilege) => privilege === "SELECT"));
    if (reader === -1 || holders.length < 2) {
      add("domain_role_missing", "DATA-05a", file, `the domain "${domain}" has ${holders.length === 0 ? "no role" : reader === -1 ? "no read-only role" : "one role"} besides the owner granted on its tables; each domain schema has a runtime role and a role that holds SELECT alone`);
    }
  }

  /** The role reads the notifications table beyond its status columns, whole or by column, by its own grants or a role it is a member of, inherited or reached by SET ROLE. */
  const readsRows = (role: string): boolean =>
    tableReach(model, role, false, true).get(notificationsTable)?.has("SELECT") === true ||
    [...columnReach(model, role, false, notificationsTable, "SELECT")].some((column) => !NOTIFICATION_STATUS.includes(column));
  // NTF-08: one role reads more of the notifications table than its status columns, the drain's; a login that holds no grant of its own, control tables included, is the role it inherits.
  if (heldSchema !== undefined) {
    const readers = roles.filter((role) => role !== owner && !notificationReported.has(role) && (model.tableGrants.get(role)?.size ?? 0) > 0 && readsRows(role));
    if (readers.length > 1) {
      add("notification_reader", "DATA-05a", file, `the roles ${readers.join(" and ")} each read ${notificationsTable} beyond its status columns, whole or by column, their own or inherited; the drain's role alone reads a notification's parameters and origin, and every other role reads the status columns (${NOTIFICATION_STATUS.join(", ")}) at most`);
    }
  }

  // NTF-06: the preferences' policy reads every row for a role holding UPDATE on the notifications table's status (the drain's) or DELETE on the preferences (the prune's), and its check tests only the new row, so the first goes to no role but the one reading notifications whole (NTF-08 holds that to one), the second to one role, neither holder writes a preference, and no role holds both: the drain and the prune are distinct. DELETE on the notifications table is the prune's alone (DATA-20, NTF-09).
  const preferencesTable = `${heldSchema}.preferences`;
  if (heldSchema !== undefined) {
    const granted = (role: string): boolean => role !== owner && !notificationReported.has(role) && (model.tableGrants.get(role)?.size ?? 0) > 0;
    // Reach counts a role's own grants and every role it is a member of, NOINHERIT included: SET ROLE reaches the exemption while the role writes under its own grants. A login that holds no grant of its own is the role it is a member of (`granted`).
    const writesStatus = (role: string): boolean =>
      tableReach(model, role, false, true).get(notificationsTable)?.has("UPDATE") === true || columnReach(model, role, false, notificationsTable, "UPDATE").has("status");
    const deletes = (role: string): boolean => tableReach(model, role, false).get(preferencesTable)?.has("DELETE") === true;
    const writesPreferences = (role: string): boolean => ["INSERT", "UPDATE"].some((privilege) => tableReach(model, role, false).get(preferencesTable)?.has(privilege) === true);
    const removesNotifications = (role: string): boolean => tableReach(model, role, false).get(notificationsTable)?.has("DELETE") === true;
    const recorders = roles.filter((role) => granted(role) && writesStatus(role));
    const statusWriters = recorders.filter((role) => !readsRows(role));
    const deleters = roles.filter((role) => granted(role) && deletes(role));
    const wrongDeleters = deleters.length > 1 ? deleters : deleters.filter(writesPreferences);
    const notificationDeleters = roles.filter((role) => granted(role) && removesNotifications(role));
    const reach = "by its own grants or a role it is a member of";
    const reachEach = "by their own grants or a role they are members of";
    /** The roles an earlier finding of this block names, so one defect gives one finding. */
    const reported = new Set<string>();
    for (const role of recorders.filter((role) => !statusWriters.includes(role))) {
      if (writesPreferences(role)) {
        reported.add(role);
        add("preference_bypass", "DATA-05a", file, `the role ${role} holds UPDATE on ${notificationsTable}'s status beside INSERT or UPDATE on ${preferencesTable}, ${reach}; the preferences' policy reads every preference row for it and checks only the new row, so it could rewrite any person's preference: the drain's role reads preferences and writes none`);
      }
      if (deletes(role)) {
        reported.add(role);
        add("preference_bypass", "DATA-05a", file, `the role ${role} holds UPDATE on ${notificationsTable}'s status beside DELETE on ${preferencesTable}, ${reach}; the drain's role and the notifications prune role are distinct roles`);
      }
    }
    if (notificationDeleters.length > 1) {
      add("preference_bypass", "DATA-05a", file, `the roles ${notificationDeleters.join(" and ")} each hold DELETE on ${notificationsTable}, ${reachEach}; the notifications prune role alone deletes a notification, in its batched prune and a subject's erasure`);
    }
    if (statusWriters.length > 0) {
      add("preference_bypass", "DATA-05a", file, `the role${statusWriters.length > 1 ? "s" : ""} ${statusWriters.join(" and ")} ${statusWriters.length > 1 ? "each hold" : "holds"} UPDATE on ${notificationsTable}'s status, ${statusWriters.length > 1 ? reachEach : reach}, and the preferences' policy reads every preference row for such a role; the drain's role alone records a notification's outcome`);
    }
    if (wrongDeleters.length > 0) {
      for (const role of wrongDeleters) reported.add(role);
      add("preference_bypass", "DATA-05a", file, `the role${wrongDeleters.length > 1 ? "s" : ""} ${wrongDeleters.join(" and ")} ${wrongDeleters.length > 1 ? "each hold" : "holds"} DELETE on ${preferencesTable}${deleters.length > 1 ? "" : " beside INSERT or UPDATE on it"}, ${wrongDeleters.length > 1 ? reachEach : reach}, and the preferences' policy reads every preference row for such a role; the notifications prune role alone deletes a preference, and writes none`);
    }
    // One role holds both deletes: a second holder of either gains the staging table's DELETE, which no row policy bounds, or the preferences' exemption.
    const [notificationDeleter] = notificationDeleters;
    const [preferenceDeleter] = deleters;
    if (notificationDeleters.length <= 1 && deleters.length <= 1 && notificationDeleter !== preferenceDeleter && ![notificationDeleter, preferenceDeleter].some((role) => role !== undefined && reported.has(role))) {
      const holder = (role: string | undefined, table: string, verb: string): string => (role === undefined ? `no role ${verb}DELETE on ${table}` : `the role ${role} ${verb}DELETE on ${table}`);
      add("preference_bypass", "DATA-05a", file, `${holder(notificationDeleter, notificationsTable, "holds ")} and ${holder(preferenceDeleter, preferencesTable, "")}, ${reachEach}; the notifications prune role alone deletes a notification and a preference, in its batched prune and a subject's erasure`);
    }
  }

  // AUD-02a.
  for (const name of named) {
    if (![...everyTable].some((key) => key === name || nameOf(key) === name)) {
      add("audit_table_unknown", "AUD-02a", file, `the auditTables option names ${name}, and no migration or grant names that table`);
    }
  }
  if (audit.size === 0 && input.auditOwed === true) {
    add("audit_table_unknown", "AUD-02a", file, `no audit table is found in the migrations or the grants; name it in the check's auditTables option`);
  }
  for (const { kind, text } of auditGrants(model, audit, owner)) add(kind, "AUD-02a", file, text);
  return verdict(findings);
}

/** `AUD-02a` on each of the audit tables: nothing beyond `SELECT` and `INSERT`, and `DELETE` to one role that never writes them. */
export function auditGrants(model: SqlModel, audit: ReadonlySet<string>, owner: string | undefined): { kind: "audit_mutable" | "audit_delete"; text: string }[] {
  const out: { kind: "audit_mutable" | "audit_delete"; text: string }[] = [];
  const roles = rolesOf(model);
  /** The role reaches INSERT on an audit table or a partition of one, by its own grants or a role it is a member of. */
  const writes = (role: string): boolean => [...tableReach(model, role, false)].some(([key, held]) => audit.has(key) && held.has("INSERT"));
  for (const key of [...audit].sort()) {
    const deleters: string[] = [];
    for (const role of [PUBLIC, ...roles]) {
      const held = model.tableGrants.get(role)?.get(key) ?? new Set<string>();
      const beyond = [...held].filter((privilege) => !["SELECT", "INSERT", "DELETE"].includes(privilege));
      if (beyond.length > 0 && role !== owner) out.push({ kind: "audit_mutable", text: `the role ${shown(role)} is granted ${beyond.join(", ")} on the audit table ${key}; the audit log is append-only` });
      if (held.has("DELETE") && role !== owner) deleters.push(role);
    }
    if (deleters.length > 1 || deleters.includes(PUBLIC)) {
      out.push({ kind: "audit_delete", text: `${deleters.map(shown).join(" and ")} hold DELETE on the audit table ${key}; one pruning role alone holds it` });
    }
    for (const role of roles) {
      if (role === owner || deleters.includes(role)) {
        if (deleters.includes(role) && writes(role)) {
          out.push({ kind: "audit_delete", text: `the role ${role} reaches both INSERT and DELETE on the audit table ${key}; the role that writes the log never deletes from it` });
        }
        continue;
      }
      const through = [...rolesReached(model, role, false)].filter((name) => deleters.includes(name));
      // A login that holds no grant of its own and is only a member is the pruning job's.
      const own = (model.tableGrants.get(role)?.size ?? 0) > 0 || writes(role);
      if (through.length > 0 && own) {
        out.push({ kind: "audit_delete", text: `the role ${role} holds grants and is a member of ${through.join(", ")}, which holds DELETE on the audit table ${key}; a second role reaches the delete, by its own grants or a role it is a member of` });
      }
    }
  }
  return out;
}

function verdict(findings: RoleSplitFinding[]): RoleSplitVerdict {
  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok
      ? "role split: every table is granted by name, each role reaches one domain schema and the search, notification and change-mark grants at most, with DML at most, no foreign key crosses a schema, and no audit table can be changed"
      : findings.map((finding) => `role split: ${finding.message}`).join("\n"),
  };
}

export const roleSplitCheck: Check<RoleSplitOwn> = {
  name: "checkRoleSplit",
  enforces: ["DATA-05a", "DATA-01a", "AUD-02a"],
  description:
    "An app's role-split.sql, read with its migrations and the registry's domains, grants each table by name, gives no role but the one owner more than DML or a second domain schema, but a domain runtime role's INSERT, UPDATE, DELETE and column SELECT on the search domain's tables and the named search runtime role's SELECT on a listed relationship table, and a domain runtime role's INSERT (resource_type) on the change-marks table, gives each domain a runtime and a read-only role, and grants nothing beyond SELECT and INSERT on an audit table or its partitions but one pruning role's DELETE; every registry domain has its schema and no foreign key crosses one. A missing or unreadable file fails.",
  run: (app) => {
    const sql = sqlOf(app);
    if (!sql.owed) {
      // Nothing is owed only where the app holds no SQL that makes a table or a grant.
      return sqlFiles(app.tree, app.path)
        .filter(([, text]) => {
          const parsed = parseSql(text);
          // The reader of `createTable` (which reads `TEMP|TEMPORARY` and
          // `IF NOT EXISTS` too) plus `GRANT`, one statement at a time, a dollar-quoted body's included.
          return [parsed.statements, ...parsed.bodies.map((body) => parseSql(body).statements)].some((statements) =>
            statements.some((statement) => createTable(statement) !== undefined || /^GRANT\b/i.test(statement)),
          );
        })
        .map(([name]) => ({
          rules: ["DATA-05a"],
          message: `${app.path}/${name}: the file creates a table or grants, and no migration is in ${MIGRATION_DIRECTORIES.map((path) => `${app.path}/${path}`).join(" or ")}, so the role split is not read; keep the migrations and ${ROLE_SPLIT_FILE} there (${cite("DATA-05a")})`,
        }));
    }
    const given = app.own.roleSplit;
    const split = checkRoleSplit({
      roleSplit: sql.roleSplit,
      expected: sql.expected,
      migrations: sql.numbered,
      model: sql.model,
      domains: sql.domains,
      auditOwed: app.name === "kernel",
      ...(given?.auditTables === undefined ? {} : { auditTables: given.auditTables }),
      ...(given?.controlSchemas === undefined ? {} : { controlSchemas: given.controlSchemas }),
      ...(given?.relationshipTables === undefined ? {} : { relationshipTables: given.relationshipTables }),
      ...(given?.searchRuntimeRole === undefined ? {} : { searchRuntimeRole: given.searchRuntimeRole }),
    });
    return [
      ...sql.others.map((other) => ({
        rules: ["DATA-05a"],
        message: `${other.file}: a second ${ROLE_SPLIT_FILE} is not read; the app has one, at ${sql.roleSplit?.file ?? sql.expected} (${cite("DATA-05a")})`,
      })),
      ...(app.snapshot === undefined || !sql.any ? [] : rowsWithoutDomain(app.registry)).map((name) => ({
        rules: ["DATA-01a"],
        message: `${app.path}/capability-snapshot.json: the capability ${name} names no resource_type of the form <domain>.<resource>, so its domain's schema and roles cannot be read (${cite("DATA-01a")})`,
      })),
      ...split.findings,
    ];
  },
};
