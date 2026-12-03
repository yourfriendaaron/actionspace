/**
 * The invocation's own unit of work (`DATA-14`): the one handle a kernel
 * handler reads and writes through, so its rows and the pipeline's staged
 * audit row commit together or not at all (`AUD-10`, `contracts/capability.md`
 * "The pipeline" step 7) on every surface. A store bound to the pool instead
 * autocommits each statement, and a refused audit then leaves the write behind.
 */

import { InternalError } from "@yourfriendaaron/capability";
import type { InvocationContext } from "@yourfriendaaron/capability";
import type { SqlClient } from "../db-client.js";

/** A context with no `db` is a composition-root defect, refused before any work. */
export function unitOf(ctx: InvocationContext, capability: string): SqlClient {
  const handle = ctx.db;
  if (handle === undefined) {
    throw new InternalError(
      `${capability}: the invocation has no unit of work to run inside (DATA-14).`,
    );
  }
  return handle as SqlClient;
}
