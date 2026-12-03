/**
 * `create_service_principal`: the kernel-only principal mint, a security-sensitive
 * path (`WF-10`), audited so
 * no principal is unexplained.
 *
 * - Gated by `kernel:principal.write` alone, which no app holds: a service that
 *   could mint principals could mint one for itself (`AUTHZ-03`, `JWT-11`).
 * - `restricted` and off the agent and UI surfaces: the output is a live secret
 *   (`CAP-15`).
 * - Not idempotent: no natural key, every call is a new principal (`CAP-23`).
 * - The audit subject is the name, so denials carry a subject too (`CAP-26`).
 * - `agent_client_id` binds the grant to a registered approved connector with
 *   no second credential; registration is the separate `kernel:client.write`,
 *   so neither alone completes provisioning (`CAP-07`).
 *
 * SECURITY: the returned `client_secret` is never logged, stored in plaintext,
 * or put in the audit envelope (`SEC-05`).
 *
 * `revoke_service_principal`: ends a principal for good, through the pipeline
 * so the revoke has its audit row (`AUTHZ-03`).
 *
 * - Gated by `kernel:grant.write`, the administrators' grant scope, which no
 *   app's service principal holds.
 * - `destructive` with no reversal: nothing revives a revoked principal, and a
 *   replacement is a new mint. Off the agent and job surfaces (`CAP-15` (b)).
 * - Idempotent in outcome: a second revoke keeps the first `revoked_at`.
 *
 * `suspend_service_principal` and `resume_service_principal`: the reversible
 * stop (`IDN-11`), and what the kill switch's agent-client controls invoke.
 *
 * - Gated by `kernel:grant.write`, as revoke is.
 * - Suspend is not `destructive`: resume undoes it, and step 3 refuses a
 *   `destructive` capability on a stale freeze reading or degraded claims,
 *   the moments a stop is most needed. It ends the client's refresh families,
 *   so a resumed agent client acts for a person again only after that person
 *   signs in to it.
 * - Both refuse a revoked principal (`409`): revoke is terminal.
 * - Neither changes a scope: a grant changes only through the committed list
 *   and the deploy's reconcile (`IDN-11`).
 *
 * `suspend_agent_clients`: the kill switch's one press, every registered
 * agent client suspended and its families ended in one unit with one audit
 * row naming the counts. Each client is resumed alone.
 *
 * `list_service_principals`: the operator's read, each principal's name,
 * scopes and state, and whether it is an agent client's grant. Never a secret,
 * hash or verifier.
 */

import { z } from "zod";
import { resourceTypes } from "@yourfriendaaron/capability";
import type { Registry } from "@yourfriendaaron/capability";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { kernelIdentity } from "../../identity/policy.js";
import {
  createClientStore,
  createLinkedServicePrincipal,
  createRefreshTokenStore,
  createServicePrincipal,
  createServicePrincipalStore,
  listServicePrincipals,
  resumeServicePrincipal,
  revokeServicePrincipal,
  suspendAgentClients,
  suspendServicePrincipal,
} from "../../domain/principals.js";
import type { ClientSecretMac } from "../../protocol/client-secret-mac.js";
import { unitOf } from "../unit.js";

const principalResources = resourceTypes("kernel", "service_principal");

const principalName = z.string().min(2).max(64);

/**
 * Refined to the canonical vocabulary: a scope no app can grant mints nothing,
 * a typo only visible as an empty token.
 */
const scopeName = z
  .string()
  .min(1)
  .max(128)
  // A human-only scope is a person's authority, and an administrator's own
  // would let a service widen itself; `mintToken` refuses both too, for rows
  // written outside this door.
  .refine(
    (value) => kernelIdentity().machineMayHold(value),
    "a service principal holds only a vocabulary scope a machine may hold: not human-only, not kernel admin-only",
  );

