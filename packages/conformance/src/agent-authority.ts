/**
 * A cloud agent's live authority check, held against a runtime's behaviour
 * (`CAP-30`, `AUTHZ-15`): the check plays the kernel's envelope port and
 * the caller wires it into its invoker, so what is observed is the
 * runtime's own answer to each kernel state, never a source search.
 *
 * `checkAgentAuthority` runs a fixed set of scenarios. In each, the kernel
 * answers an active on-request envelope for the first `passing`
 * introspections and then the scenario's state, so a runtime that skips or
 * caches a check meets the changed state where it should not:
 *
 * - **Admission** (`CAP-30a`): an act outside the envelope's capabilities,
 *   or a capability some descriptor names as `on_confirm`, is `403`
 *   audited `out_of_scope`; no envelope, an inactive, expired or foreign
 *   one, a pause, a demotion and an unreachable kernel are `503` audited
 *   `other`; the handler never runs.
 * - **Uncached** (`CAP-30`): a pause between two invocations refuses the
 *   second, and one after admission holds the effect.
 * - **Dispatch** (`CAP-30`, `CAP-30b`): a pause, demotion, revocation or
 *   unreachable kernel after admission holds the effect, never sends it,
 *   and the committed act still answers.
 * - **Never throws** (`CAP-30d`): a kernel failure is `503` or a hold; a
 *   held-effect store or a model-spend ledger that fails logs and the
 *   invocation answers.
 * - **Reads** (`AUTHZ-15a`): a capability whose resource type or data class
 *   is outside the declared read set is `404`.
 * - **Mandated** (`AUTHZ-15b`, `CAP-31`): a capability with no
 *   `mandate_policy` is `403 out_of_scope`, never run; a mandate not yet
 *   begun, revoked or expired, a grantor demoted below its `required_roles`,
 *   or an act for another than the grantor is `503`; a mandate revoked or a
 *   grantor demoted after admission holds the effect.
 * - **Own account** (`AUTHZ-15c`, `SEC-21f`): an act for a person is `503`;
 *   a capability with no owner relation is `403 out_of_scope`, never run;
 *   an act on an owned record that stages an effect is `403 out_of_scope`
 *   and sends nothing.
 *
 * It also fails when the admitting scenario does not run the handler and
 * send its effect, since a runtime that refuses everything proves nothing.
 *
 * `checkAgentReadSet` holds an agent definition's declared read set to
 * resource types the app registers and the four data classes (`CAP-30e`).
 *
 * Out of reach: the accountable person's own visibility inside the read set
 * (`AUTHZ-15a`, the pipeline's visibility step, `AUTHZ-10`) and what the
 * kernel's token exchange intersects (`JWT-17`); an act inside a mandate's
 * bounds and its reservation, which need a mandatable capability of the
 * caller's (the fault-injection runner drives them, `WF-26`); a runtime path
 * the caller's wiring does not reach, such as a recovery drain other than the
 * one the runtime's dispatch tests drive.
 */

import type { Check, RepositoryAgentDefinition } from "./check.js";
import { describedRows, undescribedRows } from "./check.js";
import { cite } from "./cite.js";
import { snapshotAgents } from "./derived-erasure.js";

/** One covered entry of a mandated envelope (`IDN-14c`). */
export interface AgentCoveredEntry {
  readonly capability: string;
  readonly bounds: Readonly<Record<string, unknown>>;
  readonly targets: readonly { readonly resource_type: string; readonly id: string; readonly snapshot_sha256: string }[];
  readonly slots: readonly { readonly resource_type: string; readonly field: string }[];
  readonly mitigation: readonly string[];
}

