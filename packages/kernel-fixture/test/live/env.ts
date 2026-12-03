/**
 * The fixture's live tier's one door to the process environment (`SEC-04`,
 * `no-raw-env`). Test-only. A missing or malformed `LIVE_DB_*` variable throws
 * at import.
 */

import { readLiveDbConfig } from "@yourfriendaaron/runtime-pg/test-support";
import type { LiveDbConfig } from "@yourfriendaaron/runtime-pg/test-support";

export const liveDbConfig: LiveDbConfig = readLiveDbConfig(process.env);
