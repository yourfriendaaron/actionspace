/**
 * `measureFirstLoad`: an app's UI built into a scratch directory and its
 * first load read from the built files (`DSN-28`,
 * `templates/ui-bundle.test.ts`). The app supplies only its build step and,
 * for a build without an `index.html`, its entry files; this measures what a
 * first visit downloads, gzipped at level 9, and finds where each source file
 * was built to by the source maps. Node only.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";

import { firstLoad, htmlEntries, type FirstLoad } from "./bundle.js";

export interface MeasureFirstLoadOptions {
  /** Builds the app's UI into `out`, as ES modules with a source map beside each file. */
  build(out: string): Promise<void>;
  /** The built files a first visit starts from, by path from the build directory; absent or empty reads the built `index.html`. */
  entryFiles?: readonly string[];
}

export interface FirstLoadMeasure {
  /** The first load, read from the built files. */
  readonly load: FirstLoad;
  /** The eager files' bytes, each gzipped at level 9, summed. */
  readonly eagerGzipBytes: number;
  /** The built files built from the source file at `path`, by their source maps. */
  builtFrom(path: string): string[];
  /** Removes the scratch build directory. */
  dispose(): void;
}

/** `path` with its links resolved, so a source map's path and a source path compare. */
function real(path: string): string {
  return existsSync(path) ? realpathSync(path) : path;
}

/** Builds the UI into a scratch directory and reads what a first visit loads from it. */
export async function measureFirstLoad(options: MeasureFirstLoadOptions): Promise<FirstLoadMeasure> {
  const out = realpathSync(mkdtempSync(join(tmpdir(), "ui-bundle-")));
  try {
    await options.build(out);
    const files = readdirSync(out, { recursive: true, encoding: "utf8" })
      .filter((file) => statSync(join(out, file)).isFile())
      .map((file) => file.split(sep).join("/"));
    const html = join(out, "index.html");
    const entryFiles = options.entryFiles ?? [];
    const entries =
      entryFiles.length > 0 ? entryFiles : existsSync(html) ? htmlEntries(readFileSync(html, "utf8")) : [];
    const load = firstLoad({ files, entries, read: (file) => readFileSync(join(out, file), "utf8") });
    const eagerGzipBytes = load.eager.reduce(
      (sum, file) => sum + gzipSync(readFileSync(join(out, file)), { level: 9 }).length,
      0,
    );
    return {
      load,
      eagerGzipBytes,
      builtFrom: (path) =>
        [...load.sources]
          .filter(([, sources]) => sources.some((source) => real(resolve(out, source)) === real(path)))
          .map(([file]) => file),
      dispose: () => rmSync(out, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(out, { recursive: true, force: true });
    throw error;
  }
}
