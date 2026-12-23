/**
 * `COMMIT`, checked. A unit that caught a failed statement leaves its
 * transaction aborted, and PostgreSQL answers `COMMIT` on it with a rollback
 * and no error, so an unchecked commit reports as kept what was dropped.
 */

import type { Queryable } from "./types.js";

/**
 * Commits, or throws when PostgreSQL rolled back instead. A client that does
 * not pass the driver's `command` on is taken at its word.
 */
export async function commitOn(client: Queryable): Promise<void> {
  const ended = await client.query("COMMIT");
  if (ended.command === "ROLLBACK") {
    throw new Error(
      "runtime-pg: PostgreSQL rolled the transaction back at COMMIT, because a statement in it had failed and the failure was caught; nothing it wrote was kept.",
    );
  }
}
