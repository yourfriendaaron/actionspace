/**
 * `connector-failure-logged` (`OBS-05`, `CONN-07`): a connector file that makes
 * a provider call logs `connector_call_failed` with `provider` and `operation`
 * fields somewhere in the file; the provider call is reported when it never does.
 *
 * Not caught: whether every failure branch logs, whether the line is reached,
 * or the remaining `OBS-05f` fields (`status`, `attempt`, `will_retry`).
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ paths: string[]; callees: string[]; event: string }];
type MessageIds = "failureNotLogged";

const required = ["provider", "operation"];

export default createRule<Options, MessageIds>({
  name: "connector-failure-logged",
  meta: {
    type: "problem",
    docs: {
      description: "A connector that calls a provider logs connector_call_failed with provider and operation.",
      enforces: ["OBS-05", "CONN-07"],
    },
    messages: {
      failureNotLogged:
        `This file calls a provider and never logs connector_call_failed with provider and operation: ${cite("OBS-05")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          callees: { type: "array", items: { type: "string" } },
          event: { type: "string" },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      paths: ["**/src/connectors/**", "**/*-connector/**"],
      callees: ["fetch"],
      event: "connector_call_failed",
    },
  ],
  create(context, [options]) {
    if (!matchesFile(context, options.paths)) return {};
    const calls: TSESTree.CallExpression[] = [];
    let logged = false;

    const propNames = (node: TSESTree.ObjectExpression): Set<string> => {
      const out = new Set<string>();
      for (const prop of node.properties) {
        if (prop.type === "Property" && !prop.computed && prop.key.type === "Identifier") out.add(prop.key.name);
        if (prop.type === "Property" && prop.key.type === "Literal") out.add(String(prop.key.value));
      }
      return out;
    };

    return {
      CallExpression(node: TSESTree.CallExpression) {
        const callee = node.callee;
        const name =
          callee.type === "Identifier" ? callee.name
          : callee.type === "MemberExpression" && callee.property.type === "Identifier" ? callee.property.name
          : undefined;
        if (name !== undefined && options.callees.includes(name)) calls.push(node);
        const [event, fields] = node.arguments;
        if (event?.type === "Literal" && event.value === options.event && fields?.type === "ObjectExpression") {
          const have = propNames(fields);
          if (required.every((key) => have.has(key))) logged = true;
        }
      },
      "Program:exit"() {
        if (logged) return;
        for (const node of calls) context.report({ node, messageId: "failureNotLogged" });
      },
    };
  },
});
