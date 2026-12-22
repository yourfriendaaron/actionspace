#!/usr/bin/env node
// check-docs: a stdlib-only validator for a repository's Markdown corpus (the
// `check-docs` bin of @yourfriendaaron/contracts; `pnpm run lint` runs it).
//
// THE CORPUS: root Markdown files plus every Markdown file under contracts/,
// templates/, docs/ and doctrine-local/ (hidden entries included; node_modules
// and .git skipped). A named list, never a root walk, so neither worktree root
// (`.worktrees/`, `.claude/worktrees/`) is ever read. Each file must have
//   * structure: a `# ` heading or leading YAML frontmatter (a root CLAUDE.md is
//     exempt: a harness's own bootstrap file is the adopter's to shape);
//   * relative links: `[..](target)` repository paths resolve from the file;
//   * excerpts: a fenced block on the line after `<!-- excerpt: <path> -->`
//     appears verbatim, as whole consecutive lines, in the file that path
//     names, resolved from the citing
//     file; a marker with no fenced block on its next line is a finding;
//   * comments: no HTML comment opens inside another, whose first `-->`
//     would end the outer one early and render the rest of it;
//   * tables: every row of a table block has the same column count;
//   * anchors: a backticked Markdown path followed by §"Heading" or "Heading"
//     names a corpus file carrying that heading. A quoted heading matches the
//     text, the text after a decision record's section number, the part before
//     its first colon, or a bold paragraph lead. Paths resolve against the root,
//     the citing file's directory, then contracts/; an unresolved `contracts/`
//     path is a finding, any other is skipped. A bare §"Heading" cites the
//     citing file. When exactly one other contract or guide carries the
//     heading (an upgrade removed or split the cited guide), the finding
//     names it, and `--write` rewrites the citation to it instead;
//   * no position: a citation is a rule ID or a quoted heading. Every `§N`,
//     `section N`, `rule N` and backticked Markdown path followed by `N.M` is
//     a finding, as is a heading that opens with a section number and a bold
//     paragraph lead that opens with a step number (`**0.2 ...`). `RFC <n> §<n>`
//     cites an external standard and passes;
//   * no restatement: a paragraph or list item that cites a rule's ID
//     from outside the rule's home file and repeats the rule's text is a
//     finding (the measure is at "Restatement" below). It binds to the cited
//     ID, never to wording or position. Every file is read on every run, so a
//     branch, its landing and the base branch after the merge report the same
//     restatements. In an adopting tree, whose rules come from the installed
//     package, a restatement on lines unchanged since the merge base with
//     `--base <ref>` (default origin/HEAD, else origin/main) is a warning, not
//     a finding: only an upgrade moves a rule onto a line the change did not
//     touch. Outside git, or with no merge base, each is a finding;
//   * rule IDs: a `PREFIX-NN`/`PREFIX-NNa` token with a prefix defined in
//     contracts/*.md names a defined rule (```ID``` · in a top-level contract; a sub-rule is a `**Na.**` paragraph inside rule
//     N). Duplicate definitions are findings.
//   * decision records (docs/adr/**) declare a status (frontmatter `status:`,
//     a `Status:` line, or a Status heading). The heading-anchor, position
//     and restatement checks skip them; rule IDs are still resolved;
//   * finished evidence: an adopter exempts named paths under docs/ from the
//     position check alone, in doctrine-local/departures.md under the heading
//     `## Finished evidence`. Each top-level list item there that opens with
//     a backticked path, followed by its reason, names a file, or a directory
//     and everything under it; an HTML comment is not read. Every other check
//     still reads those files. An entry with no reason, one outside docs/ or
//     inside docs/adr/, one that does not exist, one that covers no checked
//     Markdown file, and the heading with no entry are findings. Both summary
//     lines name every exempt path;
//   * no work file (`PLAN-01a`): a corpus file named as a handoff, session log,
//     scratch file or plan (`HANDOFF.md`, `docs/session-log-3.md`,
//     `scratch-spec.md`, `PLAN.md`, `implementation-plan.md`), or under a
//     directory named `handoffs`, `session-logs` or `scratch`, is a finding
//     whether or not git tracks it. A document of the adopter's domain with
//     such a name (`docs/specs/shift-handoff.md`) is exempted in
//     doctrine-local/departures.md under the heading `## Domain documents`,
//     in the form of a finished-evidence entry: a backticked path, a file or
//     a directory anywhere in the corpus, followed by its reason;
//   * routing header: each contracts/*.md (README.md excepted) and
//     contracts/guides/*.md carries, in the first blockquote after its `# `
//     heading, `> Governs: <text>` and optionally `> Paths: <backticked globs>`.
//     A value runs over the following `> ` lines until another `> Word:` field,
//     an empty `>` line, or the end of the blockquote.
// Without its own contracts/ (an adopting tree), IDs and `contracts/` citations
// resolve against the shipped contracts/, which is indexed but not checked.
//
// WHAT IT CANNOT DO (WF-19): external links, `#fragment`s, citations of files
// outside the corpus, unknown-prefix IDs, site-root links, links in code
// (anchors, positions and IDs are read in inline code, never fenced blocks),
// and paths written as prose. A restatement that cites no ID, sits in a table
// row, is worded in inline code, shares too few words with the rule, or
// paraphrases a rule's body beside a bare parenthetical ID in a contract's rule
// body or numbered step is not detected. Non-UTF-8 or
// NUL-holding Markdown is a finding. A work file under another name, in
// another format, or outside the corpus is not seen.
//
// `--emit-index <file>` writes, on every run that reads the corpus, a
// host-independent JSON index for diffing two pins:
//   {"schema": "actionspace/docs-index@3",
//    "rules":   [{"id", "file"}],                                  by id
//    "anchors": [{"file", "level", "heading"}]}                    by file,
//                                                                  document order
// A bold paragraph lead is an anchor of level 0.
//
// `--emit-routing <file>` writes the Markdown pointer index: one line per
// contract and guide with the path an agent opens from the repository root
// (`contracts/..`, or the installed package's path in an adopting tree), the
// rule prefixes it defines, its Governs text and its Paths.
// `--emit-cites <file>` writes a TypeScript module mapping every rule ID
// to `<ID> (<installed package path of its contract>)`, the text a conformance
// message carries. Both are derived output, never committed: byte-identical
// across runs, rewritten only when the content differs, and written whether or
// not the run has findings.
//
// Usage: check-docs [--write] [--base <ref>] [--emit-index <file>]
//                   [--emit-routing <file>] [--emit-cites <file>] [<repo-root>]
//                   (default: cwd)
// `--full-scan` is accepted and changes nothing: every run reads every file.
// `--write` makes the rewrites a finding names (`check-docs: wrote <file>:<line>:
// <citation>` on stdout) and reports the rest.
// Exit 0 when clean or nothing to check, 1 on any finding, 2 on a bad
// invocation. Findings go to stderr; stdout is the one-line summary.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const USAGE =
  "usage: check-docs [--write] [--base <ref>] [--emit-index <file>] [--emit-routing <file>] [--emit-cites <file>] [<repo-root>]";
