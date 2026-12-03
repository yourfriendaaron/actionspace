/** The local-only guard (`SEC-20`): what it lets a seeding, granting or minting script act on. */
import { describe, expect, it } from "vitest";
import { LOCAL_ONLY_REFUSALS, LocalOnlyRefused, NO_DATABASE, assertLocalOnly } from "../src/index.js";
import type { LocalOnlyTarget } from "../src/index.js";

/** `target` as a JavaScript caller may hand it, outside the type. */
function refusal(target: unknown): LocalOnlyRefused {
  try {
    assertLocalOnly(target as LocalOnlyTarget);
  } catch (error) {
    if (error instanceof LocalOnlyRefused) return error;
    throw error;
  }
  throw new Error("assertLocalOnly did not refuse");
}

const LOCAL = { environment: "local" } as const;

describe("assertLocalOnly", () => {
  it.each([
    "postgres://app:pw@127.0.0.1:5432/kernel",
    "postgresql://app:pw@localhost/kernel?sslmode=disable",
    "postgres://app:pw@LOCALHOST:55432/kernel",
    "postgres://app:pw@[::1]:5432/kernel",
    "postgres://app:pw@127.0.0.1/kernel?host=localhost",
    "postgres://app:pw@127.0.0.1/kernel?hostaddr=::1",
  ])("lets a script act on a loopback database under a local manifest: %s", (database) => {
    expect(() => assertLocalOnly({ manifest: LOCAL, databases: [database] })).not.toThrow();
  });

  it("lets a script that says it opens no database act under a local manifest", () => {
    expect(NO_DATABASE).toBe("none");
    expect(() => assertLocalOnly({ manifest: LOCAL, databases: NO_DATABASE })).not.toThrow();
  });

  it("refuses a tenant-connected environment's manifest, and lets a seeded stand-in's act", () => {
    const tenant = { environment: "local", identity_provider: { kind: "tenant" } } as const;
    expect(refusal({ manifest: tenant, databases: ["postgres://127.0.0.1/kernel"] }).reason).toBe("identity_provider_tenant");
    expect(refusal({ manifest: tenant, databases: NO_DATABASE }).reason).toBe("identity_provider_tenant");
    const standIn = { environment: "local", identity_provider: { kind: "local_stand_in" } } as const;
    expect(() => assertLocalOnly({ manifest: standIn, databases: NO_DATABASE })).not.toThrow();
  });

  it.each(["production", "staging", "preview", "Local", ""])("refuses a manifest whose environment is %j", (environment) => {
    expect(refusal({ manifest: { environment }, databases: ["postgres://127.0.0.1/kernel"] }).reason).toBe("environment_not_local");
    expect(refusal({ manifest: { environment }, databases: NO_DATABASE }).reason).toBe("environment_not_local");
  });

  it("refuses a loopback database with no manifest to say the environment is local", () => {
    expect(refusal({ databases: ["postgres://127.0.0.1:5432/kernel"] }).reason).toBe("manifest_missing");
    expect(refusal({ manifest: null, databases: NO_DATABASE }).reason).toBe("manifest_missing");
    expect(refusal({}).reason).toBe("manifest_missing");
    expect(refusal(undefined).reason).toBe("manifest_missing");
  });

  it("refuses a list emptied by an unset variable, and a target that names no databases", () => {
    const unset: (string | undefined)[] = [undefined];
    expect(refusal({ manifest: LOCAL, databases: unset.filter(Boolean) }).reason).toBe("databases_unnamed");
    expect(refusal({ manifest: LOCAL }).reason).toBe("databases_unnamed");
    expect(refusal({ manifest: LOCAL, databases: "postgres://127.0.0.1/kernel" }).reason).toBe("databases_unnamed");
    expect(refusal({ manifest: LOCAL, databases: unset }).reason).toBe("database_url_invalid");
  });

  it.each([
    "postgres://app:pw@db.internal.example:5432/kernel",
    "postgres://app:pw@10.0.0.5/kernel",
    "postgres://app:pw@127.0.0.2/kernel",
    "postgres://app:pw@localhost.example.com/kernel",
    "postgres://app:pw@127.0.0.1,db.example.com/kernel",
    "postgres://app:pw@127.0.0.1/kernel?host=db.example.com",
    "postgres://app:pw@127.0.0.1/kernel?host=localhost,db.example.com",
    "postgres://app:pw@localhost/kernel?hostaddr=10.0.0.5",
    "postgres://app:pw@localhost/kernel?host=/var/run/postgresql",
    "postgres:///kernel",
    "postgres://u:x@evil.example,y@127.0.0.1/db",
    "postgres://u:x@evil.example@127.0.0.1/db",
    "postgres://u:1/x@127.0.0.1/db",
    " postgres://app:pw@127.0.0.1/kernel",
    "\tpostgres://app:pw@127.0.0.1/kernel",
    "postgres://app:pw@127.0.0.1/kernel\n",
  ])("refuses a database off loopback, or one a driver may read as off it: %j", (database) => {
    expect(refusal({ manifest: LOCAL, databases: [database] }).reason).toBe("database_not_loopback");
  });

  it("refuses when any one database is off loopback", () => {
    const databases = ["postgres://127.0.0.1/kernel", "postgres://db.example.com/desk"];
    expect(refusal({ manifest: LOCAL, databases }).message).toContain("databases[1]");
  });

  it("refuses a database that is not a URL", () => {
    expect(refusal({ manifest: LOCAL, databases: ["host=db.example.com dbname=kernel"] }).reason).toBe("database_url_invalid");
  });

  it("names its reason from the closed list and never the URL", () => {
    const error = refusal({ manifest: LOCAL, databases: ["postgres://app:hunter2@db.example.com/kernel"] });
    expect(error.name).toBe("LocalOnlyRefused");
    expect(LOCAL_ONLY_REFUSALS).toContain(error.reason);
    expect(error.message).toBe("local-only script refused (database_not_loopback): databases[0] names a database server that is not on loopback");
  });
});
