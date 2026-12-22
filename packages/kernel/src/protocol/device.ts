/**
 * Device enrollment and a display session (RFC 8628, `IDN-11` for displays).
 * Transport-free, as the other protocol modules are: the surfaces hand over
 * the form fields and answer with the RFC's body.
 *
 * The pair of codes is the whole grant. The device code stays on the screen;
 * the user code is shown once and binds nothing by itself. Only an
 * administrator's audited `enroll_display` binds it, and the first token poll
 * that answers tokens consumes the device code. Both codes are stored as
 * digests, and the user code is compared in constant time over the pending
 * rows, so the kernel never compares a code as an index key.
 *
 * A display access token carries `principal_type: "service"`, lives at most
 * 300 seconds (`JWT-05`, shortened by the issuer option), and holds only the
 * read scopes its live roles reach (`identity/scopes.ts`). The refresh token
 * rotates on every redemption and expires after 30 days without one; a replay
 * ends the whole family (`JWT-16`).
 *
 * SECURITY: nothing here logs a code, token or row (`SEC-05`, `JWT-08`).
 */

import { randomBytes } from "node:crypto";
import { prefixedId } from "../id/ulid.js";
import type { KernelAppDefinition } from "../identity/app-definition.js";
import { kernelIdentity } from "../identity/policy.js";
import {
  accessTokenCeilingSeconds,
  assertLifetime,
  LIFETIME_CEILING_SECONDS,
  mintToken,
} from "../identity/claims.js";
import type { ClientRow } from "../db/identity/protocol.js";
import type { DisplayRefreshTokenRow, DisplayStore } from "../db/identity/displays.js";
import { displayAuthorization } from "../domain/displays.js";
import {
  OAuthError,
  constantTimeHexEqual,
  newOpaqueToken,
  sha256Hex,
} from "./oauth.js";
import type { TokenDeps, TokenRequest, TokenResponse } from "./token-types.js";

/** RFC 8628 §3.4. */
export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** RFC 8628 §3.2's `expires_in`: ten minutes. */
export const DEVICE_CODE_TTL_SECONDS = 600;

/** RFC 8628 §3.2's `interval`, and the floor a faster poll is answered `slow_down` under. */
export const DEVICE_POLL_INTERVAL_SECONDS = 5;

const DEVICE_POLL_INTERVAL_MS = DEVICE_POLL_INTERVAL_SECONDS * 1000;

/** Crockford base32: no `I`, `L`, `O` or `U` (`id/ulid.ts` uses the same alphabet). */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** The user code's length, in Crockford base32 characters. */
export const USER_CODE_LENGTH = 8;

/** The path an administrator enters the code at (`as-6ze.6`). */
export const DEVICE_VERIFICATION_PATH = "/admin/displays";

/** A fresh 8-character user code. Thirty-two symbols are exactly five bits. */
export function newUserCode(): string {
  const bytes = randomBytes(USER_CODE_LENGTH);
  let code = "";
  for (const byte of bytes) code += CROCKFORD[byte & 31];
  return code;
}

/**
 * The canonical form of a user code a person typed: upper case, with hyphens
 * and spaces dropped and Crockford's look-alikes folded (`I`/`L` to `1`, `O`
 * to `0`). `undefined` when it is not eight valid characters, so a caller
 * answers "not a pending code" and never hints at what it parsed.
 */
export function normalizeUserCode(value: string): string | undefined {
  const folded = value
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  if (folded.length !== USER_CODE_LENGTH) return undefined;
  for (const char of folded) {
    if (!CROCKFORD.includes(char)) return undefined;
  }
  return folded;
}

/** The digest stored at rest for a user code, or `undefined` when the value is not one. */
export function userCodeDigest(value: string): string | undefined {
  const normalized = normalizeUserCode(value);
  return normalized === undefined ? undefined : sha256Hex(normalized);
}

function newDeviceCode(): string {
  return randomBytes(32).toString("base64url");
}

function newFamilyId(): string {
  return `dfam_${randomBytes(16).toString("hex")}`;
}

