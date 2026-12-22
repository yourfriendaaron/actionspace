/**
 * Cloud agents in memory (as-fsy.3, as-fsy.4): the agent store's conditional
 * writes as the SQL store makes them, a grant store holding roles and the
 * grants a test gives, and the stores the agent capabilities build from a
 * unit. The agent store and the SQL one pass one suite
 * (`agent-store-contract.ts`).
 */

import type { AgentDefinition, AuditEnvelope } from "@yourfriendaaron/capability";
import type { ReadAgentSpend } from "../src/domain/cloud-agents.js";
import type { AgentCapabilityStores } from "../src/capabilities/agents/agents.js";
import type {
  AgentDefinitionRow,
  AgentEnvelopeRow,
  AgentRequestRow,
  AgentStore,
  CloudAgentRow,
  WorkerEnvelopeRow,
} from "../src/db/agents/store.js";
import type { GrantRow, GrantStore, RoleRow } from "../src/db/identity/grants.js";
import type { ServicePrincipalRow } from "../src/db/identity/protocol.js";
import type { MandateRow, MandateStore } from "../src/db/agents/mandates.js";
import type { InboxItemRow, InboxStore, StagedKernelNotification } from "../src/db/inbox/inbox.js";

export const SPONSOR = "usr_01K9SP0NS0R0000000000000";
export const MAINTAINER = "usr_01K9MA1NTA1NER00000000000";
export const REQUESTER = "usr_01K9REQVESTER00000000000";
export const NOMINEE = "usr_01K9N0M1NEE0000000000000";
export const STRANGER = "usr_01K9STRANGER0000000000000";
export const ADMIN = "usr_01K9ADM1N000000000000000";
export const NOTES_SERVICE = "svc_01K9N0TESSERV1CE000000000";

export const AGENT_GRANT = ["notes:read", "notes:write"];

export const DEFINITION: AgentDefinition = {
  name: "note_tidier",
  version: "1.0.0",
  app: "notes",
  purpose: "Tidy a person's notes when they ask.",
  instructions: "Merge duplicate notes; never delete one.",
  model_policy: { model: "fixture-model", max_output_tokens: 1000 },
  offered_capabilities: ["notes.write_note", "notes.list_notes"],
  trigger_kinds: ["mention"],
  authority_modes: ["on_request"],
  read_set: { resource_types: ["notes.note"], data_classes: ["internal"] },
  limits: { model_budget_per_day_micro: 2_000_000, max_rounds: 10, wall_clock_seconds: 600 },
  evals: [],
  execution_profile: {
    native_tools: ["notes.write_note", "notes.list_notes"],
    network: ["fixture-provider"],
    credential_destinations: [],
    storage: ["notes"],
    retention_days: 30,
  },
};

export interface MemoryAgentStore extends AgentStore {
  readonly definitions: Map<string, AgentDefinitionRow>;
  readonly agents: Map<string, CloudAgentRow>;
  readonly principals: Map<string, ServicePrincipalRow>;
  readonly requests: Map<string, AgentRequestRow>;
  readonly envelopes: Map<string, AgentEnvelopeRow>;
  /** Worker envelopes' records, by envelope id. */
  readonly workers: Map<string, WorkerEnvelopeRow>;
  /** Every envelope row locked, in order. */
  readonly locks: string[];
}

