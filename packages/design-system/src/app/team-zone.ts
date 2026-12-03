/**
 * Calendar days in a team's zone (`DSN-26`). A calendar day is a `YYYY-MM-DD`
 * string, so a week or a day boundary is the team's whatever zone the browser
 * is in. An app whose people share one stored zone binds it once:
 *
 * ```ts
 * export const TEAM_TIME_ZONE = "America/New_York";
 * export const today = (at: Date): string => teamDate(at, TEAM_TIME_ZONE);
 * ```
 *
 * `addCalendarDays` and `mondayOf` read no zone: they move along the
 * calendar a day string already names.
 */
import { formatInZone } from "../zone.js";

/** The calendar day `at` falls on in `timeZone`, `YYYY-MM-DD`. */
export function teamDate(at: Date, timeZone: string): string {
  return formatInZone(at, { timeZone, locale: "en-CA", year: "numeric", month: "2-digit", day: "2-digit" });
}

/** The day `days` calendar days after `date` (before, when negative). */
export function addCalendarDays(date: string, days: number): string {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** The Monday of the week `date` falls in. */
export function mondayOf(date: string): string {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  return addCalendarDays(date, -((new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7));
}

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
  return Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(instant / 1000) * 1000;
}

const DAY_MS = 86_400_000;

/**
 * The instant the day `date` starts in `timeZone`: its first instant there.
 * That is its midnight, the earlier one where the clock shows midnight twice;
 * where the clock skips midnight (a change at 00:00), it is the change itself.
 */
export function startOfTeamDay(date: string, timeZone: string): Date {
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  const wall = Date.UTC(year, month - 1, day);
  // A zone changes its clock at most once in the two days around midnight.
  const before = offsetAt(wall - DAY_MS, timeZone);
  const after = offsetAt(wall + DAY_MS, timeZone);
  const midnights = [wall - before, wall - after].filter((instant) => offsetAt(instant, timeZone) === wall - instant);
  if (midnights.length > 0) return new Date(Math.min(...midnights));
  // Midnight never shows: the day starts at the change, which lies between the two readings of midnight.
  let low = Math.min(wall - before, wall - after);
  let high = Math.max(wall - before, wall - after);
  while (high - low > 1000) {
    const middle = low + Math.floor((high - low) / 2000) * 1000;
    if (offsetAt(middle, timeZone) === before) low = middle;
    else high = middle;
  }
  return new Date(high);
}
