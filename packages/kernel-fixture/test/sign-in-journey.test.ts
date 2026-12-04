/**
 * `IDN-09` 9b, the check `sign-in-journey`, against the real kernel: the
 * fixture app's person session, `createWebSession` mounted by
 * `createAppServer`, passes the sign-in journey's eleven cases with
 * `@yourfriendaaron/kernel` itself judging every code, PKCE verifier,
 * rotation and revocation. The kernel runs in process on a real PostgreSQL
 * (`migrate`, `reconcile`, the cold start registering the invoices web client
 * with `/auth/callback`), and a person approves at its `/authorize` through
 * the fixture Google issuer and the consent page, as a browser does.
 *
 * Also: a refresh token presented again after it rotated revokes its whole
 * family (`JWT-16`), so the token the replay's victim still holds is refused
 * too.
 *
 * Also: scope renewal. What a person's grants carry, and when a consent page
 * shows, are the kernel's to decide, so both are read from it.
 *
 * Runs in the live tier (`vitest.config.ts`), which holds the database.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { EnvironmentManifest, Logger } from "@yourfriendaaron/capability";
import { createKernelVerifier } from "@yourfriendaaron/capability/jwt";
import { createWebSession } from "@yourfriendaaron/capability/web-session";
import { expectSignInJourney } from "@yourfriendaaron/capability/testing";
import { applyMigrations, RUNTIME_PG_MIGRATIONS } from "@yourfriendaaron/runtime-pg";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import { createRefreshTokenStore } from "@yourfriendaaron/kernel/db/identity/protocol";
import { createKernelUserStore } from "@yourfriendaaron/kernel/db/identity/users";
import { createGrantStore, grantRole } from "@yourfriendaaron/kernel/domain/grants";
import { kernelIdentity } from "@yourfriendaaron/kernel/identity/policy";
import { createKernelLogger } from "@yourfriendaaron/kernel/log-events";
import { createKernelApp } from "@yourfriendaaron/kernel/surfaces/server";
import { writeAppMigrations } from "../src/app/migrations.js";
import { INVOICES_APP, INVOICES_CAPABILITY_SNAPSHOT } from "../src/kernel.js";
import { createAppServer } from "../src/surfaces/app-server.js";
import { AUTHORIZE_ENDPOINT, createFixtureGoogle, GOOGLE_FIXTURE_ORIGIN, JWKS_URI, TOKEN_ENDPOINT } from "./fixture-google.js";
import type { FixtureGoogle, FixturePerson } from "./fixture-google.js";
import { liveDbConfig } from "./live/env.js";
import { startFixtureKernel } from "./start-kernel.js";
import type { FixtureKernel } from "./start-kernel.js";

const ISSUER = "https://kernel.fixture.example.com";
const APP = "https://invoices.fixture.example.com";
const CALLBACK = `${APP}/auth/callback`;
const DOMAIN = "example.com";
const GOOGLE_CLIENT_ID = "kernel-fixture.apps.googleusercontent.test";
const GOOGLE_CLIENT_SECRET = "fixture-google-client-secret";

/** The person the journey signs in, and the one the replay check signs in, each holding the invoices role. */
const JOURNEY_PERSON = { subject: "usr_journeyperson", google: { sub: "104331002998877669001", email: `journey@${DOMAIN}`, hd: DOMAIN, name: "Journey" } };
const REPLAY_PERSON = { subject: "usr_replayperson", google: { sub: "104331002998877669002", email: `replay@${DOMAIN}`, hd: DOMAIN, name: "Replay" } };
/** The person whose one session two host copies of the app refresh at once. */
const COPIES_PERSON = { subject: "usr_copiesperson", google: { sub: "104331002998877669003", email: `copies@${DOMAIN}`, hd: DOMAIN, name: "Copies" } };

const MANIFEST: EnvironmentManifest = {
  environment: "production",
  issuer: ISSUER,
  apps: [
    { name: "kernel", base_url: ISSUER },
    { name: "invoices", base_url: APP },
  ],
  resources: [ISSUER, APP],
  clients: [{ id: "invoices", kind: "app", redirect_uris: [CALLBACK] }],
  hostnames: ["kernel.fixture.example.com", "invoices.fixture.example.com"],
  identity_provider: {
    kind: "tenant",
    tenant: DOMAIN,
    relying_party: { client_id: GOOGLE_CLIENT_ID, redirect_uri: `${ISSUER}/authorize/callback` },
  },
  secrets: [{ name: "GOOGLE_CLIENT_SECRET", store: "vault" }],
};

