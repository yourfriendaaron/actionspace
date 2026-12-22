/**
 * The web session under `mountRest` (`API-09`): when the client sends no
 * `x-correlation-id`, the kit's `auth_failed` line and the REST surface's
 * problem answer carry one correlation id, so the id a person is shown joins
 * the line that says why their session was refused. An id the client sends
 * is the one both carry.
 */
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { Registry, createInvoker } from "../src/index.js";
import { mountRest, requestCorrelationId } from "../src/surfaces/rest.js";
import { createWebSession } from "../src/surfaces/web-session/index.js";
import { captureLogger, fakeKernelOAuth } from "../src/testing.js";
import { descriptor, testPorts } from "./helpers.js";

const ORIGIN = "https://app.test";
const SESSION = "__Host-demo_session";
const API = { accept: "application/json", "sec-fetch-dest": "empty" };

function app(declared: readonly string[] = ["crm:read"], renews = false) {
  const now = (): number => Date.parse("2026-11-06T09:00:00Z");
  const fake = fakeKernelOAuth({ now, redirectUris: [`${ORIGIN}/auth/callback`] });
  const log = captureLogger();
  const kit = createWebSession({
    app: "demo",
    origin: ORIGIN,
    redirectUri: `${ORIGIN}/auth/callback`,
    kernel: { dialUrl: fake.dialUrl, clientId: fake.clientId, clientSecret: fake.clientSecret, resource: fake.resource, scopes: declared },
    key: randomBytes(32),
    ...(renews ? { scopeRenewal: { verify: (token: string) => fake.verify(token) } } : {}),
    logger: log,
    fetch: fake.fetch,
    now,
  });
  const registry = new Registry();
  registry.define(
    descriptor({
      name: "list_firms",
      audit_action: "crm.list_firms",
      required_scope: "crm:read",
      side_effects: ["read"],
      rest: { method: "GET", path: "/v1/firms" },
    }),
  );
  const hono = new Hono();
  hono.use("*", kit.middleware());
  kit.mount(hono);
  mountRest(hono, {
    logger: log,
    registry,
    invoke: createInvoker(testPorts().ports),
    authenticate: (c) => kit.authenticate(c, (token) => fake.verify(token)),
    typeBaseUri: `${ORIGIN}/errors`,
    newCorrelationId: () => "cor_rest_minted",
    newRequestId: () => "req_01",
    build: { stamp: "test_build" },
  });
  return { hono, log, fake };
}

describe("a REST address opened as a page by a person lacking a declared scope", () => {
  it("goes to the kernel once, then is answered by its route", async () => {
    const { hono, fake } = app(["crm:read", "crm:export"], true);
    const jar = new Map<string, string>();
    const open = async (path: string) => {
      const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
      const answer = await hono.request(`${ORIGIN}${path}`, { headers: { accept: "text/html", "sec-fetch-dest": "document", cookie } });
      for (const line of answer.headers.getSetCookie()) {
        const [pair = ""] = line.split(";");
        jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
      }
      return answer;
    };
    const authorize = new URL((await open("/auth/login")).headers.get("location") ?? "");
    authorize.searchParams.set("scope", "crm:read");
    const back = new URL(fake.approve(authorize.toString()));
    await open(`${back.pathname}${back.search}`);
    // The scope was declared after that sign-in, so no mark names it.
    jar.delete("__Host-demo_scopes");

    const first = await open("/v1/firms?name=Acme");
    expect([first.status, first.headers.get("location")]).toEqual([302, "/auth/login?return_to=%2Fv1%2Ffirms%3Fname%3DAcme&renew=1"]);
    expect(await first.text()).toBe("");
    const second = await open("/v1/firms?name=Acme");
    expect(second.status).toBe(200);
    expect(second.headers.get("content-type")).toContain("application/json");
  });
});

describe("a refused session under mountRest", () => {
  it("answers with the correlation id of the kit's auth_failed line when the client sent none", async () => {
    const { hono, log } = app();
    const answer = await hono.request(`${ORIGIN}/v1/firms`, { headers: { ...API, cookie: `${SESSION}=tampered-envelope` } });
    expect(answer.status).toBe(401);
    const shown = answer.headers.get("x-correlation-id");
    expect(shown).not.toBe("cor_rest_minted");
    expect(((await answer.json()) as { correlation_id?: string }).correlation_id).toBe(shown);
    const lines = log.events("auth_failed");
    expect(lines.map((line) => line.fields["surface"])).toContain("web_session");
    expect(new Set(lines.map((line) => line.fields["correlation_id"]))).toEqual(new Set([shown]));
  });

  it("logs a request with no session cookie as credentials_missing, and a tampered cookie as session_invalid with its detail", async () => {
    const bare = app();
    const none = await bare.hono.request(`${ORIGIN}/v1/firms`, { headers: API });
    expect(none.status).toBe(401);
    expect(bare.log.events("auth_failed").map((line) => line.fields["reason"])).toEqual(["credentials_missing"]);
    expect(bare.log.events("auth_failed").map((line) => line.fields["detail"])).toEqual([undefined]);

    const forged = app();
    await forged.hono.request(`${ORIGIN}/v1/firms`, { headers: { ...API, cookie: `${SESSION}=tampered-envelope` } });
    const lines = forged.log.events("auth_failed");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line.fields["reason"]).toBe("session_invalid");
      expect(line.fields["detail"]).toBe("session_envelope_invalid");
    }
  });

  it("carries the client's own id on both", async () => {
    const { hono, log } = app();
    const answer = await hono.request(`${ORIGIN}/v1/firms`, {
      headers: { ...API, cookie: `${SESSION}=tampered-envelope`, "x-correlation-id": "cor_client_1" },
    });
    expect(answer.headers.get("x-correlation-id")).toBe("cor_client_1");
    expect(new Set(log.events("auth_failed").map((line) => line.fields["correlation_id"]))).toEqual(new Set(["cor_client_1"]));
  });
});

describe("requestCorrelationId", () => {
  it("reads the client's id, else the kit's, else mints", async () => {
    const now = (): number => Date.parse("2026-11-06T09:00:00Z");
    const fake = fakeKernelOAuth({ now, redirectUris: [`${ORIGIN}/auth/callback`] });
    const kit = createWebSession({
      app: "demo",
      origin: ORIGIN,
      redirectUri: `${ORIGIN}/auth/callback`,
      kernel: { dialUrl: fake.dialUrl, clientId: fake.clientId, clientSecret: fake.clientSecret, resource: fake.resource, scopes: ["crm:read"] },
      key: randomBytes(32),
      logger: captureLogger(),
      fetch: fake.fetch,
      now,
    });
    const bare = new Hono();
    bare.get("/id", (c) => c.text(requestCorrelationId(c, () => "cor_minted")));
    const withKit = new Hono();
    withKit.use("*", kit.middleware());
    withKit.get("/id", (c) => c.text(requestCorrelationId(c, () => "cor_minted")));
    expect(await (await bare.request(`${ORIGIN}/id`)).text()).toBe("cor_minted");
    expect(await (await bare.request(`${ORIGIN}/id`, { headers: { "x-correlation-id": "cor_client_2" } })).text()).toBe("cor_client_2");
    const kitId = await (await withKit.request(`${ORIGIN}/id`)).text();
    expect(kitId).toMatch(/^cor_[0-9a-f]{32}$/);
  });
});
