/**
 * `AppHeader` and `SettingsPage`, rendered on the server as the kernel renders
 * them (spec: The header, Settings). The brand is the logo and the lowercase
 * name linking home, and no image without a logo; the current tab carries
 * `aria-current="page"`; the right side runs marker, actions, gear, the Theme
 * control, Sign out, the gear and Sign out only when given and the Theme
 * control always; Sign out is a form POST to the path given. The Theme
 * control's icon shows the current choice and it opens the three choices in a
 * popover, the current one pressed; with `themeForm` each is a form POST. Settings heads You first, then the app's name, and only with an app.
 */

import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AppHeader, DesignSystemRefusal, SettingsPage } from "../src/index.js";

const parse = (element: ReactElement) =>
  // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is React's own render of literals in this file, never ingested input
  new new Window().DOMParser().parseFromString(renderToStaticMarkup(element), "text/html");

const ADMIN_TABS = [
  { label: "Home", href: "/admin" },
  { label: "Approvals", href: "/admin/approvals", current: true, count: 4 },
  { label: "Audit", href: "/admin/audit" },
];

describe("AppHeader's brand", () => {
  it("shows the logo then the name in lowercase, the pair linking to the surface's home", () => {
    const doc = parse(<AppHeader brand={{ name: "IR CRM", href: "/crm", logoSrc: "/logo-0123456789ab.svg" }} />);
    const link = doc.querySelector("header a");
    expect(link?.getAttribute("href")).toBe("/crm");
    expect(link?.textContent).toBe("ir crm");
    expect(link?.querySelector("img")?.getAttribute("src")).toBe("/logo-0123456789ab.svg");
  });

  it("reserves the logo's box before it loads when its width is given", () => {
    const doc = parse(<AppHeader brand={{ name: "os", href: "/", logoSrc: "/logo-0123456789ab.svg", logoWidth: 66 }} />);
    const img = doc.querySelector("header img");
    expect(img?.getAttribute("height")).toBe("16");
    expect(img?.getAttribute("width")).toBe("66");
  });

  it("centres the logo and the name as boxes when no descent is given", () => {
    const doc = parse(<AppHeader brand={{ name: "os", href: "/", logoSrc: "/logo-0123456789ab.svg", logoWidth: 66 }} />);
    expect(doc.querySelector("header a")?.getAttribute("class")).toBe("cds--header__name as-ds-app-header__brand");
    expect(doc.querySelector("header img")?.getAttribute("class")).toBe("as-ds-app-header__logo");
    expect(doc.querySelector("header img")?.hasAttribute("style")).toBe(false);
  });

  it("sets the logo on the name's baseline by its descent, to the half pixel, with no style attribute", () => {
    for (const [descent, step] of [[4.488, 9], [0, 0], [8, 16], [1.2, 2]] as const) {
      const doc = parse(<AppHeader brand={{ name: "os", href: "/", logoSrc: "/logo-0123456789ab.svg", logoDescent: descent }} />);
      expect(doc.querySelector("header a")?.classList.contains("as-ds-app-header__brand--baseline"), String(descent)).toBe(true);
      const img = doc.querySelector("header img");
      expect(img?.getAttribute("class"), String(descent)).toBe(`as-ds-app-header__logo as-ds-app-header__logo--descent-${step}`);
      expect(img?.hasAttribute("style")).toBe(false);
    }
  });

  it("ignores a descent without a logo, and refuses one outside 0 to 8 px", () => {
    const bare = parse(<AppHeader brand={{ name: "os", href: "/", logoDescent: 4 }} />);
    expect(bare.querySelector("header a")?.getAttribute("class")).toBe("cds--header__name as-ds-app-header__brand");
    for (const bad of [-1, 8.5, Number.NaN, "4" as unknown as number]) {
      expect(() => parse(<AppHeader brand={{ name: "os", href: "/", logoSrc: "/l.svg", logoDescent: bad }} />), String(bad)).toThrow(DesignSystemRefusal);
    }
  });

  // as-48za: an adopter whose logo carries the brand hides a long name on a phone
  // by opting in; the default ellipsizes it, and the link keeps the name either way.
  it("hides the name below 480px only when compactName is hide, keeping it as the link's name, and refuses hide without a logo", () => {
    const fallback = parse(<AppHeader brand={{ name: "Investor Relations", href: "/", logoSrc: "/l.svg" }} />);
    expect(fallback.querySelector("header a")?.classList.contains("as-ds-app-header__brand--compact-hide")).toBe(false);
    const ellipsis = parse(<AppHeader brand={{ name: "Investor Relations", href: "/", logoSrc: "/l.svg" }} compactName="ellipsis" />);
    expect(ellipsis.querySelector("header a")?.classList.contains("as-ds-app-header__brand--compact-hide")).toBe(false);
    const hide = parse(<AppHeader brand={{ name: "Investor Relations", href: "/", logoSrc: "/l.svg" }} compactName="hide" />);
    const link = hide.querySelector("header a");
    expect(link?.classList.contains("as-ds-app-header__brand--compact-hide")).toBe(true);
    expect(link?.textContent).toBe("investor relations");
    expect(() => parse(<AppHeader brand={{ name: "os", href: "/" }} compactName="hide" />)).toThrow(DesignSystemRefusal);
    expect(() => parse(<AppHeader brand={{ name: "os", href: "/", logoSrc: "/l.svg" }} compactName={"clip" as "hide"} />)).toThrow(DesignSystemRefusal);
  });

  it("requests no image without a logo, and has no tabs, gear or Sign out when given none", () => {
    const doc = parse(<AppHeader brand={{ name: "os", href: "/" }} />);
    expect(doc.querySelectorAll("img")).toHaveLength(0);
    expect(doc.querySelectorAll("nav")).toHaveLength(0);
    expect(doc.querySelectorAll("form")).toHaveLength(0);
    expect(doc.querySelectorAll("a")).toHaveLength(1);
    expect(doc.querySelector('.cds--header__global button[aria-label="Theme"]')).not.toBeNull();
  });
});

