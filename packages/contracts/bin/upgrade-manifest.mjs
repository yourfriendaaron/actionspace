#!/usr/bin/env node
// upgrade-manifest: the upgrade manifest every actionspace release ships in
// @yourfriendaaron/contracts as upgrade/<version>.json, the one record of what
// an adopter does to move onto that release (ADOPTION.md "Moving up: staying
// current"). Stdlib only.
//
//   upgrade-manifest show --from <version> [--to <version>] [--pre] [--dir <upgrade dir>]
//       For an adopter, after the bump: every shipped manifest above <from> and
//       at or below <to> (default: the newest), oldest first, as one JSON
//       document. Reads the installed package's upgrade/ directory by default.
//       A version is X.Y.Z or X.Y.Z-rc.K, and an rc of X.Y.Z sorts before it;
//       build metadata (X.Y.Z+<anything>) is ignored. In a release candidate's pack
//       (its package.json version X.Y.Z-rc.K) the manifest X.Y.Z is the open
//       minor's, still growing, and only --pre lists it.
//
//   upgrade-manifest apply --from <version> [--to <version>] [--pre] [--dry-run] --root <dir> [--dir <upgrade dir>]
//       For an adopter, after the bump: runs the `apply` script of each step
//       in the manifests show picks, in version order, as
//       `node <script> --root <dir>` from <dir> (WF-29a). Exit 0 is done;
//       anything else stops apply with that step named. --dry-run prints the
//       scripts without running them.
//
//   upgrade-manifest build --version <version> [--notes <file>] [--dir <upgrade dir>] [--published <tarball|dir|none>]
//       For publish: assigns each change file to the release that first
//       carried it and writes upgrade/<version>.json, the open minor's
//       manifest, which every rc of the minor rebuilds and its stable carries
//       unchanged, then the release body as Markdown to <file>. Every older
//       manifest is copied from the published contracts pack (WF-29a): by
//       default `npm pack <this package>@latest`, which rebuilds them from the
//       change files when it fetches nothing; --published names the pack, or
//       its unpacked directory, and `none` rebuilds them. Each gated release's steps end with those derived
//       from what changed since the release before it: one for every peer
//       floor a published package raised ("Move <peer> to >= <floor>"), so a
//       raised floor needs no change file, and one for every published
//       package whose shipped Sass changed ("Compile it again"), so an
//       adopter that commits a stylesheet built from it rebuilds it. A
//       release carries only the derived steps of kinds that existed when it
//       was published (DERIVED_FROM): build rewrites every manifest, and a step
//       added to one already shipped reaches no adopter that moved past it.
//       --dir writes the manifests there instead of the package's upgrade/.
//
//   upgrade-manifest check [--base <ref>] [--head <ref>] [--exempt dependency-bot]
//       For the gate: validates every change file, then fails a range that
//       touches what an adopter meets (MOVES, below) and adds no unpinned
//       change file, and a range that removes, moves or re-pins one. A
//       published package's exports, bin, files, private flag, or peers
//       (peerDependencies and peerDependenciesMeta) are what an adopter meets,
//       except a peer floor raised with no ceiling lowered: publish derives its
//       step. A peer added, removed or lowered still owes a change file.
//       --base defaults to origin/main; a base that does not resolve skips the
//       range check and says so. A stable release's manifest never changes:
//       the range may not edit a change file that a stable v* tag's manifest
//       lists unless it leaves the file as it is at that tag or as RESTATED
//       holds it. A range that edits a rule's text says whether its meaning changed: a rewordings
//       line or a rule_meanings entry (ruleEditProblems). A route, capability
//       or exported list entry the range gains or drops in shipped source is
//       named by a change file it adds (sourceDelta, below).
//
//   upgrade-manifest delta --version <version>
//       For publish: the same source delta from the newest stable tag below
//       <version> to HEAD, held to the change files added since.
//
// A CHANGE FILE is upgrade/changes/<slug>.json, written by the landing that
// makes the change; one file per landing, so two landings never conflict on
// it. Every key but `release` and `none` is a section, each an array, each
// optional:
//
//   goes_red              { id, kind, what, silencer, warn?, error? }: a check
//                         that warns from its release, then errors at `error`:
//                         by default the next major for kinds lint-rule and
//                         conformance (WF-19a), the next minor for the others.
//   steps                 { when, do, apply? }: an adopter action, `when` naming
//                         the repositories it applies to ("every app", "an app
//                         that runs agents"). `apply`, for a step taken without
//                         judgement, is upgrade/apply/<slug>.mjs in this
//                         package: an idempotent node script `apply` runs with
//                         --root <adopter root>.
//   migrations            { package, files, grants? }: shipped migrations and
//                         the grants to paste into role-split.sql again.
//   roles_and_production  { what, readback? }: new roles, prerequisites such as
//                         CREATEROLE, and the readback to run before deploy.
//   exports               { package, name, change }: an export added, removed or
//                         changed, which an exact-export battery or story gate
//                         meets.
//   fixtures              { what, grep? }: a behaviour change that breaks an
//                         adopter's tests rather than its code, with a pattern
//                         that finds every site at once.
//   log_events            { event, change, what? }: a catalogue event added,
//                         removed or changed.
//   workflow_tools        { path, what }: a shipped workflow template that
//                         changed; releases before 10.0.0 carry it.
//   traps                 { what }: anything else an adopter learns by running.
//   rule_meanings         { rule, what }: a rule whose meaning the landing
//                         changes, so each departure citing it is read again;
//                         an edit that only rewords a rule is a
//                         contracts/rewordings line instead (check, below).
//
// `none: "<why>"` with no section says the landing changes nothing an adopter
// meets. `release: "<version>"` pins a change file to one of the BACKFILLED
// releases, published before the manifest existed; any other file's release is the oldest stable v* tag (never an rc's)
// whose commit contains the commit that added it, or the version being built.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");
export const UPGRADE = join(PACKAGE, "upgrade");
export const CHANGES = join(UPGRADE, "changes");

export const SECTIONS = {
  goes_red: { required: ["id", "kind", "what", "silencer"], optional: ["warn", "error"] },
  steps: { required: ["when", "do"], optional: ["apply"] },
  migrations: { required: ["package", "files"], optional: ["grants"] },
  roles_and_production: { required: ["what"], optional: ["readback"] },
  exports: { required: ["package", "name", "change"], optional: [] },
  fixtures: { required: ["what"], optional: ["grep"] },
  log_events: { required: ["event", "change"], optional: ["what"] },
  workflow_tools: { required: ["path", "what"], optional: [] },
  traps: { required: ["what"], optional: [] },
  rule_meanings: { required: ["rule", "what"], optional: [] },
};
export const GOES_RED_KINDS = ["lint-rule", "conformance", "check-docs", "script"];
const CHANGE_KINDS = ["added", "removed", "changed"];
/** A stable release: a v* tag and a manifest's name. */
const VERSION = /^\d+\.\d+\.\d+$/;
/** A version show and apply read: a stable, an rc of one, either with build metadata (a candidate's). */
const ANY_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?(?:\+[0-9A-Za-z.-]+)?$/;
/** Where a step's apply script lives in this package. */
const APPLY = /^upgrade\/apply\/[a-z0-9][a-z0-9-]*\.mjs$/;
/** The goes_red kinds whose error defaults to the next major (WF-19a); the others error at the next minor. */
export const MAJOR_KINDS = ["lint-rule", "conformance"];
/** Every release from this one on carries a manifest the gate required; those before it, only the backfilled ones. */
export const GATED_FROM = "7.1.0";
/** The release each derived step kind first shipped in; a release below it carries none of that kind. */
export const DERIVED_FROM = { peerFloors: "8.0.0", stylesheets: "8.15.0" };
export const BACKFILLED = ["3.0.0", "3.11.0", "3.18.0", "3.19.0", "3.21.0", "4.0.0", "5.0.0", "6.0.0", "7.0.0"];

// What an adopter meets: a range touching one of these owes a change file.
// The doctrine, the templates and the contracts bins ship in
// @yourfriendaaron/contracts; a published package's shipped source, bins,
// baselines and its exports, bin, files and peer fields are read separately
// (shipsSource, manifestFieldsMoved).
export const MOVES = [
  /^contracts\//,
  /^templates\//,
  /^packages\/[^/]+\/migrations\//,
  /^packages\/runtime-pg\/migration-templates\//,
  /^packages\/conformance\/src\//,
  /^packages\/[^/]+\/src\/log-events\.ts$/,
];

