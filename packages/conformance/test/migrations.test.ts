import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkMigrations, type MigrationSource } from "../src/migrations.js";
import { expectCites } from "./corpus.js";

const root = new URL("../../../", import.meta.url);

function load(dir: URL): MigrationSource[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => ({ file, sql: readFileSync(new URL(file, dir), "utf8") }));
}

const fixture = (name: string) => load(new URL(`./fixtures/migrations/${name}/`, import.meta.url));
const one = (sql: string) => checkMigrations([{ file: "0000.sql", sql }]);

describe("checkMigrations", () => {
  it.each([
    ["an escape string", String.raw`COMMENT ON TABLE a IS E'the firm\'s`, "';"],
    ["a nested comment", "/* outer /* inner */", "*/"],
  ])("reads the statement after %s, and none inside it", (_label, open, close) => {
    const base = "CREATE TABLE a (id int PRIMARY KEY);";
    const bad = "CREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a (id));";
    expect(one(`${base} ${open} ${close} ${bad}`).findings.map((f) => f.kind)).toContain("on_delete_missing");
    expect(one(`${base} ${open} ${bad} ${close}`).findings).toEqual([]);
  });

  it("fails an FK with no ON DELETE, citing DATA-09", () => {
    const verdict = checkMigrations(fixture("no-on-delete"));
    expect(verdict.ok).toBe(false);
    expect(verdict.findings).toHaveLength(1);
    const [finding] = verdict.findings;
    expect(finding?.kind).toBe("on_delete_missing");
    expect(finding).toMatchObject({ file: "0000_init.sql", table: "lines", columns: ["order_id"] });
    expectCites(finding?.message ?? "", "DATA-09 finding");
    expect(finding?.message).toContain("DATA-09");
  });

  it("fails an unindexed FK, citing DATA-10", () => {
    const verdict = checkMigrations(fixture("unindexed"));
    expect(verdict.findings.map((f) => f.kind)).toEqual(["fk_unindexed"]);
    expectCites(verdict.findings[0]?.message ?? "", "DATA-10 finding");
    expect(verdict.findings[0]?.message).toContain("DATA-10");
    expect(verdict.report).toContain("lines(order_id)");
  });

  it("judges the end state: a later migration repairs both findings", () => {
    const verdict = checkMigrations(fixture("repaired"));
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("the first migration of the repaired set alone fails both rules", () => {
    const verdict = checkMigrations(fixture("repaired").slice(0, 1));
    expect(verdict.findings.map((f) => f.kind).sort()).toEqual(["fk_unindexed", "on_delete_missing"]);
  });

  it("an unnamed FK is dropped by its default name", () => {
    const verdict = checkMigrations(fixture("default-name-repaired"));
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("the first migration of default-name-repaired alone fails DATA-09", () => {
    const verdict = checkMigrations(fixture("default-name-repaired").slice(0, 1));
    expect(verdict.findings).toHaveLength(1);
    const finding = verdict.findings[0];
    expect(finding?.kind).toBe("on_delete_missing");
    expect(finding?.table).toBe("role");
    expect(finding?.columns).toEqual(["app_id"]);
    expectCites(finding?.message ?? "", "DATA-09 finding");
    expect(finding?.message).toContain("DATA-09");
  });

  it("dropping a different name leaves an unnamed FK in place", () => {
    const verdict = one(`
      CREATE TABLE app (id text PRIMARY KEY);
      CREATE TABLE role (id text PRIMARY KEY, app_id text NOT NULL REFERENCES app(id));
      CREATE INDEX role_app_id_idx ON role (app_id);
      ALTER TABLE role DROP CONSTRAINT role_other_fkey;
    `);
    expect(verdict.findings.map((f) => f.kind)).toEqual(["on_delete_missing"]);
  });

  it("dropping a default name removes only one of two unnamed FKs on the same column", () => {
    const verdict = one(`
      CREATE TABLE app (id text PRIMARY KEY);
      CREATE TABLE role (id text PRIMARY KEY, app_id text NOT NULL REFERENCES app(id), FOREIGN KEY (app_id) REFERENCES app(id));
      CREATE INDEX role_app_id_idx ON role (app_id);
      ALTER TABLE role DROP CONSTRAINT role_app_id_fkey;
    `);
    expect(verdict.findings.map((f) => f.kind)).toEqual(["on_delete_missing"]);
  });

  it("reads table-level, ALTER ADD COLUMN and quoted schema-qualified forms", () => {
    const verdict = one(`
      CREATE TABLE "s"."a" (id int PRIMARY KEY);
      CREATE TABLE "s"."b" (id int PRIMARY KEY, a_id int, FOREIGN KEY (a_id) REFERENCES "s"."a"(id) ON DELETE SET NULL);
      CREATE UNIQUE INDEX b_a ON "s"."b" (a_id);
      ALTER TABLE "s"."b" ADD COLUMN c_id int REFERENCES "s"."a"(id) ON DELETE NO ACTION;
      CREATE INDEX b_c ON "s"."b" ("c_id" DESC);
    `);
    expect(verdict.findings).toEqual([]);
  });

  it("a dropped index, column or table removes what it served", () => {
    const base = `CREATE TABLE a (id int PRIMARY KEY);
      CREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a(id) ON DELETE CASCADE);
      CREATE INDEX b_a ON b (a_id);`;
    expect(one(base).ok).toBe(true);
    expect(one(`${base} DROP INDEX IF EXISTS b_a;`).findings.map((f) => f.kind)).toEqual(["fk_unindexed"]);
    expect(one(`${base} ALTER TABLE b DROP COLUMN a_id;`).ok).toBe(true);
    expect(one(`${base} DROP TABLE b;`).ok).toBe(true);
  });

  it("ignores keywords inside comments and string literals", () => {
    const verdict = one(`
      -- REFERENCES nothing
      CREATE TABLE a (id int PRIMARY KEY, note text DEFAULT 'REFERENCES x; UNIQUE'); /* FOREIGN KEY (id) REFERENCES a */
    `);
    expect(verdict.ok).toBe(true);
  });

  it("a composite key must be led by the FK's columns", () => {
    const sql = (index: string) => `CREATE TABLE a (x int, y int, PRIMARY KEY (x, y));
      CREATE TABLE b (id int PRIMARY KEY, x int, y int, FOREIGN KEY (x, y) REFERENCES a (x, y) ON DELETE CASCADE);
      ${index}`;
    expect(one(sql("CREATE INDEX i ON b (y, x);")).ok).toBe(true);
    expect(one(sql("CREATE INDEX i ON b (x);")).findings.map((f) => f.kind)).toEqual(["fk_unindexed"]);
    expect(one(sql("CREATE INDEX i ON b (id, x, y);")).findings.map((f) => f.kind)).toEqual(["fk_unindexed"]);
  });

  it("fails a column renamed or retyped in place, citing DATA-07", () => {
    const base: MigrationSource = { file: "0000_init.sql", sql: "CREATE TABLE firm (id int PRIMARY KEY, title text, size int);" };
    const later = (sql: string) => checkMigrations([base, { file: "0001_change.sql", sql }]);

    const renamed = later("ALTER TABLE firm RENAME COLUMN title TO name;");
    expect(renamed.findings.map((f) => f.kind)).toEqual(["column_renamed"]);
    expect(renamed.findings[0]).toMatchObject({ file: "0001_change.sql", table: "firm", columns: ["title"] });
    expectCites(renamed.findings[0]?.message ?? "", "DATA-07 finding");
    expect(renamed.findings[0]?.message).toContain("DATA-07");
    expect(later('ALTER TABLE "s"."firm" RENAME "title" TO "name";').findings.map((f) => f.kind)).toEqual(["column_renamed"]);

    for (const retype of ["ALTER COLUMN size TYPE bigint", "ALTER size SET DATA TYPE bigint USING size::bigint"]) {
      const retyped = later(`ALTER TABLE firm ADD COLUMN note text, ${retype};`);
      expect(retyped.findings.map((f) => f.kind), retype).toEqual(["column_retyped"]);
      expect(retyped.findings[0]?.columns).toEqual(["size"]);
      expectCites(retyped.findings[0]?.message ?? "", "DATA-07 finding");
    }
  });

  it("a rename or retype stays a finding whatever a later migration does", () => {
    const verdict = checkMigrations([
      { file: "0000_init.sql", sql: "CREATE TABLE firm (id int PRIMARY KEY, title text);" },
      { file: "0001_rename.sql", sql: "ALTER TABLE firm RENAME COLUMN title TO name;" },
      { file: "0002_back.sql", sql: "ALTER TABLE firm DROP COLUMN name; DROP TABLE firm; CREATE TABLE firm (id int PRIMARY KEY);" },
    ]);
    expect(verdict.findings.map((f) => [f.kind, f.file])).toEqual([["column_renamed", "0001_rename.sql"]]);
  });

  it("passes the expand and contract steps, and a change to a column its own file created", () => {
    expect(
      checkMigrations([
        { file: "0000_init.sql", sql: "CREATE TABLE firm (id int PRIMARY KEY, title text);" },
        { file: "0001_expand.sql", sql: "ALTER TABLE firm ADD COLUMN name text; ALTER TABLE firm ALTER COLUMN name SET NOT NULL;" },
        { file: "0002_contract.sql", sql: "ALTER TABLE firm DROP COLUMN title;" },
      ]).findings,
    ).toEqual([]);
    expect(one("CREATE TABLE firm (id int PRIMARY KEY, title text); ALTER TABLE firm RENAME COLUMN title TO name, ALTER COLUMN id TYPE bigint;").findings).toEqual([]);
    expect(
      checkMigrations([
        { file: "0000_init.sql", sql: "CREATE TABLE firm (id int PRIMARY KEY);" },
        { file: "0001_add.sql", sql: "ALTER TABLE firm ADD COLUMN size int; ALTER TABLE firm ALTER COLUMN size TYPE bigint;" },
      ]).findings,
    ).toEqual([]);
  });

  it("follows a column rename into its foreign key, and a table rename to the jobs table", () => {
    const init: MigrationSource = { file: "0000_init.sql", sql: "CREATE TABLE a (id int PRIMARY KEY); CREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a ON DELETE CASCADE);" };
    const renamed = checkMigrations([init, { file: "0001_rename.sql", sql: "ALTER TABLE b RENAME COLUMN a_id TO parent_id; CREATE INDEX b_parent ON b (parent_id);" }]);
    expect(renamed.findings.map((f) => f.kind)).toEqual(["column_renamed"]);
    const queue = checkMigrations([init, { file: "0001_queue.sql", sql: "CREATE TABLE queue (id int PRIMARY KEY); CREATE INDEX b_a ON b (a_id); ALTER TABLE queue RENAME TO jobs;" }]);
    expect(queue.findings.map((f) => [f.kind, f.table])).toEqual([["jobs_failure_state_missing", "jobs"]]);
  });

  it("a table or constraint rename is not a column rename", () => {
    const verdict = checkMigrations([
      { file: "0000_init.sql", sql: "CREATE TABLE firm (id int CONSTRAINT firm_key PRIMARY KEY);" },
      { file: "0001_rename.sql", sql: "ALTER TABLE firm RENAME CONSTRAINT firm_key TO firm_pkey; ALTER TABLE firm RENAME TO firms;" },
    ]);
    expect(verdict.findings).toEqual([]);
  });

  it("an action other than a retype on a column named type passes", () => {
    const base: MigrationSource = { file: "0000_init.sql", sql: "CREATE TABLE firm (id int PRIMARY KEY, type text, size int);" };
    const later = (sql: string) => checkMigrations([base, { file: "0001_change.sql", sql }]).findings.map((f) => [f.kind, f.columns]);
    expect(later("ALTER TABLE firm ALTER COLUMN type SET DEFAULT 'x';")).toEqual([]);
    expect(later("ALTER TABLE firm ALTER COLUMN type DROP NOT NULL;")).toEqual([]);
    expect(later("ALTER TABLE firm ALTER type SET NOT NULL, ALTER COLUMN size SET DEFAULT 1;")).toEqual([]);
    expect(later("ALTER TABLE firm ALTER COLUMN type TYPE varchar(20);")).toEqual([["column_retyped", ["type"]]]);
    expect(later("ALTER TABLE firm ALTER type TYPE varchar(20);")).toEqual([["column_retyped", ["type"]]]);
    expect(later("ALTER TABLE firm RENAME COLUMN type TO kind;")).toEqual([["column_renamed", ["type"]]]);
  });

  it("an IF NOT EXISTS that created nothing grants no same-file pass", () => {
    const base: MigrationSource = { file: "0000_init.sql", sql: "CREATE TABLE firm (id int PRIMARY KEY, title text);" };
    const later = (sql: string) => checkMigrations([base, { file: "0001_change.sql", sql }]).findings.map((f) => [f.kind, f.file]);
    const renamed = [["column_renamed", "0001_change.sql"]];
    expect(later("ALTER TABLE firm ADD COLUMN IF NOT EXISTS title text; ALTER TABLE firm RENAME COLUMN title TO name;")).toEqual(renamed);
    expect(later("CREATE TABLE IF NOT EXISTS firm (id int PRIMARY KEY, title text); ALTER TABLE firm RENAME COLUMN title TO name;")).toEqual(renamed);
    // A table no file here creates may hold the column already.
    expect(
      one("ALTER TABLE firm ADD COLUMN IF NOT EXISTS title text; ALTER TABLE firm RENAME COLUMN title TO name; CREATE TABLE a (id int PRIMARY KEY);").findings.map((f) => f.kind),
    ).toEqual(["column_renamed"]);
    expect(
      one("ALTER TABLE firm ADD COLUMN size int; CREATE TABLE IF NOT EXISTS firm (id int PRIMARY KEY, title text); ALTER TABLE firm RENAME title TO name;").findings.map((f) => f.kind),
    ).toEqual(["column_renamed"]);
    // One that did create keeps the pass.
    expect(later("ALTER TABLE firm ADD COLUMN IF NOT EXISTS size int; ALTER TABLE firm ALTER COLUMN size TYPE bigint;")).toEqual([]);
    expect(one("CREATE TABLE IF NOT EXISTS firm (id int PRIMARY KEY, title text); ALTER TABLE firm RENAME COLUMN title TO name;").findings).toEqual([]);
  });

  it("an IF NOT EXISTS on a table an earlier file created leaves its foreign keys as they stand", () => {
    const verdict = checkMigrations([
      { file: "0000_init.sql", sql: "CREATE TABLE a (id int PRIMARY KEY); CREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a(id));" },
      { file: "0001_again.sql", sql: "CREATE TABLE IF NOT EXISTS b (id int PRIMARY KEY);" },
    ]);
    expect(verdict.findings.map((f) => f.kind).sort()).toEqual(["fk_unindexed", "on_delete_missing"]);
  });

  it("fails a rename or retype inside a dollar-quoted body or an EXECUTE string", () => {
    const base: MigrationSource = { file: "0000_init.sql", sql: "CREATE TABLE firm (id int PRIMARY KEY, title text, size int);" };
    const later = (sql: string) => checkMigrations([base, { file: "0001_change.sql", sql }]).findings;
    const cases: [string, string, string, string][] = [
      ["DO $$ BEGIN ALTER TABLE firm RENAME COLUMN title TO name; END $$;", "column_renamed", "firm", "title"],
      ["DO $do$ BEGIN EXECUTE 'ALTER TABLE firm ALTER COLUMN size TYPE bigint'; END $do$ LANGUAGE plpgsql;", "column_retyped", "firm", "size"],
      ["DO $$ BEGIN EXECUTE format('ALTER TABLE %I RENAME %I TO %I', t, a, b); END $$;", "column_renamed", "%I", "%i"],
      ["CREATE FUNCTION fix() RETURNS void AS $$ ALTER TABLE \"s\".\"firm\" ALTER size SET DATA TYPE bigint $$ LANGUAGE sql;", "column_retyped", "firm", "size"],
    ];
    for (const [sql, kind, table, column] of cases) {
      const findings = later(sql);
      expect(findings.map((f) => [f.kind, f.file, f.table, f.columns]), sql).toEqual([[kind, "0001_change.sql", table, [column]]]);
      expectCites(findings[0]?.message ?? "", "DATA-07 finding");
      expect(findings[0]?.message).toContain("dollar-quoted body");
    }
  });

  it("passes a body that renames nothing, and one that changes a column its own file created", () => {
    const base: MigrationSource = { file: "0000_init.sql", sql: "CREATE TABLE firm (id int PRIMARY KEY, type text);" };
    const later = (sql: string) => checkMigrations([base, { file: "0001_change.sql", sql }]).findings;
    expect(later("DO $$ BEGIN -- ALTER TABLE firm RENAME COLUMN type TO kind;\n ALTER TABLE firm ALTER COLUMN type SET DEFAULT 'x'; ALTER TABLE firm RENAME TO firms; END $$;")).toEqual([]);
    expect(later("ALTER TABLE firm ADD COLUMN size int; DO $$ BEGIN ALTER TABLE firm ALTER COLUMN size TYPE bigint; END $$;")).toEqual([]);
  });

  it("does not judge a temporary table or one built with LIKE as the jobs table", () => {
    expect(one("CREATE TEMP TABLE job (id int PRIMARY KEY);").findings).toEqual([]);
    expect(one("CREATE TEMPORARY TABLE IF NOT EXISTS jobs (id int PRIMARY KEY);").findings).toEqual([]);
    expect(one("CREATE TABLE tpl (id int PRIMARY KEY); CREATE TABLE jobs (LIKE tpl INCLUDING ALL);").findings).toEqual([]);
    expect(one("CREATE UNLOGGED TABLE jobs (id int PRIMARY KEY);").findings.map((f) => f.kind)).toEqual(["jobs_failure_state_missing"]);
  });

  it("names the columns the jobs table carries in the finding", () => {
    const [finding] = one("CREATE TABLE jobs (id int PRIMARY KEY, tries int, error text, failed timestamptz);").findings;
    expect(finding?.message).toContain("holds no attempt count, last error, failed-at column");
    expect(finding?.message).toContain("the jobs table carries attempts or attempt_count, last_error, failed_at (ARCH-24");
  });

  describe("a departure clears an applied migration's DATA-07 finding", () => {
    const sources: MigrationSource[] = [
      { file: "0000_init.sql", sql: "CREATE TABLE firm (id int PRIMARY KEY, title text, size int); CREATE TABLE jobs (id int PRIMARY KEY);" },
      { file: "0003_rename.sql", sql: "ALTER TABLE firm RENAME COLUMN title TO name;" },
      { file: "0004_retype.sql", sql: "ALTER TABLE firm ALTER COLUMN size TYPE bigint; DO $$ BEGIN ALTER TABLE firm RENAME COLUMN name TO label; END $$;" },
    ];
    const found = (departures?: string, directory?: string) =>
      checkMigrations(sources, { ...(departures === undefined ? {} : { departures }), ...(directory === undefined ? {} : { directory }) }).findings.map(
        (f) => [f.kind, f.file],
      );
    const jobs = ["jobs_failure_state_missing", "0000_init.sql"];
    const in3 = ["column_renamed", "0003_rename.sql"];
    const in4 = [["column_retyped", "0004_retype.sql"], ["column_renamed", "0004_retype.sql"]];

    it("fails the rename in 0003 with none, and says how to record one", () => {
      expect(found()).toEqual([in3, ...in4, jobs]);
      const message = checkMigrations(sources, { directory: "apps/desk/migrations" }).findings[0]?.message ?? "";
      expect(message).toContain("doctrine-local/departures.md citing that rule id and naming apps/desk/migrations/0003_rename.sql");
      expectCites(message, "DATA-07 finding");
    });

    it("passes 0003 with an entry citing DATA-07 and naming it, and clears no other file and no other rule", () => {
      const departures = "# Departures\n\nDATA-07: 0003_rename.sql renamed firm.title in place before the rule was adopted.\n";
      expect(found(departures)).toEqual([...in4, jobs]);
      expect(found(`${departures}\n\`DATA-07\`, \`0004_retype.sql\`: applied.\n`)).toEqual([jobs]);
    });

    it("is not cleared by an entry citing another rule, naming another file, or split from its file by a blank line", () => {
      expect(found("ARCH-24: 0003_rename.sql and 0000_init.sql stand as applied.\n")).toEqual([in3, ...in4, jobs]);
      expect(found("DATA-070: 0003_rename.sql.\n\nDATA-07: 10003_rename.sql, 0003_rename.sql.bak and 0003.\n")).toEqual([in3, ...in4, jobs]);
      expect(found("DATA-07: applied.\n\n0003_rename.sql\n")).toEqual([in3, ...in4, jobs]);
    });

    it("names the file by its path where the directory is given", () => {
      const desk = "DATA-07: apps/desk/migrations/0003_rename.sql is applied.\n";
      expect(found(desk, "apps/desk/migrations")).toEqual([...in4, jobs]);
      expect(found(desk, "apps/ledger/migrations")).toEqual([in3, ...in4, jobs]);
      expect(found("DATA-07: 0003_rename.sql is applied.\n", "apps/desk/migrations")).toEqual([in3, ...in4, jobs]);
    });
  });

  it("fails a jobs table without its failure state, citing ARCH-24", () => {
    const verdict = one("CREATE TABLE jobs (id int PRIMARY KEY, capability text NOT NULL, attempts int NOT NULL DEFAULT 0);");
    expect(verdict.findings.map((f) => f.kind)).toEqual(["jobs_failure_state_missing"]);
    expect(verdict.findings[0]).toMatchObject({ file: "0000.sql", table: "jobs", columns: ["last_error", "failed_at"] });
    expectCites(verdict.findings[0]?.message ?? "", "ARCH-24 finding");
    expect(verdict.findings[0]?.message).toContain("ARCH-24");
    expect(one('CREATE TABLE "queue"."job" (id int PRIMARY KEY);').findings[0]?.columns).toEqual(["attempts", "last_error", "failed_at"]);
  });

  it("passes a jobs table that carries all three, a later migration that adds them, and a table that is not the jobs table", () => {
    const state = "last_error text, failed_at timestamptz";
    expect(one(`CREATE TABLE jobs (id int PRIMARY KEY, attempts int NOT NULL DEFAULT 0, ${state});`).findings).toEqual([]);
    expect(one(`CREATE TABLE job (id int PRIMARY KEY, attempt_count int NOT NULL DEFAULT 0, ${state});`).findings).toEqual([]);
    expect(
      checkMigrations([
        { file: "0000_init.sql", sql: "CREATE TABLE jobs (id int PRIMARY KEY);" },
        { file: "0001_state.sql", sql: "ALTER TABLE jobs ADD COLUMN attempts int NOT NULL DEFAULT 0, ADD COLUMN last_error text, ADD failed_at timestamptz;" },
      ]).findings,
    ).toEqual([]);
    expect(one("CREATE TABLE print_jobs (id int PRIMARY KEY);").findings).toEqual([]);
    expect(one(`CREATE TABLE jobs (id int PRIMARY KEY, attempts int, ${state}); ALTER TABLE jobs DROP COLUMN failed_at;`).findings.map((f) => f.kind)).toEqual([
      "jobs_failure_state_missing",
    ]);
  });

  describe("judges two schemas' tables of one name apart, each name resolved as PostgreSQL resolves it", () => {
    const state = "attempts int, last_error text, failed_at timestamptz";

    it("fails the jobs table of one schema that lacks its failure state, though another schema's carries it", () => {
      const found = one(`CREATE TABLE billing.jobs (id int PRIMARY KEY); CREATE TABLE crm.jobs (id int PRIMARY KEY, ${state});`).findings;
      expect(found.map((f) => [f.kind, f.table, f.columns])).toEqual([["jobs_failure_state_missing", "jobs", ["attempts", "last_error", "failed_at"]]]);
      expect(found[0]?.message).toContain("billing.jobs holds no");
    });

    it("fails a foreign key that only another schema's table of that name indexes", () => {
      const sql = `CREATE TABLE crm.firm (id int PRIMARY KEY);
        CREATE TABLE crm.note (id int PRIMARY KEY, firm_id int REFERENCES crm.firm ON DELETE CASCADE);
        CREATE TABLE billing.note (id int PRIMARY KEY, firm_id int);
        CREATE INDEX note_firm ON billing.note (firm_id);`;
      const found = one(sql).findings;
      expect(found.map((f) => [f.kind, f.table, f.columns])).toEqual([["fk_unindexed", "note", ["firm_id"]]]);
      expect(found[0]?.message).toContain("crm.note(firm_id)");
      expect(one(`${sql} CREATE INDEX note_firm ON crm.note (firm_id);`).findings).toEqual([]);
    });

    it("follows the file's search path to the schema whose table an unqualified name means", () => {
      const init: MigrationSource = { file: "0000.sql", sql: "CREATE TABLE crm.firm (id int PRIMARY KEY, title text); CREATE TABLE billing.firm (id int PRIMARY KEY, title text);" };
      const later = (sql: string) => checkMigrations([init, { file: "0001.sql", sql }]).findings.map((f) => [f.kind, f.message.slice(0, f.message.indexOf(")") + 1)]);
      expect(later("SET search_path TO billing, crm; ALTER TABLE firm RENAME COLUMN title TO name;")).toEqual([["column_renamed", "0001.sql: billing.firm(title)"]]);
      expect(later("SET search_path TO billing; ALTER TABLE firm ADD COLUMN rate real; RESET search_path; CREATE TABLE crm.rates (rate float8);")).toEqual([
        ["column_float_or_money", "0001.sql: billing.firm(rate)"],
        ["column_float_or_money", "0001.sql: crm.rates(rate)"],
      ]);
      // A name no schema of the path holds is in the first; a new file starts at public.
      expect(later("SET search_path TO sales, billing; CREATE TABLE firm (id int PRIMARY KEY, size real);")).toEqual([["column_float_or_money", "0001.sql: sales.firm(size)"]]);
      expect(
        checkMigrations([init, { file: "0001.sql", sql: "SET search_path TO billing;" }, { file: "0002.sql", sql: "ALTER TABLE firm RENAME COLUMN title TO name;" }]).findings.map((f) => f.message.slice(0, 22)),
      ).toEqual(["0002.sql: firm(title) "]);
    });
  });

  it("a parse that finds no CREATE TABLE is a finding, not a pass", () => {
    expect(one("SELECT 1;").ok).toBe(false);
    expect(one("").ok).toBe(false);
    expect(checkMigrations([]).ok).toBe(false);
  });

  describe("no column is floating point or money (DATA-12a)", () => {
    const kinds = (sql: string) => one(sql).findings.filter((f) => f.kind === "column_float_or_money");

    it("fails a float column under every spelling, and a money column", () => {
      for (const type of ["real", "REAL", "float4", "float8", "float", "float(24)", "FLOAT (53)", "double precision", "DOUBLE  PRECISION", '"float8"', "pg_catalog.float8", "real[]", "double precision ARRAY", "money"]) {
        const found = kinds(`CREATE TABLE billing.lines (id text PRIMARY KEY, amount ${type} NOT NULL DEFAULT 0);`);
        expect(found.map((f) => [f.table, f.columns]), type).toEqual([["lines", ["amount"]]]);
        expectCites(found[0]?.message ?? "", type, ["DATA-12a"]);
      }
    });

    it("fails one an ALTER adds or retypes to, and one behind a domain or composite type a file builds", () => {
      expect(kinds("CREATE TABLE t (id text PRIMARY KEY); ALTER TABLE t ADD COLUMN rate real;")).toHaveLength(1);
      expect(kinds("CREATE TABLE t (id text PRIMARY KEY, rate numeric); ALTER TABLE t ALTER COLUMN rate TYPE double precision USING rate::float8;")).toHaveLength(1);
      expect(kinds("CREATE DOMAIN ratio AS double precision CHECK (VALUE >= 0); CREATE TABLE t (id text PRIMARY KEY, share ratio);")).toHaveLength(1);
      expect(kinds("CREATE TYPE price AS (amount money, currency text); CREATE TABLE t (id text PRIMARY KEY, cost price);")).toHaveLength(1);
    });

    it("names the file that gave the column its type", () => {
      const verdict = checkMigrations([
        { file: "0000.sql", sql: "CREATE TABLE t (id text PRIMARY KEY, rate numeric(9, 4));" },
        { file: "0001.sql", sql: "ALTER TABLE t ALTER rate SET DATA TYPE real;" },
      ]);
      expect(verdict.findings.filter((f) => f.kind === "column_float_or_money").map((f) => f.file)).toEqual(["0001.sql"]);
    });

    it("judges the end state: a column a later migration drops or makes numeric is no finding", () => {
      expect(kinds("CREATE TABLE t (id text PRIMARY KEY, rate real); ALTER TABLE t DROP COLUMN rate;")).toEqual([]);
      expect(kinds("CREATE TABLE t (id text PRIMARY KEY, rate real); ALTER TABLE t ALTER COLUMN rate TYPE numeric(9,4);")).toEqual([]);
      expect(kinds("CREATE TABLE t (id text PRIMARY KEY, rate real); DROP TABLE t; CREATE TABLE u (id text PRIMARY KEY);")).toEqual([]);
    });

    it("passes integer minor units beside a currency, numeric, and a column merely named for a float", () => {
      expect(kinds('CREATE TABLE t (id text PRIMARY KEY, amount_minor bigint NOT NULL, currency char(3) NOT NULL, share numeric(5, 4), "real" integer, money_note text, floated_at timestamptz);')).toEqual([]);
      // A comment or a default's text is not a type.
      expect(kinds("CREATE TABLE t (id text PRIMARY KEY, kind text DEFAULT 'real' /* double precision */);")).toEqual([]);
    });

    it("does not judge a temporary table", () => {
      expect(kinds("CREATE TABLE t (id text PRIMARY KEY); CREATE TEMP TABLE scratch (rate real);")).toEqual([]);
    });
  });

  describe("a connector token table holds its shape (CONN-03a)", () => {
    const columns = "user_sub text NOT NULL, provider text NOT NULL, access_token bytea NOT NULL, refresh_token bytea, scope text NOT NULL, expires_at timestamptz NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()";
    const whole = `CREATE TABLE calendar.connector_tokens (${columns}, PRIMARY KEY (user_sub, provider));`;
    const shape = (sql: string, options = {}) =>
      checkMigrations([{ file: "0000.sql", sql }], options).findings.filter((f) => f.kind === "token_table_shape");

    it("passes a table in its domain's schema with the seven columns", () => {
      expect(shape(whole)).toEqual([]);
      expect(shape(`CREATE SCHEMA "calendar"; CREATE TABLE "calendar"."tokens" (${columns});`)).toEqual([]);
    });

    it("fails a token table missing its columns, naming each", () => {
      const found = shape("CREATE TABLE calendar.connector_tokens (user_sub text, provider text, access_token bytea, refresh_token bytea);");
      expect(found.map((f) => f.columns)).toEqual([["scope", "expires_at", "updated_at"]]);
      expectCites(found[0]?.message ?? "", "CONN-03a finding", ["CONN-03a"]);
      // One marker column is enough to be read as a token table.
      expect(shape("CREATE TABLE calendar.grants (refresh_token bytea);")[0]?.columns).toEqual(["user_sub", "provider", "access_token", "scope", "expires_at", "updated_at"]);
    });

    it("fails one a later migration strips of a column, and passes one a later migration completes", () => {
      expect(shape(`${whole} ALTER TABLE calendar.connector_tokens DROP COLUMN expires_at;`).map((f) => f.columns)).toEqual([["expires_at"]]);
      expect(shape(`${whole} ALTER TABLE calendar.connector_tokens RENAME COLUMN scope TO scopes;`).map((f) => f.columns)).toEqual([["scope"]]);
      expect(shape(`CREATE TABLE calendar.t (${columns.replace(", scope text NOT NULL", "")}); ALTER TABLE calendar.t ADD COLUMN scope text NOT NULL;`)).toEqual([]);
    });

    it("fails a token table in public, written there or unqualified on the default search path, and passes one moved into a schema", () => {
      expect(shape(`CREATE TABLE connector_tokens (${columns});`)[0]?.message).toContain("created in public");
      expect(shape(`CREATE TABLE public.connector_tokens (${columns});`)[0]?.message).toContain("created in public");
      expect(shape(`CREATE TABLE connector_tokens (${columns}); ALTER TABLE connector_tokens SET SCHEMA calendar;`)).toEqual([]);
    });

    it("fails a token table that holds an id_token", () => {
      const found = shape(`CREATE TABLE calendar.t (${columns}, id_token text);`);
      expect(found.map((f) => f.columns)).toEqual([["id_token"]]);
    });

    it("reads the tables the option names and no other", () => {
      const vault = "CREATE TABLE calendar.vault (user_sub text, provider text, secret bytea);";
      expect(shape(vault)).toEqual([]);
      expect(shape(vault, { tokenTables: ["vault"] }).map((f) => f.columns)).toEqual([["access_token", "refresh_token", "scope", "expires_at", "updated_at"]]);
      expect(shape("CREATE TABLE sessions (access_token text);", { tokenTables: { none: true, reason: "sessions holds this app's own tokens" } })).toEqual([]);
      // By its schema too, where two domains each keep one.
      const two = "CREATE TABLE calendar.vault (secret bytea); CREATE TABLE mail.vault (secret bytea);";
      expect(shape(two, { tokenTables: ["vault"] })).toHaveLength(2);
      expect(shape(two, { tokenTables: ["mail.vault"] }).map((f) => f.message)).toEqual([expect.stringContaining("mail.vault")]);
    });

    it("fails an option that switches the clause off with no reason", () => {
      const sessions = "CREATE TABLE sessions (access_token text);";
      for (const tokenTables of [[], { none: true, reason: "" }, { none: true, reason: "  " }] as const) {
        const found = shape(sessions, { tokenTables });
        expect(found, JSON.stringify(tokenTables)).toHaveLength(1);
        expect(found[0]?.message).toContain("names no table and gives no reason");
      }
    });

    it("reads the schema a search_path in the same file names, and no further", () => {
      expect(shape(`SET search_path TO calendar; CREATE TABLE connector_tokens (${columns});`)).toEqual([]);
      expect(shape(`SET LOCAL search_path = "calendar", public; CREATE TABLE connector_tokens (${columns});`)).toEqual([]);
      expect(shape(`SET search_path TO public; CREATE TABLE connector_tokens (${columns});`)[0]?.message).toContain("created in public");
      const later = checkMigrations([
        { file: "0000.sql", sql: "SET search_path TO calendar; CREATE TABLE events (id text PRIMARY KEY);" },
        { file: "0001.sql", sql: `CREATE TABLE connector_tokens (${columns});` },
      ]).findings.filter((f) => f.kind === "token_table_shape");
      expect(later[0]?.message).toContain("created in public");
      expect(later[0]?.message).toContain("set search_path in the file");
    });

    it("fails a named table no migration creates", () => {
      const found = shape("CREATE TABLE calendar.events (id text PRIMARY KEY);", { tokenTables: ["connector_tokens"] });
      expect(found).toHaveLength(1);
      expect(found[0]?.message).toContain("no migration creates it");
    });
  });

  describe("the user table's key is one column nothing generates (IDN-08a)", () => {
    const key = (sql: string, options = {}) =>
      checkMigrations([{ file: "0000.sql", sql }], options).findings.filter((f) => f.kind === "user_key_not_subject");

    it("passes a user table keyed by one text column with no default", () => {
      expect(key('CREATE TABLE crm."user" (sub text PRIMARY KEY NOT NULL, email text, created_at timestamptz DEFAULT now());')).toEqual([]);
      expect(key("CREATE TABLE crm.users (sub text NOT NULL, CONSTRAINT users_pk PRIMARY KEY (sub));")).toEqual([]);
      expect(key("CREATE TABLE crm.users (sub text NOT NULL); ALTER TABLE crm.users ADD PRIMARY KEY (sub);")).toEqual([]);
    });

    it("fails a key with a default, under every form a generator takes", () => {
      for (const column of [
        "id uuid PRIMARY KEY DEFAULT gen_random_uuid()",
        "id uuid DEFAULT gen_random_uuid() PRIMARY KEY",
        "id text PRIMARY KEY DEFAULT ('usr_' || nextval('user_seq'))",
        "id serial PRIMARY KEY",
        "id BIGSERIAL PRIMARY KEY",
        "id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY",
        "id integer PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY",
      ]) {
        const found = key(`CREATE TABLE crm.users (${column}, email text);`);
        expect(found.map((f) => f.columns), column).toEqual([["id"]]);
        expectCites(found[0]?.message ?? "", column, ["IDN-08a"]);
      }
    });

    it("fails a default set apart from the column, and passes one a later migration drops", () => {
      expect(key("CREATE TABLE users (id uuid, PRIMARY KEY (id)); ALTER TABLE users ALTER COLUMN id SET DEFAULT gen_random_uuid();")).toHaveLength(1);
      expect(key("CREATE TABLE users (id uuid); ALTER TABLE users ADD CONSTRAINT users_pkey PRIMARY KEY (id), ALTER id SET DEFAULT gen_random_uuid();")).toHaveLength(1);
      expect(key("CREATE TABLE users (id bigint PRIMARY KEY); ALTER TABLE users ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;")).toHaveLength(1);
      expect(key("CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid()); ALTER TABLE users ALTER COLUMN id DROP DEFAULT;")).toEqual([]);
    });

    it("fails a user table with no primary key or a composite one", () => {
      expect(key("CREATE TABLE users (sub text NOT NULL);")[0]?.message).toContain("has no primary key");
      expect(key("CREATE TABLE users (tenant text, sub text, PRIMARY KEY (tenant, sub));")[0]?.message).toContain("keyed by 2 columns");
      expect(key("CREATE TABLE users (sub text PRIMARY KEY); ALTER TABLE users DROP CONSTRAINT users_pkey;")[0]?.message).toContain("has no primary key");
    });

    it("reads the table the option names, fails one no migration creates, and reads none where the option says so", () => {
      const members = "CREATE TABLE crm.members (id serial PRIMARY KEY);";
      expect(key(members)).toEqual([]);
      expect(key(members, { userTable: "members" })).toHaveLength(1);
      expect(key(members, { userTable: "people" })[0]?.message).toContain("no migration creates it");
      const minted = "CREATE TABLE users (id serial PRIMARY KEY);";
      expect(key(minted, { userTable: { none: true, reason: "this app mints the subject" } })).toEqual([]);
      for (const userTable of [false, "", { none: true, reason: "" }]) {
        const found = key(minted, { userTable: userTable as never });
        expect(found, JSON.stringify(userTable)).toHaveLength(1);
        expect(found[0]?.message).toContain("names no table and gives no reason");
      }
    });

    it("reads a key made from a unique index, and says so where no file creates the index", () => {
      const viaIndex = (index: string, column: string) =>
        `CREATE TABLE crm.users (${column}); ${index} ALTER TABLE crm.users ADD CONSTRAINT users_pkey PRIMARY KEY USING INDEX users_sub_idx;`;
      expect(key(viaIndex("CREATE UNIQUE INDEX users_sub_idx ON crm.users (sub);", "sub text NOT NULL"))).toEqual([]);
      expect(key(viaIndex("CREATE UNIQUE INDEX CONCURRENTLY users_sub_idx ON crm.users USING btree (id);", "id uuid DEFAULT gen_random_uuid()"))).toHaveLength(1);
      const unread = key(viaIndex("", "sub text NOT NULL"));
      expect(unread).toHaveLength(1);
      expect(unread[0]?.message).toContain("takes its primary key from the index users_sub_idx");
      expect(unread[0]?.message).not.toContain("has no primary key");
    });

    it("judges each user table: one per schema, and user beside users", () => {
      const both = key("CREATE TABLE crm.users (id serial PRIMARY KEY); CREATE TABLE billing.users (sub text PRIMARY KEY);");
      expect(both.map((f) => f.message)).toEqual([expect.stringContaining("crm.users")]);
      expect(key("CREATE TABLE crm.users (sub text PRIMARY KEY); CREATE TABLE billing.users (id serial PRIMARY KEY);")).toHaveLength(1);
      expect(key('CREATE TABLE crm."user" (id serial PRIMARY KEY); CREATE TABLE crm.users (id bigserial PRIMARY KEY);')).toHaveLength(2);
      // An ALTER reaches the table of its own schema.
      expect(
        key("CREATE TABLE crm.users (sub text PRIMARY KEY); CREATE TABLE billing.users (sub text PRIMARY KEY); ALTER TABLE billing.users ALTER COLUMN sub SET DEFAULT 'x';").map((f) => f.message),
      ).toEqual([expect.stringContaining("billing.users")]);
      expect(key("CREATE TABLE crm.users (id serial PRIMARY KEY); CREATE TABLE billing.users (id serial PRIMARY KEY);", { userTable: "billing.users" })).toHaveLength(1);
    });

    it("passes another table's generated key", () => {
      expect(key("CREATE TABLE crm.users (sub text PRIMARY KEY); CREATE TABLE crm.notes (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY);")).toEqual([]);
    });
  });

  it("fails a file in the migrations directory that is not SQL, citing DATA-03", () => {
    const sql = [{ file: "0000.sql", sql: "CREATE TABLE crm.firms (id text PRIMARY KEY);" }];
    const found = checkMigrations(sql, { directory: "apps/crm/migrations", others: ["0000.sql", "0001_firms.ts", "run.mjs", "down/0001.js"] }).findings;
    expect(found.map((f) => [f.kind, f.file])).toEqual([
      ["not_sql", "0001_firms.ts"],
      ["not_sql", "run.mjs"],
      ["not_sql", "down/0001.js"],
    ]);
    expect(found[0]?.message).toContain("apps/crm/migrations/0001_firms.ts");
    expectCites(found[0]?.message ?? "", "not SQL", ["DATA-03"]);
    // The SQL, the runner's grants, a generator's records and a note beside them.
    expect(checkMigrations(sql, { others: ["0000.sql", "role-split.sql", "meta/_journal.json", "meta/0000_snapshot.json", "README.md", ".gitkeep"] }).findings).toEqual([]);
  });

  it("passes the core's own migrations", () => {
    for (const dir of [
      "packages/runtime-pg/migrations/",
      "packages/capability/src/examples/postgresql-app/migrations/",
      "packages/capability/src/examples/cross-domain-briefing/migrations/",
    ]) {
      const sources = load(new URL(dir, root));
      expect(sources.length, dir).toBeGreaterThan(0);
      const verdict = checkMigrations(sources);
      expect(verdict.findings, dir).toEqual([]);
    }
  });
});
