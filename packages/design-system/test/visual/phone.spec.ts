/**
 * The phone cases no single story's page holds (`DSN-21`); that every story
 * scrolls no wider than 375 px is in `stories.spec.ts`, on the page its
 * screenshot opened. Nothing is captured here.
 *
 * The agent label's popover, opened by its stories, is held to the phone as
 * well: wholly inside the viewport, no blank band under its content where
 * Carbon reserves room for actions it does not have, and on a short screen
 * its height held to the room below the badge with the rest scrolling inside.
 *
 * The app header is held below lg: its tabs and Sign out are in the side
 * menu the menu button opens, every one inside the viewport, the bar keeping
 * the brand whole beside the actions, and a tab followed closes the menu;
 * from lg the tabs and Sign out are in the bar. Its second tab row, which
 * stays under the bar on a phone, scrolls alone and opens on the current tab
 * when that tab sits past the screen's edge (with the stylesheet's initial
 * target, and with the effect alone, as a browser without that property sees
 * it), every tab reachable by keyboard and by a sideways scroll. At 320 px
 * it fades its trailing edge while tabs lie past it, in either direction of
 * writing, the fade whole halfway along a long row and 64 px short of its
 * end, with no fade at its scroll end or on a row that fits, and its foot
 * rule drawn whole under the fade; the top row fades too when it overflows
 * the bar at lg where nothing fits it to the bar. From lg, once the script
 * runs, the top row is fitted to the bar: at 1056, 1152, 1280 and 1920 px
 * Carbon's tab and brand padding and divider hold and the tabs that do not
 * fit are in More, in order, with their counts and tones, the current one
 * marked and More underlined; resizing moves them both ways, and More is a
 * keyboard menu button. Its Theme
 * control stays last in the bar at 320 px, and its choices open inside the
 * viewport. Below 480 px a long name ellipsizes by default, and with
 * `compactName="hide"` it is hidden beside the logo, still the link's name.
 *
 * A record's side panel opened under the app header starts where the header
 * ends, one row or two, its heading and close uncovered at every width.
 *
 * The header's layers are held on the phone, where its rows stack deepest: a
 * Carbon menu in the page (a Dropdown's list) and one on the body (a
 * MenuButton's menu, a DatePicker's calendar) scrolled under the header is
 * covered by it; its Add menu opens over its own tab rows with every item
 * showing; and an open modal covers the header, with the modal's Dropdown and
 * a body menu drawing above the modal. The page's menus are Carbon's own
 * markup, rendered open by Carbon and set beside the header as an app's
 * `main` is.
 */

import { Dropdown, Modal } from "@carbon/react";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AppHeader } from "../../src/app-header.js";
import { designSystemConfig } from "../../src/config.js";
import { expectInViewport, expectNoSideScroll, motionSettled } from "../../src/layout.js";import { STORY_IDS, openStory } from "./story-index.js";

/** The stories that render the popover open. */
const OPEN_POPOVERS = [
  "agent-disclosure-agentdisclosure--open-onto-the-reasoning",
  "agent-disclosure-agentdisclosure--open-onto-the-sources",
];

/** The popover's frame (Carbon's content box) and the padded scroller inside it. */
const POPOVER = ".as-ds-agent-label .cds--ai-label-content";
const SCROLLER = `${POPOVER} .cds--toggletip-content`;

/** The scroller's own size and the space under its last child, read in the page. */
const MEASURE_SCROLLER = `(() => {
  const scroller = document.querySelector(${JSON.stringify(SCROLLER)});
  const style = getComputedStyle(scroller);
  const last = scroller.lastElementChild.getBoundingClientRect().bottom;
  return {
    clientHeight: scroller.clientHeight,
    scrollHeight: scroller.scrollHeight,
    paddingTop: parseFloat(style.paddingTop),
    bandBelow: scroller.getBoundingClientRect().bottom - last,
  };
})()`;

interface ScrollerMeasure {
  clientHeight: number;
  scrollHeight: number;
  paddingTop: number;
  bandBelow: number;
}

test.describe("the agent label's popover on a phone", () => {
  test("the workbench built the open popover's stories, so the cases below are not vacuous", () => {
    for (const storyId of OPEN_POPOVERS) expect(STORY_IDS).toContain(storyId);
  });

  for (const storyId of OPEN_POPOVERS) {
    test(`${storyId} opens inside the viewport with no blank band`, async ({ page }) => {
      await openStory(page, storyId, designSystemConfig.productTheme);
      await expectInViewport(page.locator(POPOVER));
      const measure = (await page.evaluate(MEASURE_SCROLLER)) as ScrollerMeasure;
      // The space under the last line is the padding above the first, not Carbon's 80px action reserve.
      expect(measure.bandBelow).toBeLessThanOrEqual(measure.paddingTop + 1);
    });
  }

  test("on a short screen it holds to the room below the badge and scrolls inside", async ({ page }) => {
    // Shorter than the open popover, so its height is the room's and not its content's.
    await page.setViewportSize({ width: 375, height: 200 });
    await openStory(page, "agent-disclosure-agentdisclosure--open-onto-the-sources", designSystemConfig.productTheme);
    await expectInViewport(page.locator(POPOVER));
    const measure = (await page.evaluate(MEASURE_SCROLLER)) as ScrollerMeasure;
    expect(measure.scrollHeight).toBeGreaterThan(measure.clientHeight);
    const below = await page.evaluate(
      `document.querySelector(${JSON.stringify(POPOVER)}).getBoundingClientRect().top > document.querySelector(".as-ds-agent-label .cds--toggletip-button").getBoundingClientRect().bottom`,
    );
    expect(below).toBe(true);
  });
});

