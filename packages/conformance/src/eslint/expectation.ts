/**
 * What a test's assertion compares: `expect(subject)…matcher(expected)`,
 * through `.not`, `.resolves` and `.rejects`, and the literal an expectation
 * is when it is one, read through a `const` binding in the file, a type
 * wrapper, `new Set([…])` and a trailing `.sort()`. The rules that refuse a
 * restated fact (`no-literal-manifest-facts`, `no-literal-registry-list`)
 * read both from here.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ASTUtils, type TSESLint, type TSESTree } from "@typescript-eslint/utils";
import { memberOf, nameOf, textOf, withoutTypeWrappers } from "./ast.js";

/** Test files: what a test runner collects, and the helpers beside them. */
export const TEST_FILES = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
];

const MODIFIERS = new Set(["not", "resolves", "rejects"]);

export interface Expectation {
  /** The matcher's name: `toBe`, `toEqual`, … */
  matcher: string;
  /** What `expect(…)` was handed. */
  subject: TSESTree.Node;
  /** The matcher's first argument. */
  expected: TSESTree.Node | undefined;
  /** `.not` sits in the chain. */
  negated: boolean;
}

/** `expect(subject).not.toEqual(expected)` read apart; `undefined` for any other call. */
export function expectationOf(call: TSESTree.CallExpression): Expectation | undefined {
  const callee = call.callee;
  if (callee.type !== "MemberExpression") return undefined;
  const matcher = memberOf(callee);
  if (matcher === undefined) return undefined;
  let object: TSESTree.Node = callee.object;
  let negated = false;
  while (object.type === "MemberExpression" && MODIFIERS.has(memberOf(object) ?? "")) {
    if (memberOf(object) === "not") negated = true;
    object = object.object;
  }
  // `expect(x)` and `expect(x, "message")`, never `expect.poll` or `expect.soft(x)`'s chain below it.
  if (object.type !== "CallExpression" || nameOf(object.callee) !== "expect" || object.callee.type !== "Identifier") return undefined;
  const subject = object.arguments[0];
  if (subject === undefined || subject.type === "SpreadElement") return undefined;
  const first = call.arguments[0];
  return { matcher, subject, expected: first?.type === "SpreadElement" ? undefined : first, negated };
}

/** The initialiser of the `const` an identifier names, once, in the file; `undefined` for anything else. */
function constInit(context: Readonly<TSESLint.RuleContext<string, readonly unknown[]>>, id: TSESTree.Identifier): TSESTree.Node | undefined {
  const variable = ASTUtils.findVariable(context.sourceCode.getScope(id), id.name);
  if (variable === null || variable.defs.length !== 1) return undefined;
  const def = variable.defs[0];
  if (def?.type !== "Variable" || def.parent.kind !== "const" || def.node.id.type !== "Identifier") return undefined;
  return def.node.init ?? undefined;
}

/**
 * The value `node` is when it is written in the file: a literal, an array
 * literal, `new Set([…])` or `[…].sort()`, directly or through a `const`.
 * The name the value was bound to comes back too.
 */
export function literalValue(
  context: Readonly<TSESLint.RuleContext<string, readonly unknown[]>>,
  node: TSESTree.Node | undefined,
): { value: TSESTree.Node; binding: string | undefined } | undefined {
  let current = withoutTypeWrappers(node);
  let binding: string | undefined;
  for (let hops = 0; current?.type === "Identifier" && hops < 4; hops += 1) {
    binding ??= current.name;
    current = withoutTypeWrappers(constInit(context, current));
  }
  if (current === undefined) return undefined;
  // `[…].sort()`, `[…].toSorted()`
  if (current.type === "CallExpression" && current.callee.type === "MemberExpression" && ["sort", "toSorted"].includes(memberOf(current.callee) ?? "")) {
    const inner = literalValue(context, current.callee.object);
    return inner === undefined ? undefined : { value: inner.value, binding: binding ?? inner.binding };
  }
  // `new Set([…])`
  if (current.type === "NewExpression" && nameOf(current.callee) === "Set") {
    const inner = literalValue(context, current.arguments[0]);
    return inner === undefined ? undefined : { value: inner.value, binding: binding ?? inner.binding };
  }
  if (current.type === "Literal" || current.type === "TemplateLiteral" || current.type === "ArrayExpression") return { value: current, binding };
  return undefined;
}

/** The static strings an array literal is made of, a tuple of strings flattened; `undefined` when any element is built at run time. */
export function staticStrings(node: TSESTree.Node): string[] | undefined {
  if (node.type !== "ArrayExpression") return undefined;
  const out: string[] = [];
  for (const element of node.elements) {
    const value = withoutTypeWrappers(element);
    const text = textOf(value);
    if (text !== undefined) {
      out.push(text);
      continue;
    }
    const inner = value === undefined ? undefined : staticStrings(value);
    if (inner === undefined) return undefined;
    out.push(inner.join(" "));
  }
  return out;
}

const packageNames = new Map<string, string | undefined>();

/** The `name` of the nearest `package.json` above `filename`; `undefined` when none names one. */
export function packageNameOf(filename: string): string | undefined {
  let directory = dirname(filename);
  const seen: string[] = [];
  for (;;) {
    if (packageNames.has(directory)) {
      const name = packageNames.get(directory);
      for (const path of seen) packageNames.set(path, name);
      return name;
    }
    seen.push(directory);
    const manifest = join(directory, "package.json");
    if (existsSync(manifest)) {
      let name: string | undefined;
      try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown };
        name = typeof parsed.name === "string" ? parsed.name : undefined;
      } catch {
        // An unreadable manifest names no package; the rule then treats the file as an adopter's.
        name = undefined;
      }
      for (const path of seen) packageNames.set(path, name);
      return name;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      for (const path of seen) packageNames.set(path, undefined);
      return undefined;
    }
    directory = parent;
  }
}
