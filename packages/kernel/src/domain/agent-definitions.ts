/**
 * The agent registry (as-fsy.3): an app registers each agent definition
 * version at deploy, keyed by the sha-256 of its canonical JSON. The version
 * is immutable once registered: a repeat of the same bytes, grant and
 * capability mappings is answered as already registered, and anything else
 * under the same hash or the same name and version is a conflict, never an
 * overwrite.
 *
 * The grant is the committed scope list a cloud agent running the version
 * holds (`IDN-11`), and nothing beyond it. It is refused when it names a
 * scope outside the vocabulary, a human-only scope, or any kernel scope: the
 * kernel's own authority (principals, grants, agents, envelopes) is out of
 * every agent's reach, so no capability an agent reaches creates, widens or
 * extends its own authority.
 */

import { Conflict, DomainError, boundsSchemaReadable, boundsSchemaSha256, canonicalize, sha256Hex } from "@yourfriendaaron/capability";
import type { AgentDefinition } from "@yourfriendaaron/capability";
import { kernelIdentity } from "../identity/policy.js";
import { KERNEL_APP } from "../identity/scopes.js";
import type { AgentCapabilityMapping, AgentDefinitionRow, AgentStore, MandateBoundsMap } from "../db/agents/store.js";

export type { AgentCapabilityMapping, AgentDefinitionRow, AgentStore, MandateBoundsMap } from "../db/agents/store.js";
export { createAgentStore } from "../db/agents/store.js";

/** Hex sha-256 of the definition's canonical JSON (`canonical.ts`). */
export async function agentDefinitionHash(definition: AgentDefinition): Promise<string> {
  return sha256Hex(canonicalize(definition));
}

/**
 * The grant's scopes an agent may never hold; empty when the grant is fit to
 * commit. Beyond what no machine holds, an agent holds no kernel scope at all.
 */
export function refusedAgentGrantScopes(scopes: readonly string[]): string[] {
  const { machineMayHold } = kernelIdentity();
  return scopes.filter((scope) => !machineMayHold(scope) || scope.startsWith(`${KERNEL_APP}:`));
}

export interface RegisterAgentDefinitionInput {
  definition: AgentDefinition;
  grant: readonly string[];
  capabilityMappings: readonly AgentCapabilityMapping[];
  /** Each mandatable capability's bounds JSON Schema, by qualified name; absent, none. */
  mandateBounds?: Readonly<Record<string, Record<string, unknown>>>;
  /** The registering service's bound app (`kernel.service_app_binding`). */
  callerApp: string;
  registeredBy: string;
  now: Date;
}

export interface RegisterAgentDefinitionOutcome {
  hash: string;
  outcome: "registered" | "already_registered";
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** The mappings in canonical order, each narrowing sorted, so a set presented in another order is the same set. */
function sameMappings(a: readonly AgentCapabilityMapping[], b: readonly AgentCapabilityMapping[]): boolean {
  const keyOf = (mapping: AgentCapabilityMapping): string => `${mapping.from}->${[...mapping.to].sort().join(",")}`;
  const left = [...new Set(a.map(keyOf))].sort();
  const right = [...new Set(b.map(keyOf))].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * The bounds map as stored: each schema with the SHA-256 of its JCS bytes,
 * which a mandate entry pins (`IDN-15`). A key outside the definition's
 * offered capabilities, or a schema the kernel cannot read, is refused.
 */
async function storedBounds(
  definition: AgentDefinition,
  bounds: Readonly<Record<string, Record<string, unknown>>> | undefined,
): Promise<MandateBoundsMap | undefined> {
  if (bounds === undefined) return undefined;
  const offered = new Set(definition.offered_capabilities);
  const refused = Object.entries(bounds)
    .filter(([name, schema]) => !offered.has(name) || !boundsSchemaReadable(schema))
    .map(([name]) => name);
  if (refused.length > 0) {
    throw new DomainError({
      code: "invalid_input",
      status: 422,
      detail: `Each mandate bounds schema is a JSON Schema for a capability the definition offers: ${refused.sort().join(", ")}`,
    });
  }
  const stored: MandateBoundsMap = {};
  for (const name of Object.keys(bounds).sort()) {
    const schema = bounds[name] as Record<string, unknown>;
    stored[name] = { schema, sha256: await boundsSchemaSha256(schema) };
  }
  return stored;
}

/** The same bounds, compared by their pinned hashes. */
function sameBounds(a: MandateBoundsMap | undefined, b: MandateBoundsMap | undefined): boolean {
  const pins = (map: MandateBoundsMap | undefined) =>
    Object.entries(map ?? {})
      .map(([name, entry]) => `${name}=${entry.sha256}`)
      .sort()
      .join(",");
  return pins(a) === pins(b);
}

export async function registerAgentDefinition(
  store: AgentStore,
  input: RegisterAgentDefinitionInput,
): Promise<RegisterAgentDefinitionOutcome> {
  if (input.definition.app !== input.callerApp) {
    throw new DomainError({
      code: "forbidden",
      detail: "An app registers only its own agent definitions: the definition names another app.",
    });
  }
  const refused = refusedAgentGrantScopes(input.grant);
  if (refused.length > 0) {
    throw new DomainError({
      code: "invalid_input",
      status: 422,
      detail: `An agent's grant holds vocabulary scopes outside the kernel's, never a human-only one: ${refused.join(", ")}`,
    });
  }
  // `AUTHZ-15c`: own-account capabilities are a subset of what the definition offers.
  const own = input.definition.own_account_capabilities;
  if (own !== undefined) {
    const offered = new Set(input.definition.offered_capabilities);
    const outside = [...new Set(own.filter((name) => !offered.has(name)))].sort();
    if (outside.length > 0) {
      throw new DomainError({
        code: "invalid_input",
        status: 422,
        detail: `Each own-account capability is one the definition offers: ${outside.join(", ")}`,
      });
    }
  }
  const hash = await agentDefinitionHash(input.definition);
  const mandateBounds = await storedBounds(input.definition, input.mandateBounds);
  const row: AgentDefinitionRow = {
    hash,
    app: input.definition.app,
    name: input.definition.name,
    version: input.definition.version,
    definition: input.definition,
    grantScopes: [...new Set(input.grant)],
    capabilityMappings: input.capabilityMappings.map((mapping) => ({ from: mapping.from, to: [...mapping.to] })),
    ...(mandateBounds === undefined ? {} : { mandateBounds }),
    registeredBy: input.registeredBy,
    registeredAt: input.now,
  };
  if (await store.insertDefinition(row)) return { hash, outcome: "registered" };

  const existing = await store.findDefinition(hash);
  if (
    existing !== undefined &&
    existing.app === row.app &&
    sameList(existing.grantScopes, row.grantScopes) &&
    sameMappings(existing.capabilityMappings, row.capabilityMappings) &&
    sameBounds(existing.mandateBounds, row.mandateBounds)
  ) {
    return { hash, outcome: "already_registered" };
  }
  throw new Conflict(
    "agent_definition_registered",
    existing === undefined
      ? "This app already registered another definition under the same name and version; a version is never replaced."
      : "This definition is registered with another grant, capability mappings or mandate bounds; a version's are never changed.",
  );
}