test.describe("the app header below lg", () => {
  /** The bar, the brand, the bar's actions, its tab row and the menu button, measured in the page. */
  const MEASURE_BAR = `(() => {
    const header = document.querySelector(".as-ds-app-header header");
    const name = document.querySelector(".as-ds-app-header__name");
    const logo = document.querySelector(".as-ds-app-header__logo");
    const logoBox = logo.getBoundingClientRect();
    const clip = document.querySelector(".as-ds-app-header__brand > span").getBoundingClientRect();
    const row = header.querySelector('nav[aria-label="Sections"]');
    const button = header.querySelector("button.cds--header__menu-toggle")?.getBoundingClientRect() ?? null;
    const nameShown = name.getBoundingClientRect().width > 1;
    return {
      headerHeight: header.getBoundingClientRect().height,
      brandRight: header.querySelector(":scope > a").getBoundingClientRect().right,
      actionsLeft: header.querySelector(".cds--header__global").getBoundingClientRect().left,
      logoWhole: Math.round(logoBox.width) === Number(logo.getAttribute("width")) && logoBox.left >= clip.left && logoBox.right <= clip.right,
      nameCut: nameShown && name.scrollWidth > name.clientWidth,
      rowShown: row.getBoundingClientRect().width > 0,
      buttonLeft: button?.left ?? null,
      buttonShown: (button?.width ?? 0) > 0,
    };
  })()`;

  // The bug: at 768 px the bar held the brand, seven tabs and the actions, and
  // its tab strip cut the brand and hid the last tab behind the actions. At
  // 320 and 375 px (as-k5hj) the name ellipsized beside the logo, so the pair
  // read as a truncated wordmark: the logo is drawn whole at its width, and
  // the name is whole or, below 480 px with compactName "hide", not drawn.
  for (const width of [320, 375, 768, 1055]) {
    test(`moves the tabs and Sign out into the side menu at ${String(width)} px, the bar keeping the brand whole`, async ({ page }) => {
      await page.setViewportSize({ width, height: 812 });
      await openStory(page, "shell-appheader--admin", designSystemConfig.productTheme);
      const bar = (await page.evaluate(MEASURE_BAR)) as {
        headerHeight: number;
        brandRight: number;
        actionsLeft: number;
        logoWhole: boolean;
        nameCut: boolean;
        rowShown: boolean;
        buttonLeft: number | null;
        buttonShown: boolean;
      };
      expect(bar).toMatchObject({ headerHeight: 48, logoWhole: true, nameCut: false, rowShown: false, buttonLeft: 0, buttonShown: true });
      expect(bar.brandRight).toBeLessThanOrEqual(bar.actionsLeft);
      await expect(page.locator(".as-ds-app-header .cds--header__global .as-ds-app-header__sign-out")).toBeHidden();

      await page.getByRole("button", { name: "Menu" }).click();
      const menu = page.getByRole("navigation", { name: "Menu" });
      await expect(menu).toBeVisible();
      await expectInViewport(menu);
      const tabs = menu.getByRole("link");
      await expect(tabs).toHaveText(["Home", "People", "Apps", /^Approvals3/, "Audit", "Mandates", "Kill switch"]);
      for (const tab of await tabs.all()) await expectInViewport(tab);
      await expect(menu.locator('[aria-current="page"]')).toHaveText("People");
      await expectInViewport(menu.getByRole("button", { name: "Sign out" }));
      await expectNoSideScroll(page, { widths: [width] });
    });
  }

  test("closes the menu when a tab in it is followed", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 812 });
    await openStory(page, "shell-appheader--admin", designSystemConfig.productTheme);
    await page.getByRole("button", { name: "Menu" }).click();
    const menu = page.getByRole("navigation", { name: "Menu" });
    await menu.getByRole("link", { name: "Audit" }).click();
    await expect(menu).toBeHidden();
  });

  test("keeps the tabs and Sign out in the bar from lg, with no menu button", async ({ page }) => {
    await page.setViewportSize({ width: 1056, height: 812 });
    await openStory(page, "shell-appheader--admin", designSystemConfig.productTheme);
    await expect(page.locator('.as-ds-app-header header nav[aria-label="Sections"]')).toBeVisible();
    await expect(page.locator(".as-ds-app-header .cds--header__global .as-ds-app-header__sign-out")).toBeVisible();
    await expect(page.getByRole("button", { name: "Menu" })).toBeHidden();
  });
});

