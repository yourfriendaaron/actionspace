/**
 * `checkGrantSufficiency` over the library's PostgreSQL reference
 * (`DATA-05b`): its migrations and `role-split.sql`, with source files planted
 * one statement form at a time, each run as a role of that split.
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkGrantSufficiency, SKIPPED_FORMS, UNREAD_FORMS } from "../src/grant-sufficiency.js";
import type { GrantSufficiencyInput } from "../src/grant-sufficiency.js";
import type { MigrationSource } from "../src/migrations.js";
import { expectCites } from "./corpus.js";

const example = new URL("../../capability/src/examples/postgresql-app/", import.meta.url);

const MIGRATIONS: MigrationSource[] = readdirSync(new URL("migrations/", example))
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => ({ file, sql: readFileSync(new URL(`migrations/${file}`, example), "utf8") }));
const ROLE_SPLIT: MigrationSource = { file: "role-split.sql", sql: readFileSync(new URL("role-split.sql", example), "utf8") };

const RUNTIME = "example_billing_runtime";
const READER = "example_billing_reader";
const INVOCATION = "example_app_invocation";

const BACKTICK = "`";

/** One source file holding `body`, run as `roles`. */
const run = (body: string, roles: readonly string[], more: Partial<GrantSufficiencyInput> = {}) =>
  checkGrantSufficiency({ roleSplit: ROLE_SPLIT, migrations: MIGRATIONS, sources: [{ file: "src/db/billing/store.ts", text: body }], roles, ...more });

describe("DATA-05b, a lock needs UPDATE", () => {
  const lock = `export const lock = "SELECT id FROM billing.invoices WHERE id = $1 FOR UPDATE";`;

  it("a FOR UPDATE without UPDATE is a finding", () => {
    const verdict = run(lock, [READER]);
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => finding.kind)).toEqual(["insufficient"]);
    expect(verdict.findings[0]?.message).toContain("FOR UPDATE on billing.invoices needs UPDATE on at least one column");
    expect(verdict.findings[0]?.file).toBe("src/db/billing/store.ts:1");
    expectCites(verdict.findings[0]?.message ?? "", "DATA-05b");
  });

  it("reads the table a FROM ONLY names, with or without parentheses", () => {
    for (const from of ["ONLY billing.invoices", "ONLY (billing.invoices)"]) {
      const verdict = run(`export const lock = "SELECT id FROM ${from} WHERE id = $1 FOR UPDATE";`, [READER]);
      expect(verdict.findings.map((finding) => finding.kind)).toEqual(["insufficient"]);
      expect(verdict.findings[0]?.message).toContain("FOR UPDATE on billing.invoices needs UPDATE on at least one column");
    }
  });

  it("holds for the domain's runtime role, and reads each lock form and an OF list by alias", () => {
    expect(run(lock, [RUNTIME]).ok).toBe(true);
    const share = `const q = ${BACKTICK}SELECT i.id FROM billing.invoices i JOIN purchasing.purchase_orders p ON p.id = i.id FOR NO KEY UPDATE OF i${BACKTICK};`;
    expect(run(share, [RUNTIME]).ok).toBe(true);
    const both = run(`const q = "SELECT 1 FROM billing.invoices i, purchasing.purchase_orders p FOR SHARE";`, [RUNTIME]);
    expect(both.findings.map((finding) => finding.message.includes("purchasing.purchase_orders"))).toEqual([true]);
  });
});

