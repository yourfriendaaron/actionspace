// SECURITY: the only token verifier; a change here can admit a forged token, `contracts/security.md` "Security-sensitive paths".
/**
 * The kernel JWT verifier (`JWT-06`), the only producer of an `AuthzContext`:
 * pinned algorithms (`SEC-02`, `SEC-03`), no decode-without-verify, only `sub`,
 * `act.sub` and `jti` logged (`JWT-08`). Each refusal logs a fixed reason while
 * the envelope says only `invalid_token` (`OBS-05b`).
 */

import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from "jose";
import type { JSONWebKeySet, JWTPayload, JWTVerifyGetKey } from "jose";
import type { AuthzContext, ClaimStatus, Principal, PrincipalType } from "./context.js";
import { buildAuthzContext } from "./context.js";
import { InvalidToken } from "./errors.js";
import type { AuthFailureReason } from "./errors.js";
import type { Logger } from "./ports.js";
import { errorLogFields } from "./redact.js";

/** Kernel to app (`JWT-02`). Asymmetric, so no app can mint for another. */
export const KERNEL_ALGORITHMS = ["RS256", "EdDSA"] as const;

/**
 * JWKS cache TTL ceiling (`AUTHZ-08`, `JWT-06` step 2): a key the kernel
 * revokes in an emergency rotation stops verifying here within this.
 */
const JWKS_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * The least time between two reloads an unknown key id triggers, jose's
 * remote-set default: the key id is the caller's, read before any check, so
 * a run of junk tokens costs at most one key-set read in this interval.
 */
const JWKS_COOLDOWN_MS = 30 * 1000;

/**
 * How long an in-process key-set read may take: the kernel pool's own wait
 * for a connection, so a read that would have had one is never cut short.
 */
const KEY_SET_READ_DEADLINE_MS = 10 * 1000;

/** A kernel envelope id (`env_` and a ULID); anything else is refused, never looked up. */
const ENVELOPE_ID = /^env_[0-9A-HJKMNP-TV-Z]{26}$/;

/** `JWT-06` step 5: `iat` at most this far in the future. */
const IAT_SKEW_SECONDS = 60;

/**
 * `JWT-05`'s lifetime ceilings, in seconds, from a token's own `iat` and `exp`:
 * the one copy the verifier, an issuer and the conformance pack's
 * `LIFETIME_CEILING_SECONDS` hold to (its test asserts the two equal).
 */
export const JWT_LIFETIME_CEILINGS = Object.freeze({
  user_access: 15 * 60,
  service_access: 5 * 60,
  authorization_code: 5 * 60,
  refresh: 90 * 24 * 60 * 60,
  agent_refresh_idle: 30 * 24 * 60 * 60,
} as const);

/**
 * `JWT-16`'s one rotation overlap: the direct parent of a live refresh token,
 * presented again by its own client under `seconds` after it retired, mints
 * again, at most `successors` times beyond its first child. The kernel's
 * refresh grant and the web-session kit read it here.
 */
export const REFRESH_OVERLAP = Object.freeze({
  seconds: 10,
  successors: 8,
} as const);

interface VerifierClaims {
  /** Step 3. */
  issuer: string;
  /** Step 4. */
  audience: string;
  /** `JWT-07`, `OBS-05`. */
  logger: Logger;
}

/**
 * Step 2's key set: an app fetches the kernel's published `jwksUri`; the
 * kernel passes `keySet`, which reads the same document in process, so it
 * never fetches its own endpoint over the network.
 */
export type VerifierConfig = VerifierClaims &
  ({ jwksUri: string; keySet?: never } | { keySet: () => Promise<JSONWebKeySet>; jwksUri?: never });

export interface KernelVerifier {
  /**
   * `claims` has no default (`AUTHZ-08`, `IDN-09`): a presented token is
   * `"fresh"`; a session running a held token after a failed re-resolution is
   * `"degraded"`. The verifier cannot detect a wrong answer.
   */
  verify(token: string, claims: ClaimStatus, options?: VerifyOptions): Promise<AuthzContext>;
}

/** `JWT-08`, `ERR-02`. */
export interface VerifyOptions {
  correlation_id?: string;
}

/** `JWT-07`. */
type ClaimFailure = (reason: string) => never;

