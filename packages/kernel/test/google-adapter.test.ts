/**
 * The Google adapter against a fixture issuer, with no network: the JWKS is
 * served by a fetch the test holds. People are keyed on `sub`; both issuer
 * spellings Google signs under are accepted and no other; the `hd` claim is
 * checked against the organisation's domain on the verified token; the email
 * must be verified; the algorithm and audience are pinned; and an unknown
 * `kid` refetches the key set once the cooldown has passed.
 */

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey, JWK, JWTPayload } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createGoogleVerifier,
  GOOGLE_ISSUERS,
  SignInRefused,
  SignInVerificationFailed,
} from "../src/adapters/google/verify.js";
import type { GoogleVerifierConfig } from "../src/adapters/google/verify.js";

const AUDIENCE = "kernel-fixture.apps.googleusercontent.test";
const DOMAIN = "example.com";
const JWKS_URI = "https://keys.fixture.test/oauth2/v3/certs";

interface FixtureKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JWK;
}

async function fixtureKey(kid: string, alg = "RS256"): Promise<FixtureKey> {
  const { privateKey, publicKey } = await generateKeyPair(alg);
  const jwk = { ...(await exportJWK(publicKey)), kid, alg, use: "sig" };
  return { kid, privateKey, jwk };
}

let keyA: FixtureKey;
let keyB: FixtureKey;

beforeAll(async () => {
  keyA = await fixtureKey("kid-a");
  keyB = await fixtureKey("kid-b");
});

afterEach(() => {
  vi.useRealTimers();
});

/** A JWKS endpoint the test controls: what it publishes, and how often it was read. */
function fixtureJwks(published: FixtureKey[]) {
  const state = { keys: published, fetches: 0 };
  const fetch = async (url: string): Promise<Response> => {
    expect(url).toBe(JWKS_URI);
    state.fetches += 1;
    return new Response(JSON.stringify({ keys: state.keys.map((key) => key.jwk) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { state, fetch };
}

interface TokenOptions {
  issuer?: string;
  audience?: string;
  alg?: string;
}

async function token(key: FixtureKey, claims: Record<string, unknown>, options: TokenOptions = {}): Promise<string> {
  // A claim given as `undefined` is left out of the token.
  const payload: JWTPayload = JSON.parse(JSON.stringify({
    sub: "110169484474386276334",
    hd: DOMAIN,
    email: `chloe@${DOMAIN}`,
    email_verified: true,
    name: "Chloe",
    ...claims,
  })) as JWTPayload;
  return new SignJWT(payload)
    .setProtectedHeader({ alg: options.alg ?? "RS256", kid: key.kid })
    .setIssuer(options.issuer ?? GOOGLE_ISSUERS[0])
    .setAudience(options.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key.privateKey);
}

function verifier(fetch: GoogleVerifierConfig["fetch"], overrides: Partial<GoogleVerifierConfig> = {}) {
  return createGoogleVerifier({
    audience: AUDIENCE,
    hostedDomain: DOMAIN,
    jwksUri: JWKS_URI,
    ...(fetch === undefined ? {} : { fetch }),
    ...overrides,
  });
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SignInVerificationFailed);
  return (error as SignInVerificationFailed).signInReason;
}

async function refusalOf(promise: Promise<unknown>): Promise<SignInRefused["refusal"]> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SignInRefused);
  return (error as SignInRefused).refusal;
}

describe("the Google adapter keys a person on sub", () => {
  it("keys the person on sub, never the email, which only rides along", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const verify = verifier(fetch);
    const first = await verify(await token(keyA, {}));
    expect(first).toEqual({ idpSub: "110169484474386276334", email: `chloe@${DOMAIN}`, displayName: "Chloe" });
    // The account's address changes; the person does not.
    const renamed = await verify(await token(keyA, { email: `chloe.martin@${DOMAIN}` }));
    expect(renamed.idpSub).toBe(first.idpSub);
    expect(renamed.email).toBe(`chloe.martin@${DOMAIN}`);
  });

  it("refuses a token with no sub as carrying no stable subject", async () => {
    const { fetch } = fixtureJwks([keyA]);
    expect(await reasonOf(verifier(fetch)(await token(keyA, { sub: undefined })))).toBe("missing_subject");
    expect(await reasonOf(verifier(fetch)(await token(keyA, { sub: "" })))).toBe("missing_subject");
  });
});

