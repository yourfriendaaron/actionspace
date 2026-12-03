/**
 * The signed `state` envelope (`SEC-17`, `JWT-16`): its round trip, the
 * signature and expiry refusals, and the constant-time nonce compare that
 * binds a provider callback to the flow cookie it was issued under. Every
 * failure is one fixed `invalid_request`, so the envelope discloses nothing
 * about why it was refused.
 */

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  STATE_TTL_SECONDS,
  newStateNonce,
  signState,
  stateNonceMatches,
  verifyState,
} from "../src/protocol/oauth.js";

const SECRET = Buffer.alloc(32, 5);
const OTHER_SECRET = Buffer.alloc(32, 6);
const AT = new Date("2026-10-20T12:00:00.000Z");

function refusal(secret: Buffer, value: string, now = AT): { code?: string; message?: string } {
  try {
    verifyState(secret, value, { now });
    return {};
  } catch (error) {
    const oauth = error as { code?: string; message?: string };
    return {
      ...(oauth.code === undefined ? {} : { code: oauth.code }),
      ...(oauth.message === undefined ? {} : { message: oauth.message }),
    };
  }
}

function base64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

/** A correctly signed envelope over a body the test chose, so the parse and the expiry are read on their own. */
function signedBody(body: Record<string, unknown>, secret = SECRET): string {
  const encoded = base64url(JSON.stringify(body));
  return `${encoded}.${createHmac("sha256", secret).update(encoded).digest("base64url")}`;
}

describe("signState and verifyState", () => {
  it("round-trip the payload and add the issued-at, expiry and nonce", () => {
    const signed = signState(SECRET, { kind: "session", sub: "usr_person" }, { now: AT });
    const payload = verifyState(SECRET, signed, { now: AT });

    expect(payload).toMatchObject({ kind: "session", sub: "usr_person" });
    expect(payload["iat"]).toBe(Math.floor(AT.getTime() / 1000));
    expect(payload["exp"]).toBe(Math.floor(AT.getTime() / 1000) + STATE_TTL_SECONDS);
    expect(typeof payload["nonce"]).toBe("string");
  });

  it("refuse a payload changed under its signature", () => {
    const signed = signState(SECRET, { kind: "session", sub: "usr_person" }, { now: AT });
    const [, signature] = signed.split(".") as [string, string];
    const tampered = `${base64url(JSON.stringify({ kind: "session", sub: "usr_attacker", exp: 4102444800 }))}.${signature}`;
    expect(refusal(SECRET, tampered)).toMatchObject({ code: "invalid_request", message: /did not verify/ });
  });

  it("refuse an envelope signed with another secret", () => {
    const signed = signState(OTHER_SECRET, { kind: "session", sub: "usr_person" }, { now: AT });
    expect(refusal(SECRET, signed)).toMatchObject({ code: "invalid_request", message: /did not verify/ });
  });

  it("refuse a truncated or malformed envelope", () => {
    const signed = signState(SECRET, { kind: "session" }, { now: AT });
    const [encoded, signature] = signed.split(".") as [string, string];
    expect(refusal(SECRET, encoded)).toMatchObject({ code: "invalid_request", message: /malformed/ });
    expect(refusal(SECRET, `${encoded}.${signature}.extra`)).toMatchObject({
      code: "invalid_request",
      message: /malformed/,
    });
    // A body that is not JSON behind a signature made over it is still malformed, never a pass.
    const notJson = base64url("not json");
    const signedNotJson = `${notJson}.${createHmac("sha256", SECRET).update(notJson).digest("base64url")}`;
    expect(refusal(SECRET, signedNotJson)).toMatchObject({ code: "invalid_request", message: /malformed/ });
  });

  it("refuse an expired envelope", () => {
    const signed = signState(SECRET, { kind: "session" }, { ttlSeconds: 60, now: new Date(AT.getTime() - 120_000) });
    expect(refusal(SECRET, signed)).toMatchObject({ code: "invalid_request", message: /expired/ });
  });

  it("refuse a non-numeric expiry even when the signature is whole", () => {
    const signed = signedBody({ kind: "session", exp: "4102444800" });
    expect(refusal(SECRET, signed)).toMatchObject({ code: "invalid_request", message: /expired/ });
  });
});

describe("stateNonceMatches", () => {
  it("matches the nonce it was issued with, constant-time", () => {
    const nonce = newStateNonce();
    expect(stateNonceMatches(nonce, nonce)).toBe(true);
  });

  it("refuses a non-string, a wrong length and any differing byte", () => {
    const nonce = newStateNonce();
    expect(stateNonceMatches(undefined, nonce)).toBe(false);
    expect(stateNonceMatches(42, nonce)).toBe(false);
    expect(stateNonceMatches(null, nonce)).toBe(false);
    expect(stateNonceMatches({ nonce }, nonce)).toBe(false);

    expect(stateNonceMatches(nonce.slice(1), nonce)).toBe(false);
    expect(stateNonceMatches(`${nonce}x`, nonce)).toBe(false);
    expect(stateNonceMatches("", nonce)).toBe(false);

    const first = `${nonce[0] === "A" ? "B" : "A"}${nonce.slice(1)}`;
    expect(stateNonceMatches(first, nonce)).toBe(false);
    const last = `${nonce.slice(0, -1)}${nonce.endsWith("A") ? "B" : "A"}`;
    expect(stateNonceMatches(last, nonce)).toBe(false);
  });
});
