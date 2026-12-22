/**
 * Minting a program's identity (`WF-10`). The `svc_` id is minted here (the
 * table has no default) from the same `now` as `created_at`.
 *
 * SECURITY: the secret is returned once and stored only as a scrypt hash and a
 * keyed MAC (`protocol/client-secret-mac.ts`), written together; the plaintext is never logged
 * or put in an audit row (`SEC-05`).
 */

import { randomBytes } from "node:crypto";
import { Conflict, DomainError, InternalError, NotFound } from "@yourfriendaaron/capability";
import type {
  ClientStore,
  RefreshTokenStore,
  ServicePrincipalListing,
  ServicePrincipalRow,
  ServicePrincipalStore,
} from "../db/identity/protocol.js";
import { connectorDefinitionByName } from "../identity/connector.js";
import { kernelIdentity } from "../identity/policy.js";
import { prefixedId } from "../id/ulid.js";
import { hashClientSecret } from "../protocol/oauth.js";
import type { ClientSecretMac } from "../protocol/client-secret-mac.js";

export type {
  ClientStore,
  RefreshTokenStore,
  ServicePrincipalListing,
  ServicePrincipalRow,
  ServicePrincipalStore,
} from "../db/identity/protocol.js";
export {
  createClientStore,
  createRefreshTokenStore,
  createServicePrincipalStore,
} from "../db/identity/protocol.js";

export interface CreateServicePrincipalInput {
  name: string;
  scopes: readonly string[];
  now?: Date;
}

export interface CreateServicePrincipalOutcome {
  principal: ServicePrincipalRow;
  clientSecret: string;
}

export interface CreateLinkedServicePrincipalInput {
  /** A display handle; the identity is the client's id. */
  name: string;
  /** Explicitly enumerated; nothing auto-attaches. */
  scopes: readonly string[];
  agentClientId: string;
  now?: Date;
}

export interface CreateLinkedServicePrincipalOutcome {
  /** No secret: the OAuth credential is the client row's. */
  principal: ServicePrincipalRow;
}

/**
 * The input schema refuses these scopes too; this is the layer-independent
 * check for callers that skip the schema, with the same `422` (`CAP-21`).
 */
function refuseScopesNoMachineHolds(scopes: readonly string[]): void {
  const { machineMayHold } = kernelIdentity();
  const refused = scopes.filter((scope) => !machineMayHold(scope));
  if (refused.length > 0) {
    throw new DomainError({
      code: "invalid_input",
      status: 422,
      detail: `a service principal holds only a vocabulary scope a machine may hold, not: ${refused.join(", ")}`,
    });
  }
}

/** The secret is 32 CSPRNG bytes as hex; only its scrypt hash and keyed MAC are stored. */
export async function createServicePrincipal(
  store: ServicePrincipalStore,
  input: CreateServicePrincipalInput,
  mac: ClientSecretMac,
): Promise<CreateServicePrincipalOutcome> {
  refuseScopesNoMachineHolds(input.scopes);
  const createdAt = input.now ?? new Date();
  const clientSecret = randomBytes(32).toString("hex");
  const clientSecretHash = hashClientSecret(clientSecret);
  const principal = await store.insert({
    id: prefixedId("svc", createdAt.getTime()),
    name: input.name,
    scopes: input.scopes,
    clientSecretHash,
    clientSecretMac: mac.seal(clientSecret, clientSecretHash),
    createdAt,
  });
  return { principal, clientSecret };
}

/**
 * Mint the `service_principal` grant for a registered approved agent connector,
 * with the client's own id so the two are one identity.
 *
 * - The client must be a closed connector definition (`src/kernel-identity.ts`)
 *   with `is_agent_client`; anything else is `NotFound`.
 * - The hash is `null`, which refuses standalone client_credentials, so the
 *   grant never authenticates as a standalone service.
 * - An existing row with that id (live, narrowed or revoked) is `Conflict`:
 *   creation never widens or revives a grant.
 * - Registration (`kernel:client.write`) and this (`kernel:principal.write`)
 *   are separate scopes; neither alone completes provisioning.
 */
