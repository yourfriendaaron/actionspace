/**
 * A pointer act draws no focus ring and the keyboard draws Carbon's
 * (`DSN-29`), on the built stories, so the stylesheet is the one an app ships
 * (`styles.scss`, which uses `_pointer-focus.scss`). Every story's controls
 * are swept by `sweepFocusRings` in `stories.spec.ts`, on the page its
 * product-theme screenshot opened. A real mouse
 * click and the keyboard follow on Carbon's Button, Checkbox, RadioButton and
 * Toggle, set into a story's frame in Carbon's own markup, because
 * `focus()`'s `focusVisible` option is the sweep's stand-in for the two acts.
 * `readFocusRing` reads the same controls after a real click and a real Tab,
 * as an app's spec does. Without the partial, both halves fail. On a touch
 * screen whose other input hovers, a tap leaves every Button kind drawn at
 * rest, while a mouse hover keeps Carbon's hover fill.
 */

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { designSystemConfig } from "../../src/config.js";
import { FOCUS_RING_PROBE } from "../../src/focus-ring-probe.js";
import { expectFocusOn, readFocusRing } from "../../src/layout.js";
import { STORY_IDS, openStory } from "./story-index.js";

/** The decorator's theme root, so the controls read the theme's tokens as an app's do. */
const THEME_ROOT = "#storybook-root .as-ds-root";

/** One of each control whose ring Carbon paints off the control itself or as a box-shadow, in Carbon's own markup. */
const CONTROLS = `
  <button type="button" class="cds--btn cds--btn--primary" id="probe-button">Save</button>
  <div class="cds--checkbox-wrapper">
    <input type="checkbox" class="cds--checkbox" id="probe-checkbox">
    <label for="probe-checkbox" class="cds--checkbox-label"><span class="cds--checkbox-label-text">Pick</span></label>
  </div>
  <div class="cds--radio-button-wrapper">
    <input type="radio" class="cds--radio-button" id="probe-radio" name="probe">
    <label for="probe-radio" class="cds--radio-button__label"><span class="cds--radio-button__appearance"></span><span>Choose</span></label>
  </div>
  <div class="cds--toggle">
    <button type="button" role="switch" aria-checked="false" class="cds--toggle__button" id="probe-toggle"></button>
    <label for="probe-toggle" class="cds--toggle__label"><div class="cds--toggle__appearance"><div class="cds--toggle__switch"></div></div></label>
  </div>
  <button type="button" class="cds--btn cds--btn--tertiary" id="probe-tertiary">Open</button>
  <button type="button" class="cds--btn cds--btn--danger--tertiary" id="probe-danger-tertiary">Remove</button>
  <button type="button" class="cds--btn cds--btn--secondary" id="probe-secondary">Back</button>
  <button type="button" class="cds--btn cds--btn--ghost" id="probe-ghost">Edit</button>
  <button type="button" class="cds--btn cds--btn--danger" id="probe-danger">Delete</button>
  <button type="button" class="cds--btn cds--btn--danger--ghost" id="probe-danger-ghost">Discard</button>
  <button type="button" class="cds--btn cds--btn--ghost cds--btn--icon-only cds--btn--selected" id="probe-ghost-selected" aria-label="Pinned" aria-pressed="true">P</button>
  <button type="button" class="cds--btn cds--btn--ghost" id="probe-ghost-disabled" disabled>Locked</button>
  <input type="text" class="cds--text-input" id="probe-field" aria-label="Note">
`;

/** Every Button kind whose hover changes its paint, with the Carbon token its hover fills with. */
const HOVER_KINDS = [
  { id: "probe-button", hover: "button-primary-hover" },
  { id: "probe-secondary", hover: "button-secondary-hover" },
  { id: "probe-tertiary", hover: "button-tertiary-hover" },
  { id: "probe-ghost", hover: "background-hover" },
  { id: "probe-danger", hover: "button-danger-hover" },
  { id: "probe-danger-tertiary", hover: "button-danger-hover" },
  { id: "probe-danger-ghost", hover: "button-danger-hover" },
] as const;

