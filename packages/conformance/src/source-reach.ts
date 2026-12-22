/**
 * Holds a capability's declared `side_effects` to what its source reaches
 * (`CAP-08`), and a list capability on `mcp` to returning no body of ingested
 * text (`MCP-10`). The snapshot (`CAP-14`) is only as good as the
 * declarations: a capability declaring `read` that composes a provider call,
 * or `write` over a hard delete, serializes cleanly and misleads the agent
 * annotations (`MCP-03`) and the rate limit (`CAP-17`).
 *
 * Per `define` block it walks every declaration the block references by name,
 * in its file or through a named or namespace import, transitively. A composed
 * capability is a reference to the constant its `define` call is bound to.
 *
 * Catches:
 * - `external` owed: a reached declaration sits in a connector file.
 * - `destructive` owed: a declaration reached outside a composed capability
 *   carries `DELETE FROM` or `TRUNCATE` in SQL text. What is reached only
 *   through a composed capability owes none: that capability passes the
 *   pipeline's step 3 on its own flag.
 * - `write`, `external`, `inference` or `learning` owed: a composed
 *   capability's snapshot row declares it. A composing row declaring
 *   `destructive` answers its `write` debt, as `destructive` is a write.
 * - `invokes_destructive` owed: a composed capability's snapshot row declares
 *   `destructive` or `invokes_destructive`, and the composing row neither.
 * - a list capability on `mcp` (an `items` array in its output) reaching a
 *   wrapper call with a body tag: a `wrappers` callee whose literal first
 *   argument matches `bodyTag`; where the tag is computed, the identifier of
 *   the value it is given; and where neither reads a tag, its own name.
 * - an exemption that matches nothing or gives no reason, a `define` whose
 *   name does not resolve, and a snapshot row or `define` block without its
 *   counterpart. The change read is its own counterpart: `defineListChanges`
 *   builds it inside `@yourfriendaaron/capability`, so a row carrying `watch`
 *   that declares `read` alone needs no block in the app's tree. It reads the
 *   marks and reaches no delete (`CAP-29`). The search is too: `defineSearch`
 *   builds it there, so a row carrying `search` that declares `read`, or
 *   `read` and `external` where an embedder is bound, needs none (`CAP-20`).
 *   So is the derived erasure: `defineEraseDerived` builds it there, so a
 *   row carrying `derived_erasure` that declares `destructive` alone needs
 *   none (`DATA-20a`). So is the upload tool: `defineFileIntake` builds it
 *   there, so a row carrying `file_intake` that declares `write` alone needs
 *   none (`SEC-29a`).
 *
 * `checkSourceReachExportsAndBuilders` is the same walk, under an id of its
 * own (`WF-19a`), following two more forms: a declaration exported through a
 * list (`export { remove as removeFirm }`, or a name a barrel imports and then
 * exports), and a query builder's delete, `.delete(firm)` where `firm` leads to
 * a `pgTable(...)` or `<schema>.table(...)` declaration. It reports only the
 * facts the first walk does not. An exemption either walk matches is not stale.
 *
 * Does not catch (reach is lexical):
 * - a composed capability's handler called directly, not through
 *   `ctx.invoke` (`CAP-02`): the walk reads every reference to it as an
 *   invocation, so a delete behind it is not held to the caller.
 * - a value passed in a parameter, a callback, or a member of an object
 *   (`ctx.store.remove()`); only names are followed.
 * - a staged effect's later step, a job the capability enqueues, a trigger,
 *   an outbound call to the app's own surface: `invokes_destructive` is not
 *   held for work set in motion, and a call that arrived through `mcp` can
 *   reach `CAP-25`'s subject that way.
 * - whether a declared `confirmed_by` is true.
 * - an import that is not relative (a path alias, another package). A
 *   capability an installed package defines is walked where `packages` hands
 *   in that package's shipped source: its blocks are read in the package's own
 *   tree, each held to the app's snapshot row, and a block the snapshot has
 *   no row for is one the app does not declare. A call from the app's source
 *   into the package is still not followed.
 * - `inference` and `learning` reach, which are app-specific: an adopter
 *   passes its own `detectors`.
 * - an ingested body returned unwrapped, or wrapped by a callee `wrappers`
 *   does not name, or wrapped under a computed tag and given a value whose
 *   name is not the body's. The snapshot has no marker for ingested text, so
 *   reach to the wrapper is the judge.
 * - a path the walk finds that never runs: list it in `notOwed` with the
 *   reason, by capability, or by the reached declaration (`through`) where
 *   several capabilities reach through one helper.
 *
 * It parses with `typescript`, a peer dependency of the pack, and has its
 * own entry point besides the main one.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import type { Check } from "./check.js";
import { cite } from "./cite.js";
import { isDefineCall, moduleGraph } from "./module-graph.js";
import type { ModuleGraph } from "./module-graph.js";
import { isSourceFile, isTestPath } from "./repository-tree.js";

export { isDefineCall, moduleGraph, resolveImport } from "./module-graph.js";
export type { ModuleGraph } from "./module-graph.js";

/**
 * The facts `CAP-08` owes for a capability it composes. `destructive` is not
 * one: the composed capability is admitted on its own flag.
 */
export const OWED_ACROSS_COMPOSITION = ["write", "external", "inference", "learning"] as const;

/** The fact a composed capability's own invocation answers for. */
const GATED_BY_THE_COMPOSED = "destructive";

/** `MCP-03`: `destructive` is a write, so either answers a composed `write`. */
const declaresWrite = (row: SourceReachRow): boolean =>
  row.side_effects.includes("write") || row.side_effects.includes("destructive");

/** The descriptor field a capability composing a destructive one owes; a `notOwed` fact too. */
export const INVOKES_DESTRUCTIVE = "invokes_destructive";

const reachesDestructive = (row: SourceReachRow | undefined): boolean =>
  row !== undefined && (row.side_effects.includes(GATED_BY_THE_COMPOSED) || row.invokes_destructive === true);

/** The `notOwed` fact naming an `MCP-10` finding. */
export const LIST_BODY = "list_body";

/** Matched against a file's path with a leading `/`. */
export const DEFAULT_CONNECTORS = /\/connectors\//;
export const DEFAULT_DESTRUCTIVE_SQL = /\b(?:DELETE\s+FROM|TRUNCATE)\b/i;
export const DEFAULT_BODY_TAG = /body/i;
export const DEFAULT_WRAPPERS: readonly string[] = ["wrapExternal"];

