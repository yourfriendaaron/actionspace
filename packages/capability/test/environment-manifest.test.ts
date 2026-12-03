/**
 * The environment manifest's boot refusal (`contracts/guides/environments.md`
 * "Closed within an environment", `WF-21`): a clean manifest per environment, then one case per named
 * finding, each asserting the finding and the field it names.
 */
import { describe, expect, it } from "vitest";
import {
  ENVIRONMENT_MANIFEST_FINDINGS,
  EnvironmentManifestRefused,
  acknowledgedEnvironmentDepartures,
  environmentManifestHostnames,
  loadEnvironmentManifest,
  validateEnvironmentManifest,
} from "../src/index.js";
import type {
  EnvironmentManifest,
  EnvironmentManifestDeparture,
  EnvironmentManifestFinding,
  EnvironmentManifestFindingName,
  EnvironmentManifestRelyingParty,
} from "../src/index.js";

function productionManifest(): EnvironmentManifest {
  return {
    environment: "production",
    issuer: "https://kernel.acme.example.com",
    apps: [{ name: "ledger", base_url: "https://ledger.acme.example.com" }],
    resources: ["https://ledger.acme.example.com"],
    clients: [
      { id: "ledger-web", kind: "app", redirect_uris: ["https://ledger.acme.example.com/callback"] },
      { id: "assistant", kind: "agent", redirect_uris: ["https://assistant.vendor.example.org/callback"] },
    ],
    hostnames: ["kernel.acme.example.com", "ledger.acme.example.com"],
    identity_provider: {
      kind: "tenant",
      tenant: "acme-production",
      relying_party: {
        client_id: "11111111-2222-4333-8444-555555555555",
        redirect_uri: "https://kernel.acme.example.com/authorize/callback",
      },
    },
    secrets: [{ name: "KERNEL_SIGNING_KEY", store: "vault", rotation: "90 days" }],
  };
}

function localRelyingParty(): EnvironmentManifestRelyingParty {
  return { client_id: "kernel-local", redirect_uri: "https://kernel.dev.acme.test/authorize/callback" };
}

function localManifest(): EnvironmentManifest {
  return {
    environment: "local",
    issuer: "https://kernel.dev.acme.test",
    apps: [{ name: "ledger", base_url: "https://ledger.dev.acme.test" }],
    resources: ["https://ledger.dev.acme.test"],
    clients: [
      { id: "ledger-web", kind: "app", redirect_uris: ["https://ledger.dev.acme.test/callback"] },
      {
        id: "desktop-host",
        kind: "native",
        redirect_uris: ["http://127.0.0.1:8976/callback", "http://[::1]:8976/callback"],
      },
    ],
    hostnames: ["kernel.dev.acme.test", "ledger.dev.acme.test"],
    identity_provider: { kind: "local_stand_in", relying_party: localRelyingParty() },
    seed: {
      identities: [
        { id: "admin", purpose: "Operator paths", grants: ["admin"] },
        { id: "user", purpose: "Ordinary use", grants: ["member"] },
        { id: "no-grant", purpose: "Refusal paths", grants: [] },
      ],
      clients: [{ id: "desktop-host", purpose: "Connector and agent flows", grants: ["ledger:read"] }],
    },
    secrets: [{ name: "SANDBOX_API_KEY", store: "vault" }],
  };
}

const PRODUCTION_HOSTNAMES = environmentManifestHostnames(productionManifest());

function findingsOf(manifest: unknown): EnvironmentManifestFinding[] {
  return validateEnvironmentManifest(manifest, { productionHostnames: PRODUCTION_HOSTNAMES });
}

/** The manifest carries exactly this finding at exactly this field. */
function expectOnly(manifest: unknown, finding: EnvironmentManifestFindingName, field: string): void {
  expect(findingsOf(manifest).map((found) => [found.finding, found.field])).toEqual([[finding, field]]);
}