const positional = [];
const emitTo = { "--emit-index": null, "--emit-routing": null, "--emit-cites": null };
let baseRef = null;
let write = false;
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--full-scan") continue;
    if (argv[i] === "--write") {
      write = true;
      continue;
    }
    if (argv[i] === "--base") {
      if (i + 1 >= argv.length || argv[i + 1] === "") {
        console.error(USAGE);
        process.exit(2);
      }
      baseRef = argv[i + 1];
      i += 1;
    } else if (Object.hasOwn(emitTo, argv[i])) {
      if (i + 1 >= argv.length || argv[i + 1] === "") {
        console.error(USAGE);
        process.exit(2);
      }
      emitTo[argv[i]] = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i].startsWith("--")) {
      console.error(USAGE);
      process.exit(2);
    } else positional.push(argv[i]);
  }
}
if (positional.length > 1) {
  console.error(USAGE);
  process.exit(2);
}
const repoRoot = resolve(positional[0] ?? ".");
try {
  if (!statSync(repoRoot).isDirectory()) throw new Error("not a directory");
} catch {
  console.error(`check-docs: ${repoRoot} is not a directory`);
  process.exit(2);
}

const CORPUS_DIRS = ["contracts", "templates", "docs", "doctrine-local"];
const SKIP_DIRS = new Set(["node_modules", ".git"]);
const NO_STRUCTURE = new Set(["CLAUDE.md"]);
const EXEMPT_HOME = "doctrine-local/departures.md";
const EXEMPT_HEADING = "finished evidence";
const DOMAIN_HEADING = "domain documents";
const EXEMPT_LEVEL = 2;
const EXEMPT_ITEM = /^[-*+]\s+`([^`]+)`(.*)$/;

const WORK_FILE = new RegExp(
  String.raw`(?:^|/)(?:(?:handoffs?|session[-_]logs?|scratch)/.*|` +
    String.raw`(?:[^/]*[-_.])?(?:hand[-_]?offs?|session[-_]?logs?|scratch)(?:[-_.][^/]*)?\.md|` +
    String.raw`(?:implementation[-_])?plan(?:[-_.]\d[^/]*)?\.md)$`,
  "i",
);

const FENCE = /^\s*(```+|~~~+)/;
/**
 * What a line does to the open fence: the fence after it (null once closed), or
 * undefined where it is no fence line. A fence closes on a run of its own
 * character at least as long, so a longer one can hold a shorter.
 */
const fenceAfter = (open, raw) => {
  const run = raw.match(FENCE)?.[1];
  if (run === undefined) return undefined;
  if (open === null) return run;
  return run[0] === open[0] && run.length >= open.length ? null : undefined;
};
const EXCERPT = /^\s*<!--\s*excerpt:\s*(\S+)\s*-->\s*$/;
const LINK = /\[[^\]]*\]\(([^()\s]*?)(?:\s+"[^"]*")?\)/g;
const STATUS = /^\s*(?:#{1,6}\s+|\*{2})status\b|^\s*status\s*:/i;
const HEADING = /^#\s/;
const DECODER = new TextDecoder("utf-8", { fatal: true });

function decodeText(abs) {
  let bytes;
  try {
    bytes = readFileSync(abs);
  } catch {
    return { error: "unreadable" };
  }
  if (bytes.includes(0)) return { error: "not UTF-8 text (contains a NUL byte)" };
  try {
    return { text: DECODER.decode(bytes) };
  } catch {
    return { error: "not valid UTF-8 text" };
  }
}

function countPipes(line) {
  let n = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "|" && line[i - 1] !== "\\") n += 1;
  }
  return n;
}

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(abs, out);
    } else if (entry.isFile()) out.push(abs);
  }
}

function frontmatter(text) {
  const lines = text.split("\n");
  if (lines[0] !== "---") return false;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---") return true;
  }
  return false;
}

function checkLocalTarget(rel, abs, line, target, findings) {
  let t = target.trim();
  if (t.startsWith("<") && t.endsWith(">")) t = t.slice(1, -1);
  const pathPart = t.split("#")[0].split("?")[0];
  if (pathPart === "") return;
  if (pathPart.startsWith("//")) return;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(pathPart)) return;
  if (isAbsolute(pathPart)) return;

  // A malformed escape keeps the raw target; statSync below decides.
  let decoded;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    decoded = pathPart;
  }
  let ok = false;
  try {
    const stat = statSync(resolve(dirname(abs), decoded));
    ok = pathPart.endsWith("/") ? stat.isDirectory() : stat.isFile() || stat.isDirectory();
  } catch {
    ok = false;
  }
  if (!ok) findings.push(`${rel}:${line}: broken relative link -> ${t}`);
}

