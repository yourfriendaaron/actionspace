/**
 * Single sign-out (`SEC-22`): the apps a chain passes through, which comes
 * next, and the kernel's own POST that ends the session server-side. The chain
 * is registrations only (the kernel's row and agent clients take no part, each
 * app sits at the origin of its first redirect URI), and the POST never
 * redirects off the kernel's origin. A browser walks the whole chain through
 * apps built on the web-session kit: each app's session ends at its hop, each
 * hop returns to `/sign-out?after=<app>`, and the last lands signed out.
 */

import { randomBytes } from "node:crypto";
import { fakeKernelOAuth } from "@yourfriendaaron/capability/testing";
import { createWebSession } from "@yourfriendaaron/capability/web-session";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { ClientRow, ClientStore } from "../src/db/identity/protocol.js";
import { signState } from "../src/protocol/oauth.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { signOutApp } from "../src/surfaces/sign-out.js";
import { SIGN_OUT_PATH } from "../src/surfaces/sign-out-page.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import { nextInChain, signOutChain } from "../src/protocol/sign-out.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { configureFixtureIdentity } from "./identity-fixture.js";

const ORIGIN = "https://kernel.fixture.test";
const STATE_SECRET = Buffer.alloc(32, 4);
const NOW = new Date("2026-10-20T12:00:00.000Z");
const PERSON = "usr_person";

function client(overrides: Partial<ClientRow> & Pick<ClientRow, "id" | "name">): ClientRow {
  return {
    audience: `https://${overrides.name}.fixture.test`,
    redirectUris: [`https://${overrides.name}.fixture.test/auth/callback`],
    isAgentClient: false,
    clientSecretHash: undefined,
    clientSecretMac: undefined,
    ...overrides,
  };
}

/** The rows `listWebClients` hands sign-out, in the order the store returns them. */
const ROWS: ClientRow[] = [
  client({ id: "app_kernel", name: "kernel", redirectUris: [`${ORIGIN}/auth/callback`] }),
  client({ id: "app_notes", name: "notes", redirectUris: ["https://notes.fixture.test/auth/callback?first=1"] }),
  client({ id: "app_agent", name: "notes-connector", isAgentClient: true }),
  client({ id: "app_calendar", name: "calendar", redirectUris: ["https://calendar.fixture.test/cb", "https://other.fixture.test/cb"] }),
  // A row with no registered redirect and one whose first entry is not an absolute URL take no part.
  client({ id: "app_plain", name: "plain", redirectUris: [] }),
  client({ id: "app_broken", name: "broken", redirectUris: ["/not-absolute"] }),
];

function fakeClients(rows: readonly ClientRow[] = ROWS): Pick<ClientStore, "listWebClients"> {
  return { listWebClients: async () => [...rows] };
}

describe("signOutChain", () => {
  it("keeps the ordinary apps in order, at the origin of each first redirect, and skips the rest", async () => {
    await expect(signOutChain(fakeClients())).resolves.toEqual([
      { name: "notes", origin: "https://notes.fixture.test" },
      { name: "calendar", origin: "https://calendar.fixture.test" },
    ]);
  });

  it("is empty when every registered row is the kernel's, an agent's or unusable", async () => {
    await expect(signOutChain(fakeClients(ROWS.filter((row) => row.isAgentClient || row.name === "kernel")))).resolves.toEqual([]);
  });
});

describe("nextInChain", () => {
  const apps = [
    { name: "notes", origin: "https://notes.fixture.test" },
    { name: "calendar", origin: "https://calendar.fixture.test" },
  ];

  it("starts at the first app, advances one, and ends past the last", () => {
    expect(nextInChain(apps, undefined)).toEqual(apps[0]);
    expect(nextInChain(apps, "notes")).toEqual(apps[1]);
    expect(nextInChain(apps, "calendar")).toBeUndefined();
  });

  it("ends at once for a name not in the chain", () => {
    expect(nextInChain(apps, "unknown")).toBeUndefined();
    expect(nextInChain([], undefined)).toBeUndefined();
  });
});

