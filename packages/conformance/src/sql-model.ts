/**
 * The one SQL model of a set of migrations and `role-split.sql`, read in the
 * order given: the schemas, tables and views they leave standing, with each
 * table's owner, row-level security, policies, partitions and foreign keys,
 * each column's type and default, its indexes, primary key and unique
 * constraints, each in-place column rename or retype, the domains and
 * composite types, the roles and their attributes, every grant on a table,
 * its columns, a schema, a database or a configuration parameter, the grant
 * options, the memberships, the grants too wide
 * to read one table at a time, and what no parse here decides.
 * `checkMigrations`, `checkRoleSplit`, `checkRoleSplitReach`,
 * `checkRowLevelSecurity`, `checkRowLevelSecurityReach` and
 * `checkGrantSufficiency` read it, and `checkRepository` builds it once per
 * app (`sqlOf`).
 *
 * A table is keyed `schema.table`, its name resolved as PostgreSQL resolves
 * it: the schema written, else the search path of the file, which a
 * top-level `SET search_path` or `RESET search_path` sets and each file starts
 * at the default, `public`. An unqualified name is looked up first among the
 * temporary tables, then in each schema of the path in turn, and one no
 * schema holds, or one a `CREATE` names, is in the first schema of the path.
 * A temporary table is keyed `pg_temp.table` and kept apart
 * (`temporaryTables`). Not read: a search path a role, a database, a
 * connection or `set_config` sets, and a `$user` entry. A domain or
 * composite type is keyed by its unqualified name.
 */

import { registryEntries } from "./attestations.js";
import { cite } from "./cite.js";
import type { AppView } from "./check.js";
import { MIGRATION_DIRECTORIES } from "./migration-files.js";
import type { MigrationSource } from "./sql.js";
import { NO_PRODUCTION_DATABASE } from "./repository-shape.js";
import { filesUnder } from "./repository-tree.js";
import type { RepositoryTree } from "./repository-tree.js";
import {
  type ColumnChange,
  IDENT,
  QNAME,
  alterTable,
  columnChange,
  columnList,
  createTable,
  dropTables,
  isIdent,
  isQname,
  nameParts,
  parenGroup,
  splitKeyword,
  parseSql,
  splitTop,
  stripSql,
  tableAction,
  tableName,
  unquote,
} from "./sql.js";

export const ROLE_SPLIT_FILE = "role-split.sql";

const TABLE_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"];
const SCHEMA_PRIVILEGES = ["USAGE", "CREATE"];
const DATABASE_PRIVILEGES = ["CREATE", "CONNECT", "TEMPORARY", "TEMP"];
/** Object kinds a `GRANT` names that are not tables, schemas or databases. */
const OTHER_OBJECTS =
  /^(?:SEQUENCE|DOMAIN|FOREIGN|FUNCTION|PROCEDURE|ROUTINE|LANGUAGE|LARGE|PARAMETER|TABLESPACE|TYPE|ALL\s+(?:SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES))\b/i;
/**
 * The grantee `PUBLIC`, held under the name PostgreSQL reserves for it: a
 * grantee whose unquoted name is `public` (`PUBLIC`, `"public"`) is it, and
 * a quoted `"PUBLIC"` is a role of that name.
 */
export const PUBLIC = "public";

export interface SqlPolicy {
  name: string;
  file: string;
  /** Empty: every role. */
  roles: string[];
  /** `AS RESTRICTIVE`: ANDed with the permissive policies. */
  restrictive: boolean;
  /** `ALL`, `SELECT`, `INSERT`, `UPDATE` or `DELETE`. */
  command: string;
  /** Its `USING` is the constant `true` — a missing one is `(true)` for every command but `INSERT` — or it is `FOR INSERT` and its `WITH CHECK` is. */
  constant: boolean;
  /** It has a `USING` that is not the constant `true`. */
  predicate: boolean;
}

export interface SqlColumn {
  /** The file whose statement created it; absent where an `IF NOT EXISTS` may have created nothing or a statement only altered it. */
  added?: string | undefined;
  /** The file that gave it its type. */
  typed: string;
  /** Lower case, unquoted, single-spaced, with no array suffix; empty where no file here states it. */
  type: string;
  /** A default, an identity, a generated expression or a serial type fills it. */
  generated: boolean;
}

/** An index, primary key or unique constraint, under the name it was given or the one PostgreSQL gives it. */
export interface SqlIndex {
  name: string;
  /** The columns it leads with, in order; an expression is `(expr)`. */
  columns: string[];
  unique: boolean;
}

export interface SqlTable {
  schema: string;
  name: string;
  /** The file of its `CREATE TABLE`; absent for a table these files only alter. */
  file?: string | undefined;
  owner?: string | undefined;
  rowLevelSecurity: boolean;
  forced: boolean;
  policies: SqlPolicy[];
  /** The table this one is a partition of. */
  partitionOf?: string | undefined;
  /** The tables it `INHERITS`. */
  inherits?: string[] | undefined;
  /** The keys it held before each `RENAME TO` or `SET SCHEMA`. */
  formerly?: string[] | undefined;
  /** The tables and views the query it was filled from names, for a `CREATE TABLE ... AS`. */
  copiedFrom?: string[] | undefined;
  /** Each column, in the order the files add it. */
  columns: Map<string, SqlColumn>;
  /** Its indexes, primary key and unique constraints. */
  indexes: SqlIndex[];
  /** `columns` is absent where the key is made `USING INDEX` from an index no file here creates. */
  primaryKey?: { name: string; columns?: string[] | undefined; index?: string | undefined } | undefined;
  /** Some of its columns come from a `LIKE`, which no file here states. */
  copied: boolean;
}

/** A column renamed or retyped in place. */
export interface SqlColumnChange extends ColumnChange {
  file: string;
  /** The table's key; absent where the name is no table name, as a `format()` placeholder is. */
  table?: string | undefined;
  /** The table as the statement writes it. */
  written: string;
  /** The same file created the column, alone or with its table. */
  created: boolean;
  /** Made inside a dollar-quoted body. */
  body: boolean;
}

export interface SqlView {
  /** The file of its `CREATE`. */
  file: string;
  materialized: boolean;
  /** The `FROM` and `JOIN` targets its defining query names, keyed as a table is; a source reached through another view or a function is not followed. */
  sources: string[];
  /** `security_invoker` is on: it reads as the role that queries it, not as its owner. */
  invoker?: boolean | undefined;
}

export interface SqlModel {
  /** Schemas a `CREATE SCHEMA` names. */
  schemas: Set<string>;
  schemaOwners: Map<string, string>;
  /** Database, then the role an `ALTER DATABASE ... OWNER TO` or a `CREATE DATABASE ... OWNER` makes its owner. */
  databaseOwners: Map<string, string>;
  /** Keyed `schema.table`. */
  tables: Map<string, SqlTable>;
  /** Temporary tables, keyed `pg_temp.table`. */
  temporaryTables: Map<string, SqlTable>;
  /** Views and materialized views a `CREATE` names, keyed as a table is. */
  views: Map<string, SqlView>;
  /**
   * `from` is the referencing table's key and `to` the referenced table's,
   * resolved through the file's search path as PostgreSQL resolves it; an unnamed one carries the name PostgreSQL gives it,
   * `<table>_<columns>_fkey` from the table's name where it was made, with a
   * numeric suffix where the table holds that name already. `body`: stated
   * inside a dollar-quoted body.
   */
  foreignKeys: { file: string; from: string; to: string; name: string; columns: string[]; onDelete: boolean; body: boolean }[];
  /** Each column renamed or retyped in place, in the order the files make the change. */
  columnChanges: SqlColumnChange[];
  /** Each domain and composite type, by its unqualified name, with the types it is built on, in the order the files create them. */
  types: Map<string, { file: string; types: string[] }>;
  /** Each role a statement creates or alters, with its attributes. */
  roles: Map<string, Set<string>>;
  /** Role, then table key, then privileges. */
  tableGrants: Map<string, Map<string, Set<string>>>;
  /** Role, then table key, then the privileges granted on the whole table, not on columns of it. */
  wholeTableGrants: Map<string, Map<string, Set<string>>>;
  /** Role, then table key, then privilege, then the columns a column-level grant names; a column-level revoke takes them back. */
  columnGrants: Map<string, Map<string, Map<string, Set<string>>>>;
  /** Role, then schema, then privileges. */
  schemaGrants: Map<string, Map<string, Set<string>>>;
  /** Role, then database, then privileges. */
  databaseGrants: Map<string, Map<string, Set<string>>>;
  /** Role, then `TABLE <key>`, `SCHEMA <name>` or `DATABASE <name>`, then the privileges it holds `WITH GRANT OPTION`, a column-level one as `SELECT (id)`. */
  grantOptions: Map<string, Map<string, Set<string>>>;
  /** Role, then configuration parameter, then `SET` and `ALTER SYSTEM`. */
  parameterGrants: Map<string, Map<string, Set<string>>>;
  /** `set` is false for `WITH SET FALSE`, which no `SET ROLE` crosses. */
  memberships: { member: string; of: string; inherit: boolean | undefined; set?: boolean | undefined }[];
  /** A grant by default privileges or over a whole schema. */
  wide: { file: string; what: string }[];
  /** What no parse here decides. */
  undecided: { file: string; what: string }[];
  /** @deprecated `readSql` follows every table rename, so none is left to list; always empty. */
  renamed: { file: string; from: string; to: string }[];
  /** `GRANT` statements read, per file. */
  grantStatements: Map<string, number>;
}

