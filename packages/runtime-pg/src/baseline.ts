/**
 * A package's schema as the catalog states it, and the per-object comparison
 * that lets the runner adopt a live schema as the package's baseline
 * (`DATA-03`, `DATA-04`): the baseline is recorded as applied without running
 * only when every table, index and constraint it owns already stands exactly
 * as it would create them.
 *
 * Only the named tables, and the indexes and constraints on them, are read:
 * any other object in the same schema is outside the package's set. Not-null
 * constraints (`contype = 'n'`, from PostgreSQL 18) are left to each column's
 * nullability, so one description compares across server versions.
 *
 * Definitions come from `pg_get_indexdef`, `pg_get_constraintdef`,
 * `pg_get_expr` and `format_type`, read with `search_path` set to
 * `pg_catalog, pg_temp`, so every name in them is schema-qualified the same
 * way whatever the session's path, and a temporary table cannot shadow a
 * catalog the read names: `pg_temp` is searched last only when it is listed.
 * The same read fixes every setting a constant's text depends on (`TimeZone`,
 * `DateStyle`, `IntervalStyle`, `extra_float_digits`), so a timestamp in a
 * default or a check prints the same whatever the session's own settings.
 */

import { assertIdentifier, assertTableName } from "./identifier.js";
import type { Queryable } from "./types.js";

export interface SchemaColumn {
  name: string;
  /** As `format_type` prints it, e.g. `timestamp with time zone`. */
  type: string;
  nullable: boolean;
  /** As `pg_get_expr` prints it, the generation expression for a generated column; `null` for none. */
  default: string | null;
  /** `GENERATED ALWAYS` or `BY DEFAULT AS IDENTITY`; `null` for an ordinary column. */
  identity: "always" | "by_default" | null;
  /** A generated column's kind; `null` for an ordinary column. */
  generated: "stored" | "virtual" | null;
  /** The column's collation when it is not its type's default; `null` otherwise. */
  collation: string | null;
}

export interface SchemaTable {
  name: string;
  /** `pg_get_partkeydef`; `null` for a table that is not partitioned. */
  partitionKey: string | null;
  /** In column order. */
  columns: readonly SchemaColumn[];
}

export interface SchemaIndex {
  table: string;
  name: string;
  /** `pg_get_indexdef`, with ` INVALID` appended for an index a failed build left. */
  definition: string;
}

export interface SchemaConstraint {
  table: string;
  name: string;
  /** `pg_get_constraintdef`. */
  definition: string;
}

/** The objects a package owns in one schema: its tables and every index and constraint on them. */
export interface SchemaObjects {
  schema: string;
  tables: readonly SchemaTable[];
  indexes: readonly SchemaIndex[];
  constraints: readonly SchemaConstraint[];
}

const TABLES_SQL = `SELECT c.relname AS name, pg_get_partkeydef(c.oid) AS partition_key
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND c.relkind IN ('r', 'p')
 ORDER BY c.relname`;

const COLUMNS_SQL = `SELECT c.relname AS table_name, a.attname AS name,
       format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
       pg_get_expr(d.adbin, d.adrelid) AS default_expr,
       a.attidentity::text AS identity, a.attgenerated::text AS generated,
       CASE WHEN a.attcollation <> t.typcollation THEN co.collname::text END AS collation
  FROM pg_attribute a
  JOIN pg_type t ON t.oid = a.atttypid
  LEFT JOIN pg_collation co ON co.oid = a.attcollation
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND c.relkind IN ('r', 'p')
   AND a.attnum > 0 AND NOT a.attisdropped
 ORDER BY c.relname, a.attnum`;

const INDEXES_SQL = `SELECT t.relname AS table_name, i.relname AS name,
       pg_get_indexdef(i.oid) || CASE WHEN x.indisvalid THEN '' ELSE ' INVALID' END AS definition
  FROM pg_index x
  JOIN pg_class i ON i.oid = x.indexrelid
  JOIN pg_class t ON t.oid = x.indrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
 WHERE n.nspname = $1 AND t.relname = ANY($2::text[]) AND t.relkind IN ('r', 'p')
 ORDER BY t.relname, i.relname`;

const CONSTRAINTS_SQL = `SELECT t.relname AS table_name, k.conname AS name, pg_get_constraintdef(k.oid) AS definition
  FROM pg_constraint k
  JOIN pg_class t ON t.oid = k.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
 WHERE n.nspname = $1 AND t.relname = ANY($2::text[]) AND t.relkind IN ('r', 'p') AND k.contype <> 'n'
 ORDER BY t.relname, k.conname`;

