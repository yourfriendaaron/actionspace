/**
 * Every exported surface component has a shipped story file (derived from the
 * exports), and every story renders from its args. `design-system-runsheet.md`
 * stage 4. Shipped means under `src/stories/`, which compiles into the
 * `./stories` export an adopter's Storybook reads; the example page stories
 * beside the components stay in this repository.
 *
 * One direction only: `Density`, `Layout` and `FormFragment` demonstrate Carbon
 * compositions with no export (`DSN-12`, `DSN-14`); orphans are caught by
 * `visual-baselines.test.ts`. Whether a story looks right is stage 7's job.
 */

import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FunctionComponent } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import * as designSystem from "../src/index.js";

const sourceDir = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const shippedDir = join(sourceDir, "stories");

/**
 * `DesignSystemProvider` wraps every story via the preview decorator; `theme.test.tsx` covers it.
 * `ThemeChoiceProvider` renders it in the viewer's choice; `app-mount.test.tsx` covers it and
 * the `AppHeader` stories show the control that changes it.
 * `AnnouncerProvider` and `ZoneProvider` show nothing of their own: the `Toast` stories
 * render inside the first, and `focus-announce.test.tsx` and `zone.test.tsx` cover both.
 */
const NON_SURFACE_EXPORTS = new Set([
  "DesignSystemRefusal",
  "DesignSystemProvider",
  "ThemeChoiceProvider",
  "AnnouncerProvider",
  "ZoneProvider",
]);

const components = Object.entries(designSystem)
  .filter(([name, value]) => typeof value === "function" && /^[A-Z]/.test(name))
  .filter(([name]) => !NON_SURFACE_EXPORTS.has(name))
  .map(([name]) => name)
  .sort();

const storiesIn = (dir: string): string[] =>
  readdirSync(dir)
    .filter((file) => file.endsWith(".stories.tsx"))
    .map((file) => join(dir, file))
    .sort();

const shippedFiles = storiesIn(shippedDir);
const storyFiles = [...shippedFiles, ...storiesIn(sourceDir)];

/** The file name IS the claim about what it covers. */
const covered = shippedFiles.map((file) => basename(file, ".stories.tsx")).sort();

describe("every exported surface component has a shipped story file", () => {
  it("found components and story files at all, so the comparison is not vacuous", () => {
    expect(components.length).toBeGreaterThan(0);
    expect(shippedFiles.length).toBeGreaterThan(0);
  });

  it("covers the exported set — no component without shipped stories", () => {
    for (const name of components) {
      expect(covered).toContain(name);
    }
  });
});

describe("every story renders", () => {
  for (const file of storyFiles) {
    describe(basename(file), () => {
      it("has a default export naming its component, and at least one story", async () => {
        const module_ = (await import(file)) as Record<string, unknown>;
        const meta = module_["default"] as { component?: unknown } | undefined;
        expect(meta?.component).toBeTypeOf("function");

        const stories = Object.entries(module_).filter(([name]) => name !== "default");
        expect(stories.length).toBeGreaterThan(0);
      });

      it("renders each story from its own args without throwing", async () => {
        const module_ = (await import(file)) as Record<string, unknown>;
        const meta = module_["default"] as { component: FunctionComponent<Record<string, unknown>> };

        for (const [name, story] of Object.entries(module_)) {
          if (name === "default") continue;
          const { args = {}, render } = story as {
            args?: Record<string, unknown>;
            render?: () => Parameters<typeof renderToStaticMarkup>[0];
          };
          const element = render ? render() : createElement(meta.component, args);
          expect(() => renderToStaticMarkup(element), `${basename(file)} > ${name}`).not.toThrow();
        }
      });
    });
  }
});
