// SECURITY: opens and answers a cloud agent's authority envelope in every mode; a wrong answer admits an agent beyond what its requester, grantor or own account allows, `contracts/security.md` "Security-sensitive paths".
/**
 * Authority envelopes (as-fsy.4, as-8wp.5, `IDN-14`, `AUTHZ-15`): the kernel
 * record every cloud agent call carries by id, read fresh on every admission
 * and every dispatch check. Each is founded in one mode for its life:
 *
 * - **On request** on a request record (`IDN-14b`), which a requester's
 *   session creates (`agent-requests.ts`); the accountable person is the
 *   requester.
 * - **Mandated** on a mandate (`IDN-14c`): `openMandatedEnvelope` opens one
 *   for one covered agent and one agent task on its app's request, expiring
 *   at `not_after`, with the mandate's covered capabilities intersected with
 *   the definition's offer and the mandate's read set. The accountable person
 *   is the grantor, and `required_roles` the roles the mandate relied on.
 * - **Own account** on the agent alone (`IDN-14d`): `openOwnAccountEnvelope`
 *   opens one with the definition's `own_account_capabilities`, expiring at
 *   its wall-clock limit. The accountable person is the agent's sponsor.
 * - **Mitigation** (`CAP-31c`): `openMitigationEnvelope` opens a mandated
 *   envelope for one act's recorded mitigation once its mandate ended or its
 *   agent was paused, limited to the mitigation acts and the act's target,
 *   standing through the pause and the mandate's end.
 * - **A worker task's** (`IDN-14e`) from its orchestrator's:
 *   `openWorkerEnvelope` keeps the mode and founding record, narrows every
 *   other field, and the worker's stands only while the orchestrator's does.
 *
 * An envelope is active while it is unrevoked and unexpired, its founding
 * record stands (an unrevoked request; an active mandate that has begun and
 * covers the agent, or the active replacement of one), its agent is
 * `active`, and the agent's principal is neither suspended nor revoked.
 * Pause is reported, not folded into `active`: the live check decides what a
 * pause stops. A replaced mandate's envelope stays active under its
 * replacement only as far as the kernel can tell: comparing the bounds is
 * the app's (`CAP-31b`), which ends a wider one `replaced_wider`.
 *
 * Introspection answers an app's service principal for an envelope that
 * names its app, and the same inactive answer for any other envelope or an
 * unknown id, so it is no oracle for another app's agents.
 */

import { Conflict, DomainError, NotFound, WORKER_ENVELOPE_LIMITS, narrowWorkerEntries, narrowWorkerEnvelope } from "@yourfriendaaron/capability";
import type { CoveredEntry, DeclaredReadSet, EnvelopeIntrospection, MandateGrant, WorkerEntryAsk } from "@yourfriendaaron/capability";
import { prefixedId } from "../id/ulid.js";
import { KERNEL_AGENT_NAMES } from "../identity/agent-names.js";
import type { AgentEnvelopeRow, AgentRequestRow, AgentStore, CloudAgentRow, EnvelopeRevocation, WorkerEntryRow } from "../db/agents/store.js";
import type { MandateRow, MandateStore } from "../db/agents/mandates.js";
import type { GrantStore } from "../db/identity/grants.js";
import type { ServicePrincipalStore } from "../db/identity/protocol.js";
import { appsOf } from "./agent-requests.js";
import { effectiveState, mandateRowEnded, mandateRowStands } from "./mandates.js";
import { AGENT_MODEL_BUDGET_CURRENCY } from "./cloud-agents.js";

export interface EnvelopeStores {
  agents: AgentStore;
  principals: Pick<ServicePrincipalStore, "findById">;
  grants: Pick<GrantStore, "listRoleNamesForSubject">;
  /** Absent, a mandated envelope reads as unknown: it fails closed. */
  mandates?: Pick<MandateStore, "find" | "successorOf">;
}

/** The answer for an envelope the caller may not see or the kernel does not hold. */
export function inactiveIntrospection(envelopeId: string): EnvelopeIntrospection {
  return {
    active: false,
    envelope_id: envelopeId,
    agent_sub: "",
    mode: "on_request",
    request_id: "",
    requester_sub: "",
    authority_id: "",
    accountable_sub: "",
    accountable_roles: [],
    tenant: KERNEL_AGENT_NAMES.tenant,
    capabilities: [],
    read_set: { resource_types: [], data_classes: [] },
    exp: 0,
    paused: false,
    requester_roles: [],
    required_roles: [],
  };
}

/** An envelope with the rows its standing depends on. */
export interface EnvelopeState {
  envelope: AgentEnvelopeRow;
  agent: CloudAgentRow;
  /** On request: the request record. */
  request: AgentRequestRow | undefined;
  /** Mandated: the mandate it was opened on, its state as of the read. */
  mandate: MandateRow | undefined;
  /** Mandated, once replaced: the signed replacement at the chain's head, its state as of the read. */
  replacement: MandateRow | undefined;
  /** The app whose agent it is: the definition's. */
  app: string;
  /** What founds it: the request id, the mandate id, or the agent's own subject. */
  authorityId: string;
  /** The requester, the grantor, or the agent's sponsor. */
  accountableSub: string;
  /** The roles the founding record relied on; none in own account. */
  requiredRoles: readonly string[];
  active: boolean;
  /** A mitigation envelope (`CAP-31c`): the act's reservation and the mitigation authority it records. */
  mitigation?: EnvelopeMitigation;
}

