/**
 * `MCP-29`: the clock line every agent turn's opening user message carries:
 * weekday, ISO date, 24-hour local time and the IANA zone, in the user's zone.
 */
import { describe, expect, it } from "vitest";
import { nowLine } from "../src/index.js";

describe("nowLine", () => {
  it("states weekday, date, local time and zone on one line", () => {
    expect(nowLine({ now: new Date("2026-11-06T01:51:00Z"), timeZone: "America/Toronto" })).toBe("Now: Thursday 2026-11-05 20:51 America/Toronto");
  });

  it("reads the date in the user's zone, not the server's", () => {
    const now = new Date("2026-11-05T23:30:00Z");
    expect(nowLine({ now, timeZone: "Asia/Tokyo" })).toBe("Now: Friday 2026-11-06 08:30 Asia/Tokyo");
    expect(nowLine({ now, timeZone: "UTC" })).toBe("Now: Thursday 2026-11-05 23:30 UTC");
  });

  it("follows a clock change, and prints midnight as 00", () => {
    // Toronto leaves daylight time on 2026-11-01 at 02:00 local.
    expect(nowLine({ now: new Date("2026-10-31T16:00:00Z"), timeZone: "America/Toronto" })).toBe("Now: Saturday 2026-10-31 12:00 America/Toronto");
    expect(nowLine({ now: new Date("2026-11-02T17:00:00Z"), timeZone: "America/Toronto" })).toBe("Now: Monday 2026-11-02 12:00 America/Toronto");
    expect(nowLine({ now: new Date("2026-11-05T05:00:00Z"), timeZone: "America/Toronto" })).toBe("Now: Thursday 2026-11-05 00:00 America/Toronto");
  });

  it("refuses a zone Intl does not know and a clock that is not a date", () => {
    expect(() => nowLine({ now: new Date(), timeZone: "Mars/Olympus" })).toThrow(RangeError);
    expect(() => nowLine({ now: new Date("not a date"), timeZone: "UTC" })).toThrow(RangeError);
  });
});
