/**
 * The repository as `checkRepository` reads it: every file its checks read,
 * keyed by the path relative to the repository root with `/` separators, and
 * every directory those files sit in. `readRepository` reads it from disk once;
 * `repositoryTree` builds one in memory, so a check runs on a tree no test
 * writes to a temporary directory.
 *
 * Read from disk: `pnpm-workspace.yaml` and `doctrine-local/departures.md`;
 * each `apps/<app>/` that is no dot directory, at every depth; each
 * `packages/<name>/migrations/`; under `packages/`, each directory that holds a
 * Playwright configuration, with its TypeScript and JavaScript sources at every
 * depth, and each source under a package's `src/` that names `toHaveScreenshot`
 * (a shared screenshot-options helper); each directory the `scripts` option names
 * that sits inside the repository; and each `guardedIn` module the `scripts`
 * option or an app's `scripts` option names. `node_modules` is never read. In
 * an app, a dot directory or `dist` is read only under `src/`, `scripts/` and
 * `migrations/`, where the source, script and migration readers have always
 * looked.
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { readBaseSnapshot } from "./base-snapshot-read.js";
import type { BaseSnapshot } from "./base-snapshot-read.js";
import { APP_DECLARATION_FILE, declaredAppKinds } from "./discover-apps.js";

export interface RepositoryTree {
  /** The repository root on disk, for the paths handed to the lint config and the report; any path for a tree built in memory. */
  readonly root: string;
  /** Each file read, by its path relative to the root with `/` separators. */
  readonly files: ReadonlyMap<string, string>;
  /** Each directory read, by the same path; an empty directory is one, the root is not. */
  readonly directories: ReadonlySet<string>;
  /**
   * Every text file outside `apps/` that `checkSharedFilesNameNoApp` reads
   * (`readSharedFiles`), by the same path; `readRepository` reads them once a
   * directory under `apps/` holds `app.json`. A tree built in memory holds
   * them in `files`.
   */
  readonly shared?: ReadonlyMap<string, string>;
  /**
   * Each app's `capability-snapshot.json` and `capability-approvals.json` at
   * the merge base, by `apps/<app>`: `readRepository` reads them from git, the
   * base being the `snapshotBase` option. An app is absent where git gives
   * none, which `auditBaseRegistryDelta` reports.
   */
  readonly bases?: ReadonlyMap<string, Pick<BaseSnapshot, "entries" | "markers">>;
}

const PLAYWRIGHT_CONFIG = /^playwright(\.[A-Za-z0-9_-]+)?\.config\.[cm]?[jt]s$/;
const SUITE_SOURCE = /\.[cm]?[jt]sx?$/;
const SCREENSHOT_CALL = /\btoHaveScreenshot\b/;

/** What `readRepository` reads beyond `apps/` and `packages/<name>/migrations/`: the paths of `checkRepository`'s options. */
export interface RepositoryReadOptions {
  scripts?: { directories?: readonly string[]; guardedIn?: readonly { module: string }[] };
  /** The branch or commit sha each app's base snapshot is read from (`RepositoryTree.bases`), as the snapshot test reads it from `SNAPSHOT_BASE`; `main` when absent or empty. */
  snapshotBase?: string | undefined;
  apps?: Readonly<Record<string, { scripts?: { guardedIn?: readonly { module: string }[] } }>>;
}

/** A tree from files keyed by repository-relative path; each file's directories are in it, and `directories` adds empty ones. */
export function repositoryTree(
  files: Readonly<Record<string, string>> | ReadonlyMap<string, string>,
  options: { root?: string; directories?: readonly string[]; shared?: ReadonlyMap<string, string>; bases?: RepositoryTree["bases"] } = {},
): RepositoryTree {
  const entries = new Map<string, string>(isMap(files) ? files : Object.entries(files));
  const directories = new Set<string>();
  const within = (path: string): void => {
    const parts = path.split("/");
    for (let end = 1; end < parts.length; end += 1) directories.add(parts.slice(0, end).join("/"));
  };
  for (const path of entries.keys()) within(path);
  for (const directory of options.directories ?? []) {
    directories.add(directory);
    within(directory);
  }
  return { root: options.root ?? "/repository", files: entries, directories, ...(options.shared === undefined ? {} : { shared: options.shared }), ...(options.bases === undefined ? {} : { bases: options.bases }) };
}

function isMap(files: Readonly<Record<string, string>> | ReadonlyMap<string, string>): files is ReadonlyMap<string, string> {
  return files instanceof Map;
}