export function memoryAgentStore(principals: Map<string, ServicePrincipalRow> = new Map()): MemoryAgentStore {
  const definitions = new Map<string, AgentDefinitionRow>();
  const agents = new Map<string, CloudAgentRow>();
  const requests = new Map<string, AgentRequestRow>();
  const envelopes = new Map<string, AgentEnvelopeRow>();
  const workers = new Map<string, WorkerEnvelopeRow>();
  const locks: string[] = [];
  const change = (id: string, when: (row: CloudAgentRow) => boolean, to: (row: CloudAgentRow) => Partial<CloudAgentRow>) => {
    const row = agents.get(id);
    if (row === undefined || !when(row)) return Promise.resolve(undefined);
    const next = { ...row, ...to(row) };
    agents.set(id, next);
    return Promise.resolve({ ...next });
  };
  return {
    definitions,
    agents,
    principals,
    requests,
    envelopes,
    findDefinition: async (hash) => definitions.get(hash),
    insertDefinition: async (row) => {
      const clash = [...definitions.values()].some(
        (other) => other.hash === row.hash || (other.app === row.app && other.name === row.name && other.version === row.version),
      );
      if (clash) return false;
      definitions.set(row.hash, row);
      return true;
    },
    findAgent: async (id) => {
      const row = agents.get(id);
      return row === undefined ? undefined : { ...row };
    },
    // As the SQL store: the row's names and people, in draft, nothing else.
    insertAgent: async (row) => {
      agents.set(row.id, {
        ...row,
        nomineeSub: undefined,
        lifecycle: "draft",
        pausedAt: undefined,
        pauseReason: undefined,
        activatedAt: undefined,
        retiredAt: undefined,
      });
    },
    createAgentPrincipal: async (input) => {
      const agent = agents.get(input.id);
      const definition = agent === undefined ? undefined : definitions.get(agent.definitionHash);
      if (agent === undefined || definition === undefined || principals.has(input.id)) return undefined;
      const row: ServicePrincipalRow = {
        id: input.id,
        name: input.name,
        scopes: [...definition.grantScopes],
        clientSecretHash: input.clientSecretHash,
        clientSecretMac: input.clientSecretMac,
        revokedAt: undefined,
        suspendedAt: undefined,
      };
      principals.set(input.id, row);
      return row;
    },
    activate: (id, at) => change(id, (row) => row.lifecycle === "draft", () => ({ lifecycle: "active", activatedAt: at })),
    retire: (id, at) => change(id, (row) => row.lifecycle !== "retired", () => ({ lifecycle: "retired", retiredAt: at })),
    pause: (id, at) =>
      change(id, (row) => row.pausedAt === undefined && row.lifecycle !== "retired", () => ({ pausedAt: at, pauseReason: "paused" })),
    resume: (id) =>
      change(id, (row) => row.pauseReason === "paused" && row.sponsorSub !== undefined, () => ({ pausedAt: undefined, pauseReason: undefined })),
    nominate: (id, nomineeSub) => change(id, (row) => row.lifecycle !== "retired", () => ({ nomineeSub })),
    removeSponsor: (id, at) =>
      change(
        id,
        (row) => row.sponsorSub !== undefined && row.lifecycle !== "retired",
        (row) => ({ sponsorSub: undefined, pausedAt: row.pausedAt ?? at, pauseReason: row.pauseReason ?? "sponsor_left" }),
      ),
    acceptSponsorship: (id, nomineeSub) =>
      change(
        id,
        (row) => row.nomineeSub === nomineeSub && row.lifecycle !== "retired",
        (row) => ({
          sponsorSub: row.nomineeSub,
          nomineeSub: undefined,
          ...(row.pauseReason === "sponsor_left" ? { pausedAt: undefined, pauseReason: undefined } : {}),
        }),
      ),
    agentsSponsoredBy: async (sponsorSub) =>
      [...agents.values()].filter((row) => row.sponsorSub === sponsorSub).map((row) => row.id).sort(),
    listAgents: async () =>
      [...agents.values()]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((row) => ({ agent: { ...row }, version: definitions.get(row.definitionHash)?.version ?? "" })),
    pauseAllActive: async (at) => {
      const paused: CloudAgentRow[] = [];
      for (const [id, row] of [...agents].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        if (row.lifecycle !== "active" || row.pausedAt !== undefined) continue;
        const next = { ...row, pausedAt: at, pauseReason: "paused" as const };
        agents.set(id, next);
        paused.push({ ...next });
      }
      return paused;
    },
    findRequest: async (id) => requests.get(id),
    hasRequestFrom: async (agentId, requesterSub) =>
      [...requests.values()].some((row) => row.agentId === agentId && row.requesterSub === requesterSub && row.revokedAt === undefined),
    insertRequest: async (row) => {
      requests.set(row.id, row);
    },
    findEnvelope: async (id) => {
      const row = envelopes.get(id);
      return row === undefined ? undefined : { ...row };
    },
    insertEnvelope: async (row) => {
      envelopes.set(row.id, row);
    },
    revokeEnvelope: async (id, reason, at) => {
      const row = envelopes.get(id);
      if (row === undefined || row.revokedAt !== undefined) return undefined;
      const next = { ...row, revokedAt: at, revokedReason: reason };
      envelopes.set(id, next);
      return next;
    },
    activeAgentsOfDefinition: async (app, name) =>
      [...agents.values()]
        .filter((row) => row.lifecycle === "active" && definitions.get(row.definitionHash)?.app === app && definitions.get(row.definitionHash)?.name === name)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((row) => ({ ...row })),
    revokeAgentEnvelopes: async (agentId, reason, at) => {
      let revoked = 0;
      for (const [id, row] of envelopes) {
        if (row.agentId !== agentId || row.revokedAt !== undefined) continue;
        envelopes.set(id, { ...row, revokedAt: at, revokedReason: reason });
        revoked += 1;
      }
      return revoked;
    },
    childEnvelopes: async (parentId) =>
      [...envelopes.values()].filter((row) => row.parentEnvelopeId === parentId).sort((a, b) => a.id.localeCompare(b.id)),
    lockEnvelope: async (id) => {
      locks.push(id);
    },
    lockMandatedTasks: async (chainId, mandateIds, input) => {
      locks.push(`mandate_tasks:${chainId}`);
      const tasks = [...envelopes.values()].filter(
        (row) => row.mode === "mandated" && row.mandateId !== undefined && mandateIds.includes(row.mandateId) && row.parentEnvelopeId === undefined,
      );
      return {
        running: tasks.filter((row) => row.revokedAt === undefined && row.expiresAt.getTime() > input.at.getTime()).length,
        opened: tasks.filter((row) => row.createdAt.getTime() >= input.since.getTime()).length,
      };
    },
    insertWorkerEnvelope: async (row) => {
      if (workers.has(row.envelopeId) || [...workers.values()].some((other) => other.parentEnvelopeId === row.parentEnvelopeId && other.taskId === row.taskId)) {
        throw new Error("duplicate key value violates unique constraint uq_agent_worker_envelope_task");
      }
      workers.set(row.envelopeId, structuredClone(row));
    },
    findWorkerEnvelope: async (envelopeId) => {
      const row = workers.get(envelopeId);
      return row === undefined ? undefined : structuredClone(row);
    },
    findWorkerByTask: async (parentEnvelopeId, taskId) =>
      [...workers.values()].find((row) => row.parentEnvelopeId === parentEnvelopeId && row.taskId === taskId),
    workers,
    locks,
  };
}

