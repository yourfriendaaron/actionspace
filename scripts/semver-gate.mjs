#!/usr/bin/env node
// scripts/semver-gate.mjs [--base <ref>]: fails a change that breaks what the
// published packages promise unless it raises the `major=` line in
// .github/workflows/publish.yml. Every merge to the base publishes every
// package (publish.yml), so the base is the published surface, and a break
// that ships under the same major ships as a minor. Lint runs it.
//
// The comparison is against the merge base of HEAD and <ref> (default
// origin/main), read from the working tree as it stands. When HEAD's major is
// above the base's, nothing is refused. Otherwise, a break is any of:
//
//   - A shipped migration edited, deleted or renamed: a numbered file under
//     packages/*/migrations/ or any file under
//     packages/runtime-pg/migration-templates/, which an installation has
//     already applied or copied. Adding one is not a break. role-split.sql is
//     not numbered and is applied again on every run, so editing it is not one.
//   - A peer range of a package that is not private that no longer admits a
//     major it admitted (`^5.9 || ^6.0` to `^6.0.3` drops 5), named with the
//     package, the peer and the major. A floor raised within a major is not a
//     break (droppedPeerMajors, packages/contracts/bin/upgrade-manifest.mjs).
//   - A published package removed or made private.
//
// A break to a package's public types is the canary's to catch: it installs
// the packs into the reference adopter and typechecks it (scripts/canary.mjs),
// and each adopter typechecks the release it pins when it adopts it.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { droppedPeerMajors } from "../packages/contracts/bin/upgrade-manifest.mjs";

const PUBLISH = ".github/workflows/publish.yml";
const MIGRATION = /^packages\/[^/]+\/migrations\/[0-9][^/]*\.sql$|^packages\/runtime-pg\/migration-templates\//;

const fail = (msg) => {
  console.error(`semver-gate: ${msg}`);
  process.exit(2);
};
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const gitMaybe = (...args) => {
  const r = spawnSync("git", args, { encoding: "utf8" });
  return r.status === 0 ? r.stdout : null;
};

const USAGE = "usage: scripts/semver-gate.mjs [--base <ref>]";
const argv = process.argv.slice(2);
let ref = "origin/main";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--base" && argv[i + 1]) ref = argv[++i];
  else fail(USAGE);
}

const root = git("rev-parse", "--show-toplevel");
process.chdir(root);


const base = gitMaybe("merge-base", "HEAD", ref)?.trim() || fail(`no merge base between HEAD and ${ref}`);
const short = base.slice(0, 12);

// The major line.
const majorOf = (text, where) => {
  const m = text?.match(/^\s*major=(\d+)\s*$/m);
  if (!m) fail(`no major= line in ${PUBLISH} at ${where}`);
  return Number(m[1]);
};
const baseMajor = majorOf(gitMaybe("show", `${base}:${PUBLISH}`), short);
const headMajor = majorOf(existsSync(PUBLISH) ? readFileSync(PUBLISH, "utf8") : null, "the working tree");
const major = headMajor > baseMajor;

const breaks = [];

// Shipped migrations.
for (const line of git("diff", "--name-status", "-M", base, "--", "packages").split("\n").filter(Boolean)) {
  const [status, from, to] = line.split("\t");
  if (status === "A" || !MIGRATION.test(from)) continue;
  const what = status === "D" ? "deleted" : status.startsWith("R") ? `renamed to ${to}` : "edited";
  breaks.push(`${from}: a shipped migration ${what}; add a new one instead`);
}

// Peer ranges: a published package's peer that no longer admits a major it
// admitted breaks every adopter on that major. A floor raised within a major
// does not; the upgrade manifest names the move.
for (const name of (gitMaybe("ls-tree", "--name-only", `${base}:packages`) ?? "").split("\n").filter(Boolean)) {
  const file = `packages/${name}/package.json`;
  const before = gitMaybe("show", `${base}:${file}`);
  if (!before || !existsSync(file)) continue;
  const was = JSON.parse(before);
  const now = JSON.parse(readFileSync(file, "utf8"));
  if (was.private || now.private) continue;
  for (const [peer, range] of Object.entries(was.peerDependencies ?? {})) {
    const next = now.peerDependencies?.[peer];
    if (next === undefined) continue;
    const dropped = droppedPeerMajors(range, next);
    if (dropped.length > 0)
      breaks.push(`${now.name ?? was.name}: peer ${peer} ${range} -> ${next} drops major ${dropped.join(", ")}, which adopters on it can no longer install`);
  }
}

// Published packages: one the base published that is gone or private breaks
// every adopter that installs it.
for (const name of (gitMaybe("ls-tree", "--name-only", `${base}:packages`) ?? "").split("\n").filter(Boolean)) {
  const before = gitMaybe("show", `${base}:packages/${name}/package.json`);
  if (!before || JSON.parse(before).private) continue;
  const file = `packages/${name}/package.json`;
  if (!existsSync(file) || JSON.parse(readFileSync(file, "utf8")).private)
    breaks.push(`${JSON.parse(before).name}: the package is gone or private`);
}

if (major) {
  console.log(`semver-gate: major ${baseMajor} -> ${headMajor} at ${PUBLISH}; a major may break anything`);
  process.exit(0);
}
if (breaks.length === 0) {
  console.log(`semver-gate: no break against ${short} under major ${baseMajor}`);
  process.exit(0);
}
console.error(`semver-gate: ${breaks.length} break(s) against ${short}, and ${PUBLISH} keeps major=${baseMajor}:`);
for (const b of breaks) console.error(`  ${b}`);
console.error(`Raise major= in ${PUBLISH} to ${baseMajor + 1} in this change.`);
process.exit(1);
