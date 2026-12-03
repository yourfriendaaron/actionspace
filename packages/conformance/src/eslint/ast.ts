/**
 * The AST facts every lint rule reads: a property's static key, a member's
 * static name, a node's static text, a call's callee and what an object
 * literal holds. Each edge case lives here once: a computed key counts only
 * when its text is static (`["data_class"]`, never `[data_class]`), a
 * template counts only with no expression, a spread means absence proves
 * nothing, and a cast, `satisfies` or non-null assertion is the value it wraps.
 */

import type { TSESTree } from "@typescript-eslint/utils";

/** The text of a string literal or of a template with no expression; `undefined` for anything built at run time. */
export function textOf(node: TSESTree.Node | null | undefined): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

/** The value a type wrapper holds: a cast, a type assertion, `satisfies`, a non-null assertion or an optional chain changes no value. */
export function withoutTypeWrappers(node: TSESTree.Node | null | undefined): TSESTree.Node | undefined {
  let current: TSESTree.Node | null | undefined = node;
  while (
    current !== null &&
    current !== undefined &&
    (current.type === "TSAsExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "ChainExpression")
  ) {
    current = current.expression;
  }
  return current ?? undefined;
}

/** The written text of a template with its expressions dropped; a literal's own text. Reads what a value is known to contain, never what it is. */
export function fragmentsOf(node: TSESTree.Node | null | undefined): string | undefined {
  if (node?.type === "TemplateLiteral") return node.quasis.map((quasi) => quasi.value.cooked ?? "").join("");
  return textOf(node);
}

/** The static strings of an array literal; an element built at run time is skipped. */
export function textsOf(node: TSESTree.Node | null | undefined): string[] {
  if (node?.type !== "ArrayExpression") return [];
  const out: string[] = [];
  for (const element of node.elements) {
    const text = textOf(element);
    if (text !== undefined) out.push(text);
  }
  return out;
}

/** `a` in `{ a: 1 }`, `{ "a": 1 }` and `{ ["a"]: 1 }`; nothing for `{ [a]: 1 }`, a spread or a rest. */
export function keyOf(
  property: TSESTree.Node | { key: TSESTree.Node; computed: boolean },
): string | undefined {
  if (!("key" in property) || !("computed" in property)) return undefined;
  if (!property.computed && property.key.type === "Identifier") return property.key.name;
  return textOf(property.key);
}

/** `json` in `res.json` and `res["json"]`; nothing for `res[method]` or anything that is not a member. */
export function memberOf(node: TSESTree.Node | null | undefined): string | undefined {
  if (node?.type !== "MemberExpression") return undefined;
  if (!node.computed) return node.property.type === "Identifier" ? node.property.name : undefined;
  return textOf(node.property);
}

/** The last static name of a reference: `jwt` in both `jwt` and `deps.jwt`, so an injected library is still recognised. */
export function nameOf(node: TSESTree.Node | null | undefined): string | undefined {
  if (node?.type === "Identifier") return node.name;
  return memberOf(node);
}

/** `fetch` in `fetch(…)`, `deps.fetch(…)`, `deps["fetch"](…)` and `new fetch(…)`. */
export function calleeOf(call: TSESTree.Node | null | undefined): string | undefined {
  if (call?.type !== "CallExpression" && call?.type !== "NewExpression") return undefined;
  return nameOf(call.callee);
}

/** A node's child nodes in the parser's visitor-key order, as ESLint itself walks: a file's comments and tokens are never children, and `parent` is not a key. */
export function childrenOf(node: TSESTree.Node, visitorKeys: { readonly [type: string]: readonly string[] | undefined }): TSESTree.Node[] {
  return (visitorKeys[node.type] ?? []).flatMap((key) => {
    const value = (node as unknown as Record<string, unknown>)[key];
    return (Array.isArray(value) ? value : [value]).filter(
      (child): child is TSESTree.Node =>
        typeof child === "object" && child !== null && typeof (child as { type?: unknown }).type === "string",
    );
  });
}

/** What an object literal holds, read by static key. */
export interface ObjectFacts {
  /** The property written under `key`; the last one when it is written twice, as at run time. */
  get(key: string): TSESTree.Property | undefined;
  /** The static keys, in order. */
  keys(): string[];
  /** A spread may carry any key, so a missing one proves nothing. */
  hasSpread: boolean;
}

export function objectFacts(object: TSESTree.ObjectExpression): ObjectFacts {
  const byKey = new Map<string, TSESTree.Property>();
  let hasSpread = false;
  for (const property of object.properties) {
    if (property.type === "SpreadElement") {
      hasSpread = true;
      continue;
    }
    const key = keyOf(property);
    if (key !== undefined) byKey.set(key, property);
  }
  return { get: (key) => byKey.get(key), keys: () => [...byKey.keys()], hasSpread };
}
