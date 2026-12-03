/**
 * Checks hand-written PostgreSQL migrations against `DATA-09` (every foreign
 * key declares `ON DELETE`), `DATA-10` (every foreign key's columns lead an
 * index, primary key or unique constraint on the referencing table), `DATA-07`
 * (no column is renamed or retyped in place) and `ARCH-24` (the jobs table
 * carries its failure state).
 * Indexes and constraints live in migrations alone (`DATA-02`), so the files,
 * read in the order given, are the only source. The verdict is on the end
 * state: a later migration may repair an earlier one. A rename or a retype is
 * the exception: the file that does it is the finding, and nothing later
 * clears it.
 *
 * The files are read as the one SQL model (`readSql`): a table is keyed by
 * its schema and name, an unqualified name resolved through the file's
 * search path as PostgreSQL resolves it, so two schemas' tables of one name
 * are judged apart. A finding names a table in `public` by its bare name and
 * any other as `schema.table`. A partial index counts as an index. A
 * `RENAME` is followed as PostgreSQL follows it: a table's moves the table, a
 * column's moves the column in its foreign keys and indexes, and a
 * constraint's moves its name. An unnamed foreign key is dropped by the name
 * PostgreSQL gives it, `<table>_<columns>_fkey` from the table's name where
 * the key was made, with a numeric suffix where the table holds that name
 * already; a default name truncated at 63 bytes is not matched. It cannot
 * judge the list capability's own filter and sort columns, the other half of
 * `DATA-10`.
 *
 * `DATA-07` speaks of a populated column, which no file states. A column the
 * same file created, alone or with its table, holds no rows a deploy has
 * served, so its rename or retype passes; every other one fails. An
 * `IF NOT EXISTS` creates nothing where the table or column may already
 * stand, so it grants no such pass. A table rename is not judged. A
 * dollar-quoted body (a `DO` block, a function) is searched for an
 * `ALTER TABLE` that renames or retypes, the text of an `EXECUTE` string
 * included; a foreign key a body adds is not judged, as no index a body
 * makes is read. Not seen: a statement a body assembles at run time from
 * parts, and one in a single-quoted `DO` body. An applied migration cannot be
 * edited, so a `DATA-07` finding, and no other, is cleared by an entry of
 * `doctrine-local/departures.md` (a blank-line paragraph) that cites `DATA-07`
 * and names the file, by its path where `directory` is given.
 *
 * The jobs table is each one named `jobs` or `job`; a queue under another
 * name is not seen. Its failure state is three columns: `attempts` or
 * `attempt_count`, `last_error`, and `failed_at`. A temporary table is not
 * the jobs table, and one built with `LIKE` has columns no file here states,
 * so neither is judged.
 *
 * Three more clauses read each column's type, default and key from the same
 * model, on the end state (`columnShapeFindings`).
 * - `DATA-12a`: no column is `real`, `double precision`, `float` or `money`,
 *   an array of one, or a domain or composite type a file here builds on one.
 *   Not seen: a type an extension or another database object defines, and a
 *   column of a table built with `LIKE`, `AS` or `PARTITION OF`.
 * - `CONN-03a`: a connector token table sits in a named schema other than
 *   `public`, holds `TOKEN_COLUMNS` and holds no `id_token`. The token tables
 *   are those the `tokenTables` option names; without it, every table with an
 *   `access_token` or `refresh_token` column, so one that names its tokens
 *   otherwise is not seen. Not judged: which domain owns the schema, who
 *   else is granted the table, and an identity column under another name.
 * - `IDN-08a`: each user table's primary key is one column with no default,
 *   identity, generated expression or serial type. The tables are those the
 *   `userTable` option names; without it, every `user` or `users`, so one
 *   under another name is not seen. A key made `USING INDEX` is read from the
 *   unique index a file here creates. A default a trigger or the application
 *   supplies is not seen.
 * A table an option names that no file creates is a finding, and so is an
 * option that switches a clause off with no reason. A temporary table is
 * judged by none of the three.
 *
 * `DATA-03`: a file in the migrations directory that is not SQL is a finding
 * (`notSqlMigration`), read from the `others` option.
 *
 * `checkRepository` reads an app's migrations once, as the app's SQL model
 * (`sqlOf`): both migrations directories' own files, as the runner applies
 * them, then `role-split.sql`, each file named by its repository path, the
 * path a departure names; the role split's DDL is judged as a migration's.
 * `DATA-03` reads each directory apart, and refuses a `.sql` file in a
 * subdirectory, which no runner applies.
 */

