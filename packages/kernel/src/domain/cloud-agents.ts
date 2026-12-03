/**
 * Cloud agents as kernel principals (as-fsy.3).
 *
 * - **Creation** sets the agent's daily model budget in the agent ledger
 *   from its definition's limits, and pins one registered definition version, names a sponsor
 *   (required) and a maintainer (optional), both kernel users, and starts in
 *   `draft`. Its client credentials are a `service_principal` row with the
 *   agent's id, whose scopes are the definition's grant and nothing else
 *   (`IDN-11`); the secret is returned once and stored only as a scrypt hash
 *   and a keyed MAC (`SEC-05`).
 * - **Lifecycle** is `draft`, `active`, `retired`; retire is terminal. Every
 *   token path refuses an agent that is not `active`.
 * - **Pause** is a flag, not a lifecycle state, and revokes no token: the
 *   live checks at admission and dispatch read it, so it stops the next act.
 *   The sponsor, the maintainer or a kernel administrator may pause or
 *   resume.
 * - **A fleet** is many agents of one definition: created and activated in
 *   one batch of at most 100, all or nothing, and paused together by the
 *   definition's name, which ends each running envelope `paused_definition`.
 * - **The registry** lists every cloud agent with its people, lifecycle,
 *   pause, pinned version and spend today, for a kernel administrator, who
 *   may also pause every active agent at once. Each agent is resumed alone.
 * - **Sponsorship** never transfers authority. A kernel administrator records
 *   a sponsor's departure, which pauses the agent, and nominates a new
 *   sponsor; only the nominee accepts, which ends a pause the departure set.
 *
 * Each change is one conditional write, so a repeat answers its outcome and
 * changes nothing; the pipeline's row for the call audits it.
 */

import { randomBytes } from "node:crypto";
import { Conflict, DomainError, Forbidden, NotFound, agentLedgerWindow } from "@yourfriendaaron/capability";
import type { AgentSpendRow, AgentSpendTotal } from "./agent-ledger.js";
import { prefixedId } from "../id/ulid.js";
import { hashClientSecret } from "../protocol/oauth.js";
import type { ClientSecretMac } from "../protocol/client-secret-mac.js";
import type { AgentStore, CloudAgentRow } from "../db/agents/store.js";
import { KERNEL_ADMIN_ROLE, KERNEL_APP } from "../identity/scopes.js";
import type { ServicePrincipalRow } from "../db/identity/protocol.js";
import type { CloudAgentDirectory } from "./inbox.js";

export type { CloudAgentRow, PauseReason } from "../db/agents/store.js";

/** The people a lifecycle act is checked against; `admin` is a kernel administrator's manage scope. */
export interface AgentActor {
  sub: string;
  admin: boolean;
}

export interface CreateCloudAgentInput {
  definitionHash: string;
  name: string;
  sponsorSub: string;
  maintainerSub?: string;
  createdBy: string;
  now: Date;
}

export interface CreateCloudAgentOutcome {
  agent: CloudAgentRow;
  principal: ServicePrincipalRow;
  clientSecret: string;
}

/** Whether a subject is a kernel user (`IDN-08`): a sponsor and a maintainer are people. */
export type KnownUser = (subject: string) => Promise<boolean>;

/** Sets a cloud agent's model budget per UTC day in the agent ledger (`CAP-18`, as-fsy.5). */
export type SetModelBudget = (input: { agent_sub: string; currency: string; per_day_micro: number; now: Date }) => Promise<void>;

/** The currency an agent's daily model budget is set in: its definition states micro-units of it. */
export const AGENT_MODEL_BUDGET_CURRENCY = "USD";

