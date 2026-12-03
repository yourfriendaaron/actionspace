/**
 * The live template runtime-pg's own suites clone (`prepareTemplateDatabase`):
 * the control-table migrations, then `runtime-roles/role-split.sql` whole, as
 * the deploy login; the invocation role's login default, which the host's
 * administrator sets, is its `provision`, so the live tier proves a role's own
 * settings reach code under test.
 * `global-setup.ts` builds it once per run; `support.ts` asks for it again,
 * which finds it built, so one file run alone still has it.
 */

import { fileURLToPath } from "node:url";
import { RUNTIME_PG_MIGRATIONS } from "../../src/types.js";
import type { TemplateDatabaseOptions } from "../../src/test-support/index.js";

export const LIVE_TEMPLATE: TemplateDatabaseOptions = {
  family: "runtime_pg_live",
  provision: ["ALTER ROLE runtime_pg_live_invocation SET statement_timeout = '20s'"],
  sets: [
    { app: "runtime-pg", dir: RUNTIME_PG_MIGRATIONS },
    { app: "runtime-pg-live-roles", dir: fileURLToPath(new URL("./runtime-roles/", import.meta.url)) },
  ],
};

/** The roles `runtime-roles/role-split.sql` creates. */
export const LIVE_ROLES = {
  owner: "runtime_pg_live_owner",
  invocation: "runtime_pg_live_invocation",
  domain: "runtime_pg_live_domain",
  drain: "runtime_pg_live_drain",
  prune: "runtime_pg_live_prune",
} as const;