import type { Check, RuleFinding } from "./check.js";
import { cite } from "./cite.js";
import { MIGRATION_DIRECTORIES } from "./migration-files.js";
import { directoriesUnder, filesUnder } from "./repository-tree.js";
import type { RepositoryTree } from "./repository-tree.js";
import { type MigrationSource, createTable, parseSql } from "./sql.js";
import { type SqlFile, type SqlModel, type SqlTable, migrationSql, nameOf, readSql, sqlOf, tableLabel } from "./sql-model.js";

/** The lexer every reader shares, re-exported where callers have always found it. */
export { stripSql } from "./sql.js";

export type { MigrationSource } from "./sql.js";

export type MigrationFindingKind =
  | "on_delete_missing"
  | "fk_unindexed"
  | "column_renamed"
  | "column_retyped"
  | "jobs_failure_state_missing"
  | "column_float_or_money"
  | "token_table_shape"
  | "user_key_not_subject"
  | "not_sql"
  | "nothing_parsed";

export interface MigrationFinding {
  kind: MigrationFindingKind;
  /** The rule the kind breaks: `DATA-09` an unstated ON DELETE or a file read for nothing, `DATA-10` an unindexed key, `DATA-07` an in-place change, and the rest the clause's own. */
  rules: string[];
  file: string;
  /** The table's unqualified name; the message names its schema too, outside `public`. */
  table: string;
  columns: string[];
  message: string;
}

export interface MigrationOptions {
  /** `doctrine-local/departures.md`. */
  departures?: string;
  /** The migrations directory as a departure names it, `apps/<app>/migrations`; a file is then named by its path. */
  directory?: string;
  /** `CONN-03a`: the connector token tables, by name or `schema.name`; without it, every table holding an `access_token` or `refresh_token` column. */
  tokenTables?: readonly string[] | ClauseOptOut;
  /** `IDN-08a`: the local user table, by name or `schema.name`; without it, every `user` or `users`. */
  userTable?: string | ClauseOptOut;
  /** `DATA-03`: every other file of the migrations directory, as a path relative to it. */
  others?: readonly string[];
  /** `readSql` over the sources, where the caller built it for another check too; built here when absent. */
  model?: SqlModel;
}

/** No table for a clause to read, with why: the reason is the record a reviewer reads. */
export interface ClauseOptOut {
  none: true;
  reason: string;
}

export interface MigrationVerdict {
  ok: boolean;
  findings: MigrationFinding[];
  report: string;
}

/** `ARCH-24`: the unqualified names read as the jobs table. */
const JOBS_TABLES = ["jobs", "job"];

/** `ARCH-24`: each part of the failure state with the column names that carry it. */
const JOBS_FAILURE_STATE: readonly { part: string; columns: readonly string[] }[] = [
  { part: "attempt count", columns: ["attempts", "attempt_count"] },
  { part: "last error", columns: ["last_error"] },
  { part: "failed-at", columns: ["failed_at"] },
];

function sameColumns(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((column) => b.includes(column));
}

