/**
 * `no-framework-import-below-surfaces` (`CAP-03`): type-only imports count, since
 * a framework context type in a capability signature is the usual violation.
 * A specifier is matched as a package or a subpath of one (`hono/streaming`);
 * a relative file (`./http`, `../server/connect`) is the app's own module.
 * Not caught: a framework type re-exported under a neutral name.
 */

import { createRule } from "../create-rule.js";
import { namesPackage } from "../app-code.js";
import { importVisitor } from "../imports.js";
import { classifyFile, located } from "../layout.js";
import { cite } from "../../cite.js";

type Options = [{ surfaces?: string[]; frameworks: string[] }];
type MessageIds = "frameworkBelowSurface";

export const DEFAULT_FRAMEWORKS = [
  "hono", "hono/**", "@hono/**",
  "express", "fastify", "koa", "@koa/**", "restify", "polka", "connect",
  "next/server", "next/headers",
  "http", "node:http", "https", "node:https", "http2", "node:http2",
];

export default createRule<Options, MessageIds>({
  name: "no-framework-import-below-surfaces",
  meta: {
    type: "problem",
    docs: {
      description: "Only files under src/surfaces/ import an HTTP framework.",
      enforces: ["CAP-03"],
    },
    messages: {
      frameworkBelowSurface:
        `'{{source}}' is a transport concern and this file is not a surface. A capability that knows its transport is a defect: ${cite("CAP-03")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          surfaces: { type: "array", items: { type: "string" } },
          frameworks: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ frameworks: DEFAULT_FRAMEWORKS }],
  create(context, [options]) {
    if (located(context, options.surfaces, classifyFile(context).layer === "surface")) return {};
    return importVisitor(({ source, node }) => {
      if (!namesPackage(options.frameworks, source)) return;
      context.report({ node, messageId: "frameworkBelowSurface", data: { source } });
    });
  },
});
