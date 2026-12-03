/**
 * `API-15a`, `CAP-14`. The snapshot the base branch committed, read from the
 * merge base so a pull request's regenerated snapshot is still compared with
 * the shape its callers were built against.
 *
 * The base is `base`, else `main`. The fetched
 * remote branch is tried first and the local branch is the fallback, because a
 * checkout may have one without the other. No snapshot on the base is the
 * first commit that carries one: the caller skips the comparison and says so.
 */

import { execFileSync } from "node:child_process";
import { isAbsolute, relative } from "node:path";

export interface BaseSnapshotArgs {
  /** The repository root, where git runs. */
  root: string;
  /** The snapshot's path relative to the repository root. */
  path: string;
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
}

/** The base snapshot, or undefined when the base has no snapshot at that path. */
export function readBaseSnapshot(args: BaseSnapshotArgs): BaseSnapshot | undefined {
  const base = args.base ?? "main";
  const path = isAbsolute(args.path) ? relative(args.root, args.path) : args.path;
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
    return { commit, ref, entries };
  }
  return undefined;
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
