/**
 * Checks that every script an app carries is local-only or on record as not
 * needing to be (`SEC-20`). An image build copies the app's directory, so a
 * script under `apps/<app>/scripts/` ships with the app and can be run against
 * whatever database and environment the image is configured for.
 *
 * A script is a JavaScript or TypeScript module, a file with a `#!` line, or a
 * shell or SQL file; any other file handed in (Markdown, JSON) is not read.
 * Every script owes one of four things:
 *
 * - **The guard.** `assertLocalOnly`, bound at the top level from
 *   `@yourfriendaaron/dev-stack` (a named or namespace import, or a `const`
 *   from `require`), called as a top-level statement with an object literal
 *   naming `manifest` and `databases`, before every statement that runs
 *   anything of the script's own: a declaration counts only where its
 *   initializer runs nothing, and the `require` that binds the guard is no
 *   act. Read from the syntax tree: a call in a string, a
 *   comment, a branch, a `try`, or a function is not that statement.
 * - **A `guardedIn` entry** naming a module that owes and makes that call
 *   itself, which the script loads before it acts: a static import, or a
 *   top-level `require` ahead of every statement that runs anything of its
 *   own.
 * - **A `notOwed` entry** with its reason: the script seeds no test identity,
 *   test client or fixture, grants to none, and mints no token for a seeded
 *   identity. A listed script whose strings and code carry a signal of one of
 *   those acts still fails, unless the entry names that act in `ignores`
 *   because the matched text is another thing (the migration command's role
 *   grants, `DATA-05`).
 * - **A `fixture` entry** with its reason: the script seeds or mints only into
 *   a database it created itself, in-process or new on a loopback server, and
 *   binds loopback only. Its own seeding, granting and minting is what a
 *   fixture does and is not read. Not also `notOwed`, `guardedIn` or guarded.
 *   A `fixtureDirs` entry gives one reason for every script under its
 *   directory that has no entry of its own.
 *
 * A script that is none of the four fails, so a new script is judged when it
 * lands rather than when someone remembers the rule. A shell or SQL file
 * cannot call the guard and can only be listed. An entry naming no script, a
 * script the entry is not needed for, an `ignores` act nothing matched, or a
 * `fixtureDirs` directory holding no script read fails as stale.
 *
 * Where the image installs production dependencies only, the guard's package
 * is absent from it, the import does not resolve, and a guarded script runs no
 * statement there. An image that installs development dependencies gets the
 * guard's refusal and nothing more.
 *
 * Not caught:
 *
 * - a listed script that acts through a module it imports: the signals read
 *   the script's own text, and only the shapes below;
 * - an act held in a declaration's literal initializer ahead of the guard,
 *   which runs nothing, or in a module
 *   imported beside it, which runs first; a module under the directory is
 *   itself a script and judged as one;
 * - a guard handed a manifest or database other than the ones the script
 *   uses;
 * - a script outside the directories handed in. `checkRepository` hands in
 *   `apps/<app>/scripts/` and the directories its `scripts.directories`
 *   option names; an adopter runs this over any other directory an image
 *   copies;
 * - whether a `notOwed` reason is true;
 * - whether a `fixture` reason is true: nothing here reads the database the
 *   script opens or the address it binds.
 *
 * It parses with the TypeScript compiler, a peer dependency of the pack, and
 * has its own entry point (`@yourfriendaaron/conformance/local-only-scripts`).
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import ts from "typescript";
import type { Check, LocatedFinding } from "./check.js";
import { cite } from "./cite.js";
import { parseSource } from "./module-graph.js";
import { filesUnder, isScriptFile, repositoryDirectory } from "./repository-tree.js";

/** The guard, the package it is bound from, and the keys its argument names. */
export const LOCAL_ONLY_GUARD = {
  name: "assertLocalOnly",
  from: "@yourfriendaaron/dev-stack",
  names: ["manifest", "databases"],
} as const;

export const LOCAL_ONLY_ACTS = ["seed", "grant", "mint"] as const;
export type LocalOnlyAct = (typeof LOCAL_ONLY_ACTS)[number];

/** Text that reads as one of the acts. */
export interface LocalOnlySignal {
  act: LocalOnlyAct;
  pattern: RegExp;
}

