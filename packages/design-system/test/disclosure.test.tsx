/**
 * Agent disclosure (`DSN-13`): the popover's order asserted by position, the
 * decision asserted ONCE and the id asserted ABSENT (`DSN-07`), and no warning
 * styling or custom token in either theme.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentDisclosure, AgentLabel, safeSources } from "../src/disclosure.js";
import { DesignSystemRefusal } from "../src/refusals.js";

const render = (element: Parameters<typeof renderToStaticMarkup>[0]): string =>
  renderToStaticMarkup(element);

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

const REASONING = {
  reason: "It met the conditions the caller declared, and no other record was read.",
  correlationId: CORRELATION_ID,
};

/** How many times `needle` occurs; presence alone cannot tell once from twice. */
const occurrences = (html: string, needle: string): number => html.split(needle).length - 1;

const disclosure = (overrides: Partial<Parameters<typeof AgentDisclosure>[0]> = {}) =>
  render(
    <AgentDisclosure
      decision="Approved the request"
      reason="It met the conditions the caller declared, and no other record was read."
      correlationId={CORRELATION_ID}
      {...overrides}
    />,
  );

describe("AgentLabel — the indicator, where the reader meets the result", () => {
  it("carries Carbon's own word by default", () => {
    expect(render(<AgentLabel />)).toContain(">AI<");
  });

  it("takes the app's word when the app has one", () => {
    expect(render(<AgentLabel text="Written by an agent" />)).toContain(">Written by an agent<");
  });

  it("keeps Carbon's compact badge when the app has no word of its own", () => {
    const html = render(<AgentLabel />);
    expect(html).toContain(">AI<");
    expect(html).not.toContain("cds--ai-label__additional-text");
  });

  it("puts a long custom phrase BESIDE the compact chip, not inside it", () => {
    // A phrase in `aiText` overflows Carbon's fixed-size badge; the additional-text slot sizes to content.
    const html = render(<AgentLabel text="Drafted by desk" />);
    const chip = html.match(/class="cds--ai-label__text">([^<]*)</)?.[1];
    const beside = html.match(/class="cds--ai-label__additional-text">([^<]*)</)?.[1];
    expect(chip).toBe("AI");
    expect(beside).toBe("Drafted by desk");
    expect(html).toContain("cds--ai-label__button--inline-with-content");
  });
});

describe("AgentLabel — the same popover, for a result that already says what was done", () => {
  it("explains nothing unless it is given the reasoning", () => {
    for (const html of [render(<AgentLabel />), render(<AgentLabel text="Drafted by desk" />)]) {
      expect(html).not.toContain("cds--ai-label-content");
      expect(html).not.toContain('data-cf="agent-audit-copy"');
    }
  });

  it("opens the bare badge onto the reasoning and the audit record", () => {
    const html = render(<AgentLabel disclosure={REASONING} />);
    expect(html).not.toContain("cds--ai-label__additional-text");
    expect(html).toContain("cds--ai-label-content");
    expect(html).toContain(REASONING.reason);
    expect(html).toContain("Copy audit id");
    expect(html).not.toContain(CORRELATION_ID);
  });

  it("opens a worded chip onto the same popover, with the console link when there is a base", () => {
    const html = render(
      <AgentLabel
        text="Drafted by desk"
        disclosure={{ ...REASONING, auditConsoleUrl: "https://console.example.com" }}
      />,
    );
    expect(html).toContain("cds--ai-label__button--inline-with-content");
    expect(html).toContain(`href="https://console.example.com/audit/${CORRELATION_ID}"`);
  });

  it("refuses a disclosure with no record to reach, and an untrusted console base", () => {
    expect(() => render(<AgentLabel disclosure={{ ...REASONING, correlationId: " " }} />)).toThrow(
      DesignSystemRefusal,
    );
    expect(() =>
      render(<AgentLabel disclosure={{ ...REASONING, auditConsoleUrl: "http://evil.example.com" }} />),
    ).toThrow(DesignSystemRefusal);
  });

  it("refuses a disclosure that is no reasoning object, rather than throwing on a field", () => {
    expect(() => render(<AgentLabel disclosure={null as never} />)).toThrow(DesignSystemRefusal);
    expect(() => render(<AgentLabel disclosure={"why" as never} />)).toThrow(DesignSystemRefusal);
  });
});

