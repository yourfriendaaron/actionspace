/**
 * The fixture app's migration directory, as its stack applies it after
 * runtime-pg's own: the PostgreSQL app's files, the change marks, the cloud
 * agents' tables (agent tasks and triggers, as-fsy.7, and held effects,
 * as-fsy.11, and agent leases, `CAP-32`) in the `agents` schema, the contacts domain and its
 * contact messages (`CNT-01`, `CNT-06`) in the `contacts` schema, and the fixture's own files under
 * `migrations/`. The rendered files are written fresh each time, from the
 * runtime-pg templates, so they never drift from them.
 */
import { cpSync, readdirSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  renderAgentLeasesMigration,
  renderAgentTasksMigration,
  renderChangeMarksMigration,
  renderContactMessagesMigration,
  renderContactsMigration,
  renderHeldEffectsMigration,
} from "@yourfriendaaron/runtime-pg";

/** The package's root from this file: `src/app/` in the source tree, `dist/server/src/app/` in the journeys' server build. */
const HERE = fileURLToPath(new URL(".", import.meta.url));
const PACKAGE_ROOT = join(HERE, HERE.includes(`${sep}dist${sep}server${sep}`) ? "../../../.." : "../..");
const POSTGRESQL_APP_MIGRATIONS = join(PACKAGE_ROOT, "../capability/src/examples/postgresql-app/migrations");
const FIXTURE_MIGRATIONS = join(PACKAGE_ROOT, "migrations");

/** Writes the app's migration files into `dir`, numbered in the order they apply. */
export function writeAppMigrations(dir: string): void {
  for (const name of readdirSync(POSTGRESQL_APP_MIGRATIONS)) {
    if (name.endsWith(".sql")) cpSync(join(POSTGRESQL_APP_MIGRATIONS, name), join(dir, name));
  }
  writeFileSync(join(dir, "0002_change_marks.sql"), renderChangeMarksMigration());
  for (const name of readdirSync(FIXTURE_MIGRATIONS)) {
    if (name.endsWith(".sql")) cpSync(join(FIXTURE_MIGRATIONS, name), join(dir, name));
  }
  // After the fixture's own: the agent runtime's records and the held effects its dispatch check keeps, and the leases that give a target one writer.
  writeFileSync(join(dir, "0100_agent_tasks.sql"), renderAgentTasksMigration());
  writeFileSync(join(dir, "0101_held_effects.sql"), renderHeldEffectsMigration());
  writeFileSync(join(dir, "0102_agent_leases.sql"), renderAgentLeasesMigration());
  // The contacts domain, then its contact messages in the same schema.
  writeFileSync(join(dir, "0103_contacts.sql"), renderContactsMigration());
  writeFileSync(join(dir, "0104_contact_messages.sql"), renderContactMessagesMigration());
}
