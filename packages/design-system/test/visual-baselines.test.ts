/**
 * The committed baselines against the story set and theme axis, browser-free so
 * `pnpm test` never skips it. `design-system-runsheet.md` stage 7.
 *
 * 1. Each set is closed: one baseline per baselined story per theme, no
 *    orphans. The shipped stories (`src/stories/`) have theirs in
 *    `baselines/`, the directory the package ships, in every theme of
 *    `BASELINE_THEMES`; the example page stories (`src/*.stories.tsx`) have
 *    theirs in `test/visual/__screenshots__/`, in the configured themes. Ids
 *    come from Storybook's own `toId(storyNameFromExport(...))`, not a second
 *    slugifier. A story tagged `NO_BASELINE_TAG` has none, and a PNG under its
 *    id is an orphan.
 * 2. A tagged story earns its tag: in the same plain frame, it renders markup
 *    equal to a story that keeps its baselines, so that story's pixels are its
 *    pixels. A delegator that stops handing its state to `ScreenState`, or
 *    wraps it, fails here and takes its baselines back.
 * 3. The themes differ: no story's baselines may be byte-identical across themes,
 *    which catches a dead theme axis a completeness check cannot. No allowlist.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FunctionComponent } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { storyNameFromExport, toId } from "storybook/internal/csf";
import { describe, expect, it } from "vitest";

import { designSystemConfig } from "../src/config.js";
import { BASELINE_THEMES, NO_BASELINE_TAG } from "../src/stories/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, "..");

const SETS = [
  {
    name: "the shipped stories",
    sourceDir: join(packageDir, "src", "stories"),
    screenshotsDir: join(packageDir, "baselines"),
    themes: BASELINE_THEMES,
  },
  {
    name: "the example page stories",
    sourceDir: join(packageDir, "src"),
    screenshotsDir: join(here, "visual", "__screenshots__"),
    themes: designSystemConfig.themes,
  },
] as const;

/** The annotations that change a story's frame or its markup beyond `component(args)`. */
const FRAME_KEYS = ["render", "play", "decorators", "parameters", "loaders", "beforeEach"] as const;

type Annotations = {
  title?: unknown;
  component?: unknown;
  args?: Record<string, unknown>;
  tags?: string[];
} & Partial<Record<(typeof FRAME_KEYS)[number], unknown>>;

interface SourceStory {
  id: string;
  /** The meta's tags and the story's, as Storybook combines them into `index.json`. */
  tags: readonly string[];
  meta: Annotations;
  story: Annotations;
}

function committedBaselines(screenshotsDir: string): string[] {
  return readdirSync(screenshotsDir)
    .filter((name) => name.endsWith(".png"))
    .sort();
}

/** The stories, keyed by the expression Storybook uses to key `storybook-static/index.json`. */
async function storiesFromSource(sourceDir: string): Promise<SourceStory[]> {
  const files = readdirSync(sourceDir)
    .filter((file) => file.endsWith(".stories.tsx"))
    .sort();

  const stories: SourceStory[] = [];
  for (const file of files) {
    const module_ = (await import(join(sourceDir, file))) as Record<string, unknown>;
    const meta = module_["default"] as Annotations | undefined;
    if (meta === undefined || typeof meta.title !== "string" || meta.title === "") {
      throw new Error(`${file} has no default export carrying a non-empty \`title\``);
    }
    for (const [name, value] of Object.entries(module_)) {
      if (name === "default") continue;
      const story = value as Annotations;
      stories.push({
        id: toId(meta.title, storyNameFromExport(name)),
        tags: [...(meta.tags ?? []), ...(story.tags ?? [])],
        meta,
        story,
      });
    }
  }
  return stories.sort((a, b) => a.id.localeCompare(b.id));
}

const baselined = (story: SourceStory): boolean => !story.tags.includes(NO_BASELINE_TAG);

/** The story is `component(args)` inside the preview's one decorator, with nothing of its own. */
const plainFrame = ({ meta, story }: SourceStory): boolean =>
  FRAME_KEYS.every((key) => meta[key] === undefined && story[key] === undefined);

const markupOf = ({ meta, story }: SourceStory): string =>
  renderToStaticMarkup(
    createElement(meta.component as FunctionComponent<Record<string, unknown>>, { ...meta.args, ...story.args }),
  );

describe("the baseline themes", () => {
  it("cover g10 and g100 for an adopter, and every theme this package configures", () => {
    expect(BASELINE_THEMES).toEqual(expect.arrayContaining(["g10", "g100", "white"]));
    expect(BASELINE_THEMES).toEqual(expect.arrayContaining([...designSystemConfig.themes]));
  });
});

for (const set of SETS) {
  describe(`the committed baselines of ${set.name}`, () => {
    it("found stories and baselines at all, so the comparisons below are not vacuous", async () => {
      expect((await storiesFromSource(set.sourceDir)).filter(baselined).length).toBeGreaterThan(0);
      expect(committedBaselines(set.screenshotsDir).length).toBeGreaterThan(0);
    });

    it("is exactly the baselined story set, in every theme — no gap and no orphan", async () => {
      const expected = (await storiesFromSource(set.sourceDir))
        .filter(baselined)
        .flatMap(({ id }) => set.themes.map((theme) => `${id}--${theme}.png`))
        .sort();
      expect(committedBaselines(set.screenshotsDir)).toEqual(expected);
    });

    it(`renders each story tagged ${NO_BASELINE_TAG} as the markup of a baselined story, in the same plain frame`, async () => {
      const stories = await storiesFromSource(set.sourceDir);
      const kept = stories.filter((story) => baselined(story) && plainFrame(story)).map(markupOf);
      const twinless = stories
        .filter((story) => !baselined(story))
        .filter((story) => !plainFrame(story) || !kept.includes(markupOf(story)))
        .map(({ id }) => id);
      // Named, so the failure says which story lost its twin.
      expect(twinless).toEqual([]);
    });

    it("has the themes DIFFER for every story — the dead-theme-axis guard", async () => {
      const identical: string[] = [];
      for (const { id } of (await storiesFromSource(set.sourceDir)).filter(baselined)) {
        const pictures = set.themes.map((theme) => ({
          theme,
          bytes: readFileSync(join(set.screenshotsDir, `${id}--${theme}.png`)),
        }));
        pictures.forEach((one, i) => {
          for (const other of pictures.slice(i + 1)) {
            if (one.bytes.equals(other.bytes)) identical.push(`${id} (${one.theme} = ${other.theme})`);
          }
        });
      }
      // Named, not counted, so the failure says which stories.
      expect(identical).toEqual([]);
    });
  });
}
