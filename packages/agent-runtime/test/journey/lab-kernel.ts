/**
 * The kernel journey J2 runs against, in memory: the kernel's own domain
 * code for a fleet under a mandate (agent definitions with their bounds
 * schemas, a fleet created and activated in one batch, a mandate drafted and
 * signed on the kernel's page behind a step-up at the dev stack's stand-in
 * identity provider, mandated, own-account, worker and mitigation envelopes
 * and their introspection, the inbox and its handoff routing, the audit
 * envelope check) over in-memory stores.
 *
 * Stand-ins where the kernel's HTTP edge or SQL would be, each named:
 *
 * - the per-act token exchange mints an opaque token the app's verifier
 *   stand-in resolves, with the scopes the kernel's branches mint: mandated,
 *   the agent's grant intersected with the grantor's live grant (a
 *   mitigation envelope's, its mitigation acts' scopes alone); own account,
 *   the agent's grant intersected with its own-account capabilities' scopes,
 *   naming no person (`JWT-17`);
 * - the agent ledger is the capability package's in-memory one, booking a
 *   model round or sandbox run under the mandate its envelope was opened on,
 *   as `kernel.agent_envelope.mandate_id` reads;
 * - `list_mandates` answers the mitigation drain from the memory stores, as
 *   the kernel's handler reads `openMitigations`.
 *
 * Two clocks, as in J1: the kernel's records run on the journey's simulated
 * clock; the step-up's sign-in exchange on the wall clock the stand-in
 * provider stamps `auth_time` with.
 */
import { createPublicKey, randomBytes, randomUUID } from "node:crypto";
import {
  InvalidToken,
  boundsSchemaSha256,
  createMemoryAgentLedger,
  loadEnvironmentManifest,
  targetSnapshotSha256,
} from "@yourfriendaaron/capability";
import type {
  AgentDefinition,
  AgentTokenPort,
  AuditEnvelope,
  AuthzContext,
  EnvelopePort,
  EnvironmentManifest,
  InboxPort,
  MandateGrant,
  MemoryAgentLedger,
  MitigationKernelPort,
  WorkerEnvelope,
} from "@yourfriendaaron/capability";
import { buildAuthzContext } from "../../../capability/src/testing.js";
import { STAND_IN_ACR, startStandInIdentityProvider } from "../../../dev-stack/src/index.js";
import type { StandInIdentityProvider } from "../../../dev-stack/src/index.js";
import { memoryAgentStore, memoryMandateStore } from "../../../kernel/test/agent-fixture.js";
import type { MemoryAgentStore, MemoryMandateStore } from "../../../kernel/test/agent-fixture.js";
import { countingLimiter, fixtureSessionCookie, fixtureSigningKey, fixtureSurfacesConfig, memoryStores } from "../../../kernel/test/client-metadata-fixture.js";
import type { ActReservationRow, AgentEnvelopeRow, OpenMitigationRow } from "../../../kernel/src/db/agents/store.js";
import type { GrantRow, GrantStore, RoleRow } from "../../../kernel/src/db/identity/grants.js";
import { registerAgentDefinition } from "../../../kernel/src/domain/agent-definitions.js";
import { validateEnvelope } from "../../../kernel/src/domain/audit.js";
import { activateCloudAgents, createCloudAgentDirectory, createCloudAgents, pauseCloudAgentsOfDefinition } from "../../../kernel/src/domain/cloud-agents.js";
import { stepUpRefusal } from "../../../kernel/src/domain/confirmations.js";
import {
  introspectEnvelope,
  openMandatedEnvelope,
  openMitigationEnvelope,
  openOwnAccountEnvelope,
  openWorkerEnvelope,
  readEnvelope,
  revokeEnvelope,
} from "../../../kernel/src/domain/envelopes.js";
import type { EnvelopeStores, WorkerAllowanceLedger } from "../../../kernel/src/domain/envelopes.js";
import { postInboxItem } from "../../../kernel/src/domain/inbox.js";
import { MANDATE_TIMING, draftMandate, effectiveState } from "../../../kernel/src/domain/mandates.js";
import type { MandateRow, MandateTransaction } from "../../../kernel/src/domain/mandates.js";
import { configureKernelIdentity, resetKernelIdentity } from "../../../kernel/src/identity/policy.js";
import { createOidcVerifier } from "../../../kernel/src/identity/provider.js";
import { KERNEL_AGENT_SPONSOR_SCOPES } from "../../../kernel/src/identity/scopes.js";
import { createKernelLogger } from "../../../kernel/src/log-events.js";
import { createClientSecretMac } from "../../../kernel/src/protocol/client-secret-mac.js";
import { createMandateSigning } from "../../../kernel/src/protocol/mandate-signing.js";
import { configureKernelSurfaces, resetKernelSurfaces } from "../../../kernel/src/surfaces/config.js";
import { createMandateSignSurface } from "../../../kernel/src/surfaces/mandate-sign.js";
import { createProtocolSurface } from "../../../kernel/src/surfaces/protocol-surface.js";
import type { ProtocolSurfaceDeps } from "../../../kernel/src/surfaces/protocol-surface.js";
import { LAB_REPRODUCER, LAB_REPRODUCER_GRANT, LAB_REPRODUCER_MANDATE_BOUNDS } from "../../../kernel-fixture/src/agents/lab-reproducer.js";
import { LAB_APP } from "../../../kernel-fixture/src/capabilities/lab/app.js";
import type { KernelAppDefinition } from "../../../kernel/src/identity/app-definition.js";
import { LAB_NAMES as N, labQualified } from "../../../kernel-fixture/src/capabilities/lab/names.js";
import { J2_PEOPLE } from "../../../kernel-fixture/src/capabilities/lab/seed.js";
import { memoryInboxStore } from "./inbox-store.js";
import type { MemoryInboxStore } from "./inbox-store.js";