describe("a clean manifest", () => {
  it("production has no finding and loads frozen", () => {
    expect(findingsOf(productionManifest())).toEqual([]);
    const loaded = loadEnvironmentManifest(productionManifest(), { productionHostnames: PRODUCTION_HOSTNAMES });
    expect(loaded).toEqual(productionManifest());
    expect(Object.isFrozen(loaded)).toBe(true);
    expect(Object.isFrozen(loaded.clients[0]?.redirect_uris)).toBe(true);
  });

  it("local has no finding and loads frozen", () => {
    expect(findingsOf(localManifest())).toEqual([]);
    const loaded = loadEnvironmentManifest(localManifest(), { productionHostnames: PRODUCTION_HOSTNAMES });
    expect(loaded).toEqual(localManifest());
    expect(Object.isFrozen(loaded.seed?.identities)).toBe(true);
  });

  it("a tenant-connected local manifest may name production's tenant and relying-party client id, with no seed", () => {
    const production = productionManifest().identity_provider;
    if (production.kind !== "tenant") throw new Error("the production fixture federates to a tenant");
    const { seed: _seed, ...unseeded } = localManifest();
    const manifest: EnvironmentManifest = {
      ...unseeded,
      identity_provider: {
        kind: "tenant",
        tenant: production.tenant,
        relying_party: { client_id: production.relying_party.client_id, redirect_uri: localRelyingParty().redirect_uri },
      },
    };
    expect(manifest.seed).toBeUndefined();
    expect(findingsOf(manifest)).toEqual([]);
    expect(loadEnvironmentManifest(manifest, { productionHostnames: PRODUCTION_HOSTNAMES })).toEqual(manifest);
  });
});

