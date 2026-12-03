/**
 * `API-10`'s continuation form: the list helpers' shapes, and the signed
 * cursor, issued and read back, refusing as a 400 every cursor it did not
 * issue for this query inside its age.
 */
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CONTINUATION_REASONS,
  CURSOR_MAX_LENGTH,
  DEFAULT_CURSOR_MAX_AGE_SECONDS,
  DomainError,
  PAGE_SIZES,
  canonicalize,
  continuationInput,
  continuationOutput,
  decodeCursor,
  encodeCursor,
} from "../src/index.js";
import { Registry } from "../src/registry.js";

const KEY = "k".repeat(32);
const NOW = 1_800_000_000;
const QUERY = { owner: "usr_alice", filter: { kind: "login" }, sort: "seq" };
const Position = z.strictObject({ after_seq: z.number().int() });

const issue = (position: unknown = { after_seq: 41 }, overrides: { now?: number; query?: unknown } = {}): string =>
  encodeCursor({ key: KEY, query: overrides.query ?? QUERY, position, now: overrides.now ?? NOW });

const read = (cursor: string, overrides: { now?: number; query?: unknown; key?: string; maxAgeSeconds?: number } = {}) =>
  decodeCursor(cursor, {
    key: overrides.key ?? KEY,
    query: overrides.query ?? QUERY,
    position: Position,
    now: overrides.now ?? NOW,
    ...(overrides.maxAgeSeconds === undefined ? {} : { maxAgeSeconds: overrides.maxAgeSeconds }),
  });

/** A 400 whose detail names no reason, so a caller learns nothing about why. */
function expectRefused(run: () => unknown): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect(caught).toMatchObject({ status: 400, code: "bad_request" });
  expect((caught as DomainError).detail).toBe(
    "The cursor is not one this list issued for this query, or it has expired. Request the first page again.",
  );
}

describe("continuationInput and continuationOutput", () => {
  it("takes an optional cursor and a closed page size, with the list's filters", () => {
    const input = continuationInput({ filters: { kind: z.string().optional() } });
    expect(input.parse({})).toEqual({ page_size: PAGE_SIZES[0] });
    expect(input.parse({ cursor: "abc.def", page_size: 50, kind: "login" })).toEqual({ cursor: "abc.def", page_size: 50, kind: "login" });
    expect(input.safeParse({ page_size: 25 }).success).toBe(false);
    expect(input.safeParse({ cursor: "" }).success).toBe(false);
    expect(input.safeParse({ cursor: "a".repeat(CURSOR_MAX_LENGTH + 1) }).success).toBe(false);
    // Strict: no page number, offset or limit rides along.
    expect(input.safeParse({ page: 2 }).success).toBe(false);
    expect(input.safeParse({ offset: 20 }).success).toBe(false);
  });

  it("refuses a filter named for the list's own paging", () => {
    expect(() => continuationInput({ filters: { cursor: z.string() } })).toThrow(/"cursor".*API-10/);
    expect(() => continuationInput({ filters: { page_size: z.number() } })).toThrow(/"page_size".*API-10/);
  });

  it("returns items, page_size and next, which is null on the last page", () => {
    const output = continuationOutput(z.object({ seq: z.number() }));
    expect(output.parse({ items: [{ seq: 1 }], page_size: 10, next: issue() })).toMatchObject({ page_size: 10 });
    expect(output.parse({ items: [], page_size: 10, next: null })).toEqual({ items: [], page_size: 10, next: null });
    expect(output.safeParse({ items: [], page_size: 10 }).success).toBe(false);
    expect(output.safeParse({ items: [], page_size: 10, next: null, total_items: 0 }).success).toBe(true);
  });
});

