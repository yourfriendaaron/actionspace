/**
 * `no-delegated-token-outside-connector` (`CONN-05a`): a delegated token that
 * reaches a capability or a surface can be logged, returned or forwarded to
 * another app from there. The connector's `getDelegatedToken` accessor
 * (`CONN-02`) is named only inside a connectors directory: everything else
 * calls a connector operation that makes the vendor call itself. In app code
 * outside one this reports the accessor's name wherever it stands: an import
 * (under an alias too), a call, a member or destructured read, a computed
 * `["getDelegatedToken"]`, a type member.
 *
 * Not caught: a connector that exports the token through a function of
 * another name, or returns it from an operation; a member read through a
 * name built at run time; code under `packages/`.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { isAppCode } from "../app-code.js";
import { classifyFile, located } from "../layout.js";
import { textOf } from "../ast.js";
import { createRule } from "../create-rule.js";
import { cite } from "../../cite.js";

type Options = [{ connectors?: string[]; accessors: string[] }];
type MessageIds = "tokenOutsideConnector";

export default createRule<Options, MessageIds>({
  name: "no-delegated-token-outside-connector",
  meta: {
    type: "problem",
    docs: {
      description: "getDelegatedToken is named only inside a connectors directory.",
      enforces: ["CONN-05a"],
    },
    messages: {
      tokenOutsideConnector:
        `'{{name}}' hands out a delegated token outside a connectors directory. Call a connector operation that makes the vendor call; the token stays in the connector: ${cite("CONN-05a")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          connectors: { type: "array", items: { type: "string" } },
          accessors: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ accessors: ["getDelegatedToken"] }],
  create(context, [options]) {
    if (!isAppCode(context) || located(context, options.connectors, classifyFile(context).layer === "connector")) return {};
    const accessors = new Set(options.accessors);
    const named = (node: TSESTree.Node, name: string | undefined): void => {
      if (name !== undefined && accessors.has(name)) context.report({ node, messageId: "tokenOutsideConnector", data: { name } });
    };

    return {
      Identifier(node: TSESTree.Identifier) {
        // `import { getDelegatedToken }` holds one name twice; the specifier reports it once.
        const parent = node.parent;
        if (parent.type === "ImportSpecifier" && parent.local === node && parent.imported !== node) {
          if (parent.imported.type === "Identifier" && parent.imported.name === node.name) return;
        }
        if (parent.type === "Property" && parent.shorthand && parent.value === node) return;
        named(node, node.name);
      },
      Literal(node: TSESTree.Literal) {
        named(node, textOf(node));
      },
      TemplateLiteral(node: TSESTree.TemplateLiteral) {
        named(node, textOf(node));
      },
    };
  },
});
