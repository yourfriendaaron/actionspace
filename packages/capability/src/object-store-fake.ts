/**
 * Test-only: an in-memory object store for unit tests (`DATA-23`, `SEC-29`).
 * It makes the store's own refusals: a link it issued is honoured only for its
 * method, before its expiry under the injected clock, and, for an upload, for
 * exactly the signed `Content-Length` and `Content-Type` and the signed
 * `If-None-Match: *`, which it refuses with 412 while the key holds an
 * object. Its `fetch` plays
 * the store's side of a link, so a test sends the browser's request through it
 * as it would through the real `fetch` to a real store.
 */

import {
  DOWNLOAD_LINK_MAX_SECONDS,
  UPLOAD_LINK_MAX_SECONDS,
  assertDownload,
  assertUpload,
  assertListPage,
  assertObjectKey,
  assertRange,
  attachmentDisposition,
  linkLifetime,
} from "./object-store.js";
import type { ObjectLink, ObjectStore, StoredObject } from "./ports.js";

const ORIGIN = "https://fake-object-store.invalid";

interface Grant {
  method: "PUT" | "GET";
  key: string;
  expires_at: number;
  content_length?: number;
  content_type: string;
  disposition?: string;
  /** The query as issued: a link whose query was altered is refused, as a changed signed parameter is by the store. */
  query: string;
}

interface Stored {
  bytes: Uint8Array;
  content_type: string;
  last_modified: Date;
}

export interface FakeObjectStore extends ObjectStore {
  /** The store's side of a presigned link: `403` for any link it would refuse. */
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
  /** Writes an object directly, as a test's setup; the key must be one `newObjectKey` drew. */
  seed(key: string, bytes: Uint8Array, content_type?: string): void;
  /** The keys it holds, in key order. */
  keys(): string[];
}

export function createFakeObjectStore(options: { now?: () => Date } = {}): FakeObjectStore {
  const now = options.now ?? (() => new Date());
  const objects = new Map<string, Stored>();
  const grants = new Map<string, Grant>();

  const issue = (grant: Omit<Grant, "expires_at" | "query">, seconds: number, headers: Record<string, string>): ObjectLink => {
    const at = now().getTime();
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    const expires_at = at + seconds * 1000;
    const url = new URL(`${ORIGIN}/${grant.key}`);
    if (grant.method === "GET") {
      url.searchParams.set("response-content-disposition", grant.disposition ?? "attachment");
      url.searchParams.set("response-content-type", grant.content_type);
    }
    url.searchParams.set("grant", token);
    grants.set(token, { ...grant, expires_at, query: url.search });
    return { method: grant.method, url: url.href, expires_at: new Date(expires_at), headers };
  };

  const refuse = (code: string): Response => new Response(`<Error><Code>${code}</Code></Error>`, { status: 403 });

  return {
    async presignPut(args) {
      assertUpload(args);
      const seconds = linkLifetime(args.expires_in_seconds, UPLOAD_LINK_MAX_SECONDS, "PUT");
      return issue(
        { method: "PUT", key: args.key, content_length: args.content_length, content_type: args.content_type },
        seconds,
        { "Content-Length": String(args.content_length), "Content-Type": args.content_type, "If-None-Match": "*" },
      );
    },

    async presignGet(args) {
      assertDownload(args);
      const seconds = linkLifetime(args.expires_in_seconds, DOWNLOAD_LINK_MAX_SECONDS, "GET");
      return issue(
        { method: "GET", key: args.key, content_type: args.content_type, disposition: attachmentDisposition(args.filename) },
        seconds,
        {},
      );
    },

    async head(key) {
      assertObjectKey(key);
      const stored = objects.get(key);
      return stored === undefined ? null : { key, size: stored.bytes.length, last_modified: stored.last_modified };
    },

    async readRange(key, range) {
      assertObjectKey(key);
      assertRange(range);
      const stored = objects.get(key);
      return stored === undefined ? null : stored.bytes.slice(range.offset, range.offset + range.length);
    },

    async delete(key) {
      assertObjectKey(key);
      objects.delete(key);
    },

    async list(prefix, page = {}) {
      const limit = assertListPage(prefix, page.limit);
      const keys = [...objects.keys()]
        .filter((key) => key.startsWith(prefix) && (page.after === undefined || key > page.after))
        .sort();
      const taken = keys.slice(0, limit);
      const listed: StoredObject[] = taken.map((key) => {
        const stored = objects.get(key) as Stored;
        return { key, size: stored.bytes.length, last_modified: stored.last_modified };
      });
      const last = taken.at(-1);
      return keys.length > limit && last !== undefined ? { objects: listed, after: last } : { objects: listed };
    },

    async fetch(input, init = {}) {
      const url = new URL(String(input));
      const method = (init.method ?? "GET").toUpperCase();
      const grant = grants.get(url.searchParams.get("grant") ?? "");
      if (url.origin !== ORIGIN || grant === undefined || url.pathname !== `/${grant.key}`) return refuse("AccessDenied");
      if (grant.method !== method || url.search !== grant.query) return refuse("SignatureDoesNotMatch");
      if (now().getTime() >= grant.expires_at) return refuse("AccessDenied");
      if (method === "GET") {
        const stored = objects.get(grant.key);
        if (stored === undefined) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
        return new Response(stored.bytes.slice(), {
          status: 200,
          headers: { "content-type": grant.content_type, "content-disposition": grant.disposition ?? "attachment" },
        });
      }
      const body = new Uint8Array(await new Response(init.body ?? null).arrayBuffer());
      const headers = new Headers(init.headers);
      const declared = headers.get("content-length");
      if (
        body.length !== grant.content_length ||
        (declared !== null && Number(declared) !== body.length) ||
        headers.get("content-type") !== grant.content_type ||
        headers.get("if-none-match") !== "*"
      ) {
        return refuse("SignatureDoesNotMatch");
      }
      if (objects.has(grant.key)) {
        return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
      }
      objects.set(grant.key, { bytes: body, content_type: grant.content_type, last_modified: now() });
      return new Response(null, { status: 200 });
    },

    seed(key, bytes, content_type = "application/octet-stream") {
      assertObjectKey(key);
      objects.set(key, { bytes: bytes.slice(), content_type, last_modified: now() });
    },

    keys() {
      return [...objects.keys()].sort();
    },
  };
}
