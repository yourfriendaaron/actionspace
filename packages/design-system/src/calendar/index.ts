/**
 * `@yourfriendaaron/design-system/calendar`: the `Calendar` and its types.
 * Its own entry so an app that draws no calendar never loads FullCalendar;
 * its styles are the opt-in `calendar.scss` (`GUIDE.md`, "Calendar").
 */
export {
  Calendar,
  type CalendarFailure,
  type CalendarPlace,
  type CalendarProps,
  type CalendarSecondZone,
} from "./calendar.js";
export {
  CALENDAR_EVENT_COLORS,
  CALENDAR_VIEWS,
  type CalendarEventChange,
  type CalendarEventColor,
  type CalendarEvent,
  type CalendarLayer,
  type CalendarRange,
  type CalendarRangeChange,
  type CalendarRepeat,
  type CalendarSlot,
  type CalendarTime,
  type CalendarView,
  type Weekday,
  type WorkingHours,
} from "./days.js";
