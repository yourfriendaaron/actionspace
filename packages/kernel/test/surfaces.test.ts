/**
 * The capabilities and surfaces read every app name, scope, label and asset
 * from the composition: the surfaces refuse before they are configured, the
 * admin pages name the product and the app definitions the composition
 * passed, and the capabilities declare into the registry they are handed with
 * nothing on the agent surface.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Registry } from "@yourfriendaaron/capability";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { KernelAppDefinition } from "../src/identity/app-definition.js";
import { ADMIN_PAGE_SCOPES, KERNEL_ORDINARY_CEILING, KERNEL_SCOPES } from "../src/identity/scopes.js";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { listFreezes } from "../src/domain/freeze.js";
import { eligibleApps } from "../src/domain/policy.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { actionDone, appLabel, hasActionLabel, roleLabel } from "../src/surfaces/admin-labels.js";
import { MANDATE_NAMES } from "../src/domain/mandates.js";
import { adminDocument, adminNav } from "../src/surfaces/admin-shell.js";
import { configureKernelSurfaces, kernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import type { KernelSurfacesConfig } from "../src/surfaces/config.js";
import { mountProtocolAssets } from "../src/surfaces/protocol-assets.js";
import type { ProtocolSurfaceDeps } from "../src/surfaces/protocol-shared.js";
import { sessionCookieName } from "../src/surfaces/protocol-surface.js";
import { configureFixtureIdentity, NOTES_APP } from "./identity-fixture.js";

const ASSETS = new URL("https://assets.fixture.test/");

function surfaces(overrides: Partial<KernelSurfacesConfig> = {}): KernelSurfacesConfig {
  return {
    productName: "Fixture OS",
    errorTypeBaseUri: () => "https://errors.fixture.test",
    audience: () => "https://kernel.fixture.test",
    port: () => 3001,
    assets: {
      consentStylesheet: new URL("consent.css", ASSETS),
      adminStylesheet: new URL("admin.css", ASSETS),
      liveScript: new URL("admin-live.js", ASSETS),
      fonts: new URL("fonts/", ASSETS),
      icons: [{ path: "/favicon.svg", file: new URL("favicon.svg", ASSETS), contentType: "image/svg+xml" }],
    },
    identityProvider: () => async () => ({ idpSub: "fixture", email: "a@fixture.test" }),
    logger: () => {
      throw new Error("not read");
    },
    ...overrides,
  };
}

const NOTES_WITH_PAGES: KernelAppDefinition = {
  ...NOTES_APP,
  capabilities: [{ name: "write_note", title: "Write a note", action: "notes.write_note" }],
  actionLabels: {
    "notes.write_note": ["wrote a note", "write a note"],
    "kernel.invite_user": ["invited someone to notes", "invite someone to notes"],
    "ledger.post_entry": ["posted for notes", "post for notes"],
  },
  spendPolicy: true,
};

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the surfaces' configuration", () => {
  it("refuses every read before a composition sets it, and an incomplete one", () => {
    expect(() => kernelSurfaces()).toThrow(/configureKernelSurfaces/);
    expect(() => configureKernelSurfaces(surfaces({ productName: " " }))).toThrow(/productName/);
    const assets = { ...surfaces().assets, fonts: new URL("fonts", ASSETS) };
    expect(() => configureKernelSurfaces(surfaces({ assets }))).toThrow(/assets\.fonts/);
  });

  it("sets neutral cookie names unless the composition passes its own", () => {
    configureKernelSurfaces(surfaces());
    expect(sessionCookieName()).toBe("session");
    configureKernelSurfaces(surfaces({ cookieNames: { session: "own_session", flow: "own_flow" } }));
    expect(sessionCookieName()).toBe("own_session");
  });
});

describe("the admin pages' words", () => {
  it("name the product and the app definitions, with Authorization always second", () => {
    configureKernelSurfaces(surfaces());
    configureFixtureIdentity();
    expect(adminNav().map((item) => item.page)).toEqual(["home", "authorization", "displays", "audit", "spend", "agents", "freeze"]);
    const page = adminDocument({ title: "Home", active: "home", children: null });
    expect(page).toContain("<title>Home · Fixture OS admin</title>");

    configureFixtureIdentity({ apps: [NOTES_WITH_PAGES] });
    expect(adminNav().find((item) => item.page === "authorization")?.label).toBe("Authorization");
    expect(appLabel("notes")).toBe("Notes");
    expect(appLabel("kernel")).toBe("Kernel");
    expect(appLabel("other")).toBe("Another app");
    expect(roleLabel("notes.user")).toBe("notes access");
    expect(roleLabel("kernel.admin")).toBe("kernel administrator");
    expect(actionDone("notes.write_note", "notes")).toBe("wrote a note");
    // An app's words reach only the rows it records, whatever domain names the action (CAP-09), and never a kernel action.
    expect(actionDone("ledger.post_entry", "notes")).toBe("posted for notes");
    expect(actionDone("ledger.post_entry", "other")).toBe("used Another app");
    expect(actionDone("kernel.invite_user", "notes")).toBe("invited someone");
    expect(actionDone("kernel.invite_user", "kernel")).toBe("invited someone");
    expect(actionDone("kernel.grant_role", "kernel")).toBe("granted a role");
    expect(actionDone("kernel.enroll_display", "kernel")).toBe("enrolled a display");
    expect(actionDone("kernel.grant_display_role", "kernel")).toBe("granted a display a role");
    expect(actionDone("kernel.fetch_client_metadata", "kernel")).toBe("fetched a client's metadata");
    expect(actionDone("kernel.renew_consent", "kernel")).toBe("renewed a client's approval");
    expect(actionDone("kernel.renew_session", "kernel")).toBe("renewed an app session");
    expect(actionDone("kernel.submit_consent", "kernel")).toBe("approved a client");
    expect(actionDone("kernel.redeem_invite", "kernel")).toBe("accepted an invite");
    expect(actionDone("kernel.automatic_grant", "kernel")).toBe("received a role automatically");
    expect(actionDone("notes.unlisted", "notes")).toBe("used Notes");
    expect(actionDone("ledger.post_entry", "ledger")).toBe("used Another app");
  });
});

describe("the capabilities", () => {
  it("declare into the registry they are handed, with nothing on mcp and the apps the composition passed", () => {
    configureFixtureIdentity({ apps: [NOTES_WITH_PAGES] });
    // A real registry of the capability runtime this package ships beside: `define` validates each descriptor.
    const registry = new Registry();
    declareKernelCapabilities(
      { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }) },
      registry,
    );
    const declared = registry.all();
    expect(declared.length).toBeGreaterThan(20);
    expect(declared.filter((capability) => capability.surfaces.includes("mcp")).map((capability) => capability.name)).toEqual([]);
    expect(registry.get("revoke_refresh_family")?.required_scope).toBe(KERNEL_SCOPES.REFRESH_FAMILY_REVOKE);
    // An idempotent grant answers 200 whether it granted or found the grant held (API-07).
    expect(registry.get("grant_role")?.rest?.success).toBe(200);
    expect(eligibleApps()).toEqual(["notes"]);

    // A kernel serving no app declares the same capabilities.
    configureFixtureIdentity({ apps: [] });
    const bare = new Registry();
    declareKernelCapabilities(
      { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }) },
      bare,
    );
    expect(bare.all().length).toBe(declared.length);
  });

  it("name every kernel capability's audit action in words the admin pages use (DSN-07)", () => {
    configureFixtureIdentity({ apps: [] });
    const registry = new Registry();
    declareKernelCapabilities(
      { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: Buffer.alloc(32, 7) }) },
      registry,
    );
    const unlabelled = registry
      .all()
      .map((capability) => capability.audit_action)
      .filter((action) => action.startsWith("kernel.") && !hasActionLabel(action));
    expect(unlabelled).toEqual([]);
    // The page's and the tick's own actions, which no capability declares.
    expect([MANDATE_NAMES.sign_action, MANDATE_NAMES.expire_action, MANDATE_NAMES.tick_action].filter((action) => !hasActionLabel(action))).toEqual([]);
  });

  it("list the apps' capabilities before the kernel's on the kill switch", async () => {
    configureFixtureIdentity({ apps: [NOTES_WITH_PAGES] });
    const listing = await listFreezes(
      { listFreezes: async () => [{ name: "write_note", frozenAt: "2026-01-01T00:00:00.000Z" }] },
      { kernel: [{ name: "grant_role", title: "Grant a role", action: "kernel.grant_role" }] },
    );
    expect(listing.frozen).toEqual([
      { capability: "write_note", frozenAt: "2026-01-01T00:00:00.000Z", known: { app: "notes", title: "Write a note", action: "notes.write_note" } },
    ]);
    expect(listing.freezable.map((entry) => [entry.app, entry.capability])).toEqual([["kernel", "grant_role"]]);
  });

  it("mint the admin pages only scopes in the kernel's ceiling", () => {
    expect(ADMIN_PAGE_SCOPES.every((scope) => KERNEL_ORDINARY_CEILING.includes(scope))).toBe(true);
  });
});

// The consent stylesheet is the whole design system's CSS, over a megabyte
// raw: sent uncompressed, it is most of every admin page's first download.
describe("the stylesheet routes", () => {
  it("send the coding the request accepts, brotli first, and the file's current bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kernel-css-"));
    try {
      const file = join(dir, "consent.css");
      const css = `.a{color:red}${".b{margin:0}".repeat(2000)}`;
      writeFileSync(file, css);
      configureKernelSurfaces(surfaces({ assets: { ...surfaces().assets, consentStylesheet: pathToFileURL(file) } }));
      const app = new Hono();
      mountProtocolAssets(app, {} as ProtocolSurfaceDeps);
      const get = (acceptEncoding?: string) =>
        app.request("/consent.css", { headers: acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding } });

      const br = await get("gzip, deflate, br");
      expect([br.headers.get("content-encoding"), br.headers.get("vary")]).toEqual(["br", "Accept-Encoding"]);
      const brBytes = Buffer.from(await br.arrayBuffer());
      expect(brBytes.length).toBeLessThan(css.length / 10);
      expect(brotliDecompressSync(brBytes).toString()).toBe(css);

      const gz = await get("gzip, br;q=0");
      expect(gz.headers.get("content-encoding")).toBe("gzip");
      expect(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString()).toBe(css);

      // `*` names every coding not refused by name.
      expect((await get("*")).headers.get("content-encoding")).toBe("br");
      expect((await get("*, br;q=0")).headers.get("content-encoding")).toBe("gzip");
      expect((await get("*, br;q=0, gzip;q=0")).headers.get("content-encoding")).toBeNull();

      for (const plain of [await get(), await get("identity")]) {
        expect([plain.headers.get("content-encoding"), plain.headers.get("vary"), plain.headers.get("content-type")]).toEqual([
          null,
          "Accept-Encoding",
          "text/css; charset=utf-8",
        ]);
        expect(await plain.text()).toBe(css);
      }

      writeFileSync(file, ".c{color:blue}");
      expect(brotliDecompressSync(Buffer.from(await (await get("br")).arrayBuffer())).toString()).toBe(".c{color:blue}");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Catches a revisit after max-age downloading the whole stylesheet again, and
  // a stale 304 after the file changed (RFC 9110 13.1.2, 15.4.5).
  it("answer a revisit carrying the ETag with 304 and no body, and a changed file with a new ETag", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kernel-css-"));
    try {
      const file = join(dir, "consent.css");
      writeFileSync(file, ".a{color:red}");
      configureKernelSurfaces(surfaces({ assets: { ...surfaces().assets, consentStylesheet: pathToFileURL(file) } }));
      const app = new Hono();
      mountProtocolAssets(app, {} as ProtocolSurfaceDeps);
      const get = (headers: Record<string, string> = {}) => app.request("/consent.css", { headers });

      const first = await get({ "accept-encoding": "br" });
      const tag = first.headers.get("etag");
      // A strong entity-tag: a quoted opaque string, no W/ prefix (RFC 9110 8.8.3).
      expect(tag).toMatch(/^"[\x21\x23-\x7e]+"$/);
      // Each coding is its own representation, so its tag differs (RFC 9110 8.8.3.3).
      const plainTag = (await get()).headers.get("etag");
      expect(plainTag).toMatch(/^"[\x21\x23-\x7e]+"$/);
      expect(plainTag).not.toBe(tag);

      for (const match of [tag!, `"other", ${tag!}`, `W/${tag!}`, "*"]) {
        const revisit = await get({ "accept-encoding": "br", "if-none-match": match });
        expect(revisit.status).toBe(304);
        expect(await revisit.text()).toBe("");
        expect([
          revisit.headers.get("etag"),
          revisit.headers.get("cache-control"),
          revisit.headers.get("vary"),
          revisit.headers.get("x-content-type-options"),
        ]).toEqual([tag, "public, max-age=300", "Accept-Encoding", "nosniff"]);
        expect(revisit.headers.get("content-security-policy")).toBe(first.headers.get("content-security-policy"));
      }
      // The identity tag does not match the brotli representation.
      expect((await get({ "accept-encoding": "br", "if-none-match": plainTag! })).status).toBe(200);

      writeFileSync(file, ".c{color:blue}");
      const changed = await get({ "accept-encoding": "br", "if-none-match": tag! });
      expect(changed.status).toBe(200);
      expect(changed.headers.get("etag")).toMatch(/^"[\x21\x23-\x7e]+"$/);
      expect(changed.headers.get("etag")).not.toBe(tag);
      expect(brotliDecompressSync(Buffer.from(await changed.arrayBuffer())).toString()).toBe(".c{color:blue}");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
