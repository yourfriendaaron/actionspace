// SECURITY: the lineage table's row-level security and grants, and the store a learning write and the derived erasure run on, `contracts/security.md` "Security-sensitive paths".
/**
 * A domain's lineage table over PostgreSQL (`DATA-25`): the migration
 * template, its grants, and the `LineageStore` of
 * `@yourfriendaaron/capability`.
 *
 * `renderLineageMigration` renders the table into the domain's schema: one
 * row per (derived record, source), the primary key over all four columns and
 * an index on the source, so one lookup finds every record derived from a
 * source at any depth. The table is under row-level security that binds the
 * runtime role (`DATA-21`): a row is reached where its derived record is, read
 * live from the record's own table in the same statement, so that table's
 * policy decides (`AUTHZ-10`), or under the bypass (`AUTHZ-13`).
 *
 * The derived erasure crosses owners by erasure policies, never the bypass
 * (`DATA-20a`): its unit names the erased sources and then the derived
 * records it found in two transaction-local settings (`admit`), and the
 * lineage table and each derived type's own table admit those rows alone,
 * for read and delete. Nothing but the derived erasure's own statements may
 * run on the admitted unit: the settings are transaction-local, and any
 * statement there could widen the policies. The rendered migration carries
 * both tables' policies.
 *
 * The agent-task worker, which holds no principal's session, reads a
 * derived record's stored lineage through the table's one lookup function
 * (`createPgDerivedLineageReader`, `lineageReaderGrants`): by named record,
 * ids only, with no privilege on the table itself.
 *
 * Every store call runs on the caller's unit handle, so the rows commit or
 * roll back with the write. No id reaches a log line or an error message here.
 */

import { fileURLToPath } from "node:url";
import type { ErasableLineageStore, LineageEntry, UnitHandle } from "@yourfriendaaron/capability";
import { assertIdentifier, assertTableName } from "./identifier.js";
import { renderTemplate } from "./render-template.js";
import type { Queryable } from "./types.js";

export const LINEAGE_MIGRATION_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/lineage.sql", import.meta.url),
);

/** `DATA-20a`. The derived erasure's two policies on one derived type's own table, rendered into the lineage migration. */
export const LINEAGE_DERIVED_ERASURE_TEMPLATE: string = fileURLToPath(
  new URL("../migration-templates/lineage-derived-erasure.sql", import.meta.url),
);

/** `CAP-27`'s resource type, interpolated as a literal into the policy, so held to text that needs no quoting. */
const RESOURCE_TYPE = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/;
/** A custom setting name: `prefix.name`, lowercase, as `createPgVisibilitySession` holds it. */
const SETTING = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;
const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const BIGINT = "^-?[0-9]{1,18}$";

/** The lineage table of a domain whose schema is `schema`. */
export function lineageTable(schema: string): string {
  return `${assertIdentifier(schema, "lineage schema")}.lineage`;
}

/** One derived type whose rows the lineage table names, and the table its records live in. */
export interface LineageDerivedTable {
  /** The derived type, as `defineDerivedRecord` registered it. */
  resource_type: string;
  /** `schema.table`, in the lineage table's schema. */
  table: string;
  /** The record's id column. Default `id`. */
  id_column?: string;
  /** The id column's type. Default `text`; an id of another shape matches no row, so no cast raises. */
  id_type?: "text" | "uuid" | "bigint";
}

export interface LineageMigrationOptions {
  /** Every derived type of the domain, with its records' table: each is a branch of the policy. */
  derived: readonly LineageDerivedTable[];
  /** Default `app.visibility_bypass`, as `createPgVisibilitySession` writes it. */
  bypassSetting?: string;
}

/** The record id as the id column's type, or null where it cannot be one. */
function idAs(type: "text" | "uuid" | "bigint"): string {
  if (type === "text") return "record_id";
  return `(CASE WHEN record_id ~ '${type === "uuid" ? UUID : BIGINT}' THEN record_id::${type} END)`;
}

