/**
 * The `views` feature (lane C): `research/calendar/FEATURES.md` "views".
 * Turned on by `views` naming `agenda` or `year`, it adds the plugins that
 * draw them and their options: the agenda is FullCalendar's `listWeek`, the
 * week's events listed by day, and the year its `multiMonthYear`, twelve
 * month grids whose days mark the ones that hold events. The calendar offers
 * the two views itself once this has loaded, opens a day chosen in the year,
 * and draws its own empty state over an agenda week with no events.
 */
import { useMemo } from "react";
import type { EventDisplayInfo, ListDayHeaderInfo } from "@fullcalendar/react";
import listPlugin from "@fullcalendar/react/list";
import multiMonthPlugin from "@fullcalendar/react/multimonth";
import type { CalendarFeature, FeatureFrame } from "./types.js";

/** Fixed for the page, so the calendar's plugin list keeps its identity. */
const PLUGINS = [listPlugin, multiMonthPlugin];

const AGENDA = "as-ds-calendar-views__agenda";

/** The agenda's options, its parts carrying the classes `_views.scss` styles to Carbon. */
const LIST_WEEK = {
  // The core's empty state stands in the grid when the week holds nothing, so FullCalendar's own draws nothing.
  noEventsContent: () => null,
  noEventsClass: `${AGENDA}-empty`,
  listDaysClass: AGENDA,
  listDayClass: `${AGENDA}-day`,
  listDayHeaderClass: (info: ListDayHeaderInfo) => (info.isToday ? `${AGENDA}-day-header ${AGENDA}-day-header--today` : `${AGENDA}-day-header`),
  listDayBodyClass: `${AGENDA}-day-events`,
  listItemEventClass: (info: EventDisplayInfo) => (info.event.allDay ? `${AGENDA}-event ${AGENDA}-event--all-day` : `${AGENDA}-event`),
  // The weekday leads and the date follows: "Wednesday", "November 18".
  listDayFormat: { weekday: "long" },
  listDayAltFormat: { month: "long", day: "numeric" },
} as const;

/** The year's options: a month needs about 17rem for its days to read, so narrower, the months stack one per row. */
const MULTI_MONTH_YEAR = {
  singleMonthMinWidth: 272,
  multiMonthMaxColumns: 3,
  singleMonthClass: "as-ds-calendar-views__month",
  singleMonthHeaderClass: "as-ds-calendar-views__month-header",
  singleMonthTitleFormat: { month: "long" },
} as const;

const Views: CalendarFeature = ({ frame, next }) => {
  const passed = useMemo(
    (): FeatureFrame => ({
      ...frame,
      plugins: [...frame.plugins, ...PLUGINS],
      options: {
        ...frame.options,
        views: {
          ...frame.options.views,
          listWeek: { ...frame.options.views?.listWeek, ...LIST_WEEK },
          multiMonthYear: { ...frame.options.views?.multiMonthYear, ...MULTI_MONTH_YEAR },
        },
      },
    }),
    [frame],
  );
  return next(passed);
};

export default Views;