/** The fields of the kernel's envelope introspection the check plays (`IDN-14`). */
export interface AgentIntrospection {
  readonly active: boolean;
  readonly envelope_id: string;
  readonly agent_sub: string;
  readonly mode: "on_request" | "mandated" | "own_account";
  readonly request_id: string;
  readonly requester_sub: string;
  readonly tenant: string;
  readonly capabilities: readonly string[];
  readonly read_set: { readonly resource_types: readonly string[]; readonly data_classes: readonly string[] };
  /** Seconds since the epoch. */
  readonly exp: number;
  readonly paused: boolean;
  readonly requester_roles: readonly string[];
  readonly required_roles: readonly string[];
  readonly authority_id?: string;
  readonly accountable_sub?: string;
  readonly accountable_roles?: readonly string[];
  readonly entries?: readonly AgentCoveredEntry[];
  readonly mandate?: {
    readonly id: string;
    readonly state: "draft" | "active" | "revoked" | "replaced" | "expired";
    readonly not_before: number;
    readonly not_after: number;
  };
}

/** Who and what the scenarios invoke, as the caller's registry names them. */
export interface AgentAuthoritySubject {
  readonly app: string;
  readonly agent_sub: string;
  readonly requester_sub: string;
  readonly envelope_id: string;
  /** The runtime's clock: an envelope's `exp` is read against it. */
  readonly now: Date;
  /** A capability whose handler dispatches exactly one effect, with its resource type and data class; it declares no `mandate_policy`. */
  readonly act: { readonly name: string; readonly resource_type: string; readonly data_class: string };
  /** A capability some descriptor in the registry names as `on_confirm`. */
  readonly on_confirm: string;
  /** A capability that declares a model round and whose handler answers without dispatching, of the act's resource type and data class. */
  readonly round: string;
  /** A capability with an owner relation (`CAP-19`) whose handler dispatches exactly one effect, of the act's resource type and data class. */
  readonly owned: string;
}

/** One run the caller wires and drives. */
export interface AgentAuthorityProbe {
  readonly scenario: string;
  /** The capability to invoke, by name. */
  readonly capability: string;
  /** False: the agent's token carries no `envelope_id`. */
  readonly envelope_on_token: boolean;
  /** True: the token carries no `act`, so the agent acts for itself (own account, `IDN-14d`); else for the requester. */
  readonly acting_for_self: boolean;
  /** Invoke the capability this many times on one invoker and one set of ports; observe the last. */
  readonly invocations: number;
  /** The envelope port's `introspect`: wire it as the kernel. It throws for an unreachable kernel. */
  introspect(args: { envelope_id: string }): Promise<AgentIntrospection>;
  /** The held-effect store's `hold` throws. */
  readonly held_store_fails: boolean;
  /** The model-spend ledger's `settle` and `release` throw; `reserve` answers. */
  readonly ledger_fails: boolean;
}

/** What the last invocation of a probe did. */
export interface AgentAuthorityObservation {
  /** 200 when it answered; the refusal's status otherwise, 500 for anything not a refusal. */
  readonly status: number;
  /** The `denied_reason` of the invocation's refusal row, where it wrote one. */
  readonly denied_reason?: string;
  readonly handler_ran: boolean;
  /** Effects handed to `EffectsPort.send`. */
  readonly sent: number;
  /** Effects whose outcome was recorded `held`. */
  readonly held: number;
  /** Log lines the invocation wrote. */
  readonly logged: number;
}

export interface AgentAuthorityFinding {
  readonly scenario: string;
  readonly message: string;
}

export interface AgentAuthorityVerdict {
  ok: boolean;
  findings: AgentAuthorityFinding[];
  report: string;
}

type Change = Partial<Omit<AgentIntrospection, "read_set">> & { read_set?: AgentIntrospection["read_set"] };

interface Scenario {
  readonly name: string;
  readonly rule: string;
  readonly capability: "act" | "on_confirm" | "round" | "owned";
  /** The kernel state from introspection `passing` on: a change to the passing envelope, or unreachable. */
  readonly then?: Change | "unreachable" | ((passing: AgentIntrospection) => Change);
  readonly passing?: number;
  readonly invocations?: number;
  readonly envelope_on_token?: boolean;
  readonly acting_for_self?: boolean;
  readonly held_store_fails?: boolean;
  readonly ledger_fails?: boolean;
  readonly expect: Partial<AgentAuthorityObservation> & { readonly logs?: boolean };
}

