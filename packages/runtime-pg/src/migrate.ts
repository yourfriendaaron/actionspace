/**
 * The migration runner (`DATA-03`, `DATA-04`, `DATA-06`): applies committed SQL
 * files once each in filename order, each in one transaction with its ledger
 * row, one run at a time under a session-level advisory lock keyed on the
 * tracking table and the app, so two runners cannot read the same ledger and
 * apply the same file twice. Before applying anything it refuses a changed or
 * missing applied file and a new file sorting before an applied one.
 *
 * A file whose first line is the no-transaction marker runs outside any
 * transaction, one statement at a time, so `CREATE INDEX CONCURRENTLY` can
 * run; its ledger row is written only after every statement succeeded. Every
 * file runs under a lock timeout, so a migration waiting on a held lock fails
 * instead of queueing every later query behind it.
 *
 * `role-split.sql` is untracked and re-applied after the numbered files every
 * run, in one transaction, since it grants on what they create. Numbered files run as the
 * migration owner (`DATA-05`) once it exists.
 *
 * A package that takes over a schema already standing names its baseline:
 * the first file, which creates everything the package owns. On a ledger
 * with nothing recorded for the app, a baseline whose tables are all absent
 * runs as any file does; one whose tables stand is recorded as applied
 * without running, in one transaction under the run's lock that holds a
 * `SHARE` lock on those tables from before the read, only when every
 * owned table, index and constraint matches the description the package
 * ships (`baseline.ts`). Any difference refuses the run before any DDL, and
 * the error names each differing object.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  assertSchemaObjects,
  CATALOG_READ_SETTINGS,
  compareSchemaObjects,
  lockExistingTables,
  readSchemaObjects,
} from "./baseline.js";
import type { SchemaObjects } from "./baseline.js";
import { assertIdentifier, assertTableName } from "./identifier.js";
import type { Queryable } from "./types.js";

export const ROLE_SPLIT_FILE = "role-split.sql";

/** Its own schema, so it survives an app schema drop; keyed by app. */
const DEFAULT_TRACKING_SCHEMA = "actionspace_migrations";
const TRACKING_TABLE_NAME = "applied";

/** The first line of a file that must run outside a transaction. */
export const NO_TRANSACTION_MARKER = "-- actionspace: no-transaction";
const NO_TRANSACTION_LINE = /^--\s*actionspace:\s*no-transaction\s*$/;

/** Long enough for a lock released by an ordinary transaction, short enough that nothing queues for long. */
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

