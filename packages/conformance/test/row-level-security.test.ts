/**
 * `checkRowLevelSecurity` over the library's own files, which declare no
 * visibility, then an app that activated it, one planted violation at a time
 * (`DATA-21a`).
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderFilesMigration } from "../../runtime-pg/src/files.js";
import { filesTableGrants } from "../../runtime-pg/src/grants.js";
import { renderOwnerPolicy } from "../../runtime-pg/src/visibility-session.js";
import type { MigrationSource } from "../src/migrations.js";
import { checkRowLevelSecurity, visibilityResources } from "../src/row-level-security.js";
import type { RowLevelSecurityInput } from "../src/row-level-security.js";
import { checkRowLevelSecurityReach } from "../src/row-level-security-reach.js";
import { expectCites } from "./corpus.js";

const root = new URL("../../../", import.meta.url);
const example = new URL("packages/capability/src/examples/postgresql-app/", root);
const MIGRATIONS: MigrationSource[] = readdirSync(new URL("migrations/", example))
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => ({ file, sql: readFileSync(new URL(`migrations/${file}`, example), "utf8") }));
const ROLE_SPLIT = readFileSync(new URL("role-split.sql", example), "utf8");

const row = (resource: string | null) => ({
  name: "get_thing",
  resource_type: resource ?? "billing.invoice",
  visibility: resource === null ? null : { resource, relation: ["owner"], id: "id" },
});
const INVOICES = JSON.stringify([row("billing.invoice")]);
const ENABLE = 'ALTER TABLE "billing"."invoices" ENABLE ROW LEVEL SECURITY;';
const POLICY =
  "CREATE POLICY invoices_visible ON billing.invoices USING (current_setting('app.bypass', true) = 'on' OR owner_id = current_setting('app.sub', true)::uuid);";

/** The library's example with a visibility migration and extra role-split statements. */
const check = (migration: string, split = "", more: Partial<RowLevelSecurityInput> = {}) =>
  checkRowLevelSecurity({
    snapshot: INVOICES,
    roleSplit: { file: "role-split.sql", sql: `${ROLE_SPLIT}\n${split}` },
    migrations: [...MIGRATIONS, { file: "0002_visibility.sql", sql: migration }],
    ...more,
  });
const kinds = (verdict: { findings: { kind: string }[] }) => verdict.findings.map((finding) => finding.kind);

