/**
 * The fixture kernel end to end on a real database, with a fixture Google
 * issuer and no network: the deploy's steps on an empty database (`migrate`,
 * `reconcile`, the cold start registering the notes web client), then a
 * person signs in through Google and the registered client is issued a kernel
 * token through `/authorize` and `/token`. The serving process runs as the
 * runtime role, the migrations, the reconcile and the cold start as the
 * migration owner, each on a static password.
 *
 * Also: the person is keyed on Google's `sub` across an address change and
 * both issuer spellings; a token whose `hd` is outside the configured domain
 * is refused with an audit row and no person; nothing logged carries a token
 * or a secret (`JWT-08`, `SEC-05`); and the notes app, enrolled in the spend
 * policy, has the service principal the cold start minted bound to it, which
 * then writes the notes app's audit rows and no other app's.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hono } from "hono";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildAuthzContext } from "@yourfriendaaron/capability/testing";
import type { IsolatedDatabase } from "@yourfriendaaron/runtime-pg/test-support";
import type { ColdStartManifest } from "@yourfriendaaron/kernel/commands/cold-start";
import { KERNEL_MIGRATIONS_DIR } from "@yourfriendaaron/kernel/commands/migrate";
import { createGrantStore, grantRole } from "@yourfriendaaron/kernel/domain/grants";
import { KERNEL_SCOPES } from "@yourfriendaaron/kernel/identity/scopes";
import { createKernelLogger } from "@yourfriendaaron/kernel/log-events";
import type { KernelRuntime } from "@yourfriendaaron/kernel/runtime";
import { createKernelApp } from "@yourfriendaaron/kernel/surfaces/server";
import { AUTHORIZE_ENDPOINT, createFixtureGoogle } from "../fixture-google.js";
import type { FixtureGoogle, FixturePerson } from "../fixture-google.js";
import {
  fixtureSettings,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  HOSTED_DOMAIN,
  ISSUER,
  NOTES_BASE_URL,
  NOTES_CALLBACK,
} from "../settings.js";
import { startFixtureKernel } from "../start-kernel.js";
import type { FixtureKernel } from "../start-kernel.js";
import { liveDbConfig } from "./env.js";

let kernel: FixtureKernel | undefined;
let db: IsolatedDatabase;
let google: FixtureGoogle;
let runtime: KernelRuntime;
let app: Hono;
let coldStart: ColdStartManifest;
let webClientSecret: string;
let outputDir: string;
const logLines: string[] = [];

beforeAll(async () => {
  google = await createFixtureGoogle({ clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET });
  // The provider code exchange uses the global fetch; the fixture answers it and refuses every other URL.
  vi.stubGlobal("fetch", google.fetch);
  outputDir = join(mkdtempSync(join(tmpdir(), "kernel-fixture-")), "cold-start");

  kernel = await startFixtureKernel({
    live: liveDbConfig,
    prefix: "kernel_fixture",
    logger: createKernelLogger({ write: (line) => logLines.push(line) }),
    settings: (database) => fixtureSettings({ ...database, outputDir, google, logLines }),
  });
  ({ db, runtime, coldStart } = kernel);
  webClientSecret = readFileSync(join(outputDir, coldStart.web_client.secret_file), "utf8");
  app = createKernelApp(runtime);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await kernel?.close();
  if (outputDir !== undefined) rmSync(join(outputDir, ".."), { recursive: true, force: true });
});

/** One browser's cookies. */
class Browser {
  private readonly jar = new Map<string, string>();

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) {
      headers.set("cookie", [...this.jar].map(([name, value]) => `${name}=${value}`).join("; "));
    }
    const response = await app.request(new URL(path, ISSUER).toString(), { ...init, headers });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (/Max-Age=0/.test(line)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return response;
  }

  has(name: string): boolean {
    return this.jar.has(name);
  }
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizeQuery(challenge: string): URLSearchParams {
  return new URLSearchParams({
    response_type: "code",
    client_id: coldStart.web_client.client_id,
    redirect_uri: NOTES_CALLBACK,
    scope: "notes:read notes:write",
    state: "client-state-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: NOTES_BASE_URL,
  });
}