describe("encodeCursor and decodeCursor", () => {
  it("holds the query as a fingerprint, independent of key order", () => {
    const cursor = issue();
    expect(read(cursor, { query: { sort: "seq", filter: { kind: "login" }, owner: "usr_alice" } })).toEqual({ after_seq: 41 });
    // Base64url JSON, so the owner and filter are not carried in the clear.
    const [payload = ""] = cursor.split(".");
    expect(Buffer.from(payload, "base64url").toString("utf8")).not.toContain("usr_alice");
  });

  it("refuses a cursor issued for another owner or another filter", () => {
    const cursor = issue();
    expectRefused(() => read(cursor, { query: { ...QUERY, owner: "usr_bob" } }));
    expectRefused(() => read(cursor, { query: { ...QUERY, filter: { kind: "logout" } } }));
  });

  it("refuses a cursor signed under another key", () => {
    expectRefused(() => read(issue(), { key: "o".repeat(32) }));
  });

  it("refuses a tampered position, even one re-encoded as valid JSON", () => {
    const [, signature = ""] = issue().split(".");
    const q = createHash("sha256").update(canonicalize(QUERY)).digest("base64url");
    const forged = Buffer.from(JSON.stringify({ v: 1, iat: NOW, q, p: { after_seq: 0 } }), "utf8").toString("base64url");
    // The same body under the right key reads back, so the refusal below is the signature's.
    const resigned = createHmac("sha256", KEY).update("actionspace.cursor.v1.").update(forged).digest("base64url");
    expect(read(`${forged}.${resigned}`)).toEqual({ after_seq: 0 });
    expectRefused(() => read(`${forged}.${signature}`));
  });

  it("refuses a cursor past its age, and one issued ahead of the clock", () => {
    const cursor = issue();
    expect(read(cursor, { now: NOW + DEFAULT_CURSOR_MAX_AGE_SECONDS })).toEqual({ after_seq: 41 });
    expectRefused(() => read(cursor, { now: NOW + DEFAULT_CURSOR_MAX_AGE_SECONDS + 1 }));
    expectRefused(() => read(cursor, { now: NOW + 61, maxAgeSeconds: 60 }));
    expectRefused(() => read(issue({ after_seq: 41 }, { now: NOW + 3600 })));
  });

  it("refuses a correctly signed cursor whose position the list does not read", () => {
    expectRefused(() => read(issue({ after: "x" })));
  });

  it("refuses malformed text as a 400, never a 500", () => {
    for (const cursor of ["", ".", "abc", "abc.", ".abc", "a.b.c", "not base64!.x", "a".repeat(CURSOR_MAX_LENGTH + 1)]) {
      expectRefused(() => read(cursor));
    }
  });

  it("refuses a payload this key signed that is not JSON, as a 400", () => {
    const payload = Buffer.from("{not json", "utf8").toString("base64url");
    const signature = createHmac("sha256", KEY).update("actionspace.cursor.v1.").update(payload).digest("base64url");
    expectRefused(() => read(`${payload}.${signature}`));
  });

  it("refuses a key shorter than 32 bytes on both sides", () => {
    expect(() => encodeCursor({ key: "short", query: QUERY, position: {} })).toThrow(/at least 32/);
    expect(() => decodeCursor(issue(), { key: new Uint8Array(16), query: QUERY, position: Position })).toThrow(/at least 32/);
  });

  it("refuses to issue a position too long for a cursor", () => {
    expect(() => issue({ link: "x".repeat(CURSOR_MAX_LENGTH) })).toThrow(/API-10/);
  });
});

describe("the descriptor's continuation field", () => {
  const list = (continuation: unknown) => ({
    name: "list_audit_events",
    title: "List audit events",
    summary: "List the audit events.",
    required_scope: "audit:event.read",
    side_effects: ["read"] as const,
    data_class: "internal" as const,
    resource_type: "audit.event" as const,
    continuation: continuation as never,
    input: continuationInput(),
    output: continuationOutput(z.object({ seq: z.number() })),
    handler: () => Promise.resolve({ items: [], page_size: 10 as const, next: null }),
  });

  it("takes a reason from the closed set", () => {
    for (const reason of CONTINUATION_REASONS) {
      expect(() => new Registry().define(list({ reason }))).not.toThrow();
    }
  });

  it("refuses any other reason", () => {
    expect(() => new Registry().define(list({ reason: "convenience" }))).toThrow(/continuation\.reason.*API-10/);
  });
});