describe("checkRowLevelSecurity", () => {
  it("passes the reference registry, whose invoices and their files are under row-level security in its own migrations", () => {
    const snapshot = readFileSync(new URL("packages/conformance/test/capability-snapshot.json", root), "utf8");
    const invoices = new URL("packages/capability/src/examples/invoice-approval/", root);
    const migrations = readdirSync(new URL("migrations/", invoices))
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .map((file) => ({ file, sql: readFileSync(new URL(`migrations/${file}`, invoices), "utf8") }));
    const roleSplit = { file: "role-split.sql", sql: readFileSync(new URL("role-split.sql", invoices), "utf8") };
    const verdict = checkRowLevelSecurity({ snapshot, roleSplit, migrations });
    expect(visibilityResources(snapshot)).toEqual(["billing.file", "billing.invoice"]);
    expect(verdict.findings).toEqual([]);
  });

  it.each([
    ["an escape string", String.raw`COMMENT ON TABLE billing.invoices IS E'the firm\'s`, "';"],
    ["a nested comment", "/* outer /* inner */", "*/"],
  ])("reads row-level security after %s, and none inside it", (_label, open, close) => {
    const disable = "ALTER TABLE billing.invoices DISABLE ROW LEVEL SECURITY;";
    expect(check(`${open} ${close}\n${ENABLE}\n${POLICY}`).findings).toEqual([]);
    expect(kinds(check(`${open} ${ENABLE}\n${close}`))).not.toEqual([]);
    expect(kinds(check(`${ENABLE}\n${POLICY}\n${open} ${close}\n${disable}`))).not.toEqual([]);
    expect(check(`${ENABLE}\n${POLICY}\n${open} ${disable} ${close}`).findings).toEqual([]);
  });

  it("reports nothing owed where no capability declares visibility", () => {
    const verdict = checkRowLevelSecurity({ snapshot: JSON.stringify([row(null)]), roleSplit: { file: "role-split.sql", sql: ROLE_SPLIT }, migrations: MIGRATIONS });
    expect(verdict.findings).toEqual([]);
    expect(verdict.report).toContain("no capability declares visibility");
  });

  it("owes nothing, not even the file, where no row declares a form: an opt-out names no resource", () => {
    const snapshot = [row(null), { name: "list_all", visibility: { none: true, reason: "public catalogue", reattest_by: "2027-01-01" } }];
    expect(checkRowLevelSecurity({ snapshot, migrations: [] }).findings).toEqual([]);
  });

  it("passes a declared table with row-level security enabled and a policy", () => {
    const verdict = check(`${ENABLE}\n${POLICY}`);
    expect(verdict.findings).toEqual([]);
    expect(verdict.resources).toEqual(["billing.invoice"]);
  });

  it("passes DATA-21's stock owner policy on the owner form's resource type", () => {
    const owned = JSON.stringify([{ name: "get_invoice", resource_type: "billing.invoice", visibility: { owner: "owner_sub" } }]);
    const verdict = check(renderOwnerPolicy({ table: "billing.invoices", column: "owner_sub" }), "", { snapshot: owned });
    expect(verdict.resources).toEqual(["billing.invoice"]);
    expect(verdict.findings).toEqual([]);
    // Without it, the owner form's table is owed the same as the relation form's.
    expect(kinds(check("", "", { snapshot: owned }))).toEqual(["not_enabled", "no_policy"]);
  });

  it("fails a visibility-declared table with no policy and no row-level security", () => {
    const verdict = check("");
    expect(kinds(verdict)).toEqual(["not_enabled", "no_policy"]);
    for (const finding of verdict.findings) {
      expect(finding.resource).toBe("billing.invoice");
      expect(finding.message).toContain("billing.invoices");
      expect(finding.message).toContain("DATA-21a");
      expectCites(finding.message, "DATA-21a finding");
    }
  });

  it("fails row-level security enabled with no policy", () => {
    expect(kinds(check(ENABLE))).toEqual(["no_policy"]);
  });

  it("fails a policy on a table whose row-level security is not enabled", () => {
    const verdict = check(POLICY);
    expect(kinds(verdict)).toEqual(["not_enabled"]);
    expect(verdict.findings[0]?.message).toContain("its policy binds nothing");
  });

  it("fails row-level security a later migration disables, and a policy one drops", () => {
    expect(kinds(check(`${ENABLE}\n${POLICY}\nALTER TABLE billing.invoices DISABLE ROW LEVEL SECURITY;`))).toEqual(["not_enabled"]);
    expect(kinds(check(`${ENABLE}\n${POLICY}\nDROP POLICY IF EXISTS invoices_visible ON billing.invoices;`))).toEqual(["no_policy"]);
  });

  it("fails a policy on another table: purchasing's does not cover billing's", () => {
    const other = "ALTER TABLE purchasing.purchase_orders ENABLE ROW LEVEL SECURITY;\nCREATE POLICY p ON purchasing.purchase_orders USING (id = current_setting('app.sub')::uuid);";
    expect(kinds(check(other))).toEqual(["not_enabled", "no_policy"]);
  });

  it.each([
    ["USING (true)", "CREATE POLICY open ON billing.invoices USING (true);"],
    ["USING ((TRUE)) for a role", "CREATE POLICY open ON billing.invoices FOR SELECT TO example_billing_runtime USING ((TRUE));"],
    ["WITH CHECK (true)", "CREATE POLICY open ON billing.invoices FOR INSERT WITH CHECK (true);"],
    ["USING (1 = 1)", "CREATE POLICY open ON billing.invoices USING (1 = 1);"],
    ["no USING at all", "CREATE POLICY p ON billing.invoices TO example_billing_runtime;"],
    ["no USING, FOR SELECT", "CREATE POLICY p ON billing.invoices FOR SELECT TO example_billing_runtime;"],
    ["only WITH CHECK, FOR ALL", "CREATE POLICY p ON billing.invoices FOR ALL TO example_billing_runtime WITH CHECK (owner_id = current_setting('app.sub')::uuid);"],
  ])("fails a policy that permits every row: %s", (_label, policy) => {
    const verdict = check(`${ENABLE}\n${policy}`);
    expect(kinds(verdict)).toEqual(["constant_policy"]);
    expect(verdict.findings[0]?.file).toBe("0002_visibility.sql");
  });

  it.each([
    ["holds BYPASSRLS", "ALTER ROLE example_billing_runtime BYPASSRLS;", "holds BYPASSRLS"],
    ["is created with BYPASSRLS", "CREATE ROLE reporter BYPASSRLS;\nGRANT SELECT ON billing.invoices TO reporter;", "holds BYPASSRLS"],
    ["owns the table", "ALTER TABLE billing.invoices OWNER TO example_billing_runtime;", "owns it"],
    ["inherits the owner", "GRANT example_migration_owner TO example_billing_reader;", "inherits its owner"],
  ])("fails a granted role that %s", (_label, split, text) => {
    const verdict = check(`${ENABLE}\n${POLICY}`, split);
    expect(kinds(verdict)).toEqual(["role_unbound"]);
    expect(verdict.findings[0]?.message).toContain(text);
    expect(verdict.findings[0]?.message).toMatch(/^role-split\.sql: .*DATA-21a/);
  });

  it("passes an owner that is granted on a table whose row-level security is forced", () => {
    const forced = `${ENABLE}\nALTER TABLE billing.invoices FORCE ROW LEVEL SECURITY;\n${POLICY}`;
    expect(check(forced, "ALTER TABLE billing.invoices OWNER TO example_billing_runtime;").findings).toEqual([]);
  });

  it("passes a role that drops BYPASSRLS again", () => {
    const verdict = check(`${ENABLE}\n${POLICY}`, "ALTER ROLE example_billing_runtime BYPASSRLS;\nALTER ROLE example_billing_runtime NOBYPASSRLS;");
    expect(verdict.findings).toEqual([]);
  });

  it.each([
    ["true OR a predicate", "USING (true OR owner_id = current_setting('app.sub')::uuid)"],
    ["a predicate OR true", "USING (owner_id = current_setting('app.sub')::uuid OR (TRUE))"],
    ["NOT false", "USING (NOT false)"],
    ["a cast", "USING (true::boolean)"],
    ["a number compared with itself", "USING (2 = 2)"],
    ["a column compared with itself", "USING (id = id)"],
    ["constants ANDed", "USING (true AND 1 = 1)"],
  ])("fails a policy that is the constant true: %s", (_label, expression) => {
    expect(kinds(check(`${ENABLE}\nCREATE POLICY open ON billing.invoices ${expression};`))).toEqual(["constant_policy"]);
  });

  it.each([
    ["one column against another", "USING (owner_id = id)"],
    ["a predicate ANDed with true", "USING (true AND owner_id = current_setting('app.sub')::uuid)"],
    ["a setting against a literal", "USING (current_setting('app.bypass', true) = 'on')"],
  ])("passes a policy that reads the row: %s", (_label, expression) => {
    expect(check(`${ENABLE}\nCREATE POLICY p ON billing.invoices ${expression};`).findings).toEqual([]);
  });

  it("passes a constant permissive policy beside a restrictive one with a predicate, and only then", () => {
    const open = "CREATE POLICY open ON billing.invoices AS PERMISSIVE FOR ALL USING (true);";
    const bound = "CREATE POLICY mine ON billing.invoices AS RESTRICTIVE USING (owner_id = current_setting('app.sub')::uuid);";
    expect(check(`${ENABLE}\n${open}\n${bound}`).findings).toEqual([]);
    const hollow = "CREATE POLICY mine ON billing.invoices AS RESTRICTIVE USING (true);";
    expect(kinds(check(`${ENABLE}\n${open}\n${hollow}`))).toEqual(["constant_policy"]);
    const narrower = "CREATE POLICY mine ON billing.invoices AS RESTRICTIVE FOR SELECT TO example_billing_reader USING (owner_id = current_setting('app.sub')::uuid);";
    expect(kinds(check(`${ENABLE}\n${open}\n${narrower}`))).toEqual(["constant_policy"]);
  });

  it("passes an open insert check only where policies with a predicate cover SELECT, UPDATE and DELETE", () => {
    const insert = "CREATE POLICY add ON billing.invoices FOR INSERT WITH CHECK (true);";
    expect(check(`${ENABLE}\n${POLICY}\n${insert}`).findings).toEqual([]);
    const readOnly = "CREATE POLICY see ON billing.invoices FOR SELECT USING (owner_id = current_setting('app.sub')::uuid);";
    expect(kinds(check(`${ENABLE}\n${readOnly}\n${insert}`))).toEqual(["constant_policy"]);
  });

  it("follows a visibility table across a rename, its row-level security and policies with it", () => {
    const away = `${ENABLE}\n${POLICY}\nALTER TABLE billing.invoices RENAME TO invoices_old;\nCREATE TABLE billing.invoices (id uuid PRIMARY KEY);`;
    expect(kinds(check(away))).toEqual(["not_enabled", "no_policy"]);
    const into = `${ENABLE}\n${POLICY}\nALTER TABLE billing.invoices RENAME TO ledgers;`;
    expect(check(into, "", { snapshot: [row("billing.ledger")] }).findings).toEqual([]);
    const bare = "CREATE TABLE billing.bills (id uuid PRIMARY KEY);\nALTER TABLE billing.bills RENAME TO ledgers;";
    expect(kinds(check(`${ENABLE}\n${POLICY}\n${bare}`, "", { snapshot: [row("billing.ledger")] }))).toEqual(["not_enabled", "no_policy"]);
  });

  it("passes the one migration owner granted on the table it owns", () => {
    expect(check(`${ENABLE}\n${POLICY}`, "GRANT ALL ON billing.invoices TO example_migration_owner;").findings).toEqual([]);
  });

  it("finds the table by the resource's name or its plural, and by the tables option", () => {
    const snapshot = [row("billing.invoice"), row("purchasing.purchase_order"), row("billing.category"), row("billing.ledger")];
    const sql = [
      ENABLE,
      POLICY,
      "ALTER TABLE purchasing.purchase_orders ENABLE ROW LEVEL SECURITY;",
      "CREATE POLICY po ON purchasing.purchase_orders USING (id = current_setting('app.sub')::uuid);",
      "CREATE TABLE billing.categories (id uuid PRIMARY KEY);",
      "ALTER TABLE billing.categories ENABLE ROW LEVEL SECURITY;",
      "CREATE POLICY cat ON billing.categories USING (id = current_setting('app.sub')::uuid);",
      "CREATE TABLE billing.general_ledger (id uuid PRIMARY KEY);",
      "ALTER TABLE billing.general_ledger ENABLE ROW LEVEL SECURITY;",
      "CREATE POLICY gl ON billing.general_ledger USING (id = current_setting('app.sub')::uuid);",
    ].join("\n");
    const unknown = check(sql, "", { snapshot });
    expect(kinds(unknown)).toEqual(["table_unknown"]);
    expect(unknown.findings[0]?.message).toContain('"billing.ledger"');
    expect(unknown.findings[0]?.message).toContain("tables option");
    expect(unknown.findings[0]?.message).toContain("DATA-21a");
    expect(check(sql, "", { snapshot, tables: { "billing.ledger": "billing.general_ledger" } }).findings).toEqual([]);
    expect(check(sql, "", { snapshot, tables: { "billing.ledger": "general_ledger" } }).findings).toEqual([]);
  });

  it("refuses a missing role split, naming the rule and the file", () => {
    const verdict = checkRowLevelSecurity({ snapshot: INVOICES, migrations: MIGRATIONS, expected: "apps/desk/src/db/migrations/role-split.sql" });
    expect(kinds(verdict)).toEqual(["unreadable"]);
    expect(verdict.findings[0]?.message).toMatch(/^apps\/desk\/src\/db\/migrations\/role-split\.sql: .*DATA-21a/);
  });

  it("refuses a snapshot that is no registry, a policy made inside a DO block, and an altered policy", () => {
    expect(kinds(checkRowLevelSecurity({ snapshot: "{", migrations: MIGRATIONS }))).toEqual(["unreadable"]);
    const hidden = check(`${ENABLE}\n${POLICY}\nDO $$ BEGIN ALTER TABLE billing.invoices DISABLE ROW LEVEL SECURITY; END $$;`);
    expect(kinds(hidden)).toEqual(["unreadable"]);
    expect(hidden.findings[0]?.message).toMatch(/^0002_visibility\.sql: .*DATA-21a/);
    const altered = check(`${ENABLE}\n${POLICY}\nALTER POLICY invoices_visible ON billing.invoices USING (true);`);
    expect(kinds(altered)).toEqual(["unreadable"]);
  });
});

