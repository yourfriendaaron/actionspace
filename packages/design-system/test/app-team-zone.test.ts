/**
 * A team's calendar days (`./app`): the day an instant falls on and the
 * instant a day starts, both in the zone the caller names, across both clock
 * changes; and the zone-free moves along the calendar.
 */
import { describe, expect, it } from "vitest";
import { addCalendarDays, instantOf, mondayOf, startOfTeamDay, teamDate } from "../src/app/team-zone.js";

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

describe("a wall time in the team's zone", () => {
  // Catches a skipped time read before the change, a repeated one read as its second pass, or a change taken to be an hour long.
  it.each([
    // [zone, the wall time, its instant, why]
    [NEW_YORK, "2026-03-08T01:45:00Z", "2026-03-08T06:45:00.000Z", "just before the skipped hour"],
    [NEW_YORK, "2026-03-08T02:30:00Z", "2026-03-08T07:30:00.000Z", "skipped: 3:30 after the change"],
    [NEW_YORK, "2026-11-01T01:30:00Z", "2026-11-01T05:30:00.000Z", "repeated: the first pass"],
    ["Europe/Berlin", "2026-03-29T02:30:00Z", "2026-03-29T01:30:00.000Z", "skipped: 3:30 after the change"],
    ["Europe/Berlin", "2026-10-25T02:00:00Z", "2026-10-25T00:00:00.000Z", "repeated: the first pass"],
    ["Europe/Berlin", "2026-10-25T03:00:00Z", "2026-10-25T02:00:00.000Z", "just after the repeated hour"],
    ["Australia/Lord_Howe", "2026-10-04T02:15:00Z", "2026-10-03T15:45:00.000Z", "in the skipped half hour: 2:45 after the change"],
    ["Australia/Lord_Howe", "2026-04-05T01:45:00Z", "2026-04-04T14:45:00.000Z", "in the repeated half hour: the first pass"],
    ["America/Santiago", "2026-09-06T00:30:00Z", "2026-09-06T04:30:00.000Z", "skipped from midnight: 1:30 after the change"],
    ["America/Santiago", "2026-04-04T23:30:00Z", "2026-04-05T02:30:00.000Z", "repeated up to midnight: the first pass"],
  ])("reads %s %s as %s, %s", (zone, wall, instant) => {
    expect(new Date(instantOf(Date.parse(wall), zone)).toISOString()).toBe(instant);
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