export interface MemoryGrants extends GrantStore {
  /** Grants `role` (one of `roles`) on `app` to `subject`. */
  give(subject: string, app: string, role: string): void;
  take(subject: string, app: string, role: string): void;
}

/** The fixture's roles: `notes.user` grants what the agent's grant draws on; `notes.viewer` only reads. */
export function memoryGrants(users: readonly string[]): MemoryGrants {
  const roles: RoleRow[] = [
    { id: "role_notes_user", appId: "app_notes", appName: "notes", name: "notes.user", defaultScopes: ["notes:read", "notes:write"] },
    { id: "role_notes_viewer", appId: "app_notes", appName: "notes", name: "notes.viewer", defaultScopes: ["notes:read"] },
    { id: "role_crm_user", appId: "app_crm", appName: "crm", name: "crm.user", defaultScopes: ["crm:read"] },
  ];
  const held: GrantRow[] = [];
  const unused = () => Promise.reject(new Error("not used by these tests"));
  const roleNamed = (app: string, role: string) => {
    const found = roles.find((candidate) => candidate.appName === app && candidate.name === role);
    if (found === undefined) throw new Error(`no fixture role ${role}`);
    return found;
  };
  const store: MemoryGrants = {
    give(subject, app, role) {
      const found = roleNamed(app, role);
      held.push({
        userSubject: subject,
        appId: found.appId,
        appName: app,
        roleId: found.id,
        roleName: found.name,
        grantedBy: ADMIN,
        grantedAt: new Date(0),
      });
    },
    take(subject, app, role) {
      const index = held.findIndex((row) => row.userSubject === subject && row.appName === app && row.roleName === role);
      if (index >= 0) held.splice(index, 1);
    },
    findAppByName: unused,
    findUserBySubject: async (subject) => (users.includes(subject) ? { subject } : undefined),
    upsertApp: unused,
    listRoles: async () => roles,
    findRole: unused,
    upsertRole: unused,
    grantRole: unused,
    revokeRole: unused,
    countHoldersForUpdate: unused,
    listGrantsForSubject: async (subject) => held.filter((row) => row.userSubject === subject),
    listScopesForSubject: async (subject, app) => [
      ...new Set(
        held
          .filter((row) => row.userSubject === subject && row.appName === app)
          .flatMap((row) => roles.find((role) => role.id === row.roleId)?.defaultScopes ?? []),
      ),
    ],
    listRoleNamesForSubject: async (subject, app) =>
      [...new Set(held.filter((row) => row.userSubject === subject && (app === undefined || row.appName === app)).map((row) => row.roleName))].sort(),
  };
  return store;
}

