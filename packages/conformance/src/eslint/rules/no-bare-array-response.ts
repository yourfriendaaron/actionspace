/**
 * `no-bare-array-response` (`API-11`). An output schema referenced by name is
 * not seen; the registry snapshot shows it.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { objectFacts } from "../ast.js";
import { descriptorOf } from "../descriptor.js";
import { cite } from "../../cite.js";

type Options = [{ define: string[] }];
type MessageIds = "bareArray";

export default createRule<Options, MessageIds>({
  name: "no-bare-array-response",
  meta: {
    type: "problem",
    docs: {
      description: "A capability's output schema is never a top-level array.",
      enforces: ["API-11"],
    },
    messages: {
      bareArray:
        `A top-level array cannot gain a field without breaking every consumer. Wrap it: listOutput(item), { items, page, page_size, total_items }: ${cite("API-11")}.`,
    },
    schema: [
      {
        type: "object",
        properties: { define: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ define: ["define", "defineCapability"] }],
  create(context, [options]) {
    const isArraySchema = (node: TSESTree.Node): boolean => {
      // A chained `.max(50)` or `.describe(…)` names the shape it chains from,
      // so the root call is read (`z.array(Firm).max(50)`).
      let root = node;
      while (
        root.type === "CallExpression" &&
        root.callee.type === "MemberExpression" &&
        root.callee.object.type === "CallExpression"
      ) {
        root = root.callee.object;
      }
      if (root.type !== "CallExpression") return false;
      const callee = root.callee;
      if (callee.type !== "MemberExpression") return false;
      if (callee.property.type !== "Identifier" || callee.property.name !== "array") return false;
      // Covers both `z.array(Thing)` and `Thing.array()`.
      return true;
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        const descriptor = descriptorOf(node, options.define);
        if (descriptor === undefined) return;
        const output = objectFacts(descriptor).get("output");
        if (output === undefined || !isArraySchema(output.value)) return;
        context.report({ node: output, messageId: "bareArray" });
      },
    };
  },
});
