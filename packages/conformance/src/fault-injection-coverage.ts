/**
 * `WF-26`: an app whose cloud agents act keeps a fault-injection suite in
 * every mode it runs. An app exports an agent definition (an exported
 * constant typed `AgentDefinition` whose `authority_modes` is a list of
 * literals); its tests must import the shared runner,
 * `@yourfriendaaron/agent-runtime/fault-injection`, and pass each declared
 * mode as a literal in the `modes` array of a call to a binding imported from
 * it. The runner refuses a mode it cannot drive, so a mode passed is a
 * driven one; a mode named anywhere else in the test counts for nothing.
 * A call drives every row of its modes when it passes no `rows`; a mode's
 * rows may be split across two calls over the same `runtime` and
 * `definitions` (the same imports, or one file's own values, never a value
 * a call builds), one passing
 * the runner's `heldRows` and one its `restRows`,
 * and then each must be passed exactly once and no call drive the mode whole
 * beside them; a mode driven whole twice over the same ones runs its rows
 * twice. A call with any other `rows` drives some rows and counts for
 * none.
 *
 * Does not catch (the read is lexical): a definition built by a function or
 * spread from another, modes held in a variable rather than written out, or
 * a call the test never awaits; the runner's own report holds the last.
 * Code under a test, tests, __tests__, fixtures, e2e or __mocks__ directory
 * is read as a test and not judged.
 */
import { posix } from "node:path";
import ts from "typescript";
import type { Check } from "./check.js";
import { cite } from "./cite.js";
import { filesUnder, isTestPath } from "./repository-tree.js";

export const FAULT_INJECTION_MODULE = "@yourfriendaaron/agent-runtime/fault-injection";

const MODES = ["on_request", "mandated", "own_account"] as const;

export interface FaultInjectionCoverageOptions {
  /** Source and test files by path: a repository's (`packages/<pkg>/src/...`) or one app's (`src/...`, with `prefix`). */
  readonly files: ReadonlyMap<string, string>;
  /** Put before each path in a finding: the app's directory when `files` are relative to it. */
  readonly prefix?: string;
}

export interface FaultInjectionCoverageFinding {
  /** The app's directory. */
  readonly app: string;
  /** The definitions it exports, by file and name. */
  readonly definitions: readonly { readonly file: string; readonly name: string }[];
  /** Declared modes no runner test drives whole; every declared mode when no test imports the runner; the mode a broken split leaves. */
  readonly missing: readonly string[];
  /** For a mode whose rows run other than once: the test files of its calls. */
  readonly files?: readonly string[];
  readonly rules: string[];
  readonly message: string;
}

export interface FaultInjectionCoverageVerdict {
  readonly ok: boolean;
  readonly findings: FaultInjectionCoverageFinding[];
  readonly report: string;
}

/** The app directory a path sits in: everything before its `src` or `test` segment. */
function appOf(path: string): { app: string; area: "src" | "test" } | undefined {
  const segments = path.split("/");
  const index = segments.findIndex((segment) => segment === "src" || segment === "test");
  if (index < 0) return undefined;
  return { app: segments.slice(0, index).join("/"), area: segments[index] as "src" | "test" };
}

function parse(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

/** The expression with `as`, `satisfies` and parentheses taken off, and whether one of them named `AgentDefinition`. */
function unwrap(expression: ts.Expression, source: ts.SourceFile): { inner: ts.Expression; typed: boolean } {
  let current = expression;
  let typed = false;
  while (ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isParenthesizedExpression(current)) {
    if (!ts.isParenthesizedExpression(current) && /\bAgentDefinition\b/.test(current.type.getText(source))) typed = true;
    current = current.expression;
  }
  return { inner: current, typed };
}

/** Each exported agent definition in a source file: its `name` (else the constant's) and its literal modes. */
function definitionsIn(path: string, text: string): { name: string; modes: string[] }[] {
  if (!/\bauthority_modes\b/.test(text) || !/\bAgentDefinition\b/.test(text)) return [];
  const source = parse(path, text);
  const found: { name: string; modes: string[] }[] = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if (!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.initializer === undefined || !ts.isIdentifier(declaration.name)) continue;
      const { inner, typed } = unwrap(declaration.initializer, source);
      const annotated = declaration.type !== undefined && /\bAgentDefinition\b/.test(declaration.type.getText(source));
      if (!ts.isObjectLiteralExpression(inner) || !(typed || annotated)) continue;
      let name = declaration.name.text;
      let modes: string[] | undefined;
      for (const property of inner.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const key = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : undefined;
        if (key === "name" && ts.isStringLiteralLike(property.initializer)) name = property.initializer.text;
        if (key === "authority_modes") {
          const list = unwrap(property.initializer, source).inner;
          if (ts.isArrayLiteralExpression(list)) modes = list.elements.filter(ts.isStringLiteralLike).map((element) => element.text);
        }
      }
      if (modes !== undefined) found.push({ name, modes });
    }
  }
  return found;
}

