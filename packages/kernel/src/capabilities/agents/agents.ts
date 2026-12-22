/**
 * The cloud-agent capabilities (as-fsy.3, as-fsy.4): the agent registry, a
 * cloud agent's lifecycle and people, request records and authority
 * envelopes. Every name is a placeholder: the scopes in `KERNEL_AGENT_NAMES`, the capabilities in `AGENT_CAPABILITY_NAMES`.
 *
 * - `register_agent_definition`: the app's service principal at deploy, for
 *   its bound app only; idempotent on the definition's hash.
 * - `create_cloud_agent`: a kernel administrator's `PRINCIPAL_WRITE`, which no
 *   machine holds: it mints a principal and returns its secret once (`SEC-05`).
 * - `activate_cloud_agent`, `retire_cloud_agent`, `nominate_agent_sponsor`,
 *   `remove_agent_sponsor`: a kernel administrator's (`CLOUD_AGENT_MANAGE`).
 * - `pause_cloud_agent`, `resume_cloud_agent`: the sponsor, the maintainer or
 *   an administrator. Pause revokes no token; the live checks read it.
 * - `accept_agent_sponsorship`: the nominee alone.
 * - `create_agent_request`: the requester, as a person or through an app
 *   acting for them; it mints the envelope in the same unit.
 * - `open_mandated_envelope`, `open_own_account_envelope`,
 *   `open_mitigation_envelope` (`CAP-31c`): an app's service
 *   principal, for one task of an active agent of its bound app (`IDN-14c`, `IDN-14d`).
 * - `open_worker_envelope`: an app's service principal, for a worker task of
 *   an orchestrator's envelope of its bound app, narrowed from it (`IDN-14e`).
 * - `create_cloud_agent` and `activate_cloud_agent` take a fleet's `agents`
 *   array, and `pause_cloud_agent` a `definition_name` (`IDN-13`).
 * - `introspect_agent_envelope`, `revoke_agent_envelope`: an app's service
 *   principal for an envelope naming its app; the requester may revoke too.
 * - `list_cloud_agents`: the registry, every cloud agent with its people,
 *   lifecycle, pause, version and spend today, under
 *   `kernel:agent_registry.read`; `pause_all_cloud_agents`: every active agent
 *   paused at once, under `CLOUD_AGENT_MANAGE`, with one audit row per agent
 *   paused beside the call's own. Both are a kernel administrator's.
 *
 * Each handler writes through the invocation's unit, so the change and the
 * pipeline's audit row, which names the acting principal, commit together
 * (`AUD-10`). None is on the agent surface: an agent reaches none of these.
 */

import { z } from "zod";
import {
  BoundedJsonObject,
  DATA_CLASS_ORDER,
  DomainError,
  Forbidden,
  InternalError,
  NotFound,
  agentLedgerWindow,
  isDelegated,
  reachedByAgent,
  resourceTypes,
  secretShapeIn,
} from "@yourfriendaaron/capability";
import type { AuditEnvelope, EvalThresholds, InvocationContext, Registry } from "@yourfriendaaron/capability";
import { KERNEL_APP, KERNEL_SCOPES } from "../../identity/scopes.js";
import { createAgentStore } from "../../db/agents/store.js";
import type { AgentStore, CloudAgentRow } from "../../db/agents/store.js";
import { createGrantStore } from "../../db/identity/grants.js";
import type { GrantStore } from "../../db/identity/grants.js";
import { createServicePrincipalStore } from "../../db/identity/protocol.js";
import type { ServicePrincipalStore } from "../../db/identity/protocol.js";
import { callerApp as boundCallerApp, createServiceBindings } from "../../domain/caller-app.js";
import type { CallerAppOptions } from "../../domain/caller-app.js";
import type { SqlClient } from "../../db-client.js";
import { registerAgentDefinition } from "../../domain/agent-definitions.js";
import {
  acceptAgentSponsorship,
  activateCloudAgent,
  activateCloudAgents,
  createCloudAgent,
  createCloudAgents,
  listCloudAgents,
  nominateAgentSponsor,
  pauseAllCloudAgents,
  pauseCloudAgent,
  pauseCloudAgentsOfDefinition,
  removeAgentSponsor,
  resumeCloudAgent,
  retireCloudAgent,
} from "../../domain/cloud-agents.js";
import type { ReadAgentSpend, SetModelBudget } from "../../domain/cloud-agents.js";
import {
  agentModelDayRemaining,
  agentTaskBucketSubject,
  openAgentTaskBucket,
  readAgentLedgerBuckets,
  readAgentSpend,
  setAgentModelBudget,
} from "../../domain/agent-ledger.js";
import type { AgentLedgerBucketRow } from "../../domain/agent-ledger.js";
import { appendAuditEntry, createAuditStore, fitOwnRow } from "../../domain/audit.js";
import { prefixedId } from "../../id/ulid.js";
import { newRequestId } from "../../ids.js";
import { createAgentRequest } from "../../domain/agent-requests.js";
import {
  introspectEnvelope,
  openMandatedEnvelope,
  openMitigationEnvelope,
  openOwnAccountEnvelope,
  openWorkerEnvelope,
  revokeEnvelope,
} from "../../domain/envelopes.js";
import type { WorkerAllowanceLedger } from "../../domain/envelopes.js";
import type { AgentEnvelopeRow } from "../../db/agents/store.js";
import { createMandateStore } from "../../db/agents/mandates.js";
import type { MandateStore } from "../../db/agents/mandates.js";
import type { ClientSecretMac } from "../../protocol/client-secret-mac.js";
import { unitOf } from "../unit.js";

const agentResources = resourceTypes("kernel", "agent_definition", "cloud_agent", "agent_request", "agent_envelope");
// Placeholder names (ask list: new scope or capability names), each a string
// constant so the source-reach walk reads the define blocks (`CAP-08`).
const REGISTER_DEFINITION = "register_agent_definition";
const CREATE_AGENT = "create_cloud_agent";
const ACTIVATE_AGENT = "activate_cloud_agent";
const PAUSE_AGENT = "pause_cloud_agent";
const RESUME_AGENT = "resume_cloud_agent";
const RETIRE_AGENT = "retire_cloud_agent";
const NOMINATE_SPONSOR = "nominate_agent_sponsor";
const ACCEPT_SPONSORSHIP = "accept_agent_sponsorship";
const REMOVE_SPONSOR = "remove_agent_sponsor";
const CREATE_REQUEST = "create_agent_request";
const INTROSPECT_ENVELOPE = "introspect_agent_envelope";
const REVOKE_ENVELOPE = "revoke_agent_envelope";
const OPEN_MANDATED_ENVELOPE = "open_mandated_envelope";
const OPEN_OWN_ACCOUNT_ENVELOPE = "open_own_account_envelope";
const OPEN_MITIGATION_ENVELOPE = "open_mitigation_envelope";
const OPEN_WORKER_ENVELOPE = "open_worker_envelope";
const LIST_AGENTS = "list_cloud_agents";
const PAUSE_ALL = "pause_all_cloud_agents";

/** The cloud-agent capability names, here and nowhere else in the kernel; the director settles them. */
export const AGENT_CAPABILITY_NAMES = {
  register_definition: REGISTER_DEFINITION,
  create_agent: CREATE_AGENT,
  activate_agent: ACTIVATE_AGENT,
  pause_agent: PAUSE_AGENT,
  resume_agent: RESUME_AGENT,
  retire_agent: RETIRE_AGENT,
  nominate_sponsor: NOMINATE_SPONSOR,
  accept_sponsorship: ACCEPT_SPONSORSHIP,
  remove_sponsor: REMOVE_SPONSOR,
  create_request: CREATE_REQUEST,
  introspect_envelope: INTROSPECT_ENVELOPE,
  revoke_envelope: REVOKE_ENVELOPE,
  open_mandated_envelope: OPEN_MANDATED_ENVELOPE,
  open_own_account_envelope: OPEN_OWN_ACCOUNT_ENVELOPE,
  open_mitigation_envelope: OPEN_MITIGATION_ENVELOPE,
  open_worker_envelope: OPEN_WORKER_ENVELOPE,
  list_agents: LIST_AGENTS,
  pause_all: PAUSE_ALL,
} as const;

