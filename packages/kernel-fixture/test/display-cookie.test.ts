/**
 * The fixture app's sealed cookie (`IDN-09` 9a): AES-256-GCM refuses a
 * tampered value, the browser gets the flags that keep the seal private, and
 * the value carries no part of the refresh token it seals.
 *
 * The fixture stack serves TLS on localhost, so `Secure` holds here with no
 * local exception.
 */

import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createSealer, displayCookieSession } from "../src/surfaces/display-cookie.js";
import type { Sealer } from "../src/surfaces/display-cookie.js";

const COOKIE = "fixture_display_session";
const REFRESH = "refresh-token-secret-0123456789abcdef";
const KEY = Buffer.alloc(32, 5);

/** What the display entry writes: the session JSON, refresh token included. */
const SESSION = JSON.stringify({ v: 1, refreshToken: REFRESH });

/** One byte flipped in a named part of the sealed value. */
function flip(value: string, part: "iv" | "tag" | "ciphertext"): string {
  const pieces = value.split(".");
  const at = { iv: 1, tag: 2, ciphertext: 3 }[part];
  const bytes = Buffer.from(pieces[at] ?? "", "base64url");
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  pieces[at] = bytes.toString("base64url");
  return pieces.join(".");
}

/** A route that reads one request's display cookie, as the BFF does. */
function reader(sealer: Sealer): Hono {
  const app = new Hono();
  app.get("/read", (c) => {
    const session = displayCookieSession(c, COOKIE, sealer);
    return c.json({ held: session.port.get() ?? null });
  });
  return app;
}

describe("the fixture's sealed display cookie", () => {
  it("opens a value it sealed", () => {
    const sealer = createSealer(KEY);
    expect(sealer.open(sealer.seal(SESSION))).toBe(SESSION);
  });

  it.each(["iv", "tag", "ciphertext"] as const)("refuses a sealed value with one flipped %s byte", async (part) => {
    const sealer = createSealer(KEY);
    const tampered = flip(sealer.seal(SESSION), part);
    expect(sealer.open(tampered)).toBeUndefined();
    // The request holds no session, so the BFF answered as it does to no cookie.
    const response = await reader(sealer).request("/read", {
      headers: { cookie: `${COOKIE}=${tampered}` },
    });
    expect(await response.json()).toEqual({ held: null });
  });

  it.each([12, 8, 4])("refuses a tag cut to %i bytes", (length) => {
    const sealer = createSealer(KEY);
    const pieces = sealer.seal(SESSION).split(".");
    pieces[2] = Buffer.from(pieces[2] ?? "", "base64url").subarray(0, length).toString("base64url");
    expect(sealer.open(pieces.join("."))).toBeUndefined();
  });

  it("refuses a sealed value of another version", () => {
    const sealer = createSealer(KEY);
    const [version, ...rest] = sealer.seal(SESSION).split(".");
    expect(version).toBe("v1");
    expect(sealer.open(["v2", ...rest].join("."))).toBeUndefined();
  });

  it("sets Path, HttpOnly, Secure and SameSite=Strict", async () => {
    const sealer = createSealer(KEY);
    const app = new Hono();
    app.get("/write", (c) => {
      const session = displayCookieSession(c, COOKIE, sealer);
      session.port.set(SESSION);
      session.commit();
      return c.text("ok");
    });
    const header = (await app.request("/write")).headers.get("set-cookie") ?? "";
    expect(header).toContain("Path=/");
    expect(header).toContain("HttpOnly");
    expect(header).toContain("Secure");
    expect(header).toContain("SameSite=Strict");
    expect(header).toContain("Max-Age=2592000");
  });

  it("carries no part of the refresh token it seals", async () => {
    const sealer = createSealer(KEY);
    const app = new Hono();
    app.get("/write", (c) => {
      const session = displayCookieSession(c, COOKIE, sealer);
      session.port.set(SESSION);
      session.commit();
      return c.text("ok");
    });
    const header = (await app.request("/write")).headers.get("set-cookie") ?? "";
    const value = header.slice(0, header.indexOf(";"));
    expect(value).not.toContain(REFRESH);
    for (let start = 0; start + 9 <= REFRESH.length; start += 1) {
      expect(value).not.toContain(REFRESH.slice(start, start + 9));
    }
  });
});
