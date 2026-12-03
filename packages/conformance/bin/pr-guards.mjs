#!/usr/bin/env node
// pr-guards: runs the bypass guards of ../src/bypass.ts and the guards on how
// work is run of ../src/workflow-guards.ts over a pull request, in the
// repository of the current directory. A step of the gate's `verify` job
// (`WF-18`), after the build.
//
//   pr-guards --base <sha> --head <sha> [--guard <name>]...
//     [--destructive-wrapper <name>]...
//
// The diff is `base...head` (what the pull request adds since the merge base);
// the tree is the head's. `--guard` names a guard to run (suppressions,
// lint-config, auto-confirm, supply-chain, destructive-scripts,
// agent-baseline, append-only-migrations); with none named every guard runs.
// `--destructive-wrapper` names this repository's safety wrapper for
// destructive-scripts. No guard reads a CI file: the adopter's own CI holds
// what a rule asks of it. Exit 0 when every guard run passes, 1 on a finding,
// 2 on a usage or git error.
import { execFileSync } from "node:child_process";
import { posix } from "node:path";

const USAGE =
  "usage: pr-guards --base <sha> --head <sha> [--guard <suppressions|lint-config|auto-confirm|supply-chain|destructive-scripts|agent-baseline|append-only-migrations>]... [--destructive-wrapper <name>]...";

