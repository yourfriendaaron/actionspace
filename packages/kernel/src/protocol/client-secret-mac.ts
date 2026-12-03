/**
 * The fast keyed verifier for client secrets (`docs/adr/0045`): written beside
 * the scrypt hash when a secret is issued, and checked first at `/token`, so a
 * wrong secret for a client that has one costs one HMAC instead of a scrypt
 * compare and never counts against that client's failure window.
 *
 * The stored value is `hmac-sha256$<key id>$<binding>$<mac>`, both base64url,
 * under the client-secret MAC key the composition passes, with the labels it
 * configures (`identity/policy.ts`; neutral unless its stored rows carry others):
 *
 * - `binding` = HMAC-SHA256(key, binding label ‖ 0x00 ‖ stored scrypt hash);
 * - `mac` = HMAC-SHA256(key, MAC label ‖ 0x00 ‖ binding ‖ secret).
 *
 * So the verifier is bound to the hash it was sealed with. When the row's hash
 * is changed without its verifier, the binding no longer matches and the
 * verifier is "cannot judge": the check takes the limited scrypt path, which
 * accepts the new secret and refuses the old one. A verifier sealed for one hash
 * never decides a check against another.
 *
 * The key id is derived from the key itself, so a value names the key that made
 * it without revealing it, and a rotation needs no second setting. The scheme is
 * pinned: any other prefix, shape, key id, length or binding is "cannot judge",
 * never a match, and sends the caller down the slow path
 * (`protocol/client-secret.ts`).
 *
 * The secret is 32 CSPRNG bytes, so a fast verifier is as strong against an
 * offline guess as a stretched one; the key keeps a database-only leak from
 * yielding any verifier at all.
 *
 * SECURITY: neither a key nor a secret is logged or kept (`SEC-05`); a
 * verifier is compared in constant time.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { kernelIdentity } from "../identity/policy.js";
import type { ClientSecretMacLabels } from "../identity/policy.js";

export type { ClientSecretMacLabels } from "../identity/policy.js";

/** The one scheme this verifier writes and reads. */
export const CLIENT_SECRET_MAC_SCHEME = "hmac-sha256";

const MAC_BYTES = 32;
const KEY_BYTES = 32;

export interface ClientSecretMacKeys {
  /** Makes every new verifier. */
  current: Buffer;
  /** Still verifies what the key before the last rotation made. */
  previous?: Buffer | undefined;
}

export interface ClientSecretMac {
  /** The stored verifier for a freshly issued secret and its scrypt hash, under the current key. */
  seal(secret: string, secretHash: string): string;
  /**
   * `true` or `false` when `stored` is a well-formed verifier under a key this
   * process holds, sealed for `storedHash`; `undefined` when it cannot judge
   * (absent, malformed, made under a key no longer held, or sealed for another
   * hash), which the caller answers with the slow path.
   */
  verify(presented: string, storedHash: string, stored: string | undefined): boolean | undefined;
}

/** The configured labels when none are passed. */
function labelsOr(labels: ClientSecretMacLabels | undefined): ClientSecretMacLabels {
  return labels ?? kernelIdentity().clientSecretMacLabels;
}

/** 16 base64url characters of a labelled SHA-256 of the key: names it, reveals nothing usable. */
export function clientSecretMacKeyId(key: Buffer, labels?: ClientSecretMacLabels): string {
  return createHash("sha256").update(labelsOr(labels).keyId, "utf8").update("\0").update(key).digest("base64url").slice(0, 16);
}

function bindingOf(labels: ClientSecretMacLabels, key: Buffer, secretHash: string): Buffer {
  return createHmac("sha256", key).update(labels.binding, "utf8").update("\0").update(secretHash, "utf8").digest();
}

/** `binding` is a fixed 32 bytes, so the secret that follows it cannot shift the boundary. */
function macOf(labels: ClientSecretMacLabels, key: Buffer, binding: Buffer, secret: string): Buffer {
  return createHmac("sha256", key).update(labels.mac, "utf8").update("\0").update(binding).update(secret, "utf8").digest();
}

const ENCODED_DIGEST = /^[A-Za-z0-9_-]{43}$/;

function decodeDigest(encoded: string): Buffer | undefined {
  if (!ENCODED_DIGEST.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, "base64url");
  return bytes.length === MAC_BYTES ? bytes : undefined;
}

/** `labels` defaults to the configured ones, read once here. */
export function createClientSecretMac(keys: ClientSecretMacKeys, labels?: ClientSecretMacLabels): ClientSecretMac {
  const sealLabels = labelsOr(labels);
  const all = keys.previous === undefined ? [keys.current] : [keys.current, keys.previous];
  for (const key of all) {
    if (key.length !== KEY_BYTES) throw new Error("A client-secret MAC key must be 32 bytes.");
  }
  const currentId = clientSecretMacKeyId(keys.current, sealLabels);
  const held = new Map<string, Buffer>(all.map((key) => [clientSecretMacKeyId(key, sealLabels), key]));

  return {
    seal(secret: string, secretHash: string): string {
      const binding = bindingOf(sealLabels, keys.current, secretHash);
      return [
        CLIENT_SECRET_MAC_SCHEME,
        currentId,
        binding.toString("base64url"),
        macOf(sealLabels, keys.current, binding, secret).toString("base64url"),
      ].join("$");
    },

    verify(presented: string, storedHash: string, stored: string | undefined): boolean | undefined {
      if (stored === undefined) return undefined;
      const parts = stored.split("$");
      if (parts.length !== 4 || parts[0] !== CLIENT_SECRET_MAC_SCHEME) return undefined;
      const key = held.get(parts[1]!);
      if (key === undefined) return undefined;
      const storedBinding = decodeDigest(parts[2]!);
      const expected = decodeDigest(parts[3]!);
      if (storedBinding === undefined || expected === undefined) return undefined;
      // Sealed for another hash: the row's hash changed without its verifier.
      const binding = bindingOf(sealLabels, key, storedHash);
      if (!timingSafeEqual(binding, storedBinding)) return undefined;
      return timingSafeEqual(macOf(sealLabels, key, binding, presented), expected);
    },
  };
}
