/**
 * `buildAppUi` (`./build`) on a scratch app: it bundles the app's entry into
 * `app.<hash>.js`, compiles the design system's stylesheets then the app's own
 * into `app.<hash>.css` (the charts stylesheet unless asked not to), each
 * named by its bytes' hash with `.br` and `.gz` siblings, copies the Plex faces
 * under `fonts/`, replaces the output whole only once a build succeeds,
 * refuses an output that would hold the app,
 * resolves Carbon and esbuild from the app's own `node_modules`, and says so
 * when the app has no esbuild. The built package's `./build` runs in the
 * last case, in a child Node.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type * as Zlib from "node:zlib";
import type * as Sass from "sass";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { uiAsset, uiAssetPaths } from "@yourfriendaaron/capability/ui-shell";
import { buildAppUi } from "../src/build/index.js";
import { firstLoad } from "../src/testing/bundle.js";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// Sass compiles each of the design system's own stylesheets once per set of inputs: the sheet, and the Carbon packages
// its load paths reach, by real path. The compile is two seconds of the same answer in every case. An app's own
// stylesheet, and a sheet whose load paths reach another Carbon or none, is compiled every time.
vi.mock("sass", async (importOriginal) => {
  const sass = await importOriginal<typeof Sass>();
  const compiled = new Map<string, Sass.CompileResult>();
  const compile = (path: string, options?: Sass.Options<"sync">): Sass.CompileResult => {
    if (dirname(path) !== packageDir) return sass.compile(path, options);
    const { loadPaths = [], importers, ...rest } = options ?? {};
    const reached = loadPaths.map((root) =>
      ["@carbon/styles", "@carbon/react"].map((name) => (existsSync(join(root, name)) ? realpathSync(join(root, name)) : null)),
    );
    const key = JSON.stringify([path, reached, importers?.length, rest]);
    const result = compiled.get(key) ?? sass.compile(path, options);
    compiled.set(key, result);
    return result;
  };
  return { ...sass, compile };
});

// Brotli at the build's quality takes over a second on the system's stylesheet: the same bytes at the same settings are compressed once.
vi.mock("node:zlib", async (importOriginal) => {
  const zlib = await importOriginal<typeof Zlib>();
  const compressed = new Map<string, Promise<Buffer>>();
  const brotliCompress = (bytes: Buffer, options: Zlib.BrotliOptions, done: (error: Error | null, result?: Buffer) => void): void => {
    const key = `${createHash("sha256").update(bytes).digest("hex")} ${JSON.stringify(options)}`;
    const result = compressed.get(key) ?? promisify(zlib.brotliCompress)(bytes, options);
    compressed.set(key, result);
    result.then((buffer) => done(null, buffer), done);
  };
  return { ...zlib, brotliCompress };
});

let scratch = "";

/** An app directory holding the given packages, linked from the design system's own installs. */
function scratchApp(name: string, packages: readonly string[]): string {
  const app = join(scratch, name);
  mkdirSync(join(app, "ui"), { recursive: true });
  writeFileSync(join(app, "package.json"), JSON.stringify({ name, private: true, type: "module" }));
  writeFileSync(join(app, "ui", "main.tsx"), 'const greeting: string = "acme-ready";\ndocument.body.append(greeting);\n');
  writeFileSync(join(app, "ui", "styles.scss"), ".acme-app { $gap: 4px; margin: $gap * 2; }\n");
  for (const pkg of packages) {
    mkdirSync(dirname(join(app, "node_modules", pkg)), { recursive: true });
    symlinkSync(join(packageDir, "node_modules", pkg), join(app, "node_modules", pkg), "dir");
  }
  return app;
}

/** The one built `app.<hash>.<extension>` in `out`, in the shape the capability package's `UI_ASSET_FILES` serves. */
function builtName(out: string, extension: "js" | "css"): string {
  const names = readdirSync(out).filter((name) => new RegExp(`^app\\.[0-9a-f]{12}\\.${extension}$`).test(name));
  expect(names, `one app.<hash>.${extension} in ${out}`).toHaveLength(1);
  return names[0] as string;
}