describe("DATA-05b, writes", () => {
  it("needs INSERT, UPDATE on each column set, and DELETE of the role the file runs as", () => {
    const body = [
      `const a = "INSERT INTO billing.invoices (id, total) VALUES ($1, $2)";`,
      `const b = "UPDATE billing.invoices SET total = $2, status = 'paid' WHERE id = $1";`,
      `const c = "DELETE FROM billing.invoices WHERE id = $1";`,
    ].join("\n");
    expect(run(body, [RUNTIME]).ok).toBe(true);
    const reader = run(body, [READER]);
    expect(reader.findings.map((finding) => finding.message.slice(0, finding.message.indexOf(" needs")))).toEqual([
      "src/db/billing/store.ts:1: INSERT on billing.invoices",
      "src/db/billing/store.ts:2: UPDATE on billing.invoices",
      "src/db/billing/store.ts:3: DELETE on billing.invoices",
    ]);
  });

  it("reads a column-level grant: the conflict update of the one column granted holds, another column's does not", () => {
    const upsert = (column: string) =>
      `const q = ${BACKTICK}INSERT INTO runtime.budget_spend AS spent (capability, principal_sub, window_day, currency, amount)
         VALUES ($1, $2, $3::date, $4, $5::bigint)
         ON CONFLICT (capability, principal_sub, window_day, currency)
         DO UPDATE SET ${column} = EXCLUDED.${column}${BACKTICK};`;
    expect(run(upsert("amount"), [INVOCATION]).ok).toBe(true);
    const wrong = run(upsert("currency"), [INVOCATION]);
    expect(wrong.findings.map((finding) => finding.message)).toEqual([
      expect.stringContaining("ON CONFLICT DO UPDATE on runtime.budget_spend needs UPDATE on the table or on currency"),
    ]);
  });

  it("names a role no file of the split names, and refuses an app with no role-split.sql", () => {
    expect(run(`const q = "DELETE FROM billing.invoices";`, ["nobody"]).findings.map((finding) => finding.kind)).toEqual(["unknown_role", "insufficient"]);
    const missing = run("", [RUNTIME], { roleSplit: undefined, expected: "apps/billing/src/db/migrations/role-split.sql" });
    expect(missing.findings.map((finding) => finding.kind)).toEqual(["unreadable"]);
  });

  it("reads no comment, no prose string and no migration", () => {
    const body = [`// DELETE FROM billing.invoices`, `const prose = "Delete from the list, then update the total.";`].join("\n");
    const verdict = run(body, [READER], { sources: [{ file: "src/db/migrations/0001.sql", text: "DELETE FROM billing.invoices" }, { file: "src/a.ts", text: body }] });
    expect(verdict.ok).toBe(true);
    expect(verdict.checked).toBe(0);
  });
});

