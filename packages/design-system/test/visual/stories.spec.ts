/**
 * The pixel check: every story, in every theme it has a baseline in, against
 * that baseline. `design-system-runsheet.md` stage 7. Stories, not screens, so
 * a diff means the component changed rather than a fixture (not the end-to-end
 * UI test `STACK.md` "Testing" says to skip).
 *
 * Stories come from `storybook-static/index.json`, so the list is not
 * hand-kept; CI runs only the ones a change can move (`SELECTED_STORY_IDS`).
 * A shipped story (`src/stories/`) is held in every theme of `BASELINE_THEMES` to `baselines/`, the directory the package ships for an
 * adopter's gate; an example page story is held in `designSystemConfig.themes`
 * to `test/visual/__screenshots__/`. A story tagged `NO_BASELINE_TAG` renders
 * a kept story's markup (`visual-baselines.test.ts` holds that), so it takes
 * no screenshot and keeps every check below. Tab labels are held on one
 * baseline, a counted tab's and its numerals with the rest, in AppHeader's bar
 * row, second row and side menu and in PageTemplate's tabs. AppHeader's ink logo is held inverted on
 * each dark page, a device-following root on a dark device among them. The
 * billing overview's charts, drawn with the webfonts held back, are held to
 * the same baseline once they arrive: a chart keeps the margins it measured
 * until it is drawn again, and `motionSettled` waits for that redraw.
 *
 * The same page then passes axe at WCAG 2.1 AA in each of
 * `designSystemConfig.themes` (`DSN-23`), through `expectNoAxeViolations`:
 * the package's own axe-core on the built story, after the capture so the
 * run moves no pixel, with Storybook's own elements left out. In the product
 * theme, last, `sweepFocusRings` holds every control in the story to `DSN-29`:
 * a pointer focus draws no ring and a keyboard focus draws Carbon's; a story
 * with no control has nothing to sweep. Last, in each configured theme, the
 * same page narrowed to a phone's 375 px must not scroll sideways (`DSN-21`):
 * a story is a component in a frame, not a screen, so it is held at the width
 * the rule names for stories. Narrowing the open page reflows it as loading
 * it at 375 px does, and each story is shown once.
 *
 * A worker keeps one page across its story cases, and `showStory` switches
 * the story and theme in place, the same story's next theme among them; a
 * story that left state outside its root sends the next one to a fresh,
 * warm boot of the empty preview, so no case sees another's leftovers.
 */

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { designSystemConfig } from "../../src/config.js";
import { expectInViewport, expectNoAxeViolations, expectNoSideScroll, motionSettled, sweepFocusRings } from "../../src/layout.js";
import { BASELINE_THEMES } from "../../src/stories/index.js";

import { NO_BASELINE_STORY_IDS, SELECTED_STORY_IDS, SHIPPED_STORY_IDS, STORY_IDS, openStory, showStory, storyPlayed, storyUrl } from "./story-index.js";

/** The workbench's chrome inside the preview frame, not the story's content. */
const WORKBENCH = [".sb-wrapper", "#storybook-docs", "#storybook-highlights-root"];
const AXE_THEMES: ReadonlySet<string> = new Set(designSystemConfig.themes);
const STORY_ROOT = "#storybook-root";
/** A phone's width and a tall phone's height. */
const PHONE = { width: 375, height: 812 };
/** The project's own viewport, which a kept page is put back to before each story. */
const DESKTOP = { width: 1280, height: 800 };

/**
 * One page per worker, kept across its story cases: `showStory` switches the
 * story in place and boots the empty preview again when the last one left
 * state behind. A failed case ends its worker, so the next starts on a fresh
 * page. Its context takes the project's own options.
 */
const kept = test.extend<object, { storyPage: Page }>({
  storyPage: [
    async ({ browser }, use, workerInfo) => {
      const { baseURL, deviceScaleFactor, viewport } = workerInfo.project.use;
      expect(viewport, "the viewport a kept page is put back to is the project's").toEqual(DESKTOP);
      const context = await browser.newContext({ viewport: DESKTOP, ...(baseURL === undefined ? {} : { baseURL }), ...(deviceScaleFactor === undefined ? {} : { deviceScaleFactor }) });
      await use(await context.newPage());
      await context.close();
    },
    { scope: "worker" },
  ],
});

