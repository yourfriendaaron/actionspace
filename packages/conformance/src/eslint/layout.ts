/**
 * The repository layout every lint rule reads (`STACK.md` "Repository and
 * deployment shape"): which app a file belongs to, which layer of it, and
 * whether it is a test. A rule asks `classify` instead of matching its own
 * glob, so a moved directory is one change, made once in the shared
 * `settings.actionspace.layout` of the lint configuration.
 *
 * A layer is found wherever its directories appear below the app or package
 * root, as the globs it replaces did (`**\/src/surfaces/**`), so a package's
 * own `src/surfaces/` reads as a surface too, and an app named `ui` keeps its
 * own layers. Where two layers appear, the outer one wins.
 *
 * A test is a file named `*.test.*` or `*.spec.*`, or one under a test
 * directory (`test`, `tests`, `__tests__`, `__mocks__`) inside its app or
 * package. Outside `src/`, a test harness counts too: `e2e/` and `*.setup.*`;
 * inside it those names are the app's own source (`src/server.setup.ts`).
 * Inside `src/`, a domain-split layer's first directory is a domain name, so
 * `src/capabilities/test/` is a domain called `test`, not a test tree.
 * Directories above the repository never make a file a test.
 */

import { globToRegExp, matchesAny, posixPath } from "./paths.js";

export type Layer = "surface" | "capability" | "domain" | "connector" | "job" | "db" | "ui";

export interface Layout {
  /** The directory holding the apps: `apps/<app>/`. */
  apps: string;
  /** The directory holding the packages: `packages/<package>/`. */
  packages: string;
  /** The kernel app's directory name under `apps`. */
  kernel: string;
  /** Each layer's directory, as path segments found anywhere in a file's path. */
  layers: Record<Layer, string>;
  testDirectories: string[];
  /** Matched against the file name alone. */
  testFiles: string[];
  /** Test directories outside `src/` only. */
  harnessDirectories: string[];
  /** Test file names outside `src/` only. */
  harnessFiles: string[];
}

export const DEFAULT_LAYOUT: Layout = {
  apps: "apps",
  packages: "packages",
  kernel: "kernel",
  layers: {
    surface: "src/surfaces",
    capability: "src/capabilities",
    domain: "src/domain",
    connector: "src/connectors",
    job: "src/jobs",
    db: "src/db",
    ui: "ui",
  },
  testDirectories: ["test", "tests", "__tests__", "__mocks__"],
  testFiles: ["*.test.*", "*.spec.*"],
  harnessDirectories: ["e2e"],
  harnessFiles: ["*.setup.*"],
};

/** Layers whose first directory below them names a domain (`ARCH-` layout: `src/<layer>/<domain>/`). */
const DOMAIN_SPLIT: readonly Layer[] = ["capability", "domain", "db", "connector", "job"];

export interface Classified {
  /** The app's directory name, for a file inside `apps/<app>/`. */
  app: string | undefined;
  layer: Layer | undefined;
  /** The domain directory below a domain-split layer: `firm` in `src/domain/firm/model.ts`; none for a file directly under the layer. */
  domain: string | undefined;
  /** Inside the kernel app. */
  kernel: boolean;
  isTest: boolean;
}

export type LayoutOverride = Partial<Omit<Layout, "layers">> & { layers?: Partial<Record<Layer, string>> };

export function layoutOf(override: LayoutOverride | undefined): Layout {
  return { ...DEFAULT_LAYOUT, ...override, layers: { ...DEFAULT_LAYOUT.layers, ...override?.layers } };
}

const segments = (path: string): string[] => path.split("/").filter((part) => part !== "" && part !== ".");

/** The index where `needle` starts as consecutive segments of `haystack`, or -1. */
function indexOfRun(haystack: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0) return -1;
  for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    if (needle.every((part, j) => haystack[i + j] === part)) return i;
  }
  return -1;
}

/** The path below `cwd` when it lies there; otherwise the path as given. */
function relativeTo(path: string, cwd: string | undefined): string {
  if (cwd === undefined || cwd === "") return path;
  const base = posixPath(cwd).replace(/\/+$/, "");
  return path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
}

/** Where `filename` sits in the layout. `cwd` keeps the directories above the repository out of the reading. */
export function classify(filename: string, options: { layout?: LayoutOverride | undefined; cwd?: string | undefined } = {}): Classified {
  const layout = layoutOf(options.layout);
  const absolute = posixPath(filename);
  const relative = relativeTo(absolute, options.cwd);
  // The root is read below the working directory, so a directory named `apps`
  // above the repository is never an app; when the working directory is itself
  // inside an app or package (a run from there), from the whole path.
  const inside = options.cwd !== undefined && relative !== absolute && rootOf(`${posixPath(options.cwd)}/`, layout) !== undefined;
  const found = rootOf(relative, layout) ?? (inside ? rootOf(absolute, layout) : undefined);
  const path = found?.path ?? relative;
  const parts = segments(path);
  const last = path.endsWith("/") ? parts.length : parts.length - 1;
  const rootEnd = found?.end ?? 0;

  // Layers are read below the app or package, so an app named `ui` keeps its own layers.
  let layer: Layer | undefined;
  let at = Infinity;
  let below = 0;
  const inner = parts.slice(rootEnd);
  for (const [name, directory] of Object.entries(layout.layers) as [Layer, string][]) {
    const index = indexOfRun(inner, segments(directory));
    if (index !== -1 && index < at) {
      layer = name;
      at = index;
      below = rootEnd + index + segments(directory).length;
    }
  }
  const domain = layer !== undefined && DOMAIN_SPLIT.includes(layer) && below < last ? parts[below] : undefined;
  const app = found?.app;

  return { app, layer, domain, kernel: app !== undefined && app === layout.kernel, isTest: isTestPath(parts.slice(rootEnd), layout) };
}

