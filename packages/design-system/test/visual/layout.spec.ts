/**
 * The `./layout` checks over a real Chromium: each passes on a page that
 * keeps its rule and fails on one that breaks it, so a spec that calls them
 * is held to something. The pages are fixed markup set in place; none needs
 * the workbench.
 */

import { expect, test } from "@playwright/test";

import {
  expectInViewport,
  expectNoAxeViolations,
  expectNoLayoutShift,
  expectNoSideScroll,
  expectPointerFocusRings,
  motionSettled,
  sweepFocusRings,
} from "../../src/layout.js";
import { DesignSystemRefusal } from "../../src/refusals.js";

/** A page whose one block is `width` pixels wide. */
const block = (width: string): string => `<!doctype html>
<html lang="en"><head><title>Block</title></head><body style="margin:0">
  <main><div id="block" style="width:${width};height:40px;background:#ccc"></div></main>
</body></html>`;

test.describe("expectNoSideScroll", () => {
  test("passes a page that fits 320 and 375, and restores the viewport", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 600 });
    await page.setContent(block("100%"));
    await expectNoSideScroll(page);
    expect(page.viewportSize()).toEqual({ width: 1024, height: 600 });
  });

  test("fails a page wider than the phone and names what sticks out", async ({ page }) => {
    await page.setContent(block("360px"));
    await expect(expectNoSideScroll(page)).rejects.toThrow(/div#block/);
    await expectNoSideScroll(page, { widths: [375] });
  });

  test("names the wide row, not the section it stretched, its stretched siblings or a row that scrolls in place", async ({ page }) => {
    // A grid section stretched to its widest item, as Carbon's vertical Stack is: the row of
    // three 140 px buttons forces the section, its heading and its paragraph past 375 px.
    // The tab row is wider than the phone too, but scrolls in its own box.
    await page.setContent(`<!doctype html>
<html lang="en"><head><title>Row</title></head><body style="margin:0">
  <nav id="tabs" style="overflow-x:auto;white-space:nowrap"><a>One tab</a> <a>Two tab</a> <a>Three tab</a> <a>Four tab</a> <a>Five tab</a> <a>Six tab</a> <a>Seven tab</a></nav>
  <main style="padding:0 16px">
    <section id="section" style="display:grid;gap:8px">
      <h1 id="heading">Settings</h1>
      <p id="note">A paragraph that wraps to whatever width the section is given.</p>
      <div id="row" style="display:grid;grid-auto-flow:column;gap:8px">
        <button style="width:140px">System</button><button style="width:140px">Light</button><button style="width:140px">Dark</button>
      </div>
    </section>
    <section id="other"><p>An unrelated section that fits.</p></section>
  </main>
</body></html>`);
    const styles = async (): Promise<(string | null)[]> =>
      page
        .locator("body *")
        .evaluateAll((elements) => elements.map((element) => (element as unknown as { getAttribute(name: string): string | null }).getAttribute("style")));
    const before = await styles();
    let message = "";
    try {
      await expectNoSideScroll(page, { widths: [375] });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/"div#row"/);
    for (const named of ["nav#tabs", "main", "section#section", "h1#heading", "p#note", "section#other", "button"]) {
      expect(message).not.toContain(`"${named}"`);
    }
    // The probe takes siblings out of the layout and puts every inline style back.
    expect(await styles()).toEqual(before);
  });

  test("refuses a width that is not a positive whole number", async ({ page }) => {
    await expect(expectNoSideScroll(page, { widths: [] })).rejects.toThrow(DesignSystemRefusal);
    await expect(expectNoSideScroll(page, { widths: [0] })).rejects.toThrow(DesignSystemRefusal);
  });
});

test.describe("expectInViewport", () => {
  const popover = (left: number): string => `<!doctype html>
<html><body style="margin:0">
  <div id="popover" style="position:fixed;left:${String(left)}px;top:40px;width:300px;height:100px;background:#eee"></div>
</body></html>`;

  test("passes an element wholly inside the viewport", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 600 });
    await page.setContent(popover(40));
    await expectInViewport(page.locator("#popover"));
  });

  test("fails an element that runs off the right edge, naming the edge", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 600 });
    await page.setContent(popover(120));
    await expect(expectInViewport(page.locator("#popover"))).rejects.toThrow(/right by 45\.0px/);
  });
});

