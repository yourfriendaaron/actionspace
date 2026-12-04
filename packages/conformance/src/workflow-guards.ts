/**
 * Five guards over a pull request for rules about how work is run, beside
 * the bypass guards of `./bypass.ts`. `bin/pr-guards.mjs` gathers the git data
 * and runs them in `ci`.
 *
 * - `checkAutoConfirm`: a script that answers a confirmation prompt for the
 *   human (`WF-03a`).
 * - `checkSupplyChainConfig`: no release-age floor (`SEC-19b`).
 * - `checkDestructiveScripts`: a destructive script that runs a command
 *   before the safety wrapper (`DATA-15`).
 * - `checkAgentBaseline`: tracked harness settings that turn the sandbox off
 *   or open egress to a wildcard, and a script install that is not frozen
 *   (`SEC-28a`, `SEC-28b`, `SEC-28d`).
 * - `checkMigrationsAppendOnly`: a merged migration that is edited, renamed
 *   or deleted, a down migration, a new migration that sorts before a merged
 *   one (`DATA-04`), and a file in a migrations directory that is not SQL
 *   (`DATA-03`).
 *
 * No guard reads an adopter's CI files: a forge-neutral core cannot read
 * every forge's format, and the adopter's own CI holds what a rule asks of
 * it (`SCOPE-07`). The last guard reads the pull request's changed migration
 * files; the other four read the head tree: the root `scripts/`,
 * `apps/<app>/scripts/` and every `.claude/settings.json`, never Markdown,
 * and the supply-chain guard reads `pnpm-workspace.yaml`. A command is read
 * from a shell script's lines, continuations joined, outside comments,
 * here-document bodies and quoted strings other than a `-c` argument or a
 * `$(...)`; a JavaScript or Python source is read only by
 * `checkDestructiveScripts`. Each is a partial check, and the rest of each
 * rule binds as written. What they miss:
 * - An auto-confirm is a piped, here-string or here-document `y` or `yes`,
 *   `expect` in any form, or one of `AUTO_CONFIRM_FLAGS`; handed to a
 *   destructive script or the safety wrapper, `-y`, `-f` and `--force` too,
 *   though never the flags of the command the wrapper wraps. A package installer's own "proceed?" is not a
 *   confirmation this guard holds, so `apt-get install -y` passes. A tool's
 *   own spelling of the flag, an answer fed from a file and an environment
 *   variable that silences a prompt are not seen.
 * - The wrapper is recognised by name, as the first word of the first
 *   command, after `exec`, `await` or a path. A preamble is passed over: the
 *   shebang, comments, `set`, `cd`, `.` and `source`, imports, function
 *   definitions, and an assignment of a value that runs nothing. So a
 *   sourced file or a function body that acts first is not seen, nor is a
 *   destructive script under another name or directory, and nothing reads
 *   that the wrapper makes the dry run and prompts (`DATA-16`).
 * - The floor is read as a number above zero: its size, a
 *   `minimumReleaseAgeExclude` entry and a Renovate floor are not.
 * - The baseline is read only where the repository states it. Settings held
 *   at the managed layer, an egress entry's reason, giver and date, a
 *   permission rule that lets a command reach any host (`Bash(curl:*)`), a
 *   credential (`SEC-28c`) and a consumed server's hash (`SEC-28f`) are not
 *   read. An install is `pnpm`, `npm`, `yarn` or `bun` followed by `install`;
 *   `add`, `dlx`, `npx` and a bare `yarn` are not seen. The one global install
 *   passed, `npm install -g` of corepack or pnpm at an exact version, holds
 *   only with `npm` the command's first word — no assignment, `env` or other
 *   prefix before it — and is read by its words alone: whether it runs in a
 *   container is not read. A registry set by a variable
 *   (`npm_config_registry`, `pnpm_config_registry`, `COREPACK_NPM_REGISTRY`) is
 *   refused where a shell script states it. A CI file, a Dockerfile and a committed `.npmrc` are
 *   not read, so their installs, `RUN`, `ENV` and `registry=` lines are not
 *   seen.
 * - A migration is a `.sql` file directly inside a directory named
 *   `migrations`, `role-split.sql` apart; one kept elsewhere is not seen, nor
 *   is one under a `test`, `tests`, `fixtures` or `examples` directory. A
 *   merged migration is one the merge base holds, so a rewrite of history
 *   that moves the merge base is not seen. A change of mode alone is no
 *   edit, and a file that leaves one migrations directory for another under
 *   the same name with the same content is a move. A down migration is
 *   recognised by its file name (`*.down.sql`, `*_rollback.sql`,
 *   `U<n>__*.sql`), a `down/` directory, or the `Down` marker comment of a
 *   migration tool; one under another name or marker is not seen.
 */

import { cite } from "./cite.js";
import { MIGRATIONS_PATH, isMigrationFile, isMigrationsPath } from "./migration-files.js";
import { notSqlMigration } from "./migrations.js";
import type { Check } from "./check.js";

export type WorkflowGuard =
  | "auto-confirm"
  | "supply-chain"
  | "destructive-scripts"
  | "agent-baseline"
  | "append-only-migrations";

export interface GuardFinding {
  guard: WorkflowGuard;
  /** `path:line`, a path, or a short commit id. */
  where: string;
  message: string;
}

export interface GuardVerdict {
  ok: boolean;
  findings: GuardFinding[];
  report: string;
}

function verdict(label: string, findings: GuardFinding[], note = "ok"): GuardVerdict {
  const ok = findings.length === 0;
  const report = ok
    ? `${label}: ${note}`
    : [`${label}: ${findings.length} finding(s)`, ...findings.map((f) => `  ${f.where}: ${f.message}`)].join("\n");
  return { ok, findings, report };
}