/** The stores the agent capabilities build, all in memory; `budgets` records each model budget set. */
export function memoryAgentCapabilityStores(input: {
  agents: MemoryAgentStore;
  grants: GrantStore;
  bindings?: Record<string, string>;
  /** The mandates a mandated envelope stands on (as-8wp.5). */
  mandates?: MandateStore;
  /** The agent ledger's spend read the registry's spend today comes from; absent, nothing was spent. */
  spend?: ReadAgentSpend;
  /** The people's display names; a subject absent here has none. */
  labels?: Record<string, string>;
}): AgentCapabilityStores & { budgets: { agent_sub: string; currency: string; per_day_micro: number }[]; audited: AuditEnvelope[] } {
  const budgets: { agent_sub: string; currency: string; per_day_micro: number }[] = [];
  const audited: AuditEnvelope[] = [];
  return {
    spend: input.spend ?? (async () => []),
    appendAudit: async (envelope) => {
      audited.push(envelope);
    },
    audited,
    peopleLabels: async (subjects) => new Map(subjects.map((subject) => [subject, input.labels?.[subject] ?? null])),
    agents: input.agents,
    principals: { findById: async (id) => input.agents.principals.get(id) },
    grants: input.grants,
    ...(input.mandates === undefined ? {} : { mandates: input.mandates }),
    boundApp: async (serviceId) => input.bindings?.[serviceId],
    setModelBudget: async ({ agent_sub, currency, per_day_micro }) => {
      budgets.push({ agent_sub, currency, per_day_micro });
    },
    budgets,
  };
}

/**
 * Mandates in memory (as-8wp.3): the mandate store's conditional moves as
 * the SQL store makes them (`db/agents/mandates.ts`, pinned against a real
 * database in `live/mandates.test.ts`). `definitionApp` answers an app's list
 * scope from the agent store's definitions.
 */
export interface MemoryMandateStore extends MandateStore {
  readonly rows: Map<string, MandateRow>;
}

export function memoryMandateStore(agents: MemoryAgentStore): MemoryMandateStore {
  const rows = new Map<string, MandateRow>();
  const move = (id: string, when: (row: MandateRow) => boolean, to: (row: MandateRow) => Partial<MandateRow>) => {
    const row = rows.get(id);
    if (row === undefined || !when(row)) return undefined;
    const next = { ...row, ...to(row) };
    rows.set(id, next);
    return { ...next };
  };
  const all = () => [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    rows,
    find: async (id) => {
      const row = rows.get(id);
      return row === undefined ? undefined : structuredClone(row);
    },
    successorOf: async (id) => {
      const row = [...rows.values()].find((candidate) => candidate.predecessorId === id && candidate.signedAt !== undefined);
      return row === undefined ? undefined : structuredClone(row);
    },
    insert: async (row) => {
      rows.set(row.id, {
        ...structuredClone(row),
        requiredRoles: undefined,
        state: "draft",
        challengeSpentAt: undefined,
        signedAt: undefined,
        revokedAt: undefined,
        revokedBy: undefined,
        lastReviewedAt: undefined,
        reviewDueAt: undefined,
        reviewOverdueAt: undefined,
        reviewPostedFor: undefined,
        digestPostedAt: undefined,
      });
    },
    sign: async (id, input) =>
      move(
        id,
        (row) =>
          row.state === "draft" &&
          row.challengeId === input.challengeId &&
          row.challengeSpentAt === undefined &&
          row.challengeExpiresAt.getTime() > input.at.getTime(),
        () => ({
          state: "active",
          signedAt: input.at,
          challengeSpentAt: input.at,
          requiredRoles: [...input.requiredRoles],
          reviewDueAt: input.reviewDueAt,
        }),
      ),
    markReplaced: async (id) => move(id, (row) => row.state === "active", () => ({ state: "replaced" })),
    revoke: async (id, by, at) =>
      move(id, (row) => row.state === "draft" || row.state === "active", () => ({ state: "revoked", revokedAt: at, revokedBy: by })),
    expireDue: async (now, limit) =>
      all()
        .filter(
          (row) =>
            (row.state === "active" && row.notAfter.getTime() <= now.getTime()) ||
            (row.state === "draft" && row.challengeExpiresAt.getTime() <= now.getTime()),
        )
        .slice(0, limit)
        .map((row) => move(row.id, () => true, () => ({ state: "expired" })) as MandateRow),
    list: async (scope, filter, page) => {
      const visible = all()
        .filter((row) => filter.states === undefined || filter.states.includes(row.state))
        .filter((row) => {
          if (scope.kind === "all") return true;
          if (scope.kind === "app") return agents.definitions.get(row.definitionHash)?.app === scope.app;
          return row.grantorSub === scope.subject || row.agentIds.some((id) => scope.agentIds.includes(id));
        })
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
      return { items: visible.slice(page.offset, page.offset + page.limit), total: visible.length };
    },
    completeReview: async (id, at, nextDueAt) =>
      move(id, (row) => row.state === "active", () => ({ lastReviewedAt: at, reviewDueAt: nextDueAt, reviewOverdueAt: undefined })),
    reviewsDue: async (now, limit) =>
      all()
        .filter(
          (row) =>
            row.state === "active" &&
            row.reviewDueAt !== undefined &&
            row.reviewDueAt.getTime() <= now.getTime() &&
            row.reviewPostedFor?.getTime() !== row.reviewDueAt.getTime(),
        )
        .slice(0, limit),
    markReviewPosted: async (id, dueAt) =>
      move(
        id,
        (row) => row.reviewDueAt?.getTime() === dueAt.getTime() && row.reviewPostedFor?.getTime() !== dueAt.getTime(),
        () => ({ reviewPostedFor: dueAt }),
      ) !== undefined,
    reviewsOverdue: async (now, overdueSeconds, limit) =>
      all()
        .filter(
          (row) =>
            row.state === "active" &&
            row.reviewOverdueAt === undefined &&
            row.reviewDueAt !== undefined &&
            row.reviewPostedFor?.getTime() === row.reviewDueAt.getTime() &&
            row.reviewDueAt.getTime() + overdueSeconds * 1000 <= now.getTime(),
        )
        .slice(0, limit),
    markReviewOverdue: async (id, at) => move(id, (row) => row.reviewOverdueAt === undefined, () => ({ reviewOverdueAt: at })) !== undefined,
    digestsDue: async (now, dayStart, limit) =>
      all()
        .filter(
          (row) =>
            row.state === "active" &&
            row.grant.notification === "daily_digest" &&
            row.notBefore.getTime() <= now.getTime() &&
            row.notAfter.getTime() > now.getTime() &&
            (row.digestPostedAt === undefined || row.digestPostedAt.getTime() < dayStart.getTime()),
        )
        .slice(0, limit),
    markDigestPosted: async (id, at) =>
      move(
        id,
        (row) => row.state === "active" && (row.digestPostedAt === undefined || row.digestPostedAt.getTime() < at.getTime()),
        () => ({ digestPostedAt: at }),
      ) !== undefined,
  };
}

