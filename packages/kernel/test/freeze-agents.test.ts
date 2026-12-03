/**
 * The kill switch page's agent-client section (`IDN-11`): it lists the
 * registered agent clients that are not revoked, suspends every one in one
 * press or one at a time, and resumes one only after an inline confirmation.
 * Every change is a capability invoked through the page's `invoke`, from the
 * page's own origin; a refusal reads as the page's state.
 */

import { Conflict, Registry } from "@yourfriendaaron/capability";
import type { AuthzContext, RegisteredCapability } from "@yourfriendaaron/capability";
import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { ADMIN_PAGE_SCOPES } from "../src/identity/scopes.js";
import { createKernelLogger } from "../src/log-events.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { freezeCapability } from "../src/domain/freeze.js";
import { freezeAdminApp } from "../src/surfaces/freeze-admin.js";
import { FREEZE_PAGE_ACTIONS, FREEZE_PAGE_PATH } from "../src/surfaces/freeze-page.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

const SUSPENDED_AT = "2026-10-21T09:30:00.000Z";

/** What `list_service_principals` answers: two agent clients, one revoked, and a standalone service. */
const PRINCIPALS = [
  { id: "app_agent_live", name: "notes connector", scopes: ["notes:read"], agent_client: true, suspended_at: null, revoked_at: null },
  { id: "app_agent_held", name: "calendar connector", scopes: ["notes:read"], agent_client: true, suspended_at: SUSPENDED_AT, revoked_at: null },
  { id: "app_agent_gone", name: "retired connector", scopes: [], agent_client: true, suspended_at: null, revoked_at: SUSPENDED_AT },
  { id: "svc_worker", name: "notes worker", scopes: ["kernel:audit.write"], agent_client: false, suspended_at: null, revoked_at: null },
];

interface Call {
  name: string;
  input: unknown;
}

let calls: Call[];
let refuseIds: Set<string>;
let listFails: boolean;

function app() {
  const registry = new Registry();
  declareKernelCapabilities(
    { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32) }) },
    registry,
  );
  const admin: AuthzContext = buildAuthzContext({
    principal: { sub: "usr_admin", type: "user" },
    acting_for: { sub: "usr_admin", type: "user" },
    roles: ["kernel.admin"],
    scopes: [...ADMIN_PAGE_SCOPES],
    claims: "fresh",
    token: { jti: "jti-admin", iss: ISSUER, aud: ISSUER, exp: Math.floor(Date.now() / 1000) + 300 },
  }) as unknown as AuthzContext;
  return freezeAdminApp({
    registry,
    invoke: (async (capability: RegisteredCapability, input: unknown) => {
      calls.push({ name: capability.name, input });
      switch (capability.name) {
        case "list_frozen_capabilities":
          return { frozen: [], freezable: [] };
        case "list_service_principals":
          if (listFails) throw new Error("the read failed");
          return { principals: PRINCIPALS };
        case "suspend_agent_clients":
          return { suspended: 1, already_suspended: 1, refresh_families_ended: 0 };
        case "freeze_capability":
          // The domain's own refusal: the switch's capabilities are protected before anything is written.
          return freezeCapability(
            { insertFreeze: async () => Promise.reject(new Error("a protected name reached the store")) },
            { capability: (input as { capability: string }).capability, kernelNames: new Set(registry.all().map((c) => c.name)) },
          );
        case "suspend_service_principal":
        case "resume_service_principal": {
          const id = (input as { id: string }).id;
          if (refuseIds.has(id)) throw new Conflict("kernel.principal_revoked", "revoked");
          return { id };
        }
        default:
          throw new Error(`unexpected ${capability.name}`);
      }
    }) as never,
    authenticate: async () => admin,
    origin: ISSUER,
    today: () => "2026-10-21",
    typeBaseUri: "https://errors.fixture.test",
    newCorrelationId: () => "cor_freezeagents",
    newRequestId: () => "req_freezeagents",
    logger: createKernelLogger({ write: () => undefined }),
  });
}

