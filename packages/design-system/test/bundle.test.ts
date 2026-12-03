/**
 * What an adopter's bundle carries. An entry that imports only `ScreenState`
 * from the built package, resolved through its `package.json` by name, must
 * not pull in `MetricChart` or Carbon Charts: the package's `sideEffects`
 * lets a bundler drop an unused module, and every dist module is side-effect
 * free except stylesheets and fonts. Bundled with vite's own build, so the
 * result is what a vite adopter gets. React and Carbon React are external for
 * speed; Carbon Charts is not, so its code would show if it were kept.
 *
 * The same built package carries its stories as the `./stories` export: an
 * adopter's Storybook and its test runner reach them through
 * `./stories/location`, Node imports each one with no TypeScript or Sass
 * step, and none of them reaches an entry that imports the package root.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { storyNameFromExport, toId } from "storybook/internal/csf";
import { loadCsf } from "storybook/internal/csf-tools";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");

let adopter = "";

/** The bundled output of an adopter entry, as one string. */
async function bundle(entry: string): Promise<string> {
  writeFileSync(join(adopter, "entry.js"), entry);
  const result = await build({
    root: adopter,
    logLevel: "silent",
    configFile: false,
    build: {
      write: false,
      minify: false,
      lib: { entry: join(adopter, "entry.js"), formats: ["es"] },
      rollupOptions: {
        external: [
          /^react($|\/)/,
          /^react-dom($|\/)/,
          /^@carbon\/react($|\/)/,
          /^@tanstack\/react-query($|\/)/,
        ],
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((one) =>
    "output" in one ? one.output : [],
  );
  return outputs.map((output) => (output.type === "chunk" ? output.code : "")).join("\n");
}

describe("an adopter's bundle", () => {
  beforeAll(() => {
    // The package as published: built, then resolved by name through its package.json.
    // Capability first: the design system's declarations name its types.
    for (const dir of [join(packageDir, "..", "capability"), packageDir]) {
      execFileSync("pnpm", ["exec", "tsc", "--build"], { cwd: dir, stdio: "pipe" });
    }
    adopter = mkdtempSync(join(tmpdir(), "design-system-bundle-"));
    mkdirSync(join(adopter, "node_modules", "@yourfriendaaron"), { recursive: true });
    symlinkSync(packageDir, join(adopter, "node_modules", "@yourfriendaaron", "design-system"), "dir");
  }, 120_000);

  afterAll(() => {
    if (adopter !== "") rmSync(adopter, { recursive: true, force: true });
  });

  it("carries no Carbon Charts and no metric chart when only ScreenState is imported", async () => {
    const code = await bundle(
      `import { ScreenState } from "@yourfriendaaron/design-system";\nconsole.log(ScreenState);\n`,
    );
    expect(code).toContain("ScreenState");
    expect(code).not.toContain("@carbon/charts");
    expect(code).not.toContain("MetricChart");
    expect(code).not.toContain("metricChartData");
  }, 60_000);

  it("carries the metric chart when it is imported, so the absence above is meaningful", async () => {
    const code = await bundle(
      `import { MetricChart } from "@yourfriendaaron/design-system";\nconsole.log(MetricChart);\n`,
    );
    expect(code).toContain("MetricChart");
  }, 60_000);

  it("resolves the live entry through its export map", async () => {
    const code = await bundle(
      `import { LiveProvider, useDraft } from "@yourfriendaaron/design-system/live";\nconsole.log(LiveProvider, useDraft);\n`,
    );
    expect(code).toContain("LiveProvider");
    expect(code).toContain("useDraft");
    // The live entry is its own module: it never pulls Carbon Charts in.
    expect(code).not.toContain("@carbon/charts");
  }, 60_000);

  /** The shipped stories as the built package names them, resolved by name like an adopter's `main.ts`. */
  async function shipped(): Promise<{ directory: string; baselines: string; files: string[] }> {
    const resolve = createRequire(join(adopter, "entry.js")).resolve;
    const location = (await import(resolve("@yourfriendaaron/design-system/stories/location"))) as {
      shippedStories: { directory: string; files: string };
      baselinesDirectory: string;
    };
    const { directory, files } = location.shippedStories;
    expect(files).toBe("*.stories.js");
    return {
      directory,
      baselines: location.baselinesDirectory,
      files: readdirSync(directory).filter((file) => file.endsWith(".stories.js")).sort(),
    };
  }

  it("ships a compiled story for every story source in src/stories, each with g10 and g100 baselines unless its adopter index entry carries the no-baseline tag", async () => {
    const { directory, baselines, files } = await shipped();
    const sources = readdirSync(join(packageDir, "src", "stories"))
      .filter((file) => file.endsWith(".stories.tsx"))
      .map((file) => file.replace(/\.tsx$/, ".js"))
      .sort();
    expect(sources.length).toBeGreaterThan(0);
    expect(files).toEqual(sources);

    const { NO_BASELINE_TAG } = (await import(
      createRequire(join(adopter, "entry.js")).resolve("@yourfriendaaron/design-system/stories")
    )) as { NO_BASELINE_TAG: string };
    const pictures = new Set(readdirSync(baselines));
    for (const file of files) {
      // The tags an adopter's Storybook writes into its `index.json`, read by its own CSF indexer.
      const csf = loadCsf(readFileSync(join(directory, file), "utf8"), { fileName: file, makeTitle: (title) => title ?? "" }).parse();
      expect(csf.indexInputs.length, file).toBeGreaterThan(0);
      for (const { exportName, title, tags = [] } of csf.indexInputs) {
        const id = toId(title ?? "", storyNameFromExport(exportName));
        const held = [`${id}--g10.png`, `${id}--g100.png`].filter((name) => pictures.has(name));
        expect(held, `${file} > ${exportName}`).toEqual(tags.includes(NO_BASELINE_TAG) ? [] : [`${id}--g10.png`, `${id}--g100.png`]);
      }
    }
  }, 60_000);

  it("ships stories Node imports as they are, as an adopter's test runner does", async () => {
    const { directory, files } = await shipped();
    const script = `const files = ${JSON.stringify(files.map((file) => join(directory, file)))};
for (const file of files) { const m = await import(file); if (typeof m.default?.component !== "function") throw new Error(file); }
console.log(files.length);`;
    const out = execFileSync("node", ["--input-type=module", "-e", script], { cwd: adopter, encoding: "utf8" });
    expect(out.trim()).toBe(String(files.length));
  }, 60_000);

  it("carries no story when everything the package root exports is imported", async () => {
    const { directory, files } = await shipped();
    const code = await bundle(
      `import * as designSystem from "@yourfriendaaron/design-system";\nconsole.log(designSystem);\n`,
    );
    expect(code).toContain("ScreenState");
    for (const file of files) {
      const { title } = ((await import(join(directory, file))) as { default: { title: string } }).default;
      expect(code, file).not.toContain(title);
    }
    expect(code).not.toContain("MINIMAL_PROPS");
  }, 60_000);
});

describe("the package's published surface", () => {
  it("publishes the live entry", () => {
    const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as { exports: Record<string, unknown> };
    expect(pkg.exports["./live"]).toEqual({
      types: "./dist/live/index.d.ts",
      default: "./dist/live/index.js",
    });
  });

  // The upgrade steps send an adopter to GUIDE.md sections, so the pack holds
  // the GUIDE and every section a change file names is a heading in it.
  it("packs GUIDE.md, with every GUIDE section an upgrade change file cites", () => {
    const packed = JSON.parse(
      execFileSync("pnpm", ["pack", "--dry-run", "--json"], { cwd: packageDir, encoding: "utf8" }),
    ) as { files: { path: string }[] };
    expect(packed.files.map((file) => file.path)).toContain("GUIDE.md");

    const headings = new Set(
      readFileSync(join(packageDir, "GUIDE.md"), "utf8")
        .split("\n")
        .flatMap((line) => /^#{1,6} (.+)$/.exec(line)?.[1]?.trim() ?? []),
    );
    const changes = join(packageDir, "..", "contracts", "upgrade", "changes");
    const strings = (value: unknown): string[] =>
      typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(strings) : [];
    const cited = readdirSync(changes)
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) =>
        strings(JSON.parse(readFileSync(join(changes, name), "utf8"))).flatMap((text) =>
          [...text.matchAll(/\bGUIDE(?:\.md)?(?:’s|'s| section)? ["“']([^"”']+)["”']/g)].map((match) => ({ file: name, section: match[1] ?? "" })),
        ),
      );
    expect(cited.length, "the change files cite GUIDE sections").toBeGreaterThan(0);
    expect(cited.filter(({ section }) => !headings.has(section))).toEqual([]);
  });
});
