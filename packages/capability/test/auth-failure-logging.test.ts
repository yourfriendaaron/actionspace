/**
 * The verifier's must-log path (`OBS-05b`, `OBS-10`): every refusal leaves a
 * line with a fixed reason and throws `InvalidToken` carrying the same reason
 * for the surface's `auth_failed` line; a key-set outage is its own
 * `error`-level event, because every caller fails until it answers. No line
 * carries the token, and the envelope still says only `invalid_token`
 * (`JWT-07`, `JWT-08`).
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { createKernelVerifier } from "../src/jwt.js";
import { InvalidToken, problemDetails } from "../src/index.js";
import { captureLogger } from "../src/testing.js";

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

const ISSUER = "https://os.acme.com";
const AUDIENCE = "https://crm.acme.com";
const JWKS_URI = "https://os.acme.com/.well-known/jwks.json";

let privateKey: SigningKey;
let strangerKey: SigningKey;
let jwksBody: string;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  strangerKey = (await generateKeyPair("RS256")).privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwksBody = JSON.stringify({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] });
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function verifier(fetchImpl?: typeof fetch) {
  globalThis.fetch =
    fetchImpl ??
    ((async () =>
      new Response(jwksBody, { headers: { "content-type": "application/json" } })) as typeof fetch);
  const log = captureLogger();
  return { log, v: createKernelVerifier({ issuer: ISSUER, audience: AUDIENCE, jwksUri: JWKS_URI, logger: log }) };
}

async function mint(
  args: { claims?: Record<string, unknown>; lifetime?: string; exp?: number; key?: SigningKey; iat?: number } = {},
) {
  const jwt = new SignJWT({
    sub: "usr_alice",
    jti: "tok_real_01",
    principal_type: "user",
    roles: [],
    scopes: ["crm:read"],
    ...args.claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(args.iat)
    .setExpirationTime(args.exp ?? args.lifetime ?? "10m");
  return jwt.sign(args.key ?? privateKey);
}

async function refusal(v: ReturnType<typeof verifier>["v"], token: string): Promise<InvalidToken> {
  const err = await v.verify(token, "fresh", { correlation_id: "cor_auth" }).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(InvalidToken);
  return err as InvalidToken;
}

describe("the verifier logs every refusal with a fixed reason", () => {
  it.each<[string, () => Promise<string>, string]>([
    [
      "an expired token",
      () => {
        const now = Math.floor(Date.now() / 1000);
        return mint({ iat: now - 600, exp: now - 60 });
      },
      "expired",
    ],
    ["a token signed by a key the key set does not hold", () => mint({ key: strangerKey }), "signature_invalid"],
    ["a string that is not a token", async () => "not.a.jwt", "malformed"],
  ])("%s", async (_label, token, reason) => {
    const { log, v } = verifier();
    const presented = await token();
    const err = await refusal(v, presented);
    expect(err.reason).toBe(reason);
    log.expectEvent("token_verification_failed", { reason, correlation_id: "cor_auth" });
    expect(JSON.stringify(log.lines)).not.toContain(presented);
  });

  it.each<[string, typeof fetch]>([
    [
      "a key-set fetch that fails",
      (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    ],
    ["a key set answering non-200", (async () => new Response("down", { status: 503 })) as typeof fetch],
  ])("%s is an error-level outage line of its own", async (_label, fetchKeySet) => {
    const { log, v } = verifier(fetchKeySet);
    const token = await mint();
    const err = await refusal(v, token);
    expect(err.reason).toBe("key_set_unavailable");
    const outage = log.expectEvent("key_set_fetch_failed", { correlation_id: "cor_auth" });
    expect(outage.level).toBe("error");
    log.expectEvent("token_verification_failed", { reason: "key_set_unavailable" });
    expect(JSON.stringify(log.lines)).not.toContain(token);
  });

  it("a verified token whose claims fail is claims_invalid, the claim name in the log only", async () => {
    const { log, v } = verifier();
    const err = await refusal(v, await mint({ lifetime: "1d" }));
    expect(err.reason).toBe("claims_invalid");
    log.expectEvent("token_claims_invalid", { reason: "lifetime_exceeded", sub: "usr_alice" });
    const env = problemDetails({ err, correlation_id: "cor_auth", typeBaseUri: "https://acme.com/errors" });
    expect(JSON.stringify(env)).not.toContain("claims_invalid");
    expect(JSON.stringify(env)).not.toContain("lifetime");
  });
});
