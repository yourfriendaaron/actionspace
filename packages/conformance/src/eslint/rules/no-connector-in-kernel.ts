/**
 * `no-connector-in-kernel` (`CONN-01`): the kernel issues platform identity,
 * so a vendor token held there is reachable by every app that trusts it. A
 * kernel file under a connectors directory is reported, and so is a kernel
 * import of one.
 *
 * Not caught: a vendor client or token store in the kernel under another
 * directory name (name it in `connectors`), and a kernel outside
 * `apps/kernel/` (name it in `kernel`).
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { classifyFile, located, matchesFile } from "../layout.js";
import { importVisitor } from "../imports.js";
import { importTarget } from "../paths.js";
import { cite } from "../../cite.js";

type Options = [{ kernel?: string[]; connectors: string[] }];
type MessageIds = "connectorInKernel" | "connectorImported";

export default createRule<Options, MessageIds>({
  name: "no-connector-in-kernel",
  meta: {
    type: "problem",
    docs: {
      description: "The kernel holds no connector layer and imports none.",
      enforces: ["CONN-01"],
    },
    messages: {
      connectorInKernel:
        `This file is a connector inside the kernel. A connector lives in the app whose domain owns the vendor's tokens: ${cite("CONN-01")}.`,
      connectorImported:
        `The kernel must not import a connector ('{{source}}'). It never mints, holds or brokers a third-party token: ${cite("CONN-01")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          kernel: { type: "array", items: { type: "string" } },
          connectors: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ connectors: ["**/connectors/**", "**/connectors"] }],
  create(context, [options]) {
    if (!located(context, options.kernel, classifyFile(context).kernel)) return {};

    return {
      Program(node: TSESTree.Program) {
        if (!matchesFile(context, options.connectors)) return;
        context.report({ node, loc: { line: 1, column: 0 }, messageId: "connectorInKernel" });
      },
      ...importVisitor(({ source, node }) => {
        const target = importTarget(context.filename, source).replace(/\.(?:m|c)?[jt]sx?$/, "");
        if (!matchesFile(context, options.connectors, target)) return;
        context.report({ node, messageId: "connectorImported", data: { source } });
      }),
    };
  },
});
