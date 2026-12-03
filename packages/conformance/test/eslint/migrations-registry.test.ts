/** `migrations-through-runner` (`DATA-03`, `DATA-04`) and `capability-file-path` (`CAP-04`). */

import capabilityFilePath from "../../src/eslint/rules/capability-file-path.js";
import migrationsThroughRunner from "../../src/eslint/rules/migrations-through-runner.js";
import { jsxTester, surfaceFile, tester } from "./tester.js";

const domainCapability = "/repo/apps/crm/src/capabilities/crm/firm.ts";
const flatCapability = "/repo/apps/crm/src/capabilities/firm.ts";
const repository = "/repo/apps/crm/src/db/crm/firms.ts";
const script = "/repo/apps/crm/scripts/reset-local.ts";
const ddl = [{ messageId: "ddlOutsideMigrations" as const }];
const outside = [{ messageId: "defineOutsideCapabilities" as const }];

const main = "/repo/apps/crm/src/main.ts";
const runner = [{ messageId: "runnerCall" as const }];
const sync = [{ messageId: "schemaSync" as const }];
const builder = [{ messageId: "schemaBuilder" as const }];
const notSql = [{ messageId: "notSql" as const }];

tester.run("migrations-through-runner", migrationsThroughRunner, {
  valid: [
    // Reads and writes of rows are no schema change.
    { code: "await db.query('SELECT id FROM crm.firms WHERE id = $1', [id]);", filename: repository },
    { code: "await db.query(`UPDATE crm.firms SET name = $1 WHERE id = $2`, [name, id]);", filename: repository },
    // A temporary table is session scratch, and so is what the file does to it.
    { code: "await db.query('CREATE TEMP TABLE batch (id text) ON COMMIT DROP');", filename: repository },
    { code: "await db.query('CREATE TEMPORARY TABLE batch (id text)');", filename: repository },
    {
      code: "await db.query('CREATE TEMP TABLE batch (id text)'); await db.query('CREATE INDEX ON batch (id)'); await db.query('DROP TABLE batch');",
      filename: repository,
    },
    { code: "await db.query('DROP TABLE IF EXISTS batch'); await db.query('create temp table batch (id text)');", filename: repository },
    // Prose that names a statement has no SQL structure after the noun.
    { code: "throw new Error('no CREATE TABLE found in the migrations');", filename: repository },
    { code: "throw new Conflict('create policy: number already in use');", filename: repository },
    { code: "define({ summary: 'create policy for a customer' });", filename: repository },
    { code: "log.info('drop trigger requested');", filename: repository },
    { code: "const title = 'create table booking';", filename: repository },
    { code: "const title = 'alter type of the contact';", filename: repository },
    { code: "define({ description: 'create view of a firm for export' });", filename: repository },
    { code: "const labels = { 'create view': 'create view' };", filename: repository },
    { code: "const HEADING = 'CREATE VIEW';", filename: repository },
    { code: "log.error('CREATE TABLE failed');", filename: repository },
    { code: "log.warn('could not create index on startup');", filename: repository },
    { code: "const note = 'we alter table to add a column in a migration';", filename: repository },
    { code: "const label = 'Create table of contents';", filename: "/repo/apps/crm/ui/toc.tsx" },
    { code: "const pattern = /^CREATE\\s+TABLE\\b/i;", filename: repository },
    // A test, and a file the option names as scratch.
    { code: "await db.query('CREATE TABLE t (id text)');", filename: "/repo/apps/crm/test/live/firms.test.ts" },
    { code: "await db.query('DROP SCHEMA crm CASCADE');", filename: script, options: [{ scratch: ["**/scripts/reset-local.ts"] } as never] },
    // The runner.
    { code: "import { applyMigrations } from '@yourfriendaaron/runtime-pg'; await applyMigrations(db, { app: 'crm', dir });", filename: "/repo/apps/crm/scripts/migrate.ts" },
    // A type-only import runs nothing.
    { code: "import type { MigrationBuilder } from 'node-pg-migrate';", filename: repository },
    // A sync that is no schema sync.
    { code: "await calendar.sync();", filename: "/repo/apps/crm/src/connectors/calendar/acme.ts" },
    { code: "await calendar.synchronize(account, { since });", filename: "/repo/apps/crm/src/connectors/calendar/acme.ts" },
    { code: "const options = { synchronize: false };", filename: repository },
    { code: "const mirror = { synchronize: mode, target };", filename: repository },
    { code: "const built = schema.parse(input);", filename: repository },
  ],
  invalid: [
    { code: "await db.query('CREATE TABLE crm.firms (id text PRIMARY KEY)');", filename: repository, errors: ddl },
    { code: "await db.query(`ALTER TABLE crm.firms ADD COLUMN ${column} text`);", filename: repository, errors: ddl },
    { code: "await db.query('create unique index idx_firms_name on crm.firms (name)');", filename: surfaceFile, errors: ddl },
    { code: "await db.query('Create Table firms (id text)');", filename: repository, errors: ddl },
    { code: "await db.execute(sql`DROP INDEX CONCURRENTLY idx_firms_name`);", filename: repository, errors: ddl },
    { code: "const boot = `\n  CREATE SCHEMA IF NOT EXISTS crm;\n  CREATE TABLE IF NOT EXISTS crm.firms (id text);\n`;", filename: main, errors: ddl },
    { code: "await db.query('SELECT 1; DROP TABLE crm.firms');", filename: repository, errors: ddl },
    { code: "await db.query('CREATE OR REPLACE FUNCTION touch() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql');", filename: repository, errors: ddl },
    { code: "await db.query('CREATE MATERIALIZED VIEW crm.totals AS SELECT 1');", filename: repository, errors: ddl },
    // A bare name is a statement once it is handed to a query call.
    { code: "await db.query('DROP TABLE firms');", filename: repository, errors: ddl },
    { code: "await db.query('CREATE TEMP TABLE batch (id text)'); await db.query('DROP TABLE firms');", filename: repository, errors: ddl },
    // After a leading comment, and inside a DO body.
    { code: "await db.query('/* housekeeping */ ALTER TABLE firms ADD COLUMN note text');", filename: repository, errors: ddl },
    { code: "await db.query(`DO $$ BEGIN CREATE INDEX idx_firms_name ON crm.firms (name); END $$`);", filename: repository, errors: ddl },
    // Held in a variable first, or in a list: the text is read wherever it sits.
    { code: "const statement = 'ALTER TABLE crm.firms DROP COLUMN name'; await run(statement);", filename: repository, errors: ddl },
    { code: "export const SETUP = ['CREATE EXTENSION IF NOT EXISTS pgcrypto'];", filename: script, errors: ddl },
    // A partition made at run time is a schema change with no migration file.
    {
      code: "await db.query(`CREATE TABLE IF NOT EXISTS audit.events_${month} PARTITION OF audit.events FOR VALUES FROM ($1) TO ($2)`);",
      filename: repository,
      errors: [{ messageId: "runtimePartition" }],
    },
    // A source file in a migrations directory is no migration, wherever the directory sits.
    { code: "export const up = 'CREATE TABLE crm.firms (id text PRIMARY KEY)'; export const down = 'DROP TABLE crm.firms';", filename: "/repo/apps/crm/migrations/0001_firms.ts", errors: [...notSql, ...ddl, ...ddl] },
    { code: "export async function up(knex) { await knex.schema.createTable('firms', (t) => t.text('id')); }", filename: "/repo/apps/crm/src/db/migrations/0002_firms.ts", errors: [...notSql, ...builder] },
    {
      code: "import { Umzug } from 'umzug'; import { migrate } from 'drizzle-orm/node-postgres/migrator'; await sequelize.sync();",
      filename: "/repo/apps/crm/src/db/migrations/run.ts",
      errors: [...notSql, { messageId: "foreignRunner" }, { messageId: "foreignRunner" }, ...sync],
    },
    { code: "await db.query('DROP TABLE crm.firms');", filename: "/repo/apps/crm/src/capabilities/crm/migrations/fix.ts", errors: [...notSql, ...ddl] },
    { code: "export {};", filename: "/repo/apps/crm/migrations/0004_tags.down.ts", errors: notSql },
    // Another runner, by import, re-export, require and dynamic import.
    { code: "import { migrate } from 'drizzle-orm/node-postgres/migrator';", filename: script, errors: [{ messageId: "foreignRunner" }] },
    { code: "import runner from 'node-pg-migrate';", filename: script, errors: [{ messageId: "foreignRunner" }] },
    { code: "export { Umzug } from 'umzug';", filename: repository, errors: [{ messageId: "foreignRunner" }] },
    { code: "const { pushSchema } = require('drizzle-kit/api');", filename: script, errors: [{ messageId: "foreignRunner" }] },
    { code: "const kit = await import('drizzle-kit/api');", filename: script, errors: [{ messageId: "foreignRunner" }] },
    // A runner reached off a root import.
    { code: "import knex from 'knex'; await knex(config).migrate.latest();", filename: script, errors: runner },
    { code: "await db.migrate.rollback();", filename: script, errors: runner },
    { code: "import { Migrator } from 'kysely'; const migrator = new Migrator({ db, provider });", filename: script, errors: runner },
    { code: "await dataSource.runMigrations();", filename: main, errors: runner },
    { code: "await migrator.migrateToLatest();", filename: script, errors: runner },
    // A schema builder.
    { code: "await knex.schema.createTable('firms', (t) => { t.text('id'); });", filename: repository, errors: builder },
    { code: "await db.schema.alterTable('firms').addColumn('note', 'text').execute();", filename: repository, errors: builder },
    { code: "await db.schema.dropTable('firms').execute();", filename: repository, errors: builder },
    { code: "await orm.getSchemaGenerator().createSchema();", filename: main, errors: builder },
    // Schema sync from the model, on any receiver.
    { code: "await sequelize.sync({ alter: true });", filename: main, errors: sync },
    { code: "await Firm.sync({ alter: true });", filename: main, errors: sync },
    { code: "await deps.dataSource.synchronize();", filename: main, errors: sync },
    { code: "await AppDataSource.synchronize();", filename: main, errors: sync },
    { code: "await ds.synchronize(true);", filename: main, errors: sync },
    { code: "new DataSource({ type: 'postgres', synchronize: true });", filename: main, errors: sync },
    { code: "new DataSource({ type: 'postgres', synchronize: env.SYNC });", filename: main, errors: sync },
    { code: "await orm.getSchemaGenerator().updateSchema();", filename: main, errors: sync },
    { code: "await orm.schema.refreshDatabase();", filename: main, errors: sync },
  ],
});