test.describe("every story, in every theme, against its screenshot and axe", () => {
  test("the workbench built stories at all, shipped ones among them, so the loop below is not vacuous", () => {
    expect(STORY_IDS.length).toBeGreaterThan(0);
    expect(SHIPPED_STORY_IDS.size).toBeGreaterThan(0);
  });

  for (const storyId of SELECTED_STORY_IDS) {
    const shipped = SHIPPED_STORY_IDS.has(storyId);
    const themes = shipped ? BASELINE_THEMES : designSystemConfig.themes;
    const directory = shipped ? ["baselines"] : ["test", "visual", "__screenshots__"];
    for (const theme of themes) {
      kept(`${storyId} [${theme}]`, async ({ storyPage: page }, testInfo) => {
        // A story's play (a "+N more" opened) runs after the first render: showStory waits for it, or the screenshot catches the screen before it.
        const shown = await showStory(page, storyId, theme, DESKTOP);
        // A boot is slower than a switch; the attachment names the state that sent the story to one.
        if (shown !== "clean") await testInfo.attach("booted afresh", { body: shown, contentType: "text/plain" });
        // A string, not a callback, so this file needs no DOM lib in the test project.
        await page.evaluate("document.fonts.ready");
        await motionSettled(page);
        if (!NO_BASELINE_STORY_IDS.has(storyId)) {
          await expect(page).toHaveScreenshot([...directory, `${storyId}--${theme}.png`]);
        }
        if (AXE_THEMES.has(theme)) {
          await expectNoAxeViolations(page, { themes: [theme], applyTheme: async () => undefined, exclude: WORKBENCH });
        }
        if (theme === designSystemConfig.productTheme) {
          const report = await sweepFocusRings(page, { scope: STORY_ROOT });
          expect(report.filter((s) => s.pointerVisible || s.pointer.length > 0), "a pointer focus draws a ring").toEqual([]);
          expect(report.filter((s) => !s.keyboardVisible || s.keyboard.length === 0), "a keyboard focus draws no ring").toEqual([]);
        }
        if (AXE_THEMES.has(theme)) {
          // The sweep's last focus is let go, so the phone sees the story at rest, as it was first shown.
          await page.evaluate("document.activeElement?.blur()");
          await page.setViewportSize(PHONE);
          await expectNoSideScroll(page, { widths: [PHONE.width] });
        }
      });
    }
  }
});

