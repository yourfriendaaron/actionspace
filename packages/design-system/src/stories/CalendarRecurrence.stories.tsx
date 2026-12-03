/**
 * `Calendar` with series (`research/calendar/FEATURES.md` "recurrence"):
 * events with `repeat` drawn as their occurrences, each with the repeat mark.
 * The week story sits on New York's November clock change, where a 9:00
 * standup stays at 9:00 on both sides.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { AnnouncerProvider } from "../announce.js";
import { Calendar, type CalendarEvent, type CalendarProps } from "../calendar/index.js";

const meta = {
  component: Calendar,
  title: "Data/Calendar/Recurrence",
} satisfies Meta<typeof Calendar>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Thursday 19 November 2026, mid-morning in New York. */
const NOW = new Date("2026-11-19T15:00:00Z");

const SERIES: CalendarEvent[] = [
  {
    id: "standup",
    title: "Standup",
    start: "2026-10-26T09:00:00-04:00",
    end: "2026-10-26T09:15:00-04:00",
    repeat: { rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", except: ["2026-11-26T09:00:00-05:00", "2026-11-27T09:00:00-05:00"] },
  },
  {
    id: "review",
    title: "Design review",
    start: "2026-11-04T14:00:00-05:00",
    end: "2026-11-04T15:00:00-05:00",
    secondary: "Room 4",
    repeat: { rule: "FREQ=WEEKLY;INTERVAL=2" },
  },
  { id: "payday", title: "Payday", start: "2026-10-15", end: "2026-10-16", allDay: true, color: "green", repeat: { rule: "FREQ=MONTHLY;BYMONTHDAY=15" } },
  { id: "holiday", title: "Holiday", start: "2026-11-26", end: "2026-11-28", allDay: true },
];

const BASE: CalendarProps = {
  label: "Team calendar",
  events: SERIES,
  empty: { of: "meetings", firstStep: "Add a meeting to see it on the calendar." },
  timeZone: "America/New_York",
  now: NOW,
};

const inProvider = (props: CalendarProps) => (
  <AnnouncerProvider>
    <Calendar {...props} />
  </AnnouncerProvider>
);

/** The month: a weekday standup skipped over the holiday, a fortnightly review and a monthly all-day payday. */
export const Month: Story = {
  args: BASE,
  render: () => inProvider(BASE),
};

/** The week of the November clock change: the standup at 9:00 before and after it. */
export const WeekAcrossClockChange: Story = {
  args: { ...BASE, view: "week", date: "2026-11-02" },
  render: () => inProvider({ ...BASE, view: "week", date: "2026-11-02" }),
};
