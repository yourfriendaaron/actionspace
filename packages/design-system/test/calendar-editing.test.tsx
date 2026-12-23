// @vitest-environment happy-dom
/**
 * The calendar's `editing` feature (`../src/calendar/features/editing.tsx`,
 * `research/calendar/FEATURES.md` "editing"): moving and resizing through
 * `onEventChange`, a series' "This event" or "All events", the keyboard's
 * Move and Change duration, the Undo toast, and creating through `onCreate`.
 *
 * happy-dom cannot drive FullCalendar's drag, so the handlers the feature
 * gives FullCalendar (`eventDrop`, `eventResize`, `eventAllow`, `select`) are
 * called on the captured frame with FullCalendar-shaped arguments; one test
 * renders a real `Calendar` and moves an event by keyboard.
 */

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";
import type { DateSelectInfo, EventDisplayInfo, EventDropInfo, EventResizeDoneInfo } from "@fullcalendar/react";

import { ANNOUNCE_CLEAR_MS, AnnouncerProvider } from "../src/announce.js";
import { Calendar, type CalendarEvent, type CalendarEventChange, type CalendarProps } from "../src/calendar/index.js";
import editing from "../src/calendar/features/editing.js";
import { endSession } from "../src/live/index.js";
import type { FeatureContext, FeatureFrame } from "../src/calendar/features/types.js";
import { holdAnimation } from "../src/testing/index.js";
import { baseFrame, featureContext, renderFeature, type RenderedFeature } from "./support/calendar-feature.js";
import { waitForRender } from "./support/wait-for-render.js";

const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;
type Control = Element & { click(): void };

/** Tuesday, November 17, 2026, 9:00 to 9:15 in New York. */
const STANDUP: CalendarEvent = { id: "standup", title: "Standup", start: "2026-11-17T14:00:00Z", end: "2026-11-17T14:15:00Z" };
const LOCKED: CalendarEvent = { id: "board", title: "Board meeting", start: "2026-11-18T15:00:00Z", end: "2026-11-18T16:00:00Z", editable: false };
const LINKED: CalendarEvent = { id: "launch", title: "Launch", start: "2026-11-18T18:00:00Z", end: "2026-11-18T19:00:00Z", href: "#launch" };
/** One occurrence of a weekly series, moved half an hour off its slot: `occurrence` keeps the slot it was drawn from. */
const WEEKLY: CalendarEvent = {
  id: "sync",
  title: "Team sync",
  start: "2026-11-19T15:30:00Z",
  end: "2026-11-19T16:00:00Z",
  repeat: { rule: "FREQ=WEEKLY" },
  repeats: true,
  occurrence: "2026-11-19T15:00:00Z",
};
const EMPTY = { of: "meetings", firstStep: "Add a meeting to see it here." };

interface Deferred {
  resolve(value: boolean | void): void;
  reject(error: Error): void;
}
type Change = (change: CalendarEventChange) => boolean | void | Promise<boolean | void>;

let rendered: RenderedFeature | undefined;
let reportError: ReturnType<typeof vi.fn>;

beforeEach(() => {
  reportError = vi.fn();
  vi.stubGlobal("reportError", reportError);
});

