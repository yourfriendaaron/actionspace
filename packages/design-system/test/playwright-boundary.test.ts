/**
 * Playwright stays out of every install that imports only the components.
 *
 * pnpm resolves a declared peer, optional or not, wherever the workspace holds
 * it and shares that resolution across members, so a Playwright peer here
 * would ride every member's production install of this package. The manifest
 * therefore names `@playwright/test` only as a dev dependency, and only the
 * `./drift` and `./layout` entry points import it: a Playwright test that
 * imports either runs it from the Playwright its own package installs.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, Record<string, unknown> | undefined>;

/** A value import of Playwright: one that loads it at run time, not `import type`. */
const LOADS_PLAYWRIGHT = /^\s*(?:import(?!\s+type\b)[^;]*?from\s*|import\s*\(\s*|export[^;]*?from\s*)["']@playwright\/test["']/m;

describe("the Playwright boundary", () => {
  it("declares no Playwright a consumer's install resolves", () => {
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies", "peerDependenciesMeta"]) {
      expect(Object.keys(manifest[field] ?? {}), field).not.toContain("@playwright/test");
    }
    expect(Object.keys(manifest["devDependencies"] ?? {})).toContain("@playwright/test");
  });

  it("loads Playwright from the ./drift and ./layout entry points only", () => {
    // Recursive: `src/stories/` ships too, as the `./stories` export.
    const loaders = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
      .filter((name) => /\.tsx?$/.test(name))
      .filter((name) => LOADS_PLAYWRIGHT.test(readFileSync(join(root, "src", name), "utf8")))
      .sort();
    expect(loaders).toEqual(["drift.ts", "layout.ts"]);
    const exports = manifest["exports"] as Record<string, { default?: string }>;
    expect(exports["./drift"]?.default).toBe("./dist/drift.js");
    expect(exports["./layout"]?.default).toBe("./dist/layout.js");
    const index = readFileSync(join(root, "src", "index.ts"), "utf8");
    expect(index).not.toMatch(/drift/);
    expect(index).not.toMatch(/["']\.\/layout\.js["']/);
  });
});