export interface SourceReachRow {
  name: string;
  surfaces: readonly string[];
  side_effects: readonly string[];
  invokes_destructive?: boolean | null;
  /** The serialized output schema; an `items` array marks a list. */
  output?: unknown;
  /** The change read's watched types; the row `defineListChanges` registers alone carries it (`CAP-29`). */
  watch?: unknown;
  /** The search's declaration; the row `defineSearch` registers alone carries it (`CAP-20`). */
  search?: unknown;
  /** The derived erasure's walk; the row `defineEraseDerived` registers alone carries it (`DATA-20a`). */
  derived_erasure?: unknown;
  /** The upload tool's fact; the row `defineFileIntake` registers alone carries it (`SEC-29a`). */
  file_intake?: unknown;
}

const declares = (row: SourceReachRow, allowed: readonly string[]): boolean =>
  row.side_effects.includes("read") && row.side_effects.every((effect) => allowed.includes(effect));

/** The change read as `defineListChanges` registers it: a row carrying `watch` that declares `read` alone. */
const isChangeRead = (row: SourceReachRow): boolean =>
  typeof row.watch === "object" && row.watch !== null && declares(row, ["read"]);

/** The search as `defineSearch` registers it: a row carrying `search` that declares `read`, and `external` where an embedder is bound. */
const isSearch = (row: SourceReachRow): boolean =>
  typeof row.search === "object" && row.search !== null && declares(row, ["read", "external"]);

/** The derived erasure as `defineEraseDerived` registers it: a row carrying `derived_erasure` that declares `destructive` alone. */
const isDerivedErasure = (row: SourceReachRow): boolean =>
  typeof row.derived_erasure === "object" &&
  row.derived_erasure !== null &&
  row.side_effects.length > 0 &&
  row.side_effects.every((effect) => effect === "destructive");

/** The upload tool as `defineFileIntake` registers it: a row carrying `file_intake` that declares `write` alone. */
const isUploadTool = (row: SourceReachRow): boolean =>
  row.file_intake === "upload_ticket" && row.side_effects.length === 1 && row.side_effects[0] === "write";

/** One declaration the walk reached, as a detector sees it. */
export interface ReachedDeclaration {
  /** Relative to the app's `src`. */
  file: string;
  name: string;
  /** The string and template literals it carries, descriptor prose aside. */
  text: readonly string[];
  /** The identifiers it reads. */
  refs: ReadonlySet<string>;
}

export interface ReachDetector {
  /** The `side_effects` member a hit owes. */
  fact: string;
  /** What the declaration does that owes the fact, or `undefined`. */
  reaches(declaration: ReachedDeclaration): string | undefined;
}

/** Names `capability`, `through`, or both; an entry naming neither matches nothing. */
export interface NotOwed {
  capability?: string;
  /** The reached declaration, `<file>:<name>` as a finding's path prints it: covers every capability reaching through it. */
  through?: string;
  /** A `side_effects` member, `invokes_destructive`, or `list_body`. */
  fact: string;
  reason: string;
}

export interface SourceReachOptions {
  /** Path to source, relative to the app's `src` (`readSourceTree`). */
  files: ReadonlyMap<string, string>;
  snapshot: readonly SourceReachRow[];
  /** Paths the walk finds that do not run. An entry matching no finding fails. */
  notOwed?: readonly NotOwed[];
  connectors?: RegExp;
  destructiveSql?: RegExp;
  bodyTag?: RegExp;
  /** The callees that wrap ingested text; an app's own wrapper is named here. */
  wrappers?: readonly string[];
  /** Run beside the connector and SQL detectors. */
  detectors?: readonly ReachDetector[];
  /**
   * The capabilities a `define` block with a computed name declares, keyed
   * `<file> <name expression>` as the unresolved-name finding prints it.
   */
  factories?: Readonly<Record<string, readonly string[]>>;
  /** `moduleGraph(files)`, where the caller built it for another check too; built here when absent and when `packages` is set. */
  graph?: ModuleGraph;
  /**
   * Installed packages whose `define` blocks declare some of the app's
   * capabilities (`readPackageSource`). Their files are walked under
   * `node_modules/<name>/`, the prefix a finding's path, a `through` and a
   * `factories` key print.
   */
  packages?: readonly ReachPackage[];
}

/** An installed package's shipped source, as `readPackageSource` reads it. */
export interface ReachPackage {
  /** The package name, `@scope/name`. */
  name: string;
  /** Each file's text, keyed by its path relative to the directory read. */
  files: ReadonlyMap<string, string>;
}

export type SourceReachFindingKind =
  | "undeclared"
  | "list_body"
  | "stale_exemption"
  | "unreasoned_exemption"
  | "unresolved_name"
  | "no_define_block"
  | "no_snapshot_row"
  | "unreadable_source";

export interface SourceReachFinding {
  kind: SourceReachFindingKind;
  /** `MCP-10` for a list body and its exemptions, `CAP-08` for the rest. */
  rules: string[];
  capability: string;
  /** Empty where the finding is about the walk itself. */
  fact: string;
  /** The declarations walked, from the block to the one that reaches. */
  path: string[];
  message: string;
}

export interface SourceReachVerdict {
  ok: boolean;
  findings: SourceReachFinding[];
  /** `define` blocks read. */
  blocks: number;
  report: string;
}

/** Every `.ts` and `.tsx` under `dir` but tests and declaration files, keyed by its path relative to `dir`. */
export function readSourceTree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
      } else if (isSourceFile(entry.name)) {
        out.set(relative(dir, full).split("\\").join("/"), readFileSync(full, "utf8"));
      }
    }
  };
  walk(dir);
  return out;
}

/** A package file's path, `.js` included, but not a declaration file, a source map or a test. */
function isPackageSourceFile(path: string): boolean {
  return /\.(?:[cm]?[jt]sx?)$/.test(path) && !/\.(?:d\.[cm]?ts|test\.[cm]?[jt]sx?)$/.test(path);
}

/**
 * The shipped source of the package `name` installed under `root`: its
 * `dist/` where it ships one, else its `src/`, or the directory `dir` names.
 * A directory that does not exist throws rather than reading as no files.
 */
export function readPackageSource(root: string, name: string, dir?: string): ReachPackage {
  const base = join(root, "node_modules", ...name.split("/"));
  const from = dir ?? (existsSync(join(base, "dist")) ? "dist" : "src");
  const top = join(base, from);
  if (!existsSync(top)) {
    throw new Error(`conformance: the package "${name}" has no source directory: ${top} does not exist`);
  }
  const files = new Map<string, string>();
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
      } else if (isPackageSourceFile(entry.name)) {
        files.set(relative(top, full).split("\\").join("/"), readFileSync(full, "utf8"));
      }
    }
  };
  walk(top);
  return { name, files };
}

