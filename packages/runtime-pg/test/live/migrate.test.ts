/**
 * The migration runner against a real PostgreSQL server. Fixture migrations,
 * not an app's: this package must not know an app, and three of the four
 * refusals need a migration edited after it was applied. Each app's live tier
 * applies its real migrations.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  applyMigrations,
  assertTableName,
  MigrationError,
  NO_TRANSACTION_MARKER,
  readMigrations,
  splitOnBreakpoints,
} from "../../src/index.js";
import { closeLocalDb, createLocalDb, createPooledDb } from "./support.js";
import type { RawQuery } from "./support.js";

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The role-split tests' cluster-global role is dropped after the database, when it owns nothing.
afterAll(() => closeLocalDb({ dropRoles: ["fixture_migration_owner"] }));

function migrationsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "actionspace-migrate-"));
  made.push(dir);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

/** The cluster-wide owner role survives this reset; tests that care drop it themselves. */
async function freshDb(): Promise<{ raw: RawQuery; client: { query: RawQuery } }> {
  const db = createLocalDb();
  await db.raw("DROP SCHEMA IF EXISTS actionspace_migrations CASCADE");
  await db.raw("DROP SCHEMA IF EXISTS legacy_migrations CASCADE");
  await db.raw("DROP SCHEMA IF EXISTS fixture CASCADE");
  return { raw: db.raw, client: { query: db.raw } };
}

const FIRST = `CREATE SCHEMA fixture;
--> statement-breakpoint
CREATE TABLE fixture.one (id text PRIMARY KEY);`;

const SECOND = `-- a comment-only chunk, which must not be sent as a statement
CREATE TABLE fixture.two (id text PRIMARY KEY);`;

async function ledger(raw: RawQuery, app = "fixture"): Promise<string[]> {
  const rows = await raw("SELECT filename FROM actionspace_migrations.applied WHERE app = $1 ORDER BY filename", [app]);
  return rows.rows.map((row) => String(row["filename"]));
}

async function ledgerIn(raw: RawQuery, schema: string, app = "fixture"): Promise<string[]> {
  const table = assertTableName(`${schema}.applied`);
  const rows = await raw(
    `SELECT filename FROM ${table} WHERE app = $1 ORDER BY filename`,
    [app],
  );
  return rows.rows.map((row) => String(row["filename"]));
}

describe("the splitters", () => {
  it("drops pure-comment chunks rather than sending an empty command", () => {
    expect(splitOnBreakpoints("-- only prose\n--> statement-breakpoint\nSELECT 1")).toEqual(["SELECT 1"]);
  });
});

describe("readMigrations: filename order is the sequence (DATA-06)", () => {
  it("orders by name and excludes role-split.sql and meta/", () => {
    const dir = migrationsDir({
      "0001_second.sql": SECOND,
      "0000_first.sql": FIRST,
      "role-split.sql": "CREATE ROLE fixture_migration_owner NOLOGIN;",
      "notes.txt": "not sql",
    });
    expect(readMigrations(dir).map((file) => file.name)).toEqual(["0000_first.sql", "0001_second.sql"]);
  });
});

describe("the tracking schema is configuration", () => {
  it("uses a supplied tracking schema, so an app with an existing ledger keeps its own name", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_first.sql": FIRST });

    const first = await applyMigrations(db.client, {
      app: "fixture",
      dir,
      roleSplit: false,
      trackingSchema: "legacy_migrations",
    });
    expect(first.applied).toEqual(["0000_first.sql"]);
    expect(await ledgerIn(db.raw, "legacy_migrations")).toEqual(["0000_first.sql"]);

    const defaultSchema = await db.raw(
      "SELECT schema_name FROM information_schema.schemata WHERE schema_name = 'actionspace_migrations'",
    );
    expect(defaultSchema.rows).toEqual([]);

    const second = await applyMigrations(db.client, {
      app: "fixture",
      dir,
      roleSplit: false,
      trackingSchema: "legacy_migrations",
    });
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(["0000_first.sql"]);
  });

  it("refuses a tracking schema name it would have to interpolate blindly", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_first.sql": FIRST });
    await expect(
      applyMigrations(db.client, {
        app: "fixture",
        dir,
        roleSplit: false,
        trackingSchema: 'x"; DROP SCHEMA fixture; --',
      }),
    ).rejects.toThrow(/is not a tracking schema name this runner will use/);
  });
});

