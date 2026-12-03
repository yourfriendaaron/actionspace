/**
 * The React-free half of the theme seam: Carbon's theme tokens, the
 * `DesignSystemConfig` type, its validation and the light and dark pair it
 * gives every surface (`themePair`). Split from `theme.tsx` so the
 * edges run one way (`theme.tsx` → `config.ts` → here) instead of forming the
 * cycle `ARCH-01` forbids, and so tests and build config can import it without React.
 */

import { DesignSystemRefusal } from "./refusals.js";

/** Carbon v11's theme tokens: `white`/`g10` light, `g90`/`g100` dark. */
export const CARBON_THEMES = ["white", "g10", "g90", "g100"] as const;

export type CarbonTheme = (typeof CARBON_THEMES)[number];

/**
 * One adopter's live themes and its default. `productTheme` must be in `themes`,
 * or it is a default the switch cannot leave (`DSN-03`).
 */
export interface DesignSystemConfig {
  /** The themes that are live, in the order they are offered. Non-empty. */
  themes: readonly CarbonTheme[];
  /**
   * The theme a provider given no `theme` renders in, and the light or dark
   * theme of the pair when it is of that kind (`themePair`). In `themes`.
   */
  productTheme: CarbonTheme;
}

const LIGHT_THEMES: readonly CarbonTheme[] = ["white", "g10"];
const DARK_THEMES: readonly CarbonTheme[] = ["g90", "g100"];

/**
 * The light and the dark theme every surface renders in, by the viewer's
 * choice (`theme-choice.tsx`). Each is `productTheme` when it is of that kind,
 * else the first of that kind in `themes`, else Carbon's `white` or `g100`, so
 * a configuration that lists one kind still serves both.
 */
export function themePair(config: DesignSystemConfig): { light: CarbonTheme; dark: CarbonTheme } {
  const pick = (kind: readonly CarbonTheme[], fallback: CarbonTheme): CarbonTheme =>
    kind.includes(config.productTheme) ? config.productTheme : (config.themes.find((theme) => kind.includes(theme)) ?? fallback);
  return { light: pick(LIGHT_THEMES, "white"), dark: pick(DARK_THEMES, "g100") };
}

/**
 * Resolve one of Carbon v11's theme tokens, or refuse. Exported for the
 * provider's `theme` prop, which sits outside the config the rest of this
 * module validates.
 */
export function requireTheme(prop: string, value: unknown): CarbonTheme {
  if (!(CARBON_THEMES as readonly unknown[]).includes(value)) {
    throw new DesignSystemRefusal(
      `<DesignSystemProvider ${prop}={…}> takes one of ${CARBON_THEMES.join(", ")}. ` +
        `Received ${JSON.stringify(value)}. DSN-03: this package owns the theme, ` +
        `and a value that is not a Carbon v11 theme token resolves no --cds-* ` +
        `custom property at all.`,
    );
  }
  return value as CarbonTheme;
}

/**
 * Refuse a config that cannot be a theme switch: empty `themes`, an unknown or
 * duplicate token, or a `productTheme` outside `themes`. Config from JSON arrives untyped.
 */
export function validateDesignSystemConfig(config: DesignSystemConfig): DesignSystemConfig {
  const candidate = config as Partial<DesignSystemConfig> | undefined;
  const themes = candidate?.themes;

  if (!Array.isArray(themes) || themes.length === 0) {
    throw new DesignSystemRefusal(
      `<DesignSystemProvider config.themes={…}> requires a non-empty list of ` +
        `Carbon v11 theme tokens. Received ${JSON.stringify(themes)}. DSN-03: the ` +
        `package owns the theme, and the provider is the switch every screen ` +
        `renders inside.`,
    );
  }

  const seen = new Set<CarbonTheme>();
  for (const theme of themes) {
    const resolved = requireTheme("config.themes[]", theme);
    if (seen.has(resolved)) {
      throw new DesignSystemRefusal(
        `<DesignSystemProvider config.themes={…}> lists ${JSON.stringify(resolved)} ` +
          `twice. Received ${JSON.stringify(themes)}. DSN-03: a theme listed twice is ` +
          `a switch entry a reader cannot tell from its twin.`,
      );
    }
    seen.add(resolved);
  }

  const product = requireTheme("config.productTheme", candidate?.productTheme);
  if (!seen.has(product)) {
    throw new DesignSystemRefusal(
      `<DesignSystemProvider config.productTheme={…}> takes a theme that is in ` +
        `config.themes. Received ${JSON.stringify(product)} against ` +
        `${JSON.stringify(themes)}. DSN-03: a product theme outside the list is a ` +
        `default the switch can never reach.`,
    );
  }

  return config;
}
