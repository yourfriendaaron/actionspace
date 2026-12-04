/**
 * An optional kernel area's pages are served only when the composition
 * declares it (`contracts/scope.md`): a composition that declares the core
 * areas alone serves no inbox, no mandate signing page, no displays or cloud
 * agents admin page and no navigation link to either, no sign-in return to
 * either, no device flow and no Screens on Authorization, and finishes no
 * step-up; one that declares every area serves them all, as before.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Registry, canonicalize, createMemorySecretStore, sha256Hex } from "@yourfriendaaron/capability";
import type { AuthzContext, RegisteredCapability, SecretStoreWriter } from "@yourfriendaaron/capability";
import { buildAuthzContext, captureLogger } from "@yourfriendaaron/capability/testing";
import { createStaticCredential } from "../src/adapters/static-credential/credential.js";
import { declareAuditCapabilities } from "../src/capabilities/audit/audit.js";
import { declareAuthorizationCapabilities } from "../src/capabilities/authorization/authorization.js";
import { declareClientCapabilities } from "../src/capabilities/clients/clients.js";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { declareFreezeCapability } from "../src/capabilities/freeze/freeze.js";
import { declareGrantCapabilities } from "../src/capabilities/grants/grants.js";
import { declarePrincipalCapabilities } from "../src/capabilities/principals/principals.js";
import { declareSessionCapabilities } from "../src/capabilities/sessions/sessions.js";
import { declareSpendCapability } from "../src/capabilities/spend/spend.js";
import { declareSpendPolicyCapabilities } from "../src/capabilities/spend-policy/spend-policy.js";
import { configureKernelComposition, resetKernelComposition } from "../src/composition.js";
import type { KernelCapabilityStores } from "../src/composition.js";
import type { KernelDatabase } from "../src/db-client.js";
import { kernelIdentity, resetKernelIdentity } from "../src/identity/policy.js";
import { ADMIN_PAGE_SCOPES } from "../src/identity/scopes.js";
import { authorizationApps } from "../src/domain/authorization.js";
import { KERNEL_LOG_EVENTS } from "../src/log-events.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { createKernelRuntime } from "../src/runtime.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import type { ProviderConfig } from "../src/surfaces/protocol-surface.js";
import { DEVICE_CODE_GRANT } from "../src/protocol/device.js";
import { createKernelApp } from "../src/surfaces/server.js";
import {
  ADMIN_AGENTS_PATH,
  ADMIN_AUTHORIZATION_PATH,
  ADMIN_DISPLAYS_PATH,
  ADMIN_MODEL_CREDENTIALS_PATH,
  ADMIN_SETTINGS_PATH,
  isAdminReturnPath,
  unservedAdminPages,
} from "../src/surfaces/admin-shell.js";
import { authorizationAdminApp } from "../src/surfaces/authorization-admin.js";
import { AUTHORIZATION_ACTIONS } from "../src/surfaces/authorization-page.js";
import { settingsAdminApp } from "../src/surfaces/settings-admin.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

const KEY = Buffer.alloc(32, 7);

/** A sign-in leg, so a mounted page answers a signed-out person with a sign-in redirect. */
const PROVIDER: ProviderConfig = {
  authorizeEndpoint: "https://idp.fixture.test/authorize",
  tokenEndpoint: "https://idp.fixture.test/token",
  clientId: "fixture-client",
  clientSecret: "fixture-client-secret",
  redirectUri: `${ISSUER}/authorize/callback`,
  scopes: ["openid"],
};

/** The core areas alone: no displays, agents, agent ledger, inbox, mandates or model credentials. */
function declareCore(stores: KernelCapabilityStores, registry: Registry): void {
  declareAuditCapabilities({}, registry);
  declareGrantCapabilities({}, registry);
  declareAuthorizationCapabilities({}, registry);
  declareClientCapabilities(stores.clientSecretMac, registry);
  declarePrincipalCapabilities(stores.clientSecretMac, registry);
  declareFreezeCapability(stores.freeze, registry);
  declareSpendCapability(registry);
  declareSpendPolicyCapabilities({}, registry);
  declareSessionCapabilities({}, registry);
}

/** Never reached: building the runtime and answering these routes reads no row. */
const NO_DATABASE = {
  query: () => Promise.reject(new Error("the runtime read the database")),
} as unknown as KernelDatabase;

type Declare = (stores: KernelCapabilityStores, registry: Registry) => void;

const stores = (): KernelCapabilityStores => ({ freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: KEY }) });

const declareAll: Declare = (stores, registry) => declareKernelCapabilities(stores, registry);