export const DEFAULT_LOCAL_ONLY_SIGNALS: readonly LocalOnlySignal[] = [
  { act: "seed", pattern: /\b(?:insert\s+into|delete\s+from|truncate\s+(?:table\s+)?[\w"]|update\s+[\w".]+\s+set)\b/i },
  { act: "seed", pattern: /\b(?:runSeed|ensureIdentity|ensureClient)\s*\(/ },
  { act: "grant", pattern: /\bgrant\s+[\w\s,()*"]+?\s+(?:on|to)\s/i },
  { act: "grant", pattern: /\b(?:create|alter)\s+(?:role|user)\b/i },
  { act: "mint", pattern: /\bSignJWT\b|\.sign\s*\(|\bmint[A-Z]\w*\s*\(/ },
];

export interface LocalOnlyNotOwed {
  /** The script's path, as `files` keys it. */
  script: string;
  /** Why the script seeds no test identity, client or fixture, grants to none and mints for no seeded identity. */
  reason: string;
  /** Acts whose signal matches text that is not the act; the reason says what the text is. */
  ignores?: readonly LocalOnlyAct[];
}

export interface LocalOnlyFixture {
  /** The script's path, as `files` keys it. */
  script: string;
  /** Why the script seeds or mints only into a database it created itself and binds loopback only. */
  reason: string;
}

export interface LocalOnlyFixtureDir {
  /** The directory, as `files` keys the scripts under it. */
  dir: string;
  /** Why every script under it seeds or mints only into a database it created itself and binds loopback only. */
  reason: string;
}

export interface LocalOnlyGuardedIn {
  /** The script's path, as `files` keys it. */
  script: string;
  /** The path, as `files` keys it, of the module the script loads that makes the guard call. */
  module: string;
}

export interface RepositoryScriptsOptions extends Omit<LocalOnlyScriptsInput, "files"> {
  /**
   * Repository-relative directories, beyond each `apps/<app>/scripts/`, whose
   * scripts are held to the same rule. Each must exist, sit inside the
   * repository and not be under an app's `scripts/`. Where `notOwed`, `fixture`,
   * `fixtureDirs` and `guardedIn` entries name a script, directory or module,
   * the path is relative to the repository, as `<directory>/<path>`.
   */
  directories: readonly string[];
}

export interface LocalOnlyScriptsInput {
  /** Path to text. A `guardedIn` module is among them. */
  files: ReadonlyMap<string, string>;
  notOwed?: readonly LocalOnlyNotOwed[];
  guardedIn?: readonly LocalOnlyGuardedIn[];
  fixture?: readonly LocalOnlyFixture[];
  /** Directories every script of which is a fixture, for a script with no entry of its own. */
  fixtureDirs?: readonly LocalOnlyFixtureDir[];
  /** Signals beyond `DEFAULT_LOCAL_ONLY_SIGNALS`, for an app's own seeding, granting or minting helpers. */
  signals?: readonly LocalOnlySignal[];
}

export type LocalOnlyFindingKind = "unguarded" | "listed_acts" | "no_reason" | "stale_entry";

export interface LocalOnlyFinding {
  kind: LocalOnlyFindingKind;
  rules: string[];
  script: string;
  message: string;
}

export interface LocalOnlyVerdict {
  ok: boolean;
  findings: LocalOnlyFinding[];
  report: string;
}

const MODULE = /\.[cm]?[jt]sx?$/;
const OTHER_SCRIPT = /\.(?:sh|bash|zsh|sql)$/;

function isScript(path: string, text: string): boolean {
  return MODULE.test(path) || OTHER_SCRIPT.test(path) || text.startsWith("#!");
}

/** The module's text with every comment blanked, so a described statement is no signal and a string keeps its SQL. */
function withoutComments(source: ts.SourceFile): string {
  const text = source.text;
  const ranges: ts.CommentRange[] = [];
  const visit = (node: ts.Node): void => {
    ranges.push(...(ts.getLeadingCommentRanges(text, node.pos) ?? []), ...(ts.getTrailingCommentRanges(text, node.end) ?? []));
    for (const child of node.getChildren(source)) visit(child);
  };
  visit(source);
  let out = text;
  for (const range of ranges) out = out.slice(0, range.pos) + " ".repeat(range.end - range.pos) + out.slice(range.end);
  return out;
}

/** `require("<specifier>")`, or undefined. */
function required(node: ts.Expression | undefined): string | undefined {
  if (node === undefined || !ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== "require") return undefined;
  const [argument] = node.arguments;
  return node.arguments.length === 1 && argument !== undefined && ts.isStringLiteralLike(argument) ? argument.text : undefined;
}

/** An initializer that runs nothing of the script's own: no call, `await`, `new`, tagged template or `yield` anywhere in it. */
function isInertExpression(expression: ts.Expression | undefined): boolean {
  let inert = true;
  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isAwaitExpression(node) || ts.isTaggedTemplateExpression(node) || ts.isYieldExpression(node)) {
      inert = false;
      return;
    }
    node.forEachChild(walk);
  };
  if (expression !== undefined) walk(expression);
  return inert;
}

/** Whether a declaration carries a decorator, which runs where it stands. */
function isDecorated(node: ts.Node): boolean {
  const modifiers = (node as { modifiers?: readonly ts.ModifierLike[] }).modifiers;
  return modifiers?.some((modifier) => ts.isDecorator(modifier)) ?? false;
}

/** Whether a class member runs nothing at the class's definition. */
function isInertClassMember(member: ts.ClassElement): boolean {
  if (ts.isClassStaticBlockDeclaration(member)) return false;
  if ("name" in member && member.name !== undefined && ts.isComputedPropertyName(member.name)) return false;
  if (isDecorated(member)) return false;
  // A decorator on a method's or constructor's parameter also runs at the definition.
  if ("parameters" in member && (member.parameters as readonly ts.ParameterDeclaration[]).some(isDecorated)) return false;
  const isStatic = ts.canHaveModifiers(member) && (ts.getModifiers(member)?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) ?? false);
  return !(isStatic && ts.isPropertyDeclaration(member) && !isInertExpression(member.initializer));
}

/** A class is inert when neither it nor any member runs anything at the definition. */
function isInertClass(statement: ts.ClassDeclaration): boolean {
  // An `extends` expression is evaluated at the definition, so it must run nothing either.
  const heritage = (statement.heritageClauses ?? []).flatMap((clause) => clause.types.map((type) => type.expression));
  return !isDecorated(statement) && heritage.every((expression) => isInertExpression(expression)) && statement.members.every(isInertClassMember);
}

/** Statements that run nothing of the script's own before the guard: imports, declarations whose initializers and definitions run nothing, and the directive prologue. */
function isInert(statement: ts.Statement): boolean {
  return (
    ts.isImportDeclaration(statement) ||
    ts.isImportEqualsDeclaration(statement) ||
    ts.isExportDeclaration(statement) ||
    (ts.isVariableStatement(statement) && statement.declarationList.declarations.every((declaration) => isInertExpression(declaration.initializer))) ||
    (ts.isFunctionDeclaration(statement) && !isDecorated(statement)) ||
    (ts.isClassDeclaration(statement) && isInertClass(statement)) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEmptyStatement(statement) ||
    (ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression))
  );
}

/** How the module's top level binds the guard: as these identifiers, or as a member of these namespaces. */
function guardBindings(source: ts.SourceFile): { direct: Set<string>; namespaces: Set<string> } {
  const { name, from } = LOCAL_ONLY_GUARD;
  const direct = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (!ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== from || clause === undefined || clause.isTypeOnly) continue;
      const bindings = clause.namedBindings;
      if (bindings === undefined) continue;
      if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      else for (const element of bindings.elements) if (!element.isTypeOnly && (element.propertyName ?? element.name).text === name) direct.add(element.name.text);
    } else if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0) {
      for (const declaration of statement.declarationList.declarations) {
        if (required(declaration.initializer) !== from) continue;
        if (ts.isIdentifier(declaration.name)) namespaces.add(declaration.name.text);
        else if (ts.isObjectBindingPattern(declaration.name)) {
          for (const element of declaration.name.elements) {
            const property = element.propertyName ?? element.name;
            if (ts.isIdentifier(property) && property.text === name && ts.isIdentifier(element.name)) direct.add(element.name.text);
          }
        }
      }
    }
  }
  return { direct, namespaces };
}

