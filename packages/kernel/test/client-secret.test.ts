/**
 * The client-secret checker's orchestration (`JWT-16`, `ADR-0045`): which
 * verifier answers, when the failure window is reserved and released, and what
 * the already-verified map answers on its own.
 */
import type { ClientAuthLimiter } from "../src/db/identity/client-auth-limiter.js";
import { ClientAuthThrottled, hashClientSecret } from "../src/protocol/oauth.js";
import { createClientSecretChecker } from "../src/protocol/client-secret.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { beforeAll, describe, expect, it } from "vitest";
import { configureFixtureIdentity } from "./identity-fixture.js";

const CLIENT = "app_01SECRETKEEPER";
const RIGHT = "right-secret";
const WRONG = "wrong-secret";
const KEY = Buffer.alloc(32, 1);

/** Records every reserve and release, answering as `spent` once asked; `spent` can be flipped later. */
function limiterDouble(spent = false) {
  const reserved: string[] = [];
  const released: string[] = [];
  const limiter: ClientAuthLimiter & { reserved: string[]; released: string[]; spent: boolean } = {
    reserved,
    released,
    spent,
    reserve: async (clientId) => {
      reserved.push(clientId);
      return limiter.spent
        ? { allowed: false, retryAfterSeconds: 42 }
        : { allowed: true, release: async () => void released.push(clientId) };
    },
  };
  return limiter;
}

function checker(verify: (presented: string, stored: string) => boolean, limiter = limiterDouble(), mac = createClientSecretMac({ current: KEY })) {
  return { checker: createClientSecretChecker(limiter, mac, { verify }), limiter };
}

describe("createClientSecretChecker", () => {
  beforeAll(() => configureFixtureIdentity());

  it("answers a wrong secret under a judgeable verifier with no reservation and no scrypt", async () => {
    const verify = (presented: string): boolean => {
      throw new Error(`the slow path ran for ${presented}`);
    };
    const storedHash = hashClientSecret(RIGHT);
    const mac = createClientSecretMac({ current: KEY });
    const { checker: judgeable, limiter } = checker(verify, limiterDouble(), mac);
    // The verifier can judge: it was sealed for this hash and this key.
    const sealed = mac.seal(RIGHT, storedHash);
    await expect(judgeable.check(CLIENT, WRONG, storedHash, sealed)).resolves.toBe(false);
    expect(limiter.reserved).toEqual([]);
  });

  it("releases the reservation on a slow-path success and keeps it on a failure", async () => {
    const hash = hashClientSecret(RIGHT);
    const pass = checker(() => true);
    await expect(pass.checker.check(CLIENT, RIGHT, hash, undefined)).resolves.toBe(true);
    expect(pass.limiter.reserved).toEqual([CLIENT]);
    expect(pass.limiter.released).toEqual([CLIENT]);

    const fail = checker(() => false);
    await expect(fail.checker.check(CLIENT, WRONG, hash, undefined)).resolves.toBe(false);
    expect(fail.limiter.reserved).toEqual([CLIENT]);
    expect(fail.limiter.released).toEqual([]);
  });

  it("answers the verified map without a reservation, only for the verified secret", async () => {
    const hash = hashClientSecret(RIGHT);
    const limiter = limiterDouble();
    const { checker: asked } = checker(() => true, limiter);
    await expect(asked.check(CLIENT, RIGHT, hash, undefined)).resolves.toBe(true);
    expect(limiter.reserved).toEqual([CLIENT]);

    // The window is spent now; the already-verified secret still passes, fast.
    limiter.spent = true;
    await expect(asked.check(CLIENT, RIGHT, hash, undefined)).resolves.toBe(true);
    expect(limiter.reserved).toEqual([CLIENT]);
    // Any other secret meets the spent window.
    await expect(asked.check(CLIENT, WRONG, hash, undefined)).rejects.toThrow(ClientAuthThrottled);
    expect(limiter.reserved).toEqual([CLIENT, CLIENT]);
  });

  it("answers through the production scrypt verifier when no verifier is injected", async () => {
    const limiter = limiterDouble();
    const production = createClientSecretChecker(limiter, createClientSecretMac({ current: KEY }));
    // A hash a registration wrote; the secret it was made from is the only one that verifies.
    const hash = hashClientSecret(RIGHT);
    await expect(production.check(CLIENT, RIGHT, hash, undefined)).resolves.toBe(true);
    await expect(production.check("app_01OTHERCLIENT", WRONG, hash, undefined)).resolves.toBe(false);
    // A row sealed by another process's key cannot be judged here: scrypt answers, and accepts.
    const acrossProcesses = createClientSecretMac({ current: Buffer.alloc(32, 2) });
    await expect(production.check("app_01SEALEDELSE", RIGHT, hash, acrossProcesses.seal(RIGHT, hash))).resolves.toBe(true);
  });

  it("refuses every malformed stored hash through the production verifier, never throwing", async () => {
    const production = createClientSecretChecker(limiterDouble(), createClientSecretMac({ current: KEY }));
    const malformed = [
      "",
      "scrypt$16384$8$1$c2FsdA", // five fields
      `scrypt$notanumber$8$1$${Buffer.alloc(32, 1).toString("base64url")}`,
      "scrypt$16384$8.5$1$c2FsdA$ZGlnZXN0", // non-integer r
      `scrypt$16384$8$1$${Buffer.alloc(32, 1).toString("base64url")}`, // empty salt
      "scrypt$3$8$1$c2FsdA$ZGlnZXN0", // N is not a power of two above 1
      "scrypt$16384$0$1$c2FsdA$ZGlnZXN0", // non-positive r
      "bcrypt$16384$8$1$c2FsdA$ZGlnZXN0", // another scheme
    ];
    for (const stored of malformed) {
      await expect(production.check(CLIENT, RIGHT, stored, undefined)).resolves.toBe(false);
    }
  });

  it("falls back to scrypt for a verifier it cannot judge", async () => {
    const hash = hashClientSecret(RIGHT);
    const sealed = createClientSecretMac({ current: KEY }).seal(RIGHT, hash);
    // Sealed under another key: a different process's verifier.
    const otherKey = checker(() => true, limiterDouble(), createClientSecretMac({ current: Buffer.alloc(32, 2) }));
    await expect(otherKey.checker.check(CLIENT, RIGHT, hash, sealed)).resolves.toBe(true);
    expect(otherKey.limiter.reserved).toEqual([CLIENT]);
    // Sealed for another hash: the row's hash changed without its verifier.
    const otherHash = checker(() => true);
    await expect(otherHash.checker.check(CLIENT, RIGHT, hashClientSecret("changed"), sealed)).resolves.toBe(true);
    expect(otherHash.limiter.reserved).toEqual([CLIENT]);
  });
});
