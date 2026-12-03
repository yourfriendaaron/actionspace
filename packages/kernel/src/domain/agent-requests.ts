/**
 * Request records (as-fsy.4): the founding of an on-request agent task. The
 * requester's own session creates one naming a cloud agent, the capability
 * set as qualified `<app>.<capability>` names, the declared read set and an
 * end date, and the kernel mints the authority envelope from it in the same
 * unit. Each only narrows:
 *
 * - the set is inside the definition's offered capabilities, and the read set
 *   inside its declared read set (resource types and data classes, never
 *   record lists);
 * - the end date is in the future and at most `AGENT_REQUEST_MAX_DAYS` away;
 *   the envelope expires with it;
 * - the agent is active and its definition's app is the request's.
 *
 * The request snapshots the roles it relies on: the requester's roles, in the
 * apps the set names, that grant a scope of the agent's grant. Actions are the
 * agent's grant intersected with the requester's, so these are the roles
 * whose loss demotes the requester (CONTRACT-NOTES 2); a request that relies
 * on none would grant nothing and is refused.
 */

import { DomainError, NotFound } from "@yourfriendaaron/capability";
import type { DeclaredReadSet } from "@yourfriendaaron/capability";
import { prefixedId } from "../id/ulid.js";
import { KERNEL_AGENT_NAMES } from "../identity/agent-names.js";
import type { AgentEnvelopeRow, AgentRequestRow, AgentStore } from "../db/agents/store.js";
import type { GrantStore } from "../db/identity/grants.js";

export type { AgentEnvelopeRow, AgentRequestRow } from "../db/agents/store.js";

/** The longest a request record and its envelope live: the agent client's idle bound (`JWT-05`). */
export const AGENT_REQUEST_MAX_DAYS = 30;

/** The app a qualified `<app>.<capability>` name belongs to. */
export function appOf(qualified: string): string {
  const dot = qualified.indexOf(".");
  return dot <= 0 ? "" : qualified.slice(0, dot);
}

/** The apps a capability set names, sorted. */
export function appsOf(capabilities: readonly string[]): string[] {
  return [...new Set(capabilities.map(appOf))].filter((app) => app !== "").sort();
}

function invalid(detail: string): DomainError {
  return new DomainError({ code: "invalid_input", status: 422, detail });
}

/** The requester's roles in `apps` that grant any scope of `grant`, sorted. */
export async function rolesReliedOn(
  grants: GrantStore,
  requesterSub: string,
  apps: readonly string[],
  grant: readonly string[],
): Promise<string[]> {
  const granting = new Set(grant);
  const roles = new Map((await grants.listRoles()).map((role) => [role.id, role]));
  const held = (await grants.listGrantsForSubject(requesterSub)).filter((row) => apps.includes(row.appName));
  const relied = held.filter((row) => (roles.get(row.roleId)?.defaultScopes ?? []).some((scope) => granting.has(scope)));
  return [...new Set(relied.map((row) => row.roleName))].sort();
}

export interface CreateAgentRequestInput {
  agentId: string;
  requesterSub: string;
  capabilities: readonly string[];
  readSet: DeclaredReadSet;
  endsAt: Date;
  now: Date;
}

export async function createAgentRequest(
  stores: { agents: AgentStore; grants: GrantStore },
  input: CreateAgentRequestInput,
): Promise<{ request: AgentRequestRow; envelope: AgentEnvelopeRow }> {
  const agent = await stores.agents.findAgent(input.agentId);
  if (agent === undefined || agent.lifecycle !== "active") {
    // A draft or retired agent takes no request; its existence is not disclosed either way.
    throw new NotFound("kernel.cloud_agent", input.agentId);
  }
  const definition = await stores.agents.findDefinition(agent.definitionHash);
  if (definition === undefined) throw new NotFound("kernel.agent_definition", agent.definitionHash);

  const offered = new Set(definition.definition.offered_capabilities);
  const outside = input.capabilities.filter((name) => !offered.has(name));
  if (outside.length > 0) throw invalid(`The capability set names what the agent does not offer: ${outside.join(", ")}`);

  const declared = definition.definition.read_set;
  const types = input.readSet.resource_types.filter((type) => !declared.resource_types.includes(type));
  const classes = input.readSet.data_classes.filter((cls) => !declared.data_classes.includes(cls));
  if (types.length > 0 || classes.length > 0) {
    throw invalid(`The read set reaches past the agent's declared read set: ${[...types, ...classes].join(", ")}`);
  }

  const latest = input.now.getTime() + AGENT_REQUEST_MAX_DAYS * 24 * 60 * 60 * 1000;
  if (input.endsAt.getTime() <= input.now.getTime() || input.endsAt.getTime() > latest) {
    throw invalid(`A request ends after now and within ${String(AGENT_REQUEST_MAX_DAYS)} days.`);
  }

  const capabilities = [...new Set(input.capabilities)].sort();
  const requiredRoles = await rolesReliedOn(stores.grants, input.requesterSub, appsOf(capabilities), definition.grantScopes);
  if (requiredRoles.length === 0) {
    throw new DomainError({
      code: "forbidden",
      detail: "The requester holds no role that grants anything this agent's grant draws on, so the request would grant nothing.",
    });
  }

  const readSet: DeclaredReadSet = {
    resource_types: [...new Set(input.readSet.resource_types)].sort(),
    data_classes: [...new Set(input.readSet.data_classes)].sort(),
  };
  const request: AgentRequestRow = {
    id: prefixedId("arq", input.now.getTime()),
    agentId: agent.id,
    requesterSub: input.requesterSub,
    app: definition.app,
    capabilities,
    readSet,
    requiredRoles,
    endsAt: input.endsAt,
    createdAt: input.now,
    revokedAt: undefined,
  };
  await stores.agents.insertRequest(request);
  const envelope: AgentEnvelopeRow = {
    id: prefixedId("env", input.now.getTime()),
    agentId: agent.id,
    mode: "on_request",
    requestId: request.id,
    tenant: KERNEL_AGENT_NAMES.tenant,
    capabilities,
    readSet,
    expiresAt: input.endsAt,
    createdAt: input.now,
    revokedAt: undefined,
    revokedReason: undefined,
  };
  await stores.agents.insertEnvelope(envelope);
  return { request, envelope };
}