describe("the named findings", () => {
  const covered = new Set<EnvironmentManifestFindingName>();
  const only = (manifest: unknown, finding: EnvironmentManifestFindingName, field: string): void => {
    covered.add(finding);
    expectOnly(manifest, finding, field);
  };

  describe("shape_invalid", () => {
    it("names a missing field", () => {
      const { issuer: _issuer, ...manifest } = productionManifest();
      only(manifest, "shape_invalid", "issuer");
    });

    it("names an unknown field, so a secret value has nowhere to sit", () => {
      const manifest = productionManifest() as unknown as { secrets: Record<string, string>[] };
      manifest.secrets[0] = { name: "KERNEL_SIGNING_KEY", store: "vault", value: "not-a-real-secret" };
      only(manifest, "shape_invalid", "secrets[0].value");
      expect(JSON.stringify(findingsOf(manifest))).not.toContain("not-a-real-secret");
    });

    it("names an unknown client kind", () => {
      const manifest = productionManifest() as unknown as { clients: { kind: string }[] };
      manifest.clients[0]!.kind = "public";
      only(manifest, "shape_invalid", "clients[0].kind");
    });

    it("names a third environment", () => {
      const manifest = productionManifest() as unknown as { environment: string };
      manifest.environment = "staging";
      only(manifest, "shape_invalid", "environment");
    });

    it("refuses a value that is not a manifest at all", () => {
      only("production", "shape_invalid", "(manifest)");
    });
  });

  describe("malformed_address", () => {
    it("names an issuer that is not a URL", () => {
      const manifest = productionManifest();
      manifest.issuer = "kernel.acme.example.com";
      only(manifest, "malformed_address", "issuer");
    });

    it("names a redirect URI carrying a fragment", () => {
      const manifest = productionManifest();
      manifest.clients[0]!.redirect_uris = ["https://ledger.acme.example.com/callback#token"];
      only(manifest, "malformed_address", "clients[0].redirect_uris[0]");
    });

    it("names a loopback redirect past the port range", () => {
      const manifest = localManifest();
      manifest.clients[1]!.redirect_uris = ["http://127.0.0.1:65536/callback"];
      only(manifest, "malformed_address", "clients[1].redirect_uris[0]");
    });

    it("names a hostname written as a URL", () => {
      const manifest = productionManifest();
      manifest.hostnames[1] = "https://ledger.acme.example.com";
      only(manifest, "malformed_address", "hostnames[1]");
    });

    it.each(["0x7f.0.0.1", "127.1", "0177.0.0.1"])(
      "names a production hostname that resolves as loopback in a non-canonical form: %s",
      (hostname) => {
        const manifest = productionManifest();
        manifest.hostnames[1] = hostname;
        only(manifest, "malformed_address", "hostnames[1]");
      },
    );

    it.each([
      ["a leading space", " https://ledger.acme.example.com/callback"],
      ["a tab inside the host", "https://ledger.acme\t.example.com/callback"],
      ["a trailing newline", "https://ledger.acme.example.com/callback\n"],
    ])("names a redirect URI with %s, which a URL parser drops", (_name, uri) => {
      const manifest = productionManifest();
      manifest.clients[0]!.redirect_uris = [uri];
      only(manifest, "malformed_address", "clients[0].redirect_uris[0]");
    });
  });

  it("not_https: an http audience, local included (MCP-16)", () => {
    const manifest = localManifest();
    manifest.apps[0]!.base_url = "http://ledger.dev.acme.test";
    only(manifest, "not_https", "apps[0].base_url");
  });

  describe("not_origin", () => {
    it("names an issuer with a trailing slash (JWT-18)", () => {
      const manifest = productionManifest();
      manifest.issuer = "https://kernel.acme.example.com/";
      only(manifest, "not_origin", "issuer");
    });

    it("names a base URL on a path: one app, one host", () => {
      const manifest = productionManifest();
      manifest.apps[0]!.base_url = "https://acme.example.com/ledger";
      only(manifest, "not_origin", "apps[0].base_url");
    });
  });

  describe("production_private_address", () => {
    const cases: [string, (manifest: EnvironmentManifest) => void, string][] = [
      ["a loopback audience", (m) => (m.apps[0]!.base_url = "https://127.0.0.1:8443"), "apps[0].base_url"],
      ["a loopback resource", (m) => (m.resources[0] = "https://localhost:8443"), "resources[0]"],
      ["a private-network issuer", (m) => (m.issuer = "https://10.0.4.12"), "issuer"],
      ["a private-network hostname", (m) => (m.hostnames[1] = "ledger.internal"), "hostnames[1]"],
      [
        "a native loopback redirect",
        (m) => (m.clients[1] = { id: "desktop-host", kind: "native", redirect_uris: ["http://127.0.0.1:8976/callback"] }),
        "clients[1].redirect_uris[0]",
      ],
      [
        "an https redirect on a private address",
        (m) => (m.clients[0]!.redirect_uris = ["https://192.168.1.20/callback"]),
        "clients[0].redirect_uris[0]",
      ],
      [
        "an IPv6 loopback redirect",
        (m) => (m.clients[0]!.redirect_uris = ["https://[::1]:8443/callback"]),
        "clients[0].redirect_uris[0]",
      ],
      [
        "an IPv4-mapped loopback redirect",
        (m) => (m.clients[0]!.redirect_uris = ["https://[::ffff:127.0.0.1]/callback"]),
        "clients[0].redirect_uris[0]",
      ],
      [
        "an IPv4-compatible loopback redirect",
        (m) => (m.clients[0]!.redirect_uris = ["https://[::127.0.0.1]/callback"]),
        "clients[0].redirect_uris[0]",
      ],
      [
        "a NAT64 private-network redirect",
        (m) => (m.clients[0]!.redirect_uris = ["https://[64:ff9b::10.0.0.1]/callback"]),
        "clients[0].redirect_uris[0]",
      ],
      [
        "a decimal loopback resource",
        (m) => (m.resources[0] = "https://2130706433/mcp"),
        "resources[0]",
      ],
      [
        "a unique-local IPv6 redirect",
        (m) => (m.clients[0]!.redirect_uris = ["https://[fd12:3456::1]/callback"]),
        "clients[0].redirect_uris[0]",
      ],
      [
        "a single-label host",
        (m) => (m.clients[0]!.redirect_uris = ["https://ledger/callback"]),
        "clients[0].redirect_uris[0]",
      ],
    ];
    it.each(cases)("names %s", (_name, mutate, field) => {
      const manifest = productionManifest();
      mutate(manifest);
      only(manifest, "production_private_address", field);
    });

    it("leaves the same addresses alone in a local manifest", () => {
      const manifest = localManifest();
      manifest.hostnames.push("127.0.0.1");
      expect(findingsOf(manifest)).toEqual([]);
    });
  });

  describe("production_hostname_outside_production", () => {
    it("names a production hostname as a local audience", () => {
      const manifest = localManifest();
      manifest.apps[0]!.base_url = "https://ledger.acme.example.com";
      only(manifest, "production_hostname_outside_production", "apps[0].base_url");
    });

    it("names a production hostname as a local resource", () => {
      const manifest = localManifest();
      manifest.resources[0] = "https://ledger.acme.example.com";
      only(manifest, "production_hostname_outside_production", "resources[0]");
    });

    it("names a production hostname as the local issuer", () => {
      const manifest = localManifest();
      manifest.issuer = "https://kernel.acme.example.com";
      only(manifest, "production_hostname_outside_production", "issuer");
    });

  });

  describe("wildcard", () => {
    it("names a wildcard redirect URI", () => {
      const manifest = productionManifest();
      manifest.clients[0]!.redirect_uris = ["https://*.acme.example.com/callback"];
      only(manifest, "wildcard", "clients[0].redirect_uris[0]");
    });

    it("names a wildcard port, the any-localhost registration", () => {
      const manifest = localManifest();
      manifest.clients[1]!.redirect_uris = ["http://127.0.0.1:*/callback"];
      only(manifest, "wildcard", "clients[1].redirect_uris[0]");
    });

    it("names a wildcard hostname, audience and client id", () => {
      const manifest = productionManifest();
      manifest.hostnames[1] = "*.acme.example.com";
      manifest.resources[0] = "https://*.acme.example.com";
      manifest.clients[1]!.id = "*";
      covered.add("wildcard");
      expect(findingsOf(manifest).map((found) => [found.finding, found.field])).toEqual([
        ["wildcard", "resources[0]"],
        ["wildcard", "clients[1].id"],
        ["wildcard", "hostnames[1]"],
      ]);
    });
  });

  describe("pattern", () => {
    it.each([
      ["a template of the request's host", "https://{host}/callback"],
      ["an interpolation", "https://${HOST}/callback"],
      ["a regular expression", "https://(ledger|kernel).acme.example.com/callback"],
      ["a character class", "https://ledger.acme.example.com/[a-z]"],
    ])("names %s", (_name, uri) => {
      const manifest = productionManifest();
      manifest.clients[0]!.redirect_uris = [uri];
      only(manifest, "pattern", "clients[0].redirect_uris[0]");
    });

    it("names a suffix-match hostname", () => {
      const manifest = productionManifest();
      manifest.hostnames[1] = ".acme.example.com";
      only(manifest, "pattern", "hostnames[1]");
    });
  });

  describe("placeholder", () => {
    it("names a template placeholder left in a trust list", () => {
      const manifest = productionManifest();
      manifest.issuer = "https://<kernel-host>";
      only(manifest, "placeholder", "issuer");
    });

    it("names an unresolved machine-local port", () => {
      const manifest = localManifest();
      manifest.clients[1]!.redirect_uris = ["http://127.0.0.1:<fixed-port>/callback"];
      only(manifest, "placeholder", "clients[1].redirect_uris[0]");
    });

    it("names a placeholder in any field, not only the lists", () => {
      const manifest = productionManifest();
      manifest.secrets[0]!.name = "<NAME>";
      only(manifest, "placeholder", "secrets[0].name");
    });
  });

  describe("duplicate", () => {
    it("names the repeated entry of a list", () => {
      const manifest = productionManifest();
      manifest.resources.push("https://ledger.acme.example.com");
      only(manifest, "duplicate", "resources[1]");
    });

    it("names a repeated redirect URI and a repeated client id", () => {
      const manifest = productionManifest();
      manifest.clients[0]!.redirect_uris.push("https://ledger.acme.example.com/callback");
      manifest.clients[1]!.id = "ledger-web";
      covered.add("duplicate");
      expect(findingsOf(manifest).map((found) => [found.finding, found.field])).toEqual([
        ["duplicate", "clients[0].redirect_uris[1]"],
        ["duplicate", "clients[1].id"],
      ]);
    });
  });

  describe("redirect_uri_not_allowed", () => {
    const named = (manifest: unknown): [string, string][] =>
      findingsOf(manifest).map((found) => [found.finding, found.field]);

    it.each([
      ["an http redirect on a hostname", "native", "http://ledger.dev.acme.test/callback"],
      ["a loopback redirect by name for a client that is not native", "app", "http://localhost:8976/callback"],
      ["a loopback redirect by name with no port", "native", "http://localhost/callback"],
      ["a loopback redirect by name on port zero", "native", "http://localhost:0/callback"],
      ["a loopback redirect by name with a trailing dot", "native", "http://localhost.:8976/callback"],
      ["a loopback redirect by name in upper case", "native", "http://LOCALHOST:8976/callback"],
      ["a subdomain of the loopback name", "native", "http://app.localhost:8976/callback"],
      ["a hostname that begins with the loopback name", "native", "http://localhost.evil.example:1/cb"],
      ["a loopback redirect with no port", "native", "http://127.0.0.1/callback"],
      ["a loopback redirect on port zero", "native", "http://127.0.0.1:0/callback"],
      ["a loopback redirect for a client that is not native", "app", "http://127.0.0.1:8976/callback"],
      ["a private-use scheme", "native", "com.acme.desktop:/callback"],
    ] as const)("names %s", (_name, kind, uri) => {
      const manifest = localManifest();
      manifest.clients[1] = { id: "desktop-host", kind, redirect_uris: [uri] };
      only(manifest, "redirect_uri_not_allowed", "clients[1].redirect_uris[0]");
    });

    it.each([
      ["with a path", "http://localhost:8976/callback"],
      ["with a query", "http://localhost:8976?source=host"],
      ["with no path", "http://localhost:8976"],
    ])("admits a native client's loopback redirect by name in a local manifest, %s", (_name, uri) => {
      const manifest = localManifest();
      manifest.clients[1]!.redirect_uris = [uri];
      expect(named(manifest)).toEqual([]);
    });

    it.each([
      ["by name", "http://localhost:8976/callback"],
      ["by address", "http://127.0.0.1:8976/callback"],
      ["by the IPv6 address", "http://[::1]:8976/callback"],
    ])("admits an agent client's loopback redirect %s in a local manifest", (_name, uri) => {
      const manifest = localManifest();
      manifest.clients[1] = { id: "connector-host", kind: "agent", redirect_uris: [uri] };
      expect(named(manifest)).toEqual([]);
    });

    it.each([
      ["by name", "http://localhost:8976/callback"],
      ["by address", "http://127.0.0.1:8976/callback"],
    ])("names an agent client's loopback redirect %s in a production manifest", (_name, uri) => {
      const manifest = productionManifest();
      manifest.clients[1] = { id: "connector-host", kind: "agent", redirect_uris: [uri] };
      expect(named(manifest)).toContainEqual(["redirect_uri_not_allowed", "clients[1].redirect_uris[0]"]);
    });

    it.each([
      ["with no port", "http://localhost/callback"],
      ["on a hostname", "http://ledger.dev.acme.test/callback"],
    ])("names an agent client's http redirect %s in a local manifest", (_name, uri) => {
      const manifest = localManifest();
      manifest.clients[1] = { id: "connector-host", kind: "agent", redirect_uris: [uri] };
      only(manifest, "redirect_uri_not_allowed", "clients[1].redirect_uris[0]");
    });

    it("names a native client's loopback redirect by name in a production manifest", () => {
      const manifest = productionManifest();
      manifest.clients[1] = { id: "desktop-host", kind: "native", redirect_uris: ["http://localhost:8976/callback"] };
      expect(named(manifest)).toContainEqual(["redirect_uri_not_allowed", "clients[1].redirect_uris[0]"]);
    });

    it("leaves a native client's loopback redirect by address to the private-address refusal in production", () => {
      const manifest = productionManifest();
      manifest.clients[1] = { id: "desktop-host", kind: "native", redirect_uris: ["http://127.0.0.1:8976/callback"] };
      expect(named(manifest)).toEqual([["production_private_address", "clients[1].redirect_uris[0]"]]);
    });

    it.each([
      ["the loopback name as userinfo", "http://localhost:1@evil.example/cb"],
      ["userinfo before the loopback name", "http://evil.example@localhost:1/cb"],
    ])("refuses %s as malformed", (_name, uri) => {
      const manifest = localManifest();
      manifest.clients[1]!.redirect_uris = [uri];
      only(manifest, "malformed_address", "clients[1].redirect_uris[0]");
    });

    it("leaves an https redirect on the loopback name as it is in each environment", () => {
      const local = localManifest();
      local.clients[1]!.redirect_uris = ["https://localhost:8976/callback"];
      expect(named(local)).toEqual([]);
      const production = productionManifest();
      production.clients[1]!.redirect_uris = ["https://localhost:8976/callback"];
      expect(named(production)).toEqual([["production_private_address", "clients[1].redirect_uris[0]"]]);
    });
  });

  it("local_sign_in_outside_local: the local sign-in in a production manifest", () => {
    const manifest = productionManifest();
    manifest.identity_provider = {
      kind: "local_stand_in",
      relying_party: manifest.identity_provider.relying_party,
    };
    only(manifest, "local_sign_in_outside_local", "identity_provider.kind");
  });

  describe("the kernel's registration at its identity provider (IDN-10)", () => {
    const CALLBACK = "identity_provider.relying_party.redirect_uri";
    const withCallback = (manifest: EnvironmentManifest, uri: string): EnvironmentManifest => {
      manifest.identity_provider.relying_party.redirect_uri = uri;
      return manifest;
    };

    it("is required of the local sign-in and of a tenant alike", () => {
      for (const manifest of [localManifest(), productionManifest()]) {
        const bare = manifest as unknown as { identity_provider: Record<string, unknown> };
        delete bare.identity_provider["relying_party"];
        only(bare, "shape_invalid", "identity_provider.relying_party");
      }
    });

    it("has no field for a client secret", () => {
      const manifest = localManifest() as unknown as {
        identity_provider: { relying_party: Record<string, string> };
      };
      manifest.identity_provider.relying_party["client_secret"] = "not-a-real-secret";
      only(manifest, "shape_invalid", "identity_provider.relying_party.client_secret");
      expect(JSON.stringify(findingsOf(manifest))).not.toContain("not-a-real-secret");
    });

    it("relying_party_redirect_not_at_issuer: a callback at another origin", () => {
      only(
        withCallback(localManifest(), "https://ledger.dev.acme.test/authorize/callback"),
        "relying_party_redirect_not_at_issuer",
        CALLBACK,
      );
      only(
        withCallback(productionManifest(), "https://kernel.acme.example.com:8443/authorize/callback"),
        "relying_party_redirect_not_at_issuer",
        CALLBACK,
      );
    });

    it("redirect_uri_not_allowed: a callback that is not https, loopback included", () => {
      expectOnly(
        withCallback(localManifest(), "http://kernel.dev.acme.test/authorize/callback"),
        "redirect_uri_not_allowed",
        CALLBACK,
      );
      expectOnly(
        withCallback(localManifest(), "http://127.0.0.1:8976/authorize/callback"),
        "redirect_uri_not_allowed",
        CALLBACK,
      );
    });

    it("production_private_address: a loopback or private callback in production", () => {
      const manifest = withCallback(productionManifest(), "https://localhost:8443/authorize/callback");
      expect(findingsOf(manifest).map((found) => [found.finding, found.field])).toContainEqual([
        "production_private_address",
        CALLBACK,
      ]);
      expect(
        findingsOf(withCallback(productionManifest(), "http://127.0.0.1:8976/authorize/callback")).map(
          (found) => found.finding,
        ),
      ).toEqual(["redirect_uri_not_allowed", "production_private_address"]);
    });

    it("malformed_address: a callback that is not the string it compares as", () => {
      for (const uri of [
        "https://kernel.dev.acme.test:443/authorize/callback",
        "https://kernel.dev.acme.test",
        "https://kernel.dev.acme.test/authorize/callback#fragment",
        "https://user@kernel.dev.acme.test/authorize/callback",
      ]) {
        expectOnly(withCallback(localManifest(), uri), "malformed_address", CALLBACK);
      }
    });

    it("the closed-list findings: a wildcard, a pattern and a placeholder", () => {
      expectOnly(withCallback(localManifest(), "https://*.dev.acme.test/authorize/callback"), "wildcard", CALLBACK);
      expectOnly(
        withCallback(localManifest(), "https://kernel.dev.acme.test/(authorize|oauth)/callback"),
        "pattern",
        CALLBACK,
      );
      expectOnly(withCallback(localManifest(), "https://<local-kernel-host>/authorize/callback"), "placeholder", CALLBACK);
      const id = "identity_provider.relying_party.client_id";
      const withId = (client_id: string): EnvironmentManifest => {
        const manifest = localManifest();
        manifest.identity_provider.relying_party.client_id = client_id;
        return manifest;
      };
      expectOnly(withId("kernel-*"), "wildcard", id);
      expectOnly(withId("kernel-(local|test)"), "pattern", id);
      expectOnly(withId("<kernel-client-id>"), "placeholder", id);
    });

    it("is not read against an issuer that has a finding of its own", () => {
      const manifest = localManifest();
      manifest.issuer = "http://kernel.dev.acme.test";
      expectOnly(manifest, "not_https", "issuer");
    });
  });

  it("seed_outside_local: seeded identities in a production manifest (SEC-20)", () => {
    const manifest = productionManifest();
    manifest.seed = { identities: [{ id: "admin", purpose: "Operator paths", grants: ["admin"] }], clients: [] };
    only(manifest, "seed_outside_local", "seed");
  });

  it("seed_with_tenant: a seed in a local manifest whose identity provider is a tenant (SEC-20)", () => {
    const manifest = localManifest();
    manifest.identity_provider = { kind: "tenant", tenant: "acme-test", relying_party: localRelyingParty() };
    only(manifest, "seed_with_tenant", "seed");
    expect(findingsOf(manifest)[0]?.message).not.toContain("acme-test");
    expect(() => loadEnvironmentManifest(manifest, { productionHostnames: PRODUCTION_HOSTNAMES })).toThrow();
  });

  describe("departure_unmatched", () => {
    const NATIVE_REDIRECT = "http://127.0.0.1:8976/callback";
    const FIELD = "clients[1].redirect_uris[0]";
    const departing = (): EnvironmentManifest => {
      const manifest = productionManifest();
      manifest.clients[1] = { id: "desktop-host", kind: "native", redirect_uris: [NATIVE_REDIRECT] };
      return manifest;
    };
    const check = (
      manifest: EnvironmentManifest,
      departures: EnvironmentManifestDeparture[],
    ): [EnvironmentManifestFindingName, string][] =>
      validateEnvironmentManifest(manifest, { productionHostnames: PRODUCTION_HOSTNAMES, departures }).map(
        (found) => [found.finding, found.field],
      );
    const recorded: EnvironmentManifestDeparture = {
      field: FIELD,
      value: NATIVE_REDIRECT,
      deviation: "doctrine-local/departures.md: native host loopback redirect",
    };

    it("lifts the refusal for the one entry a departure names by field and exact string", () => {
      const context = { productionHostnames: PRODUCTION_HOSTNAMES, departures: [recorded] };
      expect(check(departing(), [recorded])).toEqual([]);
      expect(acknowledgedEnvironmentDepartures(departing(), context)).toEqual([recorded]);
      expect(loadEnvironmentManifest(departing(), context).clients[1]?.redirect_uris).toEqual([NATIVE_REDIRECT]);
    });

    it("acknowledges nothing where no departure is given", () => {
      expect(
        acknowledgedEnvironmentDepartures(productionManifest(), { productionHostnames: PRODUCTION_HOSTNAMES }),
      ).toEqual([]);
    });

    const stale: [string, EnvironmentManifestDeparture][] = [
      ["another string at the field", { ...recorded, value: "http://127.0.0.1:8977/callback" }],
      ["another field holding the string", { ...recorded, field: "clients[0].redirect_uris[0]" }],
      ["no deviation", { ...recorded, deviation: " " }],
      ["a placeholder for its deviation", { ...recorded, deviation: "<deviation>" }],
      ["a deviation that is not text", { ...recorded, deviation: 4 as unknown as string }],
      ["the string in another case", { ...recorded, value: "HTTP://127.0.0.1:8976/callback" }],
      ["the string with a trailing space", { ...recorded, value: `${NATIVE_REDIRECT} ` }],
      ["the string with a trailing slash", { ...recorded, value: `${NATIVE_REDIRECT}/` }],
      ["the field in another case", { ...recorded, field: "Clients[1].redirect_uris[0]" }],
      ["the field with a leading space", { ...recorded, field: ` ${FIELD}` }],
      ["the field's list and no index", { ...recorded, field: "clients[1].redirect_uris" }],
    ];
    it.each(stale)("keeps the refusal and names a departure with %s", (_name, departure) => {
      covered.add("departure_unmatched");
      expect(check(departing(), [departure])).toEqual([
        ["production_private_address", FIELD],
        ["departure_unmatched", "departures[0]"],
      ]);
    });

    it("names a departure left behind once its entry is gone", () => {
      expect(check(productionManifest(), [recorded])).toEqual([["departure_unmatched", "departures[0]"]]);
    });

    it("names a departure given to a manifest that is not production", () => {
      expect(localManifest().clients[1]?.redirect_uris[0]).toBe(NATIVE_REDIRECT);
      expect(check(localManifest(), [recorded])).toEqual([["departure_unmatched", "departures[0]"]]);
    });

    it("lifts no other finding on the entry it names", () => {
      const manifest = departing();
      manifest.clients[1]!.kind = "agent";
      expect(check(manifest, [recorded])).toEqual([["redirect_uri_not_allowed", FIELD]]);
    });

    it("names a departure given twice: one entry is lifted once", () => {
      expect(check(departing(), [recorded, { ...recorded }])).toEqual([["departure_unmatched", "departures[1]"]]);
    });

    it("does not reach a second entry holding the same string", () => {
      const manifest = departing();
      manifest.clients[1]!.redirect_uris.push(NATIVE_REDIRECT);
      manifest.clients.push({ id: "second-host", kind: "native", redirect_uris: [NATIVE_REDIRECT] });
      expect(check(manifest, [recorded])).toEqual([
        ["production_private_address", "clients[1].redirect_uris[1]"],
        ["duplicate", "clients[1].redirect_uris[1]"],
        ["production_private_address", "clients[2].redirect_uris[0]"],
      ]);
    });

    it("lifts nothing on a manifest that fails its shape, and acknowledges nothing", () => {
      const manifest = departing() as unknown as Record<string, unknown>;
      manifest["notes"] = "not a manifest field";
      const context = { productionHostnames: PRODUCTION_HOSTNAMES, departures: [recorded] };
      expect(validateEnvironmentManifest(manifest, context).map((found) => [found.finding, found.field])).toEqual([
        ["shape_invalid", "notes"],
      ]);
      expect(acknowledgedEnvironmentDepartures(manifest, context)).toEqual([]);
      expect(() => loadEnvironmentManifest(manifest, context)).toThrow(EnvironmentManifestRefused);
    });

    it("refuses the boot on a departure left behind", () => {
      const context = { productionHostnames: PRODUCTION_HOSTNAMES, departures: [recorded] };
      expect(() => loadEnvironmentManifest(productionManifest(), context)).toThrow(EnvironmentManifestRefused);
    });

    it("leaves a second loopback entry refused", () => {
      const manifest = departing();
      manifest.apps[0]!.base_url = "https://localhost:8443";
      expect(check(manifest, [recorded])).toEqual([["production_private_address", "apps[0].base_url"]]);
    });
    it("lifts nothing at an entry that is not a client's redirect URI", () => {
      const manifest = productionManifest();
      manifest.apps[0]!.base_url = "https://localhost:8443";
      const departure = { ...recorded, field: "apps[0].base_url", value: "https://localhost:8443" };
      expect(check(manifest, [departure])).toEqual([
        ["production_private_address", "apps[0].base_url"],
        ["departure_unmatched", "departures[0]"],
      ]);
    });
  });

  it("covers every named finding", () => {
    expect([...covered].sort()).toEqual([...ENVIRONMENT_MANIFEST_FINDINGS].sort());
  });
});

