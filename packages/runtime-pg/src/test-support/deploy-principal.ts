/**
 * Test-only: the deploy principal migrations are proven under (`DATA-28`). A
 * managed host's deploy login is no superuser and holds no `CREATEROLE`,
 * `CREATEDB` or `BYPASSRLS`; a migration that only runs as the live tier's
 * privileged role passes every local run and fails the first deploy.
 * `deployPrincipal` makes such a login for one database and answers its
 * connection URL, so a suite runs `applyMigrations` on it as the deploy does.
 *
 * The login gets what a host's provisioning gives its deploy principal and
 * nothing else: `LOGIN`, ownership of the database (an administrator creates
 * it and hands it over, since the login cannot; the runner creates its ledger
 * schema, and a role split may revoke `PUBLIC` on `public`), membership in
 * each `memberOf` role (the migration owner it assumes, `DATA-05`), and
 * `CREATE` on the database for those roles, so the owner creates the schemas
 * its files name. The roles the
 * role split names are provisioned before, as a host provisions them once; the
 * runner sends no `CREATE ROLE` for a role that stands (`applyRoleSplit`).
 *
 * The login is cluster-global: name it for the suite and drop it with the
 * database (`close({ dropRoles: [login] })`). It is created here and marked as
 * the live tier's (`LIVE_ROLE_MARKER`); a role of that name that stood on the
 * server before is refused, since it may be a real one. Its password is the
 * configured one, sent to the server as a SCRAM verifier, never as plaintext.
 * The answer is checked from the catalog: a login that holds any of the four
 * attributes is refused, and so is one that can reach a role holding one
 * (`pg_has_role(login, role, 'MEMBER')`), since the migrations run under
 * `SET ROLE` to the owner, or can reach the configured role, `postgres` or a
 * predefined `pg_*` role other than `pg_database_owner` (which owning the
 * database makes it); the proof cannot pass on a privileged login or a
 * privileged owner. `memberOf` never names the configured role, `postgres` or
 * a predefined `pg_*` role.
 *
 * The URL carries `sslmode=no-verify` for `require`, the encryption without
 * verification `sslForMode` gives `require`: the driver reads a URL's
 * `sslmode=require` as `verify-full`.
 */

import { Client } from "pg";
import { isRoleCreatedElsewhere } from "../migrate.js";
import { driverConfig, withGrace } from "./isolated-database.js";
import type { LiveDbConfig } from "./live-db-config.js";
import { LiveDbConfigError, assertIdentifier } from "./live-db-config.js";
import { LIVE_ROLE_MARKER, scramSha256Verifier } from "./live-roles.js";

const SESSION_END_GRACE_MS = 10_000;

export interface DeployPrincipalOptions {
  /** The deploy login to make; a lowercase identifier unique to the suite. */
  readonly login: string;
  /** The database the migrations run in, such as an isolated database's `name`. */
  readonly database: string;
  /** Roles the login is a member of, standing already: the migration owner it assumes. */
  readonly memberOf?: readonly string[];
}

/** The four attributes no deploy principal holds. */
interface Attributes {
  rolsuper: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolbypassrls: boolean;
  rolcanlogin: boolean;
  marker: string | null;
}

async function attributesOf(session: Client, role: string): Promise<Attributes | undefined> {
  const found = await session.query(
    `SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin, shobj_description(oid, 'pg_authid') AS marker
       FROM pg_roles WHERE rolname = $1`,
    [role],
  );
  return found.rows[0] as Attributes | undefined;
}

/**
 * The roles `login` can reach, itself included, that hold any of the four
 * attributes, or are the configured role, `postgres` or a predefined role
 * other than `pg_database_owner`.
 */
async function privilegedReach(session: Client, login: string, configured: string): Promise<readonly string[]> {
  const found = await session.query(
    `SELECT rolname FROM pg_roles
      WHERE pg_has_role($1::name, oid, 'MEMBER')
        AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls
             OR rolname IN ($2::name, 'postgres')
             OR (starts_with(rolname, 'pg_') AND rolname <> 'pg_database_owner'))
      ORDER BY rolname`,
    [login, configured],
  );
  return found.rows.map((row) => String((row as Record<string, unknown>)["rolname"]));
}

/** The URL `sslmode` the driver reads as `mode`: `no-verify` is its `require` (`sslForMode`). */
const URL_SSLMODE: Readonly<Record<LiveDbConfig["sslmode"], string>> = {
  disable: "disable",
  require: "no-verify",
  "verify-full": "verify-full",
};

