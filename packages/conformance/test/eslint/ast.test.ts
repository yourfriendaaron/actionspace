/** The AST facts every lint rule reads, held to one table of edge cases. */

import { parse, parseForESLint } from "@typescript-eslint/parser";
import type { TSESTree } from "@typescript-eslint/utils";
import { describe, expect, it } from "vitest";
import { calleeOf, childrenOf, fragmentsOf, keyOf, memberOf, nameOf, objectFacts, textOf, textsOf, withoutTypeWrappers } from "../../src/eslint/ast.js";

/** The expression of a one-statement program. */
const expression = (code: string): TSESTree.Expression => {
  const statement = parse(`(${code});`, { range: true }).body[0];
  if (statement?.type !== "ExpressionStatement") throw new Error(`not an expression: ${code}`);
  return statement.expression as TSESTree.Expression;
};

const object = (code: string): TSESTree.ObjectExpression => {
  const node = expression(code);
  if (node.type !== "ObjectExpression") throw new Error(`not an object: ${code}`);
  return node;
};

describe("keyOf", () => {
  it.each([
    ["{ a: 1 }", "a"],
    ['{ "a": 1 }', "a"],
    ['{ ["a"]: 1 }', "a"],
    ["{ [`a`]: 1 }", "a"],
    ["{ [a]: 1 }", undefined],
    ["{ [`a${b}`]: 1 }", undefined],
    ["{ [a.b]: 1 }", undefined],
    ["{ 1: 1 }", undefined],
    ["{ ...a }", undefined],
  ])("%s has key %s", (code, key) => {
    expect(keyOf(object(code).properties[0] as TSESTree.Node)).toBe(key);
  });
});

describe("memberOf", () => {
  it.each([
    ["res.json", "json"],
    ['res["json"]', "json"],
    ["res[`json`]", "json"],
    ["res[json]", undefined],
    ["res[`j${s}`]", undefined],
    ["res.a.json", "json"],
    ["json", undefined],
  ])("%s names %s", (code, name) => {
    expect(memberOf(expression(code))).toBe(name);
  });
});

describe("nameOf and calleeOf", () => {
  it.each([
    ["jwt", "jwt"],
    ["deps.jwt", "jwt"],
    ['deps["jwt"]', "jwt"],
    ["deps[jwt]", undefined],
    ["'jwt'", undefined],
  ])("nameOf(%s) is %s", (code, name) => {
    expect(nameOf(expression(code))).toBe(name);
  });

  it.each([
    ["fetch(u)", "fetch"],
    ["deps.fetch(u)", "fetch"],
    ['deps["fetch"](u)', "fetch"],
    ["deps[fetch](u)", undefined],
    ["new URL(u)", "URL"],
    ["make()(u)", undefined],
    ["fetch", undefined],
  ])("calleeOf(%s) is %s", (code, name) => {
    expect(calleeOf(expression(code))).toBe(name);
  });
});

describe("textOf, fragmentsOf and textsOf", () => {
  it.each([
    ['"a"', "a", "a"],
    ["`a`", "a", "a"],
    ["`a${b}c`", undefined, "ac"],
    ["1", undefined, undefined],
    ["a", undefined, undefined],
  ])("%s reads as %s, its fragments as %s", (code, text, fragments) => {
    expect(textOf(expression(code))).toBe(text);
    expect(fragmentsOf(expression(code))).toBe(fragments);
  });

  it("textsOf keeps the static elements of an array and nothing else", () => {
    expect(textsOf(expression('["a", `b`, c, `d${e}`, 1]'))).toEqual(["a", "b"]);
    expect(textsOf(expression('"a"'))).toEqual([]);
    expect(textsOf(undefined)).toEqual([]);
  });
});

describe("objectFacts", () => {
  it("reads static keys, computed ones only when their text is static", () => {
    const facts = objectFacts(object('{ a: 1, "b": 2, ["c"]: 3, [d]: 4, [`e`]: 5 }'));
    expect(facts.keys()).toEqual(["a", "b", "c", "e"]);
    expect(facts.get("d")).toBeUndefined();
    expect(facts.get("a")?.value).toMatchObject({ type: "Literal", value: 1 });
    expect(facts.hasSpread).toBe(false);
  });

  it("keeps the last property written under a key, as at run time", () => {
    expect(objectFacts(object("{ a: 1, a: 2 }")).get("a")?.value).toMatchObject({ value: 2 });
  });

  it("marks a spread, so absence proves nothing", () => {
    const facts = objectFacts(object("{ ...base, a: 1 }"));
    expect(facts.hasSpread).toBe(true);
    expect(facts.keys()).toEqual(["a"]);
  });
});

describe("childrenOf", () => {
  const parsed = (code: string) => parseForESLint(code, { range: true, comment: true, tokens: true });

  it("walks the visitor keys in source order, holes and absent children left out", () => {
    const { ast, visitorKeys } = parsed("function f<T>(a: T, ...b: T[]): T { return [, a][1] as T; }");
    const fn = ast.body[0];
    if (fn?.type !== "FunctionDeclaration") throw new Error("not a function");
    expect(childrenOf(fn, visitorKeys).map((child) => child.type)).toEqual([
      "Identifier",
      "TSTypeParameterDeclaration",
      "Identifier",
      "RestElement",
      "TSTypeAnnotation",
      "BlockStatement",
    ]);
    const array = withoutTypeWrappers((fn.body.body[0] as TSESTree.ReturnStatement).argument);
    expect(childrenOf((array as TSESTree.MemberExpression).object, visitorKeys).map((child) => child.type)).toEqual(["Identifier"]);
  });

  it("never yields a file's comments or tokens, nor a node's parent", () => {
    const { ast, visitorKeys } = parsed("// note\nconst a = 1;");
    expect(ast.comments).toHaveLength(1);
    expect(childrenOf(ast, visitorKeys).map((child) => child.type)).toEqual(["VariableDeclaration"]);
    const declaration = ast.body[0] as TSESTree.VariableDeclaration;
    (declaration.declarations[0] as { parent?: unknown }).parent = declaration;
    expect(childrenOf(declaration.declarations[0]!, visitorKeys).map((child) => child.type)).toEqual(["Identifier", "Literal"]);
  });
});
