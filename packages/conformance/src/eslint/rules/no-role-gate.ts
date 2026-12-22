/**
 * `no-role-gate`: scopes are the only gate (`AUTHZ-03`). Gating on `roles` is a
 * privilege tier (`JWT-11`) and a second gate that drifts from the first.
 *
 * `no-role-gate-nested` reads the same objects, under an id of its own
 * (`WF-19a`), where one is held by another: `input.principal.roles`,
 * `const { claims: { roles } } = ctx`.
 *
 * Not caught: later use of a copied local, destructures off unlisted objects or
 * off a signature parameter.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { nameOf, withoutTypeWrappers } from "../ast.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ allow: string[]; objects: string[] }];
type MessageIds = "roleRead";

/** Where a rule looks for a listed object: at the root of the read, or as the holder of `roles` below another root. */
type Scope = "root" | "nested";

const roleGate = (name: string, scope: Scope, description: string) => createRule<Options, MessageIds>({
  name,
  meta: {
    type: "problem",
    docs: {
      description,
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

    /** Whether `roles` read off `holder` is this rule's to report. */
    const gates = (holder: TSESTree.Node): boolean => {
      const root = rootName(holder);
      const atRoot = root !== undefined && objects.has(root);
      if (scope === "root") return atRoot;
      const name = nameOf(withoutTypeWrappers(holder));
      return !atRoot && name !== undefined && objects.has(name);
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
        const listed = root !== undefined && objects.has(root);
        const read = (pattern: TSESTree.ObjectPattern, holder: string, reported: boolean): void => {
          for (const property of pattern.properties) {
            if (property.type !== "Property") continue;
            const key = patternKey(property);
            if (key === "roles" && reported) {
              context.report({ node: property, messageId: "roleRead", data: { expression: `${holder}.roles` } });
            }
            const inner = property.value.type === "AssignmentPattern" ? property.value.left : property.value;
            if (scope === "nested" && key !== undefined && inner.type === "ObjectPattern") {
              read(inner, `${holder}.${key}`, listed || objects.has(key));
            }
          }
        };
        read(node.id, context.sourceCode.getText(node.init), gates(node.init));
      },
      MemberExpression(node: TSESTree.MemberExpression) {
        const property =
          node.property.type === "Identifier" && !node.computed ? node.property.name
          : node.property.type === "Literal" && typeof node.property.value === "string"
            ? node.property.value
            : undefined;
        if (property !== "roles") return;
        if (!gates(node.object)) return;
        context.report({
          node,
          messageId: "roleRead",
          data: { expression: context.sourceCode.getText(node) },
        });
      },
    };
  },
});

export default roleGate("no-role-gate", "root", "Nothing outside the kernel console reads roles to make a decision.");

export const nestedRoleGate = roleGate(
  "no-role-gate-nested",
  "nested",
  "Nothing outside the kernel console reads roles off an identity another object holds.",
);
