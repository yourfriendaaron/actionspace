/**
 * Reduced motion holds every Carbon skeleton still (`DSN-22`): the plain
 * skeleton, which Carbon holds itself, and the AI skeleton, whose shimmer
 * Carbon declares after its own reduced-motion rule. The skeletons are set
 * into a built story's frame, so the stylesheet is the one an app ships; with
 * no preference the same skeletons animate, so the reduced case is not
 * vacuous. The streaming reply's caret blinks, and holds still under the
 * same preference. What `usePresence` holds (a record's modal and side
 * panel, a collapse's content) runs its enter and its exit as finite
 * transitions, mounted through the exit, and under reduced motion runs
 * neither; a collapse open on its first render does not move.
 */

import { expect, test } from "@playwright/test";

import { designSystemConfig } from "../../src/config.js";
import { motionSettled } from "../../src/layout.js";
import { STORY_IDS, openStory } from "./story-index.js";

/** One of each Carbon skeleton the stylesheet holds, in Carbon's own classes. */
const SKELETONS = `
  <div class="cds--skeleton__text"></div>
  <div class="cds--skeleton__placeholder"></div>
  <div class="cds--skeleton__text cds--skeleton__text--ai"></div>
  <div class="cds--skeleton__placeholder cds--skeleton__placeholder--ai"></div>
`;

/** Sets the skeletons in and counts the animations running on them or their pseudo-elements. */
const RUNNING_ON_SKELETONS = `(() => {
  const host = document.createElement("div");
  host.id = "motion-probe";
  host.innerHTML = ${JSON.stringify(SKELETONS)};
  document.querySelector("#storybook-root").append(host);
  return document.getAnimations().filter((animation) => {
    const target = animation.effect && animation.effect.target;
    return animation.playState === "running" && target !== null && host.contains(target);
  }).length;
})()`;

async function runningOnSkeletons(page: import("@playwright/test").Page): Promise<number> {
  const first = STORY_IDS[0];
  if (first === undefined) throw new Error("the workbench built no story to load the stylesheet");
  await openStory(page, first, designSystemConfig.productTheme);
  return (await page.evaluate(RUNNING_ON_SKELETONS)) as number;
}

test.describe("with no motion preference", () => {
  test.use({ reducedMotion: "no-preference" });

  test("every skeleton animates, so the reduced case below is not vacuous", async ({ page }) => {
    expect(await runningOnSkeletons(page)).toBe(4);
  });
});

test.describe("under prefers-reduced-motion: reduce", () => {
  test.use({ reducedMotion: "reduce" });

  test("no skeleton animates, Carbon's or AI", async ({ page }) => {
    expect(await runningOnSkeletons(page)).toBe(0);
  });
});

/** The streaming reply's caret: an animation on a pseudo-element inside the reply. */
const RUNNING_ON_CARET = `(() => document.getAnimations().filter((animation) => {
  const effect = animation.effect;
  return animation.playState === "running" && effect !== null && effect.pseudoElement === "::after" &&
    effect.target !== null && effect.target.closest(".as-ds-streaming-reply__body") !== null;
}).length)()`;

async function runningOnCaret(page: import("@playwright/test").Page): Promise<number> {
  await openStory(page, "agent-screens-streamingreply--streaming", designSystemConfig.productTheme);
  return (await page.evaluate(RUNNING_ON_CARET)) as number;
}

test.describe("the streaming caret", () => {
  test.describe("with no motion preference", () => {
    test.use({ reducedMotion: "no-preference" });

    test("blinks, so the reduced case below is not vacuous", async ({ page }) => {
      expect(await runningOnCaret(page)).toBe(1);
    });
  });

  test.describe("under prefers-reduced-motion: reduce", () => {
    test.use({ reducedMotion: "reduce" });

    test("holds still", async ({ page }) => {
      expect(await runningOnCaret(page)).toBe(0);
    });
  });
});