export function needsNoTransaction(sql: string): boolean {
  const firstLine = sql.split("\n", 1)[0] ?? "";
  return NO_TRANSACTION_LINE.test(firstLine.trim());
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

/** The tokens whose text is not code: a `--` comment, an `E'…'`, `'…'`, `"…"` or `$tag$…$tag$` literal, and a block comment's opening. */
const TOKEN =
  /--[^\n]*|(?<![\w$\u0080-\uffff])[Ee]'[^'\\]*(?:(?:\\[\s\S]|'')[^'\\]*)*'|'[^']*'|"[^"]*"|(?<![\w$\u0080-\uffff])\$((?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?)\$[\s\S]*?\$\1\$|\/\*/g;

/** Where the block comment opened at `from` ends; PostgreSQL nests them. */
function blockCommentEnd(sql: string, from: number): number {
  let depth = 0;
  for (const edge of sql.slice(from).matchAll(/\/\*|\*\//g)) {
    depth += edge[0] === "/*" ? 1 : -1;
    if (depth === 0) return from + edge.index + 2;
  }
  return sql.length;
}

/**
 * `sql` with every character of a literal, a quoted identifier or a block
 * comment as `x`, newlines included, at the same length. A `--`, a `;` or a
 * line end found in the mask is the file's own, never a literal's.
 */
function maskOf(sql: string): string {
  const token = new RegExp(TOKEN);
  let mask = "";
  let at = 0;
  for (let found = token.exec(sql); found !== null; found = token.exec(sql)) {
    if (found[0].startsWith("--")) continue;
    const end = found[0] === "/*" ? blockCommentEnd(sql, found.index) : token.lastIndex;
    mask += sql.slice(at, found.index) + "x".repeat(end - found.index);
    at = end;
    token.lastIndex = end;
  }
  return mask + sql.slice(at);
}

/** A stretch of SQL beside its mask. */
interface Masked {
  text: string;
  mask: string;
}

function cut({ text, mask }: Masked, separator: string): Masked[] {
  let at = 0;
  return mask.split(separator).map((piece) => {
    const from = at;
    at += piece.length + separator.length;
    return { text: text.slice(from, from + piece.length), mask: piece };
  });
}

function joinLines(pieces: readonly Masked[]): Masked {
  return { text: pieces.map((piece) => piece.text).join("\n"), mask: pieces.map((piece) => piece.mask).join("\n") };
}

/** Drops whole-line comments, and with them the comment-only chunks PostgreSQL would accept silently. */
export function splitOnBreakpoints(sql: string): string[] {
  return sql.split("--> statement-breakpoint").flatMap((chunk) => {
    const lines = cut({ text: chunk, mask: maskOf(chunk) }, "\n").filter((line) => !line.mask.trim().startsWith("--"));
    const code = joinLines(lines).text.trim();
    return code.length > 0 ? [code] : [];
  });
}

/**
 * Drops comments first, a comment that trails code on its own line included:
 * their prose has semicolons. A semicolon inside a literal or a block comment
 * cuts nothing.
 */
export function splitOnSemicolons(sql: string): string[] {
  const lines = cut({ text: sql, mask: maskOf(sql) }, "\n")
    .map((line) => cut(line, "--")[0] ?? line)
    .filter((line) => line.mask.trim() !== "");
  return cut(joinLines(lines), ";")
    .map((statement) => statement.text.trim())
    .filter((statement) => statement.length > 0);
}

/** Over the file as committed, so a comment edit counts as a change. */
export function checksumOf(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

export interface MigrationFile {
  /** Also the sequence key. */
  name: string;
  sql: string;
  checksum: string;
  statements: readonly string[];
  /** False when the file carries the no-transaction marker. */
  transaction: boolean;
}

function directoryPath(dir: string | URL): string {
  return typeof dir === "string" ? dir : fileURLToPath(dir);
}

export function readMigrations(dir: string | URL): MigrationFile[] {
  const base = directoryPath(dir);
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql") && entry.name !== ROLE_SPLIT_FILE)
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => {
      const sql = readFileSync(join(base, name), "utf8");
      // Outside a transaction each statement must be its own command: PostgreSQL
      // runs a multi-statement command as one implicit transaction.
      const transaction = !needsNoTransaction(sql);
      const statements = transaction ? splitOnBreakpoints(sql) : splitOnSemicolons(sql);
      return { name, sql, checksum: checksumOf(sql), statements, transaction };
    });
}

export function readRoleSplit(dir: string | URL): MigrationFile | undefined {
  const base = directoryPath(dir);
  const path = join(base, ROLE_SPLIT_FILE);
  let sql: string;
  try {
    sql = readFileSync(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new MigrationError(`${ROLE_SPLIT_FILE} could not be read as a file: ${messageOf(cause)}`);
  }
  return {
    name: ROLE_SPLIT_FILE,
    sql,
    checksum: checksumOf(sql),
    statements: splitOnSemicolons(sql),
    transaction: true,
  };
}

export interface MigrateOptions {
  /** Part of the tracking key. */
  app: string;
  dir: string | URL;
  /** The migration-owner role, assumed when it exists. */
  owner?: string;
  /** Apply `role-split.sql` after the numbered files. Default true. */
  roleSplit?: boolean;
  /** The ledger's schema. Default `"actionspace_migrations"`; a lowercase identifier. */
  trackingSchema?: string;
  /**
   * `lock_timeout` for every migration file, in milliseconds: a statement that
   * waits longer for a lock fails and the file is not recorded. The role split
   * waits less for each lock and starts again (`applyRoleSplit`). Default
   * 5000; a positive integer.
   */
  lockTimeoutMs?: number;
  /** A baseline to adopt when the schema it creates already stands. */
  baseline?: BaselineAdoption;
}

/**
 * The package's baseline and what it creates. `objects` is what
 * `describeSchemaObjects` reads after the baseline ran on an empty database,
 * so a package's own test keeps the two equal.
 */
export interface BaselineAdoption {
  /** The baseline's filename in `dir`; it must sort first. */
  file: string;
  objects: SchemaObjects;
}

export interface MigrateReport {
  applied: string[];
  alreadyApplied: string[];
  /** The baseline recorded as applied without running, when the run adopted it. */
  adopted?: string;
  ranAs?: string;
  roleSplitStatements: number;
}

async function bootstrap(db: Queryable, schema: string, table: string): Promise<void> {
  const checkedSchema = assertIdentifier(schema, "tracking schema");
  const checkedTable = assertTableName(table, "tracking table");
  await db.query(`CREATE SCHEMA IF NOT EXISTS ${checkedSchema}`);
  await db.query(
    `CREATE TABLE IF NOT EXISTS ${checkedTable} (
       app        text        NOT NULL,
       filename   text        NOT NULL,
       checksum   text        NOT NULL,
       applied_at timestamptz NOT NULL DEFAULT now(),
       PRIMARY KEY (app, filename)
     )`,
  );
}

/** Whether `role` stands on the server: a parameterized read of `pg_roles`. */
export async function roleExists(db: Queryable, role: string): Promise<boolean> {
  const found = await db.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
  return found.rows.length > 0;
}

/** `CREATE ROLE name`, the name quoted or not. */
const CREATE_ROLE = /^CREATE\s+ROLE\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\s|$)/i;

/**
 * The role a `CREATE ROLE` statement creates, folded as PostgreSQL folds it,
 * or `undefined` for any other statement. A `CREATE ROLE` whose name this
 * runner cannot read, or that is not one lowercase identifier, throws: it is
 * never run unchecked.
 */
export function roleCreatedBy(
  statement: string,
  at?: { file?: string; ordinal?: number },
): string | undefined {
  if (!/^CREATE\s+ROLE\b/i.test(statement)) return undefined;
  const name = CREATE_ROLE.exec(statement)?.[1];
  // Never the statement's text: it may carry a PASSWORD beside the name.
  const where =
    at?.file === undefined ? ""
    : ` in ${at.file}${at.ordinal === undefined ? "" : ` statement ${String(at.ordinal)}`}`;
  if (name === undefined) {
    throw new MigrationError(`a role split's CREATE ROLE${where} names no role this runner can read`);
  }
  try {
    return assertIdentifier(catalogName(name), "role a role split creates");
  } catch {
    throw new MigrationError(`a role split's CREATE ROLE${where} names a role that is not a lowercase identifier`);
  }
}

/**
 * `CREATE [UNIQUE] INDEX CONCURRENTLY [IF NOT EXISTS] name ON [ONLY] table`.
 * Captures the index name and the table as written.
 */
const CONCURRENT_INDEX =
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+ON\s+(?:ONLY\s+)?((?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\s*\.\s*(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*))?)/i;

function catalogName(identifier: string): string {
  return identifier.startsWith('"') ? identifier.slice(1, -1).replaceAll('""', '"') : identifier.toLowerCase();
}

/**
 * A concurrent build that failed leaves its index INVALID; `IF NOT EXISTS`
 * would then skip it and the ledger would record an index that is never used.
 * Drops that index so the statement builds it again. A valid index is left, and
 * an invalid one whose schema or name is not a lowercase identifier fails the
 * file rather than reach the statement unvalidated (`ARCH-06`).
 */
async function dropInvalidIndexFor(db: Queryable, statement: string): Promise<void> {
  const match = CONCURRENT_INDEX.exec(statement);
  if (match === null) return;
  const indexName = catalogName(match[1] ?? "");
  const table = match[2] ?? "";
  const invalid = await db.query(
    `SELECT n.nspname AS schema, c.relname AS name
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = $1
        AND c.relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = to_regclass($2))
        AND NOT i.indisvalid`,
    [indexName, table],
  );
  for (const row of invalid.rows) {
    // A catalog name still reaches the statement only as a validated identifier (`ARCH-06`).
    const schema = assertIdentifier(String(row["schema"]), "invalid index schema");
    const index = assertIdentifier(String(row["name"]), "invalid index");
    await db.query(`DROP INDEX CONCURRENTLY IF EXISTS ${schema}.${index}`);
  }
}

function checkedLockTimeout(app: string, value: number | undefined): string {
  const ms = value ?? DEFAULT_LOCK_TIMEOUT_MS;
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new MigrationError(
      `${app}: lockTimeoutMs must be a positive integer of milliseconds; refusing ${String(value)}. ` +
        `Without a lock timeout a migration waiting on a held lock blocks every query queued behind it.`,
    );
  }
  return `${ms}ms`;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Refusals throw before anything runs. `db` is one session, a single client
 * and never a pool: the run's advisory lock is a session lock, so on a pool
 * the lock and its unlock could land on different connections and serialize
 * nothing.
 */
export async function applyMigrations(
  db: Queryable,
  options: MigrateOptions,
): Promise<MigrateReport> {
  const trackingSchema = options.trackingSchema ?? DEFAULT_TRACKING_SCHEMA;
  try {
    assertIdentifier(trackingSchema);
  } catch {
    throw new MigrationError(
      `${options.app}: "${trackingSchema}" is not a tracking schema name this runner will use.`,
    );
  }
  const trackingTable = assertTableName(`${trackingSchema}.${TRACKING_TABLE_NAME}`, "tracking table");
  const lockTimeout = checkedLockTimeout(options.app, options.lockTimeoutMs);

  const files = readMigrations(options.dir);

  // One run at a time per tracking table and app, or two runners would read
  // the same ledger and apply the same file twice. Session-level, because a
  // no-transaction file runs outside any transaction a lock could ride on;
  // `hashtextextended` derives the key from the names, and a hash collision
  // would only serialize two runs, never run them together.
  const lockKey = `${trackingTable}:${options.app}`;
  const lock = "SELECT pg_advisory_lock(hashtextextended($1, 0))";
  const unlock = "SELECT pg_advisory_unlock(hashtextextended($1, 0))";
  await db.query(lock, [lockKey]);
  let report: MigrateReport;
  try {
    report = await runUnderAdvisoryLock(db, options, files, { trackingSchema, trackingTable, lockTimeout });
  } catch (cause) {
    // The run's failure is the one to surface; the lock dies with the session anyway.
    await db.query(unlock, [lockKey]).catch(() => undefined);
    throw cause;
  }
  await db.query(unlock, [lockKey]);
  return report;
}

/** Everything from the ledger read to the role split, already under the run's advisory lock. */
async function runUnderAdvisoryLock(
  db: Queryable,
  options: MigrateOptions,
  files: readonly MigrationFile[],
  settings: { trackingSchema: string; trackingTable: string; lockTimeout: string },
): Promise<MigrateReport> {
  const { trackingSchema, lockTimeout } = settings;
  const trackingTable = assertTableName(settings.trackingTable, "tracking table");
  await bootstrap(db, trackingSchema, trackingTable);

  const ledger = new Map<string, string>();
  const recorded = await db.query(
    `SELECT filename, checksum FROM ${trackingTable} WHERE app = $1 ORDER BY filename`,
    [options.app],
  );
  for (const row of recorded.rows) {
    ledger.set(String(row["filename"]), String(row["checksum"]));
  }

  const present = new Set(files.map((file) => file.name));
  for (const [filename] of ledger) {
    if (!present.has(filename)) {
      throw new MigrationError(
        `${options.app}: migration "${filename}" is recorded as applied but is not in the migrations directory. ` +
          `A migration that has run cannot be renamed or deleted (DATA-04); the database and the tree disagree and no run can reconcile them.`,
      );
    }
  }

  const highestApplied = [...ledger.keys()].sort().at(-1);
  const pending: MigrationFile[] = [];
  const alreadyApplied: string[] = [];
  for (const file of files) {
    const known = ledger.get(file.name);
    if (known === undefined) {
      if (highestApplied !== undefined && file.name < highestApplied) {
        throw new MigrationError(
          `${options.app}: migration "${file.name}" has never been applied but sorts before "${highestApplied}", which has. ` +
            `Filename order is the sequence (DATA-06): give it a name that sorts after the applied set rather than filling a gap.`,
        );
      }
      pending.push(file);
      continue;
    }
    if (known !== file.checksum) {
      throw new MigrationError(
        `${options.app}: migration "${file.name}" has changed since it was applied ` +
          `(recorded ${known.slice(0, 12)}, on disk ${file.checksum.slice(0, 12)}). ` +
          `Migrations are forward-only (DATA-04): correct it with a new migration, never by editing this one.`,
      );
    }
    alreadyApplied.push(file.name);
  }

  let adopted: string | undefined;
  if (options.baseline !== undefined) {
    const baseline = options.baseline;
    if (files[0]?.name !== baseline.file) {
      throw new MigrationError(
        `${options.app}: the baseline "${baseline.file}" must be the first file in the migrations directory` +
          (files[0] === undefined ? `, which is empty.` : `; "${files[0].name}" sorts first.`),
      );
    }
    if (pending[0]?.name === baseline.file && ledger.size === 0) {
      if (await adoptBaseline(db, options.app, pending[0], baseline.objects, { lockTimeout, trackingTable })) {
        adopted = pending.shift()?.name;
      }
    }
  }

  let ranAs: string | undefined;
  if (options.owner !== undefined && pending.length > 0) {
    let owner: string;
    try {
      owner = assertIdentifier(options.owner, "owner");
    } catch {
      throw new MigrationError(
        `${options.app}: "${options.owner}" is not a role name this runner will assume.`,
      );
    }
    if (await roleExists(db, owner)) ranAs = owner;
  }

  const applied: string[] = [];
  for (const file of pending) {
    if (file.transaction) {
      await applyInTransaction(db, options.app, file, { ranAs, lockTimeout, trackingTable });
    } else {
      await applyWithoutTransaction(db, options.app, file, { ranAs, lockTimeout, trackingTable });
    }
    applied.push(file.name);
  }

  let roleSplitStatements = 0;
  if (options.roleSplit !== false) {
    roleSplitStatements = await applyRoleSplit(db, options.dir, {
      app: options.app,
      ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    });
  }

  return {
    applied,
    alreadyApplied,
    ...(adopted === undefined ? {} : { adopted }),
    ...(ranAs === undefined ? {} : { ranAs }),
    roleSplitStatements,
  };
}

/**
 * Returns false, with nothing written, when none of the baseline's tables
 * exists: the baseline then runs as any file. Otherwise records it on a full
 * match and throws on any difference, before any DDL. Objects in the schema
 * outside the baseline's tables are not read.
 */
async function adoptBaseline(
  db: Queryable,
  app: string,
  file: MigrationFile,
  objects: SchemaObjects,
  context: { lockTimeout: string; trackingTable: string },
): Promise<boolean> {
  try {
    assertSchemaObjects(objects, `baseline "${file.name}" objects`);
  } catch (cause) {
    throw new MigrationError(`${app}: ${messageOf(cause)}`);
  }
  const ledger = assertTableName(context.trackingTable, "tracking table");
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('lock_timeout', $1, true)", [context.lockTimeout]);
    await db.query(CATALOG_READ_SETTINGS);
    const tables = objects.tables.map((table) => table.name);
    // Locked before the read, so no other session's DDL changes an owned table
    // between the read and the ledger row (the advisory lock is this app's alone).
    if ((await lockExistingTables(db, objects.schema, tables)).length === 0) {
      await db.query("ROLLBACK");
      return false;
    }
    const found = await readSchemaObjects(db, objects.schema, tables);
    const differences = compareSchemaObjects(objects, found);
    if (differences.length > 0) {
      throw new MigrationError(
        `${app}: refusing to adopt "${file.name}" as the baseline of the live schema "${objects.schema}", ` +
          `which differs from it: ${differences.join("; ")}. Nothing ran; the live schema must match the baseline before it can be adopted.`,
      );
    }
    await db.query(`INSERT INTO ${ledger} (app, filename, checksum) VALUES ($1, $2, $3)`, [app, file.name, file.checksum]);
    await db.query("COMMIT");
    return true;
  } catch (cause) {
    await db.query("ROLLBACK").catch(() => undefined);
    if (cause instanceof MigrationError) throw cause;
    throw new MigrationError(`${app}: adopting the baseline "${file.name}" failed and was rolled back: ${messageOf(cause)}`);
  }
}

interface ApplyContext {
  ranAs: string | undefined;
  /** Already validated, e.g. `5000ms`. */
  lockTimeout: string;
  trackingTable: string;
}

async function applyInTransaction(
  db: Queryable,
  app: string,
  file: MigrationFile,
  context: ApplyContext,
): Promise<void> {
  // `SET ROLE` is inside the transaction and reset before the ledger write:
  // the owner role holds no grant on the runner's own ledger, and needs none.
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('lock_timeout', $1, true)", [context.lockTimeout]);
    if (context.ranAs !== undefined) {
      const assumed = assertIdentifier(context.ranAs, "owner");
      await db.query(`SET ROLE ${assumed}`);
    }
    for (const statement of file.statements) {
      await db.query(statement);
    }
    if (context.ranAs !== undefined) await db.query("RESET ROLE");
    const ledger = assertTableName(context.trackingTable, "tracking table");
    await db.query(`INSERT INTO ${ledger} (app, filename, checksum) VALUES ($1, $2, $3)`, [app, file.name, file.checksum]);
    await db.query("COMMIT");
  } catch (cause) {
    // The transaction may already be aborted; the original error is the one to surface.
    await db.query("ROLLBACK").catch(() => undefined);
    throw new MigrationError(`${app}: migration "${file.name}" failed and was rolled back: ${messageOf(cause)}`);
  }
}

