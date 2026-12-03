/**
 * `expectNoDrift` over a real Chromium: a screen that renders as its approved
 * screenshot passes, and the same screen with its confirm moved by one pixel,
 * or its label changed, fails. The approved screenshot is captured here with
 * the helper's own options, under the `drift` project's gitignored path, so
 * the comparison is Playwright's and the baseline is never a tracked file.
 */

import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { expect, test } from "@playwright/test";

import { NO_DRIFT_SCREENSHOT, expectNoDrift } from "../../src/drift.js";
import { DesignSystemRefusal } from "../../src/refusals.js";

/** A card with a confirm, laid out by fixed numbers so the only change is the one a case makes. */
const card = (args: { left?: number; label?: string } = {}): string => `<!doctype html>
<html><body style="margin:0;background:#fff;font:16px sans-serif">
  <div id="card" style="position:absolute;left:16px;top:16px;width:320px;height:120px;border:1px solid #8d8d8d">
    <button style="position:absolute;left:${args.left ?? 16}px;top:56px;width:160px;height:48px">${args.label ?? "Confirm delete"}</button>
  </div>
</body></html>`;

/** Writes the approved screenshot of `screen` where `toHaveScreenshot` reads it. */
async function approve(page: import("@playwright/test").Page, screen: string): Promise<void> {
  const path = test.info().snapshotPath(`${screen}.png`, { kind: "screenshot" });
  await mkdir(dirname(path), { recursive: true });
  const { animations, caret, scale } = NO_DRIFT_SCREENSHOT;
  await page.screenshot({ path, animations, caret, scale });
}

test.describe("expectNoDrift", () => {
  test("passes on the approved screen", async ({ page }) => {
    await page.setContent(card());
    await approve(page, "confirm-card");
    await expectNoDrift(page, "confirm-card");
  });

  test("fails when the confirm moves by one pixel", async ({ page }) => {
    await page.setContent(card());
    await approve(page, "confirm-card-moved");
    await page.setContent(card({ left: 17 }));
    await expect(expectNoDrift(page, "confirm-card-moved", { soft: false })).rejects.toThrow(/pixels/);
  });

  test("fails on a changed element, compared by locator", async ({ page }) => {
    await page.setContent(card());
    const target = page.locator("#card");
    const path = test.info().snapshotPath("confirm-card-label.png", { kind: "screenshot" });
    await mkdir(dirname(path), { recursive: true });
    await target.screenshot({ path, animations: NO_DRIFT_SCREENSHOT.animations, caret: NO_DRIFT_SCREENSHOT.caret, scale: NO_DRIFT_SCREENSHOT.scale });
    await expectNoDrift(target, "confirm-card-label");
    await page.setContent(card({ label: "Delete" }));
    await expect(expectNoDrift(page.locator("#card"), "confirm-card-label", { soft: false })).rejects.toThrow(/pixels/);
  });

  test("by default a drift marks the test failed and the test goes on", async ({ page }) => {
    // The drift below is this test's expected failure: Playwright reports it
    // passing only when the test ends failed.
    test.fail();
    await page.setContent(card());
    await approve(page, "confirm-card-soft");
    await page.setContent(card({ left: 17 }));
    await expectNoDrift(page, "confirm-card-soft");
    // Reached only because the drift did not throw; it is recorded instead.
    expect(test.info().errors.map((error) => error.message ?? "").join("\n")).toMatch(/pixels/);
  });

  test("refuses a screen name that is not a file-safe baseline name", async ({ page }) => {
    await expect(expectNoDrift(page, "Confirm Card")).rejects.toThrow(DesignSystemRefusal);
    await expect(expectNoDrift(page, "../escape")).rejects.toThrow(DesignSystemRefusal);
  });
});
