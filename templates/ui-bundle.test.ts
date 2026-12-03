/**
 * TEMPLATE — an app's first-load JavaScript budget (`contracts/design.md`
 * `DSN-28`). Copy to `apps/<app>/test/ui-bundle.test.ts` and fill in the
 * build step, `LAZY_PAGES` and the app's ceiling, `EAGER_JS_GZIP_BYTES`,
 * below.
 *
 * The build step builds the UI with the app's own bundler into a scratch
 * directory, so the test measures the source under test and never a stale
 * `dist/`, and builds it for production, as it ships, whatever NODE_ENV the
 * test runner set. It ships for vite, with an esbuild example; any bundler that
 * writes ES modules and a source map beside each file serves.
 * `measureFirstLoad` (design-system's `./testing`) runs it and reads only
 * the built files, no bundler's manifest: the built `index.html`'s entry
 * scripts and module preloads (or `ENTRY_FILES`, for an app without one) and
 * every file they import statically, transitively, are what a first visit
 * downloads before the first screen. Each is gzipped at level 9 and the sum
 * is held to the ceiling, so raising it is an edit to a tracked file. Each lazy page must stay out of that eager set, in
 * a file the app loads with `import()`, found by the source maps. A page
 * imported statically, or a shared module that drags one into the entry,
 * fails here rather than on a phone on a slow network.
 */
import { fileURLToPath } from "node:url";
import { type FirstLoadMeasure, measureFirstLoad } from "@yourfriendaaron/design-system/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** FILL IN: the app's ceiling on its first-load JavaScript, in bytes gzipped at level 9. */
const EAGER_JS_GZIP_BYTES = 180_000;
/** FILL IN: each page the app loads with `import()`, by its source file. */
const LAZY_PAGES: readonly string[] = [fileURLToPath(new URL("../src/pages/settings.tsx", import.meta.url))];

// FILL IN: the build step, from here to "end of the build step". Keep one.
// The vite default:

/** The built files a first visit starts from, by path from the build directory; empty reads the built `index.html`. */
const ENTRY_FILES: readonly string[] = [];

/**
 * Builds the app's UI into `out`, as ES modules with a source map beside each file.
 * vitest sets NODE_ENV to "test", and vite builds for whatever NODE_ENV holds:
 * React's development runtime and every `import.meta.env.DEV` branch would
 * ship, several times what production loads. The mode, the defines and the
 * production JSX transform build it as it ships, without writing to the
 * environment. `react({ compiler: true })` picks its JSX runtime from NODE_ENV
 * alone: an app on it builds with the compiler off here.
 */
async function buildUi(out: string): Promise<void> {
  const { build } = await import("vite");
  await build({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    mode: "production",
    logLevel: "silent",
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "import.meta.env.DEV": "false",
      "import.meta.env.PROD": "true",
    },
    oxc: { jsx: { development: false } },
    build: { outDir: out, emptyOutDir: true, sourcemap: "hidden" },
  });
}

// An app on esbuild, with one eager app.js and a chunk per lazy page:
//
// const ENTRY_FILES: readonly string[] = ["app.js"];
//
// async function buildUi(out: string): Promise<void> {
//   const { build } = await import("esbuild");
//   await build({
//     entryPoints: [fileURLToPath(new URL("../src/app.tsx", import.meta.url))],
//     outdir: out,
//     bundle: true,
//     splitting: true,
//     format: "esm",
//     minify: true,
//     sourcemap: "external",
//     define: { "process.env.NODE_ENV": JSON.stringify("production") }, // as it ships, minified or not
//     logLevel: "silent",
//   });
// }

// end of the build step

let measured: FirstLoadMeasure | undefined;

beforeAll(async () => {
  measured = await measureFirstLoad({ build: buildUi, entryFiles: ENTRY_FILES });
}, 180_000);

afterAll(() => {
  measured?.dispose();
});

describe("the app's first load", () => {
  it("holds the first-load JavaScript, gzipped at level 9, under EAGER_JS_GZIP_BYTES (DSN-28)", () => {
    const { load, eagerGzipBytes } = measured as FirstLoadMeasure;
    expect(load.eager.length, "the build has no built index.html with a module script, and ENTRY_FILES is empty").toBeGreaterThan(0);
    expect(load.foreign, "a first-load script or import that is not from this build").toEqual([]);
    expect(eagerGzipBytes, `the first load is ${String(eagerGzipBytes)} bytes, over EAGER_JS_GZIP_BYTES`).toBeLessThanOrEqual(EAGER_JS_GZIP_BYTES);
  });

  it("keeps each lazy page in its own chunk (DSN-28)", () => {
    const { load, builtFrom } = measured as FirstLoadMeasure;
    expect(LAZY_PAGES.length, "name the pages the app loads with import()").toBeGreaterThan(0);
    for (const page of LAZY_PAGES) {
      const built = builtFrom(page);
      expect(built, `${page} is in no built file: the path is wrong, or the build wrote no source maps`).not.toEqual([]);
      expect(built.filter((file) => load.eager.includes(file)), `${page} is loaded on first visit`).toEqual([]);
      expect(built.some((file) => load.lazy.includes(file)), `${page} is not loaded with import()`).toBe(true);
    }
  });
});
