/**
 * `checkViewportMeta` (`DSN-21`) and `checkPageSpecAxe` (`DSN-23`) on
 * fixtures, through `checkRepository` on an app, and over this repository's
 * own page shells and page specs.
 */

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkPageSpecAxe, checkRepository, checkViewportMeta, repositoryTree } from "../src/index.js";
import type { PageFile } from "../src/index.js";

const RESIZING = '<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">';
const PLAIN = '<meta name="viewport" content="width=device-width, initial-scale=1">';

describe("checkViewportMeta", () => {
  it("passes a page shell whose viewport meta resizes the content, in HTML, JSX or a string", () => {
    expect(
      checkViewportMeta([
        { path: "apps/desk/ui/index.html", text: `<!doctype html>\n<html lang="en">\n  <head>\n    ${RESIZING}\n  </head>\n</html>\n` },
        {
          path: "apps/desk/src/surfaces/consent-page.tsx",
          text: '<html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content" /></head></html>',
        },
        { path: "apps/desk/src/pages.ts", text: `["<html>", "<head>", '${RESIZING}', "</head>"].join("")` },
        // An expression content passes where the file holds the value.
        { path: "apps/desk/src/shell.tsx", text: `const VIEWPORT = "width=device-width, interactive-widget=resizes-content";\n<html><head><meta name="viewport" content={VIEWPORT} /></head></html>` },
        // No page shell: a comment naming <head> and a stylesheet.
        { path: "apps/desk/src/icon-links.tsx", text: "/** The `<head>` links to the favicons. */" },
        { path: "apps/desk/ui/styles.css", text: "<html><head>" },
      ]),
    ).toEqual({ ok: true, findings: [], report: "viewport-meta: ok" });
  });

  it("refuses a viewport meta that covers the field with the keyboard, and a page shell with none", () => {
    const verdict = checkViewportMeta([
      { path: "apps/desk/ui/index.html", text: `<html>\n<head>\n${PLAIN}\n</head>\n</html>` },
      { path: "apps/desk/src/surfaces/sign-out-page.tsx", text: "<html lang=\"en\"><head><title>Signed out</title></head></html>" },
    ]);
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map((finding) => finding.where)).toEqual(["apps/desk/ui/index.html:3", "apps/desk/src/surfaces/sign-out-page.tsx"]);
    expect(verdict.findings[0]?.message).toContain("interactive-widget=resizes-content");
    expect(verdict.findings[1]?.message).toContain("no viewport meta");
    expect(verdict.report).toContain("DSN-21 (");
  });
});

describe("checkPageSpecAxe", () => {
  const navigates = "test('desk', async ({ page }) => { await page.goto('/desk'); });";
  const checked = "test('desk', async ({ page }) => { await page.goto('/desk'); await expectNoAxeViolations(page); });";

  it("passes a page spec that runs axe, and a spec or test that never navigates", () => {
    expect(
      checkPageSpecAxe([
        { path: "apps/desk/ui/test/desk.spec.ts", text: checked },
        { path: "apps/desk/ui/test/drift.spec.ts", text: "test('drift', async () => { expect(read()).toEqual([]); });" },
        { path: "apps/desk/ui/test/desk.test.tsx", text: "await page.goto('/');" },
      ]).ok,
    ).toBe(true);
  });

  it("refuses a page spec with no axe pass, and a notOwed entry with no reason or no spec", () => {
    const verdict = checkPageSpecAxe(
      [
        { path: "apps/desk/ui/test/desk.spec.ts", text: navigates },
        { path: "apps/desk/ui/test/soak.spec.ts", text: navigates },
      ],
      { notOwed: [{ spec: "apps/desk/ui/test/soak.spec.ts", reason: " " }, { spec: "apps/desk/ui/test/gone.spec.ts", reason: "Removed." }] },
    );
    expect(verdict.findings.map((finding) => finding.where)).toEqual([
      "apps/desk/ui/test/soak.spec.ts",
      "apps/desk/ui/test/gone.spec.ts",
      "apps/desk/ui/test/desk.spec.ts",
      "apps/desk/ui/test/soak.spec.ts",
    ]);
    expect(verdict.report).toContain("DSN-23 (");
  });

  it("excuses a page spec named in notOwed with its reason", () => {
    const notOwed = [{ spec: "apps/desk/ui/test/soak.spec.ts", reason: "The soak drives the page desk.spec.ts checks." }];
    expect(checkPageSpecAxe([{ path: "apps/desk/ui/test/soak.spec.ts", text: navigates }], { notOwed }).ok).toBe(true);
  });

  it("refuses a spec whose axe call is named only in a comment, and counts no spec by a commented goto", () => {
    const commented = "test('desk', async ({ page }) => {\n  await page.goto('/desk');\n  // await expectNoAxeViolations(page);\n});";
    const verdict = checkPageSpecAxe([
      { path: "apps/desk/ui/test/desk.spec.ts", text: commented },
      { path: "apps/desk/ui/test/gone.spec.ts", text: "// await page.gone('/gone');" },
    ]);
    expect(verdict.findings.map((finding) => finding.where)).toEqual(["apps/desk/ui/test/desk.spec.ts"]);
  });
});