/** `DATA-20a`. The transaction-local setting naming the erased sources, as `{ t, i }` objects of a JSON array. */
export const ERASED_SOURCES_SETTING = "app.erased_lineage_sources";
/** `DATA-20a`. The transaction-local setting naming the derived records an erasure removes, as `ERASED_SOURCES_SETTING` does. */
export const ERASED_DERIVED_SETTING = "app.erased_derived";

/** The records a setting names, as a jsonb array; empty where the unit set none. */
function erasedIn(setting: string): string {
  return `COALESCE(nullif(current_setting('${setting}', true), '')::jsonb, '[]'::jsonb)`;
}

/** The erasure admission as the settings hold it: `{ t, i }` per record. */
function erasedJson(entries: readonly LineageEntry[]): string {
  return JSON.stringify(entries.map((entry) => ({ t: entry.resource_type, i: entry.id })));
}

interface CheckedDerivedTable {
  type: string;
  table: string;
  column: string;
  idType: "text" | "uuid" | "bigint";
}

function checkedDerived(schema: string, derived: readonly LineageDerivedTable[]): CheckedDerivedTable[] {
  if (!Array.isArray(derived) || derived.length === 0) {
    throw new Error("runtime-pg: a lineage table names at least one derived type and its records' table.");
  }
  const seen = new Set<string>();
  return derived.map((entry) => {
    const type = entry.resource_type;
    if (typeof type !== "string" || !RESOURCE_TYPE.test(type)) {
      throw new Error(`runtime-pg: the derived type "${String(type)}" is not a lowercase <domain>.<resource> name.`);
    }
    if (seen.has(type)) throw new Error(`runtime-pg: the derived type "${type}" is named twice.`);
    seen.add(type);
    const table = assertTableName(entry.table, "derived table");
    if (table.slice(0, table.indexOf(".")) !== schema) {
      throw new Error(`runtime-pg: the derived type "${type}" lives in ${table}, outside the lineage table's schema ${schema}.`);
    }
    const column = assertIdentifier(entry.id_column ?? "id", "derived id column");
    const idType = entry.id_type ?? "text";
    if (!["text", "uuid", "bigint"].includes(idType)) throw new Error(`runtime-pg: the id type "${String(idType)}" is not text, uuid or bigint.`);
    return { type, table, column, idType };
  });
}

function visibleWhen(derived: readonly CheckedDerivedTable[]): string {
  return derived
    .map(({ type, table, column, idType }) => `    OR (record_type = '${type}' AND EXISTS (SELECT 1 FROM ${table} d WHERE d.${column} = ${idAs(idType)}))`)
    .join("\n");
}

/**
 * `DATA-20a`. Each derived type's own table admits, for read and delete, the
 * records of that type the erasure's unit names, whoever owns them; a table
 * not under row-level security is unchanged by them.
 */
function derivedErasure(derived: readonly CheckedDerivedTable[]): string {
  return derived
    .map(({ type, table, column }) => {
      const resource = type.slice(type.indexOf(".") + 1);
      return renderTemplate(
        LINEAGE_DERIVED_ERASURE_TEMPLATE,
        {
          TABLE: table,
          TYPE: type,
          COLUMN: column,
          POLICY_READ: assertIdentifier(`erased_read_${resource}`, "erasure policy"),
          POLICY_REMOVED: assertIdentifier(`erased_removed_${resource}`, "erasure policy"),
          ERASED_DERIVED: erasedIn(ERASED_DERIVED_SETTING),
        },
        "derived erasure",
      );
    })
    .join("");
}

