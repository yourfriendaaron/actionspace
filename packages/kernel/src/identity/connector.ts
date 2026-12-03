/**
 * The approved agent connectors (`IDN-04`): the only clients whose enumerated
 * `service_principal` grant may carry a host-authority scope.
 * `is_agent_client` is set only by an audited registration path, which
 * consults this list; redirect URIs and grant scopes stay operator input.
 * A connector targets exactly one resource, the `(resource, audience)` pair
 * its definition names, and the kernel refuses it any other
 * (`protocol/resource.ts`). Its row carries its app's primary audience; it is a
 * client, never a resource, and nothing resolves a resource to it (resources
 * resolve by the exact `(name, audience)` pair). The list is the
 * composition's (`identity/policy.ts`).
 */

import { kernelIdentity } from "./policy.js";
import type { ConnectorDefinition } from "./policy.js";
import { resourceByName, resourceByPair } from "./resources.js";

export type { ConnectorDefinition } from "./policy.js";

/** The approved connectors in this environment. */
export function connectorDefinitions(): readonly ConnectorDefinition[] {
  return kernelIdentity().connectors();
}

export function connectorDefinitionByName(name: string): ConnectorDefinition | undefined {
  return connectorDefinitions().find((connector) => connector.name === name);
}

/**
 * The audience the connector's row carries: its app's primary one. A definition
 * naming no known resource pair is an invariant violation, not a refusal.
 */
export function connectorAudience(definition: ConnectorDefinition): string {
  if (resourceByPair(definition.resource, definition.audience) === undefined) {
    throw new Error(`connector ${definition.name} names no canonical resource`);
  }
  const resource = resourceByName(definition.resource);
  if (resource === undefined) {
    throw new Error(`connector ${definition.name} names no canonical resource`);
  }
  return resource.audience;
}
