/**
 * The calendar's pointer editing in a real browser (`research/calendar/FEATURES.md`
 * "editing"): happy-dom cannot drive FullCalendar's drag, so the unit tests call
 * its handlers and this file proves the gestures reach them. Each case drags in
 * the `Kept` story, whose app stores what it is handed, then reads the stored
 * result back off the page: the toast the change raised and the event's new
 * place. A range move holds the calendar's height, so the per-range remount
 * never collapses the page under the reader.
 */

import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { designSystemConfig } from "../../src/config.js";
import { openStory } from "./story-index.js";

const KEPT = "data-calendar-editing--kept";

/** The drawn height of one hour: the distance between two hour labels on the time axis. */
async function hourHeight(page: Page): Promise<number> {
  const nine = await page.getByText("9am", { exact: true }).boundingBox();
  const ten = await page.getByText("10am", { exact: true }).boundingBox();
  if (nine === null || ten === null) throw new Error("the week drew no time axis");
  return ten.y - nine.y;
}

/** An event by the start of its spoken name: FullCalendar 7's own classes are generated, so the test reads what a reader hears. */
function eventNamed(page: Page, start: string): Locator {
  return page.getByRole("button", { name: new RegExp(`^${start}`) });
}

async function centre(locator: Locator): Promise<{ x: number; y: number; height: number; bottom: number }> {
  const box = await locator.boundingBox();
  if (box === null) throw new Error("the element is not drawn");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, height: box.height, bottom: box.y + box.height };
}

/** Presses at `from`, moves in steps so FullCalendar sees a drag rather than a click, and releases `dy` lower. */
async function drag(page: Page, from: { x: number; y: number }, dy: number): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x, from.y + 4, { steps: 4 });
  await page.mouse.move(from.x, from.y + dy, { steps: 12 });
  await page.mouse.up();
}

test.beforeEach(async ({ page }) => {
  await openStory(page, KEPT, designSystemConfig.productTheme);
  await eventNamed(page, "9:00 AM Standup").waitFor();
});

test("an event's hint stays while the pointer rests on it, and Escape puts it away", async ({ page }) => {
  // Catches a hint the pointer passes through to the grid beneath, which then takes it away before it is read.
  await eventNamed(page, "9:00 AM Standup").hover();
  const hint = page.locator(".as-ds-calendar__hint");
  const at = await centre(hint);
  await page.mouse.move(at.x, at.y, { steps: 12 });
  await expect.poll(() => hint.evaluate((element) => element.matches(":hover"))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(hint).toHaveCount(0);
});

test("dragging an event an hour later moves it there and offers Undo", async ({ page }) => {
  // Catches a drag that FullCalendar shows but never hands to onEventChange, or that the revert snaps back for good.
  const standup = eventNamed(page, "9:00 AM Standup");
  const before = await centre(standup);
  const perHour = await hourHeight(page);
  await drag(page, before, perHour);
  // The notification, not the announcer, which says the same text and its Undo once it has written.
  await expect(page.locator(".cds--actionable-notification").getByText(/Moved Standup to .*10:00/)).toBeVisible();
  await expect.poll(async () => Math.round((await centre(eventNamed(page, "10:00 AM Standup"))).y - before.y)).toBe(Math.round(perHour));
});

test("dragging an event's foot down lengthens it by the span dragged", async ({ page }) => {
  // Catches a resize handle that never shows, or a resize reported as a move.
  const planning = eventNamed(page, "Quarter planning");
  await planning.hover();
  const before = await centre(planning);
  const halfHour = (await hourHeight(page)) / 2;
  // FullCalendar's end handle is the event's last few pixels.
  await drag(page, { x: before.x, y: before.bottom - 2 }, halfHour);
  await expect(page.locator(".cds--actionable-notification").getByText(/Changed Quarter planning to/)).toBeVisible();
  await expect.poll(async () => Math.round((await centre(planning)).height - before.height)).toBe(Math.round(halfHour));
});

test("dragging across empty time creates a meeting there", async ({ page }) => {
  // Catches a selection that draws its mirror but never calls onCreate.
  // Thursday from 2pm, clear of the story's events and after its "now".
  // A bounding box is read at once, not waited for: wait until both are drawn.
  const thursday = page.getByRole("columnheader", { name: "November 19, 2026" });
  const twoPm = page.getByText("2pm", { exact: true });
  await expect(thursday).toBeVisible();
  await expect(twoPm).toBeVisible();
  const column = await thursday.boundingBox();
  const two = await twoPm.boundingBox();
  if (column === null || two === null) throw new Error("the week drew no Thursday or no 2pm");
  const hour = await hourHeight(page);
  await drag(page, { x: column.x + column.width / 2, y: two.y + two.height / 2 + hour / 4 }, hour);
  await expect(page.getByRole("button", { name: /New meeting/ })).toBeVisible();
});

test("moving to the next week never collapses the calendar's height", async ({ page }) => {
  // Catches a range move whose remount collapses the grid for a frame and shifts what sits below it.
  // The story's next week holds an event, so both weeks draw the same grid and any change of height is the remount's.
  const frame = page.getByRole("region", { name: "Team calendar" });
  const before = await frame.boundingBox();
  // Every painted frame's height for a second after the press.
  await page.evaluate(`(() => {
    window.__heights = [];
    const region = document.querySelector('[aria-label="Team calendar"]');
    const until = performance.now() + 1000;
    const sample = () => {
      window.__heights.push(region.getBoundingClientRect().height);
      if (performance.now() < until) requestAnimationFrame(sample);
    };
    document.addEventListener("click", () => requestAnimationFrame(sample), { once: true, capture: true });
  })()`);
  await page.getByRole("button", { name: /^Next week/ }).click();
  await expect(page.getByRole("button", { name: /Retro/ })).toBeVisible();
  await expect.poll(async () => ((await page.evaluate("window.__heights.length")) as number) > 30).toBe(true);
  const heights = (await page.evaluate("window.__heights")) as number[];
  // The next week has no all-day event, so its own height may differ; every painted frame is one week's height or the other's, never a collapse between.
  const after = (await frame.boundingBox())?.height;
  expect(heights.filter((height) => height !== before?.height && height !== after), "frames at neither week's height").toEqual([]);
});