/** The stores a handler reads and writes, built from the invocation's unit. */
export interface AgentCapabilityStores {
  agents: AgentStore;
  principals: Pick<ServicePrincipalStore, "findById">;
  grants: GrantStore;
  /** The caller's bound app (`kernel.service_app_binding`), never the input's; `callerApp` reads it as `boundAppOf`. */
  boundApp(serviceId: string): Promise<string | undefined>;
  /** The mandates a mandated envelope stands on; absent, a mandated envelope reads as unknown. */
  mandates?: Pick<MandateStore, "find" | "successorOf">;
  /** The agent ledger's daily model budget for one agent (`domain/agent-ledger.ts`). */
  setModelBudget: SetModelBudget;
  /** The ledger a worker's allowance is read from and booked in (`CAP-18b`); absent, a worker opens with no task bucket. */
  ledger?: WorkerAllowanceLedger;
  /** Settled spend per agent over a window, the agent ledger's (`read_agent_spend`); the registry's spend today. */
  spend?: ReadAgentSpend;
  /** Appends one kernel audit row on the invocation's unit, so it commits with the change (`AUD-10`). */
  appendAudit?: (envelope: AuditEnvelope) => Promise<void>;
  /** Each kernel user's display name, else email; `null` for a subject the kernel holds no person for. */
  peopleLabels?: (subjects: readonly string[]) => Promise<Map<string, string | null>>;
}

/**
 * The calling app's orchestrator task's bucket and the agent's UTC-day one, on
 * the invocation's unit. The task's stands from the day its first worker
 * opened it; a task that holds several days' answers the one with the least
 * room, since a reservation books them all.
 */
export function sqlWorkerAllowanceLedger(handle: SqlClient): WorkerAllowanceLedger {
  const room = (bucket: AgentLedgerBucketRow) => bucket.limit_micro - bucket.reserved_micro - bucket.settled_micro;
  return {
    agentDayRemaining: ({ agentSub, currency, now }) => agentModelDayRemaining(handle, { agent_sub: agentSub, currency, now }),
    async taskBucketLimit({ app, taskId, currency }) {
      const open = (await readAgentLedgerBuckets(handle, { kind: "task", subject: agentTaskBucketSubject(app, taskId) })).filter(
        (bucket) => bucket.window_kind === "utc_day" && bucket.currency === currency && bucket.direction === "out",
      );
      if (open.length === 0) return undefined;
      return Number(open.reduce((least, bucket) => (room(bucket) < room(least) ? bucket : least)).limit_micro);
    },
    openTaskBucket: ({ app, taskId, currency, limitMicro, now }) =>
      openAgentTaskBucket(handle, { app, task_id: taskId, window_kind: "utc_day", window_start: agentLedgerWindow("utc_day", now).start, currency, limit_micro: limitMicro, limit_count: null, now }),
  };
}

export function sqlAgentStores(handle: SqlClient): AgentCapabilityStores {
  return {
    agents: createAgentStore(handle),
    principals: createServicePrincipalStore(handle),
    grants: createGrantStore(handle),
    mandates: createMandateStore(handle),
    boundApp: createServiceBindings(handle).boundAppOf,
    setModelBudget: (input) => setAgentModelBudget(handle, input),
    ledger: sqlWorkerAllowanceLedger(handle),
    spend: (input) => readAgentSpend(handle, input),
    appendAudit: async (envelope) => {
      await appendAuditEntry(createAuditStore(handle), await fitOwnRow(envelope));
    },
    peopleLabels: async (subjects) => {
      const { rows } = await handle.query(
        `SELECT subject, COALESCE(display_name, email) AS label FROM kernel.kernel_user WHERE subject = ANY($1::text[])`,
        [[...subjects]],
      );
      const labels = new Map<string, string | null>(subjects.map((subject) => [subject, null]));
      for (const row of rows) labels.set(String(row["subject"]), row["label"] === null ? null : String(row["label"]));
      return labels;
    },
  };
}

export interface AgentCapabilityDeps {
  /** Seals each issued agent secret's fast verifier. */
  mac: ClientSecretMac;
  /** Absent, the SQL stores over the invocation's unit; a test passes in-memory ones. */
  stores?: (handle: SqlClient) => AgentCapabilityStores;
  now?: () => Date;
  /** The build the kernel's own audit rows name (`AUD-06`): `pause_all_cloud_agents` writes one per agent it paused. */
  buildStamp?: () => string;
}

const appName = z.string().max(64).regex(/^[a-z][a-z0-9-]*$/);
const qualifiedCapability = z.string().max(128).regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/);
const qualifiedResource = z.string().max(128).regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/);
const readSetSchema = z.strictObject({
  resource_types: z.array(qualifiedResource).max(64),
  data_classes: z.array(z.enum(DATA_CLASS_ORDER)).max(4),
});

/** `AgentDefinition`, as the file in the app's repository states it. */
const definitionSchema = z.strictObject({
  name: z.string().max(64).regex(/^[a-z][a-z0-9_]*$/),
  version: z.string().max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  app: appName,
  purpose: z.string().min(1).max(2000),
  instructions: z.string().min(1).max(50_000),
  model_policy: z.strictObject({ model: z.string().min(1).max(128), max_output_tokens: z.number().int().positive() }),
  offered_capabilities: z.array(qualifiedCapability).min(1).max(256),
  // `CNT-08`: a recorded contact's verified inbound starts or resumes its task.
  trigger_kinds: z.array(z.enum(["record_change", "schedule", "mention", "contact_message", "timer"])).max(5),
  authority_modes: z.array(z.enum(["on_request", "mandated", "own_account"])).min(1).max(3),
  read_set: readSetSchema,
  limits: z.strictObject({
    model_budget_per_day_micro: z.number().int().nonnegative(),
    // `MCP-31`: the round at max_rounds is the closing round, which calls no tool; one round before it can.
    max_rounds: z.number().int().min(2),
    wall_clock_seconds: z.number().int().positive(),
  }),
  evals: z.array(z.string().min(1).max(512)).max(256),
  // `WF-27`: the eval runner refuses a pass^k under 0.8; the kernel refuses it at registration too.
  eval_thresholds: z
    .strictObject({
      pass_k: z.number().min(0.8).max(1),
      max_cost_micro_per_task: z.number().int().nonnegative().optional(),
      max_rounds_per_task: z.number().int().positive().optional(),
    })
    .optional(),
  timers: z
    .array(z.strictObject({ resource_type: qualifiedResource, field: z.string().min(1).max(64).regex(/^[a-z][a-z0-9_]*$/) }))
    .min(1)
    .max(32)
    .optional(),
  own_account_capabilities: z.array(qualifiedCapability).max(256).optional(),
  // `SEC-31b`: the widest harness profile its tasks start under; names only, never a credential.
  execution_profile: z.strictObject({
    native_tools: z.array(z.string().min(1).max(128)).max(256),
    network: z.array(z.string().min(1).max(253)).max(64),
    credential_destinations: z.array(z.string().min(1).max(253)).max(64),
    storage: z.array(z.string().min(1).max(128)).max(16),
    retention_days: z.number().int().nonnegative().max(36_500),
  }),
}).superRefine((d, ctx) => {
  // A timer names a record the agent may read, and fires only for a definition that takes timer triggers.
  if (d.timers === undefined) return;
  if (!d.trigger_kinds.includes("timer")) ctx.addIssue({ code: "custom", path: ["timers"], message: "timers need the timer trigger kind" });
  for (const [i, t] of d.timers.entries()) {
    if (!d.read_set.resource_types.includes(t.resource_type)) {
      ctx.addIssue({ code: "custom", path: ["timers", i, "resource_type"], message: "a timer's resource type is in the read set" });
    }
  }
});