describe("AppHeader's tabs", () => {
  it("lists each section as a link, marking the current one and showing its count", () => {
    const doc = parse(<AppHeader brand={{ name: "admin", href: "/admin" }} tabs={ADMIN_TABS} />);
    const links = [...doc.querySelectorAll('nav[aria-label="Sections"] a')];
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/admin", "/admin/approvals", "/admin/audit"]);
    expect(links.map((link) => link.textContent)).toEqual(["Home", "Approvals4", "Audit"]);
    expect(links.map((link) => link.getAttribute("aria-current"))).toEqual([null, "page", null]);
  });

  // Catches the top tab row losing the class adopters' styles and tests select it by, which fails silently.
  it("keeps the class as-ds-app-header__tabs on the top tab row", () => {
    const doc = parse(<AppHeader brand={{ name: "admin", href: "/admin" }} tabs={ADMIN_TABS} />);
    expect(doc.querySelector('nav[aria-label="Sections"]')?.classList.contains("as-ds-app-header__tabs")).toBe(true);
  });

  it("gives a screen reader the count's label after the count, hidden from sight, and no label without a count", () => {
    const doc = parse(
      <AppHeader
        brand={{ name: "admin", href: "/admin" }}
        tabs={[
          { label: "Approvals", href: "/admin/approvals", count: 4, countLabel: "waiting" },
          { label: "Audit", href: "/admin/audit", countLabel: "waiting" },
        ]}
      />,
    );
    const [approvals, audit] = [...doc.querySelectorAll('nav[aria-label="Sections"] a')];
    expect(approvals?.textContent).toBe("Approvals4 waiting");
    const hidden = approvals?.querySelector(".cds--visually-hidden");
    expect(hidden?.textContent).toBe(" waiting");
    expect(hidden?.previousElementSibling?.textContent).toBe("4");
    expect(audit?.textContent).toBe("Audit");
  });

  // as-gpk3 1-3: an adopter painted alert counts red by nth-child, since a tab had no tone.
  it("draws an alert count in Carbon's red tag on tabs and sub-tabs, a count with no tone in its gray tag", () => {
    const doc = parse(
      <AppHeader
        brand={{ name: "desk", href: "/" }}
        tabs={[
          { label: "Queue", href: "/queue", count: 18, countLabel: "waiting", tone: "alert" },
          { label: "Cases", href: "/cases", count: 42, countLabel: "open" },
        ]}
        subTabs={[
          { label: "Flagged", href: "/queue/flagged", count: 2, countLabel: "flagged", tone: "alert" },
          { label: "Archive", href: "/queue/archive", count: 9 },
        ]}
      />,
    );
    const tags = (row: string) =>
      [...doc.querySelectorAll(`nav[aria-label="${row}"] a .as-ds-app-header__count`)].map((tag) =>
        ["red", "gray"].filter((type) => tag.classList.contains(`cds--tag--${type}`)),
      );
    expect(tags("Sections")).toEqual([["red"], ["gray"]]);
    expect(tags("Pages")).toEqual([["red"], ["gray"]]);
  });

  it("adds no text for a tone: the tab reads its label, count and countLabel as without one", () => {
    const read = (tone: "alert" | undefined) => {
      const doc = parse(
        <AppHeader brand={{ name: "desk", href: "/" }} tabs={[{ label: "Queue", href: "/queue", count: 18, countLabel: "waiting", ...(tone ? { tone } : {}) }]} />,
      );
      const link = doc.querySelector('nav[aria-label="Sections"] a');
      return { text: link?.textContent, hidden: link?.querySelector(".cds--visually-hidden")?.textContent };
    };
    expect(read("alert")).toEqual({ text: "Queue18 waiting", hidden: " waiting" });
    expect(read("alert")).toEqual(read(undefined));
  });

  it("refuses a tone it has no colour for", () => {
    const bad = { label: "Queue", href: "/queue", count: 1, tone: "warning" as "alert" };
    expect(() => parse(<AppHeader brand={{ name: "desk", href: "/" }} tabs={[bad]} />)).toThrow(DesignSystemRefusal);
    expect(() => parse(<AppHeader brand={{ name: "desk", href: "/" }} subTabs={[bad]} />)).toThrow(DesignSystemRefusal);
  });

  // With no script (the kernel's server-rendered pages) nothing measures the bar:
  // every tab stays in the row, which scrolls as it does without More.
  it("renders every tab in the row and no More on the server", () => {
    const tabs = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"].map((label) => ({ label, href: `/${label}` }));
    const doc = parse(<AppHeader brand={{ name: "desk", href: "/" }} tabs={tabs} />);
    const row = doc.querySelector('nav[aria-label="Sections"]');
    expect([...(row?.querySelectorAll("a") ?? [])].map((link) => link.textContent)).toEqual(tabs.map((tab) => tab.label));
    expect(row?.querySelector(".cds--header__submenu, .as-ds-app-header__measure")).toBeNull();
    expect(row?.classList.contains("as-ds-app-header__tabs--fitted")).toBe(false);
  });

  it("puts sub-tabs in a second row of their own, after the bar", () => {
    const doc = parse(
      <AppHeader
        brand={{ name: "admin", href: "/admin" }}
        tabs={ADMIN_TABS}
        subTabs={[
          { label: "Events", href: "/admin/audit", current: true },
          { label: "Exports", href: "/admin/audit/exports" },
        ]}
      />,
    );
    const row = doc.querySelector('nav[aria-label="Pages"]');
    expect(row?.closest("header")).toBeNull();
    expect(doc.querySelector("header")?.compareDocumentPosition(row as never)).toBe(4); // DOCUMENT_POSITION_FOLLOWING
    expect([...(row?.querySelectorAll("a") ?? [])].map((link) => link.getAttribute("aria-current"))).toEqual(["page", null]);
  });
});