export function checkMigrations(sources: readonly MigrationSource[], options: MigrationOptions = {}): MigrationVerdict {
  const entries = (options.departures ?? "").split(/\n\s*\n/).filter((entry) => /(?<![A-Za-z0-9-])DATA-07(?![A-Za-z0-9-])/.test(entry));
  const named = (file: string): string => (options.directory === undefined ? file : `${options.directory}/${file}`);
  /** A departures entry citing `DATA-07` and naming the file. */
  const departed = (file: string): boolean => {
    const pattern = new RegExp(`(?<![\\w.-])${named(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-]|\\.\\w)`);
    return entries.some((entry) => pattern.test(entry));
  };
  const model = options.model ?? readSql(sources);
  const findings: MigrationFinding[] = [];

  for (const change of model.columnChanges) {
    if (change.created || departed(change.file)) continue;
    const label = change.table === undefined ? change.written : tableLabel(change.table);
    const done = change.kind === "column_renamed" ? "renamed" : "retyped";
    findings.push({
      kind: change.kind,
      rules: ["DATA-07"],
      file: change.file,
      table: change.table === undefined ? change.written : nameOf(change.table),
      columns: [change.column],
      message: `${change.file}: ${label}(${change.column}) is ${done} in place${change.body ? ", inside a dollar-quoted body" : ""}; add the new column, backfill, cut reads over and drop the old one in separate deploys (${cite("DATA-07")}). A migration already applied is cleared by an entry in doctrine-local/departures.md citing that rule id and naming ${named(change.file)}`,
    });
  }

  const parsed = sources.map(({ sql }) => parseSql(sql));
  if (!parsed.some(({ statements }) => statements.some((statement) => createTable(statement)?.rest.startsWith("(") === true))) {
    findings.push({
      kind: "nothing_parsed",
      rules: ["DATA-09"],
      file: sources[0]?.file ?? "(none)",
      table: "(none)",
      columns: [],
      message: parsed.some(({ code }) => code.trim() !== "")
        ? `no CREATE TABLE found in the migrations; a parse that reads nothing is not a pass (${cite("DATA-09")})`
        : `no migration SQL to check; an empty set is not a pass (${cite("DATA-09")})`,
    });
  }
  for (const fk of model.foreignKeys) {
    if (fk.body) continue;
    const label = tableLabel(fk.from);
    const where = `${fk.file}: ${label}(${fk.columns.join(", ")})`;
    if (!fk.onDelete) {
      findings.push({
        kind: "on_delete_missing",
        rules: ["DATA-09"],
        file: fk.file,
        table: nameOf(fk.from),
        columns: fk.columns,
        message: `${where} is a foreign key with no explicit ON DELETE (${cite("DATA-09")})`,
      });
    }
    const indexes = (model.tables.get(fk.from) ?? model.temporaryTables.get(fk.from))?.indexes ?? [];
    if (!indexes.some((index) => sameColumns(index.columns.slice(0, fk.columns.length), fk.columns))) {
      findings.push({
        kind: "fk_unindexed",
        rules: ["DATA-10"],
        file: fk.file,
        table: nameOf(fk.from),
        columns: fk.columns,
        message: `${where} is a foreign key whose columns lead no index, primary key or unique constraint (${cite("DATA-10")})`,
      });
    }
  }
  for (const [key, table] of model.tables) {
    if (!JOBS_TABLES.includes(table.name) || table.file === undefined || table.copied) continue;
    const missing = JOBS_FAILURE_STATE.filter((state) => !state.columns.some((column) => table.columns.has(column)));
    if (missing.length === 0) continue;
    findings.push({
      kind: "jobs_failure_state_missing",
      rules: ["ARCH-24"],
      file: table.file,
      table: table.name,
      columns: missing.map((state) => state.columns[0] as string),
      message: `${table.file}: ${tableLabel(key)} holds no ${missing.map((state) => state.part).join(", ")} column; the jobs table carries ${JOBS_FAILURE_STATE.map((state) => state.columns.join(" or ")).join(", ")} (${cite("ARCH-24")})`,
    });
  }
  findings.push(...columnShapeFindings(model, sources, options));
  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok
      ? "migrations: every foreign key declares ON DELETE and is indexed, no column is renamed or retyped in place, a jobs table carries its failure state, no column is floating point or money, and a token table and the user table hold their shape"
      : findings.map((f) => `migrations: ${f.message}`).join("\n"),
  };
}