/** A property of the call's first argument, by key, with `as`, `satisfies` and parentheses taken off. */
function optionOf(call: ts.CallExpression, source: ts.SourceFile, name: string): ts.Expression | undefined {
  const [first] = call.arguments;
  if (first === undefined) return undefined;
  const options = unwrap(first, source).inner;
  if (!ts.isObjectLiteralExpression(options)) return undefined;
  for (const property of options.properties) {
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name;
    if (!ts.isPropertyAssignment(property)) continue;
    const key = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : undefined;
    if (key === name) return unwrap(property.initializer, source).inner;
  }
  return undefined;
}

/** The call's `modes`: the literals of the array its first argument's `modes` property holds. */
function modesArgument(call: ts.CallExpression, source: ts.SourceFile): string[] {
  const list = optionOf(call, source, "modes");
  if (list === undefined || !ts.isArrayLiteralExpression(list)) return [];
  return list.elements.filter(ts.isStringLiteralLike).map((element) => element.text).filter((mode) => (MODES as readonly string[]).includes(mode));
}

/** Whether `node` is `import("<runner>")`, awaited or not. */
function isRunnerImport(node: ts.Expression): boolean {
  const call = ts.isAwaitExpression(node) ? node.expression : node;
  if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword) return false;
  const [specifier] = call.arguments;
  return specifier !== undefined && ts.isStringLiteralLike(specifier) && specifier.text === FAULT_INJECTION_MODULE;
}

/**
 * Which of a mode's rows a call drives: all of them (no `rows`), one of the
 * runner's two complementary parts (`rows: heldRows` or `rows: restRows`),
 * or some other set (any other `rows`), which counts for no row.
 */
type RowPart = "every" | "held" | "rest" | "other";

/** The runner's two parts by their exported names. */
const PARTS: Readonly<Record<string, RowPart>> = { heldRows: "held", restRows: "rest" };

/** One call of the runner in a test: the modes it passes, the rows of each it drives, and what it drives them over. */
interface RunnerCall {
  readonly file: string;
  readonly modes: readonly string[];
  readonly part: RowPart;
  /**
   * Its `runtime` and `definitions`, each name in them replaced by where it
   * comes from: an imported name by its module and exported name, any other
   * by this file and the name. Two calls drive the same rows only when these
   * match, so a value a file defines itself pairs within that file alone, a
   * value a block or function defines within that scope alone, and a value
   * built by a call with nothing, as each call builds its own.
   */
  readonly over: string;
}

/** A module specifier as seen from `path`: a relative one resolved to the repository path it names, without its extension. */
function moduleOf(path: string, specifier: string): string {
  if (!specifier.startsWith(".")) return specifier;
  return posix.normalize(posix.join(posix.dirname(path), specifier)).replace(/\.[cm]?[jt]sx?$/, "");
}

/** Each name a file imports, by the module and exported name it comes from; each namespace import, by its module. */
function importOrigins(path: string, source: ts.SourceFile): { named: Map<string, string>; namespaces: Map<string, string> } {
  const named = new Map<string, string>();
  const namespaces = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = moduleOf(path, statement.moduleSpecifier.text);
    const clause = statement.importClause;
    if (clause?.name !== undefined) named.set(clause.name.text, `${module}#default`);
    const bindings = clause?.namedBindings;
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, module);
    if (bindings !== undefined && ts.isNamedImports(bindings)) for (const element of bindings.elements) named.set(element.name.text, `${module}#${(element.propertyName ?? element.name).text}`);
  }
  return { named, namespaces };
}

/** The names a binding pattern or name declares. */
function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : boundNames(element.name)));
}

