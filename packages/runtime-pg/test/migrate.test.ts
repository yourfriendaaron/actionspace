/**
 * The migration runner over a recording connection: the statements it sends
 * and in what order, with no server — the run's advisory lock, the cleanup
 * around a failed file, and what the role split tolerates. The runner's
 * behaviour against a real PostgreSQL server is the live tier.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, applyRoleSplit, MigrationError, readRoleSplit, roleCreatedBy, splitOnBreakpoints, splitOnSemicolons } from "../src/index.js";
import type { Queryable } from "../src/index.js";

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function migrationsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "actionspace-migrate-unit-"));
  made.push(dir);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

/** A server error's shape: the SQLSTATE the runner reads beside the message. */
function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * A connection that records each statement. `refuse` names the statements
 * that fail, by prefix, from the occurrence `after` on (0: every time). The
 * ledger read answers nothing applied; `roles` names the roles that exist.
 */
function recorder(
  refuse: readonly { prefix: string; error: Error; after?: number }[] = [],
  options: { roles?: readonly string[] } = {},
): { db: Queryable; sent: { text: string; values?: readonly unknown[] }[] } {
  const sent: { text: string; values?: readonly unknown[] }[] = [];
  const seen = new Map<string, number>();
  const db: Queryable = {
    query: async (text, values) => {
      sent.push(values === undefined ? { text } : { text, values });
      for (const refusal of refuse) {
        if (!text.startsWith(refusal.prefix)) continue;
        const count = (seen.get(refusal.prefix) ?? 0) + 1;
        seen.set(refusal.prefix, count);
        if (count > (refusal.after ?? 0)) throw refusal.error;
      }
      if (text.includes("pg_roles")) {
        const role = String((values ?? [])[0]);
        return { rows: (options.roles ?? []).includes(role) ? [{}] : [] };
      }
      return { rows: [] };
    },
  };
  return { db, sent };
}

const TRANSACTION_FILE = {
  "0000_first.sql": "CREATE SCHEMA fixture;\n--> statement-breakpoint\nCREATE TABLE fixture.one (id text PRIMARY KEY);",
};
const NO_TRANSACTION_FILE = {
  "0000_index.sql": "-- actionspace: no-transaction\nCREATE INDEX CONCURRENTLY idx ON fixture.one (id);",
};
const LOCK = "SELECT pg_advisory_lock(hashtextextended($1, 0))";
const UNLOCK = "SELECT pg_advisory_unlock(hashtextextended($1, 0))";
const LOCK_KEY = "actionspace_migrations.applied:fixture";

describe("splitOnSemicolons", () => {
  it("strips a comment that trails code on its own line, outside single quotes", () => {
    expect(splitOnSemicolons("CREATE ROLE a; -- note; more\nGRANT x TO a;")).toEqual(["CREATE ROLE a", "GRANT x TO a"]);
    // A `--` inside a quoted string is not a comment; the doubled quote closes and reopens it.
    expect(splitOnSemicolons("SELECT 'it''s -- kept'; -- real; comment\nSELECT 1;")).toEqual([
      "SELECT 'it''s -- kept'",
      "SELECT 1",
    ]);
    expect(splitOnSemicolons("-- a comment-only chunk; still dropped\nSELECT 1;")).toEqual(["SELECT 1"]);
  });

  it("reads a backslash-escaped quote inside an E'' string as part of the string", () => {
    expect(splitOnSemicolons("SELECT E'it\\'s -- kept'; -- real; comment\nSELECT 1;")).toEqual([
      "SELECT E'it\\'s -- kept'",
      "SELECT 1",
    ]);
    // Outside an E'' string a backslash is a plain character and the quote closes.
    expect(splitOnSemicolons("SELECT 'a\\'; -- real; comment\nSELECT 1;")).toEqual(["SELECT 'a\\'", "SELECT 1"]);
  });
});