/** The SQL of one migration file, statements separated by the runner's breakpoints. */
export function renderLineageMigration(schema: string, options: LineageMigrationOptions): string {
  const name = assertIdentifier(schema, "lineage schema");
  const bypass = options.bypassSetting ?? "app.visibility_bypass";
  if (!SETTING.test(bypass)) throw new Error(`runtime-pg: "${bypass}" is not a custom setting name (prefix.name).`);
  const derived = checkedDerived(name, options.derived);
  return renderTemplate(
    LINEAGE_MIGRATION_TEMPLATE,
    {
      SCHEMA: name,
      BYPASS_SETTING: bypass,
      VISIBLE_WHEN: visibleWhen(derived),
      ERASED_SOURCES: erasedIn(ERASED_SOURCES_SETTING),
      ERASED_DERIVED: erasedIn(ERASED_DERIVED_SETTING),
      DERIVED_ERASURE: derivedErasure(derived),
    },
    "lineage",
  );
}

export interface LineageTableRoles {
  /** The owning domain's runtime role: its learning writes insert rows, and its erasure deletes them. */
  runtime: string;
  /** The domain's read-only role, where the app grants it the table. */
  read_only?: string;
}

/**
 * `DATA-05a`. Without terminators, in a fixed order; every statement is safe
 * to repeat. The runtime role reads, inserts and deletes rows and never
 * updates one: a lineage row is written once and goes with its record. The
 * migration owner owns the table; no role holds more than this.
 */
export function lineageTableGrants(roles: LineageTableRoles, table: string): string[] {
  const lineage = assertTableName(table, "lineage table");
  const runtime = assertIdentifier(roles.runtime, "domain runtime role");
  const readOnly = roles.read_only === undefined ? undefined : assertIdentifier(roles.read_only, "domain read-only role");
  if (readOnly === runtime) throw new Error("runtime-pg: lineage-table roles must be distinct, or one would hold another's grants.");
  const schema = lineage.slice(0, lineage.indexOf("."));
  const everyone = readOnly === undefined ? [runtime] : [runtime, readOnly];
  return [
    ...everyone.map((to) => `GRANT USAGE ON SCHEMA ${schema} TO ${to}`),
    `GRANT SELECT, INSERT, DELETE ON TABLE ${lineage} TO ${runtime}`,
    ...(readOnly === undefined ? [] : [`GRANT SELECT ON TABLE ${lineage} TO ${readOnly}`]),
  ];
}

/** The function the agent worker reads a domain's stored lineage through. */
export function lineageReaderFunction(schema: string): string {
  return `${assertIdentifier(schema, "lineage schema")}.lineage_sources_of(text[], text[])`;
}

/**
 * `DATA-25`, `DATA-05a`. The agent-task worker's grants on one domain's
 * lineage: the schema's usage and the lookup function, and no table
 * privilege. It reads the stored lineage of records it names and nothing
 * else; it writes nothing. Without terminators; safe to repeat.
 */
export function lineageReaderGrants(worker: string, schema: string): string[] {
  const role = assertIdentifier(worker, "agent-task worker role");
  const name = assertIdentifier(schema, "lineage schema");
  return [`GRANT USAGE ON SCHEMA ${name} TO ${role}`, `GRANT EXECUTE ON FUNCTION ${lineageReaderFunction(name)} TO ${role}`];
}

export interface PgDerivedLineageReaderConfig {
  /** The agent-task worker's pool, under the role `lineageReaderGrants` names. */
  db: Queryable;
  /** A domain's schema, where it is not the domain's name. Default the domain, which must then be an identifier. */
  schemaOf?: (domain: string) => string;
}

/**
 * `DATA-25`. The agent worker's read of a derived record's stored lineage,
 * from its own domain's table: the `lineage` the agent-task activities take,
 * so a read of a derived record adds its sources to the task's read set.
 */
export function createPgDerivedLineageReader(config: PgDerivedLineageReaderConfig): {
  sourcesOf(args: { domain: string; records: readonly LineageEntry[] }): Promise<LineageEntry[]>;
} {
  return {
    async sourcesOf({ domain, records }) {
      if (records.length === 0) return [];
      const schema = assertIdentifier(config.schemaOf?.(domain) ?? domain, "lineage schema");
      const found = await config.db.query(
        `SELECT source_type, source_id FROM ${schema}.lineage_sources_of($1::text[], $2::text[]) ORDER BY 1, 2`,
        columns(records),
      );
      return entries(found.rows, "source_type", "source_id");
    },
  };
}