/** What `checkMigrations` reads of the kernel's tables where its option names none. */
const KERNEL_SHAPE: Pick<MigrationOptions, "tokenTables" | "userTable"> = {
  tokenTables: { none: true, reason: "the kernel is no connector and holds no third-party token (CONN-01)" },
  userTable: { none: true, reason: "the kernel mints the subject that an app's user table is keyed by" },
};

/** `DATA-03`: a `.sql` file in a subdirectory of a migrations directory, which the runner never applies. */
function unappliedFindings(unapplied: readonly SqlFile[]): MigrationFinding[] {
  return unapplied.map((source) => ({
    kind: "not_sql",
    rules: ["DATA-03"],
    file: source.file,
    table: "(none)",
    columns: [],
    message: `${source.file} sits in a subdirectory of the migrations directory, which the runner never applies, so no check reads it; a migration is a .sql file of the directory itself (${cite("DATA-03")})`,
  }));
}

/** `DATA-03` over each directory of the tree that stands. */
function notSqlUnder(tree: RepositoryTree, directories: readonly string[]): MigrationFinding[] {
  return directories.filter((dir) => tree.directories.has(dir)).flatMap((dir) => notSqlFindings(dir, [...filesUnder(tree, dir).keys()]));
}

export const migrationsCheck: Check<{ migrations?: Pick<MigrationOptions, "tokenTables" | "userTable"> }> = {
  name: "checkMigrations",
  enforces: ["DATA-09", "DATA-10", "DATA-07", "ARCH-24", "DATA-12a", "CONN-03a", "IDN-08a", "DATA-03"],
  description:
    "Every foreign key in the migrations states ON DELETE and leads an index; no migration renames or retypes a column an earlier one created, unless a departure citing DATA-07 names the file; the jobs table carries attempt count, last error and failed-at; no column is floating point or money; a connector token table sits in a named schema with its seven columns and no id_token; the user table's primary key is one column nothing generates; the migrations directory holds no file that is not SQL.",
  // The app's SQL model, where either migrations directory stands. The kernel's are read for no token table or user key unless its option names one: the kernel is no connector (`CONN-01`) and mints the subject other apps key on.
  run: (app): RuleFinding[] => {
    const directories = MIGRATION_DIRECTORIES.map((path) => `${app.path}/${path}`);
    if (!directories.some((dir) => app.tree.directories.has(dir))) return [];
    const { numbered, unapplied, model } = sqlOf(app);
    return [
      ...checkMigrations(numbered, {
        model,
        ...(app.departures === undefined ? {} : { departures: app.departures }),
        ...(app.name === "kernel" ? KERNEL_SHAPE : {}),
        ...app.own.migrations,
      }).findings,
      ...notSqlUnder(app.tree, directories),
      ...unappliedFindings(unapplied),
    ];
  },
  // Each `packages/<name>/migrations`, read as an app's are.
  runOnce: ({ tree, departures }) =>
    directoriesUnder(tree, "packages").flatMap((name) => {
      const dir = `packages/${name}/migrations`;
      if (!tree.directories.has(dir)) return [];
      const { numbered, unapplied, model } = migrationSql(tree, [dir]);
      return [...checkMigrations(numbered, { model, ...(departures === undefined ? {} : { departures }) }).findings, ...notSqlUnder(tree, [dir]), ...unappliedFindings(unapplied)].map((finding) => ({
        app: `packages/${name}`,
        rules: finding.rules,
        message: finding.message,
      }));
    }),
};

/* ------------------- column types, the token table, the user key ------------------- */

