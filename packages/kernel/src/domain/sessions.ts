/**
 * Ending one browser session's refresh-token family at an app's sign-out
 * (`guides/security.md` §2.1: sign-out revokes server-side). The app presents
 * the refresh token its session holds; the kernel finds the family by the
 * token's hash and revokes every member, so no member can be redeemed again
 * (`IDN-09`: `invalid_grant` ends the session). Other families of the same
 * person, in other browsers, are untouched.
 *
 * - The token is matched whatever its state: a session may hold a member a
 *   concurrent refresh has just retired, and it still names the family.
 * - Only the caller's own app's families: the family's client must be the
 *   ordinary web client named by the caller's server-side binding. A token
 *   the kernel does not hold and a token issued to another client get the
 *   same `404`, so the answer is no oracle for another app's tokens.
 * - Idempotent in outcome: a family keeps its first revocation's instant and
 *   reason.
 *
 * SECURITY: the token is hashed on arrival and never stored, logged, returned
 * or placed in an error (`SEC-05`).
 */

import { NotFound } from "@yourfriendaaron/capability";
import { createClientStore, createRefreshTokenStore } from "../db/identity/protocol.js";
import type { ClientStore, RefreshTokenStore } from "../db/identity/protocol.js";
import type { SqlClient } from "../db-client.js";
import { sha256Hex } from "../protocol/oauth.js";
import { createServiceBindings, serviceApp } from "./caller-app.js";

/** The reason a family revoked at sign-out carries (`kernel.refresh_token.revoked_reason`). */
export const SIGN_OUT_REVOCATION_REASON = "logout";

export interface RevokedFamily {
  familyId: string;
  outcome: "revoked" | "already_revoked";
  revokedAt: Date;
}

export async function revokeRefreshFamily(
  deps: {
    refreshTokens: Pick<RefreshTokenStore, "findByHash" | "revokeFamily">;
    clients: Pick<ClientStore, "findById">;
    now: Date;
  },
  input: { appName: string; refreshToken: string },
): Promise<RevokedFamily> {
  const presented = await deps.refreshTokens.findByHash(sha256Hex(input.refreshToken));
  if (presented === undefined) throw new NotFound("kernel.refresh_family");
  const client = await deps.clients.findById(presented.clientId);
  if (client === undefined || client.isAgentClient || client.name !== input.appName) {
    throw new NotFound("kernel.refresh_family");
  }
  await deps.refreshTokens.revokeFamily(presented.familyId, SIGN_OUT_REVOCATION_REASON, deps.now);
  return presented.revokedAt === undefined
    ? { familyId: presented.familyId, outcome: "revoked", revokedAt: deps.now }
    : { familyId: presented.familyId, outcome: "already_revoked", revokedAt: presented.revokedAt };
}

/**
 * The capability's whole operation on its unit of work: the caller's bound app
 * (`serviceApp`, `403` when unbound), then the revoke, so the
 * stamps and the pipeline's audit row commit together (`AUD-10`).
 */
export async function revokeBoundAppRefreshFamily(
  unit: SqlClient,
  input: { serviceId: string; refreshToken: string; now: Date },
): Promise<RevokedFamily> {
  const app = await serviceApp(createServiceBindings(unit), input.serviceId);
  return revokeRefreshFamily(
    { refreshTokens: createRefreshTokenStore(unit), clients: createClientStore(unit), now: input.now },
    { appName: app, refreshToken: input.refreshToken },
  );
}
