/**
 * The audit-console link, `AUD-12` and `DSN-13`'s audit record. Refusals assert the
 * `DesignSystemRefusal` type, since a bare `toThrow()` would accept the raw
 * `TypeError` this module converts.
 */

import { describe, expect, it } from "vitest";
import { auditRecordUrl } from "../src/audit-link.js";
import { DesignSystemRefusal } from "../src/refusals.js";

const CONSOLE = "https://console.example.com";
const ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

/** So a `//` check does not trip on `https://`. */
const afterScheme = (url: string): string => url.slice(url.indexOf("://") + 3);

const tailAfterAudit = (url: string): string => url.slice(url.indexOf("/audit/") + "/audit/".length);

/** Asserts the refusal type and returns it so a case can read the message. */
function refused(run: () => unknown): DesignSystemRefusal {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DesignSystemRefusal);
  return caught as DesignSystemRefusal;
}

describe("auditRecordUrl — the configured console link", () => {
  it("builds the console's documented /audit/ route from the base and the id", () => {
    expect(auditRecordUrl(CONSOLE, ID)).toBe(`${CONSOLE}/audit/${ID}`);
  });

  it("strips ONE trailing slash, so the appended segment never doubles it", () => {
    expect(auditRecordUrl(`${CONSOLE}/`, ID)).toBe(`${CONSOLE}/audit/${ID}`);
    expect(afterScheme(auditRecordUrl(`${CONSOLE}/`, ID))).not.toContain("//");
  });

  it("keeps a mount path under the console origin", () => {
    expect(auditRecordUrl(`${CONSOLE}/ops`, ID)).toBe(`${CONSOLE}/ops/audit/${ID}`);
  });
});

describe("the base is validated as trusted", () => {
  it("accepts loopback http for local development", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(auditRecordUrl(`http://${host}:5173`, ID)).toBe(`http://${host}:5173/audit/${ID}`);
    }
  });

  it("refuses http off loopback, where the console is a lookalike in the clear", () => {
    refused(() => auditRecordUrl("http://console.example.com", ID));
    refused(() => auditRecordUrl("http://evil.example.com", ID));
  });

  it("refuses a relative base — the same-origin assumption the architecture does not make", () => {
    const error = refused(() => auditRecordUrl("/audit", ID));
    expect(error.message).toContain("absolute");
  });

  it("refuses a base carrying credentials", () => {
    refused(() => auditRecordUrl("https://user:pass@console.example.com", ID));
    refused(() => auditRecordUrl("https://user@console.example.com", ID));
  });

  it("refuses a base with a query or a fragment", () => {
    refused(() => auditRecordUrl(`${CONSOLE}?token=x`, ID));
    refused(() => auditRecordUrl(`${CONSOLE}#x`, ID));
  });

  it("refuses a base containing .., which URL normalization would otherwise hide", () => {
    refused(() => auditRecordUrl(`${CONSOLE}/../elsewhere`, ID));
  });

  it("refuses percent-encoded dot, slash or backslash, which decode past the raw check", () => {
    // The URL parser keeps these in the pathname; a console that decodes the
    // path would read `/ops/admin`, `..` or a backslash separator.
    refused(() => auditRecordUrl(`${CONSOLE}/ops%2fadmin`, ID));
    refused(() => auditRecordUrl(`${CONSOLE}/x%2ey`, ID));
    refused(() => auditRecordUrl(`${CONSOLE}/ops%5cadmin`, ID));
  });

  it("refuses a path whose one-time decoding carries a dot segment or separator", () => {
    // `%252e%252e` is `%2e%2e` after one decode — an encoded `..` the raw
    // blocklist cannot see; `%c0%ae` is an overlong `.` a guessing decoder
    // reads and a strict one refuses outright.
    refused(() => auditRecordUrl(`${CONSOLE}/%252e%252e`, ID));
    refused(() => auditRecordUrl(`${CONSOLE}/x%252fy`, ID));
    refused(() => auditRecordUrl(`${CONSOLE}/%c0%ae%c0%ae`, ID));
  });
});

describe("the id cannot escape its path segment", () => {
  it("encodes every delimiter rather than letting it end the segment", () => {
    const url = auditRecordUrl(CONSOLE, "a/b?c#d%e");
    expect(url).toBe(`${CONSOLE}/audit/a%2Fb%3Fc%23d%25e`);
    const tail = tailAfterAudit(url);
    expect(tail).toBe("a%2Fb%3Fc%23d%25e");
    expect(tail).not.toMatch(/[/?#]/);
  });

  it("refuses a blank or non-string id rather than linking at the console root", () => {
    for (const bad of ["", "   ", "\t\n"]) {
      refused(() => auditRecordUrl(CONSOLE, bad));
    }
    for (const bad of [undefined, null, 7, {}]) {
      refused(() => auditRecordUrl(CONSOLE, bad as unknown as string));
    }
  });

  it("refuses a dot segment, which a browser would resolve out of the path", () => {
    refused(() => auditRecordUrl(CONSOLE, "."));
    refused(() => auditRecordUrl(CONSOLE, ".."));
  });
});
