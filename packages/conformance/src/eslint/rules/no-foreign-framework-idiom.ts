/**
 * `no-foreign-framework-idiom`: Express shapes in a surface (`STACK.md` "On the HTTP framework" picks
 * Web-standards `Request`/`Response`). Catches the drift that typechecks
 * (enforcement.md, "A note on framework-idiom rules").
 *
 * A `next` the file declares itself is its own name. A `res` the file binds to
 * a fetched or built `Response`, and the `body` of a standard `Request`, are
 * the web's own: `Response` and `Request` count as standard only as the
 * globals, never imported, and never on a parameter beside its Express
 * sibling. Not caught: Express idioms under other names (`response.json()`).
 */

import { ASTUtils } from "@typescript-eslint/utils";
import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { calleeOf, memberOf, nameOf, withoutTypeWrappers } from "../ast.js";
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

    const variableOf = (id: TSESTree.Identifier) => ASTUtils.findVariable(context.sourceCode.getScope(id), id.name);

    /** The web standard's `type`, by annotation: a file that imports or declares the name means another. */
    const annotated = (id: TSESTree.Identifier, type: string): boolean => {
      const annotation = id.typeAnnotation?.typeAnnotation;
      return (
        annotation?.type === "TSTypeReference" &&
        annotation.typeName.type === "Identifier" &&
        annotation.typeName.name === type &&
        (ASTUtils.findVariable(context.sourceCode.getScope(id), type)?.defs.length ?? 0) === 0
      );
    };

    /** Whether the value bound to `id` is the web's `type`, not Express's parameter of that name. */
    const isStandard = (id: TSESTree.Identifier, type: "Request" | "Response", sibling: string, built: (value: TSESTree.Node) => boolean): boolean => {
      const def = variableOf(id)?.defs[0];
      if (def?.name.type !== "Identifier") return false;
      if (def.type === "Parameter") {
        const named = def.node.params.map((param) => nameOf(param.type === "AssignmentPattern" ? param.left : param));
        return annotated(def.name, type) && !named.includes(sibling);
      }
      if (def.type !== "Variable" || def.node.id !== def.name) return false;
      const value = withoutTypeWrappers(def.node.init);
      return annotated(def.name, type) || (value !== undefined && ((value.type === "NewExpression" && calleeOf(value) === type) || built(value)));
    };
    const isWebResponse = (id: TSESTree.Identifier): boolean =>
      isStandard(id, "Response", "req", (value) => value.type === "AwaitExpression" || (value.type === "CallExpression" && value.callee.type === "MemberExpression" && nameOf(value.callee.object) === "Response"));
    /** `c.req.raw` is the framework's handle on the standard request. */
    const isWebRequest = (id: TSESTree.Identifier): boolean => isStandard(id, "Request", "res", (value) => memberOf(value) === "raw");

    return {
      MemberExpression(node: TSESTree.MemberExpression) {
        if (node.object.type !== "Identifier") return;
        const property = memberOf(node);
        if (property === undefined) return;
        if (node.object.name === "res") {
          if (isWebResponse(node.object)) return;
          context.report({ node, messageId: "expressResponse", data: { property } });
          return;
        }
        if (node.object.name === "req" && REQUEST_PROPERTIES.has(property)) {
          if (property === "body" && isWebRequest(node.object)) return;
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
