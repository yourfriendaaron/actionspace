/**
 * `Calendar` (`./calendar`): a month grid beside week and day time grids,
 * on FullCalendar, styled by the opt-in `calendar.scss`. Each story renders
 * inside the app's announcer, as an app does, at a fixed instant in one team
 * zone, so its pixels hold. The phone story frames the calendar at the
 * 375 px `DSN-21` names: below 42rem of its own width the month shows counts
 * and lists the focused day.
 */

import { Button } from "@carbon/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { waitFor, within } from "storybook/test";
import { AnnouncerProvider } from "../announce.js";
import { Calendar, type CalendarEvent, type CalendarProps } from "../calendar/index.js";

const meta = {
  component: Calendar,
  title: "Data/Calendar",
} satisfies Meta<typeof Calendar>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Thursday 19 November 2026, mid-morning in New York. */
const NOW = new Date("2026-11-19T15:00:00Z");

const EVENTS: CalendarEvent[] = [
  {
    id: "offsite",
    title: "Team offsite",
    start: "2026-11-02",
    end: "2026-11-04",
    allDay: true,
    secondary: "North office",
    // A hint longer than the room on either side of its event in a short window.
    hint:
      "Two days at the North office: the first morning reviews the quarter's numbers team by team, the afternoon plans next quarter's work, " +
      "and the second day runs workshops on onboarding, the support queue and the release process. Lunch is provided both days; travel " +
      "is booked through the usual form by the end of next week, and anyone who cannot come joins the sessions by video. Bring the notes " +
      "from your last one-to-one and one thing you would change about how the team works.",
  },
  { id: "plan", title: "Quarter planning", start: "2026-11-05T14:00:00Z", end: "2026-11-05T16:00:00Z", secondary: "Room 4" },
  { id: "review", title: "Design review", start: "2026-11-10T19:00:00Z", end: "2026-11-10T20:00:00Z", hint: "The calendar's month view" },
  { id: "standup-1", title: "Standup", start: "2026-11-18T14:00:00Z", end: "2026-11-18T14:15:00Z" },
  { id: "one-to-one", title: "One to one", start: "2026-11-18T15:00:00Z", end: "2026-11-18T15:30:00Z", secondary: "Ada Lovelace" },
  { id: "budget", title: "Budget check", start: "2026-11-18T17:00:00Z", end: "2026-11-18T18:00:00Z" },
  { id: "retro", title: "Retrospective", start: "2026-11-18T19:00:00Z", end: "2026-11-18T20:00:00Z" },
  { id: "launch", title: "Launch window", start: "2026-11-18T21:00:00Z", end: "2026-11-18T22:00:00Z", href: "#launch" },
  { id: "standup-2", title: "Standup", start: "2026-11-19T14:00:00Z", end: "2026-11-19T14:15:00Z" },
  { id: "demo", title: "Customer demo", start: "2026-11-19T16:00:00Z", end: "2026-11-19T17:00:00Z", secondary: "Video call" },
  { id: "holiday", title: "Holiday", start: "2026-11-26", end: "2026-11-27", allDay: true },
];

const BASE: CalendarProps = {
  label: "Team calendar",
  events: EVENTS,
  empty: { of: "meetings", firstStep: "Add a meeting to see it on the calendar." },
  timeZone: "America/New_York",
  now: NOW,
};

/** The phone width `DSN-21` names, as a frame: a story is a component in a frame, not a screen. */
const PHONE_FRAME = { maxInlineSize: "375px" } as const;

const inProvider = (props: CalendarProps) => (
  <AnnouncerProvider>
    <Calendar {...props} />
  </AnnouncerProvider>
);

/** The month: six weeks, today marked, a busy day capped with "+N more", and a selected run of days. */
export const Month: Story = {
  args: { ...BASE, selection: { start: "2026-11-23", end: "2026-11-25" } },
  render: () => inProvider({ ...BASE, selection: { start: "2026-11-23", end: "2026-11-25" } }),
};

/** A week on a Monday start, the working hours shaded. */
export const Week: Story = {
  args: { ...BASE, view: "week", weekStart: 1 },
  render: () => inProvider({ ...BASE, view: "week", weekStart: 1 }),
};