describe("checkRepository runs both on every app", () => {
  it("reports each under its check, and reads the app's pageSpecAxe option", async () => {
    const tree = repositoryTree({
      "apps/desk/capability-snapshot.json": "[]\n",
      "apps/desk/surface-matrix.json": "{}\n",
      "apps/desk/ui/index.html": `<html><head>${PLAIN}</head></html>`,
      "apps/desk/ui/test/fixtures/page.html": `<html><head></head></html>`,
      "apps/desk/ui/test/desk.spec.ts": "await page.goto('/');",
      "apps/desk/ui/test/soak.spec.ts": "await page.goto('/');",
    });
    const verdict = await checkRepository(tree, {
      today: "2026-11-05",
      apps: { desk: { pageSpecAxe: { notOwed: [{ spec: "ui/test/soak.spec.ts", reason: "The soak drives the page desk.spec.ts checks." }] } } },
    });
    const found = verdict.findings.filter((finding) => finding.check === "checkViewportMeta" || finding.check === "checkPageSpecAxe");
    expect(found.map((finding) => [finding.check, finding.rules, finding.message.split(":")[0]])).toEqual([
      ["checkViewportMeta", ["DSN-21"], "apps/desk/ui/index.html"],
      ["checkPageSpecAxe", ["DSN-23"], "apps/desk/ui/test/desk.spec.ts"],
    ]);
  });
});

/** This repository's own page shells and page specs, read from disk. */
function ownFiles(roots: readonly string[], keep: (path: string) => boolean): PageFile[] {
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const files: PageFile[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(`${repo}${dir}`, { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!["node_modules", "dist", "fixtures", "storybook-static"].includes(entry.name)) walk(path);
      } else if (keep(path)) {
        files.push({ path, text: readFileSync(`${repo}${path}`, "utf8") });
      }
    }
  };
  for (const root of roots) walk(root);
  return files;
}

describe("this repository", () => {
  it("carries the resizing viewport meta on every page shell", () => {
    // The pack's own source quotes the tags in its messages.
    const shells = ownFiles(
      ["packages"],
      (path) => /\/(?:src|journeys)\//.test(path) && !/\/test\//.test(path) && !path.startsWith("packages/conformance/") && /\.(?:html|tsx?)$/.test(path),
    );
    expect(checkViewportMeta(shells).report).toBe("viewport-meta: ok");
  });

  it("runs axe in every page spec", () => {
    const specs = ownFiles(["packages"], (path) => /\.spec\.[cm]?[jt]sx?$/.test(path));
    const notOwed = [
      {
        spec: "packages/kernel-fixture/journeys/soak.spec.ts",
        reason: "the soak holds one display current for an hour; its pages are the ones display.spec.ts and journeys.spec.ts check with axe",
      },
    ];
    expect(checkPageSpecAxe(specs, { notOwed }).report).toBe("page-spec-axe: ok");
  });
});