/** `postgres://` with the login's name, the configured password, the server and `database`; every part encoded. */
export function deployUrlOf(config: LiveDbConfig, login: string, database: string): string {
  const password = config.password === undefined ? "" : `:${encodeURIComponent(config.password)}`;
  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  return `postgres://${encodeURIComponent(login)}${password}@${host}:${String(config.port)}/${encodeURIComponent(database)}?sslmode=${URL_SSLMODE[config.sslmode]}`;
}

function isReservedRole(config: LiveDbConfig, role: string): boolean {
  return role === config.user || role === "postgres" || role.startsWith("pg_");
}

/**
 * Makes the deploy login for `database` and answers its connection URL
 * (`DATA-28`). The configured role must be able to create roles and grant
 * membership in `memberOf`, as the live tier's is.
 */
export async function deployPrincipal(config: LiveDbConfig, options: DeployPrincipalOptions): Promise<string> {
  const login = assertIdentifier(options.login);
  const database = assertIdentifier(options.database);
  const members = (options.memberOf ?? []).map((role) => assertIdentifier(role));
  if (isReservedRole(config, login)) {
    throw new LiveDbConfigError(`refusing "${login}" as a deploy login: it is the configured role, the bootstrap superuser or a predefined role.`);
  }
  for (const role of members) {
    if (isReservedRole(config, role)) {
      throw new LiveDbConfigError(`refusing "${role}" as a role the deploy login assumes: it is the configured role, the bootstrap superuser or a predefined role.`);
    }
  }
  const session = new Client(driverConfig(config, config.database, `actionspace-runtime-pg-deploy/${login}`));
  session.on("error", () => undefined);
  try {
    await session.connect();
    // One alteration of the cluster-global role at a time, as `enableLogin` takes it.
    await session.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`actionspace-runtime-login:${login}`]);
    const before = await attributesOf(session, login);
    if (before === undefined) {
      await session
        .query(`CREATE ROLE ${login} NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS NOINHERIT`)
        .catch((cause: unknown) => {
          if (!isRoleCreatedElsewhere(cause)) throw cause;
        });
      const marked = await session.query("SELECT format('COMMENT ON ROLE %I IS %L', $1::text, $2::text) AS sql", [login, LIVE_ROLE_MARKER]);
      await session.query(String((marked.rows[0] as Record<string, unknown> | undefined)?.["sql"]));
    } else if (before.marker !== LIVE_ROLE_MARKER) {
      throw new LiveDbConfigError(`refusing to make "${login}" a deploy login: it stood on the server before the live tier made it, so it may be a real role.`);
    }
    if (config.password === undefined) {
      await session.query(`ALTER ROLE ${login} WITH LOGIN INHERIT`);
    } else {
      // The verifier, not the password, reaches the server; format() quotes it as a literal.
      const statement = await session.query("SELECT format('ALTER ROLE %I WITH LOGIN INHERIT PASSWORD %L', $1::text, $2::text) AS sql", [
        login,
        scramSha256Verifier(config.password),
      ]);
      await session.query(String((statement.rows[0] as Record<string, unknown> | undefined)?.["sql"]));
    }
    await session.query(`ALTER DATABASE ${database} OWNER TO ${login}`);
    for (const role of members) {
      const member = assertIdentifier(role);
      await session.query(`GRANT ${member} TO ${login}`);
      await session.query(`GRANT CREATE ON DATABASE ${database} TO ${member}`);
    }
    const after = await attributesOf(session, login);
    if (after === undefined || !after.rolcanlogin || after.rolsuper || after.rolcreaterole || after.rolcreatedb || after.rolbypassrls) {
      throw new LiveDbConfigError(`refusing "${login}" as a deploy login: it must log in and hold no SUPERUSER, CREATEROLE, CREATEDB or BYPASSRLS.`);
    }
    const reached = await privilegedReach(session, login, config.user);
    if (reached.length > 0) {
      throw new LiveDbConfigError(
        `refusing "${login}" as a deploy login: it can reach ${reached.join(", ")}, which holds SUPERUSER, CREATEROLE, CREATEDB or BYPASSRLS, or is the configured role, postgres or a predefined role.`,
      );
    }
  } finally {
    // Ending the session releases the lock.
    await withGrace(session.end(), SESSION_END_GRACE_MS);
  }
  return deployUrlOf(config, login, database);
}