/** The forms a walk follows: `declared` names alone, or export lists and a query builder's delete too. */
type ReachScope = "declared" | "listed";

export function checkSourceReach(options: SourceReachOptions): SourceReachVerdict {
  return walkReach(options, "declared").verdict;
}

/** The facts a walk following export lists, barrels and a query builder's delete finds, less those `checkSourceReach` reports. */
export function checkSourceReachExportsAndBuilders(options: SourceReachOptions): SourceReachVerdict {
  const key = (finding: SourceReachFinding): string => `${finding.capability} ${finding.fact}`;
  const told = new Set(checkSourceReach(options).findings.map(key));
  const { verdict } = walkReach(options, "listed");
  const findings = verdict.findings.filter((finding) => (finding.kind === "undeclared" || finding.kind === "list_body") && !told.has(key(finding)));
  return {
    ok: findings.length === 0,
    findings,
    blocks: verdict.blocks,
    report:
      findings.length === 0 ?
        "No capability reaches more through an export list or a query builder than checkSourceReach reports."
      : findings.map((finding) => `${finding.kind}: ${finding.message}`).join("\n"),
  };
}

function walkReach(options: SourceReachOptions, scope: ReachScope): { verdict: SourceReachVerdict; matched: ReadonlySet<NotOwed> } {
  // `test` and `exec` are stateful under `g` or `y`, so a caller's options are copied once, stateless.
  const stateless = (expression: RegExp): RegExp => new RegExp(expression.source, expression.flags.replace(/[gy]/g, ""));
  const connectors = stateless(options.connectors ?? DEFAULT_CONNECTORS);
  const destructiveSql = stateless(options.destructiveSql ?? DEFAULT_DESTRUCTIVE_SQL);
  const bodyTag = stateless(options.bodyTag ?? DEFAULT_BODY_TAG);
  const notOwed = options.notOwed ?? [];
  const detectors: readonly ReachDetector[] = [
    { fact: "external", reaches: (d) => (connectors.test(`/${d.file}`) ? `${d.file}:${d.name}` : undefined) },
    {
      fact: "destructive",
      reaches: (d) => d.text.map((text) => destructiveSql.exec(text)?.[0]).find((hit) => hit !== undefined),
    },
    ...(options.detectors ?? []),
  ];
  const rows = new Map(options.snapshot.map((row) => [row.name, row]));
  const packages = options.packages ?? [];
  const packagePrefixes = packages.map((pkg) => `node_modules/${pkg.name}/`);
  const graph =
    packages.length === 0 ?
      (options.graph ?? moduleGraph(options.files))
    : packagesGraph(
        new Map([
          ...options.files,
          ...packages.flatMap((pkg) => [...pkg.files].map(([path, text]): [string, string] => [`node_modules/${pkg.name}/${path}`, text])),
        ]),
      );
  const analysis = analysisOf(graph, options.wrappers ?? DEFAULT_WRAPPERS);
  const fromPackage = (file: string): boolean => packagePrefixes.some((prefix) => file.startsWith(prefix));
  const findings: SourceReachFinding[] = [];
  const cap08 = cite("CAP-08");

  // A package built as CommonJS is outside the walk; report it rather than
  // reading its imports as an empty graph.
  for (const pkg of packages) {
    for (const [path, text] of pkg.files) {
      // `.cjs`, a use of `module.exports`, an assignment to `exports.<name>`, or the `__esModule`
      // marker a CommonJS build writes; never a bare `require(`, which an ES module reaches
      // through `createRequire`.
      const commonJs =
        path.endsWith(".cjs") ||
        /\bmodule\.exports\b|^\s*exports\.[A-Za-z_$][\w$]*\s*=|Object\.defineProperty\(\s*exports\s*,\s*["']__esModule["']/m.test(text);
      if (!commonJs) continue;
      const file = `node_modules/${pkg.name}/${path}`;
      findings.push({
        kind: "unreadable_source",
        rules: ["CAP-08"],
        capability: "",
        fact: "",
        path: [file],
        message: `${file} is CommonJS, a form the source walk does not read, so what it reaches cannot be judged (${cap08}).`,
      });
    }
  }

  /** The capabilities each `define` block declares. */
  const namesOf = new Map<string, readonly string[]>();
  for (const block of analysis.declarations.values()) {
    if (block.define === null) continue;
    const names = block.define.name ?? options.factories?.[block.define.key];
    // A package's computed name is judged only where the app serves it: a
    // snapshot row it declares then has no define block until `factories` names it.
    if (names === undefined && !fromPackage(block.file)) {
      findings.push({
        kind: "unresolved_name",
        rules: ["CAP-08"],
        capability: block.define.key,
        fact: "",
        path: [],
        message: `${block.define.key}: this define block's name is neither a string literal nor a string constant, so its facts cannot be held to a snapshot row. Name it, or list the capabilities it declares in factories["${block.define.key}"] (${cap08}).`,
      });
    }
    namesOf.set(block.id, names ?? []);
  }

  const walked = new Set([...namesOf.values()].flat());
  for (const [name, row] of rows) {
    if (walked.has(name) || isChangeRead(row) || isSearch(row) || isDerivedErasure(row) || isUploadTool(row)) continue;
    findings.push({
      kind: "no_define_block",
      rules: ["CAP-08"],
      capability: name,
      fact: "",
      path: [],
      message: `${name}: the snapshot carries it and the source walk found no define block for it; a walk that reads nothing is not a pass (${cap08}).`,
    });
  }

  const matched = new Set<NotOwed>();
  /** The entry covering this hit; one naming the capability alone covers the fact however it is reached. */
  const exempt = (capability: string, fact: string, through: string): NotOwed | undefined => {
    const hits = notOwed.filter(
      (entry) =>
        entry.fact === fact &&
        (entry.capability !== undefined || entry.through !== undefined) &&
        (entry.capability === undefined || entry.capability === capability) &&
        (entry.through === undefined || entry.through === through),
    );
    for (const hit of hits) matched.add(hit);
    return hits.find((hit) => hit.through === undefined) ?? hits[0];
  };

  for (const start of analysis.declarations.values()) {
    for (const capability of namesOf.get(start.id) ?? []) {
      const row = rows.get(capability);
      // A package defines more than an app declares; the snapshot says which it serves.
      if (row === undefined && fromPackage(start.file)) continue;
      if (row === undefined) {
        findings.push({
          kind: "no_snapshot_row",
          rules: ["CAP-08"],
          capability,
          fact: "",
          path: [],
          message: `${capability}: ${start.file} defines it and the snapshot has no row for it, so its facts cannot be judged (${cap08}).`,
        });
        continue;
      }
      const judgesBodies = row.surfaces.includes("mcp") && isListOutput(row.output);
      const found = new Set<string>();
      const owe = (fact: string, path: string[], why: string, through: string): void => {
        if (found.has(fact)) return;
        const entry = exempt(capability, fact, through);
        if (entry?.through !== undefined) return;
        found.add(fact);
        if (entry !== undefined) return;
        if (fact === LIST_BODY) {
          findings.push({
            kind: "list_body",
            rules: ["MCP-10"],
            capability,
            fact,
            path,
            message: `${capability} is a list on mcp and returns a body of ingested text: ${path.join(" > ")} ${why}. A list returns none; one call returns bodies for at most one thread, record or document (${cite("MCP-10")}).`,
          });
        } else if (fact === INVOKES_DESTRUCTIVE) {
          if (reachesDestructive(row)) return;
          findings.push({
            kind: "undeclared",
            rules: ["CAP-08"],
            capability,
            fact,
            path,
            message: `${capability} owes ${fact}: ${path.join(" > ")} ${why}. Without it a surface serves it to a host as harmless, and the pipeline refuses the invocation (${cap08}, ${cite("MCP-03")}).`,
          });
        } else if (fact === "write") {
          if (declaresWrite(row)) return;
          findings.push({
            kind: "undeclared",
            rules: ["CAP-08"],
            capability,
            fact,
            path,
            message: `${capability} declares [${row.side_effects.join(", ")}] and owes ${fact}: ${path.join(" > ")} ${why}. A host reads the tool as read-only until it does (${cap08}, ${cite("MCP-03")}).`,
          });
        } else if (!row.side_effects.includes(fact)) {
          findings.push({
            kind: "undeclared",
            rules: ["CAP-08"],
            capability,
            fact,
            path,
            message: `${capability} declares [${row.side_effects.join(", ")}] and owes ${fact}: ${path.join(" > ")} ${why} (${cap08}).`,
          });
        }
      };

      const cameFrom = new Map<string, string | null>([[start.id, null]]);
      // Everything reachable outside a composed capability is walked first, so
      // a declaration reached both ways is judged as reached directly.
      const queue = [start.id];
      const composedQueue: string[] = [];
      const behindComposed = new Set<string>();
      for (
        let id = queue.shift() ?? composedQueue.shift();
        id !== undefined;
        id = queue.shift() ?? composedQueue.shift()
      ) {
        const at = id;
        const gated = behindComposed.has(at);
        const declaration = analysis.declarations.get(at) as Declaration;
        const through = `${declaration.file}:${declaration.name}`;
        const pathTo = (): string[] => {
          const path: string[] = [];
          for (let step: string | null = at; step !== null; step = cameFrom.get(step) ?? null) {
            const d = analysis.declarations.get(step) as Declaration;
            const names = namesOf.get(step) ?? [];
            path.unshift(step === start.id ? capability : names.length > 0 ? names.join("|") : `${d.file}:${d.name}`);
          }
          return path;
        };
        if (at !== start.id) {
          for (const composed of namesOf.get(at) ?? []) {
            for (const fact of OWED_ACROSS_COMPOSITION) {
              if (rows.get(composed)?.side_effects.includes(fact) === true) {
                owe(fact, pathTo(), `composes ${composed}, which declares ${fact}`, through);
              }
            }
            if (reachesDestructive(rows.get(composed))) {
              owe(INVOKES_DESTRUCTIVE, pathTo(), `composes ${composed}, which is or invokes a destructive capability`, through);
            }
          }
        }
        for (const detector of detectors) {
          if (detector.fact === LIST_BODY && !judgesBodies) continue;
          if (detector.fact === GATED_BY_THE_COMPOSED && gated) continue;
          const reaches = detector.reaches(declaration);
          if (reaches !== undefined) owe(detector.fact, pathTo(), `reaches ${reaches}`, through);
        }
        if (scope === "listed" && !gated) {
          const table = deletedTable(analysis, declaration);
          if (table !== undefined) owe(GATED_BY_THE_COMPOSED, pathTo(), `reaches .delete(${table})`, through);
        }
        if (judgesBodies) {
          const wrap = declaration.wraps.find((candidate) => bodyTag.test(candidate.tag));
          if (wrap !== undefined) owe(LIST_BODY, pathTo(), `calls ${wrap.call}`, through);
        }
        for (const target of targets(analysis, declaration, scope)) {
          if (cameFrom.has(target)) continue;
          cameFrom.set(target, at);
          if (gated || namesOf.has(target)) {
            behindComposed.add(target);
            composedQueue.push(target);
          } else {
            queue.push(target);
          }
        }
      }
    }
  }

  // An entry only the wider walk matches exempts a finding of that walk.
  const wider = scope === "declared" && notOwed.some((entry) => !matched.has(entry)) ? walkReach(options, "listed").matched : undefined;
  for (const entry of notOwed) {
    const rule = entry.fact === LIST_BODY ? cite("MCP-10") : cap08;
    const subject =
      [entry.capability, entry.through === undefined ? undefined : `through ${entry.through}`]
        .filter((part) => part !== undefined)
        .join(" ") || "(no capability or through)";
    if (entry.reason.trim() === "") {
      findings.push({
        kind: "unreasoned_exemption",
        rules: [entry.fact === LIST_BODY ? "MCP-10" : "CAP-08"],
        capability: subject,
        fact: entry.fact,
        path: [],
        message: `${subject}: the notOwed entry for ${entry.fact} gives no reason (${rule}).`,
      });
    }
    if (!matched.has(entry) && wider?.has(entry) !== true) {
      findings.push({
        kind: "stale_exemption",
        rules: [entry.fact === LIST_BODY ? "MCP-10" : "CAP-08"],
        capability: subject,
        fact: entry.fact,
        path: [],
        message: `${subject}: the notOwed entry for ${entry.fact} matches nothing the walk finds; remove it (${rule}).`,
      });
    }
  }

  findings.sort((a, b) => `${a.capability} ${a.fact} ${a.kind}`.localeCompare(`${b.capability} ${b.fact} ${b.kind}`));
  const ok = findings.length === 0;
  return {
    matched,
    verdict: {
      ok,
      findings,
      blocks: namesOf.size,
      report:
        ok ?
          `Every one of ${String(walked.size)} capabilities declares what its source reaches.`
        : findings.map((finding) => `${finding.kind}: ${finding.message}`).join("\n"),
    },
  };
}

/** What `checkRepository` hands the walk for one app; undefined where there is no snapshot or source to judge. */
const appReach = async (app: Parameters<NonNullable<Check<{ reach?: Omit<SourceReachOptions, "files" | "snapshot"> }>["run"]>>[0]): Promise<SourceReachOptions | undefined> =>
  app.rows === undefined || !app.hasSource
    ? undefined
    : { ...app.own.reach, files: app.source, graph: await app.moduleGraph(), snapshot: app.rows as unknown as SourceReachRow[] };

export const sourceReachCheck: Check<{ reach?: Omit<SourceReachOptions, "files" | "snapshot"> }> = {
  name: "checkSourceReach",
  enforces: ["CAP-08", "MCP-10"],
  description:
    "A capability declares write for what it composes and external for what its source reaches or composes, destructive for what it reaches outside a composed capability, and invokes_destructive where it composes one that is or invokes a destructive one; a list capability on mcp returns no ingested body. A capability an installed package defines is walked in the package's shipped source where packages hands it in; the change read, the search and the derived erasure, which the capability package builds, owe no define block in the app's tree.",
  run: async (app) => {
    const options = await appReach(app);
    return options === undefined ? [] : checkSourceReach(options).findings;
  },
};

export const sourceReachExportsCheck: Check<{ reach?: Omit<SourceReachOptions, "files" | "snapshot"> }> = {
  name: "checkSourceReachExportsAndBuilders",
  enforces: ["CAP-08", "MCP-10"],
  description:
    "What checkSourceReach holds, for a declaration reached through a file's export list or a barrel that imports and then exports, and for a query builder's delete of a declared table; a fact checkSourceReach reports is not reported again.",
  run: async (app) => {
    const options = await appReach(app);
    return options === undefined ? [] : checkSourceReachExportsAndBuilders(options).findings;
  },
};

/** A serialized output whose `items` is an array: offset-paged (`API-10`) or cursor-paged. */
function isListOutput(output: unknown): boolean {
  if (typeof output !== "object" || output === null) return false;
  const properties = (output as { properties?: unknown }).properties;
  if (typeof properties !== "object" || properties === null) return false;
  const items = (properties as Record<string, unknown>)["items"];
  return typeof items === "object" && items !== null && (items as { type?: unknown }).type === "array";
}

/** One named declaration: a function, a class, a `define` block, or a module-level or literal-valued constant. */
interface Declaration extends ReachedDeclaration {
  id: string;
  /** Set on a `define` block: its literal or constant name, or `null` beside the key a factory is listed under. */
  define: { name: readonly string[] | null; key: string } | null;
  text: string[];
  refs: Set<string>;
  /** Namespace-qualified references: `[namespace import, member]`. */
  qualifiedRefs: [string, string][];
  /** Its wrapper calls: the literal tag, or the callee's name where the call passes none. */
  wraps: { tag: string; call: string }[];
  /** Whether it is a constant a query builder's table call initialises. */
  table: boolean;
  /** The names its `.delete(...)` calls are given, as written: `firm`, `schema.firm`. */
  deletes: string[];
}

interface Analysis {
  declarations: Map<string, Declaration>;
  /** Per file: local name to the declarations of that name. */
  local: Map<string, Map<string, string[]>>;
  graph: ModuleGraph;
}

/** `pgTable("firm", …)` or `<schema>.table("firm", …)`, a method chained on either included. */
function isTableCall(node: ts.Node | undefined): boolean {
  if (node === undefined || !ts.isCallExpression(node)) return false;
  const callee = node.expression;
  const named = ts.isIdentifier(callee) ? callee.text === "pgTable" : ts.isPropertyAccessExpression(callee) && callee.name.text === "table";
  if (named && node.arguments.length > 1 && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) return true;
  return ts.isPropertyAccessExpression(callee) && isTableCall(callee.expression);
}

function isFunctionValue(node: ts.Node | undefined): boolean {
  return node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

/** An identifier in a position that names something rather than reading it. */
function isNamePosition(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isQualifiedName(parent) && parent.right === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  return (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent)
  );
}

/**
 * The last walk's graph over an app's files and its packages, by the files'
 * content: walks of one tree with other snapshots or exemptions, as a check
 * and its conformance tests run them, parse it once.
 */
let lastPackagesGraph: { key: string; graph: ModuleGraph } | undefined;

function packagesGraph(files: ReadonlyMap<string, string>): ModuleGraph {
  const hash = createHash("sha256");
  for (const [path, text] of files) hash.update(`${String(path.length)}:${path}${String(text.length)}:${text}`);
  const key = hash.digest("hex");
  if (lastPackagesGraph?.key !== key) lastPackagesGraph = { key, graph: moduleGraph(files) };
  return lastPackagesGraph.graph;
}

/** Each graph's analysis by its wrappers: the walk reads an analysis and never changes it. */
const analyses = new WeakMap<ModuleGraph, Map<string, Analysis>>();

function analysisOf(graph: ModuleGraph, wrappers: readonly string[]): Analysis {
  const key = JSON.stringify([...new Set(wrappers)].sort());
  let byWrappers = analyses.get(graph);
  if (byWrappers === undefined) {
    byWrappers = new Map();
    analyses.set(graph, byWrappers);
  }
  let analysis = byWrappers.get(key);
  if (analysis === undefined) {
    analysis = analyse(graph, new Set(wrappers));
    byWrappers.set(key, analysis);
  }
  return analysis;
}

function analyse(graph: ModuleGraph, wrappers: ReadonlySet<string>): Analysis {
  const analysis: Analysis = { declarations: new Map(), local: new Map(), graph };

  /** Blocks whose `name` is an expression, resolved once every file's imports are read. */
  const unresolved: [Declaration, string][] = [];

  for (const file of graph.files.keys()) {
    const sf = graph.source(file) as ts.SourceFile;
    const local = new Map<string, string[]>();
    const namespaces = graph.namespaceOf(file);
    analysis.local.set(file, local);
    let anonymous = 0;

    const open = (name: string, call?: ts.CallExpression): Declaration => {
      const declaration: Declaration = {
        id: `${file}#${name}@${String(analysis.declarations.size)}`,
        file,
        name,
        define: null,
        text: [],
        refs: new Set(),
        qualifiedRefs: [],
        wraps: [],
        table: false,
        deletes: [],
      };
      if (call !== undefined) {
        let expression = "<no name>";
        let literal: string | undefined;
        for (const property of (call.arguments[0] as ts.ObjectLiteralExpression).properties) {
          if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === "name") {
            if (ts.isStringLiteralLike(property.initializer)) literal = property.initializer.text;
            else expression = property.initializer.getText(sf);
          }
        }
        declaration.define = { name: literal === undefined ? null : [literal], key: `${file} ${expression}` };
        if (literal === undefined) unresolved.push([declaration, expression]);
      }
      analysis.declarations.set(declaration.id, declaration);
      local.set(name, [...(local.get(name) ?? []), declaration.id]);
      return declaration;
    };

    /** The file's own top-level code, so a module-level statement has an owner. */
    const moduleScope = open("<module>");

    /** `prose`: inside a descriptor property that is not code, whose strings are never SQL. */
    const visit = (node: ts.Node, owner: Declaration, depth: number, prose: boolean): void => {
      // Imports and `export … from` are the graph's; they reference nothing.
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) return;
      if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) return;

      let next = owner;
      if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name !== undefined) {
        next = open(node.name.text);
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        const init = node.initializer;
        if (isDefineCall(init)) {
          next = open(node.name.text, init);
        } else if (
          depth === 0 ||
          isFunctionValue(init) ||
          (init !== undefined && (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init)))
        ) {
          next = open(node.name.text);
          next.table = isTableCall(init);
        }
      } else if (isDefineCall(node) && !ts.isVariableDeclaration(node.parent)) {
        anonymous += 1;
        next = open(`<define ${String(anonymous)}>`, node);
      }

      if (ts.isIdentifier(node) && !isNamePosition(node)) next.refs.add(node.text);
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        namespaces.has(node.expression.text)
      ) {
        next.qualifiedRefs.push([node.expression.text, node.name.text]);
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const named =
          ts.isIdentifier(callee) ? callee.text
          : ts.isPropertyAccessExpression(callee) ? callee.name.text
          : undefined;
        const tag = node.arguments[0];
        if (named === "delete" && ts.isPropertyAccessExpression(callee) && tag !== undefined && node.arguments.length === 1) {
          if (ts.isIdentifier(tag) || (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression))) next.deletes.push(tag.getText(sf));
        }
        if (named !== undefined && wrappers.has(named)) {
          const value = node.arguments[1];
          next.wraps.push(
            tag !== undefined && ts.isStringLiteralLike(tag) ?
              { tag: tag.text, call: `${named}("${tag.text}", …)` }
            // A computed first argument names no tag; the value it wraps may
            // name the body, as its identifier, and where neither reads one,
            // the wrapper's own name stands in (an app's own wrapper sets the
            // tag inside).
            : { tag: value !== undefined && ts.isIdentifier(value) ? value.text : named, call: `${named}(…)` },
          );
        }
      }
      if (!prose && (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node))) next.text.push(node.getText(sf));

      const inner = ts.isFunctionLike(node) || ts.isClassDeclaration(node) ? depth + 1 : depth;
      const descriptor = isDefineCall(node.parent) && node.parent.arguments[0] === node;
      ts.forEachChild(node, (child) => {
        const isProse =
          descriptor ?
            !(ts.isMethodDeclaration(child) || (ts.isPropertyAssignment(child) && isFunctionValue(child.initializer)))
          : prose && !ts.isFunctionLike(child);
        visit(child, next, inner, isProse);
      });
    };
    ts.forEachChild(sf, (child) => {
      visit(child, moduleScope, 0, false);
    });
  }

  for (const [declaration, expression] of unresolved) {
    const value = graph.constantOf(declaration.file, expression);
    if (value !== undefined && declaration.define !== null) declaration.define.name = [value];
  }
  return analysis;
}

