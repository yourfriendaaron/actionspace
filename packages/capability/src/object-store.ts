// SECURITY: signs presigned links, bearer credentials past the proxy, and holds the store credential, `contracts/security.md` "Security-sensitive paths".
/**
 * The object store's keys and its S3-compatible adapter (`DATA-23`,
 * `SEC-29`). The adapter signs AWS Signature Version 4 query links with Web
 * Crypto alone, so the core carries no storage SDK (`WF-08`): a presigned
 * link for the browser, and a short-lived one for each request the server
 * makes itself (head, range read, delete, list). An upload link
 * signs `If-None-Match: *`, so the store refuses a PUT while the key holds
 * an object. The vendor is the Hosting
 * platform table's "Object storage" row (`guides/platform-adapters.md`).
 */

import { DIRECT_UPLOAD_KEY_PREFIX, FILE_REF_PATTERN } from "./file-intake.js";
import type { DirectUploadConfig } from "./file-intake.js";
import { FILE_KIND_MAX_BYTES } from "./file-kind.js";
import { fetchWithDeadline } from "./fetch-with-deadline.js";
import { isHttpsOrLoopbackHttp } from "./notification.js";
import type { Logger, ObjectLink, ObjectStore, StoredObject, StoredObjectPage } from "./ports.js";

/** `SEC-29`: an upload link lives at most 15 minutes. */
export const UPLOAD_LINK_MAX_SECONDS = 900;
/** `SEC-29`: a download link lives at most 5 minutes. */
export const DOWNLOAD_LINK_MAX_SECONDS = 300;
/** How long the link signed for one of the server's own requests lives. */
const SERVER_REQUEST_SECONDS = 60;
/** A list answer's generous bound: at most 1000 keys, each far below a kilobyte. */
const LIST_MAX_BYTES = 8 * 1024 * 1024;

const DOMAIN = /^[a-z][a-z0-9-]*$/;
/** 128 bits in RFC 4648 base32, lower case, unpadded: 26 characters. */
const KEY_RANDOM_CHARS = 26;
const OBJECT_KEY = /^[a-z][a-z0-9-]*\/[a-z2-7]{26}$/;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
/** A media type with no parameters: what a sniffed type is. */
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/**
 * A new object key, `<domain>/<128 random bits, base32>` (`DATA-23`), from
 * the platform's cryptographic source. It carries no record id, filename,
 * principal or time, so the key alone tells a holder nothing and cannot be
 * guessed.
 */
export function newObjectKey(domain: string): string {
  if (!DOMAIN.test(domain)) {
    throw new TypeError("newObjectKey: domain must be lower-case letters, digits and '-', starting with a letter (DATA-23).");
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `${domain}/${base32(bytes)}`;
}

/** Whether `key` has the shape `newObjectKey` draws. */
export function isObjectKey(key: unknown): key is string {
  return typeof key === "string" && OBJECT_KEY.test(key);
}

/** Refuses a key `newObjectKey` did not draw, without echoing it. */
export function assertObjectKey(key: unknown): asserts key is string {
  if (!isObjectKey(key)) {
    // The key is not echoed: it may carry what DATA-23 keeps out of a key.
    throw new TypeError("object store: a key must be one newObjectKey drew, <domain>/<26 base32 characters> (DATA-23).");
  }
}

function base32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  if (out.length !== KEY_RANDOM_CHARS) throw new Error("newObjectKey: 16 bytes must give 26 base32 characters.");
  return out;
}

/** Lifetime check shared by the adapter and the fake (`SEC-29`). */
export function linkLifetime(requested: number | undefined, max: number, method: "PUT" | "GET"): number {
  const seconds = requested ?? max;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > max) {
    throw new RangeError(`object store: a ${method} link lives 1 to ${max} seconds (SEC-29).`);
  }
  return seconds;
}

/** Upload arguments checked the same way by the adapter and the fake. */
export function assertUpload(args: { key: unknown; content_length: unknown; content_type: unknown }): void {
  assertObjectKey(args.key);
  const length = args.content_length;
  if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > FILE_KIND_MAX_BYTES) {
    throw new RangeError(`object store: content_length is a whole number of bytes from 0 to ${FILE_KIND_MAX_BYTES}.`);
  }
  if (typeof args.content_type !== "string" || !MEDIA_TYPE.test(args.content_type)) {
    throw new TypeError("object store: content_type is a lower-case media type with no parameters.");
  }
}