export const schemaOf = (key: string): string => key.slice(0, key.indexOf("."));
export const nameOf = (key: string): string => key.slice(key.indexOf(".") + 1);
const short = (statement: string): string => statement.replace(/\s+/g, " ").slice(0, 80);
/** A table key as a finding names it: the bare name in `public`, else `schema.table`. */
export const tableLabel = (key: string): string => (schemaOf(key) === "public" ? nameOf(key) : key);

/** The schema PostgreSQL keeps a session's temporary tables in. */
const TEMP_SCHEMA = "pg_temp";
/** The search path a file starts at. */
const DEFAULT_PATH: readonly string[] = ["public"];
const SET_PATH = /^SET\s+(?:(?:LOCAL|SESSION)\s+)?search_path\s*(?:TO|=)\s*(.*)$/is;

const ON_DELETE = /\bON\s+DELETE\s+(?:CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)\b/i;
/** A serial type, which a sequence fills. */
const SERIAL = /^(?:pg_catalog\.)?(?:small|big)?serial[248]?$/;
/** Where a column definition's type ends and its constraints begin. */
const COLUMN_CONSTRAINT = /\s(?:CONSTRAINT|NOT\s+NULL|NULL|DEFAULT|PRIMARY\s+KEY|UNIQUE|CHECK|REFERENCES|GENERATED|COLLATE|STORAGE|COMPRESSION|USING)\b/i;
/** Parenthesised text, two levels deep, for a reader of the words outside it. */
const PARENTHESISED = /\([^()]*(?:\([^()]*\)[^()]*)*\)/g;

