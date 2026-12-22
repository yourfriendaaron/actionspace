/** The one SQL lexer and identifier grammar, held to one table of edge cases. */

import { describe, expect, it } from "vitest";
import {
  alterTable,
  columnChange,
  columnList,
  createTable,
  dropTables,
  isIdent,
  isQname,
  parenGroup,
  splitKeyword,
  splitTop,
  stripSql,
  tableKey,
  tableName,
  unquote,
} from "../src/sql.js";

describe("stripSql", () => {
  it.each([
    ["SELECT 1; -- note\nSELECT 2", "SELECT 1; \nSELECT 2"],
    ["SELECT /* a; b */ 1", "SELECT   1"],
    ["SELECT 'a;--b'", "SELECT ''"],
    ["SELECT 'it''s'", "SELECT ''"],
    ['SELECT "a--b"', 'SELECT "a--b"'],
    ["SELECT $$ x; y $$", "SELECT ''"],
    ["SELECT $fn$ x $$ y $fn$", "SELECT ''"],
    ["SELECT $1", "SELECT $1"],
    // PostgreSQL nests block comments, and reads a backslash only in an escape string.
    ["SELECT /* a /* b */ c; */ 1", "SELECT   1"],
    ["SELECT 1 /* a /* b */ never closed; x", "SELECT 1  "],
    [String.raw`SELECT E'it\'s; --'; x`, "SELECT ''; x"],
    [String.raw`SELECT e'a\\'; x`, "SELECT ''; x"],
    [String.raw`SELECT E'it''s \'; x'; y`, "SELECT ''; y"],
    [String.raw`SELECT ée'C:\'; x`, "SELECT ée''; x"],
    [String.raw`SELECT 'a\'; x`, "SELECT ''; x"],
    [String.raw`SELECT note'a\'; x`, "SELECT note''; x"],
  ])("blanks %j to %j", (sql, stripped) => {
    expect(stripSql(sql)).toBe(stripped);
  });

  it("hands each dollar-quoted body out", () => {
    const bodies: string[] = [];
    stripSql("DO $$ BEGIN ALTER TABLE a RENAME b TO c; END $$; SELECT $q$ two $q$", bodies);
    expect(bodies).toEqual([" BEGIN ALTER TABLE a RENAME b TO c; END ", " two "]);
  });

  it("keeps literals and bodies where asked, so a body's EXECUTE text is read", () => {
    expect(stripSql("EXECUTE 'GRANT x' -- why\n; $$ y $$", undefined, { keepLiterals: true })).toBe("EXECUTE 'GRANT x' \n; $$ y $$");
    expect(stripSql("SELECT 'a -- b'", undefined, { keepLiterals: true })).toBe("SELECT 'a -- b'");
  });
});

describe("identifiers", () => {
  it.each([
    ["firm", "firm", "public.firm"],
    ["Firm", "firm", "public.firm"],
    ['"Firm"', "Firm", "public.Firm"],
    ["crm.firm", "firm", "crm.firm"],
    ['crm . "Firm"', "Firm", "crm.Firm"],
    ['"a.b"', "a.b", "public.a.b"],
    ["db.crm.firm", "firm", "crm.firm"],
  ])("%s names table %s, keyed %s", (written, name, key) => {
    expect(tableName(written)).toBe(name);
    expect(tableKey(written)).toBe(key);
  });

  it("tells identifiers and qualified names apart", () => {
    expect([isIdent("firm"), isIdent('"two words"'), isIdent("crm.firm"), isIdent("1x")]).toEqual([true, true, false, false]);
    expect([isQname("crm.firm"), isQname('crm."Firm"'), isQname("crm.firm()")]).toEqual([true, true, false]);
    expect(unquote('  "Keep"  ')).toBe("Keep");
  });
});

describe("splitting", () => {
  it("splits outside parentheses and quotes", () => {
    expect(splitTop('a, f(b, c), "d,e" ,', ",")).toEqual(["a", "f(b, c)", '"d,e"']);
    expect(splitKeyword("a OR (b OR c) OR or_d", "OR")).toEqual(["a", "(b OR c)", "or_d"]);
    expect(parenGroup("x (a, (b)) after")).toEqual({ inside: "a, (b)", after: " after" });
    expect(parenGroup("no group")).toBeUndefined();
  });

  it("reads an index's columns, an expression as itself", () => {
    expect(columnList('a, "B" DESC, lower(c), d text_pattern_ops')).toEqual(["a", "B", "(lower(c))", "d"]);
  });
});

describe("statements", () => {
  it("reads a CREATE TABLE head", () => {
    expect(createTable("CREATE TEMP TABLE IF NOT EXISTS crm.firm (id int)")).toEqual({
      name: "crm.firm",
      temporary: true,
      ifNotExists: true,
      rest: "(id int)",
    });
    expect(createTable("CREATE UNLOGGED TABLE t PARTITION OF p")?.rest).toBe("PARTITION OF p");
    expect(createTable("CREATE INDEX i ON t (a)")).toBeUndefined();
  });

  it("reads an ALTER TABLE's actions and a DROP TABLE's names", () => {
    expect(alterTable("ALTER TABLE IF EXISTS ONLY crm.firm ADD COLUMN a int, DROP COLUMN b")).toEqual({
      name: "crm.firm",
      actions: ["ADD COLUMN a int", "DROP COLUMN b"],
    });
    expect(dropTables("DROP TABLE IF EXISTS a, crm.b CASCADE")).toEqual(["a", "crm.b"]);
  });

  it.each([
    ["RENAME COLUMN a TO b", { kind: "column_renamed", column: "a", to: "b" }],
    ["RENAME a TO b", { kind: "column_renamed", column: "a", to: "b" }],
    ["RENAME TO firms", undefined],
    ["RENAME CONSTRAINT a TO b", undefined],
    ["ALTER COLUMN a TYPE text", { kind: "column_retyped", column: "a" }],
    ["ALTER a SET DATA TYPE text", { kind: "column_retyped", column: "a" }],
    ["ALTER COLUMN type SET NOT NULL", undefined],
  ])("%s is %j", (action, change) => {
    expect(columnChange(action)).toEqual(change);
  });
});
