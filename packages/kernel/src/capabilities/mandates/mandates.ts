// SECURITY: drafts, replaces, revokes, lists and reviews mandates; none is reachable by a cloud agent, `contracts/security.md` "Security-sensitive paths".
/**
 * The mandate capabilities (as-8wp.3, `IDN-15`). Signing is not here: it is
 * the kernel's page `sign_mandate` (`surfaces/mandate-sign.ts`), behind
 * sign-in and a step-up, which no token reaches.
 *
 * - `draft_mandate` (`kernel:mandates.draft`): the grantor, or an app acting
 *   for them, drafts a mandate; the answer carries the page to sign it on.
 * - `replace_mandate` (`kernel:mandates.draft`): the grantor drafts a
 *   replacement naming an active predecessor; signing it replaces that one.
 * - `revoke_mandate` (`kernel:mandates.revoke`): the grantor, a covered
 *   agent's sponsor or a kernel admin, with no step-up.
 * - `list_mandates` (`kernel:mandates.read`): a person's own and their
 *   agents' mandates, an app's agents' mandates, or every one for a kernel admin.
 * - `complete_mandate_review` (`kernel:mandates.review`): the grantor.
 *
 * Every one declares `agent_reachable: false` and refuses a caller that is a
 * cloud agent or acts inside an agent's task (`IDN-15d`), on top of the
 * scope step: no agent's grant holds a kernel scope. Each handler writes
 * through the invocation's unit, so the change and the pipeline's audit row
 * commit together (`AUD-10`).
 */

import { z } from "zod";
import {
  DomainError,
  Forbidden,
  MandateGrant,
  NotFound,
  isDelegated,
  listInput,
  listOutput,
  reachedByAgent,
  resourceTypes,
} from "@yourfriendaaron/capability";
import type { InvocationContext, Registry } from "@yourfriendaaron/capability";
import { createAgentStore } from "../../db/agents/store.js";
import { createGrantStore } from "../../db/identity/grants.js";
import { createInboxStore } from "../../db/inbox/inbox.js";
import type { InboxStore } from "../../db/inbox/inbox.js";
import { callerApp, createServiceBindings } from "../../domain/caller-app.js";
import type { SqlClient } from "../../db-client.js";
import {
  MANDATE_TIMING,
  completeMandateReview,
  createMandateStore,
  draftMandate,
  effectiveState,
  revokeMandate,
  signPathOf,
} from "../../domain/mandates.js";
import type { MandateListScope, MandateRow, MandateStores } from "../../domain/mandates.js";
import type { CloudAgentDirectory } from "../../domain/inbox.js";
import { kernelIdentity } from "../../identity/policy.js";
import { KERNEL_SCOPES } from "../../identity/scopes.js";
import { unitOf } from "../unit.js";

const mandateResources = resourceTypes("kernel", "mandate");
// Approved names, each a string constant so the source-reach walk reads the define blocks (`CAP-08`).
const DRAFT_MANDATE = "draft_mandate";
const REPLACE_MANDATE = "replace_mandate";
const REVOKE_MANDATE = "revoke_mandate";
const LIST_MANDATES = "list_mandates";
const COMPLETE_REVIEW = "complete_mandate_review";

/** The mandate capability names, here and nowhere else in the kernel. */
export const MANDATE_CAPABILITY_NAMES = {
  draft: DRAFT_MANDATE,
  replace: REPLACE_MANDATE,
  revoke: REVOKE_MANDATE,
  list: LIST_MANDATES,
  complete_review: COMPLETE_REVIEW,
} as const;

/** The stores a handler reads and writes, built from the invocation's unit. */
export interface MandateCapabilityStores extends MandateStores {
  inbox: InboxStore;
  /** The caller's bound app (`kernel.service_app_binding`), never the input's; `callerApp` reads it as `boundAppOf`. */
  boundApp(serviceId: string): Promise<string | undefined>;
}

export function sqlMandateStores(handle: SqlClient, directory: CloudAgentDirectory): MandateCapabilityStores {
  return {
    mandates: createMandateStore(handle),
    agents: createAgentStore(handle),
    grants: createGrantStore(handle),
    inbox: createInboxStore(handle),
    isCloudAgent: (sub) => directory.isCloudAgent(sub),
    boundApp: createServiceBindings(handle).boundAppOf,
  };
}