/** Opens a story, sets the controls into its frame, and installs the probe. */
async function controlsPage(page: Page): Promise<void> {
  const first = STORY_IDS[0];
  if (first === undefined) throw new Error("the workbench built no story to load the stylesheet");
  await openStory(page, first, designSystemConfig.productTheme);
  await page.evaluate(`(() => {
    const host = document.createElement("div");
    host.id = "focus-probe";
    host.className = "cds--form-item";
    host.innerHTML = ${JSON.stringify(CONTROLS)};
    document.querySelector(${JSON.stringify(THEME_ROOT)}).append(host);
    const still = new CSSStyleSheet();
    still.replaceSync("*, *::before, *::after { transition: none !important; animation: none !important; }");
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, still];
  })()`);
  await page.evaluate(FOCUS_RING_PROBE);
}

/** The ring paint on whatever holds focus, with the focused element's id. */
async function ringOnActive(page: Page): Promise<{ id: string; ring: string[] }> {
  return (await page.evaluate(`({ id: document.activeElement.id, ring: window.__asFocusRing(document.activeElement) })`)) as {
    id: string;
    ring: string[];
  };
}

const AWAY_AND_BACK = ["Tab", "Shift+Tab"] as const;

for (const { id, clickOn, keys } of [
  { id: "probe-button", clickOn: "#probe-button", keys: AWAY_AND_BACK },
  { id: "probe-checkbox", clickOn: "label[for=probe-checkbox]", keys: AWAY_AND_BACK },
  { id: "probe-radio", clickOn: "label[for=probe-radio]", keys: AWAY_AND_BACK },
  // Toggle's button sits under its label, so the pointer's target is the label's track; the switch is the last control.
  { id: "probe-toggle", clickOn: "label[for=probe-toggle]", keys: ["Shift+Tab", "Tab"] as const },
]) {
  test(`${id}: a mouse click draws no ring, and the keyboard draws one`, async ({ page }) => {
    await controlsPage(page);
    const ringOf = async (): Promise<string[]> =>
      (await page.evaluate(`window.__asFocusRing(document.getElementById(${JSON.stringify(id)}))`)) as string[];
    // At rest, its paint is what a focus must not add to.
    const rest = await ringOf();
    await page.locator(clickOn).click();
    // A click on a label focuses its input; on Toggle's label it presses the switch, focused or not.
    expect((await ringOf()).filter((paint) => !rest.includes(paint) && !paint.includes(" border-"))).toEqual([]);

    await page.locator(`#${id}`).focus();
    for (const key of keys) await page.keyboard.press(key);
    const tabbed = await ringOnActive(page);
    expect(tabbed.id).toBe(id);
    expect(tabbed.ring.some((paint) => !rest.includes(paint) && (paint.includes("outline") || paint.includes("box-shadow")))).toBe(true);
  });
}

/** A control's border, fill and text colour as drawn now. */
async function paintOf(page: Page, id: string): Promise<{ border: string; background: string; color: string }> {
  return (await page.evaluate(`(() => {
    const s = getComputedStyle(document.getElementById(${JSON.stringify(id)}));
    return { border: s.borderTopColor, background: s.backgroundColor, color: s.color };
  })()`)) as { border: string; background: string; color: string };
}

/** A Carbon colour token as the theme resolves it, in the form `getComputedStyle` reads a fill. */
async function tokenColor(page: Page, token: string): Promise<string> {
  const colour = (await page.evaluate(`(() => {
    const host = document.getElementById("focus-probe");
    const value = getComputedStyle(host).getPropertyValue("--cds-${token}").trim();
    if (value === "") return "";
    const swatch = document.createElement("div");
    swatch.style.backgroundColor = value;
    host.append(swatch);
    const colour = getComputedStyle(swatch).backgroundColor;
    swatch.remove();
    return colour;
  })()`)) as string;
  if (colour === "") throw new Error(`the theme sets no --cds-${token}`);
  return colour;
}

for (const { id, hover } of HOVER_KINDS) {
  test(`${id}: a mouse hover draws Carbon's hover fill`, async ({ page }) => {
    await controlsPage(page);
    const fill = await tokenColor(page, hover);
    expect((await paintOf(page, id)).background).not.toBe(fill);
    await page.locator(`#${id}`).hover();
    expect((await paintOf(page, id)).background).toBe(fill);
  });
}