/** `provider` false builds a kernel with no sign-in leg, whose pages answer a signed-out person with their own frame. */
async function runtimeDeclaring(declare: Declare, provider = true, secretStore?: () => SecretStoreWriter) {
  configureFixtureIdentity();
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  const scratch = new Registry();
  declare(stores(), scratch);
  const digest = (await sha256Hex(canonicalize(scratch.serialize()))).slice(0, 12);
  configureKernelComposition({
    buildStamp: () => `a1b2c3d4.0f1e2d3c4b5a.${digest}`,
    signingKeyEncryptionKey: () => KEY,
    protocolStateSecret: () => KEY,
    clientSecretMacKeys: () => ({ current: KEY, previous: undefined }),
    trustedProxyHops: 0,
    database: () => ({ url: "postgresql://fixture:fixture@127.0.0.1:9/kernel", credential: createStaticCredential() }),
    capabilities: { registry: new Registry(), declare },
    ...(secretStore === undefined ? {} : { secretStore }),
  });
  return createKernelRuntime({
    db: NO_DATABASE,
    ...(provider ? { provider: PROVIDER } : {}),
    logger: { internal: () => undefined } as never,
  });
}

afterEach(() => {
  resetKernelComposition();
  resetKernelSurfaces();
  resetKernelIdentity();
});

/** An admin page's frame over a registry `declare` fills, signed in as an administrator, whose navigation links every page that kernel serves. */
async function frame(declare: Declare): Promise<string> {
  const page = await authorizationOver(declare).app.request(`${ISSUER}${ADMIN_AUTHORIZATION_PATH}`);
  expect(page.status).toBe(200);
  return page.text();
}

/** The settings page, the gear's, over a registry `declare` fills, signed in as an administrator: it holds the model credentials link. */
async function settings(declare: Declare): Promise<string> {
  const page = await authorizationOver(declare, settingsAdminApp).app.request(`${ISSUER}${ADMIN_SETTINGS_PATH}`);
  expect(page.status).toBe(200);
  return page.text();
}

/** The Authorization page over a registry `declare` fills, signed in as an administrator, every read scripted. */
function authorizationOver(declare: Declare, mount: typeof authorizationAdminApp = authorizationAdminApp) {
  configureFixtureIdentity();
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  const registry = new Registry();
  declare(stores(), registry);
  const log = captureLogger({ events: KERNEL_LOG_EVENTS });
  const app = mount({
    registry,
    invoke: (async (capability: RegisteredCapability) => {
      switch (capability.name) {
        case "list_authorization":
          return { apps: authorizationApps(kernelIdentity().apps), people: [], invited: [], waiting: [], removed: [] };
        case "list_displays":
          return { items: [], total_items: 0 };
        case "read_audit_feed":
          return { items: [] };
        default:
          throw new Error(`unscripted ${capability.name}`);
      }
    }) as never,
    authenticate: async () =>
      buildAuthzContext({
        principal: { sub: "usr_admin", type: "user" },
        acting_for: { sub: "usr_admin", type: "user" },
        roles: ["kernel.admin"],
        scopes: [...ADMIN_PAGE_SCOPES],
        claims: "fresh",
        token: { jti: "jti-admin", iss: ISSUER, aud: ISSUER, exp: 4102444800 },
      }) as unknown as AuthzContext,
    origin: ISSUER,
    today: () => "2026-11-08",
    typeBaseUri: "https://errors.fixture.test",
    newCorrelationId: () => "cor_authorization",
    newRequestId: () => "req_authorization",
    logger: log,
    unservedPages: unservedAdminPages(registry),
  });
  return { app, log };
}

