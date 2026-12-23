/**
 * Holds `DATA-05b`'s static half: every table a statement in an app's source
 * writes or locks holds that privilege for a role the statement runs as, in
 * the end state of the app's migrations and `role-split.sql` (`readSql`, the
 * model `checkRoleSplit` reads). The live tier holds the other half by running
 * code under test as that role.
 *
 * Registered and exported, but `checkRepository` does not run it yet: it
 * needs each source file's role, and the app option that names them is
 * pending. Until an app's conformance test calls it with those roles,
 * `DATA-05b`'s static half is not held for that app.
 *
 * A statement is a string literal in a source file whose text starts with a
 * DML keyword; a template literal's `${...}` is read as a hole. Per statement:
 * - `INSERT INTO t (cols)` needs `INSERT` on the table or on each column;
 *   without a column list, on the table. Its `ON CONFLICT ... DO UPDATE SET`
 *   needs `UPDATE` on each column it sets.
 * - `UPDATE t SET cols` needs `UPDATE` on the table or on each column set.
 * - `DELETE FROM t` needs `DELETE` on the table.
 * - `SELECT ... FOR UPDATE`, `FOR NO KEY UPDATE`, `FOR SHARE` and
 *   `FOR KEY SHARE` need `UPDATE` on at least one column of each table locked:
 *   those its `OF` names, else every table of the `FROM` it closes.
 * A column written by a hole (`SET ${sets}`, `INSERT INTO t (${columns})`,
 * `INSERT INTO t ${columns}`) cannot be read: the columns named beside it are
 * judged, a role that holds the privilege on no column at all is a finding,
 * and the rest is skipped, never assumed granted. An `UPDATE` or `DELETE`
 * whose text goes on as no statement can ("Update t set by hand", "Delete
 * from t is refused") is prose and is not judged, and so is an `INSERT INTO t`
 * no column list, source or alias follows; prose that parses as a whole
 * statement ("Delete from t") is still judged.
 * A role holds what `tableReach` and `columnReach` give it with inheritance:
 * its own grants, `PUBLIC`'s and those of each role it inherits.
 *
 * Skipped, and counted by form in the report: a statement whose table is a
 * hole or whose columns a hole hides, a table no migration or `role-split.sql` statement names, `MERGE`, `TRUNCATE`, `COPY`, and a lock
 * over a subquery or a function. Never read: SQL assembled from more than one
 * literal or at run time, and the `SELECT` privileges a statement's reads,
 * `WHERE` and `RETURNING` need.
 */

import type { Check } from "./check.js";
import { cite } from "./cite.js";
import type { MigrationSource } from "./migrations.js";
import { columnReach, readSql, rolesOf, tableReach } from "./sql-model.js";
import type { SqlModel } from "./sql-model.js";
import { IDENT, QNAME, splitTop, stripSql, tableKey, unquote } from "./sql.js";

export const GRANT_SUFFICIENCY_RULE = "DATA-05b";

/** The forms the check names and does not judge. */
export const SKIPPED_FORMS = {
  hole: "a table or column named by a template hole (${...})",
  unknown_table: "a table no migration or role-split.sql statement names",
  merge: "MERGE",
  truncate: "TRUNCATE",
  copy: "COPY",
  lock_source: "a lock over a subquery or a function",
} as const;

export type SkippedForm = keyof typeof SKIPPED_FORMS;

/** Named in every report, since no occurrence of them can be counted. */
export const UNREAD_FORMS = [
  "SQL assembled from more than one literal or at run time",
  "the SELECT privileges a statement's reads, WHERE and RETURNING need",
] as const;

export interface GrantSufficiencySource {
  /** Repository-relative, for the finding. */
  file: string;
  text: string;
}

export interface GrantSufficiencyInput {
  /** `role-split.sql`; absent where the app has none. */
  roleSplit?: MigrationSource | undefined;
  /** Where the file belongs, for the finding that it is absent. */
  expected?: string;
  /** The numbered migrations, in filename order. */
  migrations: readonly MigrationSource[];
  /** `readSql` over `migrations` and `roleSplit`, where the caller built it for another check too; built here when absent. */
  model?: SqlModel;
  /** The app's source files under `src/`, migrations excluded. */
  sources: readonly GrantSufficiencySource[];
  /**
   * The roles a file's statements run as: the login's own and those it
   * inherits are read through it, so name a role assumed with `SET ROLE`
   * (`WITH INHERIT FALSE`) beside the login. A statement passes where one holds
   * the privilege.
   */
  roles: readonly string[] | ((file: string) => readonly string[]);
}

