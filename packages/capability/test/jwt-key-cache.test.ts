/**
 * The verifier's key cache (`JWT-06` step 2, `AUTHZ-08`): a key id it has not
 * seen refetches the key set, so an ordinary rotation verifies at once, and a
 * cached set is trusted for at most five minutes, so a key the kernel revoked
 * in an emergency rotation stops verifying within them. The key set is an
 * in-process stub whose answer the test swaps; only `Date` is faked. Both
 * sources hold to it: an app's fetched `jwksUri` and the kernel's own
 * in-process `keySet`.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { JWK } from "jose";
import { createKernelVerifier } from "../src/jwt.js";
import { InvalidToken } from "../src/errors.js";
import { silentLogger } from "./helpers.js";

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

const ISSUER = "https://os.acme.com";
const AUDIENCE = "https://crm.acme.com";
const JWKS_URI = "https://os.acme.com/.well-known/jwks.json";
const MINUTE_MS = 60 * 1000;

const keys: Record<string, { privateKey: SigningKey; jwk: JWK }> = {};
let published: string[] = [];
let fetches = 0;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  for (const kid of ["old", "new"]) {
    const pair = await generateKeyPair("RS256", { extractable: true });
    keys[kid] = { privateKey: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid, alg: "RS256", use: "sig" } };
  }
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-08T12:00:00.000Z") });
  fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    return new Response(JSON.stringify(document()), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = realFetch;
});

async function mint(kid: string): Promise<string> {
  return new SignJWT({ sub: "usr_alice", jti: `tok_${kid}`, principal_type: "user", roles: [], scopes: ["crm:read"] })
    .setProtectedHeader({ alg: "RS256", kid })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(keys[kid]!.privateKey);
}

type Source = "jwksUri" | "keySet";

function document() {
  return { keys: published.map((kid) => keys[kid]!.jwk) };
}

function verifier(source: Source) {
  const claims = { logger: silentLogger, issuer: ISSUER, audience: AUDIENCE };
  if (source === "jwksUri") return createKernelVerifier({ ...claims, jwksUri: JWKS_URI });
  return createKernelVerifier({
    ...claims,
    keySet: async () => {
      fetches += 1;
      return document();
    },
  });
}

describe.each<Source>(["jwksUri", "keySet"])("the verifier's key cache, from %s", (source) => {
  it("refetches the key set on a key id it has not seen, so a rotated key verifies", async () => {
    published = ["old"];
    const verify = verifier(source);
    await verify.verify(await mint("old"), "fresh");
    expect(fetches).toBe(1);

    published = ["new", "old"];
    // Past jose's 30-second refetch cooldown, well inside the cache age.
    vi.setSystemTime(Date.now() + MINUTE_MS);
    const ctx = await verify.verify(await mint("new"), "fresh");
    expect(ctx.token.jti).toBe("tok_new");
    expect(fetches).toBe(2);
  });

  it("trusts a cached key for at most five minutes, so a revoked key stops verifying", async () => {
    published = ["old"];
    const verify = verifier(source);
    const token = await mint("old");
    await verify.verify(token, "fresh");

    // The kernel revokes `old` in an emergency rotation and publishes only `new`.
    published = ["new"];
    vi.setSystemTime(Date.now() + 5 * MINUTE_MS - 1000);
    await expect(verify.verify(token, "fresh")).resolves.toMatchObject({ token: { jti: "tok_old" } });
    expect(fetches).toBe(1);

    vi.setSystemTime(Date.now() + 2000);
    await expect(verify.verify(token, "fresh")).rejects.toBeInstanceOf(InvalidToken);
    expect(fetches).toBe(2);
  });
});

describe("the kernel's in-process key set", () => {
  it("never fetches over the network", async () => {
    published = ["old"];
    await verifier("keySet").verify(await mint("old"), "fresh");
    globalThis.fetch = (async () => {
      throw new Error("no network");
    }) as typeof fetch;
    await expect(verifier("keySet").verify(await mint("old"), "fresh")).resolves.toMatchObject({ token: { jti: "tok_old" } });
  });

  it("re-reads on an unknown key id at most once in thirty seconds, so junk key ids cost one read", async () => {
    published = ["old"];
    const verify = verifier("keySet");
    await verify.verify(await mint("old"), "fresh");
    vi.setSystemTime(Date.now() + MINUTE_MS);
    const junk = await mint("new");
    await expect(verify.verify(junk, "fresh")).rejects.toMatchObject({ reason: "key_not_found" });
    await expect(verify.verify(junk, "fresh")).rejects.toMatchObject({ reason: "key_not_found" });
    expect(fetches).toBe(2);
  });

  it("refuses when a read past the age fails, never trusting the older set", async () => {
    published = ["old"];
    const lines: string[] = [];
    const logger = { ...silentLogger, internal: (event: string) => void lines.push(event) };
    let failing = false;
    const verify = createKernelVerifier({
      logger,
      issuer: ISSUER,
      audience: AUDIENCE,
      keySet: async () => {
        if (failing) throw new Error("store unreachable");
        return document();
      },
    });
    const token = await mint("old");
    await verify.verify(token, "fresh");

    failing = true;
    vi.setSystemTime(Date.now() + 5 * MINUTE_MS + 1000);
    await expect(verify.verify(token, "fresh")).rejects.toMatchObject({ reason: "key_set_unavailable" });
    expect(lines).toContain("key_set_fetch_failed");

    failing = false;
    await expect(verify.verify(token, "fresh")).resolves.toMatchObject({ token: { jti: "tok_old" } });
  });

  it("shares one read among callers that need it at once", async () => {
    published = ["old"];
    const verify = verifier("keySet");
    const token = await mint("old");
    await Promise.all([verify.verify(token, "fresh"), verify.verify(token, "fresh"), verify.verify(token, "fresh")]);
    expect(fetches).toBe(1);
  });

  it("re-reads on an unknown key id only once thirty seconds have passed since the last read", async () => {
    published = ["old"];
    const verify = verifier("keySet");
    await verify.verify(await mint("old"), "fresh");
    const junk = await mint("new");
    vi.setSystemTime(Date.now() + 30 * 1000 - 1);
    await expect(verify.verify(junk, "fresh")).rejects.toMatchObject({ reason: "key_not_found" });
    expect(fetches).toBe(1);
    vi.setSystemTime(Date.now() + 1);
    await expect(verify.verify(junk, "fresh")).rejects.toMatchObject({ reason: "key_not_found" });
    expect(fetches).toBe(2);
  });

  it("ages a set from when its read began, so a slow read never extends trust", async () => {
    published = ["old"];
    let reads = 0;
    const verify = createKernelVerifier({
      logger: silentLogger,
      issuer: ISSUER,
      audience: AUDIENCE,
      keySet: async () => {
        reads += 1;
        // The read takes four minutes.
        if (reads === 1) vi.setSystemTime(Date.now() + 4 * MINUTE_MS);
        return document();
      },
    });
    const token = await mint("old");
    await verify.verify(token, "fresh");
    vi.setSystemTime(Date.now() + MINUTE_MS + 1000);
    await verify.verify(token, "fresh");
    expect(reads).toBe(2);
  });

  it("refuses a document that is no key set as key_set_unavailable", async () => {
    const verify = createKernelVerifier({
      logger: silentLogger,
      issuer: ISSUER,
      audience: AUDIENCE,
      keySet: async () => ({ keys: "not a list" }) as never,
    });
    published = ["old"];
    await expect(verify.verify(await mint("old"), "fresh")).rejects.toMatchObject({ reason: "key_set_unavailable" });
  });

  it("gives up a read after ten seconds, and the next caller starts a fresh one", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2026-11-08T12:00:00.000Z") });
    published = ["old"];
    let reads = 0;
    const verify = createKernelVerifier({
      logger: silentLogger,
      issuer: ISSUER,
      audience: AUDIENCE,
      keySet: () => {
        reads += 1;
        return reads === 1 ? new Promise<never>(() => undefined) : Promise.resolve(document());
      },
    });
    const token = await mint("old");
    const stalled = expect(verify.verify(token, "fresh")).rejects.toMatchObject({ reason: "key_set_unavailable" });
    await vi.advanceTimersByTimeAsync(10 * 1000);
    await stalled;
    await expect(verify.verify(token, "fresh")).resolves.toMatchObject({ token: { jti: "tok_old" } });
    expect(reads).toBe(2);
  });
});
