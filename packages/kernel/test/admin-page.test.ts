/**
 * What every kernel admin page answers and logs the same way, page name
 * aside: a visit without a session, a failed session read, a registry missing
 * the page's capability, and a refused read, with the response headers, the
 * log lines and the call metadata each sends.
 */

import { Forbidden, InternalError, InvalidToken, securityHeaders } from "@yourfriendaaron/capability";
import type { AuthzContext, Logger, RegisteredCapability } from "@yourfriendaaron/capability";
import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
import type { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KERNEL_SCOPES } from "../src/identity/scopes.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { adminAuditApp } from "../src/surfaces/admin-audit.js";
import { adminPageHeaders, livePageHeaders } from "../src/surfaces/admin-headers.js";
import { adminHomeApp } from "../src/surfaces/admin-home.js";
import type { AdminHomeDeps } from "../src/surfaces/admin-home.js";
import { ADMIN_AUDIT_PATH, ADMIN_HOME_PATH, ADMIN_SETTINGS_PATH } from "../src/surfaces/admin-shell.js";
import { agentRegistryApp } from "../src/surfaces/agent-registry.js";
import { AGENT_REGISTRY_PAGE_ACTIONS, AGENT_REGISTRY_PAGE_PATH } from "../src/surfaces/agent-registry-page.js";
import { authorizationAdminApp } from "../src/surfaces/authorization-admin.js";
import { AUTHORIZATION_PAGE_PATH, DIRECTORY_SEARCH_PATH } from "../src/surfaces/authorization-page.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { displaysAdminApp } from "../src/surfaces/displays-admin.js";
import { DISPLAYS_PAGE_ACTIONS, DISPLAYS_PAGE_PATH } from "../src/surfaces/displays-page.js";
import { freezeAdminApp } from "../src/surfaces/freeze-admin.js";
import { FREEZE_PAGE_ACTIONS, FREEZE_PAGE_PATH } from "../src/surfaces/freeze-page.js";
import { settingsAdminApp } from "../src/surfaces/settings-admin.js";
import { spendAdminApp } from "../src/surfaces/spend-admin.js";
import { SPEND_PAGE_ACTIONS, SPEND_PAGE_PATH } from "../src/surfaces/spend-page.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

const ADMIN = buildAuthzContext({
  principal: { sub: "usr_admin", type: "user" },
  acting_for: { sub: "usr_admin", type: "user" },
  roles: ["kernel.admin"],
  scopes: Object.values(KERNEL_SCOPES),
  claims: "fresh",
  token: { jti: "jti-admin", iss: ISSUER, aud: ISSUER, exp: 4102444800 },
}) as unknown as AuthzContext;

interface Line {
  event: string;
  fields: Record<string, unknown>;
}

interface Seen {
  status: number;
  headers: Record<string, string>;
  lines: Line[];
  metas: unknown[];
  body: string;
}

type Registered = Pick<AdminHomeDeps["registry"], "get">;

const PAGES: readonly { page: string; path: string; app: (deps: AdminHomeDeps) => Hono }[] = [
  { page: "home", path: ADMIN_HOME_PATH, app: adminHomeApp },
  { page: "audit", path: ADMIN_AUDIT_PATH, app: adminAuditApp },
  { page: "settings", path: ADMIN_SETTINGS_PATH, app: settingsAdminApp },
  { page: "agents", path: AGENT_REGISTRY_PAGE_PATH, app: agentRegistryApp },
  { page: "freeze", path: FREEZE_PAGE_PATH, app: freezeAdminApp },
  { page: "displays", path: DISPLAYS_PAGE_PATH, app: displaysAdminApp },
  { page: "authorization", path: AUTHORIZATION_PAGE_PATH, app: authorizationAdminApp },
  { page: "people_directory", path: `${DIRECTORY_SEARCH_PATH}?q=ab`, app: authorizationAdminApp },
  { page: "spend", path: SPEND_PAGE_PATH, app: spendAdminApp as (deps: AdminHomeDeps) => Hono },
];

