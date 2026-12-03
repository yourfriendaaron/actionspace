/**
 * Reads the registry snapshot and the surface matrix (`CAP-14`) an adopter
 * commits, plus its app README and departures text.
 *
 * Judged:
 * - `CAP-15`/`MCP-15`: a matrix cell with fact `declared` and `offered: false`
 *   is an omission; it needs a README line naming the capability, `CAP-15` and
 *   the letter (a), (b), (d) or (e), a departures entry citing `CAP-15` and
 *   naming the capability, or an entry of `omissions` naming the capability,
 *   the surface and one of those letters: the record a package ships for the
 *   capabilities it declares (`KERNEL_SURFACE_OMISSIONS`), so the adopter
 *   writes only its own. (c) needs no record: the matrix is it.
 * - `MCP-04`: an `mcp`-offered row's title is non-empty, starts uppercase,
 *   carries no app or `Word:` prefix and is not the snake_case name.
 * - `API-04`: a `rest` path segment that restates the method (`getFirm`,
 *   `create`).
 * - `API-06`: a `GET` binding on a capability that writes.
 * - `CAP-15`: the README's generated surface record (between
 *   `SURFACE_RECORD_OPEN` and `SURFACE_RECORD_CLOSE`) is the one
 *   `writeSurfaceRecord` writes from the matrix, so a stale or disagreeing
 *   line is a finding whose fix is rewriting it with `writeSurfaceRecord`.
 *
 * `writeSurfaceRecord` writes that record: one line per capability with a
 * declared omission that no README line outside it and no departure records,
 * naming the surfaces it leaves out, `CAP-15` and the letter. The letter and
 * reason are a package's, from `omissions`, when its records cover every
 * surface the capability is off; else the line already in the record carries
 * them, so a record written with the package's records passes a check
 * given none; else the letter is (a) for a capability
 * that issues a presigned link (`SEC-29`), (b) for one that is destructive or
 * invokes a destructive capability, else (d): a declared list without the
 * surface gives it no caller there. Editing the letter and reason of a line
 * no package record covers holds across regenerations; its surfaces are the
 * matrix's. `writeSurfaceRecord` and `checkSurfaceRecord` read the same package
 * records, so the record it writes is the one the check expects whether
 * or not the check is given them.
 * Left to review: whether the recorded class is true, grammar and sentence case, whether
 * a verb-phrase title names the act, whether a `GET` carries a body, and
 * `API-02`'s route table.
 */

import { registryEntries } from "./attestations.js";
import type { Check } from "./check.js";
import { cite } from "./cite.js";

export interface SurfaceRecordInput {
  snapshot: string | unknown;
  /** `Registry.surfaceMatrix()` as committed. */
  matrix: string | unknown;
  /** `apps/<app>/README.md`. */
  readme: string;
  /** `doctrine-local/departures.md`. */
  departures?: string;
  /** The app's name, for the `MCP-04` prefix test. */
  app?: string;
  /** The records a package ships for the capabilities it declares: each names its capability, the surfaces it is off and its `CAP-15` letter. */
  omissions?: readonly SurfaceOmissionRecord[];
}

/** One capability's record of the surfaces it is off, as a package ships it. */
export interface SurfaceOmissionRecord {
  readonly capability: string;
  readonly off: readonly string[];
  readonly class: string;
  readonly why?: string;
}

export interface SurfaceRecordFinding {
  capability: string;
  rule: "CAP-15" | "MCP-04" | "API-04" | "API-06";
  /** `rule`, and `MCP-15` beside `CAP-15`: an unrecorded omission breaks both. */
  rules: string[];
  surface?: string;
  message: string;
}

export interface SurfaceRecordVerdict {
  ok: boolean;
  findings: SurfaceRecordFinding[];
  report: string;
}

