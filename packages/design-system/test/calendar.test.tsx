// @vitest-environment happy-dom
/**
 * `Calendar` (`./calendar`): the month grid's one tab stop walks by keyboard,
 * Enter and Shift with an arrow select a run of days and each step is said
 * through the app's announcer (`DSN-24`); events land on the team's day either
 * side of a clock change (`DSN-26`); "+N more" opens the rest and hands focus
 * back; the server's markup hydrates; and the states and views draw what the
 * spec names.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { useLayoutEffect, act, type ReactNode } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Theme } from "@carbon/react";
import type { Window } from "happy-dom";

import { AnnouncerProvider } from "../src/announce.js";
import { whenLabel } from "../src/calendar/days.js";
import {
  Calendar,
  type CalendarEvent,
  type CalendarProps,
  type CalendarRange,
  type CalendarRangeChange,
} from "../src/calendar/index.js";
import { endSession } from "../src/live/index.js";
import { DesignSystemRefusal } from "../src/refusals.js";
import { waitForRender } from "./support/wait-for-render.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;

/** Thursday 19 November 2026, mid-morning in New York. */
const NOW = new Date("2026-11-19T15:00:00Z");
const EMPTY = { of: "meetings", firstStep: "Add a meeting to see it here." };

let container: Element;
let root: Root | undefined;

/** `now: undefined` reads as none passed: the calendar keeps its own clock. */
function calendar(props: { [Name in keyof CalendarProps]?: CalendarProps[Name] | undefined } = {}): ReactNode {
  return (
    <AnnouncerProvider>
      <Calendar label="Team calendar" events={[]} empty={EMPTY} timeZone="America/New_York" now={NOW} {...(props as Partial<CalendarProps>)} />
    </AnnouncerProvider>
  );
}

function render(element: ReactNode): void {
  root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  act(() => {
    root?.render(element);
  });
}

function active(): Element | null {
  return document.activeElement as Element | null;
}

/** Presses a key on the focused element, one commit per key. */
function press(key: string, shiftKey = false): void {
  act(() => {
    active()?.dispatchEvent(new page.KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
  });
}

function title(): string {
  return container.querySelector(".as-ds-calendar__title")?.textContent ?? "";
}

function announced(): string {
  return container.querySelector('[data-cf="announcer"]')?.textContent ?? "";
}

function cell(day: string): Element | null {
  return container.querySelector(`[role="cell"][data-date="${day}"]`);
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  container.remove();
});

describe("Calendar month grid by keyboard", () => {
  // Catches a roving tab stop that does not move, crosses no month, leaves more than one day in the tab order, or sits inside aria-hidden where a screen reader cannot reach it.
  it("walks the days with arrows, Home, End, Page Up and Page Down, across months, keeping one tab stop", () => {
    render(calendar());
    expect(title()).toBe("November 2026");
    expect(cell("2026-11-19")?.getAttribute("aria-current")).toBe("date");
    const stops = container.querySelectorAll('.as-ds-calendar__day-button[tabindex="0"]');
    expect(stops).toHaveLength(1);
    const start = stops[0] as Element;
    expect(start.getAttribute("data-date")).toBe("2026-11-19");
    expect(start.closest('[aria-hidden="true"]')).toBeNull();
    act(() => {
      (start as unknown as { focus(): void }).focus();
    });

    const walk: Array<[string, string]> = [
      ["ArrowRight", "2026-11-20"],
      ["ArrowDown", "2026-11-27"],
      ["Home", "2026-11-22"],
      ["End", "2026-11-28"],
      ["ArrowLeft", "2026-11-27"],
      ["ArrowUp", "2026-11-20"],
      ["PageDown", "2026-12-20"],
      ["PageUp", "2026-11-20"],
    ];
    for (const [key, day] of walk) {
      press(key);
      expect(active()?.getAttribute("data-date"), key).toBe(day);
      expect(active()?.closest('[aria-hidden="true"]'), key).toBeNull();
      expect(container.querySelectorAll('.as-ds-calendar__day-button[tabindex="0"]'), key).toHaveLength(1);
    }
    press("PageDown");
    expect(title()).toBe("December 2026");
    expect(container.querySelector(".as-ds-calendar__help")?.textContent).toContain("Page Up and Page Down");
  });

  // Catches a range that Enter does not start or end, Shift with an arrow that does not extend it across a month, a selection the grid does not draw, and a step no screen reader hears.
  it("selects a run of days with Enter, then Enter, extends it with Shift and an arrow, and says each step", async () => {
    const changes: Array<CalendarRange | null> = [];
    render(calendar({ onSelectionChange: (range) => changes.push(range) }));
    act(() => {
      (container.querySelector('.as-ds-calendar__day-button[tabindex="0"]') as unknown as { focus(): void }).focus();
    });
    press("ArrowRight", false);
    press("Enter");
    expect(changes.at(-1)).toEqual({ start: "2026-11-20", end: "2026-11-20" });
    await waitForRender(() => {
      expect(announced()).toBe("Range starts Friday, November 20, 2026. Move to the last day and press Enter.");
    });

    press("ArrowDown");
    press("Enter");
    expect(changes.at(-1)).toEqual({ start: "2026-11-20", end: "2026-11-27" });
    await waitForRender(() => {
      expect(announced()).toBe("Selected November 20 to Friday, November 27, 2026, 8 days.");
    });
    for (const day of ["2026-11-20", "2026-11-23", "2026-11-27"]) {
      expect(cell(day)?.className, day).toContain("as-ds-calendar__day--selected");
    }
    expect(cell("2026-11-28")?.className).not.toContain("as-ds-calendar__day--selected");

    press("ArrowRight", true);
    press("ArrowRight", true);
    press("ArrowRight", true);
    press("ArrowRight", true);
    expect(changes.at(-1)).toEqual({ start: "2026-11-20", end: "2026-12-01" });
    expect(active()?.getAttribute("data-date")).toBe("2026-12-01");
    expect(title()).toBe("December 2026");
    await waitForRender(() => {
      expect(announced()).toBe("Selected November 20 to Tuesday, December 1, 2026, 12 days. December 2026.");
    });
    expect(active()?.getAttribute("aria-label")).toBe("Tuesday, December 1, 2026, no events, selected");

    press("Enter");
    expect(changes.at(-1)).toEqual({ start: "2026-11-20", end: "2026-12-01" });
  });

  // Catches a selection the app holds being ignored, or a click inside the calendar changing it without the app's say.
  it("draws the selection the app holds and leaves it to the app", () => {
    const changes: Array<CalendarRange | null> = [];
    render(calendar({ selection: { start: "2026-11-02", end: "2026-11-04" }, onSelectionChange: (range) => changes.push(range) }));
    expect(cell("2026-11-03")?.className).toContain("as-ds-calendar__day--selected");
    expect(cell("2026-11-02")?.className).toContain("as-ds-calendar__day--range-start");
    expect(cell("2026-11-04")?.className).toContain("as-ds-calendar__day--range-end");
    act(() => {
      (container.querySelector('.as-ds-calendar__day-button[tabindex="0"]') as unknown as { focus(): void }).focus();
    });
    press("Enter");
    press("Enter");
    expect(changes).toEqual([
      { start: "2026-11-19", end: "2026-11-19" },
      { start: "2026-11-19", end: "2026-11-19" },
    ]);
    expect(cell("2026-11-03")?.className).toContain("as-ds-calendar__day--selected");
    expect(cell("2026-11-19")?.className).not.toContain("as-ds-calendar__day--selected");
  });
});

