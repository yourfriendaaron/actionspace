/**
 * `job-carries-correlation` (`IDN-07`): `runJob` falls back to a fresh
 * `correlation_id` when none is passed, so an enqueued row that omits it loses
 * its chain. A call whose first argument is an object literal with no spread
 * and no `correlation_id` key is reported. A run that starts a chain (a
 * schedule with no enqueuer) states it by passing a fresh id.
 *
 * Not caught: arguments built elsewhere, a spread that lacks the key, a
 * wrapper around `runJob` (name it in `callees`).
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { cite } from "../../cite.js";

type Options = [{ callees: string[] }];
type MessageIds = "missingCorrelation";

export default createRule<Options, MessageIds>({
  name: "job-carries-correlation",
  meta: {
    type: "problem",
    docs: {
      description: "A job run passes the enqueuing correlation_id, or a fresh one when it starts a chain.",
      enforces: ["IDN-07", "AUD-07"],
    },
    messages: {
      missingCorrelation:
        `This job run passes no correlation_id, so the enqueued chain breaks. Pass the row's id; a run that starts a chain (a schedule with no enqueuer) passes a fresh one: ${cite("IDN-07")}.`,
    },
    schema: [
      {
        type: "object",
        properties: { callees: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ callees: ["runJob"] }],
  create(context, [options]) {
    const names = new Set(options.callees);
    return {
      CallExpression(node: TSESTree.CallExpression) {
        const callee = node.callee;
        const name =
          callee.type === "Identifier" ? callee.name
          : callee.type === "MemberExpression" && callee.property.type === "Identifier" ? callee.property.name
          : undefined;
        if (name === undefined || !names.has(name)) return;
        const first = node.arguments[0];
        if (first?.type !== "ObjectExpression") return;
        let carries = false;
        for (const prop of first.properties) {
          if (prop.type === "SpreadElement") return;
          const key = prop.key;
          if (
            (key.type === "Identifier" && !prop.computed && key.name === "correlation_id") ||
            (key.type === "Literal" && key.value === "correlation_id")
          ) {
            carries = true;
          }
        }
        if (!carries) context.report({ node, messageId: "missingCorrelation" });
      },
    };
  },
});
