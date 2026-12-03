/**
 * `no-role-gate`: scopes are the only gate (`AUTHZ-03`). Gating on `roles` is a
 * privilege tier (`JWT-11`) and a second gate that drifts from the first.
 *
 * Not caught: later use of a copied local, destructures off unlisted objects or
 * off a signature parameter.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ allow: string[]; objects: string[] }];
type MessageIds = "roleRead";

export default createRule<Options, MessageIds>({
  name: "no-role-gate",
  meta: {
    type: "problem",
    docs: {
      description: "Nothing outside the kernel console reads roles to make a decision.",
      enforces: ["AUTHZ-03"],
    },
    messages: {
      roleRead:
        `'{{expression}}' reads roles. Scopes are the only authorization input; roles are informational: ${cite("AUTHZ-03")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          allow: { type: "array", items: { type: "string" } },
          objects: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      allow: ["**/apps/kernel/ui/**", "**/apps/kernel/src/console/**"],
      objects: ["ctx", "context", "authz", "auth", "claims", "principal", "session", "token"],
    },
  ],
  create(context, [options]) {
    if (matchesFile(context, options.allow)) return {};
    const objects = new Set(options.objects);

    const rootName = (node: TSESTree.Node): string | undefined => {
      let current: TSESTree.Node = node;
      while (current.type === "MemberExpression") current = current.object;
      return current.type === "Identifier" ? current.name : undefined;
    };

    const patternKey = (property: TSESTree.Property): string | undefined => {
      if (property.computed) return undefined;
      if (property.key.type === "Identifier") return property.key.name;
      if (property.key.type === "Literal" && typeof property.key.value === "string") {
        return property.key.value;
      }
      return undefined;
    };

    return {
      VariableDeclarator(node: TSESTree.VariableDeclarator) {
        // The key is the field read, whatever the local is called.
        if (node.id.type !== "ObjectPattern" || node.init == null) return;
        const root = rootName(node.init);
        if (root === undefined || !objects.has(root)) return;
        for (const property of node.id.properties) {
          if (property.type !== "Property") continue;
          if (patternKey(property) !== "roles") continue;
          context.report({
            node: property,
            messageId: "roleRead",
            data: { expression: `${context.sourceCode.getText(node.init)}.roles` },
          });
        }
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        const property =
          node.property.type === "Identifier" && !node.computed ? node.property.name
          : node.property.type === "Literal" && typeof node.property.value === "string"
            ? node.property.value
            : undefined;
        if (property !== "roles") return;
        const root = rootName(node.object);
        if (root === undefined || !objects.has(root)) return;
        context.report({
          node,
          messageId: "roleRead",
          data: { expression: context.sourceCode.getText(node) },
        });
      },
    };
  },
});
