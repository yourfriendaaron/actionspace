/**
 * The theme control's cross-fade (`theme-choice.tsx`): with no motion
 * preference, picking Dark runs one view transition whose root cross-fade
 * takes Carbon's `$duration-moderate-01` (150 ms) on the productive standard
 * curve, and the page ends in the dark theme; under
 * `prefers-reduced-motion: reduce` it starts none and the theme applies at
 * once. The app is built as an app builds its client (`fixture-app.ts`), so
 * the stylesheet is the one an app ships.
 */

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { RECORD_VIEW_TRANSITIONS, buildFixtureApp, openFixtureApp, viewTransitions, type FixtureApp } from "./fixture-app.js";

let app: FixtureApp;

test.beforeAll(async () => {
  app = await buildFixtureApp("test/visual/fixtures/theme-app.tsx");
});
test.afterAll(() => {
  app.remove();
});

/** Opens the Theme control and picks Dark, with every view transition recorded. */
async function pickDark(page: Page): Promise<void> {
  await openFixtureApp(page, app);
  await page.evaluate(RECORD_VIEW_TRANSITIONS);
  await page.getByRole("button", { name: "Theme" }).click();
  await page.getByRole("button", { name: "Dark" }).click();
}

const bodyIsDark = (page: Page): Promise<boolean> => page.evaluate('document.body.classList.contains("cds--g100")') as Promise<boolean>;

test.describe("with no motion preference", () => {
  test.use({ reducedMotion: "no-preference" });

  test("a theme choice cross-fades the root at moderate-01 on the productive standard curve", async ({ page }) => {
    await pickDark(page);
    await expect.poll(async () => (await viewTransitions(page)).filter((transition) => transition.ready).length).toBe(1);
    const [transition] = await viewTransitions(page);
    const root = transition?.animations.filter((animation) => /^::view-transition-(old|new)\(root\)$/.test(animation.pseudo)) ?? [];
    // Chromium runs two animations on each (the fade and the blend), both timed by the same rule.
    expect([...new Set(root.map((animation) => animation.pseudo))].sort()).toEqual(["::view-transition-new(root)", "::view-transition-old(root)"]);
    for (const animation of root) {
      expect(animation.duration).toBe(150);
      expect(animation.easing).toBe("cubic-bezier(0.2, 0, 0.38, 0.9)");
    }
    await expect.poll(() => bodyIsDark(page)).toBe(true);
    await expect.poll(() => page.evaluate('document.documentElement.classList.contains("as-ds-theme-fade")')).toBe(false);
  });
});

test.describe("under prefers-reduced-motion: reduce", () => {
  test.use({ reducedMotion: "reduce" });

  test("a theme choice applies at once, with no view transition", async ({ page }) => {
    await pickDark(page);
    expect(await bodyIsDark(page)).toBe(true);
    expect(await viewTransitions(page)).toEqual([]);
  });

  // Catches the hold resting on the control's script alone: a fade started any other way would play.
  test("the stylesheet holds a theme fade still that starts anyway", async ({ page }) => {
    await openFixtureApp(page, app);
    await page.evaluate(RECORD_VIEW_TRANSITIONS);
    await page.evaluate('document.documentElement.classList.add("as-ds-theme-fade"); document.startViewTransition(() => document.body.classList.add("cds--g100"))');
    await expect.poll(async () => (await viewTransitions(page)).filter((transition) => transition.ready).length).toBe(1);
    const [transition] = await viewTransitions(page);
    expect(transition?.animations.filter((animation) => /\(root\)$/.test(animation.pseudo))).toEqual([]);
  });
});
