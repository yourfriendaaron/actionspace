/**
 * The cloud-agent tables (as-fsy.3, as-fsy.4): agent definitions, cloud
 * agents, request records and authority envelopes
 * (`migrations/0010_cloud_agents.sql`, `0011_agent_envelopes.sql`,
 * `0014_agent_envelope_modes.sql`, `0015_mitigation_envelope.sql`).
 *
 * Every lifecycle change is one conditional UPDATE returning the row it
 * changed, so no read-then-write window exists and a repeat changes nothing.
 * An agent's principal row is written through the migration owner's
 * `create_cloud_agent_principal`, which takes its scopes from the
 * definition's grant, never from the caller.
 *
 * SECURITY: nothing here logs a row or a secret hash (`SEC-05`).
 */

import type { AgentDefinition, AgentMitigation, AuthorityMode, CloudAgentLifecycle, DeclaredReadSet } from "@yourfriendaaron/capability";
import type { SqlClient } from "../../db-client.js";
import type { ServicePrincipalRow } from "../identity/protocol.js";
import { toDate, toOptionalDate, toOptionalString, toStringArray } from "../columns.js";

/** A declared mapping across apps: one qualified capability narrowing to others (as-fsy). */
export interface AgentCapabilityMapping {
  readonly from: string;
  readonly to: readonly string[];
}

/** `{ "<app>.<capability>": { schema, sha256 } }`, as `kernel.agent_definition.mandate_bounds` stores it. */
export type MandateBoundsMap = Record<string, { schema: Record<string, unknown>; sha256: string }>;

export interface AgentDefinitionRow {
  hash: string;
  app: string;
  name: string;
  version: string;
  definition: AgentDefinition;
  /** The committed scope list a cloud agent running this version holds (`IDN-11`). */
  grantScopes: string[];
  capabilityMappings: AgentCapabilityMapping[];
  /** Each mandatable capability's bounds JSON Schema and the SHA-256 of its JCS bytes, which a mandate entry pins (`IDN-15`). */
  mandateBounds?: MandateBoundsMap;
  registeredBy: string;
  registeredAt: Date;
}

export type PauseReason = "paused" | "sponsor_left";

export interface CloudAgentRow {
  id: string;
  definitionHash: string;
  app: string;
  name: string;
  /** Absent only after a sponsor's departure, until a nominee accepts; the agent is paused all that time. */
  sponsorSub: string | undefined;
  maintainerSub: string | undefined;
  nomineeSub: string | undefined;
  lifecycle: CloudAgentLifecycle;
  pausedAt: Date | undefined;
  pauseReason: PauseReason | undefined;
  createdBy: string;
  createdAt: Date;
  activatedAt: Date | undefined;
  retiredAt: Date | undefined;
}

export interface AgentRequestRow {
  id: string;
  agentId: string;
  requesterSub: string;
  app: string;
  capabilities: string[];
  readSet: DeclaredReadSet;
  /** The requester's roles the request relied on, snapshotted at creation. */
  requiredRoles: string[];
  endsAt: Date;
  createdAt: Date;
  revokedAt: Date | undefined;
}

/**
 * Why an envelope ended: a take-over or a revocation, a replacement wider
 * than it (`CAP-31b`), its mandate's end, or a pause by definition.
 */
export type EnvelopeRevocation = "take_over" | "revoked" | "replaced_wider" | "expired_mandate" | "paused_definition";

export interface AgentEnvelopeRow {
  id: string;
  agentId: string;
  mode: AuthorityMode;
  /** The request record it was minted from; on request only. */
  requestId: string | undefined;
  /** The mandate it was opened on; mandated only (`IDN-14c`). */
  mandateId?: string | undefined;
  /** A worker task's orchestrator's envelope (`IDN-14e`). */
  parentEnvelopeId?: string | undefined;
  tenant: string;
  capabilities: string[];
  readSet: DeclaredReadSet;
  expiresAt: Date;
  createdAt: Date;
  revokedAt: Date | undefined;
  revokedReason: EnvelopeRevocation | undefined;
}

export interface AgentStore {
  findDefinition(hash: string): Promise<AgentDefinitionRow | undefined>;
  /** `false` when the hash, or the app's name and version, is already registered. */
  insertDefinition(row: AgentDefinitionRow): Promise<boolean>;