export async function createCloudAgent(
  stores: { agents: AgentStore; isUser: KnownUser; setModelBudget: SetModelBudget },
  mac: ClientSecretMac,
  input: CreateCloudAgentInput,
): Promise<CreateCloudAgentOutcome> {
  const definition = await stores.agents.findDefinition(input.definitionHash);
  if (definition === undefined) throw new NotFound("kernel.agent_definition", input.definitionHash);
  for (const person of [input.sponsorSub, ...(input.maintainerSub === undefined ? [] : [input.maintainerSub])]) {
    if (!(await stores.isUser(person))) {
      throw new DomainError({
        code: "invalid_input",
        status: 422,
        detail: "A sponsor and a maintainer are people the kernel knows.",
      });
    }
  }
  const id = prefixedId("agt", input.now.getTime());
  const agent: CloudAgentRow = {
    id,
    definitionHash: definition.hash,
    app: definition.app,
    name: input.name,
    sponsorSub: input.sponsorSub,
    maintainerSub: input.maintainerSub,
    nomineeSub: undefined,
    lifecycle: "draft",
    pausedAt: undefined,
    pauseReason: undefined,
    createdBy: input.createdBy,
    createdAt: input.now,
    activatedAt: undefined,
    retiredAt: undefined,
  };
  await stores.agents.insertAgent(agent);
  const clientSecret = randomBytes(32).toString("hex");
  const clientSecretHash = hashClientSecret(clientSecret);
  const principal = await stores.agents.createAgentPrincipal({
    id,
    name: input.name,
    clientSecretHash,
    clientSecretMac: mac.seal(clientSecret, clientSecretHash),
  });
  if (principal === undefined) {
    throw new Conflict("agent_principal_exists", "A principal already stands for this cloud agent's id.");
  }
  // Without a budget the ledger refuses every round, so the agent gets its definition's at birth.
  await stores.setModelBudget({
    agent_sub: id,
    currency: AGENT_MODEL_BUDGET_CURRENCY,
    per_day_micro: definition.definition.limits.model_budget_per_day_micro,
    now: input.now,
  });
  return { agent, principal, clientSecret };
}

/** One agent of a batch create: the definition is the batch's. */
export interface FleetAgentInput {
  name: string;
  sponsorSub: string;
  maintainerSub?: string;
}

/**
 * A fleet's create (`IDN-13`, `CAP-25`): every agent of one definition, in
 * order, each with its secret once. All or nothing: the definition and every
 * named person are checked before the first write, and the invocation's unit
 * rolls back every agent when a later one fails.
 */
export async function createCloudAgents(
  stores: { agents: AgentStore; isUser: KnownUser; setModelBudget: SetModelBudget },
  mac: ClientSecretMac,
  input: { definitionHash: string; agents: readonly FleetAgentInput[]; createdBy: string; now: Date },
): Promise<CreateCloudAgentOutcome[]> {
  if ((await stores.agents.findDefinition(input.definitionHash)) === undefined) {
    throw new NotFound("kernel.agent_definition", input.definitionHash);
  }
  const people = new Set(input.agents.flatMap((agent) => [agent.sponsorSub, ...(agent.maintainerSub === undefined ? [] : [agent.maintainerSub])]));
  for (const person of people) {
    if (!(await stores.isUser(person))) {
      throw new DomainError({ code: "invalid_input", status: 422, detail: "A sponsor and a maintainer are people the kernel knows." });
    }
  }
  const created: CreateCloudAgentOutcome[] = [];
  for (const agent of input.agents) {
    created.push(
      await createCloudAgent(stores, mac, {
        definitionHash: input.definitionHash,
        name: agent.name,
        sponsorSub: agent.sponsorSub,
        ...(agent.maintainerSub === undefined ? {} : { maintainerSub: agent.maintainerSub }),
        createdBy: input.createdBy,
        now: input.now,
      }),
    );
  }
  return created;
}

/** A fleet's activate: every agent known and none retired before the first moves, then each in order. */
export async function activateCloudAgents(
  store: AgentStore,
  input: { ids: readonly string[]; now: Date },
): Promise<{ agent: CloudAgentRow; outcome: "activated" | "already_active" }[]> {
  for (const id of input.ids) {
    if ((await requireAgent(store, id)).lifecycle === "retired") throw retiredConflict();
  }
  const outcomes: { agent: CloudAgentRow; outcome: "activated" | "already_active" }[] = [];
  for (const id of input.ids) outcomes.push(await activateCloudAgent(store, { id, now: input.now }));
  return outcomes;
}

/** One agent's answer to a pause by definition. */
export interface DefinitionPauseOutcome {
  agent: CloudAgentRow;
  outcome: "paused" | "already_paused";
  /** The envelopes the pause ended `paused_definition`. */
  envelopesRevoked: number;
}

/**
 * `pause_cloud_agent` by `app` and `definition_name` (`IDN-13`): every agent
 * of that app active now that runs any version of the definition is
 * paused, and each running
 * envelope it holds ends `paused_definition`, so its next act stops; its
 * mitigation envelopes stand through the pause (`CAP-31c`). A
 * kernel administrator calls it, or a sponsor or maintainer of every one of
 * them; anyone else is refused. An agent created or activated later is not
 * paused, and nothing resumes by definition.
 */
