/**
 * The subject lock a per-subject quota check takes (`DATA-27`): a
 * transaction-scoped advisory lock keyed on the resource type and the
 * subject, taken in the unit that inserts, before it counts. A second unit's
 * check for the same subject waits at the lock until the first unit's insert
 * commits or rolls back, then counts that row, so two concurrent inserts never
 * both pass the count. The lock ends with the transaction; nothing releases it.
 *
 * The key is the pair as one unambiguous text (a JSON array), hashed to the
 * lock's 64 bits by `hashtextextended`. Two pairs that collide only share a
 * lock: they wait on each other, and neither passes a count it should not.
 */

import type { Queryable } from "./types.js";
import { releasesBetweenStatements } from "./unit-of-work.js";

export interface SubjectLockKey {
  /** The quota's resource type, `<domain>.<resource>`. */
  resource_type: string;
  /** The subject the quota counts for: a user's sub, an account id. */
  subject: string;
}

/**
 * Takes the subject's lock on `unit`, the inserting unit's handle or a
 * transaction's client, and holds it until that transaction ends. A read
 * unit that releases its connection between statements is refused: the lock
 * would end with the statement that took it.
 */
export async function lockSubject(unit: unknown, key: SubjectLockKey): Promise<void> {
  if (releasesBetweenStatements(unit)) {
    throw new Error("runtime-pg: lockSubject runs in the unit that inserts; this read unit releases its connection between statements, so the lock would end with its statement (DATA-27).");
  }
  if (typeof key.resource_type !== "string" || key.resource_type === "" || typeof key.subject !== "string" || key.subject === "") {
    throw new Error("runtime-pg: a subject lock's resource_type and subject are non-empty strings.");
  }
  const db = unit as Queryable;
  if (typeof db?.query !== "function") throw new Error("runtime-pg: lockSubject needs the inserting unit's handle.");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended(jsonb_build_array($1::text, $2::text)::text, 0))", [
    key.resource_type,
    key.subject,
  ]);
}
