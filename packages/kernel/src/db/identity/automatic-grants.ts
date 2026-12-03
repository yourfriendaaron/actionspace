/**
 * The automatic grants' spent marks (`0028_automatic_grant_spent.sql`,
 * `AUTHZ-14`): one row per person, app and role, written the first time a
 * declaration applies to the person. The only module that reads or writes
 * `kernel.automatic_grant_spent`. It has no delete: the runtime role holds
 * none on the table, so a revoke or removal never makes a role automatic
 * again.
 */

import type { SqlClient } from "../../db-client.js";

export interface AutomaticGrantStore {
  /**
   * Writes the person's spent mark for the app and role, and says whether
   * this unit wrote it: `false` when a mark already stands, so the grant was
   * spent before. A second sign-in at once waits on the key until the first
   * commits, then writes nothing.
   */
  spend(input: { subject: string; appName: string; roleName: string; at: Date }): Promise<boolean>;
}

export function createAutomaticGrantStore(client: SqlClient): AutomaticGrantStore {
  return {
    async spend(input) {
      const result = await client.query(
        `INSERT INTO kernel.automatic_grant_spent (subject, app_name, role_name, spent_at)
         VALUES ($1, $2, $3, $4::timestamptz)
         ON CONFLICT (subject, app_name, role_name) DO NOTHING
         RETURNING subject`,
        [input.subject, input.appName, input.roleName, input.at.toISOString()],
      );
      return result.rows.length > 0;
    },
  };
}