/** The thresholds with absent bounds left absent, so they hash as the app's file states them. */
function presentOnly(t: { pass_k: number; max_cost_micro_per_task?: number | undefined; max_rounds_per_task?: number | undefined }): EvalThresholds {
  return {
    pass_k: t.pass_k,
    ...(t.max_cost_micro_per_task === undefined ? {} : { max_cost_micro_per_task: t.max_cost_micro_per_task }),
    ...(t.max_rounds_per_task === undefined ? {} : { max_rounds_per_task: t.max_rounds_per_task }),
  };
}

const agentId = z.string().max(30).regex(/^agt_[0-9A-HJKMNP-TV-Z]{26}$/);
const envelopeId = z.string().max(30).regex(/^env_[0-9A-HJKMNP-TV-Z]{26}$/);
const subject = z.string().min(1).max(256);
const mandateId = z.string().max(30).regex(/^mdt_[0-9A-HJKMNP-TV-Z]{26}$/);
/** The app's own id for the agent task: plain text never read as anything else. */
const taskId = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_:.-]*$/);
const reservationId = z.string().max(30).regex(/^rsv_[0-7][0-9A-HJKMNP-TV-Z]{25}$/, "a reservation id is `rsv_` + a canonical ULID");
const definitionName = z.string().max(64).regex(/^[a-z][a-z0-9_]*$/);

/** The most agents one fleet create or activate takes (`IDN-13`, `CAP-25`). */
export const FLEET_MAX_BATCH = 100;

/** One agent of a fleet's create; the array is bounded by `max_batch`, never by its schema (`CAP-25`). */
const fleetAgentInput = z.strictObject({
  name: z.string().min(2).max(64),
  sponsor_sub: subject,
  maintainer_sub: subject.optional(),
});

/** A worker task's opened envelope (`IDN-14e`). */
const workerOutput = z.strictObject({
  envelope_id: z.string(),
  parent_envelope_id: z.string(),
  mode: z.enum(["on_request", "mandated", "own_account"]),
  authority_id: z.string(),
  capabilities: z.array(z.string()),
  read_set: z.strictObject({ resource_types: z.array(z.string()), data_classes: z.array(z.enum(DATA_CLASS_ORDER)) }),
  expires_at: z.string(),
});

const invalidInput = (detail: string) => new DomainError({ code: "invalid_input", status: 422, detail });

const mandateStateOutput = z.enum(["draft", "active", "revoked", "replaced", "expired"]);
const coveredEntryOutput = z.strictObject({
  capability: z.string(),
  bounds: z.record(z.string(), z.unknown()),
  targets: z.array(z.strictObject({ resource_type: z.string(), id: z.string(), snapshot_sha256: z.string() })),
  slots: z.array(z.strictObject({ resource_type: z.string(), field: z.string() })),
  mitigation: z.array(z.string()),
});

/** `IDN-14`: the slice-1 fields and, beside them, what the modes add. */
const introspectionOutput = z.strictObject({
  active: z.boolean(),
  envelope_id: z.string(),
  agent_sub: z.string(),
  mode: z.enum(["on_request", "mandated", "own_account"]),
  request_id: z.string(),
  requester_sub: z.string(),
  tenant: z.string(),
  capabilities: z.array(z.string()),
  read_set: z.strictObject({ resource_types: z.array(z.string()), data_classes: z.array(z.enum(DATA_CLASS_ORDER)) }),
  exp: z.number().int(),
  paused: z.boolean(),
  requester_roles: z.array(z.string()),
  required_roles: z.array(z.string()),
  authority_id: z.string(),
  accountable_sub: z.string(),
  accountable_roles: z.array(z.string()),
  /** The cloud agent's sponsor and maintainer (`IDN-13`), each when it has one. */
  sponsor_sub: z.string().optional(),
  maintainer_sub: z.string().optional(),
  entries: z.array(coveredEntryOutput).optional(),
  mitigation: z
    .strictObject({
      reservation_id: z.string(),
      capabilities: z.array(z.string()),
      target: z.strictObject({ resource_type: z.string(), id: z.string() }).optional(),
    })
    .optional(),
  mandate: z
    .strictObject({
      id: z.string(),
      state: mandateStateOutput,
      not_before: z.number().int(),
      not_after: z.number().int(),
      replacement: z.strictObject({ id: z.string(), state: mandateStateOutput, entries: z.array(coveredEntryOutput) }).optional(),
    })
    .optional(),
});

/** An opened envelope, as its app keeps it for the task. */
const openedOutput = z.strictObject({
  envelope_id: z.string(),
  mode: z.enum(["mandated", "own_account"]),
  authority_id: z.string(),
  capabilities: z.array(z.string()),
  read_set: z.strictObject({ resource_types: z.array(z.string()), data_classes: z.array(z.enum(DATA_CLASS_ORDER)) }),
  expires_at: z.string(),
});

function openedView(envelope: AgentEnvelopeRow): z.infer<typeof openedOutput> {
  return {
    envelope_id: envelope.id,
    mode: envelope.mode === "mandated" ? "mandated" : "own_account",
    authority_id: envelope.mandateId ?? envelope.agentId,
    capabilities: [...envelope.capabilities],
    read_set: { resource_types: [...envelope.readSet.resource_types], data_classes: [...envelope.readSet.data_classes] },
    expires_at: envelope.expiresAt.toISOString(),
  };
}

const agentOutput = z.strictObject({
  id: z.string(),
  definition_hash: z.string(),
  app: z.string(),
  name: z.string(),
  sponsor_sub: z.string().nullable(),
  maintainer_sub: z.string().nullable(),
  nominee_sub: z.string().nullable(),
  lifecycle: z.enum(["draft", "active", "retired"]),
  paused_at: z.string().nullable(),
  pause_reason: z.enum(["paused", "sponsor_left"]).nullable(),
});

function agentView(agent: CloudAgentRow): z.infer<typeof agentOutput> {
  return {
    id: agent.id,
    definition_hash: agent.definitionHash,
    app: agent.app,
    name: agent.name,
    sponsor_sub: agent.sponsorSub ?? null,
    maintainer_sub: agent.maintainerSub ?? null,
    nominee_sub: agent.nomineeSub ?? null,
    lifecycle: agent.lifecycle,
    paused_at: agent.pausedAt?.toISOString() ?? null,
    pause_reason: agent.pauseReason ?? null,
  };
}

const unknownAgent = {
  code: "not_found",
  status: 404,
  when: "The id names no cloud agent the kernel holds, or one the caller is not a person of.",
} as const;
const retiredAgent = {
  code: "conflict",
  status: 409,
  when: "The cloud agent is retired, and retire is terminal (kernel.cloud_agent_retired).",
} as const;
const unknownPerson = {
  code: "invalid_input",
  status: 422,
  when: "A named person is not a user the kernel knows.",
} as const;

/** The calling service's bound app, or `callerApp`'s refusal. */
function callerAppOf(stores: AgentCapabilityStores, ctx: InvocationContext, opts: CallerAppOptions): Promise<string> {
  return boundCallerApp({ boundAppOf: (serviceId) => stores.boundApp(serviceId) }, ctx, opts);
}

/** A person, directly or through an app acting for them: the person is `acting_for`. */
function personOf(ctx: InvocationContext, resource: string): string {
  if (ctx.acting_for.type !== "user") throw new NotFound(resource);
  return ctx.acting_for.sub;
}

