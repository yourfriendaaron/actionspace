/**
 * Every check of the pack that reads an app or the repository, over every app
 * of a repository, so a check wired for one app cannot leave the next one out.
 * `readRepository(root, options)` reads the tree from disk once
 * (`./repository-tree.ts`); `checkRepository(tree, options)` runs each entry of
 * `APP_CHECKS` on each app's view of it, then each of `REPOSITORY_CHECKS`
 * once: the entries of `CHECKS` with a `run` and with a `runOnce`, in its
 * order. A check reads nothing from disk, and returns each finding with the
 * rule IDs it breaks, each one its `CHECKS` entry enforces; what each reads is
 * its descriptor's and its module's to say.
 *
 * Not read: an app outside `apps/` that no workspace member names, a snapshot
 * that is stale (the app's own snapshot test compares it to the live
 * registry), migrations in a third directory, scripts in a directory not
 * named.
 */

import { join } from "node:path";
import { dayNumber, normalizeToday, registryEntries } from "./attestations.js";
import type { AppView as CheckAppView, Check, LocatedFinding, RepositoryView as CheckRepositoryView, RuleFinding } from "./check.js";
import { CHECKS } from "./checks.js";
import type { RepositoryAppOptions, RepositoryOptions } from "./checks.js";
import { markdownSections } from "./markdown-sections.js";
import type { ModuleGraph } from "./module-graph.js";
import { warnFirstIds } from "./severity.js";
import { directoriesUnder, filesUnder, isSourceFile, repositoryDirectory } from "./repository-tree.js";
import type { RepositoryTree } from "./repository-tree.js";

export { NO_PRODUCTION_DATABASE, RESTORE_MAX_AGE_DAYS } from "./repository-shape.js";
export { VISIBILITY_RULE } from "./visibility-option.js";
export { readRepository, repositoryTree } from "./repository-tree.js";
export type { RepositoryReadOptions, RepositoryTree } from "./repository-tree.js";
export type { LocatedFinding, RepositoryAgentDefinition, RuleFinding } from "./check.js";
export type { RepositoryAppOptions, RepositoryOptions } from "./checks.js";
export type { RepositoryScriptsOptions } from "./local-only-scripts.js";

/** One app of the tree, as each check of an app reads it. */
export type AppView = CheckAppView<RepositoryAppOptions, RepositoryOptions>;
/** The repository as each check of the whole repository reads it. */
export type RepositoryView = CheckRepositoryView<RepositoryOptions>;

type RepositoryCheckEntry = Check<RepositoryAppOptions, RepositoryOptions>;

/** @deprecated An entry of `APP_CHECKS` as a `Check` reads it: `check` is its `name`. */
export interface AppCheck {
  check: string;
  run: (app: AppView) => RuleFinding[] | Promise<RuleFinding[]>;
}

/** @deprecated An entry of `REPOSITORY_CHECKS` as a `Check` reads it: `check` is its `name`, `run` its `runOnce`. */
export interface RepositoryCheck {
  check: string;
  run: (repository: RepositoryView) => LocatedFinding[] | Promise<LocatedFinding[]>;
}

/** The checks run on each app, in the order the report lists them; `check` repeats `name` for a reader of `AppCheck`. */
export const APP_CHECKS: readonly (RepositoryCheckEntry & Required<Pick<RepositoryCheckEntry, "run">> & AppCheck)[] = CHECKS.flatMap((entry) =>
  entry.run === undefined ? [] : [{ ...entry, run: entry.run, check: entry.name }],
);

/** The checks run once over the repository, after every app's; `check` and `run` repeat `name` and `runOnce` for a reader of `RepositoryCheck`. */
export const REPOSITORY_CHECKS: readonly (Omit<RepositoryCheckEntry, "run"> & Required<Pick<RepositoryCheckEntry, "runOnce">> & RepositoryCheck)[] = CHECKS.flatMap(
  ({ run: _run, ...entry }) => (entry.runOnce === undefined ? [] : [{ ...entry, runOnce: entry.runOnce, check: entry.name, run: entry.runOnce }]),
);