// The index: headings per file, and rule-ID definitions from contracts/*.md.
const HEADING_LINE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE_DEF = /`([A-Z]{2,6}-\d{2}[a-z]?)`\s*·/g;
const SUB_RULE = /\*\*(\d{1,2})([a-z])\.\*\*/g;
const RULE_TOKEN = /\b([A-Z]{2,6})-(\d{2})([a-z]?)(?![A-Za-z0-9])/g;
const CITATION = /`([^`\s]+\.md)`\s*(?:§\s*"([^"]+)"|"([^"]+)")/g;
// A citation by position. `RFC <n> §<n>` cites an external standard.
const NOT_RFC = String.raw`(?<!\bRFC\s?\d+\s(?:§\s*[\d.]+\s*[–-]\s*)?)`;
const SECTION_CITES = [
  new RegExp(String.raw`${NOT_RFC}§\s*\d+(?:\.\d+)*[a-z]?\b`, "g"),
  new RegExp(String.raw`${NOT_RFC}\bsections?\s+\d+(?:\.\d+)*`, "gi"),
  /\brules?\s+\d+\b/gi,
  /`[^`\s]+\.md`\s+\d+(?:\.\d+)+/g,
];
const NUMBER = /^(?:\d+(?:\.\d+)*[a-z]?\.|\d+(?:\.\d+)+)(?:\s+|$)/;
const STEP_LEAD = /^\d+(?:\.\d+)+(?:\s|$)/;
const SAME_FILE = /§\s*"([^"]+)"/g;
/** The two halves of a citation broken between its path and its heading. */
const TRAILING_PATH = /`([^`\s]+\.md)`\s*$/;
const WRAPPED_HEADING = /^\s*(?:>\s*)?§\s*"([^"]+)"/;
const LEAD = /^\*\*([^*]+?)\*\*/;

function normHeading(text) {
  return text
    .replace(/`\[[^\]]*\]`/g, "")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
const fold = (t) => normHeading(t).toLowerCase();

function headingsOf(text) {
  const out = [];
  let fence = null;
  for (const raw of text.split("\n")) {
    const next = fenceAfter(fence, raw);
    if (next !== undefined) {
      fence = next;
      continue;
    }
    if (fence !== null) continue;
    const lead = raw.match(LEAD);
    if (lead) {
      const heading = normHeading(lead[1]).replace(/[.:,;]+$/, "");
      if (heading) out.push({ level: 0, heading, plain: heading });
      continue;
    }
    const m = raw.match(HEADING_LINE);
    if (!m) continue;
    const heading = normHeading(m[2]);
    out.push({ level: m[1].length, heading, plain: heading.replace(NUMBER, "") });
  }
  return out;
}

function ruleDefsOf(rel, text, defs, findings) {
  let fence = null;
  let current = null;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const next = fenceAfter(fence, raw);
    if (next !== undefined) {
      fence = next;
      continue;
    }
    if (fence !== null) continue;
    const add = (id) => {
      const prior = defs.get(id);
      if (prior && (prior.file !== rel || prior.line !== i + 1)) {
        findings.push(`${rel}:${i + 1}: rule ID ${id} is defined twice (first at ${prior.file}:${prior.line})`);
        return;
      }
      if (!prior) defs.set(id, { id, file: rel, line: i + 1 });
    };
    for (const m of raw.matchAll(RULE_DEF)) {
      add(m[1]);
      const n = m[1].match(/^([A-Z]+)-(\d{2})/);
      current = { prefix: n[1], num: Number(n[2]) };
    }
    if (current) {
      for (const m of raw.matchAll(SUB_RULE)) {
        if (Number(m[1]) !== current.num) continue;
        add(`${current.prefix}-${String(current.num).padStart(2, "0")}${m[2]}`);
      }
    }
  }
}

// The routing header: the `Governs` and `Paths` fields of the blockquote under the `# ` heading.
const ROUTED = /^contracts\/(?:guides\/)?[^/]+\.md$/;
const FIELD = /^(Governs|Paths):\s*(.*)$/;

function headerOf(text) {
  const lines = text.split("\n");
  let i = lines.findIndex((l) => HEADING.test(l));
  if (i < 0) return {};
  for (i += 1; i < lines.length && lines[i].trim() === ""; i += 1);
  const fields = {};
  let name = null;
  for (; i < lines.length && lines[i].startsWith(">"); i += 1) {
    const body = lines[i].slice(1).trim();
    const m = body.match(FIELD);
    if (m) {
      name = m[1];
      fields[name] = m[2];
    } else if (body === "") name = null;
    else if (name !== null) fields[name] = `${fields[name]} ${body}`.trim();
  }
  return fields;
}

// Filled in once the corpus is read; consulted by analyseMarkdown.
const docIndex = { headings: new Map(), rules: new Map(), statements: new Map(), prefixes: new Set(), routes: new Map() };

function resolveCited(rel, p) {
  const candidates = [p, `${dirname(rel)}/${p}`, `contracts/${p}`]
    .map((c) => relative(repoRoot, resolve(repoRoot, c)).split(sep).join("/"));
  for (const c of candidates) if (docIndex.headings.has(c)) return c;
  return null;
}

function headingFound(file, quoted) {
  const q = fold(quoted);
  return docIndex.headings.get(file).some((h) => {
    for (const t of [h.heading.toLowerCase(), h.plain.toLowerCase()]) {
      if (t === q || (h.level > 0 && t.startsWith(`${q}:`))) return true;
    }
    return false;
  });
}