/**
 * Each statement commits on its own, so a failure leaves the statements before
 * it applied and the ledger unchanged: the file must be safe to run again from
 * the top (`IF NOT EXISTS`). The session's role and lock timeout are restored
 * whether it succeeds or fails.
 */
async function applyWithoutTransaction(
  db: Queryable,
  app: string,
  file: MigrationFile,
  context: ApplyContext,
): Promise<void> {
  const before = await db.query("SELECT current_setting('lock_timeout') AS value");
  const previousLockTimeout = String(before.rows[0]?.["value"] ?? "0");
  let failure: unknown;
  try {
    await db.query("SELECT set_config('lock_timeout', $1, false)", [context.lockTimeout]);
    if (context.ranAs !== undefined) {
      const assumed = assertIdentifier(context.ranAs, "owner");
      await db.query(`SET ROLE ${assumed}`);
    }
    for (const statement of file.statements) {
      await dropInvalidIndexFor(db, statement);
      await db.query(statement);
    }
  } catch (cause) {
    failure = cause;
  } finally {
    // The session may be in no state to reset; the failure the run already
    // holds is the one to surface, never the cleanup's own.
    if (context.ranAs !== undefined) await db.query("RESET ROLE").catch(() => undefined);
    await db.query("SELECT set_config('lock_timeout', $1, false)", [previousLockTimeout]).catch(() => undefined);
  }
  if (failure !== undefined) {
    throw new MigrationError(
      `${app}: migration "${file.name}" failed outside a transaction and was not recorded; ` +
        `statements before the failure stand, and the next run starts the file again: ${messageOf(failure)}`,
    );
  }
  const ledger = assertTableName(context.trackingTable, "tracking table");
  await db.query(`INSERT INTO ${ledger} (app, filename, checksum) VALUES ($1, $2, $3)`, [app, file.name, file.checksum]);
}

