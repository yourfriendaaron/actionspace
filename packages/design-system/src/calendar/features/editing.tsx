/**
 * The `editing` feature (`research/calendar/FEATURES.md` "editing"), turned
 * on by `onEventChange` or `onCreate`.
 *
 * With `onEventChange`, events move and resize by pointer (snapping to 15
 * minutes in the time grids, to days in the month; a 300 ms press on touch)
 * and by keyboard, through the popup's "Move" and "Change duration", which
 * put a focused handle in the overlay. FullCalendar's own change is always
 * reverted: the feature draws the event's pending or accepted place as an
 * override of it in `frame.events`, keyed by `keyOf`, so the app's events
 * stay the one record of where an event is. A returned promise marks the
 * event busy until it settles; `false`, a rejection or a throw puts it back
 * and says "Couldn't move <title>". A series asks "This event" or "All
 * events" before the app hears of the change. An accepted change offers Undo
 * in a toast for 10 seconds, and on `z`; the seconds stop while the pointer is
 * over the toast or focus is in it, and run on from the time left. The toast
 * is `Toast`: while the app decides an undo it holds, reading "Undoing…", and
 * a refused undo says so in it and offers Undo again.
 *
 * With `onCreate`, dragging across empty time in the time grids, or `c` in
 * any view, hands the app the span chosen.
 */
import { Button, Modal, RadioButton, RadioButtonGroup } from "@carbon/react";
import type { AllowFunc, DateSelectInfo, EventDisplayInfo, EventDropInfo, EventResizeDoneInfo } from "@fullcalendar/react";
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Toast, isThenable } from "../../announce.js";
import { errorCodes } from "../../error-codes.js";
import { addCalendarDays, instantOf, offsetAt, teamDate } from "../../app/team-zone.js";
import { sessionEnds } from "../../live/resources.js";
import { useSessionEnd } from "../../live/use-session-end.js";
import { formatInZone } from "../../zone.js";
import { LOCALE, isAllDay, keyOf, type CalendarEvent, type CalendarEventChange, type CalendarSlot, type CalendarView } from "../days.js";
import { useHeldKeyAnnounce } from "../held-key.js";
import type { CalendarFeature, CalendarShortcut, FeatureContext, FeatureProps, PopupAction } from "./types.js";

/** The class FullCalendar's event box carries while its change is pending. */
const BUSY = "as-ds-calendar__event-box--busy";
/** How long the toast offers Undo. */
const UNDO_MS = 10_000;
/** The pointer and keyboard step in the time grids, in minutes. */
const SNAP_MINUTES = 15;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const TIME_GRIDS: ReadonlySet<CalendarView> = new Set(["day", "workWeek", "week"]);

/** Where an event sits: its `start`, exclusive `end` and whether it is all-day, as `CalendarTime`s. */
type Place = CalendarSlot;

/** An event drawn somewhere other than the app's events say: while its change is asked or pending, or accepted until the app's events change. */
interface Override {
  place: Place;
  /** The app's events when the change was accepted; the override goes once they change. Unset while the change is still open. */
  seen?: readonly CalendarEvent[];
  /** Accepted after a wait: the next render holds it against the app's events it draws. */
  settled?: boolean;
}

/** Functions that keep one identity for the component's life, each calling the latest render's. */
function useStableActions(current: Actions): Actions {
  const latest = useRef(current);
  useLayoutEffect(() => {
    latest.current = current;
  });
  return useMemo<Actions>(
    () => ({
      drop: (info) => {
        latest.current.drop(info);
      },
      resize: (info) => {
        latest.current.resize(info);
      },
      allow: (span, moving) => latest.current.allow(span, moving),
      select: (info) => {
        latest.current.select(info);
      },
      start: (mode, event) => {
        latest.current.start(mode, event);
      },
      key: (event, from) => {
        latest.current.key(event, from);
      },
      finish: (drop, from) => {
        latest.current.finish(drop, from);
      },
      choose: (scope) => {
        latest.current.choose(scope);
      },
      undo: () => latest.current.undo(),
      create: () => {
        latest.current.create();
      },
    }),
    [],
  );
}

