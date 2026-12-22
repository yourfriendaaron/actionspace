/**
 * Checks that an app which stages audit rows also delivers them (`AUD-10`):
 * where its composition root wires an outbox, its drain job exists and runs
 * the drain: it calls `createOutboxDrain` or `drainAuditOutboxToKernel`, in
 * its own text or in a declaration it reaches by name through its imports.
 * The paths are those the `audit-through-library` lint reads, relative to the
 * app's `src/`.
 *
 * A composition root wires an outbox where an identifier, a string key, the
 * path of a module it imports, the table of an `INSERT` or a string that is a
 * table's name and nothing else (`stageTo("crm.audit_outbox")`) names one. The
 * word in any other string is text.
 *
 * The walk follows a name the job references to its declaration, through
 * relative imports, `export … from`, and named or namespace imports of a
 * workspace package: one whose installed directory resolves inside the
 * repository, not into a `node_modules` store. A workspace package is read
 * from its directory and entered at the file its `exports` entry (or `main`)
 * names for the specifier, or that file's `src/` source where it is not
 * built. A published package is not entered: its drain is one of the two
 * names.
 *
 * An app with no composition root at a named path, whose source builds an
 * invoker, is refused: the check cannot tell whether it wires an outbox.
 *
 * The kernel's outbox port appends each row straight into its own log inside
 * the unit's transaction (`AUD-01`): no row waits, and a drain back to the
 * kernel would recurse. A composition root that calls an in-process appender
 * (`inProcessAppend`, `appendAuditEntry` by default for the app named
 * `kernel`) owes no drain job.
 *
 * It cannot judge that the job is scheduled, that the drain it reaches runs
 * on every path, or that an `AuditOutboxDrain` of the app's own returns rows
 * in staging order. Reach is lexical: a value passed in a parameter or held
 * in a member of an object is not followed.
 *
 * It parses with `typescript`, a peer dependency of the pack.
 */

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import type { Check } from "./check.js";
import { cite } from "./cite.js";
import { parseSource, resolveImport } from "./module-graph.js";

export interface AuditDrainFinding {
  rules: string[];
  file: string;
  message: string;
}

export interface AuditDrainVerdict {
  ok: boolean;
  findings: AuditDrainFinding[];
  report: string;
}

/** A workspace package's source, as the walk enters it for a bare specifier. */
export interface WorkspaceSource {
  /** Names the package for `resolve`'s `from` and the walk's memo: its directory on disk. */
  key: string;
  /** Each file, keyed by its path relative to the package directory. */
  files: ReadonlyMap<string, string>;
  /** The file of `files` the specifier enters at. */
  entry: string;
}

export interface AuditDrainOptions {
  /** Path to source, relative to the app's `src` (`readSourceTree`). */
  files: ReadonlyMap<string, string>;
  /** For the message; `apps/<app>/src/` is the prefix it prints. */
  app?: string;
  compositionRoot?: readonly string[];
  drain?: readonly string[];
  /**
   * The callees an outbox port calls to append a row straight into the
   * kernel's own log; a composition root calling one owes no drain job.
   * `AUDIT_DRAIN_DEFAULTS.kernelInProcessAppend` for the app named `kernel`,
   * none for any other.
   */
  inProcessAppend?: readonly string[];
  /**
   * The workspace package a bare specifier names, imported from the package
   * `from` names (`WorkspaceSource.key`), or from the app where it is
   * undefined; undefined for a specifier that is no workspace package.
   * `checkRepository` resolves through the app's `node_modules`
   * (`workspacePackages`); with none, no bare import is followed.
   */
  workspace?: (specifier: string, from: string | undefined) => WorkspaceSource | undefined;
}

export const AUDIT_DRAIN_DEFAULTS = {
  compositionRoot: ["server.ts", "composition-root.ts"],
  drain: ["jobs/audit-drain.ts"],
  kernelInProcessAppend: ["appendAuditEntry"],
} as const;

/** The calls that run the drain: the packaged drain, and runtime-pg's composition of it with the reader, the kernel emitter and the prune. */
const DRAIN_CALLS = new Set(["createOutboxDrain", "drainAuditOutboxToKernel"]);

const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

interface Unit {
  /** `undefined` for the app. */
  key: string | undefined;
  files: ReadonlyMap<string, string>;
}

type Target = { unit: Unit; file: string };