  findAgent(id: string): Promise<CloudAgentRow | undefined>;
  insertAgent(row: CloudAgentRow): Promise<void>;
  /** The agent's principal row with its definition's grant; `undefined` when one already stands. */
  createAgentPrincipal(input: {
    id: string;
    name: string;
    clientSecretHash: string;
    clientSecretMac: string;
  }): Promise<ServicePrincipalRow | undefined>;
  /** Draft to active. */
  activate(id: string, at: Date): Promise<CloudAgentRow | undefined>;
  /** Any state but retired to retired. */
  retire(id: string, at: Date): Promise<CloudAgentRow | undefined>;
  /** Sets the pause flag on an unpaused agent that is not retired. */
  pause(id: string, at: Date): Promise<CloudAgentRow | undefined>;
  /** Clears a person's pause on an agent that has a sponsor. */
  resume(id: string): Promise<CloudAgentRow | undefined>;
  /** Names a nominee on an agent that is not retired. */
  nominate(id: string, nomineeSub: string): Promise<CloudAgentRow | undefined>;
  /** Clears the sponsor and pauses the agent for the departure, until a nominee accepts. */
  removeSponsor(id: string, at: Date): Promise<CloudAgentRow | undefined>;
  /** The nominee becomes the sponsor; a pause for the departure ends. */
  acceptSponsorship(id: string, nomineeSub: string): Promise<CloudAgentRow | undefined>;
  /** The ids of the agents `sponsorSub` sponsors now, sorted. */
  agentsSponsoredBy(sponsorSub: string): Promise<string[]>;
  /** Every cloud agent the kernel holds, with its pinned definition's version, in id order: the registry. */
  listAgents(): Promise<{ agent: CloudAgentRow; version: string }[]>;
  /** Sets the pause flag on every active agent not already paused, in one statement; answers those it paused, in id order. */
  pauseAllActive(at: Date): Promise<CloudAgentRow[]>;

  findRequest(id: string): Promise<AgentRequestRow | undefined>;
  /**
   * Whether `requesterSub` founded an unrevoked request record with the agent,
   * or granted it an active mandate in effect at `at`: the accountable person
   * a staged act names.
   */
  hasRequestFrom(agentId: string, requesterSub: string, at: Date): Promise<boolean>;
  insertRequest(row: AgentRequestRow): Promise<void>;
  findEnvelope(id: string): Promise<AgentEnvelopeRow | undefined>;
  insertEnvelope(row: AgentEnvelopeRow): Promise<void>;
  /** Stamps an unrevoked envelope; `undefined` when it was already revoked or is unknown. */
  revokeEnvelope(id: string, reason: EnvelopeRevocation, at: Date): Promise<AgentEnvelopeRow | undefined>;
  /** The active agents of `app` running any version of its definition named `name`, in id order (`IDN-13`). */
  activeAgentsOfDefinition(app: string, name: string): Promise<CloudAgentRow[]>;
  /** Stamps every unrevoked envelope of one agent but its mitigation envelopes, which stand through a pause (`CAP-31c`); answers how many. */
  revokeAgentEnvelopes(agentId: string, reason: EnvelopeRevocation, at: Date): Promise<number>;
  /** The worker envelopes opened from one orchestrator's (`IDN-14e`), revoked or not. */
  childEnvelopes(parentId: string): Promise<AgentEnvelopeRow[]>;
  /** Locks one envelope's row until the unit ends: an orchestrator's, while a worker is opened from it. */
  lockEnvelope(id: string): Promise<void>;
  /**
   * A mandate chain's agent tasks (`task_limits`): its mandated envelopes on
   * `mandateIds`, neither a worker's nor a mitigation's, standing at `at`
   * (`running`) and opened since `since` (`opened`). Locks the chain's task
   * count until the unit ends, so concurrent opens count one at a time.
   */
  lockMandatedTasks(chainId: string, mandateIds: readonly string[], input: { at: Date; since: Date }): Promise<{ running: number; opened: number }>;
  /** A worker envelope's own record (`0016_worker_envelope_bounds.sql`). */
  insertWorkerEnvelope(row: WorkerEnvelopeRow): Promise<void>;
  findWorkerEnvelope(envelopeId: string): Promise<WorkerEnvelopeRow | undefined>;
  /** The worker envelope an orchestrator's envelope opened for one worker task, if any. */
  findWorkerByTask(parentEnvelopeId: string, taskId: string): Promise<WorkerEnvelopeRow | undefined>;
  // Mitigation envelopes (`CAP-31c`, `0015_mitigation_envelope.sql`). Absent, the store keeps none and
  // every mandated envelope reads as an act's.
  /** A mandated act's reservation, with the mitigation authority it records. */
  findActReservation?(id: string): Promise<ActReservationRow | undefined>;
  /** The reservation a mitigation envelope was opened for; `undefined` for any other envelope. */
  mitigationReservationOf?(envelopeId: string): Promise<string | undefined>;
  /** Every mitigation envelope opened for the reservation, oldest first; the reservation is held for the rest of the transaction, so one open runs at a time. */
  mitigationEnvelopesOf?(reservationId: string): Promise<AgentEnvelopeRow[]>;
  insertMitigationEnvelope?(row: AgentEnvelopeRow, reservationId: string): Promise<void>;
  /**
   * The open mitigations of acts under these mandates: settled or held act
   * reservations recording mitigation authority, opened under an envelope of
   * one of them, with no mitigation envelope yet revoked for them.
   */
  openMitigations?(mandateIds: readonly string[], due?: MitigationDueFilter): Promise<OpenMitigationRow[]>;
  /**
   * The mandates, by id, with open mitigations `due` admits, one page of
   * them, and how many there are: what the mitigation drain reads, so no
   * older mandate is left past its pages (`CAP-31c`).
   */
  dueMitigationMandates?(due: MitigationDueFilter, page: { limit: number; offset: number }): Promise<{ mandateIds: string[]; total: number }>;
}