test.describe("a kept page", () => {
  test("shows the next story without what the story before it left outside its root", async ({ page }) => {
    await showStory(page, "feedback-toast--failure", "white", DESKTOP);
    // A portal the story left open: a visible node in the body, outside the story's root.
    await page.evaluate(`document.body.insertAdjacentHTML("beforeend", '<div id="as-left-behind" style="position:fixed;inset:0 auto auto 0;inline-size:120px;block-size:120px;background:magenta"></div>')`);
    await showStory(page, "feedback-toast--success", "white", DESKTOP);
    await expect.soft(page.locator("#as-left-behind"), "the next story's page holds the portal").toHaveCount(0);
    await page.evaluate("document.fonts.ready");
    await motionSettled(page);
    await expect(page).toHaveScreenshot(["baselines", "feedback-toast--success--white.png"]);
    await expectNoAxeViolations(page, { themes: ["white"], applyTheme: async () => undefined, exclude: WORKBENCH });
  });

  test("keeps the a11y addon's automatic pass off for a story shown in place", async ({ page }) => {
    await showStory(page, "feedback-toast--failure", "white", DESKTOP);
    await showStory(page, "feedback-toast--success", "white", DESKTOP);
    expect(await page.evaluate("window.__STORYBOOK_PREVIEW__.storyStoreValue.userGlobals.get().a11y?.manual")).toBe(true);
  });

  // The add menu is placed when it opens, so a story drawn before the webfonts arrive places it in the fallback font's metrics.
  const ADD_MENU = "shell-appheader--with-an-add-menu";
  const capture = async (page: Page, theme: string): Promise<void> => {
    await page.evaluate("document.fonts.ready");
    await motionSettled(page);
    await expect(page).toHaveScreenshot(["baselines", `${ADD_MENU}--${theme}.png`]);
  };

  test("shows a story's next theme with the webfonts loaded", async ({ page }) => {
    await showStory(page, ADD_MENU, "white", DESKTOP);
    await showStory(page, ADD_MENU, "g10", DESKTOP);
    await capture(page, "g10");
  });

  test("places the menu in the webfonts' metrics when they arrive after the page asks for them", async ({ page }) => {
    let release!: () => void;
    const fontsHeld = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\.woff2$/, async (route) => {
      await fontsHeld;
      await route.continue();
    });
    await page.goto(storyUrl(ADD_MENU, "g100"));
    // Held until Carbon has placed the menu or the story waits on its loaders: either way, before the fonts arrive.
    await page.waitForFunction(
      `document.querySelector(".cds--overflow-menu-options[style*='left']") !== null || window.__STORYBOOK_PREVIEW__?.currentRender?.phase === "loading"`,
    );
    release();
    await page.waitForSelector(".cds--overflow-menu-options[style*='left']");
    await capture(page, "g100");
  });

  test("shows the story after one that left state behind with the webfonts loaded", async ({ page }) => {
    await showStory(page, "feedback-toast--failure", "white", DESKTOP);
    await page.evaluate(`document.body.insertAdjacentHTML("beforeend", '<div id="as-left-behind"></div>')`);
    expect(await showStory(page, ADD_MENU, "white", DESKTOP), "the planted node sends the story to a fresh load").toMatch(/^left: /);
    await capture(page, "white");
  });
});

test.describe("a chart drawn before the webfonts arrive", () => {
  test("is drawn again with them before motionSettled lets the capture through", async ({ page }) => {
    const storyId = "metrics-billingoverviewpage--overview";
    let release!: () => void;
    const fontsHeld = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\.woff2$/, async (route) => {
      await fontsHeld;
      await route.continue();
    });
    await page.goto(storyUrl(storyId, "g100"));
    // Every month's tick drawn: the charts measured their labels in the fallback font.
    await page.waitForFunction(`document.querySelectorAll(".as-ds-metric-chart .axis.bottom .tick text").length >= 12`);
    expect(await page.evaluate("document.fonts.status"), "the fonts were still out when the charts drew").toBe("loading");
    release();
    await motionSettled(page);
    await expect(page).toHaveScreenshot(["test", "visual", "__screenshots__", `${storyId}--g100.png`]);
  });
});