/** A file of the head tree, with its text. */
export interface TreeFile {
  path: string;
  text: string;
  /** The tree holds it with the executable bit. */
  executable?: boolean;
}

const SCRIPT = /^(?:apps\/[^/]+\/)?scripts\/.+/;
const SETTINGS = /(?:^|\/)\.claude\/settings\.json$/;
const MARKDOWN = /\.mdx?$/i;

/** A path of the head tree the harness settings checks read. */
export function isHarnessSettings(path: string): boolean {
  return SETTINGS.test(path);
}

/** A path the tree guards read. */
export function isWorkflowGuardPath(path: string): boolean {
  if (MARKDOWN.test(path)) return false;
  return SCRIPT.test(path) || SETTINGS.test(path);
}

const baseName = (path: string): string => path.replace(/^.*\//, "");

/** The line with a `#` comment removed, where the `#` is outside quotes and opens a word. */
function uncomment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1] as string))) return line.slice(0, i);
  }
  return line;
}

/* ------------------------------ reading shell ----------------------------- */

interface Command {
  words: string[];
  /** The word was written in quotes. */
  quoted: boolean[];
  /** 1-based line of its first word. */
  line: number;
  /** Its output is piped into the next command. */
  piped: boolean;
}

/** The index after the `)` closing the `$(` whose body opens at `from`. */
function substitutionEnd(text: string, from: number): number {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === "\\") i++;
    else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      i = end === -1 ? text.length : end;
    } else if (ch === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === "$" && text[i + 1] === "(") i = substitutionEnd(text, i + 2) - 1;
      }
    } else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i + 1;
  }
  return text.length;
}

interface ShellOptions {
  /** Also return the commands inside `$(...)`, backticks and a `-c` string. */
  inner: boolean;
}

/**
 * The commands of a shell text, in order: split at `;`, `&`, `|`, a newline
 * and a parenthesis, continuation lines joined, comments dropped, quotes
 * removed from each word. A `$(...)` stays in its word as written.
 */
function shellCommands(text: string, firstLine: number, options: ShellOptions): Command[] {
  const out: Command[] = [];
  let words: string[] = [];
  let quoted: boolean[] = [];
  let word = "";
  let open = false;
  let wordQuoted = false;
  let line = firstLine;
  let start = firstLine;
  const begin = (): void => {
    if (!open && words.length === 0) start = line;
    open = true;
  };
  const endWord = (): void => {
    if (open) {
      words.push(word);
      quoted.push(wordQuoted);
    }
    word = "";
    open = false;
    wordQuoted = false;
  };
  const endCommand = (piped: boolean): void => {
    endWord();
    if (words.length > 0) {
      out.push({ words, quoted, line: start, piped });
      if (options.inner) {
        words.forEach((value, i) => {
          if (i > 0 && quoted[i] === true && /^-[a-z]*c$/.test(words[i - 1] as string)) out.push(...shellCommands(value, start, options));
        });
      }
    }
    words = [];
    quoted = [];
  };
  const substitute = (i: number): number => {
    const end = substitutionEnd(text, i + 2);
    const body = text.slice(i + 2, Math.max(i + 2, end - 1));
    if (options.inner) out.push(...shellCommands(body, line, options));
    word += text.slice(i, end);
    line += body.split("\n").length - 1;
    return end - 1;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    const next = text[i + 1];
    if (ch === "\\") {
      if (next === "\n") line++;
      else if (next !== undefined) {
        begin();
        word += next;
      }
      i++;
    } else if (ch === "'") {
      begin();
      wordQuoted = true;
      const end = text.indexOf("'", i + 1);
      const body = text.slice(i + 1, end === -1 ? text.length : end);
      word += body;
      line += body.split("\n").length - 1;
      i = end === -1 ? text.length : end;
    } else if (ch === '"') {
      begin();
      wordQuoted = true;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        const inner = text[i] as string;
        if (inner === "\\" && i + 1 < text.length) {
          if (text[i + 1] === "\n") line++;
          else word += text[i + 1];
          i++;
        } else if (inner === "$" && text[i + 1] === "(") i = substitute(i);
        else {
          if (inner === "\n") line++;
          word += inner;
        }
      }
    } else if (ch === "$" && next === "(") {
      begin();
      i = substitute(i);
    } else if (ch === "`") {
      begin();
      const end = text.indexOf("`", i + 1);
      const stop = end === -1 ? text.length : end;
      const body = text.slice(i + 1, stop);
      if (options.inner) out.push(...shellCommands(body, line, options));
      word += text.slice(i, stop + 1);
      line += body.split("\n").length - 1;
      i = stop;
    } else if (ch === "#" && !open) {
      const end = text.indexOf("\n", i);
      i = (end === -1 ? text.length : end) - 1;
    } else if (ch === " " || ch === "\t" || ch === "\r") endWord();
    else if (ch === "\n") {
      endCommand(false);
      line++;
    } else if (ch === ";" || ch === "(" || ch === ")") endCommand(false);
    else if (ch === "&") {
      if (next === "&") i++;
      if (next !== "&" && /[<>]$/.test(word)) word += ch;
      else if (next !== "&" && text[i - 1] === "|") continue;
      else endCommand(false);
    } else if (ch === "|") {
      if (next === "|") {
        i++;
        endCommand(false);
      } else endCommand(true);
    } else {
      begin();
      word += ch;
    }
  }
  endCommand(false);
  return out;
}

const PREFIX = new Set(["sudo", "exec", "command", "env", "time", "nohup", "if", "elif", "while", "until", "then", "else", "do", "!"]);
const isAssignment = (word: string): boolean => /^[A-Za-z_]\w*=/.test(word);