// Eight counted tabs beside a marker and three icon actions: more than the bar
// holds below 1920 px. The row never scrolls under the actions or hides its divider.
test.describe("the app header's top tabs from lg", () => {
  const STORY = "shell-appheader--counted-tabs-and-actions";
  const ALL = ["Queue", "Cases", "Schedule", "Documents", "Contacts", "Tasks", "Escalations", "Reports"];
  const MORE = '.as-ds-app-header header nav[aria-label="Sections"] > ul > li.cds--header__submenu';

  /** The bar's parts, measured in the page: the row's own tabs, More's, and the brand, divider and right side around them. */
  const MEASURE = `(() => {
    const header = document.querySelector(".as-ds-app-header header");
    const brand = header.querySelector(":scope > a");
    const row = header.querySelector('nav[aria-label="Sections"]');
    const global = header.querySelector(".cds--header__global");
    const items = [...row.querySelectorAll(":scope > ul > li")];
    const own = items.filter((item) => !item.classList.contains("cds--header__submenu") && !item.classList.contains("as-ds-app-header__measure"));
    const more = items.find((item) => item.classList.contains("cds--header__submenu")) ?? null;
    const label = (link) => document.createTreeWalker(link, NodeFilter.SHOW_TEXT).nextNode().textContent.trim();
    const divider = getComputedStyle(row, "::before");
    const rowBox = row.getBoundingClientRect();
    const brandStyle = getComputedStyle(brand);
    return {
      headerHeight: header.getBoundingClientRect().height,
      shown: own.map((item) => label(item.querySelector("a"))),
      inMore: more === null ? [] : [...more.querySelectorAll(":scope > ul a")].map(label),
      tops: [...own, ...(more ? [more] : [])].map((item) => item.getBoundingClientRect().top),
      rowEnd: Math.max(...[...own, ...(more ? [more] : [])].map((item) => item.getBoundingClientRect().right)),
      globalStart: global.getBoundingClientRect().left,
      rowScrolls: row.scrollWidth > row.clientWidth || row.scrollLeft !== 0,
      tabPadding: [...own.map((item) => item.querySelector("a")), ...(more ? [more.querySelector(":scope > a")] : [])].map((link) => getComputedStyle(link).paddingInline),
      brandPadding: [brandStyle.paddingInlineStart, brandStyle.paddingInlineEnd],
      brandRight: brand.getBoundingClientRect().right,
      nameCut: (() => { const name = brand.querySelector(".as-ds-app-header__name"); return name.scrollWidth > name.clientWidth; })(),
      divider: { display: divider.display, width: divider.width, left: rowBox.left, shown: rowBox.left >= brand.getBoundingClientRect().right - 0.5 },
    };
  })()`;
  type Bar = {
    headerHeight: number;
    shown: string[];
    inMore: string[];
    tops: number[];
    rowEnd: number;
    globalStart: number;
    rowScrolls: boolean;
    tabPadding: string[];
    brandPadding: string[];
    brandRight: number;
    nameCut: boolean;
    divider: { display: string; width: string; left: number; shown: boolean };
  };

  for (const width of [1056, 1152, 1280, 1920]) {
    test(`at ${String(width)} px keeps Carbon's padding and divider, the tabs that do not fit in More in order, nothing under the actions`, async ({ page }) => {
      await page.setViewportSize({ width, height: 640 });
      await openStory(page, STORY, designSystemConfig.productTheme);
      const bar = (await page.evaluate(MEASURE)) as Bar;
      expect(bar.headerHeight).toBe(48);
      // Every tab once, in order: the row's own, then More's.
      expect([...bar.shown, ...bar.inMore]).toEqual(ALL);
      expect(bar.inMore.length > 0).toBe(width < 1920);
      // One line, inside its room: no wrap, no scroll, nothing past the actions' start.
      expect(new Set(bar.tops).size).toBe(1);
      expect(bar.rowScrolls).toBe(false);
      expect(bar.rowEnd).toBeLessThanOrEqual(bar.globalStart);
      // Carbon's own padding on every tab and More, and on the brand, whose name is whole.
      expect(new Set(bar.tabPadding)).toEqual(new Set(["16px"]));
      expect(bar.brandPadding).toEqual(["16px", "32px"]);
      expect(bar.nameCut).toBe(false);
      // Carbon's divider, 1 px at the row's start, right after the brand.
      expect(bar.divider).toEqual({ display: "block", width: "1px", left: bar.brandRight, shown: true });
      await expectNoSideScroll(page, { widths: [width] });
    });
  }

  test("moves tabs into More as the window narrows and back as it widens", async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 640 });
    await openStory(page, STORY, designSystemConfig.productTheme);
    const split = async (): Promise<[string[], string[]]> => {
      const bar = (await page.evaluate(MEASURE)) as Bar;
      return [bar.shown, bar.inMore];
    };
    expect(await split()).toEqual([ALL, []]);
    // Narrowed, the trailing tabs move into More, in order.
    await page.setViewportSize({ width: 1152, height: 640 });
    await expect.poll(async () => (await split())[1].length).toBeGreaterThan(0);
    const [row, more] = await split();
    expect(row.length).toBeGreaterThan(0);
    expect([...row, ...more]).toEqual(ALL);
    // Widened, they move back; narrowed again, the same ones go.
    await page.setViewportSize({ width: 1920, height: 640 });
    await expect.poll(split).toEqual([ALL, []]);
    await page.setViewportSize({ width: 1152, height: 640 });
    await expect.poll(split).toEqual([row, more]);
  });

  test("keeps each tab's count and tone inside More, the current one marked and More underlined", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 640 });
    await openStory(page, STORY, designSystemConfig.productTheme);
    const more = page.locator(MORE);
    const title = more.locator(":scope > a");
    await expect(title).toHaveText("More");
    await title.click();
    const menu = more.locator(":scope > ul");
    await expect(menu).toBeVisible();
    // The row's last tabs, an alert count and the current one, are in More.
    const inMore = await menu.getByRole("link").allTextContents();
    expect(inMore.slice(-2)).toEqual(["Escalations3 overdue", "Reports5 ready"]);
    // Escalations' alert count draws as the bar's alert count does, Carbon's red tag; Reports' as Carbon's gray.
    const fill = (selector: string): Promise<string[]> =>
      page.evaluate(`(() => { const tag = document.querySelector(${JSON.stringify(selector)}); const style = getComputedStyle(tag); return [style.backgroundColor, style.color]; })()`) as Promise<string[]>;
    const barAlert = await fill('nav[aria-label="Sections"] > ul > li > a[href="#queue"] .as-ds-app-header__count');
    const barPlain = await fill('nav[aria-label="Sections"] > ul > li > a[href="#cases"] .as-ds-app-header__count');
    expect(barAlert).not.toEqual(barPlain);
    expect(await fill(`${MORE} a[href="#escalations"] .as-ds-app-header__count`)).toEqual(barAlert);
    expect(await fill(`${MORE} a[href="#reports"] .as-ds-app-header__count`)).toEqual(barPlain);
    // The current tab is in More: it is marked, and More carries Carbon's current underline.
    await expect(menu.locator('[aria-current="page"]')).toHaveText("Reports5 ready");
    await expect(title).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    const underline = await page.evaluate(`(() => {
      const title = document.querySelector(${JSON.stringify(`${MORE} > a`)});
      const line = getComputedStyle(title, "::after");
      return { current: title.classList.contains("cds--header__menu-item--current"), height: line.height, fill: line.backgroundColor };
    })()`);
    const accent = await page.evaluate(`(() => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = "var(--cds-border-interactive)";
      document.querySelector(".as-ds-app-header").append(probe);
      const fill = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return fill;
    })()`);
    expect(underline).toEqual({ current: true, height: "3px", fill: accent });
  });

  test("More is a menu button: next in the tab order, opened by Enter, Space or ArrowDown, closed by Escape back onto it", async ({ page }) => {
    await page.setViewportSize({ width: 1152, height: 640 });
    await openStory(page, STORY, designSystemConfig.productTheme);
    const title = page.locator(`${MORE} > a`);
    const menu = page.locator(`${MORE} > ul`);
    // After the row's last tab, Tab reaches More.
    await page.locator('nav[aria-label="Sections"] > ul > li:not(.cds--header__submenu, .as-ds-app-header__measure) > a').last().focus();
    await page.keyboard.press("Tab");
    await expect(title).toBeFocused();
    for (const key of ["Enter", "Space", "ArrowDown"]) {
      await page.keyboard.press(key);
      await expect(title, key).toHaveAttribute("aria-expanded", "true");
      await expect(menu, key).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu, key).toBeHidden();
      await expect(title, key).toBeFocused();
    }
    // Open, the arrows move through its tabs, round the ends.
    const items = menu.getByRole("link");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(items.first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(items.nth(1)).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(items.last()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(title).toBeFocused();
  });

  test("below lg leaves the bar to the side menu, every tab in it with its count, and no More", async ({ page }) => {
    await page.setViewportSize({ width: 1055, height: 812 });
    await openStory(page, STORY, designSystemConfig.productTheme);
    await expect(page.locator('.as-ds-app-header header nav[aria-label="Sections"]')).toBeHidden();
    await expect(page.locator(MORE)).toHaveCount(0);
    await page.getByRole("button", { name: "Menu" }).click();
    const menu = page.getByRole("navigation", { name: "Menu" });
    await expect(menu.getByRole("link")).toHaveText([/^Queue18/, /^Cases42/, /^Schedule7/, /^Documents126/, /^Contacts31/, /^Tasks9/, /^Escalations3/, /^Reports5/]);
    await expect(menu.locator('[aria-current="page"]')).toHaveText(/^Reports/);
    await expectNoSideScroll(page, { widths: [1055] });
  });
});

