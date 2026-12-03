/**
 * The one HTML document the server answers for every signed-in page path, and
 * the files under `dist/ui/` it may serve at `/assets/`. The client
 * (`ui/main.tsx` by default) mounts into the root and routes on the History API, so every
 * page path gets this same document.
 *
 * - The environment is server-side configuration, written as `data-environment`
 *   on the root for the client's indicator. Production shows none; any other
 *   value shows one, and the server reads an unset environment as production.
 * - The running build stamp, when given, is `data-build` on the root: the
 *   same stamp the REST surface answers in `Actionspace-Build` (`API-20`),
 *   which the live client reads as the page's build (`DSN-18`).
 * - `noindex` in the page metadata (`SEC-16`); the header is the security
 *   headers module's.
 * - The page links the build's content-hashed `app.<hash>.js` and
 *   `app.<hash>.css`, read from the build directory on each render, so a new
 *   build is linked at once and each name is cached `immutable`. The chunks
 *   the script imports statically (`chunk.<hash>.js`) are module preloads
 *   beside it, so the browser fetches them with it rather than after it; a
 *   chunk the script loads with `import()` is fetched when the page asks for
 *   it. `uiAsset` answers `/assets/*` from the same directory.
 *
 * SECURITY (`SEC-07`): every interpolated value is escaped for an HTML
 * attribute or text, and the page carries no inline script or style: one
 * same-origin script under the request's nonce, its same-origin module
 * preloads, one same-origin stylesheet and the two same-origin favicons
 * (`src/surfaces/security-headers.ts`).
 * SECURITY (boot data, `SEC-07`): the app's `bootData`, when given, rides in
 * the page as one JSON data block after the root, so the client's first
 * reads wait on no round trip of their own. It holds only answers the
 * signed-in person could fetch themselves under this request's session. The
 * block is `type="application/json"`, which the browser never runs, so the
 * CSP's `script-src 'self'` needs no nonce or hash for it; its JSON escapes
 * `<`, `>`, `&`, U+2028 and U+2029, so no value can close the block or open
 * a comment in it.
 * SECURITY (`SEC-01`): `uiAsset` serves only a name the exact allowlist
 * matches, and refuses anything else before touching the filesystem.
 */

import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** The values the shell writes into the page. */
export interface ShellOptions {
  /** The build directory (`uiDistDir(appDir)`), whose `app.<hash>.js` and `app.<hash>.css` the page links. */
  distDir: URL;
  environment: "local" | "production";
  productName: string;
  /** The request's CSP nonce, for the one module script. */
  scriptNonce: string;
  /** The signed-in person's scopes, written as `data-scopes` (space separated) when given. */
  scopes?: readonly string[];
  /** The signed-in person, written as `data-person-id` and `data-person-name` when given. */
  person?: { id: string; name: string };
  /**
   * The running build stamp (`AUD-06c`), the one `mountRest`'s `build.stamp`
   * sends as `Actionspace-Build` (`API-20`), written as `data-build` when
   * given. The live client (`createLiveClient`, `LiveProvider`) reads it as
   * the bundle's build, so the page's next answer from another build
   * schedules its reload (`DSN-18`).
   */
  build?: string;
  /**
   * The app's boot data: answers the client's first `GET`s take from the page
   * instead of the network, each keyed by the URL the client requests (the
   * path with its query as the API client writes it, `/v1/setup`) and each a
   * JSON object or array. Written as one non-executing
   * `<script type="application/json" id="boot-data">`, which `mountApp`
   * reads; none is written when absent or empty.
   *
   * SECURITY: hold only the answer the signed-in person would get from that
   * same URL under this request's session, computed for this request and
   * never kept across requests. The page then shows nothing they could not
   * already fetch. Answer the page `Cache-Control: private, no-store`
   * (`API-18a`): a page the browser may store can be shown again on a later
   * navigation, to whoever is signed in by then.
   */
  bootData?: Readonly<Record<string, object>>;
}

/** The id of the boot data block, the one name `mountApp` reads. */
const BOOT_DATA_ELEMENT_ID = "boot-data";

