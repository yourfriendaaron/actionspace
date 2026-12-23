/**
 * The calendar's day arithmetic, on `YYYY-MM-DD` day strings in the team's
 * zone (`DSN-26`): which days a view shows, its title, where a key moves the
 * focused day, and which team days an event falls on. A day string names a
 * calendar day, so nothing here reads the browser's zone; an event's instants
 * become team days through `teamDate`. Labels are English, as FullCalendar's
 * own `en` locale writes the grid.
 */
import { addCalendarDays, startOfTeamDay, teamDate } from "../app/team-zone.js";
import { formatInZone, formatRangeInZone } from "../zone.js";

/** The views the calendar draws with no opt-in, the four `offeredViews` gives when `views` is left out. */
export const CALENDAR_VIEWS = ["month", "week", "workWeek", "day"] as const;
/**
 * A view: one of `CALENDAR_VIEWS`, or `agenda` (the week's events as a list,
 * by day) or `year` (the twelve months), drawn only when `views` names them
 * (`research/calendar/FEATURES.md` "views").
 */
export type CalendarView = (typeof CALENDAR_VIEWS)[number] | "agenda" | "year";

/**
 * The colours an event may take: Carbon's tag colours, each read from its
 * `--cds-tag-color-*` token so it follows the theme. A closed set, never free
 * CSS (`DSN-01`).
 */
export const CALENDAR_EVENT_COLORS = ["blue", "cyan", "teal", "green", "purple", "magenta", "red", "gray"] as const;
export type CalendarEventColor = (typeof CALENDAR_EVENT_COLORS)[number];

/** A day of the week, Sunday 0. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** The locale every label is written in, FullCalendar's `en`, so the server and the browser write the same words. */
export const LOCALE = "en-US";

/**
 * How every time a calendar reads or reports is written, events and
 * features alike: an ISO instant with its offset or `Z`
 * (`2026-11-18T14:00:00Z`), or a bare team day `YYYY-MM-DD` for an all-day
 * event. A date-time with no offset is never used: the browser would read it
 * in its own zone. An end is exclusive.
 */
export type CalendarTime = string;

/** A series: the event repeats by an RFC 5545 rule, from its `start` (`research/calendar/FEATURES.md` "recurrence"). */
export interface CalendarRepeat {
  /** An `RRULE` value without the `RRULE:` prefix: `FREQ=WEEKLY;BYDAY=MO,WE`. Read in the team zone's wall time from `start`. */
  rule: string;
  /** Occurrence starts left out, each written as the occurrence's `start` is (a `CalendarTime`). */
  except?: readonly CalendarTime[];
}

/** A layer events belong to, which a reader can hide: "Team", "Holidays". */
export interface CalendarLayer {
  id: string;
  label: string;
  /**
   * The colour of its events that set none. When no listed layer sets one,
   * each marks its events with a category colour instead: see `layerMarks`.
   */
  color?: CalendarEventColor;
}

/** The category colours: Carbon's categorical data-visualisation palette, in its order, as `calendar.scss` sets them. */
export const CALENDAR_CATEGORY_COUNT = 14;

/** What a layer marks its events with: its label, and its category colour, 1 to `CALENDAR_CATEGORY_COUNT`, or `null` for none. */
export interface LayerMark {
  label: string;
  category: number | null;
}

/**
 * Each layer's mark, by id. When no layer sets a colour of its own, each
 * takes the next category colour, in the order the layers are listed, so the
 * legend and each event's dot tell the layers apart. When any layer sets a
 * tag colour, none takes a category: the two palettes share hues, so a key
 * mixing them could show two layers in one colour, and the layers keep the
 * look they had. Past the palette's last colour a layer takes none, rather
 * than a colour that already names another, and its events keep the plain look.
 */
export function layerMarks(layers: readonly CalendarLayer[]): ReadonlyMap<string, LayerMark> {
  const marks = new Map<string, LayerMark>();
  const tagged = layers.some((layer) => layer.color !== undefined);
  let next = 1;
  for (const layer of layers) {
    if (marks.has(layer.id)) continue;
    const category = !tagged && next <= CALENDAR_CATEGORY_COUNT ? next : null;
    if (category !== null) next += 1;
    marks.set(layer.id, { label: layer.label, category });
  }
  return marks;
}

