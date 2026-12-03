/**
 * `StatTile`: the change is coloured by whether the move is good news for the
 * metric and says which way it moved in words; the label's "What this counts"
 * toggletip holds the definition, the owner, the visibility and when the
 * number was true, and nothing else on the tile shows how it was got (`DSN-15`).
 */

import type { MetricResult } from "@yourfriendaaron/capability";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DesignSystemRefusal } from "../src/refusals.js";
import { StatTile, changeOutcome, changeText, type StatTileProps } from "../src/stat-tile.js";
import { ScreenState } from "../src/states.js";
import { ZoneProvider } from "../src/zone.js";

const EMPTY = { of: "invoiced amount", firstStep: "An invoice issued in this period counts here." };
const OVERDUE: MetricResult = {
  label: "Overdue invoices",
  unit: "invoices",
  better: "down",
  definition: {
    text: "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
    owner: "Finance operations",
    version: 1,
  },
  as_of: "2026-05-08T18:54:00.000Z",
  visibility: "asker",
  value: 31,
  previous: 36,
  series: [],
};

/** Inside the user's zone, as an app renders it; a `timeZone` prop overrides it. */
const render = (props: StatTileProps): string =>
  renderToStaticMarkup(
    <ZoneProvider timeZone="UTC">
      <StatTile {...props} />
    </ZoneProvider>,
  );
const text = (markup: string): string =>
  markup
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const TOGGLETIP = /<div class="cds--toggletip-content">(.*?)<\/div>/;
/** The toggletip's lines, each as the reader reads it. */
const toggletipLines = (markup: string): string[] =>
  [...(TOGGLETIP.exec(markup)?.[1] ?? "").matchAll(/<p>(.*?)<\/p>/g)].map(([, line]) => line ?? "");
/** The tile less its toggletip's body: what the reader sees with it closed. */
const outsideToggletip = (markup: string): string => text(markup.replace(TOGGLETIP, ""));

describe("the change's colour", () => {
  it("is good news when the value moves the better way, bad news the other, neutral otherwise", () => {
    expect(changeOutcome(-5, "down")).toBe("better");
    expect(changeOutcome(5, "down")).toBe("worse");
    expect(changeOutcome(5, "up")).toBe("better");
    expect(changeOutcome(-5, "up")).toBe("worse");
    expect(changeOutcome(5, "none")).toBe("neutral");
    expect(changeOutcome(0, "up")).toBe("neutral");
  });

  it("reaches the tag as Carbon's green, red or gray", () => {
    expect(render({ empty: EMPTY, result: OVERDUE })).toContain("cds--tag--green");
    expect(render({ empty: EMPTY, result: { ...OVERDUE, value: 41 } })).toContain("cds--tag--red");
    expect(render({ empty: EMPTY, result: { ...OVERDUE, better: "none" } })).toContain("cds--tag--gray");
  });
});

describe("the change in words", () => {
  it("says which way it moved, by what share and from what", () => {
    expect(changeText(OVERDUE, "en-GB")).toEqual({ move: "Down 13.9%", from: "vs 36" });
    expect(changeText({ ...OVERDUE, value: 41 }, "en-GB")?.move).toBe("Up 13.9%");
    expect(changeText({ ...OVERDUE, value: 36 }, "en-GB")?.move).toBe("No change");
  });

  it("gives the amount from a previous value of zero, and no change line with no previous value", () => {
    expect(changeText({ ...OVERDUE, previous: 0 }, "en-GB")?.move).toBe("Up 31");
    expect(changeText({ ...OVERDUE, previous: null }, "en-GB")).toBeUndefined();
    expect(render({ empty: EMPTY, result: { ...OVERDUE, previous: null } })).not.toContain("stat-change");
  });
});

describe("what the tile shows", () => {
  it("is the label, the value with its unit and the change, and nothing about how it was got (DSN-15)", () => {
    expect(outsideToggletip(render({ empty: EMPTY, result: OVERDUE, locale: "en-GB", timeZone: "Asia/Dubai" }))).toBe(
      "Overdue invoices 31 invoices Down 13.9% vs 36",
    );
  });

  it("renders a period with no value as the empty state, in the caller's words", () => {
    expect(render({ empty: EMPTY, result: { ...OVERDUE, value: null } })).toBe(
      renderToStaticMarkup(<ScreenState state={{ kind: "empty", ...EMPTY }} />),
    );
  });

  it("renders the screen's state as ScreenState (DSN-09)", () => {
    const state = { kind: "denied", detail: "Ask an administrator for access." } as const;
    expect(render({ empty: EMPTY, state })).toBe(renderToStaticMarkup(<ScreenState state={state} />));
  });
});