afterEach(() => {
  rendered?.unmount();
  rendered = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The context the feature was last rendered with, whose `announce` the tests read. */
let current: FeatureContext;

/** Renders the feature in the week of November 18, 2026, given `props` over a calendar drawing `events`. */
function start(props: Partial<CalendarProps>, events: readonly CalendarEvent[] = [STANDUP], overrides: Partial<FeatureContext> = {}): void {
  const base = featureContext({ view: "week", ...overrides });
  current = { ...base, props: { ...base.props, events, ...props } };
  rendered = renderFeature(editing, { context: current, frame: baseFrame(events) });
}

function frame(): FeatureFrame {
  if (rendered === undefined) throw new Error("Nothing rendered.");
  return rendered.frame();
}

function container(): Element {
  if (rendered === undefined) throw new Error("Nothing rendered.");
  return rendered.container;
}

/** What FullCalendar hands `eventDrop` and `eventResize`: the event at its new place, and its revert. */
function fcChange(key: string, start: string, end: string | null, allDay = false): { info: EventDropInfo & EventResizeDoneInfo; revert: ReturnType<typeof vi.fn> } {
  const revert = vi.fn();
  const event = { id: key, start: new Date(start), end: end === null ? null : new Date(end), allDay };
  return { info: { event, oldEvent: event, relatedEvents: [], revert, el: document.createElement("div") } as unknown as EventDropInfo & EventResizeDoneInfo, revert };
}

function drop(key: string, start: string, end: string | null, allDay = false): ReturnType<typeof vi.fn> {
  const { info, revert } = fcChange(key, start, end, allDay);
  act(() => {
    frame().options.eventDrop?.(info);
  });
  return revert;
}

function drawn(id: string): CalendarEvent | undefined {
  return frame().events.find((event) => event.id === id);
}

function classOf(key: string): string {
  const eventClass = frame().options.eventClass;
  return typeof eventClass === "function" ? String(eventClass({ event: { id: key } } as unknown as EventDisplayInfo)) : "";
}

function allowed(key: string): boolean {
  return frame().options.eventAllow?.({ start: new Date(), end: new Date(), startStr: "", endStr: "", allDay: false }, { id: key } as never) ?? true;
}

function press(name: string, on: ReturnType<typeof document.querySelector>): void {
  act(() => {
    on?.dispatchEvent(new page.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  });
}

/** What the app's announcer says once its clear has run; the test runs on fake timers. */
function announced(): string | undefined {
  act(() => {
    vi.advanceTimersByTime(ANNOUNCE_CLEAR_MS);
  });
  return container().querySelector('[data-cf="announcer"]')?.textContent ?? undefined;
}

function button(text: string): Control | undefined {
  return [...container().querySelectorAll("button")].find((each) => each.textContent === text) as Control | undefined;
}

function context(): FeatureContext {
  return current;
}

describe("editing options", () => {
  // Catches a calendar that lets events move without onEventChange, snaps by FullCalendar's half hour, or needs a one-second press on touch.
  it("lets events move with onEventChange, snapping to 15 minutes, and starts a touch drag after 300 ms", () => {
    start({ onEventChange: vi.fn() });
    const options = frame().options;
    expect(options.editable).toBe(true);
    expect(options.eventDurationEditable).toBe(true);
    expect(options.snapDuration).toBe("00:15:00");
    expect(options.longPressDelay).toBe(300);
    expect(typeof options.eventDrop).toBe("function");
    // Without onCreate, the time grid's empty slots select nothing.
    expect("selectable" in options).toBe(false);
  });

  // Catches creating by drag in the month, where a drag keeps selecting days, or no drag-to-create in the time grids.
  it("creates by dragging only in the time grids, and never lets events move with onCreate alone", () => {
    const onCreate = vi.fn();
    start({ onCreate });
    expect(frame().options.selectable).toBe(true);
    expect(frame().options.selectMirror).toBe(true);
    expect("editable" in frame().options).toBe(false);
    const unselect = vi.fn();
    act(() => {
      frame().options.select?.({
        start: new Date("2026-11-18T19:00:00Z"),
        end: new Date("2026-11-18T20:30:00Z"),
        allDay: false,
        view: { calendar: { unselect } },
      } as unknown as DateSelectInfo);
    });
    expect(onCreate).toHaveBeenCalledWith({ start: "2026-11-18T14:00:00-05:00", end: "2026-11-18T15:30:00-05:00", allDay: false });
    expect(unselect).toHaveBeenCalled();
    rendered?.unmount();

    start({ onCreate }, [STANDUP], { view: "month" });
    expect("selectable" in frame().options).toBe(false);
    expect("select" in frame().options).toBe(false);
  });

  // Catches a feature that drops an earlier feature's options or event classes instead of adding to them.
  it("keeps the incoming options and event classes beside its own", () => {
    const base = featureContext({ view: "week" });
    current = { ...base, props: { ...base.props, onEventChange: vi.fn() } };
    rendered = renderFeature(editing, {
      context: current,
      frame: { ...baseFrame([STANDUP]), options: { weekNumbers: true, eventClass: () => "earlier" } },
    });
    expect(frame().options.weekNumbers).toBe(true);
    expect(classOf("standup")).toBe("earlier");
  });
});

describe("moving by pointer", () => {
  // Catches FullCalendar's own change left standing over the app's events, or a change sent with the wrong times or zone.
  it("reverts FullCalendar's move, sends the change, and draws the event at its new place", () => {
    vi.useFakeTimers();
    const onEventChange = vi.fn<Change>();
    start({ onEventChange });
    const revert = drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    expect(revert).toHaveBeenCalledTimes(1);
    expect(onEventChange).toHaveBeenCalledWith({
      id: "standup",
      start: "2026-11-17T09:45:00-05:00",
      end: "2026-11-17T10:00:00-05:00",
      allDay: false,
      kind: "move",
      scope: "event",
    });
    expect(Date.parse(drawn("standup")?.start ?? "")).toBe(Date.parse("2026-11-17T14:45:00Z"));
    expect(container().querySelector(".as-ds-toast")?.textContent).toContain("Moved Standup to Tuesday 9:45 AM");
    expect(announced(), "names the Undo it offers").toBe("Moved Standup to Tuesday 9:45 AM. Action available: Undo.");
  });

  // Catches a resize reported as a move, or an all-day drop whose end FullCalendar left out.
  it("sends a resize as one, and gives an event dropped into the all-day row a day", () => {
    const onEventChange = vi.fn<Change>();
    start({ onEventChange });
    act(() => {
      frame().options.eventResize?.(fcChange("standup", "2026-11-17T14:00:00Z", "2026-11-17T15:00:00Z").info);
    });
    expect(onEventChange).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "resize", end: "2026-11-17T10:00:00-05:00" }));
    expect(container().textContent).toContain("Changed Standup to Tuesday 9:00 AM to 10:00 AM");

    drop("standup", "2026-11-19T05:00:00Z", null, true);
    expect(onEventChange).toHaveBeenLastCalledWith(expect.objectContaining({ start: "2026-11-19", end: "2026-11-20", allDay: true }));
  });

  // Catches a refused move left drawn where it was dropped, a false return reported as an error, or a thrown error reported twice or not at all.
  it("puts a refused move back and says so, reporting a thrown or rejected error once", async () => {
    const onEventChange = vi.fn<Change>().mockReturnValue(false);
    start({ onEventChange });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    expect(drawn("standup")?.start).toBe(STANDUP.start);
    expect(context().announce).toHaveBeenLastCalledWith("Couldn't move Standup");
    expect(reportError).not.toHaveBeenCalled();
    expect(container().textContent).not.toContain("Moved");

    const failure = new Error("The store is down.");
    onEventChange.mockImplementation(() => {
      throw failure;
    });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    drop("standup", "2026-11-17T15:00:00Z", "2026-11-17T15:15:00Z");
    expect(drawn("standup")?.start).toBe(STANDUP.start);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledWith(failure);

    const rejection = new Error("Refused by the server.");
    onEventChange.mockImplementation(() => Promise.reject(rejection));
    await act(async () => {
      frame().options.eventDrop?.(fcChange("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z").info);
      await Promise.resolve();
    });
    expect(drawn("standup")?.start).toBe(STANDUP.start);
    expect(reportError).toHaveBeenLastCalledWith(rejection);
    expect(context().announce).toHaveBeenLastCalledWith("Couldn't move Standup");
  });

  // Catches a pending change drawn at its old place, an event picked up again before the app answers, or an accepted change that never yields to the app's events.
  it("marks the event busy while its promise is pending, then keeps it in place until the app's events change", async () => {
    let answer = (_value: boolean | void): void => {};
    const onEventChange = vi.fn<Change>(
      () =>
        new Promise<boolean | void>((resolve) => {
          answer = resolve;
        }),
    );
    start({ onEventChange });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    expect(Date.parse(drawn("standup")?.start ?? "")).toBe(Date.parse("2026-11-17T14:45:00Z"));
    expect(classOf("standup")).toBe("as-ds-calendar__event-box--busy");
    expect(allowed("standup")).toBe(false);
    expect(frame().popupActions(STANDUP)).toEqual([]);

    await act(async () => {
      answer(undefined);
      await Promise.resolve();
    });
    expect(classOf("standup")).toBe("");
    expect(allowed("standup")).toBe(true);
    expect(Date.parse(drawn("standup")?.start ?? "")).toBe(Date.parse("2026-11-17T14:45:00Z"));

    // The app's events now say where the event is: the override yields to them.
    const stored = [{ ...STANDUP, start: "2026-11-17T15:30:00Z", end: "2026-11-17T15:45:00Z" }];
    rendered?.rerender({ context: { ...current, props: { ...current.props, events: stored } }, frame: baseFrame(stored) });
    expect(drawn("standup")?.start).toBe("2026-11-17T15:30:00Z");
  });

  // Catches an event's title left on screen, in the dialog or the toast, for whoever uses the tab after its session ended.
  it("closes its dialog and its toast, and puts the event back, when the session ends", () => {
    start({ onEventChange: vi.fn<Change>() }, [WEEKLY]);
    drop("sync@2026-11-19T15:00:00Z", "2026-11-19T16:00:00Z", "2026-11-19T16:30:00Z");
    expect(container().textContent).toContain("Move Team sync");
    act(() => {
      endSession();
    });
    expect(container().textContent).not.toContain("Team sync");
    expect(drawn("sync")?.start).toBe(WEEKLY.start);
    rendered?.unmount();
    start({ onEventChange: vi.fn<Change>() });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    expect(button("Undo")).toBeDefined();
    act(() => {
      endSession();
    });
    expect(button("Undo")).toBeUndefined();
  });

  // Catches a change the app answers after the session ended showing or reading out the event's title to the next person.
  it.each([
    { answered: "accepted", settle: (deferred: Deferred) => deferred.resolve(undefined) },
    { answered: "refused", settle: (deferred: Deferred) => deferred.resolve(false) },
    { answered: "failed", settle: (deferred: Deferred) => deferred.reject(new Error("offline")) },
  ])("says and draws nothing of a change $answered after the session ended", async ({ settle }) => {
    let deferred: Deferred = { resolve: () => undefined, reject: () => undefined };
    const answer = new Promise<boolean | void>((resolve, reject) => {
      deferred = { resolve, reject };
    });
    const announce = vi.fn();
    start({ onEventChange: () => answer }, [STANDUP], { announce });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    act(() => {
      endSession();
    });
    await act(async () => {
      settle(deferred);
      await Promise.resolve();
    });
    expect(classOf("standup")).toBe("");
    expect(drawn("standup")?.start).toBe(STANDUP.start);
    expect(button("Undo")).toBeUndefined();
    expect(announce).not.toHaveBeenCalled();
  });

  // Catches a series changed without asking which events, a scope or occurrence sent wrong, or Escape that still sends the change.
  it("asks This event or All events for a series, sending the occurrence it was drawn as, and Escape puts it back", () => {
    const onEventChange = vi.fn<Change>();
    start({ onEventChange }, [WEEKLY]);
    const key = "sync@2026-11-19T15:00:00Z";
    drop(key, "2026-11-19T16:00:00Z", "2026-11-19T16:30:00Z");
    expect(onEventChange).not.toHaveBeenCalled();
    expect(container().querySelector(".cds--modal-header")?.textContent).toContain("Move Team sync");
    act(() => {
      (container().querySelector('input[value="series"]') as Control | null)?.click();
    });
    act(() => {
      button("Move")?.click();
    });
    expect(onEventChange).toHaveBeenCalledWith({
      id: "sync",
      occurrence: "2026-11-19T15:00:00Z",
      start: "2026-11-19T11:00:00-05:00",
      end: "2026-11-19T11:30:00-05:00",
      allDay: false,
      kind: "move",
      scope: "series",
    });

    onEventChange.mockClear();
    drop(key, "2026-11-20T16:00:00Z", "2026-11-20T16:30:00Z");
    expect(container().querySelector(".cds--modal.is-visible")).not.toBeNull();
    press("Escape", document.body);
    expect(onEventChange).not.toHaveBeenCalled();
    expect(container().querySelector(".cds--modal.is-visible")).toBeNull();
    // Put back where the accepted move left it.
    expect(Date.parse(drawn("sync")?.start ?? "")).toBe(Date.parse("2026-11-19T16:00:00Z"));
  });
});