/** A repository-relative directory the `scripts` option names, normalized; `undefined` where it is not inside the repository or is the root. */
export function repositoryDirectory(given: string): string | undefined {
  const dir = posix.normalize(given.replaceAll("\\", "/")).replace(/\/+$/, "");
  if (isAbsolute(given) || /^[A-Za-z]:/.test(given) || dir === ".." || dir.startsWith("../") || dir === "." || dir === "") return undefined;
  return dir;
}

/** The tree under `root`, read once. */
export function readRepository(root: string, options: RepositoryReadOptions = {}): RepositoryTree {
  const files = new Map<string, string>();
  const directories = new Set<string>();
  const isDirectory = (path: string): boolean => existsSync(join(root, path)) && statSync(join(root, path)).isDirectory();
  const file = (path: string): void => {
    const full = join(root, path);
    if (!files.has(path) && existsSync(full) && statSync(full).isFile()) files.set(path, readFileSync(full, "utf8"));
  };
  /** Each file and directory under `dir`; `skip` names a directory the walk does not enter, by its path and name. */
  const walk = (dir: string, skip: (path: string, name: string) => boolean): void => {
    directories.add(dir);
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !skip(path, entry.name)) walk(path, skip);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        file(path);
      }
    }
  };
  const named = (dir: string): string[] =>
    isDirectory(dir)
      ? readdirSync(join(root, dir), { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
          .map((entry) => entry.name)
      : [];

  file("pnpm-workspace.yaml");
  file("doctrine-local/departures.md");
  for (const app of named("apps")) {
    const base = `apps/${app}`;
    walk(base, (path, name) => {
      const under = path.slice(base.length + 1).split("/")[0];
      return (name.startsWith(".") || name === "dist") && under !== "src" && under !== "scripts" && under !== "migrations";
    });
    for (const { module } of options.apps?.[app]?.scripts?.guardedIn ?? []) {
      const path = repositoryDirectory(`${base}/${module}`);
      if (path !== undefined) file(path);
    }
  }
  for (const name of named("packages")) {
    if (isDirectory(`packages/${name}/migrations`)) walk(`packages/${name}/migrations`, () => false);
  }
  // Each Playwright configuration under packages/ and the sources under its directory, for checkScreenshotRenderer.
  const skipped = (name: string): boolean => name.startsWith(".") || name === "node_modules" || name === "dist";
  const sources = (dir: string, keep: (text: string) => boolean = () => true): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!skipped(entry.name)) sources(path, keep);
      } else if (SUITE_SOURCE.test(entry.name) && !files.has(path)) {
        const text = readFileSync(join(root, path), "utf8");
        if (keep(text)) files.set(path, text);
      }
    }
  };
  const suites = (dir: string): void => {
    const entries = readdirSync(join(root, dir), { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && PLAYWRIGHT_CONFIG.test(entry.name))) {
      sources(dir);
      return;
    }
    for (const entry of entries) if (entry.isDirectory() && !skipped(entry.name)) suites(`${dir}/${entry.name}`);
  };
  for (const name of named("packages")) suites(`packages/${name}`);
  // A shared screenshot-options helper (the design system's drift.ts) sits under src/, outside any configuration's directory.
  for (const name of named("packages")) if (isDirectory(`packages/${name}/src`)) sources(`packages/${name}/src`, (text) => SCREENSHOT_CALL.test(text));
  for (const given of options.scripts?.directories ?? []) {
    const dir = repositoryDirectory(given);
    if (dir !== undefined && isDirectory(dir)) walk(dir, () => false);
  }
  for (const { module } of options.scripts?.guardedIn ?? []) {
    const path = repositoryDirectory(module);
    if (path !== undefined) file(path);
  }
  const kinds = declaredAppKinds({ root, directories: named("apps"), file: (path) => files.get(path) });
  const declared = named("apps").some((app) => files.has(`apps/${app}/${APP_DECLARATION_FILE}`));
  const kernels = kinds.filter((app) => app.kernel).map((app) => app.name);
  const bases = readBases(root, named("apps").map((app) => `apps/${app}`).filter((app) => files.has(`${app}/capability-snapshot.json`)), options.snapshotBase);
  return repositoryTree(files, { root, directories: [...directories], bases, ...(declared ? { shared: readSharedFiles(root, kernels) } : {}) });
}

/** A base that cannot be read leaves its app out rather than throw: the snapshot gate throws on the same read and names the cause. */
function readBases(root: string, apps: readonly string[], snapshotBase: string | undefined): NonNullable<RepositoryTree["bases"]> {
  const bases = new Map<string, BaseSnapshot>();
  for (const app of apps) {
    try {
      const base = readBaseSnapshot({ root, path: `${app}/capability-snapshot.json`, markers: `${app}/capability-approvals.json`, base: snapshotBase });
      if (base !== undefined) bases.set(app, base);
    } catch {
      continue;
    }
  }
  return bases;
}