// What a canary tier runs or records: a change to one is a change an
// adopter's own tests see (contracts/guides/enforcement.md's canary row), so a
// range that modifies or deletes one needs an added change file whose JSON
// text names the path literally. A path first added in the range owes nothing.
export const CANARY_PATHS = [
  /^templates\/ui-bundle\.test\.ts$/,
  /^templates\/pointer-focus\.spec\.ts$/,
  /^packages\/[^/]+\/migrations\/role-split\.sql$/,
  /^packages\/runtime-pg\/src\/grants\.ts$/,
  /^packages\/design-system\/_pointer-focus\.scss$/,
];

// What a dependency bot's pin bump touches. --exempt dependency-bot lets a
// range through when every path it moves is one of these: adopters meet a
// new pin through their own dependency bot.
export const DEPENDENCY_PINS = [/(^|\/)package\.json$/, /(^|\/)pnpm-lock\.yaml$/];

// Released change files the director let be restated, each to one exact text
// (its sha256): a name that may not be public leaves each.
const RESTATED = new Map([
  ["packages/contracts/upgrade/changes/press-guard.json", "b0ef2fc9c438e37640953216e9c9fca118bfa5bf5be30654539a994843f7247a"],
  ["packages/contracts/upgrade/changes/adopter-ask-acceptance.json", "88ad0043aad4fe64973dff9a073499ac9e919e4d7c65f35c9371ab8d8b0555d9"],
]);
// Released change files the director let leave: hashes of their paths, since
// a path can itself hold a name that may not be public.
const REMOVED = new Set([
  "ac805fd6eb845650c3682d4fe5b764121f24334a0c318879b93f98d4c7034957",
  "89b92d10d47123a3c16fc4f9dd5507b7182b5a9ad8acc956dcadcd1b2982e93d",
  "4e0bb9a5281b0d0070e9195f456fb0d1634d57eff3a11adf9a06ad746c5f88cc",
]);
// Released change files under a new name, each to the stable that lists its
// record, so no later manifest lists it again.
const RENAMED = new Map([
  ["packages/contracts/upgrade/changes/check-land-speed.json", "11.40.0"],
  ["packages/contracts/upgrade/changes/adopter-templates-worktrees.json", "11.40.0"],
]);
const removable = (path) => REMOVED.has(createHash("sha256").update(path).digest("hex"));
const restated = (path, text) => text !== null && RESTATED.get(path) === createHash("sha256").update(text).digest("hex");

const fail = (message) => {
  process.stderr.write(`upgrade-manifest: ${message}\n`);
  process.exit(1);
};

/** X.Y.Z, X.Y.Z-rc.K and either with build metadata, as [major, minor, patch, rc] (rc Infinity for a stable); null otherwise. */
export const parseVersion = (version) => {
  const m = ANY_VERSION.exec(String(version));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? Infinity : Number(m[4])] : null;
};

/** Semver order: an rc of X.Y.Z sorts before X.Y.Z, and build metadata is ignored. */
export const compareVersions = (a, b) => {
  const pa = parseVersion(a) ?? [...a.split(".").map(Number), Infinity];
  const pb = parseVersion(b) ?? [...b.split(".").map(Number), Infinity];
  for (let i = 0; i < 4; i += 1) if (pa[i] !== pb[i]) return pa[i] === Infinity ? 1 : pb[i] === Infinity ? -1 : pa[i] - pb[i];
  return 0;
};

/** The release a goes_red entry errors at when it names none: the next major for MAJOR_KINDS, else the next minor. */
export const defaultError = (kind, release) => (MAJOR_KINDS.includes(kind) ? `${Number(release.split(".")[0]) + 1}.0.0` : nextMinor(release));

export const nextMinor = (version) => {
  const [major, minor] = version.split(".");
  return `${major}.${Number(minor) + 1}.0`;
};

const BOUND = /^(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;
const cmp = (a, b) => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : compareVersions(a, b));
const join3 = (parts) => parts.join(".");

/** One comparator's floor and ceiling (exclusive; null when open), or null when it is not one this reads. */
const comparator = (text) => {
  const [, op, rest] = /^(\^|~|>=|<|=)?(.*)$/.exec(text);
  if (rest === "*" || rest === "") return op === undefined ? { floor: "0.0.0", ceiling: null } : null;
  const match = BOUND.exec(rest.replace(/^v/, ""));
  if (!match) return null;
  const given = match.slice(1).map((part) => (part === undefined || /^[xX*]$/.test(part) ? undefined : Number(part)));
  const precision = given.findIndex((part) => part === undefined);
  const known = precision === -1 ? 3 : precision;
  if (given.slice(known).some((part) => part !== undefined)) return null;
  const [major, minor = 0, patch = 0] = given;
  const floor = join3([major, minor, patch]);
  if (op === ">=") return known === 3 ? { floor, ceiling: null } : null;
  if (op === "<") return known === 3 ? { floor: "0.0.0", ceiling: floor } : null;
  if (op === "^") {
    if (major > 0 || known === 1) return { floor, ceiling: join3([major + 1, 0, 0]) };
    if (minor > 0 || known === 2) return { floor, ceiling: join3([0, minor + 1, 0]) };
    return { floor, ceiling: join3([0, 0, patch + 1]) };
  }
  if (op === "~") return { floor, ceiling: known === 1 ? join3([major + 1, 0, 0]) : join3([major, minor + 1, 0]) };
  if (known === 3) return { floor, ceiling: join3([major, minor, patch + 1]) };
  return { floor, ceiling: known === 1 ? join3([major + 1, 0, 0]) : join3([major, minor + 1, 0]) };
};

/**
 * Each `||` alternative of a peer range as the floor it starts at and the
 * ceiling it stops below (null when open); null for a range this does not
 * read (a prerelease, a hyphen range, `workspace:`).
 */
export const peerIntervals = (range) => {
  if (typeof range !== "string") return null;
  const intervals = [];
  for (const alternative of range.split("||")) {
    const parts = alternative.trim().split(/\s+/).filter(Boolean);
    let low = "0.0.0";
    let high = null;
    for (const part of parts.length > 0 ? parts : ["*"]) {
      const bound = comparator(part);
      if (!bound) return null;
      if (compareVersions(bound.floor, low) > 0) low = bound.floor;
      if (cmp(bound.ceiling, high) < 0) high = bound.ceiling;
    }
    intervals.push({ floor: low, ceiling: high });
  }
  return intervals;
};

/** A peer range's floor, the lowest version it admits, and its ceiling, the version it stops below (null when open), across its alternatives. */
export const peerRange = (range) => {
  const intervals = peerIntervals(range);
  if (!intervals) return null;
  let floor;
  let ceiling;
  for (const { floor: low, ceiling: high } of intervals) {
    if (floor === undefined || compareVersions(low, floor) < 0) floor = low;
    if (ceiling === undefined || cmp(high, ceiling) > 0) ceiling = high;
  }
  return { floor, ceiling };
};

/**
 * The majors a peer range admitted that the new one admits none of, oldest
 * first; `"<n> and above"` when the old range was open from n on and the new
 * one is not. A floor raised within a major drops none. Empty when either
 * range is one this does not read.
 */
export const droppedPeerMajors = (before, after) => {
  const was = peerIntervals(before);
  const now = peerIntervals(after);
  if (!was || !now) return [];
  const major = (version) => Number(version.split(".")[0]);
  // The ceiling's last admitted major: X.0.0 stops before X; X.m.p (m or p > 0) still admits X.
  const top = ({ ceiling }) => (ceiling === null ? Infinity : /^\d+\.0\.0$/.test(ceiling) ? major(ceiling) - 1 : major(ceiling));
  const admits = (intervals, m) => intervals.some((interval) => major(interval.floor) <= m && top(interval) >= m);
  // What a range admits changes only at a floor's major or one past a
  // ceiling's, so the walk visits those points, never each major between
  // them: a range of `>=99999999.0.0` costs as much as `^5`. A long run of
  // dropped majors is named as one span.
  const points = [
    ...new Set([0, ...[...was, ...now].flatMap((interval) => [major(interval.floor), top(interval) + 1])]),
  ]
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const dropped = [];
  points.forEach((start, index) => {
    if (!admits(was, start) || admits(now, start)) return;
    const end = index + 1 < points.length ? points[index + 1] - 1 : Infinity;
    if (end === Infinity) dropped.push(`${start} and above`);
    else if (end - start < 16) for (let m = start; m <= end; m += 1) dropped.push(String(m));
    else dropped.push(`${start} to ${end}`);
  });
  return dropped;
};