/** The declarations `file`'s export `name` leads to. */
function exported(analysis: Analysis, file: string, name: string, scope: ReachScope): string[] {
  return analysis.graph
    .exportOf(file, name, (at, local) => analysis.local.get(at)?.has(local) === true, scope === "listed")
    .flatMap(([at, local]) => analysis.local.get(at)?.get(local) ?? []);
}

/** The declarations `name` leads to in `file`: its own, and the ones it imports. */
function named(analysis: Analysis, file: string, name: string, scope: ReachScope): string[] {
  const imported = analysis.graph.importOf(file).get(name);
  return [...(analysis.local.get(file)?.get(name) ?? []), ...(imported === undefined ? [] : exported(analysis, imported[0], imported[1], scope))];
}

/** The declarations `namespace.member` leads to, where `file` imports the namespace. */
function qualified(analysis: Analysis, file: string, namespace: string, member: string, scope: ReachScope): string[] {
  const from = analysis.graph.namespaceOf(file).get(namespace);
  return from === undefined ? [] : exported(analysis, from, member, scope);
}

function targets(analysis: Analysis, declaration: Declaration, scope: ReachScope): string[] {
  return [
    ...[...declaration.refs].flatMap((name) => named(analysis, declaration.file, name, scope)),
    ...declaration.qualifiedRefs.flatMap(([namespace, member]) => qualified(analysis, declaration.file, namespace, member, scope)),
  ].filter((id) => id !== declaration.id);
}