export async function pauseCloudAgentsOfDefinition(
  store: AgentStore,
  input: { app: string; definitionName: string; actor: AgentActor; now: Date },
): Promise<DefinitionPauseOutcome[]> {
  const fleet = await store.activeAgentsOfDefinition(input.app, input.definitionName);
  if (!input.actor.admin && fleet.some((agent) => agent.sponsorSub !== input.actor.sub && agent.maintainerSub !== input.actor.sub)) {
    throw new Forbidden("business_rule", "Only a kernel administrator, or a sponsor or maintainer of every active agent of the definition, pauses it.");
  }
  const outcomes: DefinitionPauseOutcome[] = [];
  for (const agent of fleet) {
    const changed = await store.pause(agent.id, input.now);
    const envelopesRevoked = await store.revokeAgentEnvelopes(agent.id, "paused_definition", input.now);
    outcomes.push({
      agent: changed ?? (await requireAgent(store, agent.id)),
      outcome: changed === undefined ? "already_paused" : "paused",
      envelopesRevoked,
    });
  }
  return outcomes;
}

/** One cloud agent as the registry lists it (`list_cloud_agents`). */
export interface RegistryAgent {
  agent: CloudAgentRow;
  version: string;
  /** Settled spend on the current UTC day, per currency. */
  spendToday: AgentSpendTotal[];
}

/** Settled spend per cloud agent over `[from, to)`: the agent ledger's spend read (`read_agent_spend`). */
export type ReadAgentSpend = (input: { from: Date; to: Date }) => Promise<AgentSpendRow[]>;

/**
 * Every cloud agent, in id order, with its spend on `now`'s UTC day from the
 * same read `read_agent_spend` answers, so the two never disagree.
 */
export async function listCloudAgents(stores: { agents: AgentStore; spend: ReadAgentSpend }, input: { now: Date }): Promise<RegistryAgent[]> {
  const day = agentLedgerWindow("utc_day", input.now);
  // One unit's client runs one query at a time: awaited in turn, never together.
  const listed = await stores.agents.listAgents();
  const spent = await stores.spend({ from: new Date(`${day.start}T00:00:00Z`), to: day.end });
  const spend = new Map(spent.map((row) => [row.agent_id, row.totals]));
  return listed.map(({ agent, version }) => ({ agent, version, spendToday: spend.get(agent.id) ?? [] }));
}

/**
 * `pause_all_cloud_agents` (`IDN-13`): every active agent not already paused
 * is paused in one statement, so its next act stops; an agent paused already
 * keeps its pause and reason. Like a person's pause, it revokes no token and
 * ends no envelope: admission and dispatch read the flag. Each is resumed
 * alone (`resume_cloud_agent`). Answers the agents it paused, in id order.
 */
export async function pauseAllCloudAgents(store: AgentStore, input: { now: Date }): Promise<CloudAgentRow[]> {
  return store.pauseAllActive(input.now);
}

async function requireAgent(store: AgentStore, id: string): Promise<CloudAgentRow> {
  const agent = await store.findAgent(id);
  if (agent === undefined) throw new NotFound("kernel.cloud_agent", id);
  return agent;
}

const retiredConflict = () => new Conflict("cloud_agent_retired", "The cloud agent is retired, and retire is terminal.");

/**
 * Sponsor, maintainer or administrator. Anyone else is answered as if the
 * agent did not exist (`AUTHZ-04`): an agent's people are not disclosed.
 */
function requirePerson(agent: CloudAgentRow, actor: AgentActor): void {
  if (actor.admin) return;
  if (actor.sub === agent.sponsorSub || actor.sub === agent.maintainerSub) return;
  throw new NotFound("kernel.cloud_agent", agent.id);
}

export async function activateCloudAgent(
  store: AgentStore,
  input: { id: string; now: Date },
): Promise<{ agent: CloudAgentRow; outcome: "activated" | "already_active" }> {
  const changed = await store.activate(input.id, input.now);
  if (changed !== undefined) return { agent: changed, outcome: "activated" };
  const agent = await requireAgent(store, input.id);
  if (agent.lifecycle === "retired") throw retiredConflict();
  return { agent, outcome: "already_active" };
}

export async function retireCloudAgent(
  store: AgentStore,
  input: { id: string; now: Date },
): Promise<{ agent: CloudAgentRow; outcome: "retired" | "already_retired" }> {
  const changed = await store.retire(input.id, input.now);
  if (changed !== undefined) return { agent: changed, outcome: "retired" };
  return { agent: await requireAgent(store, input.id), outcome: "already_retired" };
}