/**
 * How a published package's peers moved between two of its manifests: the
 * peers whose floor rose with no ceiling lowered, which publish turns into
 * steps, and whether anything else about them moved (a peer added, removed,
 * lowered or narrowed from above, a range this does not read, or
 * peerDependenciesMeta), which a change file has to say.
 */
export const peerMoves = (before, after) => {
  const was = before.peerDependencies ?? {};
  const now = after.peerDependencies ?? {};
  const raised = [];
  let other = JSON.stringify(before.peerDependenciesMeta ?? {}) !== JSON.stringify(after.peerDependenciesMeta ?? {});
  for (const peer of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (was[peer] === now[peer]) continue;
    const from = peerRange(was[peer]);
    const to = peerRange(now[peer]);
    if (from && to && compareVersions(to.floor, from.floor) > 0 && cmp(to.ceiling, from.ceiling) >= 0) {
      raised.push({ peer, range: now[peer], floor: to.floor, optional: Boolean(after.peerDependenciesMeta?.[peer]?.optional) });
    } else {
      other = true;
    }
  }
  return { raised, other };
};

/** The adopter's step for one raised peer floor of `name`. */
export const peerStep = (name, { peer, range, floor, optional }) => ({
  when: `an adopter that installs ${name}`,
  do: `${optional ? `If it installs ${peer}, move it` : `Move ${peer}`} to >= ${floor}: ${name}'s peer range for it is now ${range}, the ${peer} actionspace tests on.`,
});

/** The problems with one parsed change file, as sentences; empty when it holds. */
export const validateChange = (slug, change) => {
  const problems = [];
  if (change === null || typeof change !== "object" || Array.isArray(change)) return [`${slug}: not an object`];
  const sections = Object.keys(change).filter((key) => key !== "release" && key !== "none");
  for (const key of sections) {
    const shape = SECTIONS[key];
    if (!shape) {
      problems.push(`${slug}: unknown section "${key}"`);
      continue;
    }
    const entries = change[key];
    if (!Array.isArray(entries) || entries.length === 0) {
      problems.push(`${slug}: ${key} is not a non-empty array`);
      continue;
    }
    entries.forEach((entry, i) => {
      const where = `${slug}: ${key}[${i}]`;
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        problems.push(`${where} is not an object`);
        return;
      }
      for (const field of shape.required) {
        const value = entry[field];
        const filled = field === "files" ? Array.isArray(value) && value.length > 0 : typeof value === "string" && value.trim() !== "";
        if (!filled) problems.push(`${where} lacks ${field}`);
      }
      for (const field of Object.keys(entry)) {
        if (!shape.required.includes(field) && !shape.optional.includes(field)) problems.push(`${where} has unknown field "${field}"`);
      }
      if (key === "steps" && "apply" in entry && !(typeof entry.apply === "string" && APPLY.test(entry.apply)))
        problems.push(`${where} apply "${entry.apply}" is not upgrade/apply/<slug>.mjs`);
      if (key === "rule_meanings" && !/^[A-Z]{2,6}-[0-9]{2}$/.test(entry.rule ?? "")) problems.push(`${where} rule "${entry.rule}" is not a rule id`);
      if (key === "goes_red" && !GOES_RED_KINDS.includes(entry.kind)) problems.push(`${where} kind "${entry.kind}" is not one of ${GOES_RED_KINDS.join(", ")}`);
      if ((key === "exports" || key === "log_events") && !CHANGE_KINDS.includes(entry.change)) {
        problems.push(`${where} change "${entry.change}" is not one of ${CHANGE_KINDS.join(", ")}`);
      }
    });
  }
  if ("none" in change) {
    if (typeof change.none !== "string" || change.none.trim() === "") problems.push(`${slug}: none gives no reason`);
    if (sections.length > 0) problems.push(`${slug}: none sits beside sections`);
  } else if (sections.length === 0) {
    problems.push(`${slug}: no section and no none`);
  }
  if ("release" in change && !(typeof change.release === "string" && BACKFILLED.includes(change.release)))
    problems.push(`${slug}: release "${change.release}" is not a backfilled release (${BACKFILLED.join(", ")}); a new change file carries no pin`);
  return problems;
};

/** Every change file under `dir`, parsed and validated; exits on a problem. */
export const readChanges = (dir = CHANGES) => {
  if (!existsSync(dir)) return [];
  const changes = [];
  const problems = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries.filter((entry) => !entry.isFile())) problems.push(`${entry.name}: a change file sits directly in ${relative(PACKAGE, dir) || dir}, never in a subdirectory`);
  for (const file of entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => entry.name).sort()) {
    const slug = file.slice(0, -".json".length);
    let change;
    try {
      change = JSON.parse(readFileSync(join(dir, file), "utf8"));
    } catch (error) {
      problems.push(`${slug}: ${error.message}`);
      continue;
    }
    problems.push(...validateChange(slug, change));
    // An apply script ships beside the change files, in the package's upgrade/apply/.
    for (const step of Array.isArray(change?.steps) ? change.steps : []) {
      if (typeof step?.apply === "string" && APPLY.test(step.apply) && !existsSync(join(dir, "..", "..", step.apply))) problems.push(`${slug}: apply ${step.apply} does not exist`);
    }
    changes.push({ slug, file: join(dir, file), change });
  }
  if (problems.length > 0) fail(`change files refused:\n  ${problems.join("\n  ")}`);
  return changes;
};

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitOk = (args, cwd) => {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
};

/** The oldest stable release whose v* tag holds the commit that added `path`, or undefined; an rc tag is no release. */
const stableOf = (path, root) => {
  const added = gitOk(["log", "--diff-filter=A", "--format=%H", "--", path], root)?.split("\n").filter(Boolean).at(-1);
  if (!added) return undefined;
  return (gitOk(["tag", "--contains", added, "--list", "v*"], root) ?? "")
    .split("\n")
    .map((tag) => tag.trim().replace(/^v/, ""))
    .filter((tag) => VERSION.test(tag))
    .sort(compareVersions)[0];
};

/** The release a change file first shipped in: its pin, else the oldest stable tag holding the commit that added it, else `current`. */
const releaseOf = ({ file, change }, current, root) => change.release ?? RENAMED.get(relative(root, file)) ?? stableOf(relative(root, file), root) ?? current;

/**
 * The manifests, keyed by release, from the change files, with `derived`, a
 * map of release to the steps publish derives for it (derivedSteps), after
 * each release's own. `current` is always present.
 */
export const assemble = (changes, current, root, derived = new Map()) => {
  const releases = new Map([[current, []]]);
  for (const entry of changes) {
    const release = releaseOf(entry, current, root);
    if (compareVersions(release, current) > 0) fail(`${entry.slug} names release ${release}, above the version being built, ${current}`);
    if (!releases.has(release)) releases.set(release, []);
    releases.get(release).push(entry);
  }
  for (const release of derived.keys()) if (!releases.has(release)) releases.set(release, []);
  const manifests = new Map();
  for (const [release, entries] of [...releases].sort(([a], [b]) => compareVersions(a, b))) {
    const manifest = { release, changes: entries.map(({ slug }) => slug) };
    for (const key of Object.keys(SECTIONS)) {
      manifest[key] = entries.flatMap(({ change }) => change[key] ?? []);
    }
    manifest.steps.push(...(derived.get(release) ?? []));
    manifest.goes_red = manifest.goes_red.map((check) => ({ ...check, warn: check.warn ?? release, error: check.error ?? defaultError(check.kind, release) }));
    manifests.set(release, manifest);
  }
  return manifests;
};

const LABELS = {
  steps: "Steps",
  goes_red: "Goes red",
  migrations: "Migrations",
  roles_and_production: "Roles and production",
  exports: "Exports",
  fixtures: "Fixtures",
  log_events: "Log events",
  workflow_tools: "Workflow tools",
  traps: "Traps",
  rule_meanings: "Rule meanings",
};