/** Whether `file`'s whole text, or its declaration `name`, calls a drain or reaches one by name. */
function reachesDrain(
  start: Unit,
  file: string,
  resolve: (specifier: string, from: string | undefined) => WorkspaceSource | undefined,
): boolean {
  const parsed = new Map<string, ts.SourceFile>();
  const seen = new Set<string>();
  const sourceOf = (unit: Unit, path: string): ts.SourceFile | undefined => {
    const id = `${unit.key ?? ""}\0${path}`;
    if (!parsed.has(id)) {
      const text = unit.files.get(path);
      if (text === undefined) return undefined;
      parsed.set(id, parseSource(path, text));
    }
    return parsed.get(id);
  };
  const target = (unit: Unit, from: string, specifier: string): Target | undefined => {
    if (specifier.startsWith(".")) {
      const path = resolveImport(unit.files, from, specifier);
      return path === null ? undefined : { unit, file: path };
    }
    const found = resolve(specifier, unit.key);
    return found === undefined ? undefined : { unit: { key: found.key, files: found.files }, file: found.entry };
  };

  const importsBySource = new Map<ts.SourceFile, Map<string, { specifier: string; name: string | undefined }>>();
  /** A file's value imports: local name to specifier, and the name imported or `undefined` for a namespace. */
  const importsOf = (source: ts.SourceFile): Map<string, { specifier: string; name: string | undefined }> => {
    const known = importsBySource.get(source);
    if (known !== undefined) return known;
    const imports = new Map<string, { specifier: string; name: string | undefined }>();
    importsBySource.set(source, imports);
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const clause = statement.importClause;
      if (clause === undefined || clause.isTypeOnly) continue;
      const bindings = clause.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) imports.set(bindings.name.text, { specifier: statement.moduleSpecifier.text, name: undefined });
      else if (bindings !== undefined) {
        for (const element of bindings.elements) {
          if (!element.isTypeOnly) imports.set(element.name.text, { specifier: statement.moduleSpecifier.text, name: (element.propertyName ?? element.name).text });
        }
      }
    }
    return imports;
  };

  /** Every reference in `node` to a name `source` imports or declares at its top level, walked. */
  const walk = (unit: Unit, source: ts.SourceFile, node: ts.Node, self: string | undefined): boolean => {
    const imports = importsOf(source);
    let found = false;
    const visit = (current: ts.Node): void => {
      if (found || ts.isImportDeclaration(current) || ts.isTypeNode(current)) return;
      if (ts.isCallExpression(current)) {
        const callee = current.expression;
        const called = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
        if (called !== undefined && DRAIN_CALLS.has(called)) {
          found = true;
          return;
        }
      }
      if (ts.isPropertyAccessExpression(current) && ts.isIdentifier(current.expression)) {
        const namespace = imports.get(current.expression.text);
        if (namespace !== undefined && namespace.name === undefined) {
          const into = target(unit, source.fileName, namespace.specifier);
          if (into !== undefined && declaration(into.unit, into.file, current.name.text)) {
            found = true;
            return;
          }
        }
      } else if (ts.isIdentifier(current) && current.text !== self && !DRAIN_CALLS.has(current.text) && !isNameSlot(current)) {
        const imported = imports.get(current.text);
        if (imported?.name !== undefined) {
          const into = target(unit, source.fileName, imported.specifier);
          if (into !== undefined && declaration(into.unit, into.file, imported.name)) {
            found = true;
            return;
          }
        } else if (imported === undefined && declaration(unit, source.fileName, current.text)) {
          found = true;
          return;
        }
      }
      ts.forEachChild(current, visit);
    };
    visit(node);
    return found;
  };

  /** Whether `file`'s top-level declaration or export `name` reaches a drain. */
  const declaration = (unit: Unit, file: string, name: string): boolean => {
    const id = `${unit.key ?? ""}\0${file}#${name}`;
    if (seen.has(id)) return false;
    seen.add(id);
    const source = sourceOf(unit, file);
    if (source === undefined) return false;
    for (const statement of source.statements) {
      if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === name) {
        return walk(unit, source, statement, name);
      }
      if (ts.isVariableStatement(statement)) {
        for (const declared of statement.declarationList.declarations) {
          if (ts.isIdentifier(declared.name) && declared.name.text === name) return walk(unit, source, declared, name);
        }
      }
    }
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue;
      const from = statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : undefined;
      const clause = statement.exportClause;
      if (clause === undefined) {
        const into = from === undefined ? undefined : target(unit, file, from);
        if (into !== undefined && declaration(into.unit, into.file, name)) return true;
      } else if (ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          if (element.name.text !== name) continue;
          const local = (element.propertyName ?? element.name).text;
          // `export { local as name }`: the local name is walked as a reference, imported or declared here.
          if (from === undefined) return walk(unit, source, element.propertyName ?? element.name, undefined);
          const into = target(unit, file, from);
          return into !== undefined && declaration(into.unit, into.file, local);
        }
      }
    }
    return false;
  };

  const source = sourceOf(start, file);
  return source !== undefined && walk(start, source, source, undefined);
}