export const LAB_ISSUER = "https://kernel.fixture.test";
/** The lab app's own base URL, never funding's (`JWT-18a`). */
export const LAB_BASE = "https://lab.fixture.test";
const CLIENT_ID = "kernel-local";
const STATE_SECRET = Buffer.alloc(32, 17);
const BUILD_STAMP = "0000000.000000000000.000000000000";
const KERNEL_AGENT_SPONSOR = "kernel.agent_sponsor";
/** The tenant the kernel's envelopes name; every grantor and organisation budget is set on it. */
export const LAB_TENANT = "default";

/**
 * The app, its agent definition and its people a mandate kernel serves: J2's
 * lab reproducers here, J8's purchase payer in `purchase-world.ts`.
 */
export interface MandateKernelSpec {
  readonly app: KernelAppDefinition;
  /** The app's own base URL (`JWT-18a`). */
  readonly base: string;
  readonly definition: AgentDefinition;
  /** The grant the definition commits (`IDN-11`). */
  readonly grant: readonly string[];
  readonly mandate_bounds: Readonly<Record<string, Record<string, unknown>>>;
  /** The stand-in provider's identity ids, mapped to kernel subjects. */
  readonly identities: Readonly<Record<string, string>>;
  /** The grantor: who signs the mandate on the kernel's page, as a stand-in identity id and a subject. */
  readonly grantor: string;
  readonly grantor_identity: string;
  readonly sponsor: string;
  /** Every person the kernel holds. */
  readonly people: readonly string[];
  /** The app roles each person holds at the start. */
  readonly roles: readonly (readonly [string, string])[];
  readonly service_sub: string;
  /** A fleet agent's name, before its number. */
  readonly agent_label: string;
  /** The journey the stand-in's identities are seeded for. */
  readonly journey: string;
}

/** Journey J2's kernel: the investigator grants the fleet's mandate. */
const LAB_SPEC: MandateKernelSpec = {
  app: LAB_APP,
  base: LAB_BASE,
  definition: LAB_REPRODUCER,
  grant: LAB_REPRODUCER_GRANT,
  mandate_bounds: LAB_REPRODUCER_MANDATE_BOUNDS,
  identities: { investigator: J2_PEOPLE.investigator },
  grantor: J2_PEOPLE.investigator,
  grantor_identity: "investigator",
  sponsor: J2_PEOPLE.sponsor,
  people: Object.values(J2_PEOPLE),
  roles: [[J2_PEOPLE.investigator, N.role_investigator]],
  service_sub: N.service_sub,
  agent_label: "Reproducer",
  journey: "Journey J2",
};

export interface LabGrants extends GrantStore {
  give(subject: string, role: string): void;
  take(subject: string, role: string): void;
}

