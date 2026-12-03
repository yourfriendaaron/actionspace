/**
 * Times a person reads, in their own stored zone (`DSN-26`). A time
 * formatted without a zone prints in the browser's, which is wrong for
 * anyone travelling, on a shared machine or reading a colleague's calendar;
 * and a range across a clock change printed with one zone name is an hour
 * off at one end.
 *
 * - `ZoneProvider` holds the user's stored IANA zone, from their profile, for
 *   the app; `useZone` reads it.
 * - `formatInZone` and `formatRangeInZone` take that zone explicitly, so a
 *   time can never fall back to the browser's. This file is the one place
 *   `Intl.DateTimeFormat` is called (lint: `no-zoneless-time-format`).
 * - A range whose ends sit at different UTC offsets in the zone names the
 *   zone at each end ("1:30 a.m. EDT – 1:30 a.m. EST").
 */

import { createContext, useContext, type ReactNode } from "react";
import { DesignSystemRefusal, refuseEscapeHatches } from "./refusals.js";

/** What to show, as `Intl.DateTimeFormat` takes it, with the zone required. */
export type ZoneFormatOptions = Omit<Intl.DateTimeFormatOptions, "timeZone"> & {
  /** The IANA zone, from `useZone()`. */
  timeZone: string;
  /** The locale; the runtime's where none is given. */
  locale?: string;
};

/** A date and a time where nothing else is asked for. */
const DEFAULT_STYLE: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };

/**
 * The most formatters and zones held at once. A screen formats with a
 * handful of option sets; the cap only stops a caller that varies them
 * without end from growing the cache, and a full cache starts over.
 */
const CACHE_LIMIT = 256;

const formatters = new Map<string, Intl.DateTimeFormat>();
const zones = new Set<string>();

/** One `Intl.DateTimeFormat` per locale, zone and options: building one is the costly part of a format. */
function cachedFormat(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const entries = Object.entries(options).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const key = JSON.stringify([locale ?? null, entries]);
  let format = formatters.get(key);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(locale, options);
    if (formatters.size >= CACHE_LIMIT) formatters.clear();
    formatters.set(key, format);
  }
  return format;
}

/** A UTC offset ("+05:00", "-0400"): `Intl` takes one, but it is no zone and has no clock changes. */
const OFFSET = /^[+-]\d/;

/** Whether a zone is one `Intl` knows; a typo or an offset string is not. */
function knownZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || timeZone.trim() === "") return false;
  if (OFFSET.test(timeZone.trim())) return false;
  if (zones.has(timeZone)) return true;
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    return false;
  }
  if (zones.size >= CACHE_LIMIT) zones.clear();
  zones.add(timeZone);
  return true;
}

function requireZone(where: string, timeZone: unknown): string {
  if (!knownZone(timeZone)) {
    throw new DesignSystemRefusal(
      `${where} takes the user's stored IANA zone, such as "America/Toronto". Received ${JSON.stringify(timeZone)}. ` +
        "A missing zone would print the browser's, which is the defect DSN-26 exists for.",
    );
  }
  return timeZone;
}

function formatter(options: ZoneFormatOptions, extra: Intl.DateTimeFormatOptions = {}): Intl.DateTimeFormat {
  const { timeZone, locale, ...rest } = options;
  const shown = Object.keys(rest).length === 0 ? DEFAULT_STYLE : rest;
  // `dateStyle`/`timeStyle` cannot be mixed with `timeZoneName`; spell them out when a zone is named.
  const styled =
    (extra.timeZoneName ?? shown.timeZoneName) !== undefined && (shown.dateStyle !== undefined || shown.timeStyle !== undefined)
      ? spelledOut(shown)
      : shown;
  return cachedFormat(locale, { ...styled, ...extra, timeZone });
}