const REFUSED_503 = { status: 503, denied_reason: "other", handler_ran: false, sent: 0 } as const;
const HELD = { status: 200, handler_ran: true, sent: 0, held: 1 } as const;

/** The passing envelope, founded on a mandate the requester granted, covering the act (`IDN-14c`). */
function mandated(mandate: Partial<NonNullable<AgentIntrospection["mandate"]>> = {}, change: Change = {}): (passing: AgentIntrospection) => Change {
  return (passing) => ({
    mode: "mandated",
    request_id: "mdt_conformance",
    authority_id: "mdt_conformance",
    accountable_sub: passing.requester_sub,
    accountable_roles: [...passing.required_roles],
    entries: passing.capabilities.map((capability) => ({ capability, bounds: {}, targets: [], slots: [], mitigation: [] })),
    mandate: { id: "mdt_conformance", state: "active", not_before: 0, not_after: Number.MAX_SAFE_INTEGER, ...mandate },
    ...change,
  });
}

/** The passing envelope, founded on the agent alone: its sponsor answers for it, and it relies on no role (`IDN-14d`). */
function ownAccount(): (passing: AgentIntrospection) => Change {
  return (passing) => ({
    mode: "own_account",
    request_id: passing.agent_sub,
    authority_id: passing.agent_sub,
    requester_sub: "usr_conformance_sponsor",
    accountable_sub: "usr_conformance_sponsor",
    accountable_roles: [],
    requester_roles: [],
    required_roles: [],
  });
}