/** One day. */
export const Day: Story = {
  args: { ...BASE, view: "day", date: "2026-11-18" },
  render: () => inProvider({ ...BASE, view: "day", date: "2026-11-18" }),
};

/** On a phone: counts in the grid, and the focused day's events listed under it. */
export const Phone: Story = {
  args: { ...BASE, date: "2026-11-18" },
  render: () => (
    <div style={PHONE_FRAME}>{inProvider({ ...BASE, date: "2026-11-18" })}</div>
  ),
};

/** Nothing on the shown days: the empty state says what would be here and how to add it (`DSN-09`). */
export const Empty: Story = {
  args: { ...BASE, events: [] },
  render: () => inProvider({ ...BASE, events: [] }),
};

/** The events still on their way: a skeleton in the grid's shape (`DSN-22`), shown once the wait runs past a moment. */
export const Loading: Story = {
  args: { ...BASE, loading: true },
  render: () => inProvider({ ...BASE, loading: true }),
};

/** A week still loading: the time grid's header and one row per half hour it will show. */
export const LoadingWeek: Story = {
  args: { ...BASE, view: "week", loading: true },
  render: () => inProvider({ ...BASE, view: "week", loading: true }),
};

/** The events could not be read: the failure in the grid's place, never an empty grid that reads as free time. */
export const Failed: Story = {
  args: { ...BASE, failure: { kind: "error", correlationId: "req-7f3a" } },
  render: () => inProvider({ ...BASE, failure: { kind: "error", correlationId: "req-7f3a" } }),
};

/** A month crowded with events: three a day, the rest behind "+N more", in tag colours, with the app's own control in the toolbar. */
const BUSY: CalendarEvent[] = Array.from({ length: 21 }, (_, day) => day + 2).flatMap((date) =>
  Array.from({ length: date % 3 === 0 ? 7 : 3 }, (_, index) => ({
    id: `busy-${String(date)}-${String(index)}`,
    title: ["Standup", "Design review", "One to one", "Customer call", "Planning", "Hiring loop", "Retro"][index] ?? "Meeting",
    start: `2026-11-${String(date).padStart(2, "0")}T${String(14 + index)}:00:00Z`,
    end: `2026-11-${String(date).padStart(2, "0")}T${String(14 + index)}:45:00Z`,
    color: (["blue", "teal", "purple", "green", "magenta", "cyan", "gray"] as const)[index] ?? "blue",
    repeats: index === 0,
  })),
);

export const BusyMonth: Story = {
  args: { ...BASE, events: BUSY },
  render: () =>
    inProvider({
      ...BASE,
      events: BUSY,
      shadePast: true,
      toolbar: (
        <Button kind="ghost" size="sm">
          Categories
        </Button>
      ),
    }),
};

/** An event opened: its popup beside it, with the time, place, series mark and the app's own actions. */
export const Popup: Story = {
  args: { ...BASE, view: "week", date: "2026-11-18" },
  render: () =>
    inProvider({
      ...BASE,
      view: "week",
      date: "2026-11-18",
      events: EVENTS.map((event) => (event.id === "one-to-one" ? { ...event, repeats: true } : event)),
      eventPanel: () => (
        <Button kind="tertiary" size="sm">
          Reschedule
        </Button>
      ),
    }),
  play: async ({ canvas, userEvent }) => {
    // The time axis takes its width from the webfont, so the event sits where it stays once the fonts are in.
    await document.fonts.ready;
    // Collapsed, not just drawn: the event is marked as opening a popup once FullCalendar has mounted it.
    await userEvent.click(await canvas.findByRole("button", { name: /One to one/, expanded: false }));
    await canvas.findByRole("dialog", { name: "One to one" });
  },
};

/** A narrow week: half-hour blocks with long titles keep their time and title on one line, the title cut short. */
const LONG: CalendarEvent[] = [
  { id: "long-1", title: "Quarterly architecture review with the platform team", start: "2026-11-18T14:00:00Z", end: "2026-11-18T14:30:00Z" },
  { id: "long-2", title: "Vendor onboarding call for the new payroll provider", start: "2026-11-19T15:00:00Z", end: "2026-11-19T15:30:00Z", secondary: "Video call" },
  { id: "long-3", title: "Interview: senior engineer, systems design round", start: "2026-11-17T16:00:00Z", end: "2026-11-17T16:15:00Z" },
];