/** Whether `scope` itself declares `name`: a parameter, a variable, a function, class or enum, or a catch binding; `var` counts in the function or file it hoists to. */
function declares(scope: ts.Node, name: string): boolean {
  if (ts.isFunctionLike(scope)) {
    if (scope.parameters.some((parameter) => boundNames(parameter.name).includes(name))) return true;
    if ((ts.isFunctionExpression(scope) || ts.isClassExpression(scope)) && scope.name?.text === name) return true;
  }
  if (ts.isCatchClause(scope)) return scope.variableDeclaration !== undefined && boundNames(scope.variableDeclaration.name).includes(name);
  if ((ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) && scope.initializer !== undefined && ts.isVariableDeclarationList(scope.initializer))
    return scope.initializer.declarations.some((declaration) => boundNames(declaration.name).includes(name));
  const statements = ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope) ? scope.statements : undefined;
  if (statements === undefined) return false;
  for (const statement of statements) {
    if (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) => boundNames(declaration.name).includes(name))) return true;
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name?.text === name) return true;
  }
  const hoists = ts.isSourceFile(scope) || (ts.isBlock(scope) && ts.isFunctionLike(scope.parent));
  if (!hoists) return false;
  let found = false;
  const hoisted = (node: ts.Node): void => {
    if (found || ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0 && node.declarations.some((declaration) => boundNames(declaration.name).includes(name))) found = true;
    ts.forEachChild(node, hoisted);
  };
  for (const statement of statements) ts.forEachChild(statement, hoisted);
  return found;
}

/**
 * The runner calls in a test, when it imports the runner: each call to a
 * binding imported from the runner's module, named or under a namespace;
 * `undefined` when it does not import it. A mode named anywhere else (an
 * assertion, a cast) drives nothing, so it counts for nothing.
 */
