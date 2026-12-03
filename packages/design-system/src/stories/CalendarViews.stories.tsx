/**
 * The calendar's `views` and `zones` features
 * (`research/calendar/FEATURES.md` "views" and "zones"): the agenda, the
 * week's events listed by day; the year, twelve months whose days mark the
 * ones that hold events; and a second zone on the time grids' axis. Each
 * feature loads on demand, so each story waits for its markup before its
 * pixels are taken. The phone stories frame the calendar at the 375 px
 * `DSN-21` names.
 */

import type { Meta, StoryObj } from "@storybook/react-vite";
import { AnnouncerProvider } from "../announce.js";
import { Calendar, type CalendarEvent, type CalendarLayer, type CalendarProps } from "../calendar/index.js";

const meta = {
  component: Calendar,
  title: "Data/Calendar views",
} satisfies Meta<typeof Calendar>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Thursday 19 November 2026, mid-morning in New York. */
const NOW = new Date("2026-11-19T15:00:00Z");

const EVENTS: CalendarEvent[] = [
  { id: "offsite", title: "Team offsite", start: "2026-11-17", end: "2026-11-18", allDay: true, secondary: "North office" },
  { id: "plan", title: "Quarter planning", start: "2026-11-05T14:00:00Z", end: "2026-11-05T16:00:00Z", secondary: "Room 4" },
  { id: "standup-1", title: "Standup", start: "2026-11-18T14:00:00Z", end: "2026-11-18T14:15:00Z", repeats: true },
  { id: "one-to-one", title: "One to one", start: "2026-11-18T15:00:00Z", end: "2026-11-18T15:30:00Z", secondary: "Ada Lovelace", color: "teal" },
  { id: "budget", title: "Budget check", start: "2026-11-18T17:00:00Z", end: "2026-11-18T18:00:00Z" },
  { id: "launch", title: "Launch window", start: "2026-11-18T21:00:00Z", end: "2026-11-18T22:00:00Z", href: "#launch" },
  { id: "standup-2", title: "Standup", start: "2026-11-19T14:00:00Z", end: "2026-11-19T14:15:00Z", repeats: true },
  { id: "demo", title: "Customer demo", start: "2026-11-19T16:00:00Z", end: "2026-11-19T17:00:00Z", secondary: "Video call", color: "purple" },
  { id: "review", title: "Design review", start: "2026-11-20T19:00:00Z", end: "2026-11-20T20:00:00Z" },
  { id: "kickoff", title: "Kickoff", start: "2026-02-09T15:00:00Z", end: "2026-02-09T16:00:00Z" },
  { id: "summit", title: "Summit", start: "2026-06-15", end: "2026-06-18", allDay: true },
  { id: "holiday", title: "Holiday", start: "2026-11-26", end: "2026-11-27", allDay: true },
];

const BASE: CalendarProps = {
  label: "Team calendar",
  events: EVENTS,
  empty: { of: "meetings", firstStep: "Add a meeting to see it on the calendar." },
  timeZone: "America/New_York",
  now: NOW,
  date: "2026-11-18",
  views: ["day", "week", "month", "year", "agenda"],
};

const SECOND_ZONE = { timeZone: "Europe/London" } as const;

/** Layers with no colour of their own, so each takes a category colour in order: Team the first, Customers the second. */
const CATEGORY_LAYERS: CalendarLayer[] = [
  { id: "team", label: "Team" },
  { id: "customers", label: "Customers" },
];

/** The events with no colour of their own on the Team layer, the rest on Customers. */
const LAYERED: CalendarEvent[] = EVENTS.map((event) => ({ ...event, layer: event.color === undefined ? "team" : "customers" }));

/** The phone width `DSN-21` names, as a frame: a story is a component in a frame, not a screen. */
const PHONE_FRAME = { maxInlineSize: "375px" } as const;

const inProvider = (props: CalendarProps) => (
  <AnnouncerProvider>
    <Calendar {...props} />
  </AnnouncerProvider>
);

/** The agenda: the week by day, each event's time in a column, all-day events marked, today's heading edged. */
export const Agenda: Story = {
  args: { ...BASE, view: "agenda" },
  render: () => inProvider({ ...BASE, view: "agenda" }),
  play: async ({ canvas }) => {
    await document.fonts.ready;
    await canvas.findByText("Thursday");
  },
};

/** The agenda with layers of no colour of their own: each row marks its layer's category colour beside its title, as the legend's swatch. */
export const AgendaLayers: Story = {
  args: { ...BASE, view: "agenda", layers: CATEGORY_LAYERS, events: LAYERED },
  render: () => inProvider({ ...BASE, view: "agenda", layers: CATEGORY_LAYERS, events: LAYERED }),
  play: async ({ canvas }) => {
    await document.fonts.ready;
    await canvas.findByRole("group", { name: "Calendars" });
    await canvas.findByText("Thursday");
  },
};

/** An agenda week with nothing in it: the calendar's own empty state, and no second one from FullCalendar. */
export const AgendaEmpty: Story = {
  args: { ...BASE, view: "agenda", events: [] },
  render: () => inProvider({ ...BASE, view: "agenda", events: [] }),
  play: async ({ canvas }) => {
    await canvas.findByText("Add a meeting to see it on the calendar.");
  },
};

/** The agenda on a phone: the time over the title. */
export const AgendaPhone: Story = {
  args: { ...BASE, view: "agenda" },
  render: () => <div style={PHONE_FRAME}>{inProvider({ ...BASE, view: "agenda" })}</div>,
  play: async ({ canvas }) => {
    await document.fonts.ready;
    await canvas.findByText("Thursday");
  },
};

/** The year: months in three columns, each day that holds events marked under its number. */
export const Year: Story = {
  args: { ...BASE, view: "year" },
  render: () => inProvider({ ...BASE, view: "year" }),
  play: async ({ canvas }) => {
    await document.fonts.ready;
    await canvas.findByText("December");
  },
};

/** The year on a phone: one month to a row, each day still a full-size target. */
export const YearPhone: Story = {
  args: { ...BASE, view: "year" },
  render: () => <div style={PHONE_FRAME}>{inProvider({ ...BASE, view: "year" })}</div>,
  play: async ({ canvas }) => {
    await document.fonts.ready;
    await canvas.findByText("December");
  },
};

/** A week with a second zone: each hour in New York and, under it, London, both zones named over the axis. */
export const SecondZone: Story = {
  args: { ...BASE, view: "week", secondZone: SECOND_ZONE },
  render: () => inProvider({ ...BASE, view: "week", secondZone: SECOND_ZONE }),
  play: async ({ canvas }) => {
    await document.fonts.ready;
    await canvas.findByText("Each hour is also shown in Greenwich Mean Time.");
  },
};

/** A day with a second zone a half hour off, named by the app: "Pune". */
export const SecondZoneDay: Story = {
  args: { ...BASE, view: "day", secondZone: { timeZone: "Asia/Kolkata", label: "Pune" } },
  render: () => inProvider({ ...BASE, view: "day", secondZone: { timeZone: "Asia/Kolkata", label: "Pune" } }),
  play: async ({ canvas }) => {
    await document.fonts.ready;
    await canvas.findByText("Each hour is also shown in Pune (India Standard Time).");
  },
};
