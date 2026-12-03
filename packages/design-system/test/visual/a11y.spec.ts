/**
 * Axe checks on markup no story holds (`DSN-23`): the side nav holding the
 * header's items. Every story's own axe run, in every configured theme, is in
 * `stories.spec.ts` on the page its screenshot opened.
 */

import { HeaderMenuItem, HeaderSideNavItems, SideNav, SideNavItems, SideNavLink } from "@carbon/react";
import { expect, test } from "@playwright/test";
import type { ReactNode } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { expectNoAxeViolations } from "../../src/layout.js";
import { SideNavHeaderItems } from "../../src/side-nav-header-items.js";

test.describe("the side nav lists the header's items as one of its own", () => {
  /** A side nav holding the header's items in `items`, then a link of its own, unstyled so axe reads every list. */
  const sideNav = (items: (children: ReactNode) => ReactNode): string =>
    `<!doctype html><html lang="en"><head><title>Side nav</title></head><body><main class="as-ds-root cds--white">${renderToStaticMarkup(
      createElement(
        SideNav,
        { "aria-label": "Side navigation", expanded: true, isPersistent: false },
        createElement(
          SideNavItems,
          null,
          items(createElement(HeaderMenuItem, { href: "#registry", children: "Registry" })),
          createElement(SideNavLink, { href: "#settings", children: "Settings" }),
        ),
      ),
    )}</main></body></html>`;

  test("passes through SideNavHeaderItems", async ({ page }) => {
    await page.setContent(sideNav((children) => createElement(SideNavHeaderItems, { hasDivider: true, children })));
    await expectNoAxeViolations(page, { themes: ["white"] });
  });

  test("fails Carbon's HeaderSideNavItems straight inside SideNavItems, a list in a list", async ({ page }) => {
    await page.setContent(sideNav((children) => createElement(HeaderSideNavItems, { hasDivider: true }, children)));
    await expect(expectNoAxeViolations(page, { themes: ["white"] })).rejects.toThrow(/"list"/);
  });
});