/** Download arguments checked the same way by the adapter and the fake. */
export function assertDownload(args: { key: unknown; filename: unknown; content_type: unknown }): void {
  assertObjectKey(args.key);
  if (typeof args.filename !== "string" || args.filename.length === 0 || args.filename.length > 255) {
    throw new TypeError("object store: filename is 1 to 255 characters.");
  }
  if (typeof args.content_type !== "string" || !MEDIA_TYPE.test(args.content_type)) {
    throw new TypeError("object store: content_type is a lower-case media type with no parameters.");
  }
}

/**
 * `Content-Disposition: attachment` with the sender's filename (RFC 6266):
 * an ASCII `filename` fallback with quotes, backslashes and control
 * characters replaced, and the exact name as UTF-8 in `filename*`.
 */
export function attachmentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${rfc3986(filename)}`;
}

/** A list's prefix is `<domain>/` or longer, so one domain's prune never reads another's; returns the limit. */
export function assertListPage(prefix: unknown, limit: number | undefined): number {
  if (typeof prefix !== "string" || !/^[a-z][a-z0-9-]*\/[a-z2-7]{0,26}$/.test(prefix)) {
    throw new TypeError("object store: a list prefix is <domain>/ or a longer prefix of a key (DATA-23).");
  }
  const taken = limit ?? 1000;
  if (!Number.isInteger(taken) || taken < 1 || taken > 1000) {
    throw new RangeError("object store: a list limit is 1 to 1000.");
  }
  return taken;
}

/** Whole bytes from a whole offset. */
export function assertRange(range: { offset: number; length: number }): void {
  if (!Number.isInteger(range.offset) || range.offset < 0 || !Number.isInteger(range.length) || range.length < 1) {
    throw new RangeError("object store: a range is a whole offset from 0 and a whole length from 1.");
  }
}

/** Thrown for a request the store refused or failed. Names no key or link (`OBS-09`). */
export class ObjectStoreError extends Error {
  readonly operation: string;
  readonly status: number;
  /** The store's error code, such as `AccessDenied`, when it sent one. */
  readonly code: string | undefined;
  constructor(operation: string, status: number, code: string | undefined) {
    super(`object store: ${operation} failed with status ${status}${code === undefined ? "" : ` (${code})`}`);
    this.name = "ObjectStoreError";
    this.operation = operation;
    this.status = status;
    this.code = code;
  }
}

/**
 * A presigned PUT signs no `Content-Encoding`, so a client can store an
 * object with one; a reader (fetch, a browser) then gets other bytes than the
 * stored length and sniff judged. Such an object is no file: refused, never
 * read or decoded.
 */
function refuseStoredCoding(operation: string, response: Response): void {
  const coding = response.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  if (coding !== "" && coding !== "identity") {
    void response.body?.cancel();
    throw new ObjectStoreError(operation, response.status, "StoredContentEncoding");
  }
}

export interface S3ObjectStoreConfig {
  /** The store's origin, such as `https://<account>.r2.cloudflarestorage.com`. No path, query or credentials. */
  endpoint: string;
  /** `auto` where the vendor takes any region. */
  region: string;
  /** The app's one bucket (`DATA-23`). */
  bucket: string;
  /** The app's credential, narrowed to `bucket` (`SEC-24`, `SEC-18`). */
  access_key_id: string;
  secret_access_key: string;
  /** For a temporary credential. */
  session_token?: string;
  /** `path`: `<endpoint>/<bucket>/<key>`; `virtual`: `<bucket>.<endpoint host>/<key>`. Default `path`. */
  addressing?: "path" | "virtual";
  /** The clock links are signed at. */
  now?: () => Date;
  /** The fetch the server's own requests go through. */
  fetch?: typeof fetch;
  /** One server request's deadline (`ARCH-21b`); 10 seconds when absent. */
  deadline_ms?: number;
  /** Writes `outbound_call_failed` for each failed server request (`ARCH-21b`). */
  logger: Logger;
}