// A toast slides up over Carbon's moderate-02 on the entrance curve and drops away over fast-02 on the exit curve, inert, before it unmounts.
test.describe("a toast", () => {
  const STORY = "feedback-toast--success";
  const toast = ".as-ds-toast";
  const close = ".cds--toast-notification__close-button";
  /** The durations, in ms, of the transitions running on the toast's own element. */
  const exitDurations = `(() => document.getAnimations().filter((animation) =>
    animation.playState === "running" && animation.effect && animation.effect.target.matches(".as-ds-toast"))
    .map((animation) => animation.effect.getComputedTiming().duration))()`;

  test.describe("with no motion preference", () => {
    test.use({ reducedMotion: "no-preference" });

    test("declares its entrance on moderate-02, plays its exit on fast-02 mounted and inert, then unmounts", async ({ page }) => {
      await openStory(page, STORY, designSystemConfig.productTheme);
      await motionSettled(page);
      const shown = await page.evaluate(`(() => {
        const style = getComputedStyle(document.querySelector(".as-ds-toast.as-ds-toast--shown"));
        return [style.transitionDuration, style.transitionTimingFunction];
      })()`);
      expect(shown, "the entrance").toEqual(["0.24s, 0.24s", "cubic-bezier(0, 0, 0.38, 0.9), cubic-bezier(0, 0, 0.38, 0.9)"]);
      await page.locator(close).click();
      const durations = (await page.evaluate(exitDurations)) as number[];
      expect(durations.length, "the exit runs").toBeGreaterThan(0);
      expect(new Set(durations), "on fast-02").toEqual(new Set([110]));
      await expect(page.locator(toast)).toHaveAttribute("inert", "");
      await expect(page.locator(toast)).toHaveCount(0);
    });
  });

  test.describe("with an action", () => {
    test.use({ reducedMotion: "no-preference" });

    // Catches an action a keyboard cannot reach, or one that closes the toast in one frame instead of through its exit.
    test("takes its action from the keyboard, then plays its exit inert before it unmounts", async ({ page }) => {
      await openStory(page, "feedback-toast--with-an-action", designSystemConfig.productTheme);
      await motionSettled(page);
      const undo = page.getByRole("button", { name: "Undo" });
      const undoFocused = async () => (await page.evaluate('document.activeElement && document.activeElement.textContent === "Undo"')) === true;
      for (let step = 0; step < 5 && !(await undoFocused()); step += 1) {
        await page.keyboard.press("Tab");
      }
      await expect(undo, "Tab reaches the action").toBeFocused();
      await page.keyboard.press("Enter");
      expect(((await page.evaluate(exitDurations)) as number[]).length, "the exit runs").toBeGreaterThan(0);
      await expect(page.locator(toast)).toHaveAttribute("inert", "");
      await expect(page.locator(toast)).toHaveCount(0);
    });
  });

  test.describe("with an action whose request runs", () => {
    test.use({ reducedMotion: "no-preference" });

    // Catches a busy action that drops keyboard focus to the page (a disabled button does), or a toast that leaves mid-request.
    test("keeps focus on its busy button and stays open while the request runs", async ({ page }) => {
      await openStory(page, "feedback-toast--with-an-action-running", designSystemConfig.productTheme);
      const busy = page.getByRole("button", { name: "Undoing…" });
      await expect(busy).toBeVisible();
      await busy.focus();
      await page.keyboard.press("Enter");
      await expect(busy, "focus stays on the busy button").toBeFocused();
      await expect(busy).toHaveAttribute("aria-disabled", "true");
      await expect(page.locator(toast)).not.toHaveAttribute("inert");
      await expect(page.locator(toast)).toHaveCount(1);
    });
  });

  test.describe("cleared by its screen", () => {
    test.use({ reducedMotion: "no-preference" });

    // Catches a toast its screen clears (Back) that vanishes in one frame instead of playing its exit.
    test("plays its exit on fast-02, inert, when open turns false, then unmounts", async ({ page }) => {
      await openStory(page, "feedback-toast--cleared-by-its-screen", designSystemConfig.productTheme);
      await motionSettled(page);
      await page.getByRole("button", { name: "Back" }).click();
      const durations = (await page.evaluate(exitDurations)) as number[];
      expect(durations.length, "the exit runs").toBeGreaterThan(0);
      expect(new Set(durations), "on fast-02").toEqual(new Set([110]));
      await expect(page.locator(toast)).toHaveAttribute("inert", "");
      await expect(page.locator(toast)).toHaveCount(0);
    });
  });

  test.describe("under prefers-reduced-motion: reduce", () => {
    test.use({ reducedMotion: "reduce" });

    test("moves neither in nor out, and leaves once its close control's feedback ends", async ({ page }) => {
      await openStory(page, STORY, designSystemConfig.productTheme);
      expect(await page.evaluate(exitDurations), "no entrance").toEqual([]);
      await page.locator(close).click();
      expect(await page.evaluate(exitDurations), "no exit").toEqual([]);
      await expect(page.locator(toast)).toHaveCount(0, { timeout: 1000 });
    });
  });
});

/**
 * An element `usePresence` holds, the story that opens it on a record, the
 * elements whose own transitions are its enter and exit (not a pressed
 * button's colour feedback inside it), and the controls that close and open it.
 */
interface Held {
  name: string;
  story: string;
  element: string;
  frame: string;
  close: string;
  open: string;
}

const HELD: readonly Held[] = [
  {
    name: "a record's modal",
    story: "overlays-recordmodal--open-on-a-record",
    element: ".cds--modal",
    frame: ".cds--modal, .cds--modal-container",
    close: ".cds--modal .cds--modal-close",
    open: "button:text('Open Ada Lovelace')",
  },
  {
    name: "a record's side panel",
    story: "overlays-recordsidepanel--open-on-a-record",
    element: '[data-cf="side-panel"]',
    frame: '[data-cf="side-panel"]',
    close: '[data-cf="side-panel"] .as-ds-side-panel__header button',
    open: "button:text('Open Ada Lovelace')",
  },
];

