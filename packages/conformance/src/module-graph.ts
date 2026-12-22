/**
 * One app's TypeScript source as the source walks read it: each file parsed
 * once, its relative value imports, namespace imports and `export … from`
 * targets resolved, its module-level string constants, and every `define`
 * call. `checkSourceReach` and `checkSearchProjection` each take the graph,
 * so `checkRepository` parses an app's `src/` once for both.
 *
 * Not read: an import that is not relative (a path alias, another package), a
 * default import, a type-only import, `export * as name from`, and CommonJS:
 * `require` and `module.exports` (a package file that uses them is reported,
 * not walked).
 *
 * It parses with `typescript`, a peer dependency of the pack.
 */

import { posix } from "node:path";
import ts from "typescript";

/** `[file, name]`: a file of the graph and a name there. */
export type ModuleName = readonly [file: string, name: string];

/** An `export … from` target: `[file, exported name or "*", name there]`. */
export type Reexport = readonly [file: string, exported: string, local: string];

export interface ModuleGraph {
  /** Each file's text, keyed by its path relative to the app's `src`. */
  files: ReadonlyMap<string, string>;
  /** A file of the graph, parsed once. */
  source: (file: string) => ts.SourceFile | undefined;
  /** A file's named value imports: local name to the file and the name it exports. */
  importOf: (file: string) => ReadonlyMap<string, ModuleName>;
  /** A file's namespace imports: local name to file. */
  namespaceOf: (file: string) => ReadonlyMap<string, string>;
  /** A file's `export … from` targets, in source order. */
  reexportOf: (file: string) => readonly Reexport[];
  /**
   * Where `file`'s export `name` is declared: the file itself where `declares`
   * says so, else every declaration its `export … from` targets lead to, in
   * order. A cycle leads nowhere. `lists` also follows a file's own export
   * lists: `export { remove as removeFirm }`, and a name the file imports and
   * then exports.
   */
  exportOf: (file: string, name: string, declares: (file: string, name: string) => boolean, lists?: boolean) => ModuleName[];
  /** A file's module-level string constants. */
  constants: (file: string) => ReadonlyMap<string, string>;
  /** The string `expression` stands for in `file`: a module-level string constant there, or one it imports by name. */
  constantOf: (file: string, expression: string) => string | undefined;
  /** Every `define` call, by file in the order the files came and in source order within one. */
  defineBlocks: readonly { file: string; call: ts.CallExpression }[];
}

/** A file parsed by its extension: `.tsx` and `.jsx` as such, another `.ts`, `.mts` or `.cts` as TypeScript, the rest as JavaScript. */
export function parseSource(path: string, text: string): ts.SourceFile {
  const kind =
    /\.[cm]?ts$/.test(path) ? ts.ScriptKind.TS
    : /\.tsx$/.test(path) ? ts.ScriptKind.TSX
    : /\.jsx$/.test(path) ? ts.ScriptKind.JSX
    : ts.ScriptKind.JS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
}

