/**
 * Rotating the signing key now: a plain rotation keeps the previous key in the
 * JWKS for the overlap, so every token it signed still verifies; a compromised
 * one revokes every previous key, active or retired, and the JWKS drops them
 * at once. The store is an in-memory one with the SQL store's stamp rules.
 */

import { describe, expect, it } from "vitest";
import { createSigningKeyService, decryptPrivateKey, encryptPrivateKey } from "../src/db/identity/keys.js";
import type { NewSigningKey, SigningKeyRow, SigningKeyStatus, SigningKeyStore } from "../src/db/identity/keys.js";

function memoryStore(): SigningKeyStore & { rows: SigningKeyRow[]; locks: string[] } {
  const rows: SigningKeyRow[] = [];
  const locks: string[] = [];
  return {
    rows,
    locks,
    list: async () => rows.map((row) => ({ ...row })),
    insert: async (key: NewSigningKey) => {
      rows.push({
        id: key.id,
        keyId: key.keyId,
        algorithm: "RS256",
        publicKeyJwk: key.publicKeyJwk,
        status: "pending",
        createdAt: key.createdAt,
        activatedAt: undefined,
        retiredAt: undefined,
        revokedAt: undefined,
      });
    },
    lockRotation: async () => {
      locks.push("rotation");
    },
    setStatus: async (id: string, status: SigningKeyStatus, at: Date | undefined) => {
      const row = rows.find((candidate) => candidate.id === id)!;
      // A revoked key never moves again.
      if (row.status === "revoked") return;
      row.status = status;
      if (status === "active") row.activatedAt ??= at;
      if (status === "retired") row.retiredAt ??= at;
      if (status === "revoked") row.revokedAt ??= at;
    },
    deleteRetiredBefore: async () => 0,
    privateEncrypted: async () => undefined,
  };
}

const MINUTE_MS = 60 * 1000;
const T0 = new Date("2026-11-01T09:00:00.000Z");

async function threeKeys() {
  let n = 0;
  const store = memoryStore();
  const service = createSigningKeyService(store, Buffer.alloc(32, 7), { mintId: () => `k${(n += 1)}` });
  // k2 signs; k4 retires it a day later; the kids are the second id each mints.
  await service.generateAndActivate(T0);
  await service.rotateNow(new Date(T0.getTime() + 24 * 60 * MINUTE_MS));
  return { store, service, at: new Date(T0.getTime() + 24 * 60 * MINUTE_MS + MINUTE_MS) };
}

const kids = async (service: ReturnType<typeof createSigningKeyService>, at: Date) =>
  (await service.jwks(at)).keys.map((key) => key.kid).sort();

describe("the stored private key's encryption", () => {
  const key = Buffer.alloc(32, 7);

  it("opens what it stored", () => {
    expect(decryptPrivateKey(encryptPrivateKey("a private key", key), key)).toBe("a private key");
  });

  it.each([12, 8, 4])("refuses an authentication tag cut to %i bytes", (length) => {
    const parts = encryptPrivateKey("a private key", key).split(".");
    parts[2] = Buffer.from(parts[2]!, "base64url").subarray(0, length).toString("base64url");
    expect(() => decryptPrivateKey(parts.join("."), key)).toThrow(/authentication tag/i);
  });
});

describe("rotateNow", () => {
  it("retires the active key with the overlap on a plain rotation", async () => {
    const { service, at } = await threeKeys();
    const report = await service.rotateNow(at);
    expect(report.retiredKeyIds).toEqual(["k4"]);
    expect(report.revokedKeyIds).toBeUndefined();
    // Inside the 16-minute overlap both retired keys still publish beside the new one.
    expect(await kids(service, new Date(at.getTime() + MINUTE_MS))).toEqual(["k2", "k4", "k6"]);
    // Past it only the new key does.
    expect(await kids(service, new Date(at.getTime() + 17 * MINUTE_MS))).toEqual(["k6"]);
  });

  it("revokes every previous key on a compromised rotation, and the JWKS drops them at once", async () => {
    const { store, service, at } = await threeKeys();
    const report = await service.rotateNow(at, { compromised: true });
    expect(report.keyId).toBe("k6");
    expect(report.retiredKeyIds).toEqual([]);
    expect(report.revokedKeyIds?.sort()).toEqual(["k2", "k4"]);
    expect(await kids(service, at)).toEqual(["k6"]);
    expect(store.rows.filter((row) => row.status === "revoked").map((row) => row.revokedAt)).toEqual([at, at]);
    // The new key signs.
    expect((await service.keys()).find((row) => row.status === "active")?.keyId).toBe("k6");
  });
});

describe("rotateIfDue", () => {
  it("takes the rotation lock before it reads the keys, whether or not one is due", async () => {
    const { store, service, at } = await threeKeys();
    store.locks.length = 0;
    const early = await service.rotateIfDue(at);
    expect(early.rotated).toBe(false);
    const late = await service.rotateIfDue(new Date(at.getTime() + 31 * 24 * 60 * MINUTE_MS));
    expect(late.rotated).toBe(true);
    expect(store.locks).toEqual(["rotation", "rotation"]);
  });
});
