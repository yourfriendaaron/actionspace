// @vitest-environment happy-dom
/**
 * The calendar's rail features (`research/calendar/FEATURES.md` "layers" and
 * "miniMonth"): the "Calendars" legend hides and shows each layer's events,
 * kept by the app or by the feature, gives a layer's colour to its events
 * that set none (the calendar itself refuses a colour outside Carbon's tags); the small month
 * follows the calendar's day, steps on its own, walks by the WAI-ARIA date
 * grid's keys with one tab stop and moves the calendar to the day chosen.
 * Each feature renders alone through `./support/calendar-feature.tsx`, and a
 * real `Calendar` draws both, the legend above the month.
 */

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { AnnouncerProvider } from "../src/announce.js";
import { Calendar, type CalendarEvent, type CalendarLayer, type CalendarProps } from "../src/calendar/index.js";
import layers from "../src/calendar/features/layers.js";
import miniMonth from "../src/calendar/features/mini-month.js";
import { baseFrame, featureContext, renderFeature, type RenderedFeature } from "./support/calendar-feature.js";
import { waitForRender } from "./support/wait-for-render.js";

const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;
type Control = Element & { focus(): void; click(): void };
type Box = Control & { readonly checked: boolean };

const LAYERS: CalendarLayer[] = [
  { id: "team", label: "Team", color: "teal" },
  { id: "holidays", label: "Holidays" },
];
const STANDUP: CalendarEvent = { id: "standup", title: "Standup", start: "2026-11-18T14:00:00Z", end: "2026-11-18T14:15:00Z", layer: "team" };
const REVIEW: CalendarEvent = { id: "review", title: "Review", start: "2026-11-18T16:00:00Z", end: "2026-11-18T17:00:00Z", layer: "team", color: "red" };
const HOLIDAY: CalendarEvent = { id: "holiday", title: "Holiday", start: "2026-11-26", end: "2026-11-27", allDay: true, layer: "holidays" };
const LOOSE: CalendarEvent = { id: "loose", title: "Loose", start: "2026-11-19T14:00:00Z", end: "2026-11-19T15:00:00Z" };
const STRAY: CalendarEvent = { id: "stray", title: "Stray", start: "2026-11-20T14:00:00Z", end: "2026-11-20T15:00:00Z", layer: "gone" };
const EVENTS = [STANDUP, REVIEW, HOLIDAY, LOOSE, STRAY];

let rendered: RenderedFeature | undefined;

afterEach(() => {
  rendered?.unmount();
  rendered = undefined;
});

function withProps(props: Partial<CalendarProps>, overrides: Parameters<typeof featureContext>[0] = {}): ReturnType<typeof featureContext> {
  const base = featureContext(overrides);
  return { ...base, props: { ...base.props, ...props } };
}

function checkbox(label: string): Box | undefined {
  return [...(rendered?.container.querySelectorAll("label") ?? [])].find((each) => each.textContent === label)?.parentElement?.querySelector(
    "input",
  ) as Box | undefined;
}

/** A button's name: Carbon's icon button names itself by its tooltip's text. */
function nameOf(button: { getAttribute(name: string): string | null; readonly textContent: string | null }): string {
  const named = document.getElementById(button.getAttribute("aria-labelledby") ?? "");
  return named?.textContent ?? button.getAttribute("aria-label") ?? button.textContent ?? "";
}