/** Whether a refusal carries one of `ERR-03`'s codes, which the toast words itself. */
function standardCode(thrown: unknown): boolean {
  const code = typeof thrown === "object" && thrown !== null ? (thrown as { code?: unknown }).code : undefined;
  return typeof code === "string" && (errorCodes as readonly string[]).includes(code);
}

/** How an undo ended, heard by the toast's Undo. */
interface UndoEnd {
  done(): void;
  /** What refused it: the app's throw or rejection, or nothing when it answered `false`. */
  refused(thrown: unknown): void;
}

/** An accepted change the toast offers to undo. */
interface Done {
  /** The drawn event's key. */
  key: string;
  change: CalendarEventChange;
  /** Where the event was before it. */
  old: Place;
  title: string;
  text: string;
  /** Which accepted change this is, so each mounts its own toast and counts its own seconds. */
  id: number;
}

/** A keyboard move or duration change under way. */
interface Handle {
  mode: "move" | "duration";
  key: string;
  event: CalendarEvent;
  origin: Place;
  place: Place;
  /** The override before the handle opened, put back on Escape. */
  prior: Override | undefined;
}

/** A change to a series, waiting on "This event" or "All events". */
interface Asking {
  key: string;
  event: CalendarEvent;
  change: Omit<CalendarEventChange, "scope">;
  old: Place;
  prior: Override | undefined;
}

/** The DOM the feature touches, read structurally. */
interface Drawn {
  readonly isConnected: boolean;
  focus(): void;
  closest(selector: string): Drawn | null;
  contains(other: unknown): boolean;
  querySelector(selector: string): Drawn | null;
  querySelectorAll(selector: string): ArrayLike<Drawn>;
  getAttribute(name: string): string | null;
}

const reported = new WeakSet<object>();

/** Reports an app's failed change once per error, as the page reports an uncaught error (`OBS-01`). */
function report(error: unknown): void {
  if (typeof error === "object" && error !== null) {
    if (reported.has(error)) return;
    reported.add(error);
  }
  const reportError = (globalThis as { reportError?: (error: unknown) => void }).reportError;
  reportError?.(error instanceof Error ? error : new Error("Calendar: onEventChange failed.", { cause: error }));
}

/** The instant the team clock shows `minutes` past the start of `day`; past the day's end it runs on into the next. */
function instantAt(day: string, minutes: number, timeZone: string): number {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return instantOf(Date.UTC(year, month - 1, date) + minutes * MINUTE_MS, timeZone);
}

/** The team day and wall-clock minutes of an instant. */
function wallOf(instant: number, timeZone: string): { day: string; minutes: number } {
  const offset = offsetAt(instant, timeZone);
  const shifted = new Date(instant + offset);
  return { day: shifted.toISOString().slice(0, 10), minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes() };
}