/** One event, as an app hands it over. */
export interface CalendarEvent {
  /** Stable across renders; `onEventSelect` names the event by it, and every occurrence of a series shares it. */
  id: string;
  title: string;
  /** A `CalendarTime`: an ISO instant with its offset, or `YYYY-MM-DD` for an all-day event. */
  start: CalendarTime;
  /** Exclusive: an ISO instant, or the `YYYY-MM-DD` after the last day of an all-day event. */
  end: CalendarTime;
  allDay?: boolean;
  /** A second line under the title, such as a place or a person. */
  secondary?: string;
  /**
   * The text shown at once in a tooltip over the event, on hover and on keyboard
   * focus, and said after its day and time in its name; without one the tooltip
   * shows the title, which a short block may cut.
   */
  hint?: string;
  /** Where choosing the event goes; without it, choosing calls `onEventSelect`. */
  href?: string;
  /** The `href` opens in a new tab, as a real link a reader can also middle-click or copy; said to a screen reader. */
  newTab?: boolean;
  /** The event's colour, from Carbon's tag colours; the primary colour when none is given. */
  color?: CalendarEventColor;
  /** The event is one of a series: a repeat mark on its chip, "Repeats" in its name and its popup. */
  repeats?: boolean;
  /**
   * The event repeats: the calendar draws each occurrence on the drawn days,
   * `start` and `end` its first. Every drawn occurrence keeps it.
   */
  repeat?: CalendarRepeat;
  /** The id of the `CalendarLayer` it belongs to; drawn always when it names none listed. */
  layer?: string;
  /** `false` keeps the event in place when the calendar lets events move (`onEventChange`). */
  editable?: boolean;
  /** Set by the calendar on every drawn occurrence of a series, the first included: that occurrence's `start`. An app leaves it out. */
  occurrence?: CalendarTime;
}

/**
 * A span of time, as an event's: `start` and an exclusive `end`, each a
 * `CalendarTime`, all-day when `allDay` (then both are days).
 */
export interface CalendarSlot {
  start: CalendarTime;
  end: CalendarTime;
  allDay: boolean;
}

/**
 * A move or resize the reader made, which the app accepts or refuses
 * (`onEventChange`). For either scope, `start` and `end` are the moved
 * occurrence's new times and `occurrence` its old start. For `event` on a
 * series, the app adds `occurrence` to the series' `except` and stores a new
 * event with an id of its own; for `series`, it applies the shift to the
 * series.
 */
export interface CalendarEventChange extends CalendarSlot {
  id: string;
  /** The occurrence moved, for an event in a series: its `start` before the move. */
  occurrence?: CalendarTime;
  kind: "move" | "resize";
  /** "This event" or "All events", asked when the event has `repeat` or `repeats: true`; `event` for one that does not repeat. */
  scope: "event" | "series";
}

/**
 * The key the calendar knows a drawn event by, and its FullCalendar id: its
 * `id`, or `id@occurrence` for an occurrence of a series. An `@` in the id is
 * doubled, so an app's id never reads as another series' occurrence.
 */
export function keyOf(event: CalendarEvent): string {
  return keyFor(event.id, event.occurrence);
}

/** `keyOf` from an event's id and, for an occurrence of a series, its start. */
export function keyFor(id: string, occurrence?: CalendarTime): string {
  const escaped = id.replaceAll("@", "@@");
  return occurrence === undefined ? escaped : `${escaped}@${occurrence}`;
}

/** An event with no title reads as this, so its chip and popup are never blank. */
export const UNTITLED = "(No title)";

/**
 * Why the calendar cannot draw an event, or null when it can. An all-day event
 * whose end is not after its start is drawn on its first day.
 */
export function undrawnReason(event: CalendarEvent): string | null {
  const start = typeof event.start === "string" ? Date.parse(event.start) : NaN;
  const end = typeof event.end === "string" ? Date.parse(event.end) : NaN;
  if (Number.isNaN(start) || Number.isNaN(end)) return "has no start or end that reads as a date";
  return end < start && !isAllDay(event) ? "ends before it starts" : null;
}