/** What a mitigation envelope is limited to: one act's recorded mitigation acts on its original target. */
export interface EnvelopeMitigation {
  reservationId: string;
  capabilities: readonly string[];
  target: { resource_type: string; id: string } | undefined;
}

/** The mitigation a mandated envelope was opened for, when the store keeps mitigation envelopes and it is one. */
async function mitigationOf(stores: EnvelopeStores, envelopeId: string): Promise<EnvelopeMitigation | undefined> {
  const reservationId = await stores.agents.mitigationReservationOf?.(envelopeId);
  if (reservationId === undefined) return undefined;
  const reservation = await stores.agents.findActReservation?.(reservationId);
  if (reservation?.mitigation === undefined) return undefined;
  return { reservationId, capabilities: [...reservation.mitigation.capabilities], target: reservation.mitigation.target };
}

/** The longest replacement chain followed from one mandate: past it, the envelope reads as standing on nothing. */
const MAX_REPLACEMENTS = 64;

/** The head of a replaced mandate's chain: the last signed replacement, its state as of `now`. */
async function replacementOf(store: Pick<MandateStore, "successorOf">, mandate: MandateRow, now: Date): Promise<MandateRow | undefined> {
  let head: MandateRow | undefined;
  let id = mandate.id;
  for (let hop = 0; hop < MAX_REPLACEMENTS; hop += 1) {
    const next = await store.successorOf(id);
    if (next === undefined) return head;
    head = { ...next, state: effectiveState(next, now) };
    if (head.state !== "replaced") return head;
    id = next.id;
  }
  return undefined;
}

/**
 * The mandate a mandated envelope runs under at `now`: its own until it ends,
 * else its replacement's until that ends (`mandateRowEnded`, which reads
 * `not_after` itself rather than trusting an upstream state). One not yet
 * begun governs but does not stand: `mandateRowStands` decides that.
 */
export function governingMandate(state: Pick<EnvelopeState, "mandate" | "replacement">, now: Date): MandateRow | undefined {
  if (state.mandate !== undefined && !mandateRowEnded(state.mandate, now)) return state.mandate;
  if (state.mandate?.state === "replaced" && state.replacement !== undefined && !mandateRowEnded(state.replacement, now)) return state.replacement;
  return undefined;
}

/**
 * The envelope and whether it stands now; `undefined` for an unknown id or a
 * founding record the kernel cannot read. A worker's stands only while its
 * orchestrator's does (`IDN-14e`): revoking, pausing or ending the
 * orchestrator's ends its workers' at the same read.
 */
export async function readEnvelope(stores: EnvelopeStores, envelopeId: string, now: Date): Promise<EnvelopeState | undefined> {
  const state = await readEnvelopeAlone(stores, envelopeId, now);
  const parentId = state?.envelope.parentEnvelopeId;
  if (state === undefined || parentId === undefined) return state;
  const parent = await readEnvelopeAlone(stores, parentId, now);
  return { ...state, active: state.active && parent !== undefined && parent.active };
}

/** One envelope's own standing, its orchestrator's not read. */
async function readEnvelopeAlone(stores: EnvelopeStores, envelopeId: string, now: Date): Promise<EnvelopeState | undefined> {
  const envelope = await stores.agents.findEnvelope(envelopeId);
  if (envelope === undefined) return undefined;
  const agent = await stores.agents.findAgent(envelope.agentId);
  if (agent === undefined) return undefined;
  const principal = await stores.principals.findById(agent.id);
  const envelopeStands =
    envelope.revokedAt === undefined &&
    envelope.expiresAt.getTime() > now.getTime() &&
    agent.lifecycle === "active" &&
    principal !== undefined &&
    principal.revokedAt === undefined &&
    principal.suspendedAt === undefined;
  const base = { envelope, agent, app: agent.app, request: undefined, mandate: undefined, replacement: undefined };

  if (envelope.mode === "on_request") {
    const request = envelope.requestId === undefined ? undefined : await stores.agents.findRequest(envelope.requestId);
    if (request === undefined) return undefined;
    return {
      ...base,
      request,
      authorityId: request.id,
      accountableSub: request.requesterSub,
      requiredRoles: request.requiredRoles,
      active: envelopeStands && request.revokedAt === undefined,
    };
  }
  if (envelope.mode === "mandated") {
    if (stores.mandates === undefined || envelope.mandateId === undefined) return undefined;
    const row = await stores.mandates.find(envelope.mandateId);
    if (row === undefined) return undefined;
    const mandate = { ...row, state: effectiveState(row, now) };
    const replacement = mandate.state === "replaced" ? await replacementOf(stores.mandates, mandate, now) : undefined;
    const governing = governingMandate({ mandate, replacement }, now);
    const standing = governing !== undefined && mandateRowStands(governing, now) && governing.agentIds.includes(agent.id);
    // `CAP-31c`: a mitigation envelope stands through its mandate's end; its own expiry and revocation still end it.
    const mitigation = await mitigationOf(stores, envelope.id);
    return {
      ...base,
      mandate,
      replacement,
      authorityId: mandate.id,
      accountableSub: mandate.grantorSub,
      requiredRoles: (governing ?? mandate).requiredRoles ?? [],
      active: envelopeStands && (standing || (mitigation !== undefined && mandate.agentIds.includes(agent.id))),
      ...(mitigation === undefined ? {} : { mitigation }),
    };
  }
  // Own account: the agent alone; its sponsor answers for it, and a departed sponsor pauses it.
  return {
    ...base,
    authorityId: agent.id,
    accountableSub: agent.sponsorSub ?? "",
    requiredRoles: [],
    active: envelopeStands && agent.sponsorSub !== undefined,
  };
}

