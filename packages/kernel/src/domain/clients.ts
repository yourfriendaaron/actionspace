/**
 * Registering an app's OAuth web client (`WF-10`). An ordinary registration
 * UPDATEs the app row keyed on `name` (`audience` is not unique); only the
 * connector INSERTs, safe because resource resolution is closed over the
 * canonical definitions (`@yourfriendaaron/kernel/identity/resources`).
 *
 * SECURITY: the secret is returned once and stored only as a scrypt hash and a
 * keyed MAC (`protocol/client-secret-mac.ts`), written together; the plaintext is never logged
 * or put in an audit row (`SEC-05`).
 */

import { Conflict, NotFound } from "@yourfriendaaron/capability";
import type { ClientRow, ClientStore, ServicePrincipalStore } from "../db/identity/protocol.js";
import { connectorAudience, connectorDefinitionByName } from "../identity/connector.js";
import { prefixedId } from "../id/ulid.js";
import { hashClientSecret, newOpaqueToken } from "../protocol/oauth.js";
import type { ClientSecretMac } from "../protocol/client-secret-mac.js";

export type { ClientRow, ClientStore } from "../db/identity/protocol.js";
export { createClientStore } from "../db/identity/protocol.js";

export interface RegisterWebClientInput {
  appName: string;
  redirectUris: readonly string[];
  now?: Date;
}

export interface RegisterWebClientOutcome {
  client: ClientRow;
  clientSecret: string;
}

/**
 * Replace the redirect list and issue a fresh secret; unknown app is `404`.
 * The approved connector's name inserts (first call) or rotates its
 * `is_agent_client` row; an ordinary name never touches `is_agent_client`, and a
 * connector name held by an ordinary row is refused, never promoted.
 */
export async function registerWebClient(
  store: ClientStore,
  input: RegisterWebClientInput,
  mac: ClientSecretMac,
): Promise<RegisterWebClientOutcome> {
  const clientSecret = newOpaqueToken();
  const clientSecretHash = hashClientSecret(clientSecret);
  const clientSecretMac = mac.seal(clientSecret, clientSecretHash);

  const connector = connectorDefinitionByName(input.appName);
  if (connector !== undefined) {
    const now = input.now ?? new Date();
    const client = await store.registerConnectorClient({
      // `svc_`: the client id is also the id of the grant that bounds it.
      id: prefixedId("svc", now.getTime()),
      name: connector.name,
      audience: connectorAudience(connector),
      redirectUris: input.redirectUris,
      clientSecretHash,
      clientSecretMac,
    });
    // The name is held by a row that is not an agent client.
    if (client === undefined) throw new NotFound("kernel.approved_connector", input.appName);
    return { client, clientSecret };
  }

  const client = await store.registerWebClient({
    name: input.appName,
    redirectUris: input.redirectUris,
    clientSecretHash,
    clientSecretMac,
  });
  if (client === undefined) throw new NotFound("kernel.app", input.appName);
  return { client, clientSecret };
}

export interface RetireAgentClientOutcome {
  /** The retired row's id, still the id of its revoked grant. */
  clientId: string;
  retiredName: string;
}

/**
 * Retire the approved connector's client so its name is free for a fresh
 * registration (a new `svc_` id, hence a new linked grant). The row stays as
 * the record of the old client: renamed to `<name>-retired-<id>`, with no
 * redirect list, and no longer recognised as the approved connector by name.
 *
 * - The connector's name only; anything else, and a name held by a row that is
 *   not the agent client, is `NotFound`.
 * - The linked grant must already be revoked (`revoke_service_principal`): a
 *   live grant is `Conflict`, so the retired client never keeps a grant that
 *   can still mint. A client with no grant row retires.
 * - Never widens or revives anything; nothing here reverses a retirement.
 */
export async function retireAgentClient(
  stores: { clients: ClientStore; principals: ServicePrincipalStore },
  input: { appName: string },
): Promise<RetireAgentClientOutcome> {
  const connector = connectorDefinitionByName(input.appName);
  if (connector === undefined) throw new NotFound("kernel.approved_connector", input.appName);
  const client = await stores.clients.findByNameAndAudience(connector.name, connectorAudience(connector));
  if (client === undefined || !client.isAgentClient) {
    throw new NotFound("kernel.approved_connector", input.appName);
  }
  const principal = await stores.principals.findById(client.id);
  if (principal !== undefined && principal.revokedAt === undefined) {
    throw new Conflict(
      "kernel.principal_live",
      "the client's service principal is not revoked; revoke it first, so a retired client holds no grant that can mint",
    );
  }
  const retiredName = `${connector.name}-retired-${client.id}`;
  const retired = await stores.clients.retireAgentClient({ id: client.id, name: connector.name, retiredName });
  if (retired === undefined) throw new NotFound("kernel.approved_connector", input.appName);
  return { clientId: retired.id, retiredName: retired.name };
}