/** A mandated act's reservation as a mitigation reads it (`CAP-31c`). */
export interface ActReservationRow {
  id: string;
  app: string;
  agentSub: string;
  envelopeId: string;
  state: "reserved" | "settled" | "released";
  mitigation: AgentMitigation | undefined;
}

/** One open mitigation: the act's reservation, the mandate it ran under, its agent and what the mandate grants. */
/**
 * Which open mitigations are due for an app (`CAP-31c`): those of acts it
 * reserved, once their mandate's chain has no active mandate left at `at`
 * (expired, revoked, or replaced by one that ended too), or once the act's
 * agent is paused.
 */
export interface MitigationDueFilter {
  app: string;
  at: Date;
}

export interface OpenMitigationRow {
  reservationId: string;
  mandateId: string;
  agentId: string;
  mitigation: AgentMitigation;
}

/** A worker envelope's record: its worker task and, mandated, each kept entry's narrowed bounds and targets (`IDN-14e`). */
export interface WorkerEnvelopeRow {
  envelopeId: string;
  parentEnvelopeId: string;
  taskId: string;
  entries: WorkerEntryRow[] | undefined;
  createdAt: Date;
}

export interface WorkerEntryRow {
  capability: string;
  bounds: Record<string, unknown>;
  targets: { resource_type: string; id: string; snapshot_sha256: string }[];
}

/** A `jsonb` column: the driver parses it; a string some adapters return is parsed here. */
function toJson<T>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

function toDefinition(raw: Record<string, unknown>): AgentDefinitionRow {
  return {
    hash: String(raw["hash"]),
    app: String(raw["app"]),
    name: String(raw["name"]),
    version: String(raw["version"]),
    definition: toJson<AgentDefinition>(raw["definition"]),
    grantScopes: toStringArray(raw["grant_scopes"]),
    capabilityMappings: toJson<AgentCapabilityMapping[]>(raw["capability_mappings"]),
    ...(raw["mandate_bounds"] === null || raw["mandate_bounds"] === undefined
      ? {}
      : { mandateBounds: toJson<MandateBoundsMap>(raw["mandate_bounds"]) }),
    registeredBy: String(raw["registered_by"]),
    registeredAt: toDate(raw["registered_at"]),
  };
}

function toAgent(raw: Record<string, unknown>): CloudAgentRow {
  return {
    id: String(raw["id"]),
    definitionHash: String(raw["definition_hash"]),
    app: String(raw["app"]),
    name: String(raw["name"]),
    sponsorSub: toOptionalString(raw["sponsor_sub"]),
    maintainerSub: toOptionalString(raw["maintainer_sub"]),
    nomineeSub: toOptionalString(raw["nominee_sub"]),
    lifecycle: String(raw["lifecycle"]) as CloudAgentLifecycle,
    pausedAt: toOptionalDate(raw["paused_at"]),
    pauseReason: toOptionalString(raw["pause_reason"]) as PauseReason | undefined,
    createdBy: String(raw["created_by"]),
    createdAt: toDate(raw["created_at"]),
    activatedAt: toOptionalDate(raw["activated_at"]),
    retiredAt: toOptionalDate(raw["retired_at"]),
  };
}

