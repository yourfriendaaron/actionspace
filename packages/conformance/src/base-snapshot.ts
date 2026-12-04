/**
 * `API-15a`, `CAP-14`. The snapshot the base branch committed, read from the
 * merge base so a pull request's regenerated snapshot is still compared with
 * the shape its callers were built against, and the approval marker file the
 * base committed beside it, whose markers are inert in the delta gate.
 *
 * The base is `base`, else `main`: a branch name or a commit sha. For a branch
 * the fetched remote branch is tried first and the local branch is the
 * fallback, because a checkout may have one without the other; a sha needs no
 * branch at all, so a CI checkout that fetched only the pipeline commit's
 * history can name the base its forge reports. Two absences leave nothing to
 * compare, and neither ever compares the snapshot with itself:
 * `no_merge_base` (the base is not in the checkout, or shares no history with
 * HEAD) and `no_base_snapshot` (the base predates the snapshot: the first
 * commit that carries one). Outside CI both skip with the reason. In CI
 * (the caller passes `CI`, set and not `false`) a missing merge base fails the
 * gate, because a gate that cannot see the base passes every widening unseen.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { auditRegistryDelta } from "./registry-delta/report.js";
import type { RegistryDeltaVerdict } from "./registry-delta/report.js";

export interface BaseSnapshotArgs {
  /** The repository root, where git runs. */
  root: string;
  /** The snapshot's path relative to the repository root. */
  path: string;
  /** The approval marker file's path relative to the repository root, when the caller reads markers. */
  markers?: string;
  /** The base branch or a commit sha; `main` when absent or empty, so an unset variable can be passed as it is. */
  base?: string | undefined;
}

/** Why there is no base snapshot: no merge base with the base, or none at that path on it. */
export type BaseSnapshotAbsence = "no_merge_base" | "no_base_snapshot";

export interface BaseSnapshot {
  /** The merge base the snapshot was read from. */
  commit: string;
  /** The ref it came from: `origin/<base>`, the local `<base>`, or the sha given. */
  ref: string;
  /**
   * The snapshot's capabilities. A snapshot written before `compat_level`
   * existed records the registry's old default on every row, `1`.
   */
  entries: Record<string, unknown>[];
  /** The marker file's text at the merge base; absent when the base has none there or none was asked for. */
  markers?: string;
}

/** The base snapshot, or undefined when there is no merge base or the base has no snapshot at that path. */
export function readBaseSnapshot(args: BaseSnapshotArgs): BaseSnapshot | undefined {
  const located = locateBaseSnapshot(args);
  return "snapshot" in located ? located.snapshot : undefined;
}

type Located =
  | { snapshot: BaseSnapshot }
  | { absence: BaseSnapshotAbsence; tried: string[]; commit?: string };

function locateBaseSnapshot(args: BaseSnapshotArgs): Located {
  // A sha matches no remote branch and falls through to itself.
  const base = args.base || "main";
  const tried = [`origin/${base}`, base];
  const path = inRoot(args.root, args.path);
  for (const ref of tried) {
    const commit = git(args.root, ["merge-base", "HEAD", ref]);
    if (commit === undefined) continue;
    const text = git(args.root, ["show", `${commit}:${path}`]);
    if (text === undefined) return { absence: "no_base_snapshot", tried: [ref], commit };
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error(`the base snapshot ${path} at ${commit} is not a list of capabilities.`);
    }
    const entries = parsed.filter(isObject);
    if (entries.length === parsed.length && !entries.some((entry) => "compat_level" in entry)) {
      for (const entry of entries) entry["compat_level"] = 1;
    }
    const markers =
      args.markers === undefined ? undefined : git(args.root, ["show", `${commit}:${inRoot(args.root, args.markers)}`]);
    return { snapshot: markers === undefined ? { commit, ref, entries } : { commit, ref, entries, markers } };
  }
  return { absence: "no_merge_base", tried };
}

export interface BaseRegistryDeltaArgs extends BaseSnapshotArgs {
  /** The approval marker file's path relative to the repository root; the file may be absent. */
  markers: string;
  /** The `CI` environment variable as the caller read it: set, and not `false`, makes a missing merge base fail. */
  ci?: string | undefined;
}

export interface BaseRegistryDeltaVerdict extends RegistryDeltaVerdict {
  /** The merge base's snapshot the gate compared against; undefined when there was none. */
  base: BaseSnapshot | undefined;
  /** Why `base` is undefined; absent when there is a base snapshot. */
  reason?: BaseSnapshotAbsence;
}

/**
 * `CAP-14`'s delta gate as a repository runs it: the merge base's snapshot is
 * the previous side and the committed snapshot the current one, the base's
 * marker file the previous markers and the committed marker file the current
 * ones. A regenerated snapshot moves with the registry, so only the base can
 * show what loosened. With no base snapshot the gate compares nothing, never
 * the snapshot with itself, and its report says why: it passes, except for a
 * missing merge base in CI, which fails.
 */
export function auditBaseRegistryDelta(args: BaseRegistryDeltaArgs): BaseRegistryDeltaVerdict {
  const located = locateBaseSnapshot(args);
  if (!("snapshot" in located)) {
    const missing = located.absence === "no_merge_base";
    const ok = !(missing && inCi(args.ci));
    const report =
      missing ?
        `The delta gate compared nothing: no merge base with HEAD at ${located.tried.join(" or ")} (a first commit, a shallow clone, or a checkout without the base branch).` +
        (ok ? "" : ` In CI this fails: give the merge proposal's base as \`base\`, a branch name or a commit sha that is an ancestor of HEAD (the template reads SNAPSHOT_BASE), and fetch the history between them.`)
      : `The delta gate compared nothing: the merge base ${located.commit ?? ""} carries no ${args.path}, so this is the first commit to carry the snapshot.`;
    return { ok, findings: [], unapproved: [], unmatched: [], corrupt: [], problems: [], report, base: undefined, reason: located.absence };
  }
  const base = located.snapshot;
  const verdict = auditRegistryDelta({
    previous: base.entries,
    current: readFileSync(join(args.root, inRoot(args.root, args.path)), "utf8"),
    previousMarkers: base.markers,
    currentMarkers: readIfPresent(join(args.root, inRoot(args.root, args.markers))),
  });
  return { ...verdict, base };
}

/** `CI` set to anything but empty or `false`, as CI systems set it. */
function inCi(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value.toLowerCase() !== "false";
}

function inRoot(root: string, path: string): string {
  return isAbsolute(path) ? relative(root, path) : path;
}

/** The working tree's copy of a file, or undefined when it does not exist. */
function readIfPresent(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** Far above any registry snapshot; past it git's output is refused with a throw, never read as an absence. */
const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024;

/**
 * stdout, or undefined when git ran and exited non-zero (no such ref, path or
 * merge base). Any other failure (git missing, output past the limit, a
 * signal) throws with its cause: a gate that could not read the base must not
 * pass as if there were none.
 */
function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: GIT_OUTPUT_LIMIT,
    }).trim();
  } catch (error) {
    const failed = error as { status?: unknown; code?: unknown };
    if (typeof failed.status === "number" && failed.code === undefined) return undefined;
    throw new Error(`git ${args.join(" ")} could not be read in ${root}.`, { cause: error });
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
