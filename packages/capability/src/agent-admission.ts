/**
 * Step 3c for a cloud agent (`CAP-30a`, `IDN-14`, `AUTHZ-15`): the envelope is introspected and the
 * call admitted only inside it, in the mode it was founded in. A call whose
 * token carries no `envelope_id` and whose principal is no agent passes
 * untouched; a token that carries one is held to it whoever its `sub` is, so
 * a token derived from an agent's (an app's own exchange for a cross-app
 * call) only narrows.
 *
 * In order, each refusal the first that applies:
 *
 * 1. No envelope on an agent's token, no `agent_authority` port, or no
 *    registry to read `on_confirm` from: `unavailable` (503, audited `other`).
 * 2. The kernel unreachable or failing: `unavailable` (fail closed, never 500).
 * 3. An inactive envelope, one past its `exp`, or one naming another agent,
 *    or acting for another than the mode's (`actingForOf`: the requester, the
 *    grantor, or the agent itself in own account): `unavailable`.
 * 4. Mandated: a mandate not yet begun (`not_before`), one past `not_after` or no longer active,
 *    or a replacement whose bounds are wider than the running envelope's
 *    (`CAP-31b`, which also ends the envelope `replaced_wider`): `unavailable`.
 * 5. A paused agent or a demoted accountable person (a role in
 *    `required_roles` missing from `accountable_roles`): `unavailable`, so the
 *    task waits rather than acts.
 * 6. A capability outside the envelope's `<app>.<capability>` set, or one some
 *    descriptor in this app names as `on_confirm`: `denied` (403, `out_of_scope`).
 *    Mandated, also a capability with no `mandate_policy` or no covered
 *    entry (`CAP-31`); own account, one with no owner relation (`AUTHZ-15c`).
 * 7. A capability whose resource type or data class is outside the declared
 *    read set (`CAP-30e`): `not_found` (404, `AUTHZ-04`, `AUTHZ-15`). The
 *    accountable person's own visibility is the pipeline's, since
 *    `acting_for` is them (the agent itself in own account, whose owner
 *    relation then reaches only its own records).
 *
 * The introspection is never cached: one call per invocation, nested ones
 * included, so a pause or revoke stops the next act.
 */
import type { AuthzContext, OperatorContext } from "./context.js";
import { ownerVisibility } from "./descriptor.js";
import type { RegisteredCapability } from "./descriptor.js";
import { actingForOf } from "./agent-ports.js";
import type { AgentDefinition, AuthorityMode, CoveredEntry, EnvelopeIntrospection, MandatePolicy } from "./agent-ports.js";
import { liveAuthorityVerdict } from "./live-authority.js";
import type { MandatePolicies } from "./live-authority.js";
import type { CapabilityRuntimePorts } from "./ports.js";

// The one live check and standing reader live in `live-authority.ts`; the package's index exports them from here too.
export { isDemoted, mandateStanding } from "./live-authority.js";
export type { MandatePolicies, MandateStanding } from "./live-authority.js";

/** A mandated act's mandate and the entry that covers it, as admission read them. */
export interface AdmittedMandate {
  /** The mandate the act books under: the envelope's, or the replacement it now stands under. */
  readonly mandate_id: string;
  readonly entry: CoveredEntry;
}

export type AgentAdmission =
  | { readonly kind: "not_agent" }
  | { readonly kind: "admitted"; readonly envelope: EnvelopeIntrospection; readonly mandate?: AdmittedMandate }
  /** Outside the envelope's capability set: 403, audited `out_of_scope`. */
  | { readonly kind: "denied"; readonly envelope?: EnvelopeIntrospection }
  /** Outside the accountable person's visibility intersected with the read set: 404. */
  | { readonly kind: "not_found"; readonly resource: string; readonly envelope?: EnvelopeIntrospection }
  /** No envelope, an inactive one, or the kernel unreachable: 503, audited `other`. */
  | {
      readonly kind: "unavailable";
      readonly reason:
        | "no_envelope"
        | "envelope_inactive"
        | "kernel_unreachable"
        | "unwired"
        | "mandate_not_started"
        | "mandate_inactive"
        | "replaced_wider"
        | "agent_paused"
        | "requester_demoted";
    };

/** What admission reads `on_confirm` and each entry's `mandate_policy` from: the app's registry. */
export interface AdmissionRegistry {
  all(): Iterable<RegisteredCapability>;
}

