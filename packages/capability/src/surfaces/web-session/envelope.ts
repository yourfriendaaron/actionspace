/**
 * The web session's sealed envelopes: the session cookie, holding the session
 * id, the kernel refresh token, the latest token's id and the newest access
 * token with its expiry, and the sign-in flow cookie, holding the PKCE
 * verifier, the `state` and the return path (`IDN-09`), and, with scope
 * renewal, its mark, the handoff of a session it has just issued and the
 * sessions a sign-out ended.
 *
 * SECURITY: AES-256-GCM with a fresh 12-byte IV per seal and the version and
 * kind as additional authenticated data, so a flow envelope cannot be
 * presented as a session one. Encrypted rather than signed: the tokens and
 * the verifier must not be readable in the browser. The expiry is sealed
 * inside, so the holder cannot extend it.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** Versioned so the cipher can change without signing everyone out. */
const ENVELOPE_VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export type EnvelopeKind = "session" | "flow" | "scopes" | "handoff" | "ended";

export type EnvelopeFields = Readonly<Record<string, string>>;

/** Refused at construction rather than truncated or padded. */
export function assertEnvelopeKey(key: Buffer): void {
  if (key.length !== KEY_BYTES) throw new Error(`The web session key must be ${String(KEY_BYTES)} bytes.`);
}

function aad(kind: EnvelopeKind): Buffer {
  return Buffer.from(`${ENVELOPE_VERSION}.${kind}`, "utf8");
}

export function sealEnvelope(key: Buffer, kind: EnvelopeKind, fields: EnvelopeFields, nowMs: number, ttlSeconds: number): string {
  const body = JSON.stringify({ ...fields, exp: Math.floor(nowMs / 1000) + ttlSeconds });
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(kind));
  const ciphertext = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
  return [ENVELOPE_VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
}

/**
 * The fields named in `names`, or `undefined` for any failure alike: a foreign
 * version, a failed tag, another kind, a past expiry or a missing field. A
 * field named in `optional` is returned when the envelope holds it as a
 * non-empty string and left out otherwise, so an envelope sealed without it
 * still opens.
 */
export function openEnvelope<K extends string, O extends string = never>(
  key: Buffer,
  kind: EnvelopeKind,
  envelope: string | undefined,
  nowMs: number,
  names: readonly K[],
  optional: readonly O[] = [],
): (Record<K, string> & Partial<Record<O, string>>) | undefined {
  if (envelope === undefined || envelope === "") return undefined;
  const parts = envelope.split(".");
  if (parts.length !== 4) return undefined;
  const [version, ivRaw, tagRaw, ciphertextRaw] = parts as [string, string, string, string];
  if (version !== ENVELOPE_VERSION) return undefined;
  const iv = Buffer.from(ivRaw, "base64url");
  const tag = Buffer.from(tagRaw, "base64url");
  const ciphertext = Buffer.from(ciphertextRaw, "base64url");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return undefined;

  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad(kind));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- a failed tag is the expected answer for a tampered or foreign envelope; the caller logs the refusal
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext.toString("utf8"));
  } catch {
    // An authenticated body is the kit's own JSON; one that is not is no envelope.
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const exp = record["exp"];
  if (typeof exp !== "number" || Math.floor(nowMs / 1000) >= exp) return undefined;
  const out: Partial<Record<K | O, string>> = {};
  for (const name of names) {
    const value = record[name];
    if (typeof value !== "string" || value === "") return undefined;
    out[name] = value;
  }
  for (const name of optional) {
    const value = record[name];
    if (typeof value === "string" && value !== "") out[name] = value;
  }
  return out as Record<K, string> & Partial<Record<O, string>>;
}