/** The kernel's sign-out surface at `origin`, over the registered `clients`. */
function kernelSignOut(
  onSessionEnded: (subject: string, correlationId?: string) => Promise<void>,
  origin = ORIGIN,
  clients = fakeClients(),
  findBySubject: (subject: string) => Promise<unknown> = async () => undefined,
) {
  configureKernelSurfaces({
    productName: "Fixture OS",
    errorTypeBaseUri: () => "https://errors.fixture.test",
    audience: () => origin,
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
  const protocol = {
    stateSecret: STATE_SECRET,
    token: { users: { findBySubject } },
    now: () => NOW,
    authorize: { clients },
    logger: { internal: () => undefined },
    onSessionEnded,
  } as unknown as ProtocolSurfaceDeps;
  return signOutApp({
    protocol,
    origin,
    newCorrelationId: () => "cor_signout_01",
    logger: { internal: () => undefined },
  });
}

describe("POST /sign-out", () => {
  const surface = (onSessionEnded: (subject: string, correlationId?: string) => Promise<void>) => kernelSignOut(onSessionEnded);

  it("clears the session and every flow cookie and records the end once", async () => {
    const ended: { subject: string; correlationId?: string }[] = [];
    const app = surface(async (subject, correlationId) => {
      ended.push({ subject, ...(correlationId === undefined ? {} : { correlationId }) });
    });
    const session = signState(STATE_SECRET, { kind: "session", sub: PERSON }, { now: NOW });
    const flow = signState(STATE_SECRET, { kind: "flow", stateNonce: "st_nonce" }, { now: NOW });

    const response = await app.request(SIGN_OUT_PATH, {
      method: "POST",
      // The kernel's own sign-out form, and the two cookies a sign-in leaves behind (SEC-17, SEC-22).
      headers: {
        "sec-fetch-site": "same-origin",
        origin: ORIGIN,
        cookie: `k_session=${session}; k_flow=${flow}; k_flow.st_nonce_0123456=${flow}; k_flow.st_nonce_6543210=${flow}; k_flow.short=x; k_flower=x`,
      },
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(SIGN_OUT_PATH);
    const cookies = response.headers.getSetCookie();
    expect(cookies.filter((cookie) => cookie.startsWith("k_session=;")).length).toBe(1);
    for (const cookie of cookies) expect(cookie).toContain("Max-Age=0");
    expect(ended).toEqual([{ subject: PERSON, correlationId: "cor_signout_01" }]);
    // Every flow cookie a sign-in leaves behind is cleared too, so no flow outlives the session; no other cookie is.
    expect(cookies.map((cookie) => cookie.split("=")[0]).sort()).toEqual(["k_flow", "k_flow.st_nonce_0123456", "k_flow.st_nonce_6543210", "k_session"]);
  });

  for (const [why, findBySubject] of [
    // The person's sessions were ended after this one was issued: nothing left to end, and the cookies still go.
    ["an ended session", async () => ({ subject: PERSON, sessionsEndedAt: new Date(NOW.getTime() + 1000) })],
    // The cut-off read fails: the person is still signed out of this browser.
    ["a failed cut-off read", async () => { throw new Error("database unavailable"); }],
  ] as const) {
    it(`clears both cookies and records no end for ${why}`, async () => {
      const ended: string[] = [];
      const app = kernelSignOut(async (subject) => { ended.push(subject); }, ORIGIN, fakeClients(), findBySubject);
      const session = signState(STATE_SECRET, { kind: "session", sub: PERSON }, { now: NOW });
      const response = await app.request(SIGN_OUT_PATH, {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin", origin: ORIGIN, cookie: `k_session=${session}; k_flow=x` },
      });
      expect(response.status).toBe(303);
      const cookies = response.headers.getSetCookie();
      expect(cookies.filter((cookie) => cookie.startsWith("k_session=;")).length).toBe(1);
      expect(cookies.filter((cookie) => cookie.startsWith("k_flow=;")).length).toBe(1);
      expect(ended).toEqual([]);
    });
  }

  it("ends nothing when no session cookie is presented", async () => {
    const ended: string[] = [];
    const app = surface(async (subject) => {
      ended.push(subject);
    });

    const response = await app.request(SIGN_OUT_PATH, {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin", origin: ORIGIN },
    });

    expect(response.status).toBe(303);
    expect(ended).toEqual([]);
  });
});

describe("the chain through apps built on the web-session kit", () => {
  /** The kernel at the origin the kits dial, with its apps on its own site. */
  const KERNEL = "https://kernel.test";
  const APPS = ["invoices", "notes"] as const;
  const appOrigin = (name: string): string => `https://${name}.kernel.test`;

  /** One app built on the kit, signed in through its own fake kernel. */
  function kitApp(name: string) {
    const fake = fakeKernelOAuth({ redirectUris: [`${appOrigin(name)}/auth/callback`] });
    const kit = createWebSession({
      app: name,
      origin: appOrigin(name),
      redirectUri: `${appOrigin(name)}/auth/callback`,
      kernel: { dialUrl: fake.dialUrl, clientId: fake.clientId, clientSecret: fake.clientSecret, resource: fake.resource, scopes: [] },
      key: randomBytes(32),
      logger: { internal: () => undefined },
      fetch: fake.fetch,
    });
    const app = new Hono();
    app.use(kit.middleware());
    kit.mount(app);
    app.get("/", async (c) => {
      await kit.authenticate(c, (token) => fake.verify(token));
      return c.html("<p>signed in</p>");
    });
    app.onError((_err, c) => c.text("refused", 500));
    return { fake, app };
  }

  /** A browser: one cookie jar per origin, each request routed to the server at its origin. */
  function browser(servers: ReadonlyMap<string, Hono>) {
    const jars = new Map<string, Map<string, string>>();
    return {
      async go(url: string, init: { method?: string; site: string; origin?: string }) {
        const at = new URL(url);
        const server = servers.get(at.origin);
        if (server === undefined) throw new Error(`no server at ${at.origin}`);
        const jar = jars.get(at.origin) ?? new Map<string, string>();
        jars.set(at.origin, jar);
        const cookie = [...jar].map(([key, value]) => `${key}=${value}`).join("; ");
        const response = await server.request(url, {
          method: init.method ?? "GET",
          headers: {
            accept: "text/html",
            "sec-fetch-dest": "document",
            "sec-fetch-site": init.site,
            ...(init.origin === undefined ? {} : { origin: init.origin }),
            ...(cookie === "" ? {} : { cookie }),
          },
        });
        for (const line of response.headers.getSetCookie()) {
          const [pair = ""] = line.split(";");
          const name = pair.slice(0, pair.indexOf("="));
          if (/;\s*Max-Age=0\s*(;|$)/i.test(line)) jar.delete(name);
          else jar.set(name, pair.slice(pair.indexOf("=") + 1));
        }
        return { status: response.status, location: response.headers.get("location"), body: await response.text() };
      },
      set(origin: string, name: string, value: string) {
        const jar = jars.get(origin) ?? new Map<string, string>();
        jars.set(origin, jar);
        jar.set(name, value);
      },
    };
  }

  it("ends each app's session through its kit, returns to the kernel after each, and lands on the signed-out page", async () => {
    const apps = new Map(APPS.map((name) => [name, kitApp(name)]));
    const rows = [
      client({ id: "app_kernel", name: "kernel", redirectUris: [`${KERNEL}/auth/callback`] }),
      ...APPS.map((name) => client({ id: `app_${name}`, name, redirectUris: [`${appOrigin(name)}/auth/callback`] })),
    ];
    const kernel = kernelSignOut(async () => undefined, KERNEL, fakeClients(rows));
    const servers = new Map<string, Hono>([[KERNEL, kernel], ...APPS.map((name) => [appOrigin(name), apps.get(name)!.app] as const)]);
    const person = browser(servers);

    // Signed in to the kernel and to each app.
    person.set(KERNEL, "k_session", signState(STATE_SECRET, { kind: "session", sub: PERSON }, { now: NOW }));
    for (const name of APPS) {
      const { fake } = apps.get(name)!;
      const start = await person.go(`${appOrigin(name)}/auth/login`, { site: "none" });
      const back = fake.approve(start.location ?? "");
      await person.go(back, { site: "cross-site" });
      expect((await person.go(`${appOrigin(name)}/`, { site: "same-origin" })).status).toBe(200);
    }

    // The kernel's own sign-out starts the chain.
    const started = await person.go(`${KERNEL}/sign-out`, { method: "POST", site: "same-origin", origin: KERNEL });
    expect(started.status).toBe(303);
    let landing = await person.go(`${KERNEL}${started.location ?? ""}`, { site: "same-origin" });

    for (const name of APPS) {
      // The page follows itself to the app's sign-out (a refresh, as a browser does).
      const hop = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(landing.body)?.[1];
      expect(hop).toBe(`${appOrigin(name)}/auth/sign-out`);
      const out = await person.go(hop!, { site: "same-site" });
      expect(out.status).toBe(303);
      expect(out.location).toBe(`${KERNEL}/sign-out?after=${name}`);
      expect(apps.get(name)!.fake.revokedFamilies()).toBe(1);
      landing = await person.go(out.location!, { site: "same-site" });
      expect(landing.status).toBe(200);
    }

    expect(landing.body).toContain("<title>Signed out · Fixture OS</title>");
    // Every app's session is over: its page sends the person to sign in again.
    for (const name of APPS) {
      const reopened = await person.go(`${appOrigin(name)}/`, { site: "none" });
      expect(reopened.status).toBe(302);
      expect(reopened.location).toBe("/auth/login?return_to=%2F");
    }
  });

  it("an app's Sign out says one step is left, the kernel's page says leaving keeps the rest signed in, and its button ends them", async () => {
    const apps = new Map(APPS.map((name) => [name, kitApp(name)]));
    const rows = [
      client({ id: "app_kernel", name: "kernel", redirectUris: [`${KERNEL}/auth/callback`] }),
      ...APPS.map((name) => client({ id: `app_${name}`, name, redirectUris: [`${appOrigin(name)}/auth/callback`] })),
    ];
    const kernel = kernelSignOut(async () => undefined, KERNEL, fakeClients(rows));
    const servers = new Map<string, Hono>([[KERNEL, kernel], ...APPS.map((name) => [appOrigin(name), apps.get(name)!.app] as const)]);
    const person = browser(servers);
    person.set(KERNEL, "k_session", signState(STATE_SECRET, { kind: "session", sub: PERSON }, { now: NOW }));
    for (const name of APPS) {
      const { fake } = apps.get(name)!;
      const start = await person.go(`${appOrigin(name)}/auth/login`, { site: "none" });
      await person.go(fake.approve(start.location ?? ""), { site: "cross-site" });
    }

    // Sign out in Notes: its page says the step that is left, and goes on to the kernel's page.
    const out = await person.go("https://notes.kernel.test/auth/logout", { method: "POST", site: "same-origin", origin: "https://notes.kernel.test" });
    expect(out.status).toBe(200);
    expect(out.body).toContain("<p>You are signed out of this app. There is one more step on the next page to sign out of every app.</p>");
    expect(out.body).not.toContain("everywhere");
    const hop = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(out.body)?.[1];
    expect(hop).toBe("https://kernel.test/sign-out?after=notes");
    const confirm = await person.go(hop!, { site: "same-site" });
    expect(confirm.status).toBe(200);
    expect(confirm.body).toContain("Finish signing out");
    expect(confirm.body).toContain(
      "You are signed out of Notes. You are still signed in to Fixture OS and its other apps on this browser: sign out below to end those too.",
    );
    expect(confirm.body).toContain("If you leave this page, you stay signed in to them, and opening Notes again signs you back in.");
    expect(confirm.body).toContain('<form action="/sign-out" method="post">');

    // Leaving the page is what it says: the kernel's session and the other app's stand.
    expect((await person.go("https://invoices.kernel.test/", { site: "none" })).status).toBe(200);
    expect((await person.go("https://kernel.test/sign-out", { site: "none" })).body).toContain('<form action="/sign-out" method="post">');

    // The button ends the rest: each app's hop, then the signed-out page.
    const started = await person.go("https://kernel.test/sign-out", { method: "POST", site: "same-origin", origin: "https://kernel.test" });
    expect(started.status).toBe(303);
    let landing = await person.go(`https://kernel.test${started.location ?? ""}`, { site: "same-origin" });
    for (const name of APPS) {
      const next = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(landing.body)?.[1];
      expect(next).toBe(`https://${name}.kernel.test/auth/sign-out`);
      const back = await person.go(next!, { site: "same-site" });
      expect(back.location).toBe(`https://kernel.test/sign-out?after=${name}`);
      landing = await person.go(back.location!, { site: "same-site" });
    }
    expect(landing.body).toContain("You are signed out of Fixture OS and every app on this browser.");
    expect(apps.get("invoices")!.fake.revokedFamilies()).toBe(1);
    expect((await person.go("https://invoices.kernel.test/", { site: "none" })).location).toBe("/auth/login?return_to=%2F");
    expect((await person.go("https://notes.kernel.test/", { site: "none" })).location).toBe("/auth/login?return_to=%2F");
  });

  it("a hop from another site ends nothing, so no site can sign a person out of an app", async () => {
    const { fake, app } = kitApp("invoices");
    const person = browser(new Map([[appOrigin("invoices"), app]]));
    const start = await person.go(`${appOrigin("invoices")}/auth/login`, { site: "none" });
    await person.go(fake.approve(start.location ?? ""), { site: "cross-site" });

    const forged = await person.go(`${appOrigin("invoices")}/auth/sign-out`, { site: "cross-site" });

    expect(forged.status).toBe(403);
    expect(forged.location).toBeNull();
    expect(fake.calls().revoke).toBe(0);
    expect((await person.go(`${appOrigin("invoices")}/`, { site: "same-origin" })).status).toBe(200);
  });
});

// The suite replaces the process-wide configuration; restore the refusal.
afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});
