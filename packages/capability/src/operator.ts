/**
 * For a composition root before any token can be minted; never imported from a
 * request path. Bootstrap privilege, not a second auth scheme (`AUD-06d`, `SEC-13`).
 * An operator context is invoked in process by the kernel, with surface `cli`
 * or `job`: on `rest`, `mcp` and `ui`, and on every surface of an app that is
 * not the kernel, the pipeline refuses a tokenless context and any `operator:`
 * subject with `invalid_token`, before any write, and writes no row.
 *
 * The command helpers give every operator command one shape
 * (`guides/kernel-runsheet.md` "Operator commands and the first administrator").
 */

import { open, rm } from "node:fs/promises";

export { buildOperatorContext as operatorContext } from "./context.js";
export type {
  AuthzContext,
  AuthzFields,
  OperatorContext,
  OperatorFields,
} from "./context.js";

/**
 * Writes a secret an operator command made, once, to a file only its owner
 * reads: created exclusively (`wx`), so an existing file is refused with
 * `EEXIST` and never overwritten, and held at mode `0600` whatever the umask.
 * A write that fails removes the file it created, so a retry is not refused.
 * The value reaches no stream and no result line (`SEC-18`).
 */
export async function writeSealedSecret(path: string, value: string): Promise<void> {
  if (value === "") throw new TypeError("writeSealedSecret: refusing an empty secret");
  const file = await open(path, "wx", 0o600);
  try {
    // The mode argument is masked by the umask, which may only narrow it; `chmod` is not.
    await file.chmod(0o600);
    await file.writeFile(value, "utf8");
    await file.sync();
  } catch (cause) {
    // `wx` made this file, so removing it removes nothing anyone else wrote.
    await file.close().catch(() => undefined);
    await rm(path, { force: true }).catch(() => undefined);
    throw cause;
  }
  await file.close();
}

/**
 * One session, a single client and never a pool: the lock lives on the
 * session's transaction. A driver result carrying `command` (`pg`'s
 * `QueryResult`) lets `runInOneUnit` read the commit's tag too.
 */
export interface OperatorSession {
  query(text: string, values?: readonly unknown[]): Promise<unknown>;
}

/** The unit was rolled back although its work returned: nothing was written. */
export class OperatorUnitRolledBack extends Error {
  constructor(lockKey: string, options?: { cause?: unknown }) {
    super(`runInOneUnit: ${lockKey} was rolled back after a statement inside it failed; nothing was written.`, options);
    this.name = "OperatorUnitRolledBack";
  }
}

const commandTag = (result: unknown): unknown =>
  typeof result === "object" && result !== null ? (result as { command?: unknown }).command : undefined;

/**
 * Runs an operator command's work in one transaction behind a transaction-level
 * advisory lock on `lockKey`, so two runs of one command serialize and a
 * refusal check ("an admin already exists") and the write it guards commit
 * together. The lock is released by the commit or the rollback, never earlier.
 * A failure rolls back and rethrows the work's own error. Work that catches a
 * failed statement and returns leaves the transaction aborted, which
 * PostgreSQL ends with a silent rollback at `COMMIT`: that run throws
 * `OperatorUnitRolledBack` rather than report done.
 */
export async function runInOneUnit<T>(
  db: OperatorSession,
  lockKey: string,
  work: (db: OperatorSession) => Promise<T>,
): Promise<T> {
  if (lockKey.trim() === "") throw new TypeError("runInOneUnit: the lock key is required");
  await db.query("BEGIN");
  let result: T;
  try {
    // `hashtextextended` derives the key from the name; a collision only serializes two runs.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
    result = await work(db);
  } catch (cause) {
    // The work's failure is the one to surface; the transaction dies with the session anyway.
    await db.query("ROLLBACK").catch(() => undefined);
    throw cause;
  }
  try {
    // Any statement in an aborted transaction fails (`25P02`), whatever the driver returns.
    await db.query("SELECT 1");
  } catch (cause) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw new OperatorUnitRolledBack(lockKey, { cause });
  }
  const committed = await db.query("COMMIT");
  if (commandTag(committed) === "ROLLBACK") throw new OperatorUnitRolledBack(lockKey);
  return result;
}

/** What an operator command reports: `outcome` first, then the command's own fields. */
export interface OperatorResult {
  command: string;
  outcome: "done" | "refused" | "failed";
  correlation_id?: string;
  [field: string]: unknown;
}

/**
 * The one line an operator command prints on stdout: a single JSON object and
 * a newline, so a caller or a broker parses it without scraping prose. A
 * newline inside a value is escaped by the encoding, so the line stays one.
 */
export function operatorResultLine(result: OperatorResult): string {
  return `${JSON.stringify(result)}\n`;
}