/** One request to sign as a query link. */
export interface SigV4QueryRequest {
  method: "GET" | "PUT" | "HEAD" | "DELETE";
  /** The full URL, query parameters that are not signing parameters included. */
  url: URL;
  /** Header names (lower case) to values, signed beside `host`. */
  headers?: Readonly<Record<string, string>>;
  expires_in_seconds: number;
  now: Date;
  region: string;
  access_key_id: string;
  secret_access_key: string;
  session_token?: string;
}

/**
 * AWS Signature Version 4 query signing for S3, on Web Crypto alone
 * (HMAC-SHA256, SHA-256). The payload is `UNSIGNED-PAYLOAD`, so the body is
 * bound by its signed `Content-Length` and `Content-Type`, not its hash.
 * Returns the signed URL.
 */
export async function signS3Query(request: SigV4QueryRequest): Promise<URL> {
  const date = amzDate(request.now);
  const day = date.slice(0, 8);
  const scope = `${day}/${request.region}/s3/aws4_request`;
  const headers: Record<string, string> = { host: request.url.host };
  for (const [name, value] of Object.entries(request.headers ?? {})) headers[name.toLowerCase()] = value.trim();
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");

  const url = new URL(request.url.href);
  url.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
  url.searchParams.set("X-Amz-Credential", `${request.access_key_id}/${scope}`);
  url.searchParams.set("X-Amz-Date", date);
  url.searchParams.set("X-Amz-Expires", String(request.expires_in_seconds));
  if (request.session_token !== undefined) url.searchParams.set("X-Amz-Security-Token", request.session_token);
  url.searchParams.set("X-Amz-SignedHeaders", signedHeaders);

  const query = canonicalQuery(url.searchParams);
  const canonicalRequest = [
    request.method,
    canonicalPath(url.pathname),
    query,
    names.map((name) => `${name}:${headers[name]}\n`).join(""),
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", date, scope, await sha256Hex(canonicalRequest)].join("\n");

  let key = await hmac(utf8(`AWS4${request.secret_access_key}`), day);
  key = await hmac(key, request.region);
  key = await hmac(key, "s3");
  key = await hmac(key, "aws4_request");
  const signature = hex(await hmac(key, stringToSign));

  url.search = `${query}&X-Amz-Signature=${signature}`;
  return url;
}

/** The signing and the server's own requests, shared by the object store adapter and the direct upload one. */
function s3Client(config: S3ObjectStoreConfig, label: string) {
  const endpoint = new URL(config.endpoint);
  // `https`, or plain `http` on loopback for local work: the credential and the
  // objects cross this endpoint, so anything else is the network's to read.
  if (
    !isHttpsOrLoopbackHttp(endpoint) ||
    endpoint.pathname !== "/" ||
    endpoint.search !== "" ||
    endpoint.username !== "" ||
    endpoint.password !== ""
  ) {
    throw new TypeError(`${label}: endpoint is an https origin, or http on a loopback host, with no path, query or credentials.`);
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket)) {
    throw new TypeError(`${label}: bucket is an S3 bucket name.`);
  }
  if (config.region === "" || config.access_key_id === "" || config.secret_access_key === "") {
    throw new TypeError(`${label}: region, access_key_id and secret_access_key are required.`);
  }
  const addressing = config.addressing ?? "path";
  const now = config.now ?? (() => new Date());
  const deadlineMs = config.deadline_ms ?? 10_000;
  const logger = config.logger;

  const urlFor = (key: string | null): URL => {
    const path = key === null ? "" : `/${key}`;
    if (addressing === "virtual") {
      const url = new URL(endpoint.href);
      url.hostname = `${config.bucket}.${endpoint.hostname}`;
      url.pathname = key === null ? "/" : path;
      return url;
    }
    const url = new URL(endpoint.href);
    url.pathname = `/${config.bucket}${path}`;
    return url;
  };

  const sign = (
    method: SigV4QueryRequest["method"],
    url: URL,
    expires: number,
    at: Date,
    headers?: Record<string, string>,
  ): Promise<URL> =>
    signS3Query({
      method,
      url,
      ...(headers === undefined ? {} : { headers }),
      expires_in_seconds: expires,
      now: at,
      region: config.region,
      access_key_id: config.access_key_id,
      secret_access_key: config.secret_access_key,
      ...(config.session_token === undefined ? {} : { session_token: config.session_token }),
    });

  const request = async (
    method: SigV4QueryRequest["method"],
    url: URL,
    init: { headers?: Record<string, string>; maxBytes?: number } = {},
  ): Promise<Response> => {
    const signed = await sign(method, url, SERVER_REQUEST_SECONDS, now());
    return fetchWithDeadline(signed, {
      method,
      ...(init.headers === undefined ? {} : { headers: init.headers }),
      deadlineMs,
      // A list page holds at most 1000 keys; a range read asks for its length.
      ...(init.maxBytes === undefined ? {} : { maxBytes: init.maxBytes }),
      // GET, HEAD and DELETE repeat harmlessly; nothing here sends a body.
      retry: { methods: "idempotent" },
      logger,
      target: "object_store",
      ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
    });
  };

  const fail = async (operation: string, response: Response): Promise<never> => {
    const body = await response.text().catch(() => "");
    throw new ObjectStoreError(operation, response.status, xmlValue(body, "Code"));
  };

  return { now, urlFor, sign, request, fail };
}

