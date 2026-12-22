/**
 * The displays page (`IDN-11` for displays): it lists every screen with its app
 * and state, enrolls one from the code it shows, refuses an unknown or spent
 * code in plain words, and renames, suspends, resumes and revokes through
 * their capabilities, with revoke behind an inline confirmation and the list
 * showing each new state. A caller without a display scope gets `404` on the
 * page and on its posts, and the admin shell carries the environment marker.
 *
 * The registry is the kernel's own, so a route that names a capability no
 * declaration registers fails here; `invoke` records each call and answers the
 * display's stores in memory.
 */

import { BadRequest, Conflict, InvalidInput, NotFound, Registry } from "@yourfriendaaron/capability";
import type { AuthzContext, RegisteredCapability } from "@yourfriendaaron/capability";
import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { KERNEL_SCOPES } from "../src/identity/scopes.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { createKernelLogger } from "../src/log-events.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { displaysAdminApp } from "../src/surfaces/displays-admin.js";
import { DISPLAYS_PAGE_ACTIONS, DISPLAYS_PAGE_PATH } from "../src/surfaces/displays-page.js";
import type { DisplayView } from "../src/surfaces/displays-page.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, MANIFEST, configureFixtureIdentity } from "./identity-fixture.js";

const NOW = "2026-10-21T12:00:00.000Z";
const VALID_CODE = "ABCD2345";
const OFFICE = "dsp_01K5AAAAAAAAAAAAAAAAAAAAAA";

function display(overrides: Partial<DisplayView> = {}): DisplayView {
  return {
    display_id: OFFICE,
    name: "Office wall",
    app: "notes",
    created_at: NOW,
    suspended_at: null,
    revoked_at: null,
    roles: [],
    ...overrides,
  };
}

let displays: DisplayView[];
let calls: { name: string; input: unknown }[];

function context(scopes: readonly string[]): AuthzContext {
  return buildAuthzContext({
    principal: { sub: "usr_admin", type: "user" },
    acting_for: { sub: "usr_admin", type: "user" },
    roles: ["kernel.admin"],
    scopes: [...scopes],
    claims: "fresh",
    token: { jti: "jti-admin", iss: ISSUER, aud: ISSUER, exp: 4102444800 },
  }) as unknown as AuthzContext;
}

const ADMIN = context(Object.values(KERNEL_SCOPES));

/** The pipeline answering the display's stores in memory; every call is recorded. */
function invoke(): (capability: RegisteredCapability, input: unknown) => Promise<unknown> {
  return async (capability, input) => {
    calls.push({ name: capability.name, input });
    const fields = input as Record<string, string | undefined>;
    switch (capability.name) {
      case "list_displays":
        return { items: displays, page: 1, page_size: 50, total_items: displays.length };
      case "enroll_display": {
        // The pipeline's input schema bounds the code before the handler runs.
        if (String(fields["user_code"]).length > 32) {
          throw new InvalidInput([{ path: "/user_code", code: "too_long", message: "user_code is too long" }]);
        }
        if (fields["user_code"] !== VALID_CODE) throw new NotFound("kernel.display_code");
        const chosen = displays.find((row) => row.display_id === fields["display_id"]);
        if (chosen !== undefined) {
          if (chosen.revoked_at !== null || chosen.app !== "notes") throw new NotFound("kernel.display", chosen.display_id);
          if (chosen.suspended_at !== null) {
            throw new Conflict(
              "kernel.display_suspended",
              "the display is suspended; resume it before binding a new enrollment code",
            );
          }
          chosen.suspended_at = null;
          return { display_id: chosen.display_id, name: chosen.name, app: "notes", scopes: [], available_scopes: [] };
        }
        if (fields["name"] === undefined || fields["name"] === "") {
          throw new BadRequest("a display name is required when no display_id names an existing display");
        }
        const enrolled = display({
          display_id: "dsp_01K5BBBBBBBBBBBBBBBBBBBBBB",
          name: fields["name"],
        });
        displays = [...displays, enrolled];
        return { display_id: enrolled.display_id, name: enrolled.name, app: "notes", scopes: [], available_scopes: [] };
      }
      case "rename_display": {
        const row = displays.find((candidate) => candidate.display_id === fields["display_id"]);
        if (row === undefined) throw new NotFound("kernel.display");
        row.name = fields["name"] ?? row.name;
        return { display_id: row.display_id, name: row.name };
      }
      case "suspend_display": {
        const row = displays.find((candidate) => candidate.display_id === fields["display_id"]);
        if (row === undefined) throw new NotFound("kernel.display");
        row.suspended_at ??= NOW;
        return { display_id: row.display_id, outcome: "suspended", suspended_at: row.suspended_at, families_revoked: 1 };
      }
      case "resume_display": {
        const row = displays.find((candidate) => candidate.display_id === fields["display_id"]);
        if (row === undefined) throw new NotFound("kernel.display");
        const outcome = row.suspended_at === null ? "already_active" : "resumed";
        row.suspended_at = null;
        return { display_id: row.display_id, outcome };
      }
      case "revoke_display": {
        const row = displays.find((candidate) => candidate.display_id === fields["display_id"]);
        if (row === undefined) throw new NotFound("kernel.display");
        row.revoked_at ??= NOW;
        return { display_id: row.display_id, outcome: "revoked", revoked_at: row.revoked_at, families_revoked: 1 };
      }
      default:
        throw new Error(`unexpected ${capability.name}`);
    }
  };
}

