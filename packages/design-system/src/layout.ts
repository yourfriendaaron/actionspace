/**
 * The layout checks a page spec runs beside `expectNoDrift`: the phone
 * widths (`DSN-21`), a layer inside the viewport, no layout shift and still
 * motion (`DSN-22`), axe at WCAG 2.1 AA in every theme (`DSN-23`), and a
 * focus ring for the keyboard and none for a pointer (`DSN-29`).
 *
 * - `motionSettled` waits until the fonts are loaded, no element is marked
 *   `data-awaiting-fonts` (a `MetricChart` drawn before they loaded, until
 *   it is drawn again with them) and every finite animation and transition
 *   has finished, then two frames more, so a measure or a capture never
 *   lands mid-transition or on a layout measured in the fallback font. An
 *   infinite animation (a skeleton's shimmer) never finishes and is not
 *   waited on, nor is a scroll-driven one (`animation-timeline: scroll()` or
 *   `view()`), which moves only as its scroller scrolls. Every check here
 *   calls it first, and so does `expectNoDrift`; a spec never sleeps
 *   instead. `{ untilLoaded: true }` also waits until no
 *   Carbon skeleton is visible (an element with a `cds--` class naming
 *   `skeleton`, shimmering or not under reduced motion), so a sweep never
 *   reads a screen still loading as settled; a hidden one, such as a closed
 *   header search's, does not hold it. It is a spec's choice, since a story
 *   or spec of a loading state shows a skeleton that never leaves.
 * - `expectNoSideScroll` resizes the page to each width (320 and 375 by
 *   default), fails when the document scrolls sideways, names the elements
 *   that stick out past the edge, and restores the size it found. An element
 *   is named when the page still scrolls with its siblings taken out of the
 *   layout and none of its own children scrolls it alone: a row too wide for
 *   the phone, not the section it stretched or the sibling stretched with it.
 * - `expectInViewport` fails when an element's box crosses an edge of the
 *   viewport: a popover, a menu or a toast that runs off a phone.
 * - `expectNoLayoutShift` sums the browser's layout-shift scores while an
 *   action runs and the page settles, input-driven shifts included, and fails
 *   above the budget (0 unless given). Chromium reports layout shifts; another
 *   engine is refused rather than passed.
 * - `expectNoAxeViolations` runs the package's own axe-core at WCAG 2.1 AA in
 *   each theme. A theme is applied by swapping Carbon's theme class on the
 *   `DesignSystemProvider` root (`.as-ds-root`), unless the spec passes its
 *   own `applyTheme` (a story reloads with its theme global).
 * - `expectPointerFocusRings` focuses each visible control, text fields
 *   aside, as a pointer does and as the keyboard does, and fails when the
 *   pointer's focus draws a ring or the keyboard's draws none (`DSN-29`);
 *   `sweepFocusRings` returns what it read, for a spec that asserts its own.
 * - `readFocusRing` reads one control as a real act left it: after a
 *   `click()` or a `Tab`, whether it holds focus, whether `:focus-visible`
 *   matched and the ring paint the focus adds. It reads the focused element
 *   unless handed a locator, and spends one blur and focus pair to measure
 *   the control at rest.
 * - `expectFocusOn` fails unless the control a spec names holds focus after
 *   an act, and names what holds it instead. A ring read on a control that
 *   does not hold focus is empty, so a label click is checked here for
 *   where focus went before `readFocusRing` reads its ring.
 *
 * The functions handed to the page run in the browser and are typed by the
 * few members they read (`Browser` below), not the DOM library, which the
 * test project that also checks this file does not load.
 *
 * Its own entry point (`@yourfriendaaron/design-system/layout`), like
 * `./drift`, so an app's bundle never reaches Playwright or axe; the
 * `@playwright/test` it loads is the one the test's own package installs.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { FOCUS_RING_PROBE } from "./focus-ring-probe.js";
import { DesignSystemRefusal } from "./refusals.js";
import { awaitsAnimation } from "./settling.js";
import { CARBON_THEMES } from "./theme-config.js";

/** The phone widths every screen fits (`DSN-21`). */
export const PHONE_WIDTHS = Object.freeze([320, 375] as const);

