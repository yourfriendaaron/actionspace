/* eslint-disable actionspace/no-raw-env -- the configuration reads the renderer the run is in from the process */
/**
 * The fixture journeys' Playwright configuration. Each spec file is one serial
 * group of journeys over a stack of its own (`stack-process.ts`): its own
 * listeners on its worker's port block (`constants.ts`) and its own isolated
 * database, so the display, the deploy swap and the rest change no other
 * group's state. The groups run at once, one worker each: the journeys mostly
 * wait on the spec's real-clock spans (a hidden tab's 20 s, a new build's
 * 31 s idle, a display's session polls), which three groups wait out together
 * in the time of the longest instead of one after another. Each group's
 * timing bounds are the spec's deadlines, seconds above what a run takes. No
 * live tier runs on the same database server meanwhile: a change read answers
 * below the oldest open transaction of the whole server
 * (`change-marks.ts` in runtime-pg), so one another run holds delays every
 * screen's update here past its deadline.
 *
 * The journeys hold screens to committed baselines, so the browser is the
 * pinned Playwright image's, the one the design system's visual tier renders
 * in: the root's `scripts/pinned-browser.mjs`, which the package's journey
 * scripts (`test:journeys`, `test:soak`) wrap this run in, serves it and sets
 * WF_VISUAL_IMAGE. Without it
 * the configuration refuses to load, so no baseline is compared or written by
 * a host browser, which draws the same fonts with its own hinting and moves
 * every line of text.
 *
 * `maxDiffPixels: 0`: the pinned image renders a screen byte-identically, so
 * any allowance only absorbs a real change, which repaints hundreds of pixels.
 * `threshold: 0.2` is Playwright's default per-pixel colour distance, stated.
 */

import { defineConfig } from "@playwright/test";
import { APP_BASE } from "./constants.js";

/** One worker per spec file's group: display, deploys and the rest. */
const GROUPS = 3;

const RENDERER = process.env["WF_VISUAL_IMAGE"];
if (RENDERER === undefined) {
  throw new Error(
    "the journeys compare screenshots, so they run in the pinned renderer: pnpm run test:journeys (WF_VISUAL_IMAGE is unset)",
  );
}

const RENDER = {
  animations: "disabled",
  caret: "hide",
  scale: "css",
  maxDiffPixels: 0,
  threshold: 0.2,
} as const;

export default defineConfig({
  testDir: ".",
  testMatch: ["journeys.spec.ts", "display.spec.ts", "deploys.spec.ts", "soak.spec.ts"],
  fullyParallel: false,
  workers: GROUPS,
  forbidOnly: true,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000, toHaveScreenshot: RENDER },
  outputDir: "test-results",
  // One flat directory of `<screen>.png`, as the design system's drift entry expects.
  snapshotPathTemplate: "{testDir}/__screenshots__/{arg}{ext}",
  reporter: [["list"]],
  use: {
    // The worker's own app origin: the config loads in each worker, under its parallel index.
    baseURL: APP_BASE,
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