test.describe("the app header's second tab row on a phone", () => {
  const ROW = '.as-ds-app-header nav[aria-label="Pages"]';
  /** Where a tab sits against its row's visible box, read in the page. */
  const tabInRow = (selector: string): string => `(() => {
    const row = document.querySelector(${JSON.stringify(ROW)}).getBoundingClientRect();
    const tab = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { left: tab.left - row.left, right: row.right - tab.right };
  })()`;
  const CURRENT_TAB = `${ROW} [aria-current="page"]`;
  const ROW_SCROLL = `document.querySelector(${JSON.stringify(ROW)}).scrollLeft`;

  test("scrolls sideways while the page does not", async ({ page }) => {
    await openStory(page, "shell-appheader--on-the-last-page", designSystemConfig.productTheme);
    const row = (await page.evaluate(`(() => {
      const row = document.querySelector(${JSON.stringify(ROW)});
      return { scrollWidth: row.scrollWidth, clientWidth: row.clientWidth };
    })()`)) as { scrollWidth: number; clientWidth: number };
    expect(row.scrollWidth).toBeGreaterThan(row.clientWidth);
    await expectNoSideScroll(page, { widths: [375] });
  });

  test("opens the row showing the current tab when it sits past the phone's edge", async ({ page }) => {
    await openStory(page, "shell-appheader--on-the-last-page", designSystemConfig.productTheme);
    const current = page.locator(CURRENT_TAB);
    await expect(current).toHaveText("Access reviews");
    const edges = (await page.evaluate(tabInRow(CURRENT_TAB))) as { left: number; right: number };
    expect(edges.left).toBeGreaterThanOrEqual(0);
    expect(edges.right).toBeGreaterThanOrEqual(0);
    await expectNoSideScroll(page, { widths: [375] });
  });

  test("opens showing it in a browser without scroll-initial-target too, once the bundle runs", async ({ page }) => {
    // Stand in for such a browser: the property is overridden once the document
    // is parsed, before Storybook's bundle renders the story.
    await page.addInitScript(`document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "* { scroll-initial-target: none !important; }";
      document.head.append(style);
    })`);
    await openStory(page, "shell-appheader--on-the-last-page", designSystemConfig.productTheme);
    // The stand-in holds, so what shows the tab below is the effect alone.
    expect(await page.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(CURRENT_TAB)})).scrollInitialTarget`)).toBe(
      "none",
    );
    await expect
      .poll(async () => ((await page.evaluate(tabInRow(CURRENT_TAB))) as { left: number; right: number }).right)
      .toBeGreaterThanOrEqual(0);
    const edges = (await page.evaluate(tabInRow(CURRENT_TAB))) as { left: number; right: number };
    expect(edges.left).toBeGreaterThanOrEqual(0);
  });

  test("leaves the row at its start when the current tab already shows", async ({ page }) => {
    await openStory(page, "shell-appheader--with-sub-tabs", designSystemConfig.productTheme);
    expect(await page.evaluate(ROW_SCROLL)).toBe(0);
  });

  test("keeps every tab reachable: Tab to the first brings it back into the row, and a sideways scroll moves the row", async ({ page }) => {
    await openStory(page, "shell-appheader--on-the-last-page", designSystemConfig.productTheme);
    const FIRST_TAB = `${ROW} a[href="#events"]`;
    // The Theme control is the bar's last control below lg, so the next Tab is the row's first tab.
    await page.locator('.as-ds-app-header button[aria-label="Theme"]').focus();
    await page.keyboard.press("Tab");
    await expect(page.locator(FIRST_TAB)).toBeFocused();
    const edges = (await page.evaluate(tabInRow(FIRST_TAB))) as { left: number; right: number };
    expect(edges.left).toBeGreaterThanOrEqual(0);
    expect(edges.right).toBeGreaterThanOrEqual(0);
    // A sideways gesture over the row scrolls the row back to the far tabs, and the page does not move.
    await page.locator(FIRST_TAB).hover();
    await page.mouse.wheel(400, 0);
    await expect.poll(async () => page.evaluate(ROW_SCROLL)).toBeGreaterThan(0);
    await expectNoSideScroll(page, { widths: [375] });
  });
});

test.describe("the agent screens at the narrowest phone", () => {
  // A diff's long line and an approval card's two buttons are what would push a screen sideways at 320 px.
  const AGENT_SCREENS = STORY_IDS.filter((storyId) => storyId.startsWith("agent-screens-"));

  test("the workbench built the agent screens, so the loop below is not vacuous", () => {
    expect(AGENT_SCREENS).toContain("agent-screens-diffview--long-lines");
    expect(AGENT_SCREENS).toContain("agent-screens-approvalcard--irreversible");
  });

  for (const storyId of AGENT_SCREENS) {
    test(`${storyId} scrolls no wider than 320 px`, async ({ page }) => {
      await openStory(page, storyId, designSystemConfig.productTheme);
      await expectNoSideScroll(page, { widths: [320] });
    });
  }
});

test.describe("the app header's Theme control at 320 px", () => {
  const HEADERS = STORY_IDS.filter((storyId) => storyId.startsWith("shell-appheader--"));
  /** The control's box and the viewport's width, read in the page. */
  const MEASURE = `(() => {
    const theme = document.querySelector('.as-ds-app-header .cds--header__global button[aria-label="Theme"]').getBoundingClientRect();
    return { top: theme.top, left: theme.left, right: theme.right, width: document.documentElement.clientWidth };
  })()`;

  test("the workbench built the header's stories, so the loop below is not vacuous", () => {
    expect(HEADERS).toContain("shell-appheader--theme-choices");
  });

  for (const storyId of HEADERS) {
    // Below lg Sign out is in the side menu, so the control is last in the bar.
    test(`${storyId} keeps the control last in the bar, with no sideways scroll`, async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await openStory(page, storyId, designSystemConfig.productTheme);
      await expectNoSideScroll(page, { widths: [320] });
      const box = (await page.evaluate(MEASURE)) as { top: number; left: number; right: number; width: number };
      expect(box.top).toBe(0);
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBe(box.width);
    });
  }

  test("opens its choices inside the viewport", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await openStory(page, "shell-appheader--theme-choices", designSystemConfig.productTheme);
    const menu = page.getByRole("group", { name: "Theme" });
    await expect(menu).toBeVisible();
    await expectInViewport(menu);
    await expect(menu.getByRole("button")).toHaveText(["Match device", "Light", "Dark"]);
  });
});

// The bug: a tab row wider than the phone gave no sign that tabs went on past
// its trailing edge; a tab was simply cut there.
test.describe("the app header's tab rows fade at an edge tabs continue past", () => {
  const ROW = '.as-ds-app-header nav[aria-label="Pages"]';
  /** How strongly the row's fade is drawn, its gradient's direction, and the row's box, read in the page. */
  const READ = `(() => {
    const row = document.querySelector(${JSON.stringify(ROW)});
    const fade = getComputedStyle(row, "::after");
    const box = row.getBoundingClientRect();
    return {
      fade: parseFloat(fade.opacity) || 0,
      gradient: fade.backgroundImage,
      box: { left: box.left, right: box.right, bottom: box.bottom },
    };
  })()`;
  type Read = { fade: number; gradient: string; box: { left: number; right: number; bottom: number } };
  const NO_FADE = `${ROW}::after { display: none !important; }`;

  /** Scrolls the row to its start or its end, in either direction of writing. */
  const scrollTo = (end: boolean): string => `(() => {
    const row = document.querySelector(${JSON.stringify(ROW)});
    const rtl = getComputedStyle(row).direction === "rtl";
    row.scrollLeft = ${String(end)} ? (rtl ? -row.scrollWidth : row.scrollWidth) : 0;
  })()`;

  /** One strip of the page's pixels, as PNG bytes. */
  const strip = async (page: Page, clip: { x: number; y: number; width: number; height: number }): Promise<Buffer> =>
    page.screenshot({ clip });

  /**
   * Waits until `clip` is drawn faded, or drawn as with no fade, against the
   * same strip drawn with `noFade` applied. The opacity a test reads is the
   * main thread's; the compositor can paint the scroll-driven fade a frame
   * later, so one shot taken at once can still show the frame before. The
   * unfaded strip is as open to that, so each look takes its own.
   */
  const expectDrawn = async (page: Page, clip: { x: number; y: number; width: number; height: number }, faded: boolean, noFade = NO_FADE): Promise<void> => {
    const drawnFaded = async (): Promise<boolean> => {
      const off = await page.addStyleTag({ content: noFade });
      const unfaded = await strip(page, clip);
      await off.evaluate((tag) => tag.remove());
      return !(await strip(page, clip)).equals(unfaded);
    };
    await expect.poll(drawnFaded, { message: faded ? "drawn faded" : "drawn with no fade" }).toBe(faded);
  };

  for (const dir of ["ltr", "rtl"] as const) {
    test(`at 320 px in ${dir}, fades the trailing edge while tabs lie past it and not at the end, the foot rule whole`, async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await openStory(page, "shell-appheader--on-the-last-page", designSystemConfig.productTheme);
      await page.evaluate(`document.documentElement.dir = ${JSON.stringify(dir)}`);
      await page.evaluate(scrollTo(false));

      await expect.poll(async () => ((await page.evaluate(READ)) as Read).fade).toBe(1);
      const start = (await page.evaluate(READ)) as Read;
      // The fade runs toward the trailing edge: the right in ltr, the left in rtl.
      expect(start.gradient).toContain(dir === "ltr" ? "to right" : "to left");

      // The trailing 48 px are drawn faded, and the 1 px foot rule under them is drawn as without the fade.
      const trailingX = dir === "ltr" ? start.box.right - 48 : start.box.left;
      const fadeBand = { x: trailingX, y: start.box.bottom - 40, width: 48, height: 30 };
      const footRule = { x: trailingX, y: start.box.bottom - 1, width: 48, height: 1 };
      await expectDrawn(page, fadeBand, true);
      await expectDrawn(page, footRule, false);
    });

    test(`at 320 px in ${dir}, shows no fade at the row's scroll end`, async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await openStory(page, "shell-appheader--on-the-last-page", designSystemConfig.productTheme);
      await page.evaluate(`document.documentElement.dir = ${JSON.stringify(dir)}`);
      await page.evaluate(scrollTo(false));
      await expect.poll(async () => ((await page.evaluate(READ)) as Read).fade).toBe(1);
      await page.evaluate(scrollTo(true));
      await expect.poll(async () => ((await page.evaluate(READ)) as Read).fade).toBe(0);
      // The row at its end is drawn as it is with no fade at all.
      const row = (await page.evaluate(READ)) as Read;
      await expectDrawn(page, { x: row.box.left, y: row.box.bottom - 48, width: row.box.right - row.box.left, height: 48 }, false);
    });

    // The bug: the fade receded over the last 15% of the scroll range, so a long
    // row scrolled most of the way, tabs still well past its edge, drew it part-way.
    for (const [where, scrolled] of [
      ["halfway along", "range / 2"],
      ["64 px short of its end", "range - 64"],
    ] as const) {
      test(`at 320 px in ${dir}, draws the fade whole ${where} a long row`, async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 640 });
        await openStory(page, "shell-appheader--many-tabs", designSystemConfig.productTheme);
        await page.evaluate(`document.documentElement.dir = ${JSON.stringify(dir)}`);
        // The scroll timeline takes the new position at the next frame, so the read waits two.
        const left = (await page.evaluate(`(async () => {
          const row = document.querySelector(${JSON.stringify(ROW)});
          const range = row.scrollWidth - row.clientWidth;
          row.scrollLeft = ${dir === "rtl" ? "-" : ""}(${scrolled});
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          return range - Math.abs(row.scrollLeft);
        })()`)) as number;
        // More than the fade's width is still to scroll, so tabs lie past the edge.
        expect(left).toBeGreaterThan(48);
        expect(((await page.evaluate(READ)) as Read).fade).toBe(1);
        const row = (await page.evaluate(READ)) as Read;
        const trailingX = dir === "ltr" ? row.box.right - 48 : row.box.left;
        const fadeBand = { x: trailingX, y: row.box.bottom - 40, width: 48, height: 30 };
        await expectDrawn(page, fadeBand, true);
      });
    }
  }

  // The top row shows in the bar from lg. On a page whose script never runs
  // nothing fits it to the bar, so all its tabs stay in it, and it scrolls
  // and fades the same way: the story's header swapped for a server render of twelve tabs.
  test("fades the top tab row's trailing edge at lg while its tabs lie past it, on a page whose script never runs", async ({ page }) => {
    await page.setViewportSize({ width: 1056, height: 640 });
    await openStory(page, "shell-appheader--many-tabs", designSystemConfig.productTheme);
    const labels = ["Overview", "Customers", "Orders", "Invoices", "Payments", "Refunds", "Shipments", "Inventory", "Suppliers", "Reports", "Integrations", "Billing"];
    const served = renderToStaticMarkup(
      createElement(AppHeader, {
        brand: { name: "operations", href: "#overview" },
        tabs: labels.map((label, at) => ({ label, href: `#${label.toLowerCase()}`, current: at === 0 })),
        settingsHref: "#settings",
        signOutAction: "/sign-out",
      }),
    );
    await page.evaluate(`document.querySelector(".as-ds-app-header").outerHTML = ${JSON.stringify(served)}`);
    await expect(page.locator(".as-ds-app-header__tabs--fitted, .as-ds-app-header .cds--header__submenu")).toHaveCount(0);
    const TOP = ".as-ds-app-header .as-ds-app-header__tabs";
    const top = (await page.evaluate(`(() => {
      const row = document.querySelector(${JSON.stringify(TOP)});
      const box = row.getBoundingClientRect();
      return { overflow: row.scrollWidth - row.clientWidth, right: box.right, bottom: box.bottom };
    })()`)) as { overflow: number; right: number; bottom: number };
    expect(top.overflow).toBeGreaterThan(48);
    await expect
      .poll(async () => page.evaluate(`parseFloat(getComputedStyle(document.querySelector(${JSON.stringify(TOP)}), "::after").opacity)`))
      .toBe(1);
    const fadeBand = { x: top.right - 48, y: top.bottom - 40, width: 48, height: 30 };
    await expectDrawn(page, fadeBand, true, `${TOP}::after { display: none !important; }`);
  });

  test("draws no fade on a row whose tabs all fit", async ({ page }) => {
    await page.setViewportSize({ width: 1056, height: 640 });
    await openStory(page, "shell-appheader--with-sub-tabs", designSystemConfig.productTheme);
    expect(((await page.evaluate(READ)) as Read).fade).toBe(0);
  });
});

