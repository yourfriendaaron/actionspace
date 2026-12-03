/**
 * The kill switch page's signing-key section (`JWT-06`): it shows the key
 * that signs, its age and the next rotation due; "Rotate now" and "Rotate:
 * key compromised" each ask first, inline, and the confirmation posts the key
 * id the page was read at, so a rotation that ran meanwhile is refused with
 * nothing rotated. A section that cannot be read says so and offers no rotation.
 */

import { Conflict, Registry } from "@yourfriendaaron/capability";
import type { AuthzContext, RegisteredCapability } from "@yourfriendaaron/capability";
import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { KERNEL_SCOPES } from "../src/identity/scopes.js";
import { createKernelLogger } from "../src/log-events.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { freezeAdminApp } from "../src/surfaces/freeze-admin.js";
import { FREEZE_PAGE_ACTIONS, FREEZE_PAGE_PATH } from "../src/surfaces/freeze-page.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

const ACTIVE = { key_id: "kid_2026_11_active", activated_at: "2026-11-01T09:00:00.000Z", next_due_at: "2026-12-01T09:00:00.000Z" };

interface Call {
  name: string;
  input: unknown;
}

let calls: Call[];
let keysFail: boolean;
let keyMoved: boolean;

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
    scopes: [KERNEL_SCOPES.FREEZE_LIST, KERNEL_SCOPES.SIGNING_KEY_READ, KERNEL_SCOPES.SIGNING_KEY_ROTATE],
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
          return { principals: [] };
        case "list_signing_keys":
          if (keysFail) throw new Error("the read failed");
          return { active: ACTIVE, keys: [] };
        case "rotate_signing_key":
          if (keyMoved) throw new Conflict("kernel.signing_key_changed", "another rotation ran");
          return { key_id: "kid_new", retired_key_ids: [], revoked_key_ids: [ACTIVE.key_id], next_due_at: ACTIVE.next_due_at };
        default:
          throw new Error(`unexpected ${capability.name}`);
      }
    }) as never,
    authenticate: async () => admin,
    origin: ISSUER,
    today: () => "2026-11-08",
    typeBaseUri: "https://errors.fixture.test",
    newCorrelationId: () => "cor_freezekeys",
    newRequestId: () => "req_freezekeys",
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

const page = async (query = ""): Promise<string> => (await app().request(new URL(`${FREEZE_PAGE_PATH}${query}`, ISSUER).toString())).text();
const invoked = (name: string): unknown[] => calls.filter((call) => call.name === name).map((call) => call.input);

beforeEach(() => {
  configureFixtureIdentity();
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  calls = [];
  keysFail = false;
  keyMoved = false;
});

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the kill switch's signing keys", () => {
  it("shows the active key and the next rotation due, and both rotations ask first", async () => {
    const html = await page();
    expect(html).toContain("Signing keys");
    expect(html).toContain(ACTIVE.key_id);
    expect(html).toContain("Rotate now…");
    expect(html).toContain("Rotate: key compromised…");
    expect(html).toContain('name="confirm_rotate" value="plain"');
    expect(html).toContain('name="confirm_rotate" value="compromised"');
    // No rotation is posted from the section itself.
    expect(html).not.toContain(`action="${FREEZE_PAGE_ACTIONS.rotate}"`);
  });

  it("renders the compromised confirmation with the key id the page was read at", async () => {
    const html = await page("?confirm_rotate=compromised");
    expect(html).toContain(`action="${FREEZE_PAGE_ACTIONS.rotate}"`);
    expect(html).toContain(`name="expected_kid" value="${ACTIVE.key_id}"`);
    expect(html).toContain('name="compromised" value="true"');
    expect(html).toContain("Rotate and revoke every previous key");
    expect(html).toContain("Keep the current key");
  });

  it("rotates through rotate_signing_key with the posted key id, plain or compromised", async () => {
    const plain = await post(FREEZE_PAGE_ACTIONS.rotate, { expected_kid: ACTIVE.key_id, compromised: "false" });
    expect(plain.status).toBe(303);
    expect(plain.headers.get("location")).toBe(`${FREEZE_PAGE_PATH}?done=rotate`);
    const revoked = await post(FREEZE_PAGE_ACTIONS.rotate, { expected_kid: ACTIVE.key_id, compromised: "true" });
    expect(revoked.headers.get("location")).toBe(`${FREEZE_PAGE_PATH}?done=rotateCompromised`);
    expect(invoked("rotate_signing_key")).toEqual([
      { expected_kid: ACTIVE.key_id, compromised: false },
      { expected_kid: ACTIVE.key_id, compromised: true },
    ]);
    expect(await page("?done=rotateCompromised")).toContain("every previous key is revoked");
  });

  it("reads a rotation that ran meanwhile as the page's state: nothing rotated, the key shown again", async () => {
    keyMoved = true;
    const response = await post(FREEZE_PAGE_ACTIONS.rotate, { expected_kid: "kid_read_earlier", compromised: "true" });
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain("Nothing was rotated. The signing key changed since this page loaded");
    expect(html).toContain(ACTIVE.key_id);
  });

  it("refuses a rotation from another origin before any capability", async () => {
    const response = await post(FREEZE_PAGE_ACTIONS.rotate, { expected_kid: ACTIVE.key_id, compromised: "true" }, "https://elsewhere.example");
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("keeps the rest of the page and offers no rotation when the keys cannot be read", async () => {
    keysFail = true;
    const html = await page();
    expect(html).toContain("Freeze a capability");
    expect(html).toContain("The signing keys could not be read just now");
    expect(html).not.toContain("Rotate now…");
  });
});
