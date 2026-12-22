/**
 * The `./build` entry, Node only: `buildAppUi` builds an app's signed-in
 * client into the directory its server mounts at `/assets/` (the capability
 * package's `uiDistDir`). The browser entry never imports it.
 *
 * - `app.<hash>.js`: the app's `ui/main.tsx` bundled by esbuild as an ES
 *   module, minified unless asked not to, so the page links one same-origin
 *   script under its nonce.
 * - `chunk.<hash>.js`: what the entry imports with `import()`, split out by
 *   esbuild with the code those imports share, named by esbuild's hash of
 *   its bytes and the chunk names it imports. Carbon's `DatePicker` (with
 *   flatpickr and its locales), the design system's `Calendar` (with
 *   FullCalendar) and its `AgentProse` (with the Markdown parser) are
 *   swapped here for the wrappers in `../lazy/`, which import them, so
 *   they leave the first load with no change to the app's
 *   code and load when the page first goes idle. A chunk may not import the
 *   entry, which is renamed after esbuild names it; the build throws if one
 *   does.
 * - `app.<hash>.css`: the design system's `styles.scss`, its `charts.scss`
 *   unless `charts: false` (an app that draws no `MetricChart`), its
 *   `calendar.scss` when `calendar: true` (an app that draws a `Calendar`),
 *   then the app's own `ui/styles.scss`, compiled with Sass on Carbon's
 *   default theme.
 * - The entry and the stylesheet named by the first 12 hex of their bytes'
 *   sha256, so a server caches every hashed file `immutable`; each script and
 *   the stylesheet with `.br` and `.gz` siblings compressed here. The
 *   capability package's `renderShellHtml` links the entry and stylesheet and
 *   modulepreloads the chunks the entry imports statically; `uiAsset` serves
 *   them all.
 * - `fonts/`: the four Plex faces the stylesheet names by relative URL, so a
 *   `font-src 'self'` page has its typeface.
 *
 * The build is written beside `outDir` and replaces it only once it is
 * whole, so a failed build leaves the last one serving. `outDir` may not be
 * the app's directory or hold it, nor hold a file the build read (the entry,
 * what it imports, each stylesheet), since replacing it would delete them.
 *
 * Every package resolves from the app's directory, as Node resolves it for a
 * file there. `esbuild` is an optional peer of this package, loaded only
 * here: an app that builds its client installs it.
 *
 * ```ts
 * export const buildUi = (outDir?: string) =>
 *   buildAppUi({ appDir: new URL("../", import.meta.url), ...(outDir === undefined ? {} : { outDir: pathToFileURL(`${outDir}/`) }) });
 * ```
 */
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants as zlib, gzip } from "node:zlib";
import { compile } from "sass";

export interface BuildAppUiOptions {
  /** The app's directory, the one holding its `package.json` and `node_modules`. */
  appDir: URL;
  /** The client's entry, relative to `appDir`; `ui/main.tsx` by default. */
  entry?: string;
  /** The app's own stylesheet, relative to `appDir`, last in the cascade; `ui/styles.scss` by default. */
  stylesheet?: string;
  /** Where the build goes, replaced whole once it succeeds; `dist/ui/` under `appDir` by default. Never `appDir`, a directory holding it or one the build reads from. */
  outDir?: URL;
  /** Whether `app.<hash>.css` carries `charts.scss`, the styles a `MetricChart` reads; `true` by default. */
  charts?: boolean;
  /** Whether `app.<hash>.css` carries `calendar.scss`, the styles a `Calendar` reads; `false` by default. */
  calendar?: boolean;
  /** Whether `app.<hash>.js` is minified; `true` by default. */
  minify?: boolean;
}

/** The files `buildAppUi` writes under `fonts/`. */
const FONTS = [
  "IBMPlexMono-Regular.woff2",
  "IBMPlexSans-Light.woff2",
  "IBMPlexSans-Regular.woff2",
  "IBMPlexSans-SemiBold.woff2",
  "LICENSE.txt",
] as const;