/** The kernel's own inbox items and staged notifications in memory, for the mandate step and review. */
export interface MemoryKernelInbox extends InboxStore {
  readonly items: Map<string, InboxItemRow>;
  readonly notifications: StagedKernelNotification[];
}

export function memoryKernelInbox(people: readonly string[]): MemoryKernelInbox {
  const items = new Map<string, InboxItemRow>();
  const notifications: StagedKernelNotification[] = [];
  const unused = () => Promise.reject(new Error("not used by these tests"));
  return {
    items,
    notifications,
    find: async (id) => items.get(id),
    findByRef: async (app, kind, refId) =>
      [...items.values()].find((item) => item.app === app && item.kind === kind && item.refId === refId),
    insert: async (item) => {
      const held = [...items.values()].find((row) => row.app === item.app && row.kind === item.kind && row.refId === item.refId);
      if (held !== undefined) return { row: held, inserted: false };
      const row: InboxItemRow = {
        ...item,
        status: "open",
        resolvedAt: undefined,
        resolvedBy: undefined,
        outcomeDeliveredAt: undefined,
        deliveryAttempts: 0,
        nextDeliveryAt: undefined,
      };
      items.set(row.id, row);
      return { row, inserted: true };
    },
    replacePayload: unused,
    listFor: async (recipientSub) => {
      const mine = [...items.values()].filter((item) => item.recipientSub === recipientSub);
      return { items: mine, total: mine.length };
    },
    issueChallenge: unused,
    liveChallenge: unused,
    findChallenge: unused,
    voidChallenges: unused,
    spendChallenge: unused,
    resolve: async (id, status, by, at) => {
      const item = items.get(id);
      if (item === undefined || item.status !== "open") return false;
      items.set(id, { ...item, status, resolvedBy: by, resolvedAt: at });
      return true;
    },
    dueToLapse: async () => [],
    undelivered: async () => [],
    markDelivered: unused,
    markDeliveryFailed: unused,
    rolesOf: async () => [],
    boundAppOf: async () => undefined,
    isKernelUser: async (subject) => people.includes(subject),
    stageNotification: async (notification) => {
      if (!notifications.some((row) => row.kind === notification.kind && row.idempotencyKey === notification.idempotencyKey)) {
        notifications.push(notification);
      }
    },
  };
}