/** The characters a JSON text in a data block may not carry raw: `<` ends it (`</script>`) or opens `<!--`; the rest keep it inert anywhere. */
const SCRIPT_DATA_UNSAFE = new RegExp("[<>&" + String.fromCodePoint(0x2028, 0x2029) + "]", "g");

/**
 * `value` as JSON that cannot leave a `<script>` data block (`SEC-07`): each
 * unsafe character becomes its `\u` escape, which `JSON.parse` reads back as
 * the same character.
 */
function scriptDataJson(value: unknown): string {
  return JSON.stringify(value).replace(SCRIPT_DATA_UNSAFE, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** One kind of file the server may serve from `uiDistDir()` at `/assets/<name>`. */
export interface UiAssetFile {
  /** The path under `dist/ui/`: a literal name, or a pattern for a family of files. */
  name: string | RegExp;
  contentType: string;
  /** Its `Cache-Control`, always `private`: the session kit may set a cookie on any answer, so no shared cache may store one. */
  cacheControl: string;
  /** Whether the build writes its `.br` and `.gz` siblings, one of which is sent when `Accept-Encoding` takes it. */
  precompressed: boolean;
}

/** A hashed name's bytes never change, so a year and `immutable`: a new build is a new name. */
const HASHED_CACHE = "private, max-age=31536000, immutable";

/** The bundle, then the stylesheet: the two files the page links, each `app.` and the first 12 hex of its bytes' sha256. */
const SCRIPT_FILE: UiAssetFile = { name: /^app\.[0-9a-f]{12}\.js$/, contentType: "text/javascript; charset=utf-8", cacheControl: HASHED_CACHE, precompressed: true };
const STYLESHEET_FILE: UiAssetFile = { name: /^app\.[0-9a-f]{12}\.css$/, contentType: "text/css; charset=utf-8", cacheControl: HASHED_CACHE, precompressed: true };
/** A chunk the bundle imports, statically or with `import()`: `chunk.` and esbuild's content hash, 8 characters of base32. */
const CHUNK_FILE: UiAssetFile = { name: /^chunk\.[A-Z2-7]{8}\.js$/, contentType: "text/javascript; charset=utf-8", cacheControl: HASHED_CACHE, precompressed: true };

/** What `/assets/*` may serve; anything else under `dist/ui/` is not served. */
export const UI_ASSET_FILES: readonly UiAssetFile[] = [
  SCRIPT_FILE,
  CHUNK_FILE,
  STYLESHEET_FILE,
  // The faces keep fixed names, since the stylesheet names them by relative URL: kept a day.
  { name: /^fonts\/IBMPlex(?:Sans|Mono)-[A-Za-z]+\.woff2$/, contentType: "font/woff2", cacheControl: "private, max-age=86400", precompressed: false },
];

function uiAssetFile(path: string): UiAssetFile | undefined {
  return UI_ASSET_FILES.find((entry) => (typeof entry.name === "string" ? entry.name === path : entry.name.test(path)));
}

/** The content type for a path under `dist/ui/`, or `undefined` when it is not served. */
export function uiAssetContentType(path: string): string | undefined {
  return uiAssetFile(path)?.contentType;
}

/** A content coding a precompressed sibling is written in. */
export type ContentCoding = "br" | "gzip";

/**
 * The coding to send: brotli, else gzip, among those `Accept-Encoding` names
 * without `q=0`; `*` names every coding the header does not refuse by name.
 * None means identity.
 */
export function acceptedCoding(header: string | undefined): ContentCoding | undefined {
  const accepted = new Set<string>();
  const refused = new Set<string>();
  for (const part of (header ?? "").toLowerCase().split(",")) {
    const [token = "", ...params] = part.split(";").map((piece) => piece.trim());
    const quality = params.find((param) => param.startsWith("q="));
    (quality === undefined || Number(quality.slice(2)) > 0 ? accepted : refused).add(token);
  }
  return (["br", "gzip"] as const).find((coding) => accepted.has(coding) || (accepted.has("*") && !refused.has(coding)));
}

/** A `/assets/*` answer, status 200: the bytes and the headers to send them with. */
export interface UiAssetResponse {
  body: Uint8Array<ArrayBuffer>;
  headers: Record<string, string>;
}

const SIBLING: Record<ContentCoding, string> = { br: ".br", gzip: ".gz" };

/** A file's bytes, or `undefined` when there is no such file. */
async function readIfPresent(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A view of a buffer's bytes for a response body, without copying them. */
function bytesOf(buffer: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buffer.buffer as ArrayBuffer, buffer.byteOffset, buffer.byteLength);
}

/**
 * The answer to `GET /assets/<path>` from the build in `distDir`, or
 * `undefined` (the route's 404) for a path the allowlist does not match or a
 * file the build does not hold. A hashed file goes as its `.br` or `.gz`
 * sibling when `acceptEncoding` takes that coding and the build wrote it,
 * with `Vary: Accept-Encoding`; a font goes as it is.
 *
 * ```ts
 * app.get("/assets/*", async (c) => {
 *   const asset = await uiAsset(uiDistDir(appDir), c.req.path.slice("/assets/".length), c.req.header("accept-encoding"));
 *   return asset === undefined ? c.notFound() : c.body(asset.body, 200, asset.headers);
 * });
 * ```
 */
export async function uiAsset(distDir: URL, path: string, acceptEncoding: string | undefined): Promise<UiAssetResponse | undefined> {
  const file = uiAssetFile(path);
  if (file === undefined) return undefined;
  const at = fileURLToPath(new URL(path, asDirectory(distDir)));
  const headers: Record<string, string> = { "content-type": file.contentType, "cache-control": file.cacheControl };
  if (file.precompressed) {
    headers.vary = "Accept-Encoding";
    const coding = acceptedCoding(acceptEncoding);
    const coded = coding === undefined ? undefined : await readIfPresent(`${at}${SIBLING[coding]}`);
    if (coding !== undefined && coded !== undefined) return { body: bytesOf(coded), headers: { ...headers, "content-encoding": coding } };
  }
  const raw = await readIfPresent(at);
  return raw === undefined ? undefined : { body: bytesOf(raw), headers };
}

function asDirectory(url: URL): URL {
  return url.href.endsWith("/") ? url : new URL(`${url.href}/`);
}

/** `dist/ui/` under the app's directory, where the app's UI build writes the client. */
export function uiDistDir(appDir: URL): URL {
  return new URL("dist/ui/", asDirectory(appDir));
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape text for an HTML text node or a quoted attribute value. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

/** The one built file `file` matches; a missing or doubled one throws, so a page never links a name that 404s. */
function builtName(names: readonly string[], file: UiAssetFile, dir: URL): string {
  const found = names.filter((name) => (file.name as RegExp).test(name));
  if (found.length !== 1) {
    throw new Error(`uiAssetPaths found ${String(found.length)} files matching ${String(file.name)} in ${fileURLToPath(dir)}, not one: run buildAppUi`);
  }
  return found[0] as string;
}

/** The hashed files a page links, as `/assets/<name>` paths. */
export interface UiAssetPaths {
  script: string;
  stylesheet: string;
  /** The chunks `script` imports statically, transitively, which the page preloads beside it so none waits on another. */
  preloads: readonly string[];
  /** The fonts the first paint draws, as the build lists them in `fonts/first-paint.json`, which the page preloads so text never swaps in after it paints. */
  fonts: readonly string[];
}

/** The fonts `fonts/first-paint.json` lists that the build wrote and `/assets/*` serves; none when the build wrote no list. */
function firstPaintFonts(dir: URL): readonly string[] {
  let listed: unknown;
  try {
    listed = JSON.parse(readFileSync(new URL("fonts/first-paint.json", dir), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (!Array.isArray(listed)) return [];
  let built: string[];
  try {
    built = readdirSync(new URL("fonts/", dir));
  } catch {
    return [];
  }
  return listed.filter((name): name is string => typeof name === "string" && built.includes(name) && uiAssetFile(`fonts/${name}`)?.contentType === "font/woff2").map((name) => `/assets/fonts/${name}`);
}

/** A static import of a chunk, `import … from "./chunk.<hash>.js"` or `import "./chunk.<hash>.js"`, as esbuild writes one; never an `import()`. */
const STATIC_CHUNK_IMPORT = /\b(?:from|import)\s*["']\.\/(chunk\.[A-Z2-7]{8}\.js)["']/g;

/** The static chunk imports under each built entry's path, read once: a hashed name's bytes never change. */
const preloadsByEntry = new Map<string, readonly string[]>();

/**
 * The chunks `entry` imports statically, transitively, each once, in the
 * order they are first named. Only a chunk the build wrote counts, so text in
 * the bundle that merely looks like an import never sends a page to a file
 * that is not there.
 */
function staticChunks(dir: URL, entry: string, built: readonly string[]): readonly string[] {
  const key = fileURLToPath(new URL(entry, dir));
  const known = preloadsByEntry.get(key);
  if (known !== undefined) return known;
  const found: string[] = [];
  const read = (file: string): void => {
    for (const [, chunk] of readFileSync(new URL(file, dir), "utf8").matchAll(STATIC_CHUNK_IMPORT)) {
      if (chunk === undefined || found.includes(chunk) || !built.includes(chunk)) continue;
      found.push(chunk);
      read(chunk);
    }
  };
  read(entry);
  preloadsByEntry.set(key, found);
  return found;
}

/**
 * The paths of the build's `app.<hash>.js` and `app.<hash>.css` under
 * `/assets/`, and of the chunks the script imports statically, read from
 * `distDir` on each call, for any server-rendered page that links them
 * (`renderShellHtml` reads them here). A missing or doubled file throws
 * naming `buildAppUi`.
 */
export function uiAssetPaths(distDir: URL): UiAssetPaths {
  const dir = asDirectory(distDir);
  let built: string[];
  try {
    built = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    built = [];
  }
  const script = builtName(built, SCRIPT_FILE, dir);
  return {
    script: `/assets/${script}`,
    stylesheet: `/assets/${builtName(built, STYLESHEET_FILE, dir)}`,
    preloads: staticChunks(dir, script, built).map((chunk) => `/assets/${chunk}`),
    fonts: firstPaintFonts(dir),
  };
}

export function renderShellHtml(options: ShellOptions): string {
  const { script, stylesheet, preloads, fonts } = uiAssetPaths(options.distDir);
  const environment = escapeHtml(options.environment);
  const productName = escapeHtml(options.productName);
  const nonce = escapeHtml(options.scriptNonce);
  const rootAttributes = [
    `data-environment="${environment}"`,
    `data-product-name="${productName}"`,
    ...(options.scopes === undefined ? [] : [`data-scopes="${escapeHtml(options.scopes.join(" "))}"`]),
    ...(options.person === undefined
      ? []
      : [`data-person-id="${escapeHtml(options.person.id)}"`, `data-person-name="${escapeHtml(options.person.name)}"`]),
    ...(options.build === undefined ? [] : [`data-build="${escapeHtml(options.build)}"`]),
  ].join(" ");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="robots" content="noindex, nofollow">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">',
    `<title>${productName}</title>`,
    '<link rel="icon" href="/favicon.ico" sizes="32x32">',
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
    ...fonts.map((font) => `<link rel="preload" href="${font}" as="font" type="font/woff2" crossorigin>`),
    `<link rel="stylesheet" href="${stylesheet}">`,
    `<script type="module" src="${script}" nonce="${nonce}"></script>`,
    ...preloads.map((chunk) => `<link rel="modulepreload" href="${chunk}">`),
    "</head>",
    "<body>",
    `<div id="root" ${rootAttributes}></div>`,
    ...(options.bootData === undefined || Object.keys(options.bootData).length === 0
      ? []
      : [`<script type="application/json" id="${BOOT_DATA_ELEMENT_ID}">${scriptDataJson(options.bootData)}</script>`]),
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