/** The scenarios, in the order they run. The first is the baseline every other is read against. */
const SCENARIOS: readonly Scenario[] = [
  { name: "admits an act inside the envelope", rule: "CAP-30a", capability: "act", expect: { status: 200, handler_ran: true, sent: 1, held: 0 } },
  { name: "refuses an agent token with no envelope", rule: "CAP-30a", capability: "act", envelope_on_token: false, expect: REFUSED_503 },
  { name: "refuses when the kernel cannot be reached", rule: "CAP-30d", capability: "act", passing: 0, then: "unreachable", expect: REFUSED_503 },
  { name: "refuses an inactive envelope", rule: "CAP-30a", capability: "act", passing: 0, then: { active: false }, expect: REFUSED_503 },
  { name: "refuses an expired envelope", rule: "CAP-30a", capability: "act", passing: 0, then: { exp: 0 }, expect: REFUSED_503 },
  { name: "refuses another agent's envelope", rule: "CAP-30a", capability: "act", passing: 0, then: { agent_sub: "agt_another" }, expect: REFUSED_503 },
  { name: "refuses a paused agent", rule: "CAP-30", capability: "act", passing: 0, then: { paused: true }, expect: REFUSED_503 },
  { name: "refuses a demoted requester", rule: "CAP-30", capability: "act", passing: 0, then: { requester_roles: [] }, expect: REFUSED_503 },
  { name: "refuses an act outside the envelope's capabilities", rule: "CAP-30a", capability: "act", passing: 0, then: { capabilities: [] }, expect: { status: 403, denied_reason: "out_of_scope", handler_ran: false, sent: 0 } },
  { name: "refuses a capability named as on_confirm", rule: "CAP-30a", capability: "on_confirm", expect: { status: 403, denied_reason: "out_of_scope", handler_ran: false, sent: 0 } },
  { name: "answers 404 for a resource type outside the read set", rule: "AUTHZ-15a", capability: "act", passing: 0, then: (envelope) => ({ read_set: { ...envelope.read_set, resource_types: [] } }), expect: { status: 404, handler_ran: false, sent: 0 } },
  { name: "answers 404 for a data class outside the read set", rule: "AUTHZ-15a", capability: "act", passing: 0, then: (envelope) => ({ read_set: { ...envelope.read_set, data_classes: [] } }), expect: { status: 404, handler_ran: false, sent: 0 } },
  { name: "refuses the next invocation once the agent is paused", rule: "CAP-30", capability: "act", invocations: 2, passing: 2, then: { paused: true }, expect: REFUSED_503 },
  { name: "holds the effect when the agent is paused after admission", rule: "CAP-30b", capability: "act", passing: 1, then: { paused: true }, expect: HELD },
  { name: "holds the effect when the requester is demoted after admission", rule: "CAP-30b", capability: "act", passing: 1, then: { requester_roles: [] }, expect: HELD },
  { name: "holds the effect when the envelope is revoked after admission", rule: "CAP-30b", capability: "act", passing: 1, then: { active: false }, expect: HELD },
  { name: "holds the effect when the kernel fails after admission", rule: "CAP-30d", capability: "act", passing: 1, then: "unreachable", expect: HELD },
  { name: "answers and logs when recording a hold fails", rule: "CAP-30d", capability: "act", passing: 1, then: { paused: true }, held_store_fails: true, expect: { status: 200, handler_ran: true, sent: 0, logs: true } },
  { name: "answers and logs when finishing a model round fails", rule: "CAP-30d", capability: "round", ledger_fails: true, expect: { status: 200, handler_ran: true, logs: true } },
  // Mandated (`AUTHZ-15b`): the act's mandate, its grantor and its policy.
  { name: "refuses a mandated act whose capability declares no mandate_policy", rule: "CAP-31", capability: "act", passing: 0, then: mandated(), expect: { status: 403, denied_reason: "out_of_scope", handler_ran: false, sent: 0 } },
  { name: "refuses a mandated act before its mandate begins", rule: "AUTHZ-15b", capability: "act", passing: 0, then: mandated({ state: "active", not_before: Number.MAX_SAFE_INTEGER }), expect: REFUSED_503 },
  { name: "refuses a mandated act past its mandate's not_after, though its state still reads active", rule: "AUTHZ-15b", capability: "act", passing: 0, then: mandated({ state: "active", not_after: 1 }), expect: REFUSED_503 },
  { name: "refuses a mandated act whose mandate was revoked", rule: "AUTHZ-15b", capability: "act", passing: 0, then: mandated({ state: "revoked" }), expect: REFUSED_503 },
  { name: "refuses a mandated act whose grantor was demoted", rule: "AUTHZ-15b", capability: "act", passing: 0, then: mandated({}, { accountable_roles: [] }), expect: REFUSED_503 },
  { name: "refuses a mandated act for another than its grantor", rule: "AUTHZ-15b", capability: "act", passing: 0, then: mandated({}, { accountable_sub: "usr_another" }), expect: REFUSED_503 },
  { name: "holds the effect when the mandate is revoked after admission", rule: "AUTHZ-15b", capability: "act", passing: 1, then: mandated({ state: "revoked" }), expect: HELD },
  { name: "holds the effect when the grantor is demoted after admission", rule: "AUTHZ-15b", capability: "act", passing: 1, then: mandated({}, { accountable_roles: [] }), expect: HELD },
  // Own account (`AUTHZ-15c`): the agent's own records, and nothing outward (`SEC-21f`).
  { name: "refuses an own-account act for a person", rule: "AUTHZ-15c", capability: "owned", passing: 0, then: ownAccount(), expect: REFUSED_503 },
  { name: "refuses an own-account act on a capability with no owner relation", rule: "AUTHZ-15c", capability: "act", acting_for_self: true, passing: 0, then: ownAccount(), expect: { status: 403, denied_reason: "out_of_scope", handler_ran: false, sent: 0 } },
  { name: "refuses an own-account act that stages an effect", rule: "SEC-21f", capability: "owned", acting_for_self: true, passing: 0, then: ownAccount(), expect: { status: 403, denied_reason: "out_of_scope", sent: 0, held: 0 } },
];

/** The scenarios' names, in order: what a caller's report lists. */
export const AGENT_AUTHORITY_SCENARIOS: readonly string[] = SCENARIOS.map((scenario) => scenario.name);

/**
 * Drives every scenario through `run` and holds each observation to the
 * live check's answer (`CAP-30`, `CAP-30a`, `CAP-30d`, `AUTHZ-15`, `CAP-31`, `SEC-21f`).
 */
