/**
 * The `recurrence` feature (lane B): `research/calendar/FEATURES.md`
 * "recurrence". Turned on by any event with `repeat`, it puts each series'
 * occurrences on the drawn range in `frame.events`, in the series' place.
 *
 * A series is expanded with `rrule` in the team zone's wall time: the first
 * occurrence's wall clock is handed to `rrule` as if it were UTC, so a 9:00
 * series stays at 9:00 across a daylight-saving change, and each occurrence
 * is written back as an instant with the team zone's offset at it. A wall
 * time the clock skips reads at the offset before the change (2:30 on the
 * spring-forward night is 3:30 daylight time) and one it shows twice reads as
 * the earlier (RFC 5545 3.3.5).
 */
import { useEffect, useMemo } from "react";
import * as rruleModule from "rrule";
import { addCalendarDays, startOfTeamDay } from "../../app/team-zone.js";
import { formatInZone } from "../../zone.js";
import { isAllDay, type CalendarEvent, type CalendarRange, type CalendarRepeat, type CalendarTime } from "../days.js";
import type { CalendarFeature } from "./types.js";

// rrule 2.8.1 has no exports field, so Node loads its CommonJS build, whose namespace holds the library under `default`.
const rrule: typeof rruleModule = rruleModule.RRule === undefined ? (rruleModule as unknown as { default: typeof rruleModule }).default : rruleModule;

/** The most occurrences of one series drawn on one range. */
const MOST_OCCURRENCES = 500;
const DAY_MS = 86_400_000;
/** More than any zone's clock has ever moved at once (two hours, Antarctica/Troll): the most a wall time and its instant drift apart across a change. */
const MOST_CLOCK_CHANGE_MS = 3 * 3_600_000;

