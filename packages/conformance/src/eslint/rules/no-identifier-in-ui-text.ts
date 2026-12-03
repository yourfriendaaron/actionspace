/**
 * `no-identifier-in-ui-text`: never show a person a machine identifier (`DSN-07`).
 * Diagnostic surfaces go in `allow`. Matches the name at the render site only.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { nameOf } from "../ast.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ allow: string[]; attributes: string[] }];
type MessageIds = "identifierAsText" | "identifierInAttribute";

const ID_SHAPED = /^(id|uuid|guid|sub)$|(_id|_uuid|Id|Uuid|Guid)$/;

export default createRule<Options, MessageIds>({
  name: "no-identifier-in-ui-text",
  meta: {
    type: "problem",
    docs: {
      description: "No machine identifier rendered as human-facing text or a readable attribute.",
      enforces: ["DSN-07"],
    },
    messages: {
      identifierAsText:
        `'{{name}}' is a machine identifier. Render the human-readable field and keep the id in the URL or the payload: ${cite("DSN-07")}.`,
      identifierInAttribute:
        `'{{name}}' reaches '{{attribute}}', which a person or a screen reader reads: ${cite("DSN-07")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          allow: { type: "array", items: { type: "string" } },
          attributes: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      allow: [],
      attributes: ["title", "aria-label", "alt", "placeholder", "label", "aria-description"],
    },
  ],
  create(context, [options]) {
    if (matchesFile(context, options.allow)) return {};
    const attributes = new Set(options.attributes);

    const identifiersIn = (node: TSESTree.Node): string[] => {
      const found: string[] = [];
      const consider = (candidate: TSESTree.Node): void => {
        const name = nameOf(candidate);
        if (name !== undefined && ID_SHAPED.test(name)) found.push(name);
      };
      if (node.type === "TemplateLiteral") {
        node.expressions.forEach(consider);
        return found;
      }
      if (node.type === "ConditionalExpression") {
        consider(node.consequent);
        consider(node.alternate);
        return found;
      }
      consider(node);
      return found;
    };

    return {
      JSXExpressionContainer(node: TSESTree.JSXExpressionContainer) {
        const parent = node.parent;
        if (parent?.type !== "JSXElement" && parent?.type !== "JSXFragment") return;
        if (node.expression.type === "JSXEmptyExpression") return;
        for (const name of identifiersIn(node.expression)) {
          context.report({ node, messageId: "identifierAsText", data: { name } });
        }
      },
      JSXAttribute(node: TSESTree.JSXAttribute) {
        if (node.name.type !== "JSXIdentifier") return;
        const attribute = node.name.name;
        if (!attributes.has(attribute)) return;
        const value = node.value;
        if (value?.type !== "JSXExpressionContainer") return;
        if (value.expression.type === "JSXEmptyExpression") return;
        for (const name of identifiersIn(value.expression)) {
          context.report({ node, messageId: "identifierInAttribute", data: { name, attribute } });
        }
      },
    };
  },
});
