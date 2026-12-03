/**
 * The machine grant reconcile's store (`IDN-11`): it finds the principal a
 * committed list names and writes that list onto it in place. It runs as the
 * migration owner inside the reconcile's one transaction; the runtime role
 * holds no `UPDATE` on a principal's scopes.
 *
 * Each read locks the rows it returns (`FOR UPDATE`), so the old list a change
 * records is the list the write replaced. A revoked principal is never
 * written: revoke is terminal.
 *
 * SECURITY: every statement is parameterized (`SEC-06`); no secret, hash or
 * verifier is read.
 */

import type { SqlClient } from "../../db-client.js";
import { toStringArray } from "../columns.js";

/** A principal as the reconcile reads it. */
export interface MachineGrantPrincipal {
  id: string;
  name: string;
  scopes: string[];
  revoked: boolean;
}

export interface MachineGrantStore {
  /** The principal of the registered agent client of that name, or `undefined` before it is provisioned. */
  principalOfConnector(name: string): Promise<MachineGrantPrincipal | undefined>;
  /** Every service principal bound to the app, revoked ones included, by id. */
  principalsBoundTo(app: string): Promise<MachineGrantPrincipal[]>;
  /** Writes the list onto a principal that is not revoked; `false` when none was written. */
  setScopes(id: string, scopes: readonly string[]): Promise<boolean>;
}

function toPrincipal(raw: Record<string, unknown>): MachineGrantPrincipal {
  return {
    id: String(raw["id"]),
    name: String(raw["name"]),
    scopes: toStringArray(raw["scopes"]),
    revoked: raw["revoked_at"] !== null && raw["revoked_at"] !== undefined,
  };
}

export function createMachineGrantStore(client: SqlClient): MachineGrantStore {
  return {
    async principalOfConnector(name) {
      const result = await client.query(
        `SELECT p.id, p.name, p.scopes, p.revoked_at
           FROM kernel.app AS a
           JOIN kernel.service_principal AS p ON p.id = a.id
          WHERE a.name = $1 AND a.is_agent_client AND a.kind = 'registered'
            FOR UPDATE OF p`,
        [name],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toPrincipal(raw);
    },

    async principalsBoundTo(app) {
      const result = await client.query(
        `SELECT p.id, p.name, p.scopes, p.revoked_at
           FROM kernel.service_app_binding AS b
           JOIN kernel.service_principal AS p ON p.id = b.service_id
          WHERE b.app_name = $1
          ORDER BY p.id ASC
            FOR UPDATE OF p`,
        [app],
      );
      return result.rows.map((raw) => toPrincipal(raw as Record<string, unknown>));
    },

    async setScopes(id, scopes) {
      const result = await client.query(
        `UPDATE kernel.service_principal
            SET scopes = $2::text[]
          WHERE id = $1 AND revoked_at IS NULL
          RETURNING id`,
        [id, [...scopes]],
      );
      return result.rows.length > 0;
    },
  };
}
