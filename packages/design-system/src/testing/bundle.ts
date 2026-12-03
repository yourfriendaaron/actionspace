/**
 * The first load of a built app, read from its built files alone (`DSN-28`,
 * `templates/ui-bundle.test.ts`). No bundler's manifest or metafile is read,
 * so a vite build and an esbuild build are measured the same way.
 *
 * A first visit loads the entry scripts and module preloads, and every file
 * they import statically, transitively: `import … from "./x.js"`,
 * `import "./x.js"` and `export … from "./x.js"`. A file named only by
 * `import("./x.js")` loads later, on demand. Each built file's source map
 * names the source files it was built from, which is how a lazy page is found
 * in the build without knowing the bundler's file names.
 *
 * The import scan reads built ES modules as text. A specifier is a plain
 * string, never a template with `${`, which is what every bundler writes.
 */

/** A string literal in any of the three quotes, without interpolation. */
const SPECIFIER = String.raw`(?:"([^"\n]+)"|'([^'\n]+)'|` + "`([^`$\\n]+)`)";
/**
 * Where an import or export declaration can start: the start of the file, or
 * after whitespace, `;`, `}` or a comment's closing `/`. A declaration never
 * follows `@` or a quote, so `"@import"?a:b` in a bundled dependency's string
 * is not read as `import "?a:b"`.
 */
const STATEMENT_START = String.raw`(?<=^|[\s;}/])`;
/** Not a property (`x.import`), part of a longer name, or inside a string (`"@import("`). */
const KEYWORD_START = String.raw`(?<![.\w$@"'\`])`;
/** `import … from "x"`, `import "x"`, `export … from "x"`. */
const STATIC_IMPORT = new RegExp(
  String.raw`${STATEMENT_START}(?:import\s*(?:[\w$*{}\s,]+?\s*from\s*)?|export\s*[\w$*{}\s,]*?\s*from\s*)${SPECIFIER}`,
  "g",
);
/** `import("x")`, with an optional second argument. */
const DYNAMIC_IMPORT = new RegExp(String.raw`${KEYWORD_START}import\s*\(\s*${SPECIFIER}\s*[,)]`, "g");

/** The specifiers a built ES module imports, each once, in source order. */
function builtImports(code: string): { readonly static: readonly string[]; readonly dynamic: readonly string[] } {
  const specifiers = (pattern: RegExp): string[] => [
    ...new Set([...code.matchAll(pattern)].map((match) => match[1] ?? match[2] ?? match[3] ?? "")),
  ];
  return { static: specifiers(STATIC_IMPORT), dynamic: specifiers(DYNAMIC_IMPORT) };
}

/** `path` with `.` and `..` segments folded; a leading `..` that cannot fold stays. */
function normalize(path: string): string {
  const absolute = path.startsWith("/");
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." && out.length > 0 && out[out.length - 1] !== "..") out.pop();
    else if (segment !== ".." || !absolute) out.push(segment);
  }
  return `${absolute ? "/" : ""}${out.join("/")}`;
}

/** `path` read from the directory that holds `file`, both relative to the build directory. */
function beside(file: string, path: string): string {
  const slash = file.lastIndexOf("/");
  return normalize(slash === -1 ? path : `${file.slice(0, slash)}/${path}`);
}

/** Whether `value` is a URL with a scheme (`https:`, `webpack:`) rather than a path. */
function hasScheme(value: string): boolean {
  return /^[a-z][a-z\d+.-]*:/i.test(value);
}

/** The `src` of each module script and the `href` of each module preload in a built `index.html`, in page order. */
export function htmlEntries(html: string): string[] {
  const attribute = (tag: string, name: string): string | undefined =>
    new RegExp(String.raw`\s${name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))`, "i")
      .exec(tag)
      ?.slice(1)
      .find((value) => value !== undefined);
  const entries: string[] = [];
  for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    const isScript = /^<script/i.test(tag);
    const kind = attribute(tag, isScript ? "type" : "rel");
    if (kind?.toLowerCase() !== (isScript ? "module" : "modulepreload")) continue;
    const url = attribute(tag, isScript ? "src" : "href");
    if (url !== undefined && url !== "") entries.push(url);
  }
  return entries;
}

export interface FirstLoadOptions {
  /** Every file the build wrote, by its path from the build directory, with `/` between segments. */
  readonly files: readonly string[];
  /** The text of one of `files`. */
  read(file: string): string;
  /**
   * What a first visit loads before the first screen: the built
   * `index.html`'s entries (`htmlEntries`), or the entry files of an app
   * without one. A URL that carries the app's base before the built path
   * names that built file.
   */
  readonly entries: readonly string[];
}

export interface FirstLoad {
  /** The built files a first visit loads: each entry, then every file reached by static imports from it. */
  readonly eager: readonly string[];
  /** The built files some built file loads with `import()`, wherever else they are imported from. */
  readonly lazy: readonly string[];
  /** Each entry or import that names no file of this build, as written: an external module, or another build's file. */
  readonly foreign: readonly string[];
  /**
   * The source files each built file was built from, by the source map
   * beside it (`<file>.map`), as paths from the build directory (a URL with a
   * scheme stays as written). A built file without a map is absent.
   */
  readonly sources: ReadonlyMap<string, readonly string[]>;
}

/** What a first visit to the built app loads, and what it leaves to `import()`. */
export function firstLoad(options: FirstLoadOptions): FirstLoad {
  const files = new Set(options.files);
  const foreign = new Set<string>();

  /** The built file a URL or path names, without its query or fragment. */
  const byUrl = (url: string): string | undefined => {
    const path = url.replace(/[?#].*$/, "");
    const bare = path.replace(/^\/+/, "");
    if (files.has(bare)) return bare;
    return options.files.find((file) => path.endsWith(`/${file}`));
  };
  /** The built file `specifier` names, imported from `importer`. */
  const resolve = (importer: string, specifier: string): string | undefined => {
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      const path = beside(importer, specifier);
      return files.has(path) ? path : undefined;
    }
    if (specifier.startsWith("/") || hasScheme(specifier)) return byUrl(specifier);
    return undefined;
  };

  const eager: string[] = [];
  const lazy = new Set<string>();
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const entry of options.entries) {
    const file = byUrl(entry);
    if (file === undefined) foreign.add(entry);
    else queue.push(file);
  }
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    eager.push(file);
    const imports = builtImports(options.read(file));
    for (const specifier of imports.static) {
      const target = resolve(file, specifier);
      if (target === undefined) foreign.add(specifier);
      else queue.push(target);
    }
  }
  for (const file of options.files) {
    if (!/\.m?js$/.test(file)) continue;
    for (const specifier of builtImports(options.read(file)).dynamic) {
      const target = resolve(file, specifier);
      if (target !== undefined) lazy.add(target);
    }
  }

  const sources = new Map<string, readonly string[]>();
  for (const file of options.files) {
    if (!/\.m?js$/.test(file) || !files.has(`${file}.map`)) continue;
    const map = JSON.parse(options.read(`${file}.map`)) as { sources?: unknown; sourceRoot?: unknown };
    const root = typeof map.sourceRoot === "string" ? map.sourceRoot : "";
    const listed = Array.isArray(map.sources) ? map.sources.filter((source): source is string => typeof source === "string") : [];
    sources.set(
      file,
      listed.map((source) => {
        const path = root === "" || hasScheme(source) || source.startsWith("/") ? source : `${root.replace(/\/?$/, "/")}${source}`;
        if (hasScheme(path) || path.startsWith("/")) return path;
        return beside(file, path) || ".";
      }),
    );
  }

  return { eager, lazy: [...lazy], foreign: [...foreign], sources };
}