/** The file of `files` a relative specifier in `from` names — a `.js`, `.mjs` or `.cjs` specifier standing for its TypeScript source, or for itself where the files are shipped JavaScript — or `null`. */
export function resolveImport(files: ReadonlyMap<string, string>, from: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = posix.join(posix.dirname(from), specifier);
  const bare = base.replace(/\.[cm]?jsx?$/, "");
  return (
    [`${bare}.ts`, `${bare}.tsx`, `${bare}.mts`, `${bare}.cts`, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`, base, `${base}.js`, `${base}/index.js`].find((path) =>
      files.has(path),
    ) ?? null
  );
}

/** `define({...})` or `<registry>.define({...})`. */
export function isDefineCall(node: ts.Node | undefined): node is ts.CallExpression {
  if (node === undefined || !ts.isCallExpression(node)) return false;
  const callee = node.expression;
  const named =
    ts.isIdentifier(callee) ? callee.text
    : ts.isPropertyAccessExpression(callee) ? callee.name.text
    : undefined;
  const first = node.arguments[0];
  return named === "define" && node.arguments.length === 1 && first !== undefined && ts.isObjectLiteralExpression(first);
}

interface ModuleFacts {
  source: ts.SourceFile;
  imports: Map<string, ModuleName>;
  namespaces: Map<string, string>;
  reexports: Reexport[];
  /** `export { local as exported }` with no `from`: exported name to local name. */
  lists: Map<string, string>;
  constants: Map<string, string>;
}

/** The graph of `files`, each parsed once. */
export function moduleGraph(files: ReadonlyMap<string, string>): ModuleGraph {
  const modules = new Map<string, ModuleFacts>();
  const defineBlocks: { file: string; call: ts.CallExpression }[] = [];
  for (const [file, text] of files) {
    const facts: ModuleFacts = { source: parseSource(file, text), imports: new Map(), namespaces: new Map(), reexports: [], lists: new Map(), constants: new Map() };
    modules.set(file, facts);
    for (const statement of facts.source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const target = resolveImport(files, file, statement.moduleSpecifier.text);
        const bindings = statement.importClause?.namedBindings;
        if (target === null || bindings === undefined || statement.importClause?.isTypeOnly === true) continue;
        if (ts.isNamespaceImport(bindings)) facts.namespaces.set(bindings.name.text, target);
        else {
          for (const element of bindings.elements) {
            if (!element.isTypeOnly) facts.imports.set(element.name.text, [target, (element.propertyName ?? element.name).text]);
          }
        }
      } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)) {
        const target = resolveImport(files, file, statement.moduleSpecifier.text);
        if (target === null) continue;
        if (statement.exportClause === undefined) facts.reexports.push([target, "*", "*"]);
        else if (ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) facts.reexports.push([target, element.name.text, (element.propertyName ?? element.name).text]);
        }
      } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (!element.isTypeOnly) facts.lists.set(element.name.text, (element.propertyName ?? element.name).text);
        }
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined && ts.isStringLiteralLike(declaration.initializer)) {
            facts.constants.set(declaration.name.text, declaration.initializer.text);
          }
        }
      }
    }
    const find = (node: ts.Node): void => {
      if (isDefineCall(node)) defineBlocks.push({ file, call: node });
      ts.forEachChild(node, find);
    };
    find(facts.source);
  }

  const none = new Map<never, never>();
  const exportOf = (file: string, name: string, declares: (file: string, name: string) => boolean, lists: boolean, seen = new Set<string>()): ModuleName[] => {
    const key = `${file}#${name}`;
    if (seen.has(key)) return [];
    seen.add(key);
    if (declares(file, name)) return [[file, name]];
    const out: ModuleName[] = [];
    const listed = lists ? modules.get(file)?.lists.get(name) : undefined;
    if (listed !== undefined) {
      const imported = modules.get(file)?.imports.get(listed);
      if (declares(file, listed)) out.push([file, listed]);
      else if (imported !== undefined) out.push(...exportOf(imported[0], imported[1], declares, lists, seen));
    }
    for (const [target, exported, local] of modules.get(file)?.reexports ?? []) {
      if (exported === "*") out.push(...exportOf(target, name, declares, lists, seen));
      else if (exported === name) out.push(...exportOf(target, local, declares, lists, seen));
    }
    return out;
  };

  return {
    files,
    source: (file) => modules.get(file)?.source,
    importOf: (file) => modules.get(file)?.imports ?? none,
    namespaceOf: (file) => modules.get(file)?.namespaces ?? none,
    reexportOf: (file) => modules.get(file)?.reexports ?? [],
    exportOf: (file, name, declares, lists = false) => exportOf(file, name, declares, lists),
    constants: (file) => modules.get(file)?.constants ?? none,
    constantOf: (file, expression) => {
      const own = modules.get(file);
      const imported = own?.imports.get(expression);
      return own?.constants.get(expression) ?? (imported === undefined ? undefined : modules.get(imported[0])?.constants.get(imported[1]));
    },
    defineBlocks,
  };
}
