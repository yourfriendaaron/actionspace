/**
 * The clock line every agent turn's opening user message carries (`MCP-29`):
 * weekday, ISO date, 24-hour local time and the IANA zone, in the user's
 * zone, so the agent never asks the person for today's date. It rides the
 * opening user message, never the cached prefix, which stays byte-identical
 * across clocks.
 */

/** One line: `Now: Thursday 2026-11-05 20:51 America/Toronto`. A zone `Intl` does not know throws `RangeError`. */
export function nowLine(args: { readonly now: Date; readonly timeZone: string }): string {
  if (Number.isNaN(args.now.getTime())) throw new RangeError("nowLine: the clock is not a valid date.");
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: args.timeZone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = format.formatToParts(args.now);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  // The zone as `Intl` resolves it, so one zone always prints one way.
  const zone = format.resolvedOptions().timeZone;
  return `Now: ${part("weekday")} ${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")} ${zone}`;
}