/** The roles the accountable person holds now, in every app the envelope names, sorted; none in own account. */
async function accountableRoles(stores: EnvelopeStores, state: EnvelopeState): Promise<string[]> {
  if (state.envelope.mode === "own_account" || state.accountableSub === "") return [];
  const apps = [...new Set([state.app, ...appsOf(state.envelope.capabilities)])];
  // One unit's client runs one query at a time: each app in turn.
  const names: string[][] = [];
  for (const app of apps) names.push(await stores.grants.listRoleNamesForSubject(state.accountableSub, app));
  return [...new Set(names.flat())].sort();
}

/** Whether an app is one an envelope names: its agent's app or an app of its capability set. */
export function envelopeNamesApp(state: Pick<EnvelopeState, "envelope" | "app">, app: string): boolean {
  return state.app === app || appsOf(state.envelope.capabilities).includes(app);
}

/** A mandate's entries for the capabilities an envelope carries, with the grant's releasable slots (`IDN-14c`). */
export function coveredEntries(grant: MandateGrant, capabilities: readonly string[]): CoveredEntry[] {
  const carried = new Set(capabilities);
  return grant.entries
    .filter((entry) => carried.has(entry.capability))
    .map((entry) => ({
      capability: entry.capability,
      bounds: structuredClone(entry.bounds),
      targets: entry.targets.map((target) => ({ ...target })),
      slots: grant.releasable_slots.map((slot) => ({ ...slot })),
      mitigation: [...entry.mitigation],
    }));
}

export async function introspectEnvelope(
  stores: EnvelopeStores,
  input: { envelopeId: string; callerApp: string; now: Date },
): Promise<EnvelopeIntrospection> {
  const state = await readEnvelope(stores, input.envelopeId, input.now);
  if (state === undefined || !envelopeNamesApp(state, input.callerApp)) return inactiveIntrospection(input.envelopeId);
  const roles = await accountableRoles(stores, state);
  const mandate = state.mandate;
  return {
    active: state.active,
    envelope_id: state.envelope.id,
    agent_sub: state.agent.id,
    mode: state.envelope.mode,
    // The slice-1 fields carry the same values; readers prefer the new (`IDN-14`).
    request_id: state.authorityId,
    requester_sub: state.accountableSub,
    authority_id: state.authorityId,
    accountable_sub: state.accountableSub,
    accountable_roles: roles,
    // The agent's people as the registry holds them now (`IDN-13`): none between a sponsor's departure and a nominee's acceptance.
    ...(state.agent.sponsorSub === undefined ? {} : { sponsor_sub: state.agent.sponsorSub }),
    ...(state.agent.maintainerSub === undefined ? {} : { maintainer_sub: state.agent.maintainerSub }),
    tenant: state.envelope.tenant,
    capabilities: [...state.envelope.capabilities],
    read_set: {
      resource_types: [...state.envelope.readSet.resource_types],
      data_classes: [...state.envelope.readSet.data_classes],
    },
    exp: Math.floor(state.envelope.expiresAt.getTime() / 1000),
    paused: state.agent.pausedAt !== undefined,
    requester_roles: roles,
    required_roles: [...state.requiredRoles],
    ...(state.mitigation === undefined
      ? {}
      : {
          mitigation: {
            reservation_id: state.mitigation.reservationId,
            capabilities: [...state.mitigation.capabilities],
            ...(state.mitigation.target === undefined ? {} : { target: { ...state.mitigation.target } }),
          },
        }),
    ...(mandate === undefined
      ? {}
      : {
          entries: await entriesOf(stores, state, mandate.grant),
          mandate: {
            id: mandate.id,
            state: mandate.state,
            not_before: Math.floor(mandate.notBefore.getTime() / 1000),
            not_after: Math.floor(mandate.notAfter.getTime() / 1000),
            // A mitigation envelope's authority is its mitigation alone (`CAP-31c`): no replacement's entries either.
            ...(state.replacement === undefined || state.mitigation !== undefined
              ? {}
              : {
                  replacement: {
                    id: state.replacement.id,
                    state: state.replacement.state,
                    // Every entry: one the envelope does not carry is what makes a replacement wider. A worker's keep its narrowed targets.
                    entries: await replacementEntriesOf(stores, state, state.replacement.grant),
                  },
                }),
          },
        }),
  };
}