describe("Calendar team days", () => {
  // Catches a day boundary taken from UTC, the browser's zone or the offset before a clock change: each event sits on a day that differs from its UTC day and from the day its zone's other offset would give.
  it.each([
    {
      zone: "America/Los_Angeles",
      // 07:30 UTC on 2 November, the day after the clock went back: 23:30 PST on 1 November.
      event: { id: "late", title: "Late review", start: "2026-11-02T07:30:00Z", end: "2026-11-02T08:00:00Z" },
      day: "2026-11-01",
      wrong: "2026-11-02",
      time: "11:30 PM",
    },
    {
      zone: "Australia/Sydney",
      // 13:30 UTC on 4 October, the day the clock went forward: 00:30 AEDT on 5 October.
      event: { id: "early", title: "Early sync", start: "2026-10-04T13:30:00Z", end: "2026-10-04T14:00:00Z" },
      day: "2026-10-05",
      wrong: "2026-10-04",
      time: "12:30 AM",
    },
  ])("puts an event on the team's day in $zone across its clock change", ({ zone, event, day, wrong, time }) => {
    const events: CalendarEvent[] = [event];
    render(calendar({ timeZone: zone, events, date: day }));
    expect(cell(day)?.textContent).toContain(event.title);
    expect(cell(day)?.textContent).toContain(time);
    expect(cell(wrong)?.textContent ?? "").not.toContain(event.title);
    expect(container.querySelector(`.as-ds-calendar__day-button[data-date="${day}"]`)?.getAttribute("aria-label")).toContain("1 event");
    expect(container.querySelector(".as-ds-calendar__day-list")?.textContent).toContain(event.title);
  });
});

