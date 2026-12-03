// @vitest-environment happy-dom
/**
 * The `recurrence` feature (`research/calendar/FEATURES.md` "recurrence"):
 * each event with `repeat` becomes its occurrences on the drawn range, in the
 * team's wall time, written as instants with their offset.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { AnnouncerProvider } from "../src/announce.js";
import { Calendar, type CalendarEvent } from "../src/calendar/index.js";
import { keyFor, keyOf } from "../src/calendar/days.js";
import recurrence from "../src/calendar/features/recurrence.js";
import { baseFrame, featureContext, renderFeature, type RenderedFeature } from "./support/calendar-feature.js";
import { waitForRender } from "./support/wait-for-render.js";

const page = globalThis as unknown as Window;

let rendered: RenderedFeature | undefined;
const reportError = vi.fn();

afterEach(() => {
  rendered?.unmount();
  rendered = undefined;
  reportError.mockReset();
  vi.unstubAllGlobals();
});

/** Renders the feature on `events` over the days `start` to `end`, in `timeZone`. */
function expand(events: readonly CalendarEvent[], range: { start: string; end: string }, timeZone = "America/New_York"): RenderedFeature {
  rendered = renderFeature(recurrence, { context: featureContext({ timeZone, range }), frame: baseFrame(events) });
  return rendered;
}

function starts(feature: RenderedFeature): string[] {
  return feature.frame().events.map((event) => event.start);
}