function labGrants(app: KernelAppDefinition, people: readonly string[]): LabGrants {
  const roles: RoleRow[] = [
    ...app.roles.map((role) => ({ id: `role_${role.name}`, appId: `app_${app.name}`, appName: app.name, name: role.name, defaultScopes: [...(role.scopes ?? app.scopes)] })),
    { id: "role_kernel_agent_sponsor", appId: "app_kernel", appName: "kernel", name: KERNEL_AGENT_SPONSOR, defaultScopes: [...KERNEL_AGENT_SPONSOR_SCOPES] },
  ];
  const held: GrantRow[] = [];
  const role = (name: string): RoleRow => {
    const found = roles.find((candidate) => candidate.name === name);
    if (found === undefined) throw new Error(`no journey role ${name}`);
    return found;
  };
  const unused = () => Promise.reject(new Error("not used by the journey"));
  const held_people = new Set<string>(people);
  return {
    give(subject, name) {
      const found = role(name);
      held.push({ userSubject: subject, appId: found.appId, appName: found.appName, roleId: found.id, roleName: found.name, grantedBy: "operator:seed", grantedAt: new Date(0) });
    },
    take(subject, name) {
      const index = held.findIndex((row) => row.userSubject === subject && row.roleName === name);
      if (index >= 0) held.splice(index, 1);
    },
    findAppByName: unused,
    findUserBySubject: async (subject) => (held_people.has(subject) ? { subject } : undefined),
    upsertApp: unused,
    listRoles: async () => roles,
    findRole: unused,
    upsertRole: unused,
    grantRole: unused,
    revokeRole: unused,
    countHoldersForUpdate: unused,
    listGrantsForSubject: async (subject) => held.filter((row) => row.userSubject === subject),
    listScopesForSubject: async (subject, app) => [
      ...new Set(held.filter((row) => row.userSubject === subject && row.appName === app).flatMap((row) => role(row.roleName).defaultScopes)),
    ],
    listRoleNamesForSubject: async (subject, app) =>
      [...new Set(held.filter((row) => row.userSubject === subject && (app === undefined || row.appName === app)).map((row) => row.roleName))].sort(),
  };
}

/** What the kernel minted for one access token: what the app's verifier stand-in resolves. */
export interface LabMintedToken {
  readonly agent_sub: string;
  /** The grantor; absent in own account, where the token names the agent alone (`IDN-14d`). */
  readonly act_sub?: string;
  readonly envelope_id: string;
  readonly scopes: readonly string[];
  readonly exp: number;
}

export interface LabKernel {
  readonly grants: LabGrants;
  readonly agents: MemoryAgentStore;
  readonly mandates: MemoryMandateStore;
  readonly inbox: MemoryInboxStore;
  readonly ledger: MemoryAgentLedger;
  readonly envelope: Required<EnvelopePort>;
  readonly token: AgentTokenPort;
  readonly inboxPort: InboxPort;
  readonly mitigation: MitigationKernelPort;
  readonly minted: Map<string, LabMintedToken>;
  readonly verifier: { verify(token: string, claims: "fresh"): Promise<AuthzContext> };
  readonly audit: AuditEnvelope[];
  readonly provider: StandInIdentityProvider;
  /** The fleet: the definition's hash and its agents, in creation order. */
  readonly fleet: { readonly definition_hash: string; readonly agent_ids: readonly string[] };
  /** Every reservation recorded under the mitigation envelope opened for it. */
  readonly mitigationEnvelopes: Map<string, string[]>;
  appendAudit(row: AuditEnvelope): void;
  /** The grantor drafts the fleet's mandate, then signs it on the kernel's page behind a step-up. */
  signMandate(grant: MandateGrant): Promise<MandateRow>;
  /** `open_mandated_envelope` for one agent task. */
  openMandated(args: { agent_id: string; task_id: string; mandate_id: string }): Promise<AgentEnvelopeRow>;
  /** `open_own_account_envelope` for one agent task. */
  openOwnAccount(args: { agent_id: string; task_id: string }): Promise<AgentEnvelopeRow>;
  /** A kernel admin pauses every active agent of the definition (`IDN-13`). */
  pauseDefinition(): Promise<void>;
  close(): Promise<void>;
}

function standInManifest(spec: MandateKernelSpec): EnvironmentManifest {
  return loadEnvironmentManifest(
    {
      environment: "local",
      issuer: LAB_ISSUER,
      apps: [{ name: spec.app.name, base_url: spec.base }],
      resources: [spec.base],
      clients: [],
      hostnames: ["kernel.fixture.test", new URL(spec.base).hostname],
      identity_provider: { kind: "local_stand_in", relying_party: { client_id: CLIENT_ID, redirect_uri: `${LAB_ISSUER}/authorize/callback` } },
      seed: { identities: Object.keys(spec.identities).map((id) => ({ id, purpose: `${spec.journey} ${id}`, grants: [] })), clients: [] },
      secrets: [],
    },
    { productionHostnames: [] },
  ) as EnvironmentManifest;
}