test.describe("a MetricChart's hover tooltip", () => {
  /** The chart's first drawn mark matching `mark`, or the one whose datum is `group` at `key`. */
  const markIn = (mark: string, pick?: { group: string; key: string }): string =>
    `[...document.querySelectorAll(${JSON.stringify(`.as-ds-metric-chart ${mark}`)})].find((each) => ${
      pick === undefined ? "true" : `each.__data__?.group === ${JSON.stringify(pick.group)} && each.__data__?.key === ${JSON.stringify(pick.key)}`
    })`;
  /** Hovers the mark at its centre on `target` (the mark itself, or the plot's backdrop a ruler listens on), in the page's own task. */
  const hoverIn = (mark: string, pick?: { group: string; key: string }, target = "mark"): string => `(() => {
    const mark = ${markIn(mark, pick)};
    const box = mark.getBoundingClientRect();
    const at = { bubbles: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
    const on = ${target === "mark" ? "mark" : `document.querySelector(${JSON.stringify(`.as-ds-metric-chart ${target}`)})`};
    on.dispatchEvent(new MouseEvent("mouseover", at));
    on.dispatchEvent(new MouseEvent("mousemove", at));
    const tip = getComputedStyle(document.querySelector(".as-ds-metric-chart .cds--cc--tooltip"));
    return { visibility: tip.visibility, opacity: tip.opacity };
  })()`;
  /** Each row of the tooltip the reader sees, as its label and value. */
  const ROWS = `[...document.querySelectorAll(".as-ds-metric-chart .cds--cc--tooltip .datapoint-tooltip")]
    .filter((row) => row.checkVisibility())
    .map((row) => [row.querySelector(".label p").textContent.trim(), row.querySelector(".value")?.textContent.trim() ?? ""])`;
  const open = async (page: Page, story: string, mark: string): Promise<void> => {
    await openStory(page, `metrics-metricchart--${story}`, designSystemConfig.productTheme);
    await page.waitForFunction(`${markIn(mark)} !== undefined`);
    await motionSettled(page);
  };

  test("names the value by the metric, not Carbon's 'y-value', and shows no group row for a series not cut", async ({ page }) => {
    await open(page, "bar", "path.bar");
    expect(await page.evaluate(hoverIn("path.bar", { group: "Overdue invoices", key: "May 2026" }))).toEqual({ visibility: "visible", opacity: "1" });
    expect(await page.evaluate(ROWS)).toEqual([
      ["Month", "May 2026"],
      ["Overdue invoices", "9"],
    ]);
  });

  test("names the group row by the dimension, not Carbon's 'Group', on a series cut by one", async ({ page }) => {
    await open(page, "bar-by-region", "path.bar");
    expect(await page.evaluate(hoverIn("path.bar", { group: "EMEA", key: "Q2 2026" }))).toEqual({ visibility: "visible", opacity: "1" });
    expect(await page.evaluate(ROWS)).toEqual([
      ["Quarter", "Q2 2026"],
      ["Overdue invoices", "12"],
      ["Region", "EMEA"],
    ]);
  });

  test("shows labels the app's users wrote as their text, in the tooltip and the legend, creating no element from them", async ({ page }) => {
    // Catches a label handed to Carbon Charts raw: it writes the tooltip and the legend as HTML, so markup in a
    // region a user typed drew an image and lost its text. The story's args are swapped in through Storybook's own
    // args update, which takes the dimension's label function as it is.
    await open(page, "bar-by-region", "path.bar");
    const MARKED = '<img src=x data-injected="1">';
    await page.evaluate(`(() => {
      const id = "metrics-metricchart--bar-by-region";
      const preview = window.__STORYBOOK_PREVIEW__;
      const args = preview.storyStoreValue.args.get(id);
      return preview.onUpdateArgs({
        storyId: id,
        updatedArgs: {
          result: { ...args.result, label: ${JSON.stringify(`Overdue ${MARKED}`)} },
          dimension: { name: ${JSON.stringify(`Region <b>&amp;</b>`)}, label: (value) => ${JSON.stringify(`${MARKED} `)} + String(value) },
        },
      });
    })()`);
    await page.waitForFunction(`document.querySelectorAll(".as-ds-metric-chart div.legend-item").length > 0
      && [...document.querySelectorAll(".as-ds-metric-chart div.legend-item p")].some((p) => p.textContent.includes("emea"))`);
    await motionSettled(page);
    const emea = `[...document.querySelectorAll(".as-ds-metric-chart path.bar")].find((each) => String(each.__data__?.group).includes("emea") && each.__data__?.key === "Q2 2026")`;
    expect(
      await page.evaluate(`(() => {
        const mark = ${emea};
        const box = mark.getBoundingClientRect();
        const at = { bubbles: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
        mark.dispatchEvent(new MouseEvent("mouseover", at));
        mark.dispatchEvent(new MouseEvent("mousemove", at));
        return getComputedStyle(document.querySelector(".as-ds-metric-chart .cds--cc--tooltip")).visibility;
      })()`),
    ).toBe("visible");
    expect(await page.evaluate(ROWS)).toEqual([
      ["Quarter", "Q2 2026"],
      [`Overdue ${MARKED}`, "12"],
      ["Region <b>&amp;</b>", `${MARKED} emea`],
    ]);
    expect(await page.evaluate(`[...document.querySelectorAll(".as-ds-metric-chart div.legend-item p")].map((p) => p.textContent)`)).toContain(
      `${MARKED} emea`,
    );
    expect(await page.evaluate(`document.querySelectorAll(".as-ds-metric-chart [data-injected], .as-ds-metric-chart b").length`)).toBe(0);
    // No escaped label reached a sink that writes text or an attribute, where it would show its entities.
    expect(await page.evaluate(`document.querySelector(".as-ds-metric-chart").outerHTML.includes("&amp;lt;")`)).toBe(false);
  });

  test("shows at once on a line's ruler, with no fade-in delay, named by the metric", async ({ page }) => {
    await open(page, "line", "circle.dot");
    const shown = await page.evaluate(hoverIn("circle.dot", { group: "Overdue invoices", key: "Jun 2026" }, "svg.chart-grid-backdrop"));
    expect(shown).toEqual({ visibility: "visible", opacity: "1" });
    expect(await page.evaluate(ROWS)).toEqual([
      ["Month", "Jun 2026"],
      ["Overdue invoices", "12"],
    ]);
  });
});

