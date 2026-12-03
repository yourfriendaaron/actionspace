/**
 * The lineage module's pure side (`DATA-25`): the migration template and its
 * policy, the grants as text, what the renderer refuses, and the
 * conformance migration, row-level-security and role-split checks over the
 * rendered SQL on the library's example app (`DATA-05a`, `DATA-21a`).
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lineageReaderGrants, lineageTable, lineageTableGrants, renderLineageMigration, renderOwnerPolicy } from "../src/index.js";
import { checkMigrations } from "../../conformance/src/migrations.js";
import type { MigrationSource } from "../../conformance/src/migrations.js";
import { checkRoleSplit, readSql } from "../../conformance/src/role-split.js";
import { checkRowLevelSecurity } from "../../conformance/src/row-level-security.js";

const DERIVED = [{ resource_type: "billing.learned_note", table: "billing.learned_notes" }];

const root = new URL("../../../", import.meta.url);
const example = new URL("packages/capability/src/examples/postgresql-app/", root);
const MIGRATIONS: MigrationSource[] = readdirSync(new URL("migrations/", example))
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => ({ file, sql: readFileSync(new URL(`migrations/${file}`, example), "utf8") }));
const ROLE_SPLIT = readFileSync(new URL("role-split.sql", example), "utf8");

/** A derived type's own table, under the stock owner policy, then the domain's lineage table. */
const LEARNED: MigrationSource = {
  file: "0002_learned_notes.sql",
  sql: [
    "CREATE TABLE billing.learned_notes (id text PRIMARY KEY, owner_sub text NOT NULL, body text NOT NULL);",
    "--> statement-breakpoint",
    "CREATE INDEX idx_learned_notes_owner_sub ON billing.learned_notes (owner_sub);",
    "--> statement-breakpoint",
    renderOwnerPolicy({ table: "billing.learned_notes", column: "owner_sub" }),
  ].join("\n"),
};
const LINEAGE: MigrationSource = { file: "0003_lineage.sql", sql: renderLineageMigration("billing", { derived: DERIVED }) };
const SPLIT = [
  ROLE_SPLIT,
  "ALTER TABLE billing.learned_notes OWNER TO example_migration_owner;",
  "ALTER TABLE billing.lineage OWNER TO example_migration_owner;",
  "GRANT SELECT, INSERT, DELETE ON TABLE billing.learned_notes TO example_billing_runtime;",
  "GRANT SELECT ON TABLE billing.learned_notes TO example_billing_reader;",
  ...lineageTableGrants({ runtime: "example_billing_runtime", read_only: "example_billing_reader" }, lineageTable("billing")).map((statement) => `${statement};`),
].join("\n");