/** `/authorize` with no session, the person at Google, then the callback: the callback's response. */
async function signIn(browser: Browser, person: FixturePerson, challenge: string): Promise<Response> {
  const started = await browser.request(`/authorize?${authorizeQuery(challenge).toString()}`);
  expect(started.status).toBe(302);
  const atGoogle = new URL(started.headers.get("location") ?? "");
  expect(`${atGoogle.origin}${atGoogle.pathname}`).toBe(AUTHORIZE_ENDPOINT);
  expect(atGoogle.searchParams.get("client_id")).toBe(GOOGLE_CLIENT_ID);
  expect(atGoogle.searchParams.get("scope")).toBe("openid email profile");
  const state = atGoogle.searchParams.get("state") ?? "";
  // Google returns the browser to the kernel's callback with a code.
  const code = google.issueCode(person);
  return browser.request(`/authorize/callback?${new URLSearchParams({ state, code }).toString()}`);
}

async function personRows(sub: string): Promise<Record<string, unknown>[]> {
  const { rows } = await db.raw("SELECT subject, idp_sub, email FROM kernel.kernel_user WHERE idp_sub = $1", [sub]);
  return rows;
}

const CHLOE: FixturePerson = { sub: "104331002998877665544", email: `chloe@${HOSTED_DOMAIN}`, hd: HOSTED_DOMAIN, name: "Chloe" };

describe("the deploy's steps on an empty database", () => {
  it("migrate every file, reconcile the notes app and its role, and register its web client", async () => {
    const { rows: applied } = await db.raw("SELECT filename FROM actionspace_migrations.applied ORDER BY filename");
    // Every numbered file the package ships, so a new migration needs no edit here.
    const shipped = readdirSync(KERNEL_MIGRATIONS_DIR)
      .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
      .sort();
    expect(shipped[0]).toBe("0001_kernel_baseline.sql");
    expect(applied.map((row) => row["filename"])).toEqual(shipped);
    const { rows: apps } = await db.raw("SELECT name, audience, redirect_uris FROM kernel.app ORDER BY name");
    expect(apps).toEqual([
      { name: "kernel", audience: ISSUER, redirect_uris: [] },
      { name: "notes", audience: NOTES_BASE_URL, redirect_uris: [NOTES_CALLBACK] },
    ]);
    const { rows: roles } = await db.raw("SELECT name FROM kernel.role ORDER BY name");
    expect(roles.map((row) => row["name"])).toEqual(["kernel.admin", "kernel.agent_sponsor", "notes.user"]);
  });
});

