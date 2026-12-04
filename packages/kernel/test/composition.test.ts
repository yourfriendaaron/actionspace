/**
 * The composition the runtime, entry point and commands read: refused until
 * set and refused when a required field or a host parameter is not one; the
 * serving mode refuses to start with no identity provider (`IDN-10`) and is
 * the only mode that reads it; the environment check refuses another
 * environment's manifest and a local manifest without a pinned, TLS-ending
 * listener (`WF-21a`); the role split renders the composition's role names.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentManifest } from "@yourfriendaaron/capability";
import { controlTableGrants, notificationTableGrants, notificationsTables } from "@yourfriendaaron/runtime-pg";
import { createStaticCredential } from "../src/adapters/static-credential/credential.js";
import { DEFAULT_KERNEL_DATABASE_ROLES, kernelRoleSplit } from "../src/commands/role-split.js";
import { configureKernelComposition, kernelComposition, resetKernelComposition } from "../src/composition.js";
import type { KernelCompositionConfig } from "../src/composition.js";
import { assertEnvironmentIsThisProcess, assertManifestIssuer } from "../src/environment.js";
import { main, MODES, provider, providerDeps } from "../src/main.js";
import { createKernelRuntime } from "../src/runtime.js";
import type { ProviderConfig } from "../src/surfaces/protocol-surface.js";
import { configureFixtureIdentity, ISSUER, MANIFEST } from "./identity-fixture.js";

const KEY = Buffer.alloc(32, 7);

/** The fixture manifest, declaring the fixture kernel's issuer. */
const OWN_MANIFEST = { ...MANIFEST, issuer: ISSUER } as EnvironmentManifest;

function composition(overrides: Partial<KernelCompositionConfig> = {}): KernelCompositionConfig {
  return {
    buildStamp: () => "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
    signingKeyEncryptionKey: () => KEY,
    protocolStateSecret: () => KEY,
    clientSecretMacKeys: () => ({ current: KEY, previous: undefined }),
    trustedProxyHops: 0,
    // Never connected: every case here refuses before a query.
    database: () => ({ url: "postgresql://fixture:fixture@127.0.0.1:9/kernel", credential: createStaticCredential() }),
    ...overrides,
  };
}

const PROVIDER: ProviderConfig = {
  authorizeEndpoint: "https://idp.fixture.test/authorize",
  tokenEndpoint: "https://idp.fixture.test/token",
  clientId: "fixture-client",
  clientSecret: "fixture-client-secret-do-not-log",
  redirectUri: `${ISSUER}/authorize/callback`,
  scopes: ["openid"],
};

afterEach(() => {
  resetKernelComposition();
});