/** The faces the first paint draws (body text and headings), which the page preloads so text never swaps in after it paints; `uiAssetPaths` reads them from `fonts/first-paint.json`. */
const FIRST_PAINT_FONTS = ["IBMPlexSans-Regular.woff2", "IBMPlexSans-SemiBold.woff2"] as const;

/** This package's own directory: `src/build/` or `dist/build/` sit two below it. */
const DESIGN_SYSTEM = fileURLToPath(new URL("../../", import.meta.url));

/**
 * `charts.scss` and `calendar.scss` name stylesheets by their package exports
 * (`@carbon/charts-react/styles`, `@fullcalendar/react/skeleton.css`), which
 * Sass's load paths do not read: each resolves to the file its export names,
 * in the design system's own dependencies.
 */
const PACKAGE_STYLES: Readonly<Record<string, readonly [pkg: string, file: string]>> = {
  "@carbon/charts-react/styles": ["@carbon/charts-react", "dist/styles.css"],
  "@fullcalendar/react/skeleton.css": ["@fullcalendar/react", "skeleton.css"],
  "@fullcalendar/react/themes/forma/theme.css": ["@fullcalendar/react", "themes/forma/theme.css"],
};

/** A directory URL, ending in `/`, so a relative path resolves inside it. */
function asDirectory(url: URL): URL {
  return url.href.endsWith("/") ? url : new URL(`${url.href}/`);
}

/** The minimal shape of esbuild's plugin builder this file uses. */
interface PluginBuild {
  onResolve(
    options: { filter: RegExp },
    callback: (args: { path: string; kind: string; resolveDir: string; importer: string; pluginData?: unknown }) => unknown,
  ): void;
  resolve(
    path: string,
    options: { kind: string; resolveDir: string; importer?: string; pluginData?: unknown },
  ): Promise<{ path: string; errors: readonly unknown[] }>;
}

/**
 * Screens import Carbon's icons as `@carbon/react/icons/index.js`, the path
 * TypeScript resolves under `nodenext`. That file is the CommonJS build, which
 * pulls in every icon (about 2 MB); the bundle takes the ES build beside it,
 * so only the icons a screen names are shipped.
 */
const carbonIconsAsModules = {
  name: "carbon-icons-as-modules",
  setup(builder: PluginBuild): void {
    builder.onResolve({ filter: /^@carbon\/react\/icons\/index\.js$/ }, (args) =>
      builder.resolve("@carbon/react/icons/index.esm.js", { kind: args.kind, resolveDir: args.resolveDir }),
    );
  },
};

/** This file's own extension: `src/` runs as TypeScript, `dist/` as JavaScript, and the wrappers sit beside it in either. */
const FROM_SOURCE = import.meta.url.endsWith(".ts");

/** A wrapper under `src/lazy/` or `dist/lazy/`, by its base name. */
function wrapper(name: string): string {
  return fileURLToPath(new URL(`../lazy/${name}${FROM_SOURCE ? ".tsx" : ".js"}`, import.meta.url));
}

/**
 * The modules a first paint does not need, each with the wrapper that takes
 * its place: the wrapper loads it with `import()`, so esbuild puts it, and
 * whatever only it reaches, in a chunk of its own, which the wrapper loads
 * when the page first goes idle (`src/lazy/split.ts`). Carbon's `DatePicker`
 * carries flatpickr and its locales; the design system's `Calendar` carries
 * FullCalendar; its `AgentProse` carries the Markdown parser. An app imports
 * them as it always does.
 */
const SPLIT: readonly { module: (path: string) => boolean; wrapper: string }[] = [
  {
    module: (path) => /[\\/]@carbon[\\/]react[\\/]es[\\/]components[\\/]DatePicker[\\/]DatePicker\.js$/.test(path),
    wrapper: wrapper("date-picker"),
  },
  {
    module: (path) => path === fileURLToPath(new URL(`../calendar/calendar${FROM_SOURCE ? ".tsx" : ".js"}`, import.meta.url)),
    wrapper: wrapper("calendar"),
  },
  {
    module: (path) => path === fileURLToPath(new URL(`../agent-prose${FROM_SOURCE ? ".tsx" : ".js"}`, import.meta.url)),
    wrapper: wrapper("agent-prose"),
  },
];