describe("Calendar events", () => {
  // Six on one day: three more than the three a day shows by default.
  const busy: CalendarEvent[] = Array.from({ length: 6 }, (_, index) => ({
    id: `busy-${String(index)}`,
    title: `Busy ${String(index + 1)}`,
    start: `2026-11-18T1${String(index + 4)}:00:00Z`,
    end: `2026-11-18T1${String(index + 4)}:30:00Z`,
  }));

  // Catches a day's events out of time order, a cap that shows them all, and a "+N more" that strands focus in a closed popover.
  it("shows a day's events in time order, caps them with +N more, and hands focus back when the rest close", async () => {
    render(calendar({ events: [...busy].reverse() }));
    const day = cell("2026-11-18");
    const text = day?.textContent ?? "";
    expect(text.indexOf("Busy 1")).toBeLessThan(text.indexOf("Busy 2"));
    expect(text.indexOf("Busy 2")).toBeLessThan(text.indexOf("Busy 3"));
    expect(text).not.toContain("Busy 4");
    const more = day?.querySelector(".as-ds-calendar__more") as (Element & { focus(): void; click(): void }) | null;
    // Named in full for a screen reader, with no native title for the browser to show late.
    expect(more?.textContent).toBe("+3 more events");
    expect(more?.hasAttribute("title")).toBe(false);
    act(() => {
      more?.focus();
      more?.click();
    });
    await waitForRender(() => {
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Busy 6");
    });
    // The popover sits outside the calendar, so it carries the class the calendar's colours are set on, beside forma's own.
    const popover = document.querySelector('[role="dialog"]');
    expect(popover?.closest(".as-ds-calendar")).toBeNull();
    expect(popover?.classList.contains("as-ds-calendar__popover")).toBe(true);
    expect(popover?.className).toMatch(/fc-forma-/);
    act(() => {
      document.querySelector('[role="dialog"]')?.dispatchEvent(new page.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await waitForRender(() => {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(active()?.classList.contains("as-ds-calendar__more")).toBe(true);
    });
  });

  /** Opens the busy day's "+N more" and waits for its popover. */
  async function openMore(): Promise<Element | null> {
    const more = cell("2026-11-18")?.querySelector(".as-ds-calendar__more") as Control | null;
    act(() => {
      more?.click();
    });
    await waitForRender(() => {
      expect(document.querySelector(".as-ds-calendar__popover")).not.toBeNull();
    });
    return document.querySelector(".as-ds-calendar__popover");
  }

  // Catches "+N more" drawn in the page's default colours under a dark theme: FullCalendar puts it at the end of the body, outside the app's Theme.
  it("draws the +N more popover in the theme the calendar sits in", async () => {
    render(
      <Theme theme="g100">
        {calendar({ events: busy })}
      </Theme>,
    );
    const popover = await openMore();
    expect(popover?.closest(".as-ds-calendar")).toBeNull();
    expect(popover?.classList.contains("cds--g100")).toBe(true);
  });

  // Catches an open "+N more" left floating over a month that has turned to counts when the calendar narrows past 42rem.
  it("closes the +N more popover when the calendar turns compact", async () => {
    let width = 1000;
    const measured = vi.spyOn(page.HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const wide = this.classList.contains("as-ds-calendar") ? width : 0;
      return { x: 0, y: 0, left: 0, top: 0, right: wide, bottom: 0, width: wide, height: 0, toJSON: () => ({}) } as never;
    });
    try {
      render(calendar({ events: busy }));
      expect(await openMore()).not.toBeNull();
      width = 500;
      act(() => {
        page.dispatchEvent(new page.Event("resize"));
      });
      await waitForRender(() => {
        expect(document.querySelector(".as-ds-calendar__popover")).toBeNull();
      });
    } finally {
      measured.mockRestore();
    }
  });

  // Catches a chip that drops its time, secondary line or hover text, an href that does not navigate, or a choice that never reaches the app.
  it("draws each chip's time, title, secondary line and hover text, links an href and reports a choice", () => {
    const chosen: string[] = [];
    render(
      calendar({
        events: [
          { id: "plan", title: "Planning", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z", secondary: "Room 4", hint: "Quarterly planning" },
          { id: "doc", title: "Read the brief", start: "2026-11-18T17:00:00Z", end: "2026-11-18T17:30:00Z", href: "/briefs/7" },
        ],
        onEventSelect: (id) => chosen.push(id),
      }),
    );
    const chips = [...container.querySelectorAll(".as-ds-calendar__grid .as-ds-calendar__event")];
    const plan = chips.find((chip) => chip.textContent?.includes("Planning"));
    // The words shown, then the day and time a screen reader would not otherwise hear, then the hover text.
    expect(plan?.textContent).toBe("9:00 AMPlanningRoom 4, Wednesday, November 18, 9:00 AM to 10:00 AM, Quarterly planning");
    const doc = chips.find((chip) => chip.textContent?.includes("Read the brief"));
    expect(doc?.closest("a")?.getAttribute("href")).toBe("/briefs/7");
    act(() => {
      (plan?.closest('[role="button"]') as unknown as { click(): void }).click();
    });
    expect(chosen).toEqual(["plan"]);
  });

  // Catches an external link that opens in the same tab, loses its real href (no middle-click or copy), leaks the opener, or never tells a screen reader it opens a tab.
  it("opens an event marked newTab in a new tab as a real link, in the grid and the day list", async () => {
    render(
      calendar({
        date: "2026-11-18",
        events: [{ id: "ext", title: "Vendor call", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z", href: "https://example.com/c/1", newTab: true }],
      }),
    );
    await waitForRender(() => {
      expect(container.querySelector('.as-ds-calendar__grid a[target="_blank"]')).not.toBeNull();
    });
    for (const link of [
      container.querySelector(".as-ds-calendar__grid a[target]"),
      container.querySelector(".as-ds-calendar__day-list a"),
    ]) {
      expect(link?.getAttribute("href")).toBe("https://example.com/c/1");
      expect(link?.getAttribute("target")).toBe("_blank");
      expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
      expect(link?.textContent).toContain("(opens in a new tab)");
    }
  });
});

describe("Calendar states and views", () => {
  // Catches a switcher an app cannot narrow, so a screen with its own week view shows two switchers, or a calendar that opens on a view it was not offered.
  it("offers only the views asked, drops the switcher for one, and opens on the first offered", () => {
    render(calendar({ views: ["month"] }));
    expect(container.querySelector(".as-ds-calendar__views")).toBeNull();
    expect(container.querySelector(".as-ds-calendar__views-compact")).toBeNull();
    act(() => {
      root?.unmount();
    });
    render(calendar({ views: ["day", "week"] }));
    const names = [...container.querySelectorAll(".as-ds-calendar__views button")].map((each) => each.textContent ?? "");
    // Shortest first, as Outlook, Google and Apple order them; with no month offered, the first opens.
    expect(names).toEqual(["Day", "Week"]);
    expect(container.querySelector(".as-ds-calendar")?.getAttribute("data-view")).toBe("day");
    act(() => {
      root?.unmount();
    });
    // In that order whatever order the app names them in.
    render(calendar({ views: ["month", "week", "day", "workWeek"] }));
    expect([...container.querySelectorAll(".as-ds-calendar__views button")].map((each) => each.textContent ?? "")).toEqual([
      "Day",
      "Work week",
      "Week",
      "Month",
    ]);
    expect(() => {
      renderToString(calendar({ views: [] }));
    }).toThrow(DesignSystemRefusal);
  });

  // Catches a calendar left open that keeps calling yesterday today, sends Today back to it, or moves the dates under the reader.
  it("turns to the new day at the team's midnight: Today, its mark and the shaded days", () => {
    vi.useFakeTimers();
    try {
      // 23:58 on Monday 30 November in New York.
      vi.setSystemTime(new Date("2026-12-01T04:58:00Z"));
      render(calendar({ now: undefined, shadePast: true }));
      const said = (day: string) => cell(day)?.querySelector("button")?.getAttribute("aria-label");
      expect(said("2026-11-30")).toBe("Monday, November 30, 2026, no events, today");
      act(() => {
        vi.advanceTimersByTime(3 * 60_000);
      });
      expect(title()).toBe("November 2026");
      expect(said("2026-11-30")).toBe("Monday, November 30, 2026, no events");
      expect(said("2026-12-01")).toBe("Tuesday, December 1, 2026, no events, today");
      expect(cell("2026-11-30")?.classList.contains("as-ds-calendar__day--past")).toBe(true);
      act(() => {
        button("Today")?.click();
      });
      expect(title()).toBe("December 2026");
    } finally {
      vi.useRealTimers();
    }
  });

  // Catches a grid drawn on a move that takes its now from the instant the calendar opened: its now line goes back to that hour.
  it("reads the clock again on each move", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-20T04:59:50Z") });
    try {
      render(calendar({ now: undefined }));
      vi.setSystemTime(new Date("2026-11-20T05:00:10Z"));
      key("]");
      key("[");
      expect(cell("2026-11-20")?.querySelector("button")?.getAttribute("aria-label")).toBe("Friday, November 20, 2026, no events, today");
    } finally {
      vi.useRealTimers();
    }
  });

  // Catches past days drawn like the days to come when the app asked for them shaded, or shaded when it did not.
  it("tints the days before today only when shadePast is asked", () => {
    render(calendar({ shadePast: true }));
    expect(cell("2026-11-18")?.classList.contains("as-ds-calendar__day--past")).toBe(true);
    expect(cell("2026-11-19")?.classList.contains("as-ds-calendar__day--past")).toBe(false);
    expect(cell("2026-11-20")?.classList.contains("as-ds-calendar__day--past")).toBe(false);
    act(() => {
      root?.render(calendar());
    });
    expect(container.querySelector(".as-ds-calendar__day--past")).toBeNull();
  });

  it("shows the empty state when no event falls on the shown days, with the day's empty text", () => {
    render(calendar({ events: [{ id: "far", title: "Far off", start: "2027-03-01T15:00:00Z", end: "2027-03-01T16:00:00Z" }] }));
    expect(container.querySelector('[data-cf="screen-state"][data-state="empty"]')?.textContent).toContain("Add a meeting to see it here.");
    expect(container.querySelector(".as-ds-calendar__day-list")?.textContent).toContain("Nothing on this day.");
  });

  // Catches a skeleton that flashes on a quick read, a wait no screen reader hears once it shows, or a grid shown while its events are still coming.
  it("holds the grid's place unseen at first, then shows a skeleton and a loading state while loading", async () => {
    render(calendar({ loading: true }));
    const loading = container.querySelector(".as-ds-calendar__loading");
    expect(loading?.getAttribute("data-shown")).toBe("false");
    expect(container.querySelector('.as-ds-calendar__skeleton[aria-hidden="true"]')).not.toBeNull();
    expect(container.querySelector('[data-cf="screen-state"][data-state="loading"]')).toBeNull();
    expect(container.querySelector(".as-ds-calendar__grid")?.hasAttribute("hidden")).toBe(true);
    await waitForRender(() => {
      expect(container.querySelector(".as-ds-calendar__loading")?.getAttribute("data-shown")).toBe("true");
    });
    expect(container.querySelector('[data-cf="screen-state"][data-state="loading"]')).not.toBeNull();
    // `ScreenState` holds its own indicator for its own wait once the calendar mounts it.
    await waitForRender(() => {
      expect(container.querySelector('[data-cf="screen-state"][data-state="loading"]')?.textContent).toContain("Loading events");
    });
    expect(container.querySelector(".as-ds-calendar__day-list")).toBeNull();
  });

  // Catches the month flashing on a day click: the app takes the click as a selection, refetches, and hands the calendar `loading` with no events; a grid that hides for its skeleton, redraws from empty or remounts blanks the whole screen.
  it("holds the grid and its events across a day click, a selection and a refetch of the dates drawn", () => {
    const planning: CalendarEvent = { id: "plan", title: "Planning", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" };
    const review: CalendarEvent = { id: "review", title: "Review", start: "2026-11-20T14:00:00Z", end: "2026-11-20T15:00:00Z" };
    render(calendar({ events: [planning], selection: null }));
    const grid = container.querySelector(".as-ds-calendar__grid");
    const drawn = grid?.firstElementChild;
    expect(drawn).not.toBeNull();
    const held = (): void => {
      expect(container.querySelector(".as-ds-calendar__grid")).toBe(grid);
      expect(container.querySelector(".as-ds-calendar__grid")?.firstElementChild).toBe(drawn);
      expect(grid?.hasAttribute("hidden")).toBe(false);
      expect(container.querySelector(".as-ds-calendar__loading")).toBeNull();
      expect(cell("2026-11-18")?.textContent).toContain("Planning");
    };

    act(() => {
      (container.querySelector('.as-ds-calendar__day-button[data-date="2026-11-18"]') as Control | null)?.click();
    });
    held();
    // The app's answer to the click: the day selected, and its read of the same month under way with no events yet.
    act(() => {
      root?.render(calendar({ events: [], loading: true, selection: { start: "2026-11-18", end: "2026-11-18" } }));
    });
    held();
    expect(grid?.getAttribute("aria-busy")).toBe("true");
    expect(cell("2026-11-18")?.className).toContain("as-ds-calendar__day--selected");
    // The read lands as a new list.
    act(() => {
      root?.render(calendar({ events: [{ ...planning }, review], selection: { start: "2026-11-18", end: "2026-11-18" } }));
    });
    held();
    expect(grid?.hasAttribute("aria-busy")).toBe(false);
    expect(cell("2026-11-20")?.textContent).toContain("Review");

    // Other dates have no events of their own drawn yet: they wait in the skeleton, so last month's events never stand for theirs.
    act(() => {
      root?.render(calendar({ events: [], loading: true, date: "2026-12-10" }));
    });
    expect(container.querySelector(".as-ds-calendar__loading")).not.toBeNull();
    expect(container.querySelector(".as-ds-calendar__grid")?.hasAttribute("hidden")).toBe(true);

    // Catches a calendar that remembered only the last dates drawn: back on November while its read runs, it showed the skeleton.
    act(() => {
      root?.render(calendar({ events: [], date: "2026-12-10" }));
    });
    act(() => {
      root?.render(calendar({ events: [], loading: true, date: "2026-11-18" }));
    });
    expect(container.querySelector(".as-ds-calendar__loading")).toBeNull();
    expect(container.querySelector(".as-ds-calendar__grid")?.hasAttribute("hidden")).toBe(false);
    expect(cell("2026-11-20")?.textContent).toContain("Review");
  });

  // Catches a week start the grid ignores and a work week that shows the weekend.
  it("starts weeks on the day asked, and titles the week, work week and day views", () => {
    render(calendar({ weekStart: 1 }));
    expect(container.querySelector('[role="cell"][data-date]')?.getAttribute("data-date")).toBe("2026-10-26");
    act(() => {
      root?.render(calendar({ view: "week" }));
    });
    // Intl writes a thin space either side of the range dash.
    expect(title()).toBe("November 15\u2009–\u200921, 2026");
    act(() => {
      root?.render(calendar({ view: "workWeek" }));
    });
    expect(container.querySelectorAll('[role="columnheader"]').length).toBeGreaterThan(0);
    const headers = [...container.querySelectorAll('[role="columnheader"]')].map((header) => header.textContent ?? "").join(" ");
    expect(headers).toContain("Mon");
    expect(headers).not.toContain("Sun");
    expect(headers).not.toContain("Sat");
    act(() => {
      root?.render(calendar({ view: "day" }));
    });
    expect(title()).toBe("Thursday, November 19, 2026");
  });

  // Catches navigation that never reaches the app, or a title change no screen reader hears.
  it("reports and says each move by the toolbar and the t, [ and ] keys", async () => {
    const places: unknown[] = [];
    render(calendar({ onNavigate: (place) => places.push(place) }));
    // Carbon's icon button names itself by its tooltip's text.
    const next = [...container.querySelectorAll("button")].find((button) => {
      const named = document.getElementById(button.getAttribute("aria-labelledby") ?? "");
      return (named?.textContent ?? button.getAttribute("aria-label") ?? "") === "Next month (])";
    });
    expect(next).toBeDefined();
    act(() => {
      (next as unknown as { click(): void }).click();
    });
    expect(places.at(-1)).toEqual({ view: "month", date: "2026-12-19" });
    expect(title()).toBe("December 2026");
    await waitForRender(() => {
      expect(announced()).toBe("December 2026.");
    });
    act(() => {
      container.querySelector(".as-ds-calendar")?.dispatchEvent(new page.KeyboardEvent("keydown", { key: "t", bubbles: true }));
    });
    expect(places.at(-1)).toEqual({ view: "month", date: "2026-11-19" });
    act(() => {
      container.querySelector(".as-ds-calendar")?.dispatchEvent(new page.KeyboardEvent("keydown", { key: "[", bubbles: true }));
    });
    expect(places.at(-1)).toEqual({ view: "month", date: "2026-10-19" });
  });

  // Catches a held ] queueing every month it passes, read long after the key came up.
  it("says only the month a held ] stopped at", async () => {
    render(calendar({}));
    const heard: string[] = [];
    const region = container.querySelector('[data-cf="announcer"]');
    const watch = new page.MutationObserver(() => heard.push(region?.textContent ?? ""));
    watch.observe(region as never, { childList: true, characterData: true, subtree: true });
    const key = (type: string, repeat = false): void => {
      act(() => {
        container.querySelector(".as-ds-calendar")?.dispatchEvent(new page.KeyboardEvent(type, { key: "]", repeat, bubbles: true }));
      });
    };
    for (let step = 0; step < 3; step += 1) key("keydown", true);
    expect(title()).toBe("February 2027");
    key("keyup");
    await waitForRender(() => {
      expect(announced()).toBe("February 2027.");
    });
    watch.disconnect();
    expect(heard.filter((each) => each !== "")).toEqual(["February 2027."]);
  });

  it("refuses a style or className, and refuses to render outside the app's announcer", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const hatch of [{ style: {} }, { className: "x" }]) {
        expect(() => {
          render(calendar(hatch as Partial<CalendarProps>));
        }).toThrow(DesignSystemRefusal);
        root = undefined;
      }
      expect(() => {
        render(<Calendar label="Team calendar" events={[]} empty={EMPTY} timeZone="America/New_York" now={NOW} />);
      }).toThrow(DesignSystemRefusal);
      root = undefined;
    } finally {
      quiet.mockRestore();
    }
  });
});

describe("Calendar on the server", () => {
  // Catches markup the browser cannot adopt: a title, today mark or selection drawn only after mount, or a mismatch React recovers from by rendering again.
  it("server-renders the month with today, the selection and the events, and hydrates without a mismatch", () => {
    const props: Partial<CalendarProps> = {
      events: [{ id: "a", title: "Standup", start: "2026-11-18T14:00:00Z", end: "2026-11-18T14:30:00Z" }],
      selection: { start: "2026-11-09", end: "2026-11-11" },
    };
    const html = renderToString(calendar(props));
    expect(html).toContain("November 2026");
    expect(html).toContain('aria-current="date"');
    expect(html).toContain("Standup");
    expect(html.match(/as-ds-calendar__day--selected/g)).toHaveLength(3);
    // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is React's own server render of literals in this file, never ingested input; hydration needs it in place
    container.innerHTML = html;
    const recovered: unknown[] = [];
    act(() => {
      root = hydrateRoot(container as unknown as Parameters<typeof hydrateRoot>[0], calendar(props), {
        onRecoverableError: (error) => recovered.push(error),
      });
    });
    expect(recovered).toEqual([]);
    expect(container.querySelector('.as-ds-calendar__day-button[tabindex="0"]')?.closest('[aria-hidden="true"]')).toBeNull();
  });
});

type Control = Element & { focus(): void; click(): void };

/** A key pressed on the calendar itself, as a reader with focus anywhere inside it would. */
function key(name: string, on: Element | null = container.querySelector(".as-ds-calendar")): void {
  act(() => {
    on?.dispatchEvent(new page.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  });
}

/** A button's name: its own label, or the tooltip Carbon names an icon button by. */
function nameOf(button: { getAttribute(name: string): string | null; textContent: string | null }): string {
  const named = document.getElementById(button.getAttribute("aria-labelledby") ?? "");
  return named?.textContent ?? button.getAttribute("aria-label") ?? button.textContent ?? "";
}

function button(name: string): Control | undefined {
  return [...container.querySelectorAll("button")].find((each) => nameOf(each) === name) as Control | undefined;
}

function view(): string | null | undefined {
  return container.querySelector(".as-ds-calendar")?.getAttribute("data-view");
}

describe("Calendar toolbar", () => {
  // Catches a Today, Previous or Next whose key is not in its name or its aria-keyshortcuts, and an app's own controls placed before the view switcher.
  it("names Today, Previous and Next with their keys, and puts the app's controls after the view switcher", () => {
    render(calendar({ toolbar: <button type="button">Categories</button> }));
    const today = button("Today");
    expect(today?.getAttribute("aria-keyshortcuts")).toBe("t");
    expect(container.querySelector(".as-ds-calendar__nav")?.textContent).toContain("Today (t)");
    expect(button("Previous month ([)")?.getAttribute("aria-keyshortcuts")).toBe("[");
    expect(button("Next month (])")?.getAttribute("aria-keyshortcuts")).toBe("]");
    const order = [...container.querySelectorAll(".as-ds-calendar__toolbar button")].map((each) => nameOf(each));
    // Today, then back, then forward, as Outlook, Google and Apple place them.
    expect(order.slice(0, 3)).toEqual(["Today", "Previous month ([)", "Next month (])"]);
    expect(order.indexOf("Categories")).toBeGreaterThan(order.indexOf("Month"));
    act(() => {
      root?.render(calendar({ view: "day" }));
    });
    expect(button("Previous day ([)")).toBeDefined();
  });

  // Catches t, [ or ] moving the dates but leaving focus on a control the move did not change, so a screen reader hears nothing of where it went.
  it("puts focus on the title after t, [ and ]", () => {
    render(calendar());
    key("]");
    expect(title()).toBe("December 2026");
    expect(active()?.classList.contains("as-ds-calendar__title")).toBe(true);
    key("t");
    expect(title()).toBe("November 2026");
    expect(active()?.classList.contains("as-ds-calendar__title")).toBe(true);
  });

  // Catches d, w or m doing nothing, going to a view the app did not offer, leaving focus off the view's own control, or firing while the reader types.
  it("switches to the day, work week and month with d, w and m, on the views offered, and puts focus on the view's control", () => {
    render(calendar({ toolbar: <input aria-label="Find" /> }));
    key("d");
    expect(view()).toBe("day");
    expect(active()?.textContent).toBe("Day");
    key("w");
    expect(view()).toBe("workWeek");
    expect(active()?.textContent).toBe("Work week");
    key("m");
    expect(view()).toBe("month");
    expect(active()?.textContent).toBe("Month");
    key("w", container.querySelector('input[aria-label="Find"]'));
    expect(view()).toBe("month");
    expect(container.querySelector(".as-ds-calendar__help")?.textContent).toContain("D, W, M switch to the day, work week, month view.");
    act(() => {
      root?.unmount();
    });
    render(calendar({ views: ["month", "week"] }));
    key("w");
    expect(view()).toBe("week");
    key("d");
    expect(view()).toBe("week");
  });
});

describe("Calendar opening view", () => {
  /** Saturday 21 November 2026, a day off in a Monday-to-Friday week. */
  const SATURDAY = new Date("2026-11-21T15:00:00Z");

  // Catches a work week that opens on a weekend with today out of sight, the rule reaching the day or month, or an asked view the calendar ignores.
  it("opens on the view asked, the week for a work week that would hide today, and the month when none is asked", () => {
    for (const [props, expected] of [
      [{}, "month"],
      [{ defaultView: "workWeek" }, "workWeek"],
      [{ defaultView: "workWeek", now: SATURDAY }, "week"],
      [{ defaultView: "workWeek", now: SATURDAY, views: ["workWeek", "day"] }, "workWeek"],
      [{ defaultView: "day", now: SATURDAY }, "day"],
      [{ defaultView: "month", now: SATURDAY }, "month"],
      [{ defaultView: "day", views: ["month", "week"] }, "month"],
    ] as Array<[Partial<CalendarProps>, string]>) {
      render(calendar(props));
      expect(view(), JSON.stringify(props)).toBe(expected);
      act(() => {
        root?.unmount();
      });
    }
    root = undefined;
  });
});

describe("Calendar month capacity", () => {
  const busy: CalendarEvent[] = Array.from({ length: 6 }, (_, index) => ({
    id: `busy-${String(index)}`,
    title: `Busy ${String(index + 1)}`,
    start: `2026-11-18T1${String(index + 4)}:00:00Z`,
    end: `2026-11-18T1${String(index + 4)}:30:00Z`,
  }));

  // Catches a dayMaxEvents the grid ignores, and one that would hide every event behind "+N more".
  it("shows the number of events a day is asked to before +N more, and refuses fewer than one", () => {
    render(calendar({ events: busy, dayMaxEvents: 2 }));
    expect(cell("2026-11-18")?.querySelector(".as-ds-calendar__more")?.textContent).toBe("+4 more events");
    expect(() => {
      renderToString(calendar({ dayMaxEvents: 0 }));
    }).toThrow(DesignSystemRefusal);
  });
});

describe("Calendar event popup", () => {
  const events: CalendarEvent[] = [
    { id: "plan", title: "Planning", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z", secondary: "Room 4", repeats: true },
    { id: "lunch", title: "Lunch", start: "2026-11-18T17:00:00Z", end: "2026-11-18T18:00:00Z" },
  ];

  function event(id: string): Control | null {
    return container.querySelector(`.as-ds-calendar__grid [data-event-id="${id}"]`) as Control | null;
  }

  /** The calendar with an app panel, which is what makes an event open a popup. */
  function withPanel(props: Partial<CalendarProps>): ReactNode {
    return calendar({ eventPanel: (shown) => <button type="button">Edit {shown.title}</button>, ...props });
  }

  function popup(): Control | null {
    return container.querySelector('.as-ds-calendar__popup[role="dialog"]') as Control | null;
  }

  function open(id: string): void {
    act(() => {
      event(id)?.click();
    });
  }

  // Catches a popup forced on an app that gave it no content: without eventPanel an event keeps the shipped behaviour, a choice reported and nothing opened.
  it("opens no popup without eventPanel, and reports the choice alone", () => {
    const chosen: string[] = [];
    render(calendar({ events, onEventSelect: (id) => chosen.push(id) }));
    expect(event("plan")?.getAttribute("aria-haspopup")).toBeNull();
    open("plan");
    expect(popup()).toBeNull();
    expect(chosen).toEqual(["plan"]);
  });

  // Catches an event that opens nothing, a dialog no screen reader can name, focus left behind on the grid, details the app gave left out, a popup drawn outside the calendar's colours, or a choice that never reaches the app.
  it("opens a dialog named by the event's title, with its time, place, series and the app's panel, and reports the choice", async () => {
    const chosen: string[] = [];
    render(withPanel({ events, onEventSelect: (id) => chosen.push(id), eventPanel: (shown) => <button type="button">Edit {shown.title}</button> }));
    expect(event("plan")?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(event("plan")?.getAttribute("aria-expanded")).toBe("false");
    open("plan");
    const dialog = popup();
    expect(document.getElementById(dialog?.getAttribute("aria-labelledby") ?? "")?.textContent).toBe("Planning");
    expect(dialog?.textContent).toContain("Wednesday, November 18, 9:00 AM to 10:00 AM");
    expect(dialog?.textContent).toContain("Room 4");
    expect(dialog?.textContent).toContain("Repeats");
    expect(dialog?.textContent).toContain("Edit Planning");
    // Inside the calendar, so forma's colours, set on it as Carbon's, reach the popup.
    expect(dialog?.closest(".as-ds-calendar")).not.toBeNull();
    await waitForRender(() => {
      expect(active()).toBe(popup());
      expect(event("plan")?.getAttribute("aria-expanded")).toBe("true");
    });
    expect(chosen).toEqual(["plan"]);
  });

  // Catches Escape or Close leaving the popup open, or closing it with focus dropped on the page's body.
  it("closes on Escape and on Close, handing focus back to the event", async () => {
    render(withPanel({ events }));
    open("plan");
    key("Escape", popup());
    expect(popup()).toBeNull();
    await waitForRender(() => {
      expect(active()?.closest("[data-event-id]")?.getAttribute("data-event-id")).toBe("plan");
    });
    open("lunch");
    act(() => {
      button("Close")?.click();
    });
    expect(popup()).toBeNull();
    await waitForRender(() => {
      expect(active()?.closest("[data-event-id]")?.getAttribute("data-event-id")).toBe("lunch");
    });
  });

  // Catches a popup a press elsewhere leaves open, one that pulls focus back after the reader pressed somewhere else, or an event whose second click reopens it.
  it("closes on a press elsewhere without moving focus, and toggles closed on its own event", () => {
    render(withPanel({ events }));
    open("plan");
    act(() => {
      document.body.dispatchEvent(new page.Event("pointerdown", { bubbles: true }));
    });
    expect(popup()).toBeNull();
    expect(active()?.closest("[data-event-id]") ?? null).toBeNull();
    open("plan");
    expect(popup()).not.toBeNull();
    act(() => {
      event("plan")?.dispatchEvent(new page.Event("pointerdown", { bubbles: true }));
    });
    open("plan");
    expect(popup()).toBeNull();
  });

  // Catches a press that lands between FullCalendar drawing an event and its mount callback marking it: read off the mark, the toggle reopens the popup it should close.
  it("knows a pressed event before its mount marks are set, by the face it draws with", () => {
    render(withPanel({ events }));
    const plan = event("plan");
    open("plan");
    expect(popup()).not.toBeNull();
    plan?.removeAttribute("data-event-id");
    plan?.removeAttribute("data-event-key");
    act(() => {
      plan?.dispatchEvent(new page.Event("pointerdown", { bubbles: true }));
    });
    act(() => {
      plan?.click();
    });
    expect(popup()).toBeNull();
  });

  // Catches a popup left open over other dates or another view, over an event the app has taken away, or after focus has moved on past it.
  it("closes when the dates or view change, when its event is gone, and when focus moves on", async () => {
    render(withPanel({ events }));
    open("plan");
    key("]");
    expect(popup()).toBeNull();
    key("[");
    open("plan");
    key("d");
    expect(popup()).toBeNull();
    key("m");
    open("plan");
    act(() => {
      root?.render(withPanel({ events: events.filter((each) => each.id !== "plan") }));
    });
    expect(popup()).toBeNull();
    act(() => {
      root?.render(withPanel({ events }));
    });
    open("plan");
    await waitForRender(() => {
      expect(active()).toBe(popup());
    });
    act(() => {
      button("Today")?.focus();
    });
    expect(popup()).toBeNull();
  });

  // Catches a popup that keeps its wide-screen side when the window narrows to a phone and runs off the screen's edge (DSN-21).
  it("goes below its event when the window narrows to a phone while it is open", async () => {
    const box = (): string => container.querySelector(".as-ds-calendar__popup-box")?.className ?? "";
    page.happyDOM.setViewport({ width: 1280, height: 800 });
    try {
      render(withPanel({ events }));
      open("plan");
      expect(box()).toContain("cds--popover--right-start");
      await act(async () => {
        page.happyDOM.setViewport({ width: 375, height: 800 });
        await page.happyDOM.waitUntilComplete();
      });
      expect(box()).toContain("cds--popover--bottom");
      expect(box()).not.toContain("cds--popover--caret");
      // The calendar's width, not the event's, so the popup cannot hang past either edge.
      const anchor = container.querySelector(".as-ds-calendar__popup-anchor")?.getAttribute("style") ?? "";
      expect(anchor).toContain("left: 0px");
      expect(anchor).toContain("width: 100%");
      expect(popup()).not.toBeNull();
    } finally {
      page.happyDOM.setViewport({ width: 1024, height: 768 });
    }
  });

  // Catches a keyboard reader who cannot open an event: Enter on it must do what a click does.
  it("opens with Enter on the event, as a click does", () => {
    render(withPanel({ events }));
    act(() => {
      event("plan")?.focus();
    });
    key("Enter", event("plan"));
    expect(popup()).not.toBeNull();
  });
});

describe("Calendar event faces", () => {
  // Catches a block that leads with its time and clips its title, an all-day chip that prints a time, or a series a screen reader cannot tell from a one-off.
  it("draws a timed block title first, an all-day chip on one line with no time, and names each by its words then its time", () => {
    render(
      calendar({
        view: "week",
        date: "2026-11-18",
        events: [
          { id: "review", title: "Design review", start: "2026-11-18T14:00:00Z", end: "2026-11-18T17:00:00Z", repeats: true },
          { id: "off", title: "Offsite", start: "2026-11-18", end: "2026-11-19", allDay: true },
        ],
      }),
    );
    const faces = [...container.querySelectorAll(".as-ds-calendar__grid .as-ds-calendar__event")];
    const review = faces.find((face) => face.textContent?.includes("Design review"));
    const off = faces.find((face) => face.textContent?.includes("Offsite"));
    expect(review?.firstElementChild?.textContent).toBe("Design review");
    expect(review?.textContent).toContain(", Wednesday, November 18, 9:00 AM to 12:00 PM, Repeats");
    expect(off?.querySelector(".as-ds-calendar__event-time")).toBeNull();
    expect(off?.textContent).toBe("Offsite, Wednesday, November 18, all day");
  });

  // Catches an event that says it is a button and does nothing when pressed, and one whose hint only a pointer can then reach.
  it("draws an event nothing answers as a note, its hint still shown on keyboard focus, and as a button once the app listens", () => {
    const events: CalendarEvent[] = [
      { id: "review", title: "Design review", hint: "Bring the mockups", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" },
      { id: "plan", title: "Plan", href: "/plans/1", start: "2026-11-19T14:00:00Z", end: "2026-11-19T15:00:00Z" },
    ];
    render(calendar({ events }));
    expect(container.querySelector('.as-ds-calendar__grid [data-event-id="review"][role="button"]')).toBeNull();
    expect(container.querySelector('.as-ds-calendar__grid a[href="/plans/1"]')).not.toBeNull();
    const note = container.querySelector('.as-ds-calendar__grid [role="note"][tabindex="0"]') as Control | null;
    expect(note?.textContent).toContain("Design review");
    act(() => {
      note?.focus();
    });
    expect(container.querySelector(".as-ds-calendar__hint")?.textContent).toBe("Bring the mockups");
    act(() => {
      root?.render(calendar({ events, onEventSelect: () => undefined }));
    });
    expect(container.querySelector('.as-ds-calendar__grid [data-event-id="review"][role="button"]')).not.toBeNull();
    expect(container.querySelector('.as-ds-calendar__grid [role="note"]')).toBeNull();
  });

  // Catches a hint only moving the pointer can put away, and one that goes as the pointer reaches it to read or scroll (WCAG 1.4.13).
  it("puts a hovered hint away on Escape wherever focus is, and keeps it under the pointer and as it scrolls", () => {
    render(calendar({ events: [{ id: "review", title: "Design review", hint: "Bring the mockups", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" }] }));
    const hint = () => container.querySelector(".as-ds-calendar__hint");
    const over = (on: ReturnType<typeof container.querySelector>): void => {
      act(() => {
        on?.dispatchEvent(new page.PointerEvent("pointerover", { bubbles: true }));
      });
    };
    const review = container.querySelector('.as-ds-calendar__grid [data-event-id="review"]');
    over(review);
    over(hint());
    expect(hint()?.textContent).toBe("Bring the mockups");
    act(() => {
      hint()?.closest(".cds--popover-content")?.dispatchEvent(new page.Event("scroll"));
    });
    expect(hint()).not.toBeNull();
    act(() => {
      document.body.dispatchEvent(new page.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(hint()).toBeNull();
    over(review);
    over(container.querySelector(".as-ds-calendar__title"));
    expect(hint()).toBeNull();
  });

  // Catches a hint left to the browser's own title tooltip, which waits before it shows and never shows on keyboard focus: the calendar shows it at once, on hover and on focus, and leaves no native title behind.
  it("shows an event's hint at once on hover and on focus, and leaves no native title", () => {
    render(
      calendar({
        events: [
          { id: "review", title: "Design review", hint: "Bring the mockups", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" },
          { id: "plain", title: "Plain", start: "2026-11-19T14:00:00Z", end: "2026-11-19T15:00:00Z" },
        ],
      }),
    );
    const review = container.querySelector('.as-ds-calendar__grid [data-event-id="review"]') as Control | null;
    const plain = container.querySelector('.as-ds-calendar__grid [data-event-id="plain"]') as Control | null;
    expect(container.querySelector(".as-ds-calendar__grid [title]")).toBeNull();
    const hint = (): string | null | undefined => container.querySelector(".as-ds-calendar__hint")?.textContent;
    expect(hint()).toBeUndefined();
    act(() => {
      plain?.dispatchEvent(new page.PointerEvent("pointerover", { bubbles: true }));
    });
    // An event with no hint shows its title, which its block may cut short.
    expect(hint()).toBe("Plain");
    act(() => {
      review?.focus();
    });
    expect(hint()).toBe("Bring the mockups");
    // Catches a hint left floating where its event was once the grid draws other dates: the event is gone from under it.
    act(() => {
      root?.render(
        calendar({
          date: "2026-12-10",
          events: [{ id: "review", title: "Design review", hint: "Bring the mockups", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" }],
        }),
      );
    });
    expect(hint()).toBeUndefined();
  });

  // Catches the bare "<" FullCalendar draws on the piece of an event that began in an earlier week: with nothing beside it, it reads as a stray mark, and a timed piece shows a start time that is not on its row.
  it("says the day an event began on its piece in a later week, beside FullCalendar's continuation mark", () => {
    render(
      calendar({
        events: [
          { id: "trip", title: "Trip", start: "2026-11-20", end: "2026-11-25", allDay: true },
          { id: "shift", title: "Night shift", start: "2026-11-21T23:00:00Z", end: "2026-11-23T03:00:00Z" },
        ],
      }),
    );
    const pieces = (id: string): string[] =>
      [...container.querySelectorAll(`.as-ds-calendar__grid [data-event-id="${id}"] .as-ds-calendar__event-time`)].map((each) => each.textContent ?? "");
    // Its first week draws no time for an all-day event; the next week's piece says when it began.
    expect(pieces("trip")).toEqual(["From Nov 20"]);
    expect(pieces("shift")).toEqual(["6:00 PM", "From Nov 21"]);
  });

  // Catches an event's days cut off at a year: a lease in its third year gone from its day's count and list, with an end it does not have in its name.
  it("draws, counts, lists and names an event of years on every day it is on, and to the day it ends", () => {
    render(calendar({ events: [{ id: "lease", title: "Lease", start: "2024-01-01", end: "2027-07-01", allDay: true }] }));
    expect(cell("2026-11-18")?.querySelector("button")?.getAttribute("aria-label")).toBe("Wednesday, November 18, 2026, 1 event");
    expect(container.querySelector(".as-ds-calendar__day-list")?.textContent).toContain("Lease");
    expect(container.querySelector(".as-ds-calendar__empty")).toBeNull();
    const piece = container.querySelector('.as-ds-calendar__grid [data-event-id="lease"]');
    expect(piece?.textContent).toContain("Monday, January 1, 2024 to Wednesday, June 30, 2027, all day");
    expect(piece?.querySelector(".as-ds-calendar__event-time")?.textContent).toBe("From Jan 1, 2024");
  });

  // Catches an event to midnight on January 1 naming that day with no year, since its last instant is in the year before.
  it("names both years of an event that ends as a new year starts", () => {
    expect(whenLabel({ id: "eve", title: "Year end", start: "2026-12-31T22:00:00-05:00", end: "2027-01-01T00:00:00-05:00" }, "America/New_York")).toBe(
      "Thursday, December 31, 2026, 10:00 PM to Friday, January 1, 2027, 12:00 AM",
    );
  });

  // Catches the calendar walking every day of an event: one of a hundred years would cost 36,500 days on each render.
  it("spends no more on an event of a hundred years than on one of the days drawn", () => {
    const daysWritten = (start: string, end: string): number => {
      const written = vi.spyOn(Date.prototype, "toISOString");
      try {
        renderToString(calendar({ events: [{ id: "long", title: "Long", start, end, allDay: true }] }));
        return written.mock.calls.length;
      } finally {
        written.mockRestore();
      }
    };
    expect(daysWritten("1980-01-01", "2080-01-01")).toBe(daysWritten("2026-10-01", "2027-02-01"));
  });

  // Catches an event that ends at midnight counted on the day it does not reach.
  it("leaves an event that ends at midnight off the next day", () => {
    render(calendar({ events: [{ id: "late", title: "Late shift", start: "2026-11-18T23:00:00Z", end: "2026-11-19T05:00:00Z" }] }));
    expect(cell("2026-11-18")?.querySelector("button")?.getAttribute("aria-label")).toBe("Wednesday, November 18, 2026, 1 event");
    expect(cell("2026-11-19")?.querySelector("button")?.getAttribute("aria-label")).toBe("Thursday, November 19, 2026, no events, today");
  });

  // Catches a colour outside Carbon's tag palette reaching the grid, a colour the grid never draws, and a layer colour refused only once its chunk loads, far from the render that passed it.
  it("draws an event in its tag colour and refuses an event or layer colour outside the palette on the first render", () => {
    render(calendar({ events: [{ id: "teal", title: "Teal", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z", color: "teal" }] }));
    expect(container.querySelector('.as-ds-calendar__grid [data-event-id="teal"]')?.getAttribute("style")).toContain("--cds-tag-color-teal");
    expect(() => {
      renderToString(calendar({ events: [{ id: "x", title: "X", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z", color: "orange" as "teal" }] }));
    }).toThrow(DesignSystemRefusal);
    // A server render loads no feature, so this refusal is the calendar's own.
    expect(() => {
      renderToString(calendar({ layers: [{ id: "team", label: "Team", color: "chartreuse" as "teal" }] }));
    }).toThrow(DesignSystemRefusal);
  });

  // Catches an untitled event drawn as a blank block, and a row with no end or a start no clock reads breaking the grid.
  it("titles an event with no title and leaves off one with no time it can draw", () => {
    render(
      calendar({
        events: [
          { id: "blank", title: "  ", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" },
          { id: "broken", title: "Broken", start: "2026-11-18T16:00:00Z", end: "" },
          { id: "garbled", title: "Garbled", start: "soon", end: "2026-11-18T18:00:00Z" },
        ],
      }),
    );
    expect(cell("2026-11-18")?.textContent).toContain("(No title)");
    expect(container.textContent).not.toContain("Broken");
    expect(container.textContent).not.toContain("Garbled");
  });

  // Catches one event that ends before it starts taking the whole screen down, or left off with nobody told.
  it("leaves off a timed event that ends before it starts, draws the rest, and reports it once", () => {
    const reported = vi.fn();
    vi.stubGlobal("reportError", reported);
    const events: CalendarEvent[] = [
      { id: "backwards", title: "Backwards", start: "2026-11-18T16:00:00Z", end: "2026-11-18T15:00:00Z" },
      { id: "endless", title: "Endless", start: "2026-11-18T16:00:00Z", end: "" },
      { id: "instant", title: "Reminder", start: "2026-11-18T16:00:00Z", end: "2026-11-18T16:00:00Z" },
    ];
    render(calendar({ view: "week", events }));
    act(() => {
      root?.render(calendar({ view: "week", events: [...events] }));
    });
    expect(container.textContent).toContain("Reminder");
    expect(container.textContent).not.toContain("Backwards");
    expect(reported.mock.calls.map(([error]) => (error as Error).message)).toEqual([
      'Calendar: event "backwards" ends before it starts, so it is not drawn.',
      'Calendar: event "endless" has no start or end that reads as a date, so it is not drawn.',
    ]);
  });

  // Catches the ended session's events drawn from the calendar's own held copy while the next person's are still on their way.
  it("lets go of the events it holds as the session ends, before and after the app does", () => {
    const events: CalendarEvent[] = [{ id: "review", title: "Payroll review", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" }];
    render(calendar({ events }));
    act(() => {
      root?.render(calendar({ events: [], loading: true }));
    });
    expect(container.textContent, "held through a refetch").toContain("Payroll review");
    act(() => {
      root?.render(calendar({ events }));
    });
    act(() => {
      endSession();
    });
    act(() => {
      root?.render(calendar({ events: [], loading: true }));
    });
    expect(container.textContent).not.toContain("Payroll review");
  });

  // Catches a session ending between the calendar's first render, which keeps the events, and its listening for the end.
  it("holds no events when the session ends as it mounts", () => {
    const events: CalendarEvent[] = [{ id: "review", title: "Payroll review", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" }];
    function End(): ReactNode {
      useLayoutEffect(() => {
        endSession();
      }, []);
      return null;
    }
    render(<><End />{calendar({ events })}</>);
    act(() => {
      root?.render(<><End />{calendar({ events: [], loading: true })}</>);
    });
    expect(container.textContent).not.toContain("Payroll review");
  });

  // Catches an early, late or overnight event drawn out of sight, and an event on a day not shown stretching the grid.
  it("widens the hours to every timed event on the days shown, and only those", () => {
    const rows = (): Array<string | null> => [...container.querySelectorAll("[data-time]")].map((slot) => slot.getAttribute("data-time"));
    // 05:15 to 06:00 in New York on the day shown, and an event at 03:00 the day before.
    const early = { id: "early", title: "Early", start: "2026-11-18T10:15:00Z", end: "2026-11-18T11:00:00Z" };
    const before = { id: "before", title: "Before", start: "2026-11-17T08:00:00Z", end: "2026-11-17T09:00:00Z" };
    render(calendar({ view: "day", date: "2026-11-18", events: [early, before] }));
    expect(rows()[0]).toBe("05:00:00");
    act(() => {
      root?.render(calendar({ view: "day", date: "2026-11-17", events: [early] }));
    });
    expect(rows()[0]).toBe("07:00:00");
    // 22:00 on the 18th to 01:00 on the 19th: the evening to midnight, and the morning from midnight.
    const overnight = { id: "late", title: "Late", start: "2026-11-19T03:00:00Z", end: "2026-11-19T06:00:00Z" };
    act(() => {
      root?.render(calendar({ view: "day", date: "2026-11-18", events: [overnight] }));
    });
    expect(rows()[0]).toBe("00:00:00");
    expect(rows().at(-1)).toBe("23:30:00");
  });

  // Catches working hours an app read badly (a missing clock, a day that ends before it starts) leaving the time grid undrawn or empty.
  it("draws nine to five when the working hours do not read", () => {
    render(calendar({ view: "day", workingHours: { days: [1, 2, 3, 4, 5], start: "nine", end: "17:00" } }));
    const times = [...container.querySelectorAll("[data-time]")].map((slot) => slot.getAttribute("data-time"));
    expect(times[0]).toBe("07:00:00");
    expect(times).not.toContain("19:00:00");
    expect(times).toContain("18:30:00");
  });
});

describe("Calendar states beyond loading", () => {
  // Catches a failed read drawn as an empty grid, which reads as free time, or the empty state shown over a failure.
  it("draws the failure in the grid's place and withholds the grid, the empty state and the day list", () => {
    render(calendar({ failure: { kind: "error", correlationId: "req-7" } }));
    expect(container.querySelector('[data-cf="screen-state"][data-state="error"]')?.textContent).toContain("req-7");
    expect(container.querySelector(".as-ds-calendar__grid")?.hasAttribute("hidden")).toBe(true);
    expect(container.querySelector('[data-cf="screen-state"][data-state="empty"]')).toBeNull();
    expect(container.querySelector(".as-ds-calendar__day-list")).toBeNull();
    expect(container.querySelector(".as-ds-calendar__zone")).toBeNull();
  });

  // Catches times shown with no zone named, an IANA id where a person reads a name, or a clock change on the dates shown left unsaid.
  it("names the zone the times are in under the grid, and the change when a clock changes on the dates shown", () => {
    // December's six weeks, 29 November to 9 January, all in standard time.
    render(calendar({ date: "2026-12-10" }));
    expect(container.querySelector(".as-ds-calendar__zone")?.textContent).toBe("Times are in Eastern Standard Time.");
    act(() => {
      root?.render(calendar({ view: "week", date: "2026-11-04" }));
    });
    expect(container.querySelector(".as-ds-calendar__zone")?.textContent).toBe(
      "Times are in Eastern Daylight Time, then Eastern Standard Time from Sunday, November 1.",
    );
  });

  // Catches a skip link that rewrites the page's URL fragment, or lands focus nowhere a reader can carry on from.
  it("skips past the grid to the block under it, leaving the URL as it was", () => {
    render(calendar());
    const before = page.location.href;
    act(() => {
      (container.querySelector(".as-ds-calendar__skip") as Control | null)?.click();
    });
    expect(active()?.classList.contains("as-ds-calendar__after")).toBe(true);
    expect(page.location.href).toBe(before);
  });
});

describe("Calendar drawn range", () => {
  // Catches an app never told the first days drawn, told twice of one range (a refetch per render), or not given the neighbours to fetch ahead.
  it("reports the drawn days after mount and on each change, never twice for the same days, with the days a step either side", () => {
    const ranges: CalendarRangeChange[] = [];
    const onRangeChange = (range: CalendarRangeChange): void => {
      ranges.push(range);
    };
    render(calendar({ defaultView: "week", onRangeChange }));
    expect(ranges).toEqual([
      {
        start: "2026-11-15",
        end: "2026-11-21",
        previous: { start: "2026-11-08", end: "2026-11-14" },
        next: { start: "2026-11-22", end: "2026-11-28" },
      },
    ]);
    // A new callback, the same days: nothing new to fetch.
    act(() => {
      root?.render(calendar({ defaultView: "week", onRangeChange: (range) => ranges.push(range) }));
    });
    // Another day inside the same week draws the same days.
    act(() => {
      root?.render(calendar({ defaultView: "week", date: "2026-11-20", onRangeChange }));
    });
    expect(ranges).toHaveLength(1);
    act(() => {
      root?.render(calendar({ defaultView: "week", onRangeChange }));
    });
    expect(ranges).toHaveLength(1);
    key("]");
    expect(ranges).toHaveLength(2);
    expect(ranges.at(-1)).toMatchObject({ start: "2026-11-22", end: "2026-11-28", previous: { start: "2026-11-15" } });
    key("[");
    expect(ranges).toHaveLength(3);
    expect(ranges.at(-1)).toMatchObject({ start: "2026-11-15", end: "2026-11-21" });
  });
});

describe("Calendar shortcuts", () => {
  function onBody(name: string, init: Record<string, unknown> = {}, on: Element = document.body): void {
    act(() => {
      on.dispatchEvent(new page.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init }));
    });
  }

  // Catches the shipped calendar answering keys typed elsewhere on the page when the app did not opt in.
  it("answers no key pressed outside the calendar unless shortcuts is asked", () => {
    render(calendar());
    onBody("]");
    onBody("j");
    expect(title()).toBe("November 2026");
  });

  // Catches a page-wide key that does nothing, steals focus from the page, or goes to a view the app does not offer.
  it("binds t, j or n, k or p and a letter per offered view page-wide, leaving focus where it was", () => {
    render(calendar({ shortcuts: true }));
    for (const [name, shown] of [
      ["j", "December 2026"],
      ["n", "January 2027"],
      ["k", "December 2026"],
      ["p", "November 2026"],
      ["]", "December 2026"],
      ["t", "November 2026"],
    ] as const) {
      onBody(name);
      expect(title(), name).toBe(shown);
    }
    expect(active()).toBe(document.body);
    for (const [name, shown] of [
      ["d", "day"],
      ["w", "week"],
      ["x", "workWeek"],
      ["m", "month"],
      ["a", "month"],
      ["y", "month"],
    ] as const) {
      onBody(name);
      expect(view(), name).toBe(shown);
    }
    expect(active()).toBe(document.body);
  });

  // Catches a page-wide key stolen from a field, a menu or a dialog, from an input method mid-word, from a browser or system shortcut, or from a handler that already took it.
  it("leaves a key alone in a field, a menu or a dialog, while composing, with a modifier, or once handled", () => {
    const field = document.createElement("input");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const notEditable = document.createElement("div");
    notEditable.setAttribute("contenteditable", "false");
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    const inMenu = document.createElement("span");
    menu.append(inMenu);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const taken = document.createElement("div");
    taken.addEventListener("keydown", (event) => {
      event.preventDefault();
    });
    document.body.append(field, editable, notEditable, menu, dialog, taken);
    try {
      render(calendar({ shortcuts: true }));
      onBody("j", {}, field);
      onBody("j", {}, editable);
      onBody("j", {}, inMenu);
      onBody("j", {}, dialog);
      onBody("j", {}, taken);
      onBody("j", { isComposing: true });
      onBody("j", { ctrlKey: true });
      onBody("j", { metaKey: true });
      onBody("j", { altKey: true });
      expect(title()).toBe("November 2026");
      // Shift alone and an element marked not editable still answer.
      onBody("j", { shiftKey: true }, notEditable);
      expect(title()).toBe("December 2026");
    } finally {
      for (const each of [field, editable, notEditable, menu, dialog, taken]) each.remove();
    }
  });

  // Catches page-wide keys no reader can discover: none on the controls for assistive technology, and no list of them on ?.
  it("names each control's keys and lists every key on ?, handing focus back when the list closes", async () => {
    render(calendar({ shortcuts: true }));
    expect(button("Today")?.getAttribute("aria-keyshortcuts")).toBe("t");
    expect(button("Previous month ([)")?.getAttribute("aria-keyshortcuts")).toBe("[ k p");
    expect(button("Next month (])")?.getAttribute("aria-keyshortcuts")).toBe("] j n");
    const switches = [...container.querySelectorAll(".as-ds-calendar__views button")];
    expect(switches.map((each) => each.getAttribute("aria-keyshortcuts"))).toEqual(["d", "x", "w", "m"]);
    const before = button("Today");
    act(() => {
      before?.focus();
    });
    onBody("?", { shiftKey: true }, before as Element);
    const list = (): Element | null => document.querySelector(".as-ds-calendar__shortcuts");
    expect(list()?.textContent).toContain("Next month");
    expect(list()?.textContent).toContain("Work week view");
    expect(list()?.textContent).toContain("Show these shortcuts");
    // A key pressed with the list open belongs to the list.
    onBody("j", {}, list() as Element);
    expect(title()).toBe("November 2026");
    act(() => {
      (document.querySelector(".cds--modal-close") as Control | null)?.click();
    });
    await waitForRender(() => {
      expect(list()).toBeNull();
      expect(active()).toBe(before);
    });
  });

  // Catches the keys the calendar binds without the opt-in changing with it: t, [, ], d, w and m still answer inside the calendar.
  it("keeps the shipped keys inside the calendar with shortcuts asked", () => {
    render(calendar({ shortcuts: true }));
    key("]");
    expect(title()).toBe("December 2026");
    key("d");
    expect(view()).toBe("day");
  });
});

describe("Calendar stylesheet", () => {
  const scss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "calendar.scss"), "utf8");
  const theme = readFileSync(createRequire(import.meta.url).resolve("@fullcalendar/react/themes/forma/theme.css"), "utf8");

  // Catches a forma class renamed by a FullCalendar upgrade, which would leave a rule styling nothing, and a forma font size left in place of Carbon's type scale.
  it("names only forma classes the pinned theme has, and replaces each forma font size with a Carbon type token", () => {
    const named = new Set(scss.match(/fc-forma-[\w-]+/g) ?? []);
    for (const name of named) {
      if (scss.includes(`--${name}`)) continue;
      expect(theme, name).toMatch(new RegExp(`\\.${name}\\b`));
    }
    const sized = [...theme.matchAll(/([^{}]+)\{[^}]*font-size[^}]*\}/g)].flatMap((rule) => rule[1]?.match(/fc-forma-\w+/g) ?? []);
    expect(sized.length).toBeGreaterThan(0);
    for (const name of sized) expect(scss, name).toMatch(new RegExp(`\\.${name}\\b`));
    expect(scss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(scss).not.toMatch(/font-size\s*:/);
    expect(scss).not.toMatch(/font-weight\s*:\s*\d/);
  });
});
