/**
 * `createS3DirectUpload` (`MCP-33`, `SEC-29`) over a stubbed fetch: the
 * presigned PUT's signed headers and expiry, the argument refusals, and how
 * `inspect` and `remove` read the store's answers. The live file runs it
 * against a real store (`test/live/direct-upload.test.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import { FILE_KIND_MAX_BYTES, ObjectStoreError, UPLOAD_LINK_MAX_SECONDS, createS3DirectUpload } from "../src/index.js";
import { captureLogger } from "../src/testing.js";

const NOW = new Date("2026-11-11T10:00:00.000Z");
const KEY = `intake/fref_${"a".repeat(32)}`;
const SHA = Buffer.alloc(32, 7).toString("base64");
const PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");

type Answer = (method: string, url: URL, headers: Headers) => Response;

function direct(answer: Answer = () => new Response(null, { status: 500 })) {
  const calls: { method: string; url: URL; headers: Headers }[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({ method, url, headers });
    return answer(method, url, headers);
  });
  const upload = createS3DirectUpload({
    endpoint: "https://store.example",
    region: "auto",
    bucket: "app-files",
    access_key_id: "AK",
    secret_access_key: "secret-canary",
    logger: captureLogger(),
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => NOW,
    public_origin: "https://crm.acme.com",
  });
  return { upload, calls };
}

const presign = (overrides: Partial<Parameters<ReturnType<typeof direct>["upload"]["presignPut"]>[0]> = {}) => ({
  key: KEY,
  size_bytes: PDF.length,
  sha256_base64: SHA,
  content_type: "application/pdf",
  expires_at: new Date(NOW.getTime() + 600_000),
  ...overrides,
});

describe("createS3DirectUpload presignPut", () => {
  it("signs the length, type, checksum and one write as headers, on the app's public origin at the key", async () => {
    const { upload } = direct();
    const signed = await upload.presignPut(presign());
    const url = new URL(signed.url);
    expect(url.origin).toBe("https://crm.acme.com");
    expect(url.pathname).toBe(`/${KEY}`);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host;if-none-match;x-amz-checksum-sha256");
    expect(url.searchParams.has("x-amz-checksum-sha256")).toBe(false);
    expect(signed.url).not.toContain("secret-canary");
    expect(signed.headers).toEqual({
      "Content-Length": String(PDF.length),
      "Content-Type": "application/pdf",
      "If-None-Match": "*",
      "x-amz-checksum-sha256": SHA,
    });
  });

  it("expires with the ticket, clamped to the store's link ceiling and to at least a second", async () => {
    const { upload } = direct();
    const expiry = async (ms: number) =>
      new URL((await upload.presignPut(presign({ expires_at: new Date(NOW.getTime() + ms) }))).url).searchParams.get("X-Amz-Expires");
    expect(await expiry(600_000)).toBe("600");
    expect(await expiry(599_500)).toBe("600");
    expect(await expiry(24 * 3600_000)).toBe(String(UPLOAD_LINK_MAX_SECONDS));
    expect(await expiry(-60_000)).toBe("1");
  });

  it("refuses a key off the prefix, a size outside 1 to the file kind ceiling, a media type with parameters, a digest that is not SHA-256", async () => {
    const { upload } = direct();
    for (const key of ["other/fref_" + "a".repeat(32), "intake/report.pdf", "intake/fref_" + "A".repeat(32)]) {
      await expect(upload.presignPut(presign({ key })), key).rejects.toThrow(TypeError);
    }
    for (const size_bytes of [0, 1.5, FILE_KIND_MAX_BYTES + 1]) {
      await expect(upload.presignPut(presign({ size_bytes })), String(size_bytes)).rejects.toThrow(RangeError);
    }
    await expect(upload.presignPut(presign({ size_bytes: FILE_KIND_MAX_BYTES }))).resolves.toBeDefined();
    await expect(upload.presignPut(presign({ content_type: "application/pdf; charset=binary" }))).rejects.toThrow(TypeError);
    await expect(upload.presignPut(presign({ sha256_base64: "abc" }))).rejects.toThrow(TypeError);
  });

  it("refuses a public origin with a path, and plain http off loopback", () => {
    const base = { endpoint: "https://store.example", region: "auto", bucket: "app-files", access_key_id: "AK", secret_access_key: "s", logger: captureLogger() };
    expect(() => createS3DirectUpload({ ...base, public_origin: "https://crm.acme.com/app" })).toThrow(/public_origin/);
    expect(() => createS3DirectUpload({ ...base, public_origin: "http://crm.acme.com" })).toThrow(/public_origin/);
  });
});

describe("createS3DirectUpload inspect", () => {
  const head = (headers: Record<string, string> = {}) => new Response(null, { status: 200, headers: { "content-length": String(PDF.length), ...headers } });

  it("reads the head with a Range after a HEAD, and the length from Content-Range", async () => {
    const { upload, calls } = direct((method) =>
      method === "HEAD" ? head() : new Response(PDF.slice(0, 8), { status: 206, headers: { "content-range": `bytes 0-7/${String(PDF.length)}` } }),
    );
    expect(await upload.inspect(KEY, 8)).toEqual({ size_bytes: PDF.length, head: PDF.slice(0, 8), content_encoding: null });
    expect(calls.map((call) => call.method)).toEqual(["HEAD", "GET"]);
    expect(calls[1]?.headers.get("range")).toBe("bytes=0-7");
    expect(calls[1]?.url.pathname).toBe(`/app-files/${KEY}`);
  });

  it("answers a stored Content-Encoding with no head, and never reads the coded bytes", async () => {
    const { upload, calls } = direct((method) => (method === "HEAD" ? head({ "content-encoding": "gzip" }) : new Response(PDF, { status: 200 })));
    expect(await upload.inspect(KEY, 8)).toEqual({ size_bytes: PDF.length, head: new Uint8Array(0), content_encoding: "gzip" });
    expect(calls.map((call) => call.method)).toEqual(["HEAD"]);
  });

  it("reads identity as no coding", async () => {
    const { upload } = direct((method) => (method === "HEAD" ? head({ "content-encoding": "identity" }) : new Response(PDF, { status: 200 })));
    expect(await upload.inspect(KEY, 8)).toMatchObject({ size_bytes: PDF.length, head: PDF.slice(0, 8) });
  });

  it("answers undefined for a missing object, without a GET", async () => {
    const { upload, calls } = direct(() => new Response(null, { status: 404 }));
    expect(await upload.inspect(KEY, 8)).toBeUndefined();
    expect(calls.map((call) => call.method)).toEqual(["HEAD"]);
  });

  it("reads a 416 as an empty object", async () => {
    const { upload } = direct((method) => (method === "HEAD" ? head({ "content-length": "0" }) : new Response(null, { status: 416 })));
    expect(await upload.inspect(KEY, 8)).toEqual({ size_bytes: 0, head: new Uint8Array(0), content_encoding: null });
  });

  it("takes a store that ignores Range: the whole body's length, its head trimmed", async () => {
    const { upload } = direct((method) => (method === "HEAD" ? head() : new Response(PDF, { status: 200 })));
    expect(await upload.inspect(KEY, 8)).toEqual({ size_bytes: PDF.length, head: PDF.slice(0, 8), content_encoding: null });
  });

  it("refuses a 206 whose Content-Range names no total, and a store's error", async () => {
    for (const range of ["bytes 0-7/*", "bytes 0-7", ""]) {
      const { upload } = direct((method) => (method === "HEAD" ? head() : new Response(PDF.slice(0, 8), { status: 206, headers: { "content-range": range } })));
      await expect(upload.inspect(KEY, 8), range).rejects.toMatchObject({ operation: "inspect", code: "MalformedRangeResponse" });
    }
    const { upload } = direct(() => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }));
    const error = await upload.inspect(KEY, 8).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ObjectStoreError);
    expect(error).toMatchObject({ operation: "inspect", status: 403 });
  });

  it("refuses a key off the prefix and a head length under one", async () => {
    const { upload, calls } = direct();
    await expect(upload.inspect("intake/x", 8)).rejects.toThrow(TypeError);
    await expect(upload.inspect(KEY, 0)).rejects.toThrow(RangeError);
    expect(calls).toEqual([]);
  });
});

describe("createS3DirectUpload remove", () => {
  it("deletes each key, skips one already gone, and fails on a store's error", async () => {
    const other = `intake/fref_${"b".repeat(32)}`;
    const { upload, calls } = direct((_method, url) => new Response(null, { status: url.pathname.endsWith(KEY) ? 404 : 204 }));
    await upload.remove([KEY, other]);
    expect(calls.map((call) => [call.method, call.url.pathname])).toEqual([
      ["DELETE", `/app-files/${KEY}`],
      ["DELETE", `/app-files/${other}`],
    ]);
    const failing = direct(() => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }));
    await expect(failing.upload.remove([KEY])).rejects.toMatchObject({ operation: "remove", status: 403, code: "AccessDenied" });
    await expect(failing.upload.remove(["intake/x"])).rejects.toThrow(TypeError);
  });
});
