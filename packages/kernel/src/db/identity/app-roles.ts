/**
 * The roles `read_app_roles` answers an app (`IDN-12` 12c): for each subject
 * that holds at least one role on `appName` now, its role names on that app,
 * sorted, read from the grants themselves, so a grant, revoke or removal
 * shows in the next read with no sign-in between. A subject with no role on
 * `appName` is absent. Reads nothing beside the role names: no address, name,
 * invite, sign-in or role on another app.
 */

import type { SqlClient } from "../../db-client.js";
import { toStringArray } from "../columns.js";

export async function readAppRoles(
  client: SqlClient,
  input: { appName: string; subjects: readonly string[] },
): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  if (input.subjects.length === 0) return found;
  const result = await client.query(
    `SELECT g.user_subject, array_agg(DISTINCT r.name ORDER BY r.name) AS role_names
       FROM kernel.user_app_role g
       JOIN kernel.role r ON r.id = g.role_id
       JOIN kernel.app a ON a.id = g.app_id
      WHERE g.user_subject = ANY($1::text[]) AND a.name = $2
      GROUP BY g.user_subject`,
    [[...input.subjects], input.appName],
  );
  for (const raw of result.rows) found.set(String(raw["user_subject"]), toStringArray(raw["role_names"]));
  return found;
}
