/**
 * Two guards over a pull request, for the ways a failing check gets answered
 * without being fixed. `bin/pr-guards.mjs` gathers the git data and runs them
 * in `ci`. The guards on how work is run are `./workflow-guards.ts`.
 *
 * - `checkSuppressions`: an added ESLint disable directive with no reason, and
 *   an added configuration comment (`/* eslint <rule>: "off" *\/`): refused
 *   outright on an `actionspace/` rule, held as a disable on any other.
 * - `checkLintConfig`: an `eslint.config.*` edit that exempts a file, and a
 *   `check-docs` exemption added with no reason.
 *
 * Both read text, not syntax. What that misses:
 * - A directive is read from every comment opener in the text, the ones
 *   inside a string or another comment included, so one inside a string
 *   literal is a finding. Whether a reason is true nothing here judges.
 * - The config guard sees literal `"actionspace/<rule>"` keys, literal
 *   severities and literal `ignores` strings. A severity or an ignore held in
 *   a variable or a spread, a recommended config narrowed by `files`, a regex
 *   literal holding a quote or comment opener, and a `${}` holding a backtick
 *   are not seen. `checkSeverityFloor` covers a demotion however it is written.
 * - A `check-docs` exemption is read as `check-docs` reads it: a top-level
 *   list item opening with a backticked path under `## Finished evidence` in
 *   `doctrine-local/departures.md`. A reason is any letter or digit after the
 *   path on that line; one on a continuation line is not read.
 */

import { cite, docPath } from "./cite.js";
import { isDirectiveText, parseDirective } from "./eslint-comments.js";
import type { Check } from "./check.js";

const GUIDE = docPath("contracts/guides/enforcement.md");

export type BypassGuard = "suppression" | "lint-config";

/** The names `pr-guards --guard` takes, in the order the guards run. */
export const GUARD_NAMES = [
  "suppressions",
  "lint-config",
  "auto-confirm",
  "supply-chain",
  "destructive-scripts",
  "agent-baseline",
  "append-only-migrations",
] as const;
export type GuardName = (typeof GUARD_NAMES)[number];

/** A guard name `pr-guards --guard` took before, with what replaces it. */
const REMOVED_GUARDS: Readonly<Record<string, string>> = {
  "deploy-triggers":
    "the guard 'deploy-triggers' was removed in 11.0.0: the core reads no CI file, so your own CI holds WF-17a. Drop the --guard flag, or keep a local copy of the old guard",
};

/**
 * The guards a run names, in running order; naming none is every guard. The
 * first two read the diff, so they run on any tree with a base;
 * `append-only-migrations` reads the changed migration files; the rest read
 * the head tree. Throws on a name that is no guard, naming the release that
 * removed one that was.
 */
export function selectGuards(named: readonly string[]): GuardName[] {
  const removed = named.find((name) => Object.hasOwn(REMOVED_GUARDS, name));
  if (removed !== undefined) throw new Error(REMOVED_GUARDS[removed]);
  const unknown = named.find((name) => !(GUARD_NAMES as readonly string[]).includes(name));
  if (unknown !== undefined) throw new Error(`no guard is named '${unknown}' (${GUARD_NAMES.join(", ")})`);
  return named.length === 0 ? [...GUARD_NAMES] : GUARD_NAMES.filter((name) => named.includes(name));
}

export interface BypassFinding {
  guard: BypassGuard;
  /** `path:line`, a path, or a short commit id. */
  where: string;
  message: string;
}

export interface BypassVerdict {
  ok: boolean;
  findings: BypassFinding[];
  report: string;
}

function verdict(label: string, findings: BypassFinding[]): BypassVerdict {
  const ok = findings.length === 0;
  const report = ok
    ? `${label}: ok`
    : [`${label}: ${findings.length} finding(s)`, ...findings.map((f) => `  ${f.where}: ${f.message}`)].join(
        "\n",
      );
  return { ok, findings, report };
}

/* ------------------------------ suppressions ------------------------------ */

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

