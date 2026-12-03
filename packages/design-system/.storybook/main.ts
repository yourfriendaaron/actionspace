/**
 * Storybook, the workbench. `design-system-runsheet.md` stages 4 and 7.
 *
 * - Telemetry is off: this stack phones home to no one (`DSN-14`).
 *   `STORYBOOK_DISABLE_TELEMETRY=1` covers the boot event that fires before this
 *   file is read; every command that runs Storybook sets it.
 * - The stylesheet is imported in `preview.tsx` through the package `exports`, not
 *   `staticDirs`, so the real entry point is exercised.
 * - Stories live beside their components in `src/`.
 * - The a11y addon (`test: "error"` in `preview.tsx`) enforces the both-themes
 *   contrast check `DSN-09` and `DSN-13` turn on.
 */

import { defineMain } from "@storybook/react-vite/node";

export default defineMain({
  framework: "@storybook/react-vite",
  stories: ["../src/**/*.stories.tsx"],
  addons: ["@storybook/addon-a11y"],
  core: {
    disableTelemetry: true,
  },
});