describe("renderLineageMigration", () => {
  it("renders the domain's one lineage table, keyed on all four columns and indexed by source", () => {
    const sql = LINEAGE.sql;
    expect(sql).toContain("CREATE TABLE billing.lineage (");
    expect(sql).toContain("CONSTRAINT pk_lineage PRIMARY KEY (record_type, record_id, source_type, source_id)");
    expect(sql).toContain("CREATE INDEX idx_lineage_source_type_source_id\n  ON billing.lineage (source_type, source_id);");
    expect(sql).toContain("CHECK (source_id <> '*')");
    expect(sql).not.toMatch(/__[A-Z_]+__/);
    expect(checkMigrations([...MIGRATIONS, LEARNED, LINEAGE])).toMatchObject({ ok: true, findings: [] });
  });

  it("admits a row through its derived record's own table, so that table's policy decides (DATA-21, AUTHZ-10)", () => {
    const sql = renderLineageMigration("billing", {
      derived: [...DERIVED, { resource_type: "billing.summary", table: "billing.summaries", id_column: "summary_id", id_type: "uuid" }],
    });
    expect(sql).toContain("ALTER TABLE billing.lineage ENABLE ROW LEVEL SECURITY;");
    expect(sql).toContain("CREATE POLICY lineage_visible ON billing.lineage");
    expect(sql).toContain("current_setting('app.visibility_bypass', true) = 'on'");
    expect(sql).toContain("OR (record_type = 'billing.learned_note' AND EXISTS (SELECT 1 FROM billing.learned_notes d WHERE d.id = record_id))");
    // An id that cannot be the column's type matches no row: the cast never raises.
    expect(sql).toMatch(/d\.summary_id = \(CASE WHEN record_id ~ '[^']+' THEN record_id::uuid END\)/);
    const model = readSql([...MIGRATIONS, LEARNED, { file: "0003_lineage.sql", sql }]);
    expect(model.undecided).toEqual([]);
    expect(model.tables.get("billing.lineage")?.rowLevelSecurity).toBe(true);
  });

  it("refuses no derived type, a type named twice or of the wrong shape, a table outside the schema, and a bad setting", () => {
    expect(() => renderLineageMigration("billing", { derived: [] })).toThrow(/at least one derived type/);
    expect(() => renderLineageMigration("billing", { derived: [...DERIVED, ...DERIVED] })).toThrow(/named twice/);
    expect(() => renderLineageMigration("billing", { derived: [{ resource_type: "billing.x'; --", table: "billing.x" }] })).toThrow(/not a lowercase/);
    expect(() => renderLineageMigration("billing", { derived: [{ resource_type: "billing.note", table: "purchasing.notes" }] })).toThrow(/outside the lineage table's schema/);
    expect(() => renderLineageMigration("billing", { derived: DERIVED, bypassSetting: "bypass" })).toThrow(/custom setting/);
    expect(() => renderLineageMigration("bil-ling", { derived: DERIVED })).toThrow(/identifier/);
  });
});

describe("lineageTableGrants", () => {
  it("lets the runtime role read, insert and delete, and update nothing; the reader reads", () => {
    expect(lineageTableGrants({ runtime: "example_billing_runtime", read_only: "example_billing_reader" }, "billing.lineage")).toEqual([
      "GRANT USAGE ON SCHEMA billing TO example_billing_runtime",
      "GRANT USAGE ON SCHEMA billing TO example_billing_reader",
      "GRANT SELECT, INSERT, DELETE ON TABLE billing.lineage TO example_billing_runtime",
      "GRANT SELECT ON TABLE billing.lineage TO example_billing_reader",
    ]);
    expect(() => lineageTableGrants({ runtime: "r", read_only: "r" }, "billing.lineage")).toThrow(/distinct/);
  });

  it("passes the role-split check over the example app with the rendered table and its grants (DATA-05a)", () => {
    const verdict = checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: SPLIT },
      migrations: [...MIGRATIONS, LEARNED, LINEAGE],
      domains: ["billing", "purchasing"],
    });
    expect(verdict.findings).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it("passes the row-level-security check for the derived type and the lineage table (DATA-21a)", () => {
    const snapshot = JSON.stringify([
      { name: "get_learned_note", resource_type: "billing.learned_note", visibility: { owner: "owner_sub" } },
      { name: "list_lineage", resource_type: "billing.lineage", visibility: { resource: "billing.lineage", relation: ["derived"], list: true } },
    ]);
    const verdict = checkRowLevelSecurity({ snapshot, roleSplit: { file: "role-split.sql", sql: SPLIT }, migrations: [...MIGRATIONS, LEARNED, LINEAGE] });
    expect(verdict.resources).toEqual(["billing.learned_note", "billing.lineage"]);
    expect(verdict.findings).toEqual([]);
  });
});

describe("the agent worker's lineage read (DATA-25)", () => {
  it("renders one lookup function, run as the table's owner by named record, executable by no one until granted", () => {
    const sql = LINEAGE.sql;
    expect(sql).toContain("CREATE FUNCTION billing.lineage_sources_of(record_types text[], record_ids text[])");
    expect(sql).toContain("LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$");
    expect(sql).toContain("WHERE (l.record_type, l.record_id) IN (SELECT * FROM unnest(record_types, record_ids))");
    expect(sql).toContain("REVOKE ALL ON FUNCTION billing.lineage_sources_of(text[], text[]) FROM PUBLIC;");
  });

  it("grants the worker the schema's usage and the function, and no privilege on the table", () => {
    expect(lineageReaderGrants("example_agent_worker", "billing")).toEqual([
      "GRANT USAGE ON SCHEMA billing TO example_agent_worker",
      "GRANT EXECUTE ON FUNCTION billing.lineage_sources_of(text[], text[]) TO example_agent_worker",
    ]);
    expect(() => lineageReaderGrants("worker; --", "billing")).toThrow(/identifier/);
    const verdict = checkRoleSplit({
      roleSplit: { file: "role-split.sql", sql: [SPLIT, ...lineageReaderGrants("example_agent_worker", "billing").map((statement) => `${statement};`)].join("\n") },
      migrations: [...MIGRATIONS, LEARNED, LINEAGE],
      domains: ["billing", "purchasing"],
    });
    expect(verdict.findings).toEqual([]);
  });
});