export type GrantSufficiencyFindingKind = "insufficient" | "unknown_role" | "unreadable";

export interface GrantSufficiencyFinding {
  kind: GrantSufficiencyFindingKind;
  rule: typeof GRANT_SUFFICIENCY_RULE;
  file: string;
  message: string;
}

export interface GrantSufficiencyVerdict {
  ok: boolean;
  findings: GrantSufficiencyFinding[];
  /** Each skipped statement, by form. */
  skipped: { form: SkippedForm; at: string }[];
  /** The statements judged. */
  checked: number;
  report: string;
}

/** A string literal of a source file, its holes as `HOLE`, and the line it starts on. */
interface Literal {
  text: string;
  line: number;
}

const HOLE = "__hole__";

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;

/** String literals outside comments; a template literal's interpolations become `HOLE`. */
export function sourceLiterals(source: string): Literal[] {
  const out: Literal[] = [];
  let i = 0;
  let line = 1;
  const advance = (to: number): void => {
    for (let k = i; k < to; k += 1) if (source[k] === "\n") line += 1;
    i = to;
  };
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      advance(end === -1 ? source.length : end);
    } else if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      advance(end === -1 ? source.length : end + 2);
    } else if (ch === "'" || ch === '"') {
      const start = line;
      let j = i + 1;
      let text = "";
      while (j < source.length && source[j] !== ch && source[j] !== "\n") {
        if (source[j] === "\\") {
          text += source[j + 1] ?? "";
          j += 2;
        } else {
          text += source[j];
          j += 1;
        }
      }
      advance(j + 1);
      out.push({ text, line: start });
    } else if (ch === "`") {
      const start = line;
      let j = i + 1;
      let text = "";
      while (j < source.length && source[j] !== "`") {
        if (source[j] === "\\") {
          text += source[j + 1] ?? "";
          j += 2;
        } else if (source[j] === "$" && source[j + 1] === "{") {
          let depth = 1;
          j += 2;
          while (j < source.length && depth > 0) {
            if (source[j] === "{") depth += 1;
            else if (source[j] === "}") depth -= 1;
            j += 1;
          }
          text += HOLE;
        } else {
          text += source[j];
          j += 1;
        }
      }
      advance(j + 1);
      out.push({ text, line: start });
    } else {
      advance(i + 1);
    }
  }
  return out;
}

const STATEMENT_START = /^\s*(?:INSERT|UPDATE|DELETE|SELECT|WITH|MERGE|TRUNCATE|COPY)\b/i;

/** A table as written: a qualified name or a hole. */
const TARGET = String.raw`(${HOLE}(?:\s*\.\s*(?:${IDENT}|${HOLE}))?|${QNAME}(?:\s*\.\s*${HOLE})?)`;

