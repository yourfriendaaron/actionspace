/**
 * The kernel pages' theme: a page arrives in the theme its cookie names
 * (Light is Carbon's g10, Dark its g100, anything else System), and the admin
 * settings page's `POST /admin/theme` sets that cookie only for a signed-in person
 * on the kernel's own page, refusing a value outside the three, and returns
 * only to a path on the kernel's own origin. Every kernel page's header
 * offers the choice and returns to the page it is on.
 */

import { securityHeaders } from "@yourfriendaaron/capability";
import { afterEach, describe, expect, it } from "vitest";
import type { ClientStore } from "../src/db/identity/protocol.js";
import { signState } from "../src/protocol/oauth.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { mountAdminTheme } from "../src/surfaces/admin-theme.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { createProtocolSurface } from "../src/surfaces/protocol-surface.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import { mountSignOut } from "../src/surfaces/sign-out.js";
import { countingLimiter, fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

const ORIGIN = new URL(ISSUER).origin;
const STATE_SECRET = Buffer.alloc(32, 9);
const SAME_ORIGIN = { "sec-fetch-site": "same-origin", origin: ORIGIN };

function kernel() {
  configureFixtureIdentity();
  configureKernelSurfaces({ ...fixtureSurfacesConfig(ISSUER), cookieNames: { session: "k_session", flow: "k_flow" } });
  const clients: Pick<ClientStore, "listWebClients"> = { listWebClients: async () => [] };
  const protocol = {
    stateSecret: STATE_SECRET,
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: { clients },
    token: { users: { findBySubject: async () => undefined } },
    authorizeLimit: { limiter: countingLimiter(), trustedProxyHops: 0 },
    logger: { internal: () => undefined },
  } as unknown as ProtocolSurfaceDeps;
  const app = createProtocolSurface(protocol);
  const deps = { protocol, origin: ORIGIN, newCorrelationId: () => "cor_theme_01", logger: { internal: () => undefined } };
  mountSignOut(app, deps);
  mountAdminTheme(app, deps);
  return app;
}

const session = (): string => `k_session=${signState(STATE_SECRET, { kind: "session", sub: "usr_person" })}`;

/** The `<html>` start tag a page arrives with. */
async function rootOf(app: ReturnType<typeof kernel>, cookie?: string): Promise<string> {
  const response = await app.request("/sign-out", cookie === undefined ? {} : { headers: { cookie } });
  expect(response.status).toBe(200);
  return /<html[^>]*>/.exec(await response.text())?.[0] ?? "";
}

function choose(app: ReturnType<typeof kernel>, form: Record<string, string>, headers: Record<string, string>) {
  return app.request("/admin/theme", { method: "POST", headers, body: new URLSearchParams(form) });
}

describe("a kernel page's theme", () => {
  it("is Carbon's g100 for Dark and g10 for Light, whatever other cookies come with it", async () => {
    const app = kernel();
    const dark = await rootOf(app, `k_flow=x; admin_theme=dark; other=1`);
    expect(dark).toContain('class="cds--g100"');
    expect(dark).toContain('data-theme="dark"');
    const light = await rootOf(app, "admin_theme=light");
    expect(light).toContain('class="cds--g10"');
    expect(light).toContain('data-theme="light"');
  });

  it("is System, which follows the operating system, with no cookie or one naming anything else", async () => {
    const app = kernel();
    for (const cookie of [undefined, "admin_theme=", "admin_theme=g100", "admin_theme=DARK", "xadmin_theme=dark"]) {
      const root = await rootOf(app, cookie);
      expect(root).toContain('class="cds--g10 admin-theme-system"');
      expect(root).toContain('data-theme="system"');
    }
  });
});

describe("POST /admin/theme", () => {
  it("sets Dark for the signed-in person and returns to the page, which then arrives dark", async () => {
    const app = kernel();
    const response = await choose(app, { theme: "dark", return: "/admin/spend" }, { ...SAME_ORIGIN, cookie: session() });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/admin/spend");
    expect(Object.fromEntries(response.headers)).toMatchObject({
      ...Object.fromEntries(Object.entries(securityHeaders("consent")).map(([name, value]) => [name.toLowerCase(), value])),
      "cache-control": "private, no-store",
      "x-correlation-id": "cor_theme_01",
    });
    const [cookie] = response.headers.getSetCookie();
    expect(cookie).toMatch(/^admin_theme=dark;/);
    for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(cookie).toContain(attribute);
    expect(await rootOf(app, cookie?.split(";")[0])).toContain('class="cds--g100"');
  });

  it("returns to the settings page, where the choice is made", async () => {
    const response = await choose(kernel(), { theme: "light", return: "/admin/settings" }, { ...SAME_ORIGIN, cookie: session() });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/admin/settings");
    expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^admin_theme=light;/)]);
  });

  it("clears the cookie for System", async () => {
    const response = await choose(kernel(), { theme: "system", return: "/" }, { ...SAME_ORIGIN, cookie: `${session()}; admin_theme=dark` });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/");
    expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^admin_theme=;.*Max-Age=0/)]);
  });

  it("refuses a theme or a return outside its list as invalid input, naming the field and not the value", async () => {
    const app = kernel();
    const response = await choose(app, { theme: "purple", return: "https://elsewhere.test/" }, { ...SAME_ORIGIN, cookie: session() });
    expect(response.status).toBe(422);
    expect(response.headers.get("content-type")).toBe("application/problem+json");
    expect(response.headers.getSetCookie()).toEqual([]);
    const text = await response.text();
    expect(text).not.toContain("purple");
    expect(text).not.toContain("elsewhere");
    const problem = JSON.parse(text) as { code: string; errors: { path: string; code: string }[] };
    expect(problem.code).toBe("invalid_input");
    expect(problem.errors.map((issue) => [issue.path, issue.code])).toEqual([
      ["theme", "invalid_enum"],
      ["return", "invalid_format"],
    ]);

    const missing = await choose(app, { return: "/" }, { ...SAME_ORIGIN, cookie: session() });
    expect(missing.status).toBe(422);
  });

  it("returns to any page of the kernel's own, its query kept, so a choice made on a page outside admin lands back on it", async () => {
    const app = kernel();
    for (const back of ["/sign-out", "/authorize?client_id=notes&state=s1", "/inbox/inb_1", "/mandates/mdt_1/sign"]) {
      const response = await choose(app, { theme: "dark", return: back }, { ...SAME_ORIGIN, cookie: session() });
      expect(response.status, back).toBe(303);
      expect(response.headers.get("location"), back).toBe(back);
    }
  });

  it("refuses a return that could leave the kernel's origin, and sets nothing", async () => {
    const app = kernel();
    for (const back of ["//elsewhere.test/", "/\\elsewhere.test", "https://elsewhere.test/", "javascript:alert(1)", "admin", "/a\nb", "/a/../b", ""]) {
      const response = await choose(app, { theme: "dark", return: back }, { ...SAME_ORIGIN, cookie: session() });
      expect(response.status, JSON.stringify(back)).toBe(422);
      expect(response.headers.getSetCookie(), JSON.stringify(back)).toEqual([]);
    }
    const signedOut = await choose(app, { theme: "dark", return: "//elsewhere.test/" }, SAME_ORIGIN);
    expect(signedOut.headers.get("location")).toBe("/");
  });

  it("is offered in the header of every kernel page, returning to the page it is on", async () => {
    const app = kernel();
    const html = await (await app.request("/sign-out?from=notes", { headers: { cookie: "admin_theme=light" } })).text();
    const header = html.slice(html.indexOf('<div class="as-ds-app-header">'), html.indexOf("</header>"));
    expect(header).toContain('<form action="/admin/theme" method="post"><input type="hidden" name="return" value="/sign-out?from=notes"/>');
    const pressed = [...header.matchAll(/<button aria-pressed="true" value="([^"]+)"/g)].map(([, value]) => value);
    expect(pressed).toEqual(["light"]);
  });

  it("refuses a form from another site before reading anything, and sets nothing", async () => {
    const response = await choose(kernel(), { theme: "dark", return: "/" }, { "sec-fetch-site": "same-site", origin: "https://notes.fixture.test", cookie: session() });
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("sets nothing without a session and returns to the page, which starts sign-in", async () => {
    const response = await choose(kernel(), { theme: "dark", return: "/admin/audit" }, SAME_ORIGIN);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/admin/audit");
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});
