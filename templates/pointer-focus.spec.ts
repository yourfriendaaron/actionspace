/**
 * TEMPLATE — a pointer act draws no focus ring and the keyboard draws
 * Carbon's (`contracts/design.md` `DSN-29`). Copy it beside the app's
 * Playwright page specs, wherever they live (`apps/<app>/test/` or a shared
 * visual package), run it under the project whose `baseURL` serves the app's
 * UI with its `/v1` answered, and fill in `SCREENS`, `WIDTHS` and `SWEEP`
 * below, and `LABEL_CLICKS` for a control a person clicks through its label.
 * A spec that checks one control's ring after a real `click()` or `Tab`
 * reads it with `readFocusRing` from the same entry point.
 *
 * Each screen is opened at each width and swept by `expectPointerFocusRings`
 * (`@yourfriendaaron/design-system/layout`): every visible control, text
 * fields aside, is focused as a pointer focuses it and as the keyboard does,
 * and the spec fails when the pointer's focus draws a ring, the keyboard's
 * draws none, or the sweep finds no control. A panel is a part of the screen
 * an act opens (a row's menu, a drawer, a modal, a tab's section): the spec
 * opens it on a freshly loaded screen and sweeps it alone. The design
 * system's stylesheet holds the rule for Carbon's own controls; what this
 * catches is a ring the app paints on `:focus` rather than `:focus-visible`,
 * and a Carbon control the stylesheet does not yet reach.
 *
 * A label click is checked for where focus went before its ring is read:
 * `expectFocusOn` fails unless the control named holds focus and names what
 * does, since a ring read on a control without focus is empty. In Carbon's
 * markup a checkbox's, a radio's and a Toggle's label each focus the control
 * they name; an entry expects `null` where the app's label leaves focus on
 * nothing.
 *
 * It navigates and runs no axe pass, so the conformance check `page-spec-axe`
 * wants it named in `apps.<app>.pageSpecAxe.notOwed`, with the reason that
 * each screen's own spec runs axe.
 */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { expectFocusOn, expectPointerFocusRings, readFocusRing, type FocusRingSweepOptions } from "@yourfriendaaron/design-system/layout";

interface Panel {
  /** How the failure names it. */
  name: string;
  /** The act that opens it, as a person does it. */
  open(page: Page): Promise<void>;
  /** A selector for what opened: the sweep covers it alone. */
  scope: string;
}

interface Screen {
  name: string;
  /** The path under the project's `baseURL`. */
  path: string;
  /** Waits until the screen shows its data, so the sweep is not of a loading state. */
  ready(page: Page): Promise<void>;
  panels?: readonly Panel[];
}

/** FILL IN: every screen of the app, each with the panels an act opens on it. */
const SCREENS: readonly Screen[] = [
  {
    name: "home",
    path: "/",
    ready: async (page) => {
      await expect(page.getByRole("main")).toBeVisible();
    },
    panels: [
      {
        name: "the first row's menu",
        open: async (page) => {
          await page.getByRole("button", { name: /^Actions for / }).first().click();
        },
        scope: "[role=menu]",
      },
    ],
  },
];

interface LabelClick {
  /** How the failure names it. */
  name: string;
  /** The `name` of the screen in `SCREENS` it sits on. */
  screen: string;
  /** The label a person clicks. */
  label(page: Page): Locator;
  /** The control that holds focus after the click, or `null` when nothing does. */
  focus(page: Page): Locator | null;
}

/** FILL IN: every control the app's people click through its label, checkboxes, radios and toggles. */
const LABEL_CLICKS: readonly LabelClick[] = [
  {
    name: "the notifications toggle",
    screen: "home",
    label: (page) => page.locator("label.cds--toggle__label").first(),
    focus: (page) => page.getByRole("switch").first(),
  },
];

/** FILL IN: the widths each screen is swept at; a phone's lays out other controls (contained tabs, a menu for the header). */
const WIDTHS: readonly number[] = [1280, 375];

/** FILL IN: the app's own roving controls at `tabindex="-1"`, when it has any: `{ roving: "[data-row] > button" }`. */
const SWEEP: FocusRingSweepOptions = {};

test.describe("a pointer focus draws no ring, a keyboard focus draws Carbon's (DSN-29)", () => {
  for (const screen of SCREENS) {
    for (const width of WIDTHS) {
      test(`${screen.name} at ${String(width)}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(screen.path);
        await screen.ready(page);
        await expectPointerFocusRings(page, { ...SWEEP, where: `${screen.name} at ${String(width)}` });
        for (const panel of screen.panels ?? []) {
          // Each panel from a fresh screen, so one left open is not in the next one's way.
          await page.goto(screen.path);
          await screen.ready(page);
          await panel.open(page);
          await expectPointerFocusRings(page, { ...SWEEP, scope: panel.scope, where: `${screen.name} at ${String(width)}, ${panel.name}` });
        }
      });
    }
  }
});

test.describe("a label click focuses what it should, with no ring (DSN-29)", () => {
  for (const click of LABEL_CLICKS) {
    test(click.name, async ({ page }) => {
      const screen = SCREENS.find((candidate) => candidate.name === click.screen);
      if (screen === undefined) throw new Error(`LABEL_CLICKS: ${click.name} names no screen "${click.screen}"`);
      await page.goto(screen.path);
      await screen.ready(page);
      await click.label(page).click();
      const focus = click.focus(page);
      await expectFocusOn(page, focus, click.name);
      if (focus !== null) expect(await readFocusRing(page, focus), `DSN-29, ${click.name}: a label click draws a ring`).toMatchObject({ focusVisible: false, ring: [] });
    });
  }
});
