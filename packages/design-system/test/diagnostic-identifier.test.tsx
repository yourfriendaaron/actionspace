/**
 * `DiagnosticIdentifier`, `DSN-07`'s exception: the display is elided, the copy is
 * whole, and the accessible name is static text, never the identifier.
 *
 * The environment is node with no DOM, so what the control will copy is read
 * from the props a direct render hands `CopyControl`; `copy-outcome.test.tsx`
 * clicks it in a DOM.
 */

import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { Stack } from "@carbon/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CopyControl,
  DiagnosticIdentifier,
  type DiagnosticIdentifierConfig,
  type DiagnosticIdentifierProps,
} from "../src/diagnostic-identifier.js";
import { DesignSystemRefusal } from "../src/refusals.js";

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

/** What the default ten-character edge shows of the id above. */
const ELIDED = "cor_01HQX9…S7T8V9W0X1";

/** The class the row's `Stack` carries; `styles.scss` aligns it. */
const ROW_CLASS = "as-ds-diagnostic-identifier";

/** The package stylesheet, the one place the design system declares a class. */
const STYLESHEET = readFileSync(new URL("../styles.scss", import.meta.url), "utf8");

const ELIDED_CONFIG: DiagnosticIdentifierConfig = {
  label: "correlation id",
  behaviour: { mode: "elided" },
};

const render = (props: Partial<DiagnosticIdentifierProps> = {}): string =>
  renderToStaticMarkup(
    <DiagnosticIdentifier value={CORRELATION_ID} config={ELIDED_CONFIG} {...props} />,
  );

/** The markup without the copy button's `data-cf-value`, which no reader sees. */
const withoutCopyValue = (html: string): string => html.replace(/ data-cf-value="[^"]*"/g, "");

type Host = ReactElement<{ children: ReactNode }>;

/** The horizontal `Stack` inside the row wrapper, whose children carry the parts. */
function element(props: DiagnosticIdentifierProps): Host {
  const row = DiagnosticIdentifier(props) as unknown as Host;
  return Children.only(row.props.children) as Host;
}

/** The copy control from a direct render, whose props carry what it will copy. */
function copyControl(props: DiagnosticIdentifierProps): ReactElement<Record<string, unknown>> {
  for (const child of Children.toArray(element(props).props.children)) {
    if (isValidElement(child) && child.type === CopyControl) {
      return child as unknown as ReactElement<Record<string, unknown>>;
    }
  }
  throw new Error("<DiagnosticIdentifier> rendered no copy control");
}

describe("the display is elided, and the elision is display only", () => {
  it("keeps both ends of a long id and gives way in the middle", () => {
    // The prefix names the minting system; the suffix is what a person compares.
    const html = render();
    expect(html).toContain(ELIDED);
    expect(withoutCopyValue(html)).not.toContain(CORRELATION_ID);
  });

  it("shows a short id whole, because an elision that hides nothing is noise", () => {
    const html = render({ value: "cor_01HQX9" });
    expect(html).toContain("cor_01HQX9");
    expect(html).not.toContain("…");
  });

  it("takes the edge from the seam rather than hard-coding ten", () => {
    const html = render({
      config: { label: "correlation id", behaviour: { mode: "elided", edge: 4 } },
    });
    expect(html).toContain("cor_…W0X1");
    expect(html).not.toContain(ELIDED);
  });

  it("shows the WHOLE value in full mode, which is the platform's own choice", () => {
    const html = render({
      config: { label: "correlation id", behaviour: { mode: "full" } },
    });
    expect(html).toContain(CORRELATION_ID);
    expect(html).not.toContain("…");
  });

  it("renders both display modes, so mode is a switch and not a no-op", () => {
    for (const mode of ["elided", "full"] as const) {
      const html = render({ config: { label: "correlation id", behaviour: { mode } } });
      expect(html).toContain('data-cf="diagnostic-identifier"');
      expect(html).toContain('data-cf="diagnostic-copy"');
    }
  });
});

describe("the copy affordance takes the full identifier, never the elided text", () => {
  it("puts the whole id in the server markup, on the copy button only", () => {
    // A page rendered to a string and never hydrated has no React handler;
    // `diagnostic-copy.ts` copies from this attribute.
    for (const mode of ["elided", "full"] as const) {
      const html = render({ config: { label: "correlation id", behaviour: { mode } } });
      expect(html).toMatch(new RegExp(`<button data-cf="diagnostic-copy" data-cf-value="${CORRELATION_ID}"`));
      expect(html.split(`data-cf-value="${CORRELATION_ID}"`)).toHaveLength(2);
    }
  });

  it("hands the copy control the whole id when the display is elided", () => {
    // A copied `cor_01HQX9…` would match no log search.
    expect(copyControl({ value: CORRELATION_ID, config: ELIDED_CONFIG }).props["value"]).toBe(
      CORRELATION_ID,
    );
  });

  it("hands it the whole id in full mode too", () => {
    const control = copyControl({
      value: CORRELATION_ID,
      config: { label: "correlation id", behaviour: { mode: "full" } },
    });
    expect(control.props["value"]).toBe(CORRELATION_ID);
  });
});

