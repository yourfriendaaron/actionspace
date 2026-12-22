/**
 * The git reads of a base snapshot, apart from the gate over them in
 * `./base-snapshot.ts`, so `readRepository` reads one without loading a check.
 */

import { execFileSync } from "node:child_process";
import { isAbsolute, relative } from "node:path";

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

export function locateBaseSnapshot(args: BaseSnapshotArgs): Located {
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

export function inRoot(root: string, path: string): string {
  return isAbsolute(path) ? relative(root, path) : path;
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
