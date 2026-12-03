/**
 * The story baselines' static host. `design-system-runsheet.md` stage 7. Stdlib
 * rather than a `serve`-style dependency, which would need a supply-chain
 * decision (`WF-08`). Plain `.mjs` because Playwright's `webServer` runs it with
 * bare `node`.
 *
 * - Binds 127.0.0.1 only: on every interface it is a file server on the network.
 * - Serves only under `storybook-static`: a resolved path outside the root is
 *   refused, so `../` cannot traverse out.
 * - The listener is exported and the listen happens only when this file is the
 *   node entrypoint, so the unit tests drive the handler without a port.
 */

import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "storybook-static");
const HOST = "127.0.0.1";
// An argument from `playwright.config.ts`, not an env var: `no-raw-env` refuses a
// bare `process.env` read.
const PORT = Number(process.argv[2]);

const CONTENT_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

/** The file for a URL path, or null when it is missing or outside the root. */
function resolveFile(pathname) {
  const requested = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
  const resolved = normalize(join(ROOT, requested));
  if (resolved !== ROOT && !resolved.startsWith(ROOT + sep)) return null;
  if (!existsSync(resolved) || !statSync(resolved).isFile()) return null;
  return resolved;
}

/**
 * One request. A malformed percent escape (`/%80`) makes `decodeURIComponent`
 * throw `URIError`; it is answered like a missing file, because an exception in
 * the listener would take the whole server down with it.
 */
export function handleRequest(request, response) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
    response.end("method not allowed");
    return;
  }

  const url = new URL(request.url ?? "/", `http://${HOST}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    pathname = null;
  }
  const file = pathname === null ? null : resolveFile(pathname);
  if (file === null) {
    // Plain text, never HTML: an interpolated request path would be reflected XSS.
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("not found");
    return;
  }

  const type = CONTENT_TYPES[extname(file)] ?? "application/octet-stream";
  response.writeHead(200, { "content-type": type, "cache-control": "no-store" });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  createReadStream(file).pipe(response);
}

const server = createServer(handleRequest);

// `playwright.config.ts` runs `node static-server.mjs <port>`; an import from
// the unit tests must not bind it.
const isEntrypoint = (() => {
  try {
    return (
      process.argv[1] !== undefined &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  server.listen(PORT, HOST, () => {
    console.log(`storybook-static on http://${HOST}:${PORT} (${ROOT})`);
  });
}