/** An instant as a `CalendarTime` with the team zone's offset: `2026-11-18T09:45:00-05:00`. */
function isoAt(instant: number, timeZone: string): string {
  const offset = offsetAt(instant, timeZone);
  const local = new Date(instant + offset).toISOString().slice(0, 19);
  const sign = offset < 0 ? "-" : "+";
  const minutes = Math.abs(offset) / MINUTE_MS;
  return `${local}${sign}${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** The whole days from `from` to `to`, both `YYYY-MM-DD`. */
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

function placeOf(event: CalendarEvent): Place {
  const allDay = isAllDay(event);
  return allDay
    ? { start: event.start.slice(0, 10), end: event.end.slice(0, 10), allDay }
    : { start: event.start, end: event.end, allDay };
}

function samePlace(one: Place, other: Place): boolean {
  if (one.allDay !== other.allDay) return false;
  if (one.allDay) return one.start === other.start && one.end === other.end;
  return Date.parse(one.start) === Date.parse(other.start) && Date.parse(one.end) === Date.parse(other.end);
}

/** Where FullCalendar put an event it moved or resized, an end it dropped taken from the event's own length. */
function placeFromCalendar(moved: { start: Date | null; end: Date | null; allDay: boolean }, old: Place, timeZone: string): Place | null {
  if (moved.start === null) return null;
  if (moved.allDay) {
    const start = teamDate(moved.start, timeZone);
    const length = old.allDay ? Math.max(1, daysBetween(old.start, old.end)) : 1;
    return { start, end: moved.end === null ? addCalendarDays(start, length) : teamDate(moved.end, timeZone), allDay: true };
  }
  const start = moved.start.getTime();
  const length = old.allDay ? HOUR_MS : Date.parse(old.end) - Date.parse(old.start);
  const end = moved.end === null ? start + length : moved.end.getTime();
  return { start: isoAt(start, timeZone), end: isoAt(end, timeZone), allDay: false };
}

/** One keyboard step from `place`: a move by days and minutes keeping its length, or a new end. */
function stepped(place: Place, mode: Handle["mode"], days: number, minutes: number, timeZone: string): Place {
  if (place.allDay) {
    if (mode === "duration") {
      const end = addCalendarDays(place.end, days);
      return end <= place.start ? place : { ...place, end };
    }
    return { start: addCalendarDays(place.start, days), end: addCalendarDays(place.end, days), allDay: true };
  }
  const start = Date.parse(place.start);
  const end = Date.parse(place.end);
  if (mode === "duration") {
    const next = end + minutes * MINUTE_MS;
    return next - start < SNAP_MINUTES * MINUTE_MS ? place : { ...place, end: isoAt(next, timeZone) };
  }
  // A step of minutes is time passing, so each goes the way it was asked over a clock change; a move of days keeps the clock time.
  const wall = wallOf(start, timeZone);
  const moved = days === 0 ? start + minutes * MINUTE_MS : instantAt(addCalendarDays(wall.day, days), wall.minutes + minutes, timeZone);
  return { start: isoAt(moved, timeZone), end: isoAt(moved + end - start, timeZone), allDay: false };
}

/** A day string as the instant of its noon in UTC, which `formatInZone` writes as that day in "UTC". */
function noon(day: string): Date {
  return new Date(`${day}T12:00:00Z`);
}

/** How the feature says a place in words. */
interface Wording {
  /** "Tuesday 9:45 AM to 10:00 AM", "Tuesday to Thursday". */
  place(place: Place): string;
  /** Where it starts: "Tuesday 9:45 AM". */
  at(place: Place): string;
}

/** The words for a place in the team's zone, a weekday alone where the view draws each weekday once. */
function wording({ timeZone, view, days }: Pick<FeatureContext, "timeZone" | "view" | "days">): Wording {
  // A weekday names one day where the view shows each weekday once; elsewhere the date goes with it.
  const dayWord = (day: string): string =>
    TIME_GRIDS.has(view) && days.includes(day)
      ? formatInZone(noon(day), { timeZone: "UTC", locale: LOCALE, weekday: "long" })
      : formatInZone(noon(day), { timeZone: "UTC", locale: LOCALE, weekday: "long", month: "long", day: "numeric" });
  const time = (instant: number): string => formatInZone(new Date(instant), { timeZone, locale: LOCALE, hour: "numeric", minute: "2-digit" });
  const when = (instant: number): string => {
    const day = teamDate(new Date(instant), timeZone);
    const word = dayWord(day);
    return word.includes(",") ? `${word}, ${time(instant)}` : `${word} ${time(instant)}`;
  };
  return {
    place: (place) => {
      if (place.allDay) {
        const last = addCalendarDays(place.end, -1);
        return last <= place.start ? dayWord(place.start) : `${dayWord(place.start)} to ${dayWord(last)}`;
      }
      const start = Date.parse(place.start);
      const end = Date.parse(place.end);
      const sameDay = teamDate(new Date(start), timeZone) === teamDate(new Date(end - 1), timeZone);
      return `${when(start)} to ${sameDay ? time(end) : when(end)}`;
    },
    at: (place) => (place.allDay ? dayWord(place.start) : when(Date.parse(place.start))),
  };
}

/** What the feature's overlay and options call, the same functions for the feature's life. */
interface Actions {
  drop(info: EventDropInfo): void;
  resize(info: EventResizeDoneInfo): void;
  allow: AllowFunc;
  select(info: DateSelectInfo): void;
  start(mode: Handle["mode"], event: CalendarEvent): void;
  key(event: KeyboardEvent<Drawn>, from: Drawn | null): void;
  finish(drop: boolean, from: Drawn | null): void;
  choose(scope: CalendarEventChange["scope"] | null): void;
  /** Takes the offered change back; settles once the app has decided, rejecting with what refused it. */
  undo(): Promise<void>;
  create(): void;
}

function Editing({ context, frame, next }: FeatureProps): ReactNode {
  const { props, timeZone, view } = context;
  const changes = props.onEventChange !== undefined;
  const creates = props.onCreate !== undefined;
  const timeGrid = TIME_GRIDS.has(view);

  const [overrides, setOverrides] = useState<ReadonlyMap<string, Override>>(() => new Map());
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [toast, setToast] = useState<Done | null>(null);
  // The toast drawn: the one offered, or the last one while its exit plays.
  const [drawnToast, setDrawnToast] = useState<Done | null>(null);
  if (toast !== null && drawnToast !== toast) setDrawnToast(toast);
  const accepted = useRef(0);
  // The undo the app is deciding, so a second Undo or z joins it instead of sending it again.
  const undoing = useRef<{ of: Done; ended: Promise<void> } | null>(null);
  // How many changes each event has begun, so one settling after a newer change leaves the newer one drawn.
  const began = useRef(new Map<string, number>());
  // A toast gone, by its own close or by its exit after Undo, stops being offered and drawn; a newer one stays.
  const toastGone = useCallback((gone: Done): void => {
    setToast((now) => (now === gone ? null : now));
    setDrawnToast((now) => (now === gone ? null : now));
  }, []);
  const [handle, setHandle] = useState<Handle | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [focusTo, setFocusTo] = useState<{ from: Drawn | null; key: string } | null>(null);
  // Each names an event read under the session that ended, and is drawn whether or not the grid is.
  useSessionEnd(() => {
    setOverrides(new Map());
    setHandle(null);
    setAsking(null);
    setToast(null);
    setDrawnToast(null);
  });

  // An accepted change stays drawn until the app's events change, which then say where the event is;
  // one settled while the app's events were drawn holds against those.
  const kept = [...overrides].flatMap(([key, override]): [string, Override][] => {
    if (override.seen !== undefined) return override.seen === props.events ? [[key, override]] : [];
    return [[key, override.settled === true ? { place: override.place, seen: props.events } : override]];
  });
  if (kept.length !== overrides.size || kept.some(([key, override]) => overrides.get(key) !== override)) setOverrides(new Map(kept));

  const events = useMemo(
    () =>
      overrides.size === 0
        ? frame.events
        : frame.events.map((event) => {
            const override = overrides.get(keyOf(event));
            return override === undefined ? event : { ...event, ...override.place };
          }),
    [frame.events, overrides],
  );

  const { days } = context;
  const announcePlace = useHeldKeyAnnounce(context.announce);
  const say = useMemo(() => wording({ timeZone, view, days }), [timeZone, view, days]);

  const actions = useStableActions(buildActions());

  /** The feature's actions over this render's state; `useStableActions` keeps one identity for them. */
  function buildActions(): Actions {
    const drawnEvents = props.events;
    const byKey = new Map(events.map((event) => [keyOf(event), event]));
    const series = (event: CalendarEvent): boolean => event.repeat !== undefined || event.repeats === true;

    const place = (key: string, override: Override | undefined): void => {
      setOverrides((now) => {
        const updated = new Map(now);
        if (override === undefined) updated.delete(key);
        else updated.set(key, override);
        return updated;
      });
    };
    const settleBusy = (key: string, on: boolean): void => {
      setBusy((now) => {
        const updated = new Set(now);
        if (on) updated.add(key);
        else updated.delete(key);
        return updated;
      });
    };

    /** Hands the app a change and draws it while the app decides; `undo` marks one from the toast, which offers no new toast and hears how it ended. */
    const propose = (key: string, title: string, change: CalendarEventChange, old: Place, prior: Override | undefined, undo?: UndoEnd): void => {
      const onEventChange = props.onEventChange;
      if (onEventChange === undefined) return;
      const placed: Place = { start: change.start, end: change.end, allDay: change.allDay };
      const turn = (began.current.get(key) ?? 0) + 1;
      began.current.set(key, turn);
      // Settling after a newer change to the event began, it leaves the newer one's place and busy mark.
      const newest = (): boolean => began.current.get(key) === turn;
      const session = sessionEnds();
      /** Settled after the session it began under ended, a change says and draws nothing: its title is the last person's. */
      const outlived = (): boolean => {
        if (sessionEnds() === session) return false;
        if (newest()) settleBusy(key, false);
        undo?.done();
        return true;
      };
      place(key, { place: placed });
      const refuse = (error?: { error: unknown }): void => {
        if (error !== undefined) report(error.error);
        if (outlived()) return;
        if (newest()) {
          place(key, prior);
          settleBusy(key, false);
        }
        // A refused undo is said by its toast, which stays to offer Undo again.
        if (undo === undefined) context.announce(`Couldn't move ${title}`);
        else undo.refused(error?.error);
      };
      // Accepted at once, it holds against the events drawn now; accepted later, against those drawn when it settles.
      const accept = (now: boolean): void => {
        if (outlived()) return;
        if (newest()) {
          place(key, now ? { place: placed, seen: drawnEvents } : { place: placed, settled: true });
          settleBusy(key, false);
        }
        if (undo !== undefined) {
          context.announce(`Undid the change to ${title}`);
          undo.done();
          return;
        }
        const text = change.kind === "move" ? `Moved ${title} to ${say.at(placed)}` : `Changed ${title} to ${say.place(placed)}`;
        // The toast announces itself as it opens.
        accepted.current += 1;
        setToast({ key, change, old, title, text, id: accepted.current });
      };
      let result: unknown;
      try {
        result = onEventChange(change);
      } catch (error) {
        refuse({ error });
        return;
      }
      if (!isThenable(result)) {
        if (result === false) refuse();
        else accept(true);
        return;
      }
      settleBusy(key, true);
      result.then(
        (value) => {
          if (value === false) refuse();
          else accept(false);
        },
        (error: unknown) => {
          refuse({ error });
        },
      );
    };

    /** A change the reader made: asked about first for a series, else handed to the app. */
    const begin = (event: CalendarEvent, moved: Place, kind: CalendarEventChange["kind"], prior: Override | undefined, from: Drawn | null): void => {
      const key = keyOf(event);
      const old = placeOf(event);
      if (samePlace(old, moved)) return;
      const change = {
        id: event.id,
        ...(series(event) ? { occurrence: event.occurrence ?? event.start } : {}),
        start: moved.start,
        end: moved.end,
        allDay: moved.allDay,
        kind,
      };
      if (series(event)) {
        place(key, { place: moved });
        setAsking({ key, event, change, old, prior });
        setFocusTo({ from, key });
        return;
      }
      propose(key, event.title, { ...change, scope: "event" }, old, prior);
    };

    const fromCalendar = (info: EventDropInfo | EventResizeDoneInfo, kind: CalendarEventChange["kind"]): void => {
      // The app's events say where an event is; the feature draws the change as an override.
      info.revert();
      const event = byKey.get(info.event.id);
      if (event === undefined) return;
      const moved = placeFromCalendar(info.event, placeOf(event), timeZone);
      if (moved !== null) begin(event, moved, kind, overrides.get(keyOf(event)), (info.el as unknown as Drawn).closest(".as-ds-calendar"));
    };

    const finish = (drop: boolean, from: Drawn | null): void => {
      if (handle === null) return;
      setHandle(null);
      setFocusTo({ from, key: handle.key });
      place(handle.key, handle.prior);
      // Said through the held key's own, so a key still down says nothing of the place given up.
      if (!drop && !samePlace(handle.place, handle.origin)) announcePlace(`${handle.event.title}, ${say.place(handle.origin)}`);
      if (drop) begin(handle.event, handle.place, handle.mode === "move" ? "move" : "resize", handle.prior, from);
    };

    return {
      drop: (info) => {
        fromCalendar(info, "move");
      },
      resize: (info) => {
        fromCalendar(info, "resize");
      },
      allow: (_span, moving) => moving === null || (!busy.has(moving.id) && asking?.key !== moving.id && handle?.key !== moving.id),
      select: (info) => {
        info.view.calendar.unselect();
        props.onCreate?.(
          info.allDay
            ? { start: teamDate(info.start, timeZone), end: teamDate(info.end, timeZone), allDay: true }
            : { start: isoAt(info.start.getTime(), timeZone), end: isoAt(info.end.getTime(), timeZone), allDay: false },
        );
      },
      start: (mode, event) => {
        const key = keyOf(event);
        const origin = placeOf(event);
        setHandle({ mode, key, event, origin, place: origin, prior: overrides.get(key) });
      },
      key: (press, from) => {
        if (handle === null) return;
        const across = handle.place.allDay || !timeGrid ? 7 : 0;
        const steps: Readonly<Record<string, readonly [number, number]>> =
          handle.mode === "move"
            ? { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [-across, across === 0 ? -SNAP_MINUTES : 0], ArrowDown: [across, across === 0 ? SNAP_MINUTES : 0] }
            : handle.place.allDay
              ? { ArrowUp: [-1, 0], ArrowDown: [1, 0] }
              : { ArrowUp: [0, -SNAP_MINUTES], ArrowDown: [0, SNAP_MINUTES] };
        if (press.key === "Enter" || press.key === "Escape") {
          press.preventDefault();
          press.stopPropagation();
          finish(press.key === "Enter", from);
          return;
        }
        const step = Object.hasOwn(steps, press.key) ? steps[press.key] : undefined;
        if (step === undefined) return;
        press.preventDefault();
        press.stopPropagation();
        const moved = stepped(handle.place, handle.mode, step[0], step[1], timeZone);
        if (samePlace(moved, handle.place)) return;
        setHandle({ ...handle, place: moved });
        place(handle.key, { place: moved });
        announcePlace(`${handle.event.title}, ${say.place(moved)}`);
        // A move off the drawn days takes the calendar along, so the event stays in sight.
        const day = moved.allDay ? moved.start : teamDate(new Date(Date.parse(moved.start)), timeZone);
        if (!context.days.includes(day)) context.navigate(view, day);
      },
      finish,
      choose: (scope) => {
        if (asking === null) return;
        setAsking(null);
        if (scope === null) {
          place(asking.key, asking.prior);
          return;
        }
        propose(asking.key, asking.event.title, { ...asking.change, scope }, asking.old, asking.prior);
      },
      undo: () => {
        if (toast === null) return Promise.resolve();
        // Undo and z on this toast while the app decides are the same undo; a newer toast's is its own.
        if (undoing.current?.of === toast) return undoing.current.ended;
        const done = toast;
        const { key, change, old, title } = done;
        const now: Place = { start: change.start, end: change.end, allDay: change.allDay };
        const ended = new Promise<void>((resolve, reject) => {
          propose(key, title, { ...change, start: old.start, end: old.end, allDay: old.allDay }, now, overrides.get(key), {
            done: () => {
              // Taken back, the toast leaves through its exit; refused, it stays and says so.
              setToast((current) => (current === done ? null : current));
              resolve();
            },
            refused: reject,
          });
        });
        const mine = { of: done, ended };
        undoing.current = mine;
        const settled = (): void => {
          if (undoing.current === mine) undoing.current = null;
        };
        ended.then(settled, settled);
        return ended;
      },
      create: () => {
        const onCreate = props.onCreate;
        if (onCreate === undefined) return;
        const [hours = 9, minutes = 0] = context.workingHours.start.split(":").map(Number);
        const startMinutes = context.day === context.today ? (Math.floor(wallOf((props.now ?? new Date()).getTime(), timeZone).minutes / 60) + 1) * 60 : hours * 60 + minutes;
        const start = instantAt(context.day, startMinutes, timeZone);
        onCreate({ start: isoAt(start, timeZone), end: isoAt(start + HOUR_MS, timeZone), allDay: false });
      },
    };
  }

  // Focus goes back to the event once the handle has closed and the event is drawn in its place.
  // Each close that hands focus back sets a new target, so a target is focused once.
  const idle = handle === null && asking === null;
  useEffect(() => {
    if (focusTo === null || !idle) return;
    // Matched by value, not through a selector, so any id an app gives an event works.
    const boxes = Array.from(focusTo.from?.querySelectorAll(".as-ds-calendar__event-box[data-event-key]") ?? []);
    boxes.find((box) => box.getAttribute("data-event-key") === focusTo.key)?.focus();
  }, [focusTo, idle]);

  const incomingClass = frame.options.eventClass;
  const eventClass = useCallback(
    (info: EventDisplayInfo): string => {
      const own: unknown = typeof incomingClass === "function" ? incomingClass(info) : incomingClass;
      const before = Array.isArray(own) ? own.join(" ") : typeof own === "string" ? own : "";
      const mine = busy.has(info.event.id) ? BUSY : "";
      return [before, mine].filter((each) => each !== "").join(" ");
    },
    [incomingClass, busy],
  );

  const options = useMemo(
    () => ({
      ...frame.options,
      ...(changes
        ? {
            editable: true,
            eventStartEditable: true,
            eventDurationEditable: true,
            eventDrop: actions.drop,
            eventResize: actions.resize,
            eventAllow: actions.allow,
            snapDuration: "00:15:00",
          }
        : {}),
      ...(creates && timeGrid ? { selectable: true, select: actions.select, selectMirror: true } : {}),
      longPressDelay: 300,
      eventClass,
    }),
    [frame.options, changes, creates, timeGrid, actions, eventClass],
  );

  const incomingActions = frame.popupActions;
  const popupActions = useCallback(
    (event: CalendarEvent): readonly PopupAction[] => {
      const before = incomingActions(event);
      if (!changes || event.editable === false || event.href !== undefined || busy.has(keyOf(event))) return before;
      return [
        ...before,
        { id: "move", label: "Move", run: (chosen) => actions.start("move", chosen) },
        { id: "duration", label: "Change duration", run: (chosen) => actions.start("duration", chosen) },
      ];
    },
    [incomingActions, changes, busy, actions],
  );

  // z takes the change back as Undo does; the calendar announces a refusal, and the toast stays with Undo.
  const undoByKey = useCallback((): void => {
    actions.undo().catch(() => undefined);
  }, [actions]);

  const shortcuts = useMemo<readonly CalendarShortcut[]>(
    () => [
      ...frame.shortcuts,
      ...(creates ? [{ key: "c", label: "Create an event", run: actions.create }] : []),
      ...(toast === null ? [] : [{ key: "z", label: "Undo the last change", run: undoByKey }]),
    ],
    [frame.shortcuts, creates, toast, actions, undoByKey],
  );

  // One overlay node always, so the overlay's order stays the chain's while the toast, handle and dialog come and go.
  const overlay = useMemo(
    () => (
      <Fragment key="editing">
        {handle === null && drawnToast === null ? null : (
          <div className="as-ds-calendar-editing__dock">
            {handle === null ? null : <MoveHandle handle={handle} actions={actions} say={say} />}
            {drawnToast === null ? null : (
              <UndoToast key={drawnToast.id} done={drawnToast} open={toast === drawnToast} actions={actions} onGone={toastGone} />
            )}
          </div>
        )}
        {asking === null ? null : <SeriesDialog asking={asking} actions={actions} />}
      </Fragment>
    ),
    [handle, toast, drawnToast, asking, actions, say, toastGone],
  );

  const passed = useMemo(
    () => ({ ...frame, options, events, popupActions, shortcuts, overlay: [...frame.overlay, overlay] }),
    [frame, options, events, popupActions, shortcuts, overlay],
  );
  return next(passed);
}