/** The first name a `.delete(...)` of the declaration is given that leads to a table; a Map's, a Set's or a client's leads to none. */
function deletedTable(analysis: Analysis, declaration: Declaration): string | undefined {
  return declaration.deletes.find((given) => {
    const [head = "", member] = given.split(".");
    const ids = member === undefined ? named(analysis, declaration.file, head, "listed") : qualified(analysis, declaration.file, head, member, "listed");
    return ids.some((id) => analysis.declarations.get(id)?.table === true);
  });
}

/**
 * The modules where an effect may be sent (as-fsy.11, `DATA-14`): step 7b of
 * the pipeline, the held-effect drain and the contact dispatch drain
 * (`CNT-06c`), each after the dispatch check. A send is `EffectsPort.send` or
 * a call of `dispatchEffect`. Paths are as the check's `files` keys them.
 */
export const DISPATCH_MODULES: readonly string[] = [
  "packages/capability/src/pipeline.ts",
  "packages/capability/src/held-effect-drain.ts",
  "packages/capability/src/contact-drain.ts",
];

/** The calls a dispatch module makes before a send: the live check. */
export const DISPATCH_CHECKS: readonly string[] = ["checkDispatch", "introspectForDispatch"];

/**
 * The one send (`dispatch-effect.ts`): it reaches `EffectsPort.send` and runs
 * no check itself, since only a dispatch module may call `dispatchEffect`.
 */