const line = (key, entry) => {
  switch (key) {
    case "steps":
      return `**${entry.when}:** ${entry.do}`;
    case "goes_red":
      return `\`${entry.id}\` (${entry.kind}, warns ${entry.warn}, errors ${entry.error}): ${entry.what} Meanwhile: ${entry.silencer}`;
    case "migrations":
      return `${entry.package}: ${entry.files.map((file) => `\`${file}\``).join(", ")}${entry.grants ? `. Grants: ${entry.grants}` : ""}`;
    case "roles_and_production":
      return `${entry.what}${entry.readback ? ` Readback: ${entry.readback}` : ""}`;
    case "exports":
      return `${entry.package} \`${entry.name}\` ${entry.change}`;
    case "fixtures":
      return `${entry.what}${entry.grep ? ` Find them: \`${entry.grep}\`` : ""}`;
    case "log_events":
      return `\`${entry.event}\` ${entry.change}${entry.what ? `: ${entry.what}` : ""}`;
    case "rule_meanings":
      return `\`${entry.rule}\`: ${entry.what}`;
    case "workflow_tools":
      return `\`${entry.path}\`: ${entry.what}`;
    default:
      return entry.what;
  }
};

/** The release body: what the adopter does, section by section. */
export const render = (manifest) => {
  const out = [`Upgrade manifest for ${manifest.release}: \`@yourfriendaaron/contracts/upgrade/${manifest.release}.json\`. After the bump, \`pnpm exec upgrade-manifest show --from <your old version>\` prints every manifest since.`];
  let any = false;
  for (const key of Object.keys(LABELS)) {
    if (manifest[key].length === 0) continue;
    any = true;
    out.push("", `## ${LABELS[key]}`, "", ...manifest[key].map((entry) => `- ${line(key, entry)}`));
  }
  if (!any) out.push("", "Nothing an adopter does: bump the pins and run the tiers.");
  return `${out.join("\n")}\n`;
};

/** The flags that take no value. */
const SWITCHES = ["pre", "dry-run"];

/** The flags each subcommand takes; any other is refused, so a misspelled one never runs as its default. */
const FLAGS = {
  show: ["from", "to", "pre", "dir"],
  apply: ["from", "to", "pre", "dry-run", "root", "dir"],
  build: ["version", "notes", "dir", "published"],
  check: ["base", "head", "exempt"],
  delta: ["version"],
};

const args = (command, argv) => {
  const out = {};
  const accepted = FLAGS[command];
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag.startsWith("--")) fail(`unexpected argument ${flag}`);
    if (!accepted.includes(flag.slice(2))) fail(`${command} takes no ${flag}; it takes ${accepted.map((name) => `--${name}`).join(", ")}`);
    if (SWITCHES.includes(flag.slice(2))) {
      out[flag.slice(2)] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) fail(`${flag} needs a value`);
    out[flag.slice(2)] = value;
    i += 1;
  }
  return out;
};

/** Every package manifest under packages/ at `ref`, or in the working tree when `ref` is null, keyed by directory. */
const packageManifestsAt = (root, ref) => {
  const read = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const out = new Map();
  const dirs = ref
    ? (gitOk(["ls-tree", "--name-only", `${ref}:packages`], root) ?? "").split("\n").filter(Boolean)
    : existsSync(join(root, "packages"))
      ? readdirSync(join(root, "packages"))
      : [];
  for (const dir of dirs) {
    const path = `packages/${dir}/package.json`;
    const text = ref ? gitOk(["show", `${ref}:${path}`], root) : existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null;
    const manifest = text ? read(text) : null;
    if (manifest) out.set(dir, manifest);
  }
  return out;
};

/**
 * The steps publish derives for each gated release from DERIVED_FROM's
 * peerFloors: one per peer floor a published package raised from the
 * release before it, so an adopter's manifest names every floor it has to
 * meet with no change file written for it. Each tagged release is read at its tag; `current`, at the working tree.
 */
export const peerFloorSteps = (root, current) => {
  const steps = new Map();
  for (const { release, previous } of gatedReleases(root, current, DERIVED_FROM.peerFloors)) {
    const before = packageManifestsAt(root, `v${previous}`);
    const after = packageManifestsAt(root, release === current ? null : `v${release}`);
    const found = [];
    for (const [dir, manifest] of [...after].sort(([a], [b]) => a.localeCompare(b))) {
      const was = before.get(dir);
      if (manifest.private || !was || was.private) continue;
      found.push(...peerMoves(was, manifest).raised.map((raise) => peerStep(manifest.name ?? dir, raise)));
    }
    if (found.length > 0) steps.set(release, found);
  }
  return steps;
};

/** Each gated release from `from` up to `current`, with the tagged release before it; a release with none is left out. */
const gatedReleases = (root, current, from = GATED_FROM) => {
  const tags = (gitOk(["tag", "--list", "v*"], root) ?? "")
    .split("\n")
    .map((tag) => tag.trim().replace(/^v/, ""))
    .filter((tag) => VERSION.test(tag) && compareVersions(tag, current) < 0)
    .sort(compareVersions);
  return [...tags, current]
    .filter((release) => compareVersions(release, GATED_FROM) >= 0 && compareVersions(release, from) >= 0)
    .map((release) => ({ release, previous: tags.filter((tag) => compareVersions(tag, release) < 0).at(-1) }))
    .filter(({ previous }) => previous !== undefined);
};

/** The adopter's step for a published package whose shipped Sass `files` changed. */
export const stylesheetStep = (name, files) => ({
  when: `an adopter that commits a stylesheet compiled from ${name}'s Sass`,
  do: `Compile it again from this release and commit the result: ${files.join(", ")} changed, so a stylesheet built from the release before no longer matches what the package's styles produce.`,
});

/**
 * The steps publish derives for each gated release from DERIVED_FROM's
 * stylesheets: one per published package whose shipped Sass (a `.scss`
 * under its `files`) changed from the release before it, so an adopter that
 * commits a built stylesheet (a page served without the bundler) rebuilds it
 * with no change file written for it. Each tagged release is read at its tag; `current`, at the working tree.
 */
export const stylesheetSteps = (root, current) => {
  const published = publishedPackages(root);
  const names = packageManifestsAt(root, null);
  const steps = new Map();
  for (const { release, previous } of gatedReleases(root, current, DERIVED_FROM.stylesheets)) {
    const changed = (gitOk(["diff", "--name-only", "--no-renames", `v${previous}`, ...(release === current ? [] : [`v${release}`]), "--", "packages"], root) ?? "")
      .split("\n")
      .filter((path) => path.endsWith(".scss") && shipsSource(published, path));
    const byPackage = new Map();
    for (const path of changed) {
      const dir = path.split("/")[1];
      byPackage.set(dir, [...(byPackage.get(dir) ?? []), path.slice(`packages/${dir}/`.length)]);
    }
    const found = [...byPackage]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([dir, files]) => stylesheetStep(names.get(dir)?.name ?? dir, files.sort()));
    if (found.length > 0) steps.set(release, found);
  }
  return steps;
};

/** The derived steps of each release, peer floors first. */
const derivedSteps = (root, current) => {
  const steps = peerFloorSteps(root, current);
  for (const [release, found] of stylesheetSteps(root, current)) steps.set(release, [...(steps.get(release) ?? []), ...found]);
  return steps;
};

/** The stable manifests below `current` in a published contracts pack (a tarball or its unpacked directory), by release, as their text. */
const publishedManifests = (source, current) => {
  let unpacked = source;
  let scratch;
  if (statSync(source).isFile()) {
    scratch = mkdtempSync(join(tmpdir(), "upgrade-manifest-"));
    execFileSync("tar", ["-xzf", source, "-C", scratch]);
    unpacked = join(scratch, "package");
  }
  try {
    const upgrade = existsSync(join(unpacked, "upgrade")) ? join(unpacked, "upgrade") : unpacked;
    const out = new Map();
    for (const name of readdirSync(upgrade)) {
      const release = name.replace(/\.json$/, "");
      if (name.endsWith(".json") && VERSION.test(release) && compareVersions(release, current) < 0) out.set(release, readFileSync(join(upgrade, name), "utf8"));
    }
    return out;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
};

/** `npm pack <this package>@latest` into a scratch directory: the tarball, or null when nothing is fetched (none published, no registry). */
const fetchLatest = (scratch) => {
  const name = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8")).name;
  try {
    const file = execFileSync("npm", ["pack", `${name}@latest`, "--pack-destination", scratch, "--silent"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], cwd: scratch })
      .trim()
      .split("\n")
      .at(-1);
    return file ? join(scratch, file) : null;
  } catch (error) {
    process.stderr.write(`upgrade-manifest: npm pack ${name}@latest fetched nothing (${String(error.stderr ?? error.message).trim().split("\n").at(-1)}), so the older manifests are rebuilt from the change files\n`);
    return null;
  }
};

