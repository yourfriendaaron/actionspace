/**
 * A team's calendar days (`./app`): the day an instant falls on and the
 * instant a day starts, both in the zone the caller names, across both clock
 * changes; and the zone-free moves along the calendar.
 */
import { describe, expect, it } from "vitest";
import { addCalendarDays, mondayOf, startOfTeamDay, teamDate } from "../src/app/team-zone.js";

const NEW_YORK = "America/New_York";

describe("the team's zone", () => {
  it("starts each day at its midnight there, either side of both clock changes", () => {
    expect(startOfTeamDay("2026-01-15", NEW_YORK).toISOString()).toBe("2026-01-15T05:00:00.000Z");
    expect(startOfTeamDay("2026-07-15", NEW_YORK).toISOString()).toBe("2026-07-15T04:00:00.000Z");
    expect(startOfTeamDay("2026-03-08", NEW_YORK).toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(startOfTeamDay("2026-03-09", NEW_YORK).toISOString()).toBe("2026-03-09T04:00:00.000Z");
    expect(startOfTeamDay("2026-11-01", NEW_YORK).toISOString()).toBe("2026-11-01T04:00:00.000Z");
    expect(startOfTeamDay("2026-11-02", NEW_YORK).toISOString()).toBe("2026-11-02T05:00:00.000Z");
  });

  it("starts a day whose midnight the clock skips at the change, and one with two midnights at the first", () => {
    // Havana springs forward at 00:00 (UTC-5 to UTC-4): 2024-03-10 starts at 01:00 there.
    const havana = startOfTeamDay("2024-03-10", "America/Havana");
    expect(havana.toISOString()).toBe("2024-03-10T05:00:00.000Z");
    expect(teamDate(havana, "America/Havana")).toBe("2024-03-10");
    expect(teamDate(new Date(havana.getTime() - 1), "America/Havana")).toBe("2024-03-09");
    // Santiago springs forward at 00:00 too (UTC-4 to UTC-3).
    expect(startOfTeamDay("2024-09-08", "America/Santiago").toISOString()).toBe("2024-09-08T04:00:00.000Z");
    // Havana falls back at 01:00 to 00:00, so 2024-11-03 shows midnight twice; the first counts.
    expect(startOfTeamDay("2024-11-03", "America/Havana").toISOString()).toBe("2024-11-03T04:00:00.000Z");
  });

  it("names the day an instant falls on there, not in UTC", () => {
    expect(teamDate(new Date("2026-03-09T03:59:00Z"), NEW_YORK)).toBe("2026-03-08");
    expect(teamDate(new Date("2026-03-09T03:59:00Z"), "UTC")).toBe("2026-03-09");
  });

  it("reads the zone it is given, so two teams' days differ", () => {
    expect(startOfTeamDay("2026-07-15", "Europe/London").toISOString()).toBe("2026-07-14T23:00:00.000Z");
    expect(startOfTeamDay("2026-07-15", "Asia/Tokyo").toISOString()).toBe("2026-07-14T15:00:00.000Z");
  });
});

describe("calendar days", () => {
  it("finds the Monday of a day's week, the day itself on a Monday", () => {
    expect(mondayOf("2026-11-08")).toBe("2026-11-02");
    expect(mondayOf("2026-11-02")).toBe("2026-11-02");
  });

  it("moves across a year end, forward and back", () => {
    expect(addCalendarDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(addCalendarDays("2027-01-02", -3)).toBe("2026-12-30");
  });
});
