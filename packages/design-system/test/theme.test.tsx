/**
 * The theme configuration seam: the worked pair, the provider's defaulting, the
 * refusals (config arrives with types off), and a second configuration rendering
 * through the same provider with no code change.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { designSystemConfig } from "../src/config.js";
import { DesignSystemProvider } from "../src/theme.js";
import { themePair, validateDesignSystemConfig } from "../src/theme-config.js";
import type { CarbonTheme, DesignSystemConfig } from "../src/theme-config.js";
import { DesignSystemRefusal } from "../src/refusals.js";

const render = (element: Parameters<typeof renderToStaticMarkup>[0]): string =>
  renderToStaticMarkup(element);

/** A configuration that is not this package's worked one. */
const ALTERNATE: DesignSystemConfig = { themes: ["g90", "g100"], productTheme: "g90" };

describe("the worked configuration is the Stage-0 pair", () => {
  it("is white + g100, with white as the product theme", () => {
    // `GUIDE.md` §Design decisions records these answers.
    expect(designSystemConfig).toEqual({ themes: ["white", "g100"], productTheme: "white" });
  });
});

describe("the provider defaults to the configured product theme", () => {
  it("renders the product theme when no theme is given", () => {
    const html = render(<DesignSystemProvider>content</DesignSystemProvider>);
    expect(html).toContain("cds--white");
    expect(html).toContain("as-ds-root");
  });

  it("renders the theme it is handed, which is the switch the toolbar drives", () => {
    expect(render(<DesignSystemProvider theme="g100">content</DesignSystemProvider>)).toContain(
      "cds--g100",
    );
  });
});

describe("a configuration that cannot be a switch is refused", () => {
  const refused = (config: unknown, field: string): void => {
    let caught: unknown;
    try {
      validateDesignSystemConfig(config as DesignSystemConfig);
    } catch (error) {
      caught = error;
    }
    expect(caught, field).toBeInstanceOf(DesignSystemRefusal);
    expect((caught as Error).message).toContain(field);
  };

  it("refuses an empty theme list", () => {
    refused({ themes: [], productTheme: "white" }, "config.themes");
  });

  it("refuses a duplicate theme", () => {
    refused({ themes: ["white", "white"], productTheme: "white" }, "config.themes");
  });

  it("refuses a product theme that is not in the list", () => {
    refused({ themes: ["white", "g100"], productTheme: "g90" }, "config.productTheme");
  });

  it("refuses a token that is not a Carbon v11 theme", () => {
    refused({ themes: ["white", "midnight"], productTheme: "white" }, "config.themes[]");
    refused({ themes: ["white"], productTheme: "midnight" }, "config.productTheme");
  });

  it("admits a valid configuration, so the refusals above are not blanket", () => {
    expect(() => validateDesignSystemConfig(designSystemConfig)).not.toThrow();
    expect(() => validateDesignSystemConfig(ALTERNATE)).not.toThrow();
  });
});

describe("a theme prop that is not a Carbon v11 token is refused", () => {
  const refused = (theme: unknown): void => {
    let caught: unknown;
    try {
      render(<DesignSystemProvider theme={theme as CarbonTheme}>content</DesignSystemProvider>);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DesignSystemRefusal);
    expect((caught as Error).message).toContain("theme");
  };

  it("refuses an unknown token rather than rendering unthemed", () => {
    // A theme can arrive from a switch or JSON, where the type is erased.
    refused("midnight");
    refused("G100");
  });

  it("refuses a non-string, since only `undefined` takes the configured default", () => {
    refused(null);
    refused(7);
  });

  it("admits every configured token, so the refusal above is not blanket", () => {
    for (const theme of designSystemConfig.themes) {
      expect(render(<DesignSystemProvider theme={theme}>content</DesignSystemProvider>)).toContain(
        `cds--${theme}`,
      );
    }
  });
});

describe("a second configuration renders without a code change", () => {
  it("constructs and renders a different pair through the same provider", () => {
    // An adopter replaces `src/config.ts` and nothing else.
    const html = render(
      <DesignSystemProvider config={ALTERNATE}>content</DesignSystemProvider>,
    );
    expect(html).toContain("cds--g90");
    expect(html).not.toContain("cds--white");
  });

  it("defaults to the alternate product theme, and still takes an explicit theme", () => {
    const defaulted = render(<DesignSystemProvider config={ALTERNATE}>content</DesignSystemProvider>);
    expect(defaulted).toContain("as-ds-root");
    expect(defaulted).toContain("cds--g90");

    const explicit = render(
      <DesignSystemProvider config={ALTERNATE} theme="g100">
        content
      </DesignSystemProvider>,
    );
    expect(explicit).toContain("cds--g100");
  });
});

describe("every configuration serves a light and a dark theme", () => {
  it("takes white and g100 from the worked configuration", () => {
    expect(themePair(designSystemConfig)).toEqual({ light: "white", dark: "g100" });
  });

  it("takes the product theme for its kind, the first listed of the other kind, and Carbon's white or g100 for a kind not listed", () => {
    expect(themePair({ themes: ["g10", "white", "g90", "g100"], productTheme: "white" })).toEqual({ light: "white", dark: "g90" });
    expect(themePair({ themes: ["g10", "g100"], productTheme: "g100" })).toEqual({ light: "g10", dark: "g100" });
    expect(themePair(ALTERNATE)).toEqual({ light: "white", dark: "g90" });
    expect(themePair({ themes: ["g10"], productTheme: "g10" })).toEqual({ light: "g10", dark: "g100" });
  });
});
