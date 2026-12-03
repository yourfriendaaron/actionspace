/**
 * Baseline adoption against a real catalog (`DATA-03`, `DATA-04`): a package
 * takes over a schema an earlier history of migrations built. Fixture
 * migrations, not an app's: the earlier history reaches the baseline's shape
 * by an `ALTER`, as a live schema does, and the schema also holds an object
 * outside the package's set.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { applyMigrations, describeSchemaObjects, MigrationError } from "../../src/index.js";
import type { RuntimePgConnection } from "../../src/index.js";
import type { SchemaObjects } from "../../src/index.js";
import { closeLocalDb, createLocalDb, createPooledDb } from "./support.js";
import type { RawQuery } from "./support.js";

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(() => closeLocalDb());

function migrationsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "actionspace-baseline-"));
  made.push(dir);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

async function freshDb(): Promise<{ raw: RawQuery; client: { query: RawQuery } }> {
  const db = createLocalDb();
  await db.raw("DROP SCHEMA IF EXISTS actionspace_migrations CASCADE");
  await db.raw("DROP SCHEMA IF EXISTS adopted CASCADE");
  return { raw: db.raw, client: { query: db.raw } };
}

const BASELINE_FILE = "0000_baseline.sql";

/** What the package creates, written as one file. */
const BASELINE = `CREATE SCHEMA adopted;
--> statement-breakpoint
CREATE TABLE adopted.account (
  id text PRIMARY KEY,
  email text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  email_key text GENERATED ALWAYS AS (lower(email)) STORED,
  status text DEFAULT 'active' NOT NULL,
  CONSTRAINT ck_account_status CHECK (status IN ('active', 'closed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX account_email ON adopted.account (email);
--> statement-breakpoint
CREATE TABLE adopted.session (
  id text COLLATE "C" PRIMARY KEY,
  account_id text NOT NULL REFERENCES adopted.account (id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX session_account ON adopted.session (account_id);`;

/** The package's next migration, after its baseline. */
const NEXT = { "0001_session_label.sql": "ALTER TABLE adopted.session ADD COLUMN label text;" };

/** The history that built the live schema, under its own ledger key. */
const HISTORY = {
  "0000_account.sql": `CREATE SCHEMA adopted;
--> statement-breakpoint
CREATE TABLE adopted.account (
  id text PRIMARY KEY,
  email text NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  email_key text GENERATED ALWAYS AS (lower(email)) STORED
);
--> statement-breakpoint
CREATE UNIQUE INDEX account_email ON adopted.account (email);`,
  "0001_status_and_session.sql": `ALTER TABLE adopted.account ADD COLUMN status text DEFAULT 'active' NOT NULL;
--> statement-breakpoint
ALTER TABLE adopted.account ADD CONSTRAINT ck_account_status CHECK (status IN ('active', 'closed'));
--> statement-breakpoint
CREATE TABLE adopted.session (
  id text COLLATE "C" PRIMARY KEY,
  account_id text NOT NULL REFERENCES adopted.account (id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX session_account ON adopted.session (account_id);`,
  // Outside the package's set: its own table, its index and a key into an owned table.
  "0002_invite.sql": `CREATE TABLE adopted.invite (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES adopted.account (id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX invite_account ON adopted.invite (account_id);`,
};

const OWNED_TABLES = ["account", "session"];

/** The package's description of its baseline: the baseline run on an empty schema, then read. */
async function describedBaseline(): Promise<SchemaObjects> {
  const { client, raw } = await freshDb();
  const report = await applyMigrations(client, { app: "package", dir: migrationsDir({ [BASELINE_FILE]: BASELINE }), roleSplit: false });
  expect(report.adopted).toBeUndefined();
  const objects = await describeSchemaObjects(client, { schema: "adopted", tables: OWNED_TABLES });
  await raw("DROP SCHEMA adopted CASCADE");
  await raw("DROP SCHEMA actionspace_migrations CASCADE");
  return objects;
}

