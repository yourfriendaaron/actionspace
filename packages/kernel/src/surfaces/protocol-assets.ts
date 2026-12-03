/**
 * The kernel's committed page files, each behind an exact allowlist
 * (`SEC-01`): `/consent.css` and `/admin.css` (the composition's compiled
 * stylesheets, `ADR-0020`), `/fonts/:name` (the four Plex faces), one exact
 * path per favicon and the logo's content-hashed path. Every answer carries the `consent` header profile
 * (`SEC-17`); a name outside an allowlist is a problem document naming the
 * kind of asset only (`ERR-06`, `ERR-07`).
 *
 * Nothing here reads a cookie, the headers read are `Accept-Encoding`, which
 * picks a stylesheet's coding, and `If-None-Match`, which revalidates it, and
 * no path is steered by a query string.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { brotliCompress, constants as zlib, gzip } from "node:zlib";
import type { Context } from "hono";
import type { Hono } from "hono";
import { NotFound, problemDetails } from "@yourfriendaaron/capability";
import { acceptedCoding, type ContentCoding } from "@yourfriendaaron/capability/ui-shell";
import { consentFontUrl } from "./consent-assets.js";
import { kernelSurfaces } from "./config.js";
import { CORRELATION_HEADER, requestCorrelationId, setSecurityHeaders } from "./protocol-shared.js";
import type { ProtocolSurfaceDeps } from "./protocol-shared.js";

/**
 * A static asset's 404 as a problem document (`ERR-06`, `API-08`). The detail
 * names the kind of asset only, never the requested name or query (`ERR-07`),
 * and the answer is `private, no-store` because it carries a per-request id.
 */
function assetNotFound(c: Context, asset: "font" | "icon"): Response {
  const correlationId = requestCorrelationId(c);
  const body = problemDetails({
    err: new NotFound(asset),
    correlation_id: correlationId,
    typeBaseUri: kernelSurfaces().errorTypeBaseUri(),
  });
  c.header(CORRELATION_HEADER, correlationId);
  c.header("Cache-Control", "private, no-store");
  return c.body(JSON.stringify(body), 404, { "content-type": "application/problem+json" });
}

/** A view of a buffer's bytes for a response body, without copying them; a response only reads its body. */
function bytesOf(buffer: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buffer.buffer as ArrayBuffer, buffer.byteOffset, buffer.byteLength);
}

const CODERS: Record<ContentCoding, (raw: Buffer) => Promise<Buffer>> = {
  // Quality 9 compresses the consent stylesheet about fifteenfold in tens of
  // milliseconds; quality 11 saves a further tenth for a second of CPU.
  br: (raw) => promisify(brotliCompress)(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 9, [zlib.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
  gzip: (raw) => promisify(gzip)(raw, { level: 9 }),
};

/**
 * Whether an `If-None-Match` value names this entity-tag: `*`, or a list
 * compared weakly, as RFC 9110 13.1.2 defines for this header.
 */
function noneMatchHits(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

/**
 * A stylesheet route: the file is read on every request, and each
 * coding of its bytes is computed once and kept until the bytes change, so a
 * page's largest download crosses the wire compressed. A failed compression
 * is dropped, so the next request computes it again. The bytes' hash is the
 * strong ETag, suffixed per coding since each coding is its own
 * representation, and a revisit naming it is answered 304 without a body.
 */
function stylesheetRoute(file: URL): (c: Context) => Promise<Response> {
  let kept: { raw: Buffer; hash: string; coded: Partial<Record<ContentCoding, Promise<Buffer>>> } | undefined;
  return async (c) => {
    setSecurityHeaders(c);
    c.header("Cache-Control", "public, max-age=300");
    c.header("Vary", "Accept-Encoding");
    const raw = await readFile(file);
    if (kept === undefined || !kept.raw.equals(raw)) kept = { raw, hash: createHash("sha256").update(raw).digest("base64url"), coded: {} };
    const coding = acceptedCoding(c.req.header("accept-encoding"));
    const etag = `"${kept.hash}${coding === undefined ? "" : `-${coding}`}"`;
    c.header("ETag", etag);
    if (noneMatchHits(c.req.header("if-none-match"), etag)) return c.body(null, 304);
    const headers = { "content-type": "text/css; charset=utf-8" };
    if (coding === undefined) return c.body(bytesOf(raw), 200, headers);
    const generation = kept;
    const coded = (generation.coded[coding] ??= CODERS[coding](raw));
    try {
      return c.body(bytesOf(await coded), 200, { ...headers, "content-encoding": coding });
    } catch (error) {
      if (generation.coded[coding] === coded) delete generation.coded[coding];
      throw error;
    }
  };
}

export function mountProtocolAssets(app: Hono, _deps: ProtocolSurfaceDeps): void {
  const { assets } = kernelSurfaces();

  /** The committed consent stylesheet (`ADR-0020`), under the `consent` policy. */
  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- a committed same-origin asset the kernel's pages link, behind an exact allowlist (SEC-01)
  app.get("/consent.css", stylesheetRoute(assets.consentStylesheet));

  /** The admin pages' committed layout stylesheet, under the same policy. */
  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- a committed same-origin asset the kernel's pages link, behind an exact allowlist (SEC-01)
  app.get("/admin.css", stylesheetRoute(assets.adminStylesheet));

  /** The Plex faces; a name outside the exact allowlist is refused before any filesystem access (`SEC-01`). */
  // eslint-disable-next-line actionspace/no-hand-mounted-surface -- a committed same-origin asset the kernel's pages link, behind an exact allowlist (SEC-01)
  app.get("/fonts/:name", async (c) => {
    setSecurityHeaders(c);
    const font = consentFontUrl(c.req.param("name"));
    if (font === undefined) return assetNotFound(c, "font");
    c.header("Cache-Control", "public, max-age=86400");
    const bytes = new Uint8Array(await readFile(font));
    return c.body(bytes, 200, { "content-type": "font/woff2" });
  });

  /**
   * The favicons: each an exact path to one committed file, so there is no
   * directory and no name to steer (`SEC-01`). A query string is refused, so
   * the answer is a function of the path alone. The bytes never change for a
   * path, hence `immutable`; a new icon is a new path. The `consent` profile
   * runs no script even when the SVG is opened directly.
   */
  for (const icon of assets.icons) {
    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- a committed same-origin asset the kernel's pages link, behind an exact allowlist (SEC-01)
    app.on(["GET", "HEAD"], icon.path, async (c) => {
      setSecurityHeaders(c);
      if (c.req.url.includes("?")) return assetNotFound(c, "icon");
      c.header("Cache-Control", "public, max-age=31536000, immutable");
      const bytes = new Uint8Array(await readFile(icon.file));
      return c.body(bytes, 200, { "content-type": icon.contentType });
    });
  }

  /**
   * The logo, on the favicons' terms, before sign-in: one exact path named by
   * the first 12 hex of its bytes' sha256, served from the bytes hashed at
   * composition, so `immutable` holds and a new logo is a new path. Any other
   * `/logo…` path is not mounted and answers 404.
   */
  const { logo } = kernelSurfaces();
  if (logo !== undefined) {
    // eslint-disable-next-line actionspace/no-hand-mounted-surface -- a committed same-origin asset the kernel's pages link, behind an exact allowlist (SEC-01)
    app.on(["GET", "HEAD"], logo.path, (c) => {
      setSecurityHeaders(c);
      if (c.req.url.includes("?")) return assetNotFound(c, "icon");
      c.header("Cache-Control", "public, max-age=31536000, immutable");
      return c.body(new Uint8Array(logo.bytes), 200, { "content-type": "image/svg+xml" });
    });
  }
}