/** The type a definition writes before its constraints: lower case, unquoted, single-spaced, with no array suffix. */
function typeBefore(text: string): string {
  const end = COLUMN_CONSTRAINT.exec(` ${text}`);
  return (end === null ? text : text.slice(0, Math.max(end.index - 1, 0)))
    .replace(/"/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\s*([().,[\]])\s*/g, "$1")
    .replace(/(?:\[\d*\]| array(?:\[\d*\])?)+$/, "")
    .trim();
}

/** An identifier, or the placeholder a `format()` string puts in its place. */
const BODY_IDENT = String.raw`(?:${IDENT}|%\w)`;

/** Every rename or retype an `ALTER TABLE` in a dollar-quoted body makes, with the table as written. */
function bodyChanges(body: string): (ColumnChange & { table: string })[] {
  // The statements a body runs are often `format()` text, so its literals stay.
  const code = stripSql(body, undefined, { keepLiterals: true });
  const found: (ColumnChange & { table: string })[] = [];
  for (const alter of code.matchAll(/\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(\S+)\s+([^;]*)/gi)) {
    for (const action of splitTop(alter[2] ?? "", ",")) {
      const change = columnChange(action, BODY_IDENT);
      if (change !== undefined) found.push({ ...change, table: alter[1] ?? "" });
    }
  }
  return found;
}

function nested<K, V>(map: Map<string, Map<K, V>>, key: string): Map<K, V> {
  let inner = map.get(key);
  if (inner === undefined) {
    inner = new Map();
    map.set(key, inner);
  }
  return inner;
}

/**
 * Whether an expression, its literals already blanked, is `true` whatever the
 * row: `true`, `true::boolean`, `NOT false`, a number or a column compared
 * with itself, any of those ORed with anything, or all of them ANDed.
 */
export function isConstantTrue(expression: string): boolean {
  let text = expression.trim();
  while (text.startsWith("(") && parenGroup(text)?.after.trim() === "") text = text.slice(1, -1).trim();
  const any = splitKeyword(text, "OR");
  if (any.length > 1) return any.some(isConstantTrue);
  const all = splitKeyword(text, "AND");
  if (all.length > 1) return all.every(isConstantTrue);
  if (/^true(?:\s*::\s*bool(?:ean)?)?$/i.test(text) || /^NOT\s+false$/i.test(text)) return true;
  const same = new RegExp(`^(\\d+(?:\\.\\d+)?|${QNAME})\\s*(?:=|<=|>=|IS\\s+NOT\\s+DISTINCT\\s+FROM)\\s*(\\d+(?:\\.\\d+)?|${QNAME})$`, "i").exec(text);
  return same !== null && !/^(?:true|false|null)$/i.test(same[1] ?? "") && (same[1] ?? "").replace(/\s+/g, "") === (same[2] ?? "").replace(/\s+/g, "");
}

/** The identifiers of a comma list starting at `tokens[at]`. */
function identList(tokens: readonly string[], at: number): string[] {
  const out: string[] = [];
  for (let i = at; i < tokens.length; i += 2) {
    const token = tokens[i];
    if (token === undefined || !isIdent(token)) break;
    out.push(unquote(token));
    if (tokens[i + 1] !== ",") break;
  }
  return out;
}

const BODY_UNDECIDED: readonly (readonly [RegExp, string])[] = [
  [/\b(?:GRANT|REVOKE)\b[\s\S]*?\b(?:TO|FROM)\b/i, "grants or revokes"],
  [/\bALTER\s+DEFAULT\s+PRIVILEGES\b/i, "sets default privileges"],
  [/\bOWNER\s+TO\b/i, "changes an owner"],
  [/\bROW\s+LEVEL\s+SECURITY\b|\b(?:CREATE|ALTER|DROP)\s+POLICY\b/i, "changes row-level security or a policy"],
  [/\bCREATE\s+(?:OR\s+REPLACE\s+)?MATERIALIZED\s+VIEW\b/i, "creates a materialized view"],
  [/\b(?:SUPERUSER|BYPASSRLS)\b/i, "names SUPERUSER or BYPASSRLS"],
  [/\bSET\s+(?:(?:LOCAL|SESSION)\s+)?search_path\b|\bRESET\s+(?:search_path|ALL)\b/i, "sets the search path, so the names the file's later statements write are not read"],
];

/**
 * A `FROM`, `JOIN` or `TABLE` target with its alias, the optional `ONLY` each
 * keyword and each comma item may carry included, and the comma list of them
 * a `FROM` takes. The list is read by lookahead, so a keyword the alias
 * pattern takes (`FROM a JOIN b`) leaves the next `JOIN` to match on its own.
 */
const SOURCE_ITEM = String.raw`(?:ONLY\s+)?${QNAME}(?:\s+(?:AS\s+)?${IDENT})?`;
const SOURCE_LIST = new RegExp(String.raw`\b(?:FROM|JOIN|TABLE)\s+(?=(?:ONLY\s+)?(${SOURCE_ITEM}(?:\s*,\s*${SOURCE_ITEM})*))`, "gi");

/** The tables the defining query after a view's name names after `FROM`, `JOIN` or `TABLE`, `ONLY` included, subqueries included, keyed as a table is. */
function viewSources(afterName: string, keyOf: (written: string) => string): string[] {
  const as = /\bAS\b/i.exec(afterName);
  // `ONLY (t)` is `ONLY t` written with parentheses.
  const query = (as === null ? "" : afterName.slice(as.index + 2)).replace(new RegExp(String.raw`\bONLY\s*\(\s*(${QNAME})\s*\)`, "gi"), "ONLY $1");
  const out = new Set<string>();
  for (const match of query.matchAll(SOURCE_LIST)) {
    for (const item of splitTop(match[1] ?? "", ",")) {
      const name = new RegExp(`^${QNAME}`).exec(item.replace(/^ONLY\s+/i, ""))?.[0];
      if (name !== undefined) out.add(keyOf(name));
    }
  }
  return [...out].sort();
}

/** Whether a view's options turn `security_invoker` on; a bare name is `true`, and a quoted value is read from the literals the parse blanked. */
function invokerOption(options: string | undefined, literals: readonly string[]): boolean {
  let at = 0;
  const value = /\bsecurity_invoker\b\s*(?:=\s*(\w+))?/i.exec((options ?? "").replace(/''/g, () => literals[at++] ?? ""));
  return value !== null && (value[1] === undefined || /^(?:true|t|on|yes|y|1)$/i.test(value[1]));
}

/** The roles, grants, owners, tables, policies and foreign keys the files state, in the order given. */
export function readSql(sources: readonly MigrationSource[]): SqlModel {
  const model: SqlModel = {
    schemas: new Set(),
    schemaOwners: new Map(),
    databaseOwners: new Map(),
    tables: new Map(),
    temporaryTables: new Map(),
    views: new Map(),
    foreignKeys: [],
    columnChanges: [],
    types: new Map(),
    roles: new Map(),
    tableGrants: new Map(),
    wholeTableGrants: new Map(),
    columnGrants: new Map(),
    schemaGrants: new Map(),
    databaseGrants: new Map(),
    grantOptions: new Map(),
    parameterGrants: new Map(),
    memberships: [],
    wide: [],
    undecided: [],
    renamed: [],
    grantStatements: new Map(),
  };

  /** The search path of the file being read, `$user` left out. */
  let path: readonly string[] = DEFAULT_PATH;
  const holder = (key: string): Map<string, SqlTable> => (schemaOf(key) === TEMP_SCHEMA ? model.temporaryTables : model.tables);
  const standing = (key: string): SqlTable | undefined => holder(key).get(key);
  /** The key a written table name resolves to; `creating` for the name a `CREATE` gives. */
  const resolve = (written: string, creating = false): string => {
    const parts = nameParts(written);
    const name = parts.at(-1) ?? unquote(written);
    if (parts.length > 1) return `${parts[parts.length - 2] ?? ""}.${name}`;
    if (!creating) {
      if (model.temporaryTables.has(`${TEMP_SCHEMA}.${name}`)) return `${TEMP_SCHEMA}.${name}`;
      const found = path.find((schema) => model.tables.has(`${schema}.${name}`) || model.views.has(`${schema}.${name}`));
      if (found !== undefined) return `${found}.${name}`;
    }
    return `${path[0] ?? "public"}.${name}`;
  };
  const tableOf = (key: string): SqlTable => {
    let table = standing(key);
    if (table === undefined) {
      table = { schema: schemaOf(key), name: nameOf(key), rowLevelSecurity: false, forced: false, policies: [], columns: new Map(), indexes: [], copied: false };
      holder(key).set(key, table);
    }
    return table;
  };
  /** The name PostgreSQL gives an unnamed constraint or index: `base`, or `base1`, `base2`… where the table holds that name already. */
  const chosen = (key: string, base: string): string => {
    const table = standing(key);
    const taken = new Set([
      ...model.foreignKeys.filter((fk) => fk.from === key).map((fk) => fk.name),
      ...(table?.indexes ?? []).map((index) => index.name),
      ...(table?.primaryKey === undefined ? [] : [table.primaryKey.name]),
    ]);
    let name = base;
    for (let n = 1; taken.has(name); n += 1) name = `${base}${n}`;
    return name;
  };
  /** Drops the constraint or index of that name from the table. */
  const dropNamed = (key: string, name: string): void => {
    model.foreignKeys = model.foreignKeys.filter((fk) => fk.from !== key || fk.name !== name);
    const table = standing(key);
    if (table === undefined) return;
    table.indexes = table.indexes.filter((index) => index.name !== name);
    if (table.primaryKey?.name === name) table.primaryKey = undefined;
  };
  /** The primary key or unique constraint a table constraint states, or the one inline in the definition of `own`. */
  const keyClause = (key: string, table: SqlTable, clause: string, own?: string): void => {
    if (own !== undefined) {
      const flat = clause.replace(PARENTHESISED, "()");
      const inline = new RegExp(`(?:\\bCONSTRAINT\\s+(${IDENT})\\s+)?\\b(PRIMARY\\s+KEY|UNIQUE)\\b`, "i").exec(flat);
      if (inline?.[2] === undefined) return;
      const primary = /^PRIMARY/i.test(inline[2]);
      const name = inline[1] === undefined ? chosen(key, primary ? `${table.name}_pkey` : `${table.name}_${own}_key`) : unquote(inline[1]);
      table.indexes.push({ name, columns: [own], unique: true });
      if (primary) table.primaryKey = { name, columns: [own] };
      return;
    }
    const named = new RegExp(`^CONSTRAINT\\s+(${IDENT})\\s+`, "i").exec(clause);
    const body = named === null ? clause : clause.slice(named[0].length);
    const keyed = /^(PRIMARY\s+KEY|UNIQUE)\b(.*)$/is.exec(body);
    if (keyed?.[1] === undefined) return;
    const primary = /^PRIMARY/i.test(keyed[1]);
    const index = new RegExp(`^\\s*USING\\s+INDEX\\s+(${IDENT})`, "i").exec(keyed[2] ?? "");
    if (index?.[1] !== undefined) {
      const from = unquote(index[1]);
      if (primary) {
        const columns = table.indexes.find((held) => held.unique && held.name === from)?.columns;
        table.primaryKey = { name: named?.[1] === undefined ? from : unquote(named[1]), columns, index: from };
      }
      return;
    }
    const group = parenGroup(keyed[2] ?? "");
    if (group === undefined) return;
    const columns = columnList(group.inside);
    const name = named?.[1] === undefined ? chosen(key, primary ? `${table.name}_pkey` : `${table.name}_${columns.join("_")}_key`) : unquote(named[1]);
    table.indexes.push({ name, columns, unique: true });
    if (primary) table.primaryKey = { name, columns };
  };
  /** A column definition: its type and default, then its inline constraints; a column already standing keeps its type. */
  const column = (file: string, key: string, table: SqlTable, definition: string, created: boolean): void => {
    const match = new RegExp(`^(${IDENT})\\s+(.*)$`, "s").exec(definition);
    if (match?.[1] === undefined) return;
    const name = unquote(match[1]);
    const rest = match[2] ?? "";
    const type = typeBefore(rest);
    if (!table.columns.has(name)) {
      table.columns.set(name, { added: created ? file : undefined, typed: file, type, generated: SERIAL.test(type) || /\b(?:DEFAULT|GENERATED)\b/i.test(rest.replace(PARENTHESISED, "()")) });
    }
    keyClause(key, table, rest, name);
    references(file, key, definition);
  };
  /** The table's emptied columns, keys and foreign keys, for a `CREATE` that makes it afresh. */
  const emptied = (key: string, table: SqlTable): void => {
    table.columns = new Map();
    table.indexes = [];
    table.primaryKey = undefined;
    table.copied = false;
    table.partitionOf = undefined;
    table.inherits = undefined;
    table.formerly = undefined;
    table.copiedFrom = undefined;
    model.foreignKeys = model.foreignKeys.filter((fk) => fk.from !== key);
  };
  /** Every map of a role's grants, its `from` key moved to `to`. */
  const rekey = <V>(grants: Map<string, Map<string, V>>, from: string, to: string): void => {
    for (const held of grants.values()) {
      const value = held.get(from);
      if (value === undefined) continue;
      held.delete(from);
      held.set(to, value);
    }
  };
  /**
   * A table's `RENAME TO` or `SET SCHEMA`: it keeps what it holds under its new
   * key, and so do its foreign keys either way, its grants, its partitions and
   * the views that read it, as PostgreSQL keeps them on the table itself.
   */
  const moveTable = (from: string, to: string): void => {
    const table = tableOf(from);
    holder(from).delete(from);
    holder(to).set(to, { ...table, schema: schemaOf(to), name: nameOf(to), formerly: [...(table.formerly ?? []), from] });
    for (const fk of model.foreignKeys) {
      if (fk.from === from) fk.from = to;
      if (fk.to === from) fk.to = to;
    }
    rekey(model.tableGrants, from, to);
    rekey(model.wholeTableGrants, from, to);
    rekey(model.columnGrants, from, to);
    rekey(model.grantOptions, `TABLE ${from}`, `TABLE ${to}`);
    const moved = (key: string): string => (key === from ? to : key);
    for (const other of model.tables.values()) {
      if (other.partitionOf === from) other.partitionOf = to;
      other.inherits = other.inherits?.map(moved);
      other.copiedFrom = other.copiedFrom?.map(moved);
    }
    for (const view of model.views.values()) view.sources = view.sources.map((source) => (source === from ? to : source));
  };
  /** A column's `RENAME`: the column, its indexes and keys, its foreign keys and its column grants name it by its new name. */
  const renameColumn = (key: string, column: string, to: string): void => {
    const table = standing(key);
    const held = table?.columns.get(column);
    if (table !== undefined && held !== undefined) {
      table.columns.delete(column);
      table.columns.set(to, held);
    }
    const renamed = (columns: string[]): string[] => columns.map((name) => (name === column ? to : name));
    for (const index of table?.indexes ?? []) index.columns = renamed(index.columns);
    if (table?.primaryKey?.columns !== undefined) table.primaryKey.columns = renamed(table.primaryKey.columns);
    for (const fk of model.foreignKeys) if (fk.from === key) fk.columns = renamed(fk.columns);
    for (const held of model.columnGrants.values()) {
      for (const columns of held.get(key)?.values() ?? []) {
        if (!columns.delete(column)) continue;
        columns.add(to);
      }
    }
  };
  const roleOf = (name: string): Set<string> => {
    let attributes = model.roles.get(name);
    if (attributes === undefined) {
      attributes = new Set();
      model.roles.set(name, attributes);
    }
    return attributes;
  };
  /** The foreign key one column definition, table constraint or `ADD` action states, under the name PostgreSQL gives it. */
  const references = (file: string, from: string, clause: string, body = false): void => {
    const reference = new RegExp(`\\bREFERENCES\\s+(${QNAME})(.*)$`, "is").exec(clause);
    if (reference?.[1] === undefined) return;
    const text = clause.replace(/^ADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?/i, "");
    const named = new RegExp(`\\bCONSTRAINT\\s+(${IDENT})\\s+(?:FOREIGN\\s+KEY|REFERENCES)\\b`, "i").exec(text)?.[1];
    const listed = /\bFOREIGN\s+KEY\s*\(([^)]*)\)/i.exec(text)?.[1];
    const columns = (listed === undefined ? [new RegExp(`^(${IDENT})`).exec(text)?.[1] ?? ""] : splitTop(listed, ",")).map(unquote);
    const name = named === undefined ? chosen(from, `${nameOf(from)}_${columns.join("_")}_fkey`) : unquote(named);
    model.foreignKeys.push({ file, from, to: resolve(reference[1]), columns, name, onDelete: ON_DELETE.test(reference[2] ?? ""), body });
  };
  /** The grantees of a list, or `undefined` where one is not a role name. */
  const grantees = (text: string): string[] | undefined => {
    const out: string[] = [];
    for (const item of splitTop(text, ",")) {
      const name = item.replace(/^(?:GROUP|ROLE)\s+/i, "");
      if (isIdent(name) && unquote(name) === PUBLIC) out.push(PUBLIC);
      else if (!isIdent(name) || /^(?:CURRENT_USER|CURRENT_ROLE|SESSION_USER)$/i.test(name)) return undefined;
      else out.push(unquote(name));
    }
    return out.length === 0 ? undefined : out;
  };
  /** The privileges of a list over `known`, `ALL` spelled out, each with the columns it names; `undefined` where one is not in it. */
  const privileges = (text: string, known: readonly string[]): { name: string; columns: string[] | undefined }[] | undefined => {
    const out: { name: string; columns: string[] | undefined }[] = [];
    for (const item of splitTop(text, ",")) {
      const match = /^([A-Za-z]+)(?:\s+PRIVILEGES)?\s*(?:\((.*)\))?$/is.exec(item);
      const name = match?.[1]?.toUpperCase();
      const columns = match?.[2] === undefined ? undefined : splitTop(match[2], ",").map(unquote);
      if (name === "ALL") out.push(...known.map((privilege) => ({ name: privilege, columns })));
      else if (name !== undefined && known.includes(name)) out.push({ name, columns });
      else return undefined;
    }
    return out.length === 0 ? undefined : out;
  };

  /** A grant's `WITH GRANT OPTION` on one object, or what a revoke of the privileges or of the option alone takes back. */
  const grantOption = (role: string, object: string, held: readonly { name: string; columns: string[] | undefined }[], revoke: boolean): void => {
    const target = nested(model.grantOptions, role);
    const set = target.get(object) ?? new Set<string>();
    for (const { name, columns } of held) {
      for (const label of columns === undefined ? [name] : columns.map((column) => `${name} (${column})`)) {
        if (!revoke) set.add(label);
        else {
          set.delete(label);
          // A table-level revoke takes the column-level grants of the privilege with it.
          if (columns === undefined) for (const other of [...set]) if (other.startsWith(`${name} (`)) set.delete(other);
        }
      }
    }
    if (set.size > 0) target.set(object, set);
    else target.delete(object);
  };
  /** A `GRANT` or `REVOKE` on configuration parameters. */
  const parameters = (listed: string, names: string, to: string, revoke: boolean): void => {
    const held = splitTop(listed, ",").flatMap((item) => (/^ALL\b/i.test(item) ? ["SET", "ALTER SYSTEM"] : [item.toUpperCase().replace(/\s+/g, " ")]));
    for (const role of grantees(to) ?? []) {
      for (const name of splitTop(names, ",").map(unquote)) {
        const target = nested(model.parameterGrants, role);
        const set = target.get(name) ?? new Set<string>();
        for (const privilege of held) {
          if (revoke) set.delete(privilege);
          else set.add(privilege);
        }
        target.set(name, set);
      }
    }
  };

  /** One `GRANT` or `REVOKE`; false where its shape is not read. */
  const grant = (file: string, statement: string, revoke: boolean): boolean => {
    // Groups: the option a REVOKE takes back alone, the privileges or roles, (the object,) the grantees, a GRANT's WITH.
    const head = revoke ? String.raw`^REVOKE\s+(?:(GRANT|ADMIN|INHERIT|SET)\s+OPTION\s+FOR\s+)?` : String.raw`^GRANT\s+()`;
    const tail = revoke
      ? String.raw`\s+FROM\s+(.+?)(?:\s+GRANTED\s+BY\s+\S+)?(?:\s+(?:CASCADE|RESTRICT))?$`
      : String.raw`\s+TO\s+(.+?)(?:\s+WITH\s+(.+?))?(?:\s+GRANTED\s+BY\s+\S+)?$`;
    const on = new RegExp(String.raw`${head}(.+?)\s+ON\s+(.+?)${tail}`, "is").exec(statement);
    if (on !== null) {
      const object = (on[3] ?? "").trim();
      const parameter = /^PARAMETER\s+(.*)$/is.exec(object);
      if (parameter !== null && (on[1] ?? "") === "") parameters(on[2] ?? "", parameter[1] ?? "", on[4] ?? "", revoke);
      if (OTHER_OBJECTS.test(object)) return true;
      const roles = grantees(on[4] ?? "");
      if (roles === undefined) return false;
      const optionOnly = on[1] !== undefined && on[1] !== "";
      /** The statement grants the option, or is a revoke, which takes it back. */
      const optional = revoke || /\bGRANT\s+OPTION\b/i.test(on[5] ?? "");
      const whole = /^ALL\s+TABLES\s+IN\s+SCHEMA\s+(.*)$/is.exec(object);
      if (whole !== null) {
        const schemas = splitTop(whole[1] ?? "", ",");
        if (!schemas.every(isIdent)) return false;
        if (!revoke) model.wide.push({ file, what: `grants on every table of ${schemas.map(unquote).join(", ")} at once` });
        else {
          for (const role of roles) {
            const options = model.grantOptions.get(role);
            const taken = privileges(on[2] ?? "", TABLE_PRIVILEGES) ?? [];
            for (const key of [...(options?.keys() ?? [])]) {
              if (key.startsWith("TABLE ") && schemas.map(unquote).includes(schemaOf(key.slice(6)))) grantOption(role, key, taken, true);
            }
          }
        }
        if (revoke && !optionOnly) {
          for (const role of roles) {
            for (const held of [model.tableGrants.get(role), model.wholeTableGrants.get(role), model.columnGrants.get(role)]) {
              for (const key of [...(held?.keys() ?? [])]) {
                if (schemas.map(unquote).includes(schemaOf(key))) held?.delete(key);
              }
            }
          }
        }
        return true;
      }
      const database = /^DATABASE\s+(.*)$/is.exec(object);
      if (database !== null) {
        const names = splitTop(database[1] ?? "", ",");
        const held = privileges(on[2] ?? "", DATABASE_PRIVILEGES);
        if (held === undefined || held.some(({ columns }) => columns !== undefined) || names.length === 0 || !names.every(isIdent)) return false;
        if (optional) for (const role of roles) for (const name of names) grantOption(role, `DATABASE ${unquote(name)}`, held, revoke);
        if (optionOnly) return true;
        for (const role of roles) {
          for (const name of names.map(unquote)) {
            const target = nested(model.databaseGrants, role);
            const set = target.get(name) ?? new Set<string>();
            for (const { name: privilege } of held) {
              if (revoke) set.delete(privilege);
              else set.add(privilege);
            }
            if (set.size > 0) target.set(name, set);
            else target.delete(name);
          }
        }
        return true;
      }
      const schema = /^SCHEMA\s+(.*)$/is.exec(object);
      const names = splitTop(schema?.[1] ?? object.replace(/^TABLE\s+/i, ""), ",");
      const held = privileges(on[2] ?? "", schema === null ? TABLE_PRIVILEGES : SCHEMA_PRIVILEGES);
      if (held === undefined || names.length === 0 || !names.every(schema === null ? isQname : isIdent)) return false;
      if (optional) {
        for (const role of roles) {
          for (const name of names) grantOption(role, schema === null ? `TABLE ${resolve(name)}` : `SCHEMA ${unquote(name)}`, held, revoke);
        }
      }
      if (optionOnly) return true;
      for (const role of roles) {
        for (const name of names) {
          const target = schema === null ? nested(model.tableGrants, role) : nested(model.schemaGrants, role);
          const key = schema === null ? resolve(name) : unquote(name);
          const set = target.get(key) ?? new Set<string>();
          const whole = schema === null ? nested(model.wholeTableGrants, role) : undefined;
          const wholeSet = whole?.get(key) ?? new Set<string>();
          const byColumn = schema === null ? nested(nested(model.columnGrants, role), key) : undefined;
          // A column-level revoke leaves the table-level grant standing; a table-level one takes the columns too.
          for (const { name: privilege, columns } of held) {
            const named = byColumn?.get(privilege) ?? new Set<string>();
            if (!revoke) {
              set.add(privilege);
              if (columns === undefined) wholeSet.add(privilege);
              else for (const column of columns) named.add(column);
            } else if (columns === undefined) {
              set.delete(privilege);
              wholeSet.delete(privilege);
              named.clear();
            } else for (const column of columns) named.delete(column);
            if (named.size > 0) byColumn?.set(privilege, named);
            else byColumn?.delete(privilege);
          }
          if (byColumn !== undefined && byColumn.size === 0) model.columnGrants.get(role)?.delete(key);
          if (set.size > 0) target.set(key, set);
          else target.delete(key);
          if (wholeSet.size > 0) whole?.set(key, wholeSet);
          else whole?.delete(key);
        }
      }
      return true;
    }
    const member = new RegExp(String.raw`${head}(.+?)${tail}`, "is").exec(statement);
    if (member === null) return false;
    const of = splitTop(member[2] ?? "", ",");
    const members = grantees(member[3] ?? "");
    if (members === undefined || !of.every(isIdent)) return false;
    if (member[1] !== undefined && member[1] !== "") return true;
    const option = revoke ? "" : (member[4] ?? "");
    const inherit = /\bINHERIT\s+FALSE\b/i.test(option) ? false : /\bINHERIT\s+(?:TRUE|OPTION)\b/i.test(option) ? true : undefined;
    for (const role of of.map(unquote)) {
      for (const name of members) {
        model.memberships = model.memberships.filter((entry) => !(entry.member === name && entry.of === role));
        if (!revoke) model.memberships.push({ member: name, of: role, inherit, set: /\bSET\s+FALSE\b/i.test(option) ? false : undefined });
      }
    }
    return true;
  };

  for (const { file, sql } of sources) {
    const { bodies, statements, blanks, literal: raw } = parseSql(sql);
    /** The search path in effect where each body stands, in body order. */
    const bodyPaths: (readonly string[])[] = [];
    path = DEFAULT_PATH;
    if (/(?<![\w$])DO\s+(?:LANGUAGE\s+\w+\s+)?E?'/i.test(raw)) model.undecided.push({ file, what: "a DO block has a single-quoted body; dollar-quote it" });
    for (const body of bodies) {
      // Comments and literals are prose; a literal is a statement only where the body runs one.
      const plain = stripSql(body);
      const text = /\bEXECUTE\b/i.test(plain) ? stripSql(body, undefined, { keepLiterals: true }) : plain;
      for (const [pattern, what] of BODY_UNDECIDED) {
        if (pattern.test(text)) model.undecided.push({ file, what: `a dollar-quoted body ${what}` });
      }
    }
    for (const [at, statement] of statements.entries()) {
      const held = blanks[at] ?? [];
      const literals = held.filter((blank) => !blank.body).map((blank) => blank.text);
      for (const blank of held) if (blank.body) bodyPaths.push(path);
      if (/^RESET\s+(?:search_path|ALL)$/i.test(statement)) {
        path = DEFAULT_PATH;
        continue;
      }
      const setPath = SET_PATH.exec(statement);
      if (setPath !== null) {
        // A schema written as a string literal (`TO 'billing'`) is read from the literal the parse blanked.
        const quoted = literals.map((text) => `"${text.replaceAll('"', '""')}"`);
        const items = splitTop(setPath[1] ?? "", ",").map((item) => (item.trim() === "''" ? (quoted.shift() ?? "''") : item.trim()));
        path = items.length === 1 && /^DEFAULT$/i.test(items[0] ?? "") ? DEFAULT_PATH : items.filter(isIdent).map(unquote).filter((schema) => schema !== "$user" && schema !== TEMP_SCHEMA && schema !== "pg_catalog");
        continue;
      }
      const domain = new RegExp(`^CREATE\\s+DOMAIN\\s+(${QNAME})\\s+(?:AS\\s+)?(.*)$`, "is").exec(statement);
      if (domain?.[1] !== undefined) {
        model.types.set(tableName(domain[1]), { file, types: [typeBefore(domain[2] ?? "")] });
        continue;
      }
      const composite = new RegExp(`^CREATE\\s+TYPE\\s+(${QNAME})\\s+AS\\s*(\\(.*)$`, "is").exec(statement);
      if (composite?.[1] !== undefined) {
        const attributes = splitTop(parenGroup(composite[2] ?? "")?.inside ?? "", ",");
        const types = attributes.flatMap((attribute) => {
          const type = new RegExp(`^${IDENT}\\s+(.*)$`, "s").exec(attribute)?.[1];
          return type === undefined ? [] : [typeBefore(type)];
        });
        model.types.set(tableName(composite[1]), { file, types });
        continue;
      }
      const index = new RegExp(`^CREATE\\s+(UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:(?!ON\\b)(${IDENT})\\s+)?ON\\s+(?:ONLY\\s+)?(${QNAME})\\s*(.*)$`, "is").exec(statement);
      if (index?.[3] !== undefined) {
        const group = parenGroup((index[4] ?? "").replace(/^USING\s+\w+\s*/i, ""));
        if (group !== undefined) {
          const key = resolve(index[3]);
          const table = tableOf(key);
          const columns = columnList(group.inside);
          table.indexes.push({ name: index[2] === undefined ? chosen(key, `${table.name}_${columns.join("_")}_idx`) : unquote(index[2]), columns, unique: index[1] !== undefined });
        }
        continue;
      }
      const dropIndex = /^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(.*?)(?:\s+(?:CASCADE|RESTRICT))?$/is.exec(statement);
      if (dropIndex?.[1] !== undefined) {
        // An index sits in its table's schema: the one written, else the first of the path whose tables hold one of that name.
        for (const written of splitTop(dropIndex[1], ",")) {
          const parts = nameParts(written);
          const name = parts.at(-1) ?? "";
          const schemas = parts.length > 1 ? [parts[parts.length - 2]] : [TEMP_SCHEMA, ...path];
          const table = schemas
            .flatMap((schema) => [...model.tables.values(), ...model.temporaryTables.values()].filter((held) => held.schema === schema))
            .find((held) => held.indexes.some((entry) => entry.name === name));
          if (table !== undefined) table.indexes.splice(table.indexes.findIndex((entry) => entry.name === name), 1);
        }
        continue;
      }
      if (/^GRANT\b/i.test(statement) || /^REVOKE\b/i.test(statement)) {
        const revoke = /^REVOKE\b/i.test(statement);
        if (!revoke) model.grantStatements.set(file, (model.grantStatements.get(file) ?? 0) + 1);
        if (!grant(file, statement, revoke)) model.undecided.push({ file, what: `the statement "${short(statement)}" is not read` });
        continue;
      }
      if (/^ALTER\s+DEFAULT\s+PRIVILEGES\b/i.test(statement)) {
        model.wide.push({ file, what: "sets default privileges" });
        continue;
      }

      const createSchema = new RegExp(`^CREATE\\s+SCHEMA\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?!AUTHORIZATION\\b)(${IDENT})(?:\\s+AUTHORIZATION\\s+(${IDENT}))?`, "i").exec(statement);
      if (createSchema?.[1] !== undefined) {
        model.schemas.add(unquote(createSchema[1]));
        if (createSchema[2] !== undefined) model.schemaOwners.set(unquote(createSchema[1]), unquote(createSchema[2]));
        continue;
      }

      const create = createTable(statement);
      if (create !== undefined) {
        const key = create.temporary ? `${TEMP_SCHEMA}.${tableName(create.name)}` : resolve(create.name, true);
        const before = standing(key);
        // `IF NOT EXISTS` on a table a file here created creates nothing; on one these files only alter, it may create none of its columns.
        if (create.ifNotExists && before?.file !== undefined) continue;
        const table = tableOf(key);
        if (!create.ifNotExists) emptied(key, table);
        table.file = file;
        const parent = new RegExp(`^PARTITION\\s+OF\\s+(${QNAME})`, "i").exec(create.rest)?.[1];
        if (parent !== undefined) table.partitionOf = resolve(parent);
        const afterColumns = create.rest.startsWith("(") ? (parenGroup(create.rest)?.after ?? "") : create.rest;
        const inherited = /^\s*INHERITS\s*(\(.*)$/is.exec(afterColumns);
        if (inherited !== null) table.inherits = splitTop(parenGroup(inherited[1] ?? "")?.inside ?? "", ",").map((name) => resolve(name));
        if (/^\s*(?:USING\s+\S+\s+)?(?:WITH\s*\([^)]*\)\s*|WITHOUT\s+OIDS\s+)?(?:TABLESPACE\s+\S+\s+)?AS\b/i.test(afterColumns) && !/\bWITH\s+NO\s+DATA\s*$/i.test(afterColumns)) table.copiedFrom = viewSources(afterColumns, (written) => resolve(written));
        const created = before === undefined || !create.ifNotExists;
        for (const part of splitTop(create.rest.startsWith("(") ? (parenGroup(create.rest)?.inside ?? "") : "", ",")) {
          if (/^LIKE\b/i.test(part)) table.copied = true;
          else if (/^(?:CONSTRAINT|PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b/i.test(part)) {
            keyClause(key, table, part);
            references(file, key, part);
          } else column(file, key, table, part, created);
        }
        continue;
      }

      const view = new RegExp(`^CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:(?:GLOBAL|LOCAL)\\s+)?(TEMP(?:ORARY)?)\\s+)?(?:RECURSIVE\\s+)?(MATERIALIZED\\s+)?VIEW\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${QNAME})`, "i").exec(statement);
      if (view?.[3] !== undefined) {
        if (view[1] === undefined) {
          const rest = statement.slice(view[0].length);
          const invoker = invokerOption(/^\s*(?:\([^)]*\)\s*)?WITH\s*\(([^)]*)\)/i.exec(rest)?.[1], literals);
          model.views.set(resolve(view[3], true), { file, materialized: view[2] !== undefined, sources: viewSources(rest, (written) => resolve(written)), ...(invoker ? { invoker } : {}) });
        }
        continue;
      }
      const alterView = new RegExp(`^ALTER\\s+VIEW\\s+(?:IF\\s+EXISTS\\s+)?(${QNAME})\\s+(SET|RESET)\\s*\\(([^)]*)\\)`, "i").exec(statement);
      if (alterView?.[1] !== undefined) {
        const altered = model.views.get(resolve(alterView[1]));
        if (altered !== undefined && /\bsecurity_invoker\b/i.test(alterView[3] ?? "")) altered.invoker = /^SET$/i.test(alterView[2] ?? "") && invokerOption(alterView[3], literals);
        continue;
      }
      const dropView = /^DROP\s+(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+EXISTS\s+)?(.*?)(?:\s+(?:CASCADE|RESTRICT))?$/is.exec(statement);
      if (dropView?.[1] !== undefined) {
        for (const name of splitTop(dropView[1], ",")) model.views.delete(resolve(name));
        continue;
      }

      const alter = alterTable(statement);
      if (alter !== undefined) {
        let key = resolve(alter.name);
        for (const action of alter.actions.map(tableAction)) {
          const table = tableOf(key);
          if (action.kind === "rename_column" || (action.kind === "alter_column" && action.retyped)) {
            const change: ColumnChange = action.kind === "rename_column" ? { kind: "column_renamed", column: action.column, to: action.to } : { kind: "column_retyped", column: action.column };
            model.columnChanges.push({ ...change, file, table: key, written: alter.name, created: table.columns.get(action.column)?.added === file, body: false });
          }
          if (action.kind === "row_level_security") table.rowLevelSecurity = action.enable;
          else if (action.kind === "force_row_level_security") table.forced = action.force;
          else if (action.kind === "owner") table.owner = action.role;
          else if (action.kind === "attach_partition") tableOf(resolve(action.partition)).partitionOf = key;
          else if (action.kind === "rename_table" || action.kind === "set_schema") {
            const to = action.kind === "rename_table" ? `${table.schema}.${action.to}` : `${action.to}.${table.name}`;
            moveTable(key, to);
            key = to;
          } else if (action.kind === "rename_column") renameColumn(key, action.column, action.to);
          else if (action.kind === "rename_constraint") {
            for (const fk of model.foreignKeys) if (fk.from === key && fk.name === action.name) fk.name = action.to;
            for (const index of table.indexes) if (index.name === action.name) index.name = action.to;
            if (table.primaryKey?.name === action.name) table.primaryKey.name = action.to;
          } else if (action.kind === "drop_constraint") dropNamed(key, action.name);
          else if (action.kind === "drop_column") {
            table.columns.delete(action.column);
            table.indexes = table.indexes.filter((index) => !index.columns.includes(action.column));
            if (table.primaryKey?.columns?.includes(action.column) === true) table.primaryKey = undefined;
            model.foreignKeys = model.foreignKeys.filter((fk) => fk.from !== key || !fk.columns.includes(action.column));
          } else if (action.kind === "alter_column") {
            const held = table.columns.get(action.column) ?? { typed: file, type: "", generated: false };
            table.columns.set(action.column, held);
            const retyped = /^(?:SET\s+DATA\s+)?TYPE\s+(.*)$/is.exec(action.what);
            if (retyped !== null) {
              held.type = typeBefore(retyped[1] ?? "");
              held.typed = file;
            } else if (/^(?:SET\s+DEFAULT|ADD\s+GENERATED)\b/i.test(action.what)) held.generated = true;
            else if (/^DROP\s+(?:DEFAULT|IDENTITY|EXPRESSION)\b/i.test(action.what)) held.generated = false;
          } else if (action.kind === "add_constraint") {
            if (action.name !== undefined) dropNamed(key, action.name);
            keyClause(key, table, action.clause);
            references(file, key, action.text);
          }
          // `IF NOT EXISTS` on a table no file here creates may add nothing.
          else if (action.kind === "add_column") column(file, key, table, action.definition, !action.ifNotExists || table.file !== undefined);
          else if (action.kind === "other") {
            const parent = new RegExp(`^(NO\\s+)?INHERIT\\s+(${QNAME})`, "i").exec(action.text);
            if (parent?.[2] !== undefined) {
              const from = resolve(parent[2]);
              table.inherits = [...(table.inherits ?? []).filter((held) => held !== from), ...(parent[1] === undefined ? [from] : [])];
            }
            references(file, key, action.text);
          }
        }
        continue;
      }

      const schemaOwner = new RegExp(`^ALTER\\s+SCHEMA\\s+(${IDENT})\\s+OWNER\\s+TO\\s+(${IDENT})`, "i").exec(statement);
      if (schemaOwner?.[1] !== undefined && schemaOwner[2] !== undefined) {
        model.schemaOwners.set(unquote(schemaOwner[1]), unquote(schemaOwner[2]));
        continue;
      }

      // A database's owner has DDL in it: `ALTER DATABASE ... OWNER TO`, `CREATE DATABASE ... OWNER`.
      const alterDatabase = /^ALTER\s+DATABASE\b/i.test(statement) && /\bOWNER\s+TO\b/i.test(statement);
      const createDatabase = /^CREATE\s+DATABASE\b/i.test(statement);
      if (alterDatabase || createDatabase) {
        const named = alterDatabase
          ? new RegExp(`^ALTER\\s+DATABASE\\s+(${IDENT})\\s+OWNER\\s+TO\\s+(\\S+)$`, "i").exec(statement)
          : new RegExp(`^CREATE\\s+DATABASE\\s+(${IDENT})(?:.*?\\bOWNER\\b\\s*=?\\s*(\\S+))?`, "is").exec(statement);
        const role = named?.[2];
        const readable =
          named?.[1] !== undefined && (role === undefined || /^DEFAULT$/i.test(role) || (isIdent(role) && !/^(?:CURRENT_USER|CURRENT_ROLE|SESSION_USER)$/i.test(role)));
        if (!readable) model.undecided.push({ file, what: `the statement "${short(statement)}" names a database owner no parse here reads` });
        else if (role !== undefined && !/^DEFAULT$/i.test(role)) model.databaseOwners.set(unquote(named?.[1] ?? ""), unquote(role));
        continue;
      }

      const dropped = dropTables(statement);
      if (dropped !== undefined) {
        for (const name of dropped) {
          const key = resolve(name);
          holder(key).delete(key);
          model.foreignKeys = model.foreignKeys.filter((fk) => fk.from !== key);
          for (const objects of model.grantOptions.values()) objects.delete(`TABLE ${key}`);
        }
        continue;
      }

      const policy = new RegExp(`^CREATE\\s+POLICY\\s+(${IDENT})\\s+ON\\s+(${QNAME})\\s*(.*)$`, "is").exec(statement);
      if (policy?.[1] !== undefined && policy[2] !== undefined) {
        const rest = policy[3] ?? "";
        const open = rest.indexOf("(");
        const to = /\bTO\s+(.*?)\s*(?:USING|WITH\s+CHECK)?\s*$/is.exec(open === -1 ? rest : rest.slice(0, open));
        const expressions = [...rest.matchAll(/\b(?:USING|WITH\s+CHECK)\s*\(/gi)].map(
          (match) => parenGroup(rest.slice(match.index))?.inside ?? "",
        );
        const roles = splitTop(to?.[1] ?? "", ",").map(unquote);
        const head = open === -1 ? rest : rest.slice(0, open);
        const command = /\bFOR\s+(ALL|SELECT|INSERT|UPDATE|DELETE)\b/i.exec(head)?.[1]?.toUpperCase() ?? "ALL";
        const using = /\bUSING\s*\(/i.exec(rest);
        // No `USING` is `USING (true)` for every command but `INSERT`, which a `WITH CHECK` alone governs.
        const constant =
          using === null ? (command === "INSERT" ? expressions.some(isConstantTrue) : true) : isConstantTrue(parenGroup(rest.slice(using.index))?.inside ?? "");
        tableOf(resolve(policy[2])).policies.push({
          name: unquote(policy[1]),
          file,
          roles: roles.includes(PUBLIC) ? [] : roles,
          restrictive: /\bAS\s+RESTRICTIVE\b/i.test(head),
          command,
          constant,
          predicate: using !== null && !constant,
        });
        continue;
      }

      const dropPolicy = new RegExp(`^DROP\\s+POLICY\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT})\\s+ON\\s+(${QNAME})`, "i").exec(statement);
      if (dropPolicy?.[1] !== undefined && dropPolicy[2] !== undefined) {
        const table = tableOf(resolve(dropPolicy[2]));
        table.policies = table.policies.filter((entry) => entry.name !== unquote(dropPolicy[1] ?? ""));
        continue;
      }
      if (/^ALTER\s+POLICY\b/i.test(statement)) {
        model.undecided.push({ file, what: `the statement "${short(statement)}" alters a policy; drop it and create it again` });
        continue;
      }

      const role = new RegExp(`^(CREATE|ALTER)\\s+(?:ROLE|USER|GROUP)\\s+(?!MAPPING\\b)(${IDENT})\\s*(.*)$`, "is").exec(statement);
      if (role?.[2] !== undefined) {
        const name = unquote(role[2]);
        const attributes = roleOf(name);
        const tokens = (role[3] ?? "").replace(/,/g, " , ").split(/\s+/).filter(Boolean);
        for (let i = 0; i < tokens.length; i += 1) {
          const token = (tokens[i] ?? "").toUpperCase();
          const next = (tokens[i + 1] ?? "").toUpperCase();
          if (role[1]?.toUpperCase() === "CREATE" && token === "IN" && (next === "ROLE" || next === "GROUP")) {
            for (const of of identList(tokens, i + 2)) model.memberships.push({ member: name, of, inherit: undefined });
          } else if (role[1]?.toUpperCase() === "CREATE" && (token === "ROLE" || token === "USER" || token === "ADMIN")) {
            for (const member of identList(tokens, i + 1)) model.memberships.push({ member, of: name, inherit: undefined });
          } else if (token === "ADD" && next === "USER") {
            for (const member of identList(tokens, i + 2)) model.memberships.push({ member, of: name, inherit: undefined });
          } else if (token === "INHERIT") attributes.delete("NOINHERIT");
          else if (token === "NOSUPERUSER" || token === "NOBYPASSRLS" || token === "NOREPLICATION") attributes.delete(token.slice(2));
          else if (token === "SUPERUSER" || token === "BYPASSRLS" || token === "REPLICATION" || token === "NOINHERIT") attributes.add(token);
        }
      }
    }
    // A body runs after the file's statements have made what it names, under the search path in effect where it stands.
    for (const [at, body] of bodies.entries()) {
      path = bodyPaths[at] ?? path;
      for (const statement of splitTop(stripSql(body), ";")) {
        const alter = new RegExp(`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${QNAME})\\s+(.*)$`, "is").exec(statement);
        if (alter?.[1] === undefined) continue;
        for (const action of splitTop(alter[2] ?? "", ",")) references(file, resolve(alter[1]), action, true);
      }
      for (const { table: written, ...change } of bodyChanges(body)) {
        const key = isQname(written) ? resolve(written) : undefined;
        const created = key !== undefined && standing(key)?.columns.get(change.column)?.added === file;
        model.columnChanges.push({ ...change, file, table: key, written, created, body: true });
      }
    }
  }
  return model;
}

/** The roles the files make the owner of a schema or table. */
export function ownersOf(model: SqlModel): Set<string> {
  return new Set([...model.schemaOwners.values(), ...[...model.tables.values()].flatMap((table) => (table.owner === undefined ? [] : [table.owner]))]);
}

/** Every role the files name, `PUBLIC` aside. */
export function rolesOf(model: SqlModel): string[] {
  const names = new Set<string>([
    ...model.roles.keys(),
    ...model.tableGrants.keys(),
    ...model.schemaGrants.keys(),
    ...model.memberships.flatMap((entry) => [entry.member, entry.of]),
  ]);
  names.delete(PUBLIC);
  return [...names].sort();
}

/** `role`, the roles it is a member of, and theirs; with `inherited`, only those whose grants it holds without `SET ROLE`. */
export function rolesReached(model: SqlModel, role: string, inherited: boolean): Set<string> {
  const seen = new Set<string>([role]);
  const queue = [role];
  for (let current = queue.shift(); current !== undefined; current = queue.shift()) {
    for (const entry of model.memberships) {
      if (entry.member !== current && entry.member !== PUBLIC) continue;
      if (inherited && !(entry.inherit ?? !model.roles.get(entry.member)?.has("NOINHERIT"))) continue;
      if (!seen.has(entry.of)) {
        seen.add(entry.of);
        queue.push(entry.of);
      }
    }
  }
  return seen;
}

/** The roles `role` can `SET ROLE` to, itself aside. */
export function rolesAssumed(model: SqlModel, role: string): Set<string> {
  const seen = new Set<string>([role]);
  for (const current of seen) {
    for (const entry of model.memberships) {
      if ((entry.member === current || entry.member === PUBLIC) && entry.set !== false) seen.add(entry.of);
    }
  }
  seen.delete(role);
  return seen;
}

/** The table privileges `role` reaches: its own, `PUBLIC`'s and those of the roles `rolesReached` gives; with `whole`, those on a whole table alone. */
export function tableReach(model: SqlModel, role: string, inherited: boolean, whole = false): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const name of [...rolesReached(model, role, inherited), PUBLIC]) {
    for (const [table, held] of (whole ? model.wholeTableGrants : model.tableGrants).get(name) ?? []) {
      const set = out.get(table) ?? new Set<string>();
      for (const privilege of held) set.add(privilege);
      out.set(table, set);
    }
  }
  return out;
}