export async function pauseCloudAgent(
  store: AgentStore,
  input: { id: string; actor: AgentActor; now: Date },
): Promise<{ agent: CloudAgentRow; outcome: "paused" | "already_paused" }> {
  requirePerson(await requireAgent(store, input.id), input.actor);
  const changed = await store.pause(input.id, input.now);
  if (changed !== undefined) return { agent: changed, outcome: "paused" };
  const agent = await requireAgent(store, input.id);
  if (agent.lifecycle === "retired") throw retiredConflict();
  return { agent, outcome: "already_paused" };
}

export async function resumeCloudAgent(
  store: AgentStore,
  input: { id: string; actor: AgentActor },
): Promise<{ agent: CloudAgentRow; outcome: "resumed" | "not_paused" }> {
  const before = await requireAgent(store, input.id);
  requirePerson(before, input.actor);
  if (before.sponsorSub === undefined) {
    throw new Conflict(
      "cloud_agent_unsponsored",
      "The cloud agent is paused until a nominated sponsor accepts; resume does not end that pause.",
    );
  }
  const changed = await store.resume(input.id);
  if (changed !== undefined) return { agent: changed, outcome: "resumed" };
  return { agent: await requireAgent(store, input.id), outcome: "not_paused" };
}

export async function nominateAgentSponsor(
  stores: { agents: AgentStore; isUser: KnownUser },
  input: { id: string; nomineeSub: string },
): Promise<{ agent: CloudAgentRow }> {
  if (!(await stores.isUser(input.nomineeSub))) {
    throw new DomainError({ code: "invalid_input", status: 422, detail: "A nominee is a person the kernel knows." });
  }
  const changed = await stores.agents.nominate(input.id, input.nomineeSub);
  if (changed !== undefined) return { agent: changed };
  await requireAgent(stores.agents, input.id);
  throw retiredConflict();
}

export async function removeAgentSponsor(
  store: AgentStore,
  input: { id: string; now: Date },
): Promise<{ agent: CloudAgentRow; outcome: "removed" | "already_unsponsored" }> {
  const changed = await store.removeSponsor(input.id, input.now);
  if (changed !== undefined) return { agent: changed, outcome: "removed" };
  const agent = await requireAgent(store, input.id);
  if (agent.lifecycle === "retired") throw retiredConflict();
  return { agent, outcome: "already_unsponsored" };
}

/** Only the nominee accepts; anyone else is answered as if nothing were nominated. */
export async function acceptAgentSponsorship(
  store: AgentStore,
  input: { id: string; actorSub: string },
): Promise<{ agent: CloudAgentRow }> {
  const changed = await store.acceptSponsorship(input.id, input.actorSub);
  if (changed !== undefined) return { agent: changed };
  throw new NotFound("kernel.agent_sponsorship", input.id);
}

/**
 * The inbox's view of the agent registry (as-fsy.6): a confirmer is never a
 * cloud agent, and a lapsed act's handoff falls back to the agent's sponsor.
 * An `agt_` subject is an agent whether or not its row is found, so a
 * confirmer check never passes one the registry cannot read. `kernelAdmin`,
 * when given, is an own-account or mitigation handoff's last fallback
 * (`CAP-30f`).
 */
export function createCloudAgentDirectory(
  store: Pick<AgentStore, "findAgent" | "hasRequestFrom">,
  options: { kernelAdmin?: () => Promise<string | undefined> } = {},
): CloudAgentDirectory {
  return {
    requestedBy: (agentSub, requesterSub, at) => store.hasRequestFrom(agentSub, requesterSub, at),
    isCloudAgent: async (sub) => sub.startsWith("agt_") || (await store.findAgent(sub)) !== undefined,
    sponsorOf: async (agentSub) => (await store.findAgent(agentSub))?.sponsorSub,
    ...(options.kernelAdmin === undefined ? {} : { kernelAdmin: options.kernelAdmin }),
  };
}

/**
 * The first kernel admin by subject among the people the kernel holds: the
 * holders of the administrator role on the kernel app, by live grant row.
 */
export async function firstKernelAdmin(client: { query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }> }): Promise<string | undefined> {
  const { rows } = await client.query(
    `SELECT uar.user_subject
       FROM kernel.user_app_role uar
       JOIN kernel.role r ON r.id = uar.role_id
       JOIN kernel.app a ON a.id = r.app_id
       JOIN kernel.kernel_user u ON u.subject = uar.user_subject
      WHERE a.name = $1 AND r.name = $2
      ORDER BY uar.user_subject
      LIMIT 1`,
    [KERNEL_APP, KERNEL_ADMIN_ROLE],
  );
  const subject = rows[0]?.["user_subject"];
  return typeof subject === "string" ? subject : undefined;
}