/** `CONN-03a`: the columns a connector token table holds at least. */
export const TOKEN_COLUMNS: readonly string[] = [
  "user_sub",
  "provider",
  "access_token",
  "refresh_token",
  "scope",
  "expires_at",
  "updated_at",
];

/** `CONN-03a`: a column that marks a table as a connector token table where no option names them. */
const TOKEN_MARKERS = ["access_token", "refresh_token"];

/** `IDN-08a`: the unqualified names read as the local user table where no option names it. */
const USER_TABLES = ["user", "users"];

/** `DATA-12a`: the binary floating-point types and `money`, each under its aliases. */
const FLOAT_OR_MONEY = /^(?:pg_catalog\.)?(?:real|float4|float8|float(?:\(\d+\))?|double precision|money)$/;

/**
 * `DATA-03`: a file under a migrations directory, as a path relative to it,
 * that is neither SQL nor a record beside the SQL: a generator's `meta/`
 * directory, a Markdown note, a dotfile.
 */
export function notSqlMigration(path: string): boolean {
  return !/\.sql$/i.test(path) && !/^meta\//.test(path) && !/\.md$/i.test(path) && !/(?:^|\/)\.[^/]+$/.test(path);
}

/** `DATA-03` over the files of one migrations directory, as paths relative to it. */
function notSqlFindings(directory: string | undefined, others: readonly string[]): MigrationFinding[] {
  const where = directory === undefined ? "" : `${directory}/`;
  return others.filter(notSqlMigration).map((other) => ({
    kind: "not_sql",
    rules: ["DATA-03"],
    file: other,
    table: "(none)",
    columns: [],
    message: `${where}${other} sits in the migrations directory and is not SQL; a migration is a .sql file the runner applies (${cite("DATA-03")})`,
  }));
}

/** `none` with a filled reason. */
function optedOut(option: unknown): option is ClauseOptOut {
  return typeof option === "object" && option !== null && !Array.isArray(option) && (option as ClauseOptOut).none === true;
}

/** The domains and composite types a file here builds on a float or money type, by unqualified name. */
function floatTypes(model: SqlModel): Set<string> {
  const floats = new Set<string>();
  const isFloat = (type: string): boolean => FLOAT_OR_MONEY.test(type) || floats.has(type.replace(/^.*\./, ""));
  for (const [name, { types }] of model.types) if (types.some(isFloat)) floats.add(name);
  return floats;
}