async function ledger(raw: RawQuery, app: string): Promise<string[]> {
  const rows = await raw("SELECT filename FROM actionspace_migrations.applied WHERE app = $1 ORDER BY filename", [app]);
  return rows.rows.map((row) => String(row["filename"]));
}

/** Every relation and constraint in the schema, so a refusal can be shown to have changed nothing. */
async function catalog(raw: RawQuery): Promise<string[]> {
  const relations = await raw(
    `SELECT c.relname || ':' || c.relkind::text AS item FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'adopted'
     UNION ALL
     SELECT k.conname || ':' || pg_get_constraintdef(k.oid) FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
      WHERE n.nspname = 'adopted'
     UNION ALL
     SELECT c.relname || '.' || a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'adopted' AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY 1`,
  );
  return relations.rows.map((row) => String(row["item"]));
}

describe("adopting a live schema as a package's baseline", () => {
  it("runs the baseline as any file on a schema that holds none of its tables", async () => {
    const { client, raw } = await freshDb();
    const objects = await describedBaseline();
    const report = await applyMigrations(client, {
      app: "package",
      dir: migrationsDir({ [BASELINE_FILE]: BASELINE, ...NEXT }),
      roleSplit: false,
      baseline: { file: BASELINE_FILE, objects },
    });
    expect(report).toMatchObject({ applied: [BASELINE_FILE, "0001_session_label.sql"], alreadyApplied: [] });
    expect(report.adopted).toBeUndefined();
    expect(await ledger(raw, "package")).toEqual([BASELINE_FILE, "0001_session_label.sql"]);
  });

  it("records the baseline under the package's ledger key when every owned table, index and constraint matches, ignoring objects outside its set", async () => {
    const objects = await describedBaseline();
    const { client, raw } = await freshDb();
    await applyMigrations(client, { app: "history", dir: migrationsDir(HISTORY), roleSplit: false });
    await raw("INSERT INTO adopted.account (id, email) VALUES ('a1', 'a@example.test')");

    const report = await applyMigrations(client, {
      app: "package",
      dir: migrationsDir({ [BASELINE_FILE]: BASELINE, ...NEXT }),
      roleSplit: false,
      baseline: { file: BASELINE_FILE, objects },
    });

    // Adopted, not run: the live row survives, and the next file runs on top.
    expect(report).toMatchObject({ adopted: BASELINE_FILE, applied: ["0001_session_label.sql"], alreadyApplied: [] });
    expect(await ledger(raw, "package")).toEqual([BASELINE_FILE, "0001_session_label.sql"]);
    expect(await ledger(raw, "history")).toEqual(Object.keys(HISTORY));
    expect((await raw("SELECT id FROM adopted.account")).rows).toEqual([{ id: "a1" }]);
    expect((await raw("SELECT to_regclass('adopted.invite')::text AS invite")).rows).toEqual([{ invite: "adopted.invite" }]);

    // The next run finds the baseline recorded, checksum and all.
    const again = await applyMigrations(client, {
      app: "package",
      dir: migrationsDir({ [BASELINE_FILE]: BASELINE, ...NEXT }),
      roleSplit: false,
      baseline: { file: BASELINE_FILE, objects },
    });
    expect(again).toMatchObject({ applied: [], alreadyApplied: [BASELINE_FILE, "0001_session_label.sql"] });
    expect(again.adopted).toBeUndefined();
  });

  const drifts: { name: string; sql: string; names: RegExp }[] = [
    {
      name: "a column default",
      sql: "ALTER TABLE adopted.account ALTER COLUMN status SET DEFAULT 'closed'",
      names: /column adopted\.account\.status is text NOT NULL DEFAULT 'closed'::text, expected text NOT NULL DEFAULT 'active'::text/,
    },
    {
      name: "a column's nullability",
      sql: "ALTER TABLE adopted.session ALTER COLUMN account_id DROP NOT NULL",
      names: /column adopted\.session\.account_id is text NULL, expected text NOT NULL/,
    },
    { name: "a missing index", sql: "DROP INDEX adopted.session_account", names: /index session_account on adopted\.session is missing/ },
    {
      name: "an index on an owned table the baseline does not have",
      sql: "CREATE INDEX account_created ON adopted.account (created_at)",
      names: /index account_created on adopted\.account is not in the baseline/,
    },
    {
      name: "a constraint definition",
      sql: "ALTER TABLE adopted.account DROP CONSTRAINT ck_account_status, ADD CONSTRAINT ck_account_status CHECK (status IN ('active', 'closed', 'held'))",
      names: /constraint ck_account_status on adopted\.account is "CHECK \(\(status = ANY \(ARRAY\['active'::text, 'closed'::text, 'held'::text\]\)\)\)"/,
    },
    { name: "a missing owned table", sql: "DROP TABLE adopted.session", names: /table adopted\.session is missing/ },
    {
      name: "an identity column",
      sql: "ALTER TABLE adopted.account ALTER COLUMN seq DROP IDENTITY",
      names: /column adopted\.account\.seq is bigint NOT NULL, expected bigint NOT NULL GENERATED ALWAYS AS IDENTITY/,
    },
    {
      name: "a generated column",
      sql: "ALTER TABLE adopted.account ALTER COLUMN email_key DROP EXPRESSION",
      names: /column adopted\.account\.email_key is text NULL, expected text NULL GENERATED ALWAYS AS \(lower\(email\)\) STORED/,
    },
    {
      name: "a column's collation",
      sql: 'ALTER TABLE adopted.session ALTER COLUMN id TYPE text COLLATE "POSIX"',
      names: /column adopted\.session\.id is text COLLATE POSIX NOT NULL, expected text COLLATE C NOT NULL/,
    },
  ];

  for (const drift of drifts) {
    it(`refuses with no DDL run and names the object when ${drift.name} differs`, async () => {
      const objects = await describedBaseline();
      const { client, raw } = await freshDb();
      await applyMigrations(client, { app: "history", dir: migrationsDir(HISTORY), roleSplit: false });
      await raw(drift.sql);
      const before = await catalog(raw);

      const run = applyMigrations(client, {
        app: "package",
        dir: migrationsDir({ [BASELINE_FILE]: BASELINE, ...NEXT }),
        roleSplit: false,
        baseline: { file: BASELINE_FILE, objects },
      });
      await expect(run).rejects.toThrow(MigrationError);
      await expect(run).rejects.toThrow(drift.names);

      expect(await ledger(raw, "package")).toEqual([]);
      expect(await catalog(raw)).toEqual(before);
    });
  }

  it("reads the same description when a temporary table in the session shadows a catalog name", async () => {
    const objects = await describedBaseline();
    const { client, raw } = await freshDb();
    await applyMigrations(client, { app: "history", dir: migrationsDir(HISTORY), roleSplit: false });
    await raw("CREATE TEMP TABLE pg_class (relname text, oid oid, relnamespace oid, relkind \"char\")");
    await raw("CREATE TEMP TABLE pg_attribute (attname text)");
    try {
      expect(await describeSchemaObjects(client, { schema: "adopted", tables: OWNED_TABLES })).toEqual(objects);
    } finally {
      await raw("DROP TABLE pg_temp.pg_class, pg_temp.pg_attribute");
    }
  });

  it("describes and adopts the same from a session whose TimeZone, DateStyle and IntervalStyle are not the defaults", async () => {
    const baseline = `CREATE SCHEMA adopted;
--> statement-breakpoint
CREATE TABLE adopted.span (
  id text PRIMARY KEY,
  starts_at timestamptz DEFAULT '2026-01-01 00:00:00+00' NOT NULL,
  gap interval DEFAULT '1 day 02:00:00' NOT NULL,
  ratio double precision DEFAULT 0.1 NOT NULL,
  CONSTRAINT ck_span_start CHECK (starts_at >= '2020-01-01 00:00:00+00'::timestamptz)
);`;
    const tables = ["span"];
    // One connection: a session setting holds for every statement below.
    const { client, raw } = await freshDb();
    try {
      // The package describes its baseline from a UTC session.
      await raw("SET TimeZone = 'UTC'");
      await applyMigrations(client, { app: "package", dir: migrationsDir({ [BASELINE_FILE]: baseline }), roleSplit: false });
      const objects = await describeSchemaObjects(client, { schema: "adopted", tables });
      expect(objects.constraints[0]?.definition).toContain("2020-01-01 00:00:00+00");
      await raw("DELETE FROM actionspace_migrations.applied WHERE app = 'package'");

      // The adopter's session prints timestamps, intervals and floats its own way.
      await raw("SET TimeZone = 'Pacific/Auckland'");
      await raw("SET DateStyle = 'SQL, DMY'");
      await raw("SET IntervalStyle = 'iso_8601'");
      await raw("SET extra_float_digits = 0");
      expect(await describeSchemaObjects(client, { schema: "adopted", tables })).toEqual(objects);
      const report = await applyMigrations(client, {
        app: "package",
        dir: migrationsDir({ [BASELINE_FILE]: baseline }),
        roleSplit: false,
        baseline: { file: BASELINE_FILE, objects },
      });
      expect(report.adopted).toBe(BASELINE_FILE);
      // The fixed settings were the read's own: the session keeps its.
      const shown = await raw("SELECT current_setting('TimeZone') AS zone, current_setting('DateStyle') AS style");
      expect(shown.rows).toEqual([{ zone: "Pacific/Auckland", style: "SQL, DMY" }]);
    } finally {
      await raw("RESET ALL");
    }
  });

  it("holds a SHARE ROW EXCLUSIVE lock on the owned tables from before its read, so a non-concurrent CREATE INDEX blocks it", async () => {
    const objects = await describedBaseline();
    const pooled = await createPooledDb(2);
    const connections: RuntimePgConnection[] = [];
    try {
      const runner = await pooled.connect();
      const other = await pooled.connect();
      connections.push(runner, other);
      await applyMigrations(runner, { app: "history", dir: migrationsDir(HISTORY), roleSplit: false });
      const dir = migrationsDir({ [BASELINE_FILE]: BASELINE });
      const adopt = () =>
        applyMigrations(runner, { app: "package", dir, roleSplit: false, lockTimeoutMs: 200, baseline: { file: BASELINE_FILE, objects } });

      // SHARE is the lock a non-concurrent CREATE INDEX takes; it conflicts with SHARE ROW EXCLUSIVE.
      await other.query("BEGIN");
      await other.query("LOCK TABLE adopted.session IN SHARE MODE");
      await expect(adopt()).rejects.toThrow(/lock timeout/);
      await other.query("ROLLBACK");
      expect((await runner.query("SELECT count(*)::int AS n FROM actionspace_migrations.applied WHERE app = 'package'")).rows).toEqual([{ n: 0 }]);

      expect(await adopt()).toMatchObject({ adopted: BASELINE_FILE });
    } finally {
      for (const connection of connections) await connection.release();
      await pooled.close();
    }
  });

  it("refuses a baseline that is not the first file", async () => {
    const objects = await describedBaseline();
    const { client } = await freshDb();
    await expect(
      applyMigrations(client, {
        app: "package",
        dir: migrationsDir({ "0000_early.sql": "SELECT 1", "0001_baseline.sql": BASELINE }),
        roleSplit: false,
        baseline: { file: "0001_baseline.sql", objects },
      }),
    ).rejects.toThrow(/must be the first file.*"0000_early.sql" sorts first/);
  });
});