async function visit(
  make: (deps: AdminHomeDeps) => Hono,
  path: string,
  options: { authenticate: () => Promise<AuthzContext>; registry: Registered; fail?: unknown; answer?: unknown; form?: Record<string, string> },
): Promise<Seen> {
  const lines: Line[] = [];
  const metas: unknown[] = [];
  const logger = { internal: (event: string, fields: Record<string, unknown>) => lines.push({ event, fields: { ...fields } }) } as unknown as Logger;
  const app = make({
    registry: options.registry as AdminHomeDeps["registry"],
    invoke: (async (capability: RegisteredCapability, _input: unknown, _ctx: unknown, meta: unknown) => {
      metas.push({ name: capability.name, meta });
      if (options.answer !== undefined) return options.answer;
      throw options.fail ?? new Forbidden("other");
    }) as unknown as AdminHomeDeps["invoke"],
    authenticate: options.authenticate,
    origin: ISSUER,
    today: () => "2026-10-21",
    typeBaseUri: "https://errors.fixture.test",
    newCorrelationId: () => "cor_page",
    newRequestId: () => "req_page",
    trustedProxyHops: 1,
    logger,
  });
  // The caller wrote the left entry; the one trusted proxy appended the right.
  const headers = { origin: ISSUER, "sec-fetch-site": "same-origin", "x-forwarded-for": "6.6.6.6, 203.0.113.7", "user-agent": "fixture-browser/1.0" };
  const response = await app.request(
    new URL(path, ISSUER).toString(),
    options.form === undefined
      ? { headers }
      : { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(options.form).toString() },
  );
  return { status: response.status, headers: Object.fromEntries(response.headers.entries()), lines, metas, body: await response.text() };
}

const refusedLine = (page: string): Line => ({
  event: "admin_page_refused",
  fields: { page, stage: "authenticate", reason: "no_session", correlation_id: "cor_page" },
});

const every: Registered = { get: (name: string) => ({ name }) as unknown as RegisteredCapability };
const none: Registered = { get: () => undefined };

beforeEach(() => {
  configureFixtureIdentity();
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
});

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

const lower = (headers: Record<string, string>) => Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

/** An admin page's HTML answer: its policy, then the content type, no caching and the correlation id. */
const html = (policy: Record<string, string>) =>
  lower({ ...policy, "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", "x-correlation-id": "cor_page" });

const META = { correlation_id: "cor_page", request_id: "req_page", surface: "ui", ip: "203.0.113.7", user_agent: "fixture-browser/1.0" };

const surfaceError = (message: string): Line => ({
  event: "surface_error",
  fields: { surface: "ui", correlation_id: "cor_page", status: 500, error_code: "internal_error", error_name: "InternalError", error_message: message },
});

