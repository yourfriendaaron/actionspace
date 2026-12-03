/**
 * TEMPLATE — every screen passes axe in every theme (`DSN-23`) and fits 320 to 1280 wide (`DSN-21`, checked wider).
 * Copy it beside the app's page specs, run it under the project whose `baseURL` serves the fixture stack with a
 * viewport fixed, and fill in `SCREENS`, each with its panels and menus. Screenshots land in `test-results/sweep/` for reading; no baseline is compared.
 * An overlay is the buttons pressed in turn to open it, at the widths that show them (a button that moves into a menu
 * below a breakpoint is two overlays). Each opens on a fresh load, never closed with Escape, which an open tooltip takes first.
 */
import { test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { expectNoAxeViolations, expectNoSideScroll, motionSettled } from "@yourfriendaaron/design-system/layout";

const SWEEP_WIDTHS: readonly number[] = [320, 375, 768, 1280];
type Overlay = { name: string; press: readonly string[]; widths: readonly number[] };

/** FILL IN: every screen of the app, by its path under the project's `baseURL`, and each overlay its buttons open. */
const SCREENS: readonly { name: string; path: string; overlays?: readonly Overlay[] }[] = [{ name: "home", path: "/" }];

for (const { name, path, overlays = [] } of SCREENS) {
  // Each load is fresh: a layout that reflows only after a resize debounce reads wider resized in place.
  const load = async (page: Page, width: number, overlay?: Overlay): Promise<void> => {
    await page.setViewportSize({ width, height: page.viewportSize()?.height ?? 900 });
    await page.goto(path);
    await motionSettled(page);
    for (const button of overlay?.press ?? []) {
      await page.getByRole("button", { name: button, exact: true }).filter({ visible: true }).first().click();
      await motionSettled(page);
    }
  };
  test(`${name} passes axe and fits each width (DSN-21, DSN-23)`, async ({ page }) => {
    for (const width of SWEEP_WIDTHS) {
      for (const overlay of [undefined, ...overlays.filter((one) => one.widths.includes(width))]) {
        await load(page, width, overlay);
        const shot = overlay ? `${name}-${overlay.name}` : name;
        await page.screenshot({ path: `test-results/sweep/${shot}-${String(width)}.png`, fullPage: true });
        await expectNoSideScroll(page, { widths: [width] });
      }
    }
    await load(page, 1280);
    await expectNoAxeViolations(page);
    for (const overlay of overlays) {
      await load(page, Math.max(...overlay.widths), overlay);
      await expectNoAxeViolations(page);
    }
  });
}
