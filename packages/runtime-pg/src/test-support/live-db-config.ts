/**
 * The live tier's connection configuration: typed, validated, test-only. The
 * environment bag is passed in, never read here (`SEC-04`, `no-raw-env`).
 * Every fault throws naming the variable, so a misconfigured tier is red
 * rather than connected somewhere nobody chose. `describeLiveDbConfig` never
 * includes the password (`SEC-05`).
 */

import { IDENTIFIER } from "../identifier.js";

export const LIVE_DB_ENV = {
  host: "LIVE_DB_HOST",
  port: "LIVE_DB_PORT",
  user: "LIVE_DB_USER",
  password: "LIVE_DB_PASSWORD",
  database: "LIVE_DB_NAME",
  sslmode: "LIVE_DB_SSLMODE",
} as const;

export const LIVE_DB_SSLMODES = ["disable", "require", "verify-full"] as const;
export type LiveDbSslMode = (typeof LIVE_DB_SSLMODES)[number];

export interface LiveDbConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password?: string;
  readonly database: string;
  readonly sslmode: LiveDbSslMode;
}

export class LiveDbConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveDbConfigError";
  }
}

/** An exported empty value is a missing variable. */
function present(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 5432;
const DEFAULT_SSLMODE: LiveDbSslMode = "disable";

function isSslMode(value: string): value is LiveDbSslMode {
  return (LIVE_DB_SSLMODES as readonly string[]).includes(value);
}

/** Host, port and sslmode have defaults; user and database do not. */
export function readLiveDbConfig(source: Record<string, string | undefined>): LiveDbConfig {
  const host = present(source[LIVE_DB_ENV.host]) ?? DEFAULT_HOST;

  const portRaw = present(source[LIVE_DB_ENV.port]);
  let port = DEFAULT_PORT;
  if (portRaw !== undefined) {
    // `Number`, not `parseInt`: "5432x" must be refused, not read as 5432.
    const parsed = Number(portRaw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new LiveDbConfigError(
        `${LIVE_DB_ENV.port} must be an integer between 1 and 65535; refusing the value it carries.`,
      );
    }
    port = parsed;
  }

  const user = present(source[LIVE_DB_ENV.user]);
  if (user === undefined) {
    throw new LiveDbConfigError(
      `${LIVE_DB_ENV.user} is not set. The live tier connects as a named role and never assumes a default; refusing rather than testing a server nobody chose.`,
    );
  }

  const database = present(source[LIVE_DB_ENV.database]);
  if (database === undefined) {
    throw new LiveDbConfigError(
      `${LIVE_DB_ENV.database} is not set. The live tier must name its database explicitly; refusing rather than testing a server nobody chose.`,
    );
  }

  const sslmodeRaw = present(source[LIVE_DB_ENV.sslmode]);
  let sslmode: LiveDbSslMode = DEFAULT_SSLMODE;
  if (sslmodeRaw !== undefined) {
    if (!isSslMode(sslmodeRaw)) {
      throw new LiveDbConfigError(
        `${LIVE_DB_ENV.sslmode} must be one of: ${LIVE_DB_SSLMODES.join(", ")}; refusing the value it carries.`,
      );
    }
    sslmode = sslmodeRaw;
  }

  const password = present(source[LIVE_DB_ENV.password]);
  return password === undefined
    ? { host, port, user, database, sslmode }
    : { host, port, user, password, database, sslmode };
}

/** Without the password. */
export function describeLiveDbConfig(config: LiveDbConfig): string {
  return `${config.user}@${config.host}:${config.port}/${config.database} (sslmode=${config.sslmode})`;
}

/** A database or role name this tier will create, connect to, or drop. */
export function assertIdentifier(value: string): string {
  if (!IDENTIFIER.test(value)) {
    throw new LiveDbConfigError(
      `"${value}" is not an identifier this tier will use ` +
        `(lowercase letters, digits and underscores, not starting with a digit, at most 63 bytes).`,
    );
  }
  return value;
}

export function liveDbConfigForDatabase(config: LiveDbConfig, database: string): LiveDbConfig {
  const name = assertIdentifier(database);
  return config.password === undefined
    ? { host: config.host, port: config.port, user: config.user, database: name, sslmode: config.sslmode }
    : {
        host: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        database: name,
        sslmode: config.sslmode,
      };
}
