/**
 * `object-key-from-generator`: an object key is drawn, never composed
 * (`DATA-23`, `SEC-29`). The key is `<domain>/<128-bit random, base32>` from the
 * platform's cryptographic source and is never derived from a record id,
 * filename, principal or time, so a key reaching the `ObjectStore` port that was
 * built by hand is a key somebody could guess. The generator is `newObjectKey`.
 *
 * Checked calls: `presignPut({ key })` and `presignGet({ key })` on any
 * receiver (the names are distinctive), and `head(key)`, `readRange(key, range)`
 * and `delete(key)` only when the receiver reads as an object store. The
 * receiver is the identifier, or the last property of a member chain
 * (`ports.objects`), and reads as a store when its name is one of `receivers`,
 * or ends in `store` or `objects` (case-insensitive: `objectStore`, `fileObjects`).
 * That keeps `map.delete(k)` and `set.delete(k)` out of scope.
 *
 * Reported key: a string literal, a template literal, a `+` concatenation, a
 * call to anything but a name in `generators`, or an identifier whose nearest
 * binding is a `const` initialised by one of those, through any chain of
 * `const` bindings (a cycle reads as not composed).
 *
 * Admitted: a generator call; an identifier bound by `const` to one; any other
 * expression. A member read such as `row.object_key` is a key read back from the
 * files table, which a generator drew at reserve.
 *
 * Not caught: a key held in a parameter, a `let`, a destructured binding or a
 * property (unknowable by position), a key passed through a spread object, a
 * conditional or logical expression, and a port reached under a receiver name
 * the options do not list. `list(prefix)` takes a prefix, not a key.
 */

import type { TSESLint, TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { memberOf, nameOf } from "../ast.js";
import { cite } from "../../cite.js";

type Options = [{ generators: string[]; receivers: string[] }];
type MessageIds = "keyNotGenerated";

const PRESIGN = new Set(["presignPut", "presignGet"]);
const KEY_FIRST = new Set(["head", "readRange", "delete"]);

export default createRule<Options, MessageIds>({
  name: "object-key-from-generator",
  meta: {
    type: "problem",
    docs: {
      description: "An object key passed to the ObjectStore port is drawn from the key generator.",
      enforces: ["DATA-23"],
    },
    messages: {
      keyNotGenerated:
        `'{{name}}' receives an object key that '{{generator}}' did not draw. Draw it from the generator and never derive it from a record id, filename, principal or time: ${cite("DATA-23")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          generators: { type: "array", items: { type: "string" } },
          receivers: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    { generators: ["newObjectKey"], receivers: ["objects", "objectStore", "store", "files"] },
  ],
  create(context, [options]) {
    const generator = options.generators[0] ?? "newObjectKey";

    const unwrap = (node: TSESTree.Node): TSESTree.Node => {
      let current = node;
      while (
        current.type === "TSAsExpression" ||
        current.type === "TSNonNullExpression" ||
        current.type === "TSSatisfiesExpression" ||
        current.type === "TSTypeAssertion" ||
        current.type === "AwaitExpression"
      ) {
        current = current.type === "AwaitExpression" ? current.argument : current.expression;
      }
      return current;
    };

    const isGeneratorCall = (node: TSESTree.Node): boolean => {
      if (node.type !== "CallExpression") return false;
      const name = nameOf(node.callee);
      return name !== undefined && options.generators.includes(name);
    };

    /** True when the expression is composed or comes from a call that is not the generator. */
    const composed = (raw: TSESTree.Node, seen: Set<TSESLint.Scope.Variable>): boolean => {
      const node = unwrap(raw);
      switch (node.type) {
        case "Literal":
          return typeof node.value === "string";
        case "TemplateLiteral":
          return true;
        case "BinaryExpression":
          return node.operator === "+";
        case "CallExpression":
          return !isGeneratorCall(node);
        case "Identifier":
          for (
            let scope: ReturnType<typeof context.sourceCode.getScope> | null =
              context.sourceCode.getScope(node);
            scope !== null;
            scope = scope.upper
          ) {
            const variable = scope.set.get(node.name);
            if (variable === undefined) continue;
            if (seen.has(variable)) return false;
            seen.add(variable);
            return boundToComposed(variable, seen);
          }
          return false;
        default:
          return false;
      }
    };

    const boundToComposed = (variable: TSESLint.Scope.Variable, seen: Set<TSESLint.Scope.Variable>): boolean => {
      const [def] = variable.defs;
      return (
        variable.defs.length === 1 &&
        def?.type === "Variable" &&
        def.parent.kind === "const" &&
        def.node.id.type === "Identifier" &&
        def.node.init !== null &&
        composed(def.node.init, seen)
      );
    };

    const readsAsStore = (receiver: TSESTree.Node): boolean => {
      const name = nameOf(receiver);
      if (name === undefined) return false;
      const lower = name.toLowerCase();
      return (
        options.receivers.includes(name) || lower.endsWith("store") || lower.endsWith("objects")
      );
    };

    const keyOfObject = (argument: TSESTree.Node): TSESTree.Node | undefined => {
      if (argument.type !== "ObjectExpression") return undefined;
      for (const property of argument.properties) {
        if (property.type !== "Property" || property.computed) continue;
        const named =
          (property.key.type === "Identifier" && property.key.name === "key") ||
          (property.key.type === "Literal" && property.key.value === "key");
        if (named) return property.value;
      }
      return undefined;
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        if (node.callee.type !== "MemberExpression") return;
        const name = memberOf(node.callee);
        if (name === undefined) return;
        const [first] = node.arguments;
        if (first === undefined || first.type === "SpreadElement") return;

        let key: TSESTree.Node | undefined;
        if (PRESIGN.has(name)) key = keyOfObject(first);
        else if (KEY_FIRST.has(name) && readsAsStore(node.callee.object)) key = first;
        if (key === undefined || !composed(key, new Set())) return;
        context.report({ node: key, messageId: "keyNotGenerated", data: { name, generator } });
      },
    };
  },
});