/** axe's tags for WCAG 2.1 at levels A and AA (`DSN-23`). */
export const WCAG_21_AA = Object.freeze(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] as const);

/** A sub-pixel the browser rounds a box to is not an overflow. */
const EDGE_TOLERANCE_PX = 0.5;

/** How many sticking-out elements a side-scroll failure names. */
const OFFENDERS_NAMED = 5;

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface BrowserElement {
  id: string;
  tagName: string;
  classList: Iterable<string> & { add(name: string): void; remove(name: string): void };
  parentElement: BrowserElement | null;
  children: ArrayLike<BrowserElement>;
  scrollWidth: number;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getBoundingClientRect(): Box;
}

interface BrowserRoot {
  clientWidth: number;
  clientHeight: number;
  scrollWidth: number;
}

interface LayoutShiftEntry {
  value: number;
  sources?: readonly { node?: Partial<BrowserElement> | null }[];
}

interface ShiftObserver {
  observe(options: { type: string }): void;
  takeRecords(): LayoutShiftEntry[];
  disconnect(): void;
}

/** The members of the page's globals these checks read. */
interface Browser {
  document: {
    fonts: { status: string };
    getAnimations(): {
      playState: string;
      pending: boolean;
      timeline: object | null;
      effect: { getComputedTiming(): { endTime?: number | string } } | null;
    }[];
    scrollingElement: BrowserRoot | null;
    documentElement: BrowserRoot;
    body: BrowserElement & { querySelectorAll(selector: string): Iterable<BrowserElement> };
    querySelector(selector: string): BrowserElement | null;
    querySelectorAll(selector: string): Iterable<{ classList: Iterable<string>; checkVisibility(options: object): boolean }>;
  };
  requestAnimationFrame(run: () => void): number;
  DocumentTimeline: abstract new () => object;
  getComputedStyle(element: BrowserElement): { overflowX: string };
  setTimeout(run: () => void, ms: number): number;
  PerformanceObserver: {
    supportedEntryTypes: readonly string[];
    new (report: (list: { getEntries(): LayoutShiftEntry[] }) => void): ShiftObserver;
  };
  axe?: {
    version?: string;
    run(context: object, options: object): Promise<{
      violations: { id: string; impact?: string | null; help: string; nodes: { target: unknown[] }[] }[];
    }>;
  };
  [key: string]: unknown;
}

export interface MotionSettledOptions {
  /** Also wait until no Carbon skeleton is visible: the screen has loaded. Off unless given. */
  untilLoaded?: boolean;
}