test.describe("tab labels on one baseline", () => {
  /**
   * Each tab's label baseline and, for a tab with a count, its numerals'
   * baseline, for the tabs `tabs` selects: the bottom of an empty inline-block
   * set after the text, which sits on that text's baseline, from the tab's top.
   */
  const measureRow = (tabs: string): string => `(() => {
    const baseline = (text) => {
      const probe = document.createElement("span");
      probe.style.display = "inline-block";
      text.after(probe);
      const bottom = probe.getBoundingClientRect().bottom;
      probe.remove();
      return bottom;
    };
    const textIn = (element) => document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
    return [...document.querySelectorAll(${JSON.stringify(tabs)})].map((tab) => {
      const count = tab.querySelector(".as-ds-app-header__count, .as-ds-page__count");
      const top = tab.getBoundingClientRect().top;
      return {
        label: baseline(textIn(tab)) - top,
        count: count === null ? null : baseline(textIn(count)) - top,
      };
    });
  })()`;

  /** Every label of the tabs as far below its tab's top as the first, and every count's numerals on it too. */
  const expectOneBaseline = async (page: Page, selector: string): Promise<void> => {
    const tabs = (await page.evaluate(measureRow(selector))) as { label: number; count: number | null }[];
    const counted = tabs.filter((tab) => tab.count !== null);
    // A row with no counted tab proves nothing.
    expect(counted.length).toBeGreaterThan(0);
    expect(counted.length).toBeLessThan(tabs.length);
    const first = tabs[0]?.label;
    expect(tabs).toEqual(tabs.map((tab) => ({ label: first, count: tab.count === null ? null : first })));
  };

  // The bug: a counted tab's label sat 1 px above an uncounted one's, and 1 px above its own numerals.
  test("in AppHeader's bar row and second row", async ({ page }) => {
    await openStory(page, "shell-appheader--admin", designSystemConfig.productTheme);
    await expectOneBaseline(page, '.as-ds-app-header header nav[aria-label="Sections"] > ul > li > a');
    await openStory(page, "shell-appheader--with-sub-tabs", designSystemConfig.productTheme);
    await expectOneBaseline(page, '.as-ds-app-header nav[aria-label="Pages"] a');
  });

  test("in AppHeader's side menu below lg", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 812 });
    await openStory(page, "shell-appheader--admin", designSystemConfig.productTheme);
    await page.getByRole("button", { name: "Menu" }).click();
    await expect(page.getByRole("navigation", { name: "Menu" })).toBeVisible();
    await expectOneBaseline(page, 'nav[aria-label="Menu"] a');
  });

  test("in PageTemplate's tab row", async ({ page }) => {
    await openStory(page, "shell-pagetemplate--with-tabs", designSystemConfig.productTheme);
    await expectOneBaseline(page, '.as-ds-page__header [role="tab"]');
  });
});

