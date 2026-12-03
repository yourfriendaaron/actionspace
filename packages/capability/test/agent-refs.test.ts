/**
 * The ref shortener (`MCP-28`, `SEC-21a`): a ref is a digest of its id, the
 * same across instances; only refs an instance issued expand; ids inside a
 * link stay whole; a digest collision leaves the second id whole.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentRefs, agentRef, standaloneId } from "../src/index.js";

// Two ids whose SHA-256 share their first 50 bits, the ref's digest: a real collision, found offline by a cycle
// search over the ids `COLLIDE<60 digits>`.
const COLLIDING = [
  "COLLIDE000000000000000000000000000000000000000000000669071274735234",
  "COLLIDE000000000000000000000000000000000000000000000996070514582429",
] as const;

/** A long provider-style id: `AA` then 60 or more base64 characters. */
const PATTERN = standaloneId("AA[A-Za-z0-9+/_-]{60,}={0,2}");
const id = (seed: string): string => `AA${createHash("sha256").update(seed).digest("base64url")}${"x".repeat(20)}`;
const A = id("event-a");
const B = id("event-b");
const refs = (): AgentRefs => new AgentRefs({ pattern: PATTERN, prefix: "gid_" });

/** The reference digest: the first 50 bits of SHA-256, MSB first, in base32. */
function expectedRef(value: string, prefix: string): string {
  const digest = createHash("sha256").update(value).digest();
  let bits = "";
  for (const byte of digest.subarray(0, 7)) bits += byte.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < 50; i += 5) out += "abcdefghijklmnopqrstuvwxyz234567"[parseInt(bits.slice(i, i + 5), 2)];
  return `${prefix}${out}`;
}

describe("agentRef", () => {
  it("is the prefix and ten base32 characters of the id's SHA-256", async () => {
    expect(await agentRef(A, "gid_")).toBe(expectedRef(A, "gid_"));
    expect(await agentRef(A)).toMatch(/^ref_[a-z2-7]{10}$/);
  });
});

describe("AgentRefs.shorten", () => {
  it("gives the same id the same ref across two instances", async () => {
    const text = `event ${A} then ${B}`;
    const first = await refs().shorten(text);
    expect(first).toBe(await refs().shorten(text));
    expect(first).toBe(`event ${expectedRef(A, "gid_")} then ${expectedRef(B, "gid_")}`);
  });

  it("leaves an id after = or before % whole, and shortens one standing alone", async () => {
    const r = refs();
    const link = `https://example.test/open?itemid=${A}&x=1`;
    expect(await r.shorten(link)).toBe(link);
    const encoded = `${B}%3D`;
    expect(await r.shorten(encoded)).toBe(encoded);
    expect(await r.shorten(`(${A})`)).toBe(`(${expectedRef(A, "gid_")})`);
  });

  it("leaves the second id of a digest collision whole, and the ref bound to the first", async () => {
    const p = new AgentRefs({ pattern: standaloneId("COLLIDE[0-9]{60}"), prefix: "gid_" });
    const [a, b] = COLLIDING;
    expect(expectedRef(a, "gid_")).toBe(expectedRef(b, "gid_"));
    const shortened = await p.shorten(`${a} ${b}`);
    const ref = shortened.split(" ")[0];
    expect(ref).toBe(expectedRef(a, "gid_"));
    expect(shortened).toBe(`${ref} ${b}`);
    expect(await p.shorten(b)).toBe(b);
    expect(p.expand(ref)).toBe(a);
    expect(refs().expand(ref)).toBe(ref);
  });

  it("refuses a pattern that is not global, and a malformed prefix", () => {
    expect(() => new AgentRefs({ pattern: /AA[A-Za-z0-9]{60,}/ })).toThrow(/global/);
    expect(() => new AgentRefs({ pattern: PATTERN, prefix: "has space" })).toThrow(/prefix/);
  });

  it("leaves text with no id unchanged", async () => {
    expect(await refs().shorten("no ids here")).toBe("no ids here");
  });
});

describe("AgentRefs.expand", () => {
  it("passes a non-ref string and an unissued ref through unchanged", async () => {
    const r = refs();
    await r.shorten(A);
    const unissued = await agentRef(B, "gid_");
    expect(r.expand("plain text")).toBe("plain text");
    expect(r.expand(unissued)).toBe(unissued);
    expect(refs().expand(await agentRef(A, "gid_"))).toBe(await agentRef(A, "gid_"));
  });

  it("walks nested objects and arrays and leaves non-strings untouched", async () => {
    const r = refs();
    const ra = await agentRef(A, "gid_");
    const rb = await agentRef(B, "gid_");
    await r.shorten(`${A} ${B}`);
    const when = new Date(0);
    const input = {
      event_ids: [ra, { nested: rb, count: 2 }],
      note: `text containing ${ra}`,
      flag: true,
      empty: null,
      when,
    };
    expect(r.expand(input)).toEqual({
      event_ids: [A, { nested: B, count: 2 }],
      note: `text containing ${ra}`,
      flag: true,
      empty: null,
      when,
    });
    expect((r.expand(input) as { when: Date }).when).toBe(when);
    expect(r.expand(7)).toBe(7);
    expect(r.expand(undefined)).toBeUndefined();
  });
});