let fixture: FixtureKernel | undefined;
let db: IsolatedDatabase;
let google: FixtureGoogle;
let kernel: Hono;
let clientId: string;
let clientSecret: string;
/** How far the kernel's clock runs ahead of the wall clock: a test moves it and puts it back. */
let kernelAheadMs = 0;
let scratch: string;
let uiDir: string;

/** The kernel's own HTTP surface, in process: its token, revocation and JWKS endpoints. */
const kernelFetch = (async (input: string | URL | Request, init?: RequestInit) => kernel.fetch(new Request(input, init))) as typeof globalThis.fetch;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "kernel-fixture-journey-"));
  // A bundle of one page: the journey reads the page's status, never its markup.
  uiDir = mkdtempSync(join(scratch, "ui-"));
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>invoices</title>");
  const migrations = mkdtempSync(join(scratch, "migrations-"));
  writeAppMigrations(migrations);

  google = await createFixtureGoogle({ clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
  // Google's code exchange and the app's JWKS read are the only global fetches: each reaches its fixture, nothing else.
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new Request(input, init).url;
    if (url.startsWith(GOOGLE_FIXTURE_ORIGIN)) return google.fetch(input, init);
    if (url.startsWith(`${ISSUER}/`)) return kernelFetch(input, init);
    throw new TypeError(`the journey reaches no network: ${new URL(url).origin}`);
  });

  const outputDir = join(scratch, "cold-start");
  fixture = await startFixtureKernel({
    live: liveDbConfig,
    prefix: "kernel_fixture_journey",
    logger: createKernelLogger({ write: () => undefined }),
    now: () => new Date(Date.now() + kernelAheadMs),
    settings: (database) => ({
      databaseRoles: database.databaseRoles,
      databaseUrl: () => database.databaseUrl,
      migrationDatabaseUrl: () => database.migrationDatabaseUrl,
      manifest: MANIFEST,
      apps: [{ ...INVOICES_APP, roles: [...INVOICES_APP.roles, { name: "invoices.reader", label: "invoices reading", scopes: ["invoices:read"] }] }],
      capabilitySnapshots: { invoices: INVOICES_CAPABILITY_SNAPSHOT },
      machineGrants: [],
      appName: "invoices",
      inviteEmailDomain: DOMAIN,
      google: {
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: () => GOOGLE_CLIENT_SECRET,
        hostedDomain: DOMAIN,
        authorizeEndpoint: AUTHORIZE_ENDPOINT,
        tokenEndpoint: TOKEN_ENDPOINT,
        jwksUri: JWKS_URI,
        jwksFetch: (url, options) => google.fetch(url, options),
      },
      secrets: {
        signingKeyEncryptionKey: () => Buffer.alloc(32, 7),
        protocolStateSecret: () => Buffer.alloc(32, 9),
        clientSecretMacKey: () => Buffer.alloc(32, 11),
      },
      build: { revision: "0f1e2d3c4b5a6978", lock: "a1b2c3d4e5f6" },
      coldStart: { redirectUris: [CALLBACK], outputDir: () => outputDir },
      logger: (build?: string) => createKernelLogger({ ...(build === undefined ? {} : { build }), write: () => undefined }),
    }),
  });
  db = fixture.db;
  clientId = fixture.coldStart.web_client.client_id;
  clientSecret = readFileSync(join(outputDir, fixture.coldStart.web_client.secret_file), "utf8");

  // Each person exists and holds the invoices role before their first sign-in.
  for (const person of [JOURNEY_PERSON, REPLAY_PERSON, COPIES_PERSON]) {
    await createKernelUserStore(fixture.owner).upsertByExternalSubject({
      idpSub: person.google.sub,
      email: person.google.email,
      displayName: person.google.name,
      newSubject: person.subject,
      seenAt: new Date(),
    });
    await grantRole(createGrantStore(fixture.owner), { userSubject: person.subject, appName: "invoices", roleName: "invoices.user", grantedBy: "operator:fixture" });
  }

  const connection = await db.connect();
  try {
    await applyMigrations(connection, { app: "runtime-pg-fixture", dir: RUNTIME_PG_MIGRATIONS, roleSplit: false });
    await applyMigrations(connection, { app: "invoices", dir: migrations, roleSplit: false });
  } finally {
    await connection.release();
  }
  kernel = createKernelApp(fixture.runtime);
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await fixture?.close();
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
});