/** A rejection with no jose code is the key-set fetch itself failing. */
function verificationFailureReason(err: unknown): AuthFailureReason {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !code.startsWith("ERR_J")) return "key_set_unavailable";
  switch (code) {
    case "ERR_JWT_EXPIRED":
      return "expired";
    case "ERR_JWS_SIGNATURE_VERIFICATION_FAILED":
      return "signature_invalid";
    case "ERR_JWKS_NO_MATCHING_KEY":
    case "ERR_JWKS_MULTIPLE_MATCHING_KEYS":
      return "key_not_found";
    case "ERR_JWKS_TIMEOUT":
    case "ERR_JWKS_INVALID":
    // The key-set response refused or unparseable.
    case "ERR_JOSE_GENERIC":
      return "key_set_unavailable";
    case "ERR_JWS_INVALID":
    case "ERR_JWT_INVALID":
      return "malformed";
    case "ERR_JWT_CLAIM_VALIDATION_FAILED":
      return "claims_invalid";
    default:
      return "unverified";
  }
}

function requireString(payload: JWTPayload, claim: string, fail: ClaimFailure): string {
  const value = payload[claim];
  if (typeof value !== "string" || value.length === 0) {
    // The claim NAME is safe to log; its value is not.
    fail(`${claim}_missing`);
  }
  return value;
}

function principalType(value: unknown, fail: ClaimFailure): PrincipalType {
  if (value !== "user" && value !== "service" && value !== "agent") {
    fail("principal_type_invalid");
  }
  return value;
}

/** `JWT-04`: absent or mixed is refused, never `[]`, as in `KernelJwtClaimsSchema`. */
function requireStringArray(
  payload: JWTPayload,
  claim: string,
  fail: ClaimFailure,
): string[] {
  const value = payload[claim];
  if (!Array.isArray(value)) {
    fail(`${claim}_missing`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") fail(`${claim}_not_string_array`);
    out.push(item);
  }
  return out;
}

/**
 * A key set read by `load`, with the remote set's rules: trusted for at most
 * `JWKS_MAX_AGE_MS`, re-read on an unknown key id at most once per
 * `JWKS_COOLDOWN_MS`, one read at a time, each given up after
 * `KEY_SET_READ_DEADLINE_MS` (`ARCH-21b`) so a stalled read holds no caller
 * past it and the next caller starts afresh. A failed read is thrown, never
 * answered from the older set, so a revoked key stops verifying in time.
 */
function loadedKeySet(load: () => Promise<JSONWebKeySet>): JWTVerifyGetKey {
  let keys: JWTVerifyGetKey | undefined;
  let loadedAt = 0;
  let reading: Promise<JWTVerifyGetKey> | undefined;

  const reload = (): Promise<JWTVerifyGetKey> => {
    if (reading !== undefined) return reading;
    // Aged from when the read began, so its own run time never extends trust.
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("key set read timed out")), KEY_SET_READ_DEADLINE_MS);
    });
    const read = load().then((document) => {
      const loaded = createLocalJWKSet(document);
      // A read given up at its deadline replaces nothing.
      if (reading === current) {
        keys = loaded;
        loadedAt = startedAt;
      }
      return loaded;
    });
    // A read abandoned at its deadline may still reject; nothing awaits it.
    read.catch(() => undefined);
    const current: Promise<JWTVerifyGetKey> = Promise.race([read, deadline]).finally(() => {
      clearTimeout(timer);
      if (reading === current) reading = undefined;
    });
    reading = current;
    return current;
  };

  return async (header, token) => {
    const current = keys === undefined || Date.now() - loadedAt >= JWKS_MAX_AGE_MS ? await reload() : keys;
    try {
      return await current(header, token);
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code !== "ERR_JWKS_NO_MATCHING_KEY" || Date.now() - loadedAt < JWKS_COOLDOWN_MS) throw err;
      return (await reload())(header, token);
    }
  };
}

