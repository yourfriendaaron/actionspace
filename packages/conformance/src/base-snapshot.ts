/**
 * `API-15a`, `CAP-14`. The snapshot the base branch committed, read from the
 * merge base so a pull request's regenerated snapshot is still compared with
 * the shape its callers were built against, and the approval marker file the
 * base committed beside it, whose markers are inert in the delta gate.
 *
 * The base is `base`, else `main`. The fetched
 * remote branch is tried first and the local branch is the fallback, because a
 * checkout may have one without the other. No merge base (a first commit, a
 * shallow clone without the base) or no snapshot on the base (the first commit
 * that carries one) leaves nothing to compare: the caller skips the comparison
 * and says so, and never compares the snapshot with itself.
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
  /** The base branch; `main` otherwise. */
  base?: string;
}

export interface BaseSnapshot {
  /** The merge base the snapshot was read from. */
  commit: string;
  /** The ref it came from: `origin/<base>` or the local `<base>`. */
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
  const base = args.base ?? "main";
  const path = inRoot(args.root, args.path);
  for (const ref of [`origin/${base}`, base]) {
    const commit = git(args.root, ["merge-base", "HEAD", ref]);
    if (commit === undefined) continue;
    const text = git(args.root, ["show", `${commit}:${path}`]);
    if (text === undefined) return undefined;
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
    return markers === undefined ? { commit, ref, entries } : { commit, ref, entries, markers };
  }
  return undefined;
}

export interface BaseRegistryDeltaArgs extends BaseSnapshotArgs {
  /** The approval marker file's path relative to the repository root; the file may be absent. */
  markers: string;
}

export interface BaseRegistryDeltaVerdict extends RegistryDeltaVerdict {
  /** The merge base's snapshot the gate compared against; undefined when there was none. */
  base: BaseSnapshot | undefined;
}

/**
 * `CAP-14`'s delta gate as a repository runs it: the merge base's snapshot is
 * the previous side and the committed snapshot the current one, the base's
 * marker file the previous markers and the committed marker file the current
 * ones. A regenerated snapshot moves with the registry, so only the base can
 * show what loosened. With no base snapshot the gate passes and its report
 * says why, without comparing the snapshot with itself.
 */
export function auditBaseRegistryDelta(args: BaseRegistryDeltaArgs): BaseRegistryDeltaVerdict {
  const base = readBaseSnapshot(args);
  const current = readFileSync(join(args.root, inRoot(args.root, args.path)), "utf8");
  if (base === undefined) {
    return {
      ok: true,
      findings: [],
      unapproved: [],
      unmatched: [],
      corrupt: [],
      problems: [],
      report: `The delta gate compared nothing: no merge base with ${args.base ?? "main"} carries ${args.path} (a first commit, a shallow clone without the base branch, or the first commit to carry the snapshot).`,
      base,
    };
  }
  const verdict = auditRegistryDelta({
    previous: base.entries,
    current,
    previousMarkers: base.markers,
    currentMarkers: readIfPresent(join(args.root, inRoot(args.root, args.markers))),
  });
  return { ...verdict, base };
}

function inRoot(root: string, path: string): string {
  return isAbsolute(path) ? relative(root, path) : path;
}

/** The working tree's copy of a file, or undefined when it does not exist. */
function readIfPresent(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** stdout, or undefined when git exits non-zero (no such ref, path or merge base). */
function git(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