describe("a literal's own text", () => {
  // Catches: a splitter that drops a literal's `--` line, or that ends a literal elsewhere than the server does.
  it.each([
    ["in a transaction", "", "\n--> statement-breakpoint\n"],
    ["outside one", "-- actionspace: no-transaction\n", "\n"],
  ])("reaches the server as written from a file run %s", async (_label, head, separator) => {
    const db = await freshDb();
    const statements = [
      "CREATE SCHEMA fixture;",
      "CREATE TABLE fixture.notes (body text); -- it's a $$ table /* of notes",
      "INSERT INTO fixture.notes VALUES ('it''s one;\n-- two\n\nthree'), (E'it\\'s one;\n-- two\n\nthree'), ($n$it's one;\n-- two\n\nthree$n$);",
      "DO $$ BEGIN\n  -- it's a note\n  INSERT INTO fixture.notes VALUES ('last');\nEND $$ /* one /* two\n-- three; */ */;",
    ];
    const dir = migrationsDir({ "0000_notes.sql": head + statements.join(separator) });
    await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });
    const stored = await db.raw("SELECT body FROM fixture.notes ORDER BY ctid");
    const whole = "it's one;\n-- two\n\nthree";
    expect(stored.rows.map((row) => row["body"])).toEqual([whole, whole, whole, "last"]);
  });
});

describe("applying, and applying again", () => {
  it("applies every file in order, records each, and is a no-op the second time", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_first.sql": FIRST, "0001_second.sql": SECOND });

    const first = await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });
    expect(first.applied).toEqual(["0000_first.sql", "0001_second.sql"]);
    expect(first.alreadyApplied).toEqual([]);
    expect(await ledger(db.raw)).toEqual(["0000_first.sql", "0001_second.sql"]);

    const tables = await db.raw("SELECT tablename FROM pg_tables WHERE schemaname = 'fixture' ORDER BY tablename");
    expect(tables.rows.map((row) => row["tablename"])).toEqual(["one", "two"]);

    const second = await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toEqual(["0000_first.sql", "0001_second.sql"]);
  });

  it("keys the ledger by app, so two apps in one database do not collide", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_first.sql": FIRST });
    await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });

    // Same filename, different app: the app is part of the ledger key.
    const other = migrationsDir({ "0000_first.sql": "CREATE TABLE fixture.three (id text PRIMARY KEY);" });
    const report = await applyMigrations(db.client, { app: "other", dir: other, roleSplit: false });
    expect(report.applied).toEqual(["0000_first.sql"]);
    expect(await ledger(db.raw, "other")).toEqual(["0000_first.sql"]);
  });
});

