// @vitest-environment happy-dom
/**
 * The `views` and `zones` features (`../src/calendar/features/views.tsx`,
 * `zones.tsx`, `research/calendar/FEATURES.md` "views" and "zones"): the
 * agenda lists the week by day and leaves an empty week to the core's empty
 * state, the year draws twelve months whose days mark their events, and a
 * second zone labels the time grids' hours and heads their axis, and nothing
 * else. Each feature is read alone through the chain's seam, and drawn in a
 * real `Calendar`.
 */

import { act, isValidElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Window } from "happy-dom";

import { AnnouncerProvider } from "../src/announce.js";
import { Calendar, type CalendarEvent, type CalendarProps } from "../src/calendar/index.js";
import views from "../src/calendar/features/views.js";
import zones from "../src/calendar/features/zones.js";
import type { FeatureFrame } from "../src/calendar/features/types.js";
import { baseFrame, featureContext, renderFeature, type RenderedFeature } from "./support/calendar-feature.js";
import { waitForRender } from "./support/wait-for-render.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;

const NOW = new Date("2026-11-19T15:00:00Z");
const EMPTY = { of: "meetings", firstStep: "Add a meeting to see it here." };
const PLAN: CalendarEvent = { id: "plan", title: "Planning", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" };
const REVIEW: CalendarEvent = { id: "review", title: "Review", start: "2026-11-20T19:00:00Z", end: "2026-11-20T20:00:00Z" };
const STANDUP: CalendarEvent = { id: "standup", title: "Standup", start: "2026-11-19T14:30:00Z", end: "2026-11-19T14:45:00Z" };
const OFFSITE: CalendarEvent = { id: "offsite", title: "Offsite", start: "2026-11-20", end: "2026-11-21" };
const LONDON = { timeZone: "Europe/London" };

/** A frame some earlier feature has already set view options on. */
const EARLIER: FeatureFrame = {
  ...baseFrame([PLAN]),
  plugins: [{ name: "earlier" } as never],
  options: { views: { timeGrid: { dayMaxEvents: 2 }, listWeek: { listDayFormat: false } } },
};

let container: Element;
let root: Root | undefined;
let rendered: RenderedFeature | undefined;

function calendar(props: Partial<CalendarProps> = {}): ReactNode {
  return <Calendar label="Team calendar" events={[]} empty={EMPTY} timeZone="America/New_York" now={NOW} date="2026-11-18" {...props} />;
}

function render(element: ReactNode): void {
  root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  act(() => {
    root?.render(<AnnouncerProvider>{element}</AnnouncerProvider>);
  });
}

/** A context whose calendar has a second zone. */
function zoned(secondZone: NonNullable<CalendarProps["secondZone"]>, overrides: Parameters<typeof featureContext>[0] = {}): ReturnType<typeof featureContext> {
  return featureContext({ view: "week", ...overrides, props: { ...featureContext().props, secondZone } });
}

/** Renders what a content option returns to markup, its text and its classes kept. */
function markup(content: unknown): string {
  return isValidElement(content) ? renderToStaticMarkup(content) : String(content);
}

/** The label FullCalendar would draw for the team zone's hour `hour`, as markup. */
function slotLabel(frame: FeatureFrame, hour: number, text: string): string {
  const slot = frame.options.slotHeaderContent as (info: unknown) => unknown;
  return markup(slot({ time: { years: 0, months: 0, days: 0, milliseconds: hour * 3_600_000 }, text, isTime: true }));
}

/** The zone names the axis header shows, in order. */
function headerText(frame: FeatureFrame): string {
  const header = frame.options.weekNumberHeaderContent as (info: unknown) => unknown;
  return [...markup(header({ text: "W47" })).matchAll(/as-ds-calendar-zones__name[^"]*">([^<]*)</g)].map((match) => match[1]).join(" ");
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  rendered?.unmount();
  rendered = undefined;
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container.remove();
});

describe("views", () => {
  // Catches the agenda or year drawn without their plugins, or an earlier feature's view options and plugins overwritten.
  it("adds the list and multi-month plugins and their views' options, keeping what the frame held", () => {
    rendered = renderFeature(views, { frame: EARLIER });
    const passed = rendered.frame();
    expect(passed.plugins).toHaveLength(3);
    expect(passed.plugins[0]).toBe(EARLIER.plugins[0]);
    const options = passed.options.views as Record<string, Record<string, unknown>>;
    expect(options.timeGrid).toEqual({ dayMaxEvents: 2 });
    expect(options.listWeek?.listDayFormat).toEqual({ weekday: "long" });
    expect(markup((options.listWeek?.noEventsContent as () => unknown)())).toBe("null");
    expect(options.multiMonthYear?.singleMonthClass).toBe("as-ds-calendar-views__month");
    expect(passed.events).toBe(EARLIER.events);
  });

  // Catches a frame rebuilt on every render, which hands FullCalendar new options for nothing.
  it("passes the same frame on while its input is unchanged", () => {
    rendered = renderFeature(views, { frame: EARLIER });
    const first = rendered.frame();
    rendered.rerender({ context: featureContext({ day: "2026-11-19" }) });
    expect(rendered.frame()).toBe(first);
  });

  // Catches an agenda that is not a list by day, loses an all-day event's mark, or does not mark today.
  it("lists the agenda's week by day, each day headed by its weekday and date, today marked", async () => {
    render(calendar({ views: ["week", "agenda"], view: "agenda", events: [REVIEW, PLAN, STANDUP, OFFSITE] }));
    await waitForRender(() => {
      expect(container.querySelectorAll(".as-ds-calendar-views__agenda-event")).toHaveLength(4);
    });
    const days = [...container.querySelectorAll(".as-ds-calendar-views__agenda-day-header")];
    expect(days.map((day) => [...day.children].map((part) => part.textContent))).toEqual([
      ["Wednesday", "November 18"],
      ["Thursday", "November 19"],
      ["Friday", "November 20"],
    ]);
    expect(days.map((day) => day.classList.contains("as-ds-calendar-views__agenda-day-header--today"))).toEqual([false, true, false]);
    const rows = [...container.querySelectorAll(".as-ds-calendar-views__agenda-event")];
    expect(rows.map((row) => row.querySelector(".as-ds-calendar__event-title")?.textContent)).toEqual(["Planning", "Standup", "Offsite", "Review"]);
    expect(rows.map((row) => row.classList.contains("as-ds-calendar-views__agenda-event--all-day"))).toEqual([false, false, true, false]);
  });

  // Catches FullCalendar's "No events to display" drawn beside, or in place of, the core's empty state.
  it("leaves an empty agenda week to the core's empty state", async () => {
    render(calendar({ views: ["week", "agenda"], view: "agenda" }));
    await waitForRender(() => {
      expect(container.querySelector(".as-ds-calendar-views__agenda-empty")).not.toBeNull();
    });
    expect(container.querySelector(".as-ds-calendar__empty")?.textContent).toContain("Add a meeting to see it here.");
    expect(container.querySelector(".as-ds-calendar__grid")?.textContent).toBe("");
  });

  // Catches a year that is not twelve named months, or whose days lose the count that stands in for their events.
  it("draws the year as twelve named months whose days carry their counts", async () => {
    render(calendar({ views: ["month", "year"], view: "year", events: [PLAN] }));
    await waitForRender(() => {
      expect(container.querySelectorAll(".as-ds-calendar-views__month")).toHaveLength(12);
    });
    const titles = [...container.querySelectorAll(".as-ds-calendar-views__month-header")].map((title) => title.textContent);
    expect([titles[0], titles[10], titles[11]]).toEqual(["January", "November", "December"]);
    const day = container.querySelector('.as-ds-calendar-views__month .as-ds-calendar__day-button[data-date="2026-11-18"]');
    expect(day?.getAttribute("aria-label")).toContain("1 event");
    expect(day?.nextElementSibling?.textContent).toBe("1");
  });
});

describe("zones", () => {
  // Catches the second zone's hour read from FullCalendar's slot date, an hour off, or a half-hour zone rounded to the hour.
  it("labels each hour in the second zone beside the team zone's", () => {
    rendered = renderFeature(zones, { context: zoned(LONDON) });
    expect(slotLabel(rendered.frame(), 9, "9am")).toContain('as-ds-calendar-zones__time">9am</span>');
    expect(slotLabel(rendered.frame(), 9, "9am")).toContain('as-ds-calendar-zones__time--second">2pm</span>');
    expect(headerText(rendered.frame())).toBe("EST GMT");
    rendered.unmount();

    rendered = renderFeature(zones, { context: zoned({ timeZone: "Asia/Kolkata", label: "Pune" }) });
    expect(slotLabel(rendered.frame(), 9, "9am")).toContain(">7:30pm</span>");
    expect(headerText(rendered.frame())).toBe("EST Pune");
    expect(rendered.container.querySelector(".as-ds-calendar-zones__line")?.textContent).toBe("Each hour is also shown in Pune (India Standard Time).");
  });

  // Catches offsets read on a fixed date: the week between Europe's and America's clock changes is four hours apart, not five.
  it("reads both zones' offsets and names on the focused day", () => {
    rendered = renderFeature(zones, { context: zoned(LONDON, { day: "2026-10-28" }) });
    expect(slotLabel(rendered.frame(), 9, "9am")).toContain(">1pm</span>");
    expect(headerText(rendered.frame())).toBe("EDT GMT");
  });

  // Catches the row of the hour the team's clock skips read before the change, showing the second zone an hour that repeats the row above.
  it("reads the row of a skipped hour after the change", () => {
    rendered = renderFeature(zones, { context: zoned(LONDON, { view: "day", day: "2026-03-08" }) });
    expect([1, 2, 3].map((hour) => /--second">([^<]*)</.exec(slotLabel(rendered!.frame(), hour, ""+hour))?.[1])).toEqual(["6am", "7am", "7am"]);
  });

  // Catches week numbers turned on in month, agenda or year, the zone line drawn outside the time grids, or an earlier feature's options overwritten.
  it("turns the axis header on in the time grids alone, keeping what the frame held", () => {
    rendered = renderFeature(zones, { context: zoned(LONDON), frame: EARLIER });
    const passed = rendered.frame();
    expect(passed.options.weekNumbers).toBeUndefined();
    expect(passed.options.views).toEqual({ timeGrid: { dayMaxEvents: 2, weekNumbers: true }, listWeek: { listDayFormat: false } });
    expect(passed.plugins).toBe(EARLIER.plugins);
    expect(passed.overlay).toHaveLength(1);

    rendered.rerender({ context: zoned(LONDON, { view: "month" }) });
    expect(rendered.frame().overlay).toHaveLength(0);
  });

  // Catches a second zone missing from the real grid's axis or header, or drawn in its month.
  it("draws both zones on a real week's axis, and none in its month", async () => {
    render(calendar({ views: ["week", "month"], view: "week", secondZone: LONDON }));
    await waitForRender(() => {
      expect(container.querySelector('[data-time="09:00:00"] .as-ds-calendar-zones__slot')?.textContent).toBe("9am2pm");
    });
    expect(container.querySelector(".as-ds-calendar-zones__header")?.textContent).toBe("ESTGMT");
    expect(container.querySelector(".as-ds-calendar-zones__line")?.textContent).toBe("Each hour is also shown in Greenwich Mean Time.");

    act(() => {
      root?.render(<AnnouncerProvider>{calendar({ views: ["week", "month"], view: "month", secondZone: LONDON })}</AnnouncerProvider>);
    });
    await waitForRender(() => {
      expect(container.querySelector('.as-ds-calendar__grid[data-view="month"] .as-ds-calendar__day-button')).not.toBeNull();
    });
    expect(container.querySelector('[class*="as-ds-calendar-zones__"]')).toBeNull();
  });
});
