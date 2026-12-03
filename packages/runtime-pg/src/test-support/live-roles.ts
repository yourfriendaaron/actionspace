/**
 * Test-only: which roles the live tier may log in as, and the password it
 * sends for them. A role is the live tier's when its comment is
 * `LIVE_ROLE_MARKER`, which only the tier sets: on each role a template
 * build, or a runtime-role database's `ddl`, created: one its `CREATE ROLE`
 * names that was absent before. A role that stood on the server before is
 * never marked, so a real role sharing a runtime role's name keeps its login
 * and password. The password goes to the server as a SCRAM-SHA-256 verifier
 * computed here, so no plaintext reaches its log.
 */

import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { isRoleCreatedElsewhere } from "../migrate.js";
import { assertIdentifier } from "./live-db-config.js";

/** The comment that marks a role the live tier created. */
export const LIVE_ROLE_MARKER = "actionspace live tier: created by a test build; safe to give LOGIN";

/** What a role-creating step queries through. */
export interface RoleQuery {
  query(text: string, values?: readonly unknown[]): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
}

export async function roleNames(session: RoleQuery): Promise<ReadonlySet<string>> {
  const found = await session.query("SELECT rolname FROM pg_roles");
  return new Set(found.rows.map((row) => String(row["rolname"])));
}

/** The roles a `CREATE ROLE` in `sql` names, folded as PostgreSQL folds an unquoted name. */
export function rolesCreatedIn(sql: string): ReadonlySet<string> {
  const names = new Set<string>();
  for (const match of sql.matchAll(/\bCREATE\s+ROLE\s+(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))/gi)) {
    names.add(match[1] ?? (match[2] ?? "").toLowerCase());
  }
  return names;
}

/**
 * Marks each role a `CREATE ROLE` of the step named that exists now and not in
 * `before`: the ones the step created. A role another session created
 * meanwhile is not the step's, so a name alone or absence alone never marks.
 */
export async function markCreatedRoles(session: RoleQuery, before: ReadonlySet<string>, named: ReadonlySet<string>): Promise<readonly string[]> {
  const after = await roleNames(session);
  const created = [...after].filter((role) => named.has(role) && !before.has(role)).sort();
  for (const role of created) {
    // A comment cannot be a bind parameter of COMMENT ON; format() quotes it as a literal.
    const statement = await session.query("SELECT format('COMMENT ON ROLE %I IS %L', $1::text, $2::text) AS sql", [
      assertIdentifier(role),
      LIVE_ROLE_MARKER,
    ]);
    await session.query(String(statement.rows[0]?.["sql"]));
  }
  return created;
}

/**
 * Runs one `CREATE ROLE` statement, and takes the role as standing where
 * another session created it first, even at the same moment
 * (`isRoleCreatedElsewhere`): live test files run in parallel and roles are
 * cluster-wide. Any other failure is thrown.
 */
export async function createRoleOnce(db: { raw(text: string): Promise<unknown> }, statement: string): Promise<void> {
  await db.raw(statement).catch((cause: unknown) => {
    if (!isRoleCreatedElsewhere(cause)) throw cause;
  });
}

const SCRAM_ITERATIONS = 4096;

const SCRAM_SALT_BYTES = 16;

/**
 * The verifier Postgres stores for `password` (RFC 5802, RFC 7677), in the
 * form `ALTER ROLE ... PASSWORD` stores as given. A non-ASCII password is
 * NFKC-normalised, as the server's SASLprep does for one free of prohibited
 * characters.
 */
export function scramSha256Verifier(password: string, salt: Buffer = randomBytes(SCRAM_SALT_BYTES)): string {
  const prepared = /^[\x00-\x7f]*$/.test(password) ? password : password.normalize("NFKC");
  const salted = pbkdf2Sync(prepared, salt, SCRAM_ITERATIONS, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}