/** Never throws (`CAP-30d`): a kernel failure is `unavailable`, so the caller answers 503, not 500. */
export async function admitAgent(args: {
  ports: CapabilityRuntimePorts;
  cap: RegisteredCapability;
  ctx: AuthzContext | OperatorContext;
  correlation_id: string;
  /** Absent, an agent is refused: whether the capability is some descriptor's `on_confirm` cannot be read. */
  registry?: AdmissionRegistry;
  /** The id at the capability's `resource_id_path`: a mitigation envelope reaches its act's target alone (`CAP-31c`). */
  resource_id?: string;
}): Promise<AgentAdmission> {
  const { ctx, cap, ports } = args;
  const envelopeId = ctx.envelope_id;
  if (ctx.principal.type !== "agent" && envelopeId === undefined) return { kind: "not_agent" };
  if (envelopeId === undefined) return { kind: "unavailable", reason: "no_envelope" };
  const authority = ports.agent_authority;
  if (authority === undefined || args.registry === undefined) return { kind: "unavailable", reason: "unwired" };

  let envelope: EnvelopeIntrospection;
  try {
    envelope = await authority.envelope.introspect({ envelope_id: envelopeId, correlation_id: args.correlation_id });
  } catch {
    return { kind: "unavailable", reason: "kernel_unreachable" };
  }
  // The call acts for the person the envelope's mode names, or for no one it may.
  if (actingForOf(envelope) !== ctx.acting_for.sub) return { kind: "unavailable", reason: "envelope_inactive" };
  // `CAP-30a`, `CAP-31c`: the one live check; a mitigation envelope stands through a pause, its mandate's end and its grantor's demotion, for its own acts alone.
  const live = liveAuthorityVerdict(envelope, {
    at: ports.now(),
    agent_sub: ctx.principal.type === "agent" ? ctx.principal.sub : undefined,
    envelope_id: envelopeId,
    point: "admit",
    app: ports.app,
    policies: policiesOf(args.registry),
  });
  if (live.kind === "refused") {
    if (live.reason === "replaced_wider") await endReplacedWider(ports, envelope, args.correlation_id);
    return { kind: "unavailable", reason: live.reason };
  }
  const { mitigation, standing } = live;

  const qualified = `${ports.app}.${cap.name}`;
  if (!envelope.capabilities.includes(qualified)) return { kind: "denied", envelope };
  // A confirmation's outcome is the kernel's to deliver, never an agent's (CONTRACT-NOTES 8).
  if (onConfirmNames(args.registry).has(cap.name)) return { kind: "denied", envelope };

  let mandate: AdmittedMandate | undefined;
  if (mitigation !== undefined) {
    // That entry's mitigation acts, on the act's original target only; only a money refund among them reserves.
    if (!mitigation.capabilities.includes(qualified)) return { kind: "denied", envelope };
    const target = mitigation.target;
    if (target !== undefined && (cap.resource_type !== target.resource_type || args.resource_id !== target.id)) {
      return { kind: "denied", envelope };
    }
    // An act on a record, under a mitigation that names none, has no target it may reach.
    if (target === undefined && cap.resource_id_path !== undefined) return { kind: "denied", envelope };
    // `CAP-18c`: a mitigation refund reserves under its own entry, past the mandate's end; its caps and the remainder still hold.
    // A money act with no entry of its own, or no mandate to book under, would move money no cap bounds: it is refused.
    if (cap.money_movement !== undefined) {
      const entry = envelope.entries?.find((candidate) => candidate.capability === qualified);
      if (cap.money_movement.direction !== "refund" || cap.mandate_policy === undefined || entry === undefined || envelope.mandate === undefined) {
        return { kind: "denied", envelope };
      }
      mandate = { mandate_id: envelope.mandate.id, entry };
    }
  } else if (standing !== undefined) {
    // `CAP-31`: only a mandatable capability runs mandated, and only on an entry the mandate covers.
    const entry = standing.entries.find((candidate) => candidate.capability === qualified);
    if (cap.mandate_policy === undefined || entry === undefined) return { kind: "denied", envelope };
    mandate = { mandate_id: standing.mandate_id, entry };
  }
  // `AUTHZ-15c`: an own-account act reaches only records whose owner relation names the agent.
  if (envelope.mode === "own_account" && ownerVisibility(cap) === undefined) return { kind: "denied", envelope };

  if (
    !envelope.read_set.resource_types.includes(cap.resource_type) ||
    !envelope.read_set.data_classes.includes(cap.data_class)
  ) {
    return { kind: "not_found", resource: cap.resource_type, envelope };
  }
  return mandate === undefined ? { kind: "admitted", envelope } : { kind: "admitted", envelope, mandate };
}

