/**
 * `checkEnvironmentManifest` over the capability package's own validator: the
 * manifests that boot pass, and each planted defect fails by its file, its
 * field and the rule it breaks, never by its value.
 */

import { describe, expect, it } from "vitest";
import { environmentManifestHostnames, validateEnvironmentManifest } from "../../capability/src/environment-manifest.js";
import type { EnvironmentManifest } from "../../capability/src/environment-manifest.js";
import { checkEnvironmentManifest } from "../src/environment-manifest.js";
import type { CommittedManifest } from "../src/environment-manifest.js";
import { checkRepository, repositoryTree } from "../src/repository.js";
import { expectCites } from "./corpus.js";

function production(): EnvironmentManifest {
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
      relying_party: { client_id: "11111111-2222-4333-8444-555555555555", redirect_uri: "https://kernel.acme.example.com/authorize/callback" },
    },
    secrets: [{ name: "KERNEL_SIGNING_KEY", store: "vault", rotation: "90 days" }],
  };
}

function local(): EnvironmentManifest {
  return {
    environment: "local",
    issuer: "https://kernel.dev.acme.test",
    apps: [{ name: "ledger", base_url: "https://ledger.dev.acme.test" }],
    resources: ["https://ledger.dev.acme.test"],
    clients: [
      { id: "ledger-web", kind: "app", redirect_uris: ["https://ledger.dev.acme.test/callback"] },
      { id: "desktop-host", kind: "native", redirect_uris: ["http://127.0.0.1:8976/callback", "http://[::1]:8976/callback"] },
    ],
    hostnames: ["kernel.dev.acme.test", "ledger.dev.acme.test"],
    identity_provider: { kind: "local_stand_in", relying_party: { client_id: "kernel-local", redirect_uri: "https://kernel.dev.acme.test/authorize/callback" } },
    seed: { identities: [{ id: "admin", purpose: "Operator paths", grants: ["admin"] }], clients: [] },
    secrets: [{ name: "SANDBOX_API_KEY", store: "vault" }],
  };
}

const LIBRARY = { validate: validateEnvironmentManifest, hostnames: environmentManifestHostnames };
const check = (...manifests: CommittedManifest[]) => checkEnvironmentManifest({ ...LIBRARY, manifests });
const committed = (file: string, manifest: unknown): CommittedManifest => ({ file, manifest });
const PRODUCTION = "config/environments.ts#production";
const LOCAL = "config/environments.ts#local";
/** One planted defect in the production manifest: what the check reports for it. */
const planted = (edit: (manifest: EnvironmentManifest) => void): [string, string, string][] => {
  const manifest = production();
  edit(manifest);
  const verdict = check(committed(PRODUCTION, manifest));
  for (const finding of verdict.findings) {
    expectCites(finding.message, finding.finding, [finding.rule]);
    expect(finding.message.startsWith(`${PRODUCTION}: ${finding.field} `), finding.message).toBe(true);
  }
  return verdict.findings.map((finding) => [finding.finding, finding.field, finding.rule]);
};