/** Why an app or a person ends an envelope through `revoke_agent_envelope`. */
export type EnvelopeRevokeReason = Extract<EnvelopeRevocation, "take_over" | "revoked" | "replaced_wider">;

/**
 * Ends an envelope now: a human take-over, a revocation, or a replacement
 * wider than it. Its accountable person or an app it names may; anyone else
 * is answered as for an unknown envelope. A second revoke keeps the first stamp.
 */
export async function revokeEnvelope(
  stores: EnvelopeStores,
  input: {
    envelopeId: string;
    reason: EnvelopeRevokeReason;
    caller: { requesterSub: string } | { app: string };
    now: Date;
  },
): Promise<{ outcome: "revoked" | "already_revoked"; revokedAt: Date } | undefined> {
  const state = await readEnvelope(stores, input.envelopeId, input.now);
  if (state === undefined) return undefined;
  const allowed =
    "requesterSub" in input.caller
      ? input.caller.requesterSub === state.accountableSub && state.accountableSub !== ""
      : envelopeNamesApp(state, input.caller.app);
  if (!allowed) return undefined;
  const revoked = await stores.agents.revokeEnvelope(input.envelopeId, input.reason, input.now);
  // Its workers' end with it (`IDN-14e`); their reads already refuse them through the orchestrator's.
  for (const child of await stores.agents.childEnvelopes(input.envelopeId)) {
    await stores.agents.revokeEnvelope(child.id, input.reason, input.now);
  }
  if (revoked !== undefined) return { outcome: "revoked", revokedAt: revoked.revokedAt ?? input.now };
  return { outcome: "already_revoked", revokedAt: state.envelope.revokedAt ?? input.now };
}

/**
 * Whether an envelope stands now for this agent and reaches this app: what
 * the agent ledger asks before it books a round against the agent's buckets
 * (`CAP-18`, `IDN-14`), so no app reserves under another agent's envelope.
 */
export async function envelopeStandsFor(
  stores: EnvelopeStores,
  input: { envelopeId: string; agentSub: string; app: string; now: Date },
): Promise<boolean> {
  const state = await readEnvelope(stores, input.envelopeId, input.now);
  return state !== undefined && state.active && state.agent.id === input.agentSub && envelopeNamesApp(state, input.app);
}

function invalid(detail: string): DomainError {
  return new DomainError({ code: "invalid_input", status: 422, detail });
}

/** An active agent of the calling app, with its definition; any other is answered as unknown. */
async function callersAgent(stores: Pick<EnvelopeStores, "agents">, agentId: string, callerApp: string) {
  const agent = await stores.agents.findAgent(agentId);
  if (agent === undefined || agent.lifecycle !== "active" || agent.app !== callerApp) throw new NotFound("kernel.cloud_agent", agentId);
  const definition = await stores.agents.findDefinition(agent.definitionHash);
  if (definition === undefined) throw new NotFound("kernel.agent_definition", agent.definitionHash);
  return { agent, definition };
}

function intersectReadSet(declared: DeclaredReadSet, asked: DeclaredReadSet): DeclaredReadSet {
  return {
    resource_types: [...new Set(asked.resource_types.filter((type) => declared.resource_types.includes(type)))].sort(),
    data_classes: [...new Set(asked.data_classes.filter((cls) => declared.data_classes.includes(cls)))].sort(),
  };
}

export interface OpenEnvelopeInput {
  agentId: string;
  /** The agent task the envelope is for; one envelope per task. */
  taskId: string;
  /** The calling service's bound app, never the input's. */
  callerApp: string;
  now: Date;
}

/** Every mandate of `row`'s chain up to it: it and its predecessors, followed back at most `MAX_REPLACEMENTS` hops. */
async function chainMandateIds(store: Pick<MandateStore, "find">, row: MandateRow): Promise<string[]> {
  const ids = [row.id];
  let previous = row.predecessorId;
  for (let hop = 0; previous !== undefined && hop < MAX_REPLACEMENTS; hop += 1) {
    ids.push(previous);
    previous = (await store.find(previous))?.predecessorId;
  }
  return ids;
}

/**
 * `open_mandated_envelope` (`IDN-14c`, `AUTHZ-15b`): for one agent the
 * mandate covers, of the calling app, and one agent task. The mandate is
 * active (`conflict` otherwise; one before `not_before` opens, and admission
 * answers `503` until it begins); the agent active, the app's own and of the
 * mandate's definition. Its capabilities are the mandate's entries
 * intersected with the definition's offer; its read set the mandate's,
 * intersected with the definition's; it expires at its `task_limits` wall-clock
 * limit, no later than `not_after`. A chain already running
 * `max_concurrent_tasks`, or past `max_tasks_per_day` this UTC day, opens
 * none (`conflict`).
 */
