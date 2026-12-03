/**
 * The workbench's global frame.
 *
 * - Theme is a toolbar global, not a story arg: Carbon carries it as a class on a
 *   root container, not a component prop.
 * - The toolbar reads `BASELINE_THEMES`, the axis the shipped stories'
 *   baselines are rendered in: this package's configured pair and `g10`.
 * - The charts and calendar stylesheets are imported after the stylesheet, as a screen that
 *   draws a chart or a calendar takes them, so the shipped stories import no stylesheet and an
 *   adopter's test runner imports them with no Sass step.
 * - The decorator is the shipped `DesignSystemProvider`, so there is no second
 *   theme mechanism to disagree with it. It is imported from its own module,
 *   not the package's barrel, so the build's module graph names only what the
 *   frame reads and CI's visual step can tell a story's files from the frame's.
 * - No density global: density is a component `size` prop (`DSN-12`), so it
 *   belongs in a story's args.
 */

import type { Decorator, Preview } from "@storybook/react-vite";

// Imported the way a consuming app does, so a broken `exports` map fails here.
import "../styles.scss";
import "../charts.scss";
import "../calendar.scss";
import { designSystemConfig } from "../src/config.js";
import { BASELINE_THEMES } from "../src/stories/index.js";
import { DesignSystemProvider } from "../src/theme.js";
import type { CarbonTheme } from "../src/theme-config.js";

const THEME_TITLES: Record<CarbonTheme, string> = {
  white: "White",
  g10: "g10 (light)",
  g90: "g90 (dark)",
  g100: "g100 (dark)",
};

const withDesignSystem: Decorator = (Story, context) => {
  const theme = (context.globals["theme"] ?? designSystemConfig.productTheme) as CarbonTheme;
  return (
    <DesignSystemProvider theme={theme}>
      <Story />
    </DesignSystemProvider>
  );
};

const preview: Preview = {
  decorators: [withDesignSystem],
  // Fullscreen so the theme root's background covers the canvas; a padded layout
  // leaves Storybook's white canvas as a border around dark renders.
  parameters: {
    layout: "fullscreen",
    // A violation fails rather than warns (`guides/enforcement.md`).
    a11y: { test: "error" },
  },
  initialGlobals: { theme: designSystemConfig.productTheme },
  globalTypes: {
    theme: {
      name: "Theme",
      description: "Carbon theme, from the themes the baselines are rendered in",
      toolbar: {
        icon: "contrast",
        items: BASELINE_THEMES.map((theme) => ({
          value: theme,
          title: THEME_TITLES[theme],
        })),
        dynamicTitle: true,
      },
    },
  },
};

export default preview;
