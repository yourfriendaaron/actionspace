/**
 * The kernel's notification staging port (`NTF-03`): runtime-pg's staging
 * over `kernel.notifications`, on the invocation's own unit, so a staged row
 * commits or rolls back with the change and the pipeline counts it on the
 * change's audit row (`AUD-06e`). The runtime role holds `INSERT` on the
 * staging columns alone (`role-split.sql`).
 */

import { createPgNotificationStaging, notificationsTables } from "@yourfriendaaron/runtime-pg";
import type { NotificationStagingPort, UnitHandle } from "@yourfriendaaron/capability";
import type { SqlClient } from "../../db-client.js";

export function createKernelNotificationStaging(now?: () => Date): NotificationStagingPort {
  return createPgNotificationStaging({
    tables: notificationsTables("kernel"),
    handleOf: (unit: UnitHandle) => unit.handle as SqlClient,
    ...(now === undefined ? {} : { now }),
  });
}