describe("recurrence expansion", () => {
  // Catches a feature that rebuilds the frame with no series to expand, so every later memo in the chain breaks on each render.
  it("passes the frame on unchanged when no event repeats", () => {
    const frame = baseFrame([{ id: "plan", title: "Planning", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" }]);
    rendered = renderFeature(recurrence, { frame });
    expect(rendered.frame()).toBe(frame);
  });

  // Catches a series expanded in UTC or the browser's zone, which moves a 9:00 standup to 8:00 or 10:00 after New York's clocks go back, and an app id that spells an occurrence key colliding with it.
  it("keeps a daily 9:00 series at 9:00 across the November change in New York", () => {
    const standup: CalendarEvent = {
      id: "standup",
      title: "Standup",
      start: "2026-10-30T09:00:00-04:00",
      end: "2026-10-30T09:15:00-04:00",
      repeat: { rule: "FREQ=DAILY" },
    };
    const passed = expand([standup], { start: "2026-10-30", end: "2026-11-03" }).frame().events;
    expect(passed.map((event) => [event.start, event.end])).toEqual([
      ["2026-10-30T09:00:00-04:00", "2026-10-30T09:15:00-04:00"],
      ["2026-10-31T09:00:00-04:00", "2026-10-31T09:15:00-04:00"],
      ["2026-11-01T09:00:00-05:00", "2026-11-01T09:15:00-05:00"],
      ["2026-11-02T09:00:00-05:00", "2026-11-02T09:15:00-05:00"],
      ["2026-11-03T09:00:00-05:00", "2026-11-03T09:15:00-05:00"],
    ]);
    // Every occurrence, the first included, names its series and its own start, and keys apart from the others.
    for (const event of passed) {
      expect(event).toMatchObject({ id: "standup", title: "Standup", repeat: standup.repeat, repeats: true, occurrence: event.start });
    }
    expect(passed.map((event) => keyOf(event))).toContain("standup@2026-11-01T09:00:00-05:00");
    expect(new Set(passed.map((event) => keyOf(event))).size).toBe(5);
    // An app's own id that spells another series' occurrence key still keys apart from it.
    expect(keyOf({ id: "standup@2026-11-01T09:00:00-05:00", title: "Lookalike", start: "2026-11-01T09:00:00-05:00", end: "2026-11-01T09:15:00-05:00" })).not.toBe(
      "standup@2026-11-01T09:00:00-05:00",
    );
    // A feature that names an event by id and occurrence (openPopup) builds the key the drawn event carries.
    expect(keyFor("team@2026", "2026-11-01T09:00:00-05:00")).toBe(keyOf({ ...passed[2]!, id: "team@2026" }));
    expect(keyFor("team@2026")).toBe(keyOf({ id: "team@2026", title: "Team", start: "2026-11-01", end: "2026-11-02", allDay: true }));
  });

  // Catches a series expanded in a northern zone's rules or in UTC, which moves Sydney's 9:00 to 8:00 or 10:00 when its clocks go forward in October.
  it("keeps a daily 9:00 series at 9:00 across the October change in Sydney", () => {
    const standup: CalendarEvent = {
      id: "sydney",
      title: "Standup",
      start: "2026-10-02T09:00:00+10:00",
      end: "2026-10-02T09:30:00+10:00",
      repeat: { rule: "FREQ=DAILY" },
    };
    expect(starts(expand([standup], { start: "2026-10-02", end: "2026-10-06" }, "Australia/Sydney"))).toEqual([
      "2026-10-02T09:00:00+10:00",
      "2026-10-03T09:00:00+10:00",
      "2026-10-04T09:00:00+11:00",
      "2026-10-05T09:00:00+11:00",
      "2026-10-06T09:00:00+11:00",
    ]);
  });

  // Catches a wall time the clock skips or shows twice read at the wrong offset, or dropped (RFC 5545 3.3.5).
  it("reads a skipped 2:30 at the offset before the change and a doubled 1:30 as the earlier", () => {
    const early: CalendarEvent = {
      id: "early",
      title: "Backup",
      start: "2026-03-06T02:30:00-05:00",
      end: "2026-03-06T03:00:00-05:00",
      repeat: { rule: "FREQ=DAILY" },
    };
    expect(expand([early], { start: "2026-03-08", end: "2026-03-08" }).frame().events.map((event) => [event.start, event.end])).toEqual([
      ["2026-03-08T03:30:00-04:00", "2026-03-08T04:00:00-04:00"],
    ]);
    rendered?.unmount();
    const late: CalendarEvent = { ...early, id: "late", start: "2026-10-30T01:30:00-04:00", end: "2026-10-30T02:00:00-04:00" };
    expect(starts(expand([late], { start: "2026-11-01", end: "2026-11-01" }))).toEqual(["2026-11-01T01:30:00-04:00"]);
  });

  // Catches an exception matched as text, so one written in UTC still draws, and a start that does not fit the rule left out (RFC 5545 3.8.5.3).
  it("skips each start in except, matched as an instant, and draws the event's own start first", () => {
    const review: CalendarEvent = {
      id: "review",
      title: "Review",
      start: "2026-11-12T10:00:00-05:00",
      end: "2026-11-12T11:00:00-05:00",
      repeat: { rule: "FREQ=WEEKLY;BYDAY=MO,WE", except: ["2026-11-18T15:00:00Z", "2026-11-30T10:00:00-05:00"] },
    };
    expect(starts(expand([review], { start: "2026-11-01", end: "2026-12-05" }))).toEqual([
      "2026-11-12T10:00:00-05:00",
      "2026-11-16T10:00:00-05:00",
      "2026-11-23T10:00:00-05:00",
      "2026-11-25T10:00:00-05:00",
      "2026-12-02T10:00:00-05:00",
    ]);
  });

  // Catches an UNTIL in UTC read as wall time, which draws a last occurrence after the series ended.
  it("ends a series at an UNTIL given in UTC", () => {
    const series: CalendarEvent = {
      id: "until",
      title: "Sprint",
      start: "2026-11-18T09:00:00-05:00",
      end: "2026-11-18T09:30:00-05:00",
      repeat: { rule: "FREQ=DAILY;UNTIL=20261120T120000Z" },
    };
    expect(starts(expand([series], { start: "2026-11-15", end: "2026-11-21" }))).toEqual(["2026-11-18T09:00:00-05:00", "2026-11-19T09:00:00-05:00"]);
  });

  // Catches an all-day series turned into instants, an exception that does not skip its day, or a run of days that began before the range left off.
  it("expands an all-day series as days, skipping its exceptions and keeping one that runs into the range", () => {
    const away: CalendarEvent = {
      id: "away",
      title: "Field days",
      start: "2026-11-06",
      end: "2026-11-08",
      allDay: true,
      repeat: { rule: "FREQ=WEEKLY", except: ["2026-11-13"] },
    };
    const passed = expand([away], { start: "2026-11-07", end: "2026-11-21" }).frame().events;
    expect(passed.map((event) => [event.start, event.end, event.occurrence])).toEqual([
      ["2026-11-06", "2026-11-08", "2026-11-06"],
      ["2026-11-20", "2026-11-22", "2026-11-20"],
    ]);
  });

  // Catches a window off by a day or an hour: an occurrence that began the night before and runs in, one that ends as the range starts, one at the next day's midnight.
  it("draws the occurrences that overlap the range and no others", () => {
    const night: CalendarEvent = {
      id: "night",
      title: "Night shift",
      start: "2026-11-10T23:00:00-05:00",
      end: "2026-11-11T01:00:00-05:00",
      repeat: { rule: "FREQ=DAILY" },
    };
    const toMidnight: CalendarEvent = { ...night, id: "to-midnight", end: "2026-11-11T00:00:00-05:00" };
    const atMidnight: CalendarEvent = { ...night, id: "at-midnight", start: "2026-11-10T00:00:00-05:00", end: "2026-11-10T00:30:00-05:00" };
    const passed = expand([night, toMidnight, atMidnight], { start: "2026-11-18", end: "2026-11-18" }).frame().events;
    expect(passed.map((event) => keyOf(event))).toEqual([
      "night@2026-11-17T23:00:00-05:00",
      "night@2026-11-18T23:00:00-05:00",
      "to-midnight@2026-11-18T23:00:00-05:00",
      "at-midnight@2026-11-18T00:00:00-05:00",
    ]);
  });

  // Catches a runaway rule that draws thousands of occurrences and stalls the grid.
  it("draws at most 500 occurrences of a series on a range, the earliest", () => {
    const tick: CalendarEvent = {
      id: "tick",
      title: "Tick",
      start: "2026-11-18T00:00:00-05:00",
      end: "2026-11-18T00:01:00-05:00",
      repeat: { rule: "FREQ=MINUTELY" },
    };
    const drawn = starts(expand([tick], { start: "2026-11-18", end: "2026-11-18" }));
    expect(drawn).toHaveLength(500);
    expect(drawn[0]).toBe("2026-11-18T00:00:00-05:00");
    expect(drawn.at(-1)).toBe("2026-11-18T08:19:00-05:00");
  });

  // Catches a sub-daily rule on a series that lasts decades, whose window widened by that length walks every second before the range.
  it("stops a secondly series lasting 56 years at 500 occurrences, every one overlapping the range", () => {
    const span: CalendarEvent = {
      id: "span",
      title: "Span",
      start: "1970-01-01T00:00:00Z",
      end: "2026-11-18T00:00:00Z",
      repeat: { rule: "FREQ=SECONDLY" },
    };
    const drawn = expand([span], { start: "2026-11-18", end: "2026-11-18" }).frame().events;
    expect(drawn).toHaveLength(500);
    expect(drawn.every((event) => Date.parse(event.end) > Date.parse("2026-11-18T05:00:00Z"))).toBe(true);
  });

  // Catches an expansion run from a first start years back: five years of minutes stall the page for seconds before the range is
  // reached, or, bounded, draw nothing and report a good rule. Begun on the grid near the range, it reads 2 days of minutes.
  it("draws a minutely series begun five years before the range on its own grid, as a rule that reads", () => {
    vi.stubGlobal("reportError", reportError);
    const pulse: CalendarEvent = {
      id: "pulse",
      title: "Pulse",
      start: "2021-11-18T00:03:00-05:00",
      end: "2021-11-18T00:04:00-05:00",
      repeat: { rule: "FREQ=MINUTELY;INTERVAL=7" },
    };
    const drawn = starts(expand([pulse], { start: "2026-11-18", end: "2026-11-18" }));
    // 2,629,437 minutes on from 00:03 five years back is 6 past a multiple of 7, so the day's first lands at 00:01 and its last at 23:56.
    expect(drawn.slice(0, 2)).toEqual(["2026-11-18T00:01:00-05:00", "2026-11-18T00:08:00-05:00"]);
    expect(drawn.at(-1)).toBe("2026-11-18T23:56:00-05:00");
    expect(drawn).toHaveLength(206);
    expect(reportError).not.toHaveBeenCalled();
  });

  // Catches an expansion begun on the first grid point after the window opens, which drops the Wednesday of a Monday-anchored week.
  it("keeps every BYDAY of a weekly series begun years back", () => {
    const review: CalendarEvent = {
      id: "old-review",
      title: "Review",
      start: "2021-11-15T10:00:00-05:00",
      end: "2021-11-15T11:00:00-05:00",
      repeat: { rule: "FREQ=WEEKLY;BYDAY=MO,WE" },
    };
    expect(starts(expand([review], { start: "2026-11-18", end: "2026-11-18" }))).toEqual(["2026-11-18T10:00:00-05:00"]);
  });

  // Catches a COUNT series run through all its occurrences before the range, or a COUNT that no longer ends the series.
  it("counts a COUNT series from its first start, and takes one that runs too long before the range as a rule that does not read", () => {
    vi.stubGlobal("reportError", reportError);
    const counted: CalendarEvent = {
      id: "counted",
      title: "Counted",
      start: "2026-11-16T09:00:00-05:00",
      end: "2026-11-16T09:30:00-05:00",
      repeat: { rule: "FREQ=DAILY;COUNT=3" },
    };
    const endless: CalendarEvent = {
      id: "endless",
      title: "Endless",
      start: "2021-11-18T00:00:00-05:00",
      end: "2021-11-18T00:01:00-05:00",
      repeat: { rule: "FREQ=MINUTELY;COUNT=10000000" },
    };
    expect(starts(expand([counted, endless], { start: "2026-11-15", end: "2026-11-21" }))).toEqual([
      "2026-11-16T09:00:00-05:00",
      "2026-11-17T09:00:00-05:00",
      "2026-11-18T09:00:00-05:00",
    ]);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(String(reportError.mock.calls[0]?.[0])).toContain('"endless"');
  });

  // Catches a bad rule that throws out of render, draws nothing, or floods the app's error reporting on every render.
  it("draws a series whose rule does not read as its first occurrence alone, reported once per series and rule", () => {
    vi.stubGlobal("reportError", reportError);
    const broken = (id: string, rule: string): CalendarEvent => ({
      id,
      title: "Broken",
      start: "2026-11-18T09:00:00-05:00",
      end: "2026-11-18T10:00:00-05:00",
      repeat: { rule },
    });
    const events = [broken("odd", "FREQ=SOMETIMES"), broken("no-freq", "BYDAY=MO"), broken("stuck", "FREQ=WEEKLY;INTERVAL=0")];
    const feature = expand(events, { start: "2026-11-01", end: "2026-12-12" });
    expect(feature.frame().events.map((event) => keyOf(event))).toEqual([
      "odd@2026-11-18T09:00:00-05:00",
      "no-freq@2026-11-18T09:00:00-05:00",
      "stuck@2026-11-18T09:00:00-05:00",
    ]);
    expect(reportError).toHaveBeenCalledTimes(3);
    expect(reportError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(String(reportError.mock.calls[0]?.[0])).toContain('"FREQ=SOMETIMES"');

    feature.rerender({ frame: baseFrame(events), context: featureContext({ range: { start: "2026-12-01", end: "2026-12-31" } }) });
    expect(reportError).toHaveBeenCalledTimes(3);
    feature.rerender({ frame: baseFrame([broken("other", "FREQ=SOMETIMES")]) });
    expect(reportError).toHaveBeenCalledTimes(4);
  });

  // Catches occurrences rebuilt on every render, which hands the calendar new events each time and remounts its grid.
  it("keeps the frame and its events between renders until the events, zone or range change", () => {
    const frame = baseFrame([
      { id: "weekly", title: "Weekly", start: "2026-11-04T14:00:00Z", end: "2026-11-04T15:00:00Z", repeat: { rule: "FREQ=WEEKLY" } },
    ]);
    rendered = renderFeature(recurrence, { frame });
    const first = rendered.frame();
    expect(first.events).toHaveLength(6);
    rendered.rerender({ context: featureContext() });
    expect(rendered.frame()).toBe(first);
    rendered.rerender({ context: featureContext({ day: "2026-12-18" }) });
    expect(rendered.frame().events).not.toBe(first.events);
    expect(rendered.frame().events[0]?.start).toBe("2026-12-02T09:00:00-05:00");
  });
});

describe("recurrence in a Calendar", () => {
  let root: Root | undefined;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
  });

  // Catches a calendar that loads the feature but draws the series once, or the feature not loading at all for an event with repeat.
  it("draws each occurrence of a weekly series on the month, each marked as a repeat", async () => {
    const container = page.document.createElement("div");
    page.document.body.append(container);
    root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
    const draw = (events: CalendarEvent[]): void => {
      act(() => {
        root?.render(
          <AnnouncerProvider>
            <Calendar
              label="Team calendar"
              empty={{ of: "meetings", firstStep: "Add a meeting to see it here." }}
              timeZone="America/New_York"
              now={new Date("2026-11-19T15:00:00Z")}
              events={events}
            />
          </AnnouncerProvider>,
        );
      });
    };
    const series: CalendarEvent = { id: "sync", title: "Sync", start: "2026-11-04T14:00:00Z", end: "2026-11-04T15:00:00Z", repeat: { rule: "FREQ=WEEKLY" } };
    draw([series]);
    await waitForRender(() => {
      const keys = [...container.querySelectorAll('.as-ds-calendar__grid [data-event-id="sync"]')].map((chip) => chip.getAttribute("data-event-key"));
      expect(keys).toEqual([
        "sync@2026-11-04T09:00:00-05:00",
        "sync@2026-11-11T09:00:00-05:00",
        "sync@2026-11-18T09:00:00-05:00",
        "sync@2026-11-25T09:00:00-05:00",
        "sync@2026-12-02T09:00:00-05:00",
        "sync@2026-12-09T09:00:00-05:00",
      ]);
    });
    expect(container.querySelector('.as-ds-calendar__grid [data-event-id="sync"]')?.textContent).toContain("Repeats");

    // Catches a refetch that hands the calendar no events for a moment dropping the feature from the chain, which redraws the whole grid twice.
    const grid = container.querySelector(".as-ds-calendar__grid")?.firstElementChild;
    draw([]);
    expect(container.querySelector(".as-ds-calendar__grid")?.firstElementChild).toBe(grid);
    draw([{ ...series }]);
    expect(container.querySelector(".as-ds-calendar__grid")?.firstElementChild).toBe(grid);
    expect(container.querySelectorAll('.as-ds-calendar__grid [data-event-id="sync"]')).toHaveLength(6);
    container.remove();
  });
});