const build = ({ version, notes, dir = UPGRADE, published }) => {
  if (!version || !VERSION.test(version)) fail("build needs --version <major>.<minor>.<patch>");
  const root = git(["rev-parse", "--show-toplevel"], PACKAGE);
  if (git(["rev-parse", "--is-shallow-repository"], root) === "true") fail("build needs the full history; this clone is shallow");
  const manifests = assemble(readChanges(), version, root, derivedSteps(root, version));
  let copied = new Map();
  if (published !== "none") {
    const scratch = published === undefined ? mkdtempSync(join(tmpdir(), "upgrade-manifest-pack-")) : null;
    try {
      const source = published ?? fetchLatest(scratch);
      if (source !== null && !existsSync(source)) fail(`--published ${source} does not exist`);
      if (source !== null) copied = publishedManifests(source, version);
    } finally {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
  }
  mkdirSync(dir, { recursive: true });
  // A published pack's manifests stand: only the open minor's is written from the change files.
  const written = copied.size > 0 ? [[version, manifests.get(version)]] : [...manifests];
  for (const [release, manifest] of written) writeFileSync(join(dir, `${release}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [release, text] of copied) writeFileSync(join(dir, `${release}.json`), text);
  if (notes) writeFileSync(notes, render(manifests.get(version)));
  process.stdout.write(
    `upgrade-manifest: wrote ${written.map(([release]) => release).join(", ")}${copied.size > 0 ? `; copied ${[...copied.keys()].sort(compareVersions).join(", ")} from the published pack` : ""}\n`,
  );
};

/** Each package that publishes, with the `files` it ships, so a change to them reaches adopters. */
const publishedPackages = (root) => {
  const published = new Map();
  for (const name of readdirSync(join(root, "packages"))) {
    const manifestPath = join(root, "packages", name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!manifest.private) published.set(name, (manifest.files ?? []).map((entry) => String(entry).replace(/^\.\/|\/$/g, "")));
  }
  return published;
};

const TEST_FILE = /(^|\/)(test|__tests__|testing-fixtures)\/|\.(test|spec)\.tsx?$/;

/**
 * What a published package ships: anything under an entry of its `files`, and
 * src/, which builds dist/; never a test, the change files, nor a story outside
 * src/stories/.
 */
const shipsSource = (published, path) => {
  const match = /^packages\/([^/]+)\/(.+)$/.exec(path);
  const files = match && published.get(match[1]);
  if (!files) return false;
  const inner = match[2];
  if (TEST_FILE.test(inner) || inner.startsWith("upgrade/")) return false;
  if (inner.startsWith("src/")) return inner.startsWith("src/stories/") || !/\.stories\.tsx?$/.test(inner);
  return files.some((entry) => inner === entry || inner.startsWith(`${entry}/`));
};

/**
 * Published package manifests whose exports, bin, files or peers moved between
 * the two refs, as `moved`; a peer floor raised with nothing else about the
 * peers moving is not one, since publish derives its step (peerFloorSteps),
 * and is listed in `raised` instead.
 */
const manifestFieldsMoved = (root, base, head, changed) => {
  const moved = [];
  const raised = [];
  for (const path of changed) {
    if (!/^packages\/[^/]+\/package\.json$/.test(path)) continue;
    const read = (ref) => {
      const text = gitOk(["show", `${ref}:${path}`], root);
      return text ? JSON.parse(text) : {};
    };
    const before = read(base);
    const onDisk = join(root, path);
    const after = head ? read(head) : existsSync(onDisk) ? JSON.parse(readFileSync(onDisk, "utf8")) : {};
    if (Boolean(before.private) !== Boolean(after.private)) {
      moved.push(path);
      continue;
    }
    if (after.private) continue;
    const peers = peerMoves(before, after);
    if (peers.other || JSON.stringify([before.exports, before.bin, before.files]) !== JSON.stringify([after.exports, after.bin, after.files])) moved.push(path);
    else raised.push(...peers.raised.map(({ peer, floor }) => `${path} ${peer} >= ${floor}`));
  }
  return { moved, raised };
};

// The adopter-visible delta in a published package's shipped source that no
// type shows, read from the text of each file the range changes, at both ends:
//
//   - a route: `<receiver>.get|post|put|patch|delete|all(<path>, …)`, the path
//     a string, a template or a constant naming one, resolved through the
//     package's `const NAME = "…"` lines. A route the kit or the kernel gains
//     or drops is met by an app that serves its own at that path (the kit's
//     mount answers first) and by every test that walks the routes, so it is
//     covered only by a `steps` entry's `when` or a `fixtures` entry's `what`
//     naming `<METHOD> <path>`;
//   - a capability: the `name` of a `.define({ … })`, literal or a constant,
//     covered by a `steps` entry naming it, since a snapshot, a hand-declared
//     area or a surface record moves with it;
//   - a namespaced entry (an audit action `kernel.read_x`, a scope
//     `kernel:x.read`) of an exported list of strings (`export const NAME … =
//     [ "…" ]`, FEED_QUIET_ACTIONS for one), which an adopter's own list
//     mirrors, covered by any change file the range adds naming the entry.
//
// scripts/semver-gate.mjs derives the delta the published types show and holds
// it to the same change files (namedIn).

const ROUTE_CALL = /\b[A-Za-z_$][\w$]*\.(get|post|put|patch|delete|all)\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`|[A-Z][A-Z0-9_]*(?:\.[A-Za-z_$][\w$]*|\[[^\]\n]*\])?)\s*,/g;
const DEFINE_CALL = /\.define\(\s*\{[\s\S]{0,600}?\bname:\s*("[^"]*"|'[^']*'|[A-Z][A-Z0-9_]*(?:\.[A-Za-z_$][\w$]*)?)\s*,/g;
const STRING_LIST = /export\s+const\s+([A-Z][A-Z0-9_]*)\b[^=;]*=\s*(?:Object\.freeze\(\s*)?\[([^\]]*)\]/g;
const STRING_CONSTANT = /\bconst\s+([A-Z][A-Z0-9_]*)\s*(?::\s*string\s*)?=\s*("[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[A-Z][A-Z0-9_]*\s*;)/g;
const OBJECT_CONSTANT = /\bconst\s+([A-Z][A-Z0-9_]*)\b[^=;{]*=\s*(?:Object\.freeze\(\s*)?\{((?:[^{}]|\$\{[^{}]*\})*)\}/g;
const OBJECT_MEMBER = /(?:^|[,{\s])["']?([A-Za-z_$][\w$-]*)["']?\s*:\s*("[^"\n]*"|'[^'\n]*'|`[^`\n]*`)/g;
/** A namespaced name, the kind of entry an adopter's list mirrors: an audit action (`kernel.read_x`) or a scope (`kernel:x.read`). */
const NAMESPACED = /^[a-z][a-z0-9_-]*[.:][a-z0-9_.:-]+$/;

const unquote = (literal) => literal.slice(1, -1);

/**
 * The string constants of a package's texts: `const NAME = "…"` (or another
 * constant's name) as NAME, and
 * each string member of `const NAME = { key: "…" }` as NAME.key, a template
 * filled from the others once they resolve; NAME[…] reads every member.
 */
export const constantsOf = (texts) => {
  const raw = new Map();
  for (const text of texts) {
    for (const [, name, literal] of text.matchAll(STRING_CONSTANT)) if (!raw.has(name)) raw.set(name, literal);
    for (const [, name, body] of text.matchAll(OBJECT_CONSTANT))
      for (const [, key, literal] of body.matchAll(OBJECT_MEMBER)) if (!raw.has(`${name}.${key}`)) raw.set(`${name}.${key}`, literal);
  }
  const constants = new Map();
  const fill = (literal) => {
    // `const A = B;` names another constant.
    if (/^[A-Z]/.test(literal)) return constants.get(literal.replace(/\s*;$/, ""));
    if (!literal.startsWith("`")) return unquote(literal);
    let open = false;
    const value = unquote(literal).replace(/\$\{\s*([A-Z][A-Z0-9_]*(?:\.[A-Za-z_$][\w$]*)?)\s*\}/g, (_, name) => constants.get(name) ?? ((open = true), ""));
    return open || value.includes("${") ? undefined : value;
  };
  for (let pass = 0, grew = true; grew && pass < 8; pass++) {
    grew = false;
    for (const [name, literal] of raw) {
      if (constants.has(name)) continue;
      const value = fill(literal);
      if (value !== undefined) {
        constants.set(name, value);
        grew = true;
      }
    }
  }
  return { get: (name) => constants.get(name), fill, members: (name) => [...constants].filter(([key]) => key.startsWith(`${name}.`)).map(([, value]) => value) };
};

/** What a package's texts declare: its routes, capability names and the namespaced entries of its exported string lists. */
export const surfaceOf = (texts) => {
  const constants = constantsOf(texts);
  const resolve = (expression) => {
    if (/^["'`]/.test(expression)) return [constants.fill(expression)];
    const indexed = /^([A-Z][A-Z0-9_]*)\[/.exec(expression);
    return indexed ? constants.members(indexed[1]) : [constants.get(expression)];
  };
  const routes = new Set();
  const capabilities = new Set();
  const lists = new Set();
  for (const text of texts) {
    for (const [, method, expression] of text.matchAll(ROUTE_CALL))
      for (const path of resolve(expression)) if (path?.startsWith("/")) routes.add(`${method.toUpperCase()} ${path}`);
    for (const [, expression] of text.matchAll(DEFINE_CALL))
      for (const name of resolve(expression)) if (name && /^[a-z][a-z0-9_.]*$/.test(name)) capabilities.add(name);
    for (const [, name, body] of text.matchAll(STRING_LIST)) {
      const bare = body.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
      // Only a list of string literals: anything else in it is not a list an adopter mirrors.
      if (bare.replace(/"[^"\\]*"|'[^'\\]*'|[\s,]/g, "") !== "") continue;
      for (const [, double, single] of bare.matchAll(/"([^"\\]*)"|'([^'\\]*)'/g)) if (NAMESPACED.test(double ?? single)) lists.add(`${name}\u0000${double ?? single}`);
    }
  }
  return { routes, capabilities, lists };
};

/** The shipped source texts of package `dir` at `ref` (the working tree when null), read in one `git cat-file --batch`. */
const shippedTexts = (root, ref, dir, published) => {
  const listed = ref
    ? (gitOk(["ls-tree", "-r", "--name-only", ref, "--", `packages/${dir}/src`], root) ?? "")
    : (gitOk(["ls-files", "--cached", "--others", "--exclude-standard", "--", `packages/${dir}/src`], root) ?? "");
  const paths = listed.split("\n").filter((path) => /\.(ts|tsx|mts|js|mjs)$/.test(path) && shipsSource(published, path));
  if (!ref) return paths.filter((path) => existsSync(join(root, path))).map((path) => readFileSync(join(root, path), "utf8"));
  if (paths.length === 0) return [];
  const out = execFileSync("git", ["cat-file", "--batch"], { cwd: root, input: paths.map((path) => `${ref}:${path}`).join("\n") + "\n", maxBuffer: 1 << 30 });
  const texts = [];
  for (let at = 0; at < out.length; ) {
    const end = out.indexOf(10, at);
    const [, type, size] = out.subarray(at, end).toString().split(" ");
    at = end + 1;
    if (type !== "blob") continue;
    texts.push(out.subarray(at, at + Number(size)).toString("utf8"));
    at += Number(size) + 1;
  }
  return texts;
};

/**
 * The source delta between two refs (`head` null: the working tree) of each
 * published package whose shipped source the range changes, read whole at
 * both ends: each route, capability and list entry gained or lost, with what
 * covers it.
 */
export const sourceDelta = (root, base, head, changed) => {
  const published = publishedPackages(root);
  const dirs = [...new Set(changed.filter((path) => /^packages\/[^/]+\/src\//.test(path) && shipsSource(published, path)).map((path) => path.split("/")[1]))].sort();
  const items = [];
  for (const dir of dirs) {
    const at = { base: surfaceOf(shippedTexts(root, base, dir, published)), head: surfaceOf(shippedTexts(root, head, dir, published)) };
    const name = JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8")).name ?? dir;
    for (const [change, from, to] of [["added", "head", "base"], ["removed", "base", "head"]]) {
      for (const route of [...at[from].routes].filter((key) => !at[to].routes.has(key)).sort())
        items.push({ kind: "route", change, package: name, key: route, covers: "a steps entry's when or a fixtures entry's what" });
      for (const capability of [...at[from].capabilities].filter((key) => !at[to].capabilities.has(key)).sort())
        items.push({ kind: "capability", change, package: name, key: capability, covers: "a steps entry" });
      for (const entry of [...at[from].lists].filter((key) => !at[to].lists.has(key)).sort()) {
        const [list, value] = entry.split("\u0000");
        items.push({ kind: "list entry", change, package: name, key: value, list, covers: "any change file" });
      }
    }
  }
  return items;
};

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Whether `text` names `name` as a whole word: a dotted name (`Owner.member`)
 * whole or as each of its parts, a subpath (`./x/y`) without its `./`.
 */
export const namedIn = (name, text) => {
  const word = (part) => new RegExp(`(?<![\\w$])${escape(part)}(?![\\w$])`).test(text);
  if (name.startsWith("./")) return word(name.slice(2));
  if (word(name)) return true;
  const parts = name.split(".");
  return parts.length > 1 && parts.every((part) => part !== "" && word(part));
};

/** Whether the change files cover one source delta item: its key in the text its kind needs. */
const sourceCovered = (item, changes) =>
  changes.some(({ change, text }) => {
    if (item.kind === "route") {
      const texts = [...(change.steps ?? []).map((step) => step?.when), ...(change.fixtures ?? []).map((fixture) => fixture?.what)];
      return texts.some((value) => typeof value === "string" && new RegExp(`(?<![\\w/])${escape(item.key)}(?![\\w/-])`).test(value));
    }
    if (item.kind === "capability") return (change.steps ?? []).some((step) => namedIn(item.key, `${step?.when ?? ""}\n${step?.do ?? ""}`));
    return text.includes(item.key);
  });

/** The change files a range adds (`head` null: the working tree, untracked files included), each with its text and parsed JSON. */
export const addedChangeFiles = (root, base, head, dir = "packages/contracts/upgrade/changes") => {
  const added = git(["diff", "--name-only", "--no-renames", "--diff-filter=A", base, ...(head ? [head] : []), "--", dir], root).split("\n").filter(Boolean);
  const untracked = head ? [] : git(["ls-files", "--others", "--exclude-standard", "--", dir], root).split("\n").filter(Boolean);
  return [...new Set([...added, ...untracked])]
    .filter((path) => dirname(path) === dir && path.endsWith(".json"))
    .map((path) => {
      const text = head ? (gitOk(["show", `${head}:${path}`], root) ?? "") : existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : "";
      let change = {};
      try {
        change = JSON.parse(text);
      } catch {
        change = {};
      }
      return { path, text, change };
    });
};

/** The refusal for the source delta items no added change file covers, or null. */
const sourceDeltaProblem = (root, base, head, changed, changes, range) => {
  const uncovered = sourceDelta(root, base, head, changed).filter((item) => !sourceCovered(item, changes));
  if (uncovered.length === 0) return null;
  return (
    `the range ${range} changes what an adopter's app or tests meet, and no change file it adds names it:\n  ` +
    uncovered
      .map((item) => `${item.package}: ${item.kind} ${item.change}: ${item.list ? `${item.list} ` : ""}${item.key} (name it in ${item.covers})`)
      .join("\n  ") +
    `\nA route the kit or kernel serves displaces an app's own and moves every route walk: say so in a step whose when names "<METHOD> <path>" or a fixtures entry. ` +
    `A capability moves snapshots and hand-declared areas: name it in a step. A list entry is mirrored by an adopter's own list: name it.`
  );
};

/**
 * Each rule's text in contracts/*.md as an adopter fingerprints a cited
 * rule: the files in name order, a numbered item's lines up to the next
 * numbered item or heading, keyed by the item's id.
 */
export const ruleTexts = (files) => {
  const texts = new Map();
  const lines = files.join("").split("\n");
  if (lines.at(-1) === "") lines.pop();
  let current = null;
  for (const text of lines) {
    if (text.startsWith("#")) current = null;
    if (/^[0-9]+\. /.test(text)) current = /^`([A-Z][A-Z]+-[0-9]+)`$/.exec(text.trim().split(/[ \t]+/)[1] ?? "")?.[1] ?? null;
    if (current) texts.set(current, `${texts.get(current) ?? ""}${text}\n`);
  }
  return texts;
};

/** A text's fingerprint: cksum's checksum and size. */
const fingerprint = (text) => execFileSync("cksum", { input: text, encoding: "utf8" }).trim().split(/\s+/).slice(0, 2).join("-");

/** The rewordings file's `<id> <from> <to>` lines, comments and blanks dropped. */
export const rewordingLines = (text) =>
  (text ?? "")
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim().replace(/\s+/g, " "))
    .filter(Boolean);

/**
 * A range that edits a rule's text says whether its meaning changed: a
 * `<id> <from> <to>` line it adds to contracts/rewordings says the edit only
 * rewords the rule, so the departures citing it stay read; a
 * rule_meanings entry in a change file it adds says the meaning changed, so
 * they are read again. A rule the range adds or drops owes
 * neither. The problems, as sentences.
 */
const ruleEditProblems = (root, base, head, own) => {
  const at = (ref) => {
    const names = ref
      ? (gitOk(["ls-tree", "--name-only", `${ref}:contracts`], root) ?? "").split("\n")
      : existsSync(join(root, "contracts"))
        ? readdirSync(join(root, "contracts"))
        : [];
    // Untrimmed: a rule's text runs to the end of its file, newline included.
    const show = (path) => {
      try {
        return execFileSync("git", ["show", `${ref}:${path}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      } catch {
        return null;
      }
    };
    const read = (path) => (ref ? show(path) : existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
    const files = names.filter((name) => name.endsWith(".md")).sort().map((name) => read(`contracts/${name}`) ?? "");
    return { texts: ruleTexts(files), rewordings: rewordingLines(read("contracts/rewordings")) };
  };
  const before = at(base);
  const after = at(head);
  const added = after.rewordings.filter((line) => !before.rewordings.includes(line));
  const meanings = new Set(own.flatMap(({ change }) => (Array.isArray(change?.rule_meanings) ? change.rule_meanings : []).map(({ rule }) => rule)));
  const problems = [];
  const edits = new Map();
  for (const [id, text] of after.texts) {
    const was = before.texts.get(id);
    if (was === undefined || was === text) continue;
    edits.set(id, `${id} ${fingerprint(was)} ${fingerprint(text)}`);
  }
  for (const line of added) {
    const [id] = line.split(/\s+/);
    if (edits.get(id) !== line)
      problems.push(`contracts/rewordings: the range adds "${line}", and it is not "<id> <text before> <text after>" for a rule the range edits`);
  }
  const undeclared = [];
  for (const [id, line] of edits) {
    const reworded = added.includes(line);
    if (reworded && meanings.has(id)) problems.push(`${id}: the range declares both a rewording and a meaning change`);
    if (!reworded && !meanings.has(id)) undeclared.push(id);
  }
  for (const id of meanings) if (!edits.has(id)) problems.push(`${id}: a change file the range adds lists it in rule_meanings, and the range does not edit its text`);
  if (undeclared.length > 0)
    problems.push(
      `the range edits the text of ${undeclared.join(", ")} and says of none whether its meaning changed (contracts/guides/enforcement.md "The price of a prose rule").\n` +
        `  A wording-only edit: add to contracts/rewordings\n${undeclared.map((id) => `    ${edits.get(id)}`).join("\n")}\n` +
        `  A meaning change: list it in rule_meanings of a change file the range adds: { "rule": "<id>", "what": "<what changed, for the departures citing it>" }`,
    );
  return problems;
};

const check = ({ base = "origin/main", head, exempt }) => {
  const changes = readChanges();
  const root = git(["rev-parse", "--show-toplevel"], PACKAGE);
  const mergeBase = gitOk(["merge-base", base, head ?? "HEAD"], root);
  if (!mergeBase) {
    process.stdout.write(`upgrade-manifest: ${changes.length} change files hold; no base ${base}, so the range is not checked\n`);
    return;
  }
  // --no-renames: a moved change file reads as a removal and an addition, so the pin and removal checks see it.
  const diff = (filter) =>
    git(["diff", "--name-only", "--no-renames", `--diff-filter=${filter}`, mergeBase, ...(head ? [head] : [])], root).split("\n").filter(Boolean);
  const untracked = head ? [] : git(["ls-files", "--others", "--exclude-standard"], root).split("\n").filter(Boolean);
  const changed = [...diff("ACDMRT"), ...untracked];
  // Only an unpinned change file the range adds is its own: an edit to
  // another landing's file, or one pinned to an old release, ships nothing new.
  const changesDir = relative(root, CHANGES);
  const pinned = new Set(changes.filter(({ change }) => change.release).map(({ file }) => relative(root, file)));
  const own = [...diff("A"), ...untracked].filter(
    (path) => dirname(path) === changesDir && path.endsWith(".json") && !pinned.has(path) && !RENAMED.has(path),
  );
  // A pin moves a record to an old release, so only a backfill may carry one:
  // a range that adds or changes the pin of a file already on the base, or
  // edits a pinned file and so rewrites a published release's manifest, is
  // refused; a correction is a new change file of the release being built.
  const built = changed.filter((path) => dirname(path) === dirname(changesDir) && path.endsWith(".json"));
  if (built.length > 0) fail(`the range writes a manifest by hand, which only publish builds: ${built.join(", ")}`);
  const removed = diff("D").filter((path) => dirname(path) === changesDir && path.endsWith(".json") && !removable(path));
  if (removed.length > 0) fail(`the range removes or moves a change file, which drops its record from every manifest built after: ${removed.join(", ")}`);
  for (const path of diff("M").filter((path) => dirname(path) === changesDir && path.endsWith(".json"))) {
    const before = gitOk(["show", `${mergeBase}:${path}`], root);
    const now = changes.find(({ file }) => relative(root, file) === path);
    let was;
    try {
      was = before ? JSON.parse(before).release : undefined;
    } catch {
      was = undefined;
    }
    if (now && now.change.release !== was) fail(`${path}: the range changes its release pin (${was ?? "none"} to ${now.change.release ?? "none"}); a pin belongs only to a backfilled change file`);
    if (was !== undefined) fail(`${path}: the range edits a change file pinned to ${was}, which rewrites that published release's manifest; write the correction as a new change file`);
    // A stable's manifest lists every change file its tag holds and never changes (WF-29a).
    const stable = stableOf(path, root);
    const shipped = stable === undefined ? null : gitOk(["show", `v${stable}:${path}`], root);
    const current = head ? gitOk(["show", `${head}:${path}`], root) : existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null;
    if (shipped !== null && current !== shipped && !restated(path, current))
      fail(`${path}: the range edits a change file stable release ${stable} lists, and a stable's manifest never changes; restore it as v${stable} holds it and write the correction as a new change file`);
  }
  // A stable's manifest runs the apply scripts its change files name, and
  // those never change either (WF-29a): shipsSource skips upgrade/, so a
  // range that edits one is refused here, change file edited or not.
  for (const { file, change } of changes) {
    const steps = (Array.isArray(change?.steps) ? change.steps : []).filter((step) => typeof step?.apply === "string");
    if (steps.length === 0) continue;
    const stable = stableOf(relative(root, file), root);
    if (stable === undefined) continue;
    for (const { apply } of steps) {
      const script = relative(root, join(PACKAGE, apply));
      const runs = gitOk(["show", `v${stable}:${script}`], root);
      const now = head ? gitOk(["show", `${head}:${script}`], root) : existsSync(join(root, script)) ? readFileSync(join(root, script), "utf8") : null;
      if (runs !== null && now !== runs)
        fail(`${script}: the range edits an apply script stable release ${stable} runs, and a stable's manifest never changes; restore it as v${stable} holds it and write the correction as a new change file`);
    }
  }
  const named = own.map((path) => {
    if (head) return gitOk(["show", `${head}:${path}`], root) ?? "";
    const onDisk = join(root, path);
    return existsSync(onDisk) ? readFileSync(onDisk, "utf8") : "";
  });
  const unnamed = diff("MD").filter((path) => CANARY_PATHS.some((pattern) => pattern.test(path)) && !named.some((text) => text.includes(path)));
  if (unnamed.length > 0) {
    fail(
      `the range ${base}...${head ?? "the working tree"} changes what a canary tier runs or records, and no change file it adds names the path:\n  ${unnamed.join("\n  ")}\n` +
        `Name each path in the text of a change file the range adds (a fixtures grep or migrations file serves), so adopters learn what their own tests will see.`,
    );
  }
  const ownChanges = changes.filter(({ file }) => own.includes(relative(root, file)));
  const delta = sourceDeltaProblem(root, mergeBase, head, changed, addedChangeFiles(root, mergeBase, head, changesDir), `${base}...${head ?? "the working tree"}`);
  if (delta) fail(delta);
  const ruleProblems = ruleEditProblems(root, mergeBase, head, ownChanges);
  if (ruleProblems.length > 0) fail(ruleProblems.join("\n"));
  if (own.length > 0) {
    process.stdout.write(`upgrade-manifest: ${changes.length} change files hold; the range adds ${own.length}\n`);
    return;
  }
  const published = publishedPackages(root);
  const { moved: fields, raised } = manifestFieldsMoved(root, mergeBase, head, changed);
  const moves = [
    ...changed.filter(
      (path) =>
        (shipsSource(published, path) || MOVES.some((pattern) => pattern.test(path))) &&
        !(exempt === "dependency-bot" && DEPENDENCY_PINS.some((pattern) => pattern.test(path))),
    ),
    ...fields,
  ];
  if (moves.length === 0) {
    const why =
      raised.length > 0
        ? `what the range moves for an adopter is raised peer floors, whose steps publish derives:\n  ${raised.join("\n  ")}`
        : exempt === "dependency-bot"
          ? "the range moves only dependency pins, exempt"
          : "the range touches nothing an adopter meets";
    process.stdout.write(`upgrade-manifest: ${changes.length} change files hold; ${why}\n`);
    return;
  }
  fail(
    `the range ${base}...${head ?? "the working tree"} touches what an adopter meets and adds no change file:\n  ${[...new Set(moves)].join("\n  ")}\n` +
      `Write ${changesDir}/<slug>.json with the sections that apply, or { "none": "<why an adopter meets nothing>" } (bin/upgrade-manifest.mjs names the sections).`,
  );
};

/**
 * For publish: the source delta of the release being built, from the newest
 * stable tag below `version` to HEAD, held to the change files added since,
 * which are the ones its manifest lists. No tag below it: nothing to compare.
 */
const delta = ({ version }) => {
  if (!version || !VERSION.test(version)) fail("delta needs --version <major>.<minor>.<patch>");
  const root = git(["rev-parse", "--show-toplevel"], PACKAGE);
  const previous = (gitOk(["tag", "--list", "v*"], root) ?? "")
    .split("\n")
    .map((tag) => tag.trim().replace(/^v/, ""))
    .filter((tag) => VERSION.test(tag) && compareVersions(tag, version) < 0)
    .sort(compareVersions)
    .at(-1);
  if (!previous) {
    process.stdout.write(`upgrade-manifest: no stable tag below ${version}, so there is no delta to hold\n`);
    return;
  }
  const changed = git(["diff", "--name-only", "--no-renames", `v${previous}`, "HEAD"], root).split("\n").filter(Boolean);
  const problem = sourceDeltaProblem(root, `v${previous}`, "HEAD", changed, addedChangeFiles(root, `v${previous}`, "HEAD", relative(root, CHANGES)), `v${previous}...HEAD`);
  if (problem) fail(problem);
  process.stdout.write(`upgrade-manifest: every route, capability and list entry ${version} moves since v${previous} is named\n`);
};

/** The release whose manifest in `dir` is an rc's open minor, read from the package beside it (version X.Y.Z-rc.K gives X.Y.Z), or null. */
const openMinorOf = (dir) => {
  const path = join(dir, "..", "package.json");
  if (!existsSync(path)) return null;
  let version;
  try {
    version = JSON.parse(readFileSync(path, "utf8")).version;
  } catch {
    return null;
  }
  const m = /^(\d+\.\d+\.\d+)-rc\.\d+(?:\+.*)?$/.exec(String(version ?? ""));
  return m ? m[1] : null;
};

/** The manifests above `from` and at or below `to` (default: the newest) in `dir`, oldest first; an rc's open minor only with `pre`. */
const pick = ({ from, to, pre, dir = UPGRADE }, command) => {
  if (!from || !parseVersion(from)) fail(`${command} needs --from <major>.<minor>.<patch>, an rc of one or a candidate`);
  const open = pre ? null : openMinorOf(dir);
  const shipped = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => VERSION.test(name.replace(/\.json$/, "")) && name.endsWith(".json"))
        .map((name) => name.slice(0, -".json".length))
        .filter((release) => release !== open)
        .sort(compareVersions)
    : [];
  if (to !== undefined && to === open) fail(`--to ${to} is the open minor of this release candidate; pass --pre to read it`);
  if (to !== undefined && !shipped.includes(to)) fail(`--to ${to} names no shipped manifest; shipped: ${shipped.join(", ") || "none"}`);
  if (to !== undefined && compareVersions(to, from) <= 0) fail(`--to ${to} is not above --from ${from}`);
  const newest = to ?? shipped.at(-1);
  if (!newest) fail(`no manifest in ${dir}: this release predates the manifest; read its release notes (gh release view v<version> --repo yourfriendaaron/actionspace)`);
  const picked = shipped.filter((release) => compareVersions(release, from) > 0 && compareVersions(release, newest) <= 0);
  return { newest, manifests: picked.map((release) => JSON.parse(readFileSync(join(dir, `${release}.json`), "utf8"))) };
};

const show = (options) => {
  const { newest, manifests } = pick(options, "show");
  const { from } = options;
  const out = { from, to: newest, manifests };
  if (compareVersions(from, GATED_FROM) < 0) {
    out.uncovered = `Releases before ${GATED_FROM} carry a manifest only where their upgrade notes were backfilled (${BACKFILLED.join(", ")}); for any other release in the range, read its release notes: gh release view v<version> --repo yourfriendaaron/actionspace.`;
  }
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
};

/** Runs each picked step's apply script from the adopter's root, in version order; stops at the first that fails. */
const apply = (options) => {
  const { root } = options;
  if (!root) fail("apply needs --root <adopter root>");
  if (!existsSync(root) || !statSync(root).isDirectory()) fail(`--root ${root} is not a directory`);
  const { manifests } = pick(options, "apply");
  const pack = join(options.dir ?? UPGRADE, "..");
  let ran = 0;
  for (const manifest of manifests) {
    for (const step of manifest.steps ?? []) {
      if (step.apply === undefined) continue;
      const named = `${manifest.release} step "${step.when}"`;
      if (typeof step.apply !== "string" || !APPLY.test(step.apply)) fail(`${named}: apply "${step.apply}" is not upgrade/apply/<slug>.mjs`);
      const script = join(pack, step.apply);
      if (!existsSync(script)) fail(`${named}: ${step.apply} is not in the package`);
      ran += 1;
      if (options["dry-run"]) {
        process.stdout.write(`upgrade-manifest: would run ${manifest.release} ${step.apply}\n`);
        continue;
      }
      try {
        execFileSync(process.execPath, [script, "--root", root], { cwd: root, stdio: "inherit" });
      } catch (error) {
        fail(`apply stopped at ${named}: ${step.apply} exited ${error.status ?? error.signal ?? "abnormally"}`);
      }
      process.stdout.write(`upgrade-manifest: applied ${manifest.release} ${step.apply}\n`);
    }
  }
  if (ran === 0) process.stdout.write("upgrade-manifest: no step in the range carries an apply script\n");
};

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === undefined || !Object.hasOwn(FLAGS, command))
    fail(
      "usage: upgrade-manifest show --from <version> [--to <version>] [--pre] | apply --from <version> [--to <version>] [--pre] [--dry-run] --root <dir> | build --version <version> [--notes <file>] [--dir <dir>] [--published <tarball|dir|none>] | check [--base <ref>] [--head <ref>] [--exempt dependency-bot] | delta --version <version>",
    );
  ({ build, check, delta, show, apply })[command](args(command, rest));
}
