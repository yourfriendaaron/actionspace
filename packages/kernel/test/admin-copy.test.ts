/**
 * The admin pages' copy buttons work on page load (`DSN-07`). The pages are
 * rendered to a string and never hydrated, so a `DiagnosticIdentifier`'s copy
 * button has no React handler: the markup carries the whole id, every page
 * loads the design system's copy script from the kernel's own origin, and
 * every page's policy admits that one same-origin script.
 */

import { createElement } from "react";
import { InvalidToken, Registry } from "@yourfriendaaron/capability";
import type { AuthzContext } from "@yourfriendaaron/capability";
import { DIAGNOSTIC_COPY_SELECTOR } from "@yourfriendaaron/design-system/diagnostic-copy";
import { afterEach, describe, expect, it } from "vitest";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { adminAuditApp } from "../src/surfaces/admin-audit.js";
import { ADMIN_PAGE_DIRECTIVES, adminPageHeaders, livePageHeaders } from "../src/surfaces/admin-headers.js";
import type { AdminHomeDeps } from "../src/surfaces/admin-home.js";
import { DIAGNOSTIC_COPY_SCRIPT_PATH, adminDocument } from "../src/surfaces/admin-shell.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { FeedRow, feedRowDisplay } from "../src/surfaces/feed.js";
import type { FeedRowView } from "../src/surfaces/feed.js";
import { configureFixtureIdentity } from "./identity-fixture.js";

const ASSETS = new URL("https://assets.fixture.test/");

/** A record hash: longer than the feed shows whole, so the page elides it. */
const HASH = "9f".repeat(32);

function configure(): void {
  configureKernelSurfaces({
    productName: "Fixture OS",
    errorTypeBaseUri: () => "https://errors.fixture.test",
    audience: () => "https://kernel.fixture.test",
    port: () => 3001,
    assets: {
      consentStylesheet: new URL("consent.css", ASSETS),
      adminStylesheet: new URL("admin.css", ASSETS),
      liveScript: new URL("admin-live.js", ASSETS),
      fonts: new URL("fonts/", ASSETS),
      icons: [],
    },
    identityProvider: () => async () => ({ idpSub: "fixture", email: "a@fixture.test" }),
    logger: () => {
      throw new Error("not read");
    },
  });
  configureFixtureIdentity();
}

const ROW: FeedRowView = {
  id: "aud_01HQX9K3M2N4P5R6S7T8V9W0X1",
  seq: 7,
  ts: "2026-10-31T09:00:00.000Z",
  app: "kernel",
  action: "kernel.grant_role",
  surface: "ui",
  result: "success",
  denied_reason: null,
  error_code: null,
  change: true,
  principal: { kind: "person", label: "Ada" },
  acting_for: null,
  request_id: "req_01HQX9K3M2N4P5R6S7T8V9W0X1",
  correlation_id: "cor_01HQX9K3M2N4P5R6S7T8V9W0X1",
  source_ip: null,
  client: null,
  build_stamp: "build",
  resource_type: "role_grant",
  resource_id: null,
  grant: null,
  prev_hash: "0".repeat(64),
  hash: HASH,
};

afterEach(() => {
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("a server-rendered admin page's copy buttons", () => {
  it("carry the whole id on the button the copy script reads, though the page shows it elided", () => {
    configure();
    const row = createElement(FeedRow, { row: feedRowDisplay(ROW, "2026-10-31") });
    const page = adminDocument({ title: "Audit log", active: "audit", children: row });
    expect(page).toMatch(new RegExp(`<button data-cf="diagnostic-copy" data-cf-value="${HASH}"`));
    expect(page).toContain(`${HASH.slice(0, 12)}…${HASH.slice(-12)}`);
    expect(DIAGNOSTIC_COPY_SELECTOR).toBe('[data-cf="diagnostic-copy"][data-cf-value]');
  });

  it("says an automatic grant's person received the role, naming no administrator (AUTHZ-14)", () => {
    configure();
    const row = feedRowDisplay(
      { ...ROW, action: "kernel.automatic_grant", grant: { person: { kind: "person", label: "Erin" }, role: "notes.user" } } as FeedRowView,
      "2026-10-31",
    );
    expect(row.sentence).toMatch(/^received .+ automatically$/);
  });

  it("load the copy script on every page, live or not, as a same-origin module", () => {
    configure();
    for (const live of [true, false]) {
      const page = adminDocument({ title: "Spend", active: "spend", live, children: null });
      expect(page).toContain(`<script type="module" src="${DIAGNOSTIC_COPY_SCRIPT_PATH}"></script>`);
    }
  });

  it("are admitted by every admin page's policy: same-origin script, and the feed read only where live", () => {
    expect(ADMIN_PAGE_DIRECTIVES).toEqual(["script-src 'self'"]);
    const page = adminPageHeaders()["content-security-policy"];
    expect(page).toContain("default-src 'none'");
    expect(page).toContain("script-src 'self'");
    expect(page).not.toContain("connect-src");
    const live = livePageHeaders()["content-security-policy"];
    expect(live).toContain("script-src 'self'");
    expect(live).toContain("connect-src 'self'");
  });
});

describe("the copy script route", () => {
  function app(signedIn: boolean) {
    const logged: string[] = [];
    const deps = {
      registry: new Registry(),
      invoke: async () => {
        throw new Error("not invoked");
      },
      authenticate: async () => {
        if (!signedIn) throw new InvalidToken();
        return {} as AuthzContext;
      },
      origin: "https://kernel.fixture.test",
      today: () => "2026-10-31",
      typeBaseUri: "https://errors.fixture.test",
      newCorrelationId: () => "cor_fixture",
      newRequestId: () => "req_fixture",
      logger: { internal: (event: string) => logged.push(event) },
    } as unknown as AdminHomeDeps;
    return { app: adminAuditApp(deps), logged };
  }

  it("serves the design system's own script to a signed-in session, from the kernel's origin", async () => {
    configure();
    const res = await app(true).app.request(DIAGNOSTIC_COPY_SCRIPT_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = await res.text();
    expect(body).toContain("wireDiagnosticCopy");
    expect(body).toContain("data-cf-value");
    // A browser module the page loads alone: it imports nothing and names no source map.
    expect(body).not.toMatch(/^\s*import\s/m);
    expect(body).not.toContain("sourceMappingURL");
  });

  it("answers no session with the refusal, as the live script does", async () => {
    configure();
    const { app: refused, logged } = app(false);
    const res = await refused.request(DIAGNOSTIC_COPY_SCRIPT_PATH);
    expect(res.status).toBe(401);
    expect(logged).toEqual(["admin_page_refused"]);
  });
});