// movedTo <file|null> <heading>: the one contract or guide, other than the
// cited file, that carries the heading, where an upgrade that removed or split
// a guide moved it; null when none or several do.
function movedTo(cited, quoted) {
  const holders = [...docIndex.headings.keys()].filter(
    (f) => f.startsWith("contracts/") && f !== cited && headingFound(f, quoted),
  );
  return holders.length === 1 ? holders[0] : null;
}
const rewrites = [];

// A citation that wraps after its path is read on its heading's line.
function checkCitations(rel, line, previous, lineNo, findings, isAdr) {
  let rest = line;
  const wrapped = isAdr ? null : line.match(WRAPPED_HEADING);
  const wrappedPath = wrapped === null ? undefined : previous.match(TRAILING_PATH)?.[1];
  if (wrappedPath !== undefined) {
    rest = rest.replace(wrapped[0], "");
    const target = resolveCited(rel, wrappedPath);
    if (target === null ? wrappedPath.startsWith("contracts/") : !headingFound(target, wrapped[1])) {
      findings.push(`${rel}:${lineNo}: ${target === null ? `cites ${wrappedPath}, which is not in the tree` : `${wrappedPath} has no heading "${wrapped[1]}"`}`);
    }
  }
  for (const m of isAdr ? [] : line.matchAll(CITATION)) {
    rest = rest.replace(m[0], "");
    const [, path, sq, q] = m;
    const target = resolveCited(rel, path);
    const quoted = sq ?? q;
    if (target !== null && headingFound(target, quoted)) continue;
    if (target === null && !path.startsWith("contracts/")) continue;
    const gone = target === null ? `cites ${path}, which is not in the tree` : `${path} has no heading "${quoted}"`;
    const moved = movedTo(target, quoted);
    const to = moved === null ? null : path.replace(/(?:^|(?<=\/))contracts\/.*$/, moved);
    if (to === null || to === path || !to.endsWith(moved)) {
      findings.push(`${rel}:${lineNo}: ${gone}${moved === null ? "" : `; the heading is in ${moved}`}`);
    } else if (write) {
      rewrites.push({ rel, lineNo, from: m[0], to: m[0].replace(path, to) });
    } else {
      findings.push(`${rel}:${lineNo}: ${gone}; the heading is in ${moved}: check-docs --write cites it there`);
    }
  }
  for (const m of isAdr ? [] : rest.matchAll(SAME_FILE)) {
    if (!headingFound(rel, m[1])) findings.push(`${rel}:${lineNo}: no heading "${m[1]}" in this file`);
  }
  for (const m of line.matchAll(RULE_TOKEN)) {
    if (!docIndex.prefixes.has(m[1])) continue;
    const id = `${m[1]}-${m[2]}${m[3]}`;
    if (!docIndex.rules.has(id)) findings.push(`${rel}:${lineNo}: cites rule ID ${id}, which no contract defines`);
  }
}

// Citations and headings by position. The first word of the next line is read
// too, so a citation broken across two lines is found on the first.
function checkPositions(rel, raw, next, lineNo, findings) {
  const probe = `${raw} ${next.trim().split(/\s+/)[0]}`;
  for (const re of SECTION_CITES) {
    for (const m of probe.matchAll(re)) {
      if (m.index >= raw.length) continue;
      findings.push(
        `${rel}:${lineNo}: section-number citation "${m[0].replace(/\s+/g, " ")}": cite a rule ID or a quoted heading`,
      );
    }
  }
  const heading = raw.match(HEADING_LINE);
  if (heading && NUMBER.test(normHeading(heading[2]))) {
    findings.push(`${rel}:${lineNo}: numbered heading "${normHeading(heading[2])}"`);
  }
  const lead = raw.match(LEAD);
  if (lead && STEP_LEAD.test(normHeading(lead[1]))) {
    findings.push(`${rel}:${lineNo}: numbered step lead "${normHeading(lead[1])}"`);
  }
}

// Restatement: a paragraph or list item outside a rule's home file that cites
// the rule's ID and repeats its text. Sentences are grouped into spans, each
// ending at a sentence that cites; a span is measured against each rule it
// cites, as stemmed content words:
//   * the citing sentence holds STATEMENT_SHARE of the rule's bold statement, or
//   * SPAN_SHARE of the words of the sentence or the span are those of the rules
//     it cites (statement and body), SPAN_OWN of them this rule's.
// A word in more than COMMON_SHARE of the rule bodies (and more than COMMON_MIN
// of them) is doctrine vocabulary and is not counted. A word the citing text
// holds only in inline code counts toward its size and never as a rule's: a
// command or path names a thing and states no rule.
// In a top-level contract (contracts/<name>.md, README.md excepted), a rule
// body or numbered step that cites a rule only inside a bare parenthetical
// group (backticked IDs joined by commas, "and" or a range dash) points at it:
// the second measure skips that rule.
const STATEMENT_SHARE = 0.8;
const STATEMENT_MIN = 3;
const SPAN_SHARE = 0.6;
const SPAN_MIN = 5;
const SPAN_OWN = 0.5;
const COMMON_SHARE = 0.1;
const COMMON_MIN = 3;
const common = new Set();
const STOP = new Set(
  ("a an and any are as at be been but by can do does each every for from has have how if in into is it its " +
    "may more must never no nor not of on one only or other own same so such than that the their them then " +
    "there these they this those to under until was what when where whether which while who whose will with " +
    "without").split(" "),
);
const STEP = /^\s*\d+[a-z]?\.\s/;
const ITEM = /^\s*(?:[-*+]|\d+[a-z]?\.)\s/;
const ID = "`[A-Z]{2,6}-\\d{2}[a-z]?`";
const BARE = new RegExp(String.raw`\(\s*${ID}(?:\s*(?:,\s*and\b|,|\band\b|[-–])\s*${ID})*\s*\)`, "g");
const POINTS = /^contracts\/(?!README\.md$)[^/]+\.md$/;

