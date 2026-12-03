/**
 * The router's screen change under `RouteTransitions` (`router.tsx`): with no
 * motion preference, a link to another path runs one view transition typed
 * `as-ds-route-change` whose screen pseudo-elements take Carbon's
 * `$duration-fast-02` (110 ms) on the productive standard curve, each old
 * and new screen drawn at its own size from the top left, Back runs
 * the same, and a link that changes only the query animates nothing. The
 * app header sits outside the screen's view transition, in the root's, so
 * its tabs' change takes the root's cross-fade, timed the same. Under
 * `prefers-reduced-motion: reduce` neither the screen nor the root animates. The
 * app is built as an app builds its client (`fixture-app.ts`), so the
 * stylesheet is the one an app ships.
 */

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { RECORD_VIEW_TRANSITIONS, buildFixtureApp, openFixtureApp, viewTransitions, type FixtureApp, type RecordedViewTransition } from "./fixture-app.js";

let app: FixtureApp;

test.beforeAll(async () => {
  app = await buildFixtureApp("test/visual/fixtures/route-app.tsx");
});
test.afterAll(() => {
  app.remove();
});

async function open(page: Page): Promise<void> {
  await openFixtureApp(page, app);
  await page.evaluate(RECORD_VIEW_TRANSITIONS);
}

const heading = (page: Page) => page.getByRole("heading", { level: 1 });

/** The transitions that finished starting, once `count` of them have. */
async function readyTransitions(page: Page, count: number): Promise<RecordedViewTransition[]> {
  await expect.poll(async () => (await viewTransitions(page)).filter((transition) => transition.ready).length).toBe(count);
  return viewTransitions(page);
}

/** The animations on the screen's own pseudo-elements, not the root's. */
const screenAnimations = (transition: RecordedViewTransition | undefined) =>
  transition?.animations.filter((animation) => /\(as-ds-route\)$/.test(animation.pseudo)) ?? [];

/** The animations on the root's pseudo-elements: the header and everything else outside the screen. */
const rootAnimations = (transition: RecordedViewTransition | undefined) =>
  transition?.animations.filter((animation) => /\(root\)$/.test(animation.pseudo)) ?? [];

function expectScreenChange(transition: RecordedViewTransition | undefined): void {
  expect(transition?.types).toEqual(["as-ds-route-change"]);
  const screen = screenAnimations(transition);
  expect(screen.length).toBeGreaterThan(0);
  expect(rootAnimations(transition).length, "the header's tabs change, so the root animates").toBeGreaterThan(0);
  for (const animation of [...screen, ...rootAnimations(transition)]) {
    expect(animation.duration, animation.pseudo).toBe(110);
    expect(animation.easing, animation.pseudo).toBe("cubic-bezier(0.2, 0, 0.38, 0.9)");
  }
  // Catches the old and new screens' images stretching to the group's box as it resizes between a tall screen and a short one.
  const images = screen.filter((animation) => /^::view-transition-(old|new)\(/.test(animation.pseudo));
  expect(images.length, "the old or new screen is drawn").toBeGreaterThan(0);
  for (const image of images) {
    expect([image.objectFit, image.objectPosition], image.pseudo).toEqual(["none", "0% 0%"]);
  }
  // Catches the new screen's image taking the group's height (the old screen's, as the change starts) instead of its own:
  // block-size: auto resolves to the image's own height, so the computed value reads in px.
  const fresh = images.find((image) => image.pseudo === "::view-transition-new(as-ds-route)");
  expect(fresh, "the new screen is drawn").toBeDefined();
  expect(transition?.screenHeight, "the new screen is named").not.toBeNull();
  expect(Number.parseFloat(fresh?.blockSize ?? ""), "the new screen's image is its own height").toBeCloseTo(transition?.screenHeight ?? Number.NaN, 0);
}

test.describe("with no motion preference", () => {
  test.use({ reducedMotion: "no-preference" });

  test("a path change and Back each cross-fade the screen at fast-02 on the productive standard curve", async ({ page }) => {
    await open(page);
    await page.getByRole("link", { name: "Open invoices" }).click();
    await expect(heading(page)).toHaveText("Invoices");
    expectScreenChange((await readyTransitions(page, 1))[0]);
    await page.goBack();
    await expect(heading(page)).toHaveText("Home");
    expectScreenChange((await readyTransitions(page, 2))[1]);
  });

  // Catches a screen the shell re-keys on the way in (its own tab row) arriving with no animation, no scroll to the top and no focus move.
  test("a path change into a screen the shell re-keys cross-fades it, scrolls to the top and focuses the main region", async ({ page }) => {
    await open(page);
    const below = page.getByRole("link", { name: "Settings, from below" });
    await below.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate("window.scrollY")).toBeGreaterThan(0);
    await below.click();
    await expect(heading(page)).toHaveText("Settings");
    expectScreenChange((await readyTransitions(page, 1))[0]);
    await expect.poll(() => page.evaluate("window.scrollY")).toBe(0);
    await expect.poll(() => page.evaluate("document.activeElement && document.activeElement.id")).toBe("main-content");
  });

  test("a change of the query alone animates no screen", async ({ page }) => {
    await open(page);
    await page.getByRole("link", { name: "Page 2" }).click();
    await expect.poll(() => page.evaluate("location.search")).toBe("?page=2");
    // A transition React starts with nothing to animate is skipped before ready; none may animate the screen.
    for (const transition of await viewTransitions(page)) {
      expect(transition.types).toEqual([]);
      expect(screenAnimations(transition)).toEqual([]);
    }
  });
});

test.describe("under prefers-reduced-motion: reduce", () => {
  test.use({ reducedMotion: "reduce" });

  test("a path change shows the new screen and header with no animation", async ({ page }) => {
    await open(page);
    await page.getByRole("link", { name: "Open invoices" }).click();
    await expect(heading(page)).toHaveText("Invoices");
    for (const transition of await readyTransitions(page, 1)) {
      expect(screenAnimations(transition)).toEqual([]);
      expect(rootAnimations(transition)).toEqual([]);
    }
  });

  // Catches the root's group, which moves whenever the root's box does (a scrolled page, a taller header), running at the browser's 250 ms.
  test("a route-typed transition runs no root animation, its group included", async ({ page }) => {
    await open(page);
    await page.evaluate(
      'document.startViewTransition({ update: () => { document.body.style.paddingTop = "48px"; }, types: ["as-ds-route-change"] })',
    );
    const [transition] = await readyTransitions(page, 1);
    expect(transition?.animations.filter((animation) => animation.pseudo.startsWith("::view-transition-group(root)"))).toEqual([]);
    expect(rootAnimations(transition)).toEqual([]);
  });
});
