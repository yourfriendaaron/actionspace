/**
 * The kernel's admin page routes and the session authenticate they share: an
 * unauthenticated GET answers 401, an authenticated one renders the page
 * without caching it, an incomplete form answers 400, a session the pipeline
 * may not use is refused 403, `createSessionAuthenticate` refuses a
 * missing, malformed or expired session cookie, and a refused session writes
 * one `auth_failed` while a missing one writes none (`OBS-05b`).
 */

import { Forbidden, InvalidInput, InvalidToken, Registry } from "@yourfriendaaron/capability";
import type { AuthzContext, Logger, RegisteredCapability } from "@yourfriendaaron/capability";
import { buildAuthzContext, captureLogger } from "@yourfriendaaron/capability/testing";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import type { KernelAppDefinition } from "../src/identity/app-definition.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { ADMIN_PAGE_SCOPES, KERNEL_AGENT_SPONSOR_SCOPES, KERNEL_SCOPES } from "../src/identity/scopes.js";
import { KERNEL_LOG_EVENTS, createKernelLogger } from "../src/log-events.js";
import { signState } from "../src/protocol/oauth.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { ADMIN_AUDIT_PATH, ADMIN_HOME_PATH, ADMIN_RETURN_PATHS } from "../src/surfaces/admin-shell.js";
import { authorizationAdminApp } from "../src/surfaces/authorization-admin.js";
import { settingsAdminApp } from "../src/surfaces/settings-admin.js";
import { AUTHORIZATION_ACTIONS, AUTHORIZATION_PAGE_PATH, personPath } from "../src/surfaces/authorization-page.js";
import { displaysAdminApp } from "../src/surfaces/displays-admin.js";
import { DISPLAYS_PAGE_ACTIONS, DISPLAYS_PAGE_PATH } from "../src/surfaces/displays-page.js";
import { adminAuditApp } from "../src/surfaces/admin-audit.js";
import { auditPage } from "../src/surfaces/audit-page.js";
import type { AuditFilters } from "../src/surfaces/audit-page.js";
import { adminHomeApp } from "../src/surfaces/admin-home.js";
import { freezeAdminApp } from "../src/surfaces/freeze-admin.js";
import { agentRegistryApp } from "../src/surfaces/agent-registry.js";
import { AGENT_REGISTRY_PAGE_ACTIONS, AGENT_REGISTRY_PAGE_PATH } from "../src/surfaces/agent-registry-page.js";
import { FREEZE_PAGE_ACTIONS, FREEZE_PAGE_PATH } from "../src/surfaces/freeze-page.js";
import { sessionCookieName } from "../src/surfaces/protocol-surface.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import { createSessionAuthenticate, spendAdminApp } from "../src/surfaces/spend-admin.js";
import { SPEND_PAGE_ACTIONS, SPEND_PAGE_PATH } from "../src/surfaces/spend-page.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, MANIFEST, NOTES_APP, configureFixtureIdentity } from "./identity-fixture.js";

const TODAY = "2026-10-21";
const NOW = new Date("2026-10-21T12:00:00.000Z");
const STATE_SECRET = Buffer.alloc(32, 9);

/** The notes app with a capability and a spend policy, so every page has something to show. */
const NOTES_WITH_PAGES: KernelAppDefinition = {
  ...NOTES_APP,
  capabilities: [{ name: "write_note", title: "Write a note", action: "notes.write_note" }],
  spendPolicy: true,
};

function adminContext(): AuthzContext {
  return buildAuthzContext({
    principal: { sub: "usr_admin", type: "user" },
    acting_for: { sub: "usr_admin", type: "user" },
    roles: ["kernel.admin"],
    scopes: [...ADMIN_PAGE_SCOPES],
    claims: "fresh",
    token: { jti: "jti-admin", iss: ISSUER, aud: ISSUER, exp: Math.floor(NOW.getTime() / 1000) + 300 },
  }) as unknown as AuthzContext;
}

type Invoke = (capability: RegisteredCapability, input: unknown, ctx: AuthzContext, meta: unknown) => Promise<unknown>;
type Authenticate = (c: unknown, correlationId: string) => Promise<AuthzContext>;