/** The text of the built `app.<hash>.<extension>` in `out`. */
function built(out: string, extension: "js" | "css"): string {
  return readFileSync(join(out, builtName(out, extension)), "utf8");
}

/** Compiled CSS split by its reduced-motion blocks: what sits in none, and what sits in `reduce`. */
function byReducedMotion(css: string): { outside: string; reduce: string } {
  let outside = "";
  let reduce = "";
  let rest = css;
  for (let found = /@media\s*\(prefers-reduced-motion:\s*(no-preference|reduce)\)\s*\{/.exec(rest); found !== null; found = /@media\s*\(prefers-reduced-motion:\s*(no-preference|reduce)\)\s*\{/.exec(rest)) {
    outside += rest.slice(0, found.index);
    let depth = 1;
    let end = found.index + found[0].length;
    while (depth > 0 && end < rest.length) {
      if (rest[end] === "{") depth += 1;
      if (rest[end] === "}") depth -= 1;
      end += 1;
    }
    if (found[1] === "reduce") reduce += rest.slice(found.index, end);
    rest = rest.slice(end);
  }
  return { outside: outside + rest, reduce };
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "app-build-"));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("buildAppUi", () => {
  it("writes the hashed bundle and stylesheet and the fonts to dist/ui/ under the app, emptied first", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-billing", ["@carbon/styles", "@carbon/react", "esbuild"]);
    const out = join(app, "dist", "ui");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "stale.js"), "");
    await buildAppUi({ appDir: pathToFileURL(app) });
    const script = builtName(out, "js");
    const stylesheet = builtName(out, "css");
    expect(readdirSync(out).sort()).toEqual([script, `${script}.br`, `${script}.gz`, stylesheet, `${stylesheet}.br`, `${stylesheet}.gz`, "fonts"].sort());
    const js = readFileSync(join(out, script), "utf8");
    expect(js).toContain("acme-ready");
    expect(js).not.toContain(": string");
    const css = readFileSync(join(out, stylesheet), "utf8");
    // The system's stylesheet first, the app's own last.
    expect(css).toContain(".cds--");
    expect(css.lastIndexOf(".acme-app{margin:8px}")).toBeGreaterThan(css.indexOf(".cds--"));
    expect(readdirSync(join(out, "fonts")).sort()).toEqual([
      "IBMPlexMono-Regular.woff2",
      "IBMPlexSans-Light.woff2",
      "IBMPlexSans-Regular.woff2",
      "IBMPlexSans-SemiBold.woff2",
      "LICENSE.txt",
      "first-paint.json",
    ]);
    // The faces the first paint draws, which the shell preloads.
    expect(JSON.parse(readFileSync(join(out, "fonts", "first-paint.json"), "utf8"))).toEqual(["IBMPlexSans-Regular.woff2", "IBMPlexSans-SemiBold.woff2"]);
  });

  // Catches a name that does not change with the bytes (a cache serving last deploy's bundle under `immutable`) and a sibling that is not the same file compressed.
  it("names each file by its bytes' hash, renames it when they change, and writes siblings that decompress to it", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-hashed", ["@carbon/styles", "@carbon/react", "esbuild"]);
    const out = join(scratch, "hashed-out");
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(out), charts: false });
    const first = { js: builtName(out, "js"), css: builtName(out, "css") };
    for (const name of [first.js, first.css]) {
      const bytes = readFileSync(join(out, name));
      expect(name.split(".")[1]).toBe(createHash("sha256").update(bytes).digest("hex").slice(0, 12));
      expect(brotliDecompressSync(readFileSync(join(out, `${name}.br`))).equals(bytes)).toBe(true);
      expect(gunzipSync(readFileSync(join(out, `${name}.gz`))).equals(bytes)).toBe(true);
    }
    writeFileSync(join(app, "ui", "main.tsx"), 'document.body.append("acme-changed");\n');
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(out), charts: false });
    expect(builtName(out, "js")).not.toBe(first.js);
    expect(builtName(out, "css")).toBe(first.css);
  });

  // Catches a chunk kept under its old name after its bytes change (a browser holding last deploy's chunk under `immutable`), and an entry that keeps its name when only a chunk it names was renamed.
  it("splits what the client loads with import() into chunk.<hash>.js files, renamed with their bytes, the entry with them", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-split", ["@carbon/styles", "@carbon/react", "esbuild"]);
    writeFileSync(join(app, "ui", "main.tsx"), 'document.body.append("acme-entry");\ndocument.addEventListener("click", () => void import("./report.tsx"));\n');
    writeFileSync(join(app, "ui", "report.tsx"), 'document.body.append("acme-report-one");\n');
    const out = join(scratch, "split-out");
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(out), charts: false });
    const entry = builtName(out, "js");
    const chunks = readdirSync(out).filter((name) => /^chunk\.[A-Z2-7]{8}\.js$/.test(name));
    expect(chunks).toHaveLength(1);
    const chunk = chunks[0] as string;
    expect(readdirSync(out).filter((name) => name.endsWith(".js") || name.includes(".js.")).sort()).toEqual(
      [entry, `${entry}.br`, `${entry}.gz`, chunk, `${chunk}.br`, `${chunk}.gz`].sort(),
    );
    const bytes = readFileSync(join(out, chunk));
    expect(bytes.toString()).toContain("acme-report-one");
    expect(brotliDecompressSync(readFileSync(join(out, `${chunk}.br`))).equals(bytes)).toBe(true);
    expect(gunzipSync(readFileSync(join(out, `${chunk}.gz`))).equals(bytes)).toBe(true);
    expect(readFileSync(join(out, entry), "utf8")).toContain(chunk);
    expect(readFileSync(join(out, entry), "utf8")).not.toContain("acme-report-one");

    writeFileSync(join(app, "ui", "report.tsx"), 'document.body.append("acme-report-two");\n');
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(out), charts: false });
    const renamed = readdirSync(out).filter((name) => /^chunk\.[A-Z2-7]{8}\.js$/.test(name));
    expect(renamed).toHaveLength(1);
    expect(renamed[0]).not.toBe(chunk);
    expect(builtName(out, "js")).not.toBe(entry);
  });

  // Catches a split build that serves a broken page: the entry is renamed by its bytes after esbuild writes the chunks, so a chunk naming it would name a file that is not there.
  it("refuses a client whose on-demand module imports the entry, naming the fix", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-cycle", ["@carbon/styles", "@carbon/react", "esbuild"]);
    writeFileSync(join(app, "ui", "main.tsx"), 'export const shared = "acme";\ndocument.addEventListener("click", () => void import("./report.tsx"));\n');
    writeFileSync(join(app, "ui", "report.tsx"), 'document.addEventListener("keyup", () => void import("./main.tsx"));\n');
    await expect(buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(join(scratch, "cycle-out")), charts: false })).rejects.toThrow(
      "imports the client's entry",
    );
    expect(existsSync(join(scratch, "cycle-out"))).toBe(false);
  });

  // Catches the Markdown parser back in the first load of every page that shows an agent's reply, where it is most of the bytes, and ExternalText, which shares AgentProse's module, pulling it in.
  it("loads AgentProse's Markdown parser on demand, imported as an app always imports it", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-prose", ["@carbon/styles", "@carbon/react", "esbuild", "react", "react-dom"]);
    const agentText = join(packageDir, "src", "agent-text.tsx");
    writeFileSync(
      join(app, "ui", "main.tsx"),
      `import { createRoot } from "react-dom/client";\n` +
        `import { AgentProse, ExternalText } from ${JSON.stringify(agentText)};\n` +
        `createRoot(document.body).render(<><AgentProse text="**Hello**" /><ExternalText text="hi" /></>);\n`,
    );
    const out = join(scratch, "prose-out");
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(out), charts: false });
    const files = readdirSync(out).filter((name) => name.endsWith(".js"));
    const text = (file: string): string => readFileSync(join(out, file), "utf8");
    const load = firstLoad({ files, entries: [builtName(out, "js")], read: text });
    expect(load.foreign).toEqual([]);
    // The footnote back-link's label (mdast-util-to-hast) and the GFM table's delimiter-row check (micromark-extension-gfm-table): in the build, not in the first load.
    for (const marker of ["Back to reference", "tableDelimiterRow"]) {
      expect(load.eager.filter((file) => text(file).includes(marker)), `${marker} in the first load`).toEqual([]);
      expect(load.lazy.some((file) => text(file).includes(marker)), `${marker} in an on-demand chunk`).toBe(true);
    }
    // The placeholder's marker attribute ships in the first load, so a reply is never blank before the chunk lands.
    expect(load.eager.some((file) => text(file).includes("data-split-placeholder"))).toBe(true);

    // A page that shows only ExternalText never loads the parser, not even as an idle prefetch: no file it can reach names the parser's chunk
    // (esbuild still writes a chunk for every import() in the graph, unreachable once its caller is shaken out).
    writeFileSync(
      join(app, "ui", "main.tsx"),
      `import { createRoot } from "react-dom/client";\n` +
        `import { ExternalText } from ${JSON.stringify(agentText)};\n` +
        `createRoot(document.body).render(<ExternalText text="hi" />);\n`,
    );
    const plain = join(scratch, "external-out");
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(plain), charts: false });
    const plainFiles = readdirSync(plain).filter((name) => name.endsWith(".js"));
    const plainText = (file: string): string => readFileSync(join(plain, file), "utf8");
    const parser = plainFiles.filter((file) => plainText(file).includes("Back to reference"));
    // The parser is in the build, so the check below has a chunk to look for: a marker the parser no longer carries would pass it empty.
    expect(parser.length).toBeGreaterThan(0);
    for (const chunk of parser) {
      expect(plainFiles.filter((file) => file !== chunk && plainText(file).includes(chunk)), `files naming ${chunk}`).toEqual([]);
    }
  });

  // Catches flatpickr (with its locales) or FullCalendar back in the first load, which a phone on a slow network downloads before the first screen; and a page that preloads none of the first load's chunks, or 404s one, because esbuild's chunk names or import statements no longer match what the shell reads.
  it("loads Carbon's DatePicker and the design system's Calendar on demand, imported as an app always imports them", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-pickers", ["@carbon/styles", "@carbon/react", "esbuild", "react", "react-dom"]);
    const calendar = join(packageDir, "src", "calendar", "index.ts");
    writeFileSync(
      join(app, "ui", "main.tsx"),
      `import { DatePicker, DatePickerInput } from "@carbon/react";\n` +
        `import { createRoot } from "react-dom/client";\n` +
        `import { Calendar } from ${JSON.stringify(calendar)};\n` +
        `createRoot(document.body).render(<>\n` +
        `  <DatePicker datePickerType="single"><DatePickerInput id="due" labelText="Due" /></DatePicker>\n` +
        `  <Calendar label="Due" events={[]} empty={{ of: "invoices", firstStep: "Add one" }} />\n` +
        `</>);\n`,
    );
    const out = join(scratch, "pickers-out");
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(out), charts: false });
    const files = readdirSync(out).filter((name) => name.endsWith(".js"));
    const text = (file: string): string => readFileSync(join(out, file), "utf8");
    const load = firstLoad({ files, entries: [builtName(out, "js")], read: text });
    expect(load.foreign).toEqual([]);
    // flatpickr's month header, its Romanian locale, FullCalendar's forma theme: each in the build, none in the first load.
    for (const marker of ["flatpickr-months", "Ianuarie", "fc-forma"]) {
      expect(load.eager.filter((file) => text(file).includes(marker)), `${marker} in the first load`).toEqual([]);
      expect(load.lazy.some((file) => text(file).includes(marker)), `${marker} in an on-demand chunk`).toBe(true);
    }
    // The page preloads exactly the first load's chunks, read from esbuild's real output, and the asset route serves every chunk the build wrote.
    const entry = builtName(out, "js");
    const shared = load.eager.filter((file) => file !== entry);
    expect(shared.length).toBeGreaterThan(0);
    expect([...uiAssetPaths(pathToFileURL(out)).preloads].sort()).toEqual(shared.map((file) => `/assets/${file}`).sort());
    for (const file of [...load.eager, ...load.lazy]) expect(await uiAsset(pathToFileURL(out), file, undefined), file).toBeDefined();
  });

  // Catches an opt-in calendar feature bundled into the first load or the calendar's own chunk, so a page with a bare calendar downloads code it never runs, or two features sharing one chunk, so turning one on loads both.
  it("keeps every opt-in calendar feature out of a bare calendar's page, each in an on-demand chunk of its own", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-bare-calendar", ["@carbon/styles", "@carbon/react", "esbuild", "react", "react-dom"]);
    const calendar = join(packageDir, "src", "calendar", "index.ts");
    writeFileSync(
      join(app, "ui", "main.tsx"),
      `import { createRoot } from "react-dom/client";\n` +
        `import { Calendar } from ${JSON.stringify(calendar)};\n` +
        `createRoot(document.body).render(<Calendar label="Due" events={[]} empty={{ of: "invoices", firstStep: "Add one" }} />);\n`,
    );
    const out = join(scratch, "bare-calendar-out");
    // Unminified, so each chunk names the modules it holds in esbuild's own path comments.
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(out), charts: false, minify: false });
    const files = readdirSync(out).filter((name) => name.endsWith(".js"));
    const text = (file: string): string => readFileSync(join(out, file), "utf8");
    const load = firstLoad({ files, entries: [builtName(out, "js")], read: text });
    const holding = (module: string): string[] => files.filter((file) => text(file).includes(`src/calendar/${module}`));
    const features = ["recurrence", "layers", "views", "editing", "mini-month", "zones"];
    const calendarChunks = holding("calendar.tsx");
    expect(calendarChunks).toHaveLength(1);
    for (const file of [...load.eager, ...calendarChunks]) {
      expect(features.filter((feature) => text(file).includes(`src/calendar/features/${feature}.tsx`)), `features in ${file}`).toEqual([]);
    }
    const chunks = features.map((feature) => {
      const found = holding(`features/${feature}.tsx`);
      expect(found, `the chunk holding ${feature}`).toHaveLength(1);
      expect(load.lazy, `${feature} on demand`).toContain(found[0]);
      return found[0];
    });
    expect(new Set(chunks).size).toBe(features.length);
  });

  it("takes another entry, stylesheet and output, and leaves the bundle unminified when asked", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-reports", ["@carbon/styles", "@carbon/react", "esbuild"]);
    writeFileSync(join(app, "ui", "report.tsx"), 'export const reportTitle = "acme-report";\ndocument.title = reportTitle;\n');
    writeFileSync(join(app, "ui", "report.scss"), ".acme-report { padding: 2px; }\n");
    const out = join(scratch, "reports-out");
    await buildAppUi({ appDir: pathToFileURL(`${app}/`), entry: "ui/report.tsx", stylesheet: "ui/report.scss", outDir: pathToFileURL(out), minify: false });
    expect(built(out, "js")).toContain('var reportTitle = "acme-report";');
    expect(built(out, "css")).toContain(".acme-report{padding:2px}");
    expect(existsSync(join(app, "dist"))).toBe(false);
  });

  it("leaves the charts stylesheet out when asked, and carries it by default", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-plain", ["@carbon/styles", "@carbon/react", "esbuild"]);
    const withCharts = join(scratch, "plain-charts");
    const without = join(scratch, "plain-no-charts");
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(withCharts) });
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(without), charts: false });
    expect(built(withCharts, "css")).toContain(".cds--chart-holder");
    const plain = built(without, "css");
    expect(plain).not.toContain(".cds--chart-holder");
    expect(plain).toContain(".cds--");
    expect(plain).toContain(".acme-app{margin:8px}");
  });

  // Catches calendar.scss reaching an app that never asked for it, and FullCalendar's stylesheets failing to resolve from the design system's own dependencies (the app installs no FullCalendar).
  it("carries the calendar stylesheet only when asked, FullCalendar's styles resolved and remapped to Carbon's tokens", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-calendar", ["@carbon/styles", "@carbon/react", "esbuild"]);
    const plain = join(scratch, "calendar-plain");
    const withCalendar = join(scratch, "calendar-on");
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(plain), charts: false });
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(withCalendar), charts: false, calendar: true });
    expect(built(plain, "css").includes(".as-ds-calendar"), "calendar rules in a plain build").toBe(false);
    expect(built(plain, "css").includes(".fc-forma-"), "forma rules in a plain build").toBe(false);
    const css = built(withCalendar, "css");
    expect(css.includes(".fc-forma-"), "FullCalendar forma rules").toBe(true);
    expect(css.includes("--fc-forma-primary: var(--cds-button-primary)"), "forma primary as Carbon's").toBe(true);
    expect(css.includes("@container as-ds-calendar"), "the compact container query").toBe(true);
    // The calendar's rules sit between the system's and the app's.
    expect(css.indexOf(".as-ds-calendar")).toBeGreaterThan(css.indexOf(".cds--"));
    expect(css.lastIndexOf(".acme-app{margin:8px}")).toBeGreaterThan(css.lastIndexOf(".as-ds-calendar"));
    // Catches calendar motion (the range crossfade, the popup's entrance) that runs for a reader who asked for less (DSN-22).
    const calendarCss = css.split("\n").find((line) => line.includes(".as-ds-calendar")) ?? "";
    const { outside, reduce } = byReducedMotion(calendarCss);
    expect(calendarCss).toContain("view-transition-new(.as-ds-calendar-grid)");
    // The skeleton's delayed reveal is the one rule outside: a visibility step, no motion.
    const reveal = /animation:as-ds-calendar-reveal [^;}]*|@keyframes as-ds-calendar-reveal\{from\{visibility:hidden\}\}/g;
    expect(outside.match(reveal)).toHaveLength(2);
    expect(outside.replace(reveal, "")).not.toMatch(/animation|view-transition|@keyframes/);
    expect(reduce.replaceAll("animation:none", "")).not.toMatch(/animation/);
  });

  it("writes the stylesheet with no byte-order mark or @charset when a stylesheet holds a non-ASCII character", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-quotes", ["@carbon/styles", "@carbon/react", "esbuild"]);
    writeFileSync(join(app, "ui", "styles.scss"), '.acme-quote::before { content: "\u201C"; }\n');
    const out = join(scratch, "quotes-out");
    await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(out), charts: false });
    const css = built(out, "css");
    expect(css).not.toContain("\uFEFF");
    expect(css).not.toContain("@charset");
    expect(css).toContain('.acme-quote::before{content:"\u201C"}');
  });

  it("keeps the last build serving when a build fails, and leaves nothing beside it", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-broken", ["@carbon/styles", "@carbon/react", "esbuild"]);
    const out = join(app, "dist", "ui");
    await buildAppUi({ appDir: pathToFileURL(app) });
    writeFileSync(join(app, "ui", "styles.scss"), ".acme-app { margin: $undefined; }\n");
    await expect(buildAppUi({ appDir: pathToFileURL(app) })).rejects.toThrow();
    expect(readdirSync(out)).toHaveLength(7);
    expect(built(out, "js")).toContain("acme-ready");
    expect(readdirSync(join(app, "dist"))).toEqual(["ui"]);
  });

  it("refuses an outDir that is the app's directory or holds it, and deletes nothing", async () => {
    const app = scratchApp("acme-guarded", ["@carbon/styles", "@carbon/react", "esbuild"]);
    const linked = join(tmpdir(), `acme-linked-${process.pid}`);
    rmSync(linked, { force: true });
    symlinkSync(scratch, linked);
    const spellings = [pathToFileURL(app), pathToFileURL(`${app}/`), pathToFileURL(scratch), pathToFileURL(linked), new URL(`${pathToFileURL(scratch).href}//`)];
    for (const outDir of spellings) {
      await expect(buildAppUi({ appDir: pathToFileURL(app), outDir })).rejects.toThrow("may not be the app's directory or hold it");
    }
    rmSync(linked, { force: true });
    expect(existsSync(join(app, "ui", "main.tsx"))).toBe(true);
  });

  // Catches a build that succeeds by deleting its own source: the bundle is in place and main.tsx is gone.
  it("refuses an outDir holding a file the build reads, however it is named, and deletes nothing", { timeout: 60_000 }, async () => {
    const app = scratchApp("acme-source", ["@carbon/styles", "@carbon/react", "esbuild"]);
    const shared = join(scratch, "acme-shared");
    const files: Record<string, string> = {
      [join(app, "ui", "main.tsx")]: 'import { name } from "./screens/home.js";\nimport { linked } from "../links/shared.js";\nimport { other } from "acme-shared/other.js";\ndocument.body.append(name, linked, other);\n',
      [join(app, "ui", "screens", "home.ts")]: 'export const name = "acme-ready";\n',
      [join(app, "ui", "styles.scss")]: '@use "../theme/colors";\n.acme-app { color: colors.$ink; }\n',
      [join(app, "theme", "_colors.scss")]: "$ink: #161616;\n",
      [join(shared, "linked.ts")]: 'export const linked = "linked";\n',
      [join(shared, "other.ts")]: 'export const other = "other";\n',
      [join(shared, "package.json")]: '{ "name": "acme-shared", "type": "module" }\n',
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    mkdirSync(join(app, "links"));
    symlinkSync(join(shared, "linked.ts"), join(app, "links", "shared.ts"));
    symlinkSync(shared, join(app, "node_modules", "acme-shared"), "dir");
    symlinkSync(join(app, "ui"), join(app, "client"), "dir");
    const holding = {
      "the entry": join(app, "ui"),
      "a module the entry imports": join(app, "ui", "screens"),
      "a stylesheet the app's own uses": join(app, "theme"),
      "a package the app links": shared,
      "a link the entry imports through": join(app, "links"),
      "the entry, by a link to its directory": join(app, "client"),
    };
    for (const [what, outDir] of Object.entries(holding)) {
      await expect(buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(outDir), charts: false }), what).rejects.toThrow("the build reads");
    }
    for (const [file, text] of Object.entries(files)) expect(readFileSync(file, "utf8"), file).toBe(text);
    expect(readdirSync(app).sort()).toEqual(["client", "links", "node_modules", "package.json", "theme", "ui"]);

    // Beside the source, or inside it where nothing is read, a build is a build, and so is the next one over it.
    for (const outDir of [join(app, "dist"), join(app, "ui", "dist")]) {
      for (let build = 0; build < 2; build += 1) await buildAppUi({ appDir: pathToFileURL(app), outDir: pathToFileURL(outDir), charts: false });
      expect(built(outDir, "js")).toContain("acme-ready");
    }
  });

  // A child Node with an empty environment, so no NODE_PATH (a pnpm-run test inherits one, which Node also searches): only the app's own node_modules.
  it("says the app needs esbuild when the app has none", () => {
    const app = scratchApp("acme-no-esbuild", ["@carbon/styles", "@carbon/react"]);
    const built = pathToFileURL(join(packageDir, "dist", "build", "index.js")).href;
    const script = `import { buildAppUi } from ${JSON.stringify(built)};
buildAppUi({ appDir: new URL(${JSON.stringify(pathToFileURL(app).href)}) }).then(() => console.log("built"), (error) => console.log(error.message));`;
    const said = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: {}, encoding: "utf8" }).trim();
    expect(said).toBe("buildAppUi needs esbuild installed in the app");
    expect(existsSync(join(app, "dist"))).toBe(false);
  });
});