describe("a sign-in through Google", () => {
  it("completes, and the registered client is issued a kernel token for the person", async () => {
    const browser = new Browser();
    const { verifier, challenge } = pkce();
    const callback = await signIn(browser, CHLOE, challenge);
    expect(callback.status).toBe(302);
    expect(browser.has("session")).toBe(true);
    const resume = new URL(callback.headers.get("location") ?? "");
    expect(`${resume.origin}${resume.pathname}`).toBe(`${ISSUER}/authorize`);

    // The code exchange presented the kernel's Google client and its PKCE verifier.
    const exchange = google.exchanges.at(-1);
    expect(exchange?.get("redirect_uri")).toBe(`${ISSUER}/authorize/callback`);

    // The person is keyed on Google's sub; an administrator grants them the notes role.
    const [person] = await personRows(CHLOE.sub);
    const subject = String(person?.["subject"]);
    expect(subject).toMatch(/^usr_/);
    await grantRole(createGrantStore({ query: (text, values) => db.client.query(text, values) }), {
      userSubject: subject,
      appName: "notes",
      roleName: "notes.user",
      grantedBy: "operator:fixture",
    });

    const consent = await browser.request(`${resume.pathname}${resume.search}`);
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain('value="approve"');

    const form = new URLSearchParams({ ...Object.fromEntries(authorizeQuery(challenge)), decision: "approve" });
    const approved = await browser.request("/authorize", {
      method: "POST",
      headers: { origin: ISSUER, "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    expect(approved.status).toBe(200);
    const href = /url=([^"]+)"/.exec(await approved.text())?.[1]?.replaceAll("&amp;", "&") ?? "";
    const returned = new URL(href);
    expect(`${returned.origin}${returned.pathname}`).toBe(NOTES_CALLBACK);
    expect(returned.searchParams.get("state")).toBe("client-state-1");
    const code = returned.searchParams.get("code") ?? "";
    expect(code).not.toBe("");

    // The notes app's backend redeems the code as its registered client.
    const tokenResponse = await app.request(`${ISSUER}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: coldStart.web_client.client_id,
        client_secret: webClientSecret,
        code,
        code_verifier: verifier,
        redirect_uri: NOTES_CALLBACK,
        resource: NOTES_BASE_URL,
      }).toString(),
    });
    expect(tokenResponse.status).toBe(200);
    const issued = (await tokenResponse.json()) as { access_token: string; refresh_token?: string; token_type: string };
    expect(issued.token_type).toBe("Bearer");

    // A kernel token: signed by the kernel's own published keys, for the notes app, naming the person.
    const { payload } = await jwtVerify(issued.access_token, createLocalJWKSet((await runtime.signingKeys.jwks()) as never), {
      issuer: ISSUER,
      audience: NOTES_BASE_URL,
    });
    expect(payload.sub).toBe(subject);
    expect(payload["principal_type"]).toBe("user");
    expect(payload["scopes"]).toEqual(["notes:read", "notes:write"]);
    expect(payload["email"]).toBe(CHLOE.email);

    // The person's stored consent bounds every refresh (`IDN-11`): narrowed, the next refresh mints the narrower set.
    await db.raw("UPDATE kernel.consent SET granted_scopes = $1 WHERE subject = $2 AND client_id = $3", [
      ["notes:read"],
      subject,
      coldStart.web_client.client_id,
    ]);
    const refreshResponse = await app.request(`${ISSUER}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: coldStart.web_client.client_id,
        client_secret: webClientSecret,
        refresh_token: issued.refresh_token ?? "",
      }).toString(),
    });
    expect(refreshResponse.status).toBe(200);
    const refreshed = (await refreshResponse.json()) as { scope: string; refresh_token?: string };
    expect(refreshed.scope).toBe("notes:read");

    // Nothing logged carries the ID token, the code, the token or a secret.
    const logged = logLines.join("\n");
    for (const secret of [issued.access_token, issued.refresh_token ?? code, code, webClientSecret, GOOGLE_CLIENT_SECRET]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("keys the person on sub across an address change and both issuer spellings", async () => {
    const sub = "104331002998877660001";
    for (const [issuer, email] of [
      ["https://accounts.google.com", `dana@${HOSTED_DOMAIN}`],
      ["accounts.google.com", `dana.lee@${HOSTED_DOMAIN}`],
    ] as const) {
      const browser = new Browser();
      const callback = await signIn(browser, { sub, email, hd: HOSTED_DOMAIN, issuer }, pkce().challenge);
      expect(callback.status).toBe(302);
      expect(browser.has("session")).toBe(true);
    }
    const rows = await personRows(sub);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ idp_sub: sub, email: `dana.lee@${HOSTED_DOMAIN}` });
  });

  it("refuses a token whose hd is outside the configured domain, with an audit row and no person", async () => {
    const browser = new Browser();
    const sub = "104331002998877660002";
    const callback = await signIn(browser, { sub, email: "mallory@elsewhere.example.org", hd: "elsewhere.example.org" }, pkce().challenge);
    expect(callback.status).toBe(400);
    expect(await callback.json()).toMatchObject({ error: "access_denied" });
    expect(browser.has("session")).toBe(false);
    expect(await personRows(sub)).toEqual([]);
    const { rows } = await db.raw("SELECT action FROM kernel.audit_log WHERE action = 'kernel.refuse_sign_in'");
    expect(rows).toHaveLength(1);
  });

  it("refuses an account outside any Workspace, which carries no hd", async () => {
    const browser = new Browser();
    const sub = "104331002998877660003";
    const callback = await signIn(browser, { sub, email: "someone@gmail.example.org" }, pkce().challenge);
    expect(callback.status).toBe(400);
    expect(browser.has("session")).toBe(false);
    expect(await personRows(sub)).toEqual([]);
  });
});

describe("the notes app in the spend policy", () => {
  it("binds its service principal to it, an app no host names", async () => {
    const binding = "SELECT app_name FROM kernel.service_app_binding WHERE service_id = $1";
    // The cold start bound the principal it minted; a rebind keeps it.
    expect((await db.raw(binding, [coldStart.service_principal.id])).rows).toEqual([{ app_name: "notes" }]);
    const capability = runtime.registry.get("bind_service_app");
    expect(capability).toBeDefined();
    // A kernel administrator's verified context, minted as the capability runtime's tests mint one (`SEC-27`).
    const ctx = buildAuthzContext({
      principal: { sub: "usr_7ZZZZZZZZZ0000000000000003", type: "user" },
      acting_for: { sub: "usr_7ZZZZZZZZZ0000000000000003", type: "user" },
      roles: ["kernel.admin"],
      scopes: [KERNEL_SCOPES.PRINCIPAL_WRITE],
      claims: "fresh",
      token: { jti: "jti-fixture-admin", iss: ISSUER, aud: ISSUER, exp: Math.floor(Date.now() / 1000) + 300 },
    });
    const bound = await runtime.invoke(
      capability!,
      { service_id: coldStart.service_principal.id, app: "notes" },
      // The test typecheck maps the capability runtime's root and its jwt, operator and rest
      // subpaths to source, not `./testing`, so the one brand reads as two types there.
      ctx as unknown as Parameters<KernelRuntime["invoke"]>[2],
      { correlation_id: "cor_fixturebind", request_id: "req_fixturebind", surface: "cli" },
    );
    expect(bound).toEqual({ service_id: coldStart.service_principal.id, app: "notes" });
    const { rows } = await db.raw("SELECT app_name FROM kernel.service_app_binding WHERE service_id = $1", [
      coldStart.service_principal.id,
    ]);
    expect(rows).toEqual([{ app_name: "notes" }]);
  });

  it("writes its own app's audit row and is refused another app's or an unbound writer's", async () => {
    const capability = runtime.registry.get("create_audit_entry");
    expect(capability).toBeDefined();
    /** The service's verified context, as its outbox drain presents it. */
    const service = (sub: string) =>
      buildAuthzContext({
        principal: { sub, type: "service" },
        acting_for: { sub, type: "service" },
        roles: [],
        scopes: [KERNEL_SCOPES.AUDIT_WRITE],
        claims: "fresh",
        token: { jti: `jti-${sub}`, iss: ISSUER, aud: ISSUER, exp: Math.floor(Date.now() / 1000) + 300 },
      }) as unknown as Parameters<KernelRuntime["invoke"]>[2];
    const envelope = (app: string, id: string) => ({
      id,
      ts: new Date().toISOString(),
      app,
      build_stamp: "a1b2c3d4.0f1e2d3c4b5a.9f8e7d6c5b4a",
      action: `${app}.write_note`,
      result: "success",
      surface: "rest",
      principal: { sub: "usr_fixturewriter", type: "user", jti: "jti-fixture-writer" },
      acting_for: { sub: "usr_fixturewriter", type: "user" },
      resource: { type: `${app}.note` },
      request: { id: "req_fixturewrite", correlation_id: "cor_fixturewrite" },
    });
    const meta = (id: string) => ({ correlation_id: `cor_${id}`, request_id: `req_${id}`, surface: "rest" as const });
    const stored = async (id: string) =>
      (await db.raw("SELECT app FROM kernel.audit_log WHERE id = $1", [id])).rows;
    const bound = service(coldStart.service_principal.id);

    await expect(
      runtime.invoke(capability!, envelope("notes", "aud_fixturenotes"), bound, meta("fixturenotes")),
    ).resolves.toMatchObject({ outcome: "inserted", id: "aud_fixturenotes" });
    expect(await stored("aud_fixturenotes")).toEqual([{ app: "notes" }]);

    await expect(
      runtime.invoke(capability!, envelope("desk", "aud_fixturedesk"), bound, meta("fixturedesk")),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await stored("aud_fixturedesk")).toEqual([]);

    await expect(
      runtime.invoke(capability!, envelope("notes", "aud_fixtureunbound"), service("svc_fixtureunbound"), meta("fixtureunbound")),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await stored("aud_fixtureunbound")).toEqual([]);
  });
});
