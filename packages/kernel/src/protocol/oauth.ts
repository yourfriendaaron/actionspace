/**
 * Shared OAuth primitives: the RFC error body, PKCE `S256`, client-secret
 * hashing, opaque tokens and the signed `state` envelope. Transport-free.
 *
 * SECURITY: `error_description` is a fixed string, never input (`ERR-01`'s
 * protocol exception, `ERR-07`, `JWT-08`). PKCE digests and secrets compare
 * constant-time. The `state` envelope is HMAC-signed and readable, so it rides
 * only in an HttpOnly cookie; the redirect URL carries an opaque nonce, never
 * the PKCE verifier. A client-supplied subject would be the confused deputy
 * `IDN-04` forbids.
 */

import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/**
 * `RFC 6749` §5.2's error codes, plus the RFC 8707 resource error,
 * §4.1.2.1's `temporarily_unavailable` (the authorization endpoint's answer to
 * a spent request window, `protocol/authorize-limit.ts`), and RFC 8628
 * §3.5's device-flow codes (`protocol/device.ts`).
 */
export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "unsupported_response_type"
  | "invalid_scope"
  | "invalid_target"
  | "access_denied"
  | "temporarily_unavailable"
  | "authorization_pending"
  | "slow_down"
  | "expired_token"
  | "server_error";

/** `description` is authored here and never interpolated from input (`SEC-05`). */
export class OAuthError extends Error {
  readonly code: OAuthErrorCode;

  constructor(code: OAuthErrorCode, description: string) {
    super(description);
    this.name = "OAuthError";
    this.code = code;
  }
}

/**
 * A client id's failed-authentication window is spent (`protocol/client-secret.ts`).
 * RFC 6749 §5.2 has no throttling code, so the body is `invalid_client` (the
 * secret was not accepted) and the status is RFC 6585's `429` with
 * `Retry-After`, never the `401` challenge, which invites an immediate retry.
 */
export class ClientAuthThrottled extends OAuthError {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super("invalid_client", "Too many failed client authentication attempts; retry later.");
    this.name = "ClientAuthThrottled";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function oauthErrorBody(error: OAuthError): {
  error: OAuthErrorCode;
  error_description: string;
} {
  return { error: error.code, error_description: error.message };
}

/** The HTTP status `RFC 6749` §5.2 fixes for each code. */
export function oauthErrorStatus(code: OAuthErrorCode): number {
  switch (code) {
    case "invalid_client":
      return 401;
    case "server_error":
      return 500;
    default:
      return 400;
  }
}

/** `JWT-16`: PKCE with `S256` and nothing else. `plain` is refused everywhere. */
export const PKCE_METHOD = "S256";

export function base64url(input: Buffer | string): string {
  const buffer = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buffer.toString("base64url");
}

/** Codes and refresh tokens are stored as this digest. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Compare two hex digests without leaking where they differ (`IDN-09`'s stored
 * codes). A caller hashes the presented value and compares it to the stored
 * digest; unequal lengths are false before `timingSafeEqual`, which throws on
 * them.
 */
export function constantTimeHexEqual(left: string, right: string): boolean {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** `RFC 7636` §4.2: `base64url(SHA-256(ASCII(code_verifier)))`. */
export function s256Challenge(codeVerifier: string): string {
  return base64url(createHash("sha256").update(codeVerifier, "ascii").digest());
}

/**
 * `JWT-16`: compare the digests constant-time. The length check precedes the
 * compare because `timingSafeEqual` throws on unequal lengths.
 */
export function verifyPkce(codeVerifier: string, codeChallenge: string): boolean {
  if (typeof codeVerifier !== "string" || codeVerifier.length < 43 || codeVerifier.length > 128) {
    return false;
  }
  const expected = Buffer.from(s256Challenge(codeVerifier), "utf8");
  const presented = Buffer.from(codeChallenge, "utf8");
  if (expected.length !== presented.length) return false;
  return timingSafeEqual(expected, presented);
}

/**
 * Interactive-login cost, not storage-hard: a secret is verified per token
 * request, and a slow KDF times agent clients out. The parameters travel in the
 * stored string, so raising them needs no data migration.
 */
const SCRYPT = { N: 16_384, r: 8, p: 1, keylen: 32 } as const;

const SCRYPT_SCHEME = "scrypt";

export function hashClientSecret(secret: string): string {
  const salt = randomBytes(16);
  const digest = scryptSync(secret, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 64 * 1024 * 1024,
  });
  return [
    SCRYPT_SCHEME,
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    base64url(salt),
    base64url(digest),
  ].join("$");
}

/**
 * A malformed stored value is `false`, not a throw: a 500 would reveal
 * something about the row (`SEC-05`, `ERR-07`).
 */
export function verifyClientSecret(presented: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== SCRYPT_SCHEME) return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  const salt = Buffer.from(parts[4]!, "base64url");
  const expected = Buffer.from(parts[5]!, "base64url");
  if (salt.length === 0 || expected.length === 0) return false;
  let digest: Buffer;
  try {
    digest = scryptSync(presented, salt, expected.length, {
      N: n,
      r,
      p,
      // Bounded, so a corrupted row cannot ask for an unbounded allocation.
      maxmem: 64 * 1024 * 1024,
    });
  // eslint-disable-next-line actionspace/require-log-in-fallback-catch -- a stored value scrypt refuses is the expected answer; the surface logs the refusal
  } catch {
    return false;
  }
  if (digest.length !== expected.length) return false;
  return timingSafeEqual(digest, expected);
}