export async function createLinkedServicePrincipal(
  stores: { clients: ClientStore; principals: ServicePrincipalStore },
  input: CreateLinkedServicePrincipalInput,
): Promise<CreateLinkedServicePrincipalOutcome> {
  refuseScopesNoMachineHolds(input.scopes);
  const client = await stores.clients.findById(input.agentClientId);
  const definition = client === undefined ? undefined : connectorDefinitionByName(client.name);
  if (client === undefined || definition === undefined || !client.isAgentClient) {
    throw new NotFound("kernel.approved_connector", input.agentClientId);
  }
  const existing = await stores.principals.findById(client.id);
  if (existing !== undefined) {
    throw new Conflict(
      "kernel.principal_exists",
      "a service principal already exists for this client; creation does not revive or widen an existing grant",
    );
  }
  const createdAt = input.now ?? new Date();
  const principal = await stores.principals.insert({
    id: client.id,
    name: input.name,
    scopes: input.scopes,
    clientSecretHash: null,
    clientSecretMac: null,
    createdAt,
  });
  return { principal };
}

export interface RevokeServicePrincipalInput {
  id: string;
  now?: Date;
}

export interface RevokeServicePrincipalOutcome {
  id: string;
  outcome: "revoked" | "already_revoked";
  /** The first revoke's instant; a repeat reports it unchanged. */
  revokedAt: Date;
}

/**
 * Stamp `revoked_at`, after which every minting path refuses the principal
 * (`@yourfriendaaron/kernel/protocol/token`, `@yourfriendaaron/kernel/protocol/authorize`).
 *
 * - An id the kernel does not hold is `NotFound`, read first because the
 *   store's `revoke` answers `false` both for a repeat and for no row.
 * - A repeat changes nothing and reports the first `revoked_at`, including
 *   when a concurrent revoke lands between the read and the stamp.
 */
export async function revokeServicePrincipal(
  store: ServicePrincipalStore,
  input: RevokeServicePrincipalInput,
): Promise<RevokeServicePrincipalOutcome> {
  const existing = await store.findById(input.id);
  if (existing === undefined) {
    throw new NotFound("kernel.service_principal", input.id);
  }
  if (existing.revokedAt !== undefined) {
    return { id: existing.id, outcome: "already_revoked", revokedAt: existing.revokedAt };
  }
  const now = input.now ?? new Date();
  if (await store.revoke(existing.id, now)) {
    return { id: existing.id, outcome: "revoked", revokedAt: now };
  }
  const settled = await store.findById(existing.id);
  if (settled?.revokedAt === undefined) {
    throw new InternalError("revoke_service_principal: the principal is neither revoked nor revocable");
  }
  return { id: existing.id, outcome: "already_revoked", revokedAt: settled.revokedAt };
}

/** The reason a suspend records on each refresh family it ends. */
export const SUSPEND_REVOCATION_REASON = "suspended";

export interface SuspendServicePrincipalOutcome {
  id: string;
  outcome: "suspended" | "already_suspended";
  /** The first suspend's instant; a repeat reports it unchanged. */
  suspendedAt: Date;
  /** How many of the client's refresh families this call ended. */
  familiesEnded: number;
}

/** A principal that is not there is `NotFound`; a revoked one is `Conflict`: revoke is terminal. */
async function liveOrRefused(store: ServicePrincipalStore, id: string, act: string): Promise<ServicePrincipalRow> {
  const existing = await store.findById(id);
  if (existing === undefined) throw new NotFound("kernel.service_principal", id);
  if (existing.revokedAt !== undefined) {
    throw new Conflict(
      "kernel.principal_revoked",
      `a revoked service principal is never revived, so it cannot be ${act}; a replacement is a new principal`,
    );
  }
  return existing;
}

/**
 * Stamp `suspended_at`, after which every minting path refuses the principal
 * until `resumeServicePrincipal` (`IDN-11`), end every refresh family issued
 * to the client it is and spend every authorization code it has yet to redeem:
 * a resumed client starts again from a person's sign-in. A repeat keeps the first instant and still ends any family a
 * redemption racing the first suspend began, so a second press is never a
 * no-op that leaves one standing.
 */