describe("AppHeader's side menu below lg", () => {
  // The bug: below lg the tabs sat in a sideways-scrolling strip that cut the
  // brand and hid the last tab behind the actions, and an app had to build the
  // menu header itself to get them out of the bar.
  it("puts every tab and Sign out in a side menu the menu button opens with no script", () => {
    const doc = parse(<AppHeader brand={{ name: "admin", href: "/admin" }} tabs={ADMIN_TABS} signOutAction="/sign-out" />);
    const button = doc.querySelector("header button.cds--header__menu-toggle");
    expect(button?.getAttribute("aria-label")).toBe("Menu");
    expect(button?.getAttribute("type")).toBe("button");
    // First in the bar, as Carbon's UI Shell sets it, before the brand.
    expect(button?.compareDocumentPosition(doc.querySelector("header > a") as never)).toBe(4); // DOCUMENT_POSITION_FOLLOWING
    const menu = doc.getElementById(button?.getAttribute("popovertarget") ?? "");
    expect(menu?.getAttribute("popover")).toBe("auto");
    const side = menu?.querySelector("nav.cds--side-nav");
    expect(side?.getAttribute("aria-label")).toBe("Menu");
    // Every list in the side nav holds only list items (`DSN-23`): the tabs through `SideNavHeaderItems`.
    for (const list of side?.querySelectorAll("ul") ?? []) {
      expect([...list.children].every((child) => child.tagName === "LI")).toBe(true);
    }
    const links = [...(side?.querySelectorAll(".cds--side-nav__header-navigation a") ?? [])];
    expect(links.map((link) => [link.getAttribute("href"), link.getAttribute("aria-current")])).toEqual([
      ["/admin", null],
      ["/admin/approvals", "page"],
      ["/admin/audit", null],
    ]);
    // Sign out submits the bar's own form, a POST to the path given.
    const signOut = side?.querySelector('button[type="submit"]');
    expect(signOut?.textContent).toBe("Sign out");
    const form = doc.getElementById(signOut?.getAttribute("form") ?? "");
    expect(form?.tagName).toBe("FORM");
    expect(form?.getAttribute("method")).toBe("post");
    expect(form?.getAttribute("action")).toBe("/sign-out");
    expect(form?.closest(".cds--header__global")).not.toBeNull();
  });

  it("holds only what the surface passes: tabs without Sign out, Sign out without tabs, and no menu with neither", () => {
    const tabsOnly = parse(<AppHeader brand={{ name: "admin", href: "/admin" }} tabs={ADMIN_TABS} />);
    expect(tabsOnly.querySelectorAll("[popover] .cds--side-nav__header-navigation a")).toHaveLength(3);
    expect(tabsOnly.querySelector('[popover] button[type="submit"]')).toBeNull();

    const signOutOnly = parse(<AppHeader brand={{ name: "os", href: "/" }} signOutAction="/sign-out" />);
    expect(signOutOnly.querySelector("[popover] .cds--side-nav__header-navigation")).toBeNull();
    expect(signOutOnly.querySelector('[popover] button[type="submit"]')?.textContent).toBe("Sign out");

    const neither = parse(<AppHeader brand={{ name: "os", href: "/" }} />);
    expect(neither.querySelector(".cds--header__menu-toggle")).toBeNull();
    expect(neither.querySelector(".cds--side-nav")).toBeNull();
  });
});