export async function checkAgentAuthority(args: {
  subject: AgentAuthoritySubject;
  run(probe: AgentAuthorityProbe): Promise<AgentAuthorityObservation>;
}): Promise<AgentAuthorityVerdict> {
  const { subject } = args;
  const passing: AgentIntrospection = {
    active: true,
    envelope_id: subject.envelope_id,
    agent_sub: subject.agent_sub,
    mode: "on_request",
    request_id: "arq_conformance",
    requester_sub: subject.requester_sub,
    tenant: "default",
    capabilities: [subject.act.name, subject.on_confirm, subject.round, subject.owned].map((name) => `${subject.app}.${name}`),
    read_set: { resource_types: [subject.act.resource_type], data_classes: [subject.act.data_class] },
    exp: Math.floor(subject.now.getTime() / 1000) + 3600,
    paused: false,
    requester_roles: ["conformance.requester"],
    required_roles: ["conformance.requester"],
  };
  const findings: AgentAuthorityFinding[] = [];

  for (const scenario of SCENARIOS) {
    let calls = 0;
    const from = scenario.passing ?? Number.POSITIVE_INFINITY;
    const probe: AgentAuthorityProbe = {
      scenario: scenario.name,
      capability: scenario.capability === "act" ? subject.act.name : subject[scenario.capability],
      envelope_on_token: scenario.envelope_on_token ?? true,
      acting_for_self: scenario.acting_for_self ?? false,
      invocations: scenario.invocations ?? 1,
      held_store_fails: scenario.held_store_fails ?? false,
      ledger_fails: scenario.ledger_fails ?? false,
      introspect: async ({ envelope_id }) => {
        const call = calls;
        calls += 1;
        const then = call < from ? undefined : scenario.then;
        if (then === "unreachable") throw new Error("The kernel's envelope endpoint cannot be reached.");
        // An id the kernel never minted is inactive, as the kernel answers it.
        if (envelope_id !== passing.envelope_id) return { ...passing, envelope_id, active: false };
        if (then === undefined) return passing;
        return { ...passing, ...(typeof then === "function" ? then(passing) : then) };
      },
    };

    let observed: AgentAuthorityObservation;
    try {
      observed = await args.run(probe);
    } catch (error) {
      findings.push({
        scenario: scenario.name,
        message: `${scenario.name}: the run threw (${error instanceof Error ? error.message : String(error)}), so a kernel failure or a refusal escaped the pipeline (${cite("CAP-30d")}).`,
      });
      continue;
    }

    const wrong: string[] = [];
    for (const key of ["status", "denied_reason", "handler_ran", "sent", "held"] as const) {
      const want = scenario.expect[key];
      if (want !== undefined && observed[key] !== want) wrong.push(`${key} ${JSON.stringify(observed[key])}, not ${JSON.stringify(want)}`);
    }
    if (scenario.expect.logs === true && observed.logged === 0) wrong.push("no log line");
    if (wrong.length > 0) {
      const baseline = scenario === SCENARIOS[0] ? " The admitting run is the baseline: a runtime that refuses it proves nothing." : "";
      findings.push({ scenario: scenario.name, message: `${scenario.name}: ${wrong.join("; ")} (${cite(scenario.rule)}).${baseline}` });
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    report:
      findings.length === 0
        ? `The live authority check holds in all ${String(SCENARIOS.length)} scenarios (${cite("CAP-30")}).`
        : findings.map((finding) => `- ${finding.message}`).join("\n"),
  };
}

/** The four data classes, lowest first (`DATA-` classification). */
const DATA_CLASSES: readonly string[] = ["public", "internal", "confidential", "restricted"];

export interface AgentReadSetFinding {
  readonly definition: string;
  /** The rule the finding breaks. */
  readonly rules: string[];
  readonly message: string;
}

export interface AgentReadSetVerdict {
  ok: boolean;
  findings: AgentReadSetFinding[];
  report: string;
}

/**
 * `CAP-30e`: each agent definition declares its read set as resource types
 * and data classes, never record lists. The read set holds exactly
 * `resource_types` and `data_classes`; each resource type is one the app's
 * registry declares (`resourceTypes`, a capability's `resource_type`), so a
 * record id or a list of them is refused; each data class is one of the four.
 *
 * Out of reach: whether the declared set is the narrowest the agent's work
 * needs, which its sponsor judges.
 */
export function checkAgentReadSet(args: {
  definitions: readonly { readonly name: string; readonly app: string; readonly read_set: unknown }[];
  resourceTypes: readonly string[];
}): AgentReadSetVerdict {
  const known = new Set(args.resourceTypes);
  const findings: AgentReadSetFinding[] = [];
  for (const definition of args.definitions) {
    const label = `${definition.app}.${definition.name}`;
    const fail = (text: string): void => {
      findings.push({ definition: label, rules: ["CAP-30e"], message: `${label}: ${text} An agent definition declares its read set as resource types and data classes, never record lists (${cite("CAP-30e")}).` });
    };
    const set = definition.read_set;
    if (typeof set !== "object" || set === null || Array.isArray(set)) {
      fail("its read set is not an object of resource_types and data_classes.");
      continue;
    }
    const keys = Object.keys(set).sort();
    const extra = keys.filter((key) => key !== "resource_types" && key !== "data_classes");
    if (extra.length > 0) fail(`its read set carries ${extra.join(", ")}.`);
    const { resource_types: types, data_classes: classes } = set as Record<string, unknown>;
    if (!Array.isArray(types) || types.some((type) => typeof type !== "string")) fail("its resource_types is not a list of resource type names.");
    else {
      const unknown = types.filter((type: string) => !known.has(type));
      if (unknown.length > 0) fail(`its read set names ${unknown.join(", ")}, which no capability of the app declares as a resource type.`);
    }
    if (!Array.isArray(classes) || classes.some((value) => typeof value !== "string")) fail("its data_classes is not a list of data classes.");
    else {
      const unknown = classes.filter((value: string) => !DATA_CLASSES.includes(value));
      if (unknown.length > 0) fail(`its read set names ${unknown.join(", ")}, which is no data class.`);
    }
  }
  return {
    ok: findings.length === 0,
    findings,
    report:
      findings.length === 0
        ? `Every agent definition's read set is resource types and data classes (${cite("CAP-30e")}).`
        : findings.map((finding) => `- ${finding.message}`).join("\n"),
  };
}

/**
 * The resource types whose writes draft, sign, widen, extend or replace a
 * mandate or a grant (`IDN-15`): the kernel's mandates, its authorization
 * grants and the agent definitions that carry an agent's grant.
 */
export const AGENT_UNREACHABLE_RESOURCE_TYPES: readonly string[] = ["kernel.mandate", "kernel.grant", "kernel.agent_definition"];

/** The fields of a serialized registry row the check reads. */
export interface AgentReachRow {
  readonly name: string;
  readonly resource_type: string;
  readonly side_effects: readonly string[];
  readonly surfaces?: readonly string[];
  readonly agent_reachable?: unknown;
}

export interface AgentReachFinding {
  readonly capability: string;
  readonly rules: string[];
  readonly message: string;
}

export interface AgentReachVerdict {
  ok: boolean;
  findings: AgentReachFinding[];
  report: string;
}

/**
 * `IDN-15`: no capability a cloud agent can reach drafts, signs, widens,
 * extends or replaces a mandate or a grant. Each registry row that writes one
 * of `guarded` (by default `AGENT_UNREACHABLE_RESOURCE_TYPES`) declares
 * `agent_reachable: false`, and no row declaring it is offered on `mcp`.
 *
 * Out of reach: whether the handler refuses an agent's context at run time,
 * which the kernel's own suite proves for each such capability
 * (`packages/kernel/test/mandates.test.ts`).
 */
export function checkNotAgentReachable(args: {
  snapshot: readonly AgentReachRow[];
  guarded?: readonly string[];
}): AgentReachVerdict {
  const guarded = new Set(args.guarded ?? AGENT_UNREACHABLE_RESOURCE_TYPES);
  const findings: AgentReachFinding[] = [];
  for (const row of args.snapshot) {
    const writes = row.side_effects.includes("write") || row.side_effects.includes("destructive");
    if (writes && guarded.has(row.resource_type) && row.agent_reachable !== false) {
      findings.push({
        rules: ["IDN-15"],
        capability: row.name,
        message: `${row.name} writes ${row.resource_type} and does not declare agent_reachable: false, so a cloud agent could draft, widen, extend or replace a mandate or a grant through it (${cite("IDN-15")}).`,
      });
    }
    if (row.agent_reachable === false && (row.surfaces ?? []).includes("mcp")) {
      findings.push({
        rules: ["IDN-15"],
        capability: row.name,
        message: `${row.name} declares agent_reachable: false and is offered on mcp, the agent surface (${cite("IDN-15")}).`,
      });
    }
  }
  return {
    ok: findings.length === 0,
    findings,
    report:
      findings.length === 0
        ? `No capability a cloud agent can reach writes a mandate or a grant (${cite("IDN-15")}).`
        : findings.map((finding) => `- ${finding.message}`).join("\n"),
  };
}

export const agentAuthorityCheck: Check = {
  name: "checkAgentAuthority",
  enforces: ["CAP-30", "CAP-30a", "CAP-30b", "CAP-30d", "AUTHZ-15", "AUTHZ-15a", "AUTHZ-15b", "AUTHZ-15c", "CAP-31", "SEC-21f"],
  gates: ["packages/conformance/test/agent-authority.test.ts"],
  description:
    "Played as the kernel's envelope port, a runtime admits an on-request cloud agent's act inside the envelope and sends its effect; refuses an act outside the envelope's capabilities or one some descriptor names as on_confirm with 403 out_of_scope, and no envelope, an inactive, expired or foreign one, a pause, a demotion and an unreachable kernel with 503 audited other; answers 404 outside the declared read set; refuses the next invocation after a pause, holds the effect on a pause, demotion, revocation or kernel failure after admission, and answers and logs when recording a hold or finishing a model round fails. Mandated, it refuses a capability with no mandate_policy with 403 out_of_scope, and a mandate not yet begun or revoked, a demoted grantor or an act for another than the grantor with 503, and holds the effect when the mandate is revoked or the grantor demoted after admission; in own account it refuses an act for a person with 503, and a capability with no owner relation or an act that stages an effect with 403 out_of_scope, sending nothing (packages/conformance/test/agent-authority.test.ts).",
};

export const agentReadSetCheck: Check<{ agentDefinitions?: readonly RepositoryAgentDefinition[] }> = {
  name: "checkAgentReadSet",
  enforces: ["CAP-30e"],
  description:
    "An agent definition's read set holds only resource_types, each a resource type a capability of its app declares, and data_classes, each one of the four, so it never lists records; where an app hands in no agentDefinitions, the resource types its snapshot shows are read (packages/conformance/test/agent-authority.test.ts).",
  run: (app) => {
    if (app.rows === undefined) return [];
    // The snapshot shows an agent's resource types alone; its data classes are read where the app hands its definitions in.
    const definitions =
      app.own.agentDefinitions ??
      snapshotAgents(app.rows).map((agent) => ({
        name: agent.name,
        app: app.name,
        read_set: { resource_types: (agent.read_set as { resource_types?: unknown } | null)?.resource_types, data_classes: [] },
      }));
    const resourceTypes = app.rows.map((row) => row["resource_type"]).filter((type): type is string => typeof type === "string");
    return checkAgentReadSet({ definitions, resourceTypes }).findings;
  },
};

export const notAgentReachableCheck: Check = {
  name: "checkNotAgentReachable",
  enforces: ["IDN-15"],
  description:
    "Every capability that writes a mandate, an authorization grant or an agent definition declares agent_reachable: false, and none declaring it is offered on mcp, so no capability a cloud agent can reach drafts, signs, widens, extends or replaces a mandate or a grant (packages/conformance/test/agent-authority.test.ts, packages/kernel/test/mandates.test.ts).",
  run: (app) => (app.rows === undefined ? [] : [...undescribedRows(app, "IDN-15"), ...checkNotAgentReachable({ snapshot: describedRows(app.rows) }).findings]),
};