describe("an optional kernel area (contracts/scope.md)", () => {
  it("serves no inbox, signing, displays, cloud agents or model credentials page, nav link or step-up when the composition declares the core alone", async () => {
    const runtime = await runtimeDeclaring(declareCore);
    expect(runtime.inbox).toBeUndefined();
    expect(runtime.mandates).toBeUndefined();
    expect(runtime.protocol.onStepUp).toBeUndefined();
    const app = createKernelApp(runtime);
    expect((await app.request(`${ISSUER}/inbox`)).status).toBe(404);
    expect((await app.request(`${ISSUER}/mandates/mdt_01JC0000000000000000000000/sign`)).status).toBe(404);
    expect((await app.request(`${ISSUER}${ADMIN_DISPLAYS_PATH}`)).status).toBe(404);
    expect((await app.request(`${ISSUER}${ADMIN_AGENTS_PATH}`)).status).toBe(404);
    expect((await app.request(`${ISSUER}${ADMIN_MODEL_CREDENTIALS_PATH}`)).status).toBe(404);
    expect((await app.request(`${ISSUER}${ADMIN_MODEL_CREDENTIALS_PATH}/rotate`, { method: "POST" })).status).toBe(404);
    const html = await frame(declareCore);
    expect(html).toContain(`href="${ADMIN_AUTHORIZATION_PATH}"`);
    expect(html).not.toContain(`href="${ADMIN_DISPLAYS_PATH}"`);
    expect(html).not.toContain(`href="${ADMIN_AGENTS_PATH}"`);
    expect(await settings(declareCore)).not.toContain(`href="${ADMIN_MODEL_CREDENTIALS_PATH}"`);
    // An unserved page is never a sign-in return target.
    const unserved = runtime.protocol.unservedAdminPages ?? new Set();
    expect(isAdminReturnPath(ADMIN_DISPLAYS_PATH, unserved)).toBe(false);
    expect(isAdminReturnPath(ADMIN_AGENTS_PATH, unserved)).toBe(false);
    expect(isAdminReturnPath(ADMIN_MODEL_CREDENTIALS_PATH, unserved)).toBe(false);
    expect(isAdminReturnPath(ADMIN_AUTHORIZATION_PATH, unserved)).toBe(true);
  });

  it("serves every page and nav link and finishes a step-up when the composition declares every area", async () => {
    const runtime = await runtimeDeclaring(declareAll);
    expect(runtime.inbox).toBeDefined();
    expect(runtime.mandates).toBeDefined();
    expect(runtime.protocol.onStepUp).toBeTypeOf("function");
    const app = createKernelApp(runtime);
    // Signed out: each page sends the person to sign in.
    expect((await app.request(`${ISSUER}/inbox`)).status).toBe(302);
    expect((await app.request(`${ISSUER}/mandates/mdt_01JC0000000000000000000000/sign`)).status).toBe(302);
    expect((await app.request(`${ISSUER}${ADMIN_DISPLAYS_PATH}`)).status).toBe(302);
    expect((await app.request(`${ISSUER}${ADMIN_AGENTS_PATH}`)).status).toBe(302);
    expect((await app.request(`${ISSUER}${ADMIN_MODEL_CREDENTIALS_PATH}`)).status).toBe(302);
    expect(isAdminReturnPath(ADMIN_DISPLAYS_PATH, runtime.protocol.unservedAdminPages ?? new Set())).toBe(true);
    expect(isAdminReturnPath(ADMIN_AGENTS_PATH, runtime.protocol.unservedAdminPages ?? new Set())).toBe(true);
    resetKernelComposition();
    resetKernelSurfaces();
    resetKernelIdentity();
    const html = await frame(declareAll);
    expect(html).toContain(`href="${ADMIN_DISPLAYS_PATH}"`);
    expect(html).toContain(`href="${ADMIN_AGENTS_PATH}"`);
    expect(html).not.toContain(`href="${ADMIN_MODEL_CREDENTIALS_PATH}"`);
    expect(await settings(declareAll)).toContain(`href="${ADMIN_MODEL_CREDENTIALS_PATH}"`);
  });

  it("serves the device flow only when the composition declares displays", async () => {
    for (const [declare, served] of [
      [declareCore, false],
      [declareAll, true],
    ] as const) {
      const app = createKernelApp(await runtimeDeclaring(declare));
      const metadata = (await (await app.request(`${ISSUER}/.well-known/oauth-authorization-server`)).json()) as {
        device_authorization_endpoint?: string;
        grant_types_supported: string[];
      };
      expect(metadata.device_authorization_endpoint !== undefined).toBe(served);
      expect(metadata.grant_types_supported.includes(DEVICE_CODE_GRANT)).toBe(served);
      const form = (body: Record<string, string>) => ({
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body).toString(),
      });
      const started = await app.request(`${ISSUER}/device_authorization`, form({ client_id: "cli_display" }));
      expect(started.status === 404).toBe(!served);
      const token = await app.request(`${ISSUER}/token`, form({ grant_type: DEVICE_CODE_GRANT, device_code: "code", client_id: "cli_display" }));
      expect(((await token.json()) as { error?: string }).error === "unsupported_grant_type").toBe(!served);
      resetKernelComposition();
      resetKernelSurfaces();
      resetKernelIdentity();
    }
  });

  it("leaves Screens off Authorization, and answers a screen change as an unknown path, when the composition declares no displays", async () => {
    for (const [declare, served] of [
      [declareCore, false],
      [declareAll, true],
    ] as const) {
      const { app, log } = authorizationOver(declare);
      const page = await app.request(`${ISSUER}${ADMIN_AUTHORIZATION_PATH}`);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("People and apps");
      expect(html.includes("No screens: enroll one on the Displays page")).toBe(served);
      expect(html).not.toContain("The screens could not be read just now");
      expect(log.events("admin_page_failed")).toHaveLength(0);
      const postTo = async (path: string) => {
        const answer = await app.request(`${ISSUER}${path}`, {
          method: "POST",
          headers: { origin: ISSUER, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ display_id: "dsp_unknown", role: "notes.user", revision: "r" }).toString(),
        });
        return `${answer.status} ${await answer.text()}`;
      };
      const unknownAction = await postTo(`${ADMIN_AUTHORIZATION_PATH}/no-such-action`);
      expect(unknownAction.startsWith("404 ")).toBe(true);
      for (const action of [AUTHORIZATION_ACTIONS.grantScreen, AUTHORIZATION_ACTIONS.removeScreen]) {
        expect((await postTo(action)) === unknownAction).toBe(!served);
      }
      resetKernelSurfaces();
      resetKernelIdentity();
    }
  });

  // The bug it catches: the runtime dropping the composition's secret store, so a kernel that composed one lists nothing and refuses every rotation.
  it("hands the composition's secret store to the model credentials area when it builds the runtime", async () => {
    const store = createMemorySecretStore([{ name: "model-provider", label: "Model provider key" }]);
    let handed: KernelCapabilityStores["secretStore"];
    const declare: Declare = (given, registry) => {
      handed = given.secretStore;
      declareKernelCapabilities(given, registry);
    };
    await runtimeDeclaring(declare, true, () => store);
    expect(handed).toBe(store);
  });
});