describe("layers", () => {
  // Catches a hidden layer whose events still draw, an event outside every listed layer that is dropped, and a layer colour that overrides an event's own or never applies.
  it("leaves the hidden layers' events out and gives a layer's colour to its events that set none", () => {
    rendered = renderFeature(layers, { context: withProps({ layers: LAYERS, hiddenLayers: ["holidays"] }), frame: baseFrame(EVENTS) });
    const drawn = rendered.frame().events;
    expect(drawn.map((event) => event.id)).toEqual(["standup", "review", "loose", "stray"]);
    expect(drawn.find((event) => event.id === "standup")?.color).toBe("teal");
    expect(drawn.find((event) => event.id === "review")?.color).toBe("red");
    expect(drawn.find((event) => event.id === "loose")?.color).toBeUndefined();
  });

  // Catches an uncontrolled legend whose checkbox does not hide or show its layer, or that never tells the app.
  it("keeps its own hidden layers when the app passes none, and tells the app of each change", () => {
    const onHiddenLayersChange = vi.fn();
    rendered = renderFeature(layers, { context: withProps({ layers: LAYERS, onHiddenLayersChange }), frame: baseFrame(EVENTS) });
    const legend = rendered.container.querySelector('section[aria-label="Calendars"] fieldset');
    expect(legend?.querySelector("legend")?.textContent).toBe("Calendars");
    expect(checkbox("Team")?.checked).toBe(true);
    expect(checkbox("Holidays")?.checked).toBe(true);

    act(() => {
      checkbox("Team")?.click();
    });
    expect(onHiddenLayersChange).toHaveBeenLastCalledWith(["team"]);
    expect(checkbox("Team")?.checked).toBe(false);
    expect(rendered.frame().events.map((event) => event.id)).toEqual(["holiday", "loose", "stray"]);

    act(() => {
      checkbox("Team")?.click();
    });
    expect(onHiddenLayersChange).toHaveBeenLastCalledWith([]);
    expect(rendered.frame().events.map((event) => event.id)).toEqual(["standup", "review", "holiday", "loose", "stray"]);
  });

  // Catches a controlled legend that hides a layer the app has not hidden, or drops an id the app keeps hidden.
  it("follows hiddenLayers when the app passes it, keeping ids the app hides that name no listed layer", () => {
    const onHiddenLayersChange = vi.fn();
    const props = { layers: LAYERS, hiddenLayers: ["archived"], onHiddenLayersChange };
    rendered = renderFeature(layers, { context: withProps(props), frame: baseFrame(EVENTS) });
    act(() => {
      checkbox("Holidays")?.click();
    });
    expect(onHiddenLayersChange).toHaveBeenLastCalledWith(["archived", "holidays"]);
    // The app has not hidden it yet, so it stays drawn and checked.
    expect(checkbox("Holidays")?.checked).toBe(true);
    expect(rendered.frame().events.some((event) => event.id === "holiday")).toBe(true);

    rendered.rerender({ context: withProps({ ...props, hiddenLayers: ["archived", "holidays"] }) });
    expect(checkbox("Holidays")?.checked).toBe(false);
    expect(rendered.frame().events.some((event) => event.id === "holiday")).toBe(false);
  });

  // Catches a legend with every layer hidden that leaves the reader no word on why the grid is empty, or no way back.
  it('says "All calendars hidden" with every layer hidden, and shows them all again', () => {
    rendered = renderFeature(layers, { context: withProps({ layers: LAYERS }), frame: baseFrame(EVENTS) });
    expect(rendered.container.textContent).not.toContain("All calendars hidden");
    act(() => {
      checkbox("Team")?.click();
    });
    act(() => {
      checkbox("Holidays")?.click();
    });
    expect(rendered.container.textContent).toContain("All calendars hidden");
    expect(rendered.frame().events.map((event) => event.id)).toEqual(["loose", "stray"]);
    const showAll = [...rendered.container.querySelectorAll("button")].find((each) => each.textContent === "Show all") as Control | undefined;
    act(() => {
      showAll?.click();
    });
    expect(rendered.container.textContent).not.toContain("All calendars hidden");
    expect(rendered.frame().events).toHaveLength(5);
  });

  // Catches Show all dropping an id the app keeps hidden for a layer it does not list.
  it("shows every listed layer from Show all and leaves the app's other hidden ids alone", () => {
    const onHiddenLayersChange = vi.fn();
    const hiddenLayers = ["archived", ...LAYERS.map((layer) => layer.id)];
    rendered = renderFeature(layers, { context: withProps({ layers: LAYERS, hiddenLayers, onHiddenLayersChange }), frame: baseFrame(EVENTS) });
    act(() => {
      ([...(rendered?.container.querySelectorAll("button") ?? [])].find((each) => each.textContent === "Show all") as Control | undefined)?.click();
    });
    expect(onHiddenLayersChange.mock.calls).toEqual([[["archived"]]]);
  });

  // Catches an empty list that draws an empty legend, and a frame rebuilt on a render that changed nothing.
  it("draws no panel for layers: [] and keeps the frame's identity while nothing changes", () => {
    const frame = baseFrame(EVENTS);
    const context = withProps({ layers: [] });
    rendered = renderFeature(layers, { context, frame });
    expect(rendered.frame()).toBe(frame);
    expect(rendered.container.querySelector("section")).toBeNull();

    rendered.rerender({ context: withProps({ layers: LAYERS }) });
    const first = rendered.frame();
    rendered.rerender({ frame });
    expect(rendered.frame()).toBe(first);
  });

  // Catches a legend whose own title doubles the disclosure's "Calendars" on a narrow calendar.
  it("hides the legend's own title when the calendar is compact", () => {
    rendered = renderFeature(layers, { context: withProps({ layers: LAYERS }, { compact: true }) });
    expect(rendered.container.querySelector("legend")?.className).toBe("cds--visually-hidden");
  });
});