/** The columns `role` reaches `privilege` on in `table` by column-level grants: its own, `PUBLIC`'s and those of the roles `rolesReached` gives. */
export function columnReach(model: SqlModel, role: string, inherited: boolean, table: string, privilege: string): Set<string> {
  const out = new Set<string>();
  for (const name of [...rolesReached(model, role, inherited), PUBLIC]) {
    for (const column of model.columnGrants.get(name)?.get(table)?.get(privilege) ?? []) out.add(column);
  }
  return out;
}

/** The schema a domain's tables sit in: its name, hyphens as underscores. */
export const domainSchema = (domain: string): string => domain.replace(/-/g, "_");

/** The domains a registry snapshot names: the prefix of each `resource_type`. */
export function registryDomains(snapshot: string | unknown): string[] {
  const domains = new Set<string>();
  for (const entry of registryEntries(snapshot) ?? []) {
    const type = entry["resource_type"];
    if (typeof type === "string" && /^[^.]+\../.test(type)) domains.add(type.slice(0, type.indexOf(".")));
  }
  return [...domains].sort();
}

/** The name of each snapshot row whose `resource_type` names no domain. */
export function rowsWithoutDomain(snapshot: string | unknown): string[] {
  return (registryEntries(snapshot) ?? [])
    .filter((entry) => typeof entry["resource_type"] !== "string" || !/^[^.]+\../.test(entry["resource_type"]))
    .map((entry) => (typeof entry["name"] === "string" ? `"${entry["name"]}"` : "(unnamed)"));
}