describe("the Google adapter's issuer and audience", () => {
  it("accepts both spellings Google signs under", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const verify = verifier(fetch);
    for (const issuer of ["https://accounts.google.com", "accounts.google.com"]) {
      expect((await verify(await token(keyA, {}, { issuer }))).idpSub).toBe("110169484474386276334");
    }
  });

  it("refuses any other issuer", async () => {
    const { fetch } = fixtureJwks([keyA]);
    for (const issuer of ["https://accounts.google.com/", "http://accounts.google.com", "https://accounts.google.test"]) {
      expect(await reasonOf(verifier(fetch)(await token(keyA, {}, { issuer })))).toBe("issuer_mismatch");
    }
  });

  it("refuses a token issued to another client", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const other = await token(keyA, {}, { audience: "another-app.apps.googleusercontent.test" });
    expect(await reasonOf(verifier(fetch)(other))).toBe("audience_mismatch");
  });

  it("reads the audience at the first verification, not when built", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const audience = vi.fn(() => AUDIENCE);
    const verify = verifier(fetch, { audience });
    expect(audience).not.toHaveBeenCalled();
    await verify(await token(keyA, {}));
    expect(audience).toHaveBeenCalledTimes(1);
  });

  it("refuses a token signed with any algorithm but RS256", async () => {
    const es = await fixtureKey("kid-es", "ES256");
    const { fetch } = fixtureJwks([keyA, es]);
    expect(await reasonOf(verifier(fetch)(await token(es, {}, { alg: "ES256" })))).toBe("algorithm_rejected");
  });
});

describe("the Google adapter's organisation gate", () => {
  it("refuses an hd outside the configured domain, naming only that domain", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const refusal = await refusalOf(verifier(fetch)(await token(keyA, { hd: "elsewhere.test", jti: "jti-1" })));
    expect(refusal).toEqual({
      reason: "foreign_domain",
      idpSub: "110169484474386276334",
      emailDomain: "elsewhere.test",
      providerTokenId: "jti-1",
    });
  });

  it("refuses a subdomain or a parent of the configured domain: hd is matched exactly", async () => {
    const { fetch } = fixtureJwks([keyA]);
    for (const hd of [`eng.${DOMAIN}`, "com", `${DOMAIN}.evil.test`]) {
      expect((await refusalOf(verifier(fetch)(await token(keyA, { hd })))).reason).toBe("foreign_domain");
    }
  });

  it("refuses an account outside any Workspace, which carries no hd, whatever its email says", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const refusal = await refusalOf(verifier(fetch)(await token(keyA, { hd: undefined })));
    expect(refusal.reason).toBe("foreign_domain");
    expect(refusal.emailDomain).toBe(DOMAIN);
  });

  it("matches hd without regard to case, and admits an address on another of the organisation's domains", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const verify = verifier(fetch, { hostedDomain: "Example.COM" });
    const identity = await verify(await token(keyA, { hd: "EXAMPLE.com", email: "chloe@alias.example.org" }));
    expect(identity.email).toBe("chloe@alias.example.org");
  });

  it("refuses an unverified email, and reads the string spelling of a verified one", async () => {
    const { fetch } = fixtureJwks([keyA]);
    const verify = verifier(fetch);
    for (const email_verified of [false, "false", undefined]) {
      expect(await reasonOf(verify(await token(keyA, { email_verified })))).toBe("missing_email");
    }
    expect((await verify(await token(keyA, { email_verified: "true" }))).email).toBe(`chloe@${DOMAIN}`);
    expect(await reasonOf(verify(await token(keyA, { email: undefined })))).toBe("missing_email");
  });

  it("refuses a hosted domain that is empty, padded, carries an @ or names every Workspace", () => {
    const { fetch } = fixtureJwks([keyA]);
    for (const hostedDomain of ["", " example.com", "@example.com", "*"]) {
      expect(() => verifier(fetch, { hostedDomain })).toThrow(/misconfigured/);
    }
  });
});

describe("the Google adapter refetches its key set on an unknown kid", () => {
  it("fetches once, then again for a kid it does not hold once the cooldown has passed", async () => {
    const jwks = fixtureJwks([keyA]);
    const verify = verifier(jwks.fetch, { jwksCooldownMs: 1_000 });
    await verify(await token(keyA, {}));
    expect(jwks.state.fetches).toBe(1);

    // Google rotates to a key this process has never seen.
    jwks.state.keys = [keyA, keyB];
    vi.useFakeTimers({ now: Date.now() + 2_000, toFake: ["Date"] });
    expect((await verify(await token(keyB, {}))).idpSub).toBe("110169484474386276334");
    expect(jwks.state.fetches).toBe(2);
  });

  it("refuses an unknown kid within the cooldown without refetching", async () => {
    const jwks = fixtureJwks([keyA]);
    const verify = verifier(jwks.fetch);
    await verify(await token(keyA, {}));
    jwks.state.keys = [keyA, keyB];
    expect(await reasonOf(verify(await token(keyB, {})))).toBe("jwks_unavailable");
    expect(jwks.state.fetches).toBe(1);
  });

  it("reads an unreachable key set as jwks_unavailable", async () => {
    const verify = verifier(async () => new Response("down", { status: 503 }));
    expect(await reasonOf(verify(await token(keyA, {})))).toBe("jwks_unavailable");
  });
});