// Catches: a splitter reading line by line, which drops a `--` line or a blank line from the text a migration stores.
describe.each([
  ["splitOnBreakpoints", splitOnBreakpoints, "\n--> statement-breakpoint\n"],
  ["splitOnSemicolons", splitOnSemicolons, ";\n"],
])("%s leaves a literal and a block comment as written", (_name, split, separator) => {
  it.each([
    ["a quoted literal", "INSERT INTO t VALUES ('first\n-- it''s; second\n\nthird')"],
    ["an E'' literal", "INSERT INTO t VALUES (E'first\\'\n-- second; \\\\\n\nthird')"],
    ["a dollar-quoted body", "DO $$\nBEGIN\n  -- it's a note; kept\n\n  PERFORM 1;\nEND\n$$"],
    ["a tagged dollar body holding another", "SELECT $a$\n-- one $$ two; $b$\n$a$"],
    ["a quoted identifier", 'SELECT 1 AS "one\n-- two; three"'],
    ["a nested block comment", "SELECT 1 /* it's /* inner\n-- note; */\n-- still; inside\n*/ + 1"],
  ])("%s", (_what, statement) => {
    // The comment line's own quote, dollar and slash open nothing.
    const comment = "-- it's a $$ comment /* of its own\n";
    expect(split(`${comment}${statement}${separator}${comment}SELECT 2`)).toEqual([statement, "SELECT 2"]);
  });

  it("opens no dollar quote inside an identifier or at a parameter", () => {
    expect(split(`SELECT a$b$, $1\n-- dropped\nFROM t${separator}SELECT c$b$`)).toEqual(["SELECT a$b$, $1\nFROM t", "SELECT c$b$"]);
  });
});

describe("applyRoleSplit", () => {
  const dir = (): string =>
    migrationsDir({
      "role-split.sql": "CREATE ROLE fixture_owner NOLOGIN;\nGRANT USAGE ON SCHEMA fixture TO fixture_owner;",
    });

  it.each([
    ["there before", "42710", "the role exists"],
    ["inserted at the same moment", "23505", 'duplicate key value violates unique constraint "pg_authid_rolname_index"'],
  ])("tolerates a CREATE ROLE another run beat, %s", async (_label, code, message) => {
    const beaten = recorder([{ prefix: "CREATE ROLE", error: pgError(code, message) }]);
    await expect(applyRoleSplit(beaten.db, dir())).resolves.toBe(2);
  });

  it.each([
    ["a CREATE ROLE refused for another reason", "CREATE ROLE", "42601", "the role is malformed"],
    ["a role that does not stand and the principal may not create", "CREATE ROLE", "42501", "permission denied to create role"],
    ["any other statement's failure, a GRANT included", "GRANT", "42501", "no grant"],
  ])("fails the run on %s", async (_label, prefix, code, message) => {
    const failed = recorder([{ prefix, error: pgError(code, message) }]);
    await expect(applyRoleSplit(failed.db, dir())).rejects.toThrow(message);
  });

  it("sends no CREATE ROLE for a role that stands, reading pg_roles by parameter", async () => {
    const standing = recorder([{ prefix: "CREATE ROLE", error: pgError("42501", "permission denied to create role") }], {
      roles: ["fixture_owner"],
    });
    await expect(applyRoleSplit(standing.db, dir())).resolves.toBe(2);
    expect(standing.sent.some((entry) => entry.text.startsWith("CREATE ROLE"))).toBe(false);
    expect(standing.sent).toContainEqual({ text: "SELECT 1 FROM pg_roles WHERE rolname = $1", values: ["fixture_owner"] });
  });

  it("refuses a CREATE ROLE whose name is not one lowercase identifier, before sending it", async () => {
    const quoted = recorder();
    const split = migrationsDir({ "role-split.sql": 'CREATE ROLE "Fixture Owner" NOLOGIN;' });
    await expect(applyRoleSplit(quoted.db, split)).rejects.toThrow("not a lowercase identifier");
    expect(quoted.sent).toEqual([]);
  });
});

describe("roleCreatedBy", () => {
  it("reads the role a CREATE ROLE creates, folded as PostgreSQL folds it", () => {
    expect(roleCreatedBy("CREATE ROLE fixture_owner NOLOGIN")).toBe("fixture_owner");
    expect(roleCreatedBy("create role Fixture_Owner")).toBe("fixture_owner");
    expect(roleCreatedBy('CREATE ROLE "fixture_owner" NOLOGIN')).toBe("fixture_owner");
    expect(roleCreatedBy("CREATE  ROLE\n  fixture_owner")).toBe("fixture_owner");
  });

  it("answers undefined for any other statement", () => {
    expect(roleCreatedBy("GRANT fixture_owner TO someone")).toBeUndefined();
    expect(roleCreatedBy("CREATE ROLES_TABLE")).toBeUndefined();
  });

  it("refuses a name it cannot read or that is not one lowercase identifier", () => {
    expect(() => roleCreatedBy("CREATE ROLE")).toThrow(MigrationError);
    expect(() => roleCreatedBy('CREATE ROLE "x; DROP" NOLOGIN')).toThrow("not a lowercase identifier");
  });

  it("names the file and statement, never the statement text that may carry a password", async () => {
    const split = migrationsDir({ "role-split.sql": 'CREATE ROLE "hunter2;\nGRANT x TO y;' });
    const failure = await applyRoleSplit(recorder().db, split).then(
      () => undefined,
      (error: unknown) => error as MigrationError,
    );
    expect(failure).toBeInstanceOf(MigrationError);
    expect(failure?.message).toContain("role-split.sql statement 1");
    expect(failure?.message).not.toContain("hunter2");
  });
});

