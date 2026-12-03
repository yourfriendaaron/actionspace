/**
 * A check of the pack as its module exports it: its name, the rule IDs it
 * holds, what it holds, the gates that run it, and, for a check
 * `checkRepository` runs, its run over the view it reads. `CHECKS` lists every
 * one; the enforcement table and `checkRepository` read nothing else.
 *
 * A check names the slice of `checkRepository`'s options it reads, `Own` of an
 * app's and `Options` of the repository's, so its module owns them and
 * imports nothing of the repository's.
 */

import { cite } from "./cite.js";
import type { ModuleGraph } from "./module-graph.js";
import type { RepositoryTree } from "./repository-tree.js";

/** A finding as a check of the repository returns it: the rule IDs it breaks, each one its check enforces, and its message. */
export interface RuleFinding {
  rules: string[];
  message: string;
}

/** A finding of a check run once over the repository, with what it is about (`RepositoryFinding.app`). */
export interface LocatedFinding extends RuleFinding {
  app: string;
}

/** The options of `checkRepository` that more than one check reads. */
export interface RepositoryBaseOptions {
  /** For `checkAttestations` and the restore record; the current date when absent. */
  today?: string | Date;
  /**
   * The resolved ESLint config of a file (`ESLint#calculateConfigForFile`),
   * read for the `visibility-declared` option at each app's
   * `src/capabilities/index.ts` and the `no-hand-mounted-surface` entry of
   * every file under its `src/surfaces/`; an app with a surface file fails
   * without it. Each path is under the tree's `root`.
   */
  lintConfig?: (file: string) => Promise<{ rules?: Record<string, unknown> } | undefined>;
}

/** The fields of an agent definition the repository's checks read. */
export interface RepositoryAgentDefinition {
  readonly name: string;
  readonly app: string;
  /** Qualified `<app>.<capability>`. */
  readonly offered_capabilities: readonly string[];
  readonly read_set: unknown;
}

/** One app of the tree, as each check of an app reads it. */
export interface AppView<Own = object, Options = object> {
  /** The directory name under `apps/`. */
  name: string;
  /** `apps/<name>`. */
  path: string;
  tree: RepositoryTree;
  options: RepositoryBaseOptions & Options;
  /** `options.apps[name]`, or none. */
  own: Own;
  /** `doctrine-local/departures.md`. */
  departures: string | undefined;
  snapshot: string | undefined;
  /** The snapshot parsed once, for every check of the app to read: its JSON value, or the text where it does not parse, so a check reports it unreadable. */
  registry: unknown;
  /** The snapshot's rows; `undefined` where there is no snapshot or it is no serialized registry. */
  rows: Record<string, unknown>[] | undefined;
  matrix: string | undefined;
  readme: string | undefined;
  /** `SECURITY.md`, with the lines under each heading, lower-cased. */
  addendum: string | undefined;
  sections: [string, string][];
  /** The lines under the first heading that starts `heading`, any case. */
  section: (heading: string) => string | undefined;
  /** Whether `src/` exists. */
  hasSource: boolean;
  /** The TypeScript source under `src/`, keyed by its path relative to `src/`. */
  source: ReadonlyMap<string, string>;
  /** `moduleGraph(source)`, built on the first call and handed to every source walk, so each file is parsed once per app. */
  moduleGraph: () => Promise<ModuleGraph>;
  /** A file of the app by its path relative to the app. */
  file: (relative: string) => string | undefined;
}

/** The repository as each check of the whole repository reads it. */
export interface RepositoryView<Options = object> {
  tree: RepositoryTree;
  options: RepositoryBaseOptions & Options;
  apps: string[];
  departures: string | undefined;
}

export interface Check<Own = object, Options = object> {
  /** The exported function, or the tool where `tool` is set. */
  name: string;
  enforces: readonly string[];
  description: string;
  /** For a check that is a tool of the repository and no function of the pack: its path, and the fixtures the gate runs over it. */
  tool?: { path: string; fixtures: string };
  /**
   * The repository files that run it beyond `checkRepository`, which runs
   * every check with a `run` or a `runOnce`; each calls it by name. A
   * template is an adopter's gate, the PR guards bin the pull request's; a
   * test of the pack is one only where it runs the check over another
   * package's code or the repository's own.
   */
  gates?: readonly string[];
  /** Run by `checkRepository` on each app, in `CHECKS` order. */
  run?: (app: AppView<Own, Options>) => RuleFinding[] | Promise<RuleFinding[]>;
  /** Run by `checkRepository` once over the repository, after every app's, in `CHECKS` order. */
  runOnce?: (repository: RepositoryView<Options>) => LocatedFinding[] | Promise<LocatedFinding[]>;
}

/** A snapshot row that names its capability, its resource type and its side effects; the rest of its fields as the snapshot holds them. */
export type DescribedRow = Record<string, unknown> & { name: string; resource_type: string; side_effects: string[] };

/**
 * Where a snapshot row names no capability, resource type or side effects,
 * the finding that says `rule` cannot judge it: a check reading
 * `describedRows` fails closed rather than skip the row.
 */
export function undescribedRows(app: { path: string; rows: readonly Record<string, unknown>[] | undefined }, rule: string): RuleFinding[] {
  const left = (app.rows ?? []).flatMap((row, index) => (describedRows([row]).length === 0 ? [typeof row["name"] === "string" ? row["name"] : `#${String(index)}`] : []));
  if (left.length === 0) return [];
  return [
    {
      rules: [rule],
      message: `${app.path}/capability-snapshot.json holds rows that name no capability, resource type or side effects (${left.join(", ")}), so ${rule} cannot judge them; regenerate the snapshot from the live registry (${cite(rule)}).`,
    },
  ];
}

/** The snapshot's rows that name a capability, a resource type and its side effects. */
export function describedRows(rows: readonly Record<string, unknown>[]): DescribedRow[] {
  return rows.filter(
    (row): row is DescribedRow => typeof row["name"] === "string" && typeof row["resource_type"] === "string" && Array.isArray(row["side_effects"]),
  );
}