describe("the four refusals", () => {
  it("refuses an applied migration that has been edited since (DATA-04)", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_first.sql": FIRST, "0001_second.sql": SECOND });
    await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });

    writeFileSync(join(dir, "0000_first.sql"), `${FIRST}\n--> statement-breakpoint\nSELECT 1;`);
    await expect(applyMigrations(db.client, { app: "fixture", dir, roleSplit: false })).rejects.toThrow(
      MigrationError,
    );
    await expect(applyMigrations(db.client, { app: "fixture", dir, roleSplit: false })).rejects.toThrow(
      /has changed since it was applied/,
    );
  });

  it("refuses an applied migration that is no longer in the tree", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_first.sql": FIRST, "0001_second.sql": SECOND });
    await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });

    rmSync(join(dir, "0001_second.sql"));
    await expect(applyMigrations(db.client, { app: "fixture", dir, roleSplit: false })).rejects.toThrow(
      /recorded as applied but is not in the migrations directory/,
    );
  });

  it("refuses a new migration that sorts before an applied one (DATA-06)", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_first.sql": FIRST, "0002_third.sql": SECOND });
    await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });

    // A new file sorting before an applied one would run against a schema it was not written for.
    writeFileSync(join(dir, "0001_squeezed.sql"), "CREATE TABLE fixture.squeezed (id text PRIMARY KEY);");
    await expect(applyMigrations(db.client, { app: "fixture", dir, roleSplit: false })).rejects.toThrow(
      /sorts before "0002_third.sql"/,
    );
  });

  it("rolls a failing migration back whole, and records nothing for it", async () => {
    const db = await freshDb();
    const dir = migrationsDir({
      "0000_first.sql": FIRST,
      // The second statement fails; the first must not survive it.
      "0001_bad.sql": "CREATE TABLE fixture.good (id text PRIMARY KEY);\n--> statement-breakpoint\nCREATE TABLE fixture.good (id text PRIMARY KEY);",
    });

    await expect(applyMigrations(db.client, { app: "fixture", dir, roleSplit: false })).rejects.toThrow(
      /"0001_bad.sql" failed and was rolled back/,
    );
    expect(await ledger(db.raw)).toEqual(["0000_first.sql"]);
    const tables = await db.raw("SELECT tablename FROM pg_tables WHERE schemaname = 'fixture' AND tablename = 'good'");
    expect(tables.rows).toEqual([]);
  });

  it("refuses before applying anything, so a run that will refuse does not half-migrate", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_first.sql": FIRST });
    await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });

    // An edited file also blocks a new, otherwise legal one.
    writeFileSync(join(dir, "0000_first.sql"), `${FIRST}\n--> statement-breakpoint\nSELECT 1;`);
    writeFileSync(join(dir, "0001_new.sql"), SECOND);
    await expect(applyMigrations(db.client, { app: "fixture", dir, roleSplit: false })).rejects.toThrow(MigrationError);
    expect(await ledger(db.raw)).toEqual(["0000_first.sql"]);
    const two = await db.raw("SELECT tablename FROM pg_tables WHERE schemaname = 'fixture' AND tablename = 'two'");
    expect(two.rows).toEqual([]);
  });
});

describe("the role split is ordered around the numbered files, not among them", () => {
  const ROLE_SPLIT = `-- prose with a semicolon; and another;
CREATE ROLE fixture_migration_owner NOLOGIN;
GRANT USAGE, CREATE ON SCHEMA fixture TO fixture_migration_owner;
ALTER TABLE fixture.one OWNER TO fixture_migration_owner;`;

  it("is never tracked, and runs on every run — including the run that applies nothing", async () => {
    const db = await freshDb();
    await db.raw("DROP ROLE IF EXISTS fixture_migration_owner");
    const dir = migrationsDir({ "0000_first.sql": FIRST, "role-split.sql": ROLE_SPLIT });

    const first = await applyMigrations(db.client, { app: "fixture", dir });
    expect(first.roleSplitStatements).toBe(3);
    expect(await ledger(db.raw)).toEqual(["0000_first.sql"]);

    // Re-applied with no migration pending: CREATE ROLE fails and is tolerated;
    // the GRANT and ALTER still run.
    const second = await applyMigrations(db.client, { app: "fixture", dir });
    expect(second.applied).toEqual([]);
    expect(second.roleSplitStatements).toBe(3);

    const owner = await db.raw("SELECT tableowner FROM pg_tables WHERE schemaname = 'fixture' AND tablename = 'one'");
    expect(owner.rows[0]?.["tableowner"]).toBe("fixture_migration_owner");
  });

  it("tolerates only CREATE ROLE: a failing GRANT is an error, never a silent no-op", async () => {
    const db = await freshDb();
    const dir = migrationsDir({
      "0000_first.sql": FIRST,
      "role-split.sql": "GRANT USAGE ON SCHEMA fixture TO role_that_does_not_exist;",
    });
    await expect(applyMigrations(db.client, { app: "fixture", dir })).rejects.toThrow();
  });

  it("assumes the migration owner once the split has created it, and still records the run", async () => {
    const db = await freshDb();
    await db.raw("DROP ROLE IF EXISTS fixture_migration_owner");
    const dir = migrationsDir({ "0000_first.sql": FIRST, "role-split.sql": ROLE_SPLIT });

    const first = await applyMigrations(db.client, { app: "fixture", dir, owner: "fixture_migration_owner" });
    expect(first.ranAs).toBeUndefined();

    // Now the role exists: the new table is the owner's (DATA-05), and the
    // ledger row still lands because RESET ROLE precedes it.
    writeFileSync(join(dir, "0001_owned.sql"), "CREATE TABLE fixture.owned (id text PRIMARY KEY);");
    const second = await applyMigrations(db.client, { app: "fixture", dir, owner: "fixture_migration_owner" });
    expect(second.ranAs).toBe("fixture_migration_owner");
    expect(second.applied).toEqual(["0001_owned.sql"]);
    expect(await ledger(db.raw)).toEqual(["0000_first.sql", "0001_owned.sql"]);

    const owner = await db.raw("SELECT tableowner FROM pg_tables WHERE schemaname = 'fixture' AND tablename = 'owned'");
    expect(owner.rows[0]?.["tableowner"]).toBe("fixture_migration_owner");
  });

  it("refuses a role name it would have to interpolate blindly", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_first.sql": FIRST });
    await expect(
      applyMigrations(db.client, { app: "fixture", dir, owner: 'x"; DROP SCHEMA fixture; --', roleSplit: false }),
    ).rejects.toThrow(/is not a role name this runner will assume/);
  });
});

