/**
 * `@yourfriendaaron/design-system/stories/location`: where the installed
 * package keeps its stories and their baselines, for an adopter's Storybook
 * `main.ts` and its browser-free gate tests. Node only: it reads its own
 * `import.meta.url`, so a browser bundle never imports it.
 *
 * The stories are compiled CSF (`*.stories.js`) beside this file, so Storybook
 * indexes them and a vitest run imports them without a TypeScript or Sass
 * step. The baselines are the package's own `baselines/`, one PNG per story
 * per theme in `BASELINE_THEMES`, named `<story id>--<theme>.png` and rendered
 * in the pinned Playwright image. A story tagged `NO_BASELINE_TAG` (`./stories`)
 * has none: it renders the same markup as a story that has them.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The directory holding the shipped `*.stories.js` files. */
export const storiesDirectory: string = dirname(fileURLToPath(import.meta.url));

/** The shipped stories as one Storybook `stories` entry: `stories: [...yours, shippedStories]`. */
export const shippedStories: { readonly directory: string; readonly files: string } = {
  directory: storiesDirectory,
  files: "*.stories.js",
};

/** The directory holding the shipped baselines, `<story id>--<theme>.png`. */
export const baselinesDirectory: string = join(storiesDirectory, "..", "..", "baselines");
