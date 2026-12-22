/**
 * The signing-key store and service: generation, encryption at rest, rotation
 * with overlap, and the JWKS document (`JWT-02`, `JWT-05`, `ADR-0012`).
 *
 * Rotation: a new key is inserted `pending`, activated, and only then are the
 * previous active keys retired, so there is never an instant with no active
 * key. A retired key stays in the JWKS for `RETIRE_OVERLAP_SECONDS`, so every
 * token it signed still verifies. A crash mid-rotation is safe to re-run.
 *
 * Emergency rotation (`rotateNow` with `compromised`): every previous active
 * or retired key becomes `revoked`, which the JWKS drops at once, with no
 * overlap. A distinct status, not a retired key with a flag, so no query for
 * the keys to trust can miss it. A verifier stops trusting a revoked key within
 * its JWKS cache age (`JWKS_MAX_AGE_MS`, 5 minutes); access tokens it signed
 * then fail and their sessions refresh under the new key.
 *
 * SECURITY: the private half leaves this module only as an imported key handed
 * to `jose`; it is never logged or returned, and is stored as AES-256-GCM
 * ciphertext.
 */

import { createDecipheriv, createCipheriv, randomBytes } from "node:crypto";
import { exportJWK, exportPKCS8, generateKeyPair, importPKCS8 } from "jose";
import { ulid } from "../../id/ulid.js";
import type { CryptoKey, JWK } from "jose";
import type { SqlClient } from "../../db-client.js";
import type { KernelNotificationDrainTick } from "../../domain/kernel-notifications.js";

/** `JWT-02`: the kernel → app direction is RS256 or EdDSA; this kernel pins RS256. */
export const SIGNING_ALGORITHM = "RS256";

export const SIGNING_KEY_BITS = 2048;

/** `JWT-05`'s 15-minute token ceiling plus `JWT-06`'s 60-second `iat` skew. */
export const RETIRE_OVERLAP_SECONDS = 15 * 60 + 60;

/**
 * Rows are deleted 90 days after retirement. Forensic, not verification: the
 * JWKS stops publishing a key after `RETIRE_OVERLAP_SECONDS`.
 */
export const SIGNING_KEY_RETENTION_DAYS = 90;

/** The one advisory lock every rotation holds for its transaction. */
export const SIGNING_KEY_ROTATION_LOCK = "SELECT pg_advisory_xact_lock(hashtext('kernel.rotate_signing_key'))";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Key age that triggers rotation; the check runs daily, so a missed run costs a day. */
export const ROTATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const KEY_PAYLOAD_VERSION = "v1";

/** A pending row older than this is an orphan of a crash mid-rotation. */
const PENDING_KEY_MAX_AGE_MS = 60 * 60 * 1000;

export type SigningKeyStatus = "pending" | "active" | "retired" | "revoked";

export interface SigningKeyRow {
  id: string;
  keyId: string;
  algorithm: string;
  publicKeyJwk: JWK;
  status: SigningKeyStatus;
  createdAt: Date;
  activatedAt: Date | undefined;
  retiredAt: Date | undefined;
  /** When an emergency rotation revoked it; `undefined` for every other status. */
  revokedAt?: Date | undefined;
}

/** A private key ready to sign with: the two things `mintToken` needs. */
export interface SigningKeyMaterial {
  keyId: string;
  algorithm: typeof SIGNING_ALGORITHM;
  privateKey: CryptoKey;
}

export interface NewSigningKey {
  id: string;
  keyId: string;
  publicKeyJwk: JWK;
  privateEncrypted: string;
  createdAt: Date;
}

export interface SigningKeyStore {
  list(): Promise<SigningKeyRow[]>;
  insert(key: NewSigningKey): Promise<void>;
  /**
   * Takes the rotation's transaction-scoped advisory lock: every rotation, the
   * daily one and an administrator's, holds it, so two never interleave. Only
   * a store bound to a transaction holds it past the statement.
   */
  lockRotation(): Promise<void>;
  /** Activate, retire or revoke, without moving another transition's timestamp; a revoked key never moves again. */
  setStatus(
    id: string,
    status: SigningKeyStatus,
    at: Date | undefined,
  ): Promise<void>;
  /** Deletes keys retired or revoked strictly before `retiredBefore` and pending rows created strictly before `pendingBefore`; a live key is unreachable. */
  deleteRetiredBefore(retiredBefore: Date, pendingBefore: Date): Promise<number>;
  /** The stored ciphertext for one key, read only by the active-key path. */
  privateEncrypted(id: string): Promise<string | undefined>;
}