describe("the kernel composition", () => {
  it("refuses every read until a composition sets it", async () => {
    expect(() => kernelComposition()).toThrow(/configureKernelComposition/);
    await expect(createKernelRuntime({ db: { query: () => Promise.reject(new Error("unused")) } as never })).rejects.toThrow(
      /configureKernelComposition/,
    );
  });

  it("refuses a missing secret, a proxy depth that is not a count, and role names that are not distinct identifiers", () => {
    expect(() => configureKernelComposition(composition({ protocolStateSecret: undefined as never }))).toThrow(/protocolStateSecret/);
    expect(() => configureKernelComposition(composition({ trustedProxyHops: -1 }))).toThrow(/trustedProxyHops/);
    expect(() => configureKernelComposition(composition({ trustedProxyHops: 1.5 }))).toThrow(/trustedProxyHops/);
    const roles = { ...DEFAULT_KERNEL_DATABASE_ROLES };
    expect(() => configureKernelComposition(composition({ databaseRoles: { ...roles, runtime: "Kernel Runtime" } }))).toThrow(/databaseRoles/);
    expect(() => configureKernelComposition(composition({ databaseRoles: { ...roles, operator: roles.owner } }))).toThrow(/databaseRoles/);
  });

  // Catches: an assertion issuer that is not an exact https URL, so `iss` would never match
  // or would match over plain HTTP; and an issuer no client could present an assertion to.
  it("refuses an identity-assertion issuer that is not an exact https URL, or one with no metadata clients", () => {
    const clientMetadata = { origins: [{ origin: "https://client.fixture.test", resource: "notes", audience: `${ISSUER}/mcp`, scopes: ["notes:read"] }] };
    for (const issuer of ["http://idp.fixture.test", "HTTPS://IDP.fixture.test", " https://idp.fixture.test", "https://idp.fixture.test/a?b=c", "not a url"]) {
      expect(() => configureKernelComposition(composition({ clientMetadata, identityAssertion: { issuer } }))).toThrow(/identityAssertion\.issuer/);
    }
    expect(() => configureKernelComposition(composition({ identityAssertion: { issuer: "https://idp.fixture.test/" } }))).toThrow(
      /identityAssertion needs clientMetadata/,
    );
    for (const issuer of ["https://idp.fixture.test", "https://idp.fixture.test/", "https://idp.fixture.test/tenant"]) {
      configureKernelComposition(composition({ clientMetadata, identityAssertion: { issuer } }));
      expect(kernelComposition().identityAssertion).toEqual({ issuer });
    }
    // Catches: alias lookup turned on with no directory to ask, or a domain
    // the address comparison could never match (`@`, upper case, a bare label).
    const issuer = "https://idp.fixture.test";
    const accountDirectory = () => ({ provider: "fixture", standing: async () => "enabled" as const });
    expect(() => configureKernelComposition(composition({ clientMetadata, identityAssertion: { issuer, aliasDomains: ["fixture.test"] } }))).toThrow(
      /identityAssertion\.aliasDomains needs accountDirectory/,
    );
    for (const domain of ["@fixture.test", "Fixture.test", "fixture", "", " fixture.test"]) {
      expect(() =>
        configureKernelComposition(composition({ clientMetadata, accountDirectory, identityAssertion: { issuer, aliasDomains: [domain] } })),
      ).toThrow(/identityAssertion\.aliasDomains must be lower-case domain names/);
    }
    configureKernelComposition(composition({ clientMetadata, accountDirectory, identityAssertion: { issuer, aliasDomains: ["fixture.test", "mail.fixture.test"] } }));
    expect(kernelComposition().identityAssertion?.aliasDomains).toEqual(["fixture.test", "mail.fixture.test"]);
  });

  it("leaves both access notifications off unless set, and refuses a switch it cannot read without echoing an address", () => {
    configureKernelComposition(composition());
    expect(kernelComposition().welcomeNotifications).toBeUndefined();
    expect(kernelComposition().roleChangeAlerts).toBeUndefined();
    configureKernelComposition(composition({ welcomeNotifications: true, roleChangeAlerts: { address: "ops@fixture.test" } }));
    expect(kernelComposition()).toMatchObject({ welcomeNotifications: true, roleChangeAlerts: { address: "ops@fixture.test" } });
    configureKernelComposition(composition({ roleChangeAlerts: "administrators" }));
    expect(kernelComposition().roleChangeAlerts).toBe("administrators");
    expect(() => configureKernelComposition(composition({ welcomeNotifications: "yes" as never }))).toThrow(/welcomeNotifications/);
    expect(() => configureKernelComposition(composition({ roleChangeAlerts: "everyone" as never }))).toThrow(/roleChangeAlerts/);
    expect(() => configureKernelComposition(composition({ roleChangeAlerts: { address: "not an address" } }))).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("not an address") as string }),
    );
  });

  it("uses the neutral role names unless the composition passes its own", () => {
    configureKernelComposition(composition());
    expect(kernelComposition().databaseRoles).toEqual(DEFAULT_KERNEL_DATABASE_ROLES);
    const own = { owner: "own_owner", runtime: "own_runtime", operator: "own_operator", readOnly: null };
    configureKernelComposition(composition({ databaseRoles: own }));
    expect(kernelComposition().databaseRoles).toEqual(own);
  });
});