describe("the admin pages' shared answers", () => {
  const CASES: readonly {
    page: string;
    headers: () => Record<string, string>;
    refusal: Line;
    missing: string;
    reads: readonly string[];
  }[] = [
    { page: "home", headers: () => html(livePageHeaders()), refusal: refusedLine("home"), missing: "the admin home needs read_audit_feed in the registry", reads: ["read_audit_feed"] },
    { page: "audit", headers: () => html(livePageHeaders()), refusal: refusedLine("audit"), missing: "the audit log page needs read_audit_feed in the registry", reads: ["read_audit_filters"] },
    { page: "settings", headers: () => html(adminPageHeaders()), refusal: refusedLine("settings"), missing: "the settings page needs read_audit_feed in the registry", reads: ["read_audit_feed"] },
    { page: "agents", headers: () => html(adminPageHeaders()), refusal: refusedLine("agents"), missing: "the cloud agents page needs list_cloud_agents in the registry", reads: ["list_cloud_agents"] },
    { page: "freeze", headers: () => html(adminPageHeaders()), refusal: refusedLine("freeze"), missing: "the kill switch page needs list_frozen_capabilities in the registry", reads: ["list_frozen_capabilities"] },
    { page: "displays", headers: () => html(adminPageHeaders()), refusal: refusedLine("displays"), missing: "the displays page needs list_displays in the registry", reads: ["list_displays"] },
    { page: "authorization", headers: () => html(adminPageHeaders()), refusal: refusedLine("authorization"), missing: "Authorization needs list_authorization in the registry", reads: ["list_authorization", "list_displays"] },
    {
      page: "people_directory",
      headers: () =>
        lower({ ...securityHeaders("json"), "content-type": "application/problem+json; charset=utf-8", "cache-control": "private, no-store", "x-correlation-id": "cor_page" }),
      refusal: { event: "admin_page_refused", fields: { page: "people_directory", stage: "search", reason: "no_session", correlation_id: "cor_page" } },
      missing: "the people directory route needs search_people_directory in the registry",
      reads: ["search_people_directory"],
    },
    {
      page: "spend",
      headers: () => html(adminPageHeaders()),
      refusal: { event: "admin_page_refused", fields: { page: "spend", stage: "authenticate", reason: "no_session", correlation_id: "cor_page" } },
      missing: "the spend page needs read_spend_policy in the registry",
      reads: ["read_spend_policy"],
    },
  ];

  for (const { page, headers, refusal, missing, reads } of CASES) {
    const { path, app } = PAGES.find((candidate) => candidate.page === page)!;

    it(`${page}: a visit without a session is refused with its own line`, async () => {
      const seen = await visit(app, path, {
        authenticate: async () => {
          throw new InvalidToken("no session");
        },
        registry: every,
      });
      expect(seen.status).toBe(401);
      expect(seen.headers).toEqual(headers());
      expect(seen.lines).toEqual([refusal]);
      // The bare page: nothing of the admin pages before a session is proven. The directory search answers JSON.
      if (page !== "people_directory") {
        expect(seen.body).toContain("<title>Sign in again</title>");
        expect(seen.body).not.toContain("<nav");
      }
    });

    it(`${page}: a failed session read is one surface_error`, async () => {
      const seen = await visit(app, path, {
        authenticate: async () => {
          throw new InternalError("session store down");
        },
        registry: every,
      });
      expect(seen.status).toBe(500);
      expect(seen.headers).toEqual(headers());
      expect(seen.lines).toEqual([surfaceError("session store down")]);
      if (page !== "people_directory") {
        expect(seen.body).toContain("<title>Something went wrong</title>");
        expect(seen.body).toContain("cor_page");
        expect(seen.body).not.toContain("<nav");
      }
    });

    it(`${page}: a registry without the page's capability names the page`, async () => {
      const seen = await visit(app, path, { authenticate: async () => ADMIN, registry: none });
      expect(seen.status).toBe(500);
      expect(seen.headers).toEqual(headers());
      expect(seen.lines[0]).toEqual(surfaceError(missing));
    });

    it(`${page}: each read carries the request's correlation id, a fresh request id, the ui surface, the client address and user agent`, async () => {
      const seen = await visit(app, path, { authenticate: async () => ADMIN, registry: every, fail: new InternalError("store down") });
      expect(seen.status).toBe(500);
      expect(seen.headers).toEqual(headers());
      expect(seen.lines[0]).toEqual(surfaceError("store down"));
      expect(seen.metas.slice(0, reads.length)).toEqual(reads.map((name) => ({ name, meta: META })));
      for (const { meta } of seen.metas as { meta: object }[]) expect(Object.keys(meta)).toEqual(Object.keys(META));
    });
  }

  const CHANGES: readonly { page: string; action: string; form: Record<string, string>; answer: unknown; location: string }[] = [
    { page: "agents", action: AGENT_REGISTRY_PAGE_ACTIONS.pauseAll, form: { reason: "spike" }, answer: { paused: 1 }, location: `${AGENT_REGISTRY_PAGE_PATH}?done=pauseAll` },
    { page: "freeze", action: FREEZE_PAGE_ACTIONS.suspendAll, form: {}, answer: {}, location: `${FREEZE_PAGE_PATH}?done=suspendAll` },
    { page: "displays", action: DISPLAYS_PAGE_ACTIONS.suspend, form: { display_id: "dsp_1" }, answer: {}, location: `${DISPLAYS_PAGE_PATH}?done=suspend` },
    {
      page: "spend",
      action: SPEND_PAGE_ACTIONS.default,
      form: { day: "2026-10-20", expected_revision: "1" },
      answer: {},
      location: `${SPEND_PAGE_PATH}?day=2026-10-20&saved=default`,
    },
  ];

  for (const { page, action, form, answer, location } of CHANGES) {
    it(`${page}: a change answers post/redirect/get with no caching, the correlation id and the consent policy`, async () => {
      const { app } = PAGES.find((candidate) => candidate.page === page)!;
      const seen = await visit(app, action, { authenticate: async () => ADMIN, registry: every, answer, form });
      expect(seen.status).toBe(303);
      expect(seen.headers).toEqual({ ...lower(securityHeaders("consent")), "cache-control": "private, no-store", "x-correlation-id": "cor_page", location });
      expect(seen.metas.at(-1)).toMatchObject({ meta: META });
    });
  }

  it("settings: a refused read is admin_page_refused at authorize", async () => {
    const seen = await visit(settingsAdminApp, ADMIN_SETTINGS_PATH, { authenticate: async () => ADMIN, registry: every });
    expect(seen.status).toBe(403);
    expect(seen.lines).toEqual([{ event: "admin_page_refused", fields: { page: "settings", stage: "authorize", reason: "forbidden", correlation_id: "cor_page" } }]);
  });
});