/** An identifier in a slot that names rather than references: a member after `.`, a property key, a declaration's own name. */
function isNameSlot(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (
    (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isVariableDeclaration(parent) && parent.name === node) ||
    (ts.isFunctionDeclaration(parent) && parent.name === node) ||
    (ts.isParameter(parent) && parent.name === node) ||
    (ts.isMethodDeclaration(parent) && parent.name === node) ||
    (ts.isPropertyDeclaration(parent) && parent.name === node) ||
    (ts.isBindingElement(parent) && parent.name === node)
  );
}

const OUTBOX = /outbox/i;
/** A string that is one name, qualified or not: a table handed to a helper. */
const OUTBOX_TABLE = /^(?:[\w$]+\.)?[\w$]*outbox[\w$]*$/i;
const INSERT_OUTBOX = /\bINSERT\s+INTO\s+\S*outbox/i;

/** Whether `source` names an outbox in code: a name, a string key, a module path, an `INSERT`'s table or a table's name alone, never prose. */
function wiresOutbox(source: ts.SourceFile): boolean {
  const names = (node: ts.StringLiteralLike): boolean => {
    const { parent } = node;
    return (
      ts.isImportDeclaration(parent) ||
      ts.isExportDeclaration(parent) ||
      (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
      (ts.isPropertyAssignment(parent) && parent.name === node) ||
      (ts.isCallExpression(parent) && (parent.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(parent.expression) && parent.expression.text === "require")))
    );
  };
  const visit = (node: ts.Node): boolean => {
    if (ts.isIdentifier(node) && OUTBOX.test(node.text)) return true;
    if (ts.isStringLiteralLike(node)) return INSERT_OUTBOX.test(node.text) || OUTBOX_TABLE.test(node.text) || (OUTBOX.test(node.text) && names(node));
    if (ts.isTemplateExpression(node) && INSERT_OUTBOX.test(node.getText(source).replace(/\$\{[^}]*\}/g, "_"))) return true;
    return ts.forEachChild(node, visit) ?? false;
  };
  return visit(source);
}

const SKIPPED_DIRECTORY = new Set(["node_modules", "coverage", "test", "tests"]);

/** A package directory's script files but declaration files and tests, keyed by its path relative to the directory. */
function readPackageFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIPPED_DIRECTORY.has(entry.name)) walk(full);
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(?:d\.[cm]?ts|test\.[cm]?[jt]sx?)$/.test(entry.name)) {
        out.set(relative(dir, full).split(sep).join("/"), readFileSync(full, "utf8"));
      }
    }
  };
  walk(dir);
  return out;
}

/** The file an `exports` value names under the conditions a runtime import reads. */
function exportTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const conditions = value as Record<string, unknown>;
  for (const condition of ["import", "node", "default", "require"]) {
    const found = exportTarget(conditions[condition]);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * The workspace packages an app's imports reach under the repository at
 * `root`: a bare specifier resolved through the importing package's
 * `node_modules`, then the root's, to a directory inside `root` that no
 * `node_modules` segment leads to.
 */
export function workspacePackages(root: string, app: string): (specifier: string, from: string | undefined) => WorkspaceSource | undefined {
  const cache = new Map<string, WorkspaceSource | undefined>();
  let top: string;
  try {
    top = realpathSync(root);
  } catch {
    return () => undefined;
  }
  return (specifier, from) => {
    const parts = specifier.split("/");
    const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? "");
    const subpath = specifier.slice(name.length);
    for (const base of [from ?? join(root, app), root]) {
      const link = join(base, "node_modules", ...name.split("/"));
      if (!existsSync(link)) continue;
      const dir = realpathSync(link);
      const inside = relative(top, dir);
      if (inside.startsWith("..") || inside.split(sep).includes("node_modules") || !statSync(dir).isDirectory()) return undefined;
      const id = `${dir}\0${subpath}`;
      if (!cache.has(id)) cache.set(id, readWorkspace(dir, subpath));
      return cache.get(id);
    }
    return undefined;
  };
}