export async function openMandatedEnvelope(
  stores: Pick<EnvelopeStores, "agents"> & { mandates: Pick<MandateStore, "find"> },
  input: OpenEnvelopeInput & { mandateId: string },
): Promise<AgentEnvelopeRow> {
  const row = await stores.mandates.find(input.mandateId);
  if (row === undefined) throw new NotFound("kernel.mandate", input.mandateId);
  const { agent, definition } = await callersAgent(stores, input.agentId, input.callerApp);
  // An agent the mandate does not cover learns nothing of it.
  if (!row.agentIds.includes(agent.id)) throw new NotFound("kernel.mandate", input.mandateId);
  if (effectiveState(row, input.now) !== "active") {
    throw new Conflict("mandate_not_active", "Only an active mandate founds an envelope; a draft, revoked, replaced or expired one founds none.");
  }
  if (row.definitionHash !== agent.definitionHash || !definition.definition.authority_modes.includes("mandated")) {
    throw new Conflict("definition_not_mandated", "The agent runs another definition than the mandate names, or one that does not run mandated.");
  }
  const offered = new Set(definition.definition.offered_capabilities);
  const capabilities = [...new Set(row.grant.entries.map((entry) => entry.capability).filter((name) => offered.has(name)))].sort();
  if (capabilities.length === 0) throw invalid("The mandate covers nothing the agent's definition offers.");
  // `task_limits`: counted over the chain, whose mandates share its usage (`IDN-15b`).
  const limits = row.grant.task_limits;
  const dayStart = new Date(Date.UTC(input.now.getUTCFullYear(), input.now.getUTCMonth(), input.now.getUTCDate()));
  const tasks = await stores.agents.lockMandatedTasks(row.chainId, await chainMandateIds(stores.mandates, row), { at: input.now, since: dayStart });
  if (tasks.running >= limits.max_concurrent_tasks) {
    throw new Conflict("mandate_task_limit", `The mandate runs at most ${String(limits.max_concurrent_tasks)} agent tasks at once.`);
  }
  if (tasks.opened >= limits.max_tasks_per_day) {
    throw new Conflict("mandate_task_limit", `The mandate starts at most ${String(limits.max_tasks_per_day)} agent tasks a UTC day.`);
  }
  const wallClockEnd = input.now.getTime() + limits.wall_clock_seconds * 1000;
  const envelope: AgentEnvelopeRow = {
    id: prefixedId("env", input.now.getTime()),
    agentId: agent.id,
    mode: "mandated",
    requestId: undefined,
    mandateId: row.id,
    tenant: KERNEL_AGENT_NAMES.tenant,
    capabilities,
    readSet: intersectReadSet(definition.definition.read_set, row.grant.read_set),
    // A task lasts its mandate's wall-clock limit, never past the mandate's end.
    expiresAt: wallClockEnd < row.notAfter.getTime() ? new Date(wallClockEnd) : row.notAfter,
    createdAt: input.now,
    revokedAt: undefined,
    revokedReason: undefined,
  };
  await stores.agents.insertEnvelope(envelope);
  return envelope;
}

/**
 * `open_own_account_envelope` (`IDN-14d`, `AUTHZ-15c`): for one active agent
 * of the calling app whose definition runs in its own account, and one
 * agent task. Its capabilities are the definition's
 * `own_account_capabilities`, its read set the definition's, and it expires
 * at the definition's wall-clock limit. Nothing of the definition's
 * confirmation policy, grants or mandates reaches it.
 */
export async function openOwnAccountEnvelope(
  stores: Pick<EnvelopeStores, "agents">,
  input: OpenEnvelopeInput,
): Promise<AgentEnvelopeRow> {
  const { agent, definition } = await callersAgent(stores, input.agentId, input.callerApp);
  const own = definition.definition.own_account_capabilities ?? [];
  if (!definition.definition.authority_modes.includes("own_account") || own.length === 0) {
    throw new Conflict("definition_not_own_account", "The agent's definition does not run in its own account.");
  }
  if (agent.sponsorSub === undefined) {
    throw new Conflict("agent_without_sponsor", "The agent has no sponsor to answer for its own account.");
  }
  const envelope: AgentEnvelopeRow = {
    id: prefixedId("env", input.now.getTime()),
    agentId: agent.id,
    mode: "own_account",
    requestId: undefined,
    tenant: KERNEL_AGENT_NAMES.tenant,
    capabilities: [...new Set(own)].sort(),
    readSet: {
      resource_types: [...definition.definition.read_set.resource_types],
      data_classes: [...definition.definition.read_set.data_classes],
    },
    expiresAt: new Date(input.now.getTime() + definition.definition.limits.wall_clock_seconds * 1000),
    createdAt: input.now,
    revokedAt: undefined,
    revokedReason: undefined,
  };
  await stores.agents.insertEnvelope(envelope);
  return envelope;
}

/** How long a mitigation envelope lives from its opening: one drain run's acts, with room for a retry. */
export const MITIGATION_ENVELOPE_SECONDS = 3600;

/**
 * Why a mitigation is due: every mandate of its act's chain has ended
 * (`mandateRowEnded`: revoked, expired or past `not_after`, the replacement at the
 * chain's head ended too), or its agent is paused.
 */
export function mitigationDue(state: Pick<EnvelopeState, "mandate" | "replacement">, agent: Pick<CloudAgentRow, "pausedAt">, now: Date): boolean {
  return governingMandate(state, now) === undefined || agent.pausedAt !== undefined;
}

