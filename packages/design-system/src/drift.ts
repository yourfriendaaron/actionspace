/**
 * `expectNoDrift`: a changed screen compared against its approved
 * screenshot, the prototype's or the last reviewed one. It is Playwright's
 * own `toHaveScreenshot` under pinned options, so a pixel that moved is a
 * failure that names the screen; it builds no comparator of its own.
 *
 * The options are the pixel check's (`test/visual/playwright.config.ts`):
 * animations off and the caret hidden, so a capture mid-transition is not a
 * diff, and no pixel allowance, so a control that moved a few pixels from
 * where the first press landed is caught. It waits for `motionSettled`
 * (`./layout`) before the capture, so a transition still running is waited
 * out rather than frozen mid-way. The baseline lives where the
 * project's `snapshotPathTemplate` puts `<screen>.png`; `--update-snapshots`
 * writes it, deliberately, when the approved look changes.
 *
 * Its own entry point (`@yourfriendaaron/design-system/drift`), so an app's
 * bundle never reaches Playwright; a browser test imports it. The package
 * declares no Playwright peer, since pnpm would resolve one into every
 * member's install, production included: this file loads the
 * `@playwright/test` the test's own package installs.
 */

import { expect } from "@playwright/test";
import type { Locator, Page, PageAssertionsToHaveScreenshotOptions } from "@playwright/test";
import { motionSettled } from "./layout.js";
import { DesignSystemRefusal } from "./refusals.js";

/** The capture and comparison every drift check runs with. */
export const NO_DRIFT_SCREENSHOT = Object.freeze({
  animations: "disabled",
  caret: "hide",
  scale: "css",
  maxDiffPixels: 0,
  threshold: 0.2,
} as const satisfies PageAssertionsToHaveScreenshotOptions);

/** A screen's name: it is the baseline's file name, so lowercase words joined by hyphens. */
const SCREEN_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface NoDriftOptions {
  /** Regions whose content is the data's, not the design's: a date, a generated id. */
  mask?: Locator[];
  /** The whole scrollable page rather than the viewport; a page target only. */
  fullPage?: boolean;
  /**
   * Soft unless false: a soft drift marks the test failed and the test goes
   * on; false throws at the drift, for a test that asserts the failure itself.
   */
  soft?: boolean;
}

function isPage(target: Page | Locator): target is Page {
  return typeof (target as Page).goto === "function";
}

/**
 * Fails the test when `target` renders other than `<screen>.png`, by
 * Playwright's comparison. The failure is soft unless `soft: false`: a
 * drifted screen changes no state, so the test goes on and one run names
 * every screen that drifted.
 */
export async function expectNoDrift(target: Page | Locator, screen: string, options: NoDriftOptions = {}): Promise<void> {
  if (!SCREEN_NAME.test(screen)) {
    throw new DesignSystemRefusal(
      `expectNoDrift names a screen in lowercase words joined by hyphens, which is its baseline's file name. Received ${JSON.stringify(screen)}.`,
    );
  }
  const name = `${screen}.png`;
  await motionSettled(isPage(target) ? target : target.page());
  const mask = options.mask === undefined ? {} : { mask: options.mask };
  const check = options.soft === false ? expect : expect.soft;
  if (isPage(target)) {
    await check(target).toHaveScreenshot(name, { ...NO_DRIFT_SCREENSHOT, ...mask, fullPage: options.fullPage ?? false });
  } else {
    if (options.fullPage !== undefined) {
      throw new DesignSystemRefusal("expectNoDrift takes fullPage on a page only: a locator's capture is the element's own box.");
    }
    await check(target).toHaveScreenshot(name, { ...NO_DRIFT_SCREENSHOT, ...mask });
  }
}