function words(text) {
  const plain = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[^`\s]+\.md\b/g, " ")
    .replace(RULE_TOKEN, " ")
    .toLowerCase();
  const out = new Set();
  for (const [w] of plain.matchAll(/[a-z][a-z0-9]*/g)) {
    if (w.length < 3 || STOP.has(w)) continue;
    const stem = w.length > 4 ? w.replace(/(?:ing|ied|ies|ed|es|er|s)$/, "").replace(/[ey]$/, "") : w;
    if (!common.has(stem)) out.add(stem);
  }
  return out;
}
const shared = (a, b) => [...a].filter((w) => b.has(w)).length;
const prose = (text) => words(text.replace(/`[^`]*`/g, " "));

// Each rule's text, as {id, text} in document order, read from its list item
// in a contract.
function ruleBlocksOf(text) {
  const lines = text.split("\n");
  const blocks = [];
  let fence = null;
  let open = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const next = fenceAfter(fence, raw);
    if (next !== undefined) {
      fence = next;
    }
    if (fence !== null || next !== undefined) continue;
    const flush = (subOnly) => {
      open = open.filter((b) => {
        if (subOnly && !b.sub) return true;
        blocks.push(b);
        return false;
      });
    };
    if (HEADING_LINE.test(raw) || (raw.trim() !== "" && !/^\s/.test(raw) && lines[i - 1]?.trim() === "")) flush(false);
    const def = [...raw.matchAll(RULE_DEF)][0];
    if (def) {
      flush(false);
      const n = def[1].match(/^([A-Z]+)-(\d{2})/);
      open.push({ id: def[1], prefix: n[1], num: Number(n[2]), text: raw.slice(def.index + def[0].length) });
      continue;
    }
    const parent = open.find((b) => !b.sub);
    const sub = parent && [...raw.matchAll(SUB_RULE)].find((m) => Number(m[1]) === parent.num);
    if (sub) {
      flush(true);
      open.push({ id: `${parent.id}${sub[2]}`, sub: true, text: "" });
      for (const b of open) b.text += ` ${b.sub ? raw.slice(sub.index + sub[0].length) : raw}`;
      continue;
    }
    if (raw.trim() === "") flush(true);
    for (const b of open) b.text += ` ${raw}`;
  }
  blocks.push(...open);
  return blocks;
}

// Each rule's statement and body, read from its list item in its contract.
// `raw` is the whitespace-folded text that decides whether a change rewords it.
function ruleTextsOf(rel, text) {
  for (const b of ruleBlocksOf(text)) {
    if (docIndex.rules.get(b.id)?.file !== rel || docIndex.statements.has(b.id)) continue;
    const body = b.text.trim();
    const bold = body.match(/^\*\*(.+?)\*\*/);
    const statement = bold ? bold[1] : body.split(/(?<=[.;:])\s/)[0];
    docIndex.statements.set(b.id, { file: rel, statement: words(statement), body: words(body) });
  }
}

function checkRestatements(rel, text, findings) {
  const lines = text.split("\n");
  let fence = null;
  let unit = null;
  // Inside a rule body or numbered step of a top-level contract.
  let body = false;
  const close = () => {
    if (unit !== null) measureUnit(rel, unit.start, unit.lines.join("\n"), findings, unit.body);
    unit = null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (POINTS.test(rel) && fence === null) {
      if (STEP.test(raw) || [...raw.matchAll(RULE_DEF)].length > 0) body = true;
      else if (HEADING_LINE.test(raw) || (raw.trim() !== "" && !/^\s/.test(raw) && lines[i - 1]?.trim() === "")) body = false;
    }
    const next = fenceAfter(fence, raw);
    if (next !== undefined) {
      fence = next;
    }
    if (fence !== null || next !== undefined || raw.trim() === "" || HEADING_LINE.test(raw) || /^\s*\|/.test(raw)) {
      close();
      continue;
    }
    if (ITEM.test(raw)) close();
    unit ??= { start: i + 1, lines: [], body };
    unit.lines.push(raw);
  }
  close();
}