/** Whether the first statement that is not inert satisfies `guards`. */
function leads(source: ts.SourceFile, guards: (statement: ts.Statement) => boolean): boolean {
  for (const statement of source.statements) {
    if (guards(statement)) return true;
    if (!isInert(statement)) return false;
  }
  return false;
}

/** Whether the module makes the guard call as its first statement that is not inert. */
function guarded(source: ts.SourceFile): boolean {
  const { direct, namespaces } = guardBindings(source);
  const { name } = LOCAL_ONLY_GUARD;
  // The `require` that binds the guard runs where it stands, so it counts only ahead of the script's first act.
  const binds = (statement: ts.Statement): boolean =>
    ts.isVariableStatement(statement) &&
    (statement.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
    statement.declarationList.declarations.some((declaration) => required(declaration.initializer) === LOCAL_ONLY_GUARD.from);
  const calls = (statement: ts.Statement): boolean => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const { expression: callee, arguments: args } = statement.expression;
    const bound =
      (ts.isIdentifier(callee) && direct.has(callee.text)) ||
      (ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        namespaces.has(callee.expression.text) &&
        callee.name.text === name);
    const [target] = args;
    if (!bound || target === undefined || !ts.isObjectLiteralExpression(target)) return false;
    const named = target.properties.map((property) => (property.name !== undefined && ts.isIdentifier(property.name) ? property.name.text : ""));
    return LOCAL_ONLY_GUARD.names.every((key) => named.includes(key));
  };
  return leads(source, (statement) => binds(statement) || calls(statement));
}

