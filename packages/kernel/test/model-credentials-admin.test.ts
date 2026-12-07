/**
 * The model credentials page over the real pipeline and the package's
 * in-memory secret store: it lists each credential's name, last rotation and
 * every app's last read; a rotation needs its confirmation box, writes the
 * store and returns to the page; the pasted value is in no answer, a
 * refusal's included, and no log line; and a person without the admin grant
 * is refused before the form is read.
 */

import { Registry, createInvoker, createMemorySecretStore } from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import { buildAuthzContext, memoryRuntimePorts } from "@yourfriendaaron/capability/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import type { SqlClient } from "../src/db-client.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { ADMIN_PAGE_SCOPES } from "../src/identity/scopes.js";
import { createKernelLogger } from "../src/log-events.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { modelCredentialsAdminApp } from "../src/surfaces/model-credentials-admin.js";
import { MODEL_CREDENTIALS_PAGE_ACTIONS, MODEL_CREDENTIALS_PAGE_PATH } from "../src/surfaces/model-credentials-page.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

const NOW = new Date("2026-11-20T09:30:00.000Z");
/** Never a real key: the string every answer and log line is searched for. */
const SENTINEL = "mk-sentinel-page-4c8e1a7b93d2";
const NAME = "model-provider";
const ROTATED_AT = new Date("2026-11-18T14:05:00.000Z");
const READ_AT = new Date("2026-11-19T08:00:00.000Z");

function person(admin: boolean): AuthzContext {
  return buildAuthzContext({
    principal: { sub: "usr_01K5PAGE00000000000000000000", type: "user" },
    acting_for: { sub: "usr_01K5PAGE00000000000000000000", type: "user" },
    roles: admin ? ["kernel.admin"] : [],
    scopes: admin ? [...ADMIN_PAGE_SCOPES] : [],
    claims: "fresh",
    token: { jti: "jti-model-credentials", iss: ISSUER, aud: ISSUER, exp: 4102444800 },
  }) as unknown as AuthzContext;
}

let lines: string[];
let store: ReturnType<typeof createMemorySecretStore>;
let rotations: Map<string, Record<string, unknown>>;

function app(admin = true) {
  const reads = [{ name: NAME, app_name: "notes", read_at: READ_AT, version: "1" }];
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      if (text.startsWith("SELECT name, rotated_at")) return { rows: [...rotations.values()] };
      if (text.startsWith("SELECT name, app_name")) return { rows: reads };
      if (text.startsWith("INSERT INTO kernel.model_credential ")) {
        rotations.set(String(values[0]), { name: values[0], rotated_at: values[1], rotated_by: values[2], version: values[3] });
        return { rows: [] };
      }
      throw new Error(`unexpected statement: ${text}`);
    },
  } as unknown as SqlClient;
  const registry = new Registry();
  declareKernelCapabilities(
    { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32) }), secretStore: store, now: () => NOW },
    registry,
  );
  const runtime = memoryRuntimePorts({ app: "kernel", now: () => NOW });
  const invoke = createInvoker({
    ...runtime.ports,
    handles: { begin: async ({ domain, read_only }) => ({ domain, read_only, handle: client, commit: async () => undefined, rollback: async () => undefined }) },
  });
  return modelCredentialsAdminApp({
    registry,
    invoke,
    authenticate: async () => person(admin),
    origin: ISSUER,
    today: () => "2026-11-20",
    typeBaseUri: "https://errors.fixture.test",
    newCorrelationId: () => "cor_model_credentials",
    newRequestId: () => "req_model_credentials",
    logger: createKernelLogger({ write: (line: string) => lines.push(line) }),
  });
}