/**
 * Takes a `SHARE ROW EXCLUSIVE` lock on each of the named tables of `schema`
 * that exists, in the caller's transaction, and returns their names: no DDL can
 * change them, nor a write land, until the transaction ends, so a read after it
 * describes what the transaction commits against. The transaction's
 * `lock_timeout` bounds the wait.
 */
export async function lockExistingTables(db: Queryable, schema: string, tables: readonly string[]): Promise<string[]> {
  const checkedSchema = assertIdentifier(schema, "schema");
  const found = await db.query(TABLES_SQL, [checkedSchema, [...tables]]);
  const existing = found.rows.map((row) => assertIdentifier(String(row["name"]), "table"));
  for (const name of existing) {
    await db.query(`LOCK TABLE ${assertTableName(`${checkedSchema}.${name}`, "owned table")} IN SHARE ROW EXCLUSIVE MODE`);
  }
  return existing;
}

const IDENTITY: Record<string, SchemaColumn["identity"]> = { a: "always", d: "by_default" };
const GENERATED: Record<string, SchemaColumn["generated"]> = { s: "stored", v: "virtual" };

/**
 * Reads the named tables of `schema` and every index and constraint on them.
 * Runs inside the caller's transaction, which has applied
 * `CATALOG_READ_SETTINGS`; a table that does not exist is absent from
 * the result.
 */
export async function readSchemaObjects(
  db: Queryable,
  schema: string,
  tables: readonly string[],
): Promise<SchemaObjects> {
  const names = [...tables];
  const found = await db.query(TABLES_SQL, [schema, names]);
  const columns = await db.query(COLUMNS_SQL, [schema, names]);
  const indexes = await db.query(INDEXES_SQL, [schema, names]);
  const constraints = await db.query(CONSTRAINTS_SQL, [schema, names]);
  const byTable = new Map<string, SchemaColumn[]>();
  for (const row of columns.rows) {
    const table = String(row["table_name"]);
    const list = byTable.get(table) ?? [];
    list.push({
      name: String(row["name"]),
      type: String(row["type"]),
      nullable: row["nullable"] === true,
      default: row["default_expr"] === null ? null : String(row["default_expr"]),
      identity: IDENTITY[String(row["identity"])] ?? null,
      generated: GENERATED[String(row["generated"])] ?? null,
      collation: row["collation"] === null ? null : String(row["collation"]),
    });
    byTable.set(table, list);
  }
  return {
    schema,
    tables: found.rows.map((row) => {
      const name = String(row["name"]);
      const key = row["partition_key"];
      return { name, partitionKey: key === null ? null : String(key), columns: byTable.get(name) ?? [] };
    }),
    indexes: indexes.rows.map((row) => ({
      table: String(row["table_name"]),
      name: String(row["name"]),
      definition: String(row["definition"]),
    })),
    constraints: constraints.rows.map((row) => ({
      table: String(row["table_name"]),
      name: String(row["name"]),
      definition: String(row["definition"]),
    })),
  };
}

/**
 * The catalog path and the output settings a definition's text depends on,
 * fixed to the server defaults with `TimeZone` at UTC. Transaction-local, so
 * the ledger and everything after the transaction keep the session's own.
 */
export const CATALOG_READ_SETTINGS = `SELECT set_config('search_path', 'pg_catalog, pg_temp', true),
       set_config('TimeZone', 'UTC', true),
       set_config('DateStyle', 'ISO, MDY', true),
       set_config('IntervalStyle', 'postgres', true),
       set_config('extra_float_digits', '1', true)`;

/**
 * The description a package records for its baseline: run the baseline on an
 * empty database, then read its tables with this. `db` is one session; the
 * read is its own read-only transaction.
 */
export async function describeSchemaObjects(
  db: Queryable,
  options: { schema: string; tables: readonly string[] },
): Promise<SchemaObjects> {
  const schema = assertIdentifier(options.schema, "schema");
  for (const table of options.tables) assertIdentifier(table, "table");
  await db.query("BEGIN READ ONLY");
  try {
    await db.query(CATALOG_READ_SETTINGS);
    const objects = await readSchemaObjects(db, schema, options.tables);
    await db.query("COMMIT");
    return objects;
  } catch (cause) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw cause;
  }
}