/**
 * `open_mitigation_envelope` (`CAP-31c`, `JWT-17`): for one mandated act's
 * reservation the calling app booked (its own act, an act on another app's
 * agent too) that records mitigation authority, once the mandate's chain
 * ended or the act's agent was paused. The envelope is mandated on the act's
 * own mandate, so its token's `act.sub` is the grantor; its capabilities are
 * the recorded mitigation acts the signed grant lists, its read set the act's
 * envelope's, and it stands through the pause and the mandate's end until
 * its own expiry or revocation. An open one is answered again; one revoked
 * ends the mitigation (`conflict`). Anything the caller may not see is
 * answered as unknown.
 */
export async function openMitigationEnvelope(
  stores: Pick<EnvelopeStores, "agents"> & { mandates: Pick<MandateStore, "find" | "successorOf"> },
  input: { reservationId: string; callerApp: string; now: Date },
): Promise<AgentEnvelopeRow> {
  const unknown = () => new NotFound("kernel.agent_ledger_reservation", input.reservationId);
  const { agents } = stores;
  if (agents.findActReservation === undefined || agents.insertMitigationEnvelope === undefined || agents.mitigationEnvelopesOf === undefined) {
    throw unknown();
  }
  const reservation = await agents.findActReservation(input.reservationId);
  if (reservation === undefined || reservation.app !== input.callerApp) throw unknown();
  const mitigation = reservation.mitigation;
  if (mitigation === undefined || mitigation.capabilities.length === 0 || reservation.state === "released") {
    throw new Conflict("mitigation_not_recorded", "The act recorded no mitigation, or it never took effect.");
  }
  const actEnvelope = await agents.findEnvelope(reservation.envelopeId);
  if (actEnvelope?.mode !== "mandated" || actEnvelope.mandateId === undefined) throw unknown();
  // The reservation is the caller's own: its act's agent may be another app's (a cross-app act).
  const agent = await agents.findAgent(actEnvelope.agentId);
  if (agent === undefined) throw unknown();
  const row = await stores.mandates.find(actEnvelope.mandateId);
  if (row === undefined) throw unknown();
  const mandate = { ...row, state: effectiveState(row, input.now) };
  const replacement = mandate.state === "replaced" ? await replacementOf(stores.mandates, mandate, input.now) : undefined;
  if (!mitigationDue({ mandate, replacement }, agent, input.now)) {
    throw new Conflict("mitigation_not_due", "A mitigation runs once its mandate has ended or its agent is paused.");
  }
  const opened = await agents.mitigationEnvelopesOf(reservation.id);
  if (opened.some((envelope) => envelope.revokedAt !== undefined)) {
    throw new Conflict("mitigation_closed", "This act's mitigation has already run or been handed off.");
  }
  const open = opened.find((envelope) => envelope.expiresAt.getTime() > input.now.getTime());
  if (open !== undefined) return open;
  // Only what the signed grant authorises, whatever the reservation recorded (`CAP-31c`).
  const granted = new Set(row.grant.entries.flatMap((entry) => entry.mitigation));
  const capabilities = [...new Set(mitigation.capabilities)].filter((name) => granted.has(name)).sort();
  if (capabilities.length === 0) throw new Conflict("mitigation_not_recorded", "The act recorded no mitigation its mandate grants.");
  const envelope: AgentEnvelopeRow = {
    id: prefixedId("env", input.now.getTime()),
    agentId: agent.id,
    mode: "mandated",
    requestId: undefined,
    mandateId: mandate.id,
    tenant: actEnvelope.tenant,
    capabilities,
    readSet: {
      resource_types: [...actEnvelope.readSet.resource_types],
      data_classes: [...actEnvelope.readSet.data_classes],
    },
    expiresAt: new Date(input.now.getTime() + MITIGATION_ENVELOPE_SECONDS * 1000),
    createdAt: input.now,
    revokedAt: undefined,
    revokedReason: undefined,
  };
  await agents.insertMitigationEnvelope(envelope, reservation.id);
  return envelope;
}

/** The agent ledger as `open_worker_envelope` reads and books it (`CAP-18b`), on the invocation's unit. */
export interface WorkerAllowanceLedger {
  /** What is left today of the agent's UTC-day model budget in `currency`; `undefined` with no budget set. */
  agentDayRemaining(input: { agentSub: string; currency: string; now: Date }): Promise<number | undefined>;
  /** The limit of the app's orchestrator task's bucket in `currency`, whatever day it opened; `undefined` while none is open. */
  taskBucketLimit(input: { app: string; taskId: string; currency: string; now: Date }): Promise<number | undefined>;
  /** Opens the app's orchestrator task's one bucket at `limitMicro`, unless it holds one: `app` is the caller's, never the input's. */
  openTaskBucket(input: { app: string; taskId: string; currency: string; limitMicro: number; now: Date }): Promise<void>;
}

