/**
 * `private_key_jwt` client authentication (RFC 7523 §2.2 and §3) for a client
 * known by its metadata document (`protocol/client-metadata.ts`): the one
 * verifier of client assertions (`SEC-02`).
 *
 * SECURITY: the key set is the document's, inline or from its `jwks_uri` on
 * the document's own origin; the one algorithm is the document's
 * `token_endpoint_auth_signing_alg`, asymmetric only (`SEC-03`). `iss` and
 * `sub` are the client id, `aud` is this server's issuer string as its one
 * value (draft-ietf-oauth-rfc7523bis §4: never the token endpoint, never an
 * array, so an assertion made for one server is never accepted by another), and
 * the assertion is short-lived and single-use within this
 * process. The assertion is never logged and no refusal quotes it.
 */

import { createLocalJWKSet, jwtVerify } from "jose";
import type { JSONWebKeySet } from "jose";
import { OAuthError } from "./oauth.js";
import type { MetadataClient } from "./client-metadata.js";

/** RFC 7523 §2.2. */
export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** The longest an assertion may live past its verification. */
export const CLIENT_ASSERTION_MAX_LIFETIME_SECONDS = 5 * 60;

const FAILED = "Client authentication failed.";

/**
 * Assertion ids already accepted, until each assertion's expiry: a replay
 * within this process is refused. The code or refresh token an assertion
 * accompanies is single-use in the database whatever replica sees it.
 */
export interface AssertionReplayGuard {
  /** False when the id was already seen and has not expired. */
  admit(clientId: string, jti: string, expiresAt: number, now: number): boolean;
}

export function createAssertionReplayGuard(maxEntries = 10_000): AssertionReplayGuard {
  const seen = new Map<string, number>();
  return {
    admit(clientId, jti, expiresAt, now) {
      // Expired entries are free to drop, whoever owns them.
      for (const [key, expiry] of seen) {
        if (expiry <= now) seen.delete(key);
      }
      const key = `${clientId}\n${jti}`;
      if (seen.has(key)) return false;
      if (seen.size >= maxEntries) {
        // At the cap, only this client's own oldest live entry may go. Another
        // client's live assertion is never evicted for this one.
        let oldestKey: string | undefined;
        let oldestExpiry = Number.POSITIVE_INFINITY;
        for (const [entry, expiry] of seen) {
          if (!entry.startsWith(`${clientId}\n`) || expiry >= oldestExpiry) continue;
          oldestExpiry = expiry;
          oldestKey = entry;
        }
        if (oldestKey === undefined) return false;
        seen.delete(oldestKey);
      }
      seen.set(key, expiresAt);
      return true;
    },
  };
}

export interface ClientAssertionInput {
  assertion: string | undefined;
  assertionType: string | undefined;
  client: MetadataClient;
  keys: { keys: Record<string, unknown>[] };
  /** The kernel's issuer: `aud` is exactly this string. */
  issuer: string;
  replay: AssertionReplayGuard;
  now: Date;
}

/** Resolves when the assertion authenticates `client`; otherwise `invalid_client`. */
export async function verifyClientAssertion(input: ClientAssertionInput): Promise<void> {
  if (input.assertionType !== CLIENT_ASSERTION_TYPE || input.assertion === undefined || input.assertion === "") {
    throw new OAuthError("invalid_client", FAILED);
  }
  const clientId = input.client.clientId;
  let payload: Record<string, unknown>;
  try {
    const verified = await jwtVerify(input.assertion, createLocalJWKSet(input.keys as unknown as JSONWebKeySet), {
      algorithms: [input.client.signingAlg],
      issuer: clientId,
      subject: clientId,
      currentDate: input.now,
      requiredClaims: ["exp", "jti", "aud"],
    });
    payload = verified.payload as Record<string, unknown>;
  } catch {
    throw new OAuthError("invalid_client", FAILED);
  }
  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  // A single string equal to the issuer: an array or the token endpoint is refused.
  if (payload["aud"] !== input.issuer) {
    throw new OAuthError("invalid_client", FAILED);
  }
  const exp = payload["exp"];
  const jti = payload["jti"];
  if (typeof exp !== "number" || exp - nowSeconds > CLIENT_ASSERTION_MAX_LIFETIME_SECONDS) {
    throw new OAuthError("invalid_client", FAILED);
  }
  if (typeof jti !== "string" || jti === "" || jti.length > 256) {
    throw new OAuthError("invalid_client", FAILED);
  }
  if (!input.replay.admit(clientId, jti, exp * 1000, input.now.getTime())) {
    throw new OAuthError("invalid_client", FAILED);
  }
}