/** The `files` keys a relative specifier in `script` may name: itself, and the TypeScript source a `.js` specifier stands for. */
function resolved(script: string, specifier: string): string[] {
  if (!specifier.startsWith(".")) return [];
  const path = posix.normalize(posix.join(posix.dirname(script), specifier));
  return [path, path.replace(/\.([cm]?)js$/, ".$1ts")];
}

/** Whether `script` loads `module` before any statement of its own that is not inert. */
function loadsFirst(script: string, source: ts.SourceFile, module: string): boolean {
  const names = (specifier: string | undefined): boolean => specifier !== undefined && resolved(script, specifier).includes(module);
  const imported = source.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      statement.importClause?.isTypeOnly !== true &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      names(statement.moduleSpecifier.text),
  );
  if (imported) return true;
  // A `require` runs where it stands, so it counts only ahead of the script's first act.
  for (const statement of source.statements) {
    if (ts.isExpressionStatement(statement) && names(required(statement.expression))) return true;
    if (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) => names(required(declaration.initializer)))) return true;
    if (!isInert(statement)) return false;
  }
  return false;
}

export function checkLocalOnlyScripts(input: LocalOnlyScriptsInput): LocalOnlyVerdict {
  const signals = [...DEFAULT_LOCAL_ONLY_SIGNALS, ...(input.signals ?? [])];
  const notOwed = input.notOwed ?? [];
  const guardedIn = input.guardedIn ?? [];
  const fixture = input.fixture ?? [];
  const fixtureDirs = (input.fixtureDirs ?? []).map((entry) => ({ ...entry, dir: entry.dir.replaceAll("\\", "/").replace(/\/+$/, "") }));
  const underDir = (script: string): (typeof fixtureDirs)[number] | undefined =>
    fixtureDirs.find((entry) => script.startsWith(`${entry.dir}/`));
  const rule = cite("SEC-20");
  const guard = `${LOCAL_ONLY_GUARD.name} from ${LOCAL_ONLY_GUARD.from}`;
  const acting = "seeds no test identity, client or fixture, grants to none and mints no token for a seeded identity";
  const findings: LocalOnlyFinding[] = [];
  const add = (kind: LocalOnlyFindingKind, script: string, message: string): void => {
    findings.push({ kind, rules: ["SEC-20"], script, message: `${script}: ${message}: ${rule}.` });
  };

  const sources = new Map<string, ts.SourceFile>();
  for (const [path, text] of input.files) if (MODULE.test(path)) sources.set(path, parseSource(path, text));
  const isGuarded = (path: string): boolean => {
    const source = sources.get(path);
    return source !== undefined && guarded(source);
  };

  for (const script of [...input.files.keys()].sort()) {
    const raw = input.files.get(script) as string;
    if (!isScript(script, raw)) continue;
    const source = sources.get(script);
    const listed = notOwed.filter((entry) => entry.script === script);
    const through = guardedIn.filter((entry) => entry.script === script);
    const fixtures = fixture.filter((entry) => entry.script === script);

    if (isGuarded(script)) {
      if (listed.length + through.length + fixtures.length > 0) add("stale_entry", script, `makes the ${LOCAL_ONLY_GUARD.name} call itself and is also listed; remove the entry`);
      continue;
    }
    const via = through[0];
    if (via !== undefined) {
      if (listed.length > 0) add("stale_entry", script, "is listed in both guardedIn and notOwed; keep the one that is true");
      if (fixtures.length > 0) add("stale_entry", script, "is listed in both guardedIn and fixture; keep the one that is true");
      if (source === undefined || !loadsFirst(script, source, via.module)) {
        add("unguarded", script, `is listed as guarded in ${via.module} and does not load it, by a static import or a top-level require, before its first statement that runs anything of its own`);
      } else if (!isGuarded(via.module)) {
        add("unguarded", script, `is listed as guarded in ${via.module}, which does not make the ${guard} call before a statement that runs anything of its own`);
      }
      continue;
    }

    if (fixtures[0] !== undefined) {
      if (fixtures[0].reason.trim() === "") add("no_reason", script, "its fixture entry carries no reason");
      if (listed.length > 0) add("stale_entry", script, "is listed in both fixture and notOwed; keep the one that is true");
      continue;
    }
    if (listed.length === 0 && underDir(script) !== undefined) continue;

    const text = source === undefined ? raw : withoutComments(source);
    const acts = LOCAL_ONLY_ACTS.filter((act) => signals.some((signal) => signal.act === act && signal.pattern.test(text)));
    const entry = listed[0];
    if (entry === undefined) {
      const what = acts.length > 0 ? `reads as a script that can ${acts.join(", ")} and` : "is carried by the app and";
      const fix =
        source === undefined
          ? `It is not a module that can call ${guard}: move what it does into one that calls it, or list it in notOwed with the reason it ${acting}, or in fixture with the reason it seeds or mints only into a database it created itself and binds loopback only`
          : `Call ${guard} with { manifest, databases } as a top-level statement before every statement that runs anything of the script's own, a declaration counting only where its initializer runs nothing and the require that binds the guard not at all, name the module that does in guardedIn, list it in notOwed with the reason it ${acting}, or in fixture with the reason it seeds or mints only into a database it created itself and binds loopback only`;
      add("unguarded", script, `${what} neither makes the local-only guard call nor is listed. ${fix}`);
      continue;
    }
    if (entry.reason.trim() === "") add("no_reason", script, "its notOwed entry carries no reason");
    const ignores = entry.ignores ?? [];
    const held = acts.filter((act) => !ignores.includes(act));
    if (held.length > 0) {
      add(
        "listed_acts",
        script,
        `is listed in notOwed and reads as a script that can ${held.join(", ")}. Call ${guard} before it acts, or name the act in the entry's ignores with what the matched text is`,
      );
    }
    for (const act of ignores.filter((ignored) => !acts.includes(ignored))) {
      add("stale_entry", script, `its notOwed entry ignores ${act} and nothing in the script reads as it; remove it from ignores`);
    }
  }

  for (const entry of [...notOwed, ...guardedIn, ...fixture]) {
    const text = input.files.get(entry.script);
    if (text === undefined || !isScript(entry.script, text)) add("stale_entry", entry.script, "is listed and is not a script read; remove the entry");
  }
  const scripts = [...input.files].filter(([path, text]) => isScript(path, text)).map(([path]) => path);
  for (const entry of fixtureDirs) {
    if (entry.reason.trim() === "") add("no_reason", entry.dir, "its fixtureDirs entry carries no reason");
    if (!scripts.some((script) => script.startsWith(`${entry.dir}/`))) {
      add("stale_entry", entry.dir, "is a fixtureDirs entry and holds no script read; remove the entry");
    }
  }
  const asFixtures = scripts.filter(
    (script) => !fixture.some((entry) => entry.script === script) && underDir(script) !== undefined && !isGuarded(script) &&
      !notOwed.some((entry) => entry.script === script) && !guardedIn.some((entry) => entry.script === script),
  );

  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok
      ? `Every script makes the local-only guard call or is listed.${fixture.length + asFixtures.length > 0 ? ` Listed as fixtures: ${[...fixture.map((entry) => entry.script), ...asFixtures].sort().join(", ")}.` : ""}`
      : findings.map((f) => f.message).join("\n"),
  };
}

