// SECURITY: the guard a script that seeds test identities, clients or fixtures, grants to them or mints for a seeded identity calls before it acts; its refusal is what keeps such a script off every database and environment but local, SEC-20.
/**
 * The local-only guard (`SEC-20`): a script that seeds test identities, test
 * clients or fixtures, grants to them, or mints a token for a seeded identity
 * calls `assertLocalOnly` with the environment manifest it acts under and
 * every database it opens, before it does either. The conformance pack's
 * `checkLocalOnlyScripts` looks for that call by this name from this package.
 *
 * It judges what it is handed: a database the script opens and does not name
 * here passes, so does a loopback port forwarded to another machine under a
 * manifest that says `local`, and so does a tenant-connected environment whose
 * manifest is handed without its `identity_provider`.
 */

import type { EnvironmentManifest } from "@yourfriendaaron/capability";

/** The hosts that are this machine, as `URL#hostname` writes them. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]", "localhost"]);

export const LOCAL_ONLY_REFUSALS = [
  "manifest_missing",
  "environment_not_local",
  "identity_provider_tenant",
  "databases_unnamed",
  "database_url_invalid",
  "database_not_loopback",
] as const;
export type LocalOnlyRefusalReason = (typeof LOCAL_ONLY_REFUSALS)[number];

/** The script will not act. The message names the rule, never a URL or a manifest value (`SEC-05`). */
export class LocalOnlyRefused extends Error {
  readonly reason: LocalOnlyRefusalReason;

  constructor(reason: LocalOnlyRefusalReason, message: string) {
    super(`local-only script refused (${reason}): ${message}`);
    this.name = "LocalOnlyRefused";
    this.reason = reason;
  }
}

/** What `databases` says of a script that opens no database. */
export const NO_DATABASE = "none";

/** What a script is about to act on. Both are always named. */
export interface LocalOnlyTarget {
  /**
   * The environment manifest the script acts under: the one thing that tells
   * a production process reaching its database through a loopback proxy from
   * a local one, and a tenant-connected local environment from a seeded
   * stand-in.
   */
  manifest: Readonly<
    Pick<EnvironmentManifest, "environment"> & {
      identity_provider?: Readonly<Pick<EnvironmentManifest["identity_provider"], "kind">>;
    }
  >;
  /**
   * The connection URL of every database the script opens, or `NO_DATABASE`
   * for a script that opens none. An empty list is refused, so a URL dropped
   * because its variable was unset never reads as "opens none".
   */
  databases: readonly [string, ...string[]] | typeof NO_DATABASE;
}

/** A `host` or `hostaddr` connection parameter replaces the URL's host, and may list several. */
const HOST_PARAMETERS = ["host", "hostaddr"];

function onLoopback(host: string): boolean {
  const name = host.toLowerCase();
  return LOOPBACK_HOSTS.has(name) || LOOPBACK_HOSTS.has(`[${name}]`);
}

/**
 * Whether drivers agree with `URL` on where this string points. Surrounding
 * whitespace, a comma in the authority (a host list) and a second `@` before
 * the query are each read by some driver as a host `URL` does not report.
 */
function unambiguous(database: string): boolean {
  if (database !== database.trim()) return false;
  const beforeQuery = database.split(/[?#]/, 1)[0] as string;
  const authority = (beforeQuery.split("://")[1] ?? "").split("/", 1)[0] as string;
  return !authority.includes(",") && beforeQuery.split("@").length <= 2;
}

/**
 * Throws `LocalOnlyRefused` unless the manifest's `environment` is `local`,
 * its `identity_provider` is not a tenant, and
 * `databases` is `NO_DATABASE` or a non-empty list of URLs that each name a
 * host in `LOOPBACK_HOSTS`, in the authority and in any `host` or `hostaddr`
 * parameter. A URL with no host is refused, since the driver would take the
 * host from its own environment, and so is one a driver may read differently
 * from `URL`.
 */
export function assertLocalOnly(target: LocalOnlyTarget): void {
  // A JavaScript caller is not held to the type, so each part is read as unknown.
  const { manifest, databases } = (target ?? {}) as { manifest?: unknown; databases?: unknown };
  if (typeof manifest !== "object" || manifest === null) {
    throw new LocalOnlyRefused("manifest_missing", "no environment manifest was named");
  }
  if ((manifest as { environment?: unknown }).environment !== "local") {
    throw new LocalOnlyRefused("environment_not_local", "environment is not local");
  }
  if ((manifest as { identity_provider?: { kind?: unknown } | null }).identity_provider?.kind === "tenant") {
    throw new LocalOnlyRefused("identity_provider_tenant", "the environment is tenant-connected");
  }
  if (databases === NO_DATABASE) return;
  if (!Array.isArray(databases) || databases.length === 0) {
    throw new LocalOnlyRefused(
      "databases_unnamed",
      `databases is neither a list of at least one URL nor "${NO_DATABASE}", the statement that the script opens no database`,
    );
  }
  for (const [index, database] of (databases as unknown[]).entries()) {
    const field = `databases[${String(index)}]`;
    let url: URL;
    try {
      if (typeof database !== "string") throw new TypeError("not a string");
      url = new URL(database);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new LocalOnlyRefused("database_url_invalid", `${field} is not a URL`);
    }
    const hosts = [url.hostname, ...HOST_PARAMETERS.flatMap((name) => url.searchParams.getAll(name)).flatMap((value) => value.split(","))];
    if (!unambiguous(database) || !hosts.every(onLoopback)) {
      throw new LocalOnlyRefused("database_not_loopback", `${field} names a database server that is not on loopback`);
    }
  }
}