/**
 * The S3-compatible adapter of the object store port. The credential stays
 * in this closure; nothing it returns or throws carries it.
 */
export function createS3ObjectStore(config: S3ObjectStoreConfig): ObjectStore {
  const { now, urlFor, sign, request, fail } = s3Client(config, "createS3ObjectStore");

  return {
    async presignPut(args) {
      assertUpload(args);
      const expires = linkLifetime(args.expires_in_seconds, UPLOAD_LINK_MAX_SECONDS, "PUT");
      const at = now();
      // `If-None-Match: *` is signed, so the store writes the key once: a
      // second PUT on the same link, after confirm, is refused with 412
      // instead of replacing bytes the sniff and the scan already passed.
      const headers = {
        "content-length": String(args.content_length),
        "content-type": args.content_type,
        "if-none-match": "*",
      };
      const url = await sign("PUT", urlFor(args.key), expires, at, headers);
      return link("PUT", url, at, expires, {
        "Content-Length": headers["content-length"],
        "Content-Type": headers["content-type"],
        "If-None-Match": headers["if-none-match"],
      });
    },

    async presignGet(args) {
      assertDownload(args);
      const expires = linkLifetime(args.expires_in_seconds, DOWNLOAD_LINK_MAX_SECONDS, "GET");
      const at = now();
      const url = urlFor(args.key);
      url.searchParams.set("response-content-disposition", attachmentDisposition(args.filename));
      url.searchParams.set("response-content-type", args.content_type);
      return link("GET", await sign("GET", url, expires, at), at, expires, {});
    },

    async head(key) {
      assertObjectKey(key);
      const response = await request("HEAD", urlFor(key));
      if (response.status === 404) return null;
      if (!response.ok) return fail("head", response);
      refuseStoredCoding("head", response);
      const lengthHeader = response.headers.get("content-length");
      const length = lengthHeader === null ? Number.NaN : Number(lengthHeader);
      const modified = Date.parse(response.headers.get("last-modified") ?? "");
      // A 2xx answer without both headers, each parseable, is refused: not a
      // silent 0, a NaN size or an Invalid Date.
      if (!Number.isInteger(length) || length < 0 || Number.isNaN(modified)) {
        throw new ObjectStoreError("head", response.status, "MalformedHeadResponse");
      }
      return { key, size: length, last_modified: new Date(modified) };
    },

    async readRange(key, range) {
      assertObjectKey(key);
      assertRange(range);
      const response = await request("GET", urlFor(key), {
        headers: { range: `bytes=${range.offset}-${range.offset + range.length - 1}` },
        // The cap is the largest object a file kind admits, not the window:
        // a store that ignores Range sends the whole object, sliced below.
        maxBytes: FILE_KIND_MAX_BYTES + 1024,
      });
      if (response.status === 404) return null;
      // A range that starts past the end: an empty read, not a failure.
      if (response.status === 416) return new Uint8Array(0);
      if (!response.ok) return fail("readRange", response);
      refuseStoredCoding("readRange", response);
      const bytes = new Uint8Array(await response.arrayBuffer());
      // A store that ignores Range sends the whole object.
      return response.status === 206 ? bytes : bytes.slice(range.offset, range.offset + range.length);
    },

    async delete(key) {
      assertObjectKey(key);
      const response = await request("DELETE", urlFor(key));
      if (response.status === 404) return;
      if (!response.ok) await fail("delete", response);
      await response.body?.cancel();
    },

    async list(prefix, page = {}) {
      const limit = assertListPage(prefix, page.limit);
      const url = urlFor(null);
      url.searchParams.set("list-type", "2");
      url.searchParams.set("prefix", prefix);
      url.searchParams.set("max-keys", String(limit));
      if (page.after !== undefined) url.searchParams.set("continuation-token", page.after);
      const response = await request("GET", url, { maxBytes: LIST_MAX_BYTES });
      if (!response.ok) return fail("list", response);
      return parseListPage(await response.text());
    },
  };
}