/** Marks a resolve this plugin asked for, so it does not answer its own question. */
const SPLIT_RESOLVE = Symbol("split-resolve");

/**
 * Resolves each `SPLIT` module to its wrapper, except from the wrapper
 * itself, which gets the module the app's own import resolved to, so the
 * chunk holds the app's copy.
 */
const splitModules = {
  name: "split-modules",
  setup(builder: PluginBuild): void {
    const targets = new Map<string, string>();
    builder.onResolve({ filter: /(?:^|\/)(?:DatePicker|calendar|agent-prose)\.js$/ }, async (args) => {
      if (args.pluginData === SPLIT_RESOLVE) return undefined;
      const found = await builder.resolve(args.path, {
        kind: args.kind,
        resolveDir: args.resolveDir,
        importer: args.importer,
        pluginData: SPLIT_RESOLVE,
      });
      const split = found.errors.length === 0 ? SPLIT.find((entry) => entry.module(found.path)) : undefined;
      if (split === undefined) return undefined;
      if (args.importer === split.wrapper) return { path: targets.get(split.wrapper) ?? found.path };
      targets.set(split.wrapper, found.path);
      return { path: split.wrapper };
    });
  },
};

/** The installed package's directory, as Node finds it from where `require` was made, through pnpm's link. */
function packageDir(require: NodeJS.Require, name: string): string {
  for (const modules of require.resolve.paths(name) ?? []) {
    const dir = join(modules, name);
    if (existsSync(join(dir, "package.json"))) return realpathSync(dir);
  }
  throw new Error(`buildAppUi needs ${name} installed in the app`);
}

/** The `node_modules` holding a package, where pnpm keeps its own dependencies beside it. */
function holderOf(dir: string, name: string): string {
  return name.split("/").reduce((at) => dirname(at), dir);
}

type Esbuild = { build: (options: Record<string, unknown>) => Promise<unknown> };

/** esbuild, as the app installs it. */
async function loadEsbuild(require: NodeJS.Require): Promise<Esbuild> {
  let resolved: string;
  try {
    resolved = require.resolve("esbuild");
  } catch {
    throw new Error("buildAppUi needs esbuild installed in the app");
  }
  const loaded = (await import(pathToFileURL(resolved).href)) as Partial<Esbuild> & { default?: Esbuild };
  return typeof loaded.build === "function" ? (loaded as Esbuild) : (loaded.default as Esbuild);
}

/**
 * Whether `dir` is `path` or one of its ancestors, judged by file identity (device and inode), so a symlink, a
 * duplicate slash or a case-insensitive file system cannot pass a different spelling of the same directory.
 */