/** The finite animations and transitions running on an element `selector` matches, counted the moment it is read. */
const runningOn = (selector: string) => `(() => document.getAnimations().filter((animation) => {
  const target = animation.effect && animation.effect.target;
  return animation.playState === "running" && animation.effect.getComputedTiming().endTime !== Infinity &&
    target !== null && target.matches(${JSON.stringify(selector)});
}).length)()`;

for (const held of HELD) {
  test.describe(held.name, () => {
    test.describe("with no motion preference", () => {
      test.use({ reducedMotion: "no-preference" });

      test("plays its exit mounted and inert, unmounts after it, and plays its enter when it opens again", async ({ page }) => {
        await openStory(page, held.story, designSystemConfig.productTheme);
        await motionSettled(page);
        const element = page.locator(held.element);
        await page.locator(held.close).click();
        expect(await page.evaluate(runningOn(held.frame)), "the exit runs").toBeGreaterThan(0);
        await expect(element).toHaveAttribute("inert", "");
        await expect(element).toHaveCount(0);
        await page.locator(held.open).click();
        expect(await page.evaluate(runningOn(held.frame)), "the enter runs").toBeGreaterThan(0);
        await motionSettled(page);
        await expect(element).toHaveCount(1);
        await expect(element).not.toHaveAttribute("inert");
      });
    });

    test.describe("under prefers-reduced-motion: reduce", () => {
      test.use({ reducedMotion: "reduce" });

      // A pressed Carbon button inside still runs its 70-110 ms colour feedback, which the exit waits out as motionSettled does.
      test("moves neither out nor in, and leaves once its controls' feedback ends", async ({ page }) => {
        await openStory(page, held.story, designSystemConfig.productTheme);
        await motionSettled(page);
        await page.locator(held.close).click();
        expect(await page.evaluate(runningOn(held.frame)), "no exit runs on the frame").toBe(0);
        await expect(page.locator(held.element)).toHaveCount(0, { timeout: 1000 });
        await page.locator(held.open).click();
        expect(await page.evaluate(runningOn(held.frame)), "no enter runs on the frame").toBe(0);
      });
    });
  });
}

test.describe("a collapse", () => {
  const STORY = "layout-collapse--open-with-its-control";
  const region = "#payment-terms";
  const control = "button[aria-controls='payment-terms']";
  const content = `${region} p`;

  test.describe("with no motion preference", () => {
    test.use({ reducedMotion: "no-preference" });

    test("draws open on its first render with no motion, plays its close inert, keeps its element, and plays its open", async ({ page }) => {
      await openStory(page, STORY, designSystemConfig.productTheme);
      expect(await page.evaluate(runningOn(region)), "no motion on the first render").toBe(0);
      await expect(page.locator(content).first()).toBeVisible();
      await page.locator(control).click();
      expect(await page.evaluate(runningOn(region)), "the close runs").toBeGreaterThan(0);
      await expect(page.locator(region)).toHaveAttribute("inert", "");
      await expect(page.locator(content).first()).toBeHidden();
      await expect(page.locator(region)).toHaveCount(1);
      await expect(page.locator(region)).not.toHaveAttribute("inert");
      await page.locator(control).click();
      expect(await page.evaluate(runningOn(region)), "the open runs").toBeGreaterThan(0);
      await motionSettled(page);
      await expect(page.locator(content).first()).toBeVisible();
    });

    // Catches a closed region that stays a 0fr grid item, so a Stack's gap still counts it.
    test("leaves the layout once its close has played, and lays out again to play its open", async ({ page }) => {
      await openStory(page, STORY, designSystemConfig.productTheme);
      await page.locator(control).click();
      expect(await page.evaluate(runningOn(region)), "the close runs").toBeGreaterThan(0);
      await expect(page.locator(region), "laid out while it closes").toHaveCSS("display", "grid");
      await expect(page.locator(content).first()).toBeHidden();
      await expect(page.locator(region), "out of the layout once closed").toHaveCSS("display", "none");
      await page.locator(control).click();
      expect(await page.evaluate(runningOn(region)), "the open runs").toBeGreaterThan(0);
      await expect(page.locator(region)).toHaveCSS("display", "grid");
    });

    // Catches content clipped while open, which cuts a Dropdown's menu off at the region's edge.
    test("shows a Dropdown's menu whole past its edge once open and still, on its first render and after it opens again", async ({ page }) => {
      await openStory(page, STORY, designSystemConfig.productTheme);
      const menuShowsWhole = async () => {
        await page.locator(`${region} .cds--list-box__field`).click();
        await expect(page.locator(`${region} .cds--list-box__menu-item`).last()).toBeVisible();
        const reading = await page.evaluate(`(() => {
          const items = document.querySelectorAll("${region} .cds--list-box__menu-item");
          const last = items[items.length - 1];
          const box = last.getBoundingClientRect();
          const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
          return { past: box.bottom > document.querySelector("${region}").getBoundingClientRect().bottom, hit: last.contains(hit) };
        })()`);
        expect(reading, "the last option sits past the region's edge and is the element drawn there").toEqual({ past: true, hit: true });
        await page.keyboard.press("Escape");
      };
      await menuShowsWhole();
      await page.locator(control).click();
      await expect(page.locator(content).first()).toBeHidden();
      await page.locator(control).click();
      await motionSettled(page);
      await menuShowsWhole();
    });

    // Catches closed content that stays mounted but reachable: tabbed into, or read out by a screen reader.
    test("once closed keeps its content mounted, out of the accessibility tree and the tab order", async ({ page }) => {
      await openStory(page, STORY, designSystemConfig.productTheme);
      const reminder = page.getByRole("combobox", { name: "Reminder" });
      await expect(reminder).toHaveCount(1);
      await page.locator(control).click();
      await expect(page.locator(region)).not.toHaveAttribute("inert");
      await expect(page.locator(`${region} #reminder`), "still mounted").toHaveCount(1);
      await expect(reminder, "out of the accessibility tree").toHaveCount(0);
      await page.locator(control).focus();
      await page.keyboard.press("Tab");
      const inside = await page.evaluate(`document.querySelector("${region}").contains(document.activeElement)`);
      expect(inside, "Tab does not land inside").toBe(false);
    });
  });

  test.describe("under prefers-reduced-motion: reduce", () => {
    test.use({ reducedMotion: "reduce" });

    test("closes and opens with no motion", async ({ page }) => {
      await openStory(page, STORY, designSystemConfig.productTheme);
      await page.locator(control).click();
      expect(await page.evaluate(runningOn(region)), "no close runs").toBe(0);
      await expect(page.locator(content).first()).toBeHidden({ timeout: 1000 });
      await page.locator(control).click();
      expect(await page.evaluate(runningOn(region)), "no open runs").toBe(0);
      await expect(page.locator(content).first()).toBeVisible();
    });
  });
});

