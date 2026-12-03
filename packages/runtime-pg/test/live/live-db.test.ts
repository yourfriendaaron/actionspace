/**
 * The generic live-tier seam: the stock `psql` client, given only the typed
 * configuration, reaches an authenticated PostgreSQL server over TCP. Generic
 * by design (`SELECT 1`, never an app schema; `contracts/data.md`). `psql`
 * rather than the `pg` driver because the client is the delivered seam.
 *
 * `-h`/`-p` force TCP, `PGSSLMODE` is the configured `sslmode`, and the last
 * case proves a wrong password is refused. Nothing here skips. The password
 * travels only in the child environment (`SEC-05`).
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { describeLiveDbConfig } from "../../src/test-support/index.js";
import { LIVE_DB_PSQL_ENV, liveDbChildEnv, liveDbConfig, liveDbPassword, liveDbPsql } from "./env.js";

const execFileAsync = promisify(execFile);

interface PsqlResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** `-X` ignores `psqlrc`; `ON_ERROR_STOP=1` makes a failing statement a non-zero exit. */
async function psql(sql: string, options: { password?: string } = {}): Promise<PsqlResult> {
  const args = [
    "-h",
    liveDbConfig.host,
    "-p",
    String(liveDbConfig.port),
    "-U",
    liveDbConfig.user,
    "-d",
    liveDbConfig.database,
    "-X",
    "-A",
    "-t",
    "-w",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    sql,
  ];
  try {
    const { stdout, stderr } = await execFileAsync(liveDbPsql, args, {
      env: liveDbChildEnv(options.password),
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    // A non-zero exit is a result the credential case asserts on; a missing
    // client or timeout must not read as a refusal.
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    if (failure.code === "ENOENT") {
      throw new Error(
        `The live tier's psql client was not found at \`${liveDbPsql}\`. Install the PostgreSQL client or set ` +
          `${LIVE_DB_PSQL_ENV} to its path.`,
        { cause: error },
      );
    }
    if (typeof failure.code !== "number") throw error;
    return { code: failure.code, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

describe("the live tier reaches a real PostgreSQL server", () => {
  it("names the endpoint it uses without echoing the password", () => {
    const description = describeLiveDbConfig(liveDbConfig);
    expect(description).toBe(
      `${liveDbConfig.user}@${liveDbConfig.host}:${liveDbConfig.port}/${liveDbConfig.database} (sslmode=${liveDbConfig.sslmode})`,
    );
    if (liveDbPassword.length > 0) {
      expect(description).not.toContain(liveDbPassword);
    }
  });

  it("runs a read-only statement over TCP", async () => {
    const result = await psql("SELECT 1;");
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("1");
  });

  it("authenticates as the configured role and database, on a TCP connection", async () => {
    // `inet_server_addr()` is NULL over a Unix socket.
    const result = await psql("SELECT current_database(), current_user, inet_server_addr() IS NOT NULL;");
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(`${liveDbConfig.database}|${liveDbConfig.user}|t`);
  });

  it("refuses the same endpoint with a wrong password", async () => {
    // psql exits 2 for a connection it could not establish.
    const result = await psql("SELECT 1;", { password: `wrong-${liveDbPassword}` });
    expect(result.code).toBe(2);
    expect(result.stdout.trim()).toBe("");
  });
});