/** The journey's mandate grant for the fleet: the entries, caps, slots and window J2 runs under. */
export async function fleetGrant(args: {
  definition_hash: string;
  agent_ids: readonly string[];
  repositories: readonly { id: string; name: string }[];
  not_before: Date;
  not_after: Date;
  /** The shared compute budget: runs over the mandate's life. */
  runs: number;
}): Promise<MandateGrant> {
  const pin = (capability: string) => boundsSchemaSha256(LAB_REPRODUCER_MANDATE_BOUNDS[labQualified(capability)]);
  const targets = await Promise.all(
    args.repositories.map(async (repository) => ({ resource_type: N.resource_repository, id: repository.id, snapshot_sha256: await targetSnapshotSha256(repository) })),
  );
  return {
    version: 1,
    grantor_sub: J2_PEOPLE.investigator,
    agents: { definition_name: LAB_REPRODUCER.name, definition_hash: args.definition_hash, fleet_name: "reproducibility fleet", agent_ids: [...args.agent_ids] },
    entries: [
      { capability: labQualified(N.run_reproduction), bounds_schema_sha256: await pin(N.run_reproduction), bounds: { max_bundles_per_paper: 2 }, targets: [], caps: [], mitigation: [] },
      {
        capability: labQualified(N.reserve_gpu_allocation),
        bounds_schema_sha256: await pin(N.reserve_gpu_allocation),
        bounds: { max_rate_micro_per_day: 2_000_000, max_days: 30 },
        targets: [],
        per_act: { currency: "USD", amount_micro: 100_000_000 },
        caps: [{ window: "mandate_life", currency: "USD", amount_micro: 2_000_000_000, exposure_micro: 100_000_000 }],
        mitigation: [labQualified(N.release_gpu_allocation)],
      },
      { capability: labQualified(N.file_deposit_request), bounds_schema_sha256: await pin(N.file_deposit_request), bounds: { max_slots: 3 }, targets, caps: [], mitigation: [] },
      { capability: labQualified(N.start_worker_task), bounds_schema_sha256: await pin(N.start_worker_task), bounds: { max_workers: 2 }, targets: [], caps: [], mitigation: [] },
    ],
    // The shared compute budget: one count per sandbox run, over the mandate's life (`CAP-18b`).
    caps: [{ window: "mandate_life", count: args.runs }],
    releasable_slots: [
      { resource_type: N.resource_paper, field: "title" },
      { resource_type: N.resource_paper, field: "doi" },
      { resource_type: N.resource_paper, field: "licence" },
    ],
    assurance: "strict",
    task_limits: { max_concurrent_tasks: 40, max_tasks_per_day: 100, max_rounds_per_task: LAB_REPRODUCER.limits.max_rounds, wall_clock_seconds: 30 * 24 * 3600 },
    not_before: args.not_before.toISOString(),
    not_after: args.not_after.toISOString(),
    notification: "each_act",
    read_set: { resource_types: [...LAB_REPRODUCER.read_set.resource_types], data_classes: ["internal"] },
  };
}