describe("the accessible name is static text, built from the seam's label", () => {
  it("names the control from the label and never from the identifier", () => {
    expect(render()).toContain("Copy correlation id");
    const audit = render({
      config: { label: "audit record id", behaviour: { mode: "elided" } },
    });
    expect(audit).toContain("Copy audit record id");
  });

  it("leaves the id out of every readable attribute as well as the visible text", () => {
    // `DSN-07` covers what a screen reader reads, not only what the eye sees.
    const html = render();
    for (const attribute of ["title", "aria-label", "alt", "placeholder"]) {
      const values = [...html.matchAll(new RegExp(`${attribute}="([^"]*)"`, "g"))].map((m) => m[1]);
      for (const value of values) expect(value).not.toContain(CORRELATION_ID);
    }
  });
});

describe("the copy control is a ghost button", () => {
  it("names its kind, because a kindless CopyButton renders as a primary fill", () => {
    const html = render();
    expect(html).toContain("cds--btn--ghost");
    expect(html).not.toContain("cds--btn--primary");
  });
});

describe("the copy control sits beside the id in any container", () => {
  // A Carbon horizontal `Stack` is `display: inline-grid` with auto columns. As a
  // grid or flex item (a vertical `Stack`, the error state's column) it stretches
  // to the parent's width and the columns share the slack, so the copy control
  // lands hundreds of pixels from the id. A block wrapper keeps the `Stack` an
  // inline box sized to its content. The pixel check sees the move too, but runs
  // on demand outside `ci`; this structural check runs in `pnpm test`.
  const CONFIGS = [
    ELIDED_CONFIG,
    { label: "correlation id", behaviour: { mode: "full" } },
    {
      label: "audit record id",
      route: { auditConsoleBaseUrl: "https://console.example.com" },
      behaviour: { mode: "elided" },
    },
  ] as const satisfies readonly DiagnosticIdentifierConfig[];

  it("returns a block wrapper whose only child is the horizontal Stack", () => {
    for (const config of CONFIGS) {
      const row = DiagnosticIdentifier({ value: CORRELATION_ID, config }) as unknown as ReactElement<
        Record<string, unknown> & { children: ReactNode }
      >;
      expect(row.type).toBe("div");
      expect(row.props["data-cf"]).toBe("diagnostic-row");
      const stack = Children.only(row.props.children) as ReactElement<Record<string, unknown>>;
      expect(stack.type).toBe(Stack);
      expect(stack.props["orientation"]).toBe("horizontal");
    }
  });

  it("renders the wrapper around Carbon's horizontal stack, carrying the row's alignment hook", () => {
    for (const config of CONFIGS) {
      const html = render({ config });
      const inner = /^<div data-cf="diagnostic-row">(<div [^>]*>)/.exec(html)?.[1];
      expect(inner, html).toBeDefined();
      const classes = /\sclass="([^"]*)"/.exec(inner ?? "")?.[1]?.split(/\s+/) ?? [];
      expect(classes).toContain("cds--stack-horizontal");
      expect(classes).toContain(ROW_CLASS);
      expect(html.endsWith("</div></div>")).toBe(true);
    }
  });

  it("centres the id on the copy control's height through the package stylesheet", () => {
    // The 40px control and one line of code text share the row; Carbon's grid
    // stretches each cell and leaves the text at the top without this rule.
    const rule = new RegExp(`\\.${ROW_CLASS}\\s*\\{[^}]*align-items:\\s*center;?[^}]*\\}`);
    expect(STYLESHEET).toMatch(rule);
  });

  it("puts the id, then the copy control, then the link in the one row", () => {
    const html = render({
      config: {
        label: "audit record id",
        route: { auditConsoleBaseUrl: "https://console.example.com" },
        behaviour: { mode: "elided" },
      },
    });
    const id = html.indexOf('data-cf="diagnostic-identifier"');
    const copy = html.indexOf('data-cf="diagnostic-copy"');
    const link = html.indexOf('data-cf="diagnostic-audit-link"');
    expect(id).toBeGreaterThan(-1);
    expect(copy, html).toBeGreaterThan(id);
    expect(link, html).toBeGreaterThan(copy);
  });
});