describe("moving by keyboard", () => {
  // Catches Move or Change duration offered on an event that cannot move, or missing on one that can.
  it("offers Move and Change duration only on an event that can move", () => {
    start({ onEventChange: vi.fn() }, [STANDUP, LOCKED, LINKED]);
    expect(frame().popupActions(STANDUP).map((action) => action.id)).toEqual(["move", "duration"]);
    expect(frame().popupActions(LOCKED)).toEqual([]);
    expect(frame().popupActions(LINKED)).toEqual([]);
  });

  // Catches a handle that does not take focus, steps by the wrong amount, says nothing, or sends nothing on Enter.
  it("moves by 15 minutes and by days with the arrows, says each step, and sends the move on Enter", () => {
    const onEventChange = vi.fn<Change>();
    start({ onEventChange });
    act(() => {
      frame().popupActions(STANDUP)[0]?.run(STANDUP);
    });
    const grip = container().querySelector('[role="application"]');
    expect(document.activeElement).toBe(grip);
    press("ArrowDown", grip);
    expect(context().announce).toHaveBeenLastCalledWith("Standup, Tuesday 9:15 AM to 9:30 AM");
    press("ArrowRight", grip);
    expect(context().announce).toHaveBeenLastCalledWith("Standup, Wednesday 9:15 AM to 9:30 AM");
    expect(Date.parse(drawn("standup")?.start ?? "")).toBe(Date.parse("2026-11-18T14:15:00Z"));
    expect(onEventChange).not.toHaveBeenCalled();
    press("Enter", grip);
    expect(onEventChange).toHaveBeenCalledWith(
      expect.objectContaining({ start: "2026-11-18T09:15:00-05:00", end: "2026-11-18T09:30:00-05:00", kind: "move", scope: "event" }),
    );
    expect(container().querySelector('[role="application"]')).toBeNull();
  });

  // Catches a held arrow queueing a sentence per repeat, read long after the key came up, or saying nothing of where it stopped.
  it("says where a held arrow stopped, once, as the key comes up", () => {
    start({ onEventChange: vi.fn<Change>() });
    act(() => {
      frame().popupActions(STANDUP)[0]?.run(STANDUP);
    });
    const grip = container().querySelector('[role="application"]');
    press("ArrowDown", grip);
    for (let step = 0; step < 3; step += 1) {
      act(() => {
        grip?.dispatchEvent(new page.KeyboardEvent("keydown", { key: "ArrowDown", repeat: true, bubbles: true, cancelable: true }));
      });
    }
    expect(vi.mocked(context().announce).mock.calls).toEqual([["Standup, Tuesday 9:15 AM to 9:30 AM"]]);
    act(() => {
      grip?.dispatchEvent(new page.KeyboardEvent("keyup", { key: "ArrowDown", bubbles: true }));
    });
    expect(vi.mocked(context().announce).mock.calls.slice(1)).toEqual([["Standup, Tuesday 10:00 AM to 10:15 AM"]]);
  });

  // Catches the last person's event read out as a key held across the session's end comes up.
  it("says nothing of a held move once the session ended", () => {
    start({ onEventChange: vi.fn<Change>() });
    act(() => {
      frame().popupActions(STANDUP)[0]?.run(STANDUP);
    });
    const grip = container().querySelector('[role="application"]');
    act(() => {
      grip?.dispatchEvent(new page.KeyboardEvent("keydown", { key: "ArrowDown", repeat: true, bubbles: true, cancelable: true }));
    });
    act(() => {
      endSession();
    });
    act(() => {
      container().dispatchEvent(new page.KeyboardEvent("keyup", { key: "ArrowDown", bubbles: true }));
    });
    expect(context().announce).not.toHaveBeenCalled();
  });

  // Catches a move cancelled with its arrow still held saying the time it no longer has, once the arrow comes up.
  it("says the place an event was put back to when a held move is cancelled, and nothing after", () => {
    start({ onEventChange: vi.fn<Change>() });
    act(() => {
      frame().popupActions(STANDUP)[0]?.run(STANDUP);
    });
    const grip = container().querySelector('[role="application"]');
    press("ArrowDown", grip);
    act(() => {
      grip?.dispatchEvent(new page.KeyboardEvent("keydown", { key: "ArrowDown", repeat: true, bubbles: true, cancelable: true }));
    });
    press("Escape", grip);
    act(() => {
      container().dispatchEvent(new page.KeyboardEvent("keyup", { key: "ArrowDown", bubbles: true }));
    });
    expect(vi.mocked(context().announce).mock.calls).toEqual([["Standup, Tuesday 9:15 AM to 9:30 AM"], ["Standup, Tuesday 9:00 AM to 9:15 AM"]]);
  });

  // Catches a step that goes back over a clock change, lands on the wrong pass of a repeated hour, or a day's move that loses the clock time.
  it.each([
    // [zone, day, the start, key, the start it sends]
    ["America/New_York", "2026-03-08", "2026-03-08T01:45:00-05:00", "ArrowDown", "2026-03-08T03:00:00-04:00"],
    ["America/New_York", "2026-03-08", "2026-03-08T03:00:00-04:00", "ArrowUp", "2026-03-08T01:45:00-05:00"],
    ["America/New_York", "2026-11-01", "2026-11-01T01:30:00-05:00", "ArrowDown", "2026-11-01T01:45:00-05:00"],
    ["Europe/Berlin", "2026-10-25", "2026-10-25T01:45:00+02:00", "ArrowDown", "2026-10-25T02:00:00+02:00"],
    ["Europe/Berlin", "2026-10-25", "2026-10-25T02:45:00+02:00", "ArrowDown", "2026-10-25T02:00:00+01:00"],
    ["Australia/Lord_Howe", "2026-10-04", "2026-10-04T01:45:00+10:30", "ArrowDown", "2026-10-04T02:30:00+11:00"],
    ["America/Santiago", "2026-09-05", "2026-09-05T23:45:00-04:00", "ArrowDown", "2026-09-06T01:00:00-03:00"],
    ["America/New_York", "2026-03-07", "2026-03-07T09:00:00-05:00", "ArrowRight", "2026-03-08T09:00:00-04:00"],
    ["America/New_York", "2026-03-07", "2026-03-07T02:30:00-05:00", "ArrowRight", "2026-03-08T03:30:00-04:00"],
  ])("steps in %s on %s from %s with %s to %s", (timeZone, day, from, key, to) => {
    const onEventChange = vi.fn<Change>();
    const event: CalendarEvent = { id: "e", title: "Relay", start: from, end: new Date(Date.parse(from) + 900_000).toISOString() };
    start({ onEventChange }, [event], { timeZone, day, days: [day] });
    act(() => {
      frame().popupActions(event)[0]?.run(event);
    });
    const grip = container().querySelector('[role="application"]');
    press(key, grip);
    press("Enter", grip);
    expect(onEventChange).toHaveBeenCalledWith(expect.objectContaining({ start: to, end: expect.anything() as unknown }));
    expect(Date.parse(onEventChange.mock.calls[0]?.[0].end ?? "") - Date.parse(to)).toBe(900_000);
  });

  // Catches Escape that leaves the previewed place drawn, or a move by week that steps a day.
  it("puts the event back on Escape, and steps by a week with up and down in the month", () => {
    const onEventChange = vi.fn<Change>();
    start({ onEventChange }, [STANDUP], { view: "month" });
    act(() => {
      frame().popupActions(STANDUP)[0]?.run(STANDUP);
    });
    const grip = container().querySelector('[role="application"]');
    press("ArrowDown", grip);
    expect(Date.parse(drawn("standup")?.start ?? "")).toBe(Date.parse("2026-11-24T14:00:00Z"));
    press("Escape", grip);
    expect(drawn("standup")?.start).toBe(STANDUP.start);
    expect(onEventChange).not.toHaveBeenCalled();
  });

  // Catches Change duration that moves the start, or lets the end pass the start.
  it("changes only the end with Change duration, never shorter than 15 minutes", () => {
    const onEventChange = vi.fn<Change>();
    start({ onEventChange });
    act(() => {
      frame().popupActions(STANDUP)[1]?.run(STANDUP);
    });
    const grip = container().querySelector('[role="application"]');
    press("ArrowUp", grip);
    expect(drawn("standup")?.end).toBe(STANDUP.end);
    press("ArrowDown", grip);
    press("ArrowDown", grip);
    press("Enter", grip);
    expect(onEventChange).toHaveBeenCalledWith(
      expect.objectContaining({ start: STANDUP.start, end: "2026-11-17T09:45:00-05:00", kind: "resize" }),
    );
  });
});