export function isSourceFile(path: string): boolean {
  return SOURCE_FILE.test(path);
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * A path as a diff header writes it: bare, or in git's C quotes where it holds
 * a quote, a backslash or a control character, octal escapes standing for
 * the bytes of its UTF-8.
 */
function headerPath(raw: string): string {
  if (!raw.startsWith('"')) return raw.replace(/\t.*$/, "");
  const bytes: number[] = [];
  for (let i = 1; i < raw.length && raw[i] !== '"'; i++) {
    const char = raw[i] as string;
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(raw.slice(i + 1));
    if (octal !== null) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      i++;
      bytes.push(C_ESCAPES[raw[i] as string] ?? raw.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** The lines each file gains, from `git diff -U0`: path to 1-based line numbers in the new file. */
export function addedLines(diff: string): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const lines = diff.split("\n");
  let path: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.startsWith("+++ ")) {
      const target = headerPath(line.slice(4));
      path = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const removed = hunk[1] === undefined ? 1 : Number(hunk[1]);
    const start = Number(hunk[2]);
    const added = hunk[3] === undefined ? 1 : Number(hunk[3]);
    if (path !== undefined && added > 0) {
      const list = out.get(path) ?? [];
      for (let n = 0; n < added; n++) list.push(start + n);
      out.set(path, list);
    }
    // Step over the hunk body, so a content line that looks like a header is not read as one.
    let body = removed + added;
    while (body > 0 && i + 1 < lines.length) {
      i++;
      if (!(lines[i] as string).startsWith("\\")) body--;
    }
  }
  return out;
}

export interface ChangedSource {
  path: string;
  /** The file's text at the head commit. */
  head: string;
  /** 1-based numbers of the lines the pull request adds. */
  added: readonly number[];
}

/**
 * The source files a pull request adds lines to, for `checkSuppressions`:
 * `numstat` is `git diff --numstat -z --no-renames` and `diff` the `-U0` diff
 * of the same range, `read` a path's text at the head. The numstat names the
 * files, unquoted; the diff says which lines. A file the numstat counts
 * additions in (or marks binary) whose hunks the diff does not yield is
 * judged whole, so no header git writes differently hides a file.
 */
export function changedSources(numstat: string, diff: string, read: (path: string) => string | undefined): ChangedSource[] {
  const hunks = addedLines(diff);
  const out: ChangedSource[] = [];
  for (const record of numstat.split("\0")) {
    const match = /^(\d+|-)\t(?:\d+|-)\t(.+)$/s.exec(record.replace(/^\n/, ""));
    if (match === null || match[1] === "0") continue;
    const path = match[2] as string;
    if (!isSourceFile(path)) continue;
    const head = read(path);
    if (head === undefined) continue;
    out.push({ path, head, added: hunks.get(path) ?? head.split("\n").map((_, i) => i + 1) });
  }
  return out;
}

/** ESLint's line terminators: a line ends at CR, LF, CRLF, LS or PS. */
const LINE_END = /\r\n|[\r\n\u2028\u2029]/;

interface ScannedComment {
  /** 1-based lines the comment starts and ends on, in ESLint's numbering. */
  startLine: number;
  endLine: number;
  /** Offsets of the comment's first and last characters in the text. */
  start: number;
  end: number;
  value: string;
  block: boolean;
}

/**
 * The 1-based line of an offset, given the offsets each line starts at. Git's
 * diff counts LF alone as a line end, ESLint counts CR, LS and PS too: the
 * index names whose numbering the answer is in.
 */
function lineIndex(text: string, ends: RegExp): (offset: number) => number {
  const starts = [0];
  for (const match of text.matchAll(new RegExp(ends.source, "g"))) starts.push(match.index + match[0].length);
  return (offset: number): number => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((starts[mid] as number) <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

/**
 * Every comment the text may hold: each `/*` to the next `*\/` (or the end)
 * and each `//`, `<!--` and `-->` to the end of its line, wherever it stands.
 * ESLint reads the two HTML-like openers as line comments in a script (`.cjs`,
 * CommonJS), `-->` only at a line's start; every one is taken here. Strings
 * and template literals are not skipped and overlapping candidates are all
 * kept, so a directive is never hidden, at the price of reading one inside a
 * string.
 */
function scanComments(text: string): ScannedComment[] {
  const ends = new RegExp(LINE_END.source, "g");
  const lineAt = lineIndex(text, LINE_END);
  const out: ScannedComment[] = [];
  const openers = /\/\*|\/\/|<!--|-->/g;
  for (let match = openers.exec(text); match !== null; match = openers.exec(text)) {
    const i = match.index;
    const opener = match[0];
    openers.lastIndex = i + 1;
    if (opener === "/*") {
      const close = text.indexOf("*/", i + 2);
      const end = close === -1 ? text.length : close;
      out.push({ startLine: lineAt(i), endLine: lineAt(end), start: i, end, value: text.slice(i + 2, end), block: true });
    } else {
      ends.lastIndex = i;
      const stop = ends.exec(text)?.index ?? text.length;
      const value = text.slice(i + opener.length, stop);
      out.push({ startLine: lineAt(i), endLine: lineAt(i), start: i, end: stop, value, block: false });
    }
  }
  return out;
}

/**
 * A line that is a comment saying something, and no directive: the reason
 * form the guide names, read at `lines[at]`. A line opening with a bare `*`
 * is a comment only inside a block comment begun above it (`inBlock`) and
 * only where the `*`-led lines above it reach a line opening with `/*`:
 * a `/*` the scan found inside a string opens no such run.
 */
function isReasonComment(lines: readonly string[], at: number, inBlock: boolean): boolean {
  const line = lines[at];
  if (line === undefined) return false;
  const text = line.trim();
  const opener = /^(?:\/\/|\/\*|\*|\{\/\*)/.exec(text);
  if (opener === null) return false;
  if (opener[0] === "*") {
    if (!inBlock) return false;
    let up = at - 1;
    while (up >= 0 && /^\*(?!\/)/.test((lines[up] as string).trim())) up--;
    if (up < 0 || !/^\{?\/\*/.test((lines[up] as string).trim())) return false;
  }
  const rest = text.slice(opener[0].length);
  if (/eslint-(?:disable|enable)/.test(rest) || isDirectiveText(rest)) return false;
  return /\w/.test(rest);
}

/**
 * An added disable directive passes with ESLint's `-- reason` or a comment on
 * the line above. An added configuration comment naming an `actionspace/`
 * rule fails with or without one; any other is held as a disable. Comments
 * are judged, not lines: every comment whose span holds an added line, each
 * one on a line, parsed as ESLint parses it.
 */
export function checkSuppressions(files: readonly ChangedSource[]): BypassVerdict {
  const findings: BypassFinding[] = [];
  for (const file of files) {
    if (!isSourceFile(file.path)) continue;
    const lines = file.head.split(LINE_END);
    // `added` is in git's numbering, LF alone; everything else here is in ESLint's.
    const gitLineAt = lineIndex(file.head, /\n/);
    const added = new Set(file.added);
    const comments = scanComments(file.head);
    for (const comment of comments) {
      let touched = false;
      const last = gitLineAt(comment.end);
      for (let n = gitLineAt(comment.start); n <= last && !touched; n++) touched = added.has(n);
      if (!touched) continue;
      const directive = parseDirective(comment.value, comment.block);
      if (directive === undefined) continue;
      const where = `${file.path}:${comment.startLine}`;
      if (directive.namesPackRule) {
        findings.push({
          guard: "suppression",
          where,
          message: `an added eslint configuration comment changes an actionspace rule for the file. A pack rule's severity and options are set in eslint.config; a single exception is an eslint-disable-next-line with its reason (${GUIDE} "Disables"; ${cite("WF-19")}).`,
        });
        continue;
      }
      const above = comment.startLine - 1;
      const inBlock = comments.some((c) => c.block && c.startLine < above && c.endLine >= above);
      // A multi-line block comment ending on the line above is a reason too, as `require-disable-reason`'s `reasonEndsOn` reads it.
      // The scan also reads comment-shaped text inside strings, so this guard can excuse what the lint rule, which reads only
      // real comments over the whole tree, still refuses: the lint rule is the authority on a reason.
      const endsAbove = comments.some(
        (c) =>
          c.endLine === above &&
          !isDirectiveText(c.value) &&
          /\w/.test(c.value) &&
          /^(?:\{)?\/\*/.test((lines[c.startLine - 1] ?? "").trim()),
      );
      if (directive.described || isReasonComment(lines, above - 1, inBlock) || endsAbove) continue;
      findings.push({
        guard: "suppression",
        where,
        message:
          directive.kind === "config"
            ? `an added eslint configuration comment turns a rule off for the file and carries no reason. Fix what the rule reports; where the rule truly does not apply, put the justification in a comment on the line above (${GUIDE} "Disables"; ${cite("WF-19")}).`
            : `an added eslint-disable directive carries no reason. Fix what the rule reports; where the rule truly does not apply, put the justification in a comment on the line above (${GUIDE} "Disables"; ${cite("WF-19")}).`,
      });
    }
  }
  return verdict("suppressions", findings);
}

/* ------------------------------- lint config ------------------------------ */

export function isLintConfig(path: string): boolean {
  return /(?:^|\/)eslint\.config\.[cm]?[jt]s$/.test(path);
}

const DEPARTURES = "doctrine-local/departures.md";

/** A file `checkLintConfig` compares with its base. */
export function isGuardedConfig(path: string): boolean {
  return isLintConfig(path) || path === DEPARTURES;
}

export interface ChangedConfig {
  path: string;
  /** Text at the merge base; absent for an added file. */
  base?: string | undefined;
  /** Text at the head commit; absent for a deleted file. */
  head?: string | undefined;
}

interface Views {
  /** Comments blanked. */
  code: string;
  /** Comments and string interiors blanked: brackets and quotes only where they are syntax. */
  shape: string;
  /** 1-based lines holding comment text. */
  commented: Set<number>;
  lineOf(index: number): number;
}

function views(text: string): Views {
  const code = text.split("");
  const shape = text.split("");
  const commented = new Set<number>();
  let line = 1;
  let i = 0;
  const blank = (arr: string[], at: number): void => {
    if (arr[at] !== "\n") arr[at] = " ";
  };
  while (i < text.length) {
    const ch = text[i] as string;
    const next = text[i + 1];
    if (ch === "/" && (next === "/" || next === "*")) {
      const end = next === "/" ? text.indexOf("\n", i) : text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : next === "/" ? end : end + 2;
      for (; i < stop; i++) {
        if (text[i] === "\n") line++;
        else if (/\w/.test(text[i] as string)) commented.add(line);
        blank(code, i);
        blank(shape, i);
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i++;
      while (i < text.length && text[i] !== ch && (ch === "`" || text[i] !== "\n")) {
        if (text[i] === "\\" && i + 1 < text.length) blank(shape, i++);
        if (text[i] === "\n") line++;
        blank(shape, i++);
      }
      i++;
      continue;
    }
    if (ch === "\n") line++;
    i++;
  }
  const starts = [0];
  for (let at = 0; at < text.length; at++) if (text[at] === "\n") starts.push(at + 1);
  const lineOf = (index: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((starts[mid] as number) <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  return { code: code.join(""), shape: shape.join(""), commented, lineOf };
}

/** The index of the bracket closing the one at `open`, or -1. */
function closing(shape: string, open: number): number {
  let depth = 0;
  for (let i = open; i < shape.length; i++) {
    const ch = shape[i];
    if (ch === "[" || ch === "{" || ch === "(") depth++;
    else if (ch === "]" || ch === "}" || ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface ConfigFact {
  /** What is compared between base and head. */
  key: string;
  line: number;
  /** A comment sits where the guide puts the reason. */
  reasoned: boolean;
}

interface ConfigFacts {
  demotions: ConfigFact[];
  ignores: ConfigFact[];
  options: ConfigFact[];
  recommended: boolean;
  plugin: boolean;
}

function configFacts(text: string): ConfigFacts {
  const v = views(text);
  const demotions: ConfigFact[] = [];
  const options: ConfigFact[] = [];
  const ignores: ConfigFact[] = [];

  const setting = /(["'`])actionspace\/([\w-]+)\1\s*:\s*/g;
  for (let m = setting.exec(v.code); m; m = setting.exec(v.code)) {
    const rule = m[2] as string;
    const at = m.index + m[0].length;
    const line = v.lineOf(m.index);
    const rest = v.code.slice(at);
    const severity = /^(?:\[\s*)?(?:["'`](off|warn)["'`]|([01])(?!\w))/.exec(rest);
    if (severity) {
      const sev = severity[1] ?? severity[2];
      demotions.push({ key: `${rule}=${sev}`, line, reasoned: false });
      // A warn with options beside it still owes the options their reason
      // when the id is exempt (`WF-19a`), so the options fact below is
      // recorded too; off takes no options.
      if (sev === "off" || sev === "0") continue;
    }
    if (v.shape[at] !== "[") continue;
    const end = closing(v.shape, at);
    if (end === -1) continue;
    let depth = 0;
    let hasOptions = false;
    for (let i = at; i < end; i++) {
      const ch = v.shape[i];
      if (ch === "[" || ch === "{" || ch === "(") depth++;
      else if (ch === "]" || ch === "}" || ch === ")") depth--;
      else if (ch === "," && depth === 1 && /\S/.test(v.shape.slice(i + 1, end))) hasOptions = true;
    }
    if (!hasOptions) continue;
    let reasoned = v.commented.has(line - 1);
    for (let l = line; l <= v.lineOf(end); l++) reasoned ||= v.commented.has(l);
    options.push({ key: `${rule}:${v.code.slice(at, end + 1).replace(/\s+/g, "")}`, line, reasoned });
  }

  const list = /\b(?:ignores\s*:|globalIgnores\s*\()\s*\[/g;
  for (let m = list.exec(v.shape); m; m = list.exec(v.shape)) {
    const open = m.index + m[0].length - 1;
    const end = closing(v.shape, open);
    if (end === -1) continue;
    const keyLine = v.lineOf(m.index);
    const keyReasoned = v.commented.has(keyLine) || v.commented.has(keyLine - 1);
    const entry = /(["'`])( *)\1/g;
    const slice = v.shape.slice(open, end);
    for (let s = entry.exec(slice); s; s = entry.exec(slice)) {
      const start = open + s.index;
      const line = v.lineOf(start);
      ignores.push({
        key: text.slice(start + 1, start + 1 + (s[2] as string).length),
        line,
        reasoned: keyReasoned || v.commented.has(line) || v.commented.has(line - 1),
      });
    }
  }

  return {
    demotions,
    ignores,
    options,
    recommended: /\bconfigs\s*\.\s*recommended\b/.test(v.code),
    plugin: /["'`][^"'`\n]*conformance\/eslint["'`]/.test(v.code),
  };
}

/** The paths `check-docs` skips its position check for, as the departures file declares them. */
function exemptionFacts(text: string): ConfigFact[] {
  const facts: ConfigFact[] = [];
  let fence: string | undefined;
  let comment = false;
  let inSection = false;
  text.split("\n").forEach((source, index) => {
    let raw = source;
    if (comment) {
      const end = raw.indexOf("-->");
      if (end < 0) return;
      raw = raw.slice(end + 3);
      comment = false;
    }
    const marker = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1]?.[0];
    if (marker !== undefined) {
      if (fence === undefined) fence = marker;
      else if (fence === marker) fence = undefined;
      return;
    }
    if (fence !== undefined) return;
    raw = raw.replace(/<!--.*?-->/g, "");
    const open = raw.indexOf("<!--");
    if (open >= 0) {
      raw = raw.slice(0, open);
      comment = true;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw);
    if (heading) {
      const level = (heading[1] as string).length;
      if (level <= 2) {
        inSection =
          level === 2 && (heading[2] as string).replace(/[`*_]/g, "").replace(/\s+/g, " ").trim().toLowerCase() === "finished evidence";
      }
      return;
    }
    const item = inSection ? /^[-*+]\s+`([^`]+)`(.*)$/.exec(raw) : null;
    if (!item) return;
    facts.push({ key: item[1] as string, line: index + 1, reasoned: /[\p{L}\p{N}]/u.test(item[2] as string) });
  });
  return facts;
}

/** The head facts with no counterpart in the base, matched by key and count. */
function added(base: readonly ConfigFact[], head: readonly ConfigFact[]): ConfigFact[] {
  const budget = new Map<string, number>();
  for (const fact of base) budget.set(fact.key, (budget.get(fact.key) ?? 0) + 1);
  return head.filter((fact) => {
    const left = budget.get(fact.key) ?? 0;
    if (left > 0) budget.set(fact.key, left - 1);
    return left === 0;
  });
}

/**
 * Compares each changed lint config with its base: a pack rule set below
 * `error`, an `ignores` entry or a rule option added with no comment beside
 * it, and the recommended config or the plugin import removed are findings.
 * In `doctrine-local/departures.md`, a `check-docs` exemption added with no
 * reason after its path is a finding. A rule id in `warnFirst` (`warnFirstIds`,
 * `WF-19a`) may be set to warn; off stays a finding.
 */
export function checkLintConfig(files: readonly ChangedConfig[], warnFirst: ReadonlySet<string> = new Set()): BypassVerdict {
  const findings: BypassFinding[] = [];
  const turningOn = `${GUIDE} "Turning the pack on"; ${cite("WF-19")}`;
  for (const file of files) {
    if (file.path === DEPARTURES) {
      for (const fact of added(exemptionFacts(file.base ?? ""), exemptionFacts(file.head ?? ""))) {
        if (fact.reasoned) continue;
        findings.push({
          guard: "lint-config",
          where: `${file.path}:${fact.line}`,
          message: `the finished-evidence entry "${fact.key}" is added with no reason. check-docs reads no position there: say why after the path, on its line (${GUIDE} "Disables"; ${cite("WF-19")}).`,
        });
      }
      continue;
    }
    if (!isLintConfig(file.path)) continue;
    const base = configFacts(file.base ?? "");
    const head = configFacts(file.head ?? "");
    const push = (line: number | undefined, message: string): void => {
      findings.push({
        guard: "lint-config",
        where: line === undefined ? file.path : `${file.path}:${line}`,
        message,
      });
    };

    for (const fact of added(base.demotions, head.demotions)) {
      const [rule, severity] = fact.key.split("=");
      if ((severity === "warn" || severity === "1") && warnFirst.has(`actionspace/${rule}`)) continue;
      push(
        fact.line,
        `actionspace/${rule} is set to ${severity}. Every pack rule is error: fix what it reports, or pass the rule an option with its reason (${turningOn}).`,
      );
    }
    for (const fact of added(base.ignores, head.ignores)) {
      if (fact.reasoned) continue;
      push(
        fact.line,
        `the ignores entry "${fact.key}" is added with no reason. An ignored path is invisible to every rule: say why in a comment beside it (${turningOn}).`,
      );
    }
    for (const fact of added(base.options, head.options)) {
      if (fact.reasoned) continue;
      push(
        fact.line,
        `actionspace/${fact.key.slice(0, fact.key.indexOf(":"))} gains options with no reason. An option carries its reason in a comment beside it (${turningOn}).`,
      );
    }
    if (base.recommended && !head.recommended) {
      push(undefined, `the pack's recommended config is no longer applied (${turningOn}).`);
    }
    if (base.plugin && !head.plugin) {
      push(undefined, `the conformance plugin is no longer imported (${turningOn}).`);
    }
  }
  return verdict("lint config", findings);
}

export const suppressionsCheck: Check = {
  name: "checkSuppressions",
  enforces: ["WF-19"],
  gates: ["packages/conformance/bin/pr-guards.mjs"],
  description: "A pull request adds no ESLint disable directive without a reason.",
};

export const lintConfigCheck: Check = {
  name: "checkLintConfig",
  enforces: ["WF-19"],
  gates: ["packages/conformance/bin/pr-guards.mjs"],
  description: "A pull request's lint config edit exempts no file and lowers no rule without a comment.",
};