export const SEND_MODULE = "packages/capability/src/dispatch-effect.ts";

/** The package that defines and exports the one send: its own re-exports are not a reach. */
const SEND_PACKAGE = "packages/capability/src/";

/** The calls that send an effect, read as a reach like `EffectsPort.send`. */
const SEND_CALLS: readonly string[] = ["dispatchEffect"];

/** A receiver read as an effects port: its last name is `effects` or `effectsPort`, in any case. */
const EFFECTS_RECEIVER = /^effects(?:port)?$/i;

/** Whether a property or export name is one of `SEND_CALLS`. */
function namesSendCall(name: ts.Node): boolean {
  return (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && SEND_CALLS.includes(name.text);
}

/** `SEND_CALLS` and the local names an import gives them (`import { dispatchEffect as sendOne }`). */
function sendCallNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>(SEND_CALLS);
  for (const statement of source.statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (SEND_CALLS.includes((element.propertyName ?? element.name).text)) names.add(element.name.text);
    }
  }
  return names;
}

/**
 * The modules where a contact message may reach its channel provider
 * (`CNT-06`): the contact effects adapter, which `EffectsPort.send` calls from
 * step 7b and the drains behind the dispatch check, and the channel kit,
 * which sends the kit's own messages to an adapter under test over the kit's
 * network. Paths are as the check's `files` keys them.
 */