describe("undo", () => {
  // Catches an Undo that sends the new times again, a z key bound with no toast, or a toast that never leaves.
  it("offers Undo and z for 10 seconds, sending the change with the old times", () => {
    vi.useFakeTimers();
    const onEventChange = vi.fn<Change>();
    start({ onEventChange });
    expect(frame().shortcuts.some((shortcut) => shortcut.key === "z")).toBe(false);
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    expect(frame().shortcuts.find((shortcut) => shortcut.key === "z")?.label).toBe("Undo the last change");
    act(() => {
      frame().shortcuts.find((shortcut) => shortcut.key === "z")?.run();
    });
    expect(onEventChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "standup", start: STANDUP.start, end: STANDUP.end, kind: "move", scope: "event" }),
    );
    expect(Date.parse(drawn("standup")?.start ?? "")).toBe(Date.parse(STANDUP.start));
    // An undo offers no undo of its own.
    expect(container().textContent).not.toContain("Undo");

    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    act(() => {
      vi.advanceTimersByTime(9_999);
    });
    expect(button("Undo")).toBeDefined();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button("Undo")).toBeUndefined();
    expect(frame().shortcuts.some((shortcut) => shortcut.key === "z")).toBe(false);
  });

  // Catches an Undo toast that z clears in one frame instead of playing Toast's exit.
  it("plays the toast's exit, inert, when z undoes the change", async () => {
    start({ onEventChange: vi.fn<Change>() });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    const exit = holdAnimation(container().querySelector(".as-ds-toast"));
    act(() => {
      frame().shortcuts.find((shortcut) => shortcut.key === "z")?.run();
    });
    expect(container().querySelector(".as-ds-toast"), "still mounted while its exit plays").not.toBeNull();
    expect(container().querySelector(".as-ds-toast")?.hasAttribute("inert")).toBe(true);
    await exit.finish();
    expect(container().querySelector(".as-ds-toast")).toBeNull();
    expect(button("Undo")).toBeUndefined();
  });

  // Catches Carbon's focus sentinels, two invisible "Focus sentinel" tab stops either side of the toast.
  it("puts only its own controls in the tab order", () => {
    start({ onEventChange: vi.fn<Change>() });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    expect(button("Undo")).toBeDefined();
    expect(container().textContent).not.toContain("Focus sentinel");
  });

  // Catches a toast whose 10 seconds start over once the pointer leaves, instead of running on from the time left.
  it("holds its 10 seconds under the pointer and runs on from the time left", () => {
    vi.useFakeTimers();
    start({ onEventChange: vi.fn<Change>() });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    const toast = container().querySelector(".as-ds-toast");
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    act(() => {
      toast?.dispatchEvent(new page.PointerEvent("pointerover", { bubbles: true }));
      toast?.dispatchEvent(new page.MouseEvent("mouseover", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(button("Undo"), "held under the pointer").toBeDefined();
    act(() => {
      toast?.dispatchEvent(new page.PointerEvent("pointerout", { bubbles: true }));
      toast?.dispatchEvent(new page.MouseEvent("mouseout", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(button("Undo"), "four seconds were left").toBeDefined();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button("Undo"), "gone once the four seconds have run").toBeUndefined();
  });

  // Catches a toast that the pointer leaving lets go while focus is still in it, or that restarts once focus leaves.
  it("holds its 10 seconds while focus is in it, whatever the pointer does", () => {
    vi.useFakeTimers();
    const outside = document.createElement("button");
    document.body.append(outside);
    start({ onEventChange: vi.fn<Change>() });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    const toast = container().querySelector(".as-ds-toast");
    act(() => {
      vi.advanceTimersByTime(7000);
    });
    act(() => {
      toast?.dispatchEvent(new page.PointerEvent("pointerover", { bubbles: true }));
      toast?.dispatchEvent(new page.MouseEvent("mouseover", { bubbles: true }));
      button("Undo")?.focus();
      toast?.dispatchEvent(new page.PointerEvent("pointerout", { bubbles: true }));
      toast?.dispatchEvent(new page.MouseEvent("mouseout", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(button("Undo"), "held while focus is in it").toBeDefined();
    act(() => {
      outside.focus();
    });
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(button("Undo"), "gone once the three seconds left have run").toBeUndefined();
    outside.remove();
  });

  // Catches holds kept past the toast they describe: one gone under the pointer and focus fires no leave or blur, so the next toast never counts.
  it("counts the next toast's 10 seconds after one undone while held", () => {
    vi.useFakeTimers();
    start({ onEventChange: vi.fn<Change>() });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    act(() => {
      const toast = container().querySelector(".as-ds-toast");
      toast?.dispatchEvent(new page.PointerEvent("pointerover", { bubbles: true }));
      toast?.dispatchEvent(new page.MouseEvent("mouseover", { bubbles: true }));
      button("Undo")?.focus();
    });
    act(() => {
      button("Undo")?.click();
    });
    expect(button("Undo")).toBeUndefined();
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    expect(button("Undo")).toBeDefined();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(button("Undo"), "the new toast is gone after its 10 seconds").toBeUndefined();
  });

  // Catches a refused undo that leaves the event at its old place, or closes the toast so Undo cannot be tried again.
  it("reverts a refused undo like any change, and its toast says so and offers Undo again", async () => {
    const onEventChange = vi.fn<Change>();
    start({ onEventChange });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    onEventChange.mockReturnValue(false);
    // The toast hears the refusal as its promise settles, a microtask after the press.
    await act(async () => {
      button("Undo")?.click();
      await Promise.resolve();
    });
    expect(Date.parse(drawn("standup")?.start ?? "")).toBe(Date.parse("2026-11-17T14:45:00Z"));
    const toast = container().querySelector(".as-ds-toast");
    expect(toast?.textContent).toContain("Undo did not go through.");
    expect(toast?.textContent).toContain("Standup stays where you moved it.");
    expect(button("Undo"), "offered again").toBeDefined();
    expect(context().announce, "the toast says the refusal; the calendar does not say it over it").not.toHaveBeenCalledWith("Couldn't move Standup");
  });

  // Catches an Undo on a newer change that joins the older change's undo still in flight, so the newer one is never taken back.
  // Catches an older undo that, settling after a newer change to the same event began, draws the event back at its old place or frees the newer change's busy mark.
  it("leaves the event at a newer change's place, still busy, when an older undo of it settles", async () => {
    const onEventChange = vi.fn<Change>();
    start({ onEventChange });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    let acceptUndo = (): void => {};
    const undoDecided = new Promise<void>((done) => {
      acceptUndo = done;
    });
    onEventChange.mockReturnValueOnce(undoDecided);
    act(() => {
      button("Undo")?.click();
    });
    // A newer change to the same event, still deciding when the older undo settles.
    onEventChange.mockReturnValueOnce(new Promise<void>(() => {}));
    drop("standup", "2026-11-17T16:00:00Z", "2026-11-17T16:15:00Z");
    await act(async () => {
      acceptUndo();
      await undoDecided;
    });
    expect(Date.parse(drawn("standup")?.start ?? ""), "drawn at the newer change's place").toBe(Date.parse("2026-11-17T16:00:00Z"));
    expect(classOf("standup"), "the newer change is still deciding").toBe("as-ds-calendar__event-box--busy");
  });

  it("sends a newer change's undo while an older change's undo is still deciding, and keeps the newer toast when the older settles", async () => {
    const onEventChange = vi.fn<Change>();
    start({ onEventChange }, [STANDUP, LINKED]);
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    let acceptOlder = (): void => {};
    const older = new Promise<void>((done) => {
      acceptOlder = done;
    });
    onEventChange.mockReturnValueOnce(older);
    act(() => {
      button("Undo")?.click();
    });
    expect(onEventChange).toHaveBeenCalledTimes(2);
    drop("launch", "2026-11-18T19:00:00Z", "2026-11-18T20:00:00Z");
    expect(container().querySelector(".as-ds-toast")?.textContent).toContain("Launch");
    act(() => {
      button("Undo")?.click();
    });
    expect(onEventChange, "the newer change's undo is sent").toHaveBeenCalledTimes(4);
    expect(onEventChange).toHaveBeenLastCalledWith(expect.objectContaining({ id: "launch", start: LINKED.start }));
    onEventChange.mockClear();
    drop("launch", "2026-11-18T19:00:00Z", "2026-11-18T20:00:00Z");
    await act(async () => {
      acceptOlder();
      await older;
    });
    expect(container().querySelector(".as-ds-toast")?.textContent, "the older undo leaves the newer toast alone").toContain("Launch");
  });

  // Catches an Undo toast that closes while the app is still deciding the undo, or sends the undo twice.
  it("holds the toast, Undoing…, while the app decides the undo, then closes it once accepted", async () => {
    vi.useFakeTimers();
    const onEventChange = vi.fn<Change>();
    start({ onEventChange });
    drop("standup", "2026-11-17T14:45:00Z", "2026-11-17T15:00:00Z");
    let accept = (): void => {};
    const decided = new Promise<void>((done) => {
      accept = done;
    });
    onEventChange.mockReturnValue(decided);
    act(() => {
      button("Undo")?.click();
    });
    expect(button("Undoing…"), "busy while the app decides").toBeDefined();
    act(() => {
      button("Undoing…")?.click();
      frame().shortcuts.find((shortcut) => shortcut.key === "z")?.run();
    });
    expect(onEventChange, "the undo is sent once").toHaveBeenCalledTimes(2);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(container().querySelector(".as-ds-toast"), "held past its 10 seconds").not.toBeNull();
    await act(async () => {
      accept();
      await decided;
    });
    expect(container().querySelector(".as-ds-toast")).toBeNull();
    expect(context().announce).toHaveBeenLastCalledWith("Undid the change to Standup");
  });
});

describe("creating", () => {
  // Catches c bound without onCreate, or creating at a time other than the next hour today and the first working hour on another day.
  it("creates with c: the next hour today, else the first working hour", () => {
    const onCreate = vi.fn();
    start({ onCreate, now: new Date("2026-11-18T15:00:00Z") }, [], { view: "month", day: "2026-11-18" });
    frame().shortcuts.find((shortcut) => shortcut.key === "c")?.run();
    // Now is 10:00 in New York.
    expect(onCreate).toHaveBeenLastCalledWith({ start: "2026-11-18T11:00:00-05:00", end: "2026-11-18T12:00:00-05:00", allDay: false });
    rendered?.unmount();

    // With no `now`, the next hour is the clock's at the press, on a calendar drawn hours before.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-18T20:10:00Z") });
    start({ onCreate }, [], { view: "month", day: "2026-11-18" });
    frame().shortcuts.find((shortcut) => shortcut.key === "c")?.run();
    vi.useRealTimers();
    expect(onCreate).toHaveBeenLastCalledWith({ start: "2026-11-18T16:00:00-05:00", end: "2026-11-18T17:00:00-05:00", allDay: false });
    rendered?.unmount();

    start({ onCreate }, [], { view: "week", day: "2026-11-20" });
    frame().shortcuts.find((shortcut) => shortcut.key === "c")?.run();
    expect(onCreate).toHaveBeenLastCalledWith({ start: "2026-11-20T09:00:00-05:00", end: "2026-11-20T10:00:00-05:00", allDay: false });
    rendered?.unmount();

    start({ onEventChange: vi.fn() });
    expect(frame().shortcuts.some((shortcut) => shortcut.key === "c")).toBe(false);
  });
});

describe("Calendar with onEventChange", () => {
  let root: Root | undefined;
  let host: Element;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    host.remove();
  });

  // Catches an editing feature the calendar does not load for onEventChange, whose popup action and handle do not reach the drawn grid, or whose handle lets the calendar's own keys move the dates under a move.
  it("moves an event from its popup's Move, by keyboard, through the drawn grid", async () => {
    const onEventChange = vi.fn<Change>();
    const event: CalendarEvent = { id: "plan", title: "Planning", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" };
    const calendar = (): ReactNode => (
      <AnnouncerProvider>
        <Calendar label="Team calendar" events={[event]} empty={EMPTY} timeZone="America/New_York" now={new Date("2026-11-19T15:00:00Z")} onEventChange={onEventChange} />
      </AnnouncerProvider>
    );
    root = createRoot(host as unknown as Parameters<typeof createRoot>[0]);
    act(() => {
      root?.render(calendar());
    });
    await waitForRender(() => {
      expect(host.querySelector('[data-event-id="plan"]')?.getAttribute("aria-haspopup")).toBe("dialog");
    });
    act(() => {
      (host.querySelector('[data-event-id="plan"]') as Control | null)?.click();
    });
    const move = [...host.querySelectorAll(".as-ds-calendar__popup-actions button")].find((each) => each.textContent === "Move") as Control | undefined;
    expect(move).toBeDefined();
    act(() => {
      move?.click();
    });
    const grip = host.querySelector('[role="application"]');
    expect(document.activeElement).toBe(grip);
    const title = host.querySelector(".as-ds-calendar__title")?.textContent;
    press("]", grip);
    press("t", grip);
    press("d", grip);
    const done = [...host.querySelectorAll(".as-ds-calendar-editing__handle button")].find((each) => each.textContent === "Done") ?? null;
    press("]", done);
    expect(host.querySelector(".as-ds-calendar__title")?.textContent).toBe(title);
    press("ArrowRight", grip);
    // The step previews in the grid: the event is drawn in Thursday's cell.
    const dayOf = (): string | null => {
      let at = host.querySelector('[data-event-id="plan"]')?.parentElement ?? null;
      while (at !== null && at.querySelector(".as-ds-calendar__day-button") === null) at = at.parentElement;
      return at?.querySelector(".as-ds-calendar__day-button")?.getAttribute("data-date") ?? null;
    };
    await waitForRender(() => {
      expect(dayOf()).toBe("2026-11-19");
    });
    press("Enter", host.querySelector('[role="application"]'));
    expect(onEventChange).toHaveBeenCalledWith(expect.objectContaining({ id: "plan", start: "2026-11-19T09:00:00-05:00", kind: "move" }));
  });

  // Catches focus handed back through a selector built from the id, which an id with a newline or a bracket breaks.
  it("hands focus back to an event whose id no selector could quote", async () => {
    const id = 'plan\n]"\\';
    const event: CalendarEvent = { id, title: "Planning", start: "2026-11-18T14:00:00Z", end: "2026-11-18T15:00:00Z" };
    root = createRoot(host as unknown as Parameters<typeof createRoot>[0]);
    act(() => {
      root?.render(
        <AnnouncerProvider>
          <Calendar label="Team calendar" events={[event]} empty={EMPTY} timeZone="America/New_York" now={new Date("2026-11-19T15:00:00Z")} onEventChange={vi.fn<Change>()} />
        </AnnouncerProvider>,
      );
    });
    const box = () =>
      [...host.querySelectorAll(".as-ds-calendar__event-box[data-event-key]")].find((each) => each.getAttribute("data-event-key") === id);
    await waitForRender(() => {
      expect(box()).toBeDefined();
    });
    act(() => {
      (box() as Control | undefined)?.click();
    });
    const move = [...host.querySelectorAll(".as-ds-calendar__popup-actions button")].find((each) => each.textContent === "Move") as Control | undefined;
    act(() => {
      move?.click();
    });
    press("Escape", host.querySelector('[role="application"]'));
    await waitForRender(() => {
      expect(document.activeElement, "focus back on the event").toBe(box());
    });
  });
});