/** Refuses a description whose names are not lowercase identifiers or whose indexes and constraints name a table it does not list. */
export function assertSchemaObjects(objects: SchemaObjects, what = "baseline objects"): void {
  assertIdentifier(objects.schema, `${what} schema`);
  const tables = new Set<string>();
  for (const table of objects.tables) {
    assertIdentifier(table.name, `${what} table`);
    if (tables.has(table.name)) throw new Error(`runtime-pg: ${what} list table "${table.name}" twice.`);
    tables.add(table.name);
  }
  if (tables.size === 0) throw new Error(`runtime-pg: ${what} list no table.`);
  for (const owned of [...objects.indexes, ...objects.constraints]) {
    if (!tables.has(owned.table)) {
      throw new Error(`runtime-pg: ${what} name "${owned.name}" on table "${owned.table}", which they do not list.`);
    }
  }
}

function columnText(column: SchemaColumn): string {
  const parts = [column.type];
  if (column.collation !== null) parts.push(`COLLATE ${column.collation}`);
  parts.push(column.nullable ? "NULL" : "NOT NULL");
  if (column.identity !== null) parts.push(`GENERATED ${column.identity === "always" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`);
  if (column.generated !== null) parts.push(`GENERATED ALWAYS AS (${column.default ?? ""}) ${column.generated.toUpperCase()}`);
  else if (column.default !== null) parts.push(`DEFAULT ${column.default}`);
  return parts.join(" ");
}

/** Each difference, as a phrase naming the object; empty when `found` matches `expected` over the expected tables. */
export function compareSchemaObjects(expected: SchemaObjects, found: SchemaObjects): string[] {
  const schema = expected.schema;
  const differences: string[] = [];
  const foundTables = new Map(found.tables.map((table) => [table.name, table]));
  const owned = new Set(expected.tables.map((table) => table.name));

  for (const table of expected.tables) {
    const qualified = `${schema}.${table.name}`;
    const live = foundTables.get(table.name);
    if (live === undefined) {
      differences.push(`table ${qualified} is missing`);
      continue;
    }
    if (live.partitionKey !== table.partitionKey) {
      differences.push(
        `table ${qualified} is partitioned by ${live.partitionKey ?? "nothing"}, expected ${table.partitionKey ?? "nothing"}`,
      );
    }
    const liveColumns = new Map(live.columns.map((column) => [column.name, column]));
    const expectedNames = new Set(table.columns.map((column) => column.name));
    for (const column of table.columns) {
      const match = liveColumns.get(column.name);
      if (match === undefined) {
        differences.push(`column ${qualified}.${column.name} is missing`);
      } else if (columnText(match) !== columnText(column)) {
        differences.push(`column ${qualified}.${column.name} is ${columnText(match)}, expected ${columnText(column)}`);
      }
    }
    for (const column of live.columns) {
      if (!expectedNames.has(column.name)) differences.push(`column ${qualified}.${column.name} is not in the baseline`);
    }
    const shared = (columns: readonly SchemaColumn[]) =>
      columns.filter((column) => expectedNames.has(column.name) && liveColumns.has(column.name)).map((column) => column.name);
    const liveOrder = shared(live.columns).join(", ");
    const expectedOrder = shared(table.columns).join(", ");
    if (liveOrder !== expectedOrder) {
      differences.push(`table ${qualified} has its columns in the order ${liveOrder}, expected ${expectedOrder}`);
    }
  }

  const compareDefined = (
    kind: "index" | "constraint",
    expectedList: readonly (SchemaIndex | SchemaConstraint)[],
    foundList: readonly (SchemaIndex | SchemaConstraint)[],
  ): void => {
    const key = (item: SchemaIndex | SchemaConstraint) => `${item.table}\u0000${item.name}`;
    const label = (item: SchemaIndex | SchemaConstraint) => `${kind} ${item.name} on ${schema}.${item.table}`;
    const live = new Map(foundList.filter((item) => owned.has(item.table)).map((item) => [key(item), item]));
    const wanted = new Set(expectedList.map(key));
    for (const item of expectedList) {
      // A table already reported missing has nothing more to say.
      if (!foundTables.has(item.table)) continue;
      const match = live.get(key(item));
      if (match === undefined) differences.push(`${label(item)} is missing`);
      else if (match.definition !== item.definition) {
        differences.push(`${label(item)} is "${match.definition}", expected "${item.definition}"`);
      }
    }
    for (const item of live.values()) {
      if (!wanted.has(key(item))) differences.push(`${label(item)} is not in the baseline`);
    }
  };
  compareDefined("index", expected.indexes, found.indexes);
  compareDefined("constraint", expected.constraints, found.constraints);
  return differences;
}