function toRequest(raw: Record<string, unknown>): AgentRequestRow {
  return {
    id: String(raw["id"]),
    agentId: String(raw["agent_id"]),
    requesterSub: String(raw["requester_sub"]),
    app: String(raw["app"]),
    capabilities: toStringArray(raw["capabilities"]),
    readSet: toJson<DeclaredReadSet>(raw["read_set"]),
    requiredRoles: toStringArray(raw["required_roles"]),
    endsAt: toDate(raw["ends_at"]),
    createdAt: toDate(raw["created_at"]),
    revokedAt: toOptionalDate(raw["revoked_at"]),
  };
}

function toEnvelope(raw: Record<string, unknown>): AgentEnvelopeRow {
  return {
    id: String(raw["id"]),
    agentId: String(raw["agent_id"]),
    mode: String(raw["mode"]) as AuthorityMode,
    requestId: toOptionalString(raw["request_id"]),
    mandateId: toOptionalString(raw["mandate_id"]),
    parentEnvelopeId: toOptionalString(raw["parent_envelope_id"]),
    tenant: String(raw["tenant"]),
    capabilities: toStringArray(raw["capabilities"]),
    readSet: toJson<DeclaredReadSet>(raw["read_set"]),
    expiresAt: toDate(raw["expires_at"]),
    createdAt: toDate(raw["created_at"]),
    revokedAt: toOptionalDate(raw["revoked_at"]),
    revokedReason: toOptionalString(raw["revoked_reason"]) as EnvelopeRevocation | undefined,
  };
}