/**
 * A `CREATE ROLE` that another session ran first: `42710` (`duplicate_object`)
 * once its role stands, or `23505` (`unique_violation` on
 * `pg_authid_rolname_index`) when both inserted the role at the same moment.
 * Roles are cluster-wide, so runs on two databases of one server race on them.
 */
export function isRoleCreatedElsewhere(cause: unknown): boolean {
  const code = typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined;
  return code === "42710" || code === "23505";
}

/**
 * The longest a role split waits for one lock before it lets go of every lock
 * it holds and starts again. Far under PostgreSQL's one-second
 * `deadlock_timeout`, so the split steps aside before the server looks for a
 * deadlock and fails one of the two sessions.
 */
const ROLE_SPLIT_LOCK_WAIT_MS = 200;

/** How many times `lockTimeoutMs` a role split keeps starting again before it fails: one minute by default. */
const ROLE_SPLIT_RETRY_FACTOR = 12;

/** The longest pause before a role split starts again. */
const ROLE_SPLIT_MAX_PAUSE_MS = 2_000;

/** The statements of a role split, when no directory holds them as a file. */
export interface RoleSplitStatements {
  statements: readonly string[];
}

export interface RoleSplitOptions {
  /** The app named in a refusal. */
  app?: string;
  /** Bounds each wait for a lock, and the whole run at twelve times it. Default 5000; a positive integer. */
  lockTimeoutMs?: number;
  /**
   * The migration run's lock key, for a caller that does not hold its session
   * lock: the split takes it for its transaction, before any other lock.
   */
  advisoryLockKey?: string;
}