/** Reads `mandate_policy` off the app's registry. */
export function policiesOf(registry: AdmissionRegistry): MandatePolicies {
  const policies = new Map<string, MandatePolicy>();
  for (const cap of registry.all()) {
    if (cap.mandate_policy !== undefined) policies.set(cap.name, cap.mandate_policy as MandatePolicy);
  }
  return (name) => policies.get(name);
}

/**
 * Ends an envelope its replacement widened (`replaced_wider`), so the task
 * hands off. Answers whether the kernel took it; a failure is the next
 * check's to meet, since the act is refused either way.
 */
export async function endReplacedWider(
  ports: CapabilityRuntimePorts,
  envelope: Pick<EnvelopeIntrospection, "envelope_id">,
  correlation_id: string,
): Promise<boolean> {
  try {
    await ports.agent_authority?.envelope.revoke({ envelope_id: envelope.envelope_id, reason: "replaced_wider", correlation_id });
    ports.logger.internal("agent_envelope_replaced_wider", { envelope_id: envelope.envelope_id, correlation_id });
    return true;
  } catch {
    // The kernel unreachable: the act is refused all the same, and the next check revokes again.
    return false;
  }
}

function onConfirmNames(registry: AdmissionRegistry): Set<string> {
  const names = new Set<string>();
  for (const cap of registry.all()) {
    if (cap.confirmation !== undefined) names.add(cap.confirmation.on_confirm);
  }
  return names;
}

/** The envelope an admission read, when it read one: what the invocation's rows carry (`AUD-06f`). */
export function admittedAuthority(
  admission: AgentAdmission,
): { readonly mode: AuthorityMode; readonly envelope_id: string; readonly authority_id: string } | undefined {
  if (admission.kind === "admitted" || admission.kind === "denied" || admission.kind === "not_found") {
    const envelope = admission.envelope;
    return envelope === undefined
      ? undefined
      : { mode: envelope.mode, envelope_id: envelope.envelope_id, authority_id: envelope.authority_id ?? envelope.request_id };
  }
  return undefined;
}

/**
 * What an enqueued job keeps of the invocation that enqueued it (`IDN-07`):
 * the subjects, the correlation id, the scopes checked and, for a cloud
 * agent's work, the envelope. The job exchanges for a token under it
 * (`AgentTokenPort.exchange` for an agent), so its context carries the same
 * `envelope_id` and admission holds it to the same envelope.
 */
export interface EnqueuedIdentity {
  readonly principal_sub: string;
  readonly acting_for_sub: string;
  readonly correlation_id: string;
  readonly scopes: readonly string[];
  readonly envelope_id?: string;
}

export function enqueuedIdentity(ctx: {
  readonly principal: { readonly sub: string };
  readonly acting_for: { readonly sub: string };
  readonly correlation_id: string;
  readonly scopes: readonly string[];
  readonly envelope_id?: string;
}): EnqueuedIdentity {
  return Object.freeze({
    principal_sub: ctx.principal.sub,
    acting_for_sub: ctx.acting_for.sub,
    correlation_id: ctx.correlation_id,
    scopes: Object.freeze([...ctx.scopes]),
    ...(ctx.envelope_id === undefined ? {} : { envelope_id: ctx.envelope_id }),
  });
}

/**
 * `SEC-21f`: on request every outward act is staged. Why `definition` may not
 * run on request beside `registry`: each capability of the running app it
 * offers that reaches outward (side effect `external`) and declares no
 * `confirmation` to stage it with. Empty when it may, or when it runs in no
 * on-request mode. Only what the definition offers is judged: a capability
 * no agent reaches (the confirm path itself, say) is the app's.
 */
export function onRequestOutwardIssues(
  definition: Pick<AgentDefinition, "app" | "offered_capabilities" | "authority_modes">,
  registry: AdmissionRegistry,
): string[] {
  if (!definition.authority_modes.includes("on_request")) return [];
  const offered = new Set(definition.offered_capabilities);
  const issues: string[] = [];
  for (const cap of registry.all()) {
    const qualified = `${definition.app}.${cap.name}`;
    if (!offered.has(qualified) || !cap.side_effects.includes("external") || cap.confirmation !== undefined) continue;
    issues.push(`${qualified} reaches outward and declares no confirmation, so an on-request act of it could not be staged (SEC-21f)`);
  }
  return issues.sort();
}

/** Throws when `onRequestOutwardIssues` names any: an app calls it as it registers an agent definition. */
export function assertAgentDefinitionStages(
  definition: Pick<AgentDefinition, "name" | "app" | "offered_capabilities" | "authority_modes">,
  registry: AdmissionRegistry,
): void {
  const issues = onRequestOutwardIssues(definition, registry);
  if (issues.length > 0) throw new Error(`agent definition ${definition.name}: ${issues.join("; ")}.`);
}