function measureUnit(rel, start, text, findings, body) {
  const seen = new Set();
  let spanFrom = 0;
  for (const s of text.matchAll(/[^]*?(?:[.!?][)*"'`]*(?=\s)|$)/g)) {
    if (s[0] === "") continue;
    const cited = [...s[0].matchAll(RULE_TOKEN)].filter((m) => {
      const rule = docIndex.statements.get(m[0]);
      return rule !== undefined && rule.file !== rel;
    });
    if (cited.length === 0) continue;
    const groups = body ? [...s[0].matchAll(BARE)] : [];
    const pointed = (id) =>
      cited.every((m) => m[0] !== id || groups.some((g) => g.index <= m.index && m.index < g.index + g[0].length));
    const [sentence, span] = [s[0], text.slice(spanFrom, s.index + s[0].length)].map((t) => ({
      all: words(t),
      size: words(t).size,
      prose: prose(t),
    }));
    const end = s.index + s[0].length;
    const lineOf = (offset) => start + text.slice(0, offset).split("\n").length - 1;
    spanFrom = end;
    const bodies = cited.map((m) => docIndex.statements.get(m[0]).body);
    const theirs = [sentence, span].filter(
      (w) =>
        w.size >= SPAN_MIN && [...w.prose].filter((x) => bodies.some((b) => b.has(x))).length >= SPAN_SHARE * w.size,
    );
    for (const m of cited) {
      if (seen.has(m[0])) continue;
      const rule = docIndex.statements.get(m[0]);
      const stated = shared(rule.statement, sentence.all);
      const repeats =
        (stated >= STATEMENT_MIN && stated >= STATEMENT_SHARE * rule.statement.size) ||
        (!(body && pointed(m[0])) && theirs.some((w) => shared(w.prose, rule.body) >= SPAN_OWN * w.size));
      if (!repeats) continue;
      seen.add(m[0]);
      const line = lineOf(s.index + m.index);
      const unchanged = scope !== null && !touched(rel, start, text.split("\n").length);
      (unchanged ? warnings : findings).push(`${rel}:${line}: restates ${m[0]}, stated at ${rule.file}`);
    }
  }
}

// The paths an adopter exempts: the backticked path opening each top-level
// list item under the heading `named` of EXEMPT_HOME. EXEMPT_HEADING exempts
// from the position check and takes paths under docs/; DOMAIN_HEADING exempts
// from the work-file check and takes any corpus path. `checked` is the
// corpus, as repository-relative paths.
function exemptPathsOf(text, checked, findings, named = EXEMPT_HEADING) {
  const out = [];
  let fence = null;
  let comment = false;
  let section = null;
  const close = () => {
    if (section !== null && section.items === 0) {
      findings.push(`${EXEMPT_HOME}:${section.line}: "${section.heading}" names no exempt path`);
    }
    section = null;
  };
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    let raw = lines[i];
    if (comment) {
      const end = raw.indexOf("-->");
      if (end < 0) continue;
      raw = raw.slice(end + 3);
      comment = false;
    }
    const next = fenceAfter(fence, raw);
    if (next !== undefined) {
      fence = next;
      continue;
    }
    if (fence !== null) continue;
    raw = raw.replace(/<!--.*?-->/g, "");
    const open = raw.indexOf("<!--");
    if (open >= 0) {
      raw = raw.slice(0, open);
      comment = true;
    }
    const heading = raw.match(HEADING_LINE);
    if (heading) {
      if (heading[1].length > EXEMPT_LEVEL) continue;
      close();
      if (heading[1].length === EXEMPT_LEVEL && fold(heading[2]) === named) {
        section = { heading: normHeading(heading[2]), line: i + 1, items: 0 };
      }
      continue;
    }
    const item = section === null ? null : raw.match(EXEMPT_ITEM);
    if (!item) continue;
    section.items += 1;
    const declared = item[1];
    const refuse = (why) => findings.push(`${EXEMPT_HOME}:${i + 1}: exempt path ${declared} ${why}`);
    const rel = relative(repoRoot, resolve(repoRoot, declared)).split(sep).join("/");
    if (named === DOMAIN_HEADING) {
      if (isAbsolute(declared) || rel === "" || rel.startsWith("../")) {
        refuse("is not a path inside the repository");
        continue;
      }
    } else if (isAbsolute(declared) || !rel.startsWith("docs/")) {
      refuse("is not under docs/");
      continue;
    } else if (rel === "docs/adr" || rel.startsWith("docs/adr/")) {
      refuse("is a decision record path, which is skipped without an entry");
      continue;
    }
    let stat = null;
    try {
      stat = statSync(resolve(repoRoot, rel));
    } catch {
      stat = null;
    }
    const isDir = stat?.isDirectory() ?? false;
    if (stat === null || (declared.endsWith("/") ? !isDir : !isDir && !stat.isFile())) {
      refuse("does not exist");
      continue;
    }
    if (!checked.some((c) => c === rel || c.startsWith(`${rel}/`))) {
      refuse("covers no checked Markdown file");
      continue;
    }
    if (!/[\p{L}\p{N}]/u.test(item[2])) {
      refuse("carries no reason after the path");
      continue;
    }
    if (!out.some((e) => e.rel === rel)) out.push({ rel, shown: isDir ? `${rel}/` : rel });
  }
  close();
  return out;
}

function checkExcerpt(rel, abs, excerpt, findings) {
  const where = `${rel}:${excerpt.line}`;
  let source;
  try {
    source = readFileSync(resolve(dirname(abs), excerpt.target), "utf8");
  } catch {
    findings.push(`${where}: excerpt names a file that does not exist -> ${excerpt.target}`);
    return;
  }
  const body = excerpt.body.join("\n");
  if (body.trim() === "") findings.push(`${where}: excerpt is empty`);
  else if (!`\n${source.replace(/\r\n/g, "\n")}\n`.includes(`\n${body}\n`)) findings.push(`${where}: excerpt is not verbatim in ${excerpt.target}`);
}

function analyseMarkdown(rel, abs, text, isAdr, positions) {
  const findings = [];
  if (text.trim() === "") findings.push(`${rel}: empty document`);

  let hasHeading = false;
  let hasStatus = false;
  let fence = null;
  let tablePipes = null;
  // An excerpt marker's target and line, then the fenced block it names.
  let excerpt = null;
  // The line an open HTML comment started on, or null outside one.
  let comment = null;
  const lines = text.split("\n");

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (fence === null || comment !== null) {
      let rest = raw;
      for (;;) {
        if (comment === null) {
          const open = rest.indexOf("<!--");
          if (open < 0) break;
          comment = i + 1;
          rest = rest.slice(open + 4);
          continue;
        }
        const close = rest.indexOf("-->");
        const open = rest.indexOf("<!--");
        if (open >= 0 && (close < 0 || open < close)) {
          findings.push(`${rel}:${i + 1}: a comment opens inside the comment from line ${comment}; its '-->' ends that comment early and shows the rest`);
        }
        if (close < 0) break;
        comment = null;
        rest = rest.slice(close + 3);
      }
    }
    const next = fenceAfter(fence, raw);
    if (excerpt !== null && excerpt.body === null && !(next !== undefined && fence === null)) {
      findings.push(`${rel}:${excerpt.line}: excerpt marker has no fenced block on its next line`);
      excerpt = null;
    }
    if (next !== undefined) {
      fence = next;
      if (fence !== null) {
        if (excerpt !== null) excerpt.body = [];
      } else {
        if (excerpt !== null) checkExcerpt(rel, abs, excerpt, findings);
        excerpt = null;
      }
      tablePipes = null;
      continue;
    }
    if (fence !== null) {
      if (excerpt !== null) excerpt.body.push(raw);
      continue;
    }
    const excerptMatch = raw.match(EXCERPT);
    if (excerptMatch) excerpt = { target: excerptMatch[1], line: i + 1, body: null };

    const line = raw.replace(/`[^`]*`/g, "");
    checkCitations(rel, raw, lines[i - 1] ?? "", i + 1, findings, isAdr);
    if (positions) checkPositions(rel, raw, lines[i + 1] ?? "", i + 1, findings);
    if (HEADING.test(line)) hasHeading = true;
    if (STATUS.test(raw)) hasStatus = true;

    if (/^\s*\|/.test(line)) {
      const n = countPipes(line);
      if (tablePipes === null) tablePipes = n;
      else if (n !== tablePipes) {
        findings.push(`${rel}:${i + 1}: table row has ${n} columns, expected ${tablePipes}`);
      }
    } else {
      tablePipes = null;
    }

    for (const match of line.matchAll(LINK)) {
      checkLocalTarget(rel, abs, i + 1, match[1], findings);
    }
  }
  if (excerpt !== null && excerpt.body === null) {
    findings.push(`${rel}:${excerpt.line}: excerpt marker has no fenced block on its next line`);
  }

  if (!hasHeading && !frontmatter(text) && !NO_STRUCTURE.has(rel)) findings.push(`${rel}: no '# ' heading or frontmatter`);
  if (isAdr && !hasStatus) {
    findings.push(`${rel}: decision record has no Status (frontmatter 'status:' or a 'Status' line)`);
  }
  return findings;
}

const files = [];
for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith(".md")) files.push(resolve(repoRoot, entry.name));
}
for (const dir of CORPUS_DIRS) walk(resolve(repoRoot, dir), files);

let checked = 0;
const findings = [];
const corpus = [];
for (const abs of files) {
  const rel = relative(repoRoot, abs).split(sep).join("/");
  if (!rel.endsWith(".md")) continue;
  const decoded = decodeText(abs);
  if (decoded.error) {
    findings.push(`${rel}: ${decoded.error}`);
    continue;
  }
  corpus.push({ rel, abs, text: decoded.text });
}
corpus.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

const isDirectory = (abs) => {
  try {
    return statSync(abs).isDirectory();
  } catch {
    return false;
  }
};
const shippedDoctrine = resolve(scriptDir, "..", "contracts");
const doctrine = [];
if (!isDirectory(resolve(repoRoot, "contracts")) && isDirectory(shippedDoctrine)) {
  const shipped = [];
  walk(shippedDoctrine, shipped);
  for (const abs of shipped) {
    if (!abs.endsWith(".md")) continue;
    const decoded = decodeText(abs);
    if (decoded.error) continue;
    doctrine.push({ rel: `contracts/${relative(shippedDoctrine, abs).split(sep).join("/")}`, text: decoded.text });
  }
  doctrine.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

const owned = new Set(corpus.map((c) => c.rel));
for (const { rel, text } of [...corpus, ...doctrine]) {
  docIndex.headings.set(rel, headingsOf(text));
  if (/^contracts\/[^/]+\.md$/.test(rel)) ruleDefsOf(rel, text, docIndex.rules, findings);
  if (!ROUTED.test(rel) || rel === "contracts/README.md") continue;
  const { Governs: governs = "", Paths: paths } = headerOf(text);
  const globs = [...(paths ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  docIndex.routes.set(rel, { governs, globs });
  if (!owned.has(rel)) continue;
  if (governs === "") findings.push(`${rel}: no '> Governs:' line in the blockquote under its heading`);
  if (paths !== undefined && globs.length === 0) findings.push(`${rel}: '> Paths:' names no backticked glob`);
}
for (const id of docIndex.rules.keys()) docIndex.prefixes.add(id.split("-")[0]);
for (const { rel, text } of [...corpus, ...doctrine]) {
  if (/^contracts\/[^/]+\.md$/.test(rel)) ruleTextsOf(rel, text);
}
{
  const bodies = new Map();
  for (const { body } of docIndex.statements.values()) for (const w of body) bodies.set(w, (bodies.get(w) ?? 0) + 1);
  const cut = Math.max(COMMON_MIN, COMMON_SHARE * docIndex.statements.size);
  for (const [w, n] of bodies) if (n > cut) common.add(w);
  for (const { statement } of docIndex.statements.values()) for (const w of common) statement.delete(w);
}
// The restatement scope of an adopting tree: its rules come from the
// installed package, so a line it did not change can come to restate one only
// because an upgrade moved a rule's text or the common words. Such a line
// warns; a line changed since the merge base with the base ref (--base, else
// origin/HEAD, else origin/main), or a file git does not track, is a finding.
// Outside a git checkout, or with no merge base, every line is changed.
const warnings = [];
const scope = doctrine.length > 0 ? changedLines() : null;
function changedLines() {
  const git = (...args) => spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  let base = null;
  for (const ref of baseRef === null ? ["origin/HEAD", "origin/main"] : [baseRef]) {
    const found = git("merge-base", ref, "HEAD");
    if (found.status === 0) {
      base = found.stdout.trim();
      break;
    }
  }
  if (base === null) return null;
  const diff = git("diff", "-U0", "--no-color", "--no-ext-diff", "--relative", base, "--", "*.md");
  const fresh = git("ls-files", "--others", "--exclude-standard", "--", "*.md");
  if (diff.status !== 0 || fresh.status !== 0) return null;
  const lines = new Map();
  let file = null;
  for (const line of diff.stdout.split("\n")) {
    const named = /^\+\+\+ (?:b\/(.*)|\/dev\/null)$/.exec(line);
    if (named) {
      file = named[1] ?? null;
      if (file !== null && !lines.has(file)) lines.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && file !== null) {
      const from = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let n = from; n < from + count; n += 1) lines.get(file).add(n);
    }
  }
  for (const path of fresh.stdout.split("\n").filter(Boolean)) lines.set(path, "all");
  return lines;
}
// touched <rel> <first line> <count>: any of the lines changed in this scope.
function touched(rel, first, count) {
  const changed = scope.get(rel);
  if (changed === undefined) return false;
  if (changed === "all") return true;
  for (let n = first; n < first + count; n += 1) if (changed.has(n)) return true;
  return false;
}

const departures = corpus.find((c) => c.rel === EXEMPT_HOME);
const exempt = departures ? exemptPathsOf(departures.text, corpus.map((c) => c.rel), findings) : [];
const domain = departures
  ? exemptPathsOf(departures.text, corpus.map((c) => c.rel), findings, DOMAIN_HEADING)
  : [];
for (const { rel, abs, text } of corpus) {
  checked += 1;
  if (WORK_FILE.test(rel) && !domain.some((e) => rel === e.rel || rel.startsWith(`${e.rel}/`))) {
    findings.push(
      `${rel}: named as a handoff, session log, scratch or plan file. Move the work into a bead and delete the file, or, for a document of the domain, list it with its reason under "## Domain documents" in ${EXEMPT_HOME} (PLAN-01a)`,
    );
  }
  const isAdr = rel.startsWith("docs/adr/");
  const isExempt = exempt.some((e) => rel === e.rel || rel.startsWith(`${e.rel}/`));
  findings.push(...analyseMarkdown(rel, abs, text, isAdr, !isAdr && !isExempt));
  if (!isAdr) checkRestatements(rel, text, findings);
}

function emit(flag, what, text) {
  const file = emitTo[flag];
  if (file === null) return;
  try {
    if (decodeText(file).text === text) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  } catch (err) {
    console.error(`check-docs: cannot write the ${what} to ${file}: ${err.message}`);
    process.exit(2);
  }
}
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const rules = [...docIndex.rules.values()].sort(byId);

emit(
  "--emit-index",
  "index",
  `${JSON.stringify(
    {
      schema: "actionspace/docs-index@3",
      rules: rules.map(({ id, file }) => ({ id, file })),
      anchors: [...docIndex.headings.entries()].flatMap(([file, hs]) =>
        hs.map(({ level, heading }) => ({ file, level, heading })),
      ),
    },
    null,
    2,
  )}\n`,
);

// Where an installed copy of the doctrine sits under a repository root. The
// name comes from the package manifest, never a realpath: pnpm symlinks.
// A copy staged without a manifest keeps the published name.
const packageName = () => {
  try {
    return JSON.parse(readFileSync(resolve(scriptDir, "..", "package.json"), "utf8")).name;
  } catch {
    return undefined;
  }
};
const INSTALLED = `node_modules/${packageName() ?? "@yourfriendaaron/contracts"}/`;

{
  const base = doctrine.length > 0 ? INSTALLED : "";
  const guide = (rel) => rel.startsWith("contracts/guides/");
  const lines = [...docIndex.routes.entries()]
    .sort(([a], [b]) => guide(a) - guide(b) || (a < b ? -1 : a > b ? 1 : 0))
    .map(([rel, { governs, globs }]) => {
      const prefixes = [...new Set(rules.filter((r) => r.file === rel).map((r) => r.id.split("-")[0]))];
      const ids = prefixes.length > 0 ? ` (${prefixes.map((p) => `\`${p}-\``).join(", ")})` : "";
      const paths = globs.length > 0 ? ` · Paths: ${globs.map((g) => `\`${g}\``).join(", ")}` : "";
      return `- \`${base}${rel}\`${ids}: ${governs}${paths}\n`;
    });
  emit(
    "--emit-routing",
    "pointer index",
    `Generated from the contract headers.\n\n${lines.join("")}`,
  );
}