export const NarrowWeek: Story = {
  args: { ...BASE, view: "week", date: "2026-11-18", events: LONG },
  render: () => <div style={{ maxInlineSize: "720px" }}>{inProvider({ ...BASE, view: "week", date: "2026-11-18", events: LONG })}</div>,
};

/** Kinds of activity as layers with no colour of their own: each takes the next of Carbon's categorical colours for its events' dots, and the "Activity" key names each. */
const KINDS = [
  { id: "email", label: "Email" },
  { id: "meeting", label: "Meeting" },
  { id: "call", label: "Call" },
  { id: "note", label: "Note" },
] as const;

const ACTIVITY: CalendarEvent[] = [
  { id: "trip", title: "Customer visits, west coast", start: "2026-11-12", end: "2026-11-17", allDay: true, layer: "meeting" },
  ...Array.from({ length: 6 }, (_, index) => ({
    id: `activity-${String(index)}`,
    title: [
      "Re: Renewal terms for the enterprise plan and the second region",
      "Quarterly business review with the customer success team",
      "Follow-up call about the onboarding questionnaire",
      "Note: pricing exception approved by finance",
      "Fwd: Security questionnaire, section four",
      "Kick-off with the new implementation partner",
    ][index] ?? "Activity",
    start: `2026-11-18T${String(14 + index)}:00:00Z`,
    end: `2026-11-18T${String(14 + index)}:30:00Z`,
    layer: KINDS[index % KINDS.length]?.id ?? "email",
  })),
  { id: "standup", title: "Standup", start: "2026-11-19T14:00:00Z", end: "2026-11-19T14:15:00Z" },
];

/**
 * FullCalendar places "+N more"'s popover once, as it opens, from the day's
 * row, and a grid it draws anew (a feature loading) shows its weeks before
 * it sizes them, each at `flex-basis: 0px`: the popover is opened once every
 * week has its height, or it keeps the short row's place.
 */
const UNSIZED_WEEK = '[role="row"][style*="flex-basis: 0px"]';
async function weeksSized(root: HTMLElement): Promise<void> {
  await waitFor(
    () => {
      if (root.querySelector(UNSIZED_WEEK) !== null) throw new Error("a week of the month is not sized yet");
    },
    { timeout: 10_000 },
  );
}

export const Categories: Story = {
  args: { ...BASE, events: ACTIVITY, layers: KINDS, layersLabel: "Activity" },
  render: () => inProvider({ ...BASE, events: ACTIVITY, layers: KINDS, layersLabel: "Activity" }),
};

/** A day of long subjects behind "+N more", opened: the popover holds to its width and each title wraps inside it. */
export const CategoriesMoreOpen: Story = {
  args: { ...BASE, events: ACTIVITY, layers: KINDS, layersLabel: "Activity" },
  render: () => inProvider({ ...BASE, events: ACTIVITY, layers: KINDS, layersLabel: "Activity" }),
  play: async ({ canvas, canvasElement, userEvent }) => {
    await document.fonts.ready;
    // The layers feature loading draws a new grid, which closes "+N more": it opens once the legend is drawn and the new grid sized.
    await canvas.findByRole("group", { name: "Activity" });
    await weeksSized(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: /^\+\d+ more events$/ }));
    await within(document.body).findByRole("dialog");
  },
};

/** A day's "+N more" opened: the rest of its events in FullCalendar's popover, drawn at the end of the page in the calendar's colours. */
export const MoreOpen: Story = {
  args: { ...BASE, events: BUSY },
  render: () => inProvider({ ...BASE, events: BUSY }),
  play: async ({ canvas, canvasElement, userEvent }) => {
    await document.fonts.ready;
    await weeksSized(canvasElement);
    const [more] = await canvas.findAllByRole("button", { name: /^\+\d+ more events$/ });
    if (more === undefined) throw new Error("no +N more on the busy month");
    await userEvent.click(more);
    // FullCalendar draws the popover at the end of the body, outside the story's canvas.
    await within(document.body).findByRole("dialog");
  },
};