// A filter bar on a phone folds its controls through Collapse: they open and close over moderate-01, inert while closing, and under reduced motion in one frame.
test.describe("a filter bar on a phone", () => {
  const STORY = "patterns-filterbar--nothing-applied";
  const toggle = ".as-ds-filter-bar__toggle button";
  const fields = ".as-ds-filter-bar__fields > .as-ds-collapse";
  const period = "#period";

  test.describe("with no motion preference", () => {
    test.use({ reducedMotion: "no-preference", viewport: { width: 375, height: 800 } });

    test("opens its controls with motion, and closes them inert with motion before they hide", async ({ page }) => {
      await openStory(page, STORY, designSystemConfig.productTheme);
      await expect(page.locator(period)).toBeHidden();
      await page.locator(toggle).click();
      expect(await page.evaluate(runningOn(fields)), "the open runs").toBeGreaterThan(0);
      await motionSettled(page);
      await expect(page.locator(period)).toBeVisible();
      // The close, and its inert, are read as it starts: on a loaded machine it can end, inert gone, before a sample after the click arrives.
      await page.evaluate(`(() => {
        window.closeRan = 0;
        window.inertAtClose = [];
        document.addEventListener("transitionrun", (event) => {
          if (!(event.target instanceof Element && event.target.matches(${JSON.stringify(fields)}))) return;
          window.closeRan += 1;
          window.inertAtClose.push(event.target.hasAttribute("inert"));
        });
      })()`);
      await page.locator(toggle).click();
      await expect.poll(() => page.evaluate("window.closeRan"), { message: "the close runs" }).toBeGreaterThan(0);
      expect(await page.evaluate("window.inertAtClose"), "inert while it closes").not.toContain(false);
      await expect(page.locator(period)).toBeHidden();
    });
  });

  test.describe("under prefers-reduced-motion: reduce", () => {
    test.use({ reducedMotion: "reduce", viewport: { width: 375, height: 800 } });

    test("opens and closes its controls with no motion", async ({ page }) => {
      await openStory(page, STORY, designSystemConfig.productTheme);
      await page.locator(toggle).click();
      expect(await page.evaluate(runningOn(fields)), "no open runs").toBe(0);
      await expect(page.locator(period)).toBeVisible();
      await page.locator(toggle).click();
      expect(await page.evaluate(runningOn(fields)), "no close runs").toBe(0);
      await expect(page.locator(period)).toBeHidden({ timeout: 1000 });
    });
  });
});