const METHOD_WORDS = ["get", "list", "create", "update", "delete", "patch", "post", "put"];

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function names(name: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_])${escape(name)}(?![A-Za-z0-9_])`);
}

function parse(value: string | unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A README line naming the capability, `CAP-15` and a recorded class: (a), (b), (d) or (e). */
function readmeRecords(readme: string, name: string): boolean {
  const pattern = names(name);
  return readme
    .split("\n")
    .some((line) => pattern.test(line) && /CAP-15/.test(line) && /\((?:a|b|d|e)\)/.test(line));
}

/** A shipped record naming the capability, the surface and a recorded class: (a), (b), (d) or (e). */
function shippedRecords(omissions: readonly SurfaceOmissionRecord[], name: string, surface: string): boolean {
  return omissions.some((record) => record.capability === name && record.off.includes(surface) && ["a", "b", "d", "e"].includes(record.class));
}

/** The first line of the README's generated surface record. Its bytes are what an adopter's README carries, so they stay as written. */
export const SURFACE_RECORD_OPEN =
  "<!-- surface-record: scripts/regen writes these lines from surface-matrix.json (CAP-15); edit a line's letter and reason, never its surfaces -->";
/** The last line of the README's generated surface record. */
export const SURFACE_RECORD_CLOSE = "<!-- /surface-record -->";

/** The surfaces in the order `CAP-15`'s table names them. */
const SURFACE_ORDER = ["mcp", "rest", "ui", "job", "cli"];

interface RecordSplit {
  /** The README without the record's lines. */
  outside: string;
  /** The record's lines, markers excluded; `undefined` where it has none. */
  lines: string[] | undefined;
  /** The record's place: the line index of its opening marker, or of the README's end. */
  at: number;
}

function splitRecord(readme: string): RecordSplit {
  const lines = readme.split("\n");
  const open = lines.indexOf(SURFACE_RECORD_OPEN);
  if (open < 0) return { outside: readme, lines: undefined, at: lines.length };
  const close = lines.indexOf(SURFACE_RECORD_CLOSE, open + 1);
  const end = close < 0 ? lines.length : close + 1;
  return {
    outside: [...lines.slice(0, open), ...lines.slice(end)].join("\n"),
    lines: lines.slice(open + 1, close < 0 ? lines.length : close),
    at: open,
  };
}

function list(words: string[]): string {
  return words.length === 1 ? words[0]! : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** The capabilities' declared omissions, by capability, in the table's surface order. */
function declaredOmissions(matrix: unknown): Map<string, string[]> {
  const omissions = new Map<string, string[]>();
  for (const row of Array.isArray(matrix) ? matrix.filter(isObject) : []) {
    const capability = String(row["capability"] ?? "(unnamed)");
    const off = Object.entries(row)
      .filter(([surface, cell]) => surface !== "capability" && isObject(cell) && cell["fact"] === "declared" && cell["offered"] === false)
      .map(([surface]) => surface)
      .sort((a, b) => order(a) - order(b) || a.localeCompare(b));
    if (off.length > 0) omissions.set(capability, off);
  }
  return omissions;
}

function order(surface: string): number {
  const i = SURFACE_ORDER.indexOf(surface);
  return i < 0 ? SURFACE_ORDER.length : i;
}

/** The letter and reason the facts give a capability with no recorded line. */
function derivedClass(entry: Record<string, unknown> | undefined): string {
  // A capability that issues both a presigned link and an upload ticket is named for both (`CAP-15`(a)).
  const credentials: string[] = [];
  if (entry !== undefined && entry["presigned_link"] != null) credentials.push("it issues a presigned link, a bearer credential (SEC-29)");
  if (entry !== undefined && entry["file_intake"] != null) credentials.push("it issues an upload ticket, a bearer credential for the AI app's sandbox alone (SEC-29)");
  if (credentials.length > 0) return `(a), ${list(credentials)}`;
  const effects = entry !== undefined && Array.isArray(entry["side_effects"]) ? entry["side_effects"] : [];
  if (effects.includes("destructive") || entry?.["invokes_destructive"] === true) return "(b), it is destructive or invokes a destructive capability";
  return "(d), its declared surfaces give it no caller there";
}

const RECORD_LINE = /^- `([^`]+)` is off .*?: CAP-15 (\((?:a|b|d|e)\).*)$/;

/** The generated record's lines for the snapshot and matrix, keeping each kept line's letter and reason. */
function recordLines(input: SurfaceRecordInput, split: RecordSplit): string[] {
  const kept = new Map<string, string>();
  for (const line of split.lines ?? []) {
    const m = RECORD_LINE.exec(line);
    if (m !== null) kept.set(m[1]!, m[2]!);
  }
  const entries = new Map((registryEntries(input.snapshot) ?? []).map((e) => [String(e["name"]), e]));
  const departures = input.departures ?? "";
  const out: string[] = [];
  for (const [capability, off] of [...declaredOmissions(parse(input.matrix))].sort(([a], [b]) => a.localeCompare(b))) {
    if (readmeRecords(split.outside, capability) || departureRecords(departures, capability)) continue;
    const shipped = shippedClass(input.omissions ?? [], capability, off);
    out.push(`- \`${capability}\` is off ${list(off)}: CAP-15 ${shipped ?? kept.get(capability) ?? derivedClass(entries.get(capability))}.`.replace(/\.\.$/, "."));
  }
  return out;
}

/**
 * The letter and reason a package's records give a capability when they cover
 * every surface it is off: the first such record's, its reason's first letter
 * lowered unless it opens an acronym.
 */
function shippedClass(omissions: readonly SurfaceOmissionRecord[], name: string, off: readonly string[]): string | undefined {
  if (!off.every((surface) => shippedRecords(omissions, name, surface))) return undefined;
  const record = omissions.find((r) => r.capability === name && ["a", "b", "d", "e"].includes(r.class));
  if (record === undefined) return undefined;
  const why = record.why?.trim() ?? "";
  if (why === "") return `(${record.class})`;
  return `(${record.class}), ${/^[A-Z](?![A-Z])/.test(why) ? why.charAt(0).toLowerCase() + why.slice(1) : why}`;
}

/**
 * The README with its generated surface record rewritten from the snapshot
 * and matrix (`CAP-15`): the record replaces the one there, or is appended;
 * a README with no omission left to record carries none.
 */
export function writeSurfaceRecord(input: SurfaceRecordInput): string {
  const split = splitRecord(input.readme);
  const lines = recordLines(input, split);
  const outside = split.outside.split("\n");
  if (lines.length === 0) return split.lines === undefined ? input.readme : outside.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n\n+$/, "\n");
  const block = [SURFACE_RECORD_OPEN, ...lines, SURFACE_RECORD_CLOSE];
  if (split.lines !== undefined) return [...outside.slice(0, split.at), ...block, ...outside.slice(split.at)].join("\n");
  const body = input.readme.replace(/\n+$/, "");
  return `${body}${body === "" ? "" : "\n\n"}${block.join("\n")}\n`;
}

/** A departures entry (blank-line paragraph) citing `CAP-15` and naming the capability. */
function departureRecords(departures: string, name: string): boolean {
  const pattern = names(name);
  return departures.split(/\n\s*\n/).some((entry) => /CAP-15/.test(entry) && pattern.test(entry));
}

/** The first token of a segment is a method word, as a whole word or a camel/kebab/snake head. */
function restatesMethod(segment: string): boolean {
  const head = /^[a-z]+/.exec(segment)?.[0];
  if (head === undefined || !METHOD_WORDS.includes(head)) return false;
  const rest = segment.slice(head.length);
  return rest === "" || /^[A-Z_-]/.test(rest);
}

export function checkSurfaceRecord(input: SurfaceRecordInput): SurfaceRecordVerdict {
  const findings: SurfaceRecordFinding[] = [];
  const entries = registryEntries(input.snapshot) ?? [];
  const matrix = parse(input.matrix);
  const departures = input.departures ?? "";
  const nameOf = (e: Record<string, unknown>) => (typeof e["name"] === "string" ? e["name"] : "(unnamed)");

  const split = splitRecord(input.readme);
  if (split.lines !== undefined && writeSurfaceRecord(input) !== input.readme) {
    findings.push({
      capability: "(README)",
      rule: "CAP-15",
      rules: ["CAP-15", "MCP-15"],
      message: `README.md's surface record disagrees with surface-matrix.json; rewrite it with writeSurfaceRecord (@yourfriendaaron/conformance) (${cite("CAP-15")}).`,
    });
  }

  const cells = Array.isArray(matrix) ? matrix.filter(isObject) : [];
  const mcpOffered = new Map<string, boolean>();
  for (const row of cells) {
    const capability = String(row["capability"] ?? "(unnamed)");
    const mcp = row["mcp"];
    if (isObject(mcp)) mcpOffered.set(capability, mcp["offered"] === true);
    for (const [surface, cell] of Object.entries(row)) {
      if (surface === "capability" || !isObject(cell)) continue;
      if (cell["fact"] !== "declared" || cell["offered"] !== false) continue;
      if (readmeRecords(input.readme, capability) || departureRecords(departures, capability) || shippedRecords(input.omissions ?? [], capability, surface)) continue;
      findings.push({
        capability,
        rule: "CAP-15",
        rules: ["CAP-15", "MCP-15"],
        surface,
        message: `${capability}: the surfaces list leaves out ${surface} with no record. Rewrite the README's surface record with writeSurfaceRecord (@yourfriendaaron/conformance), which records it, or add a README line naming it, CAP-15 and (a), (b), (d) or (e), or a departure citing CAP-15 (${cite("CAP-15")}; ${cite("MCP-15")}).`,
      });
    }
  }

  for (const entry of entries) {
    const name = nameOf(entry);
    const offered =
      mcpOffered.get(name) ?? (Array.isArray(entry["surfaces"]) && entry["surfaces"].includes("mcp"));
    if (offered) {
      const problem = titleProblem(entry["title"], name, input.app);
      if (problem !== undefined) {
        findings.push({
          capability: name,
          rule: "MCP-04",
          rules: ["MCP-04"],
          surface: "mcp",
          message: `${name}: the title ${problem} (${cite("MCP-04")}).`,
        });
      }
    }
    const rest = entry["rest"];
    if (isObject(rest) && typeof rest["path"] === "string") {
      const method = String(rest["method"] ?? "").toUpperCase();
      const segments = rest["path"].split("/").filter((s) => s !== "" && !s.startsWith("{"));
      const bad = segments.find((s, i) => i > 0 && restatesMethod(s));
      if (bad !== undefined) {
        findings.push({
          capability: name,
          rule: "API-04",
          rules: ["API-04"],
          surface: "rest",
          message: `${name}: ${rest["path"]} has a segment "${bad}" that restates the method; name the resource or the intent (${cite("API-04")}).`,
        });
      }
      const effects = Array.isArray(entry["side_effects"]) ? entry["side_effects"] : [];
      const writes = effects.some((e) => e === "write" || e === "destructive");
      if (method === "GET" && (writes || entry["invokes_destructive"] === true)) {
        findings.push({
          capability: name,
          rule: "API-06",
          rules: ["API-06"],
          surface: "rest",
          message: `${name}: GET ${rest["path"]} binds a capability that writes; a GET never mutates (${cite("API-06")}).`,
        });
      }
    }
  }

  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok ? "Every omission is recorded and every title and route reads as the rules say." : findings.map((f) => `${f.rule}: ${f.message}`).join("\n"),
  };
}

