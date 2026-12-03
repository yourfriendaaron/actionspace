/**
 * `no-surface-db-access` (`CAP-02`): a route reading a row itself skips
 * authorization, validation and the audit row.
 *
 * A database-handle export of `@yourfriendaaron/runtime-pg` is reported by
 * name or through the whole module. A type-only import carries no handle and
 * passes.
 *
 * Not caught: a handle passed as an argument, runtime-built specifiers, and
 * repositories under unlisted names (`store`, `dao`: add them to the options).
 */

import { createRule } from "../create-rule.js";
import { importVisitor } from "../imports.js";
import { classifyFile, located } from "../layout.js";
import { PERSISTENCE_HANDLES, PERSISTENCE_IMPORTS, isPersistenceImport, persistenceHandles } from "../persistence.js";
import { cite } from "../../cite.js";

type Options = [{ surfaces?: string[]; deny: string[]; handles: Record<string, readonly string[]> }];
type MessageIds = "dbInSurface" | "handleInSurface";

export default createRule<Options, MessageIds>({
  name: "no-surface-db-access",
  meta: {
    type: "problem",
    docs: {
      description: "A surface adapter never imports a database driver, an ORM, or a repository.",
      enforces: ["CAP-02"],
    },
    messages: {
      dbInSurface:
        `A surface must not import persistence ('{{source}}'). Surfaces call invoke(capability, input, ctx) and nothing else: ${cite("CAP-02")}.`,
      handleInSurface:
        `A surface must not import a database handle ({{names}} from '{{source}}'). Surfaces call invoke(capability, input, ctx) and nothing else: ${cite("CAP-02")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          surfaces: { type: "array", items: { type: "string" } },
          deny: { type: "array", items: { type: "string" } },
          handles: { type: "object", additionalProperties: { type: "array", items: { type: "string" } } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ deny: PERSISTENCE_IMPORTS, handles: PERSISTENCE_HANDLES }],
  create(context, [options]) {
    if (!located(context, options.surfaces, classifyFile(context).layer === "surface")) return {};

    return importVisitor(({ source, node, typeOnly }) => {
      if (typeOnly) return;
      const handles = persistenceHandles(source, node, options.handles);
      if (handles.length > 0) {
        context.report({ node, messageId: "handleInSurface", data: { source, names: handles.join(", ") } });
      } else if (isPersistenceImport(context, source, options.deny)) {
        context.report({ node, messageId: "dbInSurface", data: { source } });
      }
    });
  },
});