describe("checkRowLevelSecurity over a materialized view (DATA-21)", () => {
  const view = (sql: string) => ({ file: "0003_summary.sql", sql });
  const OVER_INVOICES = "CREATE MATERIALIZED VIEW billing.overdue_by_region AS SELECT region, count(*) AS overdue FROM billing.invoices WHERE due_on < now() GROUP BY region;";

  it("refuses one whose defining query names a table under row-level security, naming the view, the table and DATA-21", () => {
    const verdict = check(`${ENABLE}\n${POLICY}`, "", { migrations: [...MIGRATIONS, { file: "0002_visibility.sql", sql: `${ENABLE}\n${POLICY}` }, view(OVER_INVOICES)] });
    expect(kinds(verdict)).toEqual(["materialized_copy"]);
    const finding = verdict.findings[0];
    expect(finding?.resource).toBe("billing.overdue_by_region");
    expect(finding?.file).toBe("0003_summary.sql");
    expect(finding?.message).toContain("the materialized view billing.overdue_by_region selects from billing.invoices");
    expect(finding?.message).toContain("regular table under forced row-level security, refreshed by a job");
    expectCites(finding?.message ?? "", "materialized view finding", ["DATA-21"]);
  });

  it("refuses it through a JOIN or a subquery, whichever migration enables row-level security, and where no capability declares visibility", () => {
    const joined = view("CREATE MATERIALIZED VIEW purchasing.spend AS SELECT p.id FROM purchasing.purchase_orders p JOIN (SELECT id FROM billing.invoices) i ON i.id = p.id;");
    const verdict = checkRowLevelSecurity({ snapshot: JSON.stringify([row(null)]), migrations: [...MIGRATIONS, joined, { file: "0004_rls.sql", sql: ENABLE }] });
    expect(kinds(verdict)).toEqual(["materialized_copy"]);
    expect(verdict.findings[0]?.message).toContain("purchasing.spend selects from billing.invoices");
  });

  it("refuses one that copies the table spelled AS TABLE, or reads it with ONLY, naming the table and DATA-21", () => {
    const spellings = [
      view("CREATE MATERIALIZED VIEW billing.overdue_by_region AS TABLE billing.invoices;"),
      view("CREATE MATERIALIZED VIEW billing.overdue_by_region AS TABLE ONLY billing.invoices;"),
      view("CREATE MATERIALIZED VIEW billing.overdue_by_region AS SELECT count(*) FROM ONLY billing.invoices;"),
      view("CREATE MATERIALIZED VIEW billing.overdue_by_region AS SELECT count(*) FROM ONLY (billing.invoices);"),
      view("CREATE MATERIALIZED VIEW billing.overdue_by_region AS TABLE ONLY(billing.invoices);"),
      view("CREATE MATERIALIZED VIEW billing.overdue_by_region AS SELECT count(*) FROM billing.regions r JOIN ONLY billing.invoices i ON i.region = r.name;"),
    ];
    for (const planted of spellings) {
      const verdict = check(`${ENABLE}\n${POLICY}`, "", { migrations: [...MIGRATIONS, { file: "0002_visibility.sql", sql: `${ENABLE}\n${POLICY}` }, planted] });
      expect(kinds(verdict)).toEqual(["materialized_copy"]);
      expect(verdict.findings[0]?.message).toContain("billing.overdue_by_region selects from billing.invoices");
      expectCites(verdict.findings[0]?.message ?? "", "materialized view finding", ["DATA-21"]);
    }
  });

  it("reports one created inside a DO body as undecided rather than passing it unseen", () => {
    const body = view("DO $$ BEGIN CREATE MATERIALIZED VIEW billing.overdue_by_region AS SELECT count(*) FROM billing.invoices; END $$;");
    const verdict = check(`${ENABLE}\n${POLICY}`, "", { migrations: [...MIGRATIONS, { file: "0002_visibility.sql", sql: `${ENABLE}\n${POLICY}` }, body] });
    expect(kinds(verdict)).toEqual(["unreadable"]);
    expect(verdict.findings[0]?.message).toContain("0003_summary.sql: a dollar-quoted body creates a materialized view");
    expect(verdict.ok).toBe(false);
  });

  it("passes one over a table with no row-level security, and a regular view over one with it", () => {
    expect(check(`${ENABLE}\n${POLICY}`, "", { migrations: [...MIGRATIONS, { file: "0002_visibility.sql", sql: `${ENABLE}\n${POLICY}` }, view("CREATE MATERIALIZED VIEW purchasing.order_counts AS SELECT count(*) FROM purchasing.purchase_orders;")] }).findings).toEqual([]);
    expect(check(`${ENABLE}\n${POLICY}`, "", { migrations: [...MIGRATIONS, { file: "0002_visibility.sql", sql: `${ENABLE}\n${POLICY}` }, view(OVER_INVOICES.replace("MATERIALIZED ", ""))] }).findings).toEqual([]);
  });

  it("passes one a later migration drops", () => {
    const dropped = [view(OVER_INVOICES), { file: "0004_drop.sql", sql: "DROP MATERIALIZED VIEW IF EXISTS billing.overdue_by_region;" }];
    expect(check("", "", { migrations: [...MIGRATIONS, { file: "0002_visibility.sql", sql: `${ENABLE}\n${POLICY}` }, ...dropped] }).findings).toEqual([]);
  });
});

