/**
 * `cookie-carries-flags` (`SEC-22`): a cookie without `HttpOnly` is read by
 * any script on the page, without `Secure` it crosses plain HTTP, and without
 * `SameSite` the browser's default decides the CSRF stance. Every cookie is
 * read, not only a session's: nothing at the call says which one holds the
 * session.
 *
 * Read: a function in `functions` (`setCookie`, `setSignedCookie`) and a
 * method in `methods` (`res.cookie`, `reply.setCookie`), each with the
 * position of its options argument; `.set` on something named in `jars`
 * (`cookies().set`); a `Set-Cookie` header written as a string; and a
 * `serialize(...)` call as that header's value. An options literal carries
 * `httpOnly: true`, `secure: true` and a `sameSite` written as a string
 * literal that is not `none`, each with or without a cast; a header string carries the three attributes.
 * A call with a name and a value and nothing at the options position is
 * reported.
 *
 * Not caught: an options object or a header value built elsewhere (an
 * identifier, a spread, a helper's return), a call with fewer arguments than
 * the setter takes (a local wrapper of the same name, a cookie object in a
 * variable), a cookie the framework sets from configuration, whether
 * `SameSite` is the value the app's stance records (`SEC-17`), and sign-out
 * revocation, which no import or call shows.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { calleeOf, fragmentsOf, nameOf, objectFacts, textOf, withoutTypeWrappers } from "../ast.js";
import { cite } from "../../cite.js";

type Options = [{ functions: Record<string, number>; methods: Record<string, number>; jars: string[] }];
type MessageIds = "missingFlags";

const HEADER_CALLS = new Set(["set", "append", "setHeader", "appendHeader", "header"]);
const HEADER_ATTRIBUTES: readonly [string, RegExp][] = [
  ["HttpOnly", /;\s*httponly\b/i],
  ["Secure", /;\s*secure\b/i],
  ["SameSite", /;\s*samesite=(?:strict|lax)\b/i],
];

/** The flags an options literal lacks; `undefined` when a spread may carry them. */
function missingFromOptions(options: TSESTree.ObjectExpression): string[] | undefined {
  const facts = objectFacts(options);
  if (facts.hasSpread) return undefined;
  const given = new Map(facts.keys().map((key) => [key.toLowerCase(), facts.get(key)?.value]));
  const isTrue = (node: TSESTree.Node | undefined): boolean => node?.type === "Literal" && node.value === true;
  const missing = ["httpOnly", "secure"].filter((flag) => !isTrue(withoutTypeWrappers(given.get(flag.toLowerCase()))));
  // A value the rule cannot read (`undefined`, an identifier, a template with
  // a hole) is one the environment decides, as `none` is.
  const sameSite = textOf(withoutTypeWrappers(given.get("samesite")));
  if (sameSite === undefined || sameSite.toLowerCase() === "none") {
    missing.push("sameSite");
  }
  return missing;
}

/** `undefined`, `void 0` or `null`: an options argument that carries no options. */
function carriesNoOptions(node: TSESTree.Node | undefined): boolean {
  // A cast, a non-null assertion or a `satisfies` changes no value.
  const value = withoutTypeWrappers(node);
  if (value === undefined) return false;
  if (value.type === "Identifier" && value.name === "undefined") return true;
  if (value.type === "Literal" && value.value === null) return true;
  return value.type === "UnaryExpression" && value.operator === "void";
}

export default createRule<Options, MessageIds>({
  name: "cookie-carries-flags",
  meta: {
    type: "problem",
    docs: {
      description: "A cookie is set with HttpOnly, Secure and a SameSite that is not none.",
      enforces: ["SEC-22"],
    },
    messages: {
      missingFlags:
        `This cookie is set without {{missing}}. Write httpOnly: true, secure: true and the sameSite value the app's CSRF stance sets, as literals where the cookie is set: ${cite("SEC-22")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          functions: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
          methods: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
          jars: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      // Hono's helpers take the context first, and the signed one its secret before the options.
      functions: { setCookie: 3, setSignedCookie: 4 },
      methods: { cookie: 2, setCookie: 2 },
      jars: ["cookies"],
    },
  ],
  create(context, [options]) {
    const jars = new Set(options.jars);
    const report = (node: TSESTree.Node, missing: readonly string[]): void => {
      if (missing.length > 0) context.report({ node, messageId: "missingFlags", data: { missing: missing.join(", ") } });
    };
    /** A setter call whose options sit at `position`, after the name and value. */
    const setter = (node: TSESTree.CallExpression, position: number): void => {
      const args = node.arguments;
      if (args.some((arg) => arg.type === "SpreadElement")) return;
      const given = withoutTypeWrappers(args.length === 1 ? args[0] : args[position]);
      if (given?.type === "ObjectExpression") report(node, missingFromOptions(given) ?? []);
      else if (given === undefined && args.length === position) report(node, ["httpOnly", "secure", "sameSite"]);
      else if (carriesNoOptions(given)) report(node, ["httpOnly", "secure", "sameSite"]);
    };
    const header = (node: TSESTree.Node, written: TSESTree.Node | null | undefined): void => {
      // A cast, a non-null assertion or a `satisfies` changes no value.
      const value = withoutTypeWrappers(written);
      if (value?.type === "ArrayExpression") {
        for (const element of value.elements) header(node, element);
      } else if (value?.type === "CallExpression" && calleeOf(value) === "serialize") {
        setter(value, 2);
      }
      const text = fragmentsOf(value);
      if (text !== undefined) {
        report(node, HEADER_ATTRIBUTES.filter(([, pattern]) => !pattern.test(text)).map(([name]) => name));
      }
    };
    const isSetCookie = (node: TSESTree.Node | undefined): boolean => textOf(node)?.toLowerCase() === "set-cookie";

    return {
      Property(node: TSESTree.Property) {
        if (isSetCookie(node.key)) header(node, node.value);
      },
      CallExpression(node: TSESTree.CallExpression) {
        const callee = node.callee;
        const name = calleeOf(node);
        if (name === undefined) return;
        if (HEADER_CALLS.has(name) && isSetCookie(node.arguments[0])) {
          header(node, node.arguments[1]);
          return;
        }
        if (callee.type !== "MemberExpression") {
          if (Object.hasOwn(options.functions, name)) setter(node, options.functions[name] ?? 0);
          return;
        }
        // `cookies().set(...)` and `ctx.cookies.set(...)` both name the jar `cookies`.
        const owner = callee.object.type === "CallExpression" ? callee.object.callee : callee.object;
        if (name === "set" && jars.has(nameOf(owner) ?? "")) setter(node, 2);
        else if (Object.hasOwn(options.methods, name)) setter(node, options.methods[name] ?? 0);
      },
    };
  },
});