export interface MandateCapabilityDeps {
  /** What the kernel knows of cloud agents: a grantor is never one. */
  directory: CloudAgentDirectory;
  /** The kernel's review cadence in days (`mandate_review_days`); 90 when absent. */
  reviewDays?: () => number;
  /** Absent, the SQL stores over the invocation's unit; a test passes in-memory ones. */
  stores?: (handle: SqlClient) => MandateCapabilityStores;
  now?: () => Date;
}

const mandateId = z.string().max(30).regex(/^mdt_[0-9A-HJKMNP-TV-Z]{26}$/);
const states = ["draft", "active", "revoked", "replaced", "expired"] as const;

const mandateOutput = z.strictObject({
  id: z.string(),
  chain_id: z.string(),
  predecessor_id: z.string().nullable(),
  grantor_sub: z.string(),
  definition_name: z.string(),
  definition_hash: z.string(),
  agent_ids: z.array(z.string()),
  state: z.enum(states),
  not_before: z.string(),
  not_after: z.string(),
  grant_sha256: z.string(),
  required_roles: z.array(z.string()).nullable(),
  signed_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
  last_reviewed_at: z.string().nullable(),
  review_due_at: z.string().nullable(),
  /** The kernel page a draft is signed on, while its challenge lives. */
  sign_url: z.string().nullable(),
  grant: MandateGrant,
  /**
   * `CAP-31c`, to the calling app alone: the acts under this mandate whose
   * recorded mitigation is due (the mandate ended or the agent is paused) and
   * has not run. The app's mitigation drain opens a mitigation envelope for
   * each. Absent when there are none.
   */
  open_mitigations: z
    .array(
      z.strictObject({
        reservation_id: z.string(),
        agent_id: z.string(),
        capabilities: z.array(z.string()),
        target: z.strictObject({ resource_type: z.string(), id: z.string() }).nullable(),
      }),
    )
    .optional(),
});

function mandateView(row: MandateRow, now: Date): z.infer<typeof mandateOutput> {
  const state = effectiveState(row, now);
  const signable = state === "draft" && row.challengeSpentAt === undefined && row.challengeExpiresAt.getTime() > now.getTime();
  return {
    id: row.id,
    chain_id: row.chainId,
    predecessor_id: row.predecessorId ?? null,
    grantor_sub: row.grantorSub,
    definition_name: row.definitionName,
    definition_hash: row.definitionHash,
    agent_ids: [...row.agentIds],
    state,
    not_before: row.notBefore.toISOString(),
    not_after: row.notAfter.toISOString(),
    grant_sha256: row.grantSha256,
    required_roles: row.requiredRoles === undefined ? null : [...row.requiredRoles],
    signed_at: row.signedAt?.toISOString() ?? null,
    revoked_at: row.revokedAt?.toISOString() ?? null,
    last_reviewed_at: row.lastReviewedAt?.toISOString() ?? null,
    review_due_at: row.reviewDueAt?.toISOString() ?? null,
    sign_url: signable ? `${kernelIdentity().issuer()}${signPathOf(row.id)}` : null,
    grant: row.grant,
  };
}

/** `IDN-15d`: a cloud agent, or an app acting inside an agent's task, reaches no mandate capability. */
function refuseAgent(ctx: InvocationContext): void {
  if (reachedByAgent(ctx)) {
    throw new Forbidden("business_rule", "No cloud agent drafts, signs, widens, extends, replaces, revokes or reviews a mandate.");
  }
}

/** A person, directly or through an app acting for them: the person is `acting_for`. */
function personOf(ctx: InvocationContext): string {
  if (ctx.acting_for.type !== "user") throw new NotFound(mandateResources.mandate);
  return ctx.acting_for.sub;
}

/** One `forbidden` per capability (`CAP-21`): the agent refusal, and the capability's own reason. */
const forbidden = (reason: string) =>
  ({
    code: "forbidden",
    status: 403,
    when: `The caller is a cloud agent or acts inside an agent's task, as no agent reaches a mandate (IDN-15d); or ${reason}`,
  }) as const;
