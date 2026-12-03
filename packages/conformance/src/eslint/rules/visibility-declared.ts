/**
 * `visibility-declared` (`CAP-19`, `AUTHZ-10`): absence grants every row to
 * every caller with the scope. Inert until resource types are registered in
 * the options (`SEC-11`).
 *
 * Not caught: a type under an alias (add it to the options), where the
 * predicate is applied (RLS is the independent check, `DATA-21`),
 * an over-wide relation list (a registry snapshot diff), and the predicate
 * passed as a value without a call (`rows.filter(visible)`).
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { calleeOf, objectFacts } from "../ast.js";
import { descriptorOf } from "../descriptor.js";
import { cite } from "../../cite.js";

type Options = [{ define: string[]; resources: string[]; predicate: string }];
type MessageIds = "missingVisibility" | "unreasonedOptOut" | "listWithoutPredicate";

export default createRule<Options, MessageIds>({
  name: "visibility-declared",
  meta: {
    type: "problem",
    docs: {
      description:
        "A capability over a visibility-bearing resource declares visibility on the descriptor.",
      enforces: ["CAP-19", "AUTHZ-10", "AUTHZ-13", "AUTHZ-04"],
    },
    messages: {
      missingVisibility:
        `This capability touches '{{resource}}', which is visibility-bearing here, and declares no visibility. Absence grants: ${cite("CAP-19")}, ${cite("AUTHZ-10")}.`,
      unreasonedOptOut:
        `A visibility opt-out carries its reason in the field, so it reaches the registry snapshot: ${cite("CAP-19")}.`,
      listWithoutPredicate:
        `A list declares visibility but this file never applies '{{predicate}}'. Filtering after the query is the forbidden shape: ${cite("AUTHZ-10")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          define: { type: "array", items: { type: "string" } },
          resources: { type: "array", items: { type: "string" } },
          predicate: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ define: ["define", "defineCapability"], resources: [], predicate: "visible" }],
  create(context, [options]) {
    if (options.resources.length === 0) return {};

    /** Matches `deal_room`, `deal_rooms`, `deal_room_id`; `\b` fails since `_` is a word character. */
    const mentions = (node: TSESTree.Node | undefined, resource: string): boolean => {
      if (node === undefined) return false;
      const escaped = resource.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(`(^|[^A-Za-z0-9])${escaped}s?([^A-Za-z0-9]|$)`);
      return pattern.test(context.sourceCode.getText(node));
    };

    /** The `list` declarations awaiting the file's end, when no call applies the predicate. */
    const unapplied: TSESTree.Property[] = [];
    let appliesPredicate = false;

    return {
      CallExpression(node: TSESTree.CallExpression) {
        // A comment or an identifier that contains the word names nothing; a call does.
        if (calleeOf(node) === options.predicate) appliesPredicate = true;
        const descriptor = descriptorOf(node, options.define);
        if (descriptor === undefined) return;

        const visibility = objectFacts(descriptor).get("visibility");
        const input = objectFacts(descriptor).get("input");
        const output = objectFacts(descriptor).get("output");

        if (visibility === undefined) {
          for (const resource of options.resources) {
            if (!mentions(input?.value, resource) && !mentions(output?.value, resource)) continue;
            context.report({ node: descriptor, messageId: "missingVisibility", data: { resource } });
            return;
          }
          return;
        }

        if (visibility.value.type !== "ObjectExpression") return;

        const none = objectFacts(visibility.value).get("none");
        if (none !== undefined) {
          const reason = objectFacts(visibility.value).get("reason");
          const empty =
            reason === undefined ||
            (reason.value.type === "Literal" &&
              typeof reason.value.value === "string" &&
              reason.value.value.trim() === "");
          if (empty) context.report({ node: visibility, messageId: "unreasonedOptOut" });
          return;
        }

        const list = objectFacts(visibility.value).get("list");
        if (list === undefined) return;
        unapplied.push(visibility);
      },
      "Program:exit"() {
        if (appliesPredicate) return;
        for (const visibility of unapplied) {
          context.report({
            node: visibility,
            messageId: "listWithoutPredicate",
            data: { predicate: `${options.predicate}(` },
          });
        }
      },
    };
  },
});
