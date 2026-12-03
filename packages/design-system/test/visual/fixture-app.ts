/**
 * A fixture app for a spec whose behaviour needs the package's runtime and
 * stylesheet on a real page that no story holds (a theme change or a
 * navigation through a view transition). The client is built the way an app
 * builds its own (`buildAppUi`: the entry bundled with React, the package's
 * `styles.scss` compiled), into a temporary directory, and served on a routed
 * origin: `/assets/` answers the build's files and every other path the
 * app's page, so a navigation and Back stay on it.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Page } from "@playwright/test";

import { buildAppUi } from "../../src/build/index.js";

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The origin the fixture app is served on; the browser never resolves it, `page.route` answers it. */
export const FIXTURE_ORIGIN = "http://fixture.test";

const TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

/** A built fixture app: its build directory, and `remove` for the spec's `afterAll`. */
export interface FixtureApp {
  outDir: string;
  remove: () => void;
}

/** Builds `entry` (relative to the package, such as `test/visual/fixtures/theme-app.tsx`) as an app's client. */
export async function buildFixtureApp(entry: string): Promise<FixtureApp> {
  const holder = mkdtempSync(join(tmpdir(), "fixture-app-"));
  const outDir = join(holder, "ui");
  await buildAppUi({
    appDir: pathToFileURL(`${PACKAGE}/`),
    entry,
    stylesheet: "test/visual/fixtures/app.scss",
    outDir: pathToFileURL(`${outDir}/`),
    charts: false,
    minify: false,
  });
  return { outDir, remove: () => rmSync(holder, { recursive: true, force: true }) };
}

/** Serves `app` on `FIXTURE_ORIGIN`, opens `path` there and waits until the app rendered into `#root`. */
export async function openFixtureApp(page: Page, app: FixtureApp, path = "/"): Promise<void> {
  const files = readdirSync(app.outDir);
  const script = files.find((file) => /^app\.[0-9a-f]+\.js$/.test(file));
  const sheet = files.find((file) => /^app\.[0-9a-f]+\.css$/.test(file));
  if (script === undefined || sheet === undefined) throw new Error(`the fixture build wrote no entry or stylesheet: ${files.join(", ")}`);
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture</title>' +
    `<link rel="stylesheet" href="/assets/${sheet}"><script type="module" src="/assets/${script}"></script>` +
    '</head><body><div id="root"></div></body></html>';
  await page.route(`${FIXTURE_ORIGIN}/**`, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.startsWith("/assets/")) {
      const file = join(app.outDir, ...pathname.slice("/assets/".length).split("/").map((part) => basename(part)));
      await route.fulfill({ body: readFileSync(file), contentType: TYPES[extname(file)] ?? "application/octet-stream" });
      return;
    }
    await route.fulfill({ body: html, contentType: "text/html" });
  });
  await page.goto(`${FIXTURE_ORIGIN}${path}`);
  await page.waitForSelector("#root > *", { state: "attached" });
  // A string, not a callback, so this file needs no DOM lib in the test project.
  await page.evaluate("document.fonts.ready");
}

/**
 * Wraps `document.startViewTransition` so the page records, for each
 * transition, its types and, once its pseudo-elements exist (`ready`), the
 * view-transition animations running, the computed timing, image size and
 * image fit of the named pseudo-elements, and the new screen's own height.
 * Read with `viewTransitions(page)`.
 */
export const RECORD_VIEW_TRANSITIONS = `(() => {
  window.__viewTransitions = [];
  const start = document.startViewTransition;
  if (typeof start !== "function") return;
  document.startViewTransition = function (arg) {
    const transition = start.call(document, arg);
    const record = { types: arg && typeof arg === "object" && Array.isArray(arg.types) ? [...arg.types] : [], animations: [], ready: false };
    window.__viewTransitions.push(record);
    transition.ready.then(() => {
      record.animations = document.getAnimations()
        .filter((animation) => animation.playState === "running" && animation.effect && typeof animation.effect.pseudoElement === "string" && animation.effect.pseudoElement.startsWith("::view-transition"))
        .map((animation) => {
          const pseudo = animation.effect.pseudoElement;
          const style = getComputedStyle(document.documentElement, pseudo);
          return { pseudo, duration: animation.effect.getTiming().duration, easing: style.animationTimingFunction, blockSize: style.blockSize, objectFit: style.objectFit, objectPosition: style.objectPosition };
        });
      const named = [...document.querySelectorAll("*")].find((element) => getComputedStyle(element).viewTransitionName === "as-ds-route");
      record.screenHeight = named ? named.getBoundingClientRect().height : null;
      record.ready = true;
    }, () => {
      record.ready = true;
    });
    return transition;
  };
})()`;

/** One transition as `RECORD_VIEW_TRANSITIONS` saw it. */
export interface RecordedViewTransition {
  types: string[];
  animations: { pseudo: string; duration: number; easing: string; blockSize: string; objectFit: string; objectPosition: string }[];
  /** The height of the element named `as-ds-route` once the new screen is drawn, or null when none is named. */
  screenHeight: number | null;
  ready: boolean;
}

/** The transitions the page has started since `RECORD_VIEW_TRANSITIONS` ran. */
export async function viewTransitions(page: Page): Promise<RecordedViewTransition[]> {
  return (await page.evaluate("window.__viewTransitions")) as RecordedViewTransition[];
}