/** The events the calendar can draw (`undrawnReason`), with a blank title read as `UNTITLED`. */
export function drawable(events: readonly CalendarEvent[]): CalendarEvent[] {
  const drawn: CalendarEvent[] = [];
  for (const event of events) {
    if (undrawnReason(event) !== null) continue;
    const title = typeof event.title === "string" ? event.title.trim() : "";
    drawn.push(title === "" ? { ...event, title: UNTITLED } : event);
  }
  return drawn;
}

/**
 * A run of team days, `YYYY-MM-DD`, both ends included: a selection, or the
 * days a view draws. A span of time with an exclusive end is a `CalendarSlot`.
 */
export interface CalendarRange {
  start: string;
  end: string;
}

/** The days the calendar draws, and those one step before and after, for the app to fetch ahead (`onRangeChange`). */
export interface CalendarRangeChange extends CalendarRange {
  previous: CalendarRange;
  next: CalendarRange;
}

/** The weekday of a day string, Sunday 0. */
export function weekdayOf(day: string): Weekday {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date)).getUTCDay() as Weekday;
}

/** The first day of the week holding `day`, for weeks starting on `weekStart`. */
export function weekStartOf(day: string, weekStart: Weekday): string {
  return addCalendarDays(day, -((weekdayOf(day) - weekStart + 7) % 7));
}

/** `day` moved by whole months, its day of the month kept where the month has it, else the month's last. */
export function addMonths(day: string, months: number): string {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(date, last));
  return first.toISOString().slice(0, 10);
}

/** The first day of the month holding `day`. */
export function monthOf(day: string): string {
  return `${day.slice(0, 7)}-01`;
}

/** The 42 days of a month's six weeks, the first in the week holding the 1st. */
export function monthGrid(day: string, weekStart: Weekday): string[] {
  const first = weekStartOf(monthOf(day), weekStart);
  return Array.from({ length: 42 }, (_, index) => addCalendarDays(first, index));
}

/**
 * The days a view shows around `day`: a month's six weeks, a week (the
 * agenda's too), the working days of a week, the day, or the year's days.
 */
export function viewDays(view: CalendarView, day: string, weekStart: Weekday, workingDays: readonly Weekday[]): string[] {
  if (view === "month") return monthGrid(day, weekStart);
  if (view === "day") return [day];
  if (view === "year") {
    const first = `${day.slice(0, 4)}-01-01`;
    const length = Math.round((Date.parse(`${String(Number(day.slice(0, 4)) + 1)}-01-01`) - Date.parse(first)) / 86_400_000);
    return Array.from({ length }, (_, index) => addCalendarDays(first, index));
  }
  const first = weekStartOf(day, weekStart);
  const week = Array.from({ length: 7 }, (_, index) => addCalendarDays(first, index));
  return view === "workWeek" ? week.filter((each) => workingDays.includes(weekdayOf(each))) : week;
}

/** `day` moved one step of the view: a month, a year, a day, or a week. */
export function stepView(view: CalendarView, day: string, direction: 1 | -1): string {
  if (view === "month") return addMonths(day, direction);
  if (view === "year") return addMonths(day, 12 * direction);
  if (view === "day") return addCalendarDays(day, direction);
  return addCalendarDays(day, 7 * direction);
}

/** The drawn days of `view` placed on `day` as a range, with the ranges one step before and after. */
export function rangeChange(view: CalendarView, day: string, weekStart: Weekday, workingDays: readonly Weekday[]): CalendarRangeChange {
  const span = (on: string): CalendarRange => {
    const days = viewDays(view, on, weekStart, workingDays);
    return { start: days[0] ?? on, end: days[days.length - 1] ?? on };
  };
  return { ...span(day), previous: span(stepView(view, day, -1)), next: span(stepView(view, day, 1)) };
}

/** A day string as the instant of its noon in UTC, which `formatInZone` writes as that day in "UTC". */
function noon(day: string): Date {
  return new Date(`${day}T12:00:00Z`);
}

/** "Thursday, November 19, 2026". */
export function dayLabel(day: string): string {
  return formatInZone(noon(day), { timeZone: "UTC", locale: LOCALE, weekday: "long", month: "long", day: "numeric", year: "numeric" });
}

/** "November 19". */
export function shortDayLabel(day: string): string {
  return formatInZone(noon(day), { timeZone: "UTC", locale: LOCALE, month: "long", day: "numeric" });
}