export function declarePrincipalCapabilities(
  mac: ClientSecretMac,
  registry: Registry,
): void {
  registry.define({
    name: "create_service_principal",
    title: "Mint a service principal",
    summary:
      "Create one program's identity and its scope set, issuing its client secret once; optionally bind it as the enumerated grant of an already-registered agent client.",
    required_scope: KERNEL_SCOPES.PRINCIPAL_WRITE,
    audit_action: "kernel.create_service_principal",
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "restricted",
    resource_type: principalResources.service_principal,
    resource_id_path: "name",
    concurrency: {
      none: true,
      reason: "the row is new; a concurrent mint is a second principal, not a lost update over one",
    },
    surfaces: ["rest", "cli"],
    rest: { method: "POST", path: "/v1/service-principals" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The linked agent client is not an approved registered connector. A standalone mint names no client, so it never fails this way.",
      },
      {
        code: "conflict",
        status: 409,
        when: "A service principal already exists for the linked client. Creation is never an upsert, so a revoked or narrowed binding is neither revived nor widened.",
      },
    ],
    input: z.strictObject({
      name: principalName,
      scopes: z.array(scopeName).min(1).max(64),
      /** A registered approved agent client to bind to; absent, a standalone principal. */
      agent_client_id: z.string().min(4).max(128).optional(),
    }),
    output: z.strictObject({
      /** For a linked grant, the client's own id. */
      id: z.string(),
      name: z.string(),
      scopes: z.array(z.string()),
      /** `null` for a linked grant, whose credential is the client row's. */
      client_secret: z.string().nullable(),
      linked_client_id: z.string().nullable(),
    }),
    handler: async (input, ctx) => {
      // Both stores on the invocation's unit: the row and its audit row commit together (`AUD-10`).
      const handle = unitOf(ctx, "create_service_principal");
      const store = createServicePrincipalStore(handle);
      const clients = createClientStore(handle);
      if (input.agent_client_id !== undefined) {
        const { principal } = await createLinkedServicePrincipal(
          { clients, principals: store },
          {
            name: input.name,
            scopes: input.scopes,
            agentClientId: input.agent_client_id,
          },
        );
        return {
          id: principal.id,
          name: principal.name,
          scopes: principal.scopes,
          client_secret: null,
          linked_client_id: principal.id,
        };
      }
      const { principal, clientSecret } = await createServicePrincipal(store, {
        name: input.name,
        scopes: input.scopes,
      }, mac);
      return {
        id: principal.id,
        name: principal.name,
        scopes: principal.scopes,
        client_secret: clientSecret,
        linked_client_id: null,
      };
    },
  });

  registry.define({
    name: "revoke_service_principal",
    title: "Revoke a service principal",
    summary:
      "Revoke one program's identity so no token is minted for it again; a second revoke changes nothing.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    audit_action: "kernel.revoke_service_principal",
    side_effects: ["write", "idempotent", "destructive"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: principalResources.service_principal,
    resource_id_path: "id",
    concurrency: {
      none: true,
      reason: "the revoke only stamps an unset revoked_at; a concurrent revoke of the same principal reaches the same end state",
    },
    reversal: {
      none: true,
      reason: "a revoked principal is never revived; a replacement is a new principal from create_service_principal",
    },
    surfaces: ["rest", "cli"],
    rest: { method: "POST", path: "/v1/service-principals/{id}/revoke" },
    failure_states: [
      {
        code: "not_found",
        status: 404,
        when: "The id names no service principal the kernel holds.",
      },
    ],
    input: z.strictObject({
      /** A standalone principal's `svc_` id, or a linked grant's client id. */
      id: z.string().min(4).max(128),
    }),
    output: z.strictObject({
      id: z.string(),
      outcome: z.enum(["revoked", "already_revoked"]),
      revoked_at: z.string(),
    }),
    handler: async (input, ctx) => {
      // On the invocation's unit: the stamp and its audit row commit together (`AUD-10`).
      const result = await revokeServicePrincipal(
        createServicePrincipalStore(unitOf(ctx, "revoke_service_principal")),
        { id: input.id },
      );
      return { id: result.id, outcome: result.outcome, revoked_at: result.revokedAt.toISOString() };
    },
  });

  const principalId = z.string().min(4).max(128);
  const revokedConflict = {
    code: "conflict",
    status: 409,
    when: "The principal is revoked. Revoke is terminal: a revoked principal is never suspended, resumed or revived (kernel.principal_revoked).",
  } as const;
  const unknownPrincipal = {
    code: "not_found",
    status: 404,
    when: "The id names no service principal the kernel holds.",
  } as const;

  registry.define({
    name: "suspend_service_principal",
    title: "Suspend a service principal",
    summary:
      "Stop one program's identity, an agent client's included, from getting any token until it is resumed, and end every refresh session issued to it. Suspending a suspended principal keeps the first suspension.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    audit_action: "kernel.suspend_service_principal",
    // Not `destructive`: resume undoes it, and a stop has to run on a stale
    // freeze reading and on degraded claims.
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: principalResources.service_principal,
    resource_id_path: "id",
    concurrency: {
      none: true,
      reason: "the suspend only stamps an unset suspended_at; a concurrent suspend of the same principal reaches the same end state",
    },
    reversal: { capability: "resume_service_principal" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/service-principals/{id}/suspend" },
    failure_states: [unknownPrincipal, revokedConflict],
    input: z.strictObject({
      /** A standalone principal's `svc_` id, or an agent client's id. */
      id: principalId,
    }),
    output: z.strictObject({
      id: z.string(),
      outcome: z.enum(["suspended", "already_suspended"]),
      suspended_at: z.string(),
      /** How many refresh sessions issued to the client this call ended. */
      refresh_families_ended: z.number().int().nonnegative(),
    }),
    handler: async (input, ctx) => {
      // On the invocation's unit: the stamp, the ended families and the audit row commit together (`AUD-10`).
      const handle = unitOf(ctx, "suspend_service_principal");
      const result = await suspendServicePrincipal(
        { principals: createServicePrincipalStore(handle), refreshTokens: createRefreshTokenStore(handle) },
        { id: input.id },
      );
      ctx.auditExtra("kernel.refresh_families_ended", result.familiesEnded);
      return {
        id: result.id,
        outcome: result.outcome,
        suspended_at: result.suspendedAt.toISOString(),
        refresh_families_ended: result.familiesEnded,
      };
    },
  });

  registry.define({
    name: "resume_service_principal",
    title: "Resume a service principal",
    summary:
      "Let a suspended program's identity get tokens again. An agent client acts for a person again only once that person signs in to it; a principal that is not suspended is left as it is.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    audit_action: "kernel.resume_service_principal",
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: principalResources.service_principal,
    resource_id_path: "id",
    concurrency: {
      none: true,
      reason: "the resume only clears a set suspended_at; a concurrent resume of the same principal reaches the same end state",
    },
    reversal: { capability: "suspend_service_principal" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/service-principals/{id}/resume" },
    failure_states: [unknownPrincipal, revokedConflict],
    input: z.strictObject({
      id: principalId,
    }),
    output: z.strictObject({
      id: z.string(),
      outcome: z.enum(["resumed", "not_suspended"]),
    }),
    handler: async (input, ctx) => {
      // On the invocation's unit: the ended families, the cleared stamp and the audit row commit together (`AUD-10`).
      const handle = unitOf(ctx, "resume_service_principal");
      const result = await resumeServicePrincipal(
        { principals: createServicePrincipalStore(handle), refreshTokens: createRefreshTokenStore(handle) },
        { id: input.id },
      );
      ctx.auditExtra("kernel.refresh_families_ended", result.familiesEnded);
      return { id: result.id, outcome: result.outcome };
    },
  });

  registry.define({
    name: "suspend_agent_clients",
    title: "Suspend every agent client",
    summary:
      "Stop every registered agent client that is not revoked from getting any token until each is resumed, and end every refresh session issued to any of them, in one step. People's own sessions are untouched; a client already suspended keeps its first suspension.",
    required_scope: KERNEL_SCOPES.GRANT_WRITE,
    audit_action: "kernel.suspend_agent_clients",
    // Not `destructive`: each client's resume undoes it, and a stop has to run
    // on a stale freeze reading and on degraded claims.
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: principalResources.service_principal,
    reversal: { capability: "resume_service_principal" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/agent-clients/suspend" },
    input: z.strictObject({}),
    output: z.strictObject({
      /** Agent clients this call suspended. */
      suspended: z.number().int().nonnegative(),
      /** Agent clients already suspended, whose first suspension stands. */
      already_suspended: z.number().int().nonnegative(),
      refresh_families_ended: z.number().int().nonnegative(),
    }),
    handler: async (_input, ctx) => {
      // One unit: every stamp, every ended family and the one audit row commit together, or none does (`AUD-10`).
      const handle = unitOf(ctx, "suspend_agent_clients");
      const result = await suspendAgentClients({
        principals: createServicePrincipalStore(handle),
        refreshTokens: createRefreshTokenStore(handle),
      });
      ctx.auditExtra("kernel.agent_clients_suspended", result.suspended);
      ctx.auditExtra("kernel.agent_clients_already_suspended", result.alreadySuspended);
      ctx.auditExtra("kernel.refresh_families_ended", result.familiesEnded);
      return {
        suspended: result.suspended,
        already_suspended: result.alreadySuspended,
        refresh_families_ended: result.familiesEnded,
      };
    },
  });

  registry.define({
    name: "list_service_principals",
    title: "List the service principals",
    summary:
      "Every program identity the kernel holds, oldest first: its name, its scopes, whether it is an agent client's grant, and when it was suspended or revoked. No secret is returned.",
    required_scope: KERNEL_SCOPES.GRANT_READ,
    audit_action: "kernel.list_service_principals",
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: principalResources.service_principal,
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "GET", path: "/v1/service-principals" },
    input: z.strictObject({}),
    output: z.strictObject({
      principals: z.array(
        z.strictObject({
          id: z.string(),
          name: z.string(),
          scopes: z.array(z.string()),
          agent_client: z.boolean(),
          suspended_at: z.string().nullable(),
          revoked_at: z.string().nullable(),
        }),
      ),
    }),
    handler: async (_input, ctx) => {
      const principals = await listServicePrincipals(createServicePrincipalStore(unitOf(ctx, "list_service_principals")));
      return {
        principals: principals.map((principal) => ({
          id: principal.id,
          name: principal.name,
          scopes: principal.scopes,
          agent_client: principal.agentClient,
          suspended_at: principal.suspendedAt?.toISOString() ?? null,
          revoked_at: principal.revokedAt?.toISOString() ?? null,
        })),
      };
    },
  });
}
