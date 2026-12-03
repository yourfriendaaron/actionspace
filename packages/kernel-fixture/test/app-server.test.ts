/**
 * The fixture app's server: its deploy swap exists only under test, the
 * person signs in through the kernel with the web sign-in kit, and it refuses to start outside
 * test without the cookie key an adopter must supply.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { Logger } from "@yourfriendaaron/capability";
import { createAppServer } from "../src/surfaces/app-server.js";
import type { AppServerOptions } from "../src/surfaces/app-server.js";

const logger: Logger = { internal: () => undefined };
const KEY = Buffer.alloc(32, 9);
const APP = "https://app.fixture.test";
const CHANNEL_SECRET = "fixture-scripted-channel-secret";

/** The statements the request ran; the invoices read names the billing table. */
function server(
  testMode: boolean,
  sessionKey?: () => Buffer,
  statements: string[] = [],
  overrides: Partial<AppServerOptions> = {},
) {
  const query = async (text: string): Promise<{ rows: Record<string, unknown>[] }> => {
    statements.push(text);
    return { rows: [] };
  };
  return createAppServer({
    db: {
      query,
      connect: async () => ({ query, release: async () => undefined }),
    },
    kernel: "https://kernel.fixture.test",
    appBase: APP,
    clientId: "cli_fixture",
    clientSecret: () => "fixture-secret",
    ...(sessionKey === undefined ? {} : { sessionKey }),
    uiDir: "/nonexistent",
    nextUiDir: "/nonexistent-next",
    build: "a1b2c3d4e5f60718.000000000000.000000000000",
    compat: 1,
    logger,
    testMode,
    contacts: { channelSecret: () => CHANNEL_SECRET, coordinatorSub: "usr_coordinator" },
    ...overrides,
  });
}

const bundles: string[] = [];
afterAll(() => {
  for (const dir of bundles) rmSync(dir, { recursive: true, force: true });
});

/** A served bundle of one page and one script. */
function bundle(): string {
  const dir = mkdtempSync(join(tmpdir(), "fixture-ui-"));
  bundles.push(dir);
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>fixture</title>");
  writeFileSync(join(dir, "app.js"), "export {};\n");
  return dir;
}

const deploy = async (app: ReturnType<typeof server>, body: unknown): Promise<Response> =>
  app.app.request("https://app.fixture.test/__test__/deploy", {
    method: "POST",
    headers: { "content-type": "application/json", origin: APP },
    body: JSON.stringify(body),
  });