const INSERT = new RegExp(String.raw`\bINSERT\s+INTO\s+${TARGET}(?:\s+AS\s+${IDENT})?`, "gi");
const UPDATE = new RegExp(String.raw`\bUPDATE\s+(?:ONLY\s+)?${TARGET}(?:\s*\*)?(?:\s+(?:AS\s+)?(?!SET\b)${IDENT})?\s+SET\b`, "gi");
const DELETE = new RegExp(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?${TARGET}`, "gi");
/** What may follow the table of an `INSERT` with no column list, and of a `DELETE`: anything else is prose. */
const INSERT_GOES_ON = new RegExp(String.raw`^\s*(?:$|\(|${HOLE}|(?:VALUES|SELECT|WITH|TABLE|DEFAULT\s+VALUES|OVERRIDING)\b)`, "i");
const DELETE_GOES_ON = new RegExp(String.raw`^(?:\s*\*)?(?:\s+(?:AS\s+)?${IDENT})?\s*(?:$|\)|${HOLE}|(?:USING|WHERE|RETURNING)\b)`, "i");
const LOCK = /\bFOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)\b/gi;
const CLAUSE_END = /\b(?:FROM|WHERE|RETURNING|ON\s+CONFLICT)\b/i;
const FROM_END = /\b(?:WHERE|GROUP\s+BY|HAVING|WINDOW|ORDER\s+BY|LIMIT|OFFSET|FETCH|FOR|UNION|INTERSECT|EXCEPT)\b/i;
const JOIN = /\b(?:NATURAL\s+)?(?:(?:LEFT|RIGHT|FULL|INNER|CROSS)\s+)?(?:OUTER\s+)?JOIN\b/i;
const NOT_ALIAS = /^(?:ON|USING|WHERE|NATURAL|LEFT|RIGHT|FULL|INNER|CROSS|OUTER|JOIN|LATERAL|TABLESAMPLE)$/i;

/** `text` with what its quoted identifiers hold blanked, so a column named `"from"` ends no clause and offsets still line up. */
const unquotedWords = (text: string): string => text.replace(/"(?:[^"]|"")*"/g, (quoted) => `"${"_".repeat(quoted.length - 2)}"`);

/** `text` with every parenthesized part deeper than its own level blanked, so offsets still line up. */
function ownLevel(text: string): string {
  let depth = 0;
  let out = "";
  for (const ch of text) {
    if (ch === "(") {
      out += depth === 0 ? "(" : " ";
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      out += depth === 0 ? ")" : " ";
    } else {
      out += depth === 0 ? ch : " ";
    }
  }
  return out;
}

/** The innermost parenthesized span holding `at`, without its parentheses, or the whole text. */
function enclosing(text: string, at: number): { start: number; end: number } {
  let depth = 0;
  let start = 0;
  for (let i = at - 1; i >= 0; i -= 1) {
    if (text[i] === ")") depth += 1;
    else if (text[i] === "(") {
      if (depth === 0) {
        start = i + 1;
        break;
      }
      depth -= 1;
    }
  }
  depth = 0;
  let end = text.length;
  for (let i = at; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") {
      if (depth === 0) {
        end = i;
        break;
      }
      depth -= 1;
    }
  }
  return { start, end };
}

/** Columns as a statement writes them: those it names, and whether a hole hides others. */
interface Columns {
  columns: string[];
  hidden: boolean;
}

/** `names` parted into the columns named and those a hole writes, whole or in part. */
function columnsOf(names: readonly string[]): Columns {
  return { columns: names.filter((name) => !name.includes(HOLE)), hidden: names.some((name) => name.includes(HOLE)) };
}

/** The column each assignment of a `SET` list names: `a = 1, (b, c) = (...)`; a whole item that is a hole is hidden. */
function assignedColumns(list: string): Columns {
  return columnsOf(splitTop(list, ",").flatMap((item) => {
    const tuple = /^\(([^)]*)\)\s*=/.exec(item);
    if (tuple?.[1] !== undefined) return tuple[1].split(",").map((name) => unquote(name.trim()));
    const single = new RegExp(`^(${IDENT})(?:\\s*\\.\\s*${IDENT})?\\s*=`).exec(item);
    if (single?.[1] !== undefined) return [unquote(single[1])];
    return item.trimStart().startsWith(HOLE) ? [HOLE] : [];
  }));
}

/** One privilege a statement needs on one table, as written. */
interface Need {
  table: string;
  privilege: "INSERT" | "UPDATE" | "DELETE";
  /** Every column named; empty with `any`: at least one. Absent: the whole table. */
  columns?: string[];
  any?: boolean;
  /** A hole hides a column beside those named. */
  hidden?: boolean;
  what: string;
}

/** The tables a `FROM` list names, by alias; a subquery or function item is `undefined`. */
function fromTables(list: string): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const item of splitTop(list, ",").flatMap((part) => part.split(JOIN))) {
    // `ONLY t` and `ONLY (t)` name the table `t`.
    const bare = item
      .replace(/\b(?:ON|USING)\b[\s\S]*$/i, "")
      .trim()
      .replace(new RegExp(`^ONLY\\s*\\(\\s*(${QNAME})\\s*\\)`, "i"), "$1")
      .replace(/^ONLY\s+/i, "");
    if (bare === "") continue;
    if (bare.startsWith("(") || /^LATERAL\b/i.test(bare)) {
      out.set(`(${out.size})`, undefined);
      continue;
    }
    const match = new RegExp(`^(${QNAME}|${HOLE}(?:\\s*\\.\\s*(?:${IDENT}|${HOLE}))?)(\\s*\\()?(?:\\s+(?:AS\\s+)?(${IDENT}))?`, "i").exec(bare);
    if (match?.[1] === undefined) continue;
    const table = match[1];
    if (match[2] !== undefined) {
      out.set(`(${out.size})`, undefined);
      continue;
    }
    const alias = match[3] !== undefined && !NOT_ALIAS.test(match[3]) ? unquote(match[3]) : (table.split(".").at(-1) ?? table).trim();
    out.set(unquote(alias), table);
  }
  return out;
}

/** What one statement needs, and the forms in it that are skipped. */
function needsOf(statement: string): { needs: Need[]; skipped: SkippedForm[] } {
  const needs: Need[] = [];
  const skipped: SkippedForm[] = [];
  if (/^\s*MERGE\b/i.test(statement)) return { needs, skipped: ["merge"] };
  if (/^\s*TRUNCATE\b/i.test(statement)) return { needs, skipped: ["truncate"] };
  if (/^\s*COPY\b/i.test(statement)) return { needs, skipped: ["copy"] };

  for (const match of statement.matchAll(INSERT)) {
    const table = match[1] ?? "";
    const rest = statement.slice((match.index ?? 0) + match[0].length);
    const list = /^\s*\(([^()]*)\)/.exec(rest);
    if (!INSERT_GOES_ON.test(rest)) continue;
    const named = list?.[1]?.split(",").map((name) => unquote(name.trim())) ?? (new RegExp(`^\\s*${HOLE}`).test(rest) ? [HOLE] : undefined);
    needs.push({ table, privilege: "INSERT", ...(named === undefined ? {} : columnsOf(named)), what: "INSERT" });
    const conflict = /\bON\s+CONFLICT\b[\s\S]*?\bDO\s+UPDATE\s+SET\b/i.exec(rest);
    if (conflict !== null) {
      const after = rest.slice((conflict.index ?? 0) + conflict[0].length);
      const own = ownLevel(unquotedWords(after));
      const stop = /\b(?:WHERE|RETURNING)\b/i.exec(own);
      needs.push({ table, privilege: "UPDATE", ...assignedColumns(after.slice(0, stop?.index ?? after.length)), what: "ON CONFLICT DO UPDATE" });
    }
  }
  for (const match of statement.matchAll(UPDATE)) {
    const before = statement.slice(0, match.index ?? 0);
    if (/\b(?:DO|FOR|KEY)\s*$/i.test(before)) continue;
    const after = statement.slice((match.index ?? 0) + match[0].length);
    const own = ownLevel(unquotedWords(after));
    const stop = CLAUSE_END.exec(own);
    const list = after.slice(0, stop?.index ?? after.length);
    if (list.trim() !== "" && !list.includes("=") && !list.includes(HOLE)) continue;
    needs.push({ table: match[1] ?? "", privilege: "UPDATE", ...assignedColumns(list), what: "UPDATE" });
  }
  for (const match of statement.matchAll(DELETE)) {
    if (!DELETE_GOES_ON.test(statement.slice((match.index ?? 0) + match[0].length))) continue;
    needs.push({ table: match[1] ?? "", privilege: "DELETE", what: "DELETE" });
  }
  for (const match of statement.matchAll(LOCK)) {
    const at = match.index ?? 0;
    const span = enclosing(statement, at);
    const own = ownLevel(statement.slice(span.start, span.end));
    const lockAt = at - span.start;
    const head = own.slice(0, lockAt);
    const froms = [...head.matchAll(/\bFROM\b/gi)];
    const from = froms.at(-1);
    const what = match[0].replace(/\s+/g, " ").toUpperCase();
    if (from === undefined) continue;
    const listStart = (from.index ?? 0) + from[0].length;
    const listOwn = own.slice(listStart, lockAt);
    const stop = FROM_END.exec(listOwn);
    const list = statement.slice(span.start + listStart, span.start + listStart + (stop?.index ?? listOwn.length));
    const tables = fromTables(list);
    const of = new RegExp(`^\\s*OF\\s+(${IDENT}(?:\\s*,\\s*${IDENT})*)`, "i").exec(own.slice(lockAt + match[0].length));
    const locked = of?.[1] === undefined ? [...tables.keys()] : of[1].split(",").map((name) => unquote(name.trim()));
    for (const alias of locked) {
      const table = tables.get(alias);
      if (table === undefined) {
        skipped.push("lock_source");
        continue;
      }
      needs.push({ table, privilege: "UPDATE", columns: [], any: true, what });
    }
  }
  return { needs, skipped };
}

function rolesFor(input: GrantSufficiencyInput, file: string): readonly string[] {
  return typeof input.roles === "function" ? input.roles(file) : input.roles;
}

/** Whether any of `roles` holds `need` on the table keyed `table`; `unread` where a hole hides a column and nothing readable is lacking. */
function judge(model: SqlModel, roles: readonly string[], table: string, need: Need): "held" | "lacking" | "unread" {
  if (roles.some((role) => tableReach(model, role, true, true).get(table)?.has(need.privilege) === true)) return "held";
  const named = need.columns;
  if (named === undefined) return "lacking";
  const enough = roles.some((role) => {
    const columns = columnReach(model, role, true, table, need.privilege);
    const some = need.any === true || need.hidden === true ? columns.size > 0 : named.length > 0;
    return some && named.every((column) => columns.has(column));
  });
  if (!enough) return "lacking";
  return need.hidden === true ? "unread" : "held";
}

function needText(need: Need): string {
  if (need.columns === undefined) return `${need.privilege} on the table`;
  if (need.any === true || (need.hidden === true && need.columns.length === 0)) return `${need.privilege} on at least one column`;
  return `${need.privilege} on the table or on ${need.columns.join(", ")}`;
}

export function checkGrantSufficiency(input: GrantSufficiencyInput): GrantSufficiencyVerdict {
  const findings: GrantSufficiencyFinding[] = [];
  const skipped: { form: SkippedForm; at: string }[] = [];
  let checked = 0;
  const add = (kind: GrantSufficiencyFindingKind, file: string, text: string): void => {
    findings.push({ kind, rule: GRANT_SUFFICIENCY_RULE, file, message: `${file}: ${text} (${cite(GRANT_SUFFICIENCY_RULE)})` });
  };

  if (input.roleSplit === undefined) {
    const file = input.expected ?? "role-split.sql";
    add("unreadable", file, "there is no role-split.sql, so no statement's privileges can be read");
    return { ok: false, findings, skipped, checked, report: findings.map((finding) => finding.message).join("\n") };
  }
  const model = input.model ?? readSql([...input.migrations, input.roleSplit]);
  const known = new Set(rolesOf(model));
  const unknown = new Set<string>();

  for (const source of input.sources) {
    if (!SOURCE_FILE.test(source.file) || source.file.endsWith(".d.ts")) continue;
    const roles = rolesFor(input, source.file);
    for (const role of roles) {
      if (!known.has(role) && !unknown.has(role)) {
        unknown.add(role);
        add("unknown_role", source.file, `the role ${role} is named for this file and no migration or role-split.sql statement names it`);
      }
    }
    for (const literal of sourceLiterals(source.text)) {
      if (!STATEMENT_START.test(literal.text)) continue;
      const at = `${source.file}:${literal.line}`;
      for (const statement of splitTop(stripSql(literal.text), ";")) {
        const { needs, skipped: forms } = needsOf(statement);
        for (const form of forms) skipped.push({ form, at });
        for (const need of needs) {
          if (need.table.includes(HOLE)) {
            skipped.push({ form: "hole", at });
            continue;
          }
          const table = tableKey(need.table);
          if (!model.tables.has(table)) {
            skipped.push({ form: "unknown_table", at });
            continue;
          }
          const verdict = judge(model, roles, table, need);
          if (verdict === "unread") {
            skipped.push({ form: "hole", at });
            continue;
          }
          checked += 1;
          if (verdict === "lacking") {
            add(
              "insufficient",
              `${source.file}:${literal.line}`,
              `${need.what} on ${table} needs ${needText(need)}, and no role this file runs as (${roles.join(", ") || "none named"}) holds it once the migrations and role-split.sql have run`,
            );
          }
        }
      }
    }
  }

  const counts = (Object.keys(SKIPPED_FORMS) as SkippedForm[]).map((form) => {
    const where = skipped.filter((entry) => entry.form === form).map((entry) => entry.at);
    return `- ${SKIPPED_FORMS[form]}: ${where.length}${where.length === 0 ? "" : ` (${where.join(", ")})`}`;
  });
  const report = [
    ...findings.map((finding) => finding.message),
    `grant sufficiency: ${checked} privilege${checked === 1 ? "" : "s"} judged, ${findings.length} finding${findings.length === 1 ? "" : "s"}.`,
    "Skipped, by form:",
    ...counts,
    `Never read: ${UNREAD_FORMS.join("; ")}.`,
  ].join("\n");
  return { ok: findings.length === 0, findings, skipped, checked, report };
}

export const grantSufficiencyCheck: Check = {
  name: "checkGrantSufficiency",
  enforces: ["DATA-05b"],
  gates: ["packages/conformance/test/grant-sufficiency.test.ts"],
  description:
    "Every table an INSERT, UPDATE, DELETE or SELECT ... FOR UPDATE (or another row lock) in an app's source writes or locks holds that privilege, on the table or on each column the statement names, for a role the statement runs as, once the migrations and role-split.sql have run; the report names the statement forms it skips.",
};