export async function suspendServicePrincipal(
  stores: { principals: ServicePrincipalStore; refreshTokens: RefreshTokenStore },
  input: { id: string; now?: Date },
): Promise<SuspendServicePrincipalOutcome> {
  const existing = await liveOrRefused(stores.principals, input.id, "suspended");
  const now = input.now ?? new Date();
  const stamped = existing.suspendedAt === undefined && (await stores.principals.suspend(existing.id, now));
  let suspendedAt = now;
  if (!stamped) {
    // A repeat, or a concurrent suspend or revoke between the read and the stamp.
    const settled = await liveOrRefused(stores.principals, existing.id, "suspended");
    if (settled.suspendedAt === undefined) {
      throw new InternalError("suspend_service_principal: the principal is neither suspended nor suspendable");
    }
    suspendedAt = settled.suspendedAt;
  }
  const familiesEnded = await stores.refreshTokens.revokeClientFamilies(existing.id, SUSPEND_REVOCATION_REASON, now);
  return { id: existing.id, outcome: stamped ? "suspended" : "already_suspended", suspendedAt, familiesEnded };
}

export interface ResumeServicePrincipalOutcome {
  id: string;
  outcome: "resumed" | "not_suspended";
  /** How many refresh families this call ended before clearing the suspension. */
  familiesEnded: number;
}

/**
 * Clear `suspended_at`, so the principal mints again (`IDN-11`). First, in the
 * same unit, every refresh family still live for the client ends: a code
 * redeemed in the instant a suspend committed may have founded one, and it
 * must not come back to life with the resume; a code approved in that instant
 * is spent with them. So an agent client acts for a
 * person again only after that person signs in to it. A revoked principal is
 * refused, never revived; one that is not suspended is left as it is.
 */
export async function resumeServicePrincipal(
  stores: { principals: ServicePrincipalStore; refreshTokens: RefreshTokenStore },
  input: { id: string; now?: Date },
): Promise<ResumeServicePrincipalOutcome> {
  const existing = await liveOrRefused(stores.principals, input.id, "resumed");
  if (existing.suspendedAt !== undefined) {
    const now = input.now ?? new Date();
    const familiesEnded = await stores.refreshTokens.revokeClientFamilies(existing.id, SUSPEND_REVOCATION_REASON, now);
    if (await stores.principals.resume(existing.id)) return { id: existing.id, outcome: "resumed", familiesEnded };
  }
  // Not suspended, or a concurrent resume or revoke landed first.
  await liveOrRefused(stores.principals, existing.id, "resumed");
  return { id: existing.id, outcome: "not_suspended", familiesEnded: 0 };
}

export interface SuspendAgentClientsOutcome {
  /** Agent clients this call suspended. */
  suspended: number;
  /** Agent clients already suspended, whose first instant stands. */
  alreadySuspended: number;
  /** Refresh families this call ended across them. */
  familiesEnded: number;
}

/**
 * The kill switch's one press (`IDN-11`): every registered agent client that
 * is not revoked is suspended, and every refresh family any of them holds
 * ends, in the caller's one unit, so the press stops all of them or none. A
 * client already suspended keeps its first instant; its families still end,
 * so one a racing redemption began is not left standing.
 */
export async function suspendAgentClients(
  stores: { principals: ServicePrincipalStore; refreshTokens: RefreshTokenStore },
  input: { now?: Date } = {},
): Promise<SuspendAgentClientsOutcome> {
  const now = input.now ?? new Date();
  const outcome: SuspendAgentClientsOutcome = { suspended: 0, alreadySuspended: 0, familiesEnded: 0 };
  for (const principal of await stores.principals.list()) {
    if (!principal.agentClient || principal.revokedAt !== undefined) continue;
    const stamped = principal.suspendedAt === undefined && (await stores.principals.suspend(principal.id, now));
    if (stamped) outcome.suspended += 1;
    else outcome.alreadySuspended += 1;
    outcome.familiesEnded += await stores.refreshTokens.revokeClientFamilies(principal.id, SUSPEND_REVOCATION_REASON, now);
  }
  return outcome;
}

/** Every service principal, for the operator's listing: never a secret, hash or verifier. */
export async function listServicePrincipals(store: ServicePrincipalStore): Promise<ServicePrincipalListing[]> {
  return store.list();
}