/** The app or package a path sits in, and where its root ends; a trailing slash names a directory, so its last segment may be one. */
function rootOf(path: string, layout: Layout): { path: string; end: number; app: string | undefined } | undefined {
  const parts = segments(path);
  const last = path.endsWith("/") ? parts.length : parts.length - 1;
  const appsAt = indexOfRun(parts, segments(layout.apps));
  const appStart = appsAt === -1 ? -1 : appsAt + segments(layout.apps).length;
  // An app is a directory: `apps/crm.ts` is not one.
  if (appStart !== -1 && appStart < last) return { path, end: appStart + 1, app: parts[appStart] };
  const packagesAt = indexOfRun(parts, segments(layout.packages));
  const packageStart = packagesAt === -1 ? -1 : packagesAt + segments(layout.packages).length;
  if (packageStart !== -1 && packageStart < last) return { path, end: packageStart + 1, app: undefined };
  return undefined;
}

/** `rest` is the path below its app or package root. */
function isTestPath(rest: readonly string[], layout: Layout): boolean {
  const name = rest.at(-1) ?? "";
  const named = (globs: readonly string[]): boolean => globs.some((glob) => globToRegExp(glob).test(name));
  if (named(layout.testFiles)) return true;
  const directories = rest.slice(0, -1);
  if (directories[0] !== "src") {
    return (
      named(layout.harnessFiles) ||
      directories.some((directory) => layout.testDirectories.includes(directory) || layout.harnessDirectories.includes(directory))
    );
  }
  const domainSplit = new Set(
    DOMAIN_SPLIT.flatMap((layer) => {
      const [first, second, ...more] = segments(layout.layers[layer]);
      return first === "src" && second !== undefined && more.length === 0 ? [second] : [];
    }),
  );
  return directories.some(
    (directory, index) =>
      index > 0 && layout.testDirectories.includes(directory) && !(index === 2 && domainSplit.has(directories[1] ?? "")),
  );
}

/** What a rule's `context` gives `classify`: the shared layout setting and the working directory. */
export interface LayoutContext {
  filename: string;
  cwd?: string | undefined;
  settings?: { actionspace?: { layout?: LayoutOverride } } | Record<string, unknown>;
}

export function layoutSetting(context: Pick<LayoutContext, "settings">): LayoutOverride | undefined {
  const settings = context.settings as { actionspace?: { layout?: LayoutOverride } } | undefined;
  return settings?.actionspace?.layout;
}

/** The linted file's place in the layout. */
export function classifyFile(context: LayoutContext): Classified {
  return classify(context.filename, { layout: layoutSetting(context), cwd: context.cwd });
}

/** Another path (an import's target) read under the linted file's layout. */
export function classifyPath(context: LayoutContext, path: string): Classified {
  return classify(path, { layout: layoutSetting(context), cwd: context.cwd });
}

/**
 * The path a rule's glob reads for `path` (the linted file, or an import's
 * resolved target): below the repository, so a directory above it
 * (`.worktrees/sign-connector`) never matches a glob. The repository is the
 * working directory; when the path below it sits in no app or package and
 * the working directory is itself inside one (a run from `apps/crm`), it is
 * the directory holding that `apps` or `packages` root. A path outside the
 * working directory, and a bare package specifier, is read as given.
 */
export function rulePath(context: Pick<LayoutContext, "cwd" | "settings">, path: string): string {
  const absolute = posixPath(path);
  const cwd = context.cwd;
  if (cwd === undefined || cwd === "") return absolute;
  const base = posixPath(cwd).replace(/\/+$/, "");
  const relative = relativeTo(absolute, base);
  if (relative === absolute) return absolute;
  const layout = layoutOf(layoutSetting(context));
  const root = rootOf(`${base}/`, layout);
  if (root === undefined || rootOf(relative, layout) !== undefined) return relative;
  const parts = segments(base);
  const container = segments(root.app === undefined ? layout.packages : layout.apps).length;
  const repository = `${base.startsWith("/") ? "/" : ""}${parts.slice(0, root.end - 1 - container).join("/")}`;
  return relativeTo(absolute, repository);
}

/** Whether a path (the linted file by default) matches one of a rule's globs, read below the repository (`rulePath`). */
export function matchesFile(context: LayoutContext, globs: readonly string[], path: string = context.filename): boolean {
  return matchesAny(rulePath(context, path), globs);
}

/**
 * A rule's own path option, when the configuration gives one, is the escape
 * hatch: it replaces the layout's answer for that rule alone, and is matched
 * below the repository (`rulePath`).
 */
export function located(
  context: LayoutContext,
  override: readonly string[] | undefined,
  byLayout: boolean,
  path: string = context.filename,
): boolean {
  return override === undefined ? byLayout : matchesFile(context, override, path);
}