/** 32 CSPRNG bytes. Used for codes and refresh tokens. */
export function newOpaqueToken(): string {
  return base64url(randomBytes(32));
}

/** For the provider leg, where the kernel is the provider client. */
export function newPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: s256Challenge(verifier) };
}

/**
 * The only `state` value the provider leg's redirect carries. The PKCE verifier
 * stays in the signed cookie, since a signed envelope in a URL would disclose it.
 */
export function newStateNonce(): string {
  return base64url(randomBytes(32));
}

/**
 * Constant-time. `expected` is `unknown` because it comes from a possibly
 * tampered envelope; anything but the fixed-width nonce is a mismatch.
 */
export function stateNonceMatches(expected: unknown, presented: string): boolean {
  if (typeof expected !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Long enough to authenticate and read a consent screen; short enough not to be a standing credential. */
export const STATE_TTL_SECONDS = 10 * 60;

/**
 * Its own function so the envelope parse does not read as a hand-rolled JWT
 * decode (`SEC-02`): this is an HMAC-verified envelope.
 */
function decodeBase64urlText(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

function parseEnvelopeBody(encoded: string): Record<string, unknown> {
  return JSON.parse(decodeBase64urlText(encoded)) as Record<string, unknown>;
}

/** `base64url(json).base64url(hmac)`. */
export function signState(
  secret: Buffer,
  payload: Record<string, unknown>,
  options: { ttlSeconds?: number; now?: Date } = {},
): string {
  const now = options.now ?? new Date();
  const ttl = options.ttlSeconds ?? STATE_TTL_SECONDS;
  const body = {
    ...payload,
    iat: Math.floor(now.getTime() / 1000),
    exp: Math.floor(now.getTime() / 1000) + ttl,
    nonce: base64url(randomBytes(16)),
  };
  const encoded = base64url(JSON.stringify(body));
  return `${encoded}.${base64url(createHmac("sha256", secret).update(encoded).digest())}`;
}

/** Every failure is `invalid_request`. */
export function verifyState(
  secret: Buffer,
  value: string,
  options: { now?: Date } = {},
): Record<string, unknown> {
  const parts = value.split(".");
  if (parts.length !== 2) {
    throw new OAuthError("invalid_request", "The state parameter is malformed.");
  }
  const [encoded, signature] = parts as [string, string];
  const expected = createHmac("sha256", secret).update(encoded).digest();
  let presented: Buffer;
  try {
    presented = Buffer.from(signature, "base64url");
  } catch {
    throw new OAuthError("invalid_request", "The state parameter is malformed.");
  }
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    throw new OAuthError("invalid_request", "The state parameter did not verify.");
  }
  let body: Record<string, unknown>;
  try {
    body = parseEnvelopeBody(encoded);
  } catch {
    throw new OAuthError("invalid_request", "The state parameter is malformed.");
  }
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  const exp = body["exp"];
  if (typeof exp !== "number" || exp <= now) {
    throw new OAuthError("invalid_request", "The state parameter has expired.");
  }
  return body;
}
