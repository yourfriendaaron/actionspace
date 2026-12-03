/**
 * The verifier-only clauses of `no-identity-sdk-outside-kernel`: in an app
 * other than the kernel, outside its tests, the library verifier
 * (`createKernelVerifier`, `packages/capability/src/jwt.ts`) is the one way to
 * a context. Each clause closes a way around it:
 *
 * - **A second verifier** (`JWT-06`): a value import from a token library
 *   outside a connectors directory, which verifies a vendor's token
 *   (`tokenUtilities` names the exports that neither sign nor verify); a
 *   `KernelVerifier` this file builds itself, as an object, a class or a
 *   function's result, whatever its annotation.
 * - **`authenticate`** (`JWT-06`, `SEC-10`): a surface's `authenticate`
 *   property, and every function declared or exported under that name,
 *   returns only what `verify()` returned from a call inside its own body, so
 *   it runs per call. A helper in the same file is read through; a branch may
 *   throw or return a refusal that never returns. The library's web session
 *   (`IDN-09b`) is read through too: `session.authenticate(c, fn)` on a
 *   session bound to `createWebSession(...)` or a parameter typed
 *   `WebSession` returns what `fn` returned, so `fn`, a function this file
 *   writes, must return its own `verify()`. A memo, a value verified
 *   outside the function, and anything this file cannot read are refused. An
 *   `authenticate` or a verifier imported from the same app passes at the use
 *   site because this rule reads its defining file: the import must carry the
 *   name `authenticate` or one of `verifierExports`.
 * - **A cast** (`AUTHZ-01`): to the context type itself (or a `Promise`,
 *   `Readonly`, array or union of it); as the value of a context-typed
 *   binding, the return of a context-returning function, the `ctx` handed to
 *   a mount, or the context handed to the library's `invoke`; a type
 *   predicate, overload or `declare` that yields a context from none; a write
 *   to a verified context or to a verifier's `verify`.
 * - **Test and bootstrap code in a request path** (`AUTHZ-01`): the capability
 *   package's testing entry, `buildAuthzContext` by name, a value from a test
 *   file, and the operator entry under `src/surfaces/`.
 *
 * Trusted, not checked: the `KernelVerifier` annotation on a value this file
 * did not construct (a parameter, a member, an import from the same app), and
 * the two import names above.
 *
 * The library's own tests prove the refusals this keeps an app on, in
 * `packages/capability/test/`: `jwt.test.ts`, `jwt-strictness.test.ts`,
 * `auth-failure-logging.test.ts` and `test-tokens.test.ts` for the verifier
 * (`JWT-03a`, `JWT-04a`, `JWT-05a`, `JWT-06`, `JWT-07a`),
 * `surface-logging.test.ts` for the 401 at a surface's edge (`SEC-10`),
 * `context.test.ts` for the frozen context (`AUTHZ-01`), and
 * `pipeline.test.ts` for the token id on the audit row (`SEC-15`).
 *
 * Not caught: a value typed `any` (a JSON parse, an untyped framework
 * variable) used as a context or a verifier; a cast to a type that holds a
 * context (`Session { ctx }`, `Parameters<Invoke>[2]`) more than one binding
 * from where it is used; a generic's type argument; an `authenticate` set
 * through a computed key or `Object.defineProperty`; a token library not
 * listed, or `node:crypto`; a `verify()` on a token that is not the
 * request's; the context `mountMcp` and `runJob` take, which is verified
 * once and not per request (`MCP-06a`, `SEC-10a`); the operator context
 * outside `src/surfaces/`; a parallel context type of the app's own
 * (`AUTHZ-01a`); the kernel (`JWT-06a`); a file an `authenticateExempt`
 * entry names. A verifier or an `authenticate` imported through a path
 * alias reads as another package's and is refused.
 */

import { ASTUtils } from "@typescript-eslint/utils";
import type { JSONSchema, TSESLint, TSESTree } from "@typescript-eslint/utils";
import type { ImportSite } from "./imports.js";
import { valueNames } from "./imports.js";
import { calleeOf, childrenOf, keyOf, memberOf } from "./ast.js";
import { classifyFile, classifyPath, layoutOf, layoutSetting, located, matchesFile, rulePath } from "./layout.js";
import { globToRegExp, importTarget, matchesAny, posixPath } from "./paths.js";
import { cite } from "../cite.js";

export interface VerifierOnlyOptions {
  /**
   * What a test is comes from the layout (`classify`). These four replace it
   * for this rule alone, unset ones taking `LEGACY_TESTS`.
   * Outside `src/`: paths, below the app, where a test may build its own context.
   */
  tests?: string[];
  /** Anywhere: file names of tests. */
  testFiles?: string[];
  /** Inside `src/`: directory names of tests, except at `src/<layer>/<domain>`. */
  testDirectories?: string[];
  layers?: string[];
  contextTypes: string[];
  /** The capability package and its subpaths. */
  library: string[];
  testingEntries: string[];
  operatorEntries: string[];
  verifierModules: string[];
  /** Token-library exports that neither sign nor verify. */
  tokenUtilities: string[];
  invokers: string[];
  mounts: string[];
  /** The names an app exports a verifier under; each such export is held to the verifier rules. */
  verifierExports: string[];
  /** Replaces the layout's surface layer for this rule. */
  surfaces?: string[];
  /** Where a property named `authenticate` is a sign-in helper's or a vendor client's, unless handed to a mount: the layout's `ui` and connector layers unless set. */
  notSurfaces?: string[];
  /** A file whose `authenticate` is not a surface's, with the reason; a blank reason exempts nothing. */
  authenticateExempt: { file: string; reason: string }[];
}

const LEGACY_TESTS = {
  tests: ["test/**", "tests/**", "__tests__/**", "__mocks__/**", "e2e/**", "**/*.setup.*"],
  testFiles: ["**/*.test.*", "**/*.spec.*"],
  testDirectories: ["test", "tests", "__tests__", "__mocks__"],
  layers: ["capabilities", "domain", "db", "connectors", "jobs"],
};