/** The lockfiles, by file name at any depth. */
const LOCKFILES = new Set(["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"]);
/** The shared directories that may name an app: prose, the beads workspace and generated indexes. */
const PROSE_AND_GENERATED = ["apps/", ".beads/", "docs/", "doctrine-local/", ".actionspace/", ".git/"];

/** Whether a repository-relative path is exempt from the name check before any allowance. */
export function sharedNameExempt(path: string): boolean {
  if (PROSE_AND_GENERATED.some((prefix) => path.startsWith(prefix))) return true;
  const parts = path.split("/");
  return parts.includes("node_modules") || LOCKFILES.has(parts.at(-1) ?? "");
}

/**
 * Every shared file the name check reads: those outside `apps/` and those in
 * each directory `kernels` names under `apps/`, which the check reads as
 * shared code. A kernel's file is exempt by its path inside that directory,
 * and its `dist` and dot directories are its own output. The files are those
 * git tracks or would track under `root` (nothing it ignores), or, only when
 * `root` is in no git work tree, every file but those under `node_modules`
 * and `.git`; a git failure inside a work tree throws. Binary
 * files are left out. Read only once a directory under `apps/` declares an app.
 */
export function readSharedFiles(root: string, kernels: readonly string[] = []): Map<string, string> {
  const out = new Map<string, string>();
  let paths: string[];
  if (insideGitWorkTree(root)) {
    paths = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] })
      .split("\0")
      .filter((path) => path !== "");
  } else {
    paths = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
        const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules" && entry.name !== ".git") walk(path);
        } else if (entry.isFile()) paths.push(path);
      }
    };
    walk("");
  }
  const kernelDirs = kernels.map((name) => `apps/${name}/`);
  for (const path of paths) {
    const kernel = kernelDirs.find((dir) => path.startsWith(dir));
    if (kernel !== undefined ? kernelPathSkipped(path.slice(kernel.length)) : sharedNameExempt(path)) continue;
    const full = join(root, path);
    if (!existsSync(full) || !lstatSync(full).isFile() || lstatSync(full).size > SHARED_FILE_MAX_BYTES) continue;
    const text = readFileSync(full, "utf8");
    if (text.includes("\0")) continue;
    out.set(path, text);
  }
  return out;
}

/**
 * Whether `root` is inside a git work tree: whether it or a directory above
 * it holds `.git`, a directory or a worktree's file. Git is not asked, so
 * the answer reads no message in any language, and inside a work tree any
 * git failure throws: the name check never falls back to reading ignored
 * build output because git failed.
 */
function insideGitWorkTree(root: string): boolean {
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** Whether a path inside the kernel's directory is exempt, as a repository path would be, or is the kernel's own build output. */
export function kernelPathSkipped(path: string): boolean {
  return sharedNameExempt(path) || path.split("/").some((segment) => segment === "dist" || segment.startsWith("."));
}

/** A shared file larger than this is generated output, not code a person wrote, and is not read. */
export const SHARED_FILE_MAX_BYTES = 4 * 1024 * 1024;


/** The files under `dir`, keyed by the path relative to it, in path order. */
export function filesUnder(tree: RepositoryTree, dir: string): Map<string, string> {
  const prefix = `${dir}/`;
  return new Map(
    [...tree.files]
      .filter(([path]) => path.startsWith(prefix))
      .map(([path, text]) => [path.slice(prefix.length), text] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/** The names of the directories directly under `dir` that are no dot directory, sorted. */
export function directoriesUnder(tree: RepositoryTree, dir: string): string[] {
  const prefix = dir === "" ? "" : `${dir}/`;
  return [...tree.directories]
    .filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/"))
    .map((path) => path.slice(prefix.length))
    .filter((name) => name !== "" && !name.startsWith("."))
    .sort();
}

/** A TypeScript source file the source walks read: `.ts`, `.tsx`, `.mts` or `.cts`, neither a test nor a declaration. */
export function isSourceFile(path: string): boolean {
  return /\.[cm]?tsx?$/.test(path) && !/\.(?:d|test)\.[cm]?tsx?$/.test(path);
}

/** A file `checkLocalOnlyScripts` reads under a scripts directory: any but a declaration file, which runs nothing. */
export function isScriptFile(path: string): boolean {
  return !/\.d\.[cm]?ts$/.test(path);
}

/** A test, spec or mock file, or one under a test, mock, end-to-end or fixtures directory: no file of the app's running code. */
export function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:test|tests|__tests__|__mocks__|e2e|fixtures)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);
}