export interface RepositoryFinding {
  /** `<app>`, `packages/<name>` for a package's migrations, `scripts` for the `scripts` option's directories, `environment` for the committed manifests, or `workspace` for `pnpm-workspace.yaml`. */
  app: string;
  /** The check's exported name. */
  check: string;
  /** The IDs the finding breaks, each one the check enforces. */
  rules: string[];
  message: string;
}
export interface RepositoryVerdict {
  /** No finding; a warning (`warnings`) does not count. */
  ok: boolean;
  findings: RepositoryFinding[];
  /** Findings of a warn-first check (`WF-19a`): reported, never failing the run. */
  warnings: RepositoryFinding[];
  /** The directory names under `apps/`. */
  apps: string[];
  report: string;
}

/** One app of the tree, read for its checks. */
export function appView(tree: RepositoryTree, name: string, options: RepositoryOptions): AppView {
  const path = `apps/${name}`;
  const file = (relative: string): string | undefined => tree.files.get(repositoryDirectory(`${path}/${relative}`) ?? `${path}/${relative}`);
  const snapshot = file("capability-snapshot.json");
  const registry = parsedSnapshot(snapshot);
  const addendum = file("SECURITY.md");
  const held = [...markdownSections(addendum ?? "")];
  const source = new Map([...filesUnder(tree, `${path}/src`)].filter(([relative]) => isSourceFile(relative)));
  let graph: Promise<ModuleGraph> | undefined;
  return {
    name,
    path,
    tree,
    options,
    own: options.apps?.[name] ?? {},
    departures: tree.files.get("doctrine-local/departures.md"),
    snapshot,
    registry,
    rows: registry === undefined ? undefined : registryEntries(registry),
    matrix: file("surface-matrix.json"),
    readme: file("README.md"),
    addendum,
    sections: held,
    section: (heading) => held.find(([title]) => title.startsWith(heading.toLowerCase()))?.[1],
    hasSource: tree.directories.has(`${path}/src`),
    source,
    moduleGraph: () => (graph ??= import("./module-graph.js").then(({ moduleGraph }) => moduleGraph(source))),
    file,
  };
}

/**
 * Every check of the repository over `tree`: `APP_CHECKS` on each app, then
 * `REPOSITORY_CHECKS` once. `readRepository(root, options)` reads the tree.
 */
export async function checkRepository(tree: RepositoryTree, options: RepositoryOptions = {}): Promise<RepositoryVerdict> {
  const today = normalizeToday(options.today);
  if (dayNumber(today) === undefined) {
    throw new Error(`checkRepository: today ("${today}") is not a calendar date in YYYY-MM-DD.`);
  }
  const findings: RepositoryFinding[] = [];
  const warnings: RepositoryFinding[] = [];
  const warnFirst = warnFirstIds(options.warnFirst?.installed, options.warnFirst?.exempt);
  const add = (app: string, check: string, found: readonly RuleFinding[]): void => {
    const enforces = CHECKS.find((entry) => entry.name === check)?.enforces ?? [];
    for (const { rules, message } of found) {
      const stray = rules.filter((id) => !enforces.includes(id));
      if (rules.length === 0 || stray.length > 0) throw new Error(`checkRepository: ${check} reports [${rules.join(", ")}], and it enforces [${enforces.join(", ")}].`);
      (warnFirst.has(check) ? warnings : findings).push({ app, check, rules: [...rules], message });
    }
  };
  const apps = directoriesUnder(tree, "apps");
  for (const name of apps) {
    const app = appView(tree, name, options);
    for (const { name: check, run } of APP_CHECKS) add(name, check, await run(app));
  }
  const repository: RepositoryView = { tree, options, apps, departures: tree.files.get("doctrine-local/departures.md") };
  for (const { name: check, runOnce: run } of REPOSITORY_CHECKS) {
    for (const { app, ...finding } of await run(repository)) add(app, check, [finding]);
  }

  const ok = findings.length === 0;
  const line = (f: RepositoryFinding): string => `${f.app} · ${f.check} · ${f.rules.join(", ")}: ${f.message}`;
  const checked = apps.length === 0 ? `no app under ${join(tree.root, "apps")}: nothing checked` : `apps checked: ${apps.join(", ")}`;
  return {
    ok,
    findings,
    warnings,
    apps,
    report: [checked, ...findings.map(line), ...warnings.map((f) => `warning: ${line(f)}`)].join("\n"),
  };
}

/** The snapshot's JSON value, or its text where it does not parse; none where it is not committed. */
function parsedSnapshot(snapshot: string | undefined): unknown {
  if (snapshot === undefined) return undefined;
  try {
    return JSON.parse(snapshot) as unknown;
  } catch {
    return snapshot;
  }
}
