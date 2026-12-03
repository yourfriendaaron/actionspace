/**
 * The worked theme configuration, and an adopter's first edit: the provider,
 * the Storybook toolbar and the visual baseline matrix all read it. The
 * mechanism is `theme-config.ts`; `GUIDE.md` §Design decisions records the choice.
 */

import type { DesignSystemConfig } from "./theme-config.js";

export const designSystemConfig: DesignSystemConfig = {
  themes: ["white", "g100"],
  productTheme: "white",
};