test.describe("the app header's name below 480 px", () => {
  /** The name's drawn box and whether it is cut short with an ellipsis. */
  const MEASURE_NAME = `(() => {
    const name = document.querySelector(".as-ds-app-header__name");
    const box = name.getBoundingClientRect();
    return { width: box.width, height: box.height, ellipsized: getComputedStyle(name).textOverflow === "ellipsis" && name.scrollWidth > name.clientWidth };
  })()`;
  const LONG_NAME = "shell-appheader--long-name";

  test("the workbench built the long-named header, so the cases below are not vacuous", () => {
    expect(STORY_IDS).toContain(LONG_NAME);
  });

  // The bug: on a phone a long name was cut to a few letters and an ellipsis beside the logo.
  for (const width of [320, 375, 479]) {
    test(`with compactName "hide", hides the name beside the logo at ${String(width)} px, a screen reader still hearing it`, async ({ page }) => {
      await page.setViewportSize({ width, height: 640 });
      await openStory(page, LONG_NAME, designSystemConfig.productTheme);
      const name = (await page.evaluate(MEASURE_NAME)) as { width: number; height: number; ellipsized: boolean };
      expect(name.width).toBeLessThanOrEqual(1);
      expect(name.height).toBeLessThanOrEqual(1);
      await expect(page.getByRole("link", { name: "investor relations workspace" })).toBeVisible();
      await expectNoSideScroll(page, { widths: [width] });
    });
  }

  test("shows the name whole from 480 px", async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 640 });
    await openStory(page, LONG_NAME, designSystemConfig.productTheme);
    const name = (await page.evaluate(MEASURE_NAME)) as { width: number; height: number; ellipsized: boolean };
    expect(name.width).toBeGreaterThan(1);
    expect(name.ellipsized).toBe(false);
  });

  test("keeps the name drawn by default, cut with an ellipsis where it runs out of room", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await openStory(page, "shell-appheader--long-name-ellipsized", designSystemConfig.productTheme);
    const name = (await page.evaluate(MEASURE_NAME)) as { width: number; height: number; ellipsized: boolean };
    expect(name.width).toBeGreaterThan(1);
    expect(name.ellipsized).toBe(true);
  });
});