export interface DeviceAuthorizationInput {
  clientId: string | undefined;
  now: Date;
}

/** RFC 8628 §3.2's response, field for field. */
export interface DeviceAuthorizationResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

/**
 * A display enrolls through its app's confidential backend (`IDN-09`): an agent,
 * metadata or public client never does, so a client_id alone mints no code and
 * polls no device grant (`CAP-17`).
 */
function enrollsDisplay(client: ClientRow | undefined): client is ClientRow {
  return (
    client !== undefined &&
    !client.isAgentClient &&
    client.kind !== "metadata" &&
    client.clientSecretHash !== undefined
  );
}

/** The app a display may be enrolled for: a registered ordinary client the kernel serves. */
function appForClient(client: ClientRow): KernelAppDefinition {
  const app = kernelIdentity().apps.find((candidate) => candidate.name === client.name);
  if (app === undefined) {
    throw new OAuthError("unauthorized_client", "The client is not a display app this kernel serves.");
  }
  return app;
}

/**
 * `POST /device_authorization` (RFC 8628 §3.1). The client names itself and no
 * secret is asked for: it has no token yet, and the code it receives grants
 * nothing until an administrator binds the user code. The app the display will
 * read comes from the client's own kernel record, never from the request.
 */
export async function deviceAuthorization(
  deps: TokenDeps,
  input: DeviceAuthorizationInput,
): Promise<DeviceAuthorizationResponse> {
  const clientId = input.clientId?.trim();
  if (clientId === undefined || clientId === "") {
    throw new OAuthError("invalid_request", "client_id is required.");
  }
  const store = deps.displays;
  if (store === undefined) {
    throw new OAuthError("server_error", "Device authorization is not configured.");
  }
  const client = await deps.clients.findById(clientId);
  if (!enrollsDisplay(client)) {
    throw new OAuthError("invalid_client", "The client is not one that enrolls a display.");
  }
  appForClient(client);

  const deviceCode = newDeviceCode();
  const userCode = newUserCode();
  const expiresAt = new Date(input.now.getTime() + DEVICE_CODE_TTL_SECONDS * 1000);
  await store.insertCode({
    id: prefixedId("tok", input.now.getTime()),
    deviceCodeHash: sha256Hex(deviceCode),
    userCodeHash: sha256Hex(userCode),
    clientId: client.id,
    appId: client.id,
    issuedAt: input.now,
    expiresAt,
  });

  const verificationUri = `${kernelIdentity().issuer()}${DEVICE_VERIFICATION_PATH}`;
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(userCode)}`,
    expires_in: DEVICE_CODE_TTL_SECONDS,
    interval: DEVICE_POLL_INTERVAL_SECONDS,
  };
}

interface IssuedDisplayToken {
  token: string;
  expiresIn: number;
  jti: string;
  scopes: string[];
  roles: string[];
}

/** The one display mint: `principal_type: "service"`, read scopes only, issuer-bounded lifetime. */
async function mintDisplayAccess(
  deps: TokenDeps,
  now: Date,
  input: { displayId: string; audience: string; scopes: string[]; roles: string[] },
): Promise<IssuedDisplayToken> {
  const signingKey = await deps.activeSigningKey(now);
  const jti = prefixedId("tok", now.getTime());
  const configured = kernelIdentity().displayAccessTokenLifetimeSeconds;
  const lifetimeSeconds = Math.min(configured, accessTokenCeilingSeconds("service"));
  const { token } = await mintToken({
    signingKey,
    now,
    jti,
    audience: input.audience,
    subject: input.displayId,
    principalType: "service",
    scopes: input.scopes,
    roles: input.roles,
    issuanceCeiling: input.scopes,
    lifetimeSeconds,
    ...(deps.issuer === undefined ? {} : { issuer: deps.issuer }),
  });
  return { token, expiresIn: lifetimeSeconds, jti, scopes: input.scopes, roles: input.roles };
}

/**
 * Issue a refresh token into a display family. `undefined` when the family was
 * revoked before the insert landed; the caller fails closed.
 */
async function issueDisplayRefresh(
  store: DisplayStore,
  input: {
    familyId: string;
    rotation: number;
    displayId: string;
    clientId: string;
    now: Date;
  },
): Promise<string | undefined> {
  const value = newOpaqueToken();
  const expiresAt = new Date(input.now.getTime() + LIFETIME_CEILING_SECONDS.agent_refresh_idle * 1000);
  assertLifetime("agent_refresh_idle", input.now, expiresAt);
  const inserted = await store.insertRefresh({
    id: prefixedId("tok", input.now.getTime()),
    familyId: input.familyId,
    rotation: input.rotation,
    tokenHash: sha256Hex(value),
    displayId: input.displayId,
    clientId: input.clientId,
    issuedAt: input.now,
    expiresAt,
  });
  return inserted ? value : undefined;
}

function displayTokenResponse(
  issued: IssuedDisplayToken,
  refreshToken: string,
): TokenResponse {
  return {
    access_token: issued.token,
    token_type: "Bearer",
    expires_in: issued.expiresIn,
    scope: issued.scopes.join(" "),
    refresh_token: refreshToken,
    jti: issued.jti,
  };
}

/** The display a bound code names, live and not stopped: `undefined` refuses the mint. */
async function liveDisplay(store: DisplayStore, displayId: string) {
  const authorization = await displayAuthorization(store, displayId);
  if (authorization === undefined) return undefined;
  const { display } = authorization;
  if (display.revokedAt !== undefined || display.suspendedAt !== undefined) return undefined;
  return authorization;
}

/**
 * The `urn:ietf:params:oauth:grant-type:device_code` grant at `/token`
 * (RFC 8628 §3.4/§3.5). The client has authenticated as at any other grant.
 * Before binding the answer is `authorization_pending`; a poll inside five
 * seconds is `slow_down`; ten minutes after issue is `expired_token`; the
 * first poll after binding answers tokens, and the device code is burned.
 */
export async function exchangeDeviceCode(
  deps: TokenDeps,
  request: TokenRequest,
  client: ClientRow,
  now: Date,
): Promise<TokenResponse> {
  const store = deps.displays;
  if (store === undefined) {
    throw new OAuthError("server_error", "Device authorization is not configured.");
  }
  if (!enrollsDisplay(client)) {
    throw new OAuthError("invalid_client", "The client is not one that enrolls a display.");
  }
  const presented = request.deviceCode;
  if (presented === undefined || presented === "") {
    throw new OAuthError("invalid_request", "device_code is required.");
  }
  const digest = sha256Hex(presented);
  const code = await store.findCodeByDeviceHash(digest);
  // The look-up is by digest, and the digest is compared again in constant time.
  if (code === undefined || !constantTimeHexEqual(code.deviceCodeHash, digest)) {
    throw new OAuthError("invalid_grant", "The device code is not valid.");
  }
  if (code.clientId !== client.id) {
    throw new OAuthError("invalid_grant", "The device code was issued to another client.");
  }
  if (code.consumedAt !== undefined) {
    throw new OAuthError("invalid_grant", "The device code has already been redeemed.");
  }
  if (code.expiresAt.getTime() <= now.getTime()) {
    throw new OAuthError("expired_token", "The device code has expired.");
  }
  if (code.lastPolledAt !== undefined && now.getTime() - code.lastPolledAt.getTime() < DEVICE_POLL_INTERVAL_MS) {
    await store.markCodePolled(code.id, now);
    throw new OAuthError("slow_down", "Poll no faster than every five seconds.");
  }
  await store.markCodePolled(code.id, now);
  if (code.boundDisplayId === undefined) {
    throw new OAuthError("authorization_pending", "The user code has not been approved yet.");
  }
  const authorization = await liveDisplay(store, code.boundDisplayId);
  if (authorization === undefined) {
    throw new OAuthError("invalid_grant", "The display is suspended or revoked.");
  }
  // The code is burned last, so a mint or a refresh row that fails leaves the
  // approved code to the screen's next poll. A rebind, suspend or revoke burns
  // the display's codes and then ends its families: a burn won here means the
  // family was in place before those looked for it (`IDN-11`).
  const minted = await mintDisplayAccess(deps, now, {
    displayId: authorization.display.id,
    audience: authorization.display.audience,
    scopes: authorization.scopes,
    roles: authorization.roles,
  });
  const familyId = newFamilyId();
  const refresh = await issueDisplayRefresh(store, {
    familyId,
    rotation: 1,
    displayId: authorization.display.id,
    clientId: client.id,
    now,
  });
  if (refresh === undefined) {
    throw new OAuthError("invalid_grant", "The display session could not be founded.");
  }
  if (!(await store.consumeCode(code.id, now))) {
    // Another poll or a change to the display took the code: this family's token never leaves.
    await store.revokeFamily(familyId, "code_lost", now);
    throw new OAuthError("invalid_grant", "The device code has already been redeemed.");
  }
  return displayTokenResponse(minted, refresh);
}

/**
 * A display's `refresh_token` grant. Rotation is a conditional retire, so two
 * concurrent redemptions cannot both rotate; the loser is a replay and ends the
 * family. The mint re-reads the display's roles and the app's published
 * registry, so a narrowed grant or a scope that stopped being read-only holds
 * from the next mint.
 */
export async function displayRefreshTokenGrant(
  deps: TokenDeps,
  request: TokenRequest,
  client: ClientRow,
  now: Date,
): Promise<TokenResponse> {
  const store = deps.displays;
  if (store === undefined) {
    throw new OAuthError("invalid_grant", "The refresh token is not valid.");
  }
  const presented = request.refreshToken;
  if (presented === undefined || presented === "") {
    throw new OAuthError("invalid_request", "refresh_token is required.");
  }
  const digest = sha256Hex(presented);
  const row: DisplayRefreshTokenRow | undefined = await store.findRefreshByHash(digest);
  if (row === undefined || !constantTimeHexEqual(row.tokenHash, digest)) {
    throw new OAuthError("invalid_grant", "The refresh token is not valid.");
  }
  if (row.revokedAt !== undefined) {
    throw new OAuthError("invalid_grant", "The refresh token is revoked.");
  }
  if (row.retiredAt !== undefined) {
    await store.revokeFamily(row.familyId, "replayed", now);
    throw new OAuthError("invalid_grant", "The refresh token has already been used.");
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    throw new OAuthError("invalid_grant", "The refresh token has expired.");
  }
  if (row.clientId !== client.id) {
    await store.revokeFamily(row.familyId, "replayed", now);
    throw new OAuthError("invalid_grant", "The refresh token was issued to another client.");
  }
  const authorization = await liveDisplay(store, row.displayId);
  if (authorization === undefined) {
    await store.revokeFamily(row.familyId, "invalid_principal", now);
    throw new OAuthError("invalid_grant", "The display is suspended or revoked.");
  }
  if (!(await store.retireRefresh(row.id, now))) {
    await store.revokeFamily(row.familyId, "replayed", now);
    throw new OAuthError("invalid_grant", "The refresh token has already been used.");
  }
  try {
    const minted = await mintDisplayAccess(deps, now, {
      displayId: authorization.display.id,
      audience: authorization.display.audience,
      scopes: authorization.scopes,
      roles: authorization.roles,
    });
    const refresh = await issueDisplayRefresh(store, {
      familyId: row.familyId,
      rotation: row.rotation + 1,
      displayId: row.displayId,
      clientId: row.clientId,
      now,
    });
    if (refresh === undefined) {
      throw new OAuthError("invalid_grant", "The display session has been revoked.");
    }
    return displayTokenResponse(minted, refresh);
  } catch (error) {
    // Nothing was handed out, so the presented token goes back live and the
    // client's retry redeems instead of replaying.
    await store.unretireRefresh(row.id);
    throw error;
  }
}
