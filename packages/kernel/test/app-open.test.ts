/**
 * An app's open page, `GET /apps/<app>`, the welcome notification's link:
 * with a kernel session it redirects to the manifest's address for the app,
 * or the admin home for the kernel; without one it starts the sign-in that
 * returns to the page; with no identity provider, or for an app the manifest
 * does not name, it is not found. The target is never a request value.
 */

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signState } from "../src/protocol/oauth.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { mountAppOpen } from "../src/surfaces/app-open.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import { APP_AUDIENCE, ISSUER, MANIFEST, configureFixtureIdentity } from "./identity-fixture.js";

const STATE_SECRET = Buffer.alloc(32, 7);
const NOW = new Date("2026-11-08T12:00:00.000Z");
const PROVIDER = {
  authorizeEndpoint: "https://idp.test/authorize",
  tokenEndpoint: "https://idp.test/token",
  clientId: "client",
  clientSecret: "secret",
  redirectUri: `${ISSUER}/authorize/callback`,
};

function page(withProvider = true, sessionsEndedAt?: Date): Hono {
  const person = { subject: "usr_person", idpSub: "fixture", email: "a@fixture.test", ...(sessionsEndedAt ? { sessionsEndedAt } : {}) };
  const protocol = {
    stateSecret: STATE_SECRET,
    token: { users: { findBySubject: async () => (sessionsEndedAt ? person : undefined) } },
    now: () => NOW,
    logger: { internal: () => undefined },
    ...(withProvider ? { provider: PROVIDER, establishSession: async () => undefined } : {}),
  } as unknown as ProtocolSurfaceDeps;
  const app = new Hono();
  mountAppOpen(app, { protocol, newCorrelationId: () => "cor_app_open", logger: { internal: () => undefined } });
  return app;
}

const signedIn = { cookie: `k_session=${signState(STATE_SECRET, { kind: "session", sub: "usr_person" }, { now: NOW })}` };

beforeEach(() => {
  configureKernelSurfaces({
    productName: "Fixture OS",
    errorTypeBaseUri: () => "https://errors.fixture.test",
    audience: () => ISSUER,
    port: () => 3001,
    assets: {
      consentStylesheet: new URL("https://assets.fixture.test/consent.css"),
      adminStylesheet: new URL("https://assets.fixture.test/admin.css"),
      liveScript: new URL("https://assets.fixture.test/admin-live.js"),
      fonts: new URL("https://assets.fixture.test/fonts/"),
      icons: [{ path: "/favicon.svg", file: new URL("https://assets.fixture.test/favicon.svg"), contentType: "image/svg+xml" }],
    },
    identityProvider: () => async () => ({ idpSub: "fixture", email: "a@fixture.test" }),
    logger: () => ({ internal: () => undefined }),
    cookieNames: { session: "k_session", flow: "k_flow" },
  });
  configureFixtureIdentity();
});

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("GET /apps/<app>", () => {
  it("sends a signed-in person to the app's manifest address, or the kernel's admin home", async () => {
    const notes = await page().request("/apps/notes", { headers: signedIn });
    expect(notes.status).toBe(302);
    expect(notes.headers.get("location")).toBe(APP_AUDIENCE);
    expect(notes.headers.get("cache-control")).toBe("private, no-store");
    const kernel = await page().request("/apps/kernel", { headers: signedIn });
    expect(kernel.headers.get("location")).toBe(`${ISSUER}/`);
  });

  it("opens an app whose name is one character, any name the configuration accepts", async () => {
    configureFixtureIdentity({
      manifest: () => ({ ...MANIFEST, apps: [...MANIFEST.apps, { name: "x", base_url: "https://x.fixture.test" }] }) as typeof MANIFEST,
    });
    const response = await page().request("/apps/x", { headers: signedIn });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://x.fixture.test");
  });

  it("starts the sign-in for a session issued at or before the person's cut-off, and opens the app for one issued after it", async () => {
    const ended = await page(true, NOW).request("/apps/notes", { headers: signedIn });
    expect(ended.status).toBe(302);
    expect(ended.headers.get("location")).toMatch(/^https:\/\/idp\.test\/authorize\?/);
    const earlier = new Date(NOW.getTime() - 1000);
    const later = await page(true, earlier).request("/apps/notes", { headers: signedIn });
    expect(later.headers.get("location")).toBe(APP_AUDIENCE);
  });

  it("starts the sign-in without a session, returning to the page through the flow cookie", async () => {
    const response = await page().request("/apps/notes");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toMatch(/^https:\/\/idp\.test\/authorize\?/);
    expect(response.headers.getSetCookie().some((cookie) => cookie.startsWith("k_flow="))).toBe(true);
  });

  it("is not found for an app the manifest does not name, a malformed name, or no identity provider", async () => {
    const refusals = [
      await page().request("/apps/elsewhere", { headers: signedIn }),
      await page().request("/apps/Not_A_Name", { headers: signedIn }),
      await page(false).request("/apps/notes"),
    ];
    for (const response of refusals) {
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(response.headers.get("x-correlation-id")).toBe("cor_app_open");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("content-security-policy")).toBeTruthy();
      const body = (await response.json()) as { status: number; code: string; correlation_id: string };
      expect(body).toMatchObject({ status: 404, code: "not_found", correlation_id: "cor_app_open" });
    }
  });
});
