/**
 * The escape-hatch refusal (`DSN-01`) over every exported component, checked at
 * compile time (`@ts-expect-error`, evaluated by `tsconfig.test.json`, not vitest)
 * and at runtime (types are erased on a spread). Each runtime refusal is paired
 * with a positive case. The battery derives its subjects from the package
 * exports, so a new component without the guard fails here.
 */

import { renderToStaticMarkup } from "react-dom/server";
import type { FunctionComponent, ReactNode } from "react";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import * as designSystem from "../src/index.js";
import { AgentDisclosure, AgentLabel } from "../src/disclosure.js";
import { DesignSystemProvider } from "../src/theme.js";
import { DiagnosticIdentifier } from "../src/diagnostic-identifier.js";
import { ScreenState } from "../src/states.js";
import { DesignSystemRefusal, oneOf, refuseEscapeHatches } from "../src/refusals.js";
import { MINIMAL_PROPS, RENDERED_WITHIN } from "../src/stories/index.js";

const render = (element: Parameters<typeof renderToStaticMarkup>[0]): string =>
  renderToStaticMarkup(element);


/**
 * DELIBERATELY NEVER CALLED: each `@ts-expect-error` is the assertion. Invoked,
 * the runtime guard would throw on every line and test the wrong layer.
 */
function compileTimeRefusals(): void {
  // @ts-expect-error style is the escape hatch by its own name
  render(<AgentLabel style={{ marginTop: 13 }} />);
  // @ts-expect-error a class name reaches inside from a stylesheet we do not control
  render(<AgentLabel className="tight" />);
  // @ts-expect-error `class` is the same hole spelled the DOM's way
  render(<ScreenState state={{ kind: "loading" }} class="tight" />);
  // @ts-expect-error and the css-in-js spellings are the same hole again
  render(<ScreenState state={{ kind: "loading" }} sx={{ gap: 13 }} />);
  // @ts-expect-error the theme root is not a hole either
  render(<DesignSystemProvider style={{ marginTop: 13 }}>content</DesignSystemProvider>);
  // @ts-expect-error the disclosure's correlation id is not optional: DSN-13's audit record
  render(<AgentDisclosure decision="d" reason="r" />);
  // @ts-expect-error an error state cannot be constructed without its id: DSN-09
  render(<ScreenState state={{ kind: "error" }} />);
  // @ts-expect-error the diagnostic surface's seam is required, not optional
  render(<DiagnosticIdentifier value="cor_1" />);
}

describe("the refusal is checked where it can fail", () => {
  describe("at compile time", () => {
    it("holds its assertions in code the type checker reads and the runner never runs", () => {
      expect(compileTimeRefusals).toBeInstanceOf(Function);
      expect(compileTimeRefusals.length).toBe(0);
    });
  });

  describe("at runtime, where the props came through a spread the checker never saw", () => {
    it("refuses each hatch by name", () => {
      for (const hatch of ["style", "className", "class", "css", "sx"]) {
        expect(() => refuseEscapeHatches("Probe", { [hatch]: "x" })).toThrow(DesignSystemRefusal);
      }
    });

    it("passes props that are not hatches, so the guard is not blanket", () => {
      expect(() => refuseEscapeHatches("Probe", { text: "AI", decision: "d" })).not.toThrow();
      expect(() => refuseEscapeHatches("Probe", {})).not.toThrow();
    });

    it("says which component refused and why, not just that something did", () => {
      let message = "";
      try {
        refuseEscapeHatches("AgentLabel", { style: {} });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("AgentLabel");
      expect(message).toContain("style");
      expect(message).toContain("DSN-01");
    });
  });

  describe("oneOf, the closed-set refusal ScreenState uses", () => {
    it("returns a member of the set", () => {
      expect(oneOf("Probe", "kind", ["a", "b"] as const, "b")).toBe("b");
    });

    it("refuses anything else, including the near misses", () => {
      for (const bad of ["c", "", " a", 0, null, undefined, {}]) {
        expect(() => oneOf("Probe", "kind", ["a", "b"] as const, bad)).toThrow(DesignSystemRefusal);
      }
    });
  });
});

/**
 * The battery's subjects are the package's shipped `MINIMAL_PROPS` and
 * `RENDERED_WITHIN` (`./stories`), the same table an adopter's battery reads,
 * so an export without its minimal props fails here before it ships.
 */
const MINIMAL: Readonly<Record<string, Readonly<Record<string, unknown>>>> = MINIMAL_PROPS;
const WITHIN: Readonly<Record<string, FunctionComponent<{ children?: ReactNode }> | undefined>> = RENDERED_WITHIN;

function element(name: string, Component: FunctionComponent<Record<string, unknown>>, props: Record<string, unknown>) {
  const own = createElement(Component, props);
  const provider = WITHIN[name];
  return provider === undefined ? own : createElement(provider, null, own);
}

/**
 * `DesignSystemRefusal` is the only capitalised non-component export. The cast is
 * in `map`, not a filter predicate, because the inferred union includes that class.
 */
const exported: readonly [string, FunctionComponent<Record<string, unknown>>][] = (
  Object.entries(designSystem) as [string, unknown][]
)
  .filter(
    ([name, value]) =>
      typeof value === "function" && /^[A-Z]/.test(name) && name !== "DesignSystemRefusal",
  )
  .map(([name, value]) => [name, value as FunctionComponent<Record<string, unknown>>]);

describe("every exported component", () => {
  it("is the set the platform ships, and nothing has crept back", () => {
    // The theme root and the theme-choice root, the announcer and zone roots, and the gaps Carbon
    // does not ship; asserted exactly (DSN-14).
    expect(exported.map(([name]) => name).sort()).toEqual([
      "AgentDisclosure",
      "AgentLabel",
      "AgentProse",
      "AgentSurface",
      "AnnouncerProvider",
      "AppHeader",
      "ApprovalCard",
      "BarList",
      "Collapse",
      "Dashboard",
      "DesignSystemProvider",
      "DiagnosticIdentifier",
      "DiffView",
      "ExternalText",
      "FilterBar",
      "KeyNumberStrip",
      "MetricChart",
      "PageTemplate",
      "RecordModal",
      "RecordSidePanel",
      "ScreenState",
      "SettingsPage",
      "SideNavHeaderItems",
      "Sparkline",
      "StatTile",
      "StreamingReply",
      "ThemeChoiceProvider",
      "TitledTile",
      "Toast",
      "TokenInput",
      "ZoneProvider",
    ]);
  });

  it("goes through the battery below", () => {
    expect(Object.keys(MINIMAL).sort()).toEqual(exported.map(([name]) => name).sort());
  });

  for (const [name, Component] of exported) {
    describe(name, () => {
      const minimal = MINIMAL[name] as Record<string, unknown>;

      it("renders from its minimal valid props", () => {
        expect(() => render(element(name, Component, minimal))).not.toThrow();
      });

      it("refuses a style prop arriving by spread", () => {
        expect(() =>
          render(element(name, Component, { ...minimal, style: { marginTop: 13 } })),
        ).toThrow(DesignSystemRefusal);
      });

      it("refuses a class name arriving by spread", () => {
        expect(() => render(element(name, Component, { ...minimal, className: "tight" }))).toThrow(
          DesignSystemRefusal,
        );
      });

      it("writes no literal length and no custom property of its own", () => {
        // The output side: an inline style is where a hard-coded value would land.
        const html = render(element(name, Component, minimal));
        expect(html).not.toMatch(/style="/);
        expect(html).not.toMatch(/--cds-[a-z0-9-]+\s*:/);
      });
    });
  }
});