/** A word `env` sets in its program's environment: any name but an empty one, such as `PNPM_CONFIG_//npm.pkg.github.com/:_authToken=...`. */
const isEnvAssignment = (word: string): boolean => /^[^=\s-][^=\s]*=/.test(word);

/** The command's words from the program it runs: past assignments (after `env`, of any name), shell keywords, `sudo`, `exec` and `timeout <n>`. */
function program(command: Command): string[] {
  let at = 0;
  let env = false;
  while (at < command.words.length) {
    const word = command.words[at] as string;
    if (isAssignment(word) || (env && isEnvAssignment(word)) || PREFIX.has(word)) {
      if (word === "env") env = true;
      at++;
    } else if (word === "timeout") at += 2;
    else break;
  }
  return command.words.slice(at);
}

interface HereDocument {
  /** 1-based line of the command the document feeds. */
  line: number;
  body: string[];
}

/** The text with each here-document's body blanked, and the documents. */
function withoutHereDocuments(text: string): { text: string; documents: HereDocument[] } {
  const lines = text.split("\n");
  const documents: HereDocument[] = [];
  for (let i = 0; i < lines.length; i++) {
    const opener = /<<(-?)\s*(["']?)([A-Za-z_]\w*)\2/.exec(uncomment(lines[i] as string).replace(/<<</g, "   "));
    if (!opener) continue;
    const ends = (line: string): boolean => (opener[1] === "-" ? line.trim() : line) === opener[3];
    const close = lines.findIndex((line, at) => at > i && ends(line));
    if (close === -1) continue;
    documents.push({ line: i + 1, body: lines.slice(i + 1, close) });
    for (let at = i + 1; at <= close; at++) lines[at] = "";
    i = close;
  }
  return { text: lines.join("\n"), documents };
}

type ScriptKind = "shell" | "javascript" | "python" | "expect" | "other";

function scriptKind(file: TreeFile): ScriptKind {
  const name = baseName(file.path);
  const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(file.text);
  const interpreter = shebang ? baseName(shebang[1] === undefined ? "" : /\/env$/.test(shebang[1]) ? (shebang[2] ?? "") : shebang[1]) : "";
  if (/\.exp$/.test(name) || interpreter === "expect") return "expect";
  if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(name) || /^(?:node|bun|deno|tsx)$/.test(interpreter)) return "javascript";
  if (/\.py$/.test(name) || /^python/.test(interpreter)) return "python";
  if (/\.(?:sh|bash|zsh|ksh|conf)$/.test(name) || /^(?:sh|bash|zsh|ksh|dash)$/.test(interpreter)) return "shell";
  return name.includes(".") ? "other" : "shell";
}

interface Commands {
  commands: Command[];
  documents: HereDocument[];
}

const isShellScript = (file: TreeFile): boolean => SCRIPT.test(file.path) && scriptKind(file) === "shell";

/** The commands a shell script under a guarded `scripts/` directory runs; none for any other file. */
function commandsOf(file: TreeFile): Commands {
  if (!isShellScript(file)) return { commands: [], documents: [] };
  const plain = withoutHereDocuments(file.text);
  return { commands: shellCommands(plain.text, 1, { inner: true }), documents: plain.documents };
}

/* --------------------------- destructive scripts -------------------------- */

/** The names a destructive script's first command is read for. */
export const DEFAULT_DESTRUCTIVE_WRAPPERS: readonly string[] = ["safety-wrapper", "safetyWrapper", "safety_wrapper"];

const DESTRUCTIVE = /^(?:wipe|delete|backfill|migrate-data)-/;
const SCRIPT_EXTENSION = /\.(?:sh|bash|zsh|ksh|[cm]?[jt]s|[jt]sx|py|rb|pl)$/;

export interface DestructiveScriptOptions {
  /** The safety wrapper's names in this repository: a script's file name or a function. */
  wrappers?: readonly string[];
}

const wrapperNames = (options: DestructiveScriptOptions): readonly string[] =>
  options.wrappers !== undefined && options.wrappers.length > 0 ? options.wrappers : DEFAULT_DESTRUCTIVE_WRAPPERS;

/** A destructive script by name: a known script extension, the executable bit, or a shebang. */
function isDestructiveScript(file: TreeFile): boolean {
  const name = baseName(file.path);
  if (!SCRIPT.test(file.path) || !DESTRUCTIVE.test(name)) return false;
  return SCRIPT_EXTENSION.test(name) || (!name.includes(".") && (file.executable === true || file.text.startsWith("#!")));
}

interface FirstCommand {
  /** The first command is a wrapper call. */
  wrapped: boolean;
  line: number;
}

const RUNS = /\$\(|`/;

function firstShellCommand(text: string, wrappers: readonly string[]): FirstCommand | undefined {
  const lines = withoutHereDocuments(text).text.split("\n");
  // A function definition's body is not a command the script runs here.
  let inFunction = false;
  for (let i = 0; i < lines.length; i++) {
    const line = uncomment(lines[i] as string).trim();
    if (inFunction) {
      if (line.startsWith("}")) inFunction = false;
      lines[i] = "";
    } else if (/^(?:function\s+[\w-]+\s*(?:\(\s*\))?|[\w-]+\s*\(\s*\))\s*(?:\{.*)?$/.test(line)) {
      inFunction = !/\{.*\}$/.test(line);
      lines[i] = "";
    }
  }
  for (const command of shellCommands(lines.join("\n"), 1, { inner: false })) {
    const words = command.words.filter((word) => !/^(?:export|readonly|local)$/.test(word));
    if (words.every(isAssignment) && !words.some((word) => RUNS.test(word))) continue;
    if (["set", ".", "source", "cd"].includes(words[0] as string)) continue;
    let at = 0;
    while (at < words.length && isAssignment(words[at] as string) && !RUNS.test(words[at] as string)) at++;
    if (words[at] === "exec") at++;
    return { wrapped: wrappers.includes(baseName(words[at] ?? "")), line: command.line };
  }
  return undefined;
}

/** Each line with JavaScript comments blanked, outside a one-line string. */
function withoutScriptComments(text: string): string[] {
  let block = false;
  return text.split("\n").map((line) => {
    let out = "";
    let quote: string | undefined;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i] as string;
      if (block) {
        if (ch === "*" && line[i + 1] === "/") {
          block = false;
          i++;
        }
        continue;
      }
      if (quote !== undefined) {
        if (ch === "\\") out += line[++i] ?? "";
        else if (ch === quote) quote = undefined;
        out += ch === "\\" ? "" : ch;
        continue;
      }
      if (ch === "/" && line[i + 1] === "/") break;
      if (ch === "/" && line[i + 1] === "*") {
        block = true;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      out += ch;
    }
    return out;
  });
}

const LITERAL = String.raw`(?:-?\d[\d_.]*|true|false|null|undefined|None|True|False|"[^"$]*"|'[^'$]*'|\x60[^\x60$]*\x60)`;
const SCRIPT_CONSTANT = new RegExp(
  String.raw`^(?:const|let|var)\s+(?:[\w$]+|[[{][^=]*[\]}])\s*=\s*(?:${LITERAL}|process\.argv(?:\[\d+\]|\.slice\(\d*\))?|require\(\s*["'][^"']+["']\s*\))\s*;?$`,
);
const PYTHON_CONSTANT = new RegExp(String.raw`^[A-Za-z_]\w*\s*=\s*(?:${LITERAL}|sys\.argv(?:\[[\d:]+\])?)$`);

function called(line: string, wrappers: readonly string[]): boolean {
  const call = /^(?:await\s+)?((?:[\w$]+\.)*)([\w$]+)\s*\(/.exec(line);
  return call !== null && wrappers.includes(call[2] as string);
}

function firstScriptCommand(text: string, wrappers: readonly string[]): FirstCommand | undefined {
  const lines = withoutScriptComments(text);
  let importing = false;
  let depth = 0;
  let inFunction = false;
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] as string).trim();
    if (line === "" || (i === 0 && line.startsWith("#!"))) continue;
    if (inFunction) {
      depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
      inFunction = depth > 0;
      continue;
    }
    if (importing || /^import\b/.test(line)) {
      // The statement ends at its module specifier.
      importing = !/["'`]\s*(?:with\s*\{[^}]*\}\s*)?;?$/.test(line);
      continue;
    }
    if (/^(?:"use strict"|'use strict')\s*;?$/.test(line) || SCRIPT_CONSTANT.test(line)) continue;
    if (/^(?:export\s+)?(?:async\s+)?function\b/.test(line)) {
      depth = (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
      inFunction = depth > 0 || !line.includes("{");
      continue;
    }
    return { wrapped: called(line, wrappers), line: i + 1 };
  }
  return undefined;
}

function firstPythonCommand(text: string, wrappers: readonly string[]): FirstCommand | undefined {
  const lines = text.split("\n");
  let docstring: string | undefined;
  let importing = false;
  let inFunction = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] as string;
    if (docstring !== undefined) {
      if (raw.includes(docstring)) docstring = undefined;
      continue;
    }
    const line = uncomment(raw).trim();
    if (line === "" || (i === 0 && raw.startsWith("#!"))) continue;
    if (inFunction) {
      if (/^\s/.test(raw)) continue;
      inFunction = false;
    }
    const quotes = /^[rbu]*("""|''')/i.exec(line);
    if (quotes) {
      if (!line.slice(quotes[0].length).includes(quotes[1] as string)) docstring = quotes[1];
      continue;
    }
    if (importing) {
      importing = !line.includes(")");
      continue;
    }
    if (/^(?:import\s|from\s+\S+\s+import\b)/.test(line)) {
      importing = line.includes("(") && !line.includes(")");
      continue;
    }
    if (/^(?:async\s+)?def\s|^class\s|^@/.test(line)) {
      inFunction = !line.startsWith("@");
      continue;
    }
    if (PYTHON_CONSTANT.test(line) || /^if\s+__name__\s*==/.test(line)) continue;
    return { wrapped: called(line, wrappers), line: i + 1 };
  }
  return undefined;
}

/** A `wipe-*`, `delete-*`, `backfill-*` or `migrate-data-*` script calls the safety wrapper before any other command. */
export function checkDestructiveScripts(files: readonly TreeFile[], options: DestructiveScriptOptions = {}): GuardVerdict {
  const wrappers = wrapperNames(options);
  const findings: GuardFinding[] = [];
  for (const file of files) {
    if (!isDestructiveScript(file)) continue;
    const kind = scriptKind(file);
    const first =
      kind === "javascript"
        ? firstScriptCommand(file.text, wrappers)
        : kind === "python"
          ? firstPythonCommand(file.text, wrappers)
          : firstShellCommand(file.text, wrappers);
    if (first?.wrapped === true) continue;
    findings.push({
      guard: "destructive-scripts",
      where: first === undefined ? file.path : `${file.path}:${first.line}`,
      message: `the destructive script does not call the safety wrapper (${wrappers.join(", ")}) before any other command. It runs through the wrapper, which makes the dry run, prints what will change and prompts before production: make the wrapper the first word of its first command, or name this repository's wrapper with \`pr-guards --destructive-wrapper\` (${cite("DATA-15")}).`,
    });
  }
  return verdict("destructive scripts", findings);
}

/* ------------------------------ auto-confirm ------------------------------ */

/** The flags read as answering a confirmation prompt, on any command but a package installer's. */
export const AUTO_CONFIRM_FLAGS: readonly string[] = [
  "--yes",
  "--assume-yes",
  "--auto-approve",
  "-auto-approve",
  "--no-input",
  "--non-interactive",
  "--confirm",
];
/** The further flags read as an answer on a command that names a destructive script or the safety wrapper. */
export const DESTRUCTIVE_CONFIRM_FLAGS: readonly string[] = ["-y", "-f", "--force"];

const INSTALLERS = new Set(["apt-get", "apt", "dnf", "apk", "brew", "npx"]);
const ANSWER = /^(?:y|yes)(?:\\n)?$/i;

const flagOf = (word: string): string => word.replace(/=.*$/s, "");

function isInstaller(words: readonly string[]): boolean {
  const tool = baseName(words[0] ?? "");
  if (INSTALLERS.has(tool)) return true;
  return tool === "pnpm" && words.slice(1).find((word) => !word.startsWith("-")) === "dlx";
}

export interface AutoConfirmOptions {
  /** The safety wrapper's names in this repository. */
  wrappers?: readonly string[];
}

/**
 * No shell script pipes an answer into a command, feeds one by
 * here-string or here-document, runs `expect`, or passes a confirm flag. A
 * package installer's `--yes` is not held; on a command that names a
 * destructive script or the safety wrapper, `-y`, `-f` and `--force` are.
 */
export function checkAutoConfirm(files: readonly TreeFile[], options: AutoConfirmOptions = {}): GuardVerdict {
  const wrappers = wrapperNames(options);
  const findings: GuardFinding[] = [];
  const push = (where: string, what: string): void => {
    findings.push({
      guard: "auto-confirm",
      where,
      message: `the file ${what}. A confirmation prompt is answered by the human it asks: run the command so that it prompts (${cite("WF-03a")}).`,
    });
  };
  for (const file of files) {
    if (SCRIPT.test(file.path) && scriptKind(file) === "expect") {
      push(file.path, "is an expect script");
      continue;
    }
    const { commands, documents } = commandsOf(file);
    for (const document of documents) {
      const answers = document.body.map((line) => line.trim()).filter(Boolean);
      if (answers.length > 0 && answers.every((line) => ANSWER.test(line))) push(`${file.path}:${document.line}`, "feeds a command its confirmation from a here-document");
    }
    // A script that defines its own `expect` calls that, not the tool.
    const ownExpect = /^\s*(?:function\s+expect\b|expect\s*\(\s*\))/m.test(file.text);
    const seen = new Set<number>();
    const find = (command: Command): string | undefined => {
      const words = program(command);
      const tool = baseName(words[0] ?? "");
      if (command.piped && tool === "yes") return "pipes `yes` into a command";
      // A script reading its own arguments compares a flag; it passes none.
      if (["case", "[", "[[", "test"].includes(tool)) return undefined;
      if (tool === "echo" || tool === "printf") {
        const said = words.slice(1).filter((word) => !/^-[A-Za-z]+$/.test(word)).join(" ").trim();
        return command.piped && ANSWER.test(said) ? "pipes a command its confirmation" : undefined;
      }
      if (words.some((word, i) => (word === "<<<" && ANSWER.test(words[i + 1] ?? "")) || (word.startsWith("<<<") && ANSWER.test(word.slice(3))))) {
        return "feeds a command its confirmation from a here-string";
      }
      if ((tool === "expect" && !ownExpect) || tool === "autoexpect" || words.slice(1).some((word) => /\.exp$/.test(word))) {
        return "drives a prompt with expect";
      }
      const flags = words.slice(1).map(flagOf);
      // The flags handed to a destructive script are those after its name; the
      // wrapper's own end at the command it wraps, whose flags are that command's.
      const at = words.findIndex((word) => DESTRUCTIVE.test(baseName(word)) || wrappers.includes(baseName(word)));
      if (at !== -1) {
        let handed = words.slice(at + 1);
        if (wrappers.includes(baseName(words[at] as string))) {
          const end = handed.findIndex((word) => word === "--" || !word.startsWith("-"));
          handed = end === -1 ? handed : handed.slice(0, end);
        }
        const flag = handed.map(flagOf).find((word) => DESTRUCTIVE_CONFIRM_FLAGS.includes(word) || AUTO_CONFIRM_FLAGS.includes(word));
        if (flag !== undefined) return `passes \`${flag}\` to a destructive command`;
      }
      if (isInstaller(words)) return undefined;
      const flag = flags.find((word) => AUTO_CONFIRM_FLAGS.includes(word));
      return flag === undefined ? undefined : `passes the auto-confirm flag \`${flag}\``;
    };
    for (const command of commands) {
      const what = find(command);
      if (what === undefined || seen.has(command.line)) continue;
      seen.add(command.line);
      push(`${file.path}:${command.line}`, what);
    }
  }
  return verdict("auto-confirm", findings);
}

/* ------------------------------ supply chain ------------------------------ */

const WORKSPACE_FILE = "pnpm-workspace.yaml";
const RELEASE_AGE = /^(?:minimumReleaseAge|"minimumReleaseAge"|'minimumReleaseAge')\s*:\s*(.*)$/;

export interface SupplyChainOptions {
  /** `pnpm-workspace.yaml` at the head; undefined where the tree has none. */
  workspace?: string | undefined;
}

/**
 * `pnpm-workspace.yaml` states a `minimumReleaseAge` above zero (`SEC-19b`).
 * The rest of `SEC-19`, the pinned CI actions and the scheduled audit
 * included, is the adopter's own CI to hold (`SCOPE-07`).
 */
export function checkSupplyChainConfig(options: SupplyChainOptions = {}): GuardVerdict {
  const findings: GuardFinding[] = [];
  const push = (message: string): void => {
    findings.push({ guard: "supply-chain", where: WORKSPACE_FILE, message: `${message} (${cite("SEC-19b")})` });
  };
  const stated = (options.workspace ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => RELEASE_AGE.exec(uncomment(line))?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2"))
    .filter((value): value is string => value !== undefined);
  if (options.workspace === undefined) {
    push(`the tree has no ${WORKSPACE_FILE}, so no release-age floor is read. State \`minimumReleaseAge\` there, in minutes`);
  } else if (stated.length === 0) {
    push("the file states no `minimumReleaseAge`, so a version published minutes ago installs. State the floor, in minutes");
  } else if (!stated.every((value) => /^\d+$/.test(value) && Number(value) > 0)) {
    push("`minimumReleaseAge` is not a whole number of minutes above zero, so the floor holds nothing back. State the floor, in minutes");
  }
  return verdict("supply chain", findings);
}

/* ------------------------------ agent baseline ---------------------------- */

const INSTALL_VALUE_FLAGS = new Set(["-C", "--dir", "--filter", "-F", "--prefix", "--cwd"]);
const FROZEN: Readonly<Record<string, readonly string[]>> = {
  pnpm: ["--frozen-lockfile"],
  yarn: ["--immutable", "--frozen-lockfile"],
  bun: ["--frozen-lockfile"],
};
const UNFROZEN_VARIABLE = /\b(?:PNPM_FROZEN_LOCKFILE|p?npm_config_frozen_lockfile)["']?\s*[:=]\s*["']?(?:false|0)\b/i;
/**
 * npm's or pnpm's registry, or the one corepack fetches pnpm from, set by a
 * variable in any case: a shell assignment, quoted or not.
 */
const REGISTRY_VARIABLE = /\b(?:p?npm_config_registry|COREPACK_NPM_REGISTRY)["']?\s*[:=]/i;

const BOOTSTRAP_FLAGS = new Set(["-g", "--global", "--no-audit", "--no-fund", "--silent"]);
const BOOTSTRAP_PACKAGE = /^(?:corepack|pnpm)@\d+\.\d+\.\d+$/;

/**
 * The words after `npm install` bootstrap the package manager (`SEC-28d`'s
 * one exception): global, one package, corepack or pnpm at an exact version,
 * and no flag but the quiet ones.
 */
function bootstrapsPackageManager(args: readonly string[]): boolean {
  const packages = args.filter((word) => !word.startsWith("-"));
  return (
    args.every((word) => !word.startsWith("-") || BOOTSTRAP_FLAGS.has(word)) &&
    packages.length === 1 &&
    BOOTSTRAP_PACKAGE.test(packages[0] as string)
  );
}

/**
 * What is wrong with the command, if it is an install that is not frozen.
 * `first` is the command's first word as written: the words may be the
 * program past assignments, `env` and shell keywords, which the bootstrap
 * exemption does not pass.
 */
function looseInstall(words: readonly string[], first: string): string | undefined {
  if (words[0] === "echo" || words[0] === "printf") return undefined;
  for (let i = 0; i < words.length; i++) {
    const tool = baseName(words[i] as string);
    if (tool !== "npm" && !Object.hasOwn(FROZEN, tool)) continue;
    let at = i + 1;
    while (at < words.length && (words[at] as string).startsWith("-")) at += INSTALL_VALUE_FLAGS.has(words[at] as string) ? 2 : 1;
    if (words[at] !== "install" && words[at] !== "i") continue;
    const rest = words.slice(i + 1);
    if (rest.includes("-g") || rest.includes("--global")) {
      // The bootstrap is `npm` itself the command's first word (i = 0, nothing
      // passed over): an assignment or `env` before it can set the registry
      // the install fetches from, and a prefix-free `--registry` flag is
      // already refused by the bootstrap's own flag list.
      if (tool === "npm" && i === 0 && words[0] === first && at === 1 && bootstrapsPackageManager(words.slice(at + 1))) continue;
      return `\`${tool} install -g\` installs a tool outside the lockfile. Add it as a development dependency at an exact version and run it from the frozen install`;
    }
    if (tool === "npm") return "`npm install` resolves versions; `npm ci` installs the lockfile";
    const flags = [...(FROZEN[tool] as readonly string[]), "--config.frozen-lockfile"];
    // Read per word: `--frozen-lockfile=false` and `--config.frozen-lockfile=0`
    // are the flag named and switched off, and `--no-frozen-lockfile` names no
    // flag this reads as frozen.
    const frozen = rest.some((word) => {
      const flag = flagOf(word);
      if (!flags.includes(flag)) return false;
      const value = word.slice(flag.length + 1);
      return value !== "false" && value !== "0";
    });
    if (!frozen) {
      return `\`${tool} install\` runs without \`${(FROZEN[tool] as readonly string[])[0]}\``;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The settings' `sandbox` block, where the file parses and states one. */
function sandboxOf(text: string): Record<string, unknown> | undefined {
  try {
    const settings: unknown = JSON.parse(text);
    return isRecord(settings) && isRecord(settings.sandbox) ? settings.sandbox : undefined;
  } catch {
    return undefined;
  }
}

function settingsFindings(file: TreeFile, push: (where: string, id: string, message: string) => void): void {
  let settings: unknown;
  try {
    settings = JSON.parse(file.text);
  } catch {
    push(file.path, "SEC-28a", "the harness settings do not parse as JSON, so no control in them is read.");
    return;
  }
  if (!isRecord(settings)) return;
  const sandbox = settings.sandbox;
  if (isRecord(sandbox)) {
    if (sandbox.enabled !== true) {
      push(file.path, "SEC-28a", "`sandbox` is stated and `sandbox.enabled` is not true. The sandbox is on in every agent environment.");
    }
    if (sandbox.allowUnsandboxedCommands !== false) {
      push(
        file.path,
        "SEC-28a",
        "`sandbox` is stated and `sandbox.allowUnsandboxedCommands` is not false. The unsandboxed retry is denied in settings, not left to the agent to decline.",
      );
    }
    if (sandbox.enableWeakerNestedSandbox === true) {
      push(file.path, "SEC-28a", "`sandbox.enableWeakerNestedSandbox` is true, which runs commands in a sandbox that holds less.");
    }
    for (const command of Array.isArray(sandbox.excludedCommands) ? sandbox.excludedCommands : []) {
      // A wildcard in the command itself names more than one command; one in its arguments (`npm:*`, `git log *`) names one.
      const word = typeof command === "string" ? (command.trim().split(/[\s:]/)[0] ?? "") : "";
      if (word.includes("*")) {
        push(file.path, "SEC-28a", `the \`sandbox.excludedCommands\` entry "${command}" is a wildcard: it names more than one command. Commands are excluded one by one, each entry naming one.`);
      }
    }
    const network = sandbox.network;
    const domains = isRecord(network) && Array.isArray(network.allowedDomains) ? network.allowedDomains : [];
    for (const domain of domains) {
      if (typeof domain === "string" && domain.includes("*")) {
        push(file.path, "SEC-28b", `the egress entry "${domain}" is a wildcard. Outbound access opens host by host, each entry with its reason.`);
      }
    }
  }
  const permissions = settings.permissions;
  if (isRecord(permissions)) {
    if (permissions.defaultMode === "bypassPermissions") {
      push(file.path, "SEC-28a", "`permissions.defaultMode` is bypassPermissions, which lifts every permission rule.");
    }
    for (const rule of Array.isArray(permissions.allow) ? permissions.allow : []) {
      if (typeof rule === "string" && /^WebFetch(?:\(domain:[^)]*\*[^)]*\))?$/.test(rule)) {
        push(file.path, "SEC-28b", `the permission "${rule}" lets a fetch reach any host. Outbound access opens host by host.`);
      }
    }
  }
}

export interface AgentBaselineOptions {
  /** The harness settings files at the merge base: a `sandbox` block one states is owed by the head. */
  baseSettings?: readonly TreeFile[];
}

/**
 * The agent baseline as the tracked files state it: what a
 * `.claude/settings.json` says — the sandbox, its unsandboxed retry, its
 * exclusions, and a wildcard in the egress list — and the removal of a
 * `sandbox` block the base stated. A settings file that never stated a
 * `sandbox` block is no finding: whether the sandbox is on is the director's
 * decision, not a state a tracked file owes. Beyond the settings: a shell
 * script's install that is not frozen and npm's registry set by a variable.
 * A CI file's installs and its runner token (`SEC-28e`) are the adopter's own
 * CI to hold (`SCOPE-07`).
 */
export function checkAgentBaseline(files: readonly TreeFile[], options: AgentBaselineOptions = {}): GuardVerdict {
  const findings: GuardFinding[] = [];
  const push = (where: string, id: string, message: string): void => {
    findings.push({ guard: "agent-baseline", where, message: `${message} (${cite(id)})` });
  };
  for (const base of options.baseSettings ?? []) {
    if (!SETTINGS.test(base.path) || sandboxOf(base.text) === undefined) continue;
    const head = files.find((file) => file.path === base.path);
    if (head !== undefined && sandboxOf(head.text) !== undefined) continue;
    push(
      base.path,
      "SEC-28a",
      "the pull request removes the `sandbox` block these settings stated, which leaves the sandbox to whatever layer is left. Keep it stated: on, with the unsandboxed retry denied.",
    );
  }
  for (const file of files) {
    if (SETTINGS.test(file.path)) settingsFindings(file, push);
    const { commands } = commandsOf(file);
    const seen = new Set<number>();
    for (const command of commands) {
      const loose = looseInstall(program(command), command.words[0] ?? "");
      if (loose === undefined || seen.has(command.line)) continue;
      seen.add(command.line);
      push(`${file.path}:${command.line}`, "SEC-28d", `${loose}. Every install runs from the lockfile, frozen.`);
    }
    if (!isShellScript(file)) continue;
    file.text.split("\n").forEach((line, index) => {
      // A variable that moves what an install runs on: the lockfile's pins
      // never see either one.
      const why = UNFROZEN_VARIABLE.test(uncomment(line))
        ? "the frozen lockfile is switched off by a variable"
        : REGISTRY_VARIABLE.test(uncomment(line))
          ? "the registry is set by a variable, so an install fetches from a host the lockfile does not pin"
          : undefined;
      if (why !== undefined) {
        push(`${file.path}:${index + 1}`, "SEC-28d", `${why}. Every install runs from the lockfile, frozen.`);
      }
    });
  }
  return verdict("agent baseline", findings);
}

/* -------------------------- append-only migrations ------------------------- */

const DOWN_NAME = /(?:^|[._-])down\.sql$|_rollback\.sql$|(?:^|\/)U\d+(?:[._]\d+)*__[^/]*\.sql$|(?:^|\/)migrations\/down\/[^/]+\.sql$/i;
const DOWN_MARKER = /^\s*--\s*(?:\+\s*(?:goose|migrate)\s+Down|migrate:down|Down\s+Migration|down)\s*$/im;

export { isMigrationFile, isMigrationsPath };

/** A file under a migrations directory the pull request changes, against the merge base. */
export interface MigrationChange {
  path: string;
  /** `modified` is a change of content or mode; a rename arrives as a `deleted` and an `added`. */
  status: "added" | "modified" | "deleted";
  /** The file's text at the head, for an added one. */
  text?: string | undefined;
  /** The content's id at the merge base, where the file stood there. */
  before?: string | undefined;
  /** The content's id at the head, where the file stands there. */
  after?: string | undefined;
}

export interface AppendOnlyInput {
  changes: readonly MigrationChange[];
  /** Every migration file the base commit holds, the branch the pull request merges into. */
  standing: readonly string[];
}

/**
 * The migrations directory only grows at its end, in SQL. The runner refuses
 * an applied file that changed or is gone and a new file that sorts before an
 * applied one, at the next run against a database that applied it; this
 * refuses the same change before it merges, when no such database is at hand.
 * A status other than the three is a finding: a change this cannot read is
 * not a pass.
 */
export function checkMigrationsAppendOnly(input: AppendOnlyInput): GuardVerdict {
  const findings: GuardFinding[] = [];
  const push = (where: string, message: string, id = "DATA-04"): void => {
    findings.push({ guard: "append-only-migrations", where, message: `${message} (${cite(id)}).` });
  };
  const directory = (path: string): string => path.replace(/[^/]+$/, "");
  const name = (path: string): string => path.replace(/^.*\//, "");
  const down = (change: MigrationChange): boolean => DOWN_NAME.test(change.path) || DOWN_MARKER.test(change.text ?? "");
  /** The content arrives under the same name in another migrations directory. */
  const moved = (change: MigrationChange): boolean =>
    change.before !== undefined &&
    input.changes.some(
      (other) =>
        other.status === "added" &&
        isMigrationFile(other.path) &&
        name(other.path) === name(change.path) &&
        directory(other.path) !== directory(change.path) &&
        other.after === change.before,
    );
  for (const change of input.changes) {
    if (!isMigrationsPath(change.path)) continue;
    const within = MIGRATIONS_PATH.exec(change.path)?.[2] ?? "";
    if (!isMigrationFile(change.path)) {
      if (change.status === "deleted") continue;
      if (notSqlMigration(within)) {
        push(change.path, "the file sits in a migrations directory and is not SQL. A migration is a .sql file the runner applies forward, with no up and down in code", "DATA-03");
      } else if (down(change)) {
        push(change.path, "the file is a down migration. Migrations are forward-only: correct a mistake with a new migration");
      }
      continue;
    }
    if (change.status === "modified" && change.before !== undefined && change.before === change.after) continue;
    if (change.status === "deleted" && moved(change)) continue;
    if (change.status === "modified" || change.status === "deleted") {
      const done = change.status === "modified" ? "edits" : "deletes or renames";
      push(change.path, `the pull request ${done} a migration its base already holds, and a database that applied it can no longer be reconciled with the tree. Restore the file as merged and correct the mistake with a new migration`);
      continue;
    }
    if (change.status !== "added") {
      push(change.path, `the migration's change is '${String(change.status)}', which this guard cannot read as an addition. Add migrations as new files and leave merged ones as they are`);
      continue;
    }
    if (down(change)) {
      push(change.path, "the file is a down migration, and the runner applies every file forward. Migrations are forward-only: correct a mistake with a new migration");
    }
    const later = input.standing
      .filter((path) => isMigrationFile(path) && directory(path) === directory(change.path) && name(path) > name(change.path))
      .sort()
      .at(-1);
    if (later !== undefined) {
      push(change.path, `the new migration sorts before ${name(later)}, which the base already holds, so a database that applied that one refuses this. Number it after the last merged migration`);
    }
  }
  return verdict("append-only migrations", findings);
}

export const autoConfirmCheck: Check = {
  name: "checkAutoConfirm",
  enforces: ["WF-03a"],
  gates: ["packages/conformance/bin/pr-guards.mjs"],
  description:
    "No shell script under scripts/ or apps/<app>/scripts/ pipes or feeds an answer into a prompt, runs expect, or passes a confirm flag outside a package installer; a CI file is the adopter's own CI to hold.",
};

export const supplyChainConfigCheck: Check = {
  name: "checkSupplyChainConfig",
  enforces: ["SEC-19b"],
  gates: ["packages/conformance/bin/pr-guards.mjs"],
  description: "pnpm-workspace.yaml states a minimumReleaseAge above zero.",
};

export const destructiveScriptsCheck: Check = {
  name: "checkDestructiveScripts",
  enforces: ["DATA-15"],
  gates: ["packages/conformance/bin/pr-guards.mjs"],
  description: "A wipe-, delete-, backfill- or migrate-data- script calls the safety wrapper before any other command.",
};

export const agentBaselineCheck: Check = {
  name: "checkAgentBaseline",
  enforces: ["SEC-28a", "SEC-28b", "SEC-28d"],
  gates: ["packages/conformance/bin/pr-guards.mjs"],
  description:
    "Tracked harness settings keep the sandbox stated and on, its unsandboxed retry off and no wildcard in the egress list; every install a shell script under scripts/ or apps/<app>/scripts/ runs is frozen; a CI file is the adopter's own CI to hold.",
};

export const migrationsAppendOnlyCheck: Check = {
  name: "checkMigrationsAppendOnly",
  enforces: ["DATA-04", "DATA-03"],
  gates: ["packages/conformance/bin/pr-guards.mjs"],
  description:
    "A pull request edits, renames or deletes no migration its base holds, adds no down migration and none that sorts before a merged one, and adds or edits no file in a migrations directory that is not SQL.",
};