test.describe("expectNoLayoutShift", () => {
  const list = `<!doctype html>
<html><body style="margin:0">
  <div id="slot"></div>
  <p id="row" style="margin:0;height:200px;background:#ddd">Row</p>
  <div id="reserved" style="min-height:80px"></div>
</body></html>`;

  test("passes a change that fills a slot reserved at its loaded height", async ({ page }) => {
    await page.setContent(list);
    await expectNoLayoutShift(page, async () => {
      await page.evaluate("document.querySelector('#reserved').innerHTML = '<div style=\"height:80px\">Loaded</div>'");
    });
  });

  test("fails a change that pushes the content down, and passes it under a budget that allows it", async ({ page }) => {
    await page.setContent(list);
    const insert = async (): Promise<void> => {
      await page.evaluate("document.querySelector('#slot').innerHTML = '<div style=\"height:120px\">Banner</div>'");
    };
    await expect(expectNoLayoutShift(page, insert)).rejects.toThrow(/DSN-22: the layout shifted/);
    await page.setContent(list);
    await expectNoLayoutShift(page, insert, 1);
  });
});

test.describe("motionSettled", () => {
  test("waits out a finite transition and ignores an infinite animation", async ({ page }) => {
    await page.setContent(`<!doctype html>
<html><head><style>
  #panel { transition: transform 400ms linear; }
  #panel.open { transform: translateX(100px); }
  @keyframes spin { to { transform: rotate(1turn); } }
  #spinner { animation: spin 1s linear infinite; width: 10px; height: 10px; }
</style></head><body><div id="panel">Panel</div><div id="spinner"></div></body></html>`);
    await page.evaluate("document.querySelector('#panel').getBoundingClientRect(); document.querySelector('#panel').classList.add('open')");
    await motionSettled(page);
    const transform = await page.evaluate("getComputedStyle(document.querySelector('#panel')).transform");
    expect(transform).toBe("matrix(1, 0, 0, 1, 100, 0)");
  });
  // A scroll-driven animation stays pending at a finite end while its scroller is still, so the wait never ended.
  test("does not wait on a scroll-driven animation whose scroller is still", async ({ page }) => {
    await page.setContent(`<!doctype html>
<html><head><style>
  @keyframes fade { from { opacity: 0; } to { opacity: 1; } }
  #box { height: 120px; overflow-y: scroll; }
  #fade { animation: fade linear both; animation-timeline: view(); height: 40px; margin-top: 400px; }
  #bar { animation: fade linear both; animation-timeline: scroll(nearest); height: 600px; }
</style></head><body><div id="box"><div id="bar"><p id="fade">Fades in</p></div></div></body></html>`);
    const timelines = await page.evaluate("document.getAnimations().map((a) => a.timeline.constructor.name).sort()");
    expect(timelines).toEqual(["ScrollTimeline", "ViewTimeline"]);
    await motionSettled(page);
  });
  // A skeleton's shimmer is infinite, so a screen still loading read as settled and a sweep captured it mid-load.
  test("waits until no visible Carbon skeleton remains when asked, and a hidden one does not hold it", async ({ page }) => {
    await page.setContent(`<!doctype html>
<html><head><style>
  @keyframes cds--skeleton { to { opacity: 0.3; } }
  .cds--skeleton__text { animation: cds--skeleton 3s ease-in-out infinite; width: 100px; height: 1rem; }
</style></head><body>
  <div class="cds--search--skeleton" style="visibility: hidden">Closed search</div>
  <p id="loading" class="cds--skeleton__text"></p>
</body></html>`);
    // Without the option the shimmer is not waited on, which is what a loading state's own story needs.
    await motionSettled(page);
    await page.evaluate("setTimeout(() => document.querySelector('#loading').replaceWith(Object.assign(document.createElement('p'), { id: 'loaded', textContent: 'Loaded' })), 300)");
    await motionSettled(page, { untilLoaded: true });
    expect(await page.locator("#loaded").count()).toBe(1);
    await expect(page.locator(".cds--search--skeleton")).toBeHidden();
  });
});