describe("checkEnvironmentManifest", () => {
  it("passes the manifests the library's own tests boot", () => {
    const verdict = check(committed(PRODUCTION, production()), committed(LOCAL, local()));
    expect(verdict.findings).toEqual([]);
    expect(verdict.report).toBe("environment manifests: 2 manifest(s) checked");
  });

  it("fails a wildcard client id (MCP-21a)", () => {
    expect(planted((m) => void ((m.clients[1] as { id: string }).id = "*"))).toEqual([["wildcard", "clients[1].id", "MCP-21a"]]);
    expect(planted((m) => void ((m.clients[1] as { id: string }).id = "assistant-*"))).toEqual([["wildcard", "clients[1].id", "MCP-21a"]]);
  });

  it("fails a client id that is a pattern, a repeat or a wildcard redirect (MCP-21a)", () => {
    expect(planted((m) => void ((m.clients[1] as { id: string }).id = "assistant-(a|b)"))).toEqual([["pattern", "clients[1].id", "MCP-21a"]]);
    expect(planted((m) => void ((m.clients[1] as { id: string }).id = "ledger-web"))).toEqual([["duplicate", "clients[1].id", "MCP-21a"]]);
    expect(planted((m) => void m.clients[0]?.redirect_uris.push("https://*.acme.example.com/callback"))).toEqual([
      ["wildcard", "clients[0].redirect_uris[1]", "MCP-21a"],
    ]);
  });

  it("fails a resource that is not https (MCP-16a), and an issuer or base URL that is not (JWT-18a)", () => {
    expect(planted((m) => void (m.resources[0] = "http://ledger.acme.example.com"))).toEqual([["not_https", "resources[0]", "MCP-16a"]]);
    expect(planted((m) => void (m.issuer = "http://kernel.acme.example.com"))[0]).toEqual(["not_https", "issuer", "JWT-18a"]);
    expect(planted((m) => void ((m.apps[0] as { base_url: string }).base_url = "http://ledger.acme.example.com"))).toEqual([
      ["not_https", "apps[0].base_url", "JWT-18a"],
    ]);
  });

  it("fails an app's redirect that is not https, and a native loopback in production (WF-21a)", () => {
    expect(planted((m) => void m.clients[0]?.redirect_uris.push("http://ledger.acme.example.com/callback"))).toEqual([
      ["redirect_uri_not_allowed", "clients[0].redirect_uris[1]", "WF-21a"],
    ]);
    expect(planted((m) => void m.clients.push({ id: "desktop", kind: "native", redirect_uris: ["http://127.0.0.1:8976/callback"] }))).toEqual([
      ["production_private_address", "clients[2].redirect_uris[0]", "WF-21a"],
    ]);
  });

  it("fails a base URL with a path, and two apps on one host (JWT-18a)", () => {
    expect(planted((m) => void ((m.apps[0] as { base_url: string }).base_url = "https://acme.example.com/ledger"))).toEqual([
      ["not_origin", "apps[0].base_url", "JWT-18a"],
    ]);
    expect(planted((m) => void m.apps.push({ name: "desk", base_url: "https://ledger.acme.example.com" }))).toEqual([
      ["duplicate", "apps[1].base_url", "JWT-18a"],
    ]);
  });

  it("reads a local manifest against the committed production hostnames (WF-21a)", () => {
    const mixed = local();
    mixed.issuer = "https://kernel.acme.example.com";
    const verdict = check(committed(LOCAL, mixed), committed(PRODUCTION, production()));
    expect(verdict.findings.map((f) => [f.file, f.finding, f.field, f.rule])).toContainEqual([
      LOCAL,
      "production_hostname_outside_production",
      "issuer",
      "WF-21a",
    ]);
  });

  it("lifts the private-address refusal for a recorded departure, and fails one that names nothing (WF-21c)", () => {
    const manifest = production();
    manifest.clients.push({ id: "desktop", kind: "native", redirect_uris: ["http://127.0.0.1:8976/callback"] });
    const departure = { field: "clients[2].redirect_uris[0]", value: "http://127.0.0.1:8976/callback", deviation: "doctrine-local/departures.md: native host loopback" };
    expect(check({ file: PRODUCTION, manifest, departures: [departure] }).findings).toEqual([]);
    const stale = check({ file: PRODUCTION, manifest: production(), departures: [departure] });
    expect(stale.findings.map((f) => [f.finding, f.rule])).toEqual([["departure_unmatched", "WF-21c"]]);
  });

  it("never prints the value", () => {
    const manifest = production();
    manifest.clients.push({ id: "leaky-*", kind: "app", redirect_uris: ["http://secret-host.example.com/cb?token=hunter2"] });
    const report = check(committed(PRODUCTION, manifest)).report;
    expect(report).not.toContain("leaky");
    expect(report).not.toContain("hunter2");
  });

  it("leaves out a manifest that holds a placeholder, and says so", () => {
    const draft = production();
    draft.issuer = "https://<kernel-host>";
    (draft.clients[0] as { id: string }).id = "*";
    const verdict = check(committed(PRODUCTION, draft), committed(LOCAL, local()));
    expect(verdict.ok).toBe(true);
    expect(verdict.placeholders).toEqual([PRODUCTION]);
    expect(verdict.report).toBe(`environment manifests: 1 manifest(s) checked; left out, holding a placeholder: ${PRODUCTION}`);
  });

  it("fails a value that is not a manifest (WF-21a)", () => {
    expect(check(committed(PRODUCTION, { ...production(), signing_key: "x" })).findings.map((f) => [f.finding, f.field, f.rule])).toEqual([
      ["shape_invalid", "signing_key", "WF-21a"],
    ]);
    expect(check(committed(PRODUCTION, undefined)).ok).toBe(false);
  });

  it("refuses a validator that is none: a stub, one that throws, one that returns no list (WF-21b)", () => {
    const wild = production();
    (wild.clients[0] as { id: string }).id = "*";
    wild.issuer = "http://kernel.acme.example.com";
    for (const validate of [
      () => [],
      () => {
        throw new Error("boom");
      },
      (() => true) as never,
      // Half a validator: it knows a wildcard and not the scheme.
      (manifest: unknown) => validateEnvironmentManifest(manifest, { productionHostnames: [] }).filter((found) => found.finding === "wildcard"),
    ]) {
      const verdict = checkEnvironmentManifest({ manifests: [committed(PRODUCTION, wild)], validate, hostnames: () => [] });
      expect(verdict.ok).toBe(false);
      expect(verdict.findings.map((f) => [f.file, f.finding, f.rule])).toEqual([["environment.validate", "not_checked", "WF-21b"]]);
      expectCites(verdict.findings[0]?.message ?? "", "stub", ["WF-21b"]);
      expect(verdict.report).toContain("nothing checked");
    }
  });

  it("refuses where the validator throws on one manifest (WF-21b)", () => {
    const poison = { poison: true };
    const verdict = checkEnvironmentManifest({
      manifests: [committed(PRODUCTION, poison), committed(LOCAL, local())],
      validate: (manifest, context) => {
        if (manifest === poison) throw new Error("boom");
        return validateEnvironmentManifest(manifest, context);
      },
      hostnames: environmentManifestHostnames,
    });
    expect(verdict.findings.map((f) => [f.file, f.finding, f.rule])).toEqual([[PRODUCTION, "not_checked", "WF-21b"]]);
  });

  it("passes an app at the issuer's origin: the kernel may list itself", () => {
    const manifest = production();
    manifest.apps.push({ name: "kernel", base_url: manifest.issuer });
    expect(check(committed(PRODUCTION, manifest)).findings).toEqual([]);
  });

  it("says so when no manifest is handed in", () => {
    expect(check().report).toBe("environment manifests: no manifest handed in: nothing checked");
  });
});