describe("checkRowLevelSecurity over a domain's files table (DATA-23)", () => {
  const kind = {
    name: "invoice_scan",
    resource_type: "billing.invoice",
    max_bytes: 1024,
    content_types: ["application/pdf"],
    scan: { none: true, reason: "synthetic" },
    data_class: "confidential",
  };
  const snapshot = JSON.stringify([{ ...row("billing.invoice"), name: "issue_invoice_file_link", file_kind: kind }]);
  const visibility = [
    {
      resource: "billing.invoice",
      relationships: [{ table: "billing.invoice_approvers", resource_column: "invoice_id", subject_column: "user_sub", revoked_column: "revoked_at" }],
    },
  ];
  const split = [
    "ALTER TABLE billing.files OWNER TO example_migration_owner;",
    ...filesTableGrants({ runtime: "example_billing_runtime", read_only: "example_billing_reader" }, "billing.files").map((statement) => `${statement};`),
  ].join("\n");
  const files = (sql: string) =>
    checkRowLevelSecurity({
      snapshot,
      roleSplit: { file: "role-split.sql", sql: `${ROLE_SPLIT}\n${split}` },
      migrations: [...MIGRATIONS, { file: "0002_visibility.sql", sql: `${ENABLE}\n${POLICY}` }, { file: "0003_files.sql", sql }],
    });

  it("owes the files table of a file kind's domain beside its governing record's", () => {
    expect(visibilityResources(snapshot)).toEqual(["billing.file", "billing.invoice"]);
    expect(visibilityResources(INVOICES)).toEqual(["billing.invoice"]);
  });

  it("passes the rendered files table under visibility, granted as filesTableGrants renders", () => {
    const verdict = files(renderFilesMigration({ domain: "billing", visibility }));
    expect(verdict.findings).toEqual([]);
    expect(verdict.resources).toEqual(["billing.file", "billing.invoice"]);
  });

  it("fails the files table rendered with no visibility, where a capability touching the file declares it", () => {
    const verdict = files(renderFilesMigration({ domain: "billing" }));
    expect(kinds(verdict)).toEqual(["not_enabled", "no_policy"]);
    for (const finding of verdict.findings) {
      expect(finding.resource).toBe("billing.file");
      expect(finding.message).toContain("billing.files");
    }
  });
});