export function createKernelVerifier(config: VerifierConfig): KernelVerifier {
  // Re-reads on an unknown key id, so overlapping rotation works (`SEC-18`).
  const jwks =
    config.keySet === undefined
      ? createRemoteJWKSet(new URL(config.jwksUri), { cacheMaxAge: JWKS_MAX_AGE_MS, cooldownDuration: JWKS_COOLDOWN_MS })
      : loadedKeySet(config.keySet);

  return {
    async verify(
      token: string,
      claims: ClaimStatus,
      options: VerifyOptions = {},
    ): Promise<AuthzContext> {
      const correlation =
        options.correlation_id === undefined ? {} : { correlation_id: options.correlation_id };
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, jwks, {
          algorithms: [...KERNEL_ALGORITHMS],
          issuer: config.issuer,
          audience: config.audience,
        }));
      } catch (err) {
        // `JWT-07`: no verified payload, so only the failure class is logged.
        const reason = verificationFailureReason(err);
        if (reason === "key_set_unavailable") {
          // Every caller fails until the key set answers; the error is never the token's (`SEC-05`).
          config.logger.internal("key_set_fetch_failed", { ...correlation, ...errorLogFields(err) });
        }
        config.logger.internal("token_verification_failed", { ...correlation, reason });
        throw new InvalidToken(undefined, reason);
      }

      const fail: ClaimFailure = (reason) => {
        config.logger.internal("token_claims_invalid", {
          ...correlation,
          reason,
          ...(typeof payload.jti === "string" ? { jti: payload.jti } : {}),
          ...(typeof payload.sub === "string" ? { sub: payload.sub } : {}),
        });
        throw new InvalidToken(undefined, "claims_invalid");
      };

      // Re-asserted: a dropped verify option would silently admit another app's token.
      if (payload.iss !== config.issuer) fail("issuer");
      const aud = payload.aud;
      const audienceOk = Array.isArray(aud)
        ? aud.includes(config.audience)
        : aud === config.audience;
      if (!audienceOk) fail("audience");

      // Step 5. `jwtVerify` does not enforce `iat`; both are required (`JWT-03`).
      const iat = payload.iat;
      const now = Math.floor(Date.now() / 1000);
      if (typeof iat !== "number") fail("iat_missing");
      if (iat > now + IAT_SKEW_SECONDS) fail("iat_future");
      const exp = payload.exp;
      if (typeof exp !== "number") fail("exp_missing");
      // A negative lifetime is under every ceiling below.
      if (exp < iat) fail("exp_before_iat");

      const sub = requireString(payload, "sub", fail);
      const jti = requireString(payload, "jti", fail);
      const type = principalType(payload["principal_type"], fail);

      // `JWT-04`: only a person carries `email`.
      const email = payload["email"];
      if (type !== "user" && email !== undefined) fail("email_on_service");
      if (email !== undefined && typeof email !== "string") fail("email_not_string");

      const acting: Principal = {
        sub,
        type,
        ...(type === "user" && typeof email === "string" ? { email } : {}),
      };

      const roles = requireStringArray(payload, "roles", fail);
      const scopes = requireStringArray(payload, "scopes", fail);

      // Delegation only (`JWT-04`); the kernel minted `scopes` as the grant
      // intersection (`JWT-17`, `IDN-04`). A non-object `act` is refused, not ignored.
      const act = payload["act"];
      let effective: Principal = acting;
      if (act !== undefined) {
        if (act === null || typeof act !== "object" || Array.isArray(act)) {
          fail("act_malformed");
        }
        const actClaims = act as JWTPayload;
        effective = {
          sub: requireString(actClaims, "sub", fail),
          type: principalType(actClaims["principal_type"], fail),
        };
      }

      // A cloud agent's authority envelope (as-fsy): copied into every token
      // derived from the agent's, and required on the agent's own, so no
      // agent call reaches a capability outside one.
      const envelopeClaim = payload["envelope_id"];
      if (envelopeClaim !== undefined && (typeof envelopeClaim !== "string" || !ENVELOPE_ID.test(envelopeClaim))) {
        fail("envelope_id_invalid");
      }
      const envelopeId = typeof envelopeClaim === "string" ? envelopeClaim : undefined;
      if (type === "agent" && envelopeId === undefined) fail("envelope_id_missing");
      if (type === "user" && envelopeId !== undefined) fail("envelope_id_invalid");

      // `JWT-05`.
      const ceiling =
        type === "user"
          ? JWT_LIFETIME_CEILINGS.user_access
          : JWT_LIFETIME_CEILINGS.service_access;
      if (exp - iat > ceiling) fail("lifetime_exceeded");

      return buildAuthzContext({
        principal: acting,
        acting_for: effective,
        roles,
        scopes,
        // Only the session layer knows whether the grant was re-resolved.
        claims,
        ...(envelopeId === undefined ? {} : { envelope_id: envelopeId }),
        token: {
          jti,
          iss: config.issuer,
          aud: config.audience,
          exp,
          iat,
        },
      });
    },
  };
}