export async function startMandateKernel(spec: MandateKernelSpec, options: { now: () => Date; fleet_size: number }): Promise<LabKernel> {
  const { now } = options;
  const silent = createKernelLogger({ write: () => undefined });
  configureKernelIdentity({
    issuer: () => LAB_ISSUER,
    manifest: () =>
      ({
        apps: [
          { name: "kernel", base_url: LAB_ISSUER },
          { name: spec.app.name, base_url: spec.base },
        ],
        resources: [LAB_ISSUER, spec.base],
      }) as unknown as EnvironmentManifest,
    apps: [spec.app],
  });

  // --- People: the investigator grants the mandate; the sponsor answers for the fleet.
  const grants = labGrants(spec.app, spec.people);
  for (const [subject, role] of spec.roles) grants.give(subject, role);
  grants.give(spec.sponsor, KERNEL_AGENT_SPONSOR);

  // --- The definition, registered with its bounds schemas, and its fleet, created and activated in one batch.
  const agents = memoryAgentStore();
  const mandates = memoryMandateStore(agents);
  // As the SQL store reads it: a request record, or a mandate of the grantor's that stands for the agent (`kernel.mandate_stands`).
  const requestRecord = agents.hasRequestFrom.bind(agents);
  Object.assign(agents, {
    hasRequestFrom: async (agentId: string, requesterSub: string, at: Date) =>
      (await requestRecord(agentId, requesterSub, at)) ||
      [...mandates.rows.values()].some((row) => row.grantorSub === requesterSub && row.agentIds.includes(agentId) && effectiveState(row, at) === "active"),
  });
  const start = now();
  const { hash } = await registerAgentDefinition(agents, {
    definition: spec.definition,
    grant: spec.grant,
    capabilityMappings: [],
    mandateBounds: spec.mandate_bounds,
    callerApp: spec.app.name,
    registeredBy: spec.service_sub,
    now: start,
  });

  // --- The agent ledger: a round or run books under the mandate its envelope was opened on; a mitigation refund under the act its envelope cleans up after.
  const mandateOfEnvelope = new Map<string, string>();
  const ledger = createMemoryAgentLedger({
    now,
    organisationOf: () => LAB_TENANT,
    mandateOf: (envelope_id) => mandateOfEnvelope.get(envelope_id),
    mitigationReservationOf: (envelope_id) => reservationOfEnvelope.get(envelope_id),
  });
  const created = await createCloudAgents(
    {
      agents,
      isUser: async (subject) => (await grants.findUserBySubject(subject)) !== undefined,
      setModelBudget: async (budget) => ledger.setBudget(budget.agent_sub, budget.currency, budget.per_day_micro),
    },
    createClientSecretMac({ current: randomBytes(32) }),
    {
      definitionHash: hash,
      agents: Array.from({ length: options.fleet_size }, (_, index) => ({ name: `${spec.agent_label} ${String(index + 1).padStart(2, "0")}`, sponsorSub: spec.sponsor })),
      createdBy: spec.sponsor,
      now: start,
    },
  );
  const agentIds = created.map((one) => one.agent.id);
  await activateCloudAgents(agents, { ids: agentIds, now: start });

  // --- Mitigation envelopes (`0015`), kept beside the memory store.
  const mitigationEnvelopes = new Map<string, string[]>();
  const reservationOfEnvelope = new Map<string, string>();
  const actReservation = (id: string): ActReservationRow | undefined => {
    const row = ledger.reservations().find((candidate) => candidate.reservation_id === id && candidate.kind === "act");
    return row === undefined ? undefined : { id: row.reservation_id, app: row.app, agentSub: row.agent_sub, envelopeId: row.envelope_id, state: row.state, mitigation: row.mitigation };
  };
  const closedMitigation = (reservationId: string): boolean =>
    (mitigationEnvelopes.get(reservationId) ?? []).some((id) => agents.envelopes.get(id)?.revokedAt !== undefined);
  Object.assign(agents, {
    findActReservation: async (id: string) => actReservation(id),
    mitigationReservationOf: async (envelopeId: string) => reservationOfEnvelope.get(envelopeId),
    mitigationEnvelopesOf: async (reservationId: string) =>
      (mitigationEnvelopes.get(reservationId) ?? []).map((id) => agents.envelopes.get(id)).filter((row): row is AgentEnvelopeRow => row !== undefined),
    insertMitigationEnvelope: async (row: AgentEnvelopeRow, reservationId: string) => {
      agents.envelopes.set(row.id, row);
      mitigationEnvelopes.set(reservationId, [...(mitigationEnvelopes.get(reservationId) ?? []), row.id]);
      reservationOfEnvelope.set(row.id, reservationId);
    },
    openMitigations: async (mandateIds: readonly string[]): Promise<OpenMitigationRow[]> =>
      ledger
        .reservations()
        .filter((row) => row.kind === "act" && row.mitigation !== undefined && row.state !== "released" && !closedMitigation(row.reservation_id))
        .flatMap((row) => {
          const mandateId = agents.envelopes.get(row.envelope_id)?.mandateId;
          return mandateId === undefined || !mandateIds.includes(mandateId)
            ? []
            : [{ reservationId: row.reservation_id, mandateId, agentId: row.agent_sub, mitigation: row.mitigation! }];
        }),
  });
  const envelopeStores: EnvelopeStores = { agents, principals: { findById: async (id) => agents.principals.get(id) }, grants, mandates };

  // --- The kernel's audit log and the inbox, one transaction per unit of work.
  const audit: AuditEnvelope[] = [];
  const appendAudit = (row: AuditEnvelope): void => {
    validateEnvelope(row);
    audit.push(row);
  };
  const inbox = memoryInboxStore({ grants, bindings: new Map([[spec.service_sub, spec.app.name]]) });
  const directory = createCloudAgentDirectory(agents);
  const isCloudAgent = (sub: string) => directory.isCloudAgent(sub);
  const transaction: MandateTransaction = (work) => work({ mandates, agents, grants, inbox, isCloudAgent, audit: async (row) => appendAudit(row) });

  // --- The ports the lab app's agent authority reaches.
  const allowance: WorkerAllowanceLedger = {
    agentDayRemaining: async ({ agentSub, currency, now: at }) => {
      const bucket = ledger.bucket(agentSub, currency, at.toISOString().slice(0, 10));
      return bucket === undefined ? spec.definition.limits.model_budget_per_day_micro : bucket.limit_micro - bucket.reserved_micro - bucket.settled_micro;
    },
    taskBucketLimit: async ({ taskId, currency }) => ledger.buckets("task", taskId).find((bucket) => bucket.currency === currency)?.limit_micro,
    openTaskBucket: async ({ taskId, currency, limitMicro, now: at }) =>
      ledger.openTaskBucket(taskId, { window_kind: "utc_day", window_start: at.toISOString().slice(0, 10), currency, limit_micro: limitMicro, limit_count: null }),
  };
  const envelope: Required<EnvelopePort> = {
    introspect: ({ envelope_id }) => introspectEnvelope(envelopeStores, { envelopeId: envelope_id, callerApp: spec.app.name, now: now() }),
    revoke: async ({ envelope_id, reason }) => {
      await revokeEnvelope(envelopeStores, { envelopeId: envelope_id, reason, caller: { app: spec.app.name }, now: now() });
    },
    async openWorker(asked): Promise<WorkerEnvelope> {
      const opened = await openWorkerEnvelope(
        { ...envelopeStores, ledger: allowance },
        {
          parentEnvelopeId: asked.parent_envelope_id,
          taskId: asked.task_id,
          orchestratorTaskId: asked.orchestrator_task_id,
          capabilities: asked.capabilities,
          readSet: asked.read_set,
          expiresAt: asked.exp === undefined ? undefined : new Date(asked.exp * 1000),
          allowance: asked.allowance === undefined ? undefined : { currency: asked.allowance.currency, limitMicro: asked.allowance.limit_micro },
          entries: asked.entries,
          callerApp: spec.app.name,
          now: now(),
        },
      );
      if (opened.mandateId !== undefined) mandateOfEnvelope.set(opened.id, opened.mandateId);
      return {
        envelope_id: opened.id,
        parent_envelope_id: asked.parent_envelope_id,
        mode: opened.mode,
        authority_id: opened.mandateId ?? opened.requestId ?? opened.agentId,
        capabilities: [...opened.capabilities],
        read_set: { resource_types: [...opened.readSet.resource_types], data_classes: [...opened.readSet.data_classes] },
        exp: Math.floor(opened.expiresAt.getTime() / 1000),
      };
    },
  };

  const scopeOf = (qualified: string): string | undefined => spec.app.capabilities?.find((cap) => `${spec.app.name}.${cap.name}` === qualified)?.requiredScope;
  const minted = new Map<string, LabMintedToken>();
  const token: AgentTokenPort = {
    async exchange({ request_id, mandate_id, envelope_id, agent_sub, audience }) {
      const state = await readEnvelope(envelopeStores, envelope_id, now());
      const founded =
        state?.envelope.mode === "mandated"
          ? mandate_id === state.envelope.mandateId && request_id === undefined
          : state?.envelope.mode === "own_account" && mandate_id === undefined && request_id === undefined;
      if (state === undefined || !state.active || !founded || state.agent.id !== agent_sub || audience !== spec.app.name) {
        throw new Error("invalid_grant: the envelope does not stand for this agent and app.");
      }
      let scopes: string[];
      if (state.envelope.mode === "own_account") {
        const own = new Set((spec.definition.own_account_capabilities ?? []).map(scopeOf));
        scopes = spec.grant.filter((scope) => own.has(scope));
      } else {
        // The agent's grant intersected with the grantor's live grant; a mitigation envelope's acts' scopes alone.
        const live = new Set(await grants.listScopesForSubject(state.accountableSub, spec.app.name));
        const reach = state.mitigation === undefined ? undefined : new Set(state.mitigation.capabilities.map(scopeOf));
        scopes = spec.grant.filter((scope) => live.has(scope) && (reach === undefined || reach.has(scope)));
      }
      const access_token = `tok_${randomUUID()}`;
      const exp = Math.floor(now().getTime() / 1000) + 300;
      minted.set(access_token, {
        agent_sub,
        ...(state.envelope.mode === "own_account" ? {} : { act_sub: state.accountableSub }),
        envelope_id,
        scopes,
        exp,
      });
      return { access_token, exp };
    },
  };
  const verifier = {
    async verify(presented: string, claims: "fresh"): Promise<AuthzContext> {
      const held = minted.get(presented);
      if (held === undefined || held.exp * 1000 <= now().getTime()) throw new InvalidToken(undefined, "claims_invalid");
      return buildAuthzContext({
        principal: { sub: held.agent_sub, type: "agent" },
        // Own account has no `act`: the agent acts for itself (`AUD-06f`).
        acting_for: held.act_sub === undefined ? { sub: held.agent_sub, type: "agent" } : { sub: held.act_sub, type: "user" },
        roles: [],
        scopes: [...held.scopes],
        claims,
        envelope_id: held.envelope_id,
        token: { jti: presented, iss: LAB_ISSUER, aud: spec.base, exp: held.exp },
      });
    },
  };
  const inboxPort: InboxPort = {
    post: (item) => postInboxItem(inbox, directory, { serviceId: spec.service_sub, item, now: now() }),
  };

  // --- `list_mandates` and `open_mitigation_envelope`, as the mitigation drain reaches them.
  const mitigation: MitigationKernelPort = {
    async listMandates({ page, page_size }) {
      const rows = [...mandates.rows.values()].filter((row) => row.state !== "draft").sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      const items = await Promise.all(
        rows.slice((page - 1) * page_size, page * page_size).map(async (row) => {
          const state = effectiveState(row, now());
          const paused = await Promise.all(row.agentIds.map(async (id) => (await agents.findAgent(id))?.pausedAt !== undefined));
          const due = state === "expired" || state === "revoked" || paused.some(Boolean);
          const open = due ? await agents.openMitigations!([row.id]) : [];
          return {
            id: row.id,
            grantor_sub: row.grantorSub,
            state,
            ...(open.length === 0
              ? {}
              : {
                  open_mitigations: open.map((one) => ({
                    reservation_id: one.reservationId,
                    agent_id: one.agentId,
                    capabilities: [...one.mitigation.capabilities],
                    target: one.mitigation.target === undefined ? null : { ...one.mitigation.target },
                  })),
                }),
          };
        }),
      );
      return { items, total_items: rows.length };
    },
    async openMitigationEnvelope({ reservation_id }) {
      const opened = await openMitigationEnvelope({ agents, mandates }, { reservationId: reservation_id, callerApp: spec.app.name, now: now() });
      if (opened.mandateId !== undefined) mandateOfEnvelope.set(opened.id, opened.mandateId);
      return { envelope_id: opened.id, expires_at: opened.expiresAt.toISOString() };
    },
  };

  // --- The signing page, with step-up at the stand-in provider.
  const provider = await startStandInIdentityProvider({ manifest: standInManifest(spec), port: 0 });
  const providerKeys = async (header: { kid?: string }) => {
    const { keys } = (await (await fetch(provider.endpoints.jwks)).json()) as { keys: (import("node:crypto").webcrypto.JsonWebKey & { kid?: string })[] };
    const key = keys.find((candidate) => candidate.kid === header.kid);
    if (key === undefined) throw new Error("the stand-in provider publishes no key with that kid");
    return createPublicKey({ key, format: "jwk" });
  };
  const verifyIdToken = createOidcVerifier({
    issuers: [provider.issuer],
    audience: () => CLIENT_ID,
    keys: providerKeys,
    algorithms: ["RS256"],
    subject: (payload) => payload.sub,
    gate: () => undefined,
    email: (payload) => `${String(payload.sub)}@stand-in.test`,
  });
  configureKernelSurfaces({ ...fixtureSurfacesConfig(LAB_ISSUER), identityProvider: () => verifyIdToken });
  const stores = memoryStores({
    clients: [],
    principals: [],
    scopes: () => [],
    users: Object.values(spec.identities).map((subject) => ({ subject, email: `${subject}@fixture.test` })),
  });
  const users = {
    ...stores.users,
    findByExternalSubject: async (idpSub: string) => {
      const subject = spec.identities[idpSub];
      return subject === undefined
        ? undefined
        : { subject, idpSub, email: `${idpSub}@stand-in.test`, displayName: undefined, firstSeenAt: new Date(0), lastSeenAt: new Date(0) };
    },
  };
  const signing = await fixtureSigningKey();
  const stepUp = { acrValues: [STAND_IN_ACR.phishing_resistant], acceptedAcr: [STAND_IN_ACR.phishing_resistant] };
  const protocol: ProtocolSurfaceDeps = {
    signingKeys: { jwks: async () => ({ keys: [] }) },
    authorize: stores,
    token: { ...stores, users, activeSigningKey: async () => signing.material, clientSecrets: { check: async () => false } as never, issuer: LAB_ISSUER },
    stateSecret: STATE_SECRET,
    provider: {
      authorizeEndpoint: provider.endpoints.authorization,
      tokenEndpoint: provider.endpoints.token,
      clientId: CLIENT_ID,
      clientSecret: "not-read-by-the-stand-in",
      redirectUri: `${LAB_ISSUER}/authorize/callback`,
      stepUp,
    },
    establishSession: async () => {
      throw new Error("a step-up starts no session");
    },
    authorizeLimit: { limiter: countingLimiter(), trustedProxyHops: 0 },
    // The sign-in exchange runs on the wall clock the stand-in stamps `auth_time` with.
    now: () => new Date(),
  };
  let pageRequests = 0;
  const surface = createMandateSignSurface({
    protocol,
    origin: LAB_ISSUER,
    signing: createMandateSigning({
      transaction,
      stepUp: (idToken, expected) => stepUpRefusal({ verify: verifyIdToken, acceptedAcr: stepUp.acceptedAcr, users, now: new Date() }, idToken, expected),
      reviewDays: () => MANDATE_TIMING.review_days_default,
      app: "kernel",
      build_stamp: BUILD_STAMP,
      now,
    }),
    logger: silent,
    newCorrelationId: () => `cor_mandate_page_${String(++pageRequests)}`,
  });
  protocol.onStepUp = (c, returned) => surface.onStepUp(c, returned);
  const page = createProtocolSurface(protocol);
  surface.mount(page);
  const cookie = fixtureSessionCookie(STATE_SECRET, spec.grantor);

  /** The page's form, Sign, a fresh sign-in at the stand-in as the investigator, and the kernel's callback. */
  async function signOnPage(mandateId: string): Promise<void> {
    const form = await page.request(`/mandates/${mandateId}/sign`, { headers: { cookie } });
    const html = await form.text();
    const challenge = /name="challenge" value="([^"]+)"/.exec(html)?.[1];
    const grantSha256 = /name="grant_sha256" value="([^"]+)"/.exec(html)?.[1];
    if (form.status !== 200 || challenge === undefined || grantSha256 === undefined) throw new Error("the signing page offers no signature");
    const started = await page.request(`/mandates/${mandateId}/sign`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", cookie },
      body: new URLSearchParams({ challenge, grant_sha256: grantSha256 }).toString(),
    });
    if (started.status !== 302) throw new Error(`the signing page answered ${String(started.status)}, not the step-up's redirect`);
    const authorize = new URL(started.headers.get("location") ?? "");
    if (authorize.searchParams.get("max_age") !== "0") throw new Error("the step-up did not ask for a fresh sign-in");
    const flow = /^([^=]+=[^;]+)/.exec(started.headers.get("set-cookie") ?? "")?.[1] ?? "";
    const chooser = await (await fetch(authorize, { redirect: "manual" })).text();
    const fields = new URLSearchParams();
    for (const match of chooser.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
      fields.set(match[1]!, match[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
    }
    fields.set("identity", spec.grantor_identity);
    const chosen = await fetch(provider.endpoints.authorization, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: fields.toString(),
      redirect: "manual",
    });
    const back = new URL(chosen.headers.get("location") ?? "");
    const answer = await page.request(`${back.pathname}${back.search}`, { headers: { cookie: `${flow}; ${cookie}` } });
    if (answer.status !== 200) throw new Error(`the signature was refused: ${String(answer.status)} ${(await answer.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 600)}`);
  }

  return {
    grants,
    agents,
    mandates,
    inbox,
    ledger,
    envelope,
    token,
    inboxPort,
    mitigation,
    minted,
    verifier,
    audit,
    provider,
    fleet: { definition_hash: hash, agent_ids: agentIds },
    mitigationEnvelopes,
    appendAudit,
    async signMandate(grant) {
      const drafted = await draftMandate({ mandates, agents, grants, isCloudAgent }, { grant, actorSub: grant.grantor_sub, now: now() });
      await signOnPage(drafted.id);
      const signed = await mandates.find(drafted.id);
      if (signed?.state !== "active") throw new Error("the mandate is not active after its signature");
      // The ledger books acts under the mandate as the kernel's `readFacts` reads it: its fleet, window,
      // caps and entries, which the shared planner books as the kernel does (per-act caps, entry caps, frequency).
      ledger.setMandate({
        id: signed.id,
        chain_id: signed.chainId,
        grantor_sub: signed.grantorSub,
        agent_ids: [...signed.agentIds],
        state: "active",
        not_before: signed.notBefore,
        chain_not_before: signed.notBefore,
        not_after: signed.notAfter,
        caps: signed.grant.caps,
        entries: signed.grant.entries,
      });
      return signed;
    },
    async openMandated({ agent_id, task_id, mandate_id }) {
      const opened = await openMandatedEnvelope({ agents, mandates }, { agentId: agent_id, taskId: task_id, mandateId: mandate_id, callerApp: spec.app.name, now: now() });
      mandateOfEnvelope.set(opened.id, mandate_id);
      return opened;
    },
    openOwnAccount: ({ agent_id, task_id }) => openOwnAccountEnvelope({ agents }, { agentId: agent_id, taskId: task_id, callerApp: spec.app.name, now: now() }),
    async pauseDefinition() {
      await pauseCloudAgentsOfDefinition(agents, { app: spec.app.name, definitionName: spec.definition.name, actor: { sub: spec.sponsor, admin: true }, now: now() });
    },
    async close() {
      await provider.close().catch(() => undefined);
      resetKernelSurfaces();
      resetKernelIdentity();
    },
  };
}

/** Journey J2's kernel, serving the lab app and its reproducer fleet. */
export function startLabKernel(options: { now: () => Date; fleet_size: number }): Promise<LabKernel> {
  return startMandateKernel(LAB_SPEC, options);
}

/** A reservation's mitigation, closed once the envelope opened for it was revoked. */
export function mitigationClosed(kernel: LabKernel, reservationId: string): boolean {
  return (kernel.mitigationEnvelopes.get(reservationId) ?? []).some((id) => kernel.agents.envelopes.get(id)?.revokedAt !== undefined);
}