export const localOnlyScriptsCheck: Check<{ scripts?: Omit<LocalOnlyScriptsInput, "files"> }, { scripts?: RepositoryScriptsOptions }> = {
  name: "checkLocalOnlyScripts",
  enforces: ["SEC-20"],
  description:
    "Every script under apps/<app>/scripts makes the assertLocalOnly call before it acts, names the module that does, or is listed, with its reason, as one that seeds no test identity, client or fixture, grants to none and mints no token for a seeded identity.",
  run: (app) => {
    const files = new Map<string, string>();
    for (const [path, text] of filesUnder(app.tree, `${app.path}/scripts`)) if (isScriptFile(path)) files.set(`scripts/${path}`, text);
    const given = app.own.scripts;
    for (const { module } of given?.guardedIn ?? []) {
      const text = files.has(module) ? undefined : app.file(module);
      if (text !== undefined) files.set(module, text);
    }
    return checkLocalOnlyScripts({ ...given, files }).findings;
  },
  // The `scripts` option's directories, beyond each app's `scripts/`.
  runOnce: ({ tree, options }) => {
    const extra = options.scripts;
    if (extra === undefined) return [];
    const rule = cite("SEC-20");
    const findings: LocatedFinding[] = [];
    const add = (message: string): void => {
      findings.push({ app: "scripts", rules: ["SEC-20"], message });
    };
    const named = new Set<string>();
    for (const given of extra.directories) {
      const dir = posix.normalize(given.replaceAll("\\", "/")).replace(/\/+$/, "");
      if (isAbsolute(given) || /^[A-Za-z]:/.test(given) || dir === ".." || dir.startsWith("../")) {
        add(`scripts.directories names ${given}, which is not a path inside the repository; name it relative to the repository root (${rule}).`);
      } else if (dir === "." || dir === "") {
        add(`scripts.directories names the repository root, which holds more than scripts; name the directory of scripts (${rule}).`);
      } else if (/^apps\/[^/]+\/scripts(?:\/|$)/.test(dir)) {
        add(`scripts.directories names ${given}, which is under an app's scripts/ and already read; remove it (${rule}).`);
      } else if (!tree.directories.has(dir)) {
        add(`scripts.directories names ${given}, which is not a directory in the repository; remove it or create it (${rule}).`);
      } else {
        named.add(dir);
      }
    }
    const entries = [...(extra.notOwed ?? []), ...(extra.guardedIn ?? []), ...(extra.fixture ?? []), ...(extra.fixtureDirs ?? [])];
    if (named.size === 0 && entries.length === 0) return findings;
    const files = new Map<string, string>();
    for (const dir of named) for (const [path, text] of filesUnder(tree, dir)) if (isScriptFile(path)) files.set(`${dir}/${path}`, text);
    for (const { module } of extra.guardedIn ?? []) {
      const text = files.has(module) ? undefined : tree.files.get(repositoryDirectory(module) ?? module);
      if (text !== undefined) files.set(module, text);
    }
    const { directories: _named, ...given } = extra;
    for (const finding of checkLocalOnlyScripts({ ...given, files }).findings) add(finding.message);
    return findings;
  },
};

/**
 * Every file under `dir`, keyed by `<prefix>/<path>` with `/` separators, for
 * `checkLocalOnlyScripts`. Skips declaration files, which run nothing, and
 * `node_modules`. An absent directory is no files.
 */
export function readScripts(dir: string, prefix = ""): Map<string, string> {
  const files = new Map<string, string>();
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !isScriptFile(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const relative = path.slice(dir.length).split(/[\\/]/).filter((part) => part !== "");
    if (relative.includes("node_modules")) continue;
    files.set([prefix, ...relative].filter((part) => part !== "").join("/"), readFileSync(path, "utf8"));
  }
  return files;
}
