/**
 * `/token` client authentication, without a database: `client_secret_basic`
 * decoded exactly as RFC 6749 §2.3.1 encodes it, one method per request
 * (§2.3), and refusals that never quote the header (`SEC-05`). The secret
 * itself is verified downstream by the one scrypt compare both methods share;
 * that end of it runs against a real kernel in an adopter's suite.
 */

import { describe, expect, it } from "vitest";
import { parseBasicCredentials, tokenClientCredentials } from "../src/protocol/client-auth.js";
import { OAuthError } from "../src/protocol/oauth.js";

/** §2.3.1: form-encode each half, join with `:`, base64. */
function basic(id: string, secret: string): string {
  const form = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
  return `Basic ${Buffer.from(`${form(id)}:${form(secret)}`, "utf8").toString("base64")}`;
}

function refusal(run: () => unknown): OAuthError {
  try {
    run();
  } catch (error) {
    if (error instanceof OAuthError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("client_secret_basic (RFC 6749 §2.3.1)", () => {
  it("decodes the id and secret, including characters the form encoding escapes", () => {
    expect(parseBasicCredentials(basic("svc_01K5CLIENT", "s3cr:t+/= ü%"))).toEqual({
      clientId: "svc_01K5CLIENT",
      clientSecret: "s3cr:t+/= ü%",
    });
    // The scheme is case-insensitive (RFC 7235 §2.1).
    expect(parseBasicCredentials(basic("a", "b").replace("Basic", "basic")).clientId).toBe("a");
  });

  it("refuses a malformed header as invalid_client, never quoting it", () => {
    const secretish = "do-not-echo-this-value";
    const cases = [
      "Bearer abc",
      "Basic",
      "Basic ",
      `Basic ${Buffer.from(`id-without-colon${secretish}`).toString("base64")}`,
      `Basic ${Buffer.from(`:${secretish}`).toString("base64")}`,
      `Basic ${Buffer.from("id:").toString("base64")}`,
      "Basic !!!not-base64!!!",
      `Basic ${Buffer.from(`id:${secretish}`).toString("base64").replace(/=+$/, "")}x`,
      `Basic ${Buffer.from(`id%zz:${secretish}`).toString("base64")}`,
      `Basic ${Buffer.from([0x69, 0x64, 0x3a, 0xff, 0xfe]).toString("base64")}`,
      `${basic("id", secretish)} extra`,
    ];
    for (const header of cases) {
      const error = refusal(() => parseBasicCredentials(header));
      expect(error.code, header).toBe("invalid_client");
      expect(error.message, header).not.toContain(secretish);
    }
  });
});

describe("one client authentication method per request (RFC 6749 §2.3)", () => {
  it("passes the form through untouched when no header is sent (client_secret_post)", () => {
    expect(tokenClientCredentials(undefined, { clientId: "c", clientSecret: "s" })).toEqual({
      clientId: "c",
      clientSecret: "s",
    });
  });

  it("takes the header's pair, with or without a matching body client_id", () => {
    expect(tokenClientCredentials(basic("c", "s"), { clientId: undefined, clientSecret: undefined })).toEqual({
      clientId: "c",
      clientSecret: "s",
    });
    expect(tokenClientCredentials(basic("c", "s"), { clientId: "c", clientSecret: undefined })).toEqual({
      clientId: "c",
      clientSecret: "s",
    });
  });

  it("refuses credentials in both places as invalid_request", () => {
    for (const secret of ["s", ""]) {
      expect(
        refusal(() => tokenClientCredentials(basic("c", "s"), { clientId: "c", clientSecret: secret })).code,
      ).toBe("invalid_request");
    }
  });

  it("refuses a body client_id naming another client than the header as invalid_client", () => {
    expect(
      refusal(() => tokenClientCredentials(basic("c", "s"), { clientId: "other", clientSecret: undefined })).code,
    ).toBe("invalid_client");
  });
});