/** `ALTER TABLE schema.table OWNER TO role`, every name a plain lowercase identifier. */
const OWNER_TO = /^ALTER\s+TABLE\s+([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\s+OWNER\s+TO\s+([a-z_][a-z0-9_]*)$/i;

/** Read as a role name by `OWNER TO`, and no role's name in the catalog. */
const ROLE_KEYWORDS = new Set(["current_user", "current_role", "session_user"]);

/**
 * An owner statement that runs only when the owner differs: PostgreSQL takes
 * `ACCESS EXCLUSIVE` before it sees that nothing changes. The check runs where
 * the statement stood, so it sees what the statements before it did. Any
 * other statement is returned as written.
 */
function onlyWhenOwnerDiffers(statement: string): string {
  const match = OWNER_TO.exec(statement);
  if (match === null) return statement;
  const [schema = "", table = "", owner = ""] = match.slice(1).map((name) => name.toLowerCase());
  if (ROLE_KEYWORDS.has(owner)) return statement;
  assertIdentifier(schema, "schema");
  assertIdentifier(table, "table");
  assertIdentifier(owner, "owner");
  return `DO $actionspace$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
       WHERE n.nspname = '${schema}' AND c.relname = '${table}' AND r.rolname = '${owner}'
    ) THEN
      ${statement};
    END IF;
  END $actionspace$`;
}

/** Lock not available, deadlock, or another session's grant on the same object at the same moment: all gone on a fresh start. */
function isContention(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const { code, message } = cause as { code?: unknown; message?: unknown };
  return code === "55P03" || code === "40P01" || (code === "XX000" && message === "tuple concurrently updated");
}

/** One transaction from the first statement to the last. */
async function runRoleSplitOnce(
  db: Queryable,
  statements: readonly string[],
  at: { file?: string },
  settings: { lockTimeout: string; lockWait: string; advisoryLockKey: string | undefined },
): Promise<void> {
  let pending: string[] = [];
  const flush = async (end: readonly string[] = []): Promise<void> => {
    const batch = [...pending, ...end];
    pending = [];
    // One message, ending in the commit: locks last for the server's work, not for a network round trip a statement.
    // eslint-disable-next-line actionspace/no-sql-interpolation -- joins whole statements of a committed file and adds no value; every name in an owner check is an asserted identifier
    if (batch.length > 0) await db.query(batch.join(";\n"));
  };
  await db.query("BEGIN");
  try {
    if (settings.advisoryLockKey !== undefined) {
      await db.query("SELECT set_config('lock_timeout', $1, true)", [settings.lockTimeout]);
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [settings.advisoryLockKey]);
    }
    await db.query("SELECT set_config('lock_timeout', $1, true)", [settings.lockWait]);
    for (const [index, statement] of statements.entries()) {
      const created = roleCreatedBy(statement, { ...at, ordinal: index + 1 });
      if (created === undefined) {
        pending.push(onlyWhenOwnerDiffers(statement));
        continue;
      }
      if (await roleExists(db, created)) continue;
      await flush();
      await db.query("SAVEPOINT create_role");
      try {
        await db.query(statement);
        await db.query("RELEASE SAVEPOINT create_role");
      } catch (cause) {
        if (!isRoleCreatedElsewhere(cause)) throw cause;
        await db.query("ROLLBACK TO SAVEPOINT create_role");
      }
    }
    await flush(["COMMIT"]);
  } catch (cause) {
    // The transaction may already be aborted; the original error is the one to surface.
    await db.query("ROLLBACK").catch(() => undefined);
    throw cause;
  }
}

/**
 * Applies a role split in one transaction, so another session sees all of it
 * or none: never a privilege revoked and not yet granted again, and a run that
 * fails partway leaves every grant, owner and policy as it stood. `db` is one
 * session and in no transaction. A statement that cannot run in a transaction
 * fails the run, and a split must not end the transaction itself.
 *
 * What the app pays for it is bounded. Grants block no read or write. An owner
 * that stands is not set again, so only a new owner and a policy take an
 * exclusive lock, held while the server works through one message. A wait for
 * any one lock ends at 200 ms; the split then lets go of everything and starts
 * again, until twelve times `lockTimeoutMs` have passed and the lock's own
 * error surfaces.
 *
 * A `CREATE ROLE` runs only for a role that does not stand: PostgreSQL checks
 * `CREATEROLE` before it checks existence, so a principal without it would be
 * refused (`42501`) even for a role it never needed to create. A missing role
 * is created, and that principal's refusal surfaces. The one failure
 * tolerated is a `CREATE ROLE` a concurrent run beat (`isRoleCreatedElsewhere`): a swallowed
 * `GRANT` would silently not land, and so would any other swallowed failure.
 */
export async function applyRoleSplit(
  db: Queryable,
  split: string | URL | RoleSplitStatements,
  options: RoleSplitOptions = {},
): Promise<number> {
  const fromDirectory = typeof split === "string" || split instanceof URL;
  const file = fromDirectory ? readRoleSplit(split) : undefined;
  const statements = fromDirectory ? file?.statements : split.statements;
  if (statements === undefined) return 0;
  const at = file === undefined ? {} : { file: file.name };
  // Every refusal comes before anything is sent.
  for (const [index, statement] of statements.entries()) roleCreatedBy(statement, { ...at, ordinal: index + 1 });
  const lockTimeout = checkedLockTimeout(options.app ?? "role split", options.lockTimeoutMs);
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const settings = {
    lockTimeout,
    lockWait: `${String(Math.min(lockTimeoutMs, ROLE_SPLIT_LOCK_WAIT_MS))}ms`,
    advisoryLockKey: options.advisoryLockKey,
  };
  const deadline = performance.now() + lockTimeoutMs * ROLE_SPLIT_RETRY_FACTOR;
  for (let pause = ROLE_SPLIT_LOCK_WAIT_MS; ; pause = Math.min(pause * 2, ROLE_SPLIT_MAX_PAUSE_MS)) {
    try {
      await runRoleSplitOnce(db, statements, at, settings);
      return statements.length;
    } catch (cause) {
      if (!isContention(cause) || performance.now() + pause > deadline) throw cause;
      await delay(pause);
    }
  }
}
