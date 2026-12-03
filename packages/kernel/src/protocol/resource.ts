/**
 * `JWT-16`: what a `resource` value resolves to. The value must be the same
 * URI as one listed audience (`sameResource`, `identity/resources.ts`): a
 * trailing `/` on an empty path is the same URI. The app row is then
 * read by the exact `(name, primary audience)` pair, never by audience alone,
 * which is ambiguous once a client row shares a resource's audience. The token
 * is minted for the requested audience, not the row's, so an app's `/mcp`
 * resource yields `aud` = the `/mcp` URI while its grants stay the app's.
 *
 * `assertMayTarget` decides which caller may be minted which audience: an
 * approved connector only its own agent surface, everyone else only primary
 * resources.
 */

import type { ClientRow, ClientStore } from "../db/identity/protocol.js";
import { connectorDefinitionByName } from "../identity/connector.js";
import { resourceByName, resourceForAudience, sameResource } from "../identity/resources.js";
import { OAuthError } from "./oauth.js";

export interface ResolvedResource {
  /** The app row whose name keys the grants. */
  app: ClientRow;
  /** The exact audience the token is minted for. */
  audience: string;
}

/** `undefined` when the value names no known resource; the caller words the refusal. */
export async function resolveResource(
  clients: Pick<ClientStore, "findByNameAndAudience">,
  resource: string | undefined,
): Promise<ResolvedResource | undefined> {
  if (resource === undefined || resource === "") return undefined;
  const definition = resourceForAudience(resource);
  if (definition === undefined) return undefined;
  const primary = resourceByName(definition.name);
  if (primary === undefined) return undefined;
  const app = await clients.findByNameAndAudience(primary.name, primary.audience);
  return app === undefined ? undefined : { app, audience: definition.audience };
}

/**
 * Who may be minted which audience, both ways:
 *
 * - An approved connector (`identity/connector.ts`) targets only the one
 *   resource its definition names, such as an app's `/mcp`.
 * - A client known by its metadata document targets only the audiences of
 *   the allowlist entries that admit it, one per app
 *   (`protocol/client-metadata.ts`); its row read without the document
 *   targets nothing.
 * - Every other caller — an ordinary client, an agent row with no connector
 *   definition, a service principal (no client row) — targets only an app's
 *   primary resource. So only an approved connector can obtain a token whose
 *   `aud` is a non-primary resource such as `/mcp`.
 *
 * Checked wherever a token is minted: authorize, code redemption, refresh,
 * client credentials and token exchange.
 */
export function assertMayTarget(
  client: (ClientRow & { metadata?: { entries: readonly { audience: string }[] } }) | undefined,
  audience: string,
): void {
  if (client?.metadata !== undefined || client?.kind === "metadata") {
    const entries = client.metadata?.entries ?? [];
    if (!entries.some((entry) => sameResource(entry.audience, audience)) || resourceForAudience(audience) === undefined) {
      throw new OAuthError("invalid_target", "The client may not request a token for that resource.");
    }
    return;
  }
  const definition = resourceForAudience(audience);
  const connector =
    client !== undefined && client.isAgentClient ? connectorDefinitionByName(client.name) : undefined;
  const allowed =
    definition !== undefined &&
    (connector !== undefined ? sameResource(connector.audience, audience) : definition.primary);
  if (!allowed) {
    throw new OAuthError("invalid_target", "The client may not request a token for that resource.");
  }
}