/** Waits until fonts are loaded, nothing awaits them and every finite animation has finished, then two frames. */
export async function motionSettled(page: Page, options: MotionSettledOptions = {}): Promise<void> {
  const settled = (untilLoaded: boolean, awaits: typeof awaitsAnimation): boolean => {
    const { document, DocumentTimeline } = globalThis as unknown as Browser;
    if (document.fonts.status !== "loaded") return false;
    if (document.querySelector("[data-awaiting-fonts]") !== null) return false;
    if (untilLoaded) {
      for (const element of document.querySelectorAll('[class*="skeleton"]')) {
        const carbon = [...element.classList].some((name) => name.startsWith("cds--") && name.includes("skeleton"));
        if (carbon && element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
      }
    }
    return !document.getAnimations().some((animation) => awaits(animation, DocumentTimeline));
  };
  // The predicate `usePresence` waits on, sent as source: a page function reads nothing from this module.
  // It goes as a function: a string predicate throws EvalError on a page whose policy has no
  // 'unsafe-eval' (the kernel's pages, `script-src 'self'`), and a function predicate does not.
  const predicate = new Function(`return (${settled.toString()})(${String(options.untilLoaded === true)}, ${awaitsAnimation.toString()});`) as () => boolean;
  await page.waitForFunction(predicate);
  await page.evaluate(() => {
    const browser = globalThis as unknown as Browser;
    return new Promise<void>((resolve) => browser.requestAnimationFrame(() => browser.requestAnimationFrame(() => resolve())));
  });
}

export interface NoSideScrollOptions {
  /** The widths to fit, in CSS pixels; `PHONE_WIDTHS` unless given. */
  widths?: readonly number[];
}

interface SideScroll {
  width: number;
  overflow: number;
  offenders: string[];
}

/** Fails when the page scrolls sideways at any of `widths`; restores the viewport it found. */
export async function expectNoSideScroll(page: Page, options: NoSideScrollOptions = {}): Promise<void> {
  const widths = options.widths ?? PHONE_WIDTHS;
  if (widths.length === 0 || widths.some((width) => !Number.isInteger(width) || width <= 0)) {
    throw new DesignSystemRefusal(
      `expectNoSideScroll takes a non-empty list of positive whole widths in CSS pixels. Received ${JSON.stringify(widths)}.`,
    );
  }
  const found = page.viewportSize();
  if (found === null) {
    throw new DesignSystemRefusal(
      "expectNoSideScroll resizes the viewport, and this page has none fixed (`viewport: null`): give the project a viewport.",
    );
  }
  const failures: SideScroll[] = [];
  try {
    for (const width of widths) {
      await page.setViewportSize({ width, height: found.height });
      await motionSettled(page);
      const result = await page.evaluate(
        ([tolerance, named]) => {
          const browser = globalThis as unknown as Browser;
          const { document } = browser;
          const root = document.scrollingElement ?? document.documentElement;
          const edge = root.clientWidth;
          const overflow = root.scrollWidth - edge;
          if (overflow <= 0) return null;
          const describe = (element: BrowserElement): string => {
            const id = element.id === "" ? "" : `#${element.id}`;
            const classes = [...element.classList].slice(0, 3).map((name) => `.${name}`).join("");
            const hook = element.getAttribute("data-cf");
            return `${element.tagName.toLowerCase()}${id}${classes}${hook === null ? "" : `[data-cf="${hook}"]`}`;
          };
          const clips = (element: BrowserElement): boolean => browser.getComputedStyle(element).overflowX !== "visible";
          // How far right an element reaches: its box, and the content past it unless it clips that content.
          const past = (element: BrowserElement): boolean => {
            const box = element.getBoundingClientRect();
            const reach = clips(element) ? box.right : Math.max(box.right, box.left + element.scrollWidth);
            return reach > edge + tolerance;
          };
          const overflows = (): boolean => root.scrollWidth - edge > tolerance;
          // A child is a cause when the page still scrolls with every sibling taken
          // out of the layout; the deepest such element, whose children do not
          // scroll the page on their own, is what sticks out. A stretched ancestor
          // or sibling is past the edge too, but taking it alone fits, so it is
          // never named. Each inline style is put back as it was found.
          const causes = (element: BrowserElement): BrowserElement[] => {
            if (clips(element)) return [element];
            const children = Array.from(element.children);
            const found: BrowserElement[] = [];
            for (const child of children.filter(past)) {
              const others = children
                .filter((other) => other !== child)
                .map((other) => ({ other, style: other.getAttribute("style") }));
              try {
                // Through the attribute alone: a CSSOM write syncs to the attribute lazily, after a removal.
                for (const { other, style } of others) other.setAttribute("style", `${style ?? ""};display:none !important`);
                if (overflows()) found.push(...causes(child));
              } finally {
                for (const { other, style } of others) {
                  if (style === null) other.removeAttribute("style");
                  else other.setAttribute("style", style);
                }
              }
            }
            return found.length === 0 ? [element] : found;
          };
          const offenders = causes(document.body).slice(0, named).map(describe);
          return { overflow, offenders };
        },
        [EDGE_TOLERANCE_PX, OFFENDERS_NAMED] as const,
      );
      if (result !== null) failures.push({ width, ...result });
    }
  } finally {
    await page.setViewportSize(found);
  }
  expect(
    failures,
    "DSN-21: the page scrolls sideways; each entry names the width, the pixels past the edge and what sticks out",
  ).toEqual([]);
}

/** Fails when `target`'s box crosses an edge of the viewport, or it renders no box. */
export async function expectInViewport(target: Locator): Promise<void> {
  await expect(target, "expectInViewport measures a rendered element").toBeVisible();
  await motionSettled(target.page());
  const crossed = await target.evaluate((element, tolerance) => {
    const { document } = globalThis as unknown as Browser;
    const box = (element as unknown as BrowserElement).getBoundingClientRect();
    const root = document.documentElement;
    const edges: Record<string, number> = {
      left: -box.left,
      top: -box.top,
      right: box.right - root.clientWidth,
      bottom: box.bottom - root.clientHeight,
    };
    return Object.entries(edges)
      .filter(([, past]) => past > tolerance)
      .map(([edge, past]) => `${edge} by ${past.toFixed(1)}px`);
  }, EDGE_TOLERANCE_PX);
  expect(crossed, "DSN-21: the element runs past the viewport's edge").toEqual([]);
}

/** The page-side record of the shifts an observer saw. */
interface ShiftRecord {
  total: number;
  sources: string[];
}

/** The window property the observer reports into while an action runs. */
const SHIFT_KEY = "__asDesignSystemLayoutShift";

/**
 * Fails when the layout shifts by more than `budget` (a layout-shift score,
 * 0 unless given) while `action` runs and the page settles. The action stays
 * on the page: a navigation discards what was observed and is refused.
 */
export async function expectNoLayoutShift(page: Page, action: () => Promise<void>, budget = 0): Promise<void> {
  if (!Number.isFinite(budget) || budget < 0) {
    throw new DesignSystemRefusal(`expectNoLayoutShift takes a budget of 0 or more. Received ${JSON.stringify(budget)}.`);
  }
  // The page as it stands must have painted: a change that lands before the
  // first frame moves nothing the browser has shown, and no shift is scored.
  await motionSettled(page);
  const observable = await page.evaluate((key) => {
    const browser = globalThis as unknown as Browser;
    if (!browser.PerformanceObserver.supportedEntryTypes.includes("layout-shift")) return false;
    const record: ShiftRecord = { total: 0, sources: [] };
    const take = (entries: readonly LayoutShiftEntry[]): void => {
      for (const entry of entries) {
        record.total += entry.value;
        for (const { node } of entry.sources ?? []) {
          if (typeof node?.tagName !== "string") continue;
          record.sources.push(`${node.tagName.toLowerCase()}${node.id === undefined || node.id === "" ? "" : `#${node.id}`}`);
        }
      }
    };
    const observer = new browser.PerformanceObserver((list) => take(list.getEntries()));
    observer.observe({ type: "layout-shift" });
    browser[key] = (): ShiftRecord => {
      take(observer.takeRecords());
      observer.disconnect();
      return record;
    };
    return true;
  }, SHIFT_KEY);
  if (!observable) {
    throw new DesignSystemRefusal(
      "expectNoLayoutShift reads the browser's layout-shift entries, which only Chromium reports: run it in a Chromium project.",
    );
  }
  await action();
  await motionSettled(page);
  const seen = await page.evaluate((key) => {
    const finish = (globalThis as unknown as Browser)[key];
    return typeof finish === "function" ? (finish as () => ShiftRecord)() : null;
  }, SHIFT_KEY);
  if (seen === null) {
    throw new DesignSystemRefusal(
      "expectNoLayoutShift observes one document, and the action navigated away from it: measure a change made in place.",
    );
  }
  expect(
    seen.total,
    `DSN-22: the layout shifted by ${seen.total.toFixed(4)} (budget ${String(budget)}); shifted: ${[...new Set(seen.sources)].join(", ") || "unattributed"}`,
  ).toBeLessThanOrEqual(budget);
}

export interface NoAxeViolationsOptions {
  /** The themes to check; every Carbon theme unless given. */
  themes?: readonly string[];
  /**
   * Puts the page in `theme`. Absent, Carbon's theme class on the
   * `DesignSystemProvider` root (`.as-ds-root`) is swapped in place.
   */
  applyTheme?: (theme: string) => Promise<void>;
  /** CSS selectors axe leaves out: a harness's own chrome, never the screen's content. */
  exclude?: readonly string[];
}

/** One violation as a failure reads it. */
export interface AxeViolation {
  theme: string;
  id: string;
  impact: string | null;
  help: string;
  targets: string[];
}

/** The package's axe-core, loaded into the page from this package's own dependency. */
function axeEngine(): { source: string; version: string } {
  const require = createRequire(import.meta.url);
  const { version } = require("axe-core/package.json") as { version: string };
  return { source: readFileSync(require.resolve("axe-core/axe.min.js"), "utf8"), version };
}

/** Swaps Carbon's theme class on the provider root; a page with no root is refused. */
async function swapThemeClass(page: Page, theme: string): Promise<void> {
  const swapped = await page.evaluate(
    ([next, themes]) => {
      const root = (globalThis as unknown as Browser).document.querySelector(".as-ds-root");
      if (root === null) return false;
      for (const name of themes) root.classList.remove(`cds--${name}`);
      root.classList.add(`cds--${next}`);
      return true;
    },
    [theme, CARBON_THEMES] as const,
  );
  if (!swapped) {
    throw new DesignSystemRefusal(
      "expectNoAxeViolations applies a theme on the DesignSystemProvider root (.as-ds-root), and this page renders none: pass applyTheme.",
    );
  }
}

/** Fails on any WCAG 2.1 AA violation axe finds in any of the themes. */
export async function expectNoAxeViolations(page: Page, options: NoAxeViolationsOptions = {}): Promise<void> {
  const themes = options.themes ?? CARBON_THEMES;
  if (themes.length === 0) {
    throw new DesignSystemRefusal("expectNoAxeViolations checks at least one theme (DSN-23: every theme).");
  }
  const engine = axeEngine();
  const violations: AxeViolation[] = [];
  for (const theme of themes) {
    if (options.applyTheme === undefined) await swapThemeClass(page, theme);
    else await options.applyTheme(theme);
    await motionSettled(page);
    // This package's engine, not one a workbench addon left on the window.
    const loaded = await page.evaluate(() => (globalThis as unknown as Browser).axe?.version);
    // Evaluated, not added as a script tag: an app's `script-src 'self'` refuses an inline tag.
    if (loaded !== engine.version) await page.evaluate(engine.source);
    const found = await page.evaluate(
      async ([tags, exclude]) => {
        const browser = globalThis as unknown as Browser;
        const axe = browser.axe;
        if (axe === undefined) throw new Error("axe-core did not load into the page");
        // A workbench addon may be running its own pass; axe refuses a second
        // run until it ends, so this waits for it, for at most five seconds.
        for (let attempt = 0; ; attempt++) {
          try {
            const result = await axe.run(
              { exclude: exclude.map((selector) => [selector]) },
              { runOnly: { type: "tag", values: tags } },
            );
            return result.violations.map((violation) => ({
              id: violation.id,
              impact: violation.impact ?? null,
              help: violation.help,
              targets: violation.nodes.map((node) => node.target.map(String).join(" ")),
            }));
          } catch (error) {
            if (attempt >= 50 || !String((error as { message?: unknown } | undefined)?.message).includes("already running")) throw error;
            await new Promise<void>((resolve) => browser.setTimeout(resolve, 100));
          }
        }
      },
      [[...WCAG_21_AA], [...(options.exclude ?? [])]] as const,
    );
    violations.push(...found.map((violation) => ({ theme, ...violation })));
  }
  expect(violations, "DSN-23: axe found WCAG 2.1 AA violations").toEqual([]);
}

export interface FocusRingSweepOptions {
  /** A selector for the part of the page to sweep: an open menu, a drawer, a panel. The whole document unless given. */
  scope?: string;
  /** A selector for the app's own roving controls at `tabindex="-1"` (a row the arrow keys reach), swept beside the menu items, tabs, options and radios. */
  roving?: string;
}

/** One swept control: whether `:focus-visible` matched, and the ring paint each focus added over the control at rest. */
export interface FocusRingReport {
  control: string;
  pointerVisible: boolean;
  keyboardVisible: boolean;
  pointer: string[];
  keyboard: string[];
}

/**
 * Focuses each visible control under `scope` as a pointer does and as the
 * keyboard does, and reports the ring paint each added (`FOCUS_RING_PROBE`).
 * Text fields are not swept: they keep their ring however they are reached.
 */
export async function sweepFocusRings(page: Page, options: FocusRingSweepOptions = {}): Promise<FocusRingReport[]> {
  await motionSettled(page);
  // Evaluated, not added as a script tag: an app's `script-src 'self'` refuses an inline tag.
  await page.evaluate(FOCUS_RING_PROBE);
  const swept = (await page.evaluate(
    `window.__asFocusSweep(${JSON.stringify(options.scope ?? null)}, ${JSON.stringify(options.roving ?? null)})`,
  )) as FocusRingReport[] | null;
  if (swept === null) {
    throw new DesignSystemRefusal(`sweepFocusRings found nothing for the scope ${JSON.stringify(options.scope)}: open the part it names first.`);
  }
  return swept;
}

/**
 * Fails when a pointer focus draws a ring on any swept control, when a
 * keyboard focus draws none, or when the sweep finds no control at all, so a
 * screen that has not rendered is not a pass (`DSN-29`).
 */
export async function expectPointerFocusRings(page: Page, options: FocusRingSweepOptions & { where?: string } = {}): Promise<void> {
  const swept = await sweepFocusRings(page, options);
  const where = options.where ?? options.scope ?? page.url();
  expect(swept.length, `DSN-29, ${where}: controls swept`).toBeGreaterThan(0);
  expect(
    swept.filter((s) => s.pointerVisible || s.pointer.length > 0),
    `DSN-29, ${where}: a pointer focus draws a ring`,
  ).toEqual([]);
  expect(
    swept.filter((s) => !s.keyboardVisible || s.keyboard.length === 0),
    `DSN-29, ${where}: a keyboard focus draws no ring`,
  ).toEqual([]);
}

/** One control as focus left it (`readFocusRing`). */
export interface FocusRingReading {
  /** The control, named as `sweepFocusRings` names one: tag, role, classes and label. */
  control: string;
  /** Whether it holds focus. A control that does not reads no ring. */
  focused: boolean;
  /** Whether `:focus-visible` matched. */
  focusVisible: boolean;
  /** The ring paint the focus adds over the control at rest. */
  ring: string[];
}

/**
 * Reads the ring on `target`, or on the focused element when none is given,
 * as the last real act (a `click()`, a `Tab`) left it (`FOCUS_RING_PROBE`).
 * The control at rest is read by blurring it, and it is focused again with
 * the same `:focus-visible`, so its blur and focus handlers each run once.
 * Refuses when no target is given and nothing holds focus, or the target is
 * the body.
 */
export async function readFocusRing(page: Page, target?: Locator): Promise<FocusRingReading> {
  await motionSettled(page);
  await page.evaluate(FOCUS_RING_PROBE);
  const read =
    target === undefined
      ? ((await page.evaluate("window.__asFocusRead(document.activeElement)")) as FocusRingReading | null)
      : await target.evaluate(
          (element) => (globalThis as unknown as { __asFocusRead(el: unknown): FocusRingReading | null }).__asFocusRead(element),
        );
  if (read === null) {
    throw new DesignSystemRefusal("readFocusRing found no control: nothing holds focus, or the locator names the body. Act on a control first, or pass its locator.");
  }
  return read;
}

/**
 * Fails unless `expected` holds focus as the last real act (a `click()`, a
 * `Tab`) left it, naming the control that holds focus instead, or "nothing"
 * when focus is on the body. `null` expects focus on nothing: what a click on
 * a label whose control takes no focus leaves. Moves no focus, so
 * `readFocusRing` reads the same control after it (`DSN-29`).
 */
export async function expectFocusOn(page: Page, expected: Locator | null, where?: string): Promise<void> {
  await motionSettled(page);
  await page.evaluate(FOCUS_RING_PROBE);
  const holder = (await page.evaluate("window.__asFocusHolder()")) as string | null;
  const at = where === undefined ? "DSN-29" : `DSN-29, ${where}`;
  if (expected === null) {
    expect(holder, `${at}: focus is on ${holder ?? "nothing"}, not on nothing`).toBeNull();
    return;
  }
  const target = await expected.evaluate(
    (element) => (globalThis as unknown as { __asFocusOn(el: unknown): { control: string; focused: boolean } }).__asFocusOn(element),
  );
  expect(target.focused, `${at}: focus is on ${holder ?? "nothing"}, not on ${target.control}`).toBe(true);
}
