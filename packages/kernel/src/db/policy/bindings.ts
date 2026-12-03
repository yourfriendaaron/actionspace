/**
 * Which app a service principal is bound to (`kernel.service_app_binding`):
 * the one read the calling-app check makes (`domain/caller-app.ts`). Its own
 * factory, apart from the spend-policy store, so a capability that only asks
 * which app calls it reaches no delete (`CAP-08`).
 */

import type { SqlClient } from "../../db-client.js";

export interface ServiceBindings {
  /** The app `serviceId` is bound to, or `undefined` when it is unbound. */
  boundAppOf(serviceId: string): Promise<string | undefined>;
}

export function createServiceBindings(client: SqlClient): ServiceBindings {
  return {
    async boundAppOf(serviceId) {
      const result = await client.query(`SELECT app_name FROM kernel.service_app_binding WHERE service_id = $1`, [serviceId]);
      const raw = result.rows[0];
      return raw === undefined ? undefined : String(raw["app_name"]);
    },
  };
}