/** What a piece of an event that began on an earlier day says in its time's place, beside FullCalendar's "<" mark: "From Nov 11", with the year when it is not that of `shown`, the first day drawn. */
export function continuedLabel(day: string, shown: string): string {
  const year = day.slice(0, 4) === shown.slice(0, 4) ? undefined : "numeric";
  return `From ${formatInZone(noon(day), { timeZone: "UTC", locale: LOCALE, month: "short", day: "numeric", year })}`;
}

/** The heading over a view: "November 2026", "November 16 – 22, 2026", or the day itself. */
export function viewTitle(view: CalendarView, days: readonly string[], day: string): string {
  if (view === "month") {
    return formatInZone(noon(day), { timeZone: "UTC", locale: LOCALE, month: "long", year: "numeric" });
  }
  if (view === "day") return dayLabel(day);
  if (view === "year") return day.slice(0, 4);
  const first = days[0] ?? day;
  const last = days[days.length - 1] ?? day;
  return formatRangeInZone(noon(first), noon(last), { timeZone: "UTC", locale: LOCALE, month: "long", day: "numeric", year: "numeric" });
}

/** "November 19 to November 23, 5 days", or "November 19, 1 day". */
export function rangeLabel(range: CalendarRange): string {
  const count = Math.round((Date.parse(range.end) - Date.parse(range.start)) / 86_400_000) + 1;
  const days = `${String(count)} ${count === 1 ? "day" : "days"}`;
  return range.start === range.end ? `${dayLabel(range.start)}, ${days}` : `${shortDayLabel(range.start)} to ${dayLabel(range.end)}, ${days}`;
}

/** The two days in order, as a range. */
export function between(one: string, other: string): CalendarRange {
  return one <= other ? { start: one, end: other } : { start: other, end: one };
}

/** The key a focused day answers, and the day it moves to; `null` for a key it leaves alone. */
export function stepFor(key: string, day: string, weekStart: Weekday): string | null {
  switch (key) {
    case "ArrowLeft":
      return addCalendarDays(day, -1);
    case "ArrowRight":
      return addCalendarDays(day, 1);
    case "ArrowUp":
      return addCalendarDays(day, -7);
    case "ArrowDown":
      return addCalendarDays(day, 7);
    case "Home":
      return weekStartOf(day, weekStart);
    case "End":
      return addCalendarDays(weekStartOf(day, weekStart), 6);
    case "PageUp":
      return addMonths(day, -1);
    case "PageDown":
      return addMonths(day, 1);
    default:
      return null;
  }
}

