import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { fixtureUiBuild } from "@yourfriendaaron/capability/testing";
import { UI_ASSET_FILES, acceptedCoding, renderShellHtml, uiAsset, uiAssetContentType, uiAssetPaths, uiDistDir } from "@yourfriendaaron/capability/ui-shell";

const SCRIPT = "app.0123456789ab.js";
const STYLESHEET = "app.fedcba987654.css";

const scratch = mkdtempSync(join(tmpdir(), "ui-shell-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A build directory holding the given files, each holding its own name. */
function build(name: string, files: readonly string[]): URL {
  const dir = join(scratch, name);
  mkdirSync(join(dir, "fonts"), { recursive: true });
  for (const file of files) writeFileSync(join(dir, file), file);
  return pathToFileURL(dir);
}

const distDir = build("built", [SCRIPT, `${SCRIPT}.br`, `${SCRIPT}.gz`, STYLESHEET, `${STYLESHEET}.gz`, "fonts/IBMPlexSans-Regular.woff2", "fonts/LICENSE.txt"]);

describe("renderShellHtml", () => {
  const html = renderShellHtml({ distDir, environment: "local", productName: "Acme Orders", scriptNonce: "n0nce" });

  // Catches a page linking a fixed or stale name that the server 404s or a cache holds past a deploy.
  it("links the build's hashed stylesheet and module script under the nonce", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain(`<link rel="stylesheet" href="/assets/${STYLESHEET}">`);
    expect(html).toContain(`<script type="module" src="/assets/${SCRIPT}" nonce="n0nce"></script>`);
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(html).toContain('<link rel="icon" href="/favicon.ico" sizes="32x32">');
    expect(html).toContain('<div id="root" data-environment="local" data-product-name="Acme Orders"></div>');
  });

  // Catches a server that renders a page linking nothing (or an old name) when the build is missing, half-written or doubled.
  it("throws, naming buildAppUi, when the build is missing or holds no single bundle and stylesheet", () => {
    const page = { environment: "local", productName: "Acme", scriptNonce: "n" } as const;
    expect(() => renderShellHtml({ ...page, distDir: pathToFileURL(join(scratch, "never-built")) })).toThrow("run buildAppUi");
    expect(() => renderShellHtml({ ...page, distDir: build("unhashed", ["app.js", "app.css"]) })).toThrow("run buildAppUi");
    expect(() => renderShellHtml({ ...page, distDir: build("no-css", [SCRIPT]) })).toThrow("run buildAppUi");
    expect(() => renderShellHtml({ ...page, distDir: build("doubled", [SCRIPT, "app.aaaaaaaaaaaa.js", STYLESHEET]) })).toThrow("run buildAppUi");
  });

  // Catches text that swaps to its font after the first paint, a preload of a font the build never wrote (a 404 on every load), and a listed name the asset route would not serve.
  it("preloads the first-paint fonts the build lists, only those it wrote, before the stylesheet", () => {
    const dir = build("fonts-listed", [SCRIPT, STYLESHEET, "fonts/IBMPlexSans-Regular.woff2"]);
    writeFileSync(join(fileURLToPath(dir), "fonts", "first-paint.json"), JSON.stringify(["IBMPlexSans-Regular.woff2", "IBMPlexSans-SemiBold.woff2", "../app.css"]));
    const page = renderShellHtml({ distDir: dir, environment: "local", productName: "Acme", scriptNonce: "n" });
    const preload = '<link rel="preload" href="/assets/fonts/IBMPlexSans-Regular.woff2" as="font" type="font/woff2" crossorigin>';
    expect(page).toContain(preload);
    expect(page.indexOf(preload)).toBeLessThan(page.indexOf('rel="stylesheet"'));
    expect(page.match(/rel="preload"/g)).toHaveLength(1);
    expect(uiAssetPaths(distDir).fonts).toEqual([]);
  });

  // Catches a second server-rendered page having no way to link the hashed names but reading the directory itself.
  it("gives any other page the same hashed paths through uiAssetPaths, and the same refusal when unbuilt", () => {
    expect(uiAssetPaths(distDir)).toEqual({ script: `/assets/${SCRIPT}`, stylesheet: `/assets/${STYLESHEET}`, preloads: [], fonts: [] });
    expect(() => uiAssetPaths(build("half", [STYLESHEET]))).toThrow("run buildAppUi");
  });

  // Catches a split build whose shared chunks the browser finds only after the bundle arrives (a round trip more before the first paint), a page that fetches an on-demand chunk on first load, and every page failing on import-shaped text in the bundle.
  it("preloads the chunks the bundle imports statically, transitively, and never one it loads with import()", async () => {
    const dir = join(scratch, "split");
    mkdirSync(dir, { recursive: true });
    const files: Record<string, string> = {
      [SCRIPT]: 'import{a as b}from"./chunk.AAAAAAAA.js";import"./chunk.BBBBBBBB.js";const p=()=>import("./chunk.DDDDDDDD.js");const t=`from "./chunk.ZZZZZZZZ.js"`;export{b,p,t};',
      "chunk.AAAAAAAA.js": 'import{c}from "./chunk.CCCCCCCC.js";const a=()=>import("./chunk.EEEEEEEE.js");export{a,c};',
      "chunk.BBBBBBBB.js": 'import{c}from"./chunk.CCCCCCCC.js";export{c};',
      "chunk.CCCCCCCC.js": "export const c=1;",
      "chunk.DDDDDDDD.js": 'import{c}from"./chunk.CCCCCCCC.js";export{c};',
      "chunk.EEEEEEEE.js": "export const e=1;",
      [STYLESHEET]: "",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    writeFileSync(join(dir, "chunk.AAAAAAAA.js.br"), "coded");
    const split = pathToFileURL(dir);
    expect(uiAssetPaths(split).preloads).toEqual(["/assets/chunk.AAAAAAAA.js", "/assets/chunk.CCCCCCCC.js", "/assets/chunk.BBBBBBBB.js"]);
    const page = renderShellHtml({ distDir: split, environment: "local", productName: "Acme", scriptNonce: "n" });
    expect(page).toContain(`<script type="module" src="/assets/${SCRIPT}" nonce="n"></script>`);
    for (const chunk of ["AAAAAAAA", "BBBBBBBB", "CCCCCCCC"]) expect(page).toContain(`<link rel="modulepreload" href="/assets/chunk.${chunk}.js">`);
    expect(page).not.toContain("DDDDDDDD");
    expect(page).not.toContain("EEEEEEEE");
    // Text in the bundle shaped like an import of a chunk the build never wrote is no preload, and no page fails on it.
    expect(page).not.toContain("ZZZZZZZZ");
    expect(page.match(/<script/g)).toHaveLength(1);
    // A chunk is served as the bundle is: hashed, immutable, from its precompressed sibling.
    const chunk = await uiAsset(split, "chunk.AAAAAAAA.js", "br");
    expect(new TextDecoder().decode(chunk?.body)).toBe("coded");
    expect(chunk?.headers).toEqual({
      "content-type": "text/javascript; charset=utf-8",
      "content-encoding": "br",
      vary: "Accept-Encoding",
      "cache-control": "private, max-age=31536000, immutable",
    });
  });

  // Catches a test tier that runs before the UI build getting a 500 from every page renderShellHtml draws, and a stand-in whose page preloads no font where a built one does.
  it("renders a page over fixtureUiBuild's stand-in build, and uiAsset serves its files", async () => {
    const stand = fixtureUiBuild();
    const { script, stylesheet, fonts } = uiAssetPaths(stand);
    expect(fonts).toEqual(["/assets/fonts/IBMPlexSans-Regular.woff2"]);
    expect(script).toMatch(/^\/assets\/app\.[0-9a-f]{12}\.js$/);
    expect(stylesheet).toMatch(/^\/assets\/app\.[0-9a-f]{12}\.css$/);
    expect(renderShellHtml({ distDir: stand, environment: "local", productName: "Acme", scriptNonce: "n" })).toContain(`href="${stylesheet}"`);
    expect((await uiAsset(stand, script.slice("/assets/".length), undefined))?.headers["content-type"]).toMatch(/^text\/javascript/);
    expect(fixtureUiBuild().href).not.toBe(stand.href);
  });

  it("escapes every value it writes", () => {
    const hostile = renderShellHtml({
      distDir,
      environment: '"><script>alert(1)</script>' as "local",
      productName: "<b>Acme</b> & co",
      scriptNonce: 'a"b',
      scopes: ['a"b', "<c>"],
      person: { id: 'p"1', name: "<i>Pat</i>" },
    });
    expect(hostile).not.toContain("<script>alert(1)</script>");
    expect(hostile).toContain('data-environment="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
    expect(hostile).toContain("<title>&lt;b&gt;Acme&lt;/b&gt; &amp; co</title>");
    expect(hostile).toContain('nonce="a&quot;b"');
    expect(hostile).toContain('data-scopes="a&quot;b &lt;c&gt;"');
    expect(hostile).toContain('data-person-id="p&quot;1"');
    expect(hostile).toContain('data-person-name="&lt;i&gt;Pat&lt;/i&gt;"');
  });

  it("writes production as production, which the client shows no indicator for", () => {
    const production = renderShellHtml({ distDir, environment: "production", productName: "Acme", scriptNonce: "n" });
    expect(production).toContain('data-environment="production"');
  });

  it("writes scopes then the person, in that order, only when given", () => {
    const full = renderShellHtml({
      distDir,
      environment: "local",
      productName: "Acme",
      scriptNonce: "n",
      scopes: ["orders:read", "orders:write"],
      person: { id: "p1", name: "Pat" },
    });
    expect(full).toContain(
      '<div id="root" data-environment="local" data-product-name="Acme" data-scopes="orders:read orders:write" data-person-id="p1" data-person-name="Pat"></div>',
    );
    const empty = renderShellHtml({ distDir, environment: "local", productName: "Acme", scriptNonce: "n", scopes: [] });
    expect(empty).toContain('data-product-name="Acme" data-scopes=""></div>');
    expect(empty).not.toContain("data-person");
  });

  // Catches a page that names no build, or another one, so the live client cannot tell its bundle from the one the server answers with (API-20, DSN-18).
  it("writes the running build stamp it is given as data-build, escaped, and none when not given", () => {
    const stamp = "abcdef1.0123456789ab.0123456789ab";
    const page = renderShellHtml({ distDir, environment: "local", productName: "Acme", scriptNonce: "n", build: stamp });
    expect(page).toContain('<div id="root" data-environment="local" data-product-name="Acme" data-build="abcdef1.0123456789ab.0123456789ab"></div>');
    expect(renderShellHtml({ distDir, environment: "local", productName: "Acme", scriptNonce: "n", build: 'a"<b' })).toContain('data-build="a&quot;&lt;b"');
    expect(renderShellHtml({ distDir, environment: "local", productName: "Acme", scriptNonce: "n" })).not.toContain("data-build");
  });

  /** The text of the page's one boot data block, or `undefined` when it carries none. */
  function bootBlock(page: string): string | undefined {
    const match = /<script type="application\/json" id="boot-data">([\s\S]*?)<\/script>/.exec(page);
    return match?.[1];
  }

  // Catches the client's first read waiting on a setup round trip because the page never carries the answer it needs.
  it("writes the boot data as one JSON data block after the root, and none when there is none", () => {
    const setup = { team: { id: "t1", name: "Ops" }, features: ["rota"] };
    const page = renderShellHtml({ distDir, environment: "local", productName: "Acme", scriptNonce: "n", bootData: { "/v1/setup": setup } });
    const block = bootBlock(page);
    expect(block).toBeDefined();
    expect(JSON.parse(block as string)).toEqual({ "/v1/setup": setup });
    expect(page.indexOf('<div id="root"')).toBeLessThan(page.indexOf('id="boot-data"'));
    expect(page.match(/<script/g)).toHaveLength(2);
    expect(bootBlock(renderShellHtml({ distDir, environment: "local", productName: "Acme", scriptNonce: "n" }))).toBeUndefined();
    expect(bootBlock(renderShellHtml({ distDir, environment: "local", productName: "Acme", scriptNonce: "n", bootData: {} }))).toBeUndefined();
  });

  // Catches a hostile value in the boot data closing the data block and running as script (SEC-07): `</script>`, `<!--` and U+2028 never reach the page raw.
  it("escapes the boot data so no value can leave its data block, and reads back exactly", () => {
    const hostile = {
      "/v1/setup": {
        name: "</script><script>alert(1)</script>",
        note: "<!-- <script>",
        amp: "a & b > c",
        separators: `line${String.fromCodePoint(0x2028)}para${String.fromCodePoint(0x2029)}end`,
        "</SCRIPT>": "key",
      },
    };
    const page = renderShellHtml({ distDir, environment: "local", productName: "Acme", scriptNonce: "n", bootData: hostile });
    const block = bootBlock(page) as string;
    expect(block).not.toMatch(/[<>&]/);
    expect([...block].some((character) => character === String.fromCodePoint(0x2028) || character === String.fromCodePoint(0x2029))).toBe(false);
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).not.toContain("<!--");
    expect(JSON.parse(block)).toEqual(hostile);
  });
});

describe("the served asset files", () => {
  // Catches an allowlist that serves an unhashed name (cached immutable, then stale after a deploy), a sibling, a map or a path out of the build.
  it("serves the hashed bundle, its chunks and stylesheet and the Plex faces, and nothing else", () => {
    expect(uiAssetContentType(SCRIPT)).toMatch(/^text\/javascript/);
    expect(uiAssetContentType("chunk.Q2ZA7XKM.js")).toMatch(/^text\/javascript/);
    expect(uiAssetContentType(STYLESHEET)).toMatch(/^text\/css/);
    expect(uiAssetContentType("fonts/IBMPlexSans-Regular.woff2")).toBe("font/woff2");
    expect(uiAssetContentType("fonts/IBMPlexMono-Regular.woff2")).toBe("font/woff2");
    for (const refused of [
      "app.js",
      "app.css",
      "app.0123456789a.js",
      "app.0123456789abc.js",
      "app.0123456789AB.js",
      `${SCRIPT}.br`,
      `${SCRIPT}.gz`,
      `${SCRIPT}.map`,
      `x${SCRIPT}`,
      `fonts/../${SCRIPT}`,
      "fonts/LICENSE.txt",
      "fonts/../app.js",
      "chunk.js",
      "chunk.Q2ZA7XK.js",
      "chunk.Q2ZA7XKMA.js",
      "chunk.q2za7xkm.js",
      "chunk.Q2ZA7XK1.js",
      "chunk.Q2ZA7XKM.js.br",
      "chunk.Q2ZA7XKM.js.map",
      "chunk.Q2ZA7XKM.css",
      "fonts/chunk.Q2ZA7XKM.js",
      "../chunk.Q2ZA7XKM.js",
    ]) {
      expect(uiAssetContentType(refused), refused).toBeUndefined();
    }
  });

  it("points at dist/ui/ under the app directory", () => {
    expect(uiDistDir(new URL("file:///work/apps/acme/")).pathname).toBe("/work/apps/acme/dist/ui/");
    expect(uiDistDir(new URL("file:///work/apps/acme")).pathname).toBe("/work/apps/acme/dist/ui/");
  });
});

describe("acceptedCoding", () => {
  // Catches a coding sent to a client that refused it (q=0) or withheld from one that takes any (*).
  it("picks brotli, else gzip, honouring q=0 and *", () => {
    expect(acceptedCoding("gzip, deflate, br, zstd")).toBe("br");
    expect(acceptedCoding("gzip")).toBe("gzip");
    expect(acceptedCoding("br;q=0, gzip;q=0.5")).toBe("gzip");
    expect(acceptedCoding("*")).toBe("br");
    expect(acceptedCoding("*, br;q=0")).toBe("gzip");
    expect(acceptedCoding("*;q=0")).toBeUndefined();
    expect(acceptedCoding("identity")).toBeUndefined();
    expect(acceptedCoding(undefined)).toBeUndefined();
  });
});

describe("uiAsset", () => {
  const text = (asset: { body: Uint8Array } | undefined): string => new TextDecoder().decode(asset?.body);

  // Catches the bundle going out uncompressed to a browser that takes brotli or gzip, or coded without Vary, so a shared cache hands it to one that does not.
  it("sends a hashed file's precompressed sibling by Accept-Encoding, with Vary, else the file itself", async () => {
    const br = await uiAsset(distDir, SCRIPT, "gzip, deflate, br");
    expect(text(br)).toBe(`${SCRIPT}.br`);
    expect(br?.headers).toEqual({
      "content-type": "text/javascript; charset=utf-8",
      "content-encoding": "br",
      vary: "Accept-Encoding",
      "cache-control": "private, max-age=31536000, immutable",
    });
    const gzip = await uiAsset(distDir, SCRIPT, "gzip");
    expect(text(gzip)).toBe(`${SCRIPT}.gz`);
    expect(gzip?.headers["content-encoding"]).toBe("gzip");
    const identity = await uiAsset(distDir, SCRIPT, undefined);
    expect(text(identity)).toBe(SCRIPT);
    expect(identity?.headers["content-encoding"]).toBeUndefined();
    expect(identity?.headers.vary).toBe("Accept-Encoding");
  });

  // Catches a 404 or an empty body when the build wrote one coding and not the other.
  it("falls back to the next answer when the build holds no sibling in the chosen coding", async () => {
    const css = await uiAsset(distDir, STYLESHEET, "br");
    expect(text(css)).toBe(STYLESHEET);
    expect(css?.headers["content-encoding"]).toBeUndefined();
    expect(css?.headers["content-type"]).toBe("text/css; charset=utf-8");
  });

  // Catches a font cached for a year under a fixed name (stale after a change) or marked public, which a shared cache could serve with a refreshed session cookie (API-18).
  it("sends a font as it is, kept a day, private, with no Vary", async () => {
    const font = await uiAsset(distDir, "fonts/IBMPlexSans-Regular.woff2", "br, gzip");
    expect(text(font)).toBe("fonts/IBMPlexSans-Regular.woff2");
    expect(font?.headers).toEqual({ "content-type": "font/woff2", "cache-control": "private, max-age=86400" });
  });

  it("never caches an answer publicly", () => {
    for (const file of UI_ASSET_FILES) {
      expect(file.cacheControl).toMatch(/\bprivate\b/);
      expect(file.cacheControl).not.toMatch(/\bpublic\b/);
    }
  });

  // Catches a route that serves any file under the build, or throws on a hashed name the build does not hold instead of answering 404.
  it("answers undefined for a name off the allowlist or a file the build does not hold", async () => {
    expect(await uiAsset(distDir, "app.js", "br")).toBeUndefined();
    expect(await uiAsset(distDir, `${SCRIPT}.br`, undefined)).toBeUndefined();
    expect(await uiAsset(distDir, "fonts/LICENSE.txt", undefined)).toBeUndefined();
    expect(await uiAsset(distDir, `../built/${SCRIPT}`, undefined)).toBeUndefined();
    expect(await uiAsset(distDir, "app.aaaaaaaaaaaa.js", "br")).toBeUndefined();
    expect(await uiAsset(distDir, "fonts/IBMPlexMono-Regular.woff2", undefined)).toBeUndefined();
  });
});