describe("the boot entry", () => {
  it("refuses a mixed manifest, naming each finding and its field, never a value", () => {
    const manifest = productionManifest();
    manifest.clients[1] = { id: "desktop-host", kind: "native", redirect_uris: ["http://127.0.0.1:8976/callback"] };
    manifest.apps[0]!.base_url = "https://localhost:8443";

    let refusal: unknown;
    try {
      loadEnvironmentManifest(manifest, { productionHostnames: PRODUCTION_HOSTNAMES });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(EnvironmentManifestRefused);
    const refused = refusal as EnvironmentManifestRefused;
    expect(refused.findings.map((found) => [found.finding, found.field])).toEqual([
      ["production_private_address", "apps[0].base_url"],
      ["production_private_address", "clients[1].redirect_uris[0]"],
    ]);
    expect(refused.message).toContain("production_private_address at apps[0].base_url");
    expect(refused.message).toContain("production_private_address at clients[1].redirect_uris[0]");
    expect(refused.message).not.toContain("127.0.0.1:8976");
    expect(refused.message).not.toContain("localhost:8443");
  });

  it("reads nothing but its arguments: the same manifest gives the same findings", () => {
    const manifest = localManifest();
    manifest.issuer = "https://kernel.acme.example.com";
    manifest.identity_provider.relying_party.redirect_uri = "https://kernel.acme.example.com/authorize/callback";
    expect(findingsOf(manifest)).toEqual(findingsOf(structuredClone(manifest)));
    expect(validateEnvironmentManifest(manifest, { productionHostnames: [] })).toEqual([]);
  });
});

describe("environmentManifestHostnames", () => {
  it("lists the hostnames and the hosts of the issuer, base URLs and resources", () => {
    const manifest = productionManifest();
    manifest.resources.push("https://reports.acme.example.com/mcp");
    expect(environmentManifestHostnames(manifest).sort()).toEqual([
      "kernel.acme.example.com",
      "ledger.acme.example.com",
      "reports.acme.example.com",
    ]);
  });

  it("leaves a placeholder out", () => {
    const manifest = productionManifest();
    manifest.issuer = "https://<kernel-host>";
    manifest.hostnames = ["<kernel-host>"];
    expect(environmentManifestHostnames(manifest)).toEqual(["ledger.acme.example.com"]);
  });
});
