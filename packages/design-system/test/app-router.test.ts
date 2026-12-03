/**
 * The router's pure parts (`./app`): `matchPath` binds `:params` one
 * non-empty, percent-decoded segment each and ignores a trailing slash;
 * `matchRoute` takes the first match and hands back the app's own entry;
 * `interceptedPath` routes a plain same-origin click in place and leaves the
 * rest, and a link within the page being shown, to the browser.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { interceptedPath, matchPath, matchRoute, type RouteDefinition } from "../src/app/router.js";

/** A click as `interceptedPath` reads it; a DOM `MouseEvent` is one. */
type Click = Parameters<typeof interceptedPath>[0];

/** An app's own entry: the router's fields and one of the app's. */
interface AppRoute extends RouteDefinition {
  nav?: { label: string };
}

const route = (path: string): AppRoute => ({ path, title: path, render: () => null });

describe("matchPath", () => {
  it("matches a literal path and binds nothing", () => {
    expect(matchPath("/invoices", "/invoices")).toEqual({});
    expect(matchPath("/", "/")).toEqual({});
  });

  it("binds a parameter, percent-decoded", () => {
    expect(matchPath("/invoices/:invoiceId", "/invoices/inv_123")).toEqual({ invoiceId: "inv_123" });
    expect(matchPath("/statements/:monthStart", "/statements/2026-10-01")).toEqual({ monthStart: "2026-10-01" });
    expect(matchPath("/invoices/:invoiceId", "/invoices/a%20b")).toEqual({ invoiceId: "a b" });
  });

  it("ignores a trailing slash on either side", () => {
    expect(matchPath("/invoices", "/invoices/")).toEqual({});
    expect(matchPath("/invoices/:invoiceId", "/invoices/inv_1/")).toEqual({ invoiceId: "inv_1" });
    expect(matchPath("/settings/billing", "/settings/billing/")).toEqual({});
  });

  it("refuses a different length, a different segment, an empty parameter and a malformed escape", () => {
    expect(matchPath("/invoices", "/invoices/inv_1")).toBeNull();
    expect(matchPath("/invoices/:invoiceId", "/invoices")).toBeNull();
    expect(matchPath("/invoices/:invoiceId", "/customers/cus_1")).toBeNull();
    expect(matchPath("/invoices/:invoiceId", "/invoices//")).toBeNull();
    expect(matchPath("/invoices/:invoiceId", "/invoices/%E0%A4%A")).toBeNull();
    expect(matchPath("/", "/invoices")).toBeNull();
  });
});

describe("matchRoute", () => {
  const routes = [route("/"), route("/invoices"), route("/invoices/:invoiceId")];

  it("returns the first matching route with its parameters", () => {
    expect(matchRoute(routes, "/invoices/inv_9")?.route.path).toBe("/invoices/:invoiceId");
    expect(matchRoute(routes, "/invoices/inv_9")?.params).toEqual({ invoiceId: "inv_9" });
    expect(matchRoute(routes, "/")?.route.path).toBe("/");
  });

  it("hands back the app's own entry, its own fields kept", () => {
    const tabbed: AppRoute = { ...route("/invoices"), nav: { label: "Invoices" } };
    expect(matchRoute([tabbed], "/invoices")?.route.nav?.label).toBe("Invoices");
  });

  it("returns null for a path no route matches, so the not-found screen renders", () => {
    expect(matchRoute(routes, "/nowhere")).toBeNull();
    expect(matchRoute(routes, "/invoices/inv_9/extra")).toBeNull();
  });
});

describe("interceptedPath", () => {
  const ORIGIN = "https://acme.example.test";

  interface FakeAnchor {
    href: string;
    hasAttribute(name: string): boolean;
    getAttribute(name: string): string | null;
  }

  /** Node has no DOM: `interceptedPath` needs only an `Element` whose `closest` finds the anchor. */
  class FakeElement {
    anchor: FakeAnchor | null = null;
    closest(): FakeAnchor | null {
      return this.anchor;
    }
  }

  beforeAll(() => {
    vi.stubGlobal("Element", FakeElement);
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  /** A left click on an anchor carrying these attributes. */
  function clickOn(attributes: Record<string, string>, init: Partial<Click> = {}): Click {
    const href = attributes["href"];
    const target = new FakeElement();
    target.anchor = {
      href: href === undefined ? "" : new URL(href, ORIGIN).href,
      hasAttribute: (name) => name in attributes,
      getAttribute: (name) => attributes[name] ?? null,
    };
    const event = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
    return { ...event, target, ...init };
  }

  it("routes a plain same-origin click, keeping the query and hash", () => {
    expect(interceptedPath(clickOn({ href: "/invoices?sort=name#top" }), ORIGIN)).toBe("/invoices?sort=name#top");
  });

  it("leaves modified clicks, other targets, downloads and other origins to the browser", () => {
    expect(interceptedPath(clickOn({ href: "/invoices" }, { metaKey: true }), ORIGIN)).toBeNull();
    expect(interceptedPath(clickOn({ href: "/invoices" }, { button: 1 }), ORIGIN)).toBeNull();
    expect(interceptedPath(clickOn({ href: "/invoices" }, { defaultPrevented: true }), ORIGIN)).toBeNull();
    expect(interceptedPath(clickOn({ href: "/invoices", target: "_blank" }), ORIGIN)).toBeNull();
    expect(interceptedPath(clickOn({ href: "/export.csv", download: "" }), ORIGIN)).toBeNull();
    expect(interceptedPath(clickOn({ href: "https://elsewhere.test/invoices" }), ORIGIN)).toBeNull();
    expect(interceptedPath(clickOn({}), ORIGIN)).toBeNull();
  });

  it("leaves a link to a place in the page being shown to the browser, so the skip link scrolls and moves focus", () => {
    const here = { pathname: "/invoices", search: "?sort=name" };
    expect(interceptedPath(clickOn({ href: "#main-content" }), ORIGIN, { pathname: "/", search: "" })).toBeNull();
    expect(interceptedPath(clickOn({ href: "/invoices?sort=name#top" }), ORIGIN, here)).toBeNull();
    // A different path or query is a navigation, with its hash kept.
    expect(interceptedPath(clickOn({ href: "/invoices?sort=name" }), ORIGIN, here)).toBe("/invoices?sort=name");
    expect(interceptedPath(clickOn({ href: "/invoices?sort=due#top" }), ORIGIN, here)).toBe("/invoices?sort=due#top");
    expect(interceptedPath(clickOn({ href: "/customers#top" }), ORIGIN, here)).toBe("/customers#top");
  });
});
