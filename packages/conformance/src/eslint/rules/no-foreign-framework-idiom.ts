/**
 * `no-foreign-framework-idiom`: Express shapes in a surface (`STACK.md` "On the HTTP framework" picks
 * Web-standards `Request`/`Response`). Catches the drift that typechecks
 * (enforcement.md, "A note on framework-idiom rules").
 *
 * A `next` the file declares itself is its own name. Not caught: Express idioms
 * under other names (`response.json()`).
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { memberOf } from "../ast.js";
import { classifyFile, located } from "../layout.js";

type Options = [{ surfaces?: string[] }];
type MessageIds = "expressResponse" | "expressRequest" | "expressNext";

const REQUEST_PROPERTIES = new Set(["body", "params", "query", "cookies", "originalUrl", "ip"]);

export default createRule<Options, MessageIds>({
  name: "no-foreign-framework-idiom",
  meta: {
    type: "problem",
    docs: {
      description: "No Express-shaped res, req, or next() inside a surface adapter.",
      enforces: ["STACK.md"],
    },
    messages: {
      expressResponse:
        "'res.{{property}}' is an Express idiom. A handler here returns a Response: STACK.md 'On the HTTP framework'.",
      expressRequest:
        "'req.{{property}}' is an Express idiom. A handler here reads a standard Request: STACK.md 'On the HTTP framework'.",
      expressNext:
        "'next()' as a middleware continuation is an Express idiom. Ordering lives in the capability pipeline, not in framework middleware: STACK.md 'On the HTTP framework'.",
    },
    schema: [
      {
        type: "object",
        properties: { surfaces: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{}],
  create(context, [options]) {
    if (!located(context, options.surfaces, classifyFile(context).layer === "surface")) return {};

    /** A parameter, or unresolved (a copied snippet). */
    const isContinuation = (node: TSESTree.Identifier): boolean => {
      let scope: ReturnType<typeof context.sourceCode.getScope> | null =
        context.sourceCode.getScope(node);
      while (scope !== null) {
        const found = scope.variables.find((variable) => variable.name === node.name);
        if (found !== undefined) {
          return found.defs.some((def) => def.type === "Parameter");
        }
        scope = scope.upper;
      }
      return true;
    };

    return {
      MemberExpression(node: TSESTree.MemberExpression) {
        if (node.object.type !== "Identifier") return;
        const property = memberOf(node);
        if (property === undefined) return;
        if (node.object.name === "res") {
          context.report({ node, messageId: "expressResponse", data: { property } });
          return;
        }
        if (node.object.name === "req" && REQUEST_PROPERTIES.has(property)) {
          context.report({ node, messageId: "expressRequest", data: { property } });
        }
      },
      CallExpression(node: TSESTree.CallExpression) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "next") return;
        if (node.arguments.length > 1) return;
        if (!isContinuation(node.callee)) return;
        context.report({ node, messageId: "expressNext" });
      },
    };
  },
});