export interface OpenWorkerEnvelopeInput {
  parentEnvelopeId: string;
  /** The worker task the envelope is for: a retried open of the same task answers the envelope it opened. */
  taskId: string;
  /** The orchestrator's task: its bucket holds the allowance its workers share. */
  orchestratorTaskId: string;
  capabilities?: readonly string[] | undefined;
  readSet?: DeclaredReadSet | undefined;
  expiresAt?: Date | undefined;
  allowance?: { currency: string; limitMicro: number } | undefined;
  /** Mandated: entries the worker keeps, narrowed. */
  entries?: readonly WorkerEntryAsk[] | undefined;
  callerApp: string;
  now: Date;
}

/**
 * `open_worker_envelope` (`IDN-14e`): a worker task's envelope from its
 * orchestrator's, for the calling app's own agent. The orchestrator's row is
 * locked for the unit, so concurrent opens count its workers one at a time;
 * it stands and is no worker's (depth 1), and it has opened fewer than 10
 * (fan-out). The same worker task opened again answers the envelope it
 * opened. The worker keeps its mode, founding record and agent; its
 * capabilities and read set are a subset of the orchestrator's, and it
 * expires no later. Mandated, each kept entry's bounds and targets are the
 * orchestrator's or narrower, stored with it, and introspection answers
 * them in place of the orchestrator's. Its remaining ledger allowance is the
 * orchestrator task's bucket, which every worker's reservation also books:
 * the first worker opens it within what is left of the agent's day, and no
 * later worker, on that day or another, widens it. A field asked wider than the orchestrator's
 * refuses the whole request `invalid_input`, naming the field, and opens
 * nothing.
 */
export async function openWorkerEnvelope(
  stores: EnvelopeStores & { ledger?: WorkerAllowanceLedger | undefined },
  input: OpenWorkerEnvelopeInput,
): Promise<AgentEnvelopeRow> {
  await stores.agents.lockEnvelope(input.parentEnvelopeId);
  const parent = await readEnvelope(stores, input.parentEnvelopeId, input.now);
  // Another app's envelope, or one that no longer stands, opens nothing and discloses nothing.
  if (parent === undefined || !parent.active || parent.app !== input.callerApp) {
    throw new NotFound("kernel.agent_envelope", input.parentEnvelopeId);
  }
  const opened = await stores.agents.findWorkerByTask(parent.envelope.id, input.taskId);
  if (opened !== undefined) {
    const envelope = await stores.agents.findEnvelope(opened.envelopeId);
    if (envelope !== undefined) return envelope;
  }
  if (parent.envelope.parentEnvelopeId !== undefined) {
    throw new Conflict("worker_cannot_delegate", "A worker task's envelope founds no further worker: depth is 1.");
  }
  if ((await stores.agents.childEnvelopes(parent.envelope.id)).length >= WORKER_ENVELOPE_LIMITS.fanout) {
    throw new Conflict("worker_fanout_reached", `An orchestrator starts at most ${String(WORKER_ENVELOPE_LIMITS.fanout)} worker tasks.`);
  }
  const parentExp = Math.floor(parent.envelope.expiresAt.getTime() / 1000);
  const narrowed = narrowWorkerEnvelope(
    { capabilities: parent.envelope.capabilities, read_set: parent.envelope.readSet, exp: parentExp },
    {
      capabilities: input.capabilities,
      read_set: input.readSet,
      exp: input.expiresAt === undefined ? undefined : Math.floor(input.expiresAt.getTime() / 1000),
    },
  );
  if (!narrowed.ok) throw invalid(`The worker's ${narrowed.field} reaches past its orchestrator's.`);
  if (narrowed.capabilities.length === 0) throw invalid("A worker carries at least one of its orchestrator's capabilities.");
  let entries: WorkerEntryRow[] | undefined;
  const governing = governingMandate(parent, input.now);
  if (parent.envelope.mode === "mandated" && governing !== undefined) {
    // Asked bounds are judged against the bounds schema stored at registration; with none stored, none are narrowed.
    const schemas = (await stores.agents.findDefinition(parent.agent.definitionHash))?.mandateBounds ?? {};
    const unschemed = (input.entries ?? []).find((ask) => ask.bounds !== undefined && schemas[ask.capability] === undefined);
    if (unschemed !== undefined) throw invalid(`The worker's bounds for ${unschemed.capability} have no stored bounds schema to hold them to.`);
    const kept = narrowWorkerEntries(
      coveredEntries(governing.grant, parent.envelope.capabilities),
      narrowed.capabilities,
      input.entries,
      (capability) => schemas[capability]?.schema,
    );
    if (!kept.ok) throw invalid(`The worker's ${kept.field} for ${kept.capability} reach past its orchestrator's.`);
    entries = kept.entries.map((entry) => ({ capability: entry.capability, bounds: { ...entry.bounds }, targets: entry.targets.map((target) => ({ ...target })) }));
  } else if (input.entries !== undefined && input.entries.length > 0) {
    throw invalid("Only a mandated worker narrows mandate entries.");
  }
  if (input.allowance !== undefined || stores.ledger !== undefined) {
    await bookWorkerAllowance(stores.ledger, {
      app: input.callerApp,
      agentSub: parent.agent.id,
      orchestratorTaskId: input.orchestratorTaskId,
      allowance: input.allowance,
      now: input.now,
    });
  }
  const envelope: AgentEnvelopeRow = {
    id: prefixedId("env", input.now.getTime()),
    agentId: parent.agent.id,
    mode: parent.envelope.mode,
    requestId: parent.envelope.requestId,
    mandateId: parent.envelope.mandateId,
    parentEnvelopeId: parent.envelope.id,
    tenant: parent.envelope.tenant,
    capabilities: narrowed.capabilities,
    readSet: narrowed.read_set,
    // The exact instant when it keeps the orchestrator's, else the asked second.
    expiresAt: narrowed.exp === parentExp ? parent.envelope.expiresAt : new Date(narrowed.exp * 1000),
    createdAt: input.now,
    revokedAt: undefined,
    revokedReason: undefined,
  };
  await stores.agents.insertEnvelope(envelope);
  await stores.agents.insertWorkerEnvelope({
    envelopeId: envelope.id,
    parentEnvelopeId: parent.envelope.id,
    taskId: input.taskId,
    entries,
    createdAt: input.now,
  });
  return envelope;
}

