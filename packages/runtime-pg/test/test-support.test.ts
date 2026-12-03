/** The live tier's configuration refusals (`src/test-support/`), server-free. */
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { deployUrlOf } from "../src/test-support/deploy-principal.js";
import {
  deployPrincipal,
  LIVE_DB_ENV,
  LiveDbConfigError,
  assertIdentifier,
  assertMaxConnections,
  createIsolatedDatabase,
  describeLiveDbConfig,
  liveDbConfigForDatabase,
  readLiveDbConfig,
  sslForMode,
} from "../src/test-support/index.js";

function bag(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    [LIVE_DB_ENV.host]: "127.0.0.1",
    [LIVE_DB_ENV.port]: "5432",
    [LIVE_DB_ENV.user]: "app_live_test",
    [LIVE_DB_ENV.password]: "not-a-real-secret",
    [LIVE_DB_ENV.database]: "app_live_test",
    ...overrides,
  };
}

describe("readLiveDbConfig accepts a complete bag and fills the CI defaults", () => {
  it("reads every value it is given", () => {
    const config = readLiveDbConfig(bag());
    expect(config).toEqual({
      host: "127.0.0.1",
      port: 5432,
      user: "app_live_test",
      password: "not-a-real-secret",
      database: "app_live_test",
      sslmode: "disable",
    });
  });

  it("defaults host, port and sslmode when only the required pair is present", () => {
    const config = readLiveDbConfig({
      [LIVE_DB_ENV.user]: "app_live_test",
      [LIVE_DB_ENV.database]: "app_live_test",
    });
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(5432);
    expect(config.sslmode).toBe("disable");
    expect("password" in config).toBe(false);
  });
});

describe("readLiveDbConfig refuses a missing or malformed bag", () => {
  // A blank user is refused: an empty exported value is not configuration.
  it.each([
    ["a missing user, naming the variable", LIVE_DB_ENV.user, undefined, LIVE_DB_ENV.user],
    ["a blank user", LIVE_DB_ENV.user, "   ", undefined],
    ["a missing database, naming the variable", LIVE_DB_ENV.database, undefined, LIVE_DB_ENV.database],
    ["a port with trailing garbage", LIVE_DB_ENV.port, "5432x", undefined],
    ["a port of zero", LIVE_DB_ENV.port, "0", undefined],
    ["a port out of range", LIVE_DB_ENV.port, "70000", undefined],
    ["a fractional port", LIVE_DB_ENV.port, "54.32", undefined],
    ["an sslmode outside the accepted set", LIVE_DB_ENV.sslmode, "prefer", undefined],
  ])("refuses %s", (_label, variable, value, named) => {
    const read = () => readLiveDbConfig(bag({ [variable]: value }));
    expect(read).toThrow(LiveDbConfigError);
    if (named !== undefined) expect(read).toThrow(named);
  });

  it("treats a blank port as absent, falling back to the default", () => {
    expect(readLiveDbConfig(bag({ [LIVE_DB_ENV.port]: "  " })).port).toBe(5432);
  });
});

describe("describeLiveDbConfig is log-safe", () => {
  it("names host, port, database, user and sslmode and never the password", () => {
    const described = describeLiveDbConfig(readLiveDbConfig(bag()));
    expect(described).toContain("app_live_test@127.0.0.1:5432/app_live_test");
    expect(described).toContain("sslmode=disable");
    expect(described).not.toContain("not-a-real-secret");
  });
});

describe("the isolated-database seam is typed and fail-closed", () => {
  it("derives another database of the same endpoint, keeping role, password and sslmode", () => {
    const derived = liveDbConfigForDatabase(readLiveDbConfig(bag()), "actionspace_test_abc");
    expect(derived).toEqual({
      host: "127.0.0.1",
      port: 5432,
      user: "app_live_test",
      password: "not-a-real-secret",
      database: "actionspace_test_abc",
      sslmode: "disable",
    });
    // Absent, not empty.
    const withoutPassword = readLiveDbConfig({
      [LIVE_DB_ENV.user]: "app_live_test",
      [LIVE_DB_ENV.database]: "app_live_test",
    });
    expect("password" in liveDbConfigForDatabase(withoutPassword, "actionspace_test_abc")).toBe(false);
  });

  it("refuses a database name it would have to interpolate blindly", () => {
    for (const bad of ['x"; DROP DATABASE app_live_test; --', "Mixed", "1leading", "", "a".repeat(64)]) {
      expect(() => assertIdentifier(bad), bad).toThrow(LiveDbConfigError);
      expect(() => liveDbConfigForDatabase(readLiveDbConfig(bag()), bad), bad).toThrow(LiveDbConfigError);
    }
  });

  it("accepts the names the tier generates", () => {
    expect(assertIdentifier("actionspace_test_0123456789abcdef")).toBe("actionspace_test_0123456789abcdef");
  });

  it("maps each accepted sslmode to the driver's option without weakening it", () => {
    expect(sslForMode("disable")).toBe(false);
    expect(sslForMode("require")).toEqual({ rejectUnauthorized: false });
    expect(sslForMode("verify-full")).toEqual({ rejectUnauthorized: true });
  });
});

describe("the isolated-database helper refuses a bad connection bound before it connects", () => {
  it("accepts a positive integer", () => {
    expect(assertMaxConnections(1)).toBe(1);
    expect(assertMaxConnections(8)).toBe(8);
  });

  it("refuses zero, a negative, a fractional, and a non-finite value", () => {
    for (const bad of [0, -1, -10, 1.5, 2.0001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => assertMaxConnections(bad), String(bad)).toThrow(LiveDbConfigError);
    }
  });

  it("refuses the bound before opening a connection, on an endpoint with no server", async () => {
    // Nothing listens on port 9: a connection error here would mean the bound
    // was validated after connecting.
    const unreachable = readLiveDbConfig({ ...bag(), [LIVE_DB_ENV.port]: "9" });
    await expect(createIsolatedDatabase(unreachable, { maxConnections: 0 })).rejects.toThrow(
      /maxConnections must be a positive integer/,
    );
  });
});

describe("deployPrincipal's URL and its refusals (DATA-28)", () => {
  it("carries the TLS each sslmode gives a driver config, so require stays unverified as sslForMode has it", () => {
    const sslOf = (mode: string): unknown => {
      const config = readLiveDbConfig({ ...bag(), [LIVE_DB_ENV.sslmode]: mode });
      // The settings the driver parsed from the URL, as it connects with them; untyped in `@types/pg`.
      const client = new Client({ connectionString: deployUrlOf(config, "deploy_login", "some_db") }) as unknown as {
        connectionParameters: { ssl: unknown };
      };
      return client.connectionParameters.ssl;
    };
    expect(sslOf("disable")).toBe(sslForMode("disable"));
    expect(sslOf("require")).toEqual(sslForMode("require"));
    // An empty TLS options object verifies: Node's default is rejectUnauthorized true.
    expect(sslOf("verify-full")).toEqual({});
  });

  it("refuses a memberOf naming the configured role, postgres or a pg_* role before it connects", async () => {
    // Nothing listens on port 9: a connection error here would mean the refusal came after connecting.
    const unreachable = readLiveDbConfig({ ...bag(), [LIVE_DB_ENV.port]: "9" });
    for (const role of [unreachable.user, "postgres", "pg_read_all_data"]) {
      await expect(deployPrincipal(unreachable, { login: "deploy_login", database: "some_db", memberOf: [role] }), role).rejects.toThrow(
        /as a role the deploy login assumes/,
      );
    }
  });
});