describe("checkRowLevelSecurityReach, the ways round a policy checkRowLevelSecurity passes", () => {
  const SECURED = `${ENABLE}\n${POLICY}\n`;
  const VIEW = "CREATE VIEW billing.recent AS SELECT id FROM billing.invoices;";
  const COPY = "CREATE TABLE billing.recent AS SELECT id FROM billing.invoices;";
  const READ = "GRANT SELECT ON billing.recent TO example_billing_reader;";
  const BYPASS = "CREATE ROLE example_job NOLOGIN BYPASSRLS;\nGRANT SELECT ON billing.notes TO example_job;\n";
  const NOTES = "CREATE TABLE billing.notes (id uuid);\nALTER TABLE billing.notes ENABLE ROW LEVEL SECURITY;";
  const reach = (migration: string, split = "") =>
    checkRowLevelSecurityReach({
      roleSplit: { file: "role-split.sql", sql: `${ROLE_SPLIT}\n${split}` },
      migrations: [...MIGRATIONS, { file: "0002_visibility.sql", sql: SECURED + migration }],
    });

  it.each([
    ["a granted view with its owner's rights", VIEW, READ, "owner_view", "DATA-21"],
    ["one granted to PUBLIC", VIEW, "GRANT SELECT ON billing.recent TO PUBLIC;", "owner_view", "DATA-21"],
    ["one that turns security_invoker off", "CREATE VIEW billing.recent WITH (security_invoker = 'false') AS SELECT id FROM billing.invoices;", READ, "owner_view", "DATA-21"],
    ["one over a view no role is granted", `CREATE VIEW billing.inner_view AS SELECT id FROM billing.invoices;\nCREATE VIEW billing.recent AS SELECT id FROM billing.inner_view;`, READ, "owner_view", "DATA-21"],
    ["a granted table filled from one under row-level security", COPY, READ, "table_copy", "DATA-21"],
    ["one filled through a list of columns and a storage option", "CREATE TABLE billing.recent (id) WITH (fillfactor = 70) AS SELECT id FROM billing.invoices;", READ, "table_copy", "DATA-21"],
    ["one filled from a forced table", `ALTER TABLE billing.invoices FORCE ROW LEVEL SECURITY;\n${COPY}`, READ, "table_copy", "DATA-21"],
    ["a materialized view over a view of one", `CREATE VIEW billing.inner_view AS SELECT id FROM billing.invoices;\nCREATE MATERIALIZED VIEW billing.recent AS SELECT id FROM billing.inner_view;`, READ, "materialized_copy", "DATA-21"],
    ["a login that inherits a domain's role and can assume one with BYPASSRLS", NOTES, `${BYPASS}CREATE ROLE example_login LOGIN;\nGRANT example_billing_runtime TO example_login;\nGRANT example_job TO example_login WITH INHERIT FALSE;`, "assumed_bypass", "DATA-21a"],
    ["a role that can assume one with BYPASSRLS", NOTES, `${BYPASS}GRANT example_job TO example_billing_runtime WITH INHERIT FALSE;`, "assumed_bypass", "DATA-21a"],
  ])("fails %s, which checkRowLevelSecurity passes", (_label, migration, split, kind, rule) => {
    expect(check(SECURED + migration, split).findings).toEqual([]);
    const verdict = reach(migration, split);
    expect(kinds(verdict)).toEqual([kind]);
    expectCites(verdict.findings[0]?.message ?? "", rule);
  });

  it("leaves a materialized view straight over such a table to checkRowLevelSecurity", () => {
    const direct = "CREATE MATERIALIZED VIEW billing.recent AS SELECT id FROM billing.invoices;";
    expect(kinds(check(SECURED + direct, READ))).toEqual(["materialized_copy"]);
    expect(reach(direct, READ).findings).toEqual([]);
  });

  it("passes runtime-pg's ranked-read view for the role that reads the whole table beneath, and no other role", () => {
    const tables = "CREATE SCHEMA search;\nCREATE TABLE search.search_entries (id uuid);\nALTER TABLE search.search_entries ENABLE ROW LEVEL SECURITY;\nCREATE VIEW search.search_entries_read AS SELECT * FROM search.search_entries;";
    const granted = "CREATE ROLE example_search_runtime NOLOGIN;\nGRANT SELECT ON search.search_entries, search.search_entries_read TO example_search_runtime;\n";
    expect(reach(tables, granted).findings).toEqual([]);
    const other = reach(tables, `${granted}GRANT SELECT (id) ON search.search_entries TO example_billing_runtime;\nGRANT SELECT ON search.search_entries_read TO example_billing_runtime;`);
    expect(kinds(other)).toEqual(["owner_view"]);
    expect(other.findings[0]?.message).toContain("and example_billing_runtime can select from it");
  });

  it.each([
    ["nothing planted", "", ""],
    ["a view no role is granted", VIEW, ""],
    ["a view that reads as its caller", "CREATE VIEW billing.recent WITH (security_barrier, security_invoker = true) AS SELECT id FROM billing.invoices;", READ],
    ["a view altered to read as its caller", `${VIEW}\nALTER VIEW billing.recent SET (security_invoker = 'on');`, READ],
    ["a view over a table that forces row-level security", `ALTER TABLE billing.invoices FORCE ROW LEVEL SECURITY;\n${VIEW}`, READ],
    ["a view over a table under none", "CREATE VIEW billing.recent AS SELECT id FROM purchasing.purchase_orders;", READ],
    ["a copy no role is granted", COPY, ""],
    ["a view PUBLIC may write to and not read", VIEW, "GRANT INSERT ON billing.recent TO PUBLIC;"],
    ["a table shaped by a query and filled with none of its rows", "CREATE TABLE billing.recent AS SELECT id FROM billing.invoices WITH NO DATA;", READ],
    ["a materialized view over a view of one, granted to no role", `CREATE VIEW billing.inner_view AS SELECT id FROM billing.invoices;\nCREATE MATERIALIZED VIEW billing.recent AS SELECT id FROM billing.inner_view;`, ""],
    ["a login that inherits the bypassing role's grants alone", NOTES, `${BYPASS}CREATE ROLE example_job_login LOGIN;\nGRANT example_job TO example_job_login;`],
    ["a copy under row-level security of its own", `${COPY}\nALTER TABLE billing.recent ENABLE ROW LEVEL SECURITY;`, READ],
    ["a table with a generated column", "CREATE TABLE billing.recent (id uuid, twice int GENERATED ALWAYS AS (1 + 1) STORED);", READ],
    ["a login with no grant of its own that assumes the bypassing role", NOTES, `${BYPASS}CREATE ROLE example_job_login LOGIN;\nGRANT example_job TO example_job_login WITH INHERIT FALSE;`],
    ["a membership no SET ROLE crosses", NOTES, `${BYPASS}GRANT example_job TO example_billing_runtime WITH INHERIT FALSE, SET FALSE;`],
  ])("passes %s", (_label, migration, split) => {
    expect(reach(migration, split).findings).toEqual([]);
  });
});