describe("what this counts", () => {
  const markup = (result: MetricResult, timeZone: string): string =>
    render({ empty: EMPTY, result, locale: "en-GB", timeZone });

  it("is a toggletip on the label, named for the reader", () => {
    const shown = markup(OVERDUE, "UTC");
    expect(shown).toMatch(/<p class="cds--type-label-01">Overdue invoices<\/p><span data-cf="metric-provenance"[^>]*cds--toggletip/);
    expect(shown).toContain('aria-label="What this counts"');
  });

  it("holds the definition, its owner and version, what it counts and when it was true, in the reader's zone", () => {
    expect(toggletipLines(markup(OVERDUE, "Asia/Dubai"))).toEqual([
      "Invoices not yet approved whose due date has passed, counted in the period their due date falls in.",
      "Owned by Finance operations, version 1",
      "Counts the invoices you can see",
      "As of 8 May 2026, 22:54",
    ]);
    expect(toggletipLines(markup(OVERDUE, "America/New_York"))[3]).toBe("As of 8 May 2026, 14:54");
  });

  it("reads As of in the ZoneProvider's zone where the tile is given none (DSN-26)", () => {
    const shown = renderToStaticMarkup(
      <ZoneProvider timeZone="Asia/Dubai">
        <StatTile empty={EMPTY} result={OVERDUE} locale="en-GB" />
      </ZoneProvider>,
    );
    expect(toggletipLines(shown)[3]).toBe("As of 8 May 2026, 22:54");
  });

  it("refuses to print As of with neither a zone nor a ZoneProvider, rather than read the browser's", () => {
    expect(() => renderToStaticMarkup(<StatTile empty={EMPTY} result={OVERDUE} locale="en-GB" />)).toThrow(
      DesignSystemRefusal,
    );
  });

  it("says it counts all of them for a reader who sees every record", () => {
    expect(toggletipLines(markup({ ...OVERDUE, visibility: "all" }, "UTC"))[2]).toBe("Counts all invoices");
  });

  it("names the records themselves where the metric's unit is empty", () => {
    expect(toggletipLines(markup({ ...OVERDUE, unit: "" }, "UTC"))[2]).toBe("Counts only the records you can see");
    expect(toggletipLines(markup({ ...OVERDUE, unit: "", visibility: "all" }, "UTC"))[2]).toBe("Counts every record");
  });

  it("is the only place the tile says when the number was true (DSN-15)", () => {
    const outside = outsideToggletip(markup(OVERDUE, "Asia/Dubai"));
    expect(outside).not.toMatch(/As of|2026|22:54|updated|refreshed|synced/i);
  });

  it("is not on a tile with no value or in a state: there is no number to explain", () => {
    expect(render({ empty: EMPTY, result: { ...OVERDUE, value: null } })).not.toContain("metric-provenance");
    expect(render({ empty: EMPTY, state: { kind: "loading" } })).not.toContain("metric-provenance");
  });
});

describe("the label as a link", () => {
  it("links the label to the records behind it when href is given, and is plain text without", () => {
    const linked = render({ empty: EMPTY, result: OVERDUE, href: "/billing/overdue" });
    expect(linked).toMatch(/<a[^>]*href="\/billing\/overdue"[^>]*>Overdue invoices<\/a>/);
    expect(render({ empty: EMPTY, result: OVERDUE })).not.toContain("<a ");
  });
});

describe("format and trend", () => {
  const DOLLARS = { style: "currency", currency: "USD", notation: "compact" } as const;
  const COLLECTED: MetricResult = { ...OVERDUE, label: "Collected", unit: "", better: "up", value: 1_250_000, previous: 1_000_000 };

  it("prints the value and the change in the caller's format, with no unit span for an empty unit", () => {
    const markup = render({ empty: EMPTY, result: COLLECTED, locale: "en-US", format: DOLLARS });
    expect(markup).toMatch(/data-cf="stat-value">\$1\.25M<\/p>/);
    expect(changeText(COLLECTED, "en-US", DOLLARS)).toEqual({ move: "Up 25%", from: "vs $1M" });
  });

  it("draws the trend after the change line", () => {
    const markup = render({ empty: EMPTY, result: COLLECTED, trend: <div data-cf="trend" /> });
    expect(markup.indexOf('data-cf="trend"')).toBeGreaterThan(markup.indexOf('data-cf="stat-change"'));
  });
});