/** What each page's reads answer: empty lists the pages render without a row. */
function invokeOk(): Invoke {
  return (async (capability: RegisteredCapability) => {
    switch (capability.name) {
      case "list_authorization":
        return { apps: [], people: [], invited: [], waiting: [], removed: [] };
      case "read_audit_feed":
        return { rows: [] };
      case "read_audit_filters":
        return { people: [], services: [], apps: [] };
      case "read_background_counts":
        return { day: TODAY, jobs: [] };
      case "read_spend_policy":
        return { revision: 0, defaults: [], sync: [], users: [] };
      case "read_budget_spend":
        return { by_app: [], by_owner_bucket: [], by_actor: [], principals: [] };
      case "list_frozen_capabilities":
        return { frozen: [], freezable: [] };
      case "list_service_principals":
        return { principals: [] };
      case "list_displays":
        return { items: [], page: 1, page_size: 50, total_items: 0 };
      case "list_cloud_agents":
        return { agents: [], people: [] };
      case "pause_all_cloud_agents":
        throw new InvalidInput([{ path: "reason", code: "too_small", message: "Give a reason." }]);
      case "freeze_capability":
        throw new InvalidInput([{ path: "capability", code: "required", message: "Give a capability." }]);
      case "enroll_display":
        throw new InvalidInput([{ path: "name", code: "required", message: "Give a name." }]);
      default:
        throw new Error(`unexpected ${capability.name}`);
    }
  }) as Invoke;
}

/** Every capability refuses: the pipeline lost the admin scope. */
const invokeForbidden: Invoke = async () => {
  throw new Forbidden("missing_scope", "The caller lacks the admin scope.");
};

const rejectsSession: Authenticate = async () => {
  throw new InvalidToken();
};

/** The kernel's own registry, so each capability carries the scope it requires. */
function kernelRegistry(): Registry {
  const registry = new Registry();
  declareKernelCapabilities(
    { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32) }) },
    registry,
  );
  return registry;
}

function dependencies(authenticate: Authenticate, invoke: Invoke) {
  return {
    registry: kernelRegistry(),
    invoke: invoke as never,
    authenticate,
    origin: ISSUER,
    today: () => TODAY,
    typeBaseUri: "https://errors.fixture.test",
    newCorrelationId: () => "cor_admin",
    newRequestId: () => "req_admin",
    logger: createKernelLogger({ write: () => undefined }),
  };
}

function apps(authenticate: Authenticate, invoke: Invoke): Record<string, Hono> {
  const base = dependencies(authenticate, invoke);
  return {
    authorization: authorizationAdminApp({ ...base, inviteEmailDomain: () => "fixture.test" }),
    displays: displaysAdminApp(base),
    spend: spendAdminApp(base),
    freeze: freezeAdminApp(base),
    agents: agentRegistryApp(base),
    home: adminHomeApp(base),
    audit: adminAuditApp(base),
    settings: settingsAdminApp(base),
  };
}

const GET_PATHS: Record<string, string> = {
  authorization: AUTHORIZATION_PAGE_PATH,
  displays: DISPLAYS_PAGE_PATH,
  spend: SPEND_PAGE_PATH,
  freeze: FREEZE_PAGE_PATH,
  agents: AGENT_REGISTRY_PAGE_PATH,
  home: ADMIN_HOME_PATH,
  audit: ADMIN_AUDIT_PATH,
  settings: "/admin/settings",
};

async function get(app: Hono, path: string): Promise<Response> {
  return await app.request(new URL(path, ISSUER).toString());
}