/** The findings every reader of these files owes: what the parse could not decide. */
export function undecidedFindings(model: SqlModel, rule: string): { file: string; rules: string[]; message: string }[] {
  return model.undecided.map(({ file, what }) => ({
    file,
    rules: [rule],
    message: `${file}: ${what}, so this check cannot decide what holds; state it in plain statements (${cite(rule)})`,
  }));
}

/**
 * The resource type a row's visibility form governs: the relation form's
 * `resource`, or the owner form's row's own `resource_type` (`AUTHZ-10`).
 */
function declaredResource(entry: Record<string, unknown>): string | undefined {
  const visibility = entry["visibility"];
  if (typeof visibility !== "object" || visibility === null) return undefined;
  const form = visibility as Record<string, unknown>;
  const resource = typeof form["owner"] === "string" ? entry["resource_type"] : form["resource"];
  return typeof resource === "string" ? resource : undefined;
}

/** The resource types a snapshot's rows declare a visibility form for, with `<domain>.file` for a row's stored-file kind. */
export function visibilityResources(snapshot: string | unknown): string[] | undefined {
  const entries = registryEntries(snapshot);
  if (entries === undefined) return undefined;
  const resources = new Set<string>();
  for (const entry of entries) {
    const resource = declaredResource(entry);
    if (resource === undefined) continue;
    resources.add(resource);
    // A capability touching a stored file declares visibility on its governing record, and the
    // file's row is in that record's domain's files table, which DATA-21 binds the same way (DATA-23).
    const kind = entry["file_kind"];
    const governing = typeof kind === "object" && kind !== null ? (kind as Record<string, unknown>)["resource_type"] : undefined;
    if (typeof governing === "string" && governing.includes(".")) resources.add(`${governing.slice(0, governing.indexOf("."))}.file`);
  }
  return [...resources].sort();
}