/** `DATA-12a`, `CONN-03a`, `IDN-08a` and `DATA-03` over the end state of the migrations. */
function columnShapeFindings(model: SqlModel, sources: readonly MigrationSource[], options: MigrationOptions): MigrationFinding[] {
  const tables = [...model.tables.entries()];
  const floats = floatTypes(model);
  const findings: MigrationFinding[] = notSqlFindings(options.directory, options.others ?? []);
  const first = sources[0]?.file ?? "(none)";
  const matching = (name: string): [string, SqlTable][] => tables.filter(([key, table]) => table.file !== undefined && (table.name === name || key === name));

  for (const [key, table] of tables) {
    for (const [column, { typed, type }] of table.columns) {
      if (!FLOAT_OR_MONEY.test(type) && !floats.has(type.replace(/^.*\./, ""))) continue;
      findings.push({
        kind: "column_float_or_money",
        rules: ["DATA-12a"],
        file: typed,
        table: table.name,
        columns: [column],
        message: `${typed}: ${tableLabel(key)}(${column}) is ${type}; no column is floating point or money: hold money as integer minor units beside a currency code and a fractional quantity as numeric (${cite("DATA-12a")})`,
      });
    }
  }

  /** A clause's option that names no table and gives no reason, as its finding. */
  const unreasoned = (kind: MigrationFindingKind, option: string, value: unknown, id: string): boolean => {
    const empty = Array.isArray(value) ? value.length === 0 : optedOut(value) ? value.reason.trim() === "" : typeof value !== "string" || value.trim() === "";
    if (!empty) return false;
    findings.push({
      kind,
      rules: [id],
      file: first,
      table: "(none)",
      columns: [],
      message: `${first}: the ${option} option names no table and gives no reason, which reads the clause off in silence; name the table, or write { none: true, reason } (${cite(id)})`,
    });
    return true;
  };

  const shape = (table: string, file: string, columns: string[], fault: string): void => {
    findings.push({ kind: "token_table_shape", rules: ["CONN-03a"], file, table, columns, message: `${file}: ${fault} (${cite("CONN-03a")})` });
  };
  let tokenTables: [string, SqlTable][] = [];
  const given = options.tokenTables;
  if (given === undefined) tokenTables = tables.filter(([, table]) => table.file !== undefined && TOKEN_MARKERS.some((marker) => table.columns.has(marker)));
  else if (!unreasoned("token_table_shape", "tokenTables", given, "CONN-03a") && !optedOut(given)) {
    for (const name of given) {
      const found = matching(name);
      if (found.length === 0) shape(name, first, [], `the token table ${name} is named and no migration creates it, so its shape cannot be read`);
      tokenTables.push(...found);
    }
  }
  for (const [key, table] of tokenTables) {
    if (table.file === undefined) continue;
    const label = tableLabel(key);
    const missing = TOKEN_COLUMNS.filter((column) => !table.columns.has(column));
    if (missing.length > 0) {
      shape(table.name, table.file, missing, `the token table ${label} holds no ${missing.join(", ")} column; a connector token table carries at least ${TOKEN_COLUMNS.join(", ")}`);
    }
    if (table.schema === "public") {
      shape(table.name, table.file, [], `the token table ${label} is created in public; it sits in the owning domain's schema, where that domain's role alone reaches it. Write the schema on the table or set search_path in the file`);
    }
    if (table.columns.has("id_token")) {
      shape(table.name, table.columns.get("id_token")?.typed ?? table.file, ["id_token"], `the token table ${label} holds an id_token; a connector's table carries no identity`);
    }
  }

  const key = (table: string, file: string, columns: string[], fault: string): void => {
    findings.push({
      kind: "user_key_not_subject",
      rules: ["IDN-08a"],
      file,
      table,
      columns,
      message: `${file}: ${fault}; the user table's primary key is one column holding the kernel subject, with no default or generator (${cite("IDN-08a")})`,
    });
  };
  let userTables: [string, SqlTable][] = [];
  const named = options.userTable;
  if (named === undefined) userTables = USER_TABLES.flatMap(matching);
  else if (!unreasoned("user_key_not_subject", "userTable", named, "IDN-08a") && !optedOut(named)) {
    userTables = matching(named);
    if (userTables.length === 0) key(named, first, [], `the user table ${named} is named and no migration creates it, so its key cannot be read`);
  }
  for (const [at, table] of userTables) {
    if (table.file === undefined) continue;
    const label = tableLabel(at);
    const primary = table.primaryKey;
    if (primary === undefined) key(table.name, table.file, [], `the user table ${label} has no primary key`);
    else if (primary.columns === undefined) key(table.name, table.file, [], `the user table ${label} takes its primary key from the index ${primary.index ?? ""}, which no file here creates as a unique index, so its column cannot be read`);
    else if (primary.columns.length !== 1) key(table.name, table.file, primary.columns, `the user table ${label} is keyed by ${primary.columns.length} columns (${primary.columns.join(", ")})`);
    else {
      const [column] = primary.columns as [string];
      const state = table.columns.get(column);
      if (state === undefined) key(table.name, table.file, [column], `the user table ${label} is keyed by ${column}, which no file here defines`);
      else if (state.generated) key(table.name, state.typed, [column], `the user table ${label} is keyed by ${column}, which a default, an identity, a generated expression or a serial type fills`);
    }
  }
  return findings;
}