test.describe("a record's side panel under the app header", () => {
  /**
   * The header's and the panel's edges, and whether the panel's heading and
   * close control are the topmost thing at a point just inside each.
   */
  const MEASURE = `(() => {
    const panel = document.querySelector('[data-cf="side-panel"]');
    const uncovered = (element) => {
      const box = element.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + 2);
      return hit !== null && element.contains(hit);
    };
    return {
      headerBottom: document.querySelector(".as-ds-app-header").getBoundingClientRect().bottom,
      panelTop: panel.getBoundingClientRect().top,
      heading: uncovered(panel.querySelector(".as-ds-side-panel__heading")),
      close: uncovered(panel.querySelector(".as-ds-side-panel__header button")),
    };
  })()`;

  // The bug: the panel sat 48 px down whatever the header held, so a second tab row covered its heading and close.
  for (const width of [320, 375, 672, 1056, 1584]) {
    for (const { story, rows } of [
      { story: "overlays-recordsidepanel--under-the-header-pages", rows: 2 },
      { story: "overlays-recordsidepanel--under-the-header", rows: 1 },
    ]) {
      test(`starts where a ${String(rows)}-row header ends at ${String(width)} px, its heading and close uncovered`, async ({ page }) => {
        await page.setViewportSize({ width, height: 640 });
        await openStory(page, story, designSystemConfig.productTheme);
        await page.waitForSelector('[data-cf="side-panel"].as-ds-side-panel--open');
        await motionSettled(page);
        const box = (await page.evaluate(MEASURE)) as { headerBottom: number; panelTop: number; heading: boolean; close: boolean };
        expect(box).toEqual({ headerBottom: 48 * rows, panelTop: 48 * rows, heading: true, close: true });
      });
    }
  }
});