const PEOPLE = `CREATE SCHEMA fixture;
--> statement-breakpoint
CREATE TABLE fixture.people (id text PRIMARY KEY, email text NOT NULL);`;

async function indexState(raw: RawQuery, name: string): Promise<"absent" | "valid" | "invalid"> {
  const found = await raw(
    `SELECT i.indisvalid AS valid
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = $1 AND c.relnamespace = 'fixture'::regnamespace`,
    [name],
  );
  const row = found.rows[0];
  if (row === undefined) return "absent";
  return row["valid"] === true ? "valid" : "invalid";
}

describe("a file marked as needing no transaction", () => {
  it("is read as no-transaction and split into one command per statement", () => {
    const dir = migrationsDir({
      "0000_first.sql": FIRST,
      "0001_index.sql": `${NO_TRANSACTION_MARKER}\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a ON fixture.one (id);\nCREATE INDEX CONCURRENTLY IF NOT EXISTS b ON fixture.one (id);\n`,
    });
    const [first, second] = readMigrations(dir);
    expect(first?.transaction).toBe(true);
    expect(second?.transaction).toBe(false);
    expect(second?.statements).toHaveLength(2);
  });

  it("builds an index CONCURRENTLY and is recorded in the ledger", async () => {
    const db = await freshDb();
    const dir = migrationsDir({
      "0000_people.sql": PEOPLE,
      "0001_people_email.sql": `${NO_TRANSACTION_MARKER}
-- Built without blocking writes to a populated table.
CREATE INDEX CONCURRENTLY IF NOT EXISTS people_email_idx ON fixture.people (email);
`,
    });

    const report = await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });
    expect(report.applied).toEqual(["0000_people.sql", "0001_people_email.sql"]);
    expect(await ledger(db.raw)).toEqual(["0000_people.sql", "0001_people_email.sql"]);
    expect(await indexState(db.raw, "people_email_idx")).toBe("valid");

    const again = await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });
    expect(again.applied).toEqual([]);
  });

  it("leaves the ledger unchanged when it fails, and a re-run rebuilds the INVALID index and is recorded", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_people.sql": PEOPLE });
    await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });
    await db.raw("INSERT INTO fixture.people (id, email) VALUES ('1', 'a@example.test'), ('2', 'a@example.test')");

    // A unique build over duplicates fails after the index is in the catalogue: it stays INVALID.
    writeFileSync(
      join(dir, "0001_people_email_unique.sql"),
      `${NO_TRANSACTION_MARKER}
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS people_email_key ON fixture.people (email);
`,
    );
    await expect(applyMigrations(db.client, { app: "fixture", dir, roleSplit: false })).rejects.toThrow(
      /"0001_people_email_unique.sql" failed outside a transaction and was not recorded/,
    );
    expect(await ledger(db.raw)).toEqual(["0000_people.sql"]);
    expect(await indexState(db.raw, "people_email_key")).toBe("invalid");

    // With the data fixed, IF NOT EXISTS alone would skip the invalid index; the runner drops it first.
    await db.raw("DELETE FROM fixture.people WHERE id = '2'");
    const retry = await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false });
    expect(retry.applied).toEqual(["0001_people_email_unique.sql"]);
    expect(await ledger(db.raw)).toEqual(["0000_people.sql", "0001_people_email_unique.sql"]);
    expect(await indexState(db.raw, "people_email_key")).toBe("valid");
  });

  it("restores the session's lock timeout after it runs", async () => {
    const db = await freshDb();
    await db.raw("SET lock_timeout = '42s'");
    const dir = migrationsDir({
      "0000_people.sql": PEOPLE,
      "0001_people_email.sql": `${NO_TRANSACTION_MARKER}\nCREATE INDEX CONCURRENTLY IF NOT EXISTS people_email_idx ON fixture.people (email);\n`,
    });
    await applyMigrations(db.client, { app: "fixture", dir, roleSplit: false, lockTimeoutMs: 1_000 });
    const setting = await db.raw("SHOW lock_timeout");
    expect(setting.rows[0]?.["lock_timeout"]).toBe("42s");
    await db.raw("RESET lock_timeout");
  });
});

