/**
 * `no-raw-console`: output goes through the one `Logger` (`OBS-01`); a raw line
 * has no event, level or correlation id, skips redaction (`ERR-09a`) and
 * carries any string it is handed (`OBS-09a`). What the logger then redacts
 * and drops is held by `packages/runtime-pg/test/logger.test.ts`. A CLI's
 * `reportOutput` is exempt; the logger's own writer takes a justified disable.
 *
 * Not caught: aliases or destructures of `console`, `globalThis.console`, a
 * stream passed in, `fs.writeSync(1, …)`.
 */

import type { TSESTree } from "@typescript-eslint/utils";
import { createRule } from "../create-rule.js";
import { matchesFile } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ paths: string[]; reportOutput: string[] }];
type MessageIds = "rawConsole" | "rawStream";

const STREAMS = new Set(["stdout", "stderr"]);

export default createRule<Options, MessageIds>({
  name: "no-raw-console",
  meta: {
    type: "problem",
    docs: {
      description:
        "Application code logs through the Logger port, never console or a raw stream write, so the logger redacts every string and drops a field its event does not permit (library test: packages/runtime-pg/test/logger.test.ts).",
      enforces: ["OBS-01", "OBS-04", "ERR-09a", "OBS-09a"],
    },
    messages: {
      rawConsole:
        `'console.{{method}}' bypasses the Logger: no event, level, correlation id or redaction, and no string field is dropped. Log a catalogued event: ${cite("OBS-01")}, ${cite("ERR-09a")}, ${cite("OBS-09a")}.`,
      rawStream:
        `'process.{{stream}}.write' bypasses the Logger. Only the logger and a CLI's declared report output write here: ${cite("OBS-01")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" } },
          reportOutput: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [
    {
      paths: ["**/src/**"],
      reportOutput: ["**/src/cli.ts", "**/src/cli/**", "**/src/bin/**"],
    },
  ],
  create(context, [options]) {
    if (!matchesFile(context, options.paths)) return {};
    if (matchesFile(context, options.reportOutput)) return {};

    return {
      CallExpression(node: TSESTree.CallExpression) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression") return;
        const object = callee.object;
        const method = callee.property.type === "Identifier" ? callee.property.name : undefined;
        if (object.type === "Identifier" && object.name === "console") {
          context.report({ node, messageId: "rawConsole", data: { method: method ?? "[computed]" } });
          return;
        }
        if (
          method === "write" &&
          object.type === "MemberExpression" &&
          object.property.type === "Identifier" &&
          STREAMS.has(object.property.name) &&
          object.object.type === "Identifier" &&
          object.object.name === "process"
        ) {
          context.report({ node, messageId: "rawStream", data: { stream: object.property.name } });
        }
      },
    };
  },
});