function app(authenticate: () => Promise<AuthzContext> = async () => ADMIN) {
  const registry = new Registry();
  declareKernelCapabilities(
    { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32) }) },
    registry,
  );
  return displaysAdminApp({
    registry,
    invoke: invoke() as never,
    authenticate,
    origin: ISSUER,
    today: () => "2026-10-21",
    typeBaseUri: "https://errors.fixture.test",
    newCorrelationId: () => "cor_displays",
    newRequestId: () => "req_displays",
    logger: createKernelLogger({ write: () => undefined }),
  });
}

function post(page: Hono, path: string, fields: Record<string, string>, origin = ISSUER) {
  return page.request(new URL(path, ISSUER).toString(), {
    method: "POST",
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

function get(page: Hono, path: string) {
  return page.request(new URL(path, ISSUER).toString());
}

/** The one table row for a display, so an assertion cannot be satisfied by another row. */
function displayRow(html: string, displayId: string): string {
  const start = html.indexOf(`data-display-id="${displayId}"`);
  expect(start, `no row for ${displayId}`).toBeGreaterThanOrEqual(0);
  return html.slice(start, html.indexOf("</tr>", start));
}

/** The enroll form's screen choices. */
function screenChoices(html: string): string {
  const start = html.indexOf('id="enroll-display"');
  expect(start).toBeGreaterThanOrEqual(0);
  return html.slice(start, html.indexOf("</select>", start));
}

const invoked = (name: string): unknown[] => calls.filter((call) => call.name === name).map((call) => call.input);

beforeEach(() => {
  configureFixtureIdentity();
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  displays = [];
  calls = [];
});

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the displays page", () => {
  it("lists every screen with its name, app and state", async () => {
    displays = [
      display(),
      display({ display_id: "dsp_01K5CCCCCCCCCCCCCCCCCCCCCC", name: "Lobby", suspended_at: NOW }),
      display({ display_id: "dsp_01K5DDDDDDDDDDDDDDDDDDDDDD", name: "Old wall", revoked_at: NOW }),
    ];
    const response = await get(app(), DISPLAYS_PAGE_PATH);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("Office wall");
    expect(html).toContain("Lobby");
    expect(html).toContain("Old wall");
    expect(html).toContain("Notes");
    expect(html).toContain("Active");
    expect(html).toContain("Suspended");
    expect(html).toContain("Revoked");
  });

  it("enrolls a screen from a valid code and a name, and the list shows it", async () => {
    displays = [];
    const enrolled = await post(app(), DISPLAYS_PAGE_ACTIONS.enroll, { user_code: VALID_CODE, name: "Office wall" });
    expect(enrolled.status).toBe(303);
    expect(enrolled.headers.get("location")).toBe(`${DISPLAYS_PAGE_PATH}?done=enroll`);
    expect(invoked("enroll_display")).toEqual([{ user_code: VALID_CODE, name: "Office wall" }]);
    const page = await get(app(), `${DISPLAYS_PAGE_PATH}?done=enroll`);
    const html = await page.text();
    expect(html).toContain("Office wall");
    expect(html).toContain("Enrolled.");
  });

  it("shows the plain refusal for a code that is invalid, expired or already used", async () => {
    displays = [];
    const refused = await post(app(), DISPLAYS_PAGE_ACTIONS.enroll, { user_code: "ZZZZ9999", name: "Office wall" });
    const html = await refused.text();
    expect(refused.status).toBe(404);
    expect(invoked("enroll_display")).toEqual([{ user_code: "ZZZZ9999", name: "Office wall" }]);
    expect(html).toContain("That code is not one the kernel is waiting for");
    expect(html).toContain("ten minutes and once only");
  });

  it("offers only screens a fresh code can bind, and a suspended row says to resume it first", async () => {
    const suspended = "dsp_01K5CCCCCCCCCCCCCCCCCCCCCC";
    const revoked = "dsp_01K5DDDDDDDDDDDDDDDDDDDDDD";
    displays = [
      display(),
      display({ display_id: suspended, name: "Lobby", suspended_at: NOW }),
      display({ display_id: revoked, name: "Old wall", revoked_at: NOW }),
    ];
    const html = await (await get(app(), DISPLAYS_PAGE_PATH)).text();
    const choices = screenChoices(html);
    expect(choices).toContain(`value="${OFFICE}"`);
    expect(choices).not.toContain(`value="${suspended}"`);
    expect(choices).not.toContain(`value="${revoked}"`);
    expect(displayRow(html, suspended)).toContain("Resume it before entering its new code.");
    expect(displayRow(html, OFFICE)).not.toContain("Resume it before entering its new code.");
  });

  it("refuses a suspended screen and names resuming it first", async () => {
    displays = [display({ suspended_at: NOW })];
    const refused = await post(app(), DISPLAYS_PAGE_ACTIONS.enroll, { user_code: VALID_CODE, display_id: OFFICE });
    const html = await refused.text();
    expect(refused.status).toBe(409);
    expect(html).toContain("That screen is suspended. Resume it on this page, then enter its new code.");
    expect(html).not.toContain("That display changed since this page loaded");
  });

  it("asks for a name when a new screen is enrolled without one", async () => {
    displays = [];
    const refused = await post(app(), DISPLAYS_PAGE_ACTIONS.enroll, { user_code: VALID_CODE });
    const html = await refused.text();
    expect(refused.status).toBe(400);
    expect(html).toContain("A new screen needs a name. Type a name, then enter the code again.");
    expect(html).not.toContain("The form was incomplete");
  });

  it("keeps the bad-code sentence when a screen is chosen and the code is invalid", async () => {
    displays = [display()];
    const refused = await post(app(), DISPLAYS_PAGE_ACTIONS.enroll, { user_code: "ZZZZ9999", display_id: OFFICE });
    const html = await refused.text();
    expect(refused.status).toBe(404);
    expect(html).toContain("That code is not one the kernel is waiting for");
    expect(html).not.toContain("That screen cannot take a new code");
  });

  it("asks for a name only when the name is what failed", async () => {
    displays = [];
    const refused = await post(app(), DISPLAYS_PAGE_ACTIONS.enroll, { user_code: "A".repeat(40), name: "Office wall" });
    const html = await refused.text();
    expect(refused.status).toBe(422);
    expect(html).not.toContain("A new screen needs a name");
    expect(html).toContain("The form was incomplete");
  });

  it("refuses a revoked or foreign screen and points to enrolling it as a new screen", async () => {
    const foreign = "dsp_01K5EEEEEEEEEEEEEEEEEEEEEE";
    displays = [display({ revoked_at: NOW }), display({ display_id: foreign, name: "Calendar wall", app: "calendar" })];
    for (const displayId of [OFFICE, foreign]) {
      const refused = await post(app(), DISPLAYS_PAGE_ACTIONS.enroll, { user_code: VALID_CODE, display_id: displayId });
      const html = await refused.text();
      expect(refused.status, displayId).toBe(404);
      expect(html).toContain("That screen cannot take a new code: it is revoked or belongs to another app. Enroll it as a new screen instead.");
      expect(html).not.toContain("That code is not one the kernel is waiting for");
    }
  });

  it("suspends, resumes and revokes through their capabilities, and the list shows each new state", async () => {
    displays = [display()];
    expect((await post(app(), DISPLAYS_PAGE_ACTIONS.suspend, { display_id: OFFICE })).status).toBe(303);
    expect(invoked("suspend_display")).toEqual([{ display_id: OFFICE }]);
    expect(await (await get(app(), DISPLAYS_PAGE_PATH)).text()).toContain("Suspended");

    expect((await post(app(), DISPLAYS_PAGE_ACTIONS.resume, { display_id: OFFICE })).status).toBe(303);
    expect(invoked("resume_display")).toEqual([{ display_id: OFFICE }]);
    expect(await (await get(app(), DISPLAYS_PAGE_PATH)).text()).toContain("Active");

    expect((await post(app(), DISPLAYS_PAGE_ACTIONS.revoke, { display_id: OFFICE })).status).toBe(303);
    expect(invoked("revoke_display")).toEqual([{ display_id: OFFICE }]);
    expect(await (await get(app(), DISPLAYS_PAGE_PATH)).text()).toContain("Revoked");
  });

  it("renames through rename_display and shows the new name", async () => {
    displays = [display()];
    expect((await post(app(), DISPLAYS_PAGE_ACTIONS.rename, { display_id: OFFICE, name: "Meeting room" })).status).toBe(303);
    expect(invoked("rename_display")).toEqual([{ display_id: OFFICE, name: "Meeting room" }]);
    expect(await (await get(app(), DISPLAYS_PAGE_PATH)).text()).toContain("Meeting room");
  });

  it("asks before revoking, with the confirmation in the screen's row, and posts only from it", async () => {
    displays = [display()];
    // The bare page offers a GET that asks first; the destructive POST is not there yet.
    const bare = await get(app(), DISPLAYS_PAGE_PATH);
    const bareHtml = await bare.text();
    expect(bare.status).toBe(200);
    expect(bareHtml).not.toContain(`action="${DISPLAYS_PAGE_ACTIONS.revoke}"`);
    expect(bareHtml).toContain(`name="confirm" value="${OFFICE}"`);
    const asked = await get(app(), `${DISPLAYS_PAGE_PATH}?confirm=${OFFICE}`);
    const html = await asked.text();
    expect(asked.status).toBe(200);
    expect(html).toContain("Revoke “Office wall”");
    expect(html).toContain("never resumed");
    expect(html).toContain(`action="${DISPLAYS_PAGE_ACTIONS.revoke}"`);
    // The first press renders the confirmation: no capability ran for it.
    expect(calls.filter((call) => call.name !== "list_displays")).toEqual([]);
  });

  it("asks nothing about a screen already revoked", async () => {
    displays = [display({ revoked_at: NOW })];
    const html = await (await get(app(), `${DISPLAYS_PAGE_PATH}?confirm=${OFFICE}`)).text();
    expect(html).toContain("Revoked");
    expect(html).not.toContain(`action="${DISPLAYS_PAGE_ACTIONS.revoke}"`);
    expect(html).not.toContain("Revoke “Office wall”");
  });

  it("answers a caller without a display scope 404 on the page and on every post, and runs no capability", async () => {
    const person = app(async () => context([]));
    const page = await get(person, DISPLAYS_PAGE_PATH);
    expect(page.status).toBe(404);
    expect(page.headers.get("content-type")).toBe("application/problem+json");
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    expect(page.headers.get("x-correlation-id")).toBeTruthy();
    expect(await page.json()).toMatchObject({ status: 404, code: "not_found", correlation_id: page.headers.get("x-correlation-id") });
    for (const path of Object.values(DISPLAYS_PAGE_ACTIONS)) {
      const response = await post(person, path, { display_id: OFFICE, user_code: VALID_CODE, name: "Office wall" });
      expect(response.status, path).toBe(404);
    }
    expect(calls).toEqual([]);
  });

  it("refuses a cross-origin post before any capability runs", async () => {
    displays = [display()];
    const response = await post(app(), DISPLAYS_PAGE_ACTIONS.suspend, { display_id: OFFICE }, "https://elsewhere.test");
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });
});

describe("the displays page's environment marker", () => {
  it("shows the environment when the manifest names a local one", async () => {
    configureFixtureIdentity({ manifest: () => ({ ...MANIFEST, environment: "local" }) });
    expect(await (await get(app(), DISPLAYS_PAGE_PATH)).text()).toContain("Local environment");
  });

  it("shows nothing when the manifest names production, or names none", async () => {
    configureFixtureIdentity({ manifest: () => ({ ...MANIFEST, environment: "production" }) });
    expect(await (await get(app(), DISPLAYS_PAGE_PATH)).text()).not.toContain("Local environment");
    configureFixtureIdentity();
    expect(await (await get(app(), DISPLAYS_PAGE_PATH)).text()).not.toContain("Local environment");
  });
});
