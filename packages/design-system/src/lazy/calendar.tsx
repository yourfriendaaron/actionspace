/**
 * The design system's `Calendar`, split: `buildAppUi` puts this module where
 * `../calendar/calendar.tsx` would be, so FullCalendar loads in a chunk of
 * its own (`./split.ts`). Until it has loaded, the calendar draws its loading
 * state in the shape it will take, toolbar and grid, so a calendar on the
 * first screen holds its place; the chunk loads when the page first goes
 * idle, so one opened after that draws at once.
 */
import { useState } from "react";
import type { CalendarProps } from "../calendar/calendar.js";
import {
  DEFAULT_WORKING_HOURS,
  drawable,
  halfHours,
  offeredViews,
  openingView,
  viewDays,
  visibleHours,
  workingHoursOr,
} from "../calendar/days.js";
import { CalendarSkeleton, CalendarToolbarSkeleton, useLoadingShown } from "../calendar/skeleton.js";
import { teamDate } from "../app/team-zone.js";
import { useZoneOr } from "../zone.js";
import { SPLIT_PLACEHOLDER, splitComponent } from "./split.js";

/** The calendar's loading state, as it draws it with `loading`, in the view it will open on. */
function CalendarPlaceholder(props: CalendarProps) {
  const timeZone = useZoneOr("Calendar", props.timeZone);
  const [nowAtMount] = useState(() => new Date());
  const today = teamDate(props.now ?? nowAtMount, timeZone);
  const hours = workingHoursOr(props.workingHours ?? DEFAULT_WORKING_HOURS);
  const offered = offeredViews(props.views);
  const view = props.view ?? openingView(offered, props.defaultView, today, hours);
  const days = viewDays(view, props.date ?? today, props.weekStart ?? 0, hours.days);
  const wait = useLoadingShown(true);
  return (
    <section className="as-ds-calendar" data-view={view} aria-label={props.label} {...{ [SPLIT_PLACEHOLDER]: "" }}>
      <CalendarToolbarSkeleton views={offered.length} actions={props.toolbar !== undefined} />
      <CalendarSkeleton view={view} slots={halfHours(visibleHours(drawable(props.events), days, hours, timeZone))} {...wait} />
    </section>
  );
}

/** The `Calendar`, loaded from its own chunk; its loading state until then. */
export const Calendar = splitComponent<CalendarProps>(
  async () => ({ default: (await import("../calendar/calendar.js")).Calendar }),
  CalendarPlaceholder,
);
