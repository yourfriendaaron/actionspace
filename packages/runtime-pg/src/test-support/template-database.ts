/**
 * Test-only: the live tier's migrate-once template database. Each migration
 * set is applied once, by the real runner (`applyMigrations`, its
 * `role-split.sql` whole), into a database named for a hash of the sets;
 * every test database then clones it
 * (`createIsolatedDatabase({ template })`), which takes milliseconds where
 * migrating takes seconds. Migration tests that replay from an empty database
 * do not use it.
 *
 * The build runs under a session advisory lock keyed on the template family,
 * from a connection to the configured database, never to the template: a clone
 * fails while any session is connected to its source. A finished template is
 * marked `IS_TEMPLATE true ALLOW_CONNECTIONS false`, so a database that exists
 * under the name but is not marked is a build that died part-way, and is
 * dropped and built again. Templates of the same family under another hash are
 * stale: each is unmarked, then dropped.
 *
 * The migrations run as a host's deploy does (`DATA-28`): the configured role,
 * as the host's administrator, creates the database and provisions every role
 * a `CREATE ROLE` in the sets names, then runs `provision`; then
 * `deployPrincipal`'s login, `<family>_deploy`, owns the database and applies
 * every set, a member of each set's `owner` and of each role a set's
 * statements hand ownership to (`OWNER TO`), and nothing more: no superuser,
 * `CREATEROLE`, `CREATEDB` or `BYPASSRLS`. A migration or role split that
 * needs one of those fails the build, as it would fail the first deploy, not
 * production. Roles are cluster-global, so the provisioned roles and the
 * login outlive the build; each the build created is marked the live tier's
 * (`LIVE_ROLE_MARKER`), the only kind `createRuntimeRoleDatabase` gives
 * `LOGIN`; a role that stood before the build stays unmarked.
 */

import { createHash } from "node:crypto";
import { Client } from "pg";
import { applyMigrations, isRoleCreatedElsewhere, readMigrations, readRoleSplit, roleCreatedBy } from "../migrate.js";
import type { Queryable } from "../types.js";
import type { LiveDbConfig } from "./live-db-config.js";
import { LiveDbConfigError, assertIdentifier, describeLiveDbConfig } from "./live-db-config.js";
import { driverConfig, withGrace } from "./isolated-database.js";
import { deployPrincipal } from "./deploy-principal.js";
import { markCreatedRoles, roleNames, rolesCreatedIn } from "./live-roles.js";

/** One migration directory, applied as its own app's ledger. */
export interface TemplateMigrationSet {
  readonly app: string;
  readonly dir: string | URL;
  /** Apply the directory's `role-split.sql` after its numbered files. Default true. */
  readonly roleSplit?: boolean;
  /** The migration owner the deploy login assumes for this set's numbered files (`DATA-05`); absent, it runs them as itself. */
  readonly owner?: string;
}

export interface TemplateDatabaseOptions {
  /**
   * The template family: a lowercase identifier of at most 40 characters. A
   * template of the same family and another hash is stale.
   */
  readonly family: string;
  /** Applied in order. */
  readonly sets: readonly TemplateMigrationSet[];
  /**
   * Statements the host's administrator runs once after provisioning the
   * roles and before the deploy login migrates, such as a login's session
   * default (`ALTER ROLE ... SET`), which a deploy login cannot set.
   */
  readonly provision?: readonly string[];
}

export interface TemplateDatabase {
  readonly name: string;
  /** The hash of the migration sets, as hex. */
  readonly hash: string;
  /** False where a template of this hash already stood. */
  readonly built: boolean;
  /** The stale templates dropped. */
  readonly dropped: readonly string[];
}

/** Changing how a template is built changes every name, so no run clones an old build. */
const BUILD_VERSION = "2";

const HASH_CHARS = 16;

const FAMILY_MAX = 40;

const CONNECTION_END_GRACE_MS = 10_000;

function checkedFamily(family: string): string {
  const checked = assertIdentifier(family);
  if (checked.length > FAMILY_MAX) {
    throw new LiveDbConfigError(
      `a template family is at most ${FAMILY_MAX} characters, so its database name stays an identifier; refusing "${checked}".`,
    );
  }
  return checked;
}

/** Over everything the build reads: `provision`, each set's app, owner, numbered files and `role-split.sql`. */
export function migrationSetHash(sets: readonly TemplateMigrationSet[], provision: readonly string[] = []): string {
  const hash = createHash("sha256");
  hash.update(`actionspace-template/${BUILD_VERSION}\n`);
  for (const statement of provision) hash.update(`provision ${createHash("sha256").update(statement).digest("hex")}\n`);
  for (const set of sets) {
    hash.update(`set ${set.app} owner ${set.owner ?? "none"}\n`);
    for (const file of readMigrations(set.dir)) hash.update(`file ${file.name} ${file.checksum}\n`);
    const split = set.roleSplit === false ? undefined : readRoleSplit(set.dir);
    hash.update(`role-split ${split?.checksum ?? "none"}\n`);
  }
  return hash.digest("hex");
}

/** `<family>_tpl_<hash>`, the name a build gives the template of these sets. */
export function templateDatabaseName(options: TemplateDatabaseOptions): string {
  return `${checkedFamily(options.family)}_tpl_${migrationSetHash(options.sets, options.provision).slice(0, HASH_CHARS)}`;
}