/** What the role split and row-level security checks read of an app's options. */
export interface RoleSplitOwn {
  /** `auditTables`, `controlSchemas`, `relationshipTables` and `searchRuntimeRole` of `checkRoleSplit`, and `checkRowLevelSecurity`'s `tables` as `visibilityTables`. */
  roleSplit?: {
    auditTables?: readonly string[];
    controlSchemas?: readonly string[];
    relationshipTables?: readonly string[];
    searchRuntimeRole?: string;
    visibilityTables?: Readonly<Record<string, string>>;
  };
}

/** One SQL file of an app: its path under the migrations directory, its repository path and its text. */
export interface SqlFile {
  name: string;
  file: string;
  sql: string;
}

/**
 * The SQL of an app, read once for every check of it that reads SQL:
 * `role-split.sql` and the numbered migrations of `src/db/migrations/` and
 * `migrations/`, each directory's own files as the runner applies them, and
 * their model; a `.sql` file in a subdirectory is never applied, so it is
 * listed apart and judged by no clause but `DATA-03`'s. The role
 * split is owed once either holds a migration, or the snapshot names a domain
 * or declares visibility and the addendum does not say the app has no
 * production database.
 */
export interface AppSql {
  owed: boolean;
  roleSplit: SqlFile | undefined;
  /** A second `role-split.sql`, which is not read. */
  others: SqlFile[];
  /** The numbered migrations, in filename order. */
  numbered: SqlFile[];
  /** The `.sql` files in a subdirectory of a migrations directory, which no runner applies. */
  unapplied: SqlFile[];
  /** Where `role-split.sql` belongs. */
  expected: string;
  domains: string[];
  any: boolean;
  /** `readSql` over the numbered migrations, then `role-split.sql`. */
  model: SqlModel;
}

