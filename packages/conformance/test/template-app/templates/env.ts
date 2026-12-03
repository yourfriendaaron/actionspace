/**
 * The adopter's live-tier env accessor `templates/deploy-principal.test.ts`
 * and `templates/job-claim.test.ts` import as `./env.js`: its
 * `test/live/env.ts`, the one door to `LIVE_DB_*` (`SEC-04`, `no-raw-env`).
 * Declared only, so the templates typecheck (`tsconfig.test.json` merges this
 * directory with the repository root through `rootDirs`); Vitest collects no
 * file here.
 */
import type { LiveDbConfig } from "@yourfriendaaron/runtime-pg/test-support";

export declare const liveDbConfig: LiveDbConfig;