export function declareAgentCapabilities(deps: AgentCapabilityDeps, registry: Registry): void {
  const now = () => (deps.now ?? (() => new Date()))();
  const storesOf = (ctx: InvocationContext, capability: string): AgentCapabilityStores =>
    (deps.stores ?? sqlAgentStores)(unitOf(ctx, capability));
  const isUser = (stores: AgentCapabilityStores) => async (sub: string) =>
    (await stores.grants.findUserBySubject(sub)) !== undefined;

  registry.define({
    name: REGISTER_DEFINITION,
    title: "Register an agent definition",
    summary:
      "Register one version of an agent definition the calling app deploys, keyed by the hash of its canonical JSON, with the scope list its cloud agents hold; registering the same bytes again changes nothing.",
    required_scope: KERNEL_SCOPES.AGENT_DEFINITION_REGISTER,
    // It writes an agent's grant: no cloud agent reaches it (`IDN-15d`).
    agent_reachable: false,
    audit_action: `kernel.${REGISTER_DEFINITION}`,
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.agent_definition,
    resource_id: ({ output }) => output.hash,
    concurrency: {
      none: true,
      reason: "a version is inserted once under its hash and never updated; a concurrent register of the same bytes reaches the same row",
    },
    surfaces: ["rest", "cli"],
    rest: { method: "POST", path: "/v1/agent-definitions" },
    failure_states: [
      { code: "not_found", status: 404, when: "The caller is a person or a delegated token, not an app's own service principal." },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app, or the definition names another app." },
      {
        code: "invalid_input",
        status: 422,
        when: "The grant names a scope outside the vocabulary, a human-only scope or a kernel scope, a mandate bounds schema is unreadable or names a capability the definition does not offer, or an own-account capability is one it does not offer.",
      },
      {
        code: "conflict",
        status: 409,
        when: "The app already registered this name and version with other bytes, or these bytes with another grant or capability mappings (kernel.agent_definition_registered).",
      },
    ],
    input: z.strictObject({
      definition: definitionSchema,
      /** The committed scope list (`IDN-11`). */
      grant: z.array(z.string().min(1).max(128)).max(64),
      capability_mappings: z
        .array(z.strictObject({ from: qualifiedCapability, to: z.array(qualifiedCapability).max(64) }))
        .max(256)
        .default([]),
      /** Each mandatable capability's bounds JSON Schema, keyed by its qualified name (`IDN-15`). */
      mandate_bounds: z.record(qualifiedCapability, BoundedJsonObject).optional(),
    }),
    output: z.strictObject({ hash: z.string(), outcome: z.enum(["registered", "already_registered"]) }),
    handler: async (input, ctx) => {
      const stores = storesOf(ctx, REGISTER_DEFINITION);
      const callerApp = await callerAppOf(stores, ctx, { resource: agentResources.agent_definition });
      // An absent field stays absent, so the definition hashes as the app's file does.
      const { own_account_capabilities: own, eval_thresholds: thresholds, timers, ...declared } = input.definition;
      return registerAgentDefinition(stores.agents, {
        definition: {
          ...declared,
          ...(own === undefined ? {} : { own_account_capabilities: own }),
          ...(thresholds === undefined ? {} : { eval_thresholds: presentOnly(thresholds) }),
          ...(timers === undefined ? {} : { timers }),
        },
        grant: input.grant,
        capabilityMappings: input.capability_mappings,
        ...(input.mandate_bounds === undefined ? {} : { mandateBounds: input.mandate_bounds }),
        callerApp,
        registeredBy: ctx.principal.sub,
        now: now(),
      });
    },
  });

  registry.define({
    name: CREATE_AGENT,
    title: "Create a cloud agent",
    summary:
      "Create a cloud agent running one registered definition version, with its sponsor and an optional maintainer, in draft; its client secret is returned once.",
    // Restricted, so it takes a scope no unrestricted capability holds (`JWT-15a`):
    // creating an agent mints a principal and its secret, as `create_service_principal` does.
    required_scope: KERNEL_SCOPES.PRINCIPAL_WRITE,
    audit_action: `kernel.${CREATE_AGENT}`,
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: agentResources.cloud_agent,
    // A fleet's create names its first agent; each agent's own row is in the output.
    resource_id: ({ output }) => output.agent?.id ?? output.agents?.[0]?.agent.id,
    concurrency: { none: true, reason: "the agent is new; a concurrent create is a second agent, not a lost update" },
    // A fleet of one definition (`IDN-13`): at most 100 in one unit, all or nothing.
    max_batch: FLEET_MAX_BATCH,
    batch_path: "agents",
    surfaces: ["rest", "cli"],
    rest: { method: "POST", path: "/v1/cloud-agents" },
    failure_states: [
      { code: "not_found", status: 404, when: "The definition hash names no registered definition." },
      { ...unknownPerson, when: "A named person is not a user the kernel knows, or the call names both one agent and an agents array, or neither." },
      { code: "conflict", status: 409, when: "A principal already stands for the new agent's id (kernel.agent_principal_exists)." },
    ],
    input: z.strictObject({
      definition_hash: z.string().max(64).regex(/^[0-9a-f]{64}$/),
      name: z.string().min(2).max(64).optional(),
      sponsor_sub: subject.optional(),
      maintainer_sub: subject.optional(),
      /** A fleet: each agent of the definition, created in order. */
      agents: z.array(fleetAgentInput).min(1).optional(),
    }),
    output: z.strictObject({
      agent: agentOutput.optional(),
      client_secret: z.string().optional(),
      /** A fleet's agents in the order asked, each secret once. */
      agents: z.array(z.strictObject({ agent: agentOutput, client_secret: z.string() })).optional(),
    }),
    handler: async (input, ctx) => {
      const stores = storesOf(ctx, CREATE_AGENT);
      const createStores = { agents: stores.agents, isUser: isUser(stores), setModelBudget: stores.setModelBudget };
      const single = input.name !== undefined || input.sponsor_sub !== undefined || input.maintainer_sub !== undefined;
      if (input.agents !== undefined) {
        if (single) throw invalidInput("Name one agent or an agents array, not both.");
        const created = await createCloudAgents(createStores, deps.mac, {
          definitionHash: input.definition_hash,
          agents: input.agents.map((agent) => ({
            name: agent.name,
            sponsorSub: agent.sponsor_sub,
            ...(agent.maintainer_sub === undefined ? {} : { maintainerSub: agent.maintainer_sub }),
          })),
          createdBy: ctx.acting_for.sub,
          now: now(),
        });
        return { agents: created.map((one) => ({ agent: agentView(one.agent), client_secret: one.clientSecret })) };
      }
      if (input.name === undefined || input.sponsor_sub === undefined) throw invalidInput("One agent names its name and its sponsor.");
      const created = await createCloudAgent(createStores, deps.mac, {
        definitionHash: input.definition_hash,
        name: input.name,
        sponsorSub: input.sponsor_sub,
        ...(input.maintainer_sub === undefined ? {} : { maintainerSub: input.maintainer_sub }),
        createdBy: ctx.acting_for.sub,
        now: now(),
      });
      return { agent: agentView(created.agent), client_secret: created.clientSecret };
    },
  });

  registry.define({
    name: ACTIVATE_AGENT,
    title: "Activate a cloud agent",
    summary: "Move a draft cloud agent to active, so it can take requests and act; an active agent stays as it is.",
    required_scope: KERNEL_SCOPES.CLOUD_AGENT_MANAGE,
    audit_action: `kernel.${ACTIVATE_AGENT}`,
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.cloud_agent,
    resource_id_path: "id",
    concurrency: { none: true, reason: "a conditional move out of draft; a concurrent activate reaches the same state" },
    reversal: { capability: RETIRE_AGENT },
    // A fleet's activate (`IDN-13`): at most 100 in one unit, all or nothing.
    max_batch: FLEET_MAX_BATCH,
    batch_path: "agents",
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/cloud-agents/{id}/activate" },
    failure_states: [
      unknownAgent,
      retiredAgent,
      { code: "invalid_input", status: 422, when: "The call names both one agent and an agents array, or neither." },
    ],
    input: z.strictObject({
      id: agentId.optional(),
      /** A fleet: each agent's id, activated in order. */
      agents: z.array(agentId).min(1).optional(),
    }),
    output: z.strictObject({
      agent: agentOutput.optional(),
      outcome: z.enum(["activated", "already_active"]).optional(),
      agents: z.array(z.strictObject({ agent: agentOutput, outcome: z.enum(["activated", "already_active"]) })).optional(),
    }),
    handler: async (input, ctx) => {
      const store = storesOf(ctx, ACTIVATE_AGENT).agents;
      if (input.agents !== undefined) {
        if (input.id !== undefined) throw invalidInput("Name one agent or an agents array, not both.");
        const results = await activateCloudAgents(store, { ids: input.agents, now: now() });
        return { agents: results.map((result) => ({ agent: agentView(result.agent), outcome: result.outcome })) };
      }
      if (input.id === undefined) throw invalidInput("Name one agent or an agents array.");
      const result = await activateCloudAgent(store, { id: input.id, now: now() });
      return { agent: agentView(result.agent), outcome: result.outcome };
    },
  });

  registry.define({
    name: RETIRE_AGENT,
    title: "Retire a cloud agent",
    summary: "Retire a cloud agent for good: no token is minted for it and every envelope it holds stops; a second retire changes nothing.",
    required_scope: KERNEL_SCOPES.CLOUD_AGENT_MANAGE,
    audit_action: `kernel.${RETIRE_AGENT}`,
    side_effects: ["write", "idempotent", "destructive"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.cloud_agent,
    resource_id_path: "id",
    concurrency: { none: true, reason: "a conditional move to retired; a concurrent retire reaches the same state" },
    reversal: { none: true, reason: "retire is terminal; a replacement is a new agent from create_cloud_agent" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/cloud-agents/{id}/retire" },
    failure_states: [unknownAgent],
    input: z.strictObject({ id: agentId }),
    output: z.strictObject({ agent: agentOutput, outcome: z.enum(["retired", "already_retired"]) }),
    handler: async (input, ctx) => {
      const result = await retireCloudAgent(storesOf(ctx, RETIRE_AGENT).agents, { id: input.id, now: now() });
      return { agent: agentView(result.agent), outcome: result.outcome };
    },
  });

  registry.define({
    name: PAUSE_AGENT,
    title: "Pause a cloud agent",
    summary:
      "Stop a cloud agent's next act until it is resumed, by its sponsor, its maintainer or an administrator; no token is revoked, and a paused agent stays paused.",
    required_scope: KERNEL_SCOPES.CLOUD_AGENT_SPONSOR,
    audit_action: `kernel.${PAUSE_AGENT}`,
    // Not `destructive`: resume undoes it, and a stop has to run on a stale
    // freeze reading and on degraded claims.
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.cloud_agent,
    resource_id_path: "id",
    concurrency: { none: true, reason: "the pause only stamps an unset paused_at; a concurrent pause reaches the same state" },
    reversal: { capability: RESUME_AGENT },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/cloud-agents/{id}/pause" },
    failure_states: [
      unknownAgent,
      retiredAgent,
      {
        code: "forbidden",
        status: 403,
        when: "A pause by definition_name from a caller who is no kernel administrator and not a sponsor or maintainer of every active agent of it.",
      },
      { code: "invalid_input", status: 422, when: "The call names both an id and a definition_name, or neither, or a definition_name without its app." },
    ],
    input: z.strictObject({
      id: agentId.optional(),
      /** With `app`: every active agent of that app's definition, any version (`IDN-13`); nothing resumes by definition. */
      definition_name: definitionName.optional(),
      /** The app whose definition `definition_name` names: two apps may name theirs alike. */
      app: appName.optional(),
    }),
    output: z.strictObject({
      agent: agentOutput.optional(),
      outcome: z.enum(["paused", "already_paused"]).optional(),
      agents: z
        .array(z.strictObject({ agent: agentOutput, outcome: z.enum(["paused", "already_paused"]), envelopes_revoked: z.number().int() }))
        .optional(),
    }),
    handler: async (input, ctx) => {
      const store = storesOf(ctx, PAUSE_AGENT).agents;
      const actor = { sub: personOf(ctx, agentResources.cloud_agent), admin: ctx.scopes.includes(KERNEL_SCOPES.CLOUD_AGENT_MANAGE) };
      if (input.definition_name !== undefined) {
        if (input.id !== undefined) throw invalidInput("Name an agent or a definition, not both.");
        if (input.app === undefined) throw invalidInput("A definition is named with its app.");
        const outcomes = await pauseCloudAgentsOfDefinition(store, { app: input.app, definitionName: input.definition_name, actor, now: now() });
        ctx.auditExtra("kernel.agents_paused", outcomes.filter((one) => one.outcome === "paused").length);
        return {
          agents: outcomes.map((one) => ({ agent: agentView(one.agent), outcome: one.outcome, envelopes_revoked: one.envelopesRevoked })),
        };
      }
      if (input.id === undefined) throw invalidInput("Name an agent or a definition.");
      const result = await pauseCloudAgent(store, { id: input.id, actor, now: now() });
      return { agent: agentView(result.agent), outcome: result.outcome };
    },
  });

  registry.define({
    name: RESUME_AGENT,
    title: "Resume a cloud agent",
    summary:
      "Let a paused cloud agent act again, by its sponsor, its maintainer or an administrator; an agent paused for its sponsor's departure resumes only when a nominee accepts.",
    required_scope: KERNEL_SCOPES.CLOUD_AGENT_SPONSOR,
    audit_action: `kernel.${RESUME_AGENT}`,
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.cloud_agent,
    resource_id_path: "id",
    concurrency: { none: true, reason: "the resume only clears a set manual pause; a concurrent resume reaches the same state" },
    reversal: { capability: PAUSE_AGENT },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/cloud-agents/{id}/resume" },
    failure_states: [
      unknownAgent,
      { code: "conflict", status: 409, when: "The agent is paused until a nominated sponsor accepts (kernel.cloud_agent_unsponsored)." },
    ],
    input: z.strictObject({ id: agentId }),
    output: z.strictObject({ agent: agentOutput, outcome: z.enum(["resumed", "not_paused"]) }),
    handler: async (input, ctx) => {
      const result = await resumeCloudAgent(storesOf(ctx, RESUME_AGENT).agents, {
        id: input.id,
        actor: { sub: personOf(ctx, agentResources.cloud_agent), admin: ctx.scopes.includes(KERNEL_SCOPES.CLOUD_AGENT_MANAGE) },
      });
      return { agent: agentView(result.agent), outcome: result.outcome };
    },
  });

  registry.define({
    name: NOMINATE_SPONSOR,
    title: "Nominate a cloud agent's sponsor",
    summary: "Name the person asked to sponsor a cloud agent; they become its sponsor only when they accept, and a later nomination replaces this one.",
    required_scope: KERNEL_SCOPES.CLOUD_AGENT_MANAGE,
    audit_action: `kernel.${NOMINATE_SPONSOR}`,
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.cloud_agent,
    resource_id_path: "id",
    concurrency: { none: true, reason: "the last nomination stands, and no authority moves until the nominee accepts" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/cloud-agents/{id}/nominate-sponsor" },
    failure_states: [unknownAgent, retiredAgent, unknownPerson],
    input: z.strictObject({ id: agentId, nominee_sub: subject }),
    output: z.strictObject({ agent: agentOutput }),
    handler: async (input, ctx) => {
      const stores = storesOf(ctx, NOMINATE_SPONSOR);
      const result = await nominateAgentSponsor(
        { agents: stores.agents, isUser: isUser(stores) },
        { id: input.id, nomineeSub: input.nominee_sub },
      );
      return { agent: agentView(result.agent) };
    },
  });

  registry.define({
    name: REMOVE_SPONSOR,
    title: "Record a sponsor's departure",
    summary:
      "Remove a cloud agent's sponsor when they leave, which pauses the agent until a nominated sponsor accepts; sponsorship never passes authority on.",
    required_scope: KERNEL_SCOPES.CLOUD_AGENT_MANAGE,
    audit_action: `kernel.${REMOVE_SPONSOR}`,
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.cloud_agent,
    resource_id_path: "id",
    concurrency: { none: true, reason: "the removal only clears a set sponsor; a concurrent removal reaches the same state" },
    reversal: { capability: ACCEPT_SPONSORSHIP },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/cloud-agents/{id}/remove-sponsor" },
    failure_states: [unknownAgent, retiredAgent],
    input: z.strictObject({ id: agentId }),
    output: z.strictObject({ agent: agentOutput, outcome: z.enum(["removed", "already_unsponsored"]) }),
    handler: async (input, ctx) => {
      const result = await removeAgentSponsor(storesOf(ctx, REMOVE_SPONSOR).agents, { id: input.id, now: now() });
      return { agent: agentView(result.agent), outcome: result.outcome };
    },
  });

  registry.define({
    name: ACCEPT_SPONSORSHIP,
    title: "Accept a cloud agent's sponsorship",
    summary:
      "Become the sponsor of a cloud agent one was nominated for; an agent paused for its sponsor's departure acts again.",
    required_scope: KERNEL_SCOPES.CLOUD_AGENT_SPONSOR,
    audit_action: `kernel.${ACCEPT_SPONSORSHIP}`,
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.cloud_agent,
    resource_id_path: "id",
    concurrency: { none: true, reason: "the accept moves the nomination only while it names the caller; a repeat finds none" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/cloud-agents/{id}/accept-sponsorship" },
    failure_states: [
      { code: "not_found", status: 404, when: "The caller is not the agent's nominee, or the agent is unknown or retired." },
    ],
    input: z.strictObject({ id: agentId }),
    output: z.strictObject({ agent: agentOutput }),
    handler: async (input, ctx) => {
      const result = await acceptAgentSponsorship(storesOf(ctx, ACCEPT_SPONSORSHIP).agents, {
        id: input.id,
        actorSub: personOf(ctx, "kernel.agent_sponsorship"),
      });
      return { agent: agentView(result.agent) };
    },
  });

  registry.define({
    name: CREATE_REQUEST,
    title: "Ask a cloud agent to act",
    summary:
      "Record what the requesting person asks a cloud agent to do: the capabilities, the kinds of data it may read and when the request ends; the kernel mints the agent's authority envelope from it.",
    required_scope: KERNEL_SCOPES.AGENT_REQUEST_CREATE,
    audit_action: `kernel.${CREATE_REQUEST}`,
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.agent_request,
    resource_id: ({ output }) => output.request_id,
    concurrency: { none: true, reason: "each request is new; a concurrent request is a second request, not a lost update" },
    reversal: { capability: REVOKE_ENVELOPE },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/agent-requests" },
    failure_states: [
      { code: "not_found", status: 404, when: "The agent is unknown or not active, or the caller acts for no person." },
      {
        code: "invalid_input",
        status: 422,
        when: "The set or read set reaches past what the agent's definition offers, or the end date is past or too far.",
      },
      { code: "forbidden", status: 403, when: "The requester holds no role that grants anything the agent's grant draws on." },
    ],
    input: z.strictObject({
      agent_id: agentId,
      capabilities: z.array(qualifiedCapability).min(1).max(256),
      read_set: readSetSchema,
      ends_at: z.iso.datetime({ offset: true }).max(40),
    }),
    output: z.strictObject({
      request_id: z.string(),
      envelope_id: z.string(),
      mode: z.literal("on_request"),
      required_roles: z.array(z.string()),
      expires_at: z.string(),
    }),
    handler: async (input, ctx) => {
      const stores = storesOf(ctx, CREATE_REQUEST);
      const { request, envelope } = await createAgentRequest(stores, {
        agentId: input.agent_id,
        requesterSub: personOf(ctx, agentResources.cloud_agent),
        capabilities: input.capabilities,
        readSet: input.read_set,
        endsAt: new Date(input.ends_at),
        now: now(),
      });
      return {
        request_id: request.id,
        envelope_id: envelope.id,
        mode: "on_request" as const,
        required_roles: request.requiredRoles,
        expires_at: envelope.expiresAt.toISOString(),
      };
    },
  });

  registry.define({
    name: INTROSPECT_ENVELOPE,
    title: "Read an authority envelope",
    summary:
      "Read whether a cloud agent's authority envelope stands now, what it reaches and the requester's roles, for an envelope that names the calling app.",
    required_scope: KERNEL_SCOPES.AGENT_ENVELOPE_INTROSPECT,
    audit_action: `kernel.${INTROSPECT_ENVELOPE}`,
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.agent_envelope,
    resource_id_path: "envelope_id",
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/agent-envelopes/{envelope_id}/introspect" },
    failure_states: [
      { code: "not_found", status: 404, when: "The caller is a person or a delegated token, not an app's own service principal." },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
    ],
    input: z.strictObject({ envelope_id: z.string().min(1).max(64) }),
    output: introspectionOutput,
    handler: async (input, ctx) => {
      const stores = storesOf(ctx, INTROSPECT_ENVELOPE);
      const callerApp = await callerAppOf(stores, ctx, { resource: agentResources.agent_envelope });
      const answer = await introspectEnvelope(stores, { envelopeId: input.envelope_id, callerApp, now: now() });
      ctx.auditExtra("kernel.envelope_active", answer.active);
      // The JSON round trip drops every readonly marker the output schema does not carry.
      return JSON.parse(JSON.stringify(answer)) as z.infer<typeof introspectionOutput>;
    },
  });

  registry.define({
    name: OPEN_MANDATED_ENVELOPE,
    title: "Open a mandated authority envelope",
    summary:
      "Open the authority envelope one agent task of the calling app's cloud agent runs under a mandate that covers it: the mandate's covered capabilities within the agent's offer and its read set, expiring when the mandate ends.",
    required_scope: KERNEL_SCOPES.AGENT_ENVELOPE_OPEN,
    // It founds an agent's authority on a signed mandate: no cloud agent opens its own (`IDN-15d`).
    agent_reachable: false,
    audit_action: `kernel.${OPEN_MANDATED_ENVELOPE}`,
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.agent_envelope,
    resource_id: ({ output }) => output.envelope_id,
    concurrency: { none: true, reason: "each envelope is new; a concurrent open for another task is a second envelope, not a lost update" },
    reversal: { capability: REVOKE_ENVELOPE },
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/agent-envelopes/mandated" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is no app's own service principal, or the mandate or the agent is unknown, not the caller's app's, or not covered by it.",
      },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
      { code: "invalid_input", status: 422, when: "The mandate covers nothing the agent's definition offers." },
      {
        code: "conflict",
        status: 409,
        when: "The mandate is not active, or the agent runs another definition than the mandate names (kernel.mandate_not_active, kernel.definition_not_mandated).",
      },
    ],
    input: z.strictObject({ mandate_id: mandateId, agent_id: agentId, task_id: taskId }),
    output: openedOutput,
    handler: async (input, ctx) => {
      const stores = storesOf(ctx, OPEN_MANDATED_ENVELOPE);
      const callerApp = await callerAppOf(stores, ctx, { resource: agentResources.agent_envelope });
      if (stores.mandates === undefined) throw new NotFound("kernel.mandate", input.mandate_id);
      const envelope = await openMandatedEnvelope(
        { agents: stores.agents, mandates: stores.mandates },
        { mandateId: input.mandate_id, agentId: input.agent_id, taskId: input.task_id, callerApp, now: now() },
      );
      ctx.auditExtra("kernel.mandate_id", input.mandate_id);
      ctx.auditExtra("kernel.task_id", input.task_id);
      return openedView(envelope);
    },
  });

  registry.define({
    name: OPEN_OWN_ACCOUNT_ENVELOPE,
    title: "Open an own-account authority envelope",
    summary:
      "Open the authority envelope one agent task of the calling app's cloud agent runs under in its own account: its own-account capabilities on records it owns, expiring at its definition's time limit.",
    required_scope: KERNEL_SCOPES.AGENT_ENVELOPE_OPEN,
    // It founds an agent's authority: no cloud agent opens its own (`IDN-15d`).
    agent_reachable: false,
    audit_action: `kernel.${OPEN_OWN_ACCOUNT_ENVELOPE}`,
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.agent_envelope,
    resource_id: ({ output }) => output.envelope_id,
    concurrency: { none: true, reason: "each envelope is new; a concurrent open for another task is a second envelope, not a lost update" },
    reversal: { capability: REVOKE_ENVELOPE },
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/agent-envelopes/own-account" },
    failure_states: [
      { code: "not_found", status: 404, when: "The caller is no app's own service principal, or the agent is unknown, not active or not the caller's app's." },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
      {
        code: "conflict",
        status: 409,
        when: "The agent's definition does not run in its own account, or the agent has no sponsor (kernel.definition_not_own_account, kernel.agent_without_sponsor).",
      },
    ],
    input: z.strictObject({ agent_id: agentId, task_id: taskId }),
    output: openedOutput,
    handler: async (input, ctx) => {
      const stores = storesOf(ctx, OPEN_OWN_ACCOUNT_ENVELOPE);
      const callerApp = await callerAppOf(stores, ctx, { resource: agentResources.agent_envelope });
      const envelope = await openOwnAccountEnvelope(stores, { agentId: input.agent_id, taskId: input.task_id, callerApp, now: now() });
      ctx.auditExtra("kernel.task_id", input.task_id);
      return openedView(envelope);
    },
  });

  registry.define({
    name: OPEN_MITIGATION_ENVELOPE,
    title: "Open a mitigation envelope",
    summary:
      "Open the authority envelope that cleans up after one mandated act of the calling app's cloud agent, once its mandate ended or its agent was paused: the mitigation acts the mandate granted for that act, on its original target, for the grantor.",
    required_scope: KERNEL_SCOPES.AGENT_ENVELOPE_OPEN,
    // It founds an agent's authority on a signed mandate: no cloud agent opens its own (`IDN-15d`).
    agent_reachable: false,
    audit_action: `kernel.${OPEN_MITIGATION_ENVELOPE}`,
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.agent_envelope,
    resource_id: ({ output }) => output.envelope_id,
    concurrency: { none: true, reason: "an open mitigation envelope is answered again; a concurrent open for the same act waits for the first and answers its envelope" },
    reversal: { capability: REVOKE_ENVELOPE },
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/agent-envelopes/mitigation" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is no app's own service principal, or the reservation is unknown, no mandated act's, or not the caller's app's.",
      },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
      {
        code: "conflict",
        status: 409,
        when: "The act recorded no mitigation or never took effect, its mandate still stands with its agent unpaused, or its mitigation already ran (kernel.mitigation_not_recorded, kernel.mitigation_not_due, kernel.mitigation_closed).",
      },
    ],
    input: z.strictObject({ reservation_id: reservationId }),
    output: openedOutput,
    handler: async (input, ctx) => {
      const stores = storesOf(ctx, OPEN_MITIGATION_ENVELOPE);
      const callerApp = await callerAppOf(stores, ctx, { resource: agentResources.agent_envelope });
      if (stores.mandates === undefined) throw new NotFound("kernel.agent_ledger_reservation", input.reservation_id);
      const envelope = await openMitigationEnvelope(
        { agents: stores.agents, mandates: stores.mandates },
        { reservationId: input.reservation_id, callerApp, now: now() },
      );
      ctx.auditExtra("kernel.reservation_id", input.reservation_id);
      return openedView(envelope);
    },
  });

  registry.define({
    name: OPEN_WORKER_ENVELOPE,
    title: "Open a worker task's authority envelope",
    summary:
      "Open the authority envelope a worker task of the calling app's agent runs under: its orchestrator's mode and authority, with capabilities, read set, expiry and ledger allowance no wider than the orchestrator's.",
    required_scope: KERNEL_SCOPES.AGENT_ENVELOPE_OPEN,
    // It founds an agent's authority: no cloud agent opens its own (`IDN-15d`).
    agent_reachable: false,
    audit_action: `kernel.${OPEN_WORKER_ENVELOPE}`,
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.agent_envelope,
    resource_id: ({ output }) => output.envelope_id,
    concurrency: { none: true, reason: "the orchestrator's row is locked while its workers are counted, and a worker task opens one envelope" },
    reversal: { capability: REVOKE_ENVELOPE },
    surfaces: ["rest"],
    rest: { method: "POST", path: "/v1/agent-envelopes/worker" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The caller is no app's own service principal, or the orchestrator's envelope is unknown, no longer stands, or is not the caller's app's.",
      },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
      {
        code: "invalid_input",
        status: 422,
        when: "The capabilities, read set, expiry or allowance asked reach past the orchestrator's, or no capability is kept.",
      },
      {
        code: "conflict",
        status: 409,
        when: "The orchestrator's envelope is itself a worker's, or it already opened 10 (kernel.worker_cannot_delegate, kernel.worker_fanout_reached).",
      },
      { code: "service_unavailable", status: 503, when: "The agent ledger cannot be read to open the orchestrator task's bucket." },
    ],
    input: z.strictObject({
      parent_envelope_id: envelopeId,
      task_id: taskId,
      orchestrator_task_id: taskId,
      capabilities: z.array(qualifiedCapability).min(1).max(256).optional(),
      read_set: readSetSchema.optional(),
      /** Seconds since the epoch. */
      exp: z.number().int().positive().optional(),
      allowance: z.strictObject({ currency: z.string().max(3).regex(/^[A-Z]{3}$/), limit_micro: z.number().int().nonnegative() }).optional(),
      /** Mandated: each kept entry narrowed, its bounds within and its targets among the orchestrator's. */
      entries: z
        .array(
          z.strictObject({
            capability: qualifiedCapability,
            bounds: BoundedJsonObject.optional(),
            targets: z.array(z.strictObject({ resource_type: qualifiedResource, id: z.string().min(1).max(200) })).max(256).optional(),
          }),
        )
        .max(64)
        .optional(),
    }),
    output: workerOutput,
    handler: async (input, ctx) => {
      const stores = storesOf(ctx, OPEN_WORKER_ENVELOPE);
      const callerApp = await callerAppOf(stores, ctx, { resource: agentResources.agent_envelope });
      const envelope = await openWorkerEnvelope(stores, {
        parentEnvelopeId: input.parent_envelope_id,
        taskId: input.task_id,
        orchestratorTaskId: input.orchestrator_task_id,
        capabilities: input.capabilities,
        readSet: input.read_set,
        expiresAt: input.exp === undefined ? undefined : new Date(input.exp * 1000),
        allowance: input.allowance === undefined ? undefined : { currency: input.allowance.currency, limitMicro: input.allowance.limit_micro },
        entries: input.entries,
        callerApp,
        now: now(),
      });
      ctx.auditExtra("kernel.task_id", input.task_id);
      ctx.auditExtra("kernel.parent_envelope_id", input.parent_envelope_id);
      return {
        envelope_id: envelope.id,
        parent_envelope_id: input.parent_envelope_id,
        mode: envelope.mode,
        authority_id: envelope.mandateId ?? envelope.requestId ?? envelope.agentId,
        capabilities: [...envelope.capabilities],
        read_set: { resource_types: [...envelope.readSet.resource_types], data_classes: [...envelope.readSet.data_classes] },
        expires_at: envelope.expiresAt.toISOString(),
      };
    },
  });

  registry.define({
    name: REVOKE_ENVELOPE,
    title: "End an authority envelope",
    summary:
      "End a cloud agent's authority envelope now, for a person taking the work over or a revocation, by its requester or an app it names; a second revoke changes nothing.",
    required_scope: KERNEL_SCOPES.AGENT_ENVELOPE_REVOKE,
    audit_action: `kernel.${REVOKE_ENVELOPE}`,
    side_effects: ["write", "idempotent", "destructive"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.agent_envelope,
    resource_id_path: "envelope_id",
    concurrency: { none: true, reason: "the revoke only stamps an unset revoked_at; a concurrent revoke keeps the first stamp" },
    reversal: { none: true, reason: "a revoked envelope stands revoked; the requester makes a new request instead" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/agent-envelopes/{envelope_id}/revoke" },
    failure_states: [
      { code: "not_found", status: 404, when: "The id names no envelope the caller is the requester of or whose apps include the caller's." },
      { code: "forbidden", status: 403, when: "The calling service is not bound to an app." },
    ],
    input: z.strictObject({ envelope_id: envelopeId, reason: z.enum(["take_over", "revoked", "replaced_wider"]) }),
    output: z.strictObject({
      envelope_id: z.string(),
      outcome: z.enum(["revoked", "already_revoked"]),
      revoked_at: z.string(),
    }),
    handler: async (input, ctx) => {
      const stores = storesOf(ctx, REVOKE_ENVELOPE);
      const caller =
        ctx.acting_for.type === "user"
          ? { requesterSub: ctx.acting_for.sub }
          : { app: await callerAppOf(stores, ctx, { resource: agentResources.agent_envelope }) };
      const result = await revokeEnvelope(stores, { envelopeId: input.envelope_id, reason: input.reason, caller, now: now() });
      if (result === undefined) throw new NotFound(agentResources.agent_envelope, input.envelope_id);
      return { envelope_id: input.envelope_id, outcome: result.outcome, revoked_at: result.revokedAt.toISOString() };
    },
  });

  const spendTotals = z.array(z.strictObject({ currency: z.string(), settled_micro: z.number().int().min(0) }));

  registry.define({
    name: LIST_AGENTS,
    title: "List the cloud agents",
    summary:
      "Every cloud agent the kernel holds, oldest first: its app, sponsor and maintainer, lifecycle, whether it is paused and why, the definition version it runs and what it has spent today.",
    required_scope: KERNEL_SCOPES.AGENT_REGISTRY_READ,
    agent_reachable: false,
    audit_action: `kernel.${LIST_AGENTS}`,
    side_effects: ["read"],
    confirmed_by: "none",
    // An agent's people and spend are confidential (`CAP-16`); audited (`AUD-04`).
    data_class: "confidential",
    resource_type: agentResources.cloud_agent,
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "GET", path: "/v1/cloud-agents" },
    failure_states: [{ code: "forbidden", status: 403, when: "The caller is a cloud agent, acts inside an agent's task, or is a service principal: the registry is a kernel admin's read." }],
    input: z.strictObject({}),
    output: z.strictObject({
      agents: z.array(
        z.strictObject({
          agent_id: z.string(),
          name: z.string(),
          app: z.string(),
          sponsor_sub: z.string().nullable().describe("Null only after the sponsor left, until a nominee accepts."),
          maintainer_sub: z.string().optional(),
          lifecycle: z.enum(["draft", "active", "retired"]),
          paused: z.boolean(),
          pause_reason: z.enum(["paused", "sponsor_left"]).optional(),
          version: z.string().describe("The pinned definition version."),
          definition_hash: z.string(),
          spend_today: spendTotals.describe("Settled spend on the current UTC day, per currency, as read_agent_spend answers it."),
        }),
      ),
      people: z
        .array(z.strictObject({ sub: z.string(), label: z.string().nullable() }))
        .describe("Display labels for the sponsors and maintainers the rows name, so an interface never renders a raw subject (DSN-07)."),
    }),
    handler: async (_input, ctx) => {
      if (reachedByAgent(ctx) || (!isDelegated(ctx) && ctx.principal.type === "service")) {
        throw new Forbidden("business_rule", "The agent registry is read by a kernel admin, never by a program or a cloud agent.");
      }
      const stores = storesOf(ctx, LIST_AGENTS);
      if (stores.spend === undefined) throw new InternalError(`${LIST_AGENTS}: the agent stores carry no spend read.`);
      const listed = await listCloudAgents({ agents: stores.agents, spend: stores.spend }, { now: now() });
      const subjects = [
        ...new Set(listed.flatMap(({ agent }) => [agent.sponsorSub, agent.maintainerSub].filter((sub): sub is string => sub !== undefined))),
      ].sort();
      const labels = stores.peopleLabels === undefined ? new Map<string, string | null>() : await stores.peopleLabels(subjects);
      return {
        people: subjects.map((sub) => ({ sub, label: labels.get(sub) ?? null })),
        agents: listed.map(({ agent, version, spendToday }) => ({
          agent_id: agent.id,
          name: agent.name,
          app: agent.app,
          sponsor_sub: agent.sponsorSub ?? null,
          ...(agent.maintainerSub === undefined ? {} : { maintainer_sub: agent.maintainerSub }),
          lifecycle: agent.lifecycle,
          paused: agent.pausedAt !== undefined,
          ...(agent.pauseReason === undefined ? {} : { pause_reason: agent.pauseReason }),
          version,
          definition_hash: agent.definitionHash,
          spend_today: spendToday,
        })),
      };
    },
  });

  registry.define({
    name: PAUSE_ALL,
    title: "Pause every cloud agent",
    summary:
      "Stop every active cloud agent's next act at once, until each is resumed alone; an agent already paused keeps its pause and its reason. No token is revoked.",
    required_scope: KERNEL_SCOPES.CLOUD_AGENT_MANAGE,
    agent_reachable: false,
    audit_action: `kernel.${PAUSE_ALL}`,
    // Not `destructive`: each agent's resume undoes it, and a stop has to run
    // on a stale freeze reading and on degraded claims.
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: agentResources.cloud_agent,
    concurrency: { none: true, reason: "one statement stamps every unset paused_at; a concurrent pause-all pauses each agent once" },
    reversal: { capability: RESUME_AGENT },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/cloud-agents/pause-all", success: 200 },
    failure_states: [
      { code: "forbidden", status: 403, when: "The caller is a cloud agent or acts inside an agent's task: pausing every agent is a kernel admin's." },
      { code: "invalid_input", status: 422, when: "The reason is empty, longer than 200 characters, or shaped like a secret." },
    ],
    input: z.strictObject({
      /** Why, in the administrator's words: each paused agent's audit row carries it (`AUD-06` `reason`). */
      reason: z.string().trim().min(1).max(200),
    }),
    output: z.strictObject({ paused: z.number().int().min(0).describe("How many agents this call paused.") }),
    handler: async (input, ctx) => {
      if (reachedByAgent(ctx)) throw new Forbidden("business_rule", "Every cloud agent is paused by a kernel admin, never by a cloud agent.");
      // `AUD-09`: the reason lands on every row, so a secret-shaped one is refused before anything changes.
      if (secretShapeIn(input.reason) !== undefined) throw invalidInput("The reason looks like a secret. Describe why in plain words.");
      const stores = storesOf(ctx, PAUSE_ALL);
      if (stores.appendAudit === undefined || deps.buildStamp === undefined) {
        throw new InternalError(`${PAUSE_ALL}: no audit row could name each agent it pauses (AUD-06).`);
      }
      const at = now();
      const paused = await pauseAllCloudAgents(stores.agents, { now: at });
      // One row per agent paused, on this unit, so they commit with the pause and the call's own row (`AUD-10`).
      for (const agent of paused) {
        await stores.appendAudit({
          id: prefixedId("aud", at.getTime()),
          ts: at.toISOString(),
          app: KERNEL_APP,
          build_stamp: deps.buildStamp(),
          action: `kernel.${PAUSE_AGENT}`,
          result: "success",
          // The surface the call arrived through, as its own row names it (`AUD-06b`).
          surface: ctx.invoked_by.kind === "surface" ? ctx.invoked_by.surface : "job",
          principal: { sub: ctx.principal.sub, type: ctx.principal.type, jti: ctx.token?.jti ?? null },
          acting_for: { sub: ctx.acting_for.sub, type: ctx.acting_for.type },
          resource: { type: agentResources.cloud_agent, id: agent.id },
          request: { id: newRequestId(), correlation_id: ctx.correlation_id },
          reason: input.reason,
          extra: { "kernel.paused_by": PAUSE_ALL },
        });
      }
      ctx.auditExtra("kernel.agents_paused", paused.length);
      return { paused: paused.length };
    },
  });
}