describe("AppHeader's actions", () => {
  it("runs marker, actions, the settings gear, then Sign out as a POST to the path given", () => {
    const doc = parse(
      <AppHeader
        brand={{ name: "admin", href: "/admin" }}
        marker={<span id="marker">local</span>}
        actions={<button id="search" type="button">Search</button>}
        settingsHref="/admin/settings"
        signOutAction="/sign-out"
      />,
    );
    const gear = doc.querySelector('a[href="/admin/settings"]');
    expect(doc.getElementById(gear?.getAttribute("aria-labelledby") ?? "")?.textContent).toBe("Settings");
    const form = doc.querySelector("form");
    expect(form?.getAttribute("method")).toBe("post");
    expect(form?.getAttribute("action")).toBe("/sign-out");
    expect(form?.querySelector('button[type="submit"]')?.textContent).toBe("Sign out");

    const order = ["#marker", "#search", 'a[href="/admin/settings"]', "form"].map((selector) => doc.querySelector(selector));
    for (const [before, after] of order.slice(0, -1).map((one, i) => [one, order[i + 1]] as const)) {
      expect(before?.compareDocumentPosition(after as never)).toBe(4); // DOCUMENT_POSITION_FOLLOWING
    }
  });
});

/** The bar's controls in order, each named by what it is. */
function barOrder(doc: ReturnType<typeof parse>): string[] {
  const bar = doc.querySelector(".cds--header__global");
  return [...(bar?.querySelectorAll('#marker, #search, a[href="/admin/settings"], button[aria-label="Theme"], form.as-ds-app-header__sign-out') ?? [])].map(
    (element) => (element.tagName === "FORM" ? "sign out" : element.id || element.getAttribute("aria-label") || "gear"),
  );
}