function post(fields: Record<string, string>, admin = true, origin = ISSUER) {
  return app(admin).request(new URL(MODEL_CREDENTIALS_PAGE_ACTIONS.rotate, ISSUER).toString(), {
    method: "POST",
    headers: { origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

const get = (admin = true, query = "") => app(admin).request(new URL(`${MODEL_CREDENTIALS_PAGE_PATH}${query}`, ISSUER).toString());

beforeEach(() => {
  configureFixtureIdentity();
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  lines = [];
  rotations = new Map([[NAME, { name: NAME, rotated_at: ROTATED_AT, rotated_by: "usr_01K5EARLIER00000000000000000", version: "1" }]]);
  store = createMemorySecretStore([{ name: NAME, label: "Model provider key", consoleUrl: "https://console.provider.example/keys" }], {
    [NAME]: "mk-previous-0a1b2c3d",
  });
});

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the model credentials page", () => {
  it("lists each credential's name, last rotation and every app's last read, with the console link and a value field that keeps nothing", async () => {
    const answer = await get();
    expect(answer.status).toBe(200);
    const html = await answer.text();
    expect(html).toContain("Model provider key");
    expect(html).toContain(NAME);
    expect(html).toMatch(new RegExp(`datetime="${ROTATED_AT.toISOString()}"`, "i"));
    expect(html).toMatch(new RegExp(`datetime="${READ_AT.toISOString()}"`, "i"));
    expect(html).toContain("Using the current key");
    expect(html).toContain('href="https://console.provider.example/keys"');
    expect(html).toMatch(/<input[^>]*type="password"[^>]*name="value"|<input[^>]*name="value"[^>]*type="password"/);
    expect(html).not.toContain("mk-previous-0a1b2c3d");
  });

  it("claims no app beyond those that read the key, and sends the confirmation to the reads table", async () => {
    const html = await (await get()).text();
    expect(html).toContain("Each app that reads this key switches to it.");
    expect(html).toContain("once each app below shows it read the new one");
    expect(html).not.toMatch(/every app/i);
  });

  it("rotates through rotate_model_credential once confirmed, returns to the page, and puts the value in no answer or log line", async () => {
    const done = await post({ name: NAME, value: SENTINEL, confirm: "yes" });
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe(`${MODEL_CREDENTIALS_PAGE_PATH}?done=rotate`);
    expect((await store.read(NAME)).value).toBe(SENTINEL);
    const after = await (await get(true, "?done=rotate")).text();
    expect(after).toContain("Rotated.");
    expect(after).toMatch(new RegExp(`datetime="${NOW.toISOString()}"`, "i"));
    expect(after).toContain("Still on the previous key");

    // Refusals re-render the page: the pasted value is still never echoed.
    const unknown = await post({ name: "not-listed", value: SENTINEL, confirm: "yes" });
    expect(unknown.status).toBe(404);
    const malformed = await post({ name: NAME, value: `${SENTINEL} with a space`, confirm: "yes" });
    expect(malformed.status).toBe(422);
    const bodies = [await done.text(), after, await unknown.text(), await malformed.text()].join("\n");
    expect(bodies).toContain("Nothing was rotated");
    expect(bodies).not.toContain(SENTINEL);
    expect(lines.join("\n")).not.toContain(SENTINEL);
  });

  it("rotates nothing without the confirmation box, and says so", async () => {
    const answer = await post({ name: NAME, value: SENTINEL });
    expect(answer.status).toBe(400);
    const html = await answer.text();
    expect(html).toContain("Tick the box to confirm");
    expect(html).not.toContain(SENTINEL);
    expect((await store.read(NAME)).value).toBe("mk-previous-0a1b2c3d");
  });

  it("refuses a person without the admin grant, 403, on the page and on a rotation, before the form is read", async () => {
    const page = await get(false);
    expect(page.status).toBe(403);
    expect(await page.text()).not.toContain("Model provider key");
    const rotation = await post({ name: NAME, value: SENTINEL, confirm: "yes" }, false);
    expect(rotation.status).toBe(403);
    expect(await rotation.text()).not.toContain(SENTINEL);
    expect((await store.read(NAME)).value).toBe("mk-previous-0a1b2c3d");
  });

  it("refuses a cross-site rotation before authentication and before any capability", async () => {
    const answer = await post({ name: NAME, value: SENTINEL, confirm: "yes" }, true, "https://elsewhere.example");
    expect(answer.status).toBe(403);
    expect((await store.read(NAME)).value).toBe("mk-previous-0a1b2c3d");
  });
});