function runnerCallsIn(path: string, text: string): RunnerCall[] | undefined {
  if (!text.includes(FAULT_INJECTION_MODULE)) return undefined;
  const source = parse(path, text);
  let imports = false;
  const bindings = new Map<string, string>();
  const namespaces = new Set<string>();
  const collect = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.moduleSpecifier.text !== FAULT_INJECTION_MODULE) return;
      imports = true;
      const named = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : undefined;
      if (named !== undefined && ts.isNamedImports(named))
        for (const element of named.elements) if (!element.isTypeOnly) bindings.set(element.name.text, (element.propertyName ?? element.name).text);
      if (named !== undefined && ts.isNamespaceImport(named)) namespaces.add(named.name.text);
    } else if (ts.isVariableDeclaration(node) && node.initializer !== undefined && isRunnerImport(node.initializer)) {
      imports = true;
      if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
      else if (ts.isObjectBindingPattern(node.name))
        for (const element of node.name.elements) if (ts.isIdentifier(element.name)) bindings.set(element.name.text, element.propertyName !== undefined && ts.isIdentifier(element.propertyName) ? element.propertyName.text : element.name.text);
    } else if (ts.isCallExpression(node) && isRunnerImport(node)) {
      imports = true;
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  if (!imports) return undefined;
  /** The runner's export a reference names, if it names one. */
  const exported = (node: ts.Expression): string | undefined => {
    if (ts.isIdentifier(node)) return bindings.get(node.text);
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text)) return node.name.text;
    return undefined;
  };
  const origins = importOrigins(path, source);
  /**
   * Where the name a reference reads comes from, by the declaration in scope
   * at the reference: an import by its origin, a file's top-level value by
   * the file and name, any nearer one by the file, name and the position of
   * the scope that declares it.
   */
  const originOf = (reference: ts.Identifier): string => {
    for (let scope: ts.Node | undefined = reference.parent; scope !== undefined; scope = scope.parent) {
      if (ts.isSourceFile(scope)) break;
      if (declares(scope, reference.text)) return `${path}#${reference.text}@${scope.getStart(source)}`;
    }
    return origins.named.get(reference.text) ?? `${path}#${reference.text}`;
  };
  /** The expression's text with each name it reads replaced by its origin. */
  const written = (node: ts.Expression | undefined): string => {
    if (node === undefined) return "";
    const text = node.getText(source);
    const start = node.getStart(source);
    const names: { from: number; to: number; origin: string }[] = [];
    const visitName = (child: ts.Node): void => {
      if (ts.isPropertyAccessExpression(child)) {
        if (ts.isIdentifier(child.expression) && origins.namespaces.has(child.expression.text)) {
          names.push({ from: child.getStart(source), to: child.getEnd(), origin: `${origins.namespaces.get(child.expression.text)!}#${child.name.text}` });
          return;
        }
        visitName(child.expression);
        return;
      }
      if (ts.isPropertyAssignment(child)) {
        visitName(child.initializer);
        return;
      }
      if (ts.isShorthandPropertyAssignment(child)) {
        names.push({ from: child.name.getStart(source), to: child.name.getEnd(), origin: `${child.name.text}:${originOf(child.name)}` });
        return;
      }
      if (ts.isCallExpression(child) || ts.isNewExpression(child) || ts.isTaggedTemplateExpression(child)) {
        names.push({ from: child.getStart(source), to: child.getEnd(), origin: `built@${path}:${child.getStart(source)}` });
        return;
      }
      if (ts.isIdentifier(child)) {
        names.push({ from: child.getStart(source), to: child.getEnd(), origin: originOf(child) });
        return;
      }
      ts.forEachChild(child, visitName);
    };
    visitName(node);
    let out = "";
    let at = 0;
    for (const name of names.sort((a, b) => a.from - b.from)) {
      out += `${text.slice(at, name.from - start)}<${name.origin}>`;
      at = name.to - start;
    }
    return `${out}${text.slice(at)}`.replace(/\s+/g, "");
  };
  const calls: RunnerCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && exported(node.expression) !== undefined) {
      const rows = optionOf(node, source, "rows");
      const part: RowPart = rows === undefined ? "every" : (PARTS[exported(rows) ?? ""] ?? "other");
      calls.push({ file: path, modes: modesArgument(node, source), part, over: `${written(optionOf(node, source, "runtime"))} ${written(optionOf(node, source, "definitions"))}` });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

/**
 * Each mode an app's runner calls drive whole, and where a mode's rows run
 * other than exactly once: a runtime and definitions driven in a mode by the
 * runner's two parts must pass both, each once, and nothing else in that mode.
 */
function rowsRun(calls: readonly RunnerCall[]): { whole: Set<string>; broken: { mode: string; over: string; files: string[]; problem: string }[] } {
  const groups = new Map<string, { mode: string; over: string; calls: RunnerCall[] }>();
  for (const call of calls) {
    if (call.part === "other") continue;
    for (const mode of call.modes) {
      const key = `${mode}\u0000${call.over}`;
      const group = groups.get(key) ?? { mode, over: call.over, calls: [] };
      group.calls.push(call);
      groups.set(key, group);
    }
  }
  const whole = new Set<string>();
  const broken: { mode: string; over: string; files: string[]; problem: string }[] = [];
  for (const { mode, over, calls: driven } of groups.values()) {
    const count = (part: RowPart) => driven.filter((call) => call.part === part).length;
    const every = count("every");
    const held = count("held");
    const rest = count("rest");
    const files = [...new Set(driven.map((call) => call.file))].sort();
    if (held + rest === 0) {
      if (every > 1) broken.push({ mode, over, files, problem: "drive some of its rows more than once" });
      else whole.add(mode);
      continue;
    }
    if (every > 0 || held > 1 || rest > 1) broken.push({ mode, over, files, problem: "drive some of its rows more than once" });
    else if (held === 0) broken.push({ mode, over, files, problem: "pass restRows and no call passes heldRows, so the held reservation rows run nowhere" });
    else if (rest === 0) broken.push({ mode, over, files, problem: "pass heldRows and no call passes restRows, so every other row runs nowhere" });
    else whole.add(mode);
  }
  return { whole, broken };
}

/**
 * Every agent definition the source files export (outside tests and
 * fixtures), by file and name, read as `checkFaultInjectionCoverage` reads
 * them. `checkRepository` holds each to the app's snapshot (`DATA-25`).
 */
export function exportedAgentDefinitions(files: ReadonlyMap<string, string>, prefix = ""): { file: string; name: string }[] {
  const found: { file: string; name: string }[] = [];
  for (const [path, text] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    if (!/\.[cm]?tsx?$/.test(path) || /\.d\.[cm]?tsx?$/.test(path) || /(?:^|\/)fixtures\//.test(path)) continue;
    if (appOf(path)?.area !== "src" || isTestPath(path)) continue;
    for (const definition of definitionsIn(path, text)) found.push({ file: `${prefix}${path}`, name: definition.name });
  }
  return found;
}

/**
 * Fails each app that exports an agent definition and has no test importing
 * the fault-injection runner, or whose runner tests drive a declared mode's
 * rows nowhere in full; and each app whose tests split a mode's rows with
 * `heldRows` and `restRows` and run a row of it other than once (`WF-26`).
 */
export function checkFaultInjectionCoverage(options: FaultInjectionCoverageOptions): FaultInjectionCoverageVerdict {
  const prefix = options.prefix ?? "";
  const apps = new Map<string, { definitions: { file: string; name: string; modes: string[] }[]; calls: RunnerCall[] | undefined }>();
  const entry = (app: string) => {
    let found = apps.get(app);
    if (found === undefined) {
      found = { definitions: [], calls: undefined };
      apps.set(app, found);
    }
    return found;
  };

  for (const [path, text] of [...options.files].sort(([a], [b]) => a.localeCompare(b))) {
    if (!/\.[cm]?tsx?$/.test(path) || /\.d\.[cm]?tsx?$/.test(path) || /(?:^|\/)fixtures\//.test(path)) continue;
    const place = appOf(path);
    if (place === undefined) continue;
    if (place.area === "src" && !isTestPath(path)) {
      for (const definition of definitionsIn(path, text)) entry(place.app).definitions.push({ file: `${prefix}${path}`, ...definition });
    } else if (isTestPath(path)) {
      const calls = runnerCallsIn(path, text);
      if (calls === undefined) continue;
      const app = entry(place.app);
      app.calls = [...(app.calls ?? []), ...calls.map((call) => ({ ...call, file: `${prefix}${call.file}` }))];
    }
  }

  const findings: FaultInjectionCoverageFinding[] = [];
  for (const [app, { definitions, calls }] of [...apps].sort(([a], [b]) => a.localeCompare(b))) {
    const where = `${prefix}${app}`.replace(/\/$/, "") || ".";
    const listed = definitions.map(({ file, name }) => ({ file, name }));
    const run = rowsRun(calls ?? []);
    for (const { mode, over, files, problem } of run.broken) {
      findings.push({
        rules: ["WF-26"],
        app: where,
        definitions: listed,
        missing: [mode],
        files,
        message: `${where}'s runner calls over ${over} in '${mode}' (${files.join(", ")}) ${problem}: run every row of the mode exactly once, in one call with no rows or in one call with heldRows and one with restRows (${cite("WF-26")}).`,
      });
    }
    if (definitions.length === 0) continue;
    const declared = [...new Set(definitions.flatMap((definition) => definition.modes))];
    const named = definitions.map((definition) => `${definition.name} (${definition.file})`).join(", ");
    if (calls === undefined) {
      findings.push({
        rules: ["WF-26"],
        app: where,
        definitions: listed,
        missing: declared,
        message: `${where} exports the agent definition ${named} but no test of it imports ${FAULT_INJECTION_MODULE}: add a test that calls runFaultInjection with its definitions in ${declared.map((mode) => `'${mode}'`).join(", ")} (${cite("WF-26")}).`,
      });
      continue;
    }
    const missing = declared.filter((mode) => !run.whole.has(mode));
    if (missing.length > 0) {
      findings.push({
        rules: ["WF-26"],
        app: where,
        definitions: listed,
        missing,
        message: `${where} declares ${missing.map((mode) => `'${mode}'`).join(", ")} in ${named}, and no test importing ${FAULT_INJECTION_MODULE} drives every row of that mode: drive the runner in every mode the app declares, with no rows or with heldRows and restRows (${cite("WF-26")}).`,
      });
    }
  }

  const report =
    findings.length === 0
      ? "Fault-injection coverage: every app exporting an agent definition drives the runner in each mode it declares, and every mode a suite drives runs each row once."
      : findings.map((finding) => finding.message).join("\n");
  return { ok: findings.length === 0, findings, report };
}

export const faultInjectionCoverageCheck: Check = {
  name: "checkFaultInjectionCoverage",
  enforces: ["WF-26"],
  description:
    "An app that exports an agent definition has a test importing @yourfriendaaron/agent-runtime/fault-injection that drives every row of every authority mode its definitions declare, a mode split by heldRows and restRows running each row exactly once; the runner it calls drives each authority point with a crash, kernel outage, revocation, pause and demotion and refuses a mode it has no rows for (packages/conformance/test/fault-injection-coverage.test.ts).",
  run: (app) => {
    const files = new Map([...filesUnder(app.tree, app.path)].filter(([path]) => /\.[cm]?tsx?$/.test(path)));
    return checkFaultInjectionCoverage({ files, prefix: `${app.path}/` }).findings;
  },
};
