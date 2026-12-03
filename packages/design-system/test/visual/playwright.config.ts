/**
 * The pixel check's configuration. `design-system-runsheet.md` stage 7. It lives
 * under `test/visual/` so `tsconfig.test.json` typechecks it.
 *
 * - Fixed 1280x800 viewport: a capture that inherited the window size would diff.
 * - `maxDiffPixels: 0`: the pinned Playwright image and the self-hosted fonts render
 *   byte-identically, so any pixel allowance absorbs a real change — a control moved
 *   away from its label repaints only a few hundred pixels. `threshold: 0.2` is
 *   Playwright's default per-pixel colour distance, stated. Run it in that image's
 *   browser (`pnpm run test:visual`, through `scripts/pinned-browser.mjs`);
 *   another chromium build or GPU is not a baseline.
 * - Animations and caret off: a mid-transition capture is a flake with no cause.
 * - The loopback server is started here on the free port `pinned-browser.mjs`
 *   passes as `WF_VISUAL_PORT`, so two visual runs on one host never collide.
 * - `reuseExistingServer: false`: a leftover server would serve a stale
 *   `storybook-static`, which is what this check exists to catch.
 * - Every capture is a page on the one static server that shares nothing with
 *   another worker's (a `stories` worker keeps one page across its story
 *   cases, and one that left state behind boots that page afresh),
 *   so the cases of a file run beside each other
 *   (`fullyParallel`), on eight workers: a worker is a browser context in the
 *   one served browser. Eight is what the 16-core CI host carries beside its
 *   other job: with a unit run beside it, four to ten workers take the same
 *   time with no flake, and on a quiet host eight takes two thirds of four's.
 * - Eight projects: `stories` holds every story to its committed baseline
 *   (a story tagged `no-baseline` renders a kept story's markup and has none),
 *   runs axe over it in every configured theme (`DSN-23`), then narrows it to
 *   375 px and fails one that scrolls sideways (`DSN-21`); `phone` holds the
 *   agent label's popover and the app header to a phone; `a11y` runs
 *   `expectNoAxeViolations` on markup no story holds; `motion` proves the stylesheet holds skeletons
 *   still under reduced motion (`DSN-22`), and its `motion-*.spec.ts` files drive a fixture app
 *   (`fixture-app.ts`) through the package's view transitions; `drift` and `layout` prove
 *   `expectNoDrift` and the `./layout` checks fail on the screens they exist
 *   to catch; `focus` sweeps every story's controls and clicks and Tabs to
 *   Carbon's, so a pointer focus draws no ring and a keyboard focus draws
 *   Carbon's (`DSN-29`); `calendar` drags, resizes, creates and steps a week
 *   in the calendar, which happy-dom cannot drive. The drift spec writes its
 *   own baseline each run under the gitignored output, so it adds no tracked
 *   PNG for `visual-baselines.test.ts` to find; `phone` captures nothing.
 */

import { defineConfig } from "@playwright/test";

// A baseline holds only against the pinned image's browser; a host browser
// moves every line of text. `scripts/pinned-browser.mjs` sets the variable.
if (process.env["WF_VISUAL_IMAGE"] === undefined) {
  throw new Error(
    "the pixel check runs in the pinned Playwright image's browser: pnpm run test:visual from the repository root, or pnpm run test:visual:built <spec> there for one spec against the built stories",
  );
}

/** The run's own free loopback port, from `scripts/pinned-browser.mjs`. */
const PORT = Number(process.env["WF_VISUAL_PORT"]);

export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  projects: [
    { name: "stories", testMatch: "stories.spec.ts" },
    // A phone's width and a tall phone's height.
    { name: "phone", testMatch: "phone.spec.ts", use: { viewport: { width: 375, height: 812 } } },
    { name: "a11y", testMatch: "a11y.spec.ts" },
    { name: "motion", testMatch: "motion*.spec.ts" },
    { name: "drift", testMatch: "drift.spec.ts", snapshotPathTemplate: "{testDir}/test-results/drift-baselines/{arg}{ext}" },
    { name: "layout", testMatch: "layout.spec.ts" },
    { name: "focus", testMatch: "focus.spec.ts" },
    { name: "calendar", testMatch: "calendar.spec.ts" },
  ],
  fullyParallel: true,
  workers: 8,
  // Gitignored run output; the baselines live in `baselines/` and `__screenshots__/`.
  outputDir: "test-results",
  reporter: [
    ["list"],
    ["html", { outputFolder: "playwright-report", open: "never" }],
  ],
  // `<story-id>--<theme>.png`, under the package root: `stories.spec.ts` names
  // the directory, `baselines/` for a shipped story and
  // `test/visual/__screenshots__/` for an example page story. Playwright picks
  // the image type from the name's extension; `{arg}` strips it and `{ext}`
  // puts it back.
  snapshotPathTemplate: "{testDir}/../../{arg}{ext}",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
  },
  expect: {
    toHaveScreenshot: {
      animations: "disabled",
      caret: "hide",
      scale: "css",
      maxDiffPixels: 0,
      threshold: 0.2,
    },
  },
  webServer: {
    command: `node static-server.mjs ${PORT}`,
    url: `http://127.0.0.1:${PORT}/index.json`,
    reuseExistingServer: false,
    stdout: "ignore",
  },
});
