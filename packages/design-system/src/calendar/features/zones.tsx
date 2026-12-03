/**
 * The `zones` feature (lane C): `research/calendar/FEATURES.md` "zones".
 * Turned on by `secondZone`, it labels each hour of the time grids in the
 * second zone beside the team zone's, and heads the time axis with both
 * zones' short names. The time grids alone draw it: the axis header is
 * FullCalendar's week-number header, turned on only under `views.timeGrid`,
 * and the line naming the second zone for a screen reader, whose axis
 * FullCalendar hides, is drawn only in them. Month, agenda and year carry no
 * second zone.
 */
import { useMemo, type ReactNode } from "react";
import type { SlotHeaderInfo } from "@fullcalendar/react";
import { formatInZone } from "../../zone.js";
import { LOCALE, type CalendarView } from "../days.js";
import type { CalendarFeature, FeatureFrame } from "./types.js";

const ZONES = "as-ds-calendar-zones";
const TIME_GRIDS: readonly CalendarView[] = ["day", "workWeek", "week"];

/** A zone's name at an instant, the last part of a formatted date: "EST" short, "Eastern Standard Time" long. */
function zoneName(timeZone: string, at: Date, style: "short" | "long"): string {
  return formatInZone(at, { timeZone, locale: LOCALE, timeZoneName: style }).split(", ").pop() ?? timeZone;
}

/** How far `timeZone`'s clock runs ahead of UTC at `instant`, in milliseconds. */
function offsetAt(instant: number, timeZone: string): number {
  const shown = formatInZone(new Date(instant), {
    timeZone,
    locale: LOCALE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const [month = 1, day = 1, year = 0, hour = 0, minute = 0] = (shown.match(/\d+/g) ?? []).map(Number);
  return Date.UTC(year, month - 1, day, hour, minute) - Math.floor(instant / 60_000) * 60_000;
}

/** The instant the team clock shows `ms` past midnight on `day`. */
function teamInstant(day: string, ms: number, timeZone: string): Date {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  const wall = Date.UTC(year, month - 1, date) + ms;
  const guess = wall - offsetAt(wall, timeZone);
  return new Date(wall - offsetAt(guess, timeZone));
}

/** An hour as FullCalendar writes the team's beside it: "2pm", or "7:30pm" in a zone a half hour off. */
function hourIn(timeZone: string, at: Date): string {
  const minute = Number(formatInZone(at, { timeZone, locale: LOCALE, minute: "numeric" }));
  const shown = formatInZone(at, { timeZone, locale: LOCALE, hour: "numeric", ...(minute === 0 ? {} : { minute: "2-digit" }) });
  return shown.replace(/\s/g, "").toLowerCase();
}

const Zones: CalendarFeature = ({ context, frame, next }) => {
  const { timeZone, day, view } = context;
  const second = context.props.secondZone?.timeZone;
  const label = context.props.secondZone?.label;
  const settled = context.props.loading !== true && context.props.failure === undefined;
  const passed = useMemo((): FeatureFrame => {
    if (second === undefined) return frame;
    // Names and hours are read on the focused day, so a clock change in either zone shows from the days it governs.
    const noon = teamInstant(day, 12 * 3_600_000, timeZone);
    const team = zoneName(timeZone, noon, "short");
    const other = label ?? zoneName(second, noon, "short");
    const header = (): ReactNode => (
      <span className={`${ZONES}__header`}>
        <span className={`${ZONES}__name`}>{team}</span>
        <span className={`${ZONES}__name ${ZONES}__name--second`}>{other}</span>
      </span>
    );
    const slot = (info: SlotHeaderInfo): ReactNode => {
      if (info.time === undefined || info.text === "") return info.text;
      const at = teamInstant(day, info.time.milliseconds, timeZone);
      return (
        <span className={`${ZONES}__slot`}>
          <span className={`${ZONES}__time`}>{info.text}</span>
          <span className={`${ZONES}__time ${ZONES}__time--second`}>{hourIn(second, at)}</span>
        </span>
      );
    };
    const shown = TIME_GRIDS.includes(view) && settled;
    const named = label === undefined ? zoneName(second, noon, "long") : `${label} (${zoneName(second, noon, "long")})`;
    return {
      ...frame,
      options: {
        ...frame.options,
        slotHeaderContent: slot,
        weekNumberHeaderContent: header,
        views: { ...frame.options.views, timeGrid: { ...frame.options.views?.timeGrid, weekNumbers: true } },
      },
      // FullCalendar hides the time axis from a screen reader, so the second zone is named in words under the grid.
      overlay: shown
        ? [
            ...frame.overlay,
            <p key="zones" className={`${ZONES}__line`}>
              {`Each hour is also shown in ${named}.`}
            </p>,
          ]
        : frame.overlay,
    };
  }, [frame, second, label, timeZone, day, view, settled]);
  return next(passed);
};

export default Zones;