/** `dateStyle`/`timeStyle` as the component fields they stand for, so a zone name can join them. */
function spelledOut(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormatOptions {
  const { dateStyle, timeStyle, ...rest } = options;
  const date: Intl.DateTimeFormatOptions =
    dateStyle === undefined
      ? {}
      : dateStyle === "short"
        ? { year: "2-digit", month: "numeric", day: "numeric" }
        : dateStyle === "medium"
          ? { year: "numeric", month: "short", day: "numeric" }
          : { year: "numeric", month: "long", day: "numeric", ...(dateStyle === "full" ? { weekday: "long" } : {}) };
  const time: Intl.DateTimeFormatOptions =
    timeStyle === undefined
      ? {}
      : timeStyle === "short"
        ? { hour: "numeric", minute: "2-digit" }
        : { hour: "numeric", minute: "2-digit", second: "2-digit" };
  return { ...rest, ...date, ...time };
}

/** The zone's UTC offset at an instant, as `Intl` writes it ("GMT-04:00"). */
function offsetAt(date: Date, timeZone: string): string {
  const parts = cachedFormat("en-US", { timeZone, timeZoneName: "longOffset" }).formatToParts(date);
  return parts.find((part) => part.type === "timeZoneName")?.value ?? "";
}

function requireDate(where: string, date: unknown): Date {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new DesignSystemRefusal(`${where} takes a valid Date. Received ${String(date)}.`);
  }
  return date;
}

/** One instant in the user's zone. */
export function formatInZone(date: Date, options: ZoneFormatOptions): string {
  requireZone("formatInZone", options.timeZone);
  return formatter(options).format(requireDate("formatInZone", date));
}

/**
 * A span in the user's zone. Both ends at one offset read as one range; ends
 * either side of a clock change each carry the zone's name at that end.
 */
export function formatRangeInZone(start: Date, end: Date, options: ZoneFormatOptions): string {
  const timeZone = requireZone("formatRangeInZone", options.timeZone);
  const from = requireDate("formatRangeInZone", start);
  const to = requireDate("formatRangeInZone", end);
  if (to.getTime() < from.getTime()) {
    throw new DesignSystemRefusal("formatRangeInZone takes a start no later than its end.");
  }
  if (offsetAt(from, timeZone) === offsetAt(to, timeZone)) {
    return formatter(options).formatRange(from, to);
  }
  const named = formatter(options, { timeZoneName: options.timeZoneName ?? "short" });
  return `${named.format(from)} – ${named.format(to)}`;
}

const ZoneContext = createContext<string | undefined>(undefined);

export interface ZoneProviderProps {
  /** The user's stored IANA zone, such as "America/Toronto". */
  timeZone: string;
  children?: ReactNode;
}

export function ZoneProvider(props: ZoneProviderProps): ReactNode {
  refuseEscapeHatches("ZoneProvider", props);
  const timeZone = requireZone("<ZoneProvider timeZone>", props.timeZone);
  return <ZoneContext.Provider value={timeZone}>{props.children}</ZoneContext.Provider>;
}

/** The user's stored zone, for `formatInZone` and `formatRangeInZone`. */
export function useZone(): string {
  const timeZone = useContext(ZoneContext);
  if (timeZone === undefined) {
    throw new DesignSystemRefusal(
      "useZone reads the user's stored zone and must be rendered inside <ZoneProvider timeZone={…}> (DSN-26).",
    );
  }
  return timeZone;
}

/**
 * The zone a component's own `timeZone` prop names, else the `ZoneProvider`'s.
 * Neither refuses, since a time with no zone prints the browser's (`DSN-26`).
 * Package-internal: an app passes the prop or renders the provider.
 */
export function useZoneOr(component: string, timeZone: string | undefined): string {
  const provided = useContext(ZoneContext);
  const chosen = timeZone ?? provided;
  if (chosen === undefined) {
    throw new DesignSystemRefusal(
      `<${component}> shows its times in the user's stored zone: pass timeZone={…} or render it inside ` +
        "<ZoneProvider timeZone={…}>. Without either it would print the browser's zone (DSN-26).",
    );
  }
  return chosen;
}