describe("AppHeader's Theme control", () => {
  it("sits after the app's actions and the gear, immediately before Sign out", () => {
    const doc = parse(
      <AppHeader
        brand={{ name: "admin", href: "/admin" }}
        marker={<span id="marker">local</span>}
        actions={<button id="search" type="button">Search</button>}
        settingsHref="/admin/settings"
        signOutAction="/sign-out"
      />,
    );
    expect(barOrder(doc)).toEqual(["marker", "search", "gear", "Theme", "sign out"]);
  });

  it("is last in the bar without Sign out, after the app's actions", () => {
    const doc = parse(<AppHeader brand={{ name: "IR CRM", href: "/" }} actions={<button id="search" type="button">Search</button>} />);
    expect(barOrder(doc)).toEqual(["search", "Theme"]);
    const bar = doc.querySelector(".cds--header__global");
    const last = [...(bar?.querySelectorAll("button") ?? [])].filter((button) => button.closest("[popover]") === null).at(-1);
    expect(last?.getAttribute("aria-label")).toBe("Theme");
  });

  it("opens the three choices in a popover with no script, Match device pressed and checked by default", () => {
    const doc = parse(<AppHeader brand={{ name: "os", href: "/" }} />);
    const control = doc.querySelector('button[aria-label="Theme"]');
    const menu = doc.getElementById(control?.getAttribute("popovertarget") ?? "");
    expect(menu?.getAttribute("popover")).toBe("auto");
    expect(menu?.getAttribute("role")).toBe("group");
    expect(menu?.getAttribute("aria-label")).toBe("Theme");
    const choices = [...(menu?.querySelectorAll("button") ?? [])];
    expect(choices.map((button) => [button.textContent, button.getAttribute("aria-pressed"), button.querySelector("svg") !== null])).toEqual([
      ["Match device", "true", true],
      ["Light", "false", false],
      ["Dark", "false", false],
    ]);
    // Outside a provider and a form, a choice closes the popover and changes nothing.
    expect(choices.map((button) => [button.getAttribute("type"), button.getAttribute("popovertargetaction")])).toEqual([
      ["button", "hide"],
      ["button", "hide"],
      ["button", "hide"],
    ]);
  });

  it("with a form, posts the choice and the page to return to, the current one pressed, its icon following it", () => {
    const icons = (["system", "light", "dark"] as const).map((current) => {
      const doc = parse(<AppHeader brand={{ name: "os", href: "/" }} themeForm={{ action: "/admin/theme", returnTo: "/inbox?page=2", current }} />);
      const form = doc.querySelector("[popover] form");
      expect(form?.getAttribute("method")).toBe("post");
      expect(form?.getAttribute("action")).toBe("/admin/theme");
      expect(form?.querySelector('input[type="hidden"][name="return"]')?.getAttribute("value")).toBe("/inbox?page=2");
      const choices = [...(form?.querySelectorAll('button[type="submit"][name="theme"]') ?? [])];
      expect(choices.map((button) => button.getAttribute("value"))).toEqual(["system", "light", "dark"]);
      expect(choices.filter((button) => button.getAttribute("aria-pressed") === "true").map((button) => button.getAttribute("value"))).toEqual([current]);
      return doc.querySelector('button[aria-label="Theme"] svg path')?.getAttribute("d");
    });
    expect(new Set(icons).size).toBe(3);
  });
});

describe("SettingsPage", () => {
  it("heads the page, then You, then the app's name, each over its own content", () => {
    const doc = parse(
      <SettingsPage
        title="Settings"
        you={<p id="you">Theme</p>}
        app={{ name: "admin", content: <p id="app">Approvals</p> }}
      />,
    );
    expect([...doc.querySelectorAll("h1, h2")].map((heading) => `${heading.tagName} ${heading.textContent}`)).toEqual([
      "H1 Settings",
      "H2 You",
      "H2 admin",
    ]);
    const sections = [...doc.querySelectorAll("section")];
    expect(sections.map((section) => section.querySelector("p")?.id)).toEqual(["you", "app"]);
    for (const section of sections) {
      const heading = doc.getElementById(section.getAttribute("aria-labelledby") ?? "");
      expect(section.contains(heading as never)).toBe(true);
    }
  });

  it("has no app section when no app is passed", () => {
    const doc = parse(<SettingsPage title="Settings" you={<p>Theme</p>} />);
    expect([...doc.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual(["You"]);
    expect(doc.querySelectorAll("section")).toHaveLength(1);
  });
});