/** The orchestrator task's bucket: opened once within the agent's remaining day, never widened by a later worker. */
async function bookWorkerAllowance(
  ledger: WorkerAllowanceLedger | undefined,
  input: { app: string; agentSub: string; orchestratorTaskId: string; allowance: { currency: string; limitMicro: number } | undefined; now: Date },
): Promise<void> {
  if (ledger === undefined) throw new DomainError({ code: "service_unavailable", status: 503, detail: "The agent ledger cannot be read; retry." });
  const currency = input.allowance?.currency ?? AGENT_MODEL_BUDGET_CURRENCY;
  const open = await ledger.taskBucketLimit({ app: input.app, taskId: input.orchestratorTaskId, currency, now: input.now });
  if (open !== undefined) {
    if (input.allowance !== undefined && input.allowance.limitMicro > open) throw invalid("The worker's allowance reaches past its orchestrator's.");
    return;
  }
  const remaining = (await ledger.agentDayRemaining({ agentSub: input.agentSub, currency, now: input.now })) ?? 0;
  const limitMicro = input.allowance?.limitMicro ?? remaining;
  if (limitMicro > remaining) throw invalid("The worker's allowance reaches past its orchestrator's.");
  await ledger.openTaskBucket({ app: input.app, taskId: input.orchestratorTaskId, currency, limitMicro, now: input.now });
}

/**
 * A mandated envelope's entries as introspection answers them: the
 * mandate's for the capabilities it carries, or, for a worker, the narrowed
 * bounds and targets stored with it (`IDN-14e`), the mandate's slots and
 * mitigation beside them. A worker whose record is missing answers none, so
 * nothing it does runs mandated. A mitigation envelope answers only the
 * entries of its own mitigation acts, for their caps: a money refund under it
 * is booked against its own entry (`CAP-18c`), while its `mitigation` stays
 * its whole authority (`CAP-31c`).
 */
async function entriesOf(stores: EnvelopeStores, state: EnvelopeState, grant: MandateGrant): Promise<CoveredEntry[]> {
  const covered = coveredEntries(grant, state.envelope.capabilities);
  if (state.mitigation !== undefined) return covered.filter((entry) => state.mitigation!.capabilities.includes(entry.capability));
  if (state.envelope.parentEnvelopeId === undefined) return covered;
  const worker = await stores.agents.findWorkerEnvelope(state.envelope.id);
  if (worker?.entries === undefined) return [];
  return worker.entries.flatMap((narrowed) => {
    const entry = covered.find((one) => one.capability === narrowed.capability);
    if (entry === undefined) return [];
    return [{ ...entry, bounds: structuredClone(narrowed.bounds), targets: narrowed.targets.map((target) => ({ ...target })) }];
  });
}

/**
 * A replacement's entries as introspection answers them: every entry, so
 * one the envelope does not carry reads wider (`CAP-31b`). For a worker,
 * each entry it keeps holds only the targets its own narrowing kept, so a
 * replacement never widens a worker past what it was opened with (`IDN-14e`);
 * a replacement's bounds looser than the worker's compare `wider` and end it
 * `replaced_wider`.
 */
async function replacementEntriesOf(stores: EnvelopeStores, state: EnvelopeState, grant: MandateGrant): Promise<CoveredEntry[]> {
  const entries = coveredEntries(grant, grant.entries.map((entry) => entry.capability));
  if (state.envelope.parentEnvelopeId === undefined) return entries;
  const worker = await stores.agents.findWorkerEnvelope(state.envelope.id);
  // A worker whose narrowing cannot be read is held to nothing of the replacement: every entry reads unheld.
  if (worker?.entries === undefined) return entries.map((entry) => ({ ...entry, targets: [] }));
  return entries.map((entry) => {
    const kept = worker.entries?.find((narrowed) => narrowed.capability === entry.capability);
    if (kept === undefined) return entry;
    const held = new Set(kept.targets.map((target) => JSON.stringify([target.resource_type, target.id])));
    return { ...entry, targets: entry.targets.filter((target) => held.has(JSON.stringify([target.resource_type, target.id]))) };
  });
}