describe("miniMonth", () => {
  function grid(): Element | null | undefined {
    return rendered?.container.querySelector('section[aria-label="Month"] [role="grid"]');
  }
  function title(): string | null | undefined {
    const id = grid()?.getAttribute("aria-labelledby");
    return id == null ? undefined : rendered?.container.querySelector(`[id="${id}"]`)?.textContent;
  }
  function tabStop(): Control | undefined {
    const stops = [...(grid()?.querySelectorAll('button[tabindex="0"]') ?? [])];
    expect(stops).toHaveLength(1);
    return stops[0] as Control | undefined;
  }
  function dayButton(label: string): Control | undefined {
    return [...(grid()?.querySelectorAll("button") ?? [])].find((each) => each.getAttribute("aria-label") === label) as Control | undefined;
  }
  function stepButton(label: string): Control | undefined {
    return [...(rendered?.container.querySelectorAll("button") ?? [])].find((each) => nameOf(each) === label) as Control | undefined;
  }

  // Catches a month that opens away from the calendar's day, marks no today or drawn days, or puts more than one day in the tab order.
  it("shows the calendar's month with today, the drawn days and one tab stop on the focused day", () => {
    const context = featureContext({ view: "week", day: "2026-11-20" });
    rendered = renderFeature(miniMonth, { context });
    expect(rendered.frame().rail.map((panel) => panel.id)).toEqual(["miniMonth"]);
    expect(title()).toBe("November 2026");
    expect(grid()?.querySelectorAll("tbody td")).toHaveLength(42);
    expect(grid()?.querySelector("thead th")?.getAttribute("abbr")).toBe("Sunday");
    expect(tabStop()?.getAttribute("aria-label")).toBe("Friday, November 20, 2026");
    expect(dayButton("Wednesday, November 18, 2026")?.getAttribute("aria-current")).toBe("date");
    expect(dayButton("Friday, November 20, 2026")?.parentElement?.getAttribute("aria-selected")).toBe("true");
    const drawn = [...(grid()?.querySelectorAll(".as-ds-calendar-mini-month__day--drawn") ?? [])].map((each) => each.textContent);
    expect(drawn).toEqual(["15", "16", "17", "18", "19", "20", "21"]);
  });

  // Catches previous and next that move the calendar too, and a month that stops following the calendar's day.
  it("steps its own month without moving the calendar, and follows the calendar's day when it changes", () => {
    const context = featureContext({ day: "2026-11-18" });
    rendered = renderFeature(miniMonth, { context });
    act(() => {
      stepButton("Next month")?.click();
    });
    expect(title()).toBe("December 2026");
    expect(context.announce).toHaveBeenLastCalledWith("December 2026");
    expect(context.navigate).not.toHaveBeenCalled();
    act(() => {
      stepButton("Previous month")?.click();
    });
    act(() => {
      stepButton("Previous month")?.click();
    });
    expect(title()).toBe("October 2026");

    // A render with the same day keeps the month the reader stepped to.
    rendered.rerender({ context: featureContext({ day: "2026-11-18" }) });
    expect(title()).toBe("October 2026");
    rendered.rerender({ context: featureContext({ day: "2027-02-03" }) });
    expect(title()).toBe("February 2027");
    expect(tabStop()?.getAttribute("aria-label")).toBe("Wednesday, February 3, 2027");
  });

  // Catches a held Next month queueing every month it passed, read out long after the key came up.
  it("says only the month a held key stopped at, once it comes up", () => {
    const context = featureContext({ day: "2026-11-18" });
    rendered = renderFeature(miniMonth, { context });
    const key = (type: string, repeat = false): void => {
      act(() => {
        stepButton("Next month")?.dispatchEvent(new page.KeyboardEvent(type, { key: "Enter", repeat, bubbles: true, cancelable: true }));
        if (type === "keydown") stepButton("Next month")?.click();
      });
    };
    key("keydown");
    key("keydown", true);
    key("keydown", true);
    expect(context.announce).toHaveBeenCalledTimes(1);
    key("keyup");
    expect(context.announce).toHaveBeenCalledTimes(2);
    expect(context.announce).toHaveBeenLastCalledWith("February 2027");
  });

  // Catches a grid that does not walk by the date grid's keys, leaves focus behind, or lets the calendar's own keys see the press.
  it("walks by arrows, Home, End, PageUp and PageDown, moving focus and the tab stop", () => {
    rendered = renderFeature(miniMonth, { context: featureContext({ day: "2026-11-18" }) });
    tabStop()?.focus();
    const walk: [string, boolean, string, string][] = [
      ["ArrowRight", false, "Thursday, November 19, 2026", "November 2026"],
      ["ArrowDown", false, "Thursday, November 26, 2026", "November 2026"],
      ["End", false, "Saturday, November 28, 2026", "November 2026"],
      ["Home", false, "Sunday, November 22, 2026", "November 2026"],
      ["ArrowUp", false, "Sunday, November 15, 2026", "November 2026"],
      ["ArrowLeft", false, "Saturday, November 14, 2026", "November 2026"],
      ["PageDown", false, "Monday, December 14, 2026", "December 2026"],
      ["PageUp", true, "Sunday, December 14, 2025", "December 2025"],
      ["PageDown", true, "Monday, December 14, 2026", "December 2026"],
      ["PageUp", false, "Saturday, November 14, 2026", "November 2026"],
    ];
    for (const [key, shift, day, month] of walk) {
      const event = new page.KeyboardEvent("keydown", { key, shiftKey: shift, bubbles: true, cancelable: true });
      act(() => {
        document.activeElement?.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement?.getAttribute("aria-label")).toBe(day);
      expect(tabStop()?.getAttribute("aria-label")).toBe(day);
      expect(title()).toBe(month);
    }
    const other = new page.KeyboardEvent("keydown", { key: "t", bubbles: true, cancelable: true });
    act(() => {
      document.activeElement?.dispatchEvent(other);
    });
    expect(other.defaultPrevented).toBe(false);
  });

  // Catches a chosen day that does not move the calendar, or moves it out of its view.
  it("moves the calendar to the day chosen, in its current view", () => {
    const context = featureContext({ view: "week", day: "2026-11-18" });
    rendered = renderFeature(miniMonth, { context });
    act(() => {
      stepButton("Next month")?.click();
    });
    act(() => {
      dayButton("Thursday, December 3, 2026")?.click();
    });
    expect(context.navigate).toHaveBeenCalledWith("week", "2026-12-03");
    expect(tabStop()?.getAttribute("aria-label")).toBe("Thursday, December 3, 2026");
  });
});

describe("Calendar with layers and miniMonth", () => {
  const NOW = new Date("2026-11-19T15:00:00Z");
  const EMPTY = { of: "meetings", firstStep: "Add a meeting to see it here." };
  let container: Element;
  let root: Root | undefined;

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

  function render(element: ReactNode): void {
    root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
    act(() => {
      root?.render(<AnnouncerProvider>{element}</AnnouncerProvider>);
    });
  }

  // Catches a real calendar that draws the panels out of the chain's order, ignores a hidden layer, or a mini month whose day does not move the grid.
  it("draws the legend above the small month, hides a layer's events, and moves to the day chosen", async () => {
    render(
      <Calendar
        label="Team calendar"
        events={[STANDUP, HOLIDAY]}
        empty={EMPTY}
        timeZone="America/New_York"
        now={NOW}
        layers={LAYERS}
        miniMonth
      />,
    );
    await waitForRender(() => {
      expect([...container.querySelectorAll(".as-ds-calendar__rail-panel")].map((each) => each.getAttribute("aria-label"))).toEqual([
        "Calendars",
        "Month",
      ]);
    });
    const events = (): (string | null)[] =>
      [...container.querySelectorAll(".as-ds-calendar__grid [data-event-id]")].map((each) => each.getAttribute("data-event-id"));
    expect(events()).toContain("standup");
    const team = [...container.querySelectorAll(".as-ds-calendar-layers label")]
      .find((each) => each.textContent === "Team")
      ?.parentElement?.querySelector("input") as Control | undefined;
    act(() => {
      team?.click();
    });
    await waitForRender(() => {
      expect(events()).not.toContain("standup");
    });
    expect(events()).toContain("holiday");
    const holidays = [...container.querySelectorAll(".as-ds-calendar-layers label")]
      .find((each) => each.textContent === "Holidays")
      ?.parentElement?.querySelector("input") as Control | undefined;
    act(() => {
      holidays?.click();
    });
    // Every layer hidden: the core's empty state stands in the grid, and the legend says why.
    await waitForRender(() => {
      expect(container.querySelector(".as-ds-calendar__empty")).not.toBeNull();
    });
    expect(container.querySelector(".as-ds-calendar-layers")?.textContent).toContain("All calendars hidden");

    const next = [...container.querySelectorAll(".as-ds-calendar-mini-month button")].find((each) => nameOf(each) === "Next month") as
      | Control
      | undefined;
    act(() => {
      next?.click();
    });
    const december = container.querySelector('.as-ds-calendar-mini-month [aria-label="Thursday, December 3, 2026"]') as Control | null;
    act(() => {
      december?.click();
    });
    await waitForRender(() => {
      expect(container.querySelector(".as-ds-calendar__title")?.textContent).toBe("December 2026");
    });
  });

  // Catches a phone-width calendar whose rail panels are not each behind their own disclosure, or whose legend repeats the disclosure's title.
  it("puts the legend and the small month behind their own disclosures on a phone", async () => {
    const measured = vi.spyOn(page.HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const wide = this.classList.contains("as-ds-calendar") ? 375 : 0;
      return { x: 0, y: 0, left: 0, top: 0, right: wide, bottom: 0, width: wide, height: 0, toJSON: () => ({}) } as never;
    });
    try {
      render(<Calendar label="Team calendar" events={[STANDUP]} empty={EMPTY} timeZone="America/New_York" now={NOW} layers={LAYERS} miniMonth />);
      await waitForRender(() => {
        expect(container.querySelector(".as-ds-calendar__rail--compact .as-ds-calendar-mini-month")).not.toBeNull();
      });
      const titles = [...container.querySelectorAll(".as-ds-calendar__rail--compact > li > button")].map((each) => each.textContent);
      expect(titles).toEqual(["Calendars", "Month"]);
      expect(container.querySelector(".as-ds-calendar-layers legend")?.className).toBe("cds--visually-hidden");
    } finally {
      measured.mockRestore();
    }
  });

  // Catches event dots all one blue that encode nothing: a layer with no colour of its own must mark its events' dots with its category colour, name it in the legend beside the same colour, and say it in each event's name, so the colour is never the only carrier.
  it("marks each layer's events with its category colour, names each colour in the legend, and leaves an event with no layer plain", async () => {
    const kinds: CalendarLayer[] = [
      { id: "email", label: "Email" },
      { id: "meeting", label: "Meeting" },
      { id: "call", label: "Call" },
      { id: "note", label: "Note" },
    ];
    const sync: CalendarEvent = { id: "sync", title: "Sync", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z", layer: "meeting" };
    const offsite: CalendarEvent = { id: "offsite", title: "Offsite", start: "2026-11-24", end: "2026-11-25", allDay: true, layer: "call" };
    render(
      <Calendar
        label="Team calendar"
        events={[sync, offsite, LOOSE]}
        empty={EMPTY}
        timeZone="America/New_York"
        now={NOW}
        layers={kinds}
        layersLabel="Activity"
        eventPanel={() => null}
      />,
    );
    await waitForRender(() => {
      expect(container.querySelector('.as-ds-calendar__rail-panel[aria-label="Activity"]')).not.toBeNull();
    });
    // The key: each label beside a swatch in its colour, in the order listed.
    expect(container.querySelector(".as-ds-calendar-layers legend")?.textContent).toBe("Activity");
    const key = [...container.querySelectorAll(".as-ds-calendar-layers__label")].map((each) => [
      each.textContent,
      each.querySelector(".as-ds-calendar-layers__swatch")?.className,
    ]);
    expect(key).toEqual([
      ["Email", "as-ds-calendar-layers__swatch as-ds-calendar__category--1"],
      ["Meeting", "as-ds-calendar-layers__swatch as-ds-calendar__category--2"],
      ["Call", "as-ds-calendar-layers__swatch as-ds-calendar__category--3"],
      ["Note", "as-ds-calendar-layers__swatch as-ds-calendar__category--4"],
    ]);
    // A month's timed line: FullCalendar's own dot takes the meeting's colour, and its name says the kind.
    const line = container.querySelector('.as-ds-calendar__grid [data-event-id="sync"]');
    expect(line?.classList.contains("as-ds-calendar__list-item")).toBe(true);
    expect(line?.querySelector(".as-ds-calendar__category--2")).not.toBeNull();
    expect(line?.textContent).toContain("Meeting");
    // An all-day chip draws the calendar's own dot in the call's colour.
    const chip = container.querySelector('.as-ds-calendar__grid [data-event-id="offsite"]');
    expect(chip?.querySelector(".as-ds-calendar__event-dot")?.className).toBe("as-ds-calendar__event-dot as-ds-calendar__category--3");
    expect(chip?.textContent).toContain("Call");
    // An event with no layer keeps today's look: no dot, no category, no kind said.
    const loose = container.querySelector('.as-ds-calendar__grid [data-event-id="loose"]');
    expect(loose?.querySelector('[class*="as-ds-calendar__category--"]')).toBeNull();
    expect(loose?.querySelector(".as-ds-calendar__event-dot")).toBeNull();
    // The popup names the kind beside its dot.
    act(() => {
      (chip?.closest('[role="button"]') as Control | null)?.click();
    });
    await waitForRender(() => {
      expect(container.querySelector('.as-ds-calendar__popup [class*="as-ds-calendar__category--3"]')?.parentElement?.textContent).toBe("Call");
    });
  });

  // Catches a layer past the palette's fourteenth colour taking one that already names another layer.
  it("gives a layer past the fourteenth no category colour", async () => {
    const many: CalendarLayer[] = Array.from({ length: 15 }, (_, index) => ({ id: `kind-${String(index + 1)}`, label: `Kind ${String(index + 1)}` }));
    render(<Calendar label="Team calendar" events={[]} empty={EMPTY} timeZone="America/New_York" now={NOW} layers={many} />);
    await waitForRender(() => {
      expect(container.querySelectorAll(".as-ds-calendar-layers__swatch")).toHaveLength(15);
    });
    const swatches = [...container.querySelectorAll(".as-ds-calendar-layers__swatch")].map((each) => each.className);
    expect(swatches[0]).toBe("as-ds-calendar-layers__swatch as-ds-calendar__category--1");
    expect(swatches[13]).toBe("as-ds-calendar-layers__swatch as-ds-calendar__category--14");
    expect(swatches[14]).toBe("as-ds-calendar-layers__swatch as-ds-calendar-layers__swatch--primary");
  });

  // Catches a key that mixes tag and category colours, which share hues, so two layers could show one colour, and an existing tagged key that changes look.
  it("gives no layer a category colour when any layer sets a tag colour", async () => {
    render(<Calendar label="Team calendar" events={[]} empty={EMPTY} timeZone="America/New_York" now={NOW} layers={LAYERS} />);
    await waitForRender(() => {
      expect(container.querySelectorAll(".as-ds-calendar-layers__swatch")).toHaveLength(2);
    });
    expect([...container.querySelectorAll(".as-ds-calendar-layers__swatch")].map((each) => each.className)).toEqual([
      "as-ds-calendar-layers__swatch as-ds-calendar-layers__swatch--teal",
      "as-ds-calendar-layers__swatch as-ds-calendar-layers__swatch--primary",
    ]);
  });
});