/** How far `timeZone`'s clock is ahead of UTC at `instant`, in milliseconds. */
function offsetAt(instant: number, timeZone: string): number {
  const shown = formatInZone(new Date(instant), {
    timeZone,
    locale: "en-CA",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const [year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0] = (shown.match(/\d+/g) ?? []).map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second) - instant;
}

/** The team zone's wall clock at `instant`, written as the UTC instant that shows it. */
function wallOf(instant: number, timeZone: string): number {
  return instant + offsetAt(instant, timeZone);
}

/** The instant the team zone's clock shows `wall`: the earlier of two, or past a skipped hour at the offset before it. */
function instantOf(wall: number, timeZone: string): number {
  // A zone changes its clock at most once in the two days around a wall time.
  const before = offsetAt(wall - DAY_MS, timeZone);
  const after = offsetAt(wall + DAY_MS, timeZone);
  const shown = [wall - before, wall - after].filter((instant) => wallOf(instant, timeZone) === wall);
  return shown.length > 0 ? Math.min(...shown) : wall - before;
}

/** `instant` as the team zone writes it: `2026-11-02T09:00:00-05:00`. */
function written(instant: number, timeZone: string): CalendarTime {
  const offset = Math.round(offsetAt(instant, timeZone) / 60_000);
  const sign = offset < 0 ? "-" : "+";
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
  return `${new Date(instant + offset * 60_000).toISOString().slice(0, 19)}${sign}${hours}:${minutes}`;
}

/** A bare day `YYYY-MM-DD` as the UTC midnight `rrule` expands an all-day series on. */
function dayWall(value: string): number {
  const [year = 0, month = 1, day = 1] = value.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

function dayOf(wall: number): string {
  return new Date(wall).toISOString().slice(0, 10);
}

/** One period of each frequency whose periods all last the same in wall time, in milliseconds. */
const PERIOD_MS: Readonly<Partial<Record<number, number>>> = {
  [rrule.RRule.WEEKLY]: 7 * DAY_MS,
  [rrule.RRule.DAILY]: DAY_MS,
  [rrule.RRule.HOURLY]: 3_600_000,
  [rrule.RRule.MINUTELY]: 60_000,
  [rrule.RRule.SECONDLY]: 1000,
};

/**
 * The most occurrences a series runs through before the window when its
 * expansion has to begin at its first start (a COUNT, a BYSETPOS, a monthly
 * or yearly period); past them its rule counts as one that does not read.
 * Ten thousand of the finest grain take `rrule` about 20 ms.
 */
const MOST_LEADING = 10_000;

/** A series' rule as `rrule` runs it, and whether it runs from the first start, so its lead before the window is bounded. */
interface Expansion {
  readonly rule: rruleModule.RRule;
  readonly fromFirst: boolean;
}

/**
 * The rule `rrule` reads for a series starting at wall time `start`, begun as
 * near `from` as its grid allows, or `null` when it does not read as one.
 */
function ruleFor(repeat: CalendarRepeat, start: number, from: number, allDay: boolean, timeZone: string): Expansion | null {
  try {
    const options = rrule.RRule.parseString(repeat.rule);
    if (options.freq === undefined || options.freq === null) return null;
    if (options.interval !== undefined && !(Number.isInteger(options.interval) && options.interval > 0)) return null;
    if (options.count !== undefined && options.count !== null && !(Number.isInteger(options.count) && options.count >= 0)) return null;
    let until = options.until ?? null;
    // An UNTIL in UTC (RFC 5545 asks for one with a zoned start) bounds the series in wall time like every other time here.
    if (until !== null && !allDay && /UNTIL=[0-9T]+Z/i.test(repeat.rule)) until = new Date(wallOf(until.getTime(), timeZone));
    // With no COUNT or BYSETPOS and periods of one length, the expansion begins on the rule's grid at or before `from`, a whole
    // number of intervals on: every BY part reads the same from there, and a minutely series begun years ago costs what a daily one does.
    const period = PERIOD_MS[options.freq];
    const step = period === undefined ? undefined : period * (options.interval ?? 1);
    const fromFirst = step === undefined || (options.count ?? null) !== null || (options.bysetpos ?? null) !== null;
    const begin = fromFirst ? start : start + Math.max(Math.floor((from - start) / step), 0) * step;
    const rule = new rrule.RRule({ ...options, until, tzid: null, dtstart: new Date(begin) });
    // A rule `rrule` accepts but cannot run (a bad BYDAY) throws on its first step: read one now.
    rule.after(new Date(begin), true);
    return { rule, fromFirst };
  } catch {
    return null;
  }
}

/**
 * Hands `keep` the occurrences' starts, as wall times, from `low` to `high`,
 * both included, the series' own start first when in them; stops when `keep`
 * returns false. False when the rule ran past `MOST_LEADING` before `low`.
 */
function wallStarts(expansion: Expansion | null, start: number, low: number, high: number, keep: (wall: number) => boolean): boolean {
  // The event's start is its first occurrence whether or not it fits the rule (RFC 5545 3.8.5.3).
  if (start >= low && start <= high && !keep(start)) return true;
  if (expansion === null) return true;
  if (!expansion.fromFirst) {
    expansion.rule.between(new Date(Math.max(low, start + 1)), new Date(high), true, (date) => keep(date.getTime()));
    return true;
  }
  let leading = 0;
  expansion.rule.all((date) => {
    const wall = date.getTime();
    if (wall < low) {
      leading += 1;
      return leading <= MOST_LEADING;
    }
    if (wall === start) return true;
    return wall <= high && keep(wall);
  });
  return leading <= MOST_LEADING;
}

/** A series' drawn occurrences on `range`, and whether its rule read. */
function occurrencesOf(series: CalendarEvent & { repeat: CalendarRepeat }, range: CalendarRange, timeZone: string): { drawn: CalendarEvent[]; read: boolean } {
  const drawn: CalendarEvent[] = [];
  const occurrence = (start: CalendarTime, end: CalendarTime): boolean => {
    drawn.push({ ...series, start, end, repeats: true, occurrence: start });
    return drawn.length < MOST_OCCURRENCES;
  };
  if (isAllDay(series)) {
    const first = series.start.slice(0, 10);
    const length = Math.round((dayWall(series.end.slice(0, 10)) - dayWall(first)) / DAY_MS);
    const skipped = new Set((series.repeat.except ?? []).map((day) => day.slice(0, 10)));
    // Starts from the day the range's first day is `length` days into, to the range's last day.
    const low = dayWall(addCalendarDays(range.start, -Math.max(length, 0)));
    const high = dayWall(range.end);
    const expansion = ruleFor(series.repeat, dayWall(first), low, true, timeZone);
    const ran = wallStarts(expansion, dayWall(first), low, high, (wall) => {
      const start = dayOf(wall);
      const end = addCalendarDays(start, length);
      if (skipped.has(start) || (end <= range.start && start < range.start)) return true;
      return occurrence(start, end);
    });
    return { drawn, read: expansion !== null && ran };
  }
  const startInstant = Date.parse(series.start);
  const elapsed = Math.max(Date.parse(series.end) - startInstant, 0);
  const start = wallOf(startInstant, timeZone);
  const skipped = new Set((series.repeat.except ?? []).map((time) => Date.parse(time)));
  const rangeStart = startOfTeamDay(range.start, timeZone).getTime();
  const rangeEnd = startOfTeamDay(addCalendarDays(range.end, 1), timeZone).getTime();
  // The window FEATURES.md sets, in wall time, widened past the largest clock change: each start is then held to it as an instant.
  const low = wallOf(rangeStart - elapsed, timeZone) - MOST_CLOCK_CHANGE_MS;
  const high = wallOf(rangeEnd, timeZone) + MOST_CLOCK_CHANGE_MS;
  const expansion = ruleFor(series.repeat, start, low, false, timeZone);
  const ran = wallStarts(expansion, start, low, high, (wall) => {
    const at = instantOf(wall, timeZone);
    if (at >= rangeEnd) return false;
    if (at < rangeStart - elapsed || skipped.has(at)) return true;
    // Each occurrence lasts as long as the first, exactly (RFC 5545 3.8.5.3), so one across a clock change ends by elapsed time.
    const end = at + elapsed;
    // Kept when it overlaps the range: it ends inside it, or starts there (a series with no length).
    if (end <= rangeStart && at < rangeStart) return true;
    return occurrence(written(at, timeZone), written(end, timeZone));
  });
  return { drawn, read: expansion !== null && ran };
}

/** Each series and rule already reported, so one bad rule reaches `reportError` once on the page. */
const reported = new Set<string>();

const Recurrence: CalendarFeature = ({ context, frame, next }) => {
  const { timeZone } = context;
  const { start, end } = context.range;
  const expanded = useMemo(() => {
    if (!frame.events.some((event) => event.repeat !== undefined)) return { events: frame.events, unread: [] };
    const events: CalendarEvent[] = [];
    const unread: CalendarEvent[] = [];
    for (const event of frame.events) {
      if (event.repeat === undefined) {
        events.push(event);
        continue;
      }
      const { drawn, read } = occurrencesOf({ ...event, repeat: event.repeat }, { start, end }, timeZone);
      events.push(...drawn);
      if (!read) unread.push(event);
    }
    return { events, unread };
  }, [frame.events, timeZone, start, end]);

  useEffect(() => {
    for (const event of expanded.unread) {
      const rule = event.repeat?.rule ?? "";
      const key = `${event.id}\u0000${rule}`;
      if (reported.has(key)) continue;
      reported.add(key);
      // Reported as the page reports an uncaught error, so the app's own error reporting hears of it.
      (globalThis as { reportError?: (error: unknown) => void }).reportError?.(
        new Error(`Calendar: the repeat rule "${rule}" of event "${event.id}" does not read; only its first occurrence is drawn.`),
      );
    }
  }, [expanded.unread]);

  const passed = useMemo(() => (expanded.events === frame.events ? frame : { ...frame, events: expanded.events }), [frame, expanded.events]);
  return next(passed);
};

export default Recurrence;