test.describe("expectNoAxeViolations", () => {
  /** A provider root in a theme class, with copy that is legible in white and illegible in g100. */
  const themed = (body: string): string => `<!doctype html>
<html lang="en"><head><title>Themed</title><style>
  .cds--white { background: #ffffff; color: #161616; }
  .cds--g100 { background: #161616; color: #262626; }
</style></head><body><main class="as-ds-root cds--white">${body}</main></body></html>`;

  test("passes a page with no violation in the themes asked for", async ({ page }) => {
    await page.setContent(themed("<p>Legible copy</p>"));
    await expectNoAxeViolations(page, { themes: ["white"] });
  });

  test("fails a violation that only one theme has, and names the theme", async ({ page }) => {
    await page.setContent(themed("<p>Copy that the dark theme washes out</p>"));
    await expect(expectNoAxeViolations(page, { themes: ["white", "g100"] })).rejects.toThrow(/g100[\s\S]*color-contrast|color-contrast[\s\S]*g100/);
  });

  test("fails an image with no text alternative", async ({ page }) => {
    await page.setContent(themed(`<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">`));
    await expect(expectNoAxeViolations(page, { themes: ["white"] })).rejects.toThrow(/image-alt/);
  });

  test("runs on a page whose policy refuses inline scripts, as an app's does", async ({ page }) => {
    const strict = themed(`<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">`).replace(
      "<head>",
      `<head><meta http-equiv="Content-Security-Policy" content="script-src 'self'">`,
    );
    await page.setContent(strict);
    await expect(expectNoAxeViolations(page, { themes: ["white"] })).rejects.toThrow(/image-alt/);
  });

  test("refuses a page with no provider root unless the spec applies the theme", async ({ page }) => {
    await page.setContent(`<!doctype html><html lang="en"><head><title>Bare</title></head><body><main><p>Bare</p></main></body></html>`);
    await expect(expectNoAxeViolations(page, { themes: ["white"] })).rejects.toThrow(DesignSystemRefusal);
    await expectNoAxeViolations(page, { themes: ["white"], applyTheme: async () => {} });
  });
});

/** A page of controls under `css`: a button, a link, a checkbox with its label after it, and a text field. */
const controls = (css: string): string => `<!doctype html>
<html lang="en"><head><title>Controls</title><style>
  button, a, input, [role=menuitem], .box { outline: none; }
  ${css}
</style></head><body>
  <main>
    <button type="button" id="save">Save</button>
    <a href="#next" id="next">Next</a>
    <input type="checkbox" id="pick"><label for="pick"><span class="box">Pick</span></label>
    <label>Name <input type="text" id="name"></label>
    <div id="menu" role="menu"><div role="menuitem" tabindex="-1">Archive</div></div>
  </main>
</body></html>`;

/** Carbon's way: a ring on any `:focus`, on the control and on the box the checkbox labels. */
const RING_ON_FOCUS = `
  button:focus, a:focus, [role=menuitem]:focus { outline: 2px solid rgb(15, 98, 254); }
  #pick:focus + label .box { outline: 2px solid rgb(15, 98, 254); }`;

/** The design system's departure: the pointer's copy of the ring goes. */
const POINTER_NONE = `
  :focus:not(:focus-visible), :focus:not(:focus-visible)::before, :focus:not(:focus-visible)::after { outline: none !important; }
  #pick:focus:not(:focus-visible) + label .box { outline: none !important; }`;

test.describe("expectPointerFocusRings", () => {
  test("fails a page that rings a pointer focus, and names the control", async ({ page }) => {
    await page.setContent(controls(RING_ON_FOCUS));
    await expect(expectPointerFocusRings(page)).rejects.toThrow(/a pointer focus draws a ring[\s\S]*Save/);
  });

  test("passes it once the pointer's ring goes and the keyboard's stays, the roving menu item and the label's box included", async ({ page }) => {
    await page.setContent(controls(RING_ON_FOCUS + POINTER_NONE));
    const swept = await sweepFocusRings(page);
    expect(swept.map((s) => s.control.split(" ")[0])).toEqual(["button.", "a.", "input.", "div[role=menuitem]."]);
    expect(swept.find((s) => s.control.startsWith("input"))?.keyboard).toEqual(["label[1] outline 2px rgb(15, 98, 254)"]);
    await expectPointerFocusRings(page);
    await expectPointerFocusRings(page, { scope: "#menu" });
  });

  test("fails a page whose keyboard focus draws no ring", async ({ page }) => {
    await page.setContent(controls(""));
    await expect(expectPointerFocusRings(page)).rejects.toThrow(/a keyboard focus draws no ring/);
  });

  test("fails a sweep that finds no control, and refuses a scope that selects nothing", async ({ page }) => {
    await page.setContent(controls(RING_ON_FOCUS + POINTER_NONE));
    await page.evaluate(`document.querySelectorAll("button, a, #pick, [role=menuitem]").forEach((el) => el.remove())`);
    await expect(expectPointerFocusRings(page)).rejects.toThrow(/controls swept/);
    await expect(sweepFocusRings(page, { scope: "[role=dialog]" })).rejects.toThrow(DesignSystemRefusal);
  });
});
