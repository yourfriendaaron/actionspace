/**
 * The theme root every screen renders inside. The vocabulary is
 * `theme-config.ts`; the worked answers are `config.ts`, which an adopter
 * replaces (`GUIDE.md` §Configuration).
 *
 * `GlobalTheme` provides the theme through context; `Theme` applies Carbon's
 * theme class to a real element so the `--cds-*` properties resolve; the
 * `as-ds-root` class (`styles.scss`) paints the themed background.
 */

import { GlobalTheme, Theme } from "@carbon/react";
import type { ReactNode } from "react";
import { designSystemConfig } from "./config.js";
import { refuseEscapeHatches } from "./refusals.js";
import { requireTheme, validateDesignSystemConfig } from "./theme-config.js";
import type { CarbonTheme, DesignSystemConfig } from "./theme-config.js";

export interface DesignSystemProviderProps {
  /** Defaults to the worked configuration in `config.ts`. */
  config?: DesignSystemConfig;
  /** Defaults to `config.productTheme`. */
  theme?: CarbonTheme;
  children: ReactNode;
}

/** The theme root; validates the config and the theme on every render, since a bad one fails silently. */
export function DesignSystemProvider(props: DesignSystemProviderProps): ReactNode {
  refuseEscapeHatches("DesignSystemProvider", props);

  const { config = designSystemConfig, theme, children } = props;
  validateDesignSystemConfig(config);
  // `undefined` alone takes the configured default: a theme from a switch or
  // JSON that is not a token would render no `--cds-*` properties at all.
  const resolved = theme === undefined ? config.productTheme : requireTheme("theme", theme);

  return (
    <GlobalTheme theme={resolved}>
      <Theme theme={resolved} className="as-ds-root">
        {children}
      </Theme>
    </GlobalTheme>
  );
}