export interface S3DirectUploadConfig extends S3ObjectStoreConfig {
  /**
   * The app's public origin, `https://<host>`: every presigned URL is on it,
   * at `/<key>`, and the edge serves `/<key_prefix>*` from the bucket with the
   * query string forwarded and the viewer's Host not (`SEC-25`). Under `path`
   * addressing the edge's origin path is `/<bucket>`.
   */
  public_origin: string;
  /** `DirectUploadConfig.threshold_bytes`. */
  threshold_bytes?: number;
  /** `DirectUploadConfig.key_prefix`. */
  key_prefix?: string;
}

/**
 * `MCP-33`, `SEC-29`. The S3-compatible direct upload: a PUT presigned for
 * one key, its exact `Content-Length`, `Content-Type`, `x-amz-checksum-sha256`
 * and `If-None-Match: *`, each a signed header (never hoisted into the
 * query, where S3 skips the checksum), so the store refuses another length,
 * another body and a second write. The URL is the store's signed request
 * moved onto the app's public origin. Its credential needs PutObject,
 * GetObject and DeleteObject under the key prefix.
 */
export function createS3DirectUpload(config: S3DirectUploadConfig): DirectUploadConfig {
  const { now, urlFor, sign, request, fail } = s3Client(config, "createS3DirectUpload");
  const origin = new URL(config.public_origin);
  if (!isHttpsOrLoopbackHttp(origin) || origin.origin !== config.public_origin.replace(/\/+$/, "")) {
    throw new TypeError("createS3DirectUpload: public_origin is an https origin, or http on a loopback host, with no path.");
  }
  const prefix = config.key_prefix ?? DIRECT_UPLOAD_KEY_PREFIX;
  const assertKey = (key: string): void => {
    if (!key.startsWith(prefix) || !FILE_REF_PATTERN.test(key.slice(prefix.length))) {
      throw new TypeError("createS3DirectUpload: a key is the key prefix and a file reference.");
    }
  };
  return {
    ...(config.threshold_bytes === undefined ? {} : { threshold_bytes: config.threshold_bytes }),
    ...(config.key_prefix === undefined ? {} : { key_prefix: config.key_prefix }),

    async presignPut(args) {
      assertKey(args.key);
      if (!Number.isInteger(args.size_bytes) || args.size_bytes < 1 || args.size_bytes > FILE_KIND_MAX_BYTES) {
        throw new RangeError(`createS3DirectUpload: size_bytes is a whole number of bytes from 1 to ${String(FILE_KIND_MAX_BYTES)}.`);
      }
      if (!MEDIA_TYPE.test(args.content_type)) throw new TypeError("createS3DirectUpload: content_type is a lower-case media type with no parameters.");
      if (!/^[A-Za-z0-9+/]{43}=$/.test(args.sha256_base64)) throw new TypeError("createS3DirectUpload: sha256_base64 is a SHA-256 digest in base64.");
      const at = now();
      // The ticket's own expiry, within the store's upload link ceiling.
      const remaining = Math.ceil((args.expires_at.getTime() - at.getTime()) / 1000);
      const expires = Math.min(UPLOAD_LINK_MAX_SECONDS, Math.max(1, remaining));
      const headers = {
        "content-length": String(args.size_bytes),
        "content-type": args.content_type,
        "if-none-match": "*",
        "x-amz-checksum-sha256": args.sha256_base64,
      };
      const signed = await sign("PUT", urlFor(args.key), expires, at, headers);
      const url = new URL(origin.href);
      url.pathname = `/${args.key}`;
      url.search = signed.search;
      return {
        url: url.href,
        headers: {
          "Content-Length": headers["content-length"],
          "Content-Type": headers["content-type"],
          "If-None-Match": headers["if-none-match"],
          "x-amz-checksum-sha256": headers["x-amz-checksum-sha256"],
        },
      };
    },

    async inspect(key, head_bytes) {
      assertKey(key);
      if (!Number.isInteger(head_bytes) || head_bytes < 1) throw new RangeError("createS3DirectUpload: head_bytes is a whole number from 1.");
      // The stored coding is read first, from a HEAD: fetch decodes a coded
      // body (a range of one included) and fails on one that does not decode,
      // so a coded object's bytes are never read.
      const stored = await request("HEAD", urlFor(key));
      if (stored.status === 404) return undefined;
      if (!stored.ok) return fail("inspect", stored);
      const content_encoding = stored.headers.get("content-encoding");
      if (content_encoding !== null && !["", "identity"].includes(content_encoding.trim().toLowerCase())) {
        const length = Number(stored.headers.get("content-length") ?? "");
        return { size_bytes: Number.isSafeInteger(length) ? length : 0, head: new Uint8Array(0), content_encoding };
      }
      const response = await request("GET", urlFor(key), {
        headers: { range: `bytes=0-${String(head_bytes - 1)}` },
        // A store that ignores Range sends the whole object, at most a file kind's largest.
        maxBytes: FILE_KIND_MAX_BYTES + 1024,
      });
      if (response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      // A range past the end of an empty object.
      if (response.status === 416) {
        await response.body?.cancel();
        return { size_bytes: 0, head: new Uint8Array(0), content_encoding };
      }
      if (!response.ok) return fail("inspect", response);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (response.status !== 206) return { size_bytes: bytes.length, head: bytes.slice(0, head_bytes), content_encoding };
      const total = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1];
      if (total === undefined) throw new ObjectStoreError("inspect", response.status, "MalformedRangeResponse");
      return { size_bytes: Number(total), head: bytes.slice(0, head_bytes), content_encoding };
    },

    async remove(keys) {
      for (const key of keys) {
        assertKey(key);
        const response = await request("DELETE", urlFor(key));
        if (response.status === 404) continue;
        if (!response.ok) await fail("remove", response);
        await response.body?.cancel();
      }
    },
  };
}