export function createAgentStore(client: SqlClient): AgentStore {
  /** Each statement is a literal ending in `RETURNING *`, so no text is ever built (`SEC-06`). */
  const updateAgent = async (sql: string, values: readonly unknown[]): Promise<CloudAgentRow | undefined> => {
    const result = await client.query(sql, values);
    const raw = result.rows[0];
    return raw === undefined ? undefined : toAgent(raw);
  };

  return {
    async findDefinition(hash) {
      const result = await client.query(
        `SELECT hash, app, name, version, definition, grant_scopes, capability_mappings, mandate_bounds, registered_by, registered_at
           FROM kernel.agent_definition WHERE hash = $1`,
        [hash],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toDefinition(raw);
    },

    async insertDefinition(row) {
      const result = await client.query(
        `INSERT INTO kernel.agent_definition
           (hash, app, name, version, definition, grant_scopes, capability_mappings, mandate_bounds, registered_by, registered_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::text[], $7::jsonb, $8::jsonb, $9, $10::timestamptz)
         ON CONFLICT DO NOTHING
         RETURNING hash`,
        [
          row.hash,
          row.app,
          row.name,
          row.version,
          JSON.stringify(row.definition),
          [...row.grantScopes],
          JSON.stringify(row.capabilityMappings),
          row.mandateBounds === undefined ? null : JSON.stringify(row.mandateBounds),
          row.registeredBy,
          row.registeredAt.toISOString(),
        ],
      );
      return result.rows.length === 1;
    },

    async findAgent(id) {
      const result = await client.query(
        `SELECT id, definition_hash, app, name, sponsor_sub, maintainer_sub, nominee_sub, lifecycle,
                     paused_at, pause_reason, created_by, created_at, activated_at, retired_at
           FROM kernel.cloud_agent WHERE id = $1`,
        [id],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toAgent(raw);
    },

    async insertAgent(row) {
      await client.query(
        `INSERT INTO kernel.cloud_agent
           (id, definition_hash, app, name, sponsor_sub, maintainer_sub, lifecycle, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7, $8::timestamptz)`,
        [
          row.id,
          row.definitionHash,
          row.app,
          row.name,
          row.sponsorSub ?? null,
          row.maintainerSub ?? null,
          row.createdBy,
          row.createdAt.toISOString(),
        ],
      );
    },

    async createAgentPrincipal(input) {
      const result = await client.query(
        `SELECT * FROM kernel.create_cloud_agent_principal($1, $2, $3, $4)`,
        [input.id, input.name, input.clientSecretHash, input.clientSecretMac],
      );
      const raw = result.rows[0];
      if (raw === undefined) return undefined;
      return {
        id: String(raw["id"]),
        name: String(raw["name"]),
        scopes: toStringArray(raw["scopes"]),
        clientSecretHash: toOptionalString(raw["client_secret_hash"]),
        clientSecretMac: toOptionalString(raw["client_secret_mac"]),
        revokedAt: toOptionalDate(raw["revoked_at"]),
        suspendedAt: toOptionalDate(raw["suspended_at"]),
      };
    },

    activate: (id, at) =>
      updateAgent(
        `UPDATE kernel.cloud_agent SET lifecycle = 'active', activated_at = $2::timestamptz
          WHERE id = $1 AND lifecycle = 'draft'
         RETURNING *`,
        [id, at.toISOString()],
      ),

    retire: (id, at) =>
      updateAgent(
        `UPDATE kernel.cloud_agent SET lifecycle = 'retired', retired_at = $2::timestamptz
          WHERE id = $1 AND lifecycle <> 'retired'
         RETURNING *`,
        [id, at.toISOString()],
      ),

    pause: (id, at) =>
      updateAgent(
        `UPDATE kernel.cloud_agent SET paused_at = $2::timestamptz, pause_reason = 'paused'
          WHERE id = $1 AND paused_at IS NULL AND lifecycle <> 'retired'
         RETURNING *`,
        [id, at.toISOString()],
      ),

    resume: (id) =>
      updateAgent(
        `UPDATE kernel.cloud_agent SET paused_at = NULL, pause_reason = NULL
          WHERE id = $1 AND pause_reason = 'paused' AND sponsor_sub IS NOT NULL
         RETURNING *`,
        [id],
      ),

    nominate: (id, nomineeSub) =>
      updateAgent(
        `UPDATE kernel.cloud_agent SET nominee_sub = $2
          WHERE id = $1 AND lifecycle <> 'retired'
         RETURNING *`,
        [id, nomineeSub],
      ),

    // A person's pause the agent already carries stands, so the acceptance does not lift it.
    removeSponsor: (id, at) =>
      updateAgent(
        `UPDATE kernel.cloud_agent
            SET sponsor_sub = NULL,
                paused_at = COALESCE(paused_at, $2::timestamptz),
                pause_reason = COALESCE(pause_reason, 'sponsor_left')
          WHERE id = $1 AND sponsor_sub IS NOT NULL AND lifecycle <> 'retired'
         RETURNING *`,
        [id, at.toISOString()],
      ),

    acceptSponsorship: (id, nomineeSub) =>
      updateAgent(
        `UPDATE kernel.cloud_agent
            SET sponsor_sub = nominee_sub,
                nominee_sub = NULL,
                paused_at = CASE WHEN pause_reason = 'sponsor_left' THEN NULL ELSE paused_at END,
                pause_reason = CASE WHEN pause_reason = 'sponsor_left' THEN NULL ELSE pause_reason END
          WHERE id = $1 AND nominee_sub = $2 AND lifecycle <> 'retired'
         RETURNING *`,
        [id, nomineeSub],
      ),

    async agentsSponsoredBy(sponsorSub) {
      const result = await client.query(`SELECT id FROM kernel.cloud_agent WHERE sponsor_sub = $1 ORDER BY id`, [sponsorSub]);
      return result.rows.map((raw) => String(raw["id"]));
    },

    async listAgents() {
      const result = await client.query(
        `SELECT a.*, d.version FROM kernel.cloud_agent a
           JOIN kernel.agent_definition d ON d.hash = a.definition_hash
          ORDER BY a.id COLLATE "C"`,
      );
      return result.rows.map((raw) => ({ agent: toAgent(raw), version: String(raw["version"]) }));
    },

    // An agent paused already keeps its pause and its reason; a draft or retired agent has no next act to stop.
    async pauseAllActive(at) {
      // In id order, as a pause by definition takes them.
      const result = await client.query(
        `UPDATE kernel.cloud_agent SET paused_at = $1::timestamptz, pause_reason = 'paused'
          WHERE id IN (
            SELECT id FROM kernel.cloud_agent WHERE lifecycle = 'active' AND paused_at IS NULL
             ORDER BY id FOR UPDATE)
         RETURNING *`,
        [at.toISOString()],
      );
      return result.rows.map(toAgent).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },

    async findRequest(id) {
      const result = await client.query(
        `SELECT id, agent_id, requester_sub, app, capabilities, read_set, required_roles, ends_at, created_at, revoked_at
           FROM kernel.agent_request WHERE id = $1`,
        [id],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toRequest(raw);
    },

    async hasRequestFrom(agentId, requesterSub, at) {
      // A mandate vouches only while it stands (`kernel.mandate_stands`): one past `not_after` the tick has not expired yet stands for nobody.
      const result = await client.query(
        `SELECT 1 FROM kernel.agent_request WHERE agent_id = $1 AND requester_sub = $2 AND revoked_at IS NULL
         UNION ALL
         SELECT 1 FROM kernel.mandate m WHERE m.grantor_sub = $2 AND $1 = ANY(m.agent_ids) AND kernel.mandate_stands(m, $3::timestamptz)
         LIMIT 1`,
        [agentId, requesterSub, at],
      );
      return result.rows.length > 0;
    },

    async insertRequest(row) {
      await client.query(
        `INSERT INTO kernel.agent_request
           (id, agent_id, requester_sub, app, capabilities, read_set, required_roles, ends_at, created_at)
         VALUES ($1, $2, $3, $4, $5::text[], $6::jsonb, $7::text[], $8::timestamptz, $9::timestamptz)`,
        [
          row.id,
          row.agentId,
          row.requesterSub,
          row.app,
          [...row.capabilities],
          JSON.stringify(row.readSet),
          [...row.requiredRoles],
          row.endsAt.toISOString(),
          row.createdAt.toISOString(),
        ],
      );
    },

    async findEnvelope(id) {
      const result = await client.query(
        `SELECT id, agent_id, mode, request_id, mandate_id, parent_envelope_id, tenant, capabilities, read_set, expires_at, created_at,
                revoked_at, revoked_reason
           FROM kernel.agent_envelope WHERE id = $1`,
        [id],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toEnvelope(raw);
    },

    async insertEnvelope(row) {
      await client.query(
        `INSERT INTO kernel.agent_envelope
           (id, agent_id, mode, request_id, mandate_id, parent_envelope_id, tenant, capabilities, read_set, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9::jsonb, $10::timestamptz, $11::timestamptz)`,
        [
          row.id,
          row.agentId,
          row.mode,
          row.requestId ?? null,
          row.mandateId ?? null,
          row.parentEnvelopeId ?? null,
          row.tenant,
          [...row.capabilities],
          JSON.stringify(row.readSet),
          row.expiresAt.toISOString(),
          row.createdAt.toISOString(),
        ],
      );
    },

    async revokeEnvelope(id, reason, at) {
      const result = await client.query(
        `UPDATE kernel.agent_envelope SET revoked_at = $3::timestamptz, revoked_reason = $2
          WHERE id = $1 AND revoked_at IS NULL
         RETURNING id, agent_id, mode, request_id, mandate_id, parent_envelope_id, tenant, capabilities, read_set, expires_at, created_at,
                   revoked_at, revoked_reason`,
        [id, reason, at.toISOString()],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toEnvelope(raw);
    },

    async activeAgentsOfDefinition(app, name) {
      const result = await client.query(
        `SELECT a.* FROM kernel.cloud_agent a
           JOIN kernel.agent_definition d ON d.hash = a.definition_hash
          WHERE d.app = $1 AND d.name = $2 AND a.lifecycle = 'active'
          ORDER BY a.id`,
        [app, name],
      );
      return result.rows.map(toAgent);
    },

    async revokeAgentEnvelopes(agentId, reason, at) {
      const result = await client.query(
        `UPDATE kernel.agent_envelope SET revoked_at = $3::timestamptz, revoked_reason = $2
          WHERE agent_id = $1 AND revoked_at IS NULL AND mitigation_reservation_id IS NULL
         RETURNING id`,
        [agentId, reason, at.toISOString()],
      );
      return result.rows.length;
    },

    async childEnvelopes(parentId) {
      const result = await client.query(
        `SELECT id, agent_id, mode, request_id, mandate_id, parent_envelope_id, tenant, capabilities, read_set, expires_at, created_at,
                revoked_at, revoked_reason
           FROM kernel.agent_envelope WHERE parent_envelope_id = $1 ORDER BY id`,
        [parentId],
      );
      return result.rows.map(toEnvelope);
    },

    async findActReservation(id) {
      const result = await client.query(
        `SELECT id, app, agent_sub, envelope_id, state, mitigation
           FROM kernel.agent_ledger_reservation WHERE id = $1 AND kind = 'act'`,
        [id],
      );
      const raw = result.rows[0];
      if (raw === undefined) return undefined;
      return {
        id: String(raw["id"]),
        app: String(raw["app"]),
        agentSub: String(raw["agent_sub"]),
        envelopeId: String(raw["envelope_id"]),
        state: String(raw["state"]) as ActReservationRow["state"],
        mitigation: raw["mitigation"] === null || raw["mitigation"] === undefined ? undefined : toJson<AgentMitigation>(raw["mitigation"]),
      };
    },

    async mitigationReservationOf(envelopeId) {
      const result = await client.query(`SELECT mitigation_reservation_id FROM kernel.agent_envelope WHERE id = $1`, [envelopeId]);
      return toOptionalString(result.rows[0]?.["mitigation_reservation_id"]);
    },

    async mitigationEnvelopesOf(reservationId) {
      // Two opens of one act wait on each other: the later reads the envelope the earlier founded.
      await client.query(`SELECT id FROM kernel.agent_ledger_reservation WHERE id = $1 FOR UPDATE`, [reservationId]);
      const result = await client.query(
        `SELECT id, agent_id, mode, request_id, mandate_id, parent_envelope_id, tenant, capabilities, read_set, expires_at, created_at,
                revoked_at, revoked_reason
           FROM kernel.agent_envelope WHERE mitigation_reservation_id = $1 ORDER BY created_at, id`,
        [reservationId],
      );
      return result.rows.map(toEnvelope);
    },

    async insertMitigationEnvelope(row, reservationId) {
      await client.query(
        `INSERT INTO kernel.agent_envelope
           (id, agent_id, mode, request_id, mandate_id, tenant, capabilities, read_set, expires_at, created_at, mitigation_reservation_id)
         VALUES ($1, $2, 'mandated', NULL, $3, $4, $5::text[], $6::jsonb, $7::timestamptz, $8::timestamptz, $9)`,
        [
          row.id,
          row.agentId,
          row.mandateId ?? null,
          row.tenant,
          [...row.capabilities],
          JSON.stringify(row.readSet),
          row.expiresAt.toISOString(),
          row.createdAt.toISOString(),
          reservationId,
        ],
      );
    },

    async openMitigations(mandateIds, due) {
      if (mandateIds.length === 0) return [];
      // Settled or held acts recording mitigation, none closed; with `due`, only the app's, once due
      // (`MitigationDueFilter`: every mandate in the chain ended, or the agent paused). A mandate ends once
      // it neither stands (`kernel.mandate_stands`) nor waits active for its `not_before` (`mandateEnded`).
      const result = await client.query(
        `SELECT r.id, e.mandate_id, e.agent_id, r.mitigation
           FROM kernel.agent_ledger_reservation r
           JOIN kernel.agent_envelope e ON e.id = r.envelope_id
           JOIN kernel.mandate m ON m.id = e.mandate_id
           JOIN kernel.cloud_agent a ON a.id = e.agent_id
          WHERE r.kind = 'act' AND r.mitigation IS NOT NULL AND r.state <> 'released' AND e.mitigation_reservation_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM kernel.agent_envelope c WHERE c.mitigation_reservation_id = r.id AND c.revoked_at IS NOT NULL)
            AND e.mandate_id = ANY($1::text[])
            AND ($2::text IS NULL OR (r.app = $2 AND (a.paused_at IS NOT NULL OR NOT EXISTS (
                  SELECT 1 FROM kernel.mandate h WHERE h.chain_id = m.chain_id AND (kernel.mandate_stands(h, $3::timestamptz) OR (h.state = 'active' AND h.not_before > $3::timestamptz))))))
          ORDER BY r.created_at, r.id`,
        [[...mandateIds], due?.app ?? null, due?.at ?? null],
      );
      return result.rows.map((raw) => ({
        reservationId: String(raw["id"]),
        mandateId: String(raw["mandate_id"]),
        agentId: String(raw["agent_id"]),
        mitigation: toJson<AgentMitigation>(raw["mitigation"]),
      }));
    },

    async dueMitigationMandates(due, page) {
      // The mandates `openMitigations` with `due` would answer for, every one of them, paged by id.
      const result = await client.query(
        `WITH due AS (
           SELECT DISTINCT e.mandate_id
             FROM kernel.agent_ledger_reservation r
             JOIN kernel.agent_envelope e ON e.id = r.envelope_id
             JOIN kernel.mandate m ON m.id = e.mandate_id
             JOIN kernel.cloud_agent a ON a.id = e.agent_id
            WHERE r.kind = 'act' AND r.mitigation IS NOT NULL AND r.state <> 'released' AND e.mitigation_reservation_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM kernel.agent_envelope c WHERE c.mitigation_reservation_id = r.id AND c.revoked_at IS NOT NULL)
              AND r.app = $1 AND (a.paused_at IS NOT NULL OR NOT EXISTS (
                    SELECT 1 FROM kernel.mandate h WHERE h.chain_id = m.chain_id AND (kernel.mandate_stands(h, $2::timestamptz) OR (h.state = 'active' AND h.not_before > $2::timestamptz))))
         )
         SELECT (SELECT count(*)::int FROM due) AS total,
                COALESCE((SELECT array_agg(mandate_id ORDER BY mandate_id) FROM (SELECT mandate_id FROM due ORDER BY mandate_id LIMIT $3 OFFSET $4) p), ARRAY[]::text[]) AS ids`,
        [due.app, due.at, page.limit, page.offset],
      );
      const row = result.rows[0];
      return { mandateIds: ((row?.["ids"] ?? []) as unknown[]).map(String), total: Number(row?.["total"] ?? 0) };
    },

    async lockEnvelope(id) {
      await client.query(`SELECT id FROM kernel.agent_envelope WHERE id = $1 FOR UPDATE`, [id]);
    },

    async lockMandatedTasks(chainId, mandateIds, input) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`mandate_tasks:${chainId}`]);
      const { rows } = await client.query(
        `SELECT count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > $2)::int AS running,
                count(*) FILTER (WHERE created_at >= $3)::int AS opened
           FROM kernel.agent_envelope
          WHERE mode = 'mandated' AND mandate_id = ANY($1::text[]) AND parent_envelope_id IS NULL AND mitigation_reservation_id IS NULL`,
        [mandateIds, input.at, input.since],
      );
      return { running: Number(rows[0]?.["running"] ?? 0), opened: Number(rows[0]?.["opened"] ?? 0) };
    },

    async insertWorkerEnvelope(row) {
      await client.query(
        `INSERT INTO kernel.agent_worker_envelope (envelope_id, parent_envelope_id, task_id, entries, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz)`,
        [row.envelopeId, row.parentEnvelopeId, row.taskId, row.entries === undefined ? null : JSON.stringify(row.entries), row.createdAt.toISOString()],
      );
    },

    async findWorkerEnvelope(envelopeId) {
      const result = await client.query(
        `SELECT envelope_id, parent_envelope_id, task_id, entries, created_at FROM kernel.agent_worker_envelope WHERE envelope_id = $1`,
        [envelopeId],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toWorkerEnvelope(raw);
    },

    async findWorkerByTask(parentEnvelopeId, taskId) {
      const result = await client.query(
        `SELECT envelope_id, parent_envelope_id, task_id, entries, created_at FROM kernel.agent_worker_envelope
          WHERE parent_envelope_id = $1 AND task_id = $2`,
        [parentEnvelopeId, taskId],
      );
      const raw = result.rows[0];
      return raw === undefined ? undefined : toWorkerEnvelope(raw);
    },
  };
}

function toWorkerEnvelope(raw: Record<string, unknown>): WorkerEnvelopeRow {
  const entries = raw["entries"];
  return {
    envelopeId: String(raw["envelope_id"]),
    parentEnvelopeId: String(raw["parent_envelope_id"]),
    taskId: String(raw["task_id"]),
    entries:
      entries === null || entries === undefined
        ? undefined
        : ((typeof entries === "string" ? JSON.parse(entries) : entries) as WorkerEntryRow[]),
    createdAt: toDate(raw["created_at"]),
  };
}