function holds(dir: string, path: string): boolean {
  const target = statSync(dir, { throwIfNoEntry: false });
  if (target === undefined) return false;
  for (let at = resolve(path); ; at = dirname(at)) {
    const seen = statSync(at, { throwIfNoEntry: false });
    if (seen !== undefined && seen.dev === target.dev && seen.ino === target.ino) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * The first of `files` that emptying `dir` would remove, judged by file
 * identity as `holds` is: one under `dir`, or one reached through a link that
 * is, since esbuild reports a linked module by its target.
 */
function removedWith(dir: string, files: readonly string[]): string | undefined {
  if (!existsSync(dir)) return undefined;
  const links = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isSymbolicLink());
  const roots = [dir, ...links.map((entry) => join(entry.parentPath, entry.name))];
  const identity = (path: string): string | undefined => {
    const seen = statSync(path, { throwIfNoEntry: false });
    return seen === undefined ? undefined : `${String(seen.dev)}:${String(seen.ino)}`;
  };
  const removed = new Set(roots.map(identity).filter((id) => id !== undefined));
  const known = new Map<string, boolean>();
  const under = (path: string): boolean => {
    const answer = known.get(path);
    if (answer !== undefined) return answer;
    const id = identity(path);
    const up = dirname(path);
    const found = (id !== undefined && removed.has(id)) || (up !== path && under(up));
    known.set(path, found);
    return found;
  };
  return files.find((file) => under(resolve(file)));
}

export async function buildAppUi(options: BuildAppUiOptions): Promise<void> {
  const appDir = asDirectory(options.appDir);
  const app = fileURLToPath(appDir);
  const outDir = resolve(fileURLToPath(asDirectory(options.outDir ?? new URL("dist/ui/", appDir))));
  if (holds(outDir, app)) {
    throw new Error(`buildAppUi replaces outDir whole, so it may not be the app's directory or hold it: ${outDir}`);
  }
  const require = createRequire(new URL("package.json", appDir));
  const esbuild = await loadEsbuild(require);

  const packageStylesImporter = {
    findFileUrl(url: string): URL | null {
      const target = Object.hasOwn(PACKAGE_STYLES, url) ? PACKAGE_STYLES[url] : undefined;
      if (target === undefined) return null;
      const [pkg, file] = target;
      return pathToFileURL(join(packageDir(createRequire(join(DESIGN_SYSTEM, "package.json")), pkg), file));
    },
  };
  const loadPaths = [
    join(app, "node_modules"),
    holderOf(packageDir(require, "@carbon/styles"), "@carbon/styles"),
    holderOf(packageDir(require, "@carbon/react"), "@carbon/react"),
  ];
  /** Every file the build read, by the path its tool reports. */
  const read: string[] = [];
  const compileStylesheet = (entry: string): string => {
    const { css, loadedUrls } = compile(entry, {
      style: "compressed",
      // No byte-order mark or @charset: the stylesheets are joined into one UTF-8 file, where a mark mid-file breaks the rule after it.
      charset: false,
      sourceMap: false,
      quietDeps: true,
      silenceDeprecations: ["import"],
      importers: [packageStylesImporter],
      loadPaths,
    });
    read.push(...loadedUrls.filter((url) => url.protocol === "file:").map((url) => fileURLToPath(url)));
    return css;
  };

  // Built beside outDir, a sibling so the swap is a rename on one file system.
  // The old build moves aside before the new one moves in, so a failed swap leaves one of them in place.
  const building = `${outDir}.building-${randomUUID()}`;
  try {
    await buildInto(building);
    const lost = removedWith(outDir, read);
    if (lost !== undefined) throw new Error(`buildAppUi replaces outDir whole, and the build reads ${lost} from it: ${outDir}`);
  } catch (error) {
    rmSync(building, { recursive: true, force: true });
    throw error;
  }
  const retired = `${outDir}.retired-${randomUUID()}`;
  if (existsSync(outDir)) renameSync(outDir, retired);
  renameSync(building, outDir);
  rmSync(retired, { recursive: true, force: true });

  async function buildInto(dir: string): Promise<void> {
    mkdirSync(join(dir, "fonts"), { recursive: true });

    const { outputFiles, metafile } = (await esbuild.build({
      absWorkingDir: app,
      entryPoints: [join(app, options.entry ?? "ui/main.tsx")],
      outdir: dir,
      entryNames: ENTRY_OUTPUT.slice(0, -".js".length),
      chunkNames: "chunk.[hash]",
      splitting: true,
      write: false,
      metafile: true,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      minify: options.minify ?? true,
      jsx: "automatic",
      legalComments: "eof",
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [carbonIconsAsModules, splitModules],
      logLevel: "warning",
    })) as BuildResult;
    read.push(...Object.keys(metafile.inputs).map((path) => resolve(app, path)));
    // Compressed on the thread pool while Sass compiles; awaited below, so a Sass failure leaves its rejection handled.
    const scriptFiles = Promise.all(scriptOutputs(outputFiles, metafile)).then((files) => files.flat());
    scriptFiles.catch(() => undefined);

    // In cascade order: the system first, the app's layout last.
    const stylesheets = [
      join(DESIGN_SYSTEM, "styles.scss"),
      ...(options.charts === false ? [] : [join(DESIGN_SYSTEM, "charts.scss")]),
      ...(options.calendar === true ? [join(DESIGN_SYSTEM, "calendar.scss")] : []),
      join(app, options.stylesheet ?? "ui/styles.scss"),
    ];
    const css = Buffer.from(`${stylesheets.map((entry) => compileStylesheet(entry)).join("\n")}\n`);

    for (const files of await Promise.all([scriptFiles, compressedFiles(hashedName("css", css), css)])) {
      for (const [name, bytes] of files) writeFileSync(join(dir, name), bytes);
    }

    for (const font of FONTS) {
      copyFileSync(join(DESIGN_SYSTEM, "fonts", font), join(dir, "fonts", font));
    }
    writeFileSync(join(dir, "fonts", "first-paint.json"), `${JSON.stringify(FIRST_PAINT_FONTS)}\n`);
  }
}

/** The entry as esbuild writes it, before it is renamed by its bytes. */
const ENTRY_OUTPUT = "app.js";

/** The parts of esbuild's answer this file reads, with `write: false` and `metafile: true`. */
interface BuildResult {
  outputFiles: readonly { path: string; contents: Uint8Array }[];
  metafile: { inputs: Record<string, unknown>; outputs: Record<string, { imports: readonly { path: string }[] }> };
}

/**
 * The built scripts, each with its siblings: the entry renamed
 * `app.<hash>.js` by its bytes, each chunk under the `chunk.<hash>.js` name
 * esbuild gave it. esbuild's chunk hash covers the chunk's bytes and the
 * names of the chunks it imports, so a chunk whose bytes change is renamed
 * and so is every file that names it, the entry last; nothing may name the
 * entry, since it is renamed after esbuild has written the names.
 */
function scriptOutputs(outputFiles: BuildResult["outputFiles"], metafile: BuildResult["metafile"]): Promise<[string, Buffer][]>[] {
  const outputs = Object.entries(metafile.outputs);
  // By its name: a chunk esbuild splits off at an `import()` carries an `entryPoint` too.
  const entry = outputs.find(([path]) => basename(path) === ENTRY_OUTPUT)?.[0];
  const naming = outputs.find(([, output]) => output.imports.some((imported) => imported.path === entry))?.[0];
  if (naming !== undefined) {
    throw new Error(`buildAppUi: ${basename(naming)} imports the client's entry; move what it shares with the entry into a module of its own`);
  }
  return outputFiles
    .filter((file) => file.path.endsWith(".js"))
    .map((file) => {
      const bytes = Buffer.from(file.contents);
      const name = basename(file.path);
      return compressedFiles(name === ENTRY_OUTPUT ? hashedName("js", bytes) : name, bytes);
    });
}

/** `app.<hash>.<extension>`, the hash the first 12 hex of the bytes' sha256: the shape the capability package's `UI_ASSET_FILES` serves. */
function hashedName(extension: "js" | "css", bytes: Buffer): string {
  return `app.${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}.${extension}`;
}

/**
 * A file and its `.br` (quality 11) and `.gz` (level 9) siblings, by name:
 * compressed once here, so a server sends them without compressing.
 */
async function compressedFiles(name: string, bytes: Buffer): Promise<[string, Buffer][]> {
  const [br, gz] = await Promise.all([
    promisify(brotliCompress)(bytes, {
      params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT, [zlib.BROTLI_PARAM_SIZE_HINT]: bytes.length },
    }),
    promisify(gzip)(bytes, { level: 9 }),
  ]);
  return [
    [name, bytes],
    [`${name}.br`, br],
    [`${name}.gz`, gz],
  ];
}