export const CONTACT_SEND_MODULES: readonly string[] = ["packages/capability/src/contacts.ts", "packages/capability/src/contact-channel-kit.ts"];

/** A receiver read as a channel provider: its last name is `channel`, `channelProvider` or `channel_provider`, in any case. */
const CHANNEL_RECEIVER = /^channel(?:_?provider)?$/i;

export interface DispatchReachOptions {
  /** Source by path (`readSourceTree`); tests and declaration files are skipped. */
  files: ReadonlyMap<string, string>;
  /** Where an effect may be sent; default `DISPATCH_MODULES`. An app's tree has none, so every send in it fails. */
  effects?: readonly string[];
  /** Where a contact message may reach its channel provider; default `CONTACT_SEND_MODULES`. An app's tree has none. */
  channels?: readonly string[];
  /** Printed before each path in a message, such as `apps/desk/src/`. */
  prefix?: string;
}

export interface DispatchReachFinding {
  file: string;
  line: number;
  /** `DATA-14` for an effect's send, `CNT-06` for a channel provider's. */
  rules: string[];
  message: string;
}

export interface DispatchReachVerdict {
  ok: boolean;
  findings: DispatchReachFinding[];
  report: string;
}

/**
 * Holds every send to its one dispatch path, each file parsed once.
 *
 * An effect (as-fsy.11, `DATA-14`, `CAP-30b`): no module but `effects`
 * (`SEND_MODULE`, the one send they call, aside) sends, so no effect a cloud
 * agent causes leaves without the live check, and each of those modules calls
 * the check. A reach is a call of `dispatchEffect` (by an aliased import's
 * name), `dispatchEffect` read as a member, by a literal key, destructured or
 * re-exported, called or not, `.send` read off an effects port, called or
 * not, or `send` destructured from one. An effects port is a receiver whose
 * last name is `effects` or `effectsPort` (`ports.effects!.send`,
 * `deps.effects.send`), or a name the file declares with a type naming
 * `EffectsPort`.
 *
 * A contact message (`CNT-06`): no module but `channels` reaches
 * `ChannelProvider.send`, so a contact message leaves only as an effect step
 * 7b sends after the dispatch check, never around consent, the live check or
 * the label. A reach is `.send` read off a channel provider, called or not,
 * by a literal key, or destructured from one. A channel provider is a
 * receiver whose last name is `channel`, `channelProvider` or
 * `channel_provider`, or a name the file declares with a type naming
 * `ChannelProvider`.
 *
 * Does not catch (reach is lexical): a port or provider under another name
 * and no annotation (`const fx = ports.effects; fx.send(...)`), a computed
 * member, a send renamed across files (`export { sendOne as fx }` after an
 * aliased import, or `const one = sendOne`) and called by the new name
 * elsewhere, a port or provider passed into a helper that sends, or a send
 * in a dispatch module on a path that skips its check; that module's own
 * tests hold the last. Code under a test, tests, __tests__, fixtures, e2e
 * or __mocks__ directory is read as a test and not judged.
 */