describe("readRoleSplit", () => {
  it("reads an unreadable role-split.sql as a failure, not as no file", () => {
    const dir = mkdtempSync(join(tmpdir(), "actionspace-migrate-unit-"));
    made.push(dir);
    mkdirSync(join(dir, "role-split.sql"));
    expect(() => readRoleSplit(dir)).toThrow(MigrationError);
    expect(() => readRoleSplit(dir)).toThrow(/role-split\.sql/);
  });
});

describe("the run's advisory lock", () => {
  it("locks the session on the tracking table and the app for the whole run, then releases it", async () => {
    const { db, sent } = recorder();
    const dir = migrationsDir({ ...TRANSACTION_FILE, "role-split.sql": "CREATE ROLE fixture_owner NOLOGIN;" });
    const report = await applyMigrations(db, { app: "fixture", dir });
    expect(report).toMatchObject({ applied: ["0000_first.sql"], roleSplitStatements: 1 });
    const texts = sent.map((entry) => entry.text);
    expect(texts[0]).toBe(LOCK);
    expect(sent[0]?.values).toEqual([LOCK_KEY]);
    // The lock precedes the ledger and every statement the run sends…
    expect(texts.indexOf("CREATE SCHEMA IF NOT EXISTS actionspace_migrations")).toBeGreaterThan(0);
    expect(texts.indexOf("CREATE ROLE fixture_owner NOLOGIN")).toBeGreaterThan(texts.indexOf(LOCK));
    // …and one release follows the role split.
    expect(texts.filter((text) => text.includes("pg_advisory_"))).toEqual([LOCK, UNLOCK]);
    expect(sent.at(-1)).toMatchObject({ text: UNLOCK, values: [LOCK_KEY] });
  });

  it("releases the lock on a failed run and surfaces the run's own error", async () => {
    const { db, sent } = recorder([{ prefix: "CREATE TABLE fixture.one", error: new Error("the table is refused") }]);
    const failure = await applyMigrations(db, {
      app: "fixture",
      dir: migrationsDir(TRANSACTION_FILE),
      roleSplit: false,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MigrationError);
    expect((failure as Error).message).toContain("the table is refused");
    expect(sent.at(-1)).toMatchObject({ text: UNLOCK, values: [LOCK_KEY] });
  });

  it("keys the lock on the app, so two apps in one database do not queue on each other", async () => {
    const { db, sent } = recorder();
    await applyMigrations(db, { app: "other", dir: migrationsDir(TRANSACTION_FILE), roleSplit: false });
    expect(sent[0]?.values).toEqual(["actionspace_migrations.applied:other"]);
  });
});

describe("a failed file's cleanup", () => {
  it("rolls the transaction back but surfaces the statement's failure, never the rollback's own", async () => {
    const { db, sent } = recorder([
      { prefix: "CREATE TABLE fixture.one", error: new Error("the table is refused") },
      { prefix: "ROLLBACK", error: new Error("the rollback also failed") },
    ]);
    const failure = await applyMigrations(db, {
      app: "fixture",
      dir: migrationsDir(TRANSACTION_FILE),
      roleSplit: false,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MigrationError);
    expect((failure as Error).message).toContain("the table is refused");
    expect((failure as Error).message).not.toContain("the rollback also failed");
    expect(sent.some((entry) => entry.text === "ROLLBACK")).toBe(true);
  });

  it("attempts the role and lock-timeout restore outside a transaction, without replacing the failure", async () => {
    const { db, sent } = recorder(
      [
        { prefix: "CREATE INDEX CONCURRENTLY", error: new Error("the index is refused") },
        { prefix: "RESET ROLE", error: new Error("the reset also failed") },
        { prefix: "SELECT set_config('lock_timeout'", error: new Error("the restore also failed"), after: 1 },
      ],
      { roles: ["fixture_migration_owner"] },
    );
    const failure = await applyMigrations(db, {
      app: "fixture",
      dir: migrationsDir(NO_TRANSACTION_FILE),
      owner: "fixture_migration_owner",
      roleSplit: false,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(MigrationError);
    expect((failure as Error).message).toContain("the index is refused");
    expect((failure as Error).message).not.toContain("also failed");
    expect(sent.some((entry) => entry.text === "RESET ROLE")).toBe(true);
    // The restore is the second session-level `set_config` of the file's run.
    expect(sent.filter((entry) => entry.text === "SELECT set_config('lock_timeout', $1, false)")).toHaveLength(2);
  });
});