test.describe("a calendar event's hint", () => {
  /** The hint's bubble as the page draws it the moment after the hover: shown, unhidden and opaque, or why not. */
  /**
   * Hovers the first element matching `target` at its centre, in the page's own task, and reads the hint's
   * bubble in the task that draws it: shown, unhidden and opaque, or why not. No time passes between the
   * hint's drawing and the read, so a fade or a delay reads as "hidden".
   */
  const hoverAndRead = (target: string): string => `new Promise((resolve) => {
    const read = (hint) => {
      const bubble = hint.closest(".cds--popover-content") ?? hint;
      const style = getComputedStyle(bubble);
      return style.display === "none" || style.visibility !== "visible" || style.opacity !== "1" ? "hidden" : hint.textContent;
    };
    const drawn = new MutationObserver(() => {
      const hint = document.querySelector(".as-ds-calendar__hint");
      if (hint === null) return;
      drawn.disconnect();
      resolve(read(hint));
    });
    drawn.observe(document.body, { childList: true, subtree: true });
    const over = document.querySelector(${JSON.stringify(target)});
    const box = over.getBoundingClientRect();
    over.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }));
  })`;

  test("shows at once on hover, through no native title", async ({ page }) => {
    // Catches a hint left to the browser's title tooltip, which waits before it shows, or one that fades in: read as it is drawn.
    await openStory(page, "data-calendar--month", designSystemConfig.productTheme);
    const review = page.locator('.as-ds-calendar__grid [data-event-id="review"]');
    expect(await page.evaluate(hoverAndRead('.as-ds-calendar__grid [data-event-id="review"]'))).toBe("The calendar's month view");
    expect(await review.getAttribute("title")).toBeNull();
    await expect(review.locator("[title]")).toHaveCount(0);
    await expect(page.getByRole("note").filter({ hasText: /Design review.*The calendar's month view/ })).toBeVisible();
  });

  for (const width of [375, 320]) {
    test(`stays inside the viewport at ${String(width)} px`, async ({ page }) => {
      // Catches a bubble laid wider than a phone or pushed past its edge.
      await page.setViewportSize({ width, height: 800 });
      await openStory(page, "data-calendar--day", designSystemConfig.productTheme);
      await expect(page.getByRole("note").filter({ hasText: "Retrospective" })).toBeVisible();
      expect(await page.evaluate(hoverAndRead('.as-ds-calendar__grid [data-event-id="retro"]'))).toBe("Retrospective");
      await expectInViewport(page.locator(".as-ds-calendar__hint"));
    });
  }

  test("fits a long hint in a short window on the roomier side of its event, scrolling the rest", async ({ page }) => {
    // Catches a side chosen by a fixed height: a long hint near the top went below its event and ran off the window's foot.
    await page.setViewportSize({ width: 1024, height: 360 });
    await openStory(page, "data-calendar--month", designSystemConfig.productTheme);
    const offsite = '.as-ds-calendar__grid [data-event-id="offsite"]';
    expect(await page.evaluate(hoverAndRead(offsite))).toMatch(/^Two days at the North office/);
    const bubble = page.locator(".as-ds-calendar__popup-box .cds--popover-content");
    await expectInViewport(bubble);
    // The rest of the hint is a scroll away inside the bubble, not cut off.
    expect(await page.evaluate(`(() => { const box = document.querySelector(".as-ds-calendar__popup-box .cds--popover-content"); return box.scrollHeight > box.clientHeight; })()`)).toBe(true);
  });

  test("goes when the window is resized under it", async ({ page }) => {
    // Catches a hint left where its event was drawn before the resize moved the event.
    await openStory(page, "data-calendar--month", designSystemConfig.productTheme);
    expect(await page.evaluate(hoverAndRead('.as-ds-calendar__grid [data-event-id="review"]'))).toBe("The calendar's month view");
    await page.setViewportSize({ width: 900, height: 700 });
    await expect(page.locator(".as-ds-calendar__hint")).toHaveCount(0);
  });
});

test("the agenda shows a layered event's category colour beside its title, and its own colour on its edge", async ({ page }) => {
  // Catches an agenda row with no category colour: the dot that carries it was hidden there, and the row's edge reads only an event's own colour.
  await openStory(page, "data-calendar-views--agenda-layers", "white");
  // A string, not a callback, so this file needs no DOM lib in the test project.
  const marks = (id: string): Promise<unknown> =>
    page.evaluate(`(() => {
      const row = document.querySelector('.as-ds-calendar-views__agenda-event[data-event-id="${id}"]');
      const dot = row.querySelector(".as-ds-calendar__event-dot");
      const style = dot === null ? null : getComputedStyle(dot);
      return { shown: style !== null && style.display !== "none", colour: style === null ? "" : style.backgroundColor, edge: getComputedStyle(row).borderLeftColor };
    })()`);
  // Team is the first layer, so its colour is the palette's first under white: purple 70; the edge is the event colour, blue 60.
  expect(await marks("budget")).toEqual({ shown: true, colour: "rgb(105, 41, 196)", edge: "rgb(15, 98, 254)" });
  // An event with a colour of its own keeps it on its edge, as its block keeps its fill; its layer, Customers, is the second colour: cyan 50.
  expect(await marks("one-to-one")).toEqual({ shown: true, colour: "rgb(17, 146, 232)", edge: "rgb(0, 93, 93)" });
});

test.describe("AppHeader's logo on a dark page", () => {
  /** The logo's computed filter, read in the page. */
  const LOGO_FILTER = `getComputedStyle(document.querySelector(".as-ds-app-header__logo")).filter`;
  const open = async (page: Page, theme: string): Promise<void> => {
    await page.goto(storyUrl("shell-appheader--admin", theme));
    await page.waitForSelector(".as-ds-app-header__logo", { state: "attached" });
  };

  test("is inverted under g100 and not under white", async ({ page }) => {
    await open(page, "g100");
    expect(await page.evaluate(LOGO_FILTER)).toBe("invert(1)");
    await open(page, "white");
    expect(await page.evaluate(LOGO_FILTER)).toBe("none");
  });

  test("is inverted under a root that follows the device while the device is dark, and only then", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await open(page, "white");
    expect(await page.evaluate(LOGO_FILTER)).toBe("none");
    await page.evaluate(`document.documentElement.setAttribute("data-theme", "system")`);
    expect(await page.evaluate(LOGO_FILTER)).toBe("invert(1)");
    await page.emulateMedia({ colorScheme: "light" });
    expect(await page.evaluate(LOGO_FILTER)).toBe("none");
  });
});

test.describe("a calendar's \"+N more\"", () => {
  const MORE_OPEN = "data-calendar--categories-more-open";
  // Catches: "+N more" opened on a grid drawn anew before FullCalendar sized its weeks, so the popover keeps a short row's place.
  test("opens its popover against the sized weeks when the grid is sized after it is drawn", async ({ page }) => {
    // ResizeObserver notifications, which size the weeks, are dropped until the page asks whether a week is unsized or "+N more" is chosen.
    await page.addInitScript(`(() => {
      const Real = window.ResizeObserver;
      let open = false, released = false;
      const release = () => {
        if (released) return;
        released = true;
        // A dropped notification is gone, so the release narrows the page by a pixel unseen and widens it back: the widening is the one delivered.
        document.body.style.width = "calc(100% - 1px)";
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            open = true;
            document.body.style.width = "";
          }),
        );
      };
      window.ResizeObserver = class extends Real {
        constructor(callback) {
          super((entries, observer) => {
            if (open) callback(entries, observer);
          });
        }
      };
      const query = Element.prototype.querySelector;
      Element.prototype.querySelector = function (selector) {
        if (String(selector).includes("flex-basis: 0px")) release();
        return query.call(this, selector);
      };
      document.addEventListener("click", (event) => {
        if (/more events/.test(event.target.closest?.("[aria-label]")?.getAttribute("aria-label") ?? "")) setTimeout(release, 0);
      }, true);
    })()`);
    await page.goto(storyUrl(MORE_OPEN, "g10"));
    await storyPlayed(page);
    await page.evaluate("document.fonts.ready");
    await motionSettled(page);
    await page.mouse.move(-1, -1);
    await expect(page).toHaveScreenshot(["baselines", `${MORE_OPEN}--g10.png`]);
  });
});
