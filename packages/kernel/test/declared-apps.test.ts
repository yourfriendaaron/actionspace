/**
 * The kernel's per-app configuration from the app declarations (`ARCH-26`):
 * the composition passes the discovered list and names no app.
 */

import { afterAll, describe, expect, it } from "vitest";
import { validateEnvironmentManifest } from "@yourfriendaaron/capability";
import { declaredColdStart, declaredIn, declaredKernelApps, declaredManifestEntries } from "../src/declared-apps.js";
import type { KernelDeclaredApp } from "../src/declared-apps.js";
import { KernelConfigError, configureKernelIdentity, kernelIdentity, resetKernelIdentity } from "../src/identity/policy.js";

afterAll(resetKernelIdentity);

const APPS: readonly KernelDeclaredApp[] = [
  { name: "kernel", kind: "kernel", label: "Kernel", local: { port: 3001 }, production: { origin: "https://kernel.acme.example", deploy: true } },
  { name: "notes", kind: "app", label: "Notes", local: { port: 3002 }, production: { origin: "https://notes.acme.example", deploy: true } },
  { name: "ledger", kind: "app", label: "Ledger", local: { port: 3003 }, production: { origin: "https://ledger.acme.example", deploy: false } },
];

const parts = (app: KernelDeclaredApp) => ({
  scopes: [`${app.name}:read`, `${app.name}:write`],
  roles: [{ name: `${app.name}.member`, label: `${app.name} access` }],
  machineScopes: [`${app.name}:read`],
});

