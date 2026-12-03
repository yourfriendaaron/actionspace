/**
 * The kernel verifies its own tokens against the key set `/jwks.json`
 * publishes, read from the signing-key store in process (`JWT-06` step 2,
 * `SEC-02`): no network fetch of its own endpoint, and a key the store
 * activates in a rotation verifies once its key id is first seen.
 */

import { Registry, canonicalize, sha256Hex } from "@yourfriendaaron/capability";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { CryptoKey } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStaticCredential } from "../src/adapters/static-credential/credential.js";
import { declareKernelCapabilities } from "../src/capabilities/declare.js";
import { configureKernelComposition, resetKernelComposition } from "../src/composition.js";
import type { KernelDatabase } from "../src/db-client.js";
import { resetKernelIdentity } from "../src/identity/policy.js";
import { createClientSecretMac } from "../src/protocol/client-secret-mac.js";
import { createKernelRuntime } from "../src/runtime.js";
import { configureKernelSurfaces, kernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { createKernelApp } from "../src/surfaces/server.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";
import { ISSUER, configureFixtureIdentity } from "./identity-fixture.js";

const KEY = Buffer.alloc(32, 7);
const MINUTE_MS = 60 * 1000;
const realFetch = globalThis.fetch;

interface StoredKey {
  kid: string;
  privateKey: CryptoKey;
  row: Record<string, unknown>;
}

async function storedKey(kid: string): Promise<StoredKey> {
  const pair = await generateKeyPair("RS256", { extractable: true });
  const activated = new Date().toISOString();
  return {
    kid,
    privateKey: pair.privateKey,
    row: {
      id: `row_${kid}`,
      key_id: kid,
      algorithm: "RS256",
      public_key_jwk: await exportJWK(pair.publicKey),
      status: "active",
      created_at: activated,
      activated_at: activated,
      retired_at: null,
      revoked_at: null,
    },
  };
}

/** Answers the signing-key list from `stored`, every other read with no row; counts the key reads. */
function database(stored: StoredKey[]): { db: KernelDatabase; keyReads: () => number } {
  let reads = 0;
  const db = {
    query: async (text: string) => {
      if (!text.includes("FROM kernel.signing_key")) return { rows: [], rowCount: 0 };
      reads += 1;
      return { rows: stored.map((key) => key.row), rowCount: stored.length };
    },
  } as unknown as KernelDatabase;
  return { db, keyReads: () => reads };
}

async function runtimeOn(db: KernelDatabase) {
  configureFixtureIdentity();
  configureKernelSurfaces(fixtureSurfacesConfig(ISSUER));
  const stores = { freeze: { isFrozen: async () => false }, clientSecretMac: createClientSecretMac({ current: KEY }) };
  const scratch = new Registry();
  declareKernelCapabilities(stores, scratch);
  const digest = (await sha256Hex(canonicalize(scratch.serialize()))).slice(0, 12);
  configureKernelComposition({
    buildStamp: () => `a1b2c3d4.0f1e2d3c4b5a.${digest}`,
    signingKeyEncryptionKey: () => KEY,
    protocolStateSecret: () => KEY,
    clientSecretMacKeys: () => ({ current: KEY, previous: undefined }),
    trustedProxyHops: 0,
    database: () => ({ url: "postgresql://fixture:fixture@127.0.0.1:9/kernel", credential: createStaticCredential() }),
    capabilities: { registry: new Registry(), declare: (s, registry) => declareKernelCapabilities(s, registry) },
  });
  return createKernelRuntime({ db, logger: { internal: () => undefined } as never });
}

function mint(key: StoredKey): Promise<string> {
  return new SignJWT({ sub: "usr_alice", jti: `tok_${key.kid}`, principal_type: "user", roles: [], scopes: [] })
    .setProtectedHeader({ alg: "RS256", kid: key.kid })
    .setIssuer(ISSUER)
    .setAudience(kernelSurfaces().audience())
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(key.privateKey);
}

let fetches: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-12T16:00:00.000Z") });
  fetches = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetches.push(String(input instanceof Request ? input.url : input));
    throw new Error("the kernel fetched over the network");
  }) as typeof fetch;
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = realFetch;
  resetKernelComposition();
  resetKernelSurfaces();
  resetKernelIdentity();
});

describe("the kernel's own token verifier", () => {
  it("verifies a token it minted from the store, with no network fetch", async () => {
    const first = await storedKey("kid_first");
    const { db, keyReads } = database([first]);
    const runtime = await runtimeOn(db);

    await expect(runtime.verifyToken(await mint(first))).resolves.toMatchObject({ token: { jti: "tok_kid_first" } });
    await expect(runtime.verifyToken(await mint(first))).resolves.toMatchObject({ token: { jti: "tok_kid_first" } });
    expect(fetches).toEqual([]);
    // Cached: the second token reads no key.
    expect(keyReads()).toBe(1);
  });

  it("verifies a key a rotation activated, once its key id is first seen", async () => {
    const first = await storedKey("kid_first");
    const stored = [first];
    const { db, keyReads } = database(stored);
    const runtime = await runtimeOn(db);
    await runtime.verifyToken(await mint(first));

    const next = await storedKey("kid_next");
    stored.push(next);
    vi.setSystemTime(Date.now() + MINUTE_MS);
    await expect(runtime.verifyToken(await mint(next))).resolves.toMatchObject({ token: { jti: "tok_kid_next" } });
    expect(keyReads()).toBe(2);
    expect(fetches).toEqual([]);
  });

  it("stops verifying a key the store revoked within five minutes", async () => {
    const first = await storedKey("kid_first");
    const { db } = database([first]);
    const runtime = await runtimeOn(db);
    const token = await mint(first);
    await runtime.verifyToken(token);

    first.row["status"] = "revoked";
    first.row["revoked_at"] = new Date().toISOString();
    vi.setSystemTime(Date.now() + 5 * MINUTE_MS + 1000);
    await expect(runtime.verifyToken(token)).rejects.toMatchObject({ reason: "key_not_found" });
    expect(fetches).toEqual([]);
  });

  it("serves /jwks.json for revalidation on every use, so no cache adds to an app's five minutes", async () => {
    const first = await storedKey("kid_first");
    const runtime = await runtimeOn(database([first]).db);
    const response = await createKernelApp(runtime).request("/jwks.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(((await response.json()) as { keys: { kid: string }[] }).keys.map((key) => key.kid)).toEqual(["kid_first"]);
  });
});
