/**
 * The one SQL lexer and identifier grammar every reader of migration SQL
 * shares: the migration checks (`DATA-07`, `DATA-09`, `DATA-10`, `DATA-12a`),
 * the role split and row-level security model (`readSql`), and the
 * `migrations-through-runner` lint rule. A parser edge case is fixed here once.
 *
 * Reading is by pattern over statements, not a full parse: what a pattern does
 * not read, each reader reports as undecided or leaves alone.
 */

/** One SQL file as every reader of migrations takes it: its name and its text. */
export interface MigrationSource {
  file: string;
  sql: string;
}

/** A bare or double-quoted identifier. */
export const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)`;
/** An identifier with any qualifiers before it: `schema.table`. */
export const QNAME = String.raw`${IDENT}(?:\s*\.\s*${IDENT})*`;

const IDENT_WHOLE = new RegExp(`^${IDENT}$`);
const QNAME_WHOLE = new RegExp(`^${QNAME}$`);
const IDENT_ALL = new RegExp(IDENT, "g");

export const isIdent = (text: string): boolean => IDENT_WHOLE.test(text.trim());
export const isQname = (text: string): boolean => QNAME_WHOLE.test(text.trim());

/**
 * Comments removed. By default, string literals and dollar-quoted bodies are
 * blanked to `''` and each body is pushed to `bodies`; with `keepLiterals`
 * both stay as written, for a reader of the statements a body or literal runs.
 * `blanks` takes each blank in the order it stands: a literal's text, or a
 * body's. Block comments nest, and a backslash escapes the character after it
 * in an `E'...'` string and nowhere else; the blank takes the `E` with it. An
 * escape that spells a character (`\n`, `\x41`) reads as the letter after the
 * backslash.
 */
export function stripSql(sql: string, bodies?: string[], options: { keepLiterals?: boolean; blanks?: SqlBlank[] } = {}): string {
  const keep = options.keepLiterals === true;
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] as string;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      let depth = 0;
      do {
        if (sql.startsWith("/*", i)) {
          depth += 1;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          depth -= 1;
          i += 2;
        } else i += 1;
      } while (depth > 0 && i < sql.length);
      out += " ";
    } else if (ch === "'") {
      const start = i;
      const escapes = /(?:^|[^\w$"\u0080-\uffff])[eE]$/.test(sql.slice(Math.max(0, i - 2), i));
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (escapes && sql[i] === "\\") i += 2;
        else if (sql[i] === "'") break;
        else i += 1;
      }
      i += 1;
      if (!keep) {
        const text = sql.slice(start + 1, i - 1).replaceAll("''", "'");
        options.blanks?.push({ body: false, text: escapes ? text.replace(/\\(.)/gs, "$1") : text });
        if (escapes) out = out.slice(0, -1);
      }
      out += keep ? sql.slice(start, i) : "''";
    } else if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
    } else if (ch === "$" && !keep) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$/.exec(sql.slice(i))?.[0];
      const end = tag === undefined ? -1 : sql.indexOf(tag, i + tag.length);
      if (tag === undefined || end === -1) {
        out += ch;
        i += 1;
      } else {
        out += "''";
        bodies?.push(sql.slice(i + tag.length, end));
        options.blanks?.push({ body: true, text: sql.slice(i + tag.length, end) });
        i = end + tag.length;
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** Splits on `separator` outside parentheses and double quotes. */
export function splitTop(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = "";
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    if (!quoted) {
      if (ch === "(") depth += 1;
      if (ch === ")") depth -= 1;
      if (ch === separator && depth === 0) {
        parts.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

/** Splits on the keyword outside parentheses. */
export function splitKeyword(text: string, keyword: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  const word = new RegExp(`^${keyword}(?![\\w$])`, "i");
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") depth -= 1;
    else if (depth === 0 && !/[\w$"]/.test(text[i - 1] ?? " ") && word.test(text.slice(i))) {
      parts.push(text.slice(from, i));
      from = i + keyword.length;
    }
  }
  parts.push(text.slice(from));
  return parts.map((part) => part.trim());
}

/** The text between the first `(` and its match, and what follows it. */
export function parenGroup(text: string): { inside: string; after: string } | undefined {
  const start = text.indexOf("(");
  if (start === -1) return undefined;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    if (text[i] === ")") depth -= 1;
    if (depth === 0) return { inside: text.slice(start + 1, i), after: text.slice(i + 1) };
  }
  return undefined;
}

/** A quoted identifier as written; a bare one folded to lower case, as PostgreSQL folds it. */
export function unquote(name: string): string {
  const trimmed = name.trim();
  return trimmed.startsWith('"') ? trimmed.slice(1, -1) : trimmed.toLowerCase();
}

/** The parts of a qualified name, each unquoted: `["crm", "firm"]` for `crm."firm"`. */
export function nameParts(qualified: string): string[] {
  return (qualified.match(IDENT_ALL) ?? []).map(unquote);
}

/** The unqualified, unquoted table name. */
export function tableName(qualified: string): string {
  return nameParts(qualified).at(-1) ?? unquote(qualified);
}

/** `schema.table` of a qualified name; `public` where it names no schema. */
export function tableKey(qualified: string): string {
  const parts = nameParts(qualified);
  const name = parts.at(-1) ?? qualified;
  return `${parts.length > 1 ? parts[parts.length - 2] : "public"}.${name}`;
}

/** Column names of a list; an expression item becomes `(expr)`. */
export function columnList(text: string): string[] {
  return splitTop(text, ",").map((item) => {
    const first = new RegExp(`^(${IDENT})\\s*(?:$|\\s+(?:ASC|DESC|NULLS|COLLATE|[A-Za-z_]\\w*_ops))`, "i").exec(item);
    return first?.[1] === undefined ? `(${item})` : unquote(first[1]);
  });
}

export interface ColumnChange {
  kind: "column_renamed" | "column_retyped";
  column: string;
  /** The new name of a renamed column. */
  to?: string | undefined;
}

/**
 * The rename or retype one `ALTER TABLE` action makes. `COLUMN` is the keyword
 * wherever it follows `ALTER` or `RENAME` unquoted, so a column named `type`
 * with another action is not read as a retype. `ident` widens the identifier,
 * as a `format()` placeholder does inside a body.
 */
export function columnChange(action: string, ident: string = IDENT): ColumnChange | undefined {
  const named = String.raw`(?:COLUMN\s+|(?!COLUMN\b))(${ident})`;
  const rename = new RegExp(String.raw`^RENAME\s+(?!TO\b|CONSTRAINT\b)${named}\s+TO\s+(${ident})`, "i").exec(action);
  if (rename?.[1] !== undefined) return { kind: "column_renamed", column: unquote(rename[1]), to: unquote(rename[2] ?? "") };
  const retype = new RegExp(String.raw`^ALTER\s+${named}\s+(?:SET\s+DATA\s+)?TYPE\b`, "i").exec(action);
  return retype?.[1] === undefined ? undefined : { kind: "column_retyped", column: unquote(retype[1]) };
}

const CREATE_TABLE = new RegExp(
  String.raw`^CREATE\s+(?:UNLOGGED\s+|(?:(?:GLOBAL|LOCAL)\s+)?(TEMP(?:ORARY)?)\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?(${QNAME})\s*(.*)$`,
  "is",
);
const ALTER_TABLE = new RegExp(String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${QNAME})\s+(.*)$`, "is");
const DROP_TABLE = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(.*?)(?:\s+(?:CASCADE|RESTRICT))?$/is;

/** A `CREATE TABLE` statement: the name as written and what follows it, its column list or `PARTITION OF`, `AS`, `LIKE`. */
export function createTable(
  statement: string,
): { name: string; temporary: boolean; ifNotExists: boolean; rest: string } | undefined {
  const match = CREATE_TABLE.exec(statement);
  if (match?.[3] === undefined) return undefined;
  return { name: match[3], temporary: match[1] !== undefined, ifNotExists: match[2] !== undefined, rest: match[4] ?? "" };
}

/** An `ALTER TABLE` statement: the name as written and each comma-separated action. */
export function alterTable(statement: string): { name: string; actions: string[] } | undefined {
  const match = ALTER_TABLE.exec(statement);
  if (match?.[1] === undefined) return undefined;
  return { name: match[1], actions: splitTop(match[2] ?? "", ",") };
}

/** The names a `DROP TABLE` statement drops, as written. */
export function dropTables(statement: string): string[] | undefined {
  const match = DROP_TABLE.exec(statement);
  return match?.[1] === undefined ? undefined : splitTop(match[1], ",");
}

/**
 * One `ALTER TABLE` action, as every reader of the migrations reads it. `text`
 * is the action as written; `other` is any action no reader here follows.
 */
export type TableAction =
  | { kind: "rename_table"; to: string; text: string }
  | { kind: "set_schema"; to: string; text: string }
  | { kind: "rename_column"; column: string; to: string; text: string }
  | { kind: "rename_constraint"; name: string; to: string; text: string }
  /** `ALTER [COLUMN] <column> <what>`; `retyped` where `what` sets its type. */
  | { kind: "alter_column"; column: string; what: string; retyped: boolean; text: string }
  | { kind: "drop_constraint"; name: string; text: string }
  | { kind: "drop_column"; column: string; text: string }
  /** `ADD [CONSTRAINT <name>] PRIMARY KEY | UNIQUE | FOREIGN KEY | CHECK | EXCLUDE ...`; `clause` is the text after `ADD`. */
  | { kind: "add_constraint"; name: string | undefined; constraint: "primary_key" | "unique" | "foreign_key" | "check" | "exclude"; clause: string; text: string }
  /** `ADD [COLUMN] [IF NOT EXISTS] <definition>`. */
  | { kind: "add_column"; ifNotExists: boolean; definition: string; text: string }
  | { kind: "row_level_security"; enable: boolean; text: string }
  | { kind: "force_row_level_security"; force: boolean; text: string }
  | { kind: "owner"; role: string; text: string }
  | { kind: "attach_partition"; partition: string; text: string }
  | { kind: "other"; text: string };

/** What one `ALTER TABLE` action does. */
export function tableAction(text: string): TableAction {
  const renamed = new RegExp(`^RENAME\\s+TO\\s+(${IDENT})`, "i").exec(text);
  if (renamed?.[1] !== undefined) return { kind: "rename_table", to: unquote(renamed[1]), text };
  const moved = new RegExp(`^SET\\s+SCHEMA\\s+(${IDENT})`, "i").exec(text);
  if (moved?.[1] !== undefined) return { kind: "set_schema", to: unquote(moved[1]), text };
  const constraint = new RegExp(`^RENAME\\s+CONSTRAINT\\s+(${IDENT})\\s+TO\\s+(${IDENT})`, "i").exec(text);
  if (constraint?.[1] !== undefined) return { kind: "rename_constraint", name: unquote(constraint[1]), to: unquote(constraint[2] ?? ""), text };
  const change = columnChange(text);
  if (change?.kind === "column_renamed" && change.to !== undefined) return { kind: "rename_column", column: change.column, to: change.to, text };
  const altered = new RegExp(`^ALTER\\s+(?!CONSTRAINT\\b)(?:COLUMN\\s+)?(${IDENT})\\s+(.*)$`, "is").exec(text);
  if (altered?.[1] !== undefined) return { kind: "alter_column", column: unquote(altered[1]), what: altered[2] ?? "", retyped: change?.kind === "column_retyped", text };
  const dropConstraint = new RegExp(`^DROP\\s+CONSTRAINT\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT})`, "i").exec(text);
  if (dropConstraint?.[1] !== undefined) return { kind: "drop_constraint", name: unquote(dropConstraint[1]), text };
  const dropColumn = new RegExp(`^DROP\\s+(?:COLUMN\\s+)?(?:IF\\s+EXISTS\\s+)?(${IDENT})`, "i").exec(text);
  if (dropColumn?.[1] !== undefined) return { kind: "drop_column", column: unquote(dropColumn[1]), text };
  const added = new RegExp(`^ADD\\s+((?:CONSTRAINT\\s+(${IDENT})\\s+)?(PRIMARY\\s+KEY|UNIQUE|FOREIGN\\s+KEY|CHECK|EXCLUDE)\\b.*)$`, "is").exec(text);
  if (added?.[1] !== undefined) {
    const word = (added[3] ?? "").toUpperCase().replace(/\s+/g, " ");
    const kind = word === "PRIMARY KEY" ? "primary_key" : word === "FOREIGN KEY" ? "foreign_key" : word === "UNIQUE" ? "unique" : word === "CHECK" ? "check" : "exclude";
    return { kind: "add_constraint", name: added[2] === undefined ? undefined : unquote(added[2]), constraint: kind, clause: added[1], text };
  }
  const column = /^ADD\s+(?!CONSTRAINT\b)(?:COLUMN\s+)?(IF\s+NOT\s+EXISTS\s+)?(.*)$/is.exec(text);
  if (column?.[2] !== undefined) return { kind: "add_column", ifNotExists: column[1] !== undefined, definition: column[2], text };
  const security = /^(ENABLE|DISABLE)\s+ROW\s+LEVEL\s+SECURITY\b/i.exec(text);
  if (security?.[1] !== undefined) return { kind: "row_level_security", enable: /^ENABLE$/i.test(security[1]), text };
  const forced = /^(NO\s+)?FORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.exec(text);
  if (forced !== null) return { kind: "force_row_level_security", force: forced[1] === undefined, text };
  const owner = new RegExp(`^OWNER\\s+TO\\s+(${IDENT})`, "i").exec(text);
  if (owner?.[1] !== undefined) return { kind: "owner", role: unquote(owner[1]), text };
  const attached = new RegExp(`^ATTACH\\s+PARTITION\\s+(${QNAME})`, "i").exec(text);
  if (attached?.[1] !== undefined) return { kind: "attach_partition", partition: attached[1], text };
  return { kind: "other", text };
}

/** A SQL file as every reader of it walks it. */
/** One literal or dollar-quoted body `stripSql` blanked to `''`. */
export interface SqlBlank {
  body: boolean;
  text: string;
}

export interface ParsedSql {
  /** Comments removed, literals and dollar-quoted bodies blanked (`stripSql`). */
  code: string;
  /** Each dollar-quoted body, as written. */
  bodies: readonly string[];
  /** The top-level statements of `code`. */
  statements: readonly string[];
  /** Each statement's blanks, a literal's text or a body's, in the order its `''` stand. */
  blanks: readonly (readonly SqlBlank[])[];
  /** Comments removed, literals and bodies as written. */
  literal: string;
}

/** The files parsed last, by their text: a parse is a function of the text alone, and the readers of one app's migrations parse each file once. */
const PARSED = new Map<string, ParsedSql>();
const PARSED_KEPT = 256;

/** `sql` parsed once for every reader of it. */
export function parseSql(sql: string): ParsedSql {
  const known = PARSED.get(sql);
  if (known !== undefined) return known;
  const bodies: string[] = [];
  const all: SqlBlank[] = [];
  const code = stripSql(sql, bodies, { blanks: all });
  const statements = splitTop(code, ";");
  let next = 0;
  const blanks = statements.map((statement) => {
    // A quoted identifier is kept as written, so a `''` inside one is no blank.
    const count = statement.replace(/"[^"]*"/g, '""').match(/''/g)?.length ?? 0;
    next += count;
    return all.slice(next - count, next);
  });
  const parsed: ParsedSql = { code, bodies, statements, blanks, literal: stripSql(sql, undefined, { keepLiterals: true }) };
  PARSED.set(sql, parsed);
  if (PARSED.size > PARSED_KEPT) PARSED.delete(PARSED.keys().next().value as string);
  return parsed;
}