/** Whether an event's start or end is a bare day, the all-day shape. */
function isDayString(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * The first and last team day an event is on: an all-day event's from its
 * start to the day before its end; a timed event's from the team day it starts
 * on to the team day of its last instant, so one that ends at midnight is not
 * on the next day.
 */
export function eventSpan(event: CalendarEvent, timeZone: string): CalendarRange {
  const allDay = event.allDay === true || isDayString(event.start);
  const first = allDay ? event.start.slice(0, 10) : teamDate(new Date(event.start), timeZone);
  const lastInstant = Math.max(Date.parse(event.start), Date.parse(event.end) - 1);
  const last = allDay
    ? addCalendarDays(event.end.slice(0, 10), -1)
    : teamDate(new Date(lastInstant), timeZone);
  return { start: first, end: last < first ? first : last };
}

/** Whether a run of days has `day` in it. */
function isOn(span: CalendarRange, day: string): boolean {
  return span.start <= day && day <= span.end;
}

/** The days of `days`, in order, that `span` is on, so an event of a hundred years costs the days asked about. */
export function daysWithin(span: CalendarRange, days: readonly string[]): string[] {
  return days.filter((day) => isOn(span, day));
}

/** Whether the event is all-day: flagged, or given as bare days. */
export function isAllDay(event: CalendarEvent): boolean {
  return event.allDay === true || isDayString(event.start);
}

/** "9:00 AM to 10:00 AM", or "All day": what an event's chip says of its time, in the team's zone. */
export function eventTime(event: CalendarEvent, timeZone: string): string {
  if (isAllDay(event)) return "All day";
  return formatRangeInZone(new Date(event.start), new Date(event.end), { timeZone, locale: LOCALE, hour: "numeric", minute: "2-digit" });
}

/**
 * When an event is, in words, in the team's zone: "Monday, October 5, 9:00 AM
 * to 10:00 AM"; one across midnight names both days; an all-day event reads
 * "Tuesday, October 6, all day", or "Tuesday, October 6 to Thursday, October 8,
 * all day". One that ends in another year names both years.
 */
export function whenLabel(event: CalendarEvent, timeZone: string): string {
  const { start: first, end: last } = eventSpan(event, timeZone);
  // The day the words end on: midnight names the day it starts, though the event is not on it.
  const named = isAllDay(event) ? last : teamDate(new Date(event.end), timeZone);
  const year = first.slice(0, 4) === named.slice(0, 4) ? undefined : "numeric";
  const day = (at: Date, zone: string): string =>
    formatInZone(at, { timeZone: zone, locale: LOCALE, weekday: "long", month: "long", day: "numeric", year });
  if (isAllDay(event)) {
    return first === last ? `${day(noon(first), "UTC")}, all day` : `${day(noon(first), "UTC")} to ${day(noon(last), "UTC")}, all day`;
  }
  const start = new Date(event.start);
  const end = new Date(event.end);
  const time = (at: Date): string => formatInZone(at, { timeZone, locale: LOCALE, hour: "numeric", minute: "2-digit" });
  const startDay = day(start, timeZone);
  const endDay = day(end, timeZone);
  return startDay === endDay ? `${startDay}, ${time(start)} to ${time(end)}` : `${startDay}, ${time(start)} to ${endDay}, ${time(end)}`;
}

/** The zone's long name at an instant: "Eastern Standard Time", never its IANA id (`DSN-07`). */
function zoneName(timeZone: string, instant: number): string {
  return formatInZone(new Date(instant), { timeZone, locale: LOCALE, timeZoneName: "long" }).split(", ").pop() ?? timeZone;
}

/**
 * The line under the grid naming the zone its times are in, read from the
 * days shown, not from today: "Times are in Eastern Standard Time.". Days that
 * span a clock change name both zones and the day the second begins
 * (`DSN-26`).
 */
export function zoneLine(timeZone: string, days: readonly string[]): string {
  const firstDay = days[0];
  const lastDay = days[days.length - 1];
  if (firstDay === undefined || lastDay === undefined) return "";
  const start = startOfTeamDay(firstDay, timeZone).getTime();
  const last = startOfTeamDay(addCalendarDays(lastDay, 1), timeZone).getTime() - 1;
  const first = zoneName(timeZone, start);
  const then = zoneName(timeZone, last);
  if (first === then) return `Times are in ${first}.`;
  // The change's instant, to the minute, between the two ends.
  let before = start;
  let after = last;
  while (after - before > 60_000) {
    const middle = before + Math.floor((after - before) / 2);
    if (zoneName(timeZone, middle) === first) before = middle;
    else after = middle;
  }
  const changed = formatInZone(new Date(after), { timeZone, locale: LOCALE, weekday: "long", month: "long", day: "numeric" });
  return `Times are in ${first}, then ${then} from ${changed}.`;
}

/** The working week the work-week view shows and the time grid shades outside of. */
export interface WorkingHours {
  /** The working days, Sunday 0. */
  days: readonly Weekday[];
  /** "09:00", in the team's zone. */
  start: string;
  /** "17:00", in the team's zone. */
  end: string;
}

/** Monday to Friday, nine to five. */
export const DEFAULT_WORKING_HOURS: WorkingHours = { days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00" };

const CLOCK = /^([01]?\d|2[0-3]):([0-5]\d)$|^24:00$/;

/**
 * The working hours as given, with a start or end no clock reads, or a day
 * that ends before it starts, taken as nine to five; with no working day,
 * Monday to Friday. Hours an app reads from a person's settings may be
 * missing or malformed, and the grid must still draw.
 */
export function workingHoursOr(hours: WorkingHours): WorkingHours {
  const days = Array.isArray(hours.days) && hours.days.length > 0 ? hours.days : DEFAULT_WORKING_HOURS.days;
  const clocksRead = CLOCK.test(hours.start) && CLOCK.test(hours.end) && minutesOf(hours.start) < minutesOf(hours.end);
  return clocksRead
    ? { days, start: hours.start, end: hours.end }
    : { days, start: DEFAULT_WORKING_HOURS.start, end: DEFAULT_WORKING_HOURS.end };
}

/** The hours drawn either side of the working day. */
const MARGIN_MINUTES = 120;

function minutesOf(clock: string): number {
  const [hours = 0, minutes = 0] = clock.split(":").map(Number);
  return hours * 60 + minutes;
}

function clock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`;
}

/** The team day and wall-clock minutes of an instant in `timeZone`. */
function wallClock(instant: number, timeZone: string): { day: string; minutes: number } {
  const time = formatInZone(new Date(instant), { timeZone, locale: "en-GB", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const [hours = 0, minutes = 0] = time.split(":").map(Number);
  return { day: teamDate(new Date(instant), timeZone), minutes: hours * 60 + minutes };
}

/**
 * The hours a time grid draws: the working day, two hours either side, and
 * every hour a timed event on the shown days needs, so no event is out of
 * sight and the grid never scrolls inside the page. Whole hours.
 */
export function visibleHours(
  events: readonly CalendarEvent[],
  days: readonly string[],
  hours: WorkingHours,
  timeZone: string,
): { slotMinTime: string; slotMaxTime: string } {
  let first = Math.max(0, Math.min(minutesOf(hours.start), minutesOf(hours.end)) - MARGIN_MINUTES);
  let last = Math.min(24 * 60, Math.max(minutesOf(hours.start), minutesOf(hours.end)) + MARGIN_MINUTES);
  for (const event of events) {
    if (isAllDay(event)) continue;
    const span = eventSpan(event, timeZone);
    if (!days.some((day) => isOn(span, day))) continue;
    const start = wallClock(Date.parse(event.start), timeZone);
    const end = wallClock(Date.parse(event.end), timeZone);
    if (start.day !== end.day) {
      // Across midnight: the evening of one day and the morning of the next.
      last = 24 * 60;
      if (end.minutes !== 0) first = 0;
      continue;
    }
    first = Math.min(first, start.minutes);
    last = Math.max(last, end.minutes);
  }
  return { slotMinTime: clock(Math.floor(first / 60) * 60), slotMaxTime: clock(Math.min(24 * 60, Math.ceil(last / 60) * 60)) };
}

/** The half-hour rows a time grid draws for `visibleHours`' range. */
export function halfHours(range: { slotMinTime: string; slotMaxTime: string }): number {
  return (minutesOf(range.slotMaxTime) - minutesOf(range.slotMinTime)) / 30;
}

/** The views in the order a reader meets them, shortest grid first, as every desk calendar shows them, then the agenda's list. */
export const VIEW_ORDER: readonly CalendarView[] = ["day", "workWeek", "week", "month", "year", "agenda"];

/** The views a calendar offers, in `VIEW_ORDER`: the four of `CALENDAR_VIEWS` when `views` is left out. */
export function offeredViews(views: readonly CalendarView[] | undefined): CalendarView[] {
  if (views === undefined) return VIEW_ORDER.filter((each) => (CALENDAR_VIEWS as readonly CalendarView[]).includes(each));
  return VIEW_ORDER.filter((each) => views.includes(each));
}

/**
 * The view an uncontrolled calendar opens on: the one asked for when it is
 * offered, else the month when offered, else the first offered. A work week
 * that would hide today (a day off) opens as the week, so today is in sight.
 */
export function openingView(
  offered: readonly CalendarView[],
  asked: CalendarView | undefined,
  today: string,
  hours: WorkingHours,
): CalendarView {
  const first =
    asked !== undefined && offered.includes(asked) ? asked : offered.includes("month") ? "month" : (offered[0] ?? "month");
  if (first === "workWeek" && !hours.days.includes(weekdayOf(today)) && offered.includes("week")) return "week";
  return first;
}

/** The events on `day`, in time order: all-day first, then by start, then the longer first. */
export function eventsOn(events: readonly CalendarEvent[], day: string, timeZone: string): CalendarEvent[] {
  return events
    .filter((event) => isOn(eventSpan(event, timeZone), day))
    .sort((a, b) => {
      const allDay = Number(b.allDay === true || isDayString(b.start)) - Number(a.allDay === true || isDayString(a.start));
      if (allDay !== 0) return allDay;
      const start = Date.parse(a.start) - Date.parse(b.start);
      if (start !== 0) return start;
      return Date.parse(b.end) - Date.parse(a.end);
    });
}