export function checkDispatchReach(options: DispatchReachOptions): DispatchReachVerdict {
  const effectModules = new Set(options.effects ?? DISPATCH_MODULES);
  const channelModules = new Set(options.channels ?? CONTACT_SEND_MODULES);
  const prefix = options.prefix ?? "";
  const findings: DispatchReachFinding[] = [];

  for (const [path, text] of [...options.files].sort(([a], [b]) => a.localeCompare(b))) {
    if (!isSourceFile(path) || isTestPath(path)) continue;
    const readsEffects = /\bsend\b|\bdispatchEffect\b/.test(text) && !(options.effects === undefined && path === SEND_MODULE);
    const readsChannels = /\bsend\b/.test(text) && !channelModules.has(path);
    if (!readsEffects && !readsChannels) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const effectsTyped = typedNames(source, /\bEffectsPort\b/);
    const channelsTyped = typedNames(source, /\bChannelProvider\b/);
    const isEffects = (expression: ts.Expression): boolean => {
      const name = lastName(expression);
      return name !== undefined && (EFFECTS_RECEIVER.test(name) || effectsTyped.has(name));
    };
    const isChannel = (expression: ts.Expression): boolean => {
      const name = lastName(expression);
      return name !== undefined && (CHANNEL_RECEIVER.test(name) || channelsTyped.has(name));
    };
    const sendCalls = sendCallNames(source);
    const effectReaches: ts.Node[] = [];
    const channelReaches: ts.Node[] = [];
    let checks = 0;

    /** `.send` off a receiver `holds` reads, by name or literal key, or `send` destructured from one. */
    const sendOff = (node: ts.Node, holds: (expression: ts.Expression) => boolean, into: ts.Node[]): void => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === "send" && holds(node.expression)) into.push(node);
      else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "send" && holds(node.expression)) into.push(node);
      else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer !== undefined && holds(node.initializer)) {
        for (const element of node.name.elements) {
          const name = element.propertyName ?? element.name;
          if (ts.isIdentifier(name) && name.text === "send") into.push(element);
        }
      }
    };
    const visit = (node: ts.Node): void => {
      sendOff(node, isEffects, effectReaches);
      sendOff(node, isChannel, channelReaches);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && DISPATCH_CHECKS.includes(node.expression.text)) {
        checks += 1;
      } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && sendCalls.has(node.expression.text)) {
        effectReaches.push(node);
      } else if (ts.isPropertyAccessExpression(node) && SEND_CALLS.includes(node.name.text)) {
        effectReaches.push(node);
      } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && SEND_CALLS.includes(node.argumentExpression.text)) {
        effectReaches.push(node);
      } else if (ts.isBindingElement(node) && (namesSendCall(node.name) || (node.propertyName !== undefined && namesSendCall(node.propertyName)))) {
        effectReaches.push(node);
      } else if (ts.isExportSpecifier(node) && (namesSendCall(node.name) || (node.propertyName !== undefined && namesSendCall(node.propertyName))) && !(options.effects === undefined && path.startsWith(SEND_PACKAGE))) {
        effectReaches.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    const at = (node: ts.Node): number => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const add = (node: ts.Node, rule: string, text: string): void => {
      const line = at(node);
      findings.push({ file: `${prefix}${path}`, line, rules: [rule], message: `${prefix}${path}:${String(line)} ${text} (${cite(rule)}).` });
    };
    if (readsEffects && !effectModules.has(path)) {
      for (const node of effectReaches) {
        add(
          node,
          "DATA-14",
          "reaches EffectsPort.send outside the one dispatch path. An effect leaves only through the pipeline's step 7b or the held-effect drain, after the dispatch check, so a cloud agent's effect cannot skip the live authority check: stage it with ctx.dispatch instead",
        );
      }
    } else if (readsEffects && effectReaches.length > 0 && checks === 0) {
      add(effectReaches[0] as ts.Node, "DATA-14", `reaches EffectsPort.send and calls none of ${DISPATCH_CHECKS.join(", ")}, so its effects leave without the live authority check`);
    }
    if (readsChannels) {
      for (const node of channelReaches) {
        add(
          node,
          "CNT-06",
          "reaches ChannelProvider.send outside the contact effects adapter. A contact message leaves only as an effect step 7b sends after the dispatch check, consent re-check and disclosure label: stage it with stage_contact_message instead",
        );
      }
    }
  }

  const report =
    findings.length === 0
      ? "One dispatch path: every EffectsPort.send is in a dispatch module that runs the check, and every ChannelProvider.send in the contact effects adapter."
      : findings.map((finding) => finding.message).join("\n");
  return { ok: findings.length === 0, findings, report };
}

export const dispatchReachCheck: Check = {
  name: "checkDispatchReach",
  enforces: ["CAP-30b", "DATA-14", "CNT-06"],
  gates: ["packages/conformance/test/one-dispatch-path.test.ts", "packages/conformance/test/contacts-checks.test.ts"],
  description:
    "EffectsPort.send is reached only in the pipeline's step 7b and the held-effect drain, each of which calls the dispatch check, so no effect a cloud agent causes leaves without the live authority check; ChannelProvider.send only in the contact effects adapter, which those call as EffectsPort.send, so no contact message leaves around consent, the live check or the disclosure label; an app's source reaches neither (packages/conformance/test/one-dispatch-path.test.ts, packages/conformance/test/contacts-checks.test.ts).",
  // The dispatch modules and the contact effects adapter are the installed capability package's; an app's own source has none.
  run: (app) => (app.hasSource ? checkDispatchReach({ files: app.source, effects: [], channels: [], prefix: `${app.path}/src/` }).findings : []),
};

/** Names the file declares with a type matching `pattern`: a variable, a parameter or a property. */
function typedNames(source: ts.SourceFile, pattern: RegExp): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) &&
      node.type !== undefined &&
      pattern.test(node.type.getText(source)) &&
      ts.isIdentifier(node.name)
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

/** The receiver's last name, with `!`, parentheses, `as` and `satisfies` taken off. */
function lastName(expression: ts.Expression): string | undefined {
  let current: ts.Expression = expression;
  while (
    ts.isNonNullExpression(current) ||
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  if (ts.isIdentifier(current)) return current.text;
  if (ts.isPropertyAccessExpression(current)) return current.name.text;
  if (ts.isElementAccessExpression(current) && ts.isStringLiteralLike(current.argumentExpression)) return current.argumentExpression.text;
  return undefined;
}

/** @deprecated `DispatchReachOptions`; `allowed` is its `effects` or `channels`. */
export interface OneDispatchPathOptions {
  files: ReadonlyMap<string, string>;
  allowed?: readonly string[];
  prefix?: string;
}

/** @deprecated `DispatchReachOptions`; `allowed` is its `channels`. */
export interface ContactDispatchPathOptions {
  files: ReadonlyMap<string, string>;
  allowed?: readonly string[];
  prefix?: string;
}

/** @deprecated `DispatchReachFinding`. */
export interface OneDispatchPathFinding {
  file: string;
  line: number;
  message: string;
}

/** @deprecated `DispatchReachVerdict`. */
export interface OneDispatchPathVerdict {
  ok: boolean;
  findings: OneDispatchPathFinding[];
  report: string;
}

/** `checkDispatchReach`'s findings under one rule, as the one-rule checks answered. */
function oneRule(verdict: DispatchReachVerdict, rule: string): OneDispatchPathVerdict {
  const findings = verdict.findings.filter((finding) => finding.rules.includes(rule)).map(({ file, line, message }) => ({ file, line, message }));
  const report = findings.length === 0 ? verdict.report : findings.map((finding) => finding.message).join("\n");
  return { ok: findings.length === 0, findings, report };
}

/** @deprecated `checkDispatchReach`, which this calls and reads the `DATA-14` findings of. */
export function checkOneDispatchPath(options: OneDispatchPathOptions): OneDispatchPathVerdict {
  const { allowed, ...rest } = options;
  return oneRule(checkDispatchReach(allowed === undefined ? rest : { ...rest, effects: allowed }), "DATA-14");
}

/** @deprecated `checkDispatchReach`, which this calls and reads the `CNT-06` findings of. */
export function checkContactDispatchPath(options: ContactDispatchPathOptions): OneDispatchPathVerdict {
  const { allowed, ...rest } = options;
  return oneRule(checkDispatchReach(allowed === undefined ? rest : { ...rest, channels: allowed }), "CNT-06");
}