test.describe("a logo with a named descent", () => {
  /**
   * The name's text baseline (a zero-size inline block on it), the logo's glyph
   * baseline (its bottom less the story's 4 px descent), and the visible brand's
   * middle, read in the page.
   */
  const MEASURE = `(() => {
    const name = document.querySelector(".as-ds-app-header__name");
    const probe = document.createElement("span");
    probe.style.cssText = "display:inline-block;inline-size:0;block-size:0;vertical-align:baseline";
    name.append(probe);
    const logo = document.querySelector(".as-ds-app-header__logo").getBoundingClientRect();
    const text = name.getBoundingClientRect();
    const top = Math.min(logo.top, text.top);
    const bottom = Math.max(logo.bottom, text.bottom);
    return { nameBaseline: probe.getBoundingClientRect().top, glyphBaseline: logo.bottom - 4, middle: (top + bottom) / 2 };
  })()`;

  for (const width of [320, 1280]) {
    test(`sits on the name's baseline, the brand centred in the 48 px bar, at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 640 });
      await openStory(page, "shell-appheader--brand-on-its-baseline", designSystemConfig.productTheme);
      await page.waitForSelector(".as-ds-app-header__logo", { state: "visible" });
      const box = (await page.evaluate(MEASURE)) as { nameBaseline: number; glyphBaseline: number; middle: number };
      expect(Math.abs(box.glyphBaseline - box.nameBaseline)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(box.middle - 24)).toBeLessThanOrEqual(2);
      await expectNoSideScroll(page, { widths: [width] });
    });
  }
});

test.describe("the app header's layers", () => {
  /** Carbon's Dropdown, rendered open, so its list is in the markup. */
  const OPEN_DROPDOWN = renderToStaticMarkup(
    createElement(Dropdown, {
      id: "owner",
      titleText: "Owner",
      label: "Choose an owner",
      items: ["Ada", "Grace", "Katherine", "Margaret"],
      downshiftProps: { initialIsOpen: true },
    }),
  );
  /** Carbon's modal, open, with a body the open Dropdown goes into. */
  const OPEN_MODAL = renderToStaticMarkup(
    createElement(Modal, { open: true, passiveModal: true, modalHeading: "Change the owner" }, createElement("div", { className: "as-probe-modal-body" })),
  );
  /** A body-level menu and calendar, as Carbon's MenuButton and DatePicker open them. */
  const BODY_MENU = `<ul class="cds--menu cds--menu--open cds--menu--shown" role="menu" id="probe-body-menu"><li class="cds--menu-item" role="menuitem">Archive</li></ul>`;
  const BODY_CALENDAR = `<div class="flatpickr-calendar open" id="probe-calendar"><div class="flatpickr-days">1 2 3</div></div>`;

  /** Sets a page `main` beside the header, the open Dropdown inside it between two tall spacers. */
  async function pageUnderHeader(page: Page, storyId: string): Promise<void> {
    await openStory(page, storyId, designSystemConfig.productTheme);
    await page.evaluate(`(() => {
      const main = document.createElement("main");
      main.innerHTML = '<div style="block-size:400px"></div><div id="probe-dropdown">' + ${JSON.stringify(OPEN_DROPDOWN)} + '</div><div style="block-size:2000px"></div>';
      document.querySelector(".as-ds-app-header").after(main);
    })()`);
  }

  /** Whether the topmost element 4 px above the header's bottom edge, at `x`, is the header's own. */
  const headerOnTopAt = (x: number): string => `(() => {
    const header = document.querySelector(".as-ds-app-header").getBoundingClientRect();
    const hit = document.elementFromPoint(${String(x)}, header.bottom - 4);
    return { probeY: header.bottom - 4, onHeader: hit !== null && hit.closest(".as-ds-app-header") !== null };
  })()`;

  test("covers an in-page Dropdown's list scrolled under it", async ({ page }) => {
    await pageUnderHeader(page, "shell-appheader--with-sub-tabs");
    // The list's top scrolled up to the header's top, so the list lies under every header row.
    await page.evaluate(`(() => {
      const list = document.querySelector("#probe-dropdown .cds--list-box__menu").getBoundingClientRect();
      window.scrollBy(0, list.top - document.querySelector(".as-ds-app-header").getBoundingClientRect().top);
    })()`);
    const list = (await page.evaluate(
      `(() => { const box = document.querySelector("#probe-dropdown .cds--list-box__menu").getBoundingClientRect(); return { top: box.top, bottom: box.bottom, x: box.left + box.width / 2 }; })()`,
    )) as { top: number; bottom: number; x: number };
    const hit = (await page.evaluate(headerOnTopAt(list.x))) as { probeY: number; onHeader: boolean };
    // The probe is over the list, so the header is on top there only if it covers the list.
    expect(list.top).toBeLessThan(hit.probeY);
    expect(list.bottom).toBeGreaterThan(hit.probeY);
    expect(hit.onHeader).toBe(true);
  });

  for (const [name, markup] of [
    ["a MenuButton's menu", BODY_MENU],
    ["a DatePicker's calendar", BODY_CALENDAR],
  ] as const) {
    test(`covers ${name} on the body under it`, async ({ page }) => {
      await openStory(page, "shell-appheader--with-sub-tabs", designSystemConfig.productTheme);
      await page.evaluate(`(() => {
        document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(markup)});
        document.body.lastElementChild.style.cssText = "position:fixed;inset-block-start:0;inset-inline-start:0;inline-size:200px;block-size:400px";
      })()`);
      const hit = (await page.evaluate(headerOnTopAt(100))) as { onHeader: boolean };
      expect(hit.onHeader).toBe(true);
    });
  }

  test("opens its Add menu over its own tab rows, every item showing", async ({ page }) => {
    expect(STORY_IDS).toContain("shell-appheader--with-an-add-menu");
    await openStory(page, "shell-appheader--with-an-add-menu", designSystemConfig.productTheme);
    await page.waitForSelector(".cds--overflow-menu-options__option", { state: "visible" });
    const items = (await page.evaluate(`(() => {
      const header = document.querySelector(".as-ds-app-header").getBoundingClientRect();
      return [...document.querySelectorAll(".cds--overflow-menu-options__option")].map((item) => {
        const box = item.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        return { overHeader: y < header.bottom, showing: item.contains(document.elementFromPoint(x, y)) };
      });
    })()`)) as { overHeader: boolean; showing: boolean }[];
    // The first item sits over the second tab row and draws above it; every item shows.
    expect(items).toEqual([
      { overHeader: true, showing: true },
      { overHeader: false, showing: true },
    ]);
  });

  test("keeps a body menu above it while a header control is expanded, as a MenuButton in its actions opens one", async ({ page }) => {
    await openStory(page, "shell-appheader--with-an-add-menu", designSystemConfig.productTheme);
    await page.waitForSelector('.as-ds-app-header [aria-expanded="true"]', { state: "attached" });
    await page.evaluate(`(() => {
      document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(BODY_MENU)});
      document.body.lastElementChild.style.cssText = "position:fixed;inset-block-start:0;inset-inline-start:0;inline-size:120px;block-size:400px";
    })()`);
    const hit = (await page.evaluate(headerOnTopAt(60))) as { onHeader: boolean };
    expect(hit.onHeader).toBe(false);
  });

  test("lets an open modal cover it, with the modal's Dropdown and a body menu above the modal", async ({ page }) => {
    await pageUnderHeader(page, "shell-appheader--with-sub-tabs");
    await page.evaluate(`(() => {
      const host = document.createElement("div");
      host.innerHTML = ${JSON.stringify(OPEN_MODAL)};
      document.querySelector("main").append(host);
      host.querySelector(".as-probe-modal-body").innerHTML = ${JSON.stringify(OPEN_DROPDOWN)} + '<div style="block-size:240px"></div>';
      document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(BODY_MENU)});
      const modal = host.querySelector(".cds--modal-container").getBoundingClientRect();
      document.getElementById("probe-body-menu").style.cssText =
        "position:fixed;inset-block-start:" + (modal.bottom - 40) + "px;inset-inline-start:" + (modal.left + 8) + "px;inline-size:160px;block-size:32px";
    })()`);
    const hits = (await page.evaluate(`(() => {
      const at = (box) => document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      const header = document.querySelector(".as-ds-app-header").getBoundingClientRect();
      const option = document.querySelector(".cds--modal .cds--list-box__menu-item");
      const menu = document.getElementById("probe-body-menu");
      return {
        headerCovered: at(header).closest(".as-ds-app-header") === null,
        optionShowing: option.contains(at(option.getBoundingClientRect())),
        menuShowing: menu.contains(at(menu.getBoundingClientRect())),
      };
    })()`)) as { headerCovered: boolean; optionShowing: boolean; menuShowing: boolean };
    expect(hits).toEqual({ headerCovered: true, optionShowing: true, menuShowing: true });
  });
});