/** The keyboard's move or duration handle: focused when it opens, it takes the arrows, Enter and Escape. */
function MoveHandle({ handle, actions, say }: { handle: Handle; actions: Actions; say: Wording }): ReactNode {
  const ref = useRef<Drawn | null>(null);
  const hintId = useId();
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const moving = handle.mode === "move";
  const hint = moving
    ? "Arrow keys move it, Enter drops it, Escape puts it back."
    : "Up and down change when it ends, Enter keeps it, Escape puts it back.";
  const from = (): Drawn | null => ref.current?.closest(".as-ds-calendar") ?? null;
  return (
    <div
      className="as-ds-calendar-editing__handle"
      // The grip and its Cancel and Done own every key while open, so the calendar's keys do not move the dates under the move.
      data-owns-keys=""
      onBlur={(event) => {
        // Focus leaving the handle and its buttons puts the event back.
        const target = event.currentTarget as unknown as Drawn;
        if (event.relatedTarget !== null && !target.contains(event.relatedTarget)) actions.finish(false, null);
      }}
    >
      <div
        ref={(element) => {
          ref.current = element as unknown as Drawn | null;
        }}
        className="as-ds-calendar-editing__handle-grip"
        role="application"
        aria-roledescription={moving ? "move handle" : "duration handle"}
        aria-label={`${moving ? "Moving" : "Changing the duration of"} ${handle.event.title}, ${say.place(handle.place)}`}
        aria-describedby={hintId}
        tabIndex={0}
        onKeyDown={(event) => {
          actions.key(event as unknown as KeyboardEvent<Drawn>, from());
        }}
      >
        <span className="as-ds-calendar-editing__handle-title">{`${moving ? "Moving" : "Changing"} ${handle.event.title}`}</span>
        <span className="as-ds-calendar-editing__handle-place">{say.place(handle.place)}</span>
      </div>
      <p id={hintId} className="as-ds-calendar-editing__handle-hint">
        {hint}
      </p>
      <div className="as-ds-calendar-editing__handle-actions">
        <Button
          kind="ghost"
          size="sm"
          onClick={() => {
            actions.finish(false, from());
          }}
        >
          Cancel
        </Button>
        <Button
          kind="primary"
          size="sm"
          onClick={() => {
            actions.finish(true, from());
          }}
        >
          Done
        </Button>
      </div>
    </div>
  );
}

