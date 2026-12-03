/**
 * scripts/visual-stories.mjs, which stories CI's visual step runs for a
 * change, over a module graph in `preview-stats.json`'s shape and a story
 * index in `index.json`'s: a file stories read selects those stories and
 * their dependants only; a file the build did not read outside the design
 * system selects none; a file the frame reads, a design-system file outside
 * the graph, a file the visual specs import and a toolchain file select all.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TOOL = fileURLToPath(new URL("../../../../scripts/visual-stories.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
let dir = "";

/** Who imports whom, as the build reports it: module name to its importers. */
const GRAPH: Record<string, string[]> = {
  "./.storybook/preview.tsx": [],
  "./src/theme.tsx": ["./.storybook/preview.tsx", "./src/stat-tile.tsx"],
  "./src/stat-tile.tsx": ["./src/stories/StatTile.stories.tsx", "./src/dashboard.tsx"],
  "./src/dashboard.tsx": ["./src/stories/Dashboard.stories.tsx"],
  "./src/toast.tsx": ["./src/stories/Toast.stories.tsx"],
  // A story reads it too, so only the specs' import of it can select all.
  "./src/layout.ts": ["./src/stories/Toast.stories.tsx"],
  "./../capability/src/page.ts": ["./src/DashboardPage.stories.tsx"],
  "./src/stories/StatTile.stories.tsx": ["/virtual:/@storybook/builder-vite/storybook-stories.js"],
  "./src/stories/Dashboard.stories.tsx": ["/virtual:/@storybook/builder-vite/storybook-stories.js"],
  "./src/stories/Toast.stories.tsx": ["/virtual:/@storybook/builder-vite/storybook-stories.js"],
  "./src/DashboardPage.stories.tsx": ["/virtual:/@storybook/builder-vite/storybook-stories.js"],
};
const STORIES: Record<string, string[]> = {
  "./src/stories/StatTile.stories.tsx": ["metrics-stattile--loading", "metrics-stattile--worse"],
  "./src/stories/Dashboard.stories.tsx": ["metrics-dashboard--ready"],
  "./src/stories/Toast.stories.tsx": ["feedback-toast--success"],
  "./src/DashboardPage.stories.tsx": ["metrics-dashboardpage--overview"],
};

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "visual-stories-")));
  writeFileSync(
    join(dir, "stats.json"),
    JSON.stringify({ modules: Object.entries(GRAPH).map(([name, by]) => ({ id: name, name, reasons: by.map((moduleName) => ({ moduleName })) })) }),
  );
  const entries = Object.fromEntries(
    Object.entries(STORIES).flatMap(([importPath, ids]) => ids.map((id) => [id, { id, type: "story", importPath }])),
  );
  writeFileSync(join(dir, "index.json"), JSON.stringify({ v: 5, entries }));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The script's answer for `changed`, one id per element, `["all"]` for every story. */
function select(...changed: string[]): string[] {
  const result = spawnSync("node", [TOOL, join(dir, "stats.json"), join(dir, "index.json")], {
    cwd: ROOT,
    input: changed.map((file) => `${file}\n`).join(""),
    encoding: "utf8",
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return result.stdout.split("\n").filter((line) => line !== "");
}

describe("visual-stories", () => {
  it("selects the stories that read a changed component and the ones that read those, and no other", () => {
    expect(select("packages/design-system/src/stat-tile.tsx")).toEqual([
      "metrics-dashboard--ready",
      "metrics-stattile--loading",
      "metrics-stattile--worse",
    ]);
    expect(select("packages/design-system/src/stories/Toast.stories.tsx")).toEqual(["feedback-toast--success"]);
    expect(select("packages/capability/src/page.ts")).toEqual(["metrics-dashboardpage--overview"]);
  });

  it("selects no story for files the build did not read outside the design system", () => {
    expect(select("packages/kernel/src/index.ts", "contracts/design.md", "AGENTS.md")).toEqual([]);
  });

  it.each([
    ["a file the frame reads", "packages/design-system/src/theme.tsx"],
    ["a design-system file the build did not read", "packages/design-system/src/_tokens.scss"],
    ["a file the visual specs import", "packages/design-system/src/layout.ts"],
    ["a toolchain file", "pnpm-lock.yaml"],
  ])("selects every story for %s", (_, file) => {
    expect(select("packages/design-system/src/toast.tsx", file)).toEqual(["all"]);
  });
});