function link(
  method: "PUT" | "GET",
  url: URL,
  at: Date,
  expires: number,
  headers: Record<string, string>,
): ObjectLink {
  return { method, url: url.href, expires_at: new Date(at.getTime() + expires * 1000), headers };
}

/** `ListObjectsV2`'s answer. The keys are `newObjectKey`'s, so no entity but the five XML ones appears. */
function parseListPage(xml: string): StoredObjectPage {
  const objects: StoredObject[] = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const entry = match[1] ?? "";
    const key = xmlValue(entry, "Key");
    if (key === undefined) continue;
    objects.push({
      key,
      size: Number(xmlValue(entry, "Size") ?? "NaN"),
      last_modified: new Date(xmlValue(entry, "LastModified") ?? Number.NaN),
    });
  }
  const truncated = xmlValue(xml, "IsTruncated") === "true";
  const next = xmlValue(xml, "NextContinuationToken");
  return truncated && next !== undefined ? { objects, after: next } : { objects };
}

function xmlValue(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  if (match === null) return undefined;
  return (match[1] ?? "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function amzDate(at: Date): string {
  return at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** RFC 3986 unreserved characters stay; every other byte is `%XX`, upper case. */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** S3 encodes each path segment once, keeping `/`. `pathname` is already percent-encoded by URL. */
function canonicalPath(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) => rfc3986(decodeURIComponent(segment)))
    .join("/");
}

function canonicalQuery(params: URLSearchParams): string {
  return [...params.entries()]
    .map(([name, value]) => [rfc3986(name), rfc3986(value)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

function utf8(value: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(value);
}

async function hmac(key: Uint8Array<ArrayBuffer>, data: string): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, utf8(data)));
}

async function sha256Hex(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(value))));
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
