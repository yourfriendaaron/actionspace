/**
 * The kernel's header (spec as-lvpq, "The kernel"): every admin page wears the
 * design system's header with the logo, `admin`, the served pages as tabs, the
 * gear, the Theme control and Sign out, and no side navigation; the pages
 * outside admin wear the brand bar with the Theme control alone, named `os` or the configured short name; the logo is served
 * before sign-in at its content-hashed path only; and a composition that sets
 * neither new field shows the name with no image.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ClientStore } from "../src/db/identity/protocol.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { adminDocument } from "../src/surfaces/admin-shell.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import type { KernelSurfacesConfig } from "../src/surfaces/config.js";
import { consentPage } from "../src/surfaces/consent-page.js";
import { consentReturnPage } from "../src/surfaces/consent-return-page.js";
import { inboxPage } from "../src/surfaces/inbox-page.js";
import { mandateSignPage } from "../src/surfaces/mandate-sign-page.js";
import { createProtocolSurface } from "../src/surfaces/protocol-surface.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-surface.js";
import { signOutPage } from "../src/surfaces/sign-out-page.js";
import { countingLimiter, fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

/** A placeholder wordmark four times as wide as it is high: 64 px wide at the header's 16 px. */
const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 30"><rect width="120" height="30"/></svg>';
const directory = mkdtempSync(join(tmpdir(), "kernel-header-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const LOGO_FILE = pathToFileURL(join(directory, "logo.svg"));
writeFileSync(LOGO_FILE, LOGO_SVG);
const LOGO_PATH = `/logo-${createHash("sha256").update(LOGO_SVG).digest("hex").slice(0, 12)}.svg`;

function configure(overrides: Partial<KernelSurfacesConfig> = {}, logo?: URL, logoDescent?: number): void {
  configureFixtureIdentity();
  const base = fixtureSurfacesConfig(ISSUER);
  configureKernelSurfaces({
    ...base,
    ...overrides,
    assets: { ...base.assets, ...(logo === undefined ? {} : { logo }), ...(logoDescent === undefined ? {} : { logoDescent }) },
  });
}

function protocolSurface() {
  const clients: Pick<ClientStore, "listWebClients"> = { listWebClients: async () => [] };
  return createProtocolSurface({
    stateSecret: Buffer.alloc(32, 9),
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: { clients },
    token: {},
    authorizeLimit: { limiter: countingLimiter(), trustedProxyHops: 0 },
    logger: { internal: () => undefined },
  } as unknown as ProtocolSurfaceDeps);
}

/** The header's markup: from the design system's wrapper to the end of the bar. */
function headerOf(html: string): string {
  const start = html.indexOf('<div class="as-ds-app-header">');
  expect(start, "the page has a header").toBeGreaterThanOrEqual(0);
  return html.slice(start, html.indexOf("</header>", start));
}

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the kernel's two optional header fields", () => {
  it("refuse an empty short name, and a logo that is unreadable or has no viewBox", () => {
    expect(() => configure({ shortName: " " })).toThrow(/shortName/);
    expect(() => configure({}, pathToFileURL(join(directory, "missing.svg")))).toThrow(/assets\.logo/);
    const boxless = pathToFileURL(join(directory, "boxless.svg"));
    writeFileSync(boxless, '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="30"></svg>');
    expect(() => configure({}, boxless)).toThrow(/assets\.logo/);
  });

  it("refuse a logo descent outside 0 to 8 px", () => {
    for (const bad of [-0.5, 8.5, Number.NaN]) {
      expect(() => configure({}, LOGO_FILE, bad), String(bad)).toThrow(/assets\.logoDescent/);
    }
  });
});