function readWorkspace(dir: string, subpath: string): WorkspaceSource | undefined {
  const manifestPath = join(dir, "package.json");
  if (!existsSync(manifestPath)) return undefined;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { exports?: unknown; main?: unknown };
  const field = manifest.exports;
  const map = field !== null && typeof field === "object" && !Array.isArray(field) ? (field as Record<string, unknown>) : undefined;
  let named: string | undefined;
  if (field === undefined) named = subpath === "" ? (typeof manifest.main === "string" ? manifest.main : "index.js") : subpath.slice(1);
  else if (map !== undefined && Object.keys(map).some((key) => key.startsWith("."))) named = exportTarget(map[`.${subpath}`]);
  else named = subpath === "" ? exportTarget(field) : undefined;
  if (named === undefined) return undefined;
  const files = readPackageFiles(dir);
  const bare = named.replace(/^\.\//, "");
  const entry = [bare, bare.replace(/^dist\//, "src/")]
    .map((path) => (files.has(path) ? path : resolveImport(files, "package.json", `./${path}`)))
    .find((path): path is string => path !== null);
  return entry === undefined ? undefined : { key: dir, files, entry };
}

export function checkAuditDrain(options: AuditDrainOptions): AuditDrainVerdict {
  const roots = options.compositionRoot ?? AUDIT_DRAIN_DEFAULTS.compositionRoot;
  const drains = options.drain ?? AUDIT_DRAIN_DEFAULTS.drain;
  const at = (path: string): string => `${options.app === undefined ? "" : `apps/${options.app}/`}src/${path}`;
  const findings: AuditDrainFinding[] = [];

  const present = roots.filter((path) => options.files.has(path));
  if (present.length === 0) {
    const invoker = [...options.files].find(([, text]) => /\bcreateInvoker\s*\(/.test(code(text)));
    if (invoker !== undefined) {
      findings.push({
        rules: ["AUD-10"],
        file: at(invoker[0]),
        message: `${at(invoker[0])} builds an invoker and no composition root is at ${roots.map(at).join(" or ")}, so nothing tells whether this app stages audit rows it never delivers. Name the composition root in the check's and the audit-through-library lint's options: ${cite("AUD-10")}.`,
      });
    }
  }
  const appenders = options.inProcessAppend ?? (options.app === "kernel" ? AUDIT_DRAIN_DEFAULTS.kernelInProcessAppend : []);
  const calls = (text: string, callee: string): boolean => new RegExp(`(?<![\\w$])${callee.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(`).test(text);
  const wiring = present.find((path) => wiresOutbox(parseSource(path, options.files.get(path) ?? "")));
  const inProcess = wiring !== undefined && appenders.some((callee) => calls(code(options.files.get(wiring) ?? ""), callee));
  if (wiring !== undefined && !inProcess) {
    const job = drains.find((path) => options.files.has(path));
    if (job === undefined) {
      findings.push({
        rules: ["AUD-10"],
        file: at(wiring),
        message: `${at(wiring)} wires an audit outbox and no drain job is at ${drains.map(at).join(" or ")}: every staged row waits undelivered. Build the job with drainAuditOutboxToKernel or createOutboxDrain and schedule it: ${cite("AUD-10")}.`,
      });
    } else if (!reachesDrain({ key: undefined, files: options.files }, job, options.workspace ?? (() => undefined))) {
      findings.push({
        rules: ["AUD-10"],
        file: at(job),
        message: `${at(job)} is the drain job and neither calls drainAuditOutboxToKernel or createOutboxDrain nor reaches either through its imports; the packaged drain delivers in order and marks a row only after the kernel took it: ${cite("AUD-10")}.`,
      });
    }
  }
  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok ? "Every app that wires an audit outbox has its drain job." : findings.map((f) => f.message).join("\n"),
  };
}

export const auditDrainCheck: Check<{ auditDrain?: Omit<AuditDrainOptions, "files" | "app"> }> = {
  name: "checkAuditDrain",
  enforces: ["AUD-10"],
  description:
    "An app whose composition root wires an audit outbox has its drain job, which calls drainAuditOutboxToKernel or createOutboxDrain or reaches either through its imports, workspace packages included, unless the outbox appends each row straight into the kernel's own log; an app that builds an invoker names its composition root.",
  run: (app) =>
    app.hasSource
      ? checkAuditDrain({ workspace: workspacePackages(app.tree.root, app.path), ...app.own.auditDrain, app: app.name, files: app.source }).findings
      : [],
};