/**
 * The accepted change, with Undo: `Toast` with its action, announced through the app's announcer.
 * It offers Undo for 10 seconds, held while the pointer is over it or focus is in it (WCAG 2.2.1);
 * each accepted change mounts its own, which counts afresh. `open` false (Undo or z took the change
 * back) plays its exit; once it has gone, by that or by itself, `onGone` clears it.
 */
function UndoToast({ done, open, actions, onGone }: { done: Done; open: boolean; actions: Actions; onGone: (gone: Done) => void }): ReactNode {
  return (
    <div className="as-ds-calendar-editing__toast">
      <Toast
        kind="success"
        title={done.text}
        open={open}
        timeout={UNDO_MS}
        action={{
          label: "Undo",
          busyLabel: "Undoing…",
          onClick: () => actions.undo(),
          // A standard code's own sentence says more ("Someone else changed this…"); any other refusal says what became of the event.
          refusalSentence: (thrown) => (standardCode(thrown) ? undefined : `${done.title} stays where you moved it.`),
        }}
        onClose={() => {
          onGone(done);
        }}
      />
    </div>
  );
}

/** "This event" or "All events" for a change to a series; Escape or Cancel puts the event back. */
function SeriesDialog({ asking, actions }: { asking: Asking; actions: Actions }): ReactNode {
  const [scope, setScope] = useState<CalendarEventChange["scope"]>("event");
  const name = useId();
  const moving = asking.change.kind === "move";
  return (
    <Modal
      open
      size="xs"
      className="as-ds-calendar-editing__series"
      modalHeading={moving ? `Move ${asking.event.title}` : `Change ${asking.event.title}`}
      primaryButtonText={moving ? "Move" : "Change"}
      secondaryButtonText="Cancel"
      onRequestSubmit={() => {
        actions.choose(scope);
      }}
      onSecondarySubmit={() => {
        actions.choose(null);
      }}
      onRequestClose={() => {
        actions.choose(null);
      }}
    >
      <RadioButtonGroup
        legendText="This is a repeating event"
        name={name}
        orientation="vertical"
        valueSelected={scope}
        onChange={(value) => {
          setScope(value === "series" ? "series" : "event");
        }}
      >
        <RadioButton labelText="This event" value="event" id={`${name}-event`} />
        <RadioButton labelText="All events" value="series" id={`${name}-series`} />
      </RadioButtonGroup>
    </Modal>
  );
}

const editing: CalendarFeature = Editing;

export default editing;