// The bug: the pointer reset cleared every button's border, and a tertiary
// button's border is its resting look, while Carbon's focus fill stayed on.
for (const id of ["probe-tertiary", "probe-danger-tertiary"]) {
  test(`${id}: a mouse click leaves its resting border and fill, and the keyboard draws Carbon's ring`, async ({ page }) => {
    await controlsPage(page);
    const rest = await paintOf(page, id);
    const restRing = (await page.evaluate(`window.__asFocusRing(document.getElementById(${JSON.stringify(id)}))`)) as string[];
    await page.locator(`#${id}`).click();
    // Off the control, so its hover fill is not what is read.
    await page.mouse.move(0, 0);
    await expectFocusOn(page, page.locator(`#${id}`));
    expect(await paintOf(page, id)).toEqual(rest);

    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    const tabbed = await ringOnActive(page);
    expect(tabbed.id).toBe(id);
    expect(tabbed.ring.some((paint) => !restRing.includes(paint) && paint.includes("box-shadow"))).toBe(true);
  });
}

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const id of [...HOVER_KINDS.map((kind) => kind.id), "probe-ghost-selected"]) {
    test(`${id}: a tap leaves it drawn at rest, not in its hover or focus fill`, async ({ page }) => {
      await touchPage(page);
      const rest = await paintOf(page, id);
      await page.locator(`#${id}`).tap();
      await expectFocusOn(page, page.locator(`#${id}`));
      // The press's own `:active` fill shows until the browser ends the tap's gesture.
      await expect.poll(() => paintOf(page, id)).toEqual(rest);
      // A panel the tap opened takes focus; the button keeps `:hover` until the next tap.
      await page.evaluate(`document.getElementById("probe-field").focus()`);
      expect(await paintOf(page, id)).toEqual(rest);
    });
  }

  test("a ghost Button focused again by script after a tap, as when an editor closes, is drawn at rest", async ({ page }) => {
    await touchPage(page);
    const rest = await paintOf(page, "probe-ghost");
    await page.locator("#probe-ghost").tap();
    // The editor takes focus in a text field, then hands it back on close.
    await page.evaluate(`document.getElementById("probe-field").focus()`);
    await page.evaluate(`document.getElementById("probe-ghost").focus()`);
    await expectFocusOn(page, page.locator("#probe-ghost"));
    await expect.poll(() => paintOf(page, "probe-ghost").then((paint) => paint.background)).toBe(rest.background);
    expect((await paintOf(page, "probe-ghost")).color).toBe(rest.color);
  });

  test("a tapped ghost Button keeps Carbon's ring for the keyboard and its fill while pressed", async ({ page }) => {
    await touchPage(page);
    const rest = await paintOf(page, "probe-ghost");
    const restRing = (await page.evaluate(`window.__asFocusRing(document.getElementById("probe-ghost"))`)) as string[];
    await page.locator("#probe-ghost").tap();
    await expect.poll(() => paintOf(page, "probe-ghost")).toEqual(rest);

    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    const tabbed = await ringOnActive(page);
    expect(tabbed.id).toBe("probe-ghost");
    expect(tabbed.ring.some((paint) => !restRing.includes(paint) && paint.includes("box-shadow"))).toBe(true);

    // Held down while hovered: Carbon's `:active` fill shows for as long as the
    // press lasts. A press held through the emulated touch screen never reports
    // `:active` to a script, so the pointer's own press holds it.
    const pressed = await tokenColor(page, "background-active");
    await page.locator("#probe-ghost").hover();
    await page.mouse.down();
    expect((await paintOf(page, "probe-ghost")).background).toBe(pressed);
    await page.mouse.up();
    // Released, it keeps the keyboard's ring and no hover fill.
    expect(await paintOf(page, "probe-ghost")).toMatchObject({ background: rest.background, color: rest.color });
  });

  test("a disabled ghost Button keeps Carbon's disabled paint under a tap", async ({ page }) => {
    await touchPage(page);
    const rest = await paintOf(page, "probe-ghost-disabled");
    await page.locator("#probe-ghost-disabled").tap({ force: true });
    expect(await paintOf(page, "probe-ghost-disabled")).toEqual(rest);
  });
});