export interface PgLineageStoreConfig {
  /** The app's narrowing of `UnitOfWork.handle`; `pgHandleOf` for units from `createPgDomainHandles`. */
  handleOf: (unit: UnitHandle) => Queryable;
  /** A domain's schema, where it is not the domain's name. Default the domain, which must then be an identifier. */
  schemaOf?: (domain: string) => string;
}

function columns(entries: readonly LineageEntry[]): [string[], string[]] {
  return [entries.map((entry) => entry.resource_type), entries.map((entry) => entry.id)];
}

function entries(rows: Record<string, unknown>[], type: string, id: string): LineageEntry[] {
  return rows.map((row) => ({ resource_type: String(row[type]), id: String(row[id]) }));
}

/** `DATA-25`. The domains' lineage tables, each statement on the caller's unit. */
export function createPgLineageStore(config: PgLineageStoreConfig): ErasableLineageStore {
  const tableOf = (domain: string): string => lineageTable(config.schemaOf?.(domain) ?? domain);
  return {
    async sourcesOf({ domain, records, unit }) {
      if (records.length === 0) return [];
      const table = assertTableName(tableOf(domain), "lineage table");
      const found = await config.handleOf(unit).query(
        `SELECT DISTINCT l.source_type, l.source_id FROM ${table} l ` +
          "WHERE (l.record_type, l.record_id) IN (SELECT * FROM unnest($1::text[], $2::text[])) ORDER BY 1, 2",
        columns(records),
      );
      return entries(found.rows, "source_type", "source_id");
    },
    async record({ domain, record, sources, unit }) {
      if (sources.length === 0) return;
      const table = assertTableName(tableOf(domain), "lineage table");
      await config.handleOf(unit).query(
        `INSERT INTO ${table} (record_type, record_id, source_type, source_id) ` +
          "SELECT $1, $2, s.source_type, s.source_id FROM unnest($3::text[], $4::text[]) AS s(source_type, source_id) " +
          "ON CONFLICT DO NOTHING",
        [record.resource_type, record.id, ...columns(sources)],
      );
    },
    async derivedFrom({ domain, sources, unit }) {
      if (sources.length === 0) return [];
      const table = assertTableName(tableOf(domain), "lineage table");
      const found = await config.handleOf(unit).query(
        `SELECT DISTINCT l.record_type, l.record_id FROM ${table} l ` +
          "WHERE (l.source_type, l.source_id) IN (SELECT * FROM unnest($1::text[], $2::text[])) ORDER BY 1, 2",
        columns(sources),
      );
      return entries(found.rows, "record_type", "record_id");
    },
    async forget({ domain, records, unit }) {
      if (records.length === 0) return 0;
      const table = assertTableName(tableOf(domain), "lineage table");
      const found = await config.handleOf(unit).query(
        `WITH gone AS (DELETE FROM ${table} l ` +
          "WHERE (l.record_type, l.record_id) IN (SELECT * FROM unnest($1::text[], $2::text[])) RETURNING 1) " +
          "SELECT count(*)::int AS deleted FROM gone",
        columns(records),
      );
      return Number(found.rows[0]?.["deleted"] ?? 0);
    },
    async admit({ sources, records, unit }) {
      // `DATA-20a`: transaction-local, so they end with the erasure's unit; the erasure policies read them.
      await config.handleOf(unit).query("SELECT set_config($1, $2, true), set_config($3, $4, true)", [
        ERASED_SOURCES_SETTING,
        erasedJson(sources),
        ERASED_DERIVED_SETTING,
        erasedJson(records),
      ]);
    },
  };
}