describe("declaredKernelApps", () => {
  it("defines every app declaration, named and labelled by it, with its machine grant", () => {
    const { apps, machineGrants } = declaredKernelApps(APPS, parts, { environment: "local" });
    expect(apps.map((app) => [app.name, app.label])).toEqual([
      ["notes", "Notes"],
      ["ledger", "Ledger"],
    ]);
    // Each grant also holds what the kernel folds in for the spend feed (`CAP-18d`).
    expect(machineGrants).toEqual([
      { app: "notes", scopes: ["notes:read", "kernel:spend.write", "kernel:model_credential.report"] },
      { app: "ledger", scopes: ["ledger:read", "kernel:spend.write", "kernel:model_credential.report"] },
    ]);
    configureKernelIdentity({ issuer: () => "https://kernel.acme.example", manifest: () => ({}) as never, apps, machineGrants });
    expect(kernelIdentity().roles.map((role) => role.name)).toContain("ledger.member");
  });

  it("leaves out in production an app declared not to deploy", () => {
    expect(declaredKernelApps(APPS, parts, { environment: "production" }).apps.map((app) => app.name)).toEqual(["notes"]);
  });

  it("refuses an app named as the kernel, and a kernel declaration under another name", () => {
    const impostor: KernelDeclaredApp = { ...APPS[1]!, name: "kernel" };
    expect(() => declaredKernelApps([APPS[0]!, impostor], parts, { environment: "local" })).toThrow(/an app is named "kernel"/);
    const renamed: KernelDeclaredApp = { ...APPS[0]!, name: "core" };
    expect(() => declaredKernelApps([renamed, APPS[1]!], parts, { environment: "local" })).toThrow(/the kernel's identifier is "kernel"/);
  });

  it("refuses parts that name the app", () => {
    expect(() => declaredKernelApps(APPS, (app) => ({ ...parts(app), name: "other" }), { environment: "local" })).toThrow(KernelConfigError);
  });

  it.each([
    ["another app's scope", (app: KernelDeclaredApp) => ({ ...parts(app), machineScopes: [app.name === "notes" ? "ledger:read" : `${app.name}:read`] }), /"ledger:read"/],
    ["a kernel scope the composition does not allow", (app: KernelDeclaredApp) => ({ ...parts(app), machineScopes: ["kernel:audit.read"] }), /"kernel:audit.read"/],
    ["a field the definition does not have", (app: KernelDeclaredApp) => ({ ...parts(app), grants: ["admin"] }), /invalid/],
    ["a kernel action's words", (app: KernelDeclaredApp) => ({ ...parts(app), actionLabels: { "kernel.grant.created": ["granted", "grant"] } }), /"kernel.grant.created"/],
    ["the spend policy's scopes when the policy does not enroll it", (app: KernelDeclaredApp) => ({ ...parts(app), machineScopes: ["kernel:audit.write", "kernel:spend_policy.read"] }), /"kernel:spend_policy.read", but the spend policy does not enroll it/],
    ["no machine scopes at all", (app: KernelDeclaredApp) => ({ ...parts(app), machineScopes: [] }), /machineScopes/],
    [
      "past the grant bound once the kernel's scopes are added",
      (app: KernelDeclaredApp) => ({ ...parts(app), machineScopes: Array.from({ length: 63 }, (_, index) => `${app.name}:s${String(index)}`) }),
      /list 63 machineScopes; with the 2 the kernel adds .* passes 64 scopes/,
    ],
  ])("refuses parts that reach %s", (_, partsOf, message) => {
    expect(() => declaredKernelApps(APPS, partsOf, { environment: "local" })).toThrow(KernelConfigError);
    expect(() => declaredKernelApps(APPS, partsOf, { environment: "local" })).toThrow(message);
  });

  it("allows the default kernel machine scope and the ones the composition names, and the app's own actions' words", () => {
    const withAudit = (app: KernelDeclaredApp) => ({ ...parts(app), machineScopes: ["kernel:audit.write"], actionLabels: { [`${app.name}.note.created`]: ["wrote a note", "write a note"] as const, "ledger.entry.created": ["posted an entry", "post an entry"] as const } });
    expect(declaredKernelApps(APPS, withAudit, { environment: "local" }).machineGrants[0]).toEqual({ app: "notes", scopes: ["kernel:audit.write", "kernel:spend.write", "kernel:model_credential.report"] });
    const reader = (app: KernelDeclaredApp) => ({ ...parts(app), machineScopes: ["kernel:audit.read"] });
    expect(declaredKernelApps(APPS, reader, { environment: "local", kernelMachineScopes: ["kernel:audit.read"] }).machineGrants).toHaveLength(2);
    expect(() => declaredKernelApps(APPS, withAudit, { environment: "local", kernelMachineScopes: [] })).toThrow(/"kernel:audit.write"/);
  });

  // The bug: an app's spend reached the kernel only if its parts listed kernel:spend.write, its model credential reads only if they listed kernel:model_credential.report, and an enrolled app's policy only if they listed its two scopes; an app that left one out lost it silently.
  it("folds kernel:spend.write and kernel:model_credential.report into every app's grant, and the spend policy's scopes into an enrolled app's, listed or not (CAP-18d)", () => {
    const auditOnly = (app: KernelDeclaredApp) => ({ ...parts(app), machineScopes: ["kernel:audit.write"], ...(app.name === "notes" ? { spendPolicy: true } : {}) });
    const { apps, machineGrants } = declaredKernelApps(APPS, auditOnly, { environment: "local" });
    expect(machineGrants).toEqual([
      { app: "notes", scopes: ["kernel:audit.write", "kernel:spend.write", "kernel:model_credential.report", "kernel:spend_policy.read", "kernel:spend_policy.receipt"] },
      { app: "ledger", scopes: ["kernel:audit.write", "kernel:spend.write", "kernel:model_credential.report"] },
    ]);
    // Listed as well, each is held once.
    const listed = (app: KernelDeclaredApp) => ({ ...parts(app), machineScopes: ["kernel:spend.write", "kernel:audit.write"] });
    expect(declaredKernelApps(APPS, listed, { environment: "local" }).machineGrants[0]).toEqual({ app: "notes", scopes: ["kernel:spend.write", "kernel:audit.write", "kernel:model_credential.report"] });
    // The kernel's identity accepts the folded grants as machine scopes.
    configureKernelIdentity({ issuer: () => "https://kernel.acme.example", manifest: () => ({}) as never, apps, machineGrants });
    expect(kernelIdentity().machineGrants).toHaveLength(2);
  });
});

describe("declaredIn", () => {
  it("keeps every app locally and leaves out in production one declared not to deploy", () => {
    expect(APPS.filter((app) => declaredIn(app, "local")).map((app) => app.name)).toEqual(["kernel", "notes", "ledger"]);
    expect(APPS.filter((app) => declaredIn(app, "production")).map((app) => app.name)).toEqual(["kernel", "notes"]);
  });

  it("leaves out of production a declaration with no deploy field", () => {
    const unsaid = { production: { origin: "https://unsaid.acme.example" } } as unknown as KernelDeclaredApp;
    expect(declaredIn(unsaid, "production")).toBe(false);
    expect(declaredIn(unsaid, "local")).toBe(true);
  });
});

describe("declaredManifestEntries", () => {
  it("derives production's base URLs, resources, clients and hostnames from the origins", () => {
    expect(declaredManifestEntries(APPS, { environment: "production", callbackPath: "/auth/callback" })).toEqual({
      apps: [
        { name: "kernel", base_url: "https://kernel.acme.example" },
        { name: "notes", base_url: "https://notes.acme.example" },
      ],
      resources: ["https://kernel.acme.example", "https://notes.acme.example"],
      clients: [{ id: "notes", kind: "app", redirect_uris: ["https://notes.acme.example/auth/callback"] }],
      hostnames: ["kernel.acme.example", "notes.acme.example"],
    });
  });

  it("derives local's from the machine's hostname and each declared port", () => {
    const local = declaredManifestEntries(APPS, { environment: "local", callbackPath: "/auth/callback", localOrigin: (app) => `https://${app.name}.acme.localhost:${app.local.port}` });
    expect(local.clients.map((client) => client.redirect_uris[0])).toEqual(["https://notes.acme.localhost:3002/auth/callback", "https://ledger.acme.localhost:3003/auth/callback"]);
    expect(() => declaredManifestEntries(APPS, { environment: "local", callbackPath: "/auth/callback" })).toThrow(/localOrigin/);
  });

  it("names a hostname shared on loopback once, so the manifest validator accepts it", () => {
    const local = declaredManifestEntries(APPS, { environment: "local", callbackPath: "/auth/callback", localOrigin: (app) => `https://localhost:${String(app.local.port)}` });
    expect(local.hostnames).toEqual(["localhost"]);
    const manifest = {
      environment: "local",
      issuer: "https://localhost:3001",
      ...local,
      identity_provider: { kind: "local_stand_in", relying_party: { client_id: "acme-kernel", redirect_uri: "https://localhost:3001/authorize/callback" } },
      seed: { identities: [], clients: [] },
      secrets: [],
    };
    expect(validateEnvironmentManifest(manifest, { productionHostnames: [] })).toEqual([]);
  });
});

describe("declaredColdStart", () => {
  const withGrants = (app: KernelDeclaredApp) => ({ ...parts(app), machineScopes: [`${app.name}:read`, "kernel:audit.write"] });
  const given = (environment: "local" | "production") => ({
    kernel: declaredKernelApps(APPS, withGrants, { environment }),
    environment,
    redirectUris: (app: KernelDeclaredApp) => [`${app.production.origin}/auth/callback`],
    outputDir: (app: KernelDeclaredApp) => `/secrets/${app.name}`,
  });

  it("builds the input for the app named at run time, its service scopes the bounded grant", () => {
    const input = declaredColdStart(APPS, "ledger", given("local"));
    expect([input.app, input.redirectUris(), input.serviceScopes(), input.outputDir()]).toEqual([
      "ledger",
      ["https://ledger.acme.example/auth/callback"],
      ["ledger:read", "kernel:audit.write", "kernel:spend.write", "kernel:model_credential.report"],
      "/secrets/ledger",
    ]);
  });

  it.each([undefined, "kernel", "billing"])("refuses %s, naming the declared apps", (named) => {
    expect(() => declaredColdStart(APPS, named, given("local"))).toThrow(/name one of the apps declared for local: notes, ledger/);
  });

  it("refuses in production an app declared not to deploy", () => {
    expect(() => declaredColdStart(APPS, "ledger", given("production"))).toThrow(/declared for production: notes$/);
  });

  it("refuses an app whose parts give its service principal no scopes", () => {
    const kernel = declaredKernelApps(APPS, (app) => ({ scopes: parts(app).scopes, roles: parts(app).roles }), { environment: "local" });
    expect(() => declaredColdStart(APPS, "notes", { ...given("local"), kernel })).toThrow(/list no machineScopes/);
  });
});

describe("an app's agent surface and approved agent connector", () => {
  const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
  const LOOPBACK = "http://127.0.0.1:33418/callback";
  const AGENTS: readonly KernelDeclaredApp[] = [
    APPS[0]!,
    { ...APPS[1]!, agent: { path: "/mcp", connector: { redirectUris: { local: [LOOPBACK], production: [CLAUDE] } } } },
    { ...APPS[2]!, production: { ...APPS[2]!.production, deploy: true }, agent: { path: "/mcp" } },
  ];
  const localOrigin = (app: KernelDeclaredApp) => `https://${app.name}.acme.localhost:${String(app.local.port)}`;
  const withConnector = (app: KernelDeclaredApp) => ({ ...parts(app), ...(app.name === "notes" ? { connectorScopes: ["notes:read", "notes:write"] } : {}) });

  it("lists each agent surface as a resource and each connector's client where the environment has redirect URIs", () => {
    const production = declaredManifestEntries(AGENTS, { environment: "production", callbackPath: "/auth/callback" });
    expect(production.resources).toEqual(["https://kernel.acme.example", "https://notes.acme.example", "https://notes.acme.example/mcp", "https://ledger.acme.example", "https://ledger.acme.example/mcp"]);
    expect(production.clients).toEqual([
      { id: "notes", kind: "app", redirect_uris: ["https://notes.acme.example/auth/callback"] },
      { id: "notes-connector", kind: "agent", redirect_uris: [CLAUDE] },
      { id: "ledger", kind: "app", redirect_uris: ["https://ledger.acme.example/auth/callback"] },
    ]);
    const quiet: KernelDeclaredApp = { ...AGENTS[1]!, agent: { path: "/mcp", connector: { redirectUris: { local: [], production: [CLAUDE] } } } };
    expect(declaredManifestEntries([AGENTS[0]!, quiet], { environment: "local", callbackPath: "/auth/callback", localOrigin }).clients.map((client) => client.id)).toEqual(["notes"]);
  });

  it("composes a local manifest the validator accepts and the kernel resolves", () => {
    const local = declaredManifestEntries(AGENTS, { environment: "local", callbackPath: "/auth/callback", localOrigin });
    expect(local.clients.find((client) => client.kind === "agent")).toEqual({ id: "notes-connector", kind: "agent", redirect_uris: [LOOPBACK] });
    const manifest = {
      environment: "local" as const,
      issuer: "https://kernel.acme.localhost:3001",
      ...local,
      identity_provider: { kind: "local_stand_in" as const, relying_party: { client_id: "acme-kernel", redirect_uri: "https://kernel.acme.localhost:3001/authorize/callback" } },
      seed: { identities: [], clients: [] },
      secrets: [],
    };
    expect(validateEnvironmentManifest(manifest, { productionHostnames: [] })).toEqual([]);

    const kernel = declaredKernelApps(AGENTS, withConnector, { environment: "local" });
    expect(kernel.machineGrants).toEqual([
      { app: "notes", scopes: ["notes:read", "kernel:spend.write", "kernel:model_credential.report"] },
      { connector: "notes-connector", scopes: ["notes:read", "notes:write"] },
      { app: "ledger", scopes: ["ledger:read", "kernel:spend.write", "kernel:model_credential.report"] },
    ]);
    configureKernelIdentity({ issuer: () => manifest.issuer, manifest: () => manifest, ...kernel });
    expect(kernelIdentity().connectors()).toEqual([{ name: "notes-connector", resource: "notes", audience: "https://notes.acme.localhost:3002/mcp" }]);
  });

  it.each([
    ["connectorScopes on an app whose declaration names no connector", (app: KernelDeclaredApp) => ({ ...parts(app), connectorScopes: [`${app.name}:read`] }), /names no agent connector/],
    ["another app's scope for its connector", (app: KernelDeclaredApp) => ({ ...parts(app), ...(app.name === "notes" ? { connectorScopes: ["ledger:read"] } : {}) }), /"ledger:read", which is not its own scope/],
    ["a kernel scope for its connector", (app: KernelDeclaredApp) => ({ ...parts(app), ...(app.name === "notes" ? { connectorScopes: ["kernel:audit.write"] } : {}) }), /"kernel:audit.write"/],
  ])("refuses %s", (_, partsOf, message) => {
    expect(() => declaredKernelApps(AGENTS, partsOf, { environment: "local" })).toThrow(KernelConfigError);
    expect(() => declaredKernelApps(AGENTS, partsOf, { environment: "local" })).toThrow(message);
  });
});