describe("the identity provider (IDN-10)", () => {
  it("refuses to serve with no provider, naming the rule", () => {
    configureKernelComposition(composition());
    expect(() => provider()).toThrow(/no identity provider is configured.*IDN-10/);
    configureKernelComposition(composition({ provider: () => PROVIDER }));
    expect(provider()).toBe(PROVIDER);
  });

  it("is read by serve alone", () => {
    const factory = vi.fn(() => PROVIDER);
    expect(providerDeps("serve", factory)).toEqual({ provider: PROVIDER });
    for (const mode of MODES.filter((one) => one !== "serve")) expect(providerDeps(mode, factory)).toEqual({});
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("stops a serving process with no provider before the runtime is built", async () => {
    configureFixtureIdentity({ manifest: () => OWN_MANIFEST });
    configureKernelComposition(composition());
    await expect(main(["node", "main.js", "serve"])).rejects.toThrow(/IDN-10/);
  });

  it("refuses an unknown mode", async () => {
    configureKernelComposition(composition());
    await expect(main(["node", "main.js", "no-such-mode"])).rejects.toThrow(/unknown mode "no-such-mode"/);
  });
});

describe("the environment check (WF-21a)", () => {
  it("refuses a manifest whose issuer is not the kernel's", () => {
    configureKernelComposition(composition());
    configureFixtureIdentity({ manifest: () => OWN_MANIFEST });
    expect(assertManifestIssuer()).toBe(OWN_MANIFEST);
    configureFixtureIdentity({ manifest: () => ({ ...OWN_MANIFEST, issuer: "https://other.fixture.test" }) as EnvironmentManifest });
    expect(() => assertManifestIssuer()).toThrow(/manifest's issuer is not the kernel's issuer/);
  });

  it("serves a local manifest only on a pinned interface that ends TLS itself", () => {
    const local = { ...OWN_MANIFEST, environment: "local" } as EnvironmentManifest;
    configureFixtureIdentity({ manifest: () => local });
    configureKernelComposition(composition());
    expect(() => assertEnvironmentIsThisProcess()).toThrow(/local environment manifest/);
    configureKernelComposition(composition({ listener: () => ({ host: "127.0.0.1" }) }));
    expect(() => assertEnvironmentIsThisProcess()).toThrow(/local environment manifest/);
    const listener = { host: "127.0.0.1", tls: { key: Buffer.from("k"), cert: Buffer.from("c") } };
    configureKernelComposition(composition({ listener: () => listener }));
    expect(assertEnvironmentIsThisProcess()).toEqual(listener);
  });
});

describe("a composition's own environment checks", () => {
  it("replace the package's, so a refusal names the composition's own settings", () => {
    configureFixtureIdentity({ manifest: () => ({ ...OWN_MANIFEST, issuer: "https://other.fixture.test" }) as EnvironmentManifest });
    const listener = { host: "::1" };
    configureKernelComposition(
      composition({
        listener: () => listener,
        environmentChecks: {
          manifestIssuer: () => {
            throw new Error("OWN_ISSUER differs");
          },
          thisProcess: () => undefined,
        },
      }),
    );
    expect(() => assertManifestIssuer()).toThrow("OWN_ISSUER differs");
    expect(assertEnvironmentIsThisProcess()).toBe(listener);
  });
});

/**
 * What `grants` give, whoever they name, per object: each privilege whole or
 * by its columns, a whole-table privilege taking in any by column.
 */
function privileges(grants: readonly string[]): Record<string, string[]> {
  const held = new Map<string, Map<string, Set<string> | "all">>();
  for (const grant of grants) {
    const parsed = /^GRANT (.+?) ON (?:TABLE |SCHEMA )?(.+) TO \w+$/.exec(grant);
    if (parsed === null) continue;
    const object = held.get(parsed[2]!) ?? new Map<string, Set<string> | "all">();
    held.set(parsed[2]!, object);
    for (const privilege of parsed[1]!.split(/,(?![^(]*\))/)) {
      const [, name, columns] = /^\s*(\w+)\s*(?:\((.*)\))?\s*$/.exec(privilege)!;
      const before = object.get(name!);
      if (columns === undefined || before === "all") {
        object.set(name!, "all");
        continue;
      }
      const set = before ?? new Set<string>();
      for (const column of columns.split(",")) set.add(column.trim());
      object.set(name!, set);
    }
  }
  return Object.fromEntries(
    [...held].map(([object, privileges]) => [
      object,
      [...privileges]
        .map(([name, columns]) => (columns === "all" ? name : `${name} (${[...columns].sort().join(", ")})`))
        .sort(),
    ]),
  );
}

describe("the role split", () => {
  it("renders the composition's role names and no other", () => {
    const own = { owner: "own_owner", runtime: "own_runtime", operator: "own_operator", readOnly: null };
    const sql = kernelRoleSplit(own).join(";\n");
    for (const name of [DEFAULT_KERNEL_DATABASE_ROLES.owner, DEFAULT_KERNEL_DATABASE_ROLES.runtime, "kernel_readonly"]) {
      expect(sql).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
    expect(sql).toContain("GRANT SELECT, INSERT ON kernel.audit_log TO own_runtime");
    expect(sql).not.toMatch(/(UPDATE|DELETE)[^\n]* ON kernel\.audit_log TO own_runtime/);
    expect(sql).toContain("ALTER TABLE kernel.budget_spend_micro OWNER TO own_owner");
  });

  it("binds the runtime role's client writes with restrictive policies that run again cleanly", () => {
    const statements = kernelRoleSplit();
    const policies = statements.filter((statement) => /POLICY/.test(statement));
    expect(policies).toEqual([
      "DROP POLICY IF EXISTS app_runtime_insert ON kernel.app",
      "CREATE POLICY app_runtime_insert ON kernel.app AS RESTRICTIVE FOR INSERT TO kernel_runtime WITH CHECK (kind = 'metadata' AND client_secret_hash IS NULL AND client_secret_mac IS NULL)",
      "DROP POLICY IF EXISTS app_runtime_update ON kernel.app",
      "CREATE POLICY app_runtime_update ON kernel.app AS RESTRICTIVE FOR UPDATE TO kernel_runtime USING (kind = 'metadata') WITH CHECK (kind = 'metadata' AND client_secret_hash IS NULL AND client_secret_mac IS NULL)",
    ]);
  });

  it("gives the runtime role on the control and notification tables what runtime-pg grants its roles, collapsed into one, and nothing wider (DATA-05)", () => {
    // Every runtime-pg role is the kernel's runtime role: it admits, spends, claims, drains, prunes and stages.
    const collapse = { invocation: "cg_invocation", domains: ["cg_domain"], drain: "cg_drain", prune: "cg_prune" };
    const control = controlTableGrants(collapse, {
      rate_limit_admit: "kernel.rate_limit_admit",
      budget_spend: "kernel.budget_spend",
      idempotency_key: "kernel.idempotency_key",
      audit_outbox: "kernel.audit_outbox",
    });
    const notification = notificationTableGrants(
      { notifications: "cg_notifications", reader: "cg_reader", domains: ["cg_stager"], drain: "cg_notification_drain", prune: "cg_notification_prune" },
      notificationsTables("kernel"),
    );
    // The kernel writes its audit log directly (`AUD-02`) and keeps no outbox, so the outbox's grants have no table here.
    // The kernel is the spend record and the policy's source (`CAP-18d`): it forwards no spend and holds no copy of a policy, so the spend feed's mark and policy tables have no table here.
    const feedOnly = (grant: string) => grant.includes("UPDATE (reported_amount)") || grant.includes("kernel.spend_policy_");
    const expected = privileges([...control, ...notification].filter((grant) => !grant.includes("kernel.audit_outbox") && !feedOnly(grant)));
    const granted = privileges(kernelRoleSplit().filter((grant) => / TO kernel_runtime$/.test(grant)));
    for (const table of Object.keys(expected)) expect([table, granted[table]]).toEqual([table, expected[table]]);
    expect(Object.keys(expected).sort()).toEqual([
      "kernel",
      "kernel.budget_spend",
      "kernel.budget_spend_micro",
      "kernel.idempotency_key",
      "kernel.notifications",
      "kernel.preferences",
      "kernel.rate_limit_admit",
    ]);
  });

  it("grants each table by name, never a whole schema or default privileges (DATA-05a)", () => {
    const sql = kernelRoleSplit().join("\n");
    expect(sql).not.toMatch(/ALL TABLES|DEFAULT PRIVILEGES/);
    expect(sql).not.toMatch(/audit_log_\d{4}_\d{2}/);
  });
});
