/**
 * The object key generator (scenario 8), the SigV4 query signer, the adapter's
 * requests, and the port's behaviour over the fake (`DATA-23`, `SEC-29`).
 * The live tier runs the same port behaviour against a real store
 * (`test/live/object-store.test.ts`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ObjectStoreError,
  attachmentDisposition,
  createS3ObjectStore,
  isObjectKey,
  newObjectKey,
} from "../src/index.js";
import { signS3Query } from "../src/object-store.js";
import { captureLogger, createFakeObjectStore } from "../src/testing.js";
import { objectStoreContract } from "./object-store-contract.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("newObjectKey (scenario 8)", () => {
  it("is <domain>/ and 128 bits from crypto.getRandomValues, in lower-case RFC 4648 base32", () => {
    const drawn: Uint8Array[] = [];
    const real = crypto.getRandomValues.bind(crypto);
    vi.spyOn(crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      const out = real(array as unknown as Uint8Array<ArrayBuffer>) as unknown as T;
      drawn.push(new Uint8Array((out as unknown as Uint8Array).slice()));
      return out;
    });
    const key = newObjectKey("invoices");
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toHaveLength(16);
    expect(key).toMatch(/^invoices\/[a-z2-7]{26}$/);
    expect(key.slice("invoices/".length)).toBe(base32Reference(drawn[0] as Uint8Array));
  });

  it("encodes known bytes as RFC 4648 base32 does", () => {
    const bytes = Uint8Array.from({ length: 16 }, (_, i) => i * 17);
    vi.spyOn(crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      (array as unknown as Uint8Array).set(bytes);
      return array;
    });
    // RFC 4648 base32 of 00 11 22 .. ff, unpadded, lower case.
    expect(newObjectKey("d")).toBe("d/aaisem2ekvthpcezvk54zxpo74");
  });

  it("takes the domain alone, so no record id, filename, principal or time can reach a key", () => {
    expect(newObjectKey.length).toBe(1);
    const keys = new Set(Array.from({ length: 1000 }, () => newObjectKey("invoices")));
    expect(keys.size).toBe(1000);
    for (const key of keys) expect(isObjectKey(key)).toBe(true);
  });

  it("refuses a domain that is not a domain name", () => {
    for (const domain of ["", "Invoices", "a/b", "1abc", "inv oices", "../x"]) {
      expect(() => newObjectKey(domain)).toThrow(/DATA-23/);
    }
  });

  it("isObjectKey admits only the generator's shape", () => {
    expect(isObjectKey(newObjectKey("a-b"))).toBe(true);
    for (const key of ["invoices/42", "invoices/report.pdf", "invoices/AAAAAAAAAAAAAAAAAAAAAAAAAA", "invoices/aaaaaaaaaaaaaaaaaaaaaaaaaa/x", 7]) {
      expect(isObjectKey(key)).toBe(false);
    }
  });
});

describe("signS3Query", () => {
  it("matches the AWS Signature Version 4 query-string example", async () => {
    // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
    const url = await signS3Query({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      expires_in_seconds: 86400,
      now: new Date("2013-05-24T00:00:00Z"),
      region: "us-east-1",
      access_key_id: "AKIAIOSFODNN7EXAMPLE",
      secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    });
    expect(url.searchParams.get("X-Amz-Signature")).toBe("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
    expect(url.searchParams.get("X-Amz-Credential")).toBe("AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
  });

  it("signs content-length and content-type on an upload", async () => {
    const url = await signS3Query({
      method: "PUT",
      url: new URL("https://store.example/bucket/invoices/aaaaaaaaaaaaaaaaaaaaaaaaaa"),
      headers: { "Content-Type": "application/pdf", "Content-Length": "10" },
      expires_in_seconds: 900,
      now: new Date("2026-01-01T00:00:00Z"),
      region: "auto",
      access_key_id: "AK",
      secret_access_key: "SK",
      session_token: "TOKEN",
    });
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("TOKEN");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("attachmentDisposition", () => {
  it("is an attachment with an ASCII fallback and the exact name in filename*", () => {
    expect(attachmentDisposition("a.pdf")).toBe(`attachment; filename="a.pdf"; filename*=UTF-8''a.pdf`);
    expect(attachmentDisposition('x"\\\r\n<script>.html')).toBe(
      `attachment; filename="x____<script>.html"; filename*=UTF-8''x%22%5C%0D%0A%3Cscript%3E.html`,
    );
  });
});

describe("createS3ObjectStore", () => {
  const config = {
    endpoint: "https://store.example",
    region: "auto",
    bucket: "app-files",
    access_key_id: "AK",
    secret_access_key: "secret-canary",
    logger: captureLogger(),
  };

  it("refuses an endpoint that is not an origin, and a malformed bucket", () => {
    for (const endpoint of ["https://store.example/path", "ftp://store.example", "https://u:p@store.example", "https://store.example/?q=1"]) {
      expect(() => createS3ObjectStore({ ...config, endpoint })).toThrow(/origin/);
    }
    expect(() => createS3ObjectStore({ ...config, bucket: "A_B" })).toThrow(/bucket/);
  });

  it("takes plain http on loopback alone: the credential and the objects cross the endpoint", () => {
    for (const endpoint of ["http://store.example", "http://10.0.0.9:9000"]) {
      expect(() => createS3ObjectStore({ ...config, endpoint }), endpoint).toThrow(
        /https origin, or http on a loopback host/,
      );
    }
    for (const endpoint of ["http://localhost:9000", "http://127.0.0.1:9000", "http://[::1]:9000"]) {
      expect(() => createS3ObjectStore({ ...config, endpoint }), endpoint).not.toThrow();
    }
  });

  it("addresses the bucket by path or by virtual host", async () => {
    const key = newObjectKey("invoices");
    const path = await createS3ObjectStore(config).presignGet({ key, filename: "a", content_type: "text/plain" });
    expect(new URL(path.url).pathname).toBe(`/app-files/${key}`);
    const virtual = await createS3ObjectStore({ ...config, addressing: "virtual" }).presignGet({
      key,
      filename: "a",
      content_type: "text/plain",
    });
    expect(new URL(virtual.url).host).toBe("app-files.store.example");
    expect(new URL(virtual.url).pathname).toBe(`/${key}`);
  });

  it("puts the secret in no link and no error, and names no key in an error (OBS-09)", async () => {
    const key = newObjectKey("invoices");
    const fetch = vi.fn(async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }));
    const store = createS3ObjectStore({ ...config, fetch });
    const link = await store.presignPut({ key, content_length: 3, content_type: "text/plain" });
    expect(link.url).not.toContain("secret-canary");
    // The upload link is conditional on the key holding no object.
    expect(new URL(link.url).searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host;if-none-match");
    expect(link.headers["If-None-Match"]).toBe("*");
    const error = await store.head(key).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ObjectStoreError);
    expect(error).toMatchObject({ operation: "head", status: 403, code: "AccessDenied" });
    expect(String(error)).not.toContain(key);
    expect(String(error)).not.toContain("secret-canary");
    const call = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(call[1].method).toBe("HEAD");
    expect(call[0].searchParams.get("X-Amz-Expires")).toBe("60");
  });

  it("reads a range with a Range header and trims a store that ignores it", async () => {
    const key = newObjectKey("invoices");
    const fetch = vi.fn(async () => new Response(new TextEncoder().encode("abcdef"), { status: 200 }));
    const bytes = await createS3ObjectStore({ ...config, fetch }).readRange(key, { offset: 1, length: 3 });
    expect(new TextDecoder().decode(bytes ?? undefined)).toBe("bcd");
    const call = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(new Headers(call[1].headers).get("range")).toBe("bytes=1-3");
  });

  it("trims a whole object far larger than the window from a store that ignores Range", async () => {
    const key = newObjectKey("invoices");
    const whole = new Uint8Array(64 * 1024).fill(0x61);
    whole.set(new TextEncoder().encode("xyz"), 40_000);
    const fetch = vi.fn(async () => new Response(whole, { status: 200, headers: { "content-length": String(whole.length) } }));
    const bytes = await createS3ObjectStore({ ...config, fetch }).readRange(key, { offset: 40_000, length: 3 });
    expect(new TextDecoder().decode(bytes ?? undefined)).toBe("xyz");
  });

  it("fails a request that never answers inside the deadline (ARCH-21b)", async () => {
    const key = newObjectKey("invoices");
    const never = vi.fn(() => new Promise<Response>(() => undefined));
    const log = captureLogger();
    const store = createS3ObjectStore({
      ...config,
      fetch: never as unknown as typeof fetch,
      deadline_ms: 50,
      logger: log,
    });
    await expect(store.head(key)).rejects.toMatchObject({ reason: "timeout" });
    // The failed attempt is logged under the store's fixed name, never its address (`OBS-09`).
    expect(log.events("outbound_call_failed").map((line) => line.fields)).toEqual([
      expect.objectContaining({ method: "HEAD", target: "object_store", reason: "timeout" }),
    ]);
  });

  it("answers head from the store's headers, and refuses an answer without a parseable pair", async () => {
    const key = newObjectKey("invoices");
    const both = vi.fn(
      async () =>
        new Response(null, {
          status: 200,
          headers: { "content-length": "3", "last-modified": "Wed, 21 Oct 2026 07:28:00 GMT" },
        }),
    );
    const head = await createS3ObjectStore({ ...config, fetch: both }).head(key);
    expect(head).toMatchObject({ key, size: 3 });
    expect(head?.last_modified).toEqual(new Date("2026-10-21T07:28:00Z"));
    for (const headers of [
      { "content-length": "3" },
      { "last-modified": "Wed, 21 Oct 2026 07:28:00 GMT" },
      { "content-length": "not-a-number", "last-modified": "Wed, 21 Oct 2026 07:28:00 GMT" },
      { "content-length": "3", "last-modified": "not a date" },
    ]) {
      const fetch = vi.fn(async () => new Response(null, { status: 200, headers }));
      const error = await createS3ObjectStore({ ...config, fetch }).head(key).catch((e: unknown) => e);
      expect(error, JSON.stringify(headers)).toBeInstanceOf(ObjectStoreError);
      expect(error).toMatchObject({ operation: "head", code: "MalformedHeadResponse" });
    }
  });

  it("refuses head and readRange on an object stored with a Content-Encoding, whose bytes a reader would get decoded", async () => {
    const key = newObjectKey("invoices");
    const coded = { "content-length": "3", "last-modified": "Wed, 21 Oct 2026 07:28:00 GMT", "content-encoding": "gzip" };
    const fetch = vi.fn(async () => new Response(null, { status: 200, headers: coded }));
    const store = createS3ObjectStore({ ...config, fetch });
    await expect(store.head(key)).rejects.toMatchObject({ operation: "head", code: "StoredContentEncoding" });
    const ranged = vi.fn(async () => new Response(null, { status: 206, headers: { "content-encoding": "gzip" } }));
    await expect(createS3ObjectStore({ ...config, fetch: ranged }).readRange(key, { offset: 0, length: 3 })).rejects.toMatchObject({
      operation: "readRange",
      code: "StoredContentEncoding",
    });
    const identity = vi.fn(async () => new Response(null, { status: 200, headers: { ...coded, "content-encoding": "identity" } }));
    expect(await createS3ObjectStore({ ...config, fetch: identity }).head(key)).toMatchObject({ key, size: 3 });
  });

  it("reads a missing LastModified as no timestamp, not the epoch", async () => {
    const a = newObjectKey("invoices");
    const fetch = vi.fn(
      async () => new Response(`<ListBucketResult><Contents><Key>${a}</Key><Size>12</Size></Contents></ListBucketResult>`),
    );
    const page = await createS3ObjectStore({ ...config, fetch }).list("invoices/", { limit: 1 });
    expect(Number.isFinite(page.objects[0]?.last_modified.getTime())).toBe(false);
  });

  it("parses a ListObjectsV2 page and its continuation", async () => {
    const a = newObjectKey("invoices");
    const fetch = vi.fn(
      async () =>
        new Response(
          `<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>${a}</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><Size>12</Size></Contents><NextContinuationToken>n&amp;1</NextContinuationToken></ListBucketResult>`,
        ),
    );
    const page = await createS3ObjectStore({ ...config, fetch }).list("invoices/", { limit: 1 });
    expect(page).toEqual({ objects: [{ key: a, size: 12, last_modified: new Date("2026-01-01T00:00:00Z") }], after: "n&1" });
    const call = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(call[0].searchParams.get("list-type")).toBe("2");
    expect(call[0].searchParams.get("prefix")).toBe("invoices/");
  });
});

objectStoreContract("the fake", (clock) => {
  const store = createFakeObjectStore({ now: clock });
  return { store, send: (url, init) => store.fetch(url, init) };
});

function base32Reference(bytes: Uint8Array): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bits = Array.from(bytes, (b) => b.toString(2).padStart(8, "0")).join("");
  let out = "";
  for (let i = 0; i < bits.length; i += 5) out += alphabet[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
}