const notAPerson = { code: "not_found", status: 404, when: "The caller acts for no person." } as const;
const draftFailures = [
  forbidden(
    "the grant names another grantor, the grantor is no person the kernel holds, or the grantor's own grant does not reach every entry and mitigation act.",
  ),
  {
    code: "invalid_input",
    status: 422,
    when: "The grant is malformed (a recurring bound lacking a per-act or cumulative cap, a missing not_before or not_after among them) or does not fit what it names: inactive agents, an entry the definition does not offer, another bounds schema or bounds outside it, a read set past the definition's, or a window already over.",
  },
] as const;

type OpenMitigationView = NonNullable<z.infer<typeof mandateOutput>["open_mitigations"]>[number];

/**
 * `CAP-31c`: the due, unrun mitigations of the acts `app` reserved under
 * these mandates, by mandate: due once the mandate's chain has no active
 * mandate left or the act's agent is paused (`MitigationDueFilter`). A store
 * that keeps no mitigation envelopes reports none.
 */
async function openMitigationsOf(stores: MandateCapabilityStores, mandates: readonly MandateRow[], app: string, now: Date): Promise<Map<string, OpenMitigationView[]>> {
  const out = new Map<string, OpenMitigationView[]>();
  const rows = (await stores.agents.openMitigations?.(mandates.map((row) => row.id), { app, at: now })) ?? [];
  for (const row of rows) {
    const list = out.get(row.mandateId) ?? [];
    list.push({
      reservation_id: row.reservationId,
      agent_id: row.agentId,
      capabilities: [...row.mitigation.capabilities],
      target: row.mitigation.target === undefined ? null : { ...row.mitigation.target },
    });
    out.set(row.mandateId, list);
  }
  return out;
}