/** A path's segment that the SQL readers of an app skip: a dot directory, `node_modules` or `dist`. */
const SKIPPED_SEGMENT = /(?:^|\/)(?:\.[^/]*|node_modules|dist)\//;

/** The `.sql` files under `dir` of the tree, as paths relative to it, in path order; none under a dot directory, `node_modules` or `dist`. */
export function sqlFiles(tree: RepositoryTree, dir: string): [string, string][] {
  return [...filesUnder(tree, dir)].filter(([path]) => path.endsWith(".sql") && !SKIPPED_SEGMENT.test(path));
}

/**
 * The `.sql` files of each of `directories` as the runner applies them
 * (`readMigrations` reads a directory's own files, and `role-split.sql`
 * beside them): the numbered migrations in filename order, the first
 * `role-split.sql` and any other, each named by its repository path. A
 * `.sql` file in a subdirectory is `unapplied` and stays out of the model,
 * so no SQL the database never runs can make the end state pass.
 */
export function migrationSql(
  tree: RepositoryTree,
  directories: readonly string[],
): { numbered: SqlFile[]; roleSplit: SqlFile | undefined; others: SqlFile[]; unapplied: SqlFile[]; model: SqlModel } {
  const all = directories.flatMap((dir) => sqlFiles(tree, dir).map(([name, text]) => ({ name, file: `${dir}/${name}`, sql: text })));
  const sql = all.filter((source) => !source.name.includes("/"));
  const unapplied = all.filter((source) => source.name.includes("/"));
  const isRoleSplit = (source: { name: string }): boolean => source.name === ROLE_SPLIT_FILE;
  const [roleSplit, ...others] = sql.filter(isRoleSplit);
  const numbered = sql.filter((source) => !isRoleSplit(source)).sort((a, b) => (a.name < b.name ? -1 : 1));
  return { numbered, roleSplit, others, unapplied, model: readSql([...numbered, ...(roleSplit === undefined ? [] : [roleSplit])]) };
}