async function post(app: Hono, path: string, fields: Record<string, string> = {}): Promise<Response> {
  return await app.request(new URL(path, ISSUER).toString(), {
    method: "POST",
    headers: { origin: ISSUER, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

beforeEach(() => {
  configureFixtureIdentity({ apps: [NOTES_WITH_PAGES] });
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
});

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("an admin page's GET", () => {
  it("answers 401 to a request with no session, for every page", async () => {
    const pages = apps(rejectsSession, invokeOk());
    for (const [name, path] of Object.entries(GET_PATHS)) {
      const response = await get(pages[name] as Hono, path);
      expect(response.status, name).toBe(401);
    }
  });

  it("answers 200 with private, no-store to an authenticated request, for every page", async () => {
    const pages = apps(async () => adminContext(), invokeOk());
    for (const [name, path] of Object.entries(GET_PATHS)) {
      const response = await get(pages[name] as Hono, path);
      expect(response.status, name).toBe(200);
      expect(response.headers.get("cache-control"), name).toBe("private, no-store");
    }
  });

  it("gives the spend page's Clear override button an accessible name that begins with its visible text (WCAG 2.5.3)", async () => {
    const base = invokeOk();
    const invoke = (async (capability: RegisteredCapability, ...rest: [unknown, AuthzContext, unknown]) =>
      capability.name === "read_spend_policy"
        ? {
            revision: 3,
            defaults: [],
            sync: [],
            users: [
              {
                subject: "usr_ada",
                email: "ada@fixture.test",
                display_name: "Ada Lovelace",
                apps: [],
                effective: [{ bucket: "chat", currency: "USD", amount: "5.00", source: "override" }],
              },
            ],
          }
        : await base(capability, ...rest)) as Invoke;
    const html = await (await get(apps(async () => adminContext(), invoke).spend as Hono, SPEND_PAGE_PATH)).text();
    const buttons = [...html.matchAll(/<button[^>]*aria-label="([^"]*)"[^>]*>([\s\S]*?)<\/button>/g)];
    const clear = buttons.find(([, , text]) => text?.replace(/<[^>]+>/g, "").trim() === "Clear override");
    expect(clear?.[1]).toBe("Clear override for Ada Lovelace (Chat)");
  });

  it("carries the environment marker on every page when the manifest names a local environment", async () => {
    configureFixtureIdentity({
      apps: [NOTES_WITH_PAGES],
      manifest: () => ({ ...MANIFEST, environment: "local" }),
    });
    const pages = apps(async () => adminContext(), invokeOk());
    for (const [name, path] of Object.entries(GET_PATHS)) {
      const response = await get(pages[name] as Hono, path);
      expect(await response.text(), name).toContain("Local environment");
    }
  });
});

describe("the settings page (as-lvpq.2)", () => {
  it("puts You first, holding the theme choice, which returns to the page, then the product's section linking to model credentials", async () => {
    const response = await get(apps(async () => adminContext(), invokeOk()).settings as Hono, "/admin/settings");
    expect(response.status).toBe(200);
    const html = await response.text();
    const headings = [...html.matchAll(/<h\d[^>]*>([^<]+)<\/h\d>/g)].map(([, text]) => text);
    expect(headings).toEqual(["Settings", "You", "Fixture OS"]);
    expect(html).toMatch(/<a[^>]*href="\/admin\/model-credentials"[^>]*>Model credentials<\/a>/);
    const main = html.slice(html.indexOf("<main"));
    const form = /<form[^>]*action="\/admin\/theme"[^>]*>(<input[^>]*>)/.exec(main);
    expect(form?.[0]).toContain('method="post"');
    expect(form?.[1]).toBe('<input type="hidden" name="return" value="/admin/settings"/>');
    expect(main).toMatch(/<legend[^>]*>Theme<\/legend>/);
    // With no choice made, Match device is the pressed one.
    const pressed = [...main.matchAll(/<button[^>]*aria-pressed="true"[^>]*>([^<]+)<\/button>/g)].map(([, label]) => label);
    expect(pressed).toEqual(["Match device"]);
    // No tab is current on the page the gear opens.
    expect(html).not.toContain('aria-current="page"');
    // A completed sign-in may return here.
    expect(ADMIN_RETURN_PATHS).toContain("/admin/settings");
  });

  it("leaves the product's section out for a person whose token holds neither model credential scope", async () => {
    const reader = async () => {
      const ctx = adminContext();
      return { ...ctx, scopes: ctx.scopes.filter((scope) => !scope.startsWith("kernel:model_credential.")) } as AuthzContext;
    };
    const html = await (await get(apps(reader, invokeOk()).settings as Hono, "/admin/settings")).text();
    expect([...html.matchAll(/<h\d[^>]*>([^<]+)<\/h\d>/g)].map(([, text]) => text)).toEqual(["Settings", "You"]);
    expect(html).not.toContain('href="/admin/model-credentials"');
  });

  it("shows no link to a person who holds the write scope alone: the page's GET needs the read scope, so they would land on its 403", async () => {
    const writer = async () => {
      const ctx = adminContext();
      const kept = ctx.scopes.filter((scope) => !scope.startsWith("kernel:model_credential."));
      return { ...ctx, scopes: [...kept, KERNEL_SCOPES.MODEL_CREDENTIAL_WRITE] } as AuthzContext;
    };
    const response = await get(apps(writer, invokeOk()).settings as Hono, "/admin/settings");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect([...html.matchAll(/<h\d[^>]*>([^<]+)<\/h\d>/g)].map(([, text]) => text)).toEqual(["Settings", "You"]);
    expect(html).not.toContain('href="/admin/model-credentials"');
    // The read scope alone is what shows the link.
    const readOnly = async () => {
      const ctx = adminContext();
      const kept = ctx.scopes.filter((scope) => !scope.startsWith("kernel:model_credential."));
      return { ...ctx, scopes: [...kept, KERNEL_SCOPES.MODEL_CREDENTIAL_READ] } as AuthzContext;
    };
    const linked = await (await get(apps(readOnly, invokeOk()).settings as Hono, "/admin/settings")).text();
    expect(linked).toMatch(/<a[^>]*href="\/admin\/model-credentials"[^>]*>Model credentials<\/a>/);
  });

  it("refuses a person without the admin grant exactly as admin home refuses them", async () => {
    const pages = apps(async () => adminContext(), invokeForbidden);
    const home = await get(pages.home as Hono, ADMIN_HOME_PATH);
    const settings = await get(pages.settings as Hono, "/admin/settings");
    expect([home.status, settings.status]).toEqual([403, 403]);
    const denied = "The admin pages are for kernel administrators. An administrator can grant access.";
    expect(await home.text()).toContain(denied);
    const html = await settings.text();
    expect(html).toContain(denied);
    expect(html.slice(html.indexOf("<main"))).not.toContain('action="/admin/theme"');
  });
});

describe("an admin page's POST", () => {
  it("answers 400 to an incomplete form where the page checks it before the capability", async () => {
    const pages = apps(async () => adminContext(), invokeOk());
    expect((await post(pages.authorization as Hono, AUTHORIZATION_ACTIONS.set)).status).toBe(400);
    expect((await post(pages.spend as Hono, SPEND_PAGE_ACTIONS.default)).status).toBe(400);
    // The displays page reads no revision of its own: an empty form reaches the
    // capability, whose `invalid_input` the platform answers 422.
    expect((await post(pages.displays as Hono, DISPLAYS_PAGE_ACTIONS.enroll)).status).toBe(422);
    // The kill switch page reads no revision of its own: an empty form reaches
    // the capability, whose `invalid_input` the platform answers 422.
    expect((await post(pages.freeze as Hono, FREEZE_PAGE_ACTIONS.freeze)).status).toBe(422);
    // A pause-all with no reason reaches the capability, which refuses it 422.
    expect((await post(pages.agents as Hono, AGENT_REGISTRY_PAGE_ACTIONS.pauseAll)).status).toBe(422);
  });

  it("answers 403 to a session the pipeline refuses for lack of the admin scope", async () => {
    const pages = apps(async () => adminContext(), invokeForbidden);
    expect((await post(pages.authorization as Hono, AUTHORIZATION_ACTIONS.set)).status).toBe(403);
    expect((await post(pages.spend as Hono, SPEND_PAGE_ACTIONS.default, { expected_revision: "0" })).status).toBe(403);
    expect((await post(pages.freeze as Hono, FREEZE_PAGE_ACTIONS.suspendAll)).status).toBe(403);
    expect((await post(pages.displays as Hono, DISPLAYS_PAGE_ACTIONS.enroll)).status).toBe(403);
    expect((await post(pages.agents as Hono, AGENT_REGISTRY_PAGE_ACTIONS.pauseAll, { reason: "Incident" })).status).toBe(403);
  });
});

describe("a signed-in person without the admin grant (as-o2fa)", () => {
  /**
   * The people without the admin grant: one with no kernel role, and a sponsor,
   * whose role carries a scope one admin change (a resume) requires but none
   * of the pages' reads.
   */
  const PEOPLE: [string, readonly string[]][] = [
    ["no kernel role", []],
    ["the sponsor role", KERNEL_AGENT_SPONSOR_SCOPES],
  ];

  function nonAdminContext(scopes: readonly string[]): AuthzContext {
    return buildAuthzContext({
      principal: { sub: "usr_member", type: "user" },
      acting_for: { sub: "usr_member", type: "user" },
      roles: [],
      scopes: [...scopes],
      claims: "fresh",
      token: { jti: "jti-member", iss: ISSUER, aud: ISSUER, exp: Math.floor(NOW.getTime() / 1000) + 300 },
    }) as unknown as AuthzContext;
  }

  /** The pipeline as it answers that person: every call refused for its scope, each one recorded. */
  function refusing(scopes: readonly string[] = []) {
    const calls: string[] = [];
    const invoke = (async (capability: RegisteredCapability) => {
      calls.push(capability.name);
      throw new Forbidden("missing_scope", "The caller lacks this capability.");
    }) as Invoke;
    return { pages: apps(async () => nonAdminContext(scopes), invoke), calls };
  }

  /** The bare refusal: its title, its one form (Sign out), and nothing that names an admin area. */
  function expectBareNoAccess(html: string, route: string): void {
    expect(html, route).toContain("<title>You do not have access</title>");
    expect([...html.matchAll(/<form[^>]*>/g)].map(([form]) => form), route).toEqual(['<form action="/sign-out" method="post">']);
    expect(html, route).not.toMatch(/<a\s/);
    expect(html, route).not.toContain("<nav");
    for (const area of ["Authorization", "Spend", "Displays", "Audit", "Kill switch", "Cloud agents", "Settings"]) {
      expect(html, `${route} names ${area}`).not.toContain(area);
    }
  }

  // The displays page hides itself from a person who operates no display: 404, as before.
  const HIDDEN = new Set(["displays"]);

  it.each(PEOPLE)("answers every admin page's GET from a person with %s with the bare refusal, 403, after the pipeline refused the one read", async (_who, scopes) => {
    const paths: [string, string][] = [...Object.entries(GET_PATHS), ["authorization", personPath("usr_admin")]];
    for (const [name, path] of paths) {
      const { pages, calls } = refusing(scopes);
      const response = await get(pages[name] as Hono, path);
      if (HIDDEN.has(name)) {
        expect(response.status, path).toBe(404);
        continue;
      }
      expect(response.status, path).toBe(403);
      expect(response.headers.get("cache-control"), path).toBe("private, no-store");
      expectBareNoAccess(await response.text(), path);
      expect(calls, path).toHaveLength(1);
    }
  });

  it.each(PEOPLE)("answers every admin POST from a person with %s with the same refusal before reading its form, the invite with an empty or unknown role included", async (_who, scopes) => {
    const actions: [string, Record<string, string>][] = [
      ["authorization", AUTHORIZATION_ACTIONS],
      ["spend", SPEND_PAGE_ACTIONS],
      ["freeze", FREEZE_PAGE_ACTIONS],
      ["agents", AGENT_REGISTRY_PAGE_ACTIONS],
      ["displays", DISPLAYS_PAGE_ACTIONS],
    ];
    const forms: Record<string, string>[] = [{}, { email: "ada@fixture.test", role: "" }, { email: "ada@fixture.test", role: "nobody.tier" }];
    for (const [name, routes] of actions) {
      for (const path of Object.values(routes)) {
        for (const form of forms) {
          const { pages, calls } = refusing(scopes);
          const response = await post(pages[name] as Hono, path, form);
          if (HIDDEN.has(name)) {
            expect(response.status, path).toBe(404);
            continue;
          }
          expect(response.status, `${path} ${JSON.stringify(form)}`).toBe(403);
          expectBareNoAccess(await response.text(), path);
          expect(calls, path).toHaveLength(1);
        }
      }
    }
  });

  it("answers a cross-site form with a bare refusal that names no admin area, before reading the session", async () => {
    const { pages, calls } = refusing();
    const response = await (pages.authorization as Hono).request(new URL(AUTHORIZATION_ACTIONS.invite, ISSUER).toString(), {
      method: "POST",
      headers: { origin: "https://elsewhere.fixture.test", "content-type": "application/x-www-form-urlencoded" },
      body: "role=",
    });
    expect(response.status).toBe(403);
    const html = await response.text();
    expect(html).toContain("<title>Request refused</title>");
    expect(html).not.toContain("<nav");
    expect(html).not.toContain("Authorization");
    expect(calls).toEqual([]);
  });
});

describe("the cloud agents page (as-cxl.8)", () => {
  const SPONSOR = "usr_01K9SP0NS0R0000000000000";
  const REGISTRY = {
    agents: [
      {
        agent_id: "agt_01K9AGENTA0000000000000000",
        name: "Grant watcher",
        app: "notes",
        sponsor_sub: SPONSOR,
        lifecycle: "active",
        paused: false,
        version: "1.2.0",
        definition_hash: "a".repeat(64),
        spend_today: [{ currency: "USD", settled_micro: 1_234_567 }],
      },
      {
        agent_id: "agt_01K9AGENTB0000000000000000",
        name: "Note tidier",
        app: "notes",
        sponsor_sub: SPONSOR,
        lifecycle: "active",
        paused: true,
        pause_reason: "paused",
        version: "2.0.0",
        definition_hash: "b".repeat(64),
        spend_today: [],
      },
    ],
    people: [{ sub: SPONSOR, label: "Sasha Sponsor" }],
  };

  function recording() {
    const calls: { name: string; input: unknown }[] = [];
    const invoke = (async (capability: RegisteredCapability, input: unknown) => {
      calls.push({ name: capability.name, input });
      if (capability.name === "list_cloud_agents") return REGISTRY;
      return capability.name === "pause_all_cloud_agents" ? { paused: 1 } : { outcome: "resumed" };
    }) as Invoke;
    return { app: agentRegistryApp(dependencies(async () => adminContext(), invoke)), calls };
  }

  it("lists each agent by name with its people, state, version and spend today, and never a person's subject", async () => {
    const { app } = recording();
    const html = await (await get(app, AGENT_REGISTRY_PAGE_PATH)).text();
    for (const words of ["Grant watcher", "Note tidier", "Sponsor: Sasha Sponsor", "1.2.0", "$1.234567", "Spent today: $0.00", "Paused", "Pause every cloud agent…"]) {
      expect(html).toContain(words);
    }
    expect(html).not.toContain(SPONSOR);
    // The pause asks first: no POST control until the confirmation is open.
    expect(html).not.toContain(`action="${AGENT_REGISTRY_PAGE_ACTIONS.pauseAll}"`);
  });

  it("confirms pause-all in place, asking why, and posts only the reason, then returns to the page", async () => {
    const { app, calls } = recording();
    const html = await (await get(app, `${AGENT_REGISTRY_PAGE_PATH}?confirm=pause_all`)).text();
    expect(html).toContain("Pause the 1 active cloud agent?");
    expect(html).toContain(`action="${AGENT_REGISTRY_PAGE_ACTIONS.pauseAll}"`);
    expect(html).toContain('name="reason"');
    const response = await post(app, AGENT_REGISTRY_PAGE_ACTIONS.pauseAll, { reason: " Spend spike ", agents: "agt_ignored" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${AGENT_REGISTRY_PAGE_PATH}?done=pauseAll`);
    expect(calls.filter((call) => call.name === "pause_all_cloud_agents")).toEqual([{ name: "pause_all_cloud_agents", input: { reason: "Spend spike" } }]);
  });

  it("resumes the one agent its row names, after a confirmation in that row", async () => {
    const { app, calls } = recording();
    const html = await (await get(app, `${AGENT_REGISTRY_PAGE_PATH}?confirm_resume=agt_01K9AGENTB0000000000000000`)).text();
    expect(html).toContain("Resume “Note tidier”?");
    const response = await post(app, AGENT_REGISTRY_PAGE_ACTIONS.resume, { id: "agt_01K9AGENTB0000000000000000" });
    expect(response.headers.get("location")).toBe(`${AGENT_REGISTRY_PAGE_PATH}?done=resume`);
    expect(calls.filter((call) => call.name === "resume_cloud_agent")).toEqual([{ name: "resume_cloud_agent", input: { id: "agt_01K9AGENTB0000000000000000" } }]);
  });

  it("refuses a cross-site pause-all before authentication and before any capability", async () => {
    const { app, calls } = recording();
    const response = await app.request(new URL(AGENT_REGISTRY_PAGE_ACTIONS.pauseAll, ISSUER).toString(), {
      method: "POST",
      headers: { origin: "https://elsewhere.test", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ reason: "Incident" }).toString(),
    });
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("refuses a POST over the admin form cap 413 before its body is parsed, before authentication and before any capability", async () => {
    const { app, calls } = recording();
    const response = await app.request(new URL(AGENT_REGISTRY_PAGE_ACTIONS.pauseAll, ISSUER).toString(), {
      method: "POST",
      headers: { origin: ISSUER, "content-type": "application/x-www-form-urlencoded" },
      body: `reason=${"x".repeat(32 * 1024)}`,
    });
    expect(response.status).toBe(413);
    expect(calls).toEqual([]);
  });

  it("shows a resume the capability refused as invalid_input its own words, not the pause-all confirmation's", async () => {
    const invoke = (async (capability: RegisteredCapability) => {
      if (capability.name === "resume_cloud_agent") throw new InvalidInput([{ path: "id", code: "too_small", message: "Give the id." }]);
      return REGISTRY;
    }) as Invoke;
    const app = agentRegistryApp(dependencies(async () => adminContext(), invoke));
    const response = await post(app, AGENT_REGISTRY_PAGE_ACTIONS.resume, { id: "agt_01K9AGENTB0000000000000000" });
    expect(response.status).toBe(422);
    const html = await response.text();
    expect(html).toContain("Nothing was resumed. Reload the page and try again.");
    expect(html).not.toContain("Nothing was paused");
  });
});

describe("createSessionAuthenticate", () => {
  function app(now: Date = NOW): Hono {
    const authenticate = createSessionAuthenticate({
      protocol: { stateSecret: STATE_SECRET, now: () => now } as unknown as ProtocolSurfaceDeps,
      audience: ISSUER,
      verifyToken: async () => {
        throw new Error("verifyToken must not run");
      },
      logger: { internal: () => undefined } as unknown as Logger,
    });
    const surface = new Hono();
    surface.get("/", async (c) => {
      try {
        await authenticate(c, "cor_session");
        return c.text("authenticated");
      } catch (err) {
        return c.text(err instanceof InvalidToken ? "invalid_token" : "other", 401);
      }
    });
    return surface;
  }

  async function answer(cookie?: string): Promise<string> {
    const response = await app().request(new URL("/", ISSUER).toString(), {
      headers: cookie === undefined ? {} : { cookie },
    });
    return response.text();
  }

  it("refuses a missing session cookie", async () => {
    expect(await answer()).toBe("invalid_token");
  });

  it("refuses a malformed session cookie", async () => {
    expect(await answer(`${sessionCookieName()}=not-a-signed-session`)).toBe("invalid_token");
  });

  it("refuses an expired session cookie", async () => {
    const expired = signState(STATE_SECRET, { kind: "session", sub: "usr_admin" }, {
      now: new Date(NOW.getTime() - 3_600_000),
    });
    expect(await answer(`${sessionCookieName()}=${expired}`)).toBe("invalid_token");
  });
});

describe("an admin page refusing a session that fails verification (OBS-05b)", () => {
  /** Every admin page behind the real session authenticate, logging to one capture. */
  function pages(findBySubject: (subject: string) => Promise<unknown> = async () => undefined) {
    const log = captureLogger({ events: KERNEL_LOG_EVENTS });
    const authenticate = createSessionAuthenticate({
      protocol: { stateSecret: STATE_SECRET, now: () => NOW, token: { users: { findBySubject }, now: () => NOW } } as unknown as ProtocolSurfaceDeps,
      audience: ISSUER,
      verifyToken: async () => {
        throw new Error("a refused session mints no token");
      },
      logger: log,
    });
    const base = { ...dependencies(authenticate as Authenticate, invokeOk()), logger: log };
    const all: Record<string, Hono> = {
      authorization: authorizationAdminApp({ ...base, inviteEmailDomain: () => "fixture.test" }),
      displays: displaysAdminApp(base),
      spend: spendAdminApp(base),
      freeze: freezeAdminApp(base),
      agents: agentRegistryApp(base),
      home: adminHomeApp(base),
      audit: adminAuditApp(base),
      settings: settingsAdminApp(base),
    };
    return { all, log };
  }

  const visit = (app: Hono, path: string, cookie?: string) =>
    app.request(new URL(path, ISSUER).toString(), { headers: cookie === undefined ? {} : { cookie } });

  it("writes exactly one auth_failed with the session's reason beside admin_page_refused, on every page", async () => {
    for (const [name, path] of Object.entries(GET_PATHS)) {
      const { all, log } = pages();
      const response = await visit(all[name] as Hono, path, `${sessionCookieName()}=not-a-signed-session`);
      expect(response.status, name).toBe(401);
      expect(log.events("auth_failed").map((line) => line.fields), name).toEqual([
        { surface: "web_session", correlation_id: "cor_admin", reason: "session_invalid", detail: "session_envelope_invalid" },
      ]);
      expect(log.events("admin_page_refused"), name).toHaveLength(1);
    }
  });

  it("writes one auth_failed session_unknown for a session whose person the kernel no longer holds", async () => {
    const { all, log } = pages();
    const cookie = `${sessionCookieName()}=${signState(STATE_SECRET, { kind: "session", sub: "usr_gone" }, { now: NOW })}`;
    expect((await visit(all["home"] as Hono, ADMIN_HOME_PATH, cookie)).status).toBe(401);
    expect(log.events("auth_failed").map((line) => line.fields)).toEqual([
      { surface: "web_session", correlation_id: "cor_admin", reason: "session_invalid", detail: "session_unknown" },
    ]);
  });

  it("writes no auth_failed for a visit with no session cookie at all", async () => {
    for (const [name, path] of Object.entries(GET_PATHS)) {
      const { all, log } = pages();
      expect((await visit(all[name] as Hono, path)).status, name).toBe(401);
      expect(log.events("auth_failed"), name).toEqual([]);
      expect(log.events("admin_page_refused"), name).toHaveLength(1);
    }
  });
});

describe("the audit log's filters", () => {
  const page = (filters: AuditFilters) =>
    auditPage({ today: "2026-11-19", filters, choices: { state: { kind: "loading" } }, feed: { state: { kind: "loading" } } });
  const disclosure = (html: string) => /<details class="admin-filters-disclosure"( open="")?><summary[^>]*>([^<]*)<\/summary>/.exec(html);

  // The disclosure is shut on a phone until a filter is set, so the records start on the first screen.
  it("shut with no filter set, open and counting the filters an address sets", () => {
    expect(disclosure(page({ view: "people" }))?.slice(1)).toEqual([undefined, "Filters"]);
    expect(disclosure(page({ view: "people", find: "", until_day: "" }))?.slice(1)).toEqual([undefined, "Filters"]);
    expect(disclosure(page({ view: "everything", find: "invoice" }))?.slice(1)).toEqual([' open=""', "Filters (2 set)"]);
  });
});