function fail(message) {
  process.stderr.write(`pr-guards: ${message}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
let base;
let head;
const named = [];
const wrappers = [];
for (let i = 0; i < args.length; i += 2) {
  if (args[i] === "--dependency-scanner")
    fail("--dependency-scanner was removed in 11.0.0: the core reads no CI file, so your own CI holds the scheduled audit (SEC-19c). Drop the flag");
  const value = args[i + 1];
  if (value === undefined || value === "") fail(USAGE);
  if (args[i] === "--base") base = value;
  else if (args[i] === "--head") head = value;
  else if (args[i] === "--guard") named.push(value);
  else if (args[i] === "--destructive-wrapper") wrappers.push(value);
  else fail(USAGE);
}
if (!base || !head) fail(USAGE);

function git(...argv) {
  return execFileSync("git", argv, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
}
// The file's text at a commit, or undefined where the commit has no such file.
function show(rev, path) {
  try {
    return git("show", `${rev}:${path}`);
  } catch {
    return undefined;
  }
}

let bypass;
let workflow;
let severity;
let warnFirstRead;
try {
  bypass = await import("../dist/bypass.js");
  severity = await import("../dist/severity.js");
  warnFirstRead = await import("../dist/warn-first.js");
  workflow = await import("../dist/workflow-guards.js");
} catch (err) {
  fail(`the conformance package is not built (${err.code ?? err.message})`);
}

let guards;
try {
  guards = bypass.selectGuards(named);
} catch (err) {
  fail(`${err.message}\n${USAGE}`);
}

const verdicts = [];
try {
  for (const rev of [base, head]) git("rev-parse", "--verify", "--quiet", `${rev}^{commit}`);
  const mergeBase = git("merge-base", base, head).trim();

  if (guards.includes("suppressions")) {
    // No textconv or external driver; a source file the diff shows as binary
    // has no hunks, so changedSources judges it whole. Binary files are not
    // diffed as text, so a PR's large binaries cannot overflow the buffer.
    const plain = ["--no-ext-diff", "--no-textconv", "--no-renames", mergeBase, head];
    const diff = git("-c", "core.quotePath=false", "diff", "-U0", "--no-color", ...plain);
    const numstat = git("diff", "--numstat", "-z", ...plain);
    verdicts.push(bypass.checkSuppressions(bypass.changedSources(numstat, diff, (path) => show(head, path))));
  }

  if (guards.includes("lint-config")) {
    const configs = git("-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", "-z", mergeBase, head)
      .split("\0")
      .filter((path) => bypass.isGuardedConfig(path))
      .map((path) => ({ path, base: show(mergeBase, path), head: show(head, path) }));
    // A rule a goes_red entry lists may be set to warn below its error (`WF-19a`).
    const warnFirst = warnFirstRead.readWarnFirst(process.cwd());
    const ids = warnFirst === undefined ? new Set() : severity.warnFirstIds(warnFirst.installed, warnFirst.exempt);
    verdicts.push(bypass.checkLintConfig(configs, ids));
  }

  const treeGuards = ["auto-confirm", "supply-chain", "destructive-scripts", "agent-baseline"].filter((name) => guards.includes(name));
  if (treeGuards.length > 0) {
    // The head tree's guarded files. A link is read as the file it names
    // inside the tree, through further links, under the link's own path.
    const entries = new Map();
    for (const record of git("ls-tree", "-r", "-z", head).split("\0")) {
      const tab = record.indexOf("\t");
      if (tab > 0) entries.set(record.slice(tab + 1), record.slice(0, 6));
    }
    const files = [];
    for (const [path, mode] of entries) {
      if (!workflow.isWorkflowGuardPath(path) || mode === "160000") continue;
      let at = path;
      for (let hops = 0; entries.get(at) === "120000" && hops < 8; hops += 1) {
        const target = show(head, at);
        at = target === undefined ? "" : posix.normalize(posix.join(posix.dirname(at), target));
      }
      if (!entries.get(at)?.startsWith("100")) continue;
      const text = show(head, at);
      if (text !== undefined) files.push({ path, text, executable: entries.get(at) === "100755" });
    }
    if (treeGuards.includes("auto-confirm")) verdicts.push(workflow.checkAutoConfirm(files, { wrappers }));
    if (treeGuards.includes("supply-chain")) verdicts.push(workflow.checkSupplyChainConfig({ workspace: show(head, "pnpm-workspace.yaml") }));
    if (treeGuards.includes("destructive-scripts")) verdicts.push(workflow.checkDestructiveScripts(files, { wrappers }));
    if (treeGuards.includes("agent-baseline")) {
      // The harness settings the pull request started from.
      const baseSettings = git("ls-tree", "-r", "-z", "--name-only", mergeBase)
        .split("\0")
        .filter((path) => workflow.isHarnessSettings(path))
        .map((path) => ({ path, text: show(mergeBase, path) ?? "" }));
      verdicts.push(workflow.checkAgentBaseline(files, { baseSettings }));
    }
  }

  if (guards.includes("append-only-migrations")) {
    // What the pull request changes since the merge base, a rename as a
    // deletion and an addition; the standing files are the base's own.
    // Raw records carry each side's content id, which tells a change of
    // mode from an edit and a move from a deletion.
    const STATUS = { A: "added", M: "modified", D: "deleted", T: "modified" };
    const NONE = /^0+$/;
    const fields = git("-c", "core.quotePath=false", "diff", "--raw", "--abbrev=40", "--no-renames", "-z", mergeBase, head).split("\0");
    const changes = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const path = fields[i + 1];
      if (!workflow.isMigrationsPath(path)) continue;
      const [, , before, after, letter] = fields[i].split(" ");
      const status = STATUS[letter] ?? letter;
      changes.push({
        path,
        status,
        text: status === "added" ? show(head, path) : undefined,
        before: NONE.test(before) ? undefined : before,
        after: NONE.test(after) ? undefined : after,
      });
    }
    const standing = git("ls-tree", "-r", "-z", "--name-only", base).split("\0").filter((path) => workflow.isMigrationFile(path));
    verdicts.push(workflow.checkMigrationsAppendOnly({ changes, standing }));
  }
} catch (err) {
  fail(String(err.stderr || err.message).trim());
}

const ok = verdicts.every((verdict) => verdict.ok);
const out = ok ? process.stdout : process.stderr;
out.write(`${verdicts.map((verdict) => `pr-guards: ${verdict.report}`).join("\n")}\n`);
process.exit(ok ? 0 : 1);