const appSql = new WeakMap<AppView, AppSql>();

/** The SQL of the app, read on the first call and kept for every later one. */
export function sqlOf(app: AppView): AppSql {
  const known = appSql.get(app);
  if (known !== undefined) return known;
  const { numbered, roleSplit, others, unapplied, model } = migrationSql(app.tree, MIGRATION_DIRECTORIES.map((path) => `${app.path}/${path}`));
  const domains = app.snapshot === undefined ? [] : registryDomains(app.registry);
  const noDatabase = app.section("Restore test")?.split("\n").some((line) => line.trim() === NO_PRODUCTION_DATABASE) === true;
  const declared = app.snapshot === undefined ? [] : (visibilityResources(app.registry) ?? []);
  const any = numbered.length + others.length + unapplied.length > 0 || roleSplit !== undefined;
  const found: AppSql = {
    owed: any || (domains.length + declared.length > 0 && !noDatabase),
    roleSplit,
    others,
    numbered,
    unapplied,
    expected: `${app.path}/${MIGRATION_DIRECTORIES.find((path) => app.tree.directories.has(`${app.path}/${path}`)) ?? MIGRATION_DIRECTORIES[0]}/${ROLE_SPLIT_FILE}`,
    domains,
    any,
    model,
  };
  appSql.set(app, found);
  return found;
}