function post(path: string, fields: Record<string, string>, origin = ISSUER) {
  return app().request(new URL(path, ISSUER).toString(), {
    method: "POST",
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

const invoked = (name: string): unknown[] => calls.filter((call) => call.name === name).map((call) => call.input);

beforeEach(() => {
  configureFixtureIdentity();
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  calls = [];
  refuseIds = new Set();
  listFails = false;
});

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the kill switch's agent clients", () => {
  it("lists the registered agent clients that are not revoked, with suspend for an active one and resume for a suspended one", async () => {
    const page = await app().request(new URL(FREEZE_PAGE_PATH, ISSUER).toString());
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Suspend every agent client");
    expect(html).toContain("notes connector");
    expect(html).toContain("calendar connector");
    expect(html).not.toContain("retired connector");
    expect(html).not.toContain("notes worker");
    expect(html).toContain(`action="${FREEZE_PAGE_ACTIONS.suspend}"`);
    expect(html).toContain('name="confirm_resume" value="app_agent_held"');
    // Resume asks first: no resume form is posted from the list itself.
    expect(html).not.toContain(`action="${FREEZE_PAGE_ACTIONS.resume}"`);
  });

  it("renders the resume confirmation for the one client named", async () => {
    const page = await app().request(new URL(`${FREEZE_PAGE_PATH}?confirm_resume=app_agent_held`, ISSUER).toString());
    const html = await page.text();
    expect(html).toContain(`action="${FREEZE_PAGE_ACTIONS.resume}"`);
    expect(html).toContain("Keep suspended");
    expect(html).toContain('name="id" value="app_agent_held"');
  });

  it("suspends every agent client in one press, through one capability", async () => {
    const response = await post(FREEZE_PAGE_ACTIONS.suspendAll, {});
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${FREEZE_PAGE_PATH}?done=suspendAll`);
    expect(invoked("suspend_agent_clients")).toEqual([{}]);
    expect(invoked("suspend_service_principal")).toEqual([]);
  });

  it("refuses a freeze of its own agent listing or suspends, and still lists and suspends the agent clients", async () => {
    for (const name of ["list_service_principals", "suspend_agent_clients", "suspend_service_principal"]) {
      const refused = await post(FREEZE_PAGE_ACTIONS.freeze, { capability: name });
      expect(refused.status).toBe(409);
      const html = await refused.text();
      expect(html).toContain("own capabilities cannot be frozen");
      expect(html).toContain("notes connector");
    }
    const suspended = await post(FREEZE_PAGE_ACTIONS.suspendAll, {});
    expect(suspended.headers.get("location")).toBe(`${FREEZE_PAGE_PATH}?done=suspendAll`);
  });

  it("suspends one, and resumes one", async () => {
    expect((await post(FREEZE_PAGE_ACTIONS.suspend, { id: "app_agent_live" })).headers.get("location")).toBe(
      `${FREEZE_PAGE_PATH}?done=suspend`,
    );
    expect((await post(FREEZE_PAGE_ACTIONS.resume, { id: "app_agent_held" })).headers.get("location")).toBe(
      `${FREEZE_PAGE_PATH}?done=resume`,
    );
    expect(invoked("suspend_service_principal")).toEqual([{ id: "app_agent_live" }]);
    expect(invoked("resume_service_principal")).toEqual([{ id: "app_agent_held" }]);
  });

  it("reads a refused resume of a revoked client as the page's state, over the list as it stands", async () => {
    refuseIds.add("app_agent_held");
    const response = await post(FREEZE_PAGE_ACTIONS.resume, { id: "app_agent_held" });
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain("a revoked client stays revoked");
    expect(html).toContain("notes connector");
  });

  it("refuses a change from another origin before any capability", async () => {
    const response = await post(FREEZE_PAGE_ACTIONS.suspendAll, {}, "https://elsewhere.example");
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("keeps the rest of the page when the agent clients cannot be read", async () => {
    listFails = true;
    const page = await app().request(new URL(FREEZE_PAGE_PATH, ISSUER).toString());
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Freeze a capability");
    expect(html).toContain("The agent clients could not be read just now");
    expect(html).not.toContain("Suspend every agent client");
  });
});