describe("DATA-05b, columns a hole hides", () => {
  /** `INVOCATION` holds `UPDATE` on this table's `amount` alone. */
  const set = (list: string) => `const q = ${BACKTICK}UPDATE runtime.budget_spend SET ${list} WHERE capability = $1${BACKTICK};`;

  it("skips and counts a statement whose columns it cannot read, where the role holds the privilege on some column", () => {
    for (const list of ["${sets}", "${column} = $2", "amount = $2, ${more}", "(${columns}) = ($2, $3)"]) {
      const verdict = run(set(list), [INVOCATION]);
      expect(verdict.findings, list).toEqual([]);
      expect(verdict.skipped, list).toEqual([{ form: "hole", at: "src/db/billing/store.ts:1" }]);
      expect(verdict.checked, list).toBe(0);
    }
  });

  it("judges the same statement held where the role holds the privilege on the table", () => {
    const body = ["const a = `UPDATE billing.invoices SET ${sets} WHERE id = $1`;", "const b = `INSERT INTO billing.invoices (${columns}) VALUES (${values})`;", "const c = `INSERT INTO billing.invoices ${columns} VALUES ${rows}`;"].join("\n");
    const verdict = run(body, [RUNTIME]);
    expect(verdict.findings).toEqual([]);
    expect(verdict.checked).toBe(3);
    expect(verdict.skipped).toEqual([]);
  });

  it("still refuses a readable column the role lacks beside a hole, and a role that holds no column at all", () => {
    const beside = run(set("currency = $2, ${more}"), [INVOCATION]);
    expect(beside.findings.map((finding) => finding.message)).toEqual([expect.stringContaining("UPDATE on runtime.budget_spend needs UPDATE on the table or on currency")]);
    const body = ["const a = `UPDATE billing.invoices SET ${sets} WHERE id = $1`;", "const b = `INSERT INTO billing.invoices (${columns}) VALUES (${values})`;", 'const c = "UPDATE billing.invoices SET " + sets;'].join("\n");
    expect(run(body, [READER]).findings.map((finding) => finding.file)).toEqual(["src/db/billing/store.ts:1", "src/db/billing/store.ts:2", "src/db/billing/store.ts:3"]);
  });

  it("reads a quoted column named as a clause word as a column", () => {
    for (const sql of [
      'UPDATE runtime.budget_spend SET "from" = $1 WHERE capability = $2',
      'UPDATE runtime.budget_spend SET amount = $1, "where" = $2 WHERE capability = $3',
      'INSERT INTO runtime.budget_spend (capability) VALUES ($1) ON CONFLICT (capability) DO UPDATE SET amount = $2, "returning" = $3',
    ]) {
      const messages = run(`const q = ${BACKTICK}${sql}${BACKTICK};`, [INVOCATION]).findings.map((finding) => finding.message);
      expect(messages, sql).toContainEqual(expect.stringMatching(/needs UPDATE on the table or on (?:amount, |amount and )?(?:from|where|returning)/));
    }
  });

  it("reads a sentence that opens like a statement as prose, and the statement beside it as SQL", () => {
    const prose = ["Update billing.invoices set by hand", "Delete from billing.invoices is refused", "Insert into billing.invoices only through the importer"].map((text, at) => `const p${at} = "${text}";`).join("\n");
    expect(run(prose, [READER])).toMatchObject({ ok: true, checked: 0 });
    for (const sql of [
      "DELETE FROM billing.invoices",
      "DELETE FROM billing.invoices i USING purchasing.purchase_orders p WHERE p.id = i.id",
      "DELETE FROM billing.invoices AS i WHERE i.id = $1",
      "DELETE FROM billing.invoices RETURNING id",
      "WITH gone AS (DELETE FROM billing.invoices) SELECT 1",
      "UPDATE billing.invoices SET total=1",
      "INSERT INTO billing.invoices VALUES ($1)",
      "INSERT INTO billing.invoices AS i SELECT 1",
      "INSERT INTO billing.invoices DEFAULT VALUES",
    ]) {
      expect(run(`const q = "${sql}";`, [READER]).findings, sql).toHaveLength(1);
    }
  });
});

describe("DATA-05b, the forms the check does not judge", () => {
  it("the skipped statement forms are named in the report", () => {
    const body = [
      "const a = `INSERT INTO ${table} (id) VALUES ($1)`;",
      `const b = "MERGE INTO billing.invoices t USING billing.invoices s ON t.id = s.id WHEN MATCHED THEN DELETE";`,
      `const c = "TRUNCATE billing.invoices";`,
      `const d = "COPY billing.invoices FROM STDIN";`,
      `const e = "INSERT INTO billing.unknown (id) VALUES ($1)";`,
      `const f = "SELECT 1 FROM (SELECT id FROM billing.invoices) AS sub FOR UPDATE";`,
    ].join("\n");
    const verdict = run(body, [READER]);
    expect(verdict.ok).toBe(true);
    for (const label of Object.values(SKIPPED_FORMS)) expect(verdict.report).toMatch(new RegExp(`- ${label.replace(/[$(){}.]/g, "\\$&")}: 1 \\(src/db/billing/store\\.ts:\\d\\)`));
    for (const label of UNREAD_FORMS) expect(verdict.report).toContain(label);
    expect(verdict.skipped.map((entry) => entry.form).sort()).toEqual(["copy", "hole", "lock_source", "merge", "truncate", "unknown_table"]);
  });
});