/** One person's browser at the kernel: its cookies persist, so a second sign-in finds the kernel session and the stored consent. */
class KernelBrowser {
  private readonly jar = new Map<string, string>();
  /** The consent pages this person has been shown. */
  consentPages = 0;
  /** What the person presses on one. */
  decision: "approve" | "deny" = "approve";

  constructor(private readonly person: FixturePerson) {}

  private async request(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
    const cookie = [...this.jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await kernel.fetch(
      new Request(url, {
        method: init.method ?? "GET",
        headers: { accept: "text/html", "sec-fetch-dest": "document", ...(init.headers ?? {}), ...(cookie === "" ? {} : { cookie }) },
        ...(init.body === undefined ? {} : { body: init.body }),
        redirect: "manual",
      }),
    );
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      if (/Max-Age=0/i.test(line)) this.jar.delete(pair.slice(0, at));
      else this.jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  }

  /** From the app's authorize URL to the callback URL the kernel sends the browser back to, approving as the person. */
  async approve(authorizeUrl: string): Promise<string> {
    let url = authorizeUrl;
    for (let hop = 0; hop < 8; hop += 1) {
      if (url.startsWith(CALLBACK)) return url;
      if (url.startsWith(AUTHORIZE_ENDPOINT)) {
        // The person at Google: the browser returns to the kernel's callback with a code.
        const state = new URL(url).searchParams.get("state") ?? "";
        url = `${ISSUER}/authorize/callback?${new URLSearchParams({ state, code: google.issueCode(this.person) }).toString()}`;
        continue;
      }
      const response = await this.request(url);
      const location = response.headers.get("location");
      if (location !== null) {
        url = new URL(location, url).toString();
        continue;
      }
      url = await this.answer(await response.text());
    }
    throw new Error(`the kernel did not send the browser back to ${CALLBACK}`);
  }

  /** A consent page is approved with its own form; a return page names where it sends the browser. */
  private async answer(html: string): Promise<string> {
    const back = /url=([^"]+)"/.exec(html)?.[1];
    if (back !== undefined) return decode(back);
    expect(html).toContain('value="approve"');
    this.consentPages += 1;
    const fields = new URLSearchParams();
    for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"\/?>/g)) fields.set(decode(match[1] ?? ""), decode(match[2] ?? ""));
    fields.set("decision", this.decision);
    const approved = await this.request(`${ISSUER}/authorize`, {
      method: "POST",
      headers: { origin: ISSUER, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
      body: fields.toString(),
    });
    const location = approved.headers.get("location");
    if (location !== null) return location;
    const href = /url=([^"]+)"/.exec(await approved.text())?.[1];
    if (href === undefined) throw new Error(`the consent approval answered ${String(approved.status)} with no way back`);
    return decode(href);
  }
}

function decode(text: string): string {
  return text.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">");
}

it("passes the sign-in journey against the real kernel (IDN-09b)", async () => {
  const person = new KernelBrowser(JOURNEY_PERSON.google);
  // Throws listing every failed case; the check sign-in-journey requires this call, awaited and never skipped.
  const report = await expectSignInJourney({
    app: "invoices",
    origin: APP,
    api: "/v1/invoices",
    kernel: { fetch: kernelFetch, approve: (url) => person.approve(url) },
    // The kernel answers over PostgreSQL, so a token call gets more than the in-memory fake's default.
    tokenDeadlineMs: 2_000,
    caseTimeoutMs: 60_000,
    create: (deps) =>
      createAppServer({
        db: { query: (text, values) => db.raw(text, values), connect: () => db.connect() },
        kernel: ISSUER,
        appBase: APP,
        clientId,
        clientSecret: () => clientSecret,
        sessionKey: () => randomBytes(32),
        uiDir,
        nextUiDir: uiDir,
        build: "a1b2c3d4e5f60718.000000000000.000000000000",
        compat: 1,
        logger: deps.logger,
        testMode: false,
        fetch: deps.fetch,
        now: deps.now,
        tokenDeadlineMs: deps.tokenDeadlineMs,
        contacts: { channelSecret: () => "fixture-journey-scripted-channel-secret", coordinatorSub: JOURNEY_PERSON.subject },
      }).app,
  });
  expect(report.cases.map((c) => c.ok)).toEqual(Array.from({ length: 11 }, () => true));
}, 600_000);

it("revokes the whole refresh family when a rotated refresh token is presented again (JWT-16)", async () => {
  const verifier = randomBytes(32).toString("base64url");
  const authorize = `${ISSUER}/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope: "invoices:read",
    state: "replay-state-value",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: APP,
  }).toString()}`;
  const back = new URL(await new KernelBrowser(REPLAY_PERSON.google).approve(authorize));
  const token = (form: Record<string, string>) =>
    kernelFetch(`${ISSUER}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...form, client_id: clientId, client_secret: clientSecret, resource: APP }).toString(),
    });
  const issued = await token({ grant_type: "authorization_code", code: back.searchParams.get("code") ?? "", code_verifier: verifier, redirect_uri: CALLBACK });
  expect(issued.status).toBe(200);
  const first = ((await issued.json()) as { refresh_token: string }).refresh_token;

  const rotated = await token({ grant_type: "refresh_token", refresh_token: first });
  expect(rotated.status).toBe(200);
  const second = ((await rotated.json()) as { refresh_token: string }).refresh_token;
  expect(second).not.toBe(first);
  const rotatedAgain = await token({ grant_type: "refresh_token", refresh_token: second });
  expect(rotatedAgain.status).toBe(200);
  const third = ((await rotatedAgain.json()) as { refresh_token: string }).refresh_token;
  expect(third).not.toBe(second);

  // A grandparent of the live token again, inside the overlap window or not:
  // refused, and the family it belongs to ends with it.
  const replayed = await token({ grant_type: "refresh_token", refresh_token: first });
  expect(replayed.status).toBe(400);
  expect(((await replayed.json()) as { error: string }).error).toBe("invalid_grant");
  const victim = await token({ grant_type: "refresh_token", refresh_token: third });
  expect(victim.status).toBe(400);
  expect(((await victim.json()) as { error: string }).error).toBe("invalid_grant");
}, 60_000);

it("serves the direct parent again under 10 s, and revokes the family when it comes back at 10 s (JWT-16)", async () => {
  const token = (form: Record<string, string>) =>
    kernelFetch(`${ISSUER}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...form, client_id: clientId, client_secret: clientSecret, resource: APP }).toString(),
    });
  const refreshOf = async (response: Response) => {
    expect(response.status).toBe(200);
    return ((await response.json()) as { refresh_token: string }).refresh_token;
  };
  /** A fresh family for the replay person: its first refresh token. */
  const family = async (state: string) => {
    const verifier = randomBytes(32).toString("base64url");
    const authorize = `${ISSUER}/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      scope: "invoices:read",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: APP,
    }).toString()}`;
    const back = new URL(await new KernelBrowser(REPLAY_PERSON.google).approve(authorize));
    return refreshOf(await token({ grant_type: "authorization_code", code: back.searchParams.get("code") ?? "", code_verifier: verifier, redirect_uri: CALLBACK }));
  };

  try {
    // Under the window: the direct parent gets a fresh pair and the family stays live.
    const first = await family("window-inside-state");
    const second = await refreshOf(await token({ grant_type: "refresh_token", refresh_token: first }));
    kernelAheadMs = 5_000;
    const sibling = await refreshOf(await token({ grant_type: "refresh_token", refresh_token: first }));
    expect(new Set([first, second, sibling]).size).toBe(3);
    await refreshOf(await token({ grant_type: "refresh_token", refresh_token: sibling }));

    // At the window: the direct parent is a replay, and the live child ends with it.
    kernelAheadMs = 0;
    const parent = await family("window-outside-state");
    const live = await refreshOf(await token({ grant_type: "refresh_token", refresh_token: parent }));
    kernelAheadMs = 10_000;
    const replayed = await token({ grant_type: "refresh_token", refresh_token: parent });
    expect(replayed.status).toBe(400);
    expect(((await replayed.json()) as { error: string }).error).toBe("invalid_grant");
    const victim = await token({ grant_type: "refresh_token", refresh_token: live });
    expect(victim.status).toBe(400);
    expect(((await victim.json()) as { error: string }).error).toBe("invalid_grant");
  } finally {
    kernelAheadMs = 0;
  }
}, 60_000);

it("keeps one session signed in when two host copies refresh it at once (JWT-16, IDN-09b)", async () => {
  // Two copies of the app, as a serverless host runs them: one session key, one
  // kernel client, no memory in common. Their clock is the app's, so moving it
  // past the access token's lifetime makes every copy redeem.
  let at = Date.now();
  const key = randomBytes(32);
  const quiet: Logger = { internal: () => undefined };
  const copy = () =>
    createAppServer({
      db: { query: (text, values) => db.raw(text, values), connect: () => db.connect() },
      kernel: ISSUER,
      appBase: APP,
      clientId,
      clientSecret: () => clientSecret,
      sessionKey: () => key,
      uiDir,
      nextUiDir: uiDir,
      build: "a1b2c3d4e5f60718.000000000000.000000000000",
      compat: 1,
      logger: quiet,
      testMode: false,
      fetch: kernelFetch,
      now: () => at,
      tokenDeadlineMs: 2_000,
      contacts: { channelSecret: () => "fixture-journey-scripted-channel-secret", coordinatorSub: COPIES_PERSON.subject },
    }).app;
  const [first, second, third] = [copy(), copy(), copy()];
  const jar = new Map<string, string>();
  const SESSION = "__Host-invoices_session";
  const send = async (app: Hono, path: string, headers: Record<string, string>): Promise<Response> => {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    return app.fetch(new Request(`${APP}${path}`, { headers: { ...headers, ...(cookie === "" ? {} : { cookie }) }, redirect: "manual" }));
  };
  const keep = (response: Response) => {
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const eq = pair.indexOf("=");
      if (/;\s*Max-Age=0\s*(;|$)/i.test(line)) jar.delete(pair.slice(0, eq));
      else jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  };
  const DOCUMENT = { accept: "text/html", "sec-fetch-dest": "document" };
  const API = { accept: "application/json", "sec-fetch-dest": "empty" };

  const start = await send(first, "/auth/login", DOCUMENT);
  expect(start.status).toBe(302);
  keep(start);
  const back = new URL(await new KernelBrowser(COPIES_PERSON.google).approve(start.headers.get("location") ?? ""));
  const callback = await send(first, `${back.pathname}${back.search}`, DOCUMENT);
  expect(callback.status).toBe(302);
  keep(callback);
  expect(jar.has(SESSION)).toBe(true);

  // A page load past the access token's lifetime: its requests reach both
  // copies at once, each redeeming the same refresh token.
  at += 16 * 60 * 1000;
  const load = await Promise.all([first, second, first, second].map((app) => send(app, "/v1/invoices", API)));
  expect(load.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  for (const response of load) keep(response);

  // The cookie the browser kept still refreshes at a third copy, past the next lifetime and the overlap window.
  at += 16 * 60 * 1000;
  const later = await send(third, "/v1/invoices", API);
  expect(later.status).toBe(200);
}, 60_000);

/** One person, their browser and an app that renews, each consent page counted so a test says exactly when one shows. */
function renewalWorld(google: FixturePerson) {
  // The app's own clock: it times the marks and cookies, while the kernel and the verifier read theirs.
  let at = Date.parse("2026-11-06T09:00:00Z");
  const key = randomBytes(32);
  const verifier = createKernelVerifier({ issuer: ISSUER, audience: APP, jwksUri: `${ISSUER}/jwks.json`, logger: { internal: () => undefined } });
  const verify = (token: string) => verifier.verify(token, "fresh");
  /** A request to `/slow` says it has entered, and answers once released. */
  const slow: { entered: () => void; release: Promise<void> } = { entered: () => undefined, release: Promise.resolve() };
  const build = (scopes: readonly string[], aheadMs = 0) => {
    const kit = createWebSession({
      app: "invoices",
      origin: APP,
      redirectUri: CALLBACK,
      kernel: { dialUrl: ISSUER, clientId, clientSecret, resource: APP, scopes },
      key,
      logger: { internal: () => undefined },
      fetch: kernelFetch,
      now: () => at + aheadMs,
      tokenDeadlineMs: 2_000,
      scopeRenewal: { verify },
    });
    const app = new Hono();
    app.use(kit.middleware());
    kit.mount(app);
    app.get("/slow", async (c) => {
      slow.entered();
      await slow.release;
      return c.text("slow");
    });
    app.get("*", async (c) => c.json((await kit.authenticate(c, verify)).scopes));
    return app;
  };
  const person = new KernelBrowser(google);
  const jar = new Map<string, string>();
  let app = build(["invoices:read"]);
  /** One request with the cookies held now, its answer's cookies not yet taken. */
  const ask = async (host: Hono, path: string, method = "GET"): Promise<Response> => {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    return host.fetch(
      new Request(`${APP}${path}`, {
        method,
        headers: { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-site": "same-origin", origin: APP, ...(cookie === "" ? {} : { cookie }) },
        redirect: "manual",
      }),
    );
  };
  const keep = (response: Response): void => {
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const eq = pair.indexOf("=");
      if (/Max-Age=0(;|$)/.test(line)) jar.delete(pair.slice(0, eq));
      else jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  };
  const send = async (path: string, method = "GET"): Promise<Response> => {
    const response = await ask(app, path, method);
    keep(response);
    return response;
  };
  /** Scopes the browser adds to what it asks the kernel for, whatever the app sent. */
  let smuggled = "";
  return {
    person,
    send,
    jar,
    keep,
    declare(scopes: readonly string[]) {
      app = build(scopes);
    },
    nextDay() {
      at += 24 * 60 * 60 * 1000;
    },
    smuggle(scope: string) {
      smuggled = scope;
    },
    /** A request with today's cookies, at another copy: with the session due there it refreshes at once, and it answers when `answer` is called. */
    async slowElsewhere(scopes: readonly string[], aheadMs = 14.5 * 60 * 1000) {
      let release: () => void = () => undefined;
      slow.release = new Promise((resolve) => { release = resolve; });
      const entered = new Promise<void>((resolve) => { slow.entered = resolve; });
      const pending = ask(build(scopes, aheadMs), "/slow");
      await entered;
      return () => {
        release();
        return pending;
      };
    },
    /** The same, sent now with the cookies a test took earlier. */
    async lateElsewhere(scopes: readonly string[], session: string) {
      const now = new Map(jar);
      jar.clear();
      jar.set("__Host-invoices_session", session);
      const answer = await ask(build(scopes, 14.5 * 60 * 1000), "/page");
      jar.clear();
      for (const [name, value] of now) jar.set(name, value);
      return answer;
    },
    /** A page load followed to its end: the answer, whether it went through the kernel, and the consent pages shown on the way. */
    async visit() {
      const before = person.consentPages;
      let asked = 0;
      let response = await send("/page");
      for (let hop = 0; hop < 8 && response.status === 302; hop += 1) {
        const location = response.headers.get("location") ?? "";
        if (location.startsWith(`${ISSUER}/authorize`)) {
          asked += 1;
          const authorize = new URL(location);
          if (smuggled !== "") authorize.searchParams.set("scope", `${authorize.searchParams.get("scope") ?? ""} ${smuggled}`);
          const back = new URL(await person.approve(authorize.toString()));
          response = await send(`${back.pathname}${back.search}`);
        } else response = await send(location);
      }
      const scopes = response.status === 200 ? ((await response.json()) as string[]) : [];
      return { status: response.status, scopes, asked, consentPages: person.consentPages - before };
    },
  };
}

it.each([true, false])("renews a session's scopes as the person's grants carry them (IDN-09b, skipConsentWhenApproved %s)", async (skip) => {
  const policy = kernelIdentity();
  const configured = policy.skipConsentWhenApproved;
  policy.skipConsentWhenApproved = skip;
  const owner = fixture?.owner;
  if (owner === undefined) throw new Error("the fixture kernel did not start");
  const grant = (subject: string, roleName: string) =>
    grantRole(createGrantStore(owner), { userSubject: subject, appName: "invoices", roleName, grantedBy: "operator:fixture" });
  let made = 0;
  const someone = async (roleName?: string) => {
    made += 1;
    const id = `${skip ? "skip" : "show"}${String(made)}`;
    const person = { sub: `1043310029988776700${skip ? "1" : "2"}${String(made)}`, email: `renewal-${id}@${DOMAIN}`, hd: DOMAIN, name: "Renewal" };
    const subject = `usr_renewal${id}`;
    await createKernelUserStore(owner).upsertByExternalSubject({ idpSub: person.sub, email: person.email, displayName: person.name, newSubject: subject, seenAt: new Date("2026-11-06T09:00:00Z") });
    if (roleName !== undefined) await grant(subject, roleName);
    return { subject, ...renewalWorld(person) };
  };
  const READ = ["invoices:read"];
  const WIDER = ["invoices:read", "invoices:write"];
  const SESSION = "__Host-invoices_session";
  /** How the kernel's audit log and family records describe the person's ended families. */
  const endings = async (subject: string) => ({
    actions: (
      await db.raw(
        `SELECT action FROM kernel.audit_log WHERE action IN ('kernel.end_session', 'kernel.renew_session') AND envelope->'acting_for'->>'sub' = $1 ORDER BY seq`,
        [subject],
      )
    ).rows.map((row) => (row as { action: string }).action),
    reasons: (
      await db.raw(`SELECT DISTINCT revoked_reason FROM kernel.refresh_token WHERE subject = $1 AND revoked_reason IS NOT NULL ORDER BY 1`, [subject])
    ).rows.map((row) => (row as { revoked_reason: string }).revoked_reason),
  });
  /** What a person sees on a try that asks for nothing they have not approved. */
  const coveredPages = skip ? 0 : 1;
  try {
    // 1. The person's role carries the new scope: one consent page, the scope gained, nothing after it.
    const gains = await someone("invoices.user");
    expect(await gains.visit()).toEqual({ status: 200, scopes: READ, asked: 1, consentPages: 1 });
    gains.declare(WIDER);
    expect(await gains.visit()).toEqual({ status: 200, scopes: WIDER, asked: 1, consentPages: 1 });
    gains.nextDay();
    expect(await gains.visit()).toEqual({ status: 200, scopes: WIDER, asked: 0, consentPages: 0 });
    // The replaced family is recorded as a renewal, and only signing out as a sign-out.
    expect(await endings(gains.subject)).toEqual({ actions: ["kernel.renew_session"], reasons: ["renewed"] });
    expect((await gains.send("/auth/logout", "POST")).status).toBe(200);
    expect(await endings(gains.subject)).toEqual({ actions: ["kernel.renew_session", "kernel.end_session"], reasons: ["logout", "renewed"] });

    // A copy that answers late, clearing the cookie or putting the replaced one back, signs nobody out.
    for (const late of ["cleared", "restored"] as const) {
      const raced = await someone("invoices.user");
      await raced.visit();
      raced.declare(WIDER);
      const old = raced.jar.get(SESSION) ?? "";
      const answer = late === "restored" ? await raced.slowElsewhere(WIDER) : () => raced.lateElsewhere(WIDER, old);
      expect(await raced.visit()).toEqual({ status: 200, scopes: WIDER, asked: 1, consentPages: 1 });
      const renewed = raced.jar.get(SESSION);
      raced.keep(await answer());
      expect(raced.jar.has(SESSION)).toBe(late === "restored");
      expect(raced.jar.get(SESSION)).not.toBe(renewed);
      expect([...raced.jar].reduce((total, [name, value]) => total + name.length + value.length + 3, 0)).toBeLessThan(8192);
      for (const [name, value] of raced.jar) expect(name.length + value.length).toBeLessThanOrEqual(4000);
      expect(await raced.visit()).toEqual({ status: 200, scopes: WIDER, asked: 0, consentPages: 0 });
      raced.nextDay();
      expect(await raced.visit()).toEqual({ status: 200, scopes: WIDER, asked: 0, consentPages: 0 });
    }

    // An answer adopted from the handoff that arrives after sign-out signs nobody back in.
    const leaves = await someone("invoices.user");
    await leaves.visit();
    leaves.declare(WIDER);
    const replacedCookie = leaves.jar.get(SESSION) ?? "";
    expect(await leaves.visit()).toEqual({ status: 200, scopes: WIDER, asked: 1, consentPages: 1 });
    leaves.jar.set(SESSION, replacedCookie);
    const lateAdoption = await leaves.slowElsewhere(WIDER, 0);
    expect((await leaves.send("/auth/logout", "POST")).status).toBe(200);
    leaves.keep(await lateAdoption());
    expect(leaves.jar.has(SESSION)).toBe(true);
    // A copy new to the session remembers no sign-out: only the browser's cookies can refuse it.
    leaves.declare(WIDER);
    const signedOut = await leaves.send("/page");
    expect([signedOut.status, signedOut.headers.get("location")]).toEqual([302, "/auth/login?return_to=%2Fpage"]);
    expect(leaves.jar.has(SESSION)).toBe(false);
    expect(await endings(leaves.subject)).toEqual({ actions: ["kernel.renew_session", "kernel.end_session"], reasons: ["logout", "renewed"] });

    // A renewal approved after its person signed out signs nobody back in.
    const late = await someone("invoices.user");
    await late.visit();
    late.declare(WIDER);
    const asked = await late.send((await late.send("/page")).headers.get("location") ?? "");
    const approved = new URL(await late.person.approve(asked.headers.get("location") ?? ""));
    expect((await late.send("/auth/logout", "POST")).status).toBe(200);
    late.declare(WIDER);
    const refusedBack = await late.send(`${approved.pathname}${approved.search}`);
    expect([refusedBack.status, late.jar.has(SESSION)]).toEqual([200, false]);
    const then = await late.send("/page");
    expect([then.status, then.headers.get("location")]).toEqual([302, "/auth/login?return_to=%2Fpage"]);
    expect(await endings(late.subject)).toEqual({ actions: ["kernel.end_session"], reasons: ["logout"] });

    // An administrator ends the sessions while a handoff is held: its access token is served, its refresh refused.
    const ousted = await someone("invoices.user");
    await ousted.visit();
    ousted.declare(WIDER);
    expect(await ousted.visit()).toEqual({ status: 200, scopes: WIDER, asked: 1, consentPages: 1 });
    await createKernelUserStore(owner).endSessions(ousted.subject, new Date("2026-11-06T09:00:00Z"));
    await createRefreshTokenStore(owner).revokeSubjectFamilies(ousted.subject, "sessions_ended", new Date("2026-11-06T09:00:00Z"));
    ousted.jar.delete(SESSION);
    expect((await ousted.send("/page")).status).toBe(200);
    const due = await ousted.lateElsewhere(WIDER, ousted.jar.get(SESSION) ?? "");
    expect(due.status).toBe(302);
    ousted.keep(due);
    expect(ousted.jar.has(SESSION)).toBe(false);

    // 4. The kernel decides every grant: a scope the role lacks is not gained, whatever the browser asks for.
    const asksMore = await someone("invoices.reader");
    await asksMore.visit();
    asksMore.declare(WIDER);
    asksMore.smuggle("invoices:audit");
    const kept = asksMore.jar.get(SESSION);
    expect(await asksMore.visit()).toEqual({ status: 200, scopes: READ, asked: 1, consentPages: coveredPages });
    // Nothing was gained, so the session is the one from sign-in.
    expect(asksMore.jar.get(SESSION)).toBe(kept);

    // 2, 4, 6, 8. The role lacks it: one try for the newly declared scope, then none while the kernel's answers say the roles do not allow it.
    const lacks = await someone("invoices.reader");
    await lacks.visit();
    lacks.declare(WIDER);
    expect(await lacks.visit()).toEqual({ status: 200, scopes: READ, asked: 1, consentPages: coveredPages });
    for (let day = 0; day < 3; day += 1) {
      expect(await lacks.visit()).toEqual({ status: 200, scopes: READ, asked: 0, consentPages: 0 });
      lacks.nextDay();
    }
    // The try's own family is ended, never recorded as a sign-out; the session is the one from sign-in throughout.
    expect(await endings(lacks.subject)).toEqual({ actions: ["kernel.renew_session"], reasons: ["renewed"] });
    // A role granted later reaches the session's next refresh, and the page load that refreshes past the interval asks.
    await grant(lacks.subject, "invoices.user");
    expect(await lacks.visit()).toEqual({ status: 200, scopes: WIDER, asked: 1, consentPages: 1 });

    // 3, 8. A decline keeps the old scopes and is not asked again.
    const declines = await someone("invoices.user");
    await declines.visit();
    declines.declare(WIDER);
    declines.person.decision = "deny";
    expect(await declines.visit()).toEqual({ status: 200, scopes: READ, asked: 1, consentPages: 1 });
    for (let day = 0; day < 3; day += 1) {
      declines.nextDay();
      expect(await declines.visit()).toEqual({ status: 200, scopes: READ, asked: 0, consentPages: 0 });
    }

    // 9. No scope at all: one try, then the no-access page; signing out and in after a grant gains access.
    const none = await someone();
    expect(await none.visit()).toEqual({ status: 403, scopes: [], asked: 1, consentPages: 1 });
    none.declare(WIDER);
    expect(await none.visit()).toEqual({ status: 403, scopes: [], asked: 1, consentPages: 1 });
    none.nextDay();
    expect(await none.visit()).toEqual({ status: 403, scopes: [], asked: 0, consentPages: 0 });
    await grant(none.subject, "invoices.user");
    expect((await none.send("/auth/logout", "POST")).status).toBe(200);
    expect(await none.visit()).toEqual({ status: 200, scopes: WIDER, asked: 1, consentPages: 1 });
  } finally {
    policy.skipConsentWhenApproved = configured;
  }
}, 120_000);