export function declareMandateCapabilities(deps: MandateCapabilityDeps, registry: Registry): void {
  const now = () => (deps.now ?? (() => new Date()))();
  const reviewDays = () => deps.reviewDays?.() ?? MANDATE_TIMING.review_days_default;
  const storesOf = (ctx: InvocationContext, capability: string): MandateCapabilityStores =>
    (deps.stores ?? ((handle) => sqlMandateStores(handle, deps.directory)))(unitOf(ctx, capability));

  registry.define({
    name: DRAFT_MANDATE,
    title: "Draft a mandate",
    summary:
      "Draft a mandate a grantor gives one cloud agent or a fleet: its entries and bounds, caps, window and read set, for the grantor to sign on the kernel's page behind a step-up within 24 hours.",
    required_scope: KERNEL_SCOPES.MANDATE_DRAFT,
    agent_reachable: false,
    audit_action: `kernel.${DRAFT_MANDATE}`,
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: mandateResources.mandate,
    resource_id: ({ output }) => output.mandate.id,
    concurrency: { none: true, reason: "each draft is a new row; a concurrent draft is a second draft, not a lost update" },
    reversal: { capability: REVOKE_MANDATE },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/mandates" },
    failure_states: [...draftFailures, notAPerson],
    input: z.strictObject({ grant: MandateGrant }),
    output: z.strictObject({ mandate: mandateOutput }),
    handler: async (input, ctx) => {
      refuseAgent(ctx);
      const stores = storesOf(ctx, DRAFT_MANDATE);
      const at = now();
      const row = await draftMandate(stores, { grant: input.grant, actorSub: personOf(ctx), now: at });
      ctx.auditExtra("kernel.mandate_chain", row.chainId);
      return { mandate: mandateView(row, at) };
    },
  });

  registry.define({
    name: REPLACE_MANDATE,
    title: "Replace a mandate",
    summary:
      "Draft a new mandate replacing an active one: it keeps the predecessor's chain, so its usage and liabilities carry over, and it takes effect only when the grantor signs it, which moves the predecessor to replaced.",
    required_scope: KERNEL_SCOPES.MANDATE_DRAFT,
    agent_reachable: false,
    audit_action: `kernel.${REPLACE_MANDATE}`,
    side_effects: ["write"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: mandateResources.mandate,
    resource_id: ({ output }) => output.mandate.id,
    concurrency: { none: true, reason: "the replacement is a new draft; only one draft of a predecessor can be signed, by a conditional move" },
    reversal: { capability: REVOKE_MANDATE },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/mandates/{id}/replace" },
    failure_states: [
      ...draftFailures,
      { code: "not_found", status: 404, when: "The predecessor is unknown or not the caller's, or the caller acts for no person." },
      { code: "conflict", status: 409, when: "The predecessor is not active (kernel.mandate_not_active)." },
    ],
    input: z.strictObject({ id: mandateId, grant: MandateGrant }),
    output: z.strictObject({ mandate: mandateOutput }),
    handler: async (input, ctx) => {
      refuseAgent(ctx);
      const stores = storesOf(ctx, REPLACE_MANDATE);
      const at = now();
      const row = await draftMandate(stores, { grant: input.grant, actorSub: personOf(ctx), predecessorId: input.id, now: at });
      ctx.auditExtra("kernel.mandate_chain", row.chainId);
      return { mandate: mandateView(row, at) };
    },
  });

  registry.define({
    name: REVOKE_MANDATE,
    title: "Revoke a mandate",
    summary:
      "End a draft or active mandate now, with no step-up, by its grantor, a covered agent's sponsor or a kernel admin; a second revoke changes nothing.",
    required_scope: KERNEL_SCOPES.MANDATE_REVOKE,
    agent_reachable: false,
    audit_action: `kernel.${REVOKE_MANDATE}`,
    // Not `destructive` in the confirmation sense: stopping authority must run on a stale freeze reading.
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: mandateResources.mandate,
    resource_id_path: "id",
    concurrency: { none: true, reason: "the revoke moves only a draft or active row; a concurrent revoke finds it revoked" },
    reversal: { none: true, reason: "a revoked mandate stays revoked; the grantor drafts and signs a new one" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/mandates/{id}/revoke" },
    failure_states: [
      forbidden("the caller is not the grantor, a covered agent's sponsor or a kernel admin."),
      { code: "not_found", status: 404, when: "The id names no mandate, or the caller acts for no person." },
      { code: "conflict", status: 409, when: "The mandate was replaced or has expired (kernel.mandate_ended)." },
    ],
    input: z.strictObject({ id: mandateId }),
    output: z.strictObject({ mandate: mandateOutput, outcome: z.enum(["revoked", "already_revoked"]) }),
    handler: async (input, ctx) => {
      refuseAgent(ctx);
      const stores = storesOf(ctx, REVOKE_MANDATE);
      const at = now();
      const result = await revokeMandate(stores, {
        id: input.id,
        actor: { sub: personOf(ctx), admin: ctx.scopes.includes(KERNEL_SCOPES.CLOUD_AGENT_MANAGE) },
        now: at,
      });
      return { mandate: mandateView(result.mandate, at), outcome: result.outcome };
    },
  });

  registry.define({
    name: LIST_MANDATES,
    title: "List mandates",
    summary:
      "List mandates newest first: a person's own and those covering agents they sponsor, an app's for its own agents, or every one for a kernel admin, each with its state, window and grant.",
    required_scope: KERNEL_SCOPES.MANDATE_READ,
    agent_reachable: false,
    audit_action: `kernel.${LIST_MANDATES}`,
    side_effects: ["read"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: mandateResources.mandate,
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "GET", path: "/v1/mandates" },
    failure_states: [
      forbidden("the calling service is not bound to an app."),
      { code: "not_found", status: 404, when: "The caller is a delegated token acting for no person." },
      { code: "invalid_input", status: 422, when: "A caller other than an app's service asks for the mandates with due mitigations." },
    ],
    input: listInput({
      filters: {
        state: z.array(z.enum(states)).max(5).optional(),
        /** `due`: only the mandates with a due, unrun mitigation of the calling app's acts (`CAP-31c`), every one of them by id. */
        mitigations: z.literal("due").optional(),
      },
    }),
    output: listOutput(mandateOutput),
    handler: async (input, ctx) => {
      refuseAgent(ctx);
      const stores = storesOf(ctx, LIST_MANDATES);
      let scope: MandateListScope;
      if (!isDelegated(ctx) && ctx.principal.type === "service") {
        scope = { kind: "app", app: await callerApp({ boundAppOf: (serviceId) => stores.boundApp(serviceId) }, ctx, { resource: mandateResources.mandate }) };
      } else if (ctx.scopes.includes(KERNEL_SCOPES.CLOUD_AGENT_MANAGE) && !isDelegated(ctx)) {
        scope = { kind: "all" };
      } else {
        const subject = personOf(ctx);
        scope = { kind: "person", subject, agentIds: await stores.agents.agentsSponsoredBy(subject) };
      }
      const at = now();
      const paging = { limit: input.page_size, offset: (input.page - 1) * input.page_size };
      if (input.mitigations === "due") {
        // The mitigation drain's read: every mandate with a due mitigation of this app's acts, by id, whatever its age.
        if (scope.kind !== "app") throw new DomainError({ code: "invalid_input", status: 422, detail: "Only an app's service lists the mandates with its due mitigations." });
        const page = (await stores.agents.dueMitigationMandates?.({ app: scope.app, at }, paging)) ?? { mandateIds: [], total: 0 };
        // One unit's client runs one query at a time: each mandate in turn.
        const rows: MandateRow[] = [];
        for (const id of page.mandateIds) {
          const row = await stores.mandates.find(id);
          if (row !== undefined) rows.push(row);
        }
        const open = await openMitigationsOf(stores, rows, scope.app, at);
        return {
          items: rows.map((row) => ({ ...mandateView(row, at), open_mitigations: open.get(row.id) ?? [] })),
          page: input.page,
          page_size: input.page_size,
          total_items: page.total,
        };
      }
      const { items, total } = await stores.mandates.list(scope, input.state === undefined ? {} : { states: input.state }, paging);
      const views = items.map((row) => mandateView(row, at));
      if (scope.kind === "app") {
        const open = await openMitigationsOf(stores, items, scope.app, at);
        return {
          items: views.map((view) => (open.has(view.id) ? { ...view, open_mitigations: open.get(view.id) } : view)),
          page: input.page,
          page_size: input.page_size,
          total_items: total,
        };
      }
      return { items: views, page: input.page, page_size: input.page_size, total_items: total };
    },
  });

  registry.define({
    name: COMPLETE_REVIEW,
    title: "Confirm a mandate's review",
    summary:
      "Record that the grantor reviewed an active mandate and it still holds; the next review falls one cadence later, and the open review item closes. It changes no authority.",
    required_scope: KERNEL_SCOPES.MANDATE_REVIEW,
    agent_reachable: false,
    audit_action: `kernel.${COMPLETE_REVIEW}`,
    side_effects: ["write", "idempotent"],
    confirmed_by: "none",
    data_class: "confidential",
    resource_type: mandateResources.mandate,
    resource_id_path: "id",
    concurrency: { none: true, reason: "the review only stamps the time and the next due date; a concurrent review reaches the same state" },
    reversal: { none: true, reason: "a review records the grantor's confirmation; revoke_mandate ends the mandate instead" },
    surfaces: ["rest", "ui", "cli"],
    rest: { method: "POST", path: "/v1/mandates/{id}/review" },
    failure_states: [
      forbidden("the caller is not the mandate's grantor."),
      { code: "not_found", status: 404, when: "The id names no mandate, or the caller acts for no person." },
      { code: "conflict", status: 409, when: "The mandate is not active (kernel.mandate_not_active)." },
    ],
    input: z.strictObject({ id: mandateId }),
    output: z.strictObject({ mandate: mandateOutput }),
    handler: async (input, ctx) => {
      refuseAgent(ctx);
      const stores = storesOf(ctx, COMPLETE_REVIEW);
      const at = now();
      const row = await completeMandateReview(stores, { id: input.id, actorSub: personOf(ctx), now: at, reviewDays: reviewDays() });
      return { mandate: mandateView(row, at) };
    },
  });
}