describe("the logo route", () => {
  it("serves the logo without a session at its content-hashed path, immutable, and nothing at any other logo path", async () => {
    configure({}, LOGO_FILE);
    const app = protocolSurface();
    const served = await app.request(LOGO_PATH);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/svg+xml");
    expect(served.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(served.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await served.text()).toBe(LOGO_SVG);
    expect((await app.request(LOGO_PATH, { method: "HEAD" })).status).toBe(200);
    for (const path of ["/logo.svg", "/logo-000000000000.svg", `${LOGO_PATH}?v=1`]) {
      expect((await app.request(path)).status, path).toBe(404);
    }
  });

  it("serves nothing when no logo is configured", async () => {
    configure();
    expect((await protocolSurface().request(LOGO_PATH)).status).toBe(404);
  });
});

describe("an admin page's header", () => {
  it("shows the logo at its width, admin, the tabs with the current one marked, the gear and Sign out, and no side navigation beyond the header's menu", () => {
    configure({}, LOGO_FILE);
    const html = adminDocument({ title: "Spend", active: "spend", children: null });
    const header = headerOf(html);
    expect(header).toContain(`<img class="as-ds-app-header__logo" src="${LOGO_PATH}" alt="" height="16" width="64"/><span class="as-ds-app-header__name">admin</span></span>`);
    // Catches as-k5hj: on a phone the name ellipsized beside the logo, so the pair read as a truncated wordmark; below 480 px the logo stands alone.
    expect(header).toContain('class="cds--header__name as-ds-app-header__brand as-ds-app-header__brand--compact-hide"');
    const sections = header.slice(header.indexOf('aria-label="Sections"'), header.indexOf('class="cds--header__global"'));
    const tabs = [...sections.matchAll(/<a href="([^"]+)"( aria-current="page")? class="cds--header__menu-item"/g)].map(([, href, current]) => [
      href,
      current !== undefined,
    ]);
    expect(tabs).toEqual([
      ["/", false],
      ["/admin/authorization", false],
      ["/admin/displays", false],
      ["/admin/audit", false],
      ["/admin/spend", true],
      ["/admin/agents", false],
      ["/admin/kill-switch", false],
    ]);
    expect(header).toContain('href="/admin/settings"');
    const signOut = /<form[^>]*action="\/sign-out"[^>]*>/.exec(header)?.[0];
    expect(signOut).toContain('method="post"');
    // The Theme control sits immediately before Sign out, after the gear.
    const theme = header.indexOf('aria-label="Theme"');
    expect(theme).toBeGreaterThan(header.indexOf('href="/admin/settings"'));
    expect(theme).toBeLessThan(header.indexOf('action="/sign-out"'));
    expect(header.slice(theme)).toMatch(/^aria-label="Theme"[^]*<form action="\/admin\/theme" method="post"><input type="hidden" name="return" value="\/"\/>/);
    // The only side nav is the header's own menu below lg, which repeats the tabs.
    expect(html.replace(header, "")).not.toContain("cds--side-nav");
    expect(header.split('class="cds--header__menu-item"')).toHaveLength(2 * tabs.length + 1);
    expect(html).not.toContain("admin-phone-nav");
  });

  it("shows admin and no image in a composition that sets neither new field", () => {
    configure();
    const html = adminDocument({ title: "Home", active: "home", children: null });
    expect(html).not.toContain("<img");
    expect(headerOf(html)).toContain(`<span class="as-ds-app-header__name">admin</span>`);
    // No logo, so the name is all the brand shows: it is never hidden.
    expect(headerOf(html)).not.toContain("as-ds-app-header__brand--compact-hide");
  });
});

describe("the pages outside admin", () => {
  const pages: Record<string, () => string> = {
    consent: () =>
      consentPage({ clientName: "Notes", requested: ["notes:read"], granted: ["notes:read"], hasConsent: false, fields: {} }),
    "consent return": () => consentReturnPage("https://notes.fixture.test/auth/callback?code=x"),
    "sign-out confirm": () => signOutPage({ kind: "confirm", from: undefined }),
    "signed out": () => signOutPage({ kind: "signedOut", apps: [] }),
    inbox: () => inboxPage({ kind: "list", items: [] }),
    mandate: () => mandateSignPage({ kind: "notFound" }),
  };

  it("show the brand bar, the logo and os, with the Theme control last: no tabs, no gear, no Sign out", () => {
    configure({}, LOGO_FILE);
    for (const [name, render] of Object.entries(pages)) {
      const header = headerOf(render());
      expect(header, name).toContain(`src="${LOGO_PATH}" alt="" height="16" width="64"/><span class="as-ds-app-header__name">os</span></span>`);
      expect(header, name).not.toContain("<nav");
      expect(header, name).not.toContain("/admin/settings");
      expect(header, name).not.toContain("sign-out");
      // The Theme control, last in the bar: a form POST to the theme path that returns to the page.
      const forms = [...header.matchAll(/<form action="([^"]+)" method="post"><input type="hidden" name="return" value="([^"]*)"\/>/g)];
      expect(forms.map(([, action, back]) => [action, back]), name).toEqual([["/admin/theme", "/"]]);
      expect(header.lastIndexOf('aria-label="Theme"'), name).toBeGreaterThan(header.indexOf("as-ds-app-header__name"));
      expect(header.match(/<button[^>]*name="theme"/g)?.length, name).toBe(3);
    }
  });

  it("set the logo on the name's baseline by the configured descent, as the admin's header does", () => {
    configure({}, LOGO_FILE, 4.5);
    const pagesAndAdmin = { ...pages, admin: () => adminDocument({ title: "Spend", active: "spend", children: null }) };
    for (const [name, render] of Object.entries(pagesAndAdmin)) {
      const header = headerOf(render());
      expect(header, name).toContain('class="cds--header__name as-ds-app-header__brand as-ds-app-header__brand--baseline');
      expect(header, name).toContain(`<img class="as-ds-app-header__logo as-ds-app-header__logo--descent-9" src="${LOGO_PATH}"`);
    }
  });

  it("show the configured short name, and no image without a logo", () => {
    configure({ shortName: "Acme" });
    for (const [name, render] of Object.entries(pages)) {
      const html = render();
      expect(headerOf(html), name).toContain(`<span class="as-ds-app-header__name">acme</span>`);
      expect(html, name).not.toContain("<img");
    }
  });
});