tester.run("capability-file-path", capabilityFilePath, {
  valid: [
    { code: "import { define } from '@yourfriendaaron/capability'; export const createFirm = define({ name: 'create_firm' });", filename: domainCapability },
    { code: "import * as runtime from '@yourfriendaaron/capability'; export const createFirm = runtime.define({ name: 'create_firm' });", filename: domainCapability },
    // What a surface, a composition root and a job take from the runtime.
    { code: "import { registry, mountRest, createInvoker } from '@yourfriendaaron/capability'; mountRest(app, registry.all(), invoke);", filename: surfaceFile },
    { code: "import type { define } from '@yourfriendaaron/capability';", filename: surfaceFile },
    { code: "import { type define, NotFound } from '@yourfriendaaron/capability';", filename: surfaceFile },
    // Another `define`.
    { code: "customElements.define('firm-card', FirmCard);", filename: "/repo/apps/crm/ui/firm-card.ts" },
    { code: "import { define } from './elements.js'; define('firm-card');", filename: "/repo/apps/crm/ui/firm-card.ts" },
    // A registry from a local module handed a value: unreadable here, and the module that exports it is reported.
    { code: "import { registry } from './registry.js'; registry.define(spec);", filename: surfaceFile },
    { code: "import { define } from '@yourfriendaaron/capability'; export const createFirm = define({ required_scope: 'crm:firm.create' });", filename: domainCapability },
    // A test defines where it stands.
    { code: "import { define } from '@yourfriendaaron/capability'; define({ name: 'create_firm' });", filename: "/repo/apps/crm/test/firm.test.ts" },
    { code: "import { Registry } from '@yourfriendaaron/capability'; new Registry().define(cap);", filename: "/repo/apps/crm/src/capabilities/crm/firm.test.ts" },
    // A copy-ready file the option names.
    {
      code: "import { define } from '@yourfriendaaron/capability'; export const createFirm = define({});",
      filename: "/repo/templates/capability-example.ts",
      options: [{ capabilities: ["**/src/capabilities/*/*", "templates/capability-example.ts"], packages: ["@yourfriendaaron/capability"], tests: [], surfaces: [] }],
    },
  ],
  invalid: [
    { code: "import { define } from '@yourfriendaaron/capability'; export const createFirm = define({ name: 'create_firm' });", filename: surfaceFile, errors: outside },
    // Directly under the layer, with no domain directory.
    { code: "import { define } from '@yourfriendaaron/capability'; export const createFirm = define({});", filename: flatCapability, errors: outside },
    // Deeper than `<domain>/<resource>.ts`.
    { code: "import { define } from '@yourfriendaaron/capability';", filename: "/repo/apps/crm/src/capabilities/crm/firms/create.ts", errors: outside },
    { code: "import { define } from '@yourfriendaaron/capability';", filename: "/repo/apps/crm/src/domain/crm/firm.ts", errors: outside },
    // Under another local name.
    { code: "import { define as declare } from '@yourfriendaaron/capability'; declare({});", filename: surfaceFile, errors: outside },
    // Off the whole module, by member, by computed member and by destructuring.
    { code: "import * as runtime from '@yourfriendaaron/capability'; runtime.define({});", filename: surfaceFile, errors: outside },
    { code: "import * as runtime from '@yourfriendaaron/capability'; const make = runtime['define'];", filename: surfaceFile, errors: outside },
    { code: "import * as runtime from '@yourfriendaaron/capability'; const { define } = runtime;", filename: surfaceFile, errors: outside },
    { code: "import * as runtime from '@yourfriendaaron/capability'; const { NotFound, ...rest } = runtime;", filename: surfaceFile, errors: outside },
    // Off the registry, the class, and a name that holds either.
    { code: "import { registry } from '@yourfriendaaron/capability'; registry.define({});", filename: surfaceFile, errors: outside },
    { code: "import { Registry } from '@yourfriendaaron/capability'; new Registry().define({});", filename: surfaceFile, errors: outside },
    { code: "import { Registry } from '@yourfriendaaron/capability'; const mine = new Registry(); mine.define({});", filename: surfaceFile, errors: outside },
    { code: "import * as runtime from '@yourfriendaaron/capability'; const r = runtime.registry; r.define({});", filename: surfaceFile, errors: outside },
    { code: "import { registry as all } from '@yourfriendaaron/capability'; const { define } = all;", filename: surfaceFile, errors: outside },
    // A re-export hands it on, from a capability file too.
    { code: "export { define } from '@yourfriendaaron/capability';", filename: "/repo/apps/crm/src/lib/runtime.ts", errors: [{ messageId: "defineReexported" }] },
    { code: "export { define as declare } from '@yourfriendaaron/capability';", filename: domainCapability, errors: [{ messageId: "defineReexported" }] },
    { code: "export * from '@yourfriendaaron/capability';", filename: "/repo/apps/crm/src/lib/runtime.ts", errors: [{ messageId: "defineReexported" }] },
    // The carriers, the whole module, and a local name or value that stands for any of them.
    { code: "export { registry } from '@yourfriendaaron/capability';", filename: "/repo/apps/crm/src/lib/runtime.ts", errors: [{ messageId: "defineReexported" }] },
    { code: "export { Registry as Caps } from '@yourfriendaaron/capability';", filename: "/repo/apps/crm/src/lib/runtime.ts", errors: [{ messageId: "defineReexported" }] },
    { code: "import * as rt from '@yourfriendaaron/capability'; export default rt;", filename: "/repo/apps/crm/src/lib/runtime.ts", errors: [{ messageId: "defineReexported" }] },
    { code: "import * as rt from '@yourfriendaaron/capability'; export { rt };", filename: "/repo/apps/crm/src/lib/runtime.ts", errors: [{ messageId: "defineReexported" }] },
    { code: "import { Registry } from '@yourfriendaaron/capability'; export const registry = new Registry();", filename: "/repo/apps/crm/src/registry.ts", errors: [{ messageId: "defineReexported" }] },
    { code: "import { define } from '@yourfriendaaron/capability'; export { define };", filename: domainCapability, errors: [{ messageId: "defineReexported" }] },
    { code: "import { define } from '@yourfriendaaron/capability'; export const declare = define;", filename: domainCapability, errors: [{ messageId: "defineReexported" }] },
    { code: "import { registry } from '@yourfriendaaron/capability'; export const declare = registry.define;", filename: domainCapability, errors: [{ messageId: "defineReexported" }] },
    // A descriptor handed to a registry or a `define` from a local module.
    { code: "import { registry } from './registry.js'; registry.define({ name: 'create_firm', required_scope: 'crm:firm.create' });", filename: surfaceFile, errors: outside },
    { code: "import { define } from '../lib/runtime.js'; define({ name: 'create_firm', required_scope: SCOPES.CREATE });", filename: surfaceFile, errors: outside },
    // A directory named for a surface is no domain.
    { code: "import { define } from '@yourfriendaaron/capability'; export const createFirm = define({});", filename: "/repo/apps/crm/src/capabilities/rest/firm.ts", errors: [{ messageId: "groupedBySurface" }] },
    { code: "import { registry } from '@yourfriendaaron/capability'; registry.define({});", filename: "/repo/apps/crm/src/capabilities/mcp/tools.ts", errors: [{ messageId: "groupedBySurface" }] },
  ],
});

jsxTester.run("migrations-through-runner in an interface file", migrationsThroughRunner, {
  valid: [{ code: "export const Toolbar = () => <Button label=\"create view\" />;", filename: "/repo/apps/crm/ui/toolbar.tsx" }],
  invalid: [],
});
