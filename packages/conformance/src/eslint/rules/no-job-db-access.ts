/**
 * `no-job-db-access` (`ARCH-23`): a job that reads or writes a row itself is
 * the capability's implementation, run outside authorization and the audit
 * row. A job file is one under `src/jobs/`; a domain called `jobs` under
 * another layer is not. Reported: a driver, ORM or repository import, and a
 * database-handle export of `@yourfriendaaron/runtime-pg` by name or through
 * the whole module.
 *
 * Not caught: a handle passed as an argument, runtime-built specifiers,
 * repositories under unlisted names (`store`, `dao`: add them to the options),
 * and a job file outside `src/jobs/` (name it in `jobs`). A type-only import
 * carries no handle and passes.
 */

import { createRule } from "../create-rule.js";
import { importVisitor } from "../imports.js";
import { classifyFile, located } from "../layout.js";
import { PERSISTENCE_HANDLES, PERSISTENCE_IMPORTS, isPersistenceImport, persistenceHandles } from "../persistence.js";
import { cite } from "../../cite.js";

type Options = [{ jobs?: string[]; deny: string[]; handles: Record<string, readonly string[]> }];
type MessageIds = "dbInJob" | "handleInJob";

export default createRule<Options, MessageIds>({
  name: "no-job-db-access",
  meta: {
    type: "problem",
    docs: {
      description: "A job file never imports a database driver, an ORM, or a repository.",
      enforces: ["ARCH-23"],
    },
    messages: {
      dbInJob:
        `A job must not import persistence ('{{source}}'). A job obtains a delegated token, invokes a capability and records the outcome: ${cite("ARCH-23")}.`,
      handleInJob:
        `A job must not import a database handle ({{names}} from '{{source}}'). A job obtains a delegated token, invokes a capability and records the outcome: ${cite("ARCH-23")}.`,
    },
    schema: [
      {
        type: "object",
        properties: {
          jobs: { type: "array", items: { type: "string" } },
          deny: { type: "array", items: { type: "string" } },
          handles: { type: "object", additionalProperties: { type: "array", items: { type: "string" } } },
        },
        additionalProperties: false,
      },
    ],
  },
  defaultOptions: [{ deny: PERSISTENCE_IMPORTS, handles: PERSISTENCE_HANDLES }],
  create(context, [options]) {
    if (!located(context, options.jobs, classifyFile(context).layer === "job")) return {};

    return importVisitor(({ source, node, typeOnly }) => {
      if (typeOnly) return;
      const handles = persistenceHandles(source, node, options.handles);
      if (handles.length > 0) {
        context.report({ node, messageId: "handleInJob", data: { source, names: handles.join(", ") } });
      } else if (isPersistenceImport(context, source, options.deny)) {
        context.report({ node, messageId: "dbInJob", data: { source } });
      }
    });
  },
});