describe("the audit-console side of the seam", () => {
  it("adds the record's link, built and validated by auditRecordUrl", () => {
    const html = render({
      config: {
        label: "correlation id",
        route: { auditConsoleBaseUrl: "https://console.example.com" },
        behaviour: { mode: "elided" },
      },
    });
    expect(html).toContain('data-cf="diagnostic-audit-link"');
    expect(html).toContain(`href="https://console.example.com/audit/${CORRELATION_ID}"`);
    expect(html).toContain(ELIDED);
    expect(html).toContain('data-cf="diagnostic-copy"');
  });

  it("refuses an untrusted base DURING THE RENDER, because the base is the trust boundary", () => {
    // The check is auditRecordUrl's, reused rather than re-implemented.
    expect(() =>
      render({
        config: {
          label: "correlation id",
          route: { auditConsoleBaseUrl: "http://evil.example.com" },
          behaviour: { mode: "elided" },
        },
      }),
    ).toThrow(DesignSystemRefusal);
  });

  it("refuses a route that is not an object with a string base, citing AUD-12", () => {
    for (const route of [null, {}, { auditConsoleBaseUrl: 42 }, "https://console.example.com"]) {
      expect(() =>
        render({ config: { ...ELIDED_CONFIG, route: route as never } }),
      ).toThrow(DesignSystemRefusal);
    }
    expect(() =>
      render({ config: { ...ELIDED_CONFIG, route: {} as never } }),
    ).toThrow(/AUD-12/);
  });

  it("shows the identifier alone when there is no console yet — never nothing", () => {
    const html = render();
    expect(html).toContain('data-cf="diagnostic-identifier"');
    expect(html).toContain('data-cf="diagnostic-copy"');
    expect(html).not.toContain('data-cf="diagnostic-audit-link"');
  });
});

/** DELIBERATELY NEVER CALLED: each `@ts-expect-error` is the assertion (`tsconfig.test.json`). */
function compileTimeRefusals(): void {
  // @ts-expect-error the diagnostic surface takes the whole value and the seam, both required
  renderToStaticMarkup(<DiagnosticIdentifier />);
  // @ts-expect-error the seam is not optional: label, route and behaviour live there
  renderToStaticMarkup(<DiagnosticIdentifier value="cor_1" />);
  // @ts-expect-error behaviour is one of the seam's three concerns, so it is required
  renderToStaticMarkup(<DiagnosticIdentifier value="cor_1" config={{ label: "correlation id" }} />);
  // @ts-expect-error style is the escape hatch by its own name
  renderToStaticMarkup(<DiagnosticIdentifier value="cor_1" config={ELIDED_CONFIG} style={{ marginTop: 13 }} />);
}

describe("refusing a config that cannot carry the exception's shape", () => {
  describe("at compile time", () => {
    it("holds its assertions in code the type checker reads and the runner never runs", () => {
      expect(compileTimeRefusals).toBeInstanceOf(Function);
      expect(compileTimeRefusals.length).toBe(0);
    });
  });

  describe("at runtime, where the config came out of an app's configuration seam", () => {
    const smuggle = (props: unknown): (() => string) => () =>
      renderToStaticMarkup(<DiagnosticIdentifier {...(props as DiagnosticIdentifierProps)} />);

    it("refuses a blank value, because an id that cannot be quoted is not diagnostic", () => {
      for (const value of ["", "   "]) {
        expect(smuggle({ value, config: ELIDED_CONFIG })).toThrow(DesignSystemRefusal);
      }
    });

    it("refuses a blank label, because the control would then have no static name", () => {
      for (const label of ["", "   "]) {
        expect(
          smuggle({ value: CORRELATION_ID, config: { label, behaviour: { mode: "elided" } } }),
        ).toThrow(DesignSystemRefusal);
      }
    });

    it("refuses a display mode that is not one of the two", () => {
      for (const mode of ["truncated", "", undefined, 7]) {
        expect(
          smuggle({ value: CORRELATION_ID, config: { label: "correlation id", behaviour: { mode } } }),
        ).toThrow(DesignSystemRefusal);
      }
    });

    it("refuses an edge that is not a whole number of characters a side", () => {
      for (const edge of ["10", 0, -1, 1.5, Number.NaN]) {
        expect(
          smuggle({
            value: CORRELATION_ID,
            config: { label: "correlation id", behaviour: { mode: "elided", edge } },
          }),
        ).toThrow(DesignSystemRefusal);
      }
    });

    it("refuses the escape hatches, like every other component here", () => {
      for (const hatch of ["style", "className"] as const) {
        expect(
          smuggle({ value: CORRELATION_ID, config: ELIDED_CONFIG, [hatch]: "x" }),
        ).toThrow(DesignSystemRefusal);
      }
    });

    it("admits a valid config, so the refusals above are not blanket", () => {
      expect(smuggle({ value: CORRELATION_ID, config: ELIDED_CONFIG })).not.toThrow();
      expect(
        smuggle({ value: CORRELATION_ID, config: { label: "audit record id", behaviour: { mode: "full" } } }),
      ).not.toThrow();
    });
  });
});
