/**
 * The first-run signing key is generated only when no active key stands: a
 * pending row left by a crash mid-rotation is not one.
 */

import { describe, expect, it } from "vitest";
import { ensureSigningKey } from "../src/main.js";
import type { KernelRuntime } from "../src/runtime.js";
import type { SqlClient } from "../src/db-client.js";
import {
  SIGNING_KEY_RETENTION_DAYS,
  createSigningKeyService,
  createSigningKeyStore,
} from "../src/db/identity/keys.js";
import type { SigningKeyRow, SigningKeyStatus, SigningKeyStore } from "../src/db/identity/keys.js";

function key(status: SigningKeyStatus): SigningKeyRow {
  return {
    id: `key_${status}`,
    keyId: `kid_${status}`,
    algorithm: "RS256",
    publicKeyJwk: {},
    status,
    createdAt: new Date("2026-10-20T12:00:00.000Z"),
    activatedAt: status === "pending" ? undefined : new Date("2026-10-20T12:00:00.000Z"),
    retiredAt: status === "retired" ? new Date("2026-10-20T12:00:00.000Z") : undefined,
  };
}

function runtime(keys: () => SigningKeyRow[], activate: () => Promise<{ keyId: string }>) {
  const events: string[] = [];
  let calls = 0;
  return {
    events,
    generated: () => calls,
    runtime: {
      signingKeys: {
        keys: async () => keys(),
        generateAndActivate: async () => {
          calls += 1;
          return activate();
        },
      },
      ports: { logger: { internal: (event: string) => void events.push(event) } },
    } as unknown as KernelRuntime,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A store that records what the prune asks of it. */
function fakeStore(rows: SigningKeyRow[] = []): {
  store: SigningKeyStore;
  calls: { retiredBefore: Date; pendingBefore: Date }[];
} {
  const calls: { retiredBefore: Date; pendingBefore: Date }[] = [];
  return {
    calls,
    store: {
      list: async () => rows,
      insert: async () => undefined,
      lockRotation: async () => undefined,
      setStatus: async () => undefined,
      deleteRetiredBefore: async (retiredBefore, pendingBefore) => {
        calls.push({ retiredBefore, pendingBefore });
        return 0;
      },
      privateEncrypted: async () => "encrypted",
    },
  };
}

describe("the signing key's prune", () => {
  it("removes retired keys past the window and pending rows older than an hour", async () => {
    const at = new Date("2026-10-20T12:00:00.000Z");
    const { store, calls } = fakeStore();
    await createSigningKeyService(store, Buffer.alloc(32, 1)).pruneRetired(at);
    expect(calls).toEqual([
      {
        retiredBefore: new Date(at.getTime() - SIGNING_KEY_RETENTION_DAYS * DAY_MS),
        pendingBefore: new Date(at.getTime() - 60 * 60 * 1000),
      },
    ]);
  });
});

describe("the signing key store's view", () => {
  it("keeps the ciphertext out of list(), reading it only through privateEncrypted()", async () => {
    const client: SqlClient = {
      query: async () => ({
        rows: [
          {
            id: "key_1",
            key_id: "kid_1",
            algorithm: "RS256",
            public_key_jwk: {},
            private_encrypted: "ciphertext",
            status: "active",
            created_at: new Date("2026-10-20T12:00:00.000Z"),
            activated_at: new Date("2026-10-20T12:00:00.000Z"),
            retired_at: null,
          },
        ],
      }),
    };
    const store = createSigningKeyStore(client);
    const [row] = await store.list();
    expect(row).not.toHaveProperty("privateEncrypted");
    expect(await store.privateEncrypted("key_1")).toBe("ciphertext");
  });
});

describe("ensureSigningKey", () => {
  it("refuses when the table holds only a pending key and the activation fails", async () => {
    const boot = runtime(
      () => [key("pending")],
      () => Promise.reject(new Error("lost race")),
    );
    await expect(ensureSigningKey(boot.runtime)).rejects.toThrow("no signing key could be activated");
    expect(boot.generated()).toBe(1);
  });

  it("does not generate when an active key stands", async () => {
    const boot = runtime(
      () => [key("retired"), key("active")],
      () => Promise.reject(new Error("must not run")),
    );
    await ensureSigningKey(boot.runtime);
    expect(boot.generated()).toBe(0);
  });

  it("accepts a peer's active key after a lost activation race", async () => {
    let read = 0;
    const boot = runtime(
      () => {
        read += 1;
        return read === 1 ? [key("pending")] : [key("active")];
      },
      () => Promise.reject(new Error("lost race")),
    );
    await ensureSigningKey(boot.runtime);
    expect(boot.events).toEqual(["signing_key.activated_by_peer"]);
  });
});