emit(
  "--emit-cites",
  "cite module",
  [
    "// Generated by check-docs --emit-cites from the contracts; never committed.",
    `export const CONTRACTS_PATH = ${JSON.stringify(INSTALLED)};`,
    "export const RULE_CITES: Readonly<Record<string, string>> = {",
    ...rules.map((r) => `  ${JSON.stringify(r.id)}: ${JSON.stringify(`${r.id} (${INSTALLED}${r.file})`)},`),
    "};",
    "",
  ].join("\n"),
);

// --write rewrites each citation of a heading that moved to one other
// contract or guide, line by line, then reports what is left.
for (const [rel, edits] of Map.groupBy(rewrites, (r) => r.rel)) {
  const abs = resolve(repoRoot, rel);
  const lines = readFileSync(abs, "utf8").split("\n");
  for (const { lineNo, from, to } of edits) {
    lines[lineNo - 1] = lines[lineNo - 1].replace(from, to);
    console.log(`check-docs: wrote ${rel}:${lineNo}: ${to}`);
  }
  writeFileSync(abs, lines.join("\n"));
}
for (const warning of warnings) {
  console.error(`check-docs: warning: ${warning}; a line this change did not touch, so an upgrade's rule text moved onto it: reword it when you next edit it`);
}

const skipped =
  exempt.length > 0 ? `; position check skipped for ${exempt.map((e) => e.shown).join(", ")}` : "";
if (findings.length > 0) {
  for (const finding of findings) console.error(`check-docs: ${finding}`);
  console.error(`check-docs: ${findings.length} finding(s) across ${checked} Markdown file(s)${skipped}`);
  process.exit(1);
}
const against = doctrine.length > 0 ? `, against ${doctrine.length} shipped contract file(s)` : "";
console.log(`ok: ${checked} Markdown file(s) checked (root, ${CORPUS_DIRS.join("/, ")}/)${against}${skipped}`);