describe("the lock timeout", () => {
  it("refuses a lock timeout that is not a positive integer of milliseconds", async () => {
    const db = await freshDb();
    const dir = migrationsDir({ "0000_first.sql": FIRST });
    for (const lockTimeoutMs of [0, -1, 1.5, Number.NaN]) {
      await expect(
        applyMigrations(db.client, { app: "fixture", dir, roleSplit: false, lockTimeoutMs }),
      ).rejects.toThrow(/lockTimeoutMs must be a positive integer/);
    }
    // Refused before the ledger is even created.
    const schema = await db.raw(
      "SELECT schema_name FROM information_schema.schemata WHERE schema_name IN ('actionspace_migrations', 'fixture')",
    );
    expect(schema.rows).toEqual([]);
  });

  it.each([
    ["in a transaction", "0001_add_column.sql", "ALTER TABLE fixture.people ADD COLUMN nickname text;"],
    [
      "without a transaction",
      "0001_people_email.sql",
      `${NO_TRANSACTION_MARKER}\nCREATE INDEX CONCURRENTLY IF NOT EXISTS people_email_idx ON fixture.people (email);\n`,
    ],
  ])("fails a migration %s that waits on a held lock, records nothing, and succeeds once the lock is gone", async (_mode, name, sql) => {
    const pooled = await createPooledDb(2);
    const holder = await pooled.connect();
    const runner = await pooled.connect();
    try {
      const dir = migrationsDir({ "0000_people.sql": PEOPLE });
      await applyMigrations(runner, { app: "fixture", dir, roleSplit: false });
      writeFileSync(join(dir, name), sql);

      await holder.query("BEGIN");
      await holder.query("LOCK TABLE fixture.people IN ACCESS EXCLUSIVE MODE");
      // real time: the database's lock timeout is real, and the case bounds the refusal well below a hang.
      const started = Date.now();
      await expect(
        applyMigrations(runner, { app: "fixture", dir, roleSplit: false, lockTimeoutMs: 200 }),
      ).rejects.toThrow(/lock timeout/);
      expect(Date.now() - started).toBeLessThan(5_000);
      await holder.query("ROLLBACK");

      const recorded = await runner.query(
        "SELECT filename FROM actionspace_migrations.applied WHERE app = 'fixture' ORDER BY filename",
      );
      expect(recorded.rows.map((row) => row["filename"])).toEqual(["0000_people.sql"]);

      const retry = await applyMigrations(runner, { app: "fixture", dir, roleSplit: false, lockTimeoutMs: 200 });
      expect(retry.applied).toEqual([name]);
    } finally {
      await holder.release();
      await runner.release();
      await pooled.close();
    }
  });
});