export const VERIFIER_ONLY_DEFAULTS: VerifierOnlyOptions = {
  contextTypes: ["AuthzContext", "OperatorContext"],
  library: ["@yourfriendaaron/capability", "@yourfriendaaron/capability/**"],
  testingEntries: ["@yourfriendaaron/capability/testing"],
  operatorEntries: ["@yourfriendaaron/capability/operator"],
  verifierModules: ["@yourfriendaaron/capability/jwt"],
  tokenUtilities: ["base64url", "errors"],
  invokers: ["invoke"],
  mounts: ["mountRest", "mountMcp", "runCli", "runJob"],
  verifierExports: ["verifier", "kernelVerifier"],
  authenticateExempt: [],
};

const strings: JSONSchema.JSONSchema4 = { type: "array", items: { type: "string" } };
export const VERIFIER_ONLY_SCHEMA: JSONSchema.JSONSchema4 = {
  type: "object",
  properties: {
    tests: strings,
    testFiles: strings,
    testDirectories: strings,
    layers: strings,
    contextTypes: strings,
    library: strings,
    testingEntries: strings,
    operatorEntries: strings,
    verifierModules: strings,
    tokenUtilities: strings,
    invokers: strings,
    mounts: strings,
    verifierExports: strings,
    surfaces: strings,
    notSurfaces: strings,
    authenticateExempt: {
      type: "array",
      items: {
        type: "object",
        properties: { file: { type: "string" }, reason: { type: "string" } },
        required: ["file", "reason"],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

/** The verifier clauses split from `JWT-03`, `JWT-04`, `JWT-05` and `JWT-07` are the library verifier's; this keeps an app on it. */
export const VERIFIER_ONLY_ENFORCES = [
  "JWT-03a", "JWT-04a", "JWT-05a", "JWT-06", "JWT-07a", "AUTHZ-01", "SEC-10", "SEC-15",
] as const;

const VERIFIER = "createKernelVerifier from @yourfriendaaron/capability/jwt";
export const VERIFIER_ONLY_MESSAGES = {
  verifierOutsideLibrary:
    `'{{source}}' is a token library ({{names}}). Outside the kernel an app verifies a token only with ${VERIFIER}, which checks every claim: ${cite("JWT-06")}.`,
  verifierBuiltHere:
    `{{what}} is a verifier this file builds itself. The one verifier is what ${VERIFIER} returns: ${cite("JWT-06")}.`,
  authenticateUnverified:
    `{{why}} 'authenticate' returns only what verify() returned from a call inside its own body, on a verifier bound to createKernelVerifier(...) or typed KernelVerifier (${VERIFIER}); one shared across files is imported from this app under the name 'authenticate': ${cite("JWT-06")}.`,
  exemptWithoutReason:
    `The 'authenticateExempt' entry for '{{file}}' gives no reason, so it exempts nothing: ${cite("JWT-06")}.`,
  contextCast:
    `This {{how}} '{{type}}'. Only the library verifier builds a context, from a verified token: ${cite("AUTHZ-01")}.`,
  castIntoContext:
    `This cast becomes {{where}}. Pass the context the library verifier returned, uncast: ${cite("AUTHZ-01")}.`,
  contextWritten:
    `This writes to {{what}}. A context is what the verifier returned, unchanged: ${cite("AUTHZ-01")}.`,
  testingEntryInSource:
    `'{{source}}' builds a context without a token and is for tests only. Shipping code takes its context from the library verifier and its types from the package root: ${cite("AUTHZ-01")}.`,
  testCodeInSource:
    `'{{source}}' is test code imported into shipping source. A test may build a context without a token; shipping code may not: ${cite("AUTHZ-01")}.`,
  operatorInSurface:
    `'{{source}}' builds the operator context, which carries no token. A surface's context comes from the request's verified token; the operator entry is for a composition root: ${cite("AUTHZ-01")}.`,
} as const;
export type VerifierOnlyMessageIds = keyof typeof VERIFIER_ONLY_MESSAGES;

const BUILDERS = ["buildAuthzContext"];
const OPERATOR_BUILDERS = ["operatorContext", "buildOperatorContext"];
const WRAPPERS = ["Promise", "PromiseLike", "Readonly", "Awaited"];

type Context = Readonly<TSESLint.RuleContext<string, readonly unknown[]>>;
type FunctionNode = TSESTree.ArrowFunctionExpression | TSESTree.FunctionExpression | TSESTree.FunctionDeclaration;
type Variable = TSESLint.Scope.Variable;

export interface VerifierOnlyClauses {
  /** Every import site, type-only included. */
  onImport(site: ImportSite): void;
  /** A token library's import, with the value names that are not signers; `undefined` is the whole module, which the signer clause reports. */
  onTokenLibrary(site: ImportSite, names: readonly string[] | undefined): void;
  visitors: TSESLint.RuleListener;
}

const NONE: VerifierOnlyClauses = { onImport: () => undefined, onTokenLibrary: () => undefined, visitors: {} };

/** The path's app root (the layout's apps directory through an app) and the rest; a directory above the repository never reads as a test tree. */
function splitApp(path: string, apps: string): { root: string; rest: string } {
  const posix = posixPath(path);
  const app = new RegExp(`(?:^|/)${apps.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^/]+/`);
  const match = app.exec(posix);
  if (match === null) return { root: "", rest: posix };
  const end = match.index + match[0].length;
  return { root: posix.slice(0, end), rest: posix.slice(end) };
}

function isFunction(node: TSESTree.Node | null | undefined): node is FunctionNode {
  return (
    node?.type === "ArrowFunctionExpression" || node?.type === "FunctionExpression" || node?.type === "FunctionDeclaration"
  );
}

export function verifierOnlyClauses(
  context: Context,
  given: Partial<VerifierOnlyOptions> | undefined,
  inConnector: boolean,
): VerifierOnlyClauses {
  const options = { ...VERIFIER_ONLY_DEFAULTS, ...given };

  const legacy =
    options.tests !== undefined || options.testFiles !== undefined || options.testDirectories !== undefined || options.layers !== undefined
      ? { ...LEGACY_TESTS, ...given }
      : undefined;
  /** A test by its file name anywhere; by its directory outside `src/`, and inside it unless the directory is a domain's. */
  const apps = layoutOf(layoutSetting(context)).apps;
  const isTest = (path: string): boolean => {
    if (legacy === undefined) return classifyPath(context, path).isTest;
    const { rest } = splitApp(rulePath(context, path), apps);
    if (matchesAny(rest, legacy.testFiles)) return true;
    const directories = rest.split("/").slice(0, -1);
    if (directories[0] !== "src") return legacy.tests.some((glob) => globToRegExp(glob).test(rest));
    return directories.some(
      (name, index) =>
        index > 0 && legacy.testDirectories.includes(name) && !(index === 2 && legacy.layers.includes(directories[1] ?? "")),
    );
  };
  if (isTest(context.filename)) return NONE;
  /** A sign-in helper's or a vendor client's ground. */
  const isAside = (path: string): boolean => {
    const layer = classifyPath(context, path).layer;
    return located(context, options.notSurfaces, layer === "ui" || layer === "connector", path);
  };

  const source = context.sourceCode;
  const app = classifyFile(context).app;
  const report = (node: TSESTree.Node, messageId: VerifierOnlyMessageIds, data: Record<string, string>): void =>
    context.report({ node, messageId, data });
  const names = (globs: readonly string[], specifier: string): boolean =>
    globs.some((glob) => globToRegExp(glob).test(specifier));
  const children = (node: TSESTree.Node): TSESTree.Node[] => childrenOf(node, source.visitorKeys);
  const within = (node: TSESTree.Node, outer: TSESTree.Node): boolean =>
    node.range[0] >= outer.range[0] && node.range[1] <= outer.range[1];

  const isCast = (node: TSESTree.Node): node is TSESTree.TSAsExpression | TSESTree.TSTypeAssertion =>
    (node.type === "TSAsExpression" || node.type === "TSTypeAssertion") &&
    !(node.typeAnnotation.type === "TSTypeReference" && node.typeAnnotation.typeName.type === "Identifier" && node.typeAnnotation.typeName.name === "const");
  /** Through what changes no value and asserts nothing. */
  const unwrap = (node: TSESTree.Node): TSESTree.Node => {
    let at = node;
    for (;;) {
      if (at.type === "AwaitExpression") at = at.argument;
      else if (at.type === "TSNonNullExpression" || at.type === "TSSatisfiesExpression") at = at.expression;
      else return at;
    }
  };
  /** Through casts too: the thing a write lands on. */
  const bare = (node: TSESTree.Node): TSESTree.Node => {
    let at = unwrap(node);
    while (at.type === "TSAsExpression" || at.type === "TSTypeAssertion") at = unwrap(at.expression);
    return at;
  };

  // ── Bindings and imports ──────────────────────────────────────────────────

  const variableOf = (id: TSESTree.Identifier): Variable | undefined =>
    ASTUtils.findVariable(source.getScope(id), id.name) ?? undefined;
  const definitionOf = (id: TSESTree.Identifier): TSESLint.Scope.Definition | undefined => {
    const variable = variableOf(id);
    return variable?.defs.length === 1 ? variable.defs[0] : undefined;
  };

  /** Where a specifier leads: the library, another package, this app's source, its tests, its `notSurfaces`, or outside the app. */
  const zone = (specifier: string): "library" | "package" | "app" | "test" | "aside" | "outside" => {
    if (!specifier.startsWith(".")) return names(options.library, specifier) ? "library" : "package";
    const target = importTarget(context.filename, specifier);
    if (app === undefined || classifyPath(context, target).app !== app) return "outside";
    if (isTest(target)) return "test";
    return isAside(target) ? "aside" : "app";
  };

  /** The module and exported name a binding is imported as. */
  const imported = (id: TSESTree.Identifier): { from: string; name: string | undefined } | undefined => {
    const definition = definitionOf(id);
    if (definition?.type !== "ImportBinding" || definition.parent.type !== "ImportDeclaration") return undefined;
    const from = definition.parent.source.value;
    if (definition.node.type !== "ImportSpecifier") return { from, name: undefined };
    const original = definition.node.imported;
    return { from, name: original.type === "Identifier" ? original.name : original.value };
  };

  const importsVerifier = (id: TSESTree.Identifier, name: string): boolean => {
    const binding = imported(id);
    return binding?.name === name && names(options.verifierModules, binding.from);
  };
  const namespaceOfVerifier = (id: TSESTree.Identifier): boolean => {
    const definition = definitionOf(id);
    return (
      definition?.type === "ImportBinding" &&
      definition.node.type === "ImportNamespaceSpecifier" &&
      definition.parent.type === "ImportDeclaration" &&
      names(options.verifierModules, definition.parent.source.value)
    );
  };

  /**
   * Every value the variable is ever given, or `undefined` when one of them is
   * not an expression this file writes (a loop binding, a destructuring).
   */
  const valuesOf = (variable: Variable): TSESTree.Node[] | undefined => {
    if (variable.defs.length !== 1 || variable.defs[0]?.type !== "Variable") return undefined;
    if (variable.defs[0].node.id.type !== "Identifier") return undefined;
    const written = variable.references.filter((reference) => reference.isWrite());
    const plain = written.every(({ identifier, writeExpr }) => {
      const parent = identifier.parent;
      if (!writeExpr) return false;
      if (parent.type === "VariableDeclarator") return parent.id === identifier && parent.init === writeExpr;
      return parent.type === "AssignmentExpression" && ["=", "??=", "||="].includes(parent.operator) && parent.left === identifier;
    });
    return plain ? written.map((reference) => reference.writeExpr as TSESTree.Node) : undefined;
  };

  /** The values a function returns, outside any function nested in it. */
  const returned = (fn: FunctionNode): (TSESTree.Node | null)[] => {
    if (fn.body.type !== "BlockStatement") return [fn.body];
    const out: (TSESTree.Node | null)[] = [];
    const walk = (node: TSESTree.Node): void => {
      if (isFunction(node)) return;
      if (node.type === "ReturnStatement") out.push(node.argument);
      else children(node).forEach(walk);
    };
    children(fn.body).forEach(walk);
    return out;
  };

  /** The function a value is, when this file writes it and never rebinds it. */
  const functionOf = (value: TSESTree.Node): FunctionNode | undefined => {
    if (isFunction(value)) return value;
    if (value.type !== "Identifier") return undefined;
    const variable = variableOf(value);
    const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
    if (variable === undefined || definition === undefined) return undefined;
    if (definition.type === "FunctionName" && isFunction(definition.node)) {
      return variable.references.some((reference) => reference.isWrite()) ? undefined : definition.node;
    }
    const values = valuesOf(variable);
    return values?.length === 1 && isFunction(values[0]) ? values[0] : undefined;
  };

  // ── Declared types, as far as this file writes them ───────────────────────

  const declared = new Map<string, TSESTree.TSTypeAliasDeclaration | TSESTree.TSInterfaceDeclaration>();

  const memberType = (type: TSESTree.Node | undefined, name: string, depth = 0): TSESTree.TypeNode | undefined => {
    if (type === undefined || depth > 4) return undefined;
    if (type.type === "TSTypeLiteral" || type.type === "TSInterfaceBody") {
      const members = type.type === "TSTypeLiteral" ? type.members : type.body;
      for (const member of members) {
        if (member.type === "TSPropertySignature" && keyOf(member) === name) return member.typeAnnotation?.typeAnnotation;
      }
      return undefined;
    }
    if (type.type === "TSIntersectionType") {
      for (const part of type.types) {
        const found = memberType(part, name, depth + 1);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (type.type !== "TSTypeReference" || type.typeName.type !== "Identifier") return undefined;
    if (type.typeName.name === "Readonly") return memberType(type.typeArguments?.params[0], name, depth + 1);
    const declaration = declared.get(type.typeName.name);
    if (declaration === undefined) return undefined;
    return memberType(declaration.type === "TSInterfaceDeclaration" ? declaration.body : declaration.typeAnnotation, name, depth + 1);
  };

  /** A class member's annotation, from its property or its constructor's parameter property. */
  const classMember = (
    at: TSESTree.Node,
    name: string,
  ): { type: TSESTree.TypeNode | undefined; values: TSESTree.Node[] } | undefined => {
    let body: TSESTree.Node | undefined = at;
    while (body !== undefined && body.type !== "ClassBody") body = body.parent;
    if (body === undefined) return undefined;
    let type: TSESTree.TypeNode | undefined;
    let found = false;
    const values: TSESTree.Node[] = [];
    for (const member of body.body) {
      if (member.type === "PropertyDefinition" && keyOf(member) === name) {
        found = true;
        type = member.typeAnnotation?.typeAnnotation;
        if (member.value !== null) values.push(member.value);
      }
      if (member.type !== "MethodDefinition" || member.kind !== "constructor") continue;
      for (const parameter of member.value.params) {
        if (parameter.type !== "TSParameterProperty") continue;
        const inner = parameter.parameter.type === "AssignmentPattern" ? parameter.parameter.left : parameter.parameter;
        if (inner.type === "Identifier" && inner.name === name) {
          found = true;
          type = inner.typeAnnotation?.typeAnnotation;
        }
      }
    }
    const walk = (node: TSESTree.Node): void => {
      if (
        node.type === "AssignmentExpression" &&
        node.left.type === "MemberExpression" &&
        node.left.object.type === "ThisExpression" &&
        memberOf(node.left) === name
      ) {
        values.push(node.right);
      }
      children(node).forEach(walk);
    };
    walk(body);
    return found ? { type, values } : undefined;
  };

  /** The annotation a binding was declared with, through a destructuring of something annotated. */
  const annotationOf = (id: TSESTree.Identifier): TSESTree.TypeNode | undefined => {
    const definition = definitionOf(id);
    if (definition?.type !== "Parameter" && definition?.type !== "Variable") return undefined;
    const name = definition.name;
    if (name.type !== "Identifier") return undefined;
    if (name.typeAnnotation !== undefined) return name.typeAnnotation.typeAnnotation;
    const holder = name.parent.type === "AssignmentPattern" ? name.parent : name;
    const property = holder.parent;
    if (property.type !== "Property" || property.value !== holder || property.parent.type !== "ObjectPattern") return undefined;
    const pattern = property.parent;
    const key = keyOf(property);
    if (key === undefined) return undefined;
    if (pattern.typeAnnotation !== undefined) return memberType(pattern.typeAnnotation.typeAnnotation, key);
    const declarator = pattern.parent;
    return declarator.type === "VariableDeclarator" && declarator.init !== null ? memberType(typeOf(declarator.init), key) : undefined;
  };

  const typeOf = (node: TSESTree.Node): TSESTree.TypeNode | undefined => {
    const at = unwrap(node);
    if (at.type === "Identifier") return annotationOf(at);
    if (at.type !== "MemberExpression") return undefined;
    const name = memberOf(at);
    if (name === undefined) return undefined;
    if (at.object.type === "ThisExpression") return classMember(at, name)?.type;
    return memberType(typeOf(at.object), name);
  };

  // ── The one verifier (`JWT-06`) ───────────────────────────────────────────

  const isVerifierType = (type: TSESTree.Node | undefined): boolean => {
    if (type?.type === "TSUnionType") {
      const rest = type.types.filter((part) => part.type !== "TSUndefinedKeyword" && part.type !== "TSNullKeyword");
      return rest.length > 0 && rest.every(isVerifierType);
    }
    if (type?.type !== "TSTypeReference") return false;
    const name = type.typeName;
    if (name.type === "Identifier") return importsVerifier(name, "KernelVerifier");
    return (
      name.type === "TSQualifiedName" &&
      name.left.type === "Identifier" &&
      name.right.name === "KernelVerifier" &&
      namespaceOfVerifier(name.left)
    );
  };

  const isFactoryCall = (node: TSESTree.Node): boolean => {
    if (node.type !== "CallExpression") return false;
    const callee = node.callee;
    if (callee.type === "Identifier") return importsVerifier(callee, "createKernelVerifier");
    return (
      callee.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      memberOf(callee) === "createKernelVerifier" &&
      namespaceOfVerifier(callee.object)
    );
  };

  /** The factory's result, or something this file did not construct: a parameter, a member, an import from the same app. */
  const trusted = (node: TSESTree.Node, seen = new Set<TSESTree.Node>()): boolean => {
    const at = unwrap(node);
    if (seen.has(at)) return false;
    seen.add(at);
    if (isFactoryCall(at)) return true;
    if (at.type === "ThisExpression") return true;
    if (at.type === "MemberExpression") return trusted(at.object, seen);
    if (at.type === "LogicalExpression") return trusted(at.left, seen) && trusted(at.right, seen);
    if (at.type === "ConditionalExpression") return trusted(at.consequent, seen) && trusted(at.alternate, seen);
    if (at.type === "AssignmentExpression") return trusted(at.right, seen);
    if (at.type === "CallExpression") {
      const callee = at.callee;
      if (callee.type === "MemberExpression") return trusted(callee.object, seen);
      if (callee.type !== "Identifier") return false;
      const kind = definitionOf(callee)?.type;
      return kind === "Parameter" || (kind === "ImportBinding" && zone(imported(callee)?.from ?? "") === "app");
    }
    if (at.type !== "Identifier") return false;
    const variable = variableOf(at);
    const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
    if (variable === undefined || definition === undefined) return false;
    if (definition.type === "Parameter") return true;
    if (definition.type === "ImportBinding") return zone(imported(at)?.from ?? "") === "app";
    const values = valuesOf(variable);
    return values !== undefined && values.every((value) => trusted(value, seen));
  };

  const isVerifier = (node: TSESTree.Node, seen = new Set<TSESTree.Node>()): boolean => {
    const at = unwrap(node);
    if (seen.has(at)) return false;
    seen.add(at);
    if (isFactoryCall(at)) return true;
    if (at.type === "AssignmentExpression") {
      return ["=", "??=", "||="].includes(at.operator) && isVerifier(at.left, seen) && trusted(at.right);
    }
    if (at.type === "LogicalExpression") return isVerifier(at.left, seen) && isVerifier(at.right, seen);
    if (at.type === "ConditionalExpression") return isVerifier(at.consequent, seen) && isVerifier(at.alternate, seen);
    if (at.type === "CallExpression") {
      // A getter this file writes, typed as the library's and returning nothing built here.
      const fn = at.callee.type === "Identifier" ? functionOf(at.callee) : undefined;
      return fn !== undefined && isVerifierType(fn.returnType?.typeAnnotation) && returned(fn).every((value) => value !== null && trusted(value));
    }
    if (at.type === "MemberExpression") {
      const name = memberOf(at);
      if (name === undefined) return false;
      if (at.object.type === "ThisExpression") {
        const member = classMember(at, name);
        return member !== undefined && isVerifierType(member.type) && member.values.every((value) => trusted(value));
      }
      return isVerifierType(typeOf(at)) && trusted(at);
    }
    if (at.type !== "Identifier") return false;
    const variable = variableOf(at);
    const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
    if (variable === undefined || definition === undefined) return false;
    if (definition.type === "ImportBinding") {
      const binding = imported(at);
      return binding?.name !== undefined && options.verifierExports.includes(binding.name) && zone(binding.from) === "app";
    }
    if (definition.type === "Parameter") return isVerifierType(annotationOf(at));
    if (definition.type === "Variable" && definition.node.id.type === "ObjectPattern") {
      // `const { verifier } = deps`, typed by what it is taken from.
      return definition.parent.kind === "const" && definition.node.init !== null && isVerifierType(annotationOf(at)) && trusted(definition.node.init);
    }
    const values = valuesOf(variable);
    if (values === undefined) return false;
    if (isVerifierType(annotationOf(at))) return values.every((value) => trusted(value));
    return values.length > 0 && values.every((value) => isVerifier(value, seen));
  };

  const isVerifyCall = (node: TSESTree.Node): boolean =>
    node.type === "CallExpression" && node.callee.type === "MemberExpression" && memberOf(node.callee) === "verify";
  /** `verify()` on the library's verifier, not a vendor's or a domain's method of the same name. */
  const isVerified = (node: TSESTree.Node): boolean => {
    const at = unwrap(node);
    return isVerifyCall(at) && isVerifier(((at as TSESTree.CallExpression).callee as TSESTree.MemberExpression).object);
  };

  // ── `authenticate` verifies inside itself, per call (`JWT-06`, `SEC-10`) ──

  const neverReturns = (fn: FunctionNode): boolean =>
    fn.returnType?.typeAnnotation.type === "TSNeverKeyword" || (fn.body.type === "BlockStatement" && returned(fn).length === 0);

  /** A name imported from the library (`createWebSession`, `WebSession`). */
  const importsLibrary = (id: TSESTree.Identifier, name: string): boolean => {
    const binding = imported(id);
    return binding?.name === name && names(options.library, binding.from);
  };
  const isWebSessionType = (type: TSESTree.Node | undefined): boolean =>
    type?.type === "TSTypeReference" && type.typeName.type === "Identifier" && importsLibrary(type.typeName, "WebSession");
  /**
   * The library's web session (`IDN-09b`): bound to `createWebSession(...)`
   * and never rebound, or a parameter or a parameter's member typed
   * `WebSession`, which this file did not construct.
   */
  const isWebSession = (node: TSESTree.Node): boolean => {
    const at = unwrap(node);
    if (at.type === "MemberExpression") return isWebSessionType(typeOf(at)) && trusted(at);
    if (at.type !== "Identifier") return false;
    const definition = definitionOf(at);
    if (definition?.type === "Parameter") return isWebSessionType(annotationOf(at));
    const variable = variableOf(at);
    const values = variable === undefined ? undefined : valuesOf(variable);
    return (
      values !== undefined &&
      values.length > 0 &&
      values.every((value) => {
        const call = unwrap(value);
        return call.type === "CallExpression" && call.callee.type === "Identifier" && importsLibrary(call.callee, "createWebSession");
      })
    );
  };

  /** Why `node` is not what a `verify()` inside `frame` returned, or `undefined` when it is. */
  const notVerified = (node: TSESTree.Node | null | undefined, frame: FunctionNode, seen: Set<TSESTree.Node>): string | undefined => {
    if (node === null || node === undefined) return "This returns nothing.";
    const at = unwrap(node);
    if (seen.has(at)) return "This value is defined by itself.";
    seen.add(at);
    if (isCast(at)) return "This returns a cast.";
    if (at.type === "ConditionalExpression") return notVerified(at.consequent, frame, seen) ?? notVerified(at.alternate, frame, seen);
    if (at.type === "LogicalExpression") {
      return "This returns a memo or a fallback, and nothing here shows the other value came from this verify(); verify on every call.";
    }
    if (at.type === "CallExpression") {
      if (!within(at, frame)) return "This verifies outside the function, once for every caller; verify inside it, on each call.";
      if (isVerifyCall(at)) {
        return isVerifier((at.callee as TSESTree.MemberExpression).object)
          ? undefined
          : "This verify() is not on a verifier this file can show is the library's.";
      }
      const callee = at.callee;
      if (callee.type === "MemberExpression" && callee.object.type === "Identifier" && callee.object.name === "Promise" && memberOf(callee) === "reject") {
        return undefined;
      }
      if (callee.type === "MemberExpression" && memberOf(callee) === "authenticate" && isWebSession(callee.object)) {
        // The web session returns what its verify function returned for the request's token, on each call.
        const verify = at.arguments[1];
        const fn = verify === undefined ? undefined : functionOf(verify);
        if (fn === undefined) return "This web session's verify function is not one this file writes, so nothing here shows it verifies.";
        for (const value of returned(fn)) {
          const why = notVerified(value, fn, seen);
          if (why !== undefined) return why;
        }
        return undefined;
      }
      const helper = callee.type === "Identifier" ? functionOf(callee) : undefined;
      if (helper === undefined) return "This returns a call this file cannot read.";
      if (neverReturns(helper)) return undefined;
      for (const value of returned(helper)) {
        const why = notVerified(value, helper, seen);
        if (why !== undefined) return why;
      }
      return undefined;
    }
    if (at.type === "Identifier") {
      const variable = variableOf(at);
      const definition = variable?.defs.length === 1 ? variable.defs[0] : undefined;
      const values = variable === undefined ? undefined : valuesOf(variable);
      if (definition === undefined || values === undefined || values.length === 0) {
        return `'${at.name}' is not a local this file assigns from verify().`;
      }
      if (!within(definition.name, frame)) {
        return `'${at.name}' is bound outside the function, so it is verified once for every caller; verify inside it, on each call.`;
      }
      for (const value of values) {
        const why = notVerified(value, frame, seen);
        if (why !== undefined) return why;
      }
      return undefined;
    }
    return "This returns a value that is not verify()'s.";
  };

  const exempt = options.authenticateExempt.some((entry) => entry.reason.trim() !== "" && matchesFile(context, [entry.file]));
  const aside = isAside(context.filename);
  const judged = new Set<TSESTree.Node | Variable>();

  const authenticate = (value: TSESTree.Node | null | undefined, at: TSESTree.Node): void => {
    if (exempt) return;
    const refuse = (why: string): void => report(at, "authenticateUnverified", { why });
    if (value === null || value === undefined) return refuse("This 'authenticate' has no value.");
    const fn = functionOf(value);
    if (fn === undefined) {
      const variable = value.type === "Identifier" ? variableOf(value) : undefined;
      if (variable !== undefined) {
        if (judged.has(variable)) return;
        judged.add(variable);
      }
      const binding = value.type === "Identifier" ? imported(value) : undefined;
      if (binding === undefined) return refuse("This 'authenticate' is not a function this file writes, so nothing here shows it verifies.");
      // Its defining file is linted under the same rule, by its name.
      if (binding.name === "authenticate" && zone(binding.from) === "app") return;
      return refuse(`This 'authenticate' is imported from '${binding.from}' as '${binding.name ?? "the whole module"}', which this rule does not read.`);
    }
    if (judged.has(fn)) return;
    judged.add(fn);
    for (const result of returned(fn)) {
      const why = notVerified(result, fn, new Set());
      if (why !== undefined) report(result ?? fn, "authenticateUnverified", { why });
    }
  };

  /** A value that is, or would be exported as, a verifier and is built in this file. */
  const builtHere = (value: TSESTree.Node | null | undefined, at: TSESTree.Node, what: string): void => {
    if (value !== null && value !== undefined && !trusted(value)) report(at, "verifierBuiltHere", { what });
  };

  const exportedAs = (node: TSESTree.Node): boolean =>
    node.parent?.type === "VariableDeclaration" && node.parent.parent.type === "ExportNamedDeclaration";

  // ── The context is never cast or rewritten (`AUTHZ-01`) ───────────────────

  /** The context types, their import aliases, and this file's aliases of one. */
  const contextNames = new Set(options.contextTypes);

  /** The context's name when the type is the context itself: bare, wrapped, in an array or as a member of a union. */
  const contextType = (type: TSESTree.Node | null | undefined, depth = 0): string | undefined => {
    if (type === null || type === undefined || depth > 6) return undefined;
    if (type.type === "TSTypeAnnotation") return contextType(type.typeAnnotation, depth);
    if (type.type === "TSUnionType" || type.type === "TSIntersectionType") {
      for (const part of type.types) {
        const found = contextType(part, depth + 1);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (type.type === "TSArrayType") return contextType(type.elementType, depth + 1);
    if (type.type === "TSTypeOperator") return contextType(type.typeAnnotation, depth + 1);
    if (type.type === "TSImportType") {
      const name = type.qualifier?.type === "Identifier" ? type.qualifier.name
        : type.qualifier?.type === "TSQualifiedName" ? type.qualifier.right.name
        : undefined;
      return name !== undefined && contextNames.has(name) ? name : undefined;
    }
    if (type.type === "TSTypeQuery") {
      if (type.exprName.type !== "Identifier") return undefined;
      const variable = variableOf(type.exprName);
      const values = variable === undefined ? undefined : valuesOf(variable);
      const verified = values !== undefined && values.length > 0 && values.every(isVerified);
      return contextType(annotationOf(type.exprName), depth + 1) !== undefined || verified ? `typeof ${type.exprName.name}` : undefined;
    }
    if (type.type !== "TSTypeReference") return undefined;
    const name = type.typeName.type === "Identifier" ? type.typeName.name
      : type.typeName.type === "TSQualifiedName" ? type.typeName.right.name
      : undefined;
    if (name === undefined) return undefined;
    if (contextNames.has(name)) return name;
    return WRAPPERS.includes(name) ? contextType(type.typeArguments?.params[0], depth + 1) : undefined;
  };

  const collectDeclarations = (program: TSESTree.Program): void => {
    const declarations = program.body.map((statement) =>
      (statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration") && statement.declaration
        ? statement.declaration
        : statement,
    );
    for (const node of declarations) {
      if (node.type === "TSTypeAliasDeclaration" || node.type === "TSInterfaceDeclaration") declared.set(node.id.name, node);
      if (node.type !== "ImportDeclaration") continue;
      for (const specifier of node.specifiers) {
        if (specifier.type !== "ImportSpecifier") continue;
        const original = specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;
        if (options.contextTypes.includes(original)) contextNames.add(specifier.local.name);
      }
    }
    // To a fixed point: an alias of an alias is the context too.
    for (let grew = true; grew; ) {
      grew = false;
      for (const node of declared.values()) {
        if (contextNames.has(node.id.name)) continue;
        const is = node.type === "TSTypeAliasDeclaration"
          ? contextType(node.typeAnnotation) !== undefined
          : node.extends.some((parent) => parent.expression.type === "Identifier" && contextNames.has(parent.expression.name));
        if (is) {
          contextNames.add(node.id.name);
          grew = true;
        }
      }
    }
    for (const entry of options.authenticateExempt) {
      if (entry.reason.trim() === "" && matchesFile(context, [entry.file])) {
        report(program, "exemptWithoutReason", { file: entry.file });
      }
    }
  };

  /** `undefined`, `null` and `[]` hold no context whatever they are cast to. */
  const holdsNothing = (node: TSESTree.Node): boolean => {
    const at = bare(node);
    return (
      (at.type === "Identifier" && at.name === "undefined") ||
      (at.type === "Literal" && at.value === null) ||
      (at.type === "ArrayExpression" && at.elements.length === 0)
    );
  };

  /** The cast a value is, on any branch, or one binding back. */
  const castIn = (node: TSESTree.Node | null | undefined, hops = 1): TSESTree.Node | undefined => {
    if (node === null || node === undefined) return undefined;
    const at = unwrap(node);
    if (isCast(at)) return holdsNothing(at) ? undefined : at;
    if (at.type === "ConditionalExpression") return castIn(at.consequent, hops) ?? castIn(at.alternate, hops);
    if (at.type === "LogicalExpression") return castIn(at.left, hops) ?? castIn(at.right, hops);
    if (at.type !== "Identifier" || hops === 0) return undefined;
    const variable = variableOf(at);
    const values = variable === undefined ? undefined : valuesOf(variable);
    for (const value of values ?? []) {
      const found = castIn(value, hops - 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  /** A cast that names the context is reported as that cast, once. */
  const castInto = (value: TSESTree.Node | null | undefined, where: string): void => {
    const cast = castIn(value);
    if (cast === undefined) return;
    if (contextType((cast as TSESTree.TSAsExpression).typeAnnotation) !== undefined || judged.has(cast)) return;
    judged.add(cast);
    report(cast, "castIntoContext", { where });
  };

  const refuseContext = (node: TSESTree.Node, type: TSESTree.Node | null | undefined, how: string): void => {
    const name = contextType(type);
    if (name !== undefined) report(node, "contextCast", { how, type: name });
  };

  const parameterType = (parameter: TSESTree.Parameter): TSESTree.Node | undefined => {
    const inner = parameter.type === "TSParameterProperty" ? parameter.parameter : parameter;
    const named = inner.type === "AssignmentPattern" ? inner.left : inner;
    return "typeAnnotation" in named ? named.typeAnnotation : undefined;
  };
  /** A function handed a context narrows or passes it on; it builds none. */
  const takesContext = (fn: { params: TSESTree.Parameter[] }, name?: string): boolean =>
    fn.params.some((parameter) => {
      const inner = parameter.type === "TSParameterProperty" ? parameter.parameter : parameter;
      const named = inner.type === "AssignmentPattern" ? inner.left : inner;
      if (name !== undefined && !(named.type === "Identifier" && named.name === name)) return false;
      return contextType(parameterType(parameter)) !== undefined;
    });

  /** Not a vendor client's or any other package's method that happens to be called `invoke`. */
  const libraryInvoke = (node: TSESTree.CallExpression): boolean => {
    const first = node.arguments[0];
    if (first === undefined || first.type === "Literal" || first.type === "TemplateLiteral") return false;
    let root: TSESTree.Node = node.callee;
    while (root.type === "MemberExpression") root = root.object;
    if (root.type !== "Identifier") return true;
    const foreign = (id: TSESTree.Identifier): boolean => {
      const binding = imported(id);
      return binding !== undefined && zone(binding.from) === "package";
    };
    if (foreign(root)) return false;
    const variable = variableOf(root);
    const values = variable === undefined ? undefined : valuesOf(variable);
    return !(values ?? []).some((value) => {
      const at = unwrap(value);
      if (at.type !== "NewExpression" && at.type !== "CallExpression") return false;
      let callee: TSESTree.Node = at.callee;
      while (callee.type === "MemberExpression") callee = callee.object;
      return callee.type === "Identifier" && foreign(callee);
    });
  };

  const calls = (node: TSESTree.CallExpression): void => {
    const name = calleeOf(node);
    if (name === undefined) return;
    if (options.invokers.includes(name) && node.arguments.length >= 3 && libraryInvoke(node)) {
      castInto(node.arguments[2], `the context handed to '${name}'`);
    }
    if (!options.mounts.includes(name)) return;
    for (const argument of node.arguments) {
      if (argument.type !== "ObjectExpression") continue;
      for (const property of argument.properties) {
        if (property.type === "Property" && keyOf(property) === "ctx") castInto(property.value, `the context handed to '${name}'`);
      }
    }
  };

  const returnsContext = (fn: FunctionNode): void => {
    if (contextType(fn.returnType) === undefined) return;
    for (const value of returned(fn)) castInto(value, "the return of a function that returns a context");
  };

  /** The binding a write lands in, when it is a verified context: `ctx.scopes = …`, `(ctx as any).token.jti = …`. */
  const written = (target: TSESTree.Node, node: TSESTree.Node): void => {
    if (target.type !== "MemberExpression") return;
    if (memberOf(target) === "verify" && isVerifier(bare(target.object))) {
      report(node, "contextWritten", { what: "a verifier's verify()" });
      return;
    }
    let root = bare(target.object);
    while (root.type === "MemberExpression") root = bare(root.object);
    if (root.type !== "Identifier") return;
    const variable = variableOf(root);
    const values = variable === undefined ? undefined : valuesOf(variable);
    const verified = values !== undefined && values.length > 0 && values.every(isVerified);
    if (verified || contextType(annotationOf(root)) !== undefined) report(node, "contextWritten", { what: `the context '${root.name}'` });
  };

  const inSurface = located(context, options.surfaces, classifyFile(context).layer === "surface");

  return {
    onImport({ source: specifier, node, typeOnly }) {
      if (names(options.testingEntries, specifier)) {
        report(node, "testingEntryInSource", { source: specifier });
        return;
      }
      if (typeOnly) return;
      const brought = valueNames(node);
      if (brought?.some((name) => BUILDERS.includes(name))) {
        report(node, "testingEntryInSource", { source: specifier });
        return;
      }
      const operator = names(options.operatorEntries, specifier) && brought?.length !== 0;
      if (inSurface && (operator || brought?.some((name) => OPERATOR_BUILDERS.includes(name)))) {
        report(node, "operatorInSurface", { source: specifier });
        return;
      }
      if (zone(specifier) === "test") report(node, "testCodeInSource", { source: specifier });
    },
    onTokenLibrary({ source: specifier, node }, brought) {
      if (inConnector) return;
      const verifying = brought?.filter((name) => !options.tokenUtilities.includes(name));
      if (verifying === undefined || verifying.length === 0) return;
      report(node, "verifierOutsideLibrary", { source: specifier, names: verifying.join(", ") });
    },
    visitors: {
      Program: collectDeclarations,

      // A cast, and what stands in for one.
      TSAsExpression: (node) => {
        if (!holdsNothing(node.expression)) refuseContext(node, node.typeAnnotation, "casts a value to");
      },
      TSTypeAssertion: (node) => {
        if (!holdsNothing(node.expression)) refuseContext(node, node.typeAnnotation, "casts a value to");
      },
      TSTypePredicate: (node) => {
        const fn = node.parent.parent;
        const name = node.parameterName.type === "Identifier" ? node.parameterName.name : undefined;
        if (fn !== undefined && "params" in fn && takesContext(fn as { params: TSESTree.Parameter[] }, name)) return;
        refuseContext(node, node.typeAnnotation, "asserts, unchecked, that a value is");
      },
      // An overload signature and a `declare` both promise a context no code builds.
      TSDeclareFunction: (node) => {
        if (!takesContext(node)) refuseContext(node, node.returnType, "declares, with no body, a function that returns");
      },
      "VariableDeclaration[declare=true] > VariableDeclarator": (node: TSESTree.VariableDeclarator) =>
        refuseContext(node, node.id.typeAnnotation, "declares, with no value, a"),
      VariableDeclarator: (node) => {
        if (node.id.type !== "Identifier") return;
        if (contextType(node.id.typeAnnotation) !== undefined) castInto(node.init, "the value of a context-typed binding");
        // A verifier is the factory's, whatever the annotation says.
        if (isVerifierType(node.id.typeAnnotation?.typeAnnotation)) builtHere(node.init, node, `'${node.id.name}'`);
        else if (!aside && exportedAs(node) && options.verifierExports.includes(node.id.name) && !isVerifier(node.id)) {
          report(node, "verifierBuiltHere", { what: `The export '${node.id.name}'` });
        }
        if (!aside && node.id.name === "authenticate" && node.init !== null) authenticate(node.id, node.id);
      },
      FunctionDeclaration: (node) => {
        returnsContext(node);
        if (isVerifierType(node.returnType?.typeAnnotation)) for (const value of returned(node)) builtHere(value, value ?? node, "This return");
        if (!aside && node.id?.name === "authenticate") authenticate(node, node.id);
      },
      FunctionExpression: (node) => {
        returnsContext(node);
        if (isVerifierType(node.returnType?.typeAnnotation)) for (const value of returned(node)) builtHere(value, value ?? node, "This return");
      },
      ArrowFunctionExpression: (node) => {
        returnsContext(node);
        if (isVerifierType(node.returnType?.typeAnnotation)) for (const value of returned(node)) builtHere(value, value ?? node, "This return");
      },
      "ClassDeclaration, ClassExpression": (node: TSESTree.ClassDeclaration | TSESTree.ClassExpression) => {
        // espree leaves `implements` undefined on a plain .js class; only the TypeScript parser sets it.
        const implemented = (node.implements ?? []).some(
          (heritage) => heritage.expression.type === "Identifier" && importsVerifier(heritage.expression, "KernelVerifier"),
        );
        if (implemented) report(node.id ?? node, "verifierBuiltHere", { what: "This class" });
      },
      ExportSpecifier: (node) => {
        if (aside || node.parent.type !== "ExportNamedDeclaration") return;
        const name = node.exported.type === "Identifier" ? node.exported.name : node.exported.value;
        const from = node.parent.source?.value;
        if (node.local.type !== "Identifier") return;
        if (name === "authenticate") {
          if (from === undefined) authenticate(node.local, node);
          else if (zone(from) !== "app" || node.local.name !== "authenticate") {
            report(node, "authenticateUnverified", { why: `This re-exports '${node.local.name}' from '${from}' as 'authenticate', which this rule does not read.` });
          }
        }
        if (!options.verifierExports.includes(name)) return;
        const held = from === undefined ? isVerifier(node.local) : zone(from) === "app" && options.verifierExports.includes(node.local.name);
        if (!held) report(node, "verifierBuiltHere", { what: `The export '${name}'` });
      },
      "CallExpression[arguments.length>=1]": calls,

      // A write to a verified context or to the verifier.
      AssignmentExpression: (node) => {
        written(node.left, node);
        if (node.left.type === "Identifier" && contextType(annotationOf(node.left)) !== undefined) {
          castInto(node.right, "the value of a context-typed binding");
        }
        if (!aside && node.left.type === "MemberExpression" && memberOf(node.left) === "authenticate") {
          authenticate(node.right, node.left);
        }
      },
      UpdateExpression: (node) => written(node.argument, node),
      "UnaryExpression[operator='delete']": (node: TSESTree.UnaryExpression) => written(node.argument, node),

      // The surface's `authenticate`, however the property is written.
      "ObjectExpression > Property": (node: TSESTree.Property) => {
        if (keyOf(node) !== "authenticate") return;
        const object = node.parent as TSESTree.ObjectExpression;
        const mounted =
          object.parent.type === "CallExpression" &&
          object.parent.arguments.includes(object) &&
          options.mounts.includes(calleeOf(object.parent) ?? "");
        if (!aside || mounted) authenticate(node.value, node.key);
      },
      PropertyDefinition: (node) => {
        if (!aside && keyOf(node) === "authenticate") authenticate(node.value, node.key);
      },
      MethodDefinition: (node) => {
        if (!aside && keyOf(node) === "authenticate") authenticate(node.value, node.key);
      },
    },
  };
}
