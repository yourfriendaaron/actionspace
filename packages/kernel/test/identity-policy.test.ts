/**
 * The kernel identity's configuration and the protocol's options: nothing
 * reads a host's value the composition did not pass, a kernel with no identity
 * provider does not start, and every live identifier and departure has a
 * neutral default the composition can replace.
 */
// isolated: it asserts the kernel identity refuses every read before any composition configures it.

import { generateKeyPair } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import type { RateLimiter } from "@yourfriendaaron/capability";
import { mintToken, withoutHumanOnlyScopes } from "../src/identity/claims.js";
import { ordinaryClientCeiling, supportedOrdinaryClientNames } from "../src/identity/client-policy.js";
import { connectorAudience, connectorDefinitionByName } from "../src/identity/connector.js";
import {
  configureKernelIdentity,
  DEFAULT_CLIENT_SECRET_MAC_LABELS,
  KernelConfigError,
  kernelIdentity,
  resetKernelIdentity,
} from "../src/identity/policy.js";
import { namesBoundResource, primaryResources, resourceForAudience, resourcesOf } from "../src/identity/resources.js";
import { createSignIn, signInWithProviderToken } from "../src/identity/sign-in.js";
import { SignInRefused, SignInSessionFailed } from "../src/identity/provider.js";
import type { ProviderTokenVerifier } from "../src/identity/provider.js";
import type { KernelUserRow, KernelUserStore } from "../src/db/identity/users.js";
import { roleDefinitions, reconcileRoles } from "../src/db/identity/bootstrap.js";
import { effectiveScopes } from "../src/domain/grants.js";
import { fixtureSigningKey } from "./client-metadata-fixture.js";
import type { GrantStore } from "../src/db/identity/grants.js";
import { kernelIssuer } from "../src/surfaces/protocol-shared.js";
import { maySkipConsent } from "../src/protocol/authorize.js";
import type { AuthorizationRequest, ResolvedAuthorization } from "../src/protocol/authorize.js";
import { createAuthorizeLimits, AUTHORIZE_CALLER_LIMIT, AUTHORIZE_PERSON_LIMIT } from "../src/protocol/authorize-limit.js";
import { clientSecretMacKeyId, createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { cookieNames, DEFAULT_COOKIE_NAMES } from "../src/protocol/cookies.js";
import { assertMayTarget } from "../src/protocol/resource.js";
import type { ClientRow } from "../src/db/identity/protocol.js";
import type { KernelIdentityConfig } from "../src/identity/policy.js";
import type { KernelAppDefinition } from "../src/identity/app-definition.js";
import {
  ALL_KERNEL_SCOPES,
  KERNEL_AGENT_SPONSOR_ROLE,
  KERNEL_AGENT_SPONSOR_SCOPES,
  KERNEL_ORDINARY_CEILING,
} from "../src/identity/scopes.js";
import {
  AGENT_AUDIENCE,
  APP_AUDIENCE,
  configureFixtureIdentity,
  fixtureIdentity,
  ISSUER,
  MANIFEST,
  NOTES_APP,
  NOTES_SCOPES,
} from "./identity-fixture.js";

afterEach(() => resetKernelIdentity());

function memoryUsers(): KernelUserStore & { rows: KernelUserRow[] } {
  const rows: KernelUserRow[] = [];
  return {
    rows,
    async endSessions(subject, at) {
      const row = rows.find((candidate) => candidate.subject === subject);
      if (row === undefined) return undefined;
      row.sessionsEndedAt = row.sessionsEndedAt !== undefined && row.sessionsEndedAt > at ? row.sessionsEndedAt : at;
      return row.sessionsEndedAt;
    },
    async upsertByExternalSubject(user) {
      const existing = rows.find((row) => row.idpSub === user.idpSub);
      if (existing !== undefined) {
        existing.email = user.email;
        existing.lastSeenAt = user.seenAt;
        return { row: existing, created: false };
      }
      const row: KernelUserRow = {
        subject: user.newSubject,
        idpSub: user.idpSub,
        email: user.email,
        displayName: user.displayName,
        firstSeenAt: user.seenAt,
        lastSeenAt: user.seenAt,
      };
      rows.push(row);
      return { row, created: true };
    },
    findBySubject: async (subject) => rows.find((row) => row.subject === subject),
    findByExternalSubject: async (idpSub) => rows.find((row) => row.idpSub === idpSub),
  };
}

describe("the kernel identity's configuration", () => {
  it("refuses every read before a composition sets it", async () => {
    expect(() => kernelIdentity()).toThrow(KernelConfigError);
    expect(() => ordinaryClientCeiling("kernel")).toThrow(/not set/);
    expect(() => resourceForAudience(APP_AUDIENCE)).toThrow(KernelConfigError);
    const { privateKey } = await generateKeyPair("RS256");
    await expect(
      mintToken({
        signingKey: { keyId: "k", algorithm: "RS256", privateKey } as never,
        audience: APP_AUDIENCE,
        subject: "usr_1",
        principalType: "service",
        scopes: [],
        issuanceCeiling: [],
      }),
    ).rejects.toThrow(KernelConfigError);
  });

  it("reads the composition's issuer, resources, connectors, ceilings and roles", () => {
    configureFixtureIdentity();
    expect(kernelIdentity().issuer()).toBe(ISSUER);
    expect(primaryResources().map((resource) => resource.name)).toEqual(["kernel", "notes"]);
    expect(resourceForAudience(AGENT_AUDIENCE)).toEqual({ name: "notes", audience: AGENT_AUDIENCE, primary: false });
    expect(connectorAudience(connectorDefinitionByName("notes-connector")!)).toBe(APP_AUDIENCE);
    expect(supportedOrdinaryClientNames()).toEqual(["kernel", "notes"]);
    expect(roleDefinitions().map((role) => [role.name, role.audience, role.scopes])).toEqual([
      ["kernel.admin", "https://kernel.fixture.test", ALL_KERNEL_SCOPES],
      ["kernel.agent_sponsor", "https://kernel.fixture.test", ["kernel:cloud_agents.sponsor", "kernel:agent_requests.create", "kernel:mandates.draft", "kernel:mandates.revoke", "kernel:mandates.read", "kernel:mandates.review"]],
      ["notes.user", APP_AUDIENCE, [...NOTES_SCOPES]],
    ]);
    expect(withoutHumanOnlyScopes(["kernel:audit.read", "kernel:freeze.write", "notes:read", "notes:owner"])).toEqual([
      "kernel:audit.read",
      "notes:read",
    ]);
    expect(kernelIdentity().isScope("notes:write")).toBe(true);
    expect(kernelIdentity().isScope("other:write")).toBe(false);
    expect(ordinaryClientCeiling("kernel")).toEqual(KERNEL_ORDINARY_CEILING);
    expect(kernelIdentity().scopesForApp("other")).toEqual([]);
  });

  it("answers which scopes a machine may hold and what a qualified capability is", () => {
    configureFixtureIdentity({
      apps: [
        {
          ...NOTES_APP,
          capabilities: [{ name: "list_notes", title: "List notes", action: "notes.list_notes", requiredScope: "notes:read", sideEffects: ["read"] }],
        },
      ],
    });
    const { machineMayHold, capability } = kernelIdentity();
    expect(["notes:read", "kernel:audit.read"].filter(machineMayHold)).toEqual(["notes:read", "kernel:audit.read"]);
    // A person's own authority, an administrator's own, and a word outside the vocabulary.
    expect(["notes:owner", "kernel:freeze.write", "kernel:grant.write", "kernel:client.write", "kernel:principal.write", "other:read"].filter(machineMayHold)).toEqual([]);
    expect(capability("notes.list_notes")?.requiredScope).toBe("notes:read");
    expect(capability("notes.write_note")).toBeUndefined();
    expect(capability("list_notes")).toBeUndefined();
    expect(capability("calendar.list_notes")).toBeUndefined();
  });

  it("copies the apps, so the caller's lists cannot widen a ceiling afterwards", () => {
    const ceiling = ["notes:read"];
    const scopes: string[] = [...NOTES_SCOPES];
    configureKernelIdentity(fixtureIdentity({ apps: [{ ...NOTES_APP, scopes, ordinaryCeiling: ceiling }] }));
    ceiling.push("notes:write");
    scopes.push("notes:extra");
    expect(ordinaryClientCeiling("notes")).toEqual(["notes:read"]);
    expect(kernelIdentity().scopesForApp("notes")).toEqual(NOTES_SCOPES);
    expect(ordinaryClientCeiling("other")).toBeUndefined();
    expect(ordinaryClientCeiling("toString")).toBeUndefined();
  });

  it("refuses an issuer with a trailing slash", () => {
    configureKernelIdentity(fixtureIdentity({ issuer: () => `${ISSUER}/` }));
    expect(() => kernelIssuer()).toThrow(KernelConfigError);
  });

  it("refuses an app definition that would reach past its own group", () => {
    const app = (overrides: Partial<KernelAppDefinition>): KernelIdentityConfig => fixtureIdentity({ apps: [{ ...NOTES_APP, ...overrides }] });
    expect(() => configureKernelIdentity(app({ name: "kernel" }))).toThrow(/apps\[0\]\.name/);
    expect(() => configureKernelIdentity(app({ scopes: ["kernel:audit.read"] }))).toThrow(/apps\[0\]\.scopes/);
    expect(() => configureKernelIdentity(app({ ordinaryCeiling: ["kernel:grant.write"] }))).toThrow(/ordinaryCeiling/);
    expect(() => configureKernelIdentity(app({ humanOnlyScopes: ["other:x"] }))).toThrow(/humanOnlyScopes/);
    expect(() => configureKernelIdentity(app({ roles: [{ name: "kernel.admin", label: "x" }] }))).toThrow(/roles/);
    // A definition naming an access page is refused with where its roles are managed.
    expect(() =>
      configureKernelIdentity(app({ access: { role: "notes.user" } } as unknown as Partial<KernelAppDefinition>)),
    ).toThrow(/apps\[0\]\.access.*Authorization page/);
    expect(() => configureKernelIdentity(app({ roles: [{ name: "notes.user", label: "a", description: " " }] }))).toThrow(
      /roles\[0\]\.description/,
    );
    expect(() => configureKernelIdentity(fixtureIdentity({ apps: [NOTES_APP, NOTES_APP] }))).toThrow(/repeats/);
    expect(() =>
      configureKernelIdentity(
        app({ roles: [{ name: "notes.user", label: "a" }, { name: "notes.user", label: "b" }] }),
      ),
    ).toThrow(/repeats a role name/);
    // Its scopes and roles carry the same prefix, so the name alone is what is refused.
    for (const name of ["Notes", "9notes", "no/tes"]) {
      expect(
        () => configureKernelIdentity(fixtureIdentity({ apps: [{ name, label: "Notes", scopes: [`${name}:read`], roles: [{ name: `${name}.user`, label: "a" }] }] })),
        name,
      ).toThrow(/apps\[0\]\.name must be a lowercase app name/);
    }
  });

  it("refuses a capability declared outside its app's scopes, side effects, roles or routes", () => {
    const send = { name: "send_note", title: "Send a note", action: "notes.send_note", requiredScope: "notes:write", sideEffects: ["write"], rest: { method: "POST", path: "/notes/send" } } as const;
    const declare = (...capabilities: object[]) => () =>
      configureKernelIdentity(fixtureIdentity({ apps: [{ ...NOTES_APP, capabilities } as unknown as KernelAppDefinition] }));
    const confirmation = { confirmer_role: "notes.user", on_confirm: "send_note" };
    expect(declare(send, { ...send, name: "ask_note", confirmation })).not.toThrow();
    expect(declare({ ...send, requiredScope: "kernel:grant.write" })).toThrow(/capabilities\[0\]\.requiredScope/);
    expect(declare({ ...send, sideEffects: ["reads"] })).toThrow(/capabilities\[0\]\.sideEffects must each be one of/);
    expect(declare({ ...send, sideEffects: [] })).toThrow(/capabilities\[0\]\.sideEffects names no side effect/);
    expect(declare(send, { ...send, name: "ask_note", confirmation: { ...confirmation, confirmer_role: "other.user" } })).toThrow(
      /capabilities\[1\]\.confirmation\.confirmer_role/,
    );
    expect(declare(send, { ...send, name: "ask_note", confirmation: { ...confirmation, on_confirm: "absent_note" } })).toThrow(
      /capabilities\[1\]\.confirmation\.on_confirm/,
    );
    const { rest: _unbound, ...unrouted } = send;
    expect(declare(unrouted, { ...send, name: "ask_note", confirmation })).toThrow(/capabilities\[1\]\.confirmation\.on_confirm/);
  });

  it("reports an app once when it defines more than one role", async () => {
    configureFixtureIdentity({
      apps: [{ ...NOTES_APP, roles: [{ name: "notes.user", label: "user" }, { name: "notes.admin", label: "admin" }] }],
    });
    const store = {
      listRoles: async () => [],
      findAppByName: async () => undefined,
      upsertApp: async (input: { name: string; audience: string; redirectUris: string[]; isAgentClient: boolean }) => ({
        ...input,
        id: input.name === "notes" ? "app_notes" : "app_kernel",
        createdAt: new Date("2026-10-20T12:00:00.000Z"),
      }),
      upsertRole: async () => undefined,
    } as unknown as GrantStore;
    const report = await reconcileRoles(store);
    // The kernel's two roles and the notes app's two: each app is named once.
    expect(report.apps).toEqual([
      { name: "kernel", id: "app_kernel", created: true },
      { name: "notes", id: "app_notes", created: true },
    ]);
    expect(report.roles.map((role) => role.name)).toEqual(["kernel.admin", "kernel.agent_sponsor", "notes.user", "notes.admin"]);
  });

  it("reports a run that moves an app's audience as a change, and a run that moves nothing as none", async () => {
    configureFixtureIdentity();
    const definitions = roleDefinitions();
    const report = async (audienceOf: (definition: (typeof definitions)[number]) => string) => {
      const held = new Map(
        definitions.map((definition) => [
          definition.app,
          { id: `app_${definition.app}`, name: definition.app, audience: audienceOf(definition), redirectUris: [], isAgentClient: false, createdAt: new Date(0) },
        ]),
      );
      const store = {
        listRoles: async () =>
          definitions.map((definition) => ({
            id: `rol_${definition.name}`,
            appId: `app_${definition.app}`,
            appName: definition.app,
            name: definition.name,
            defaultScopes: definition.scopes,
          })),
        findAppByName: async (name: string) => held.get(name),
        upsertApp: async (input: { name: string; audience: string }) => ({ ...held.get(input.name), ...input }),
        upsertRole: async () => undefined,
      } as unknown as GrantStore;
      return reconcileRoles(store, { definitions });
    };
    expect((await report((definition) => definition.audience)).noop).toBe(true);
    expect((await report(() => "https://moved.fixture.test")).noop).toBe(false);
  });

  it("refuses an automatic grant that is malformed, administers, or names a role the app lacks (AUTHZ-14), and keeps none by default", () => {
    const apps = [{ ...NOTES_APP, roles: [{ name: "notes.user", label: "user" }, { name: "notes.admin", label: "admin" }] }];
    const grant = {
      app: "notes",
      role: "notes.user",
      on: "first_sign_in",
      email_domains: ["acme.test"],
      reason: "Acme reads the notes.",
      decided_in: "docs/adr/0042-notes.md",
    };
    const declare = (automaticGrants: readonly unknown[]): void => configureKernelIdentity(fixtureIdentity({ apps, automaticGrants }));
    configureKernelIdentity(fixtureIdentity({ apps }));
    expect(kernelIdentity().automaticGrants).toEqual([]);
    declare([grant]);
    expect(kernelIdentity().automaticGrants).toEqual([grant]);
    expect(() => declare([{ ...grant, role: "notes.admin" }])).toThrow(/automaticGrants\[0\].*never confers administration/);
    expect(() => declare([{ ...grant, role: "notes.editor" }])).toThrow(/automaticGrants\[0\]\.role.*one of its app's roles/);
    expect(() => declare([{ ...grant, app: "tasks", role: "tasks.user" }])).toThrow(/automaticGrants\[0\]\.app.*one of the apps/);
    expect(() => declare([{ ...grant, email_domains: ["*.acme.test"] }])).toThrow(/automaticGrants\[0\].*email_domains/);
    expect(() => declare([{ ...grant, on: "token_mint" }])).toThrow(/automaticGrants\[0\]/);
    expect(() => declare([grant, grant])).toThrow(/automaticGrants\[1\].*repeats/);
  });

  it("refuses a role's scope list that is empty, repeats a scope or reaches past its app", () => {
    const roles = (scopes: readonly string[]): KernelIdentityConfig =>
      fixtureIdentity({ apps: [{ ...NOTES_APP, roles: [{ name: "notes.user", label: "user", scopes }] }] });
    expect(() => configureKernelIdentity(roles([]))).toThrow(/roles\[0\]\.scopes.*one scope at least/);
    expect(() => configureKernelIdentity(roles(["notes:read", "notes:read"]))).toThrow(/repeats a scope/);
    expect(() => configureKernelIdentity(roles(["kernel:audit.read"]))).toThrow(/the app's own scopes/);
    expect(() => configureKernelIdentity(roles(["notes:other"]))).toThrow(/the app's own scopes/);
  });

  it("gives each tier its own scopes: the narrower role's token leaves the rest out, both roles give the union", async () => {
    configureFixtureIdentity({
      apps: [
        {
          ...NOTES_APP,
          roles: [
            { name: "notes.member", label: "member", scopes: ["notes:read"] },
            { name: "notes.lead", label: "lead" },
          ],
        },
      ],
    });
    // A grant store in memory: role rows as the reconciler writes them, and a
    // person's scopes as the union of their roles' scopes, as Postgres's is.
    const apps = new Map<string, { id: string; name: string; audience: string }>();
    const roles: { id: string; appId: string; name: string; defaultScopes: readonly string[] }[] = [];
    const held: { userSubject: string; roleId: string }[] = [];
    const store = {
      listRoles: async () => [],
      findAppByName: async (name: string) => apps.get(name),
      upsertApp: async (input: { name: string; audience: string }) => {
        const app = { ...input, id: `app_${input.name}` };
        apps.set(input.name, app);
        return app;
      },
      upsertRole: async (role: (typeof roles)[number]) => void roles.push(role),
      listScopesForSubject: async (subject: string, appName: string) => {
        const appId = apps.get(appName)?.id;
        const ids = new Set(held.filter((grant) => grant.userSubject === subject).map((grant) => grant.roleId));
        return [...new Set(roles.filter((role) => role.appId === appId && ids.has(role.id)).flatMap((role) => role.defaultScopes))].sort();
      },
    } as unknown as GrantStore;
    const report = await reconcileRoles(store);
    expect(roles.map((role) => [role.name, role.defaultScopes])).toEqual([
      ["kernel.admin", ALL_KERNEL_SCOPES],
      ["kernel.agent_sponsor", KERNEL_AGENT_SPONSOR_SCOPES],
      ["notes.member", ["notes:read"]],
      ["notes.lead", NOTES_SCOPES],
    ]);
    const roleId = (name: string) => report.roles.find((role) => role.name === name)?.id ?? "";

    const signing = await fixtureSigningKey();
    const tokenScopes = async (subject: string) => {
      const { claims } = await mintToken({
        signingKey: signing.material,
        audience: APP_AUDIENCE,
        subject,
        principalType: "user",
        email: "person@fixture.test",
        issuer: ISSUER,
        scopes: await effectiveScopes(store, subject, "notes"),
        issuanceCeiling: [...NOTES_SCOPES],
      });
      return claims["scopes"];
    };
    held.push({ userSubject: "usr_member", roleId: roleId("notes.member") });
    expect(await tokenScopes("usr_member")).toEqual(["notes:read"]);
    held.push(
      { userSubject: "usr_both", roleId: roleId("notes.member") },
      { userSubject: "usr_both", roleId: roleId("notes.lead") },
    );
    expect(await tokenScopes("usr_both")).toEqual([...NOTES_SCOPES].sort());
  });

  it("gives a person holding only kernel.agent_sponsor the sponsor and request scopes and no administrator scope", async () => {
    configureFixtureIdentity();
    const apps = new Map<string, { id: string; name: string; audience: string }>();
    const roles: { id: string; appId: string; name: string; defaultScopes: readonly string[] }[] = [];
    const held: { userSubject: string; roleId: string }[] = [];
    const store = {
      listRoles: async () => [],
      findAppByName: async (name: string) => apps.get(name),
      upsertApp: async (input: { name: string; audience: string }) => {
        const app = { ...input, id: `app_${input.name}` };
        apps.set(input.name, app);
        return app;
      },
      upsertRole: async (role: (typeof roles)[number]) => void roles.push(role),
      listScopesForSubject: async (subject: string, appName: string) => {
        const appId = apps.get(appName)?.id;
        const ids = new Set(held.filter((grant) => grant.userSubject === subject).map((grant) => grant.roleId));
        return [...new Set(roles.filter((role) => role.appId === appId && ids.has(role.id)).flatMap((role) => role.defaultScopes))].sort();
      },
    } as unknown as GrantStore;
    const report = await reconcileRoles(store);
    expect(roles.filter((role) => role.name === KERNEL_AGENT_SPONSOR_ROLE).map((role) => role.defaultScopes)).toEqual([
      ["kernel:cloud_agents.sponsor", "kernel:agent_requests.create", "kernel:mandates.draft", "kernel:mandates.revoke", "kernel:mandates.read", "kernel:mandates.review"],
    ]);
    held.push({ userSubject: "usr_sponsor", roleId: report.roles.find((role) => role.name === KERNEL_AGENT_SPONSOR_ROLE)?.id ?? "" });
    const scopes = await effectiveScopes(store, "usr_sponsor", "kernel");
    expect(scopes).toEqual([
      "kernel:agent_requests.create",
      "kernel:cloud_agents.sponsor",
      "kernel:mandates.draft",
      "kernel:mandates.read",
      "kernel:mandates.review",
      "kernel:mandates.revoke",
    ]);
    const administrator = ALL_KERNEL_SCOPES.filter((scope) => !scopes.includes(scope));
    expect(administrator).toContain("kernel:cloud_agents.manage");
    expect(administrator).toContain("kernel:grant.write");
    expect(scopes.filter((scope) => scope.startsWith("kernel:"))).toHaveLength(6);
  });

  it("refuses a manifest resource that is no app's base_url or a path under one", () => {
    expect(() => resourcesOf({ ...MANIFEST, resources: [...MANIFEST.resources, "https://stray.test"] })).toThrow(
      /resources\[3\] is neither an app's base_url nor a path under one/,
    );
    // Another host that begins with an app's base_url is not under it.
    expect(() => resourcesOf({ ...MANIFEST, resources: [...MANIFEST.resources, `${APP_AUDIENCE}.evil.test`] })).toThrow(
      /resources\[3\] is neither/,
    );
  });

  it("takes a requested resource for the bound one only beneath it, on its origin", () => {
    const documents = `${APP_AUDIENCE}/documents`;
    configureFixtureIdentity({
      manifest: () => ({ ...MANIFEST, resources: [...MANIFEST.resources, documents] }),
    });
    expect(namesBoundResource(`${documents}/one`, documents)).toBe(true);
    for (const other of [
      `${documents}-private`,
      `${APP_AUDIENCE}/elsewhere`,
      `${documents}/one?as=admin`,
      `${documents}/one#top`,
      "https://other.fixture.test/documents/one",
      "http://app.fixture.test/documents/one",
      "documents/one",
    ]) {
      expect(namesBoundResource(other, documents), other).toBe(false);
    }
    // A listed audience is its own token.
    expect(namesBoundResource(AGENT_AUDIENCE, APP_AUDIENCE)).toBe(false);
  });

  it("gives a connector its app's own audience, and refuses one that names no listed pair", () => {
    // The agent path is listed first: the app's own row still answers.
    configureFixtureIdentity({ manifest: () => ({ ...MANIFEST, resources: [...MANIFEST.resources].reverse() }) });
    expect(connectorAudience({ name: "notes-connector", resource: "notes", audience: AGENT_AUDIENCE })).toBe(APP_AUDIENCE);
    expect(() => connectorAudience({ name: "notes-connector", resource: "notes", audience: `${APP_AUDIENCE}/absent` })).toThrow(
      /names no canonical resource/,
    );
    expect(() => connectorAudience({ name: "notes-connector", resource: "kernel", audience: AGENT_AUDIENCE })).toThrow(/names no canonical resource/);
  });

  it("lets only the approved connector target its agent surface", () => {
    configureFixtureIdentity();
    const row = (name: string, isAgentClient: boolean): ClientRow => ({
      id: `cli_${name}`,
      name,
      audience: APP_AUDIENCE,
      redirectUris: [],
      isAgentClient,
      clientSecretHash: undefined,
      clientSecretMac: undefined,
    });
    expect(() => assertMayTarget(row("notes-connector", true), AGENT_AUDIENCE)).not.toThrow();
    expect(() => assertMayTarget(row("notes-connector", true), APP_AUDIENCE)).toThrow(/may not request/);
    expect(() => assertMayTarget(row("notes", false), AGENT_AUDIENCE)).toThrow(/may not request/);
    const { connectors: _none, ...withoutConnectors } = fixtureIdentity();
    configureKernelIdentity(withoutConnectors);
    expect(() => assertMayTarget(row("notes-connector", true), AGENT_AUDIENCE)).toThrow(/may not request/);
  });
});

describe("sign-in through the identity-provider port", () => {
  it("refuses to build without an identity provider (IDN-10)", () => {
    expect(() => createSignIn({ users: memoryUsers(), provider: undefined })).toThrow(KernelConfigError);
    expect(() => createSignIn({ users: memoryUsers(), provider: undefined })).toThrow(/no identity provider/);
  });

  it("mints the subject on first sight of the stable subject and keeps it", async () => {
    const users = memoryUsers();
    const provider: ProviderTokenVerifier = async (token) => ({ idpSub: `t:${token}`, email: "chloe@example.com" });
    const signIn = createSignIn({ users, provider });
    const first = await signIn("oid-1");
    const again = await signIn("oid-1");
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ subject: first.subject, created: false });
    expect(first.subject).toMatch(/^usr_/);
    expect(users.rows).toHaveLength(1);
  });

  it("audits a refusal and refuses even when the audit fails", async () => {
    const refusal = { reason: "foreign_domain" as const, idpSub: "t:oid", emailDomain: "elsewhere.test", providerTokenId: undefined };
    const verify: ProviderTokenVerifier = async () => {
      throw new SignInRefused(refusal);
    };
    const seen: unknown[] = [];
    await expect(
      signInWithProviderToken({ verify, users: memoryUsers(), onRefused: async (r, cid) => void seen.push([r, cid]) }, "x", "cor_1"),
    ).rejects.toBeInstanceOf(SignInRefused);
    expect(seen).toEqual([[refusal, "cor_1"]]);
    const failing = signInWithProviderToken(
      {
        verify,
        users: memoryUsers(),
        onRefused: async () => {
          throw new Error("audit down");
        },
      },
      "x",
    );
    await expect(failing).rejects.toBeInstanceOf(SignInSessionFailed);
  });
});

describe("the protocol's live identifiers and departures", () => {
  const KEY = Buffer.alloc(32, 11);

  it("seals client-secret verifiers under neutral labels unless the composition passes its own", () => {
    configureFixtureIdentity();
    expect(kernelIdentity().clientSecretMacLabels).toEqual(DEFAULT_CLIENT_SECRET_MAC_LABELS);
    const neutral = createClientSecretMac({ current: KEY });
    const sealed = neutral.seal("secret", "hash");
    expect(sealed.split("$")[1]).toBe(clientSecretMacKeyId(KEY, DEFAULT_CLIENT_SECRET_MAC_LABELS));
    expect(neutral.verify("secret", "hash", sealed)).toBe(true);

    const own = { mac: "adopter.mac.v1", binding: "adopter.binding.v1", keyId: "adopter.key-id.v1" };
    configureFixtureIdentity({ clientSecretMacLabels: own });
    const adopter = createClientSecretMac({ current: KEY });
    expect(adopter.seal("secret", "hash").split("$")[1]).toBe(clientSecretMacKeyId(KEY, own));
    // A verifier sealed under other labels names a key this process does not hold: cannot judge.
    expect(adopter.verify("secret", "hash", sealed)).toBeUndefined();
  });

  it("refuses labels that are empty or not distinct", () => {
    expect(() => configureFixtureIdentity({ clientSecretMacLabels: { mac: "a", binding: "a", keyId: "b" } })).toThrow(
      /distinct/,
    );
    expect(() => configureFixtureIdentity({ clientSecretMacLabels: { mac: "", binding: "a", keyId: "b" } })).toThrow(
      /non-empty/,
    );
  });

  it("names its cookies neutrally unless the composition passes its own", () => {
    expect(cookieNames()).toEqual(DEFAULT_COOKIE_NAMES);
    expect(cookieNames({ session: "app_session", flow: "app_flow" })).toEqual({ session: "app_session", flow: "app_flow" });
    expect(() => cookieNames({ session: "a b" })).toThrow(/RFC 6265/);
    expect(() => cookieNames({ session: "same", flow: "same" })).toThrow(/different names/);
  });

  it("takes the consent-bounded token exchange and the accumulating consent unless the composition passes another value", () => {
    configureFixtureIdentity();
    expect(kernelIdentity()).toMatchObject({ subjectTokenExchange: "consent", consentStorage: "accumulate" });
    configureFixtureIdentity({ subjectTokenExchange: "client-grant", consentStorage: "replace" });
    expect(kernelIdentity()).toMatchObject({ subjectTokenExchange: "client-grant", consentStorage: "replace" });
    expect(() => configureFixtureIdentity({ subjectTokenExchange: "grant" as never })).toThrow(/subjectTokenExchange must be one of/);
    expect(() => configureFixtureIdentity({ consentStorage: "overwrite" as never })).toThrow(/consentStorage must be one of/);
  });

  it("issues the code from GET /authorize under a covering approval only when the composition allows it", () => {
    const request = { prompt: undefined } as AuthorizationRequest;
    const covering = { consentCovers: true, redirectRegistered: true } as ResolvedAuthorization;
    configureFixtureIdentity();
    expect(maySkipConsent(request, covering)).toBe(false);
    configureFixtureIdentity({ skipConsentWhenApproved: true });
    expect(maySkipConsent(request, covering)).toBe(true);
    expect(maySkipConsent({ ...request, prompt: "login consent" }, covering)).toBe(false);
    expect(maySkipConsent(request, { consentCovers: false } as ResolvedAuthorization)).toBe(false);
    expect(maySkipConsent(request, { ...covering, redirectRegistered: false })).toBe(false);
  });

  it("takes the /authorize windows the composition passes, defaulting to the package's", async () => {
    const taken: string[] = [];
    const limiter = {
      take: async ({ limit }: { limit: string }) => {
        taken.push(limit);
        return { allowed: true };
      },
    } as unknown as RateLimiter;
    const secret = Buffer.alloc(32, 9);
    const defaults = createAuthorizeLimits(limiter, secret);
    await defaults.admitCaller("192.0.2.1");
    await defaults.admitPerson("cli_1", "usr_1");
    const own = createAuthorizeLimits(limiter, secret, { callerLimit: "5/minute", personLimit: "7/minute" });
    await own.admitCaller(undefined);
    await own.admitPerson("cli_1", "usr_1");
    expect(taken).toEqual([AUTHORIZE_CALLER_LIMIT, AUTHORIZE_PERSON_LIMIT, "5/minute", "7/minute"]);
  });
});