/** AES-256-GCM, random 12-byte IV, tag beside the ciphertext, in one versioned string. */
export function encryptPrivateKey(pkcs8Pem: string, key: Buffer): string {
  if (key.length !== 32) throw new Error("the signing-key encryption key must be 32 bytes");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(pkcs8Pem, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    KEY_PAYLOAD_VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

/** The inverse of `encryptPrivateKey`. A wrong key or a tampered payload throws. */
export function decryptPrivateKey(payload: string, key: Buffer): string {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== KEY_PAYLOAD_VERSION) {
    throw new Error("unrecognized encrypted signing-key payload");
  }
  const iv = Buffer.from(parts[1]!, "base64url");
  const tag = Buffer.from(parts[2]!, "base64url");
  const ciphertext = Buffer.from(parts[3]!, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function toDate(value: unknown): Date | undefined {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return value;
  return new Date(String(value));
}

function toJwk(value: unknown): JWK {
  return (typeof value === "string" ? JSON.parse(value) : value) as JWK;
}

function toRow(raw: Record<string, unknown>): SigningKeyRow {
  return {
    id: String(raw["id"]),
    keyId: String(raw["key_id"]),
    algorithm: String(raw["algorithm"]),
    publicKeyJwk: toJwk(raw["public_key_jwk"]),
    status: String(raw["status"]) as SigningKeyStatus,
    createdAt: toDate(raw["created_at"])!,
    activatedAt: toDate(raw["activated_at"]),
    retiredAt: toDate(raw["retired_at"]),
    revokedAt: toDate(raw["revoked_at"]),
  };
}

export function createSigningKeyStore(client: SqlClient): SigningKeyStore {
  return {
    async list(): Promise<SigningKeyRow[]> {
      const result = await client.query(
        `SELECT id, key_id, algorithm, public_key_jwk, status,
                created_at, activated_at, retired_at, revoked_at
           FROM kernel.signing_key
          ORDER BY created_at ASC, id ASC`,
      );
      return result.rows.map(toRow);
    },

    async insert(key: NewSigningKey): Promise<void> {
      await client.query(
        `INSERT INTO kernel.signing_key
           (id, key_id, algorithm, public_key_jwk, private_encrypted, status, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, 'pending', $6::timestamptz)`,
        [
          key.id,
          key.keyId,
          SIGNING_ALGORITHM,
          JSON.stringify(key.publicKeyJwk),
          key.privateEncrypted,
          key.createdAt.toISOString(),
        ],
      );
    },

    async lockRotation(): Promise<void> {
      await client.query(SIGNING_KEY_ROTATION_LOCK);
    },

    async setStatus(id: string, status: SigningKeyStatus, at: Date | undefined): Promise<void> {
      // COALESCE keeps a re-run from moving an existing timestamp.
      await client.query(
        `UPDATE kernel.signing_key
            SET status = $2,
                activated_at = CASE WHEN $2 = 'active' THEN COALESCE(activated_at, $3::timestamptz) ELSE activated_at END,
                retired_at = CASE WHEN $2 = 'retired' THEN COALESCE(retired_at, $3::timestamptz) ELSE retired_at END,
                revoked_at = CASE WHEN $2 = 'revoked' THEN COALESCE(revoked_at, $3::timestamptz) ELSE revoked_at END
          WHERE id = $1 AND status <> 'revoked'`,
        [id, status, at ? at.toISOString() : null],
      );
    },

    async deleteRetiredBefore(retiredBefore: Date, pendingBefore: Date): Promise<number> {
      // A live key has neither stamp, so it is unreachable; a revoked key's
      // window runs from its revocation. Strictly less-than.
      const deleted = await client.query(
        `DELETE FROM kernel.signing_key
          WHERE (status = 'retired' AND retired_at IS NOT NULL AND retired_at < $1::timestamptz)
             OR (status = 'revoked' AND revoked_at IS NOT NULL AND revoked_at < $1::timestamptz)
             OR (status = 'pending' AND created_at < $2::timestamptz)
          RETURNING 1`,
        [retiredBefore, pendingBefore],
      );
      return deleted.rows.length;
    },

    async privateEncrypted(id: string): Promise<string | undefined> {
      const result = await client.query(
        `SELECT private_encrypted FROM kernel.signing_key WHERE id = $1`,
        [id],
      );
      const raw = result.rows[0] as { private_encrypted?: unknown } | undefined;
      return raw === undefined ? undefined : String(raw["private_encrypted"]);
    },
  };
}

export interface RotationReport {
  rotated: boolean;
  /** A missing active key activates a successor, so the interval is the only no-op. */
  reason?: "interval_not_elapsed";
  /** The new key's `kid`, when the rotation happened. */
  keyId?: string;
  /** Keys retired by this rotation. Empty on a first activation and on a compromised rotation. */
  retiredKeyIds: string[];
  /** Keys revoked by a compromised rotation (`rotateNow`); absent on every other rotation. */
  revokedKeyIds?: string[];
  /** When the next rotation becomes due, when one is known. */
  nextDueAt?: Date;
  /** On the tick's report: what its `drain_kernel_notifications` step came to (`NTF-08`). */
  kernel_notifications?: KernelNotificationDrainTick;
}

export interface SigningKeyService {
  /** The first-run path: generate, store encrypted, activate. Throws if a key is already active. */
  generateAndActivate(now?: Date): Promise<{ id: string; keyId: string; publicKeyJwk: JWK }>;
  /** The daily rotation, under the rotation lock: run it on a store bound to a transaction, so the lock holds to commit. */
  rotateIfDue(now?: Date): Promise<RotationReport>;
  /**
   * Rotates now, whatever the key's age: a new key is activated, then every
   * previous active key retires with the overlap, or, with `compromised`,
   * every previous active or retired key is revoked and leaves the JWKS at once.
   */
  rotateNow(at?: Date, options?: { compromised?: boolean }): Promise<RotationReport>;
  /** Deletes keys retired more than `SIGNING_KEY_RETENTION_DAYS` before `at`; returns the count. */
  pruneRetired(at: Date): Promise<number>;
  /** The active key, decrypted and imported, for `mintToken`. */
  activeKey(now?: Date): Promise<SigningKeyMaterial>;
  /** The public JWKS document: active keys, plus retired ones still inside the overlap; never a revoked key. */
  jwks(now?: Date): Promise<{ keys: JWK[] }>;
  /** Every key with its rotation state, as the kill switch page's key view reads it. */
  keys(): Promise<SigningKeyRow[]>;
}

export interface SigningKeyServiceOptions {
  /** Injected so a test can pin time without a clock library. */
  now?: () => Date;
  /** Mints both the row `id` and the `kid`; a bare ULID in production. */
  mintId?: () => string;
}

async function generateKeyPairMaterial(): Promise<{ publicKeyJwk: JWK; pkcs8: string }> {
  const { publicKey, privateKey } = await generateKeyPair(SIGNING_ALGORITHM, {
    modulusLength: SIGNING_KEY_BITS,
    extractable: true,
  });
  return { publicKeyJwk: await exportJWK(publicKey), pkcs8: await exportPKCS8(privateKey) };
}

export function createSigningKeyService(
  store: SigningKeyStore,
  encryptionKey: Buffer,
  options: SigningKeyServiceOptions = {},
): SigningKeyService {
  const clock = options.now ?? (() => new Date());
  const mintId = options.mintId ?? (() => ulid());

  async function activate(now: Date): Promise<{ id: string; keyId: string; publicKeyJwk: JWK }> {
    const { publicKeyJwk, pkcs8 } = await generateKeyPairMaterial();
    const id = mintId();
    const keyId = mintId();
    await store.insert({
      id,
      keyId,
      publicKeyJwk,
      privateEncrypted: encryptPrivateKey(pkcs8, encryptionKey),
      createdAt: now,
    });
    await store.setStatus(id, "active", now);
    return { id, keyId, publicKeyJwk };
  }

  async function activeRow(): Promise<SigningKeyRow | undefined> {
    const rows = await store.list();
      // Newest wins: mid-rotation, minting uses the successor.
    return rows
      .filter((row) => row.status === "active")
      .sort((a, b) => (b.activatedAt?.getTime() ?? 0) - (a.activatedAt?.getTime() ?? 0))[0];
  }

  /**
   * Activate first, retire or revoke second, so the store is never keyless;
   * the two-active window is safe because `activeRow()` is newest-wins.
   */
  async function rotate(rows: readonly SigningKeyRow[], now: Date, compromised: boolean): Promise<RotationReport> {
    const created = await activate(now);
    const retiredKeyIds: string[] = [];
    const revokedKeyIds: string[] = [];
    for (const row of rows) {
      if (compromised && (row.status === "active" || row.status === "retired")) {
        await store.setStatus(row.id, "revoked", now);
        revokedKeyIds.push(row.keyId);
      } else if (row.status === "active") {
        await store.setStatus(row.id, "retired", now);
        retiredKeyIds.push(row.keyId);
      }
    }
    return {
      rotated: true,
      keyId: created.keyId,
      retiredKeyIds,
      ...(compromised ? { revokedKeyIds } : {}),
      nextDueAt: new Date(now.getTime() + ROTATION_MAX_AGE_MS),
    };
  }

  return {
    async generateAndActivate(now = clock()) {
      const existing = await activeRow();
      if (existing !== undefined) {
        throw new Error(
          `an active signing key already exists (${existing.keyId}); use rotateIfDue to rotate`,
        );
      }
      return activate(now);
    },

    async rotateIfDue(now = clock()) {
      // The lock an administrator's rotation holds: the rows read under it hold until this commits.
      await store.lockRotation();
      const rows = await store.list();
      const active = await activeRow();
      if (active === undefined) {
        const created = await activate(now);
        return { rotated: true, keyId: created.keyId, retiredKeyIds: [], nextDueAt: new Date(now.getTime() + ROTATION_MAX_AGE_MS) };
      }
      const activatedAt = active.activatedAt ?? active.createdAt;
      const dueAt = new Date(activatedAt.getTime() + ROTATION_MAX_AGE_MS);
      if (now.getTime() < dueAt.getTime()) {
        return { rotated: false, reason: "interval_not_elapsed", nextDueAt: dueAt, retiredKeyIds: [] };
      }

      return rotate(rows, now, false);
    },

    async rotateNow(at = clock(), rotateOptions = {}) {
      return rotate(await store.list(), at, rotateOptions.compromised === true);
    },

    async pruneRetired(at: Date) {
      const cutoff = new Date(at.getTime() - SIGNING_KEY_RETENTION_DAYS * DAY_MS);
      const pendingBefore = new Date(at.getTime() - PENDING_KEY_MAX_AGE_MS);
      return store.deleteRetiredBefore(cutoff, pendingBefore);
    },

    async activeKey() {
      const row = await activeRow();
      if (row === undefined) throw new Error("no active signing key; run generateAndActivate");
      const privateEncrypted = await store.privateEncrypted(row.id);
      if (privateEncrypted === undefined) throw new Error("the active signing key has no stored private half");
      const pkcs8 = decryptPrivateKey(privateEncrypted, encryptionKey);
      return {
        keyId: row.keyId,
        algorithm: SIGNING_ALGORITHM,
        privateKey: await importPKCS8(pkcs8, SIGNING_ALGORITHM),
      };
    },

    async jwks(now = clock()) {
      const overlapMs = RETIRE_OVERLAP_SECONDS * 1000;
      const rows = await store.list();
      const keys = rows
        .filter((row) => {
          if (row.status === "active") return true;
          if (row.status !== "retired" || row.retiredAt === undefined) return false;
          return row.retiredAt.getTime() + overlapMs > now.getTime();
        })
        .map((row) => ({
          ...row.publicKeyJwk,
          use: "sig",
          alg: SIGNING_ALGORITHM,
          kid: row.keyId,
        }));
      return { keys };
    },

    async keys() {
      return store.list();
    },
  };
}