async function connected(config: LiveDbConfig, database: string, applicationName: string): Promise<Client> {
  const client = new Client(driverConfig(config, database, applicationName));
  client.on("error", () => undefined);
  try {
    await client.connect();
  } catch (cause) {
    await withGrace(client.end(), CONNECTION_END_GRACE_MS);
    // Identifiers only: the password never reaches the message.
    throw new LiveDbConfigError(
      `could not connect to ${describeLiveDbConfig(config)} for database ${database}: ` +
        `${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  return client;
}

async function dropTemplate(admin: Client, name: string): Promise<void> {
  const database = assertIdentifier(name);
  // A template cannot be dropped while it is marked one.
  await admin.query(`ALTER DATABASE ${database} WITH IS_TEMPLATE false`);
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
}

/** Every statement of the set's files: its numbered files and, unless it applies none, its role split. */
function statementsOf(set: TemplateMigrationSet): string[] {
  const split = set.roleSplit === false ? undefined : readRoleSplit(set.dir);
  return [...readMigrations(set.dir), ...(split === undefined ? [] : [split])].flatMap((file) => [...file.statements]);
}

/** The roles a statement hands ownership to: `ALTER ... OWNER TO <role>`. */
function ownersNamedIn(statement: string): string[] {
  return [...statement.matchAll(/\bOWNER\s+TO\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))/gi)].map(
    (match) => match[1] ?? (match[2] ?? "").toLowerCase(),
  );
}

function sessionOf(client: Client): Queryable {
  return {
    query: async (text, values) => {
      const result = await client.query(text, values as unknown[] | undefined);
      return { rows: result.rows as Record<string, unknown>[] };
    },
  };
}

async function build(config: LiveDbConfig, admin: Client, name: string, family: string, options: TemplateDatabaseOptions): Promise<void> {
  const database = assertIdentifier(name);
  const sets = options.sets;
  await admin.query(`CREATE DATABASE ${database}`);
  try {
    const administrator = sessionOf(admin);
    const before = await roleNames(administrator);
    const statements = sets.flatMap(statementsOf);
    // The host's administrator provisions the roles once; the runner sends no
    // `CREATE ROLE` for a role that stands (`applyRoleSplit`).
    for (const statement of statements) {
      if (roleCreatedBy(statement) === undefined) continue;
      await admin.query(statement).catch((cause: unknown) => {
        if (!isRoleCreatedElsewhere(cause)) throw cause;
      });
    }
    const named = new Set(statements.flatMap((statement) => [...rolesCreatedIn(statement)]));
    await markCreatedRoles(administrator, before, named);
    for (const statement of options.provision ?? []) await admin.query(statement);
    const owners = [
      ...new Set([
        ...sets.flatMap((set) => (set.owner === undefined ? [] : [assertIdentifier(set.owner)])),
        ...statements.flatMap(ownersNamedIn).filter((role) => named.has(role)),
      ]),
    ].sort();
    const url = await deployPrincipal(config, { login: `${family}_deploy`, database, memberOf: owners });
    const runner = new Client({ connectionString: url, application_name: `actionspace-runtime-pg-template/${database}` });
    runner.on("error", () => undefined);
    try {
      await runner.connect();
      const session = sessionOf(runner);
      for (const set of sets) {
        await applyMigrations(session, {
          app: set.app,
          dir: set.dir,
          roleSplit: set.roleSplit !== false,
          ...(set.owner === undefined ? {} : { owner: set.owner }),
        });
      }
    } finally {
      await withGrace(runner.end(), CONNECTION_END_GRACE_MS);
    }
    await admin.query(`ALTER DATABASE ${database} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`);
  } catch (cause) {
    // A half-built template is never left for a clone to copy.
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => undefined);
    throw cause;
  }
}

/**
 * Ensures the template of `options.sets` stands and drops its family's stale
 * ones. Safe to call from every test file at once: the advisory lock makes one
 * caller build while the others wait, then find it built.
 */
export async function prepareTemplateDatabase(
  config: LiveDbConfig,
  options: TemplateDatabaseOptions,
): Promise<TemplateDatabase> {
  const family = checkedFamily(options.family);
  const hash = migrationSetHash(options.sets, options.provision);
  const name = assertIdentifier(`${family}_tpl_${hash.slice(0, HASH_CHARS)}`);
  if (name === config.database) {
    throw new LiveDbConfigError(`refusing to build a template over "${name}": it is the configured database (LIVE_DB_NAME).`);
  }

  const admin = await connected(config, config.database, `actionspace-runtime-pg-template-admin/${family}`);
  const lockKey = `actionspace-template:${family}`;
  try {
    await admin.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey]);
    try {
      const found = await admin.query<{ datistemplate: boolean }>(
        "SELECT datistemplate FROM pg_database WHERE datname = $1",
        [name],
      );
      const standing = found.rows[0];
      let built = false;
      if (standing === undefined || !standing.datistemplate) {
        if (standing !== undefined) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        await build(config, admin, name, family, options);
        built = true;
      }
      const stale = await admin.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE datname ~ $1 AND datname <> $2 ORDER BY datname",
        [`^${family}_tpl_[0-9a-f]{${HASH_CHARS}}$`, name],
      );
      const dropped: string[] = [];
      for (const row of stale.rows) {
        await dropTemplate(admin, row.datname);
        dropped.push(row.datname);
      }
      return { name, hash, built, dropped };
    } finally {
      await admin.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]).catch(() => undefined);
    }
  } finally {
    await withGrace(admin.end(), CONNECTION_END_GRACE_MS);
  }
}
