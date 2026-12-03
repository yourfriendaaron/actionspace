/**
 * `DSN-26`: a time renders in the user's stored zone, never the runtime's,
 * and a range across a clock change names the zone at each end.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { DesignSystemRefusal } from "../src/refusals.js";
import { ZoneProvider, formatInZone, formatRangeInZone, useZone } from "../src/zone.js";

/** Normalises the narrow and thin spaces ICU puts around times and dashes. */
const plain = (text: string): string => text.replace(/[   ]/g, " ");

describe("formatInZone", () => {
  it("renders the instant in the zone it is given, whatever the runtime's", () => {
    const instant = new Date("2026-03-02T09:00:00Z");
    const tokyo = formatInZone(instant, { timeZone: "Asia/Tokyo", locale: "en-US", hour: "numeric", minute: "2-digit" });
    const toronto = formatInZone(instant, {
      timeZone: "America/Toronto",
      locale: "en-US",
      hour: "numeric",
      minute: "2-digit",
    });
    expect(plain(tokyo)).toBe("6:00 PM");
    expect(plain(toronto)).toBe("4:00 AM");
  });

  it("shows a date and a time where nothing else is asked for", () => {
    const text = formatInZone(new Date("2026-03-02T09:00:00Z"), { timeZone: "Europe/London", locale: "en-GB" });
    expect(plain(text)).toBe("2 Mar 2026, 09:00");
  });

  it("refuses a missing or unknown zone rather than print the browser's", () => {
    const instant = new Date("2026-03-02T09:00:00Z");
    expect(() => formatInZone(instant, { timeZone: "" })).toThrow(DesignSystemRefusal);
    expect(() => formatInZone(instant, { timeZone: "Mars/Olympus" })).toThrow(DesignSystemRefusal);
    expect(() => formatInZone(new Date(Number.NaN), { timeZone: "UTC" })).toThrow(DesignSystemRefusal);
  });

  it("refuses a UTC offset, which Intl takes but which is no zone", () => {
    const instant = new Date("2026-03-02T09:00:00Z");
    expect(() => formatInZone(instant, { timeZone: "+05:00" })).toThrow(DesignSystemRefusal);
    expect(() => formatInZone(instant, { timeZone: "-0400" })).toThrow(DesignSystemRefusal);
  });

  it("builds one formatter per zone, locale and options, whatever their key order", () => {
    const instant = new Date("2026-03-02T09:00:00Z");
    formatInZone(instant, { timeZone: "Asia/Tokyo", locale: "en-GB", hour: "numeric", minute: "2-digit" });
    const built = vi.spyOn(Intl, "DateTimeFormat");
    try {
      const again = formatInZone(instant, { minute: "2-digit", hour: "numeric", locale: "en-GB", timeZone: "Asia/Tokyo" });
      expect(plain(again)).toBe("18:00");
      expect(built).not.toHaveBeenCalled();
    } finally {
      built.mockRestore();
    }
  });
});

describe("formatRangeInZone", () => {
  const options = { timeZone: "America/Toronto", locale: "en-US", hour: "numeric", minute: "2-digit" } as const;

  it("reads as one range when both ends share an offset", () => {
    const text = formatRangeInZone(new Date("2026-11-05T14:00:00Z"), new Date("2026-11-05T15:30:00Z"), options);
    expect(plain(text)).toBe("9:00 – 10:30 AM");
  });

  it("names the zone at each end of a range across the autumn clock change", () => {
    // 00:30 EDT to 02:30 EST on the night Toronto falls back.
    const text = formatRangeInZone(new Date("2026-11-01T04:30:00Z"), new Date("2026-11-01T07:30:00Z"), options);
    expect(plain(text)).toBe("12:30 AM EDT – 2:30 AM EST");
  });

  it("names both ends across the spring change too, with the date styles", () => {
    const text = formatRangeInZone(new Date("2026-03-08T06:30:00Z"), new Date("2026-03-08T07:30:00Z"), {
      timeZone: "America/Toronto",
      locale: "en-US",
      timeStyle: "short",
    });
    expect(plain(text)).toBe("1:30 AM EST – 3:30 AM EDT");
  });

  it("refuses an end before its start", () => {
    expect(() =>
      formatRangeInZone(new Date("2026-11-05T15:00:00Z"), new Date("2026-11-05T14:00:00Z"), options),
    ).toThrow(DesignSystemRefusal);
  });
});

function Shown(): string {
  return useZone();
}

describe("ZoneProvider", () => {
  it("hands its zone to useZone", () => {
    expect(
      renderToStaticMarkup(
        <ZoneProvider timeZone="America/Toronto">
          <Shown />
        </ZoneProvider>,
      ),
    ).toBe("America/Toronto");
  });

  it("refuses an unknown zone, and useZone outside it", () => {
    expect(() => renderToStaticMarkup(<ZoneProvider timeZone="EST5EDT-ish">x</ZoneProvider>)).toThrow(
      DesignSystemRefusal,
    );
    expect(() => renderToStaticMarkup(<Shown />)).toThrow(DesignSystemRefusal);
  });
});