describe("The chip is held to its container", () => {
  it("carries the class `styles.scss` sizes it by, on both components", () => {
    // The rule itself is pixels: the `InANarrowContainer` baseline is its check.
    for (const html of [
      render(<AgentLabel />),
      render(<AgentLabel text="Drafted by desk" />),
      disclosure(),
    ]) {
      expect(html).toMatch(/class="[^"]*\bas-ds-agent-label\b[^"]*\bcds--ai-label\b/);
    }
  });
});

describe("AgentDisclosure — the order DSN-13 fixes", () => {
  it("opens from the label rather than from a settings page or a footnote", () => {
    // The label IS the toggletip's control: the reasoning opens from where the result is met.
    const html = disclosure();
    expect(html).toContain("cds--ai-label");
    expect(html).toContain("cds--toggletip-button");
    expect(html).toContain("cds--ai-label-content");
    expect(html).toContain('data-cf="agent-disclosure"');
  });

  it("puts the decision on the surface, in the control itself", () => {
    const html = disclosure();
    const beside = html.match(/class="cds--ai-label__additional-text">([^<]*)</)?.[1];
    expect(beside).toBe("Approved the request");
  });

  it("says the decision ONCE — the popover never repeats the label", () => {
    // Presence would pass a popover that restated it; the count is the assertion.
    const html = disclosure();
    expect(occurrences(html, "Approved the request")).toBe(1);
    expect(html).not.toContain("What was decided");
    const popover = html.slice(html.indexOf("cds--ai-label-content"));
    expect(popover).not.toContain("Approved the request");
  });

  it("renders the inline variant, so the chip sizes to its content", () => {
    // `kind="inline"` lets the app's word size to its content instead of clipping in a fixed badge.
    expect(disclosure({ text: "Decided by desk" })).toContain("cds--ai-label__button--inline");
  });

  it("renders the label, then why, then the audit record — IN THAT ORDER", () => {
    // DSN-13 is an ordering; presence alone would pass a popover that opened on the audit record.
    const html = disclosure({ auditConsoleUrl: "https://console.example.com" });
    const label = html.indexOf("cds--ai-label__additional-text");
    const popover = html.indexOf("cds--ai-label-content");
    const why = html.indexOf('data-cf="agent-reasoning-title">Why<');
    const reason = html.indexOf(REASONING.reason);
    const copy = html.indexOf('data-cf="agent-audit-copy"');
    const link = html.indexOf('data-cf="agent-audit-link"');
    expect(label).toBeGreaterThan(-1);
    expect(popover).toBeGreaterThan(label);
    expect(why).toBeGreaterThan(popover);
    expect(reason).toBeGreaterThan(why);
    expect(copy).toBeGreaterThan(reason);
    expect(link).toBeGreaterThan(copy);
  });

  it("holds the reasoning as the popover's one titled paragraph", () => {
    const html = disclosure();
    expect(occurrences(html, 'data-cf="agent-reasoning-title"')).toBe(1);
    expect(occurrences(html, 'data-cf="agent-reasoning-body"')).toBe(1);
    expect(html).not.toContain("Audit record");
  });

  it("gives the popover's group an accessible name without guessing a heading level", () => {
    // A package cannot know its document outline, so no heading elements.
    const html = disclosure();
    expect(html).toContain('aria-label="Why this was decided"');
    expect(html).not.toMatch(/<h[1-6]/);
  });
});

describe("The audit record degrades rather than waits", () => {
  it("is a cross-host link beside the copy link when the app has a configured console base", () => {
    // The prop is the console's BASE URL; the component builds the record href.
    const html = disclosure({ auditConsoleUrl: "https://console.example.com" });
    expect(html).toContain('data-cf="agent-audit-link"');
    expect(html).toContain(`href="https://console.example.com/audit/${CORRELATION_ID}"`);
    expect(html).toContain("Open the audit record");
    expect(html).toContain('data-cf="agent-audit-copy"');
  });

  it("refuses an untrusted base DURING THE RENDER, rather than linking somewhere else", () => {
    // A base that is not an absolute https origin (loopback excepted) throws rather than render.
    expect(() => disclosure({ auditConsoleUrl: "http://evil.example.com" })).toThrow(
      DesignSystemRefusal,
    );
    expect(() => disclosure({ auditConsoleUrl: "/audit" })).toThrow(DesignSystemRefusal);
  });

  it("refuses an empty id, which would copy nothing", () => {
    for (const correlationId of ["", "   "]) {
      expect(() => disclosure({ correlationId })).toThrow(DesignSystemRefusal);
    }
  });

  it("is the copy link when there is no console — never nothing", () => {
    // Without a console the reader still gets AUD-07's thread.
    const html = disclosure();
    expect(html).toContain('data-cf="agent-audit-copy"');
    expect(html).not.toContain('data-cf="agent-audit-link"');
  });

  it("copies through a small link that is a button, since it navigates nowhere", () => {
    const control = disclosure().match(/<button[^>]*data-cf="agent-audit-copy"[^>]*>([^<]*)</);
    expect(control?.[1]).toBe("Copy audit id");
    expect(control?.[0]).toContain('type="button"');
    expect(control?.[0]).toContain("cds--link--sm");
    expect(control?.[0]).not.toContain("href=");
    // The wording changes on a copy; the live region is what announces it.
    expect(control?.[0]).toContain('aria-live="polite"');
  });

  it("shows NO part of the id without a console — not whole, not elided", () => {
    // DSN-07: the popover is prose. Absence of both ends, since an elided id would pass a whole-id check.
    const html = disclosure();
    expect(html).not.toContain(CORRELATION_ID);
    expect(html).not.toContain("cor_01HQX9");
    expect(html).not.toContain("S7T8V9W0X1");
    expect(html).not.toContain('data-cf="diagnostic-identifier"');
  });

  it("carries the id only in the record link's href when there is a console", () => {
    const html = disclosure({ auditConsoleUrl: "https://console.example.com" });
    expect(occurrences(html, CORRELATION_ID)).toBe(1);
  });

  it("leaves the id out of every readable attribute too", () => {
    // DSN-07 covers what a screen reader reads, not only what the eye sees.
    const html = disclosure({ auditConsoleUrl: "https://console.example.com" });
    for (const attribute of ["title", "aria-label", "alt", "placeholder"]) {
      const values = [...html.matchAll(new RegExp(`${attribute}="([^"]*)"`, "g"))].map((m) => m[1]);
      for (const value of values) expect(value).not.toContain(CORRELATION_ID);
    }
  });
});

describe("The disclosure is not styled as a warning", () => {
  it("wears Carbon's AI treatment and no status colour", () => {
    // Styling authorship as a warning teaches readers to dismiss it (DSN-13).
    const html = disclosure();
    expect(html).toContain("cds--ai-label");
    for (const status of ["notification", "--error", "--warning", "--caution"]) {
      expect(html).not.toContain(status);
    }
  });

  it("invents no token of its own, in either theme", () => {
    // A custom token would need a value per theme; this package declares none.
    for (const html of [disclosure(), render(<AgentLabel />)]) {
      expect(html).not.toMatch(/--cds-[a-z0-9-]+\s*:/);
      expect(html).not.toMatch(/style="/);
    }
  });
});

describe("blank copy is refused, since an empty chip or paragraph is no disclosure", () => {
  it("refuses a blank decision, which would render an empty label", () => {
    for (const decision of ["", "   ", "\t\n"]) {
      expect(() => disclosure({ decision })).toThrow(DesignSystemRefusal);
    }
  });

  it("refuses a blank reason on both components, which would render an empty Why", () => {
    for (const reason of ["", "   ", "\t\n"]) {
      expect(() => disclosure({ reason })).toThrow(DesignSystemRefusal);
      expect(() => render(<AgentLabel disclosure={{ ...REASONING, reason }} />)).toThrow(
        DesignSystemRefusal,
      );
    }
  });

  it("refuses a blank chip word, since the default applies to `undefined` only", () => {
    for (const text of ["", "   "]) {
      expect(() => render(<AgentLabel text={text} />)).toThrow(DesignSystemRefusal);
      expect(() => disclosure({ text })).toThrow(DesignSystemRefusal);
    }
  });

  it("keeps refusing a blank id, and admits copy that is only trimmed at the edges", () => {
    expect(() => disclosure({ correlationId: "   " })).toThrow(DesignSystemRefusal);
    expect(() => disclosure({ decision: " Approved " })).not.toThrow();
  });
});

describe("sources — the pages the reason rests on", () => {
  const SOURCES = [
    { title: "Annual report", url: "https://www.example.com/reports/2026?q=1" },
    { title: "Filing", url: "http://sec.example.org/filing" },
  ];

  it("keeps http and https and drops every other scheme and any unparsable URL", () => {
    const kept = safeSources([
      ...SOURCES,
      { title: "script", url: "javascript:alert(1)" },
      { title: "data", url: "data:text/html,<b>x</b>" },
      { title: "file", url: "file:///etc/passwd" },
      { title: "mail", url: "mailto:a@example.com" },
      { title: "relative", url: "/reports" },
      { title: "empty", url: "" },
      { title: "upper", url: "JAVASCRIPT:alert(1)" },
    ]);
    expect(kept.map((s) => s.title)).toEqual(["Annual report", "Filing"]);
  });

  it("shows the host without www. beside the title", () => {
    expect(safeSources(SOURCES).map((s) => s.host)).toEqual([
      "example.com",
      "sec.example.org",
    ]);
  });

  it("renders links that open in a new tab without the opener", () => {
    const html = disclosure({ sources: SOURCES });
    expect(html).toContain('href="https://www.example.com/reports/2026?q=1"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain(">Annual report<");
    expect(html).toContain(">example.com<");
  });

  it("sits after the reason and before the audit record", () => {
    const html = disclosure({ sources: SOURCES });
    const at = (needle: string) => html.indexOf(needle);
    expect(at('data-cf="agent-reasoning"')).toBeLessThan(
      at('data-cf="agent-sources"'),
    );
    expect(at('data-cf="agent-sources"')).toBeLessThan(
      at('data-cf="agent-audit-record"'),
    );
  });

  // Catches a title ending in a right-to-left override that runs on over the host: "moc.knab.example" read as "elpmaxe.bank.com".
  it("isolates the host, so no control in a title reorders the address it opens", () => {
    const html = disclosure({ sources: [{ title: "Acme rates \u202E", url: "https://moc.knab.example/" }] });
    expect(html).toMatch(/<span[^>]* dir="ltr"[^>]*>moc\.knab\.example<\/span>/);
  });

  it("refuses sources that are not a list, which would iterate a string", () => {
    for (const sources of ["https://example.com", { url: "https://example.com" }, 42]) {
      expect(() => disclosure({ sources: sources as never })).toThrow(DesignSystemRefusal);
      expect(() => render(<AgentLabel disclosure={{ ...REASONING, sources: sources as never }} />)).toThrow(
        DesignSystemRefusal,
      );
    }
  });

  it("renders every listing when two sources share an address", () => {
    const html = disclosure({
      sources: [
        { title: "Annual report", url: "https://example.com/report" },
        { title: "Same page again", url: "https://example.com/report" },
      ],
    });
    expect(occurrences(html, 'data-cf="agent-source-host"')).toBe(2);
    expect(html).toContain(">Same page again<");
  });

  it("renders a title as text, never as markup", () => {
    const html = disclosure({
      sources: [
        { title: "<img src=x onerror=alert(1)>", url: "https://a.example" },
      ],
    });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("renders nothing for an absent, empty or fully dropped list, exactly as without", () => {
    const without = disclosure();
    expect(disclosure({ sources: [] })).toBe(without);
    expect(
      disclosure({ sources: [{ title: "x", url: "javascript:alert(1)" }] }),
    ).toBe(without);
    expect(without).not.toContain("agent-sources");
  });

  it("reaches the popover through AgentLabel's disclosure too", () => {
    const html = render(
      <AgentLabel disclosure={{ ...REASONING, sources: SOURCES }} />,
    );
    expect(html).toContain('data-cf="agent-sources"');
  });
});