export const surfaceRecordCheck: Check<{ surfaceOmissions?: readonly SurfaceOmissionRecord[] }> = {
  name: "checkSurfaceRecord",
  enforces: ["CAP-15", "MCP-15", "MCP-04", "API-04", "API-06"],
  description:
    "A surface omitted by the surfaces list has a README, departures or shipped package record; an mcp title is a title; a rest path does not restate its method and a GET does not write.",
  run: (app) =>
    app.snapshot === undefined || app.matrix === undefined
      ? []
      : checkSurfaceRecord({
          snapshot: app.registry,
          matrix: app.matrix,
          readme: app.readme ?? "",
          app: app.name,
          ...(app.departures === undefined ? {} : { departures: app.departures }),
          ...(app.own.surfaceOmissions === undefined ? {} : { omissions: app.own.surfaceOmissions }),
        }).findings,
};

function titleProblem(title: unknown, name: string, app: string | undefined): string | undefined {
  if (typeof title !== "string" || title.trim() === "") return "is empty";
  if (!/^\p{Lu}/u.test(title)) return `"${title}" does not start with an uppercase letter`;
  if (app !== undefined && new RegExp(`^${escape(app)}\\s*(?::|-)`, "i").test(title)) {
    return `"${title}" carries the app prefix`;
  }
  if (/^[A-Za-z][\w]*:\s/.test(title)) return `"${title}" carries a prefix`;
  if (title.toLowerCase() === name.toLowerCase()) return `"${title}" is the capability name`;
  return undefined;
}
