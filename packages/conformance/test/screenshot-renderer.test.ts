/**
 * `checkScreenshotRenderer`: a Playwright configuration whose suite compares
 * screenshots refuses to load outside the pinned renderer, and no screenshot
 * allowance in a file that compares is loose enough to absorb a real change.
 * The rake's shape (a native run) fails; the fixed shape passes at any
 * allowance up to the ceiling, none included; a suite that compares nothing is
 * not read; the kernel fixture's journeys and the design system's pixel check
 * pass, and `checkRepository`'s run over this repository's tree, which reads
 * every Playwright configuration under packages/, finds nothing.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readRepository, repositoryTree } from "../src/repository-tree.js";
import { checkScreenshotRenderer, screenshotRendererCheck } from "../src/screenshot-renderer.js";
import { expectCites } from "./corpus.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const config = (allowance: string, guard: boolean): string => `
import { defineConfig } from "@playwright/test";
${guard ? `if (process.env["WF_VISUAL_IMAGE"] === undefined) throw new Error("run it in the pinned renderer");` : ""}
export default defineConfig({
  testDir: ".",
  expect: { toHaveScreenshot: { animations: "disabled", ${allowance} threshold: 0.2 } },
});
`;

const spec = `
import { expect, test } from "@playwright/test";
test("home", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveScreenshot("home.png");
});
`;

const run = (files: Record<string, string>) => checkScreenshotRenderer({ files: new Map(Object.entries(files)) });

describe("checkScreenshotRenderer", () => {
  it("refuses the rake: a configuration that loads outside the pinned renderer", () => {
    const verdict = run({ "apps/desk/test/visual/playwright.config.ts": config("maxDiffPixels: 0,", false), "apps/desk/test/visual/home.spec.ts": spec });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((f) => f.kind)).toEqual(["renderer"]);
    for (const finding of verdict.findings) expectCites(finding.message, finding.kind, ["SEC-19"]);
    expect(verdict.report).toContain("WF_VISUAL_IMAGE");
  });

  it("passes the fixed shape: the renderer guard, with no allowance or one under the ceiling", () => {
    expect(run({ "apps/desk/test/visual/playwright.config.ts": config("maxDiffPixels: 0,", true), "apps/desk/test/visual/home.spec.ts": spec }).ok).toBe(true);
    expect(run({ "apps/desk/test/visual/playwright.config.ts": config("maxDiffPixels: 10,", true), "apps/desk/test/visual/home.spec.ts": spec }).ok).toBe(true);
    expect(run({ "apps/desk/test/visual/playwright.config.ts": config("", true), "apps/desk/test/visual/home.spec.ts": spec }).ok).toBe(true);
  });

  it("reads the guard through a constant the configuration reads the variable into", () => {
    const text = `
const RENDERER = process.env.WF_VISUAL_IMAGE;
if (RENDERER === undefined && process.env["SOAK"] !== "1") {
  throw new Error("pinned renderer");
}
export default { expect: { toHaveScreenshot: { maxDiffPixels: 4 } } };
`;
    expect(run({ "e2e/playwright.config.ts": text }).ok).toBe(true);
  });

  it("refuses a guard that reads the variable but does not throw", () => {
    const text = `
if (process.env["WF_VISUAL_IMAGE"] === undefined) console.warn("native");
export default { expect: { toHaveScreenshot: { maxDiffPixels: 4 } } };
`;
    expect(run({ "e2e/playwright.config.ts": text }).findings.map((f) => f.kind)).toEqual(["renderer"]);
  });

  it("reads a suite that compares through expectNoDrift, and passes it guarded", () => {
    const text = `
if (!process.env.WF_VISUAL_IMAGE) throw new Error("pinned renderer");
export default { testDir: "." };
`;
    const verdict = run({
      "e2e/playwright.config.ts": text,
      "e2e/screens.spec.ts": `import { expectNoDrift } from "@yourfriendaaron/design-system/drift";\nawait expectNoDrift(page, "home");\n`,
    });
    expect(verdict.ok).toBe(true);
    const unguarded = run({
      "e2e/playwright.config.ts": `export default { testDir: "." };`,
      "e2e/screens.spec.ts": `import { expectNoDrift } from "@yourfriendaaron/design-system/drift";\nawait expectNoDrift(page, "home");\n`,
    });
    expect(unguarded.findings.map((f) => f.kind)).toEqual(["renderer"]);
  });

  it("refuses a negative allowance, which is no count", () => {
    const verdict = run({ "e2e/playwright.config.ts": config("maxDiffPixels: -1,", true), "e2e/a.spec.ts": spec });
    expect(verdict.findings.map((f) => f.kind)).toEqual(["tolerance"]);
  });

  it("refuses an allowance loose enough to absorb a real change", () => {
    expect(run({ "e2e/playwright.config.ts": config("maxDiffPixelRatio: 0.02,", true), "e2e/a.spec.ts": spec }).findings.map((f) => f.kind)).toEqual(["tolerance"]);
    expect(run({ "e2e/playwright.config.ts": config("maxDiffPixels: 500,", true), "e2e/a.spec.ts": spec }).findings.map((f) => f.kind)).toEqual(["tolerance"]);
    expect(run({ "e2e/playwright.config.ts": config("maxDiffPixelRatio: 0.00005,", true), "e2e/a.spec.ts": spec }).ok).toBe(true);
  });

  it("refuses a shared options object loose enough to absorb a real change in a helper that compares", () => {
    const helper = `
export const NO_DRIFT_SCREENSHOT = Object.freeze({ animations: "disabled", maxDiffPixels: 400, threshold: 0.2 });
export async function expectNoDrift(page, name) { await expect(page).toHaveScreenshot(name, NO_DRIFT_SCREENSHOT); }
`;
    const verdict = run({ "packages/ui-kit/src/drift.ts": helper });
    expect(verdict.findings.map((f) => `${f.kind} ${f.file}`)).toEqual(["tolerance packages/ui-kit/src/drift.ts"]);
    expect(verdict.report).toContain("drift.ts:2");
  });

  it("does not read a configuration whose suite compares nothing", () => {
    const text = `export default { testDir: ".", use: { baseURL: "http://127.0.0.1:4000" } };`;
    expect(run({ "test/e2e/playwright.config.ts": text, "test/e2e/flow.spec.ts": `await expect(page.getByText("Saved")).toBeVisible();` }).ok).toBe(true);
  });

  it("passes the kernel fixture's journeys", () => {
    const dir = join(ROOT, "packages/kernel-fixture/journeys");
    const files = new Map<string, string>();
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const full = join(entry.parentPath, entry.name);
      if (full.includes("node_modules") || full.includes("test-results")) continue;
      files.set(relative(ROOT, full), readFileSync(full, "utf8"));
    }
    const verdict = checkScreenshotRenderer({ files });
    expect(verdict.report).toBe("screenshot-renderer: every screenshot is compared in the pinned renderer under the allowance ceiling");
  });

  it("passes the design system's pixel check and its drift helper", () => {
    const files = new Map<string, string>();
    for (const path of ["packages/design-system/test/visual/playwright.config.ts", "packages/design-system/src/drift.ts"]) {
      files.set(path, readFileSync(join(ROOT, path), "utf8"));
    }
    for (const entry of readdirSync(join(ROOT, "packages/design-system/test/visual"), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".spec.ts")) {
        const path = `packages/design-system/test/visual/${entry.name}`;
        files.set(path, readFileSync(join(ROOT, path), "utf8"));
      }
    }
    expect(checkScreenshotRenderer({ files }).report).toBe("screenshot-renderer: every screenshot is compared in the pinned renderer under the allowance ceiling");
  });

  it("runs in checkRepository over the configurations readRepository reads under apps/ and packages/", async () => {
    const repository = (tree: ReturnType<typeof repositoryTree>) => ({ tree, options: {}, apps: [], departures: undefined });
    const tree = readRepository(ROOT);
    for (const path of ["packages/kernel-fixture/journeys/playwright.config.ts", "packages/design-system/test/visual/playwright.config.ts", "packages/kernel-fixture/journeys/display.spec.ts", "packages/design-system/src/drift.ts"]) {
      expect(tree.files.has(path), path).toBe(true);
    }
    expect(await screenshotRendererCheck.runOnce?.(repository(tree))).toEqual([]);
    const rake = repositoryTree({ "apps/desk/test/visual/playwright.config.ts": config("maxDiffPixels: 0,", false), "apps/desk/test/visual/home.spec.ts": spec });
    const findings = (await screenshotRendererCheck.runOnce?.(repository(rake))) ?? [];
    expect(findings.map(({ app, rules }) => [app, rules])).toEqual([["apps/desk", ["SEC-19"]]]);
  });

  it("judges a shared screenshot-options helper under a package's src/ that readRepository reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "screenshot-helper-"));
    try {
      mkdirSync(join(dir, "packages/x/src"), { recursive: true });
      writeFileSync(join(dir, "packages/x/src/shots.ts"), 'export const SHOTS = { maxDiffPixels: 500 };\nexport const shoot = (page: Page) => expect(page).toHaveScreenshot(SHOTS);\n');
      writeFileSync(join(dir, "packages/x/src/other.ts"), "export const other = 1;\n");
      const tree = readRepository(dir);
      expect([...tree.files.keys()].filter((path) => path.startsWith("packages/"))).toEqual(["packages/x/src/shots.ts"]);
      const findings = (await screenshotRendererCheck.runOnce?.({ tree, options: {}, apps: [], departures: undefined })) ?? [];
      expect(findings.map(({ app, message }) => [app, message.split(":").slice(0, 2).join(":")])).toEqual([["packages/x", "packages/x/src/shots.ts:1"]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