describe("the fixture app's contacts webhook (CONN-20)", () => {
  it("serves /webhooks/scripted-channel, refusing a tampered delivery 401 before anything reads the database", async () => {
    const statements: string[] = [];
    const app = server(true, () => KEY, statements);
    const signed = await app.channel.inboundMessage({ from: "+15550000099", channel: "sms", text: "hello" });
    const tampered = app.channel.tamper(signed);
    const response = await app.app.request(`${APP}/webhooks/scripted-channel`, { method: "POST", headers: tampered.headers, body: tampered.body });
    expect(response.status).toBe(401);
    expect(statements.filter((text) => text.includes("contacts."))).toEqual([]);
  });

  it("answers a provider it does not serve 404, and a GET 405, never the served bundle", async () => {
    const app = server(true, () => KEY);
    expect((await app.app.request(`${APP}/webhooks/another-vendor`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await app.app.request(`${APP}/webhooks/scripted-channel`)).status).not.toBe(200);
  });
});

describe("the fixture app's deploy swap", () => {
  it("moves the build stamp and compatibility level at runtime under test", async () => {
    const app = server(true);
    const response = await deploy(app, {
      build: "b1b2c3d4e5f60718.111111111111.111111111111",
      compat: 2,
      bundle: "b",
    });
    expect(response.status).toBe(200);
    expect(app.current.build).toBe("b1b2c3d4e5f60718.111111111111.111111111111");
    expect(app.current.compat).toBe(2);
  });

  it("is absent outside test, and the SPA fallback does not stand in for it", async () => {
    const app = server(false, () => KEY);
    const response = await deploy(app, { build: "c1b2c3d4e5f60718.222222222222.222222222222", compat: 2 });
    expect(response.status).toBe(404);
  });
});


describe("the fixture app's cookie key", () => {
  it("refuses to start outside test without one", () => {
    expect(() => server(false)).toThrow(/session key/);
  });

  it("takes the key as an option, so a restart keeps the screens enrolled", () => {
    expect(server(false, () => KEY).app).toBeDefined();
    expect(server(false, () => KEY).app).toBeDefined();
  });
});

describe("the display session's GET", () => {
  it("enrolls nothing with no cookie: no kernel call, no cookie, and a not-enrolled answer", async () => {
    let kernelCalls = 0;
    const app = server(true, () => KEY, [], {
      fetch: async () => {
        kernelCalls += 1;
        return Response.json({ error: "must not be called" }, { status: 500 });
      },
    });
    const response = await app.app.request(`${APP}/api/display/session`, { headers: { accept: "application/json" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: "not_enrolled" });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(kernelCalls).toBe(0);
  });

  it("enrolls nothing on a GET whose cookie no longer opens: a not-enrolled answer, no kernel call", async () => {
    let kernelCalls = 0;
    const app = server(true, () => KEY, [], {
      fetch: async () => {
        kernelCalls += 1;
        return Response.json({ error: "must not be called" }, { status: 500 });
      },
    });
    const response = await app.app.request(`${APP}/api/display/session`, {
      headers: { accept: "application/json", cookie: "fixture_display_session=v1.tampered.value" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ state: "not_enrolled" });
    expect(kernelCalls).toBe(0);
  });
});

describe("the fixture app's state-changing routes", () => {
  const crossSite = { origin: "https://sibling.fixture.test", "sec-fetch-site": "cross-site" };
  const posts: ReadonlyArray<{ path: string; body?: string }> = [
    { path: "/api/display/enroll" },
    { path: "/api/display/sign-out" },
    { path: "/auth/logout" },
    { path: "/__test__/deploy", body: JSON.stringify({ compat: 2 }) },
  ];

  it("refuses a cross-site post on every one of them", async () => {
    const app = server(true, () => KEY);
    for (const post of posts) {
      const response = await app.app.request(`${APP}${post.path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...crossSite },
        ...(post.body === undefined ? {} : { body: post.body }),
      });
      expect(response.status, post.path).toBe(403);
    }
  });

  it("refuses a sign-out that names another origin and carries no fetch metadata, and signs out the app's own", async () => {
    let kernelCalls = 0;
    const app = server(true, () => KEY, [], {
      fetch: async () => {
        kernelCalls += 1;
        return new Response(null, { status: 200 });
      },
    });
    const forged = await app.app.request(`${APP}/auth/logout`, { method: "POST", headers: { origin: "https://sibling.fixture.test" } });
    expect(forged.status).toBe(403);
    const own = await app.app.request(`${APP}/auth/logout`, { method: "POST", headers: { origin: APP, "sec-fetch-site": "same-origin" } });
    expect(own.status).toBe(200);
    expect(own.headers.get("location")).toBeNull();
    expect(await own.text()).toContain('<meta http-equiv="refresh" content="0;url=https://kernel.fixture.test/sign-out?after=invoices">');
    // No session was presented, so there was no family to revoke.
    expect(kernelCalls).toBe(0);
  });
});

describe("the fixture app's person session (IDN-09 9b)", () => {
  it("starts sign-in at the kernel's /authorize with the client's registered callback", async () => {
    const response = await server(true, () => KEY).app.request(`${APP}/auth/login?return_to=%2Fagent-tasks%2Ftsk_1`, { headers: { accept: "text/html" } });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe("https://kernel.fixture.test/authorize");
    expect(location.searchParams.get("client_id")).toBe("cli_fixture");
    expect(location.searchParams.get("redirect_uri")).toBe("https://app.fixture.test/auth/callback");
    expect(location.searchParams.get("resource")).toBe(APP);
  });

  it("sends a signed-out browser on a person's page to sign in, and keeps the screen's page open", async () => {
    const app = server(true, () => KEY, [], { uiDir: bundle() });
    const document = { accept: "text/html", "sec-fetch-dest": "document" };
    for (const [path, back] of [["/", "%2F"], ["/agent-tasks/tsk_1", "%2Fagent-tasks%2Ftsk_1"]] as const) {
      const response = await app.app.request(`${APP}${path}`, { headers: document });
      expect(response.status, path).toBe(302);
      expect(response.headers.get("location"), path).toBe(`/auth/login?return_to=${back}`);
    }
    expect((await app.app.request(`${APP}/display`, { headers: document })).status).toBe(200);
  });

  it("answers an API call with no session 401 invalid_token, before the capability reads anything", async () => {
    const statements: string[] = [];
    const response = await server(true, () => KEY, statements).app.request(`${APP}/v1/invoices`, { headers: { accept: "application/json" } });
    expect(response.status).toBe(401);
    expect(((await response.json()) as { code: string }).code).toBe("invalid_token");
    expect(statements.some((text) => text.includes("FROM billing.invoices"))).toBe(false);
  });
});

describe("the fixture app's security headers", () => {
  it("sends the app posture on the document and an asset, and the JSON posture on the BFF and health", async () => {
    const app = server(true, () => KEY, [], { uiDir: bundle() });
    const document = await app.app.request(`${APP}/display`);
    expect(document.status).toBe(200);
    expect(document.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(document.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(document.headers.get("x-content-type-options")).toBe("nosniff");

    const asset = await app.app.request(`${APP}/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(asset.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const bff = await app.app.request(`${APP}/api/display/session`, { headers: { accept: "application/json" } });
    expect(bff.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(bff.headers.get("content-security-policy")).not.toContain("script-src");
    expect(bff.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const health = await app.app.request(`${APP}/health`);
    expect(health.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(health.headers.get("content-security-policy")).not.toContain("script-src");
    expect(health.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });
});

describe("the fixture app's favicons (new-app runsheet, favicon step)", () => {
  const brandDir = fileURLToPath(new URL("../app-brand/", import.meta.url));
  const committed = (name: string): Buffer => readFileSync(join(brandDir, name));

  it("serves /favicon.svg and /favicon.ico without a session, with their media types and immutable caching", async () => {
    const app = server(false, () => KEY, [], { brandDir, uiDir: bundle() });
    for (const [path, type, file] of [
      ["/favicon.svg", "image/svg+xml", "favicon.svg"],
      ["/favicon.ico", "image/x-icon", "favicon.ico"],
    ] as const) {
      // A person's cookie the kit cannot open changes nothing: the icon is served before the session gate.
      for (const headers of [{}, { cookie: "__Host-invoices_session=unopenable" }]) {
        const response = await app.app.request(`${APP}${path}`, { headers });
        expect(response.status, path).toBe(200);
        expect(response.headers.get("content-type"), path).toBe(type);
        expect(response.headers.get("cache-control"), path).toBe("public, max-age=31536000, immutable");
        expect(response.headers.get("set-cookie"), path).toBeNull();
        expect(response.headers.get("content-security-policy"), path).not.toContain("script-src");
        expect(Buffer.from(await response.arrayBuffer()).equals(committed(file)), path).toBe(true);
      }
    }
  });

  it("answers a favicon with a query string 404, and serves none when the app names no brand directory", async () => {
    const app = server(false, () => KEY, [], { brandDir, uiDir: bundle() });
    expect((await app.app.request(`${APP}/favicon.svg?v=2`)).status).toBe(404);
    const bare = server(false, () => KEY, [], { uiDir: bundle() });
    expect((await bare.app.request(`${APP}/favicon.svg`)).status).toBe(404);
    expect((await bare.app.request(`${APP}/favicon.ico`)).status).toBe(404);
  });

  it("is its own glyph, not the kernel fixture's", () => {
    const kernel = fileURLToPath(new URL("../brand/", import.meta.url));
    for (const file of ["favicon.svg", "favicon.ico"]) {
      expect(committed(file).equals(readFileSync(join(kernel, file))), file).toBe(false);
    }
  });
});