describe("checkRepository runs it", () => {
  const tree = (...directories: string[]) => repositoryTree({}, { directories });
  const environment = (verdict: Awaited<ReturnType<typeof checkRepository>>) => verdict.findings.filter((f) => f.check === "checkEnvironmentManifest");

  it("over the manifests handed in, naming the rule of each finding", async () => {
    const wild = production();
    (wild.clients[0] as { id: string }).id = "*";
    const verdict = await checkRepository(tree(), { environment: { ...LIBRARY, manifests: [committed(PRODUCTION, wild)] } });
    expect(environment(verdict).map((f) => [f.app, f.rules])).toEqual([["environment", ["MCP-21a"]]]);
    const sound = await checkRepository(tree(), { environment: { ...LIBRARY, manifests: [committed(PRODUCTION, production())] } });
    expect(sound.ok, sound.report).toBe(true);
  });

  it("owes the manifests once apps/kernel exists", async () => {
    const verdict = await checkRepository(tree("apps/kernel"));
    expect(environment(verdict).map((f) => f.rules)).toEqual([["WF-21b"]]);
    const empty = await checkRepository(tree("apps/kernel"), { environment: { ...LIBRARY, manifests: [] } });
    expect(environment(empty).map((f) => [f.rules, f.message.includes("environment.manifests is empty")])).toEqual([[["WF-21b"], true]]);
    const draft = production();
    draft.issuer = "https://<kernel-host>";
    const drafted = await checkRepository(tree("apps/kernel"), { environment: { ...LIBRARY, manifests: [committed(PRODUCTION, draft)] } });
    expect(environment(drafted)).toEqual([]);
    expect(environment(await checkRepository(tree("apps/desk"), { environment: { ...LIBRARY, manifests: [] } }))).toEqual([]);
    expect(environment(await checkRepository(tree("apps/desk")))).toEqual([]);
  });
});