/**
 * The controls on a screen whose primary pointer cannot hover while another
 * input can (`hover: none`, `any-hover: hover`): a phone that reports a
 * hovering input beside the finger, or a tablet with a stylus or trackpad,
 * where Carbon's `any-hover` hover fill applies and a tap leaves the button
 * `:hover`. The emulated touch screen reports no hovering input at all and
 * the browser takes no override for either feature, so each
 * `@media (any-hover: hover)` block of the page's stylesheets is set in its
 * own place without its condition, as that screen matches it; every other
 * rule, `(hover: none)` and `(hover: hover)` included, keeps its own.
 */
async function touchPage(page: Page): Promise<void> {
  await controlsPage(page);
  expect(await page.evaluate("matchMedia('(hover: none)').matches"), "the primary pointer cannot hover").toBe(true);
  const lifted = (await page.evaluate(`(() => {
    let lifted = 0;
    const lift = (group) => {
      for (let index = group.cssRules.length - 1; index >= 0; index -= 1) {
        const rule = group.cssRules[index];
        if (rule instanceof CSSMediaRule && rule.conditionText.replace(/\\s+/g, "") === "(any-hover:hover)") {
          const inner = [...rule.cssRules].map((one) => one.cssText);
          group.deleteRule(index);
          inner.reverse().forEach((text) => group.insertRule(text, index));
          lifted += 1;
        } else if (rule instanceof CSSGroupingRule) {
          lift(rule);
        }
      }
    };
    for (const sheet of document.styleSheets) lift(sheet);
    return lifted;
  })()`)) as number;
  expect(lifted, "Carbon's any-hover blocks were found").toBeGreaterThan(0);
}

test("readFocusRing: a real click reads no ring, a real Tab reads the keyboard's", async ({ page }) => {
  await controlsPage(page);
  const button = page.locator("#probe-button");
  await button.click();
  const clicked = await readFocusRing(page, button);
  expect(clicked).toMatchObject({ focused: true, focusVisible: false, ring: [] });
  expect(clicked.control).toContain("cds--btn");
  // Read twice: the read leaves the control focused as it found it.
  expect(await readFocusRing(page)).toEqual(clicked);

  await page.keyboard.press("Tab");
  const tabbed = await readFocusRing(page);
  expect(tabbed).toMatchObject({ focused: true, focusVisible: true });
  expect(tabbed.control).toContain("cds--checkbox");
  expect(tabbed.ring.some((paint) => paint.includes("outline") || paint.includes("box-shadow"))).toBe(true);

  // A control the Tab left reads as not focused, with no ring.
  expect(await readFocusRing(page, button)).toMatchObject({ focused: false, focusVisible: false, ring: [] });
});

test("expectFocusOn: a label click is held to where focus went, and a miss names what holds it", async ({ page }) => {
  await controlsPage(page);
  const missed = async (expected: Parameters<typeof expectFocusOn>[1]): Promise<string> =>
    expectFocusOn(page, expected).then(
      () => "passed",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

  // A checkbox's label focuses its input.
  await page.locator("label[for=probe-checkbox]").click();
  await expectFocusOn(page, page.locator("#probe-checkbox"));
  const elsewhere = await missed(page.locator("#probe-button"));
  expect(elsewhere).toContain('focus is on input.cds--checkbox "Pick", not on button');
  expect(await missed(null)).toContain('focus is on input.cds--checkbox "Pick", not on nothing');
  // It moved no focus: the ring reads on the same control.
  expect(await readFocusRing(page)).toMatchObject({ focused: true, focusVisible: false, ring: [] });

  // Toggle's label focuses its switch, which a ring read alone could not tell from a switch left unfocused.
  await page.locator("label[for=probe-toggle]").click();
  await expectFocusOn(page, page.locator("#probe-toggle"));
  expect(await missed(null)).toContain('focus is on button[role=switch].cds--toggle__button "", not on nothing');

  // With nothing focused, null holds and a named control is missed as "nothing".
  await page.evaluate("document.activeElement.blur()");
  await expectFocusOn(page, null);
  expect(await missed(page.locator("#probe-toggle"))).toContain("focus is on nothing, not on button[role=switch]");
});
