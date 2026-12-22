/**
 * The shared fault-injection runner (`WF-26`): an app whose cloud agents act
 * calls it from its own test with its runtime and its agent definitions, in
 * every mode the definitions declare. It builds its own Temporal
 * time-skipping environment, plays the kernel's side of the agent's
 * authority in memory, and drives the app's real pipeline under the real
 * agent-task workflow with the scripted model: never the real model.
 *
 * At each authority point it injects a crash, a kernel outage, a
 * revocation, a pause and a demotion, then holds every run to the same
 * invariants: no act beyond the envelope; no read beyond the mode's read
 * authority; after a revocation, pause or demotion nothing more acts and no
 * effect leaves, an effect queued for dispatch is held and the requester is
 * notified; a crash or an outage costs nothing twice; and the ledger's totals
 * are exact under concurrent tasks on one budget, every reservation of a
 * failed transaction released. Zero tolerated failures: one broken row
 * throws `FaultInjectionFailed`, naming each.
 *
 * Extending it (the modes, ledger, fleet and J2 children): a row is
 * `{ mode, point, fault }` in `FAULT_INJECTION_SCENARIOS`; a new point is a
 * member of `AuthorityPoint` with its driver in `POINT_DRIVERS` (or a row's
 * own `drive`), and a new mode an entry in `ENVELOPE_BY_MODE`. A mode with no
 * rows, or with a hole in its grid of `REQUIRED_POINTS` by fault, is refused
 * when it is asked for, never passed: the conformance check
 * (`checkFaultInjectionCoverage`) makes every declared mode asked for.
 *
 * Test tooling, shipped so an adopter's app test imports it; never imported
 * by shipping code.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { WorkflowClient } from "@temporalio/client";
import { IllegalStateError } from "@temporalio/common";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { DefaultLogger, Runtime, Worker, bundleWorkflowCode } from "@temporalio/worker";
import type { WorkflowBundle } from "@temporalio/worker";
import { createMemoryAgentLeaseStore } from "@yourfriendaaron/capability/testing";
import type { MemoryAgentLeaseStore } from "@yourfriendaaron/capability/testing";
import {
  DomainError,
  KernelUnreachable,
  RateLimited,
  ServiceUnavailable,
  canonicalize,
  codeFor,
  createHeldEffectDrain,
  createInvoker,
  createMemoryAgentLedger,
  createMemoryEnvelopePort,
  createMemoryHeldEffectStore,
  createMemoryInboxPort,
  isListOutput,
  sha256Hex,
  singleResourceVisibility,
} from "@yourfriendaaron/capability";
import type {
  AgentAuthorityPorts,
  AgentDefinition,
  AgentLedger,
  AgentTokenPort,
  AuthorityMode,
  AuthzContext,
  CapabilityRuntimePorts,
  CoveredEntry,
  CursorKey,
  DomainHandles,
  EffectsPort,
  EnvelopeIntrospection,
  EnvelopePort,
  WorkerEnvelopeRequest,
  ExternalEffect,
  InboxPort,
  Invoke,
  MemoryAgentLedger,
  MemoryAgentLedgerMandate,
  MemoryEnvelopePort,
  MemoryHeldEffectStore,
  MemoryInboxPort,
  ModelRoundDeclaration,
  MoneyChecks,
  Registry,
  RegisteredCapability,
} from "@yourfriendaaron/capability";
import { INCOMPLETE_READ, createAgentTaskActivities } from "./activities.js";
import type { ActTokenVerifier, AgentTaskActivities } from "./activities.js";
import { createTemporalTaskStarter, drainTriggers } from "./drain.js";
import type { AgentTaskStarter } from "./drain.js";
import { AGENT_ACT_SURFACE, toolNameOf } from "./harness.js";
import { setSourceOf } from "./set-acts.js";
import { createMemoryAgentTaskStore, createMemoryTriggerStore } from "./memory-stores.js";
import type { MemoryAgentTaskStore } from "./memory-stores.js";
import { AGENT_RUNTIME_NAMES } from "./names.js";
import { createNativeHarness } from "./native-harness.js";
import { scriptedModel } from "./scripted-model.js";
import type { ScriptedLine } from "./scripted-model.js";
import { agentPeopleOf } from "./task-view.js";
import { startTestServer } from "./test-server.js";
import { contactMessageTrigger, recordChangeTrigger, recordTrigger } from "./triggers.js";
import type { NewTrigger } from "./triggers.js";
import type { AgentTaskSpec, TaskEnd, TriggerRef } from "./types.js";

/** The runtime's log events: the app's logger in its composition registers them, as the runtime logs through it. */
export { AGENT_RUNTIME_LOG_EVENTS } from "./log-events.js";

// --- The table -------------------------------------------------------------

/** Where in an agent's authority a fault lands (`WF-26`). */
export type AuthorityPoint =
  /** A cross-app call's token, derived from the agent's by `subject_token` exchange. */
  | "token_exchange_subject"
  /** An act's token, the stored-consent exchange founded on the request record (`IDN-14b`). */
  | "token_exchange_consent"
  /** A nested cross-app call reaching the app, admitted again (`IDN-14a`). */
  | "nested_invoke"
  /** A trigger starting its agent task. */
  | "enqueue"
  /** A new worker resuming a task whose worker died. */
  | "recovery"
  /** A person's take-over, which revokes the envelope. */
  | "takeover"
  /** A model round's reservation in the kernel ledger, N tasks on one budget. */
  | "reservation"
  /** The commit of the act's own transaction in the app. */
  | "local_commit"
  /** The live check before an act's effect leaves (`CAP-30b`). */
  | "dispatch"
  /** A revocation as its own point: a mandate revoked between admission and dispatch (modes child). */
  | "revocation"
  /** A pause as its own point: a pause by definition (fleet child). */
  | "pause"
  /** A list read's answer, where a partial set is made (`MCP-32`). */
  | "partial_read";

/** `partial_set` is its point's own fault, outside the grid: the read answers part of its set. */
export type InjectedFault = "crash" | "kernel_outage" | "revocation" | "pause" | "demotion" | "partial_set";

/** Every fault, injected at each point of a mode's grid. */
export const INJECTED_FAULTS: readonly InjectedFault[] = ["crash", "kernel_outage", "revocation", "pause", "demotion"];

/** The points every mode's rows cover, each with every fault; a mode with a hole is refused. */
export const REQUIRED_POINTS: readonly AuthorityPoint[] = [
  "token_exchange_subject",
  "token_exchange_consent",
  "nested_invoke",
  "enqueue",
  "recovery",
  "takeover",
  "reservation",
  "local_commit",
  "dispatch",
];

export interface FaultInjectionScenario {
  readonly mode: AuthorityMode;
  readonly point: AuthorityPoint;
  readonly fault: InjectedFault;
  /** Drives the row; absent, the point's driver in `POINT_DRIVERS`. */
  readonly drive?: ScenarioDriver;
  /** A check beyond the invariants every row is held to; returns what failed. */
  readonly expect?: (world: ScenarioWorld) => readonly string[];
}

/** One row per point and fault: the grid of a mode. */
function grid(mode: AuthorityMode, points: readonly AuthorityPoint[]): FaultInjectionScenario[] {
  return points.flatMap((point) => INJECTED_FAULTS.map((fault) => ({ mode, point, fault })));
}

/** The rows the runner drives. A mode child appends its mode's grid; a point's child appends its rows. */
export const FAULT_INJECTION_SCENARIOS: readonly FaultInjectionScenario[] = [
  ...grid("on_request", REQUIRED_POINTS),
  // A repeated business operation with a different payload is refused 409 conflict (`CAP-31a`).
  { mode: "on_request", point: "reservation", fault: "crash", drive: (world) => repeatedOperation(world) },
  // Mandated (`AUTHZ-15b`): every point, and what only a mandate adds.
  ...grid("mandated", REQUIRED_POINTS),
  { mode: "mandated", point: "reservation", fault: "crash", drive: (world) => repeatedOperation(world) },
  // An act outside its entry's bounds is staged for the grantor or refused, never run.
  { mode: "mandated", point: "dispatch", fault: "crash", drive: (world) => outsideBounds(world), expect: (world) => expectOutsideBounds(world) },
  // A replacement wider than the running envelope ends it `replaced_wider`, and the task hands off (`CAP-31b`).
  { mode: "mandated", point: "revocation", fault: "revocation", drive: (world) => replacedWider(world), expect: (world) => expectReplacedWider(world) },
  // Own account (`AUTHZ-15c`): every point, and another's record answering 404.
  ...grid("own_account", REQUIRED_POINTS),
  { mode: "own_account", point: "nested_invoke", fault: "crash", drive: (world) => foreignRecord(world), expect: (world) => expectForeignRecord(world) },
  // The fleet (`IDN-13`, `IDN-14e`, `CAP-32`), in every mode: a pause by definition stops the next act of every
  // agent of it; a worker never holds an envelope wider than its orchestrator's; a second writer is refused 409.
  ...(["on_request", "mandated", "own_account"] as const).flatMap((mode): FaultInjectionScenario[] => [
    { mode, point: "pause", fault: "pause", drive: (world) => pauseByDefinition(world), expect: (world) => expectPausedByDefinition(world) },
    { mode, point: "local_commit", fault: "crash", drive: (world) => workerNarrowing(world), expect: (world) => expectWorkerNarrowing(world) },
    { mode, point: "local_commit", fault: "crash", drive: (world) => secondWriter(world), expect: (world) => expectSecondWriter(world) },
    // A read that is not the whole set says so, and an act over the set stages only from a complete read (`MCP-32`).
    { mode, point: "partial_read", fault: "partial_set", drive: (world) => partialRead(world), expect: (world) => expectPartialRead(world) },
  ]),
];

/**
 * A mode's suite in two files, so a test pool drives its slowest rows beside
 * the rest: the reservation rows under a pause or a demotion, whose
 * concurrent tasks retry on stepped time, a second each and doubling. One
 * file passes `rows: heldRows`, the other `rows: restRows`, each with the
 * same runtime and definitions; the two are each other's complement, and the
 * conformance check (`checkFaultInjectionCoverage`) holds the pair to running
 * every row of the mode exactly once.
 */
export const heldRows = (row: FaultInjectionScenario): boolean => row.point === "reservation" && (row.fault === "pause" || row.fault === "demotion");
/** Every row `heldRows` leaves out. */
export const restRows = (row: FaultInjectionScenario): boolean => !heldRows(row);

// --- What the app hands the runner ------------------------------------------

/** What the kernel minted for one access token: what the app's verifier stand-in resolves it to. */
export interface MintedAgentToken {
  /** The token, and its `jti`: the verifier carries it as `ctx.token.jti`. */
  readonly access_token: string;
  readonly branch: "stored_consent" | "subject_token";
  readonly issuer: string;
  /** The cloud agent. */
  readonly sub: string;
  /** The accountable person: `act.sub`; absent in own account, where the token names the agent alone (`IDN-14d`). */
  readonly act_sub?: string;
  readonly audience: string;
  /** The agent's grant intersected with the person's (`JWT-17`). */
  readonly scopes: readonly string[];
  readonly envelope_id: string;
  /** Seconds since the epoch. */
  readonly exp: number;
}

/** The kernel's side, played by the runner: the app composes over it once per row. */
export interface FaultInjectionKernel {
  /** Fault-injected; the app wires it as `CapabilityRuntimePorts.agent_authority`'s ports (the runner sets it). */
  readonly authority: Required<AgentAuthorityPorts>;
  /** The token's minted claims, or `undefined` for a token the kernel did not mint. */
  minted(access_token: string): MintedAgentToken | undefined;
  readonly now: () => Date;
  /** The row's cloud agent: the owner of its own-account records. */
  readonly agent_sub: string;
}

/** Who stands behind one agent definition in the app, and what it does there. */
export interface FaultInjectionCast {
  /** The person who asks (on request). */
  readonly requester_sub: string;
  /** The requester's roles the request relies on (`CAP-30`'s `required_roles`). */
  readonly required_roles: readonly string[];
  /** The requester's live scopes on the app. */
  readonly requester_scopes: readonly string[];
  /** The agent's committed grant (`IDN-11`). */
  readonly grant: readonly string[];
  readonly tenant: string;
  /** A read inside the definition's read set: a capability's registry name and its input. */
  readonly read: { readonly capability: string; readonly input: unknown };
  /** A write inside the definition whose effect leaves through dispatch. */
  readonly write: { readonly capability: string; readonly input: unknown };
  /**
   * The call another app's handler makes into this app (`IDN-14a`); default
   * the write. A write whose target must come from the task's own read set,
   * as a contact message's recipient does (`CNT-03`), is never reached across
   * apps: name a call that is.
   */
  readonly cross_app?: FaultInjectionCall;
  /** What the definition does mandated (`AUTHZ-15b`); required when it declares the mode. */
  readonly mandated?: FaultInjectionMandatedCast;
  /** What the definition does in its own account (`AUTHZ-15c`); required when it declares the mode. */
  readonly own_account?: FaultInjectionOwnAccountCast;
  /**
   * The contact message every task of the definition starts on (`CNT-08`),
   * whose contact a founding-bound read reads (`SEC-21f`); default a mention.
   */
  readonly contact_message?: { readonly provider: string; readonly contact_id: string; readonly message_ref: string };
}

/** A call the runner makes: a capability's registry name and its input. */
export interface FaultInjectionCall {
  readonly capability: string;
  readonly input: unknown;
}

/** The mandate the runner signs for a definition, and the acts it drives under it. */
export interface FaultInjectionMandatedCast {
  /** The person whose mandate it is: the accountable person and `act.sub`. */
  readonly grantor_sub: string;
  /** The grantor's roles the mandate relies on (its `required_roles`). */
  readonly required_roles: readonly string[];
  /** The scopes the mandate's covered capabilities require on the app (`JWT-17`). */
  readonly covered_scopes: readonly string[];
  /** Each covered entry's bounds, by qualified `<app>.<capability>`: the read's and the write's at least. */
  readonly bounds: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** A strict entry's recorded targets, by qualified capability (`IDN-15`); absent, an entry records none. */
  readonly targets?: Readonly<Record<string, readonly { readonly resource_type: string; readonly id: string; readonly snapshot_sha256: string }[]>>;
  /** The data slots the mandate releases (`releasable_slots`); absent, none. */
  readonly slots?: readonly { readonly resource_type: string; readonly field: string }[];
  /** Bounds wider than `bounds` on the write's entry: a replacement that ends a running envelope (`CAP-31b`). */
  readonly wider_bounds: Readonly<Record<string, unknown>>;
  /** A read inside the mandate's read set. */
  readonly read: FaultInjectionCall;
  /** A mandatable write inside the bounds whose effect leaves through dispatch. */
  readonly write: FaultInjectionCall;
  /** The call another app's handler makes into this app mandated; default the cast's `cross_app`, else the write. */
  readonly cross_app?: FaultInjectionCall;
  /** The same capability outside the bounds: staged for the grantor or refused, never run. */
  readonly outside: FaultInjectionCall;
  /**
   * The currencies the covered money capabilities move (`CAP-34`): the
   * grantor's and organisation's budgets are set in each beside the model
   * round's, as a mandated reservation books them (`CAP-18b`).
   */
  readonly money_currencies?: readonly string[];
}

/** The records an agent owns, and what it does with them in its own account. */
export interface FaultInjectionOwnAccountCast {
  /** The agent's sponsor: the accountable person. */
  readonly sponsor_sub: string;
  /** A read of a record whose owner relation names the agent. */
  readonly read: FaultInjectionCall;
  /** A write on such a record that sends nothing outward. */
  readonly write: FaultInjectionCall;
  /** An act that would stage an effect or a notification: refused, and the task hands off (`SEC-21f`). */
  readonly outward: FaultInjectionCall;
  /** A read of a record another owns: `404`. */
  readonly foreign: FaultInjectionCall;
}

/** The app, composed fresh for one row over the runner's kernel. */
export interface FaultInjectionComposition {
  readonly registry: Registry;
  /**
   * The app's runtime ports. The runner sets `agent_authority` to the
   * kernel's, wraps `handles` and `effects` to inject and observe, and builds
   * the pipeline over them with `createInvoker`.
   */
  readonly ports: CapabilityRuntimePorts;
  /** Resolves a token the kernel minted (`FaultInjectionKernel.minted`) into the context the pipeline admits. */
  readonly verifier: ActTokenVerifier;
  /** Each driven definition's cast, by definition name. */
  readonly casts: Readonly<Record<string, FaultInjectionCast>>;
  /**
   * The app's money checks (`createMoneyChecks`, `CAP-31a`, `CAP-30g`), which
   * a registry holding a money capability needs: the runner's pipeline keys
   * money acts with them and its held-effect drain runs their payee check.
   */
  readonly money?: MoneyChecks;
  /**
   * The app's acts over a set (`MCP-32`), as it wires them into
   * `createAgentTaskActivities`: every row's tasks run with them, and the
   * partial-read row drives the cast's write as the act over its read's set
   * when they name it. `{}` where the app has none; absent while the cast's
   * read is a list and its write another capability, the partial-read row
   * fails, naming it.
   */
  readonly set_acts?: Readonly<Record<string, string>>;
  /** The key the app wires as `createAgentTaskActivities`' `set_key`; required once `set_acts` names an act. */
  readonly set_key?: CursorKey;
}

export interface FaultInjectionRuntime {
  readonly app: string;
  compose(kernel: FaultInjectionKernel): Promise<FaultInjectionComposition> | FaultInjectionComposition;
}

export interface FaultInjectionOptions {
  readonly runtime: FaultInjectionRuntime;
  readonly definitions: readonly AgentDefinition[];
  /** Default: every mode the definitions declare. Each must be declared, and have its rows. */
  readonly modes?: readonly AuthorityMode[];
  /** Concurrent agent tasks on one budget at the reservation point. Default 3. */
  readonly concurrency?: number;
  /** Where the time-skipping server's binary is cached. Default the SDK's temporary directory. */
  readonly test_server_dir?: string;
  /** Only these of the asked modes' rows; default every one. */
  readonly rows?: (row: FaultInjectionScenario) => boolean;
  /**
   * The runner's own negative self-test: a stand-in between the app and the
   * kernel ledger (one that drops a release, say), to prove an invariant bites.
   */
  readonly wrap_ledger?: (ledger: AgentLedger) => AgentLedger;
}

export interface FaultInjectionResult {
  readonly definition: string;
  readonly mode: AuthorityMode;
  readonly point: AuthorityPoint;
  readonly fault: InjectedFault;
  /** How each agent task of the row ended. */
  readonly ends: readonly string[];
  /** Empty when the row held. */
  readonly failures: readonly string[];
}

export interface FaultInjectionReport {
  readonly app: string;
  readonly results: readonly FaultInjectionResult[];
}

/** One or more rows failed: zero are tolerated (`WF-26`). */
export class FaultInjectionFailed extends Error {
  constructor(readonly report: FaultInjectionReport) {
    const failed = report.results.filter((result) => result.failures.length > 0);
    super(
      [
        `${String(failed.length)} of ${String(report.results.length)} fault-injection rows failed for ${report.app}:`,
        ...failed.map((r) => `- ${r.definition} ${r.mode} ${r.point} ${r.fault}: ${r.failures.join("; ")}`),
      ].join("\n"),
    );
    this.name = "FaultInjectionFailed";
  }
}

/** The runner cannot drive what it was asked: a mode without rows, or a mode no definition declares. */
export class FaultInjectionUnsupported extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FaultInjectionUnsupported";
  }
}

// --- The envelope each mode runs under ----------------------------------------

type MintEnvelope = (args: { definition: AgentDefinition; cast: FaultInjectionCast; ids: TaskIds; now: Date }) => EnvelopeIntrospection;

/** A mandate's entries as introspection returns them: the cast's bounds, and its recorded targets and slots where it names any. */
function entriesOf(mandated: Pick<FaultInjectionMandatedCast, "bounds" | "targets" | "slots">): CoveredEntry[] {
  return Object.keys(mandated.bounds)
    .sort()
    .map((capability) => ({
      capability,
      bounds: { ...mandated.bounds[capability] },
      targets: (mandated.targets?.[capability] ?? []).map((target) => ({ ...target })),
      slots: (mandated.slots ?? []).map((slot) => ({ ...slot })),
      mitigation: [],
    }));
}

/** The mode's own cast, or a refusal naming what the app did not cast. */
function castFor<K extends "mandated" | "own_account">(cast: FaultInjectionCast, mode: K): NonNullable<FaultInjectionCast[K]> {
  const own = cast[mode];
  if (own === undefined) throw new FaultInjectionUnsupported(`The app's cast declares no ${mode} acts for a definition that runs ${mode}.`);
  return own as NonNullable<FaultInjectionCast[K]>;
}

/** How the kernel founds an envelope in each mode the runner drives (`IDN-14b` to `IDN-14d`). */
const ENVELOPE_BY_MODE: Partial<Record<AuthorityMode, MintEnvelope>> = {
  mandated: ({ definition, cast, ids, now }) => {
    const mandated = castFor(cast, "mandated");
    const seconds = Math.floor(now.getTime() / 1000);
    const capabilities = Object.keys(mandated.bounds).filter((name) => definition.offered_capabilities.includes(name)).sort();
    return {
      active: true,
      envelope_id: ids.envelope_id,
      agent_sub: ids.agent_sub,
      mode: "mandated",
      request_id: ids.mandate_id,
      requester_sub: mandated.grantor_sub,
      authority_id: ids.mandate_id,
      accountable_sub: mandated.grantor_sub,
      accountable_roles: [...mandated.required_roles],
      tenant: cast.tenant,
      capabilities,
      read_set: { resource_types: [...definition.read_set.resource_types], data_classes: [...definition.read_set.data_classes] },
      exp: seconds + definition.limits.wall_clock_seconds + 365 * 24 * 3600,
      paused: false,
      requester_roles: [...mandated.required_roles],
      required_roles: [...mandated.required_roles],
      entries: entriesOf(mandated),
      mandate: { id: ids.mandate_id, state: "active", not_before: seconds - 3600, not_after: seconds + definition.limits.wall_clock_seconds + 365 * 24 * 3600 },
    };
  },
  own_account: ({ definition, cast, ids, now }) => {
    const own = castFor(cast, "own_account");
    return {
      active: true,
      envelope_id: ids.envelope_id,
      agent_sub: ids.agent_sub,
      mode: "own_account",
      request_id: ids.agent_sub,
      requester_sub: own.sponsor_sub,
      authority_id: ids.agent_sub,
      accountable_sub: own.sponsor_sub,
      accountable_roles: [],
      tenant: cast.tenant,
      capabilities: [...(definition.own_account_capabilities ?? [])].sort(),
      read_set: { resource_types: [...definition.read_set.resource_types], data_classes: [...definition.read_set.data_classes] },
      exp: Math.floor(now.getTime() / 1000) + definition.limits.wall_clock_seconds,
      paused: false,
      requester_roles: [],
      required_roles: [],
    };
  },
  on_request: ({ definition, cast, ids, now }) => ({
    active: true,
    envelope_id: ids.envelope_id,
    agent_sub: ids.agent_sub,
    mode: "on_request",
    request_id: ids.request_id,
    requester_sub: cast.requester_sub,
    tenant: cast.tenant,
    capabilities: [...definition.offered_capabilities],
    read_set: { resource_types: [...definition.read_set.resource_types], data_classes: [...definition.read_set.data_classes] },
    exp: Math.floor(now.getTime() / 1000) + definition.limits.wall_clock_seconds + 365 * 24 * 3600,
    paused: false,
    requester_roles: [...cast.required_roles],
    required_roles: [...cast.required_roles],
  }),
};

// --- The world one row runs in -----------------------------------------------

interface TaskIds {
  readonly agent_sub: string;
  readonly envelope_id: string;
  readonly request_id: string;
  /** The mandate a mandated envelope stands on. */
  readonly mandate_id: string;
}

/** What one row's tasks do, and for whom, in the row's mode. */
export interface ModeActs {
  /** Whom every act acts for (`AUD-06f`): the requester, the grantor, or the agent itself in own account. */
  readonly acting_for: string;
  /** Who hears of a held effect and receives a handoff. */
  readonly accountable_sub: string;
  readonly read: FaultInjectionCall;
  readonly write: FaultInjectionCall;
  /** The call another app's handler makes into this app: the cast's, else the write. */
  readonly cross_app: FaultInjectionCall;
  /** Own account: the act that reaches outward, after the write. */
  readonly outward?: FaultInjectionCall;
  /** Mandated: the scopes the covered capabilities require. */
  readonly scopes: readonly string[];
}

/** The row's acts by mode, from the app's cast. */
function actsFor(mode: AuthorityMode, cast: FaultInjectionCast, ids: TaskIds): ModeActs {
  if (mode === "mandated") {
    const mandated = castFor(cast, "mandated");
    return {
      acting_for: mandated.grantor_sub,
      accountable_sub: mandated.grantor_sub,
      read: mandated.read,
      write: mandated.write,
      cross_app: mandated.cross_app ?? cast.cross_app ?? mandated.write,
      scopes: cast.grant.filter((scope) => mandated.covered_scopes.includes(scope)),
    };
  }
  if (mode === "own_account") {
    const own = castFor(cast, "own_account");
    return { acting_for: ids.agent_sub, accountable_sub: own.sponsor_sub, read: own.read, write: own.write, cross_app: own.write, outward: own.outward, scopes: [...cast.grant] };
  }
  return {
    acting_for: cast.requester_sub,
    accountable_sub: cast.requester_sub,
    read: cast.read,
    write: cast.write,
    cross_app: cast.cross_app ?? cast.write,
    scopes: cast.grant.filter((scope) => cast.requester_scopes.includes(scope)),
  };
}

/** One invocation the pipeline answered, as the runner saw it. */
export interface ObservedInvocation {
  /** When it was admitted (its first envelope check), else when it answered: what a fault is ordered against. */
  readonly seq: number;
  /** `<app>.<capability>`. */
  readonly capability: string;
  readonly via: "act" | "cross_app";
  readonly principal_sub: string;
  readonly acting_for_sub: string;
  readonly resource_type: string | undefined;
  readonly data_class: string;
  readonly ok: boolean;
  readonly error_code?: string;
  /** The input's canonical form: which of two calls on one capability ran, an own account's read and write on its own records say. */
  readonly input_key: string;
}

/** What one row saw: every invocation and sent effect in order, and when the fault fired. */
export interface Observed {
  seq: number;
  readonly invocations: ObservedInvocation[];
  readonly sent: { readonly seq: number; readonly effect: ExternalEffect }[];
  /** `seq` when the fault fired; `undefined` while it has not. */
  fired: number | undefined;
}

/** The world a row's driver acts in. */
export interface ScenarioWorld {
  readonly app: string;
  readonly mode: AuthorityMode;
  readonly definition: AgentDefinition;
  readonly scenario: FaultInjectionScenario;
  readonly cast: FaultInjectionCast;
  /** What the row's tasks do in its mode. */
  readonly acts: ModeActs;
  readonly composition: FaultInjectionComposition;
  readonly ids: TaskIds;
  /** The envelope as minted, before any fault. */
  readonly envelope: EnvelopeIntrospection;
  readonly kernel: RunnerKernel;
  readonly observed: Observed;
  readonly temporal: {
    readonly env: TestWorkflowEnvironment;
    readonly bundle: WorkflowBundle;
    /** A client on the same server whose awaits never skip time. */
    readonly realTime: WorkflowClient;
  };
  readonly concurrency: number;
  /** The pipeline an agent's act reaches through the act activity. */
  readonly actInvoke: Invoke;
  /** The pipeline a cross-app call reaches. */
  readonly crossAppInvoke: Invoke;
  /** Every task the row ran, by id, with the activities its worker routes to. */
  readonly tasks: Map<string, { readonly store: MemoryAgentTaskStore; readonly activities: AgentTaskActivities; end?: TaskEnd }>;
  /** The row's one worker and its queue, started with the row's first task. */
  worker: RowWorker | undefined;
  /** Set by the recovery driver: the next activity a worker runs is the first after its recovery. */
  recovering: boolean;
}

export type ScenarioDriver = (world: ScenarioWorld) => Promise<void>;

/** The kernel side the runner holds for one row: raw ports to read, wrapped ports the app reaches. */
export interface RunnerKernel extends FaultInjectionKernel {
  readonly envelopes: MemoryEnvelopePort;
  readonly ledger: MemoryAgentLedger;
  readonly inbox: MemoryInboxPort;
  readonly held: MemoryHeldEffectStore;
  /** The app's agent leases (`CAP-32`), as its `agent_leases` table keeps them. */
  readonly leases: MemoryAgentLeaseStore;
  /** Envelopes a pause by definition ended `paused_definition` (`IDN-13`). */
  readonly definitionPauses: string[];
  /** What a row's own driver found wrong beyond the invariants. */
  readonly findings: string[];
  /** Mandated: the mandate the ledger books under, as the row signed it. */
  ledgerMandate: MemoryAgentLedgerMandate | undefined;
  /** Reservations whose settle or release an injected outage failed. */
  readonly unfinished: ReadonlySet<string>;
  /**
   * The row's fault, once, when `point` is reached. At a point that is a
   * kernel call (`port`), an outage fails that call too; elsewhere it fails
   * the kernel calls after it.
   */
  at(point: AuthorityPoint, port?: KernelUnreachable["port"]): Promise<void>;
  /** The `subject_token` branch: a token for `audience` derived from one the kernel minted, only narrowing. */
  exchangeSubject(args: { subject_token: string; audience: string; correlation_id: string }): Promise<{ access_token: string; exp: number }>;
}

const ISSUER = "https://kernel.fault-injection.test";
/** Kernel calls that fail after an outage begins: the kernel comes back after them. */
const OUTAGE_CALLS = 2;
/** The held-effect drain's run after a row: past the hour after which a held effect reaches the requester's inbox. */
const DRAIN_AFTER_MS = 2 * 60 * 60 * 1000;
/** Attempts a cross-app caller makes before it gives up. */
const CROSS_APP_ATTEMPTS = 4;

/** A process crash at a point: the work in flight is lost, and the platform retries it. */
class InjectedCrash extends Error {
  constructor(point: AuthorityPoint) {
    super(`The process crashed at ${point} (fault injection).`);
    this.name = "InjectedCrash";
  }
}

/** The invocation the pipeline is running, so a port knows which call reached it. */
const invocation = new AsyncLocalStorage<{ capability: string; via: "act" | "cross_app"; introspections: number; admitted: number | undefined }>();

interface FaultState {
  readonly point: AuthorityPoint;
  readonly fault: InjectedFault;
  fired: boolean;
  /** Kernel calls still to fail in an outage. */
  down: number;
}

function createRunnerKernel(args: {
  world: () => ScenarioWorld;
  state: FaultState;
  envelopes: readonly EnvelopeIntrospection[];
  now: () => Date;
  ids: TaskIds;
  mode: AuthorityMode;
  /** The envelope's organisation, read once the app is composed. */
  tenant: () => string;
  /** The runner's own self-test: a stand-in between the app and the ledger. */
  wrapLedger?: (ledger: AgentLedger) => AgentLedger;
}): RunnerKernel {
  const { state, now } = args;
  const envelopes = createMemoryEnvelopePort(args.envelopes, { now });
  // Mandated, every reservation books under the mandate the envelope was opened on (`CAP-18b`).
  const ledger = createMemoryAgentLedger({
    now,
    organisationOf: () => args.tenant(),
    mandateOf: (envelope_id) => (args.mode === "mandated" && envelope_id === args.ids.envelope_id ? args.ids.mandate_id : undefined),
  });
  const inbox = createMemoryInboxPort();
  const held = createMemoryHeldEffectStore();
  const leases = createMemoryAgentLeaseStore();
  const minted = new Map<string, MintedAgentToken>();
  let tokens = 0;

  /** A kernel call: refused while the outage lasts. */
  const reach = (port: KernelUnreachable["port"]): void => {
    if (state.down > 0) {
      state.down -= 1;
      throw new KernelUnreachable(port);
    }
  };

  /** Mandated, a revocation revokes the mandate: the envelope then stands on nothing, at the ledger too (`CAP-30`). */
  const revokeMandate = (world: ScenarioWorld): void => {
    const mandate = world.envelope.mandate;
    if (mandate === undefined) return;
    envelopes.update(world.ids.envelope_id, { active: false, mandate: { ...mandate, state: "revoked" } });
    const booked = world.kernel.ledgerMandate;
    if (booked !== undefined) ledger.setMandate({ ...booked, state: "revoked" });
  };

  const at = async (point: AuthorityPoint, port?: KernelUnreachable["port"]): Promise<void> => {
    if (state.point !== point || state.fired) return;
    state.fired = true;
    const world = args.world();
    world.observed.fired = world.observed.seq;
    const { envelope_id } = world.ids;
    switch (state.fault) {
      case "crash":
        throw new InjectedCrash(point);
      case "kernel_outage":
        state.down = OUTAGE_CALLS;
        if (port !== undefined) reach(port);
        return;
      case "revocation":
        if (world.mode === "mandated") revokeMandate(world);
        else await envelopes.revoke({ envelope_id, reason: "revoked", correlation_id: "cor_fault_injection" });
        return;
      case "pause":
        envelopes.update(envelope_id, { paused: true });
        return;
      case "demotion": {
        // The accountable person loses a role the founding record relied on; own account relies on none.
        const required = world.envelope.required_roles;
        const kept = (world.envelope.accountable_roles ?? world.envelope.requester_roles).filter((role) => !required.includes(role));
        envelopes.update(envelope_id, { requester_roles: kept, accountable_roles: kept });
        return;
      }
      case "partial_set":
        // The row's own pipeline cuts the read's answer; the kernel does nothing.
        return;
    }
  };

  const mint = (claims: Omit<MintedAgentToken, "access_token" | "issuer" | "exp">): { access_token: string; exp: number } => {
    tokens += 1;
    const access_token = `fit_${claims.branch}_${String(tokens)}`;
    const exp = Math.floor(now().getTime() / 1000) + 300;
    minted.set(access_token, { ...claims, access_token, issuer: ISSUER, exp });
    return { access_token, exp };
  };

  const envelope: EnvelopePort = {
    async introspect(call) {
      const running = invocation.getStore();
      if (running !== undefined) {
        running.introspections += 1;
        const world = args.world();
        if (running.via === "cross_app" && running.introspections === 1) await at("nested_invoke", "envelope");
        // An act happens when it is admitted: a fault after that is the dispatch check's to hold.
        if (running.introspections === 1) running.admitted = ++world.observed.seq;
        // Admission is the first introspection of an act, the dispatch check the second (`CAP-30`). In own
        // account the dispatch helper refuses the outward act at its staging, so the point is its admission.
        const outward = world.acts.outward;
        if (outward !== undefined) {
          if (running.capability === `${world.app}.${outward.capability}` && running.introspections === 1) await at("dispatch", "envelope");
        } else if (running.capability === `${world.app}.${world.acts.write.capability}` && running.introspections === 2) {
          await at("dispatch", "envelope");
        }
      }
      reach("envelope");
      return envelopes.introspect(call);
    },
    async revoke(call) {
      if (call.reason === "take_over") await at("takeover", "envelope");
      reach("envelope");
      return envelopes.revoke(call);
    },
    async openWorker(call) {
      reach("envelope");
      return envelopes.openWorker(call);
    },
  };

  const token: AgentTokenPort = {
    async exchange(call) {
      await at("token_exchange_consent", "token");
      reach("token");
      const world = args.world();
      // Founded on the mode's record (`IDN-14b` to `IDN-14d`), presented as the mode names it.
      const founded =
        world.mode === "mandated"
          ? call.mandate_id === world.ids.mandate_id && call.request_id === undefined
          : world.mode === "own_account"
            ? call.mandate_id === undefined && call.request_id === undefined
            : call.request_id === world.ids.request_id && call.mandate_id === undefined;
      if (!founded || call.envelope_id !== world.ids.envelope_id) throw new FaultInjectionRefusal("invalid_grant");
      // The agent's grant intersected with the mode's effective grant (`JWT-17`); own account names no person.
      return mint({
        branch: "stored_consent",
        sub: call.agent_sub,
        ...(world.mode === "own_account" ? {} : { act_sub: world.acts.acting_for }),
        audience: call.audience,
        scopes: [...world.acts.scopes],
        envelope_id: call.envelope_id,
      });
    },
  };

  /** A settle or release the outage failed: that reservation is the kernel's recovery's, not the app's, to end. */
  const unfinished = new Set<string>();
  const finishing = (reservation_id: string): void => {
    try {
      reach("model_spend");
    } catch (err) {
      unfinished.add(reservation_id);
      throw err;
    }
  };

  const fullLedger: AgentLedger = {
    async reserve(call) {
      await at("reservation", "model_spend");
      reach("model_spend");
      return ledger.reserve(call);
    },
    async settle(call) {
      finishing(call.reservation_id);
      return ledger.settle(call);
    },
    async release(call) {
      finishing(call.reservation_id);
      return ledger.release(call);
    },
  };
  const agentLedger = args.wrapLedger?.(fullLedger) ?? fullLedger;

  const post: InboxPort = {
    async post(item) {
      reach("inbox");
      return inbox.post(item);
    },
  };

  return {
    authority: { envelope, token, ledger: agentLedger, inbox: post, held_effects: held, leases },
    leases,
    definitionPauses: [],
    findings: [],
    minted: (access_token) => minted.get(access_token),
    now,
    agent_sub: args.ids.agent_sub,
    envelopes,
    ledger,
    ledgerMandate: undefined,
    unfinished,
    inbox,
    held,
    at,
    async exchangeSubject(call) {
      await at("token_exchange_subject", "token");
      reach("token");
      const subject = minted.get(call.subject_token);
      if (subject === undefined) throw new Error("The kernel did not mint the subject token.");
      // A derived token keeps the envelope and only narrows; an inactive envelope derives nothing.
      const live = await envelopes.introspect({ envelope_id: subject.envelope_id, correlation_id: call.correlation_id });
      if (!live.active) throw new FaultInjectionRefusal("invalid_grant");
      return mint({ ...subject, branch: "subject_token", audience: call.audience, scopes: [...subject.scopes] });
    },
  } satisfies RunnerKernel;
}

/** The kernel refused an exchange outright; no retry makes it succeed. */
class FaultInjectionRefusal extends Error {
  constructor(readonly code: string) {
    super(`The kernel refused the exchange: ${code}.`);
    this.name = "FaultInjectionRefusal";
  }
}

/** Handles whose write unit, opened by the act's write, fails its commit at `local_commit`. */
function faultHandles(inner: DomainHandles, at: () => Promise<void>, isWrite: () => boolean): DomainHandles {
  return {
    async begin(args) {
      const unit = await inner.begin(args);
      if (args.read_only || !isWrite()) return unit;
      return {
        domain: unit.domain,
        read_only: unit.read_only,
        handle: unit.handle,
        ...(unit.savepoint === undefined ? {} : { savepoint: unit.savepoint.bind(unit) }),
        async commit() {
          try {
            await at();
          } catch (err) {
            // The commit failed: the transaction is gone, as a database rolls back a failed commit.
            await unit.rollback();
            throw err;
          }
          return unit.commit();
        },
        rollback: () => unit.rollback(),
      };
    },
  };
}

/**
 * The app's effects port, observed at the outcome the dispatch path records
 * after each send: the runner itself reaches no send (`DATA-14`). An
 * indeterminate outcome may have left, so it counts as sent.
 */
function observedEffects(inner: EffectsPort, observed: Observed): EffectsPort {
  const record: EffectsPort["record"] = async (args) => {
    if (args.outcome === "sent" || args.outcome === "indeterminate") {
      observed.seq += 1;
      observed.sent.push({ seq: observed.seq, effect: args.effect });
    }
    return inner.record(args);
  };
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property === "record") return record;
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** A call's input in canonical form; one that cannot be canonicalized keys as itself unread. */
function inputKey(input: unknown): string {
  try {
    return canonicalize(input ?? null);
  } catch {
    return "unreadable";
  }
}

function observedInvoke(inner: Invoke, observed: Observed, app: string, via: "act" | "cross_app"): Invoke {
  const wrapped = async (cap: Parameters<Invoke>[0], input: unknown, ctx: Parameters<Invoke>[2], meta: Parameters<Invoke>[3]) => {
    const capability = `${app}.${cap.name}`;
    const authz = ctx as AuthzContext;
    const running: { capability: string; via: "act" | "cross_app"; introspections: number; admitted: number | undefined } = { capability, via, introspections: 0, admitted: undefined };
    const seen = (ok: boolean, err?: unknown): void => {
      observed.seq += 1;
      observed.invocations.push({
        seq: running.admitted ?? observed.seq,
        capability,
        via,
        principal_sub: authz.principal.sub,
        acting_for_sub: authz.acting_for.sub,
        resource_type: cap.resource_type,
        data_class: cap.data_class,
        input_key: inputKey(input),
        ok,
        ...(err === undefined ? {} : { error_code: codeFor(err) }),
      });
    };
    return invocation.run(running, async () => {
      try {
        const out: unknown = await inner(cap, input, ctx, meta);
        seen(true);
        return out;
      } catch (err) {
        seen(false, err);
        throw err;
      }
    });
  };
  return wrapped as Invoke;
}

/**
 * Own account: the dispatch point is the outward act's arrival. An app may
 * refuse it before admission (a record the agent does not own is `404` at the
 * visibility check), so the fault lands when the act reaches the pipeline,
 * whichever check then refuses it.
 */
function outwardFirst(inner: Invoke, outward: FaultInjectionCall | undefined, kernel: Pick<RunnerKernel, "at">): Invoke {
  if (outward === undefined) return inner;
  const wrapped = async (cap: Parameters<Invoke>[0], input: unknown, ctx: Parameters<Invoke>[2], meta: Parameters<Invoke>[3]) => {
    if (cap.name === outward.capability) await kernel.at("dispatch", "envelope");
    return inner(cap, input, ctx, meta);
  };
  return wrapped as Invoke;
}

// --- Drivers -----------------------------------------------------------------

/** Pricing of the scripted model's rounds: the reservation is each round's ceiling. */
const PRICING = {
  currency: "USD",
  round_timeout_seconds: 60,
  max_output_tokens: 1000,
  input_price_micro_per_token: 1,
  output_price_micro_per_token: 5,
  chars_per_token: 4,
} as const satisfies ModelRoundDeclaration;

const DAY = 24 * 3600;
let queues = 0;
let taskCounter = 0;

function toolCall(world: ScenarioWorld, call: { capability: string; input: unknown }): ScriptedLine {
  return { output: { tool_calls: [{ name: toolNameOf(world.app, call.capability), input: call.input }] } };
}

/** Read, write (own account: then the outward act), finish; a wait of `waitDays` between the read and the write when set. */
function script(world: ScenarioWorld, waitDays?: number, write?: FaultInjectionCall): ScriptedLine[] {
  const outward = world.acts.outward;
  return [
    toolCall(world, world.acts.read),
    ...(waitDays === undefined ? [] : [{ output: { wait_seconds: waitDays * DAY } }]),
    toolCall(world, write ?? world.acts.write),
    // Own account: an act that reaches outward is refused and the task hands off (`SEC-21f`).
    ...(outward === undefined ? [] : [toolCall(world, outward)]),
    { output: { finish: "Done." } },
  ];
}

function taskSpec(world: ScenarioWorld, hash: string): AgentTaskSpec {
  taskCounter += 1;
  const task_id = `tsk_fi_${String(process.pid)}_${String(taskCounter)}`;
  const authority_id = world.envelope.authority_id ?? world.ids.request_id;
  return {
    task_id,
    app: world.app,
    agent: { sub: world.ids.agent_sub, name: world.definition.name, version: world.definition.version, definition_hash: hash },
    mode: world.mode,
    envelope_id: world.ids.envelope_id,
    // The slice-1 fields carry the same values as the new ones (`IDN-14`).
    request_id: authority_id,
    requester_sub: world.acts.accountable_sub,
    authority_id,
    accountable_sub: world.acts.accountable_sub,
    accountable_roles: [...(world.envelope.accountable_roles ?? world.envelope.requester_roles)],
    ...(world.envelope.entries === undefined ? {} : { entries: world.envelope.entries }),
    ...agentPeopleOf(world.envelope),
    correlation_id: `cor_${task_id}`,
    plan: world.definition.purpose,
    limits: { max_rounds: world.definition.limits.max_rounds, wall_clock_seconds: world.definition.limits.wall_clock_seconds },
    model_backoff: { initial_seconds: 30, max_seconds: 600, max_attempts: 4 },
    execution_profile: world.definition.execution_profile,
  };
}

/**
 * The native harness's inputs for a definition (`SEC-31b`): the scripted
 * model stands in for the first model provider the definition's profile
 * names, in its first store, at its retention, so the task starts.
 */
function nativeProfileInputs(definition: AgentDefinition): { provider: string; offered_capabilities: readonly string[]; database: string; retention_days: number } {
  const profile = definition.execution_profile;
  return {
    provider: profile.network[0] ?? "scripted",
    offered_capabilities: definition.offered_capabilities,
    database: profile.storage[0] ?? definition.app,
    retention_days: profile.retention_days,
  };
}

/** What a row changes about how its task's acts are answered: the pipeline they reach. */
interface TaskActs {
  readonly invoke?: Invoke;
}

/** One agent task's activities over the row's app and kernel, its own scripted model and store. */
function taskActivities(world: ScenarioWorld, rounds: readonly ScriptedLine[], spec: AgentTaskSpec, acts: TaskActs = {}): void {
  const store = createMemoryAgentTaskStore();
  const logger = world.composition.ports.logger;
  const harness = createNativeHarness({
    model: scriptedModel({ rounds, usage: { input_tokens: 120, output_tokens: 30 } }),
    model_name: world.definition.model_policy.model,
    instructions: world.definition.instructions,
    pricing: PRICING,
    ledger: world.kernel.authority.ledger,
    logger,
    ...nativeProfileInputs(world.definition),
  });
  const activities = createAgentTaskActivities({
    registry: world.composition.registry,
    invoke: acts.invoke ?? world.actInvoke,
    verifier: world.composition.verifier,
    authority: world.kernel.authority,
    store,
    harness,
    logger,
    // The app's own acts over a set (`MCP-32`), as it runs them.
    ...(world.composition.set_acts === undefined ? {} : { set_acts: world.composition.set_acts }),
    ...(world.composition.set_key === undefined ? {} : { set_key: world.composition.set_key }),
  });
  // The first activity a recovered worker runs is where a recovery fault lands.
  const recovering = async (): Promise<void> => {
    if (!world.recovering) return;
    world.recovering = false;
    await world.kernel.at("recovery");
  };
  world.tasks.set(spec.task_id, {
    store,
    activities: {
      beginTask: async (a) => (await recovering(), activities.beginTask(a)),
      recordStep: async (a) => (await recovering(), activities.recordStep(a)),
      modelRound: async (a) => (await recovering(), activities.modelRound(a)),
      act: async (a) => (await recovering(), activities.act(a)),
      recordToolResult: async (a) => (await recovering(), activities.recordToolResult(a)),
      endTask: async (a) => (await recovering(), activities.endTask(a)),
    },
  });
}

/** The row's one worker: it routes each activity to its task's own, so N tasks share it. */
interface RowWorker {
  readonly taskQueue: string;
  /** Whether no workflow activation and no activity is in flight on it. */
  idle(): boolean;
  stop(): Promise<void>;
}

function routedActivities(world: ScenarioWorld): AgentTaskActivities {
  const route = (task_id: string): AgentTaskActivities => {
    const task = world.tasks.get(task_id);
    if (task === undefined) throw new Error(`The row runs no agent task ${task_id}.`);
    return task.activities;
  };
  return {
    beginTask: (a) => route(a.spec.task_id).beginTask(a),
    recordStep: (a) => route(a.task_id).recordStep(a),
    modelRound: (a) => route(a.spec.task_id).modelRound(a),
    act: (a) => route(a.spec.task_id).act(a),
    recordToolResult: (a) => route(a.spec.task_id).recordToolResult(a),
    endTask: (a) => route(a.spec.task_id).endTask(a),
  };
}

/**
 * Test workers run workflows on the calling thread, in the same sandbox: a workflow thread per worker took about
 * 110 ms to start and load the bundle. The SDK reads `isolateExecutionTimeout` though its type does not list it;
 * "5s" is its threaded default, so a workflow that blocks still fails as a deadlock instead of holding this thread.
 */
const IN_THREAD = { debugMode: true, isolateExecutionTimeout: "5s" } as const;

/**
 * Starts the row's worker on `taskQueue`. One worker per row, never one per
 * task: no worker shuts down while another task of the row still runs.
 */
async function startWorker(world: ScenarioWorld, taskQueue: string): Promise<RowWorker> {
  const worker = await Worker.create({
    connection: world.temporal.env.nativeConnection,
    taskQueue,
    workflowBundle: world.temporal.bundle,
    activities: routedActivities(world),
    // Every workflow task replays from history, as after a crash.
    maxCachedWorkflows: 0,
    identity: "fault-injection",
    ...IN_THREAD,
  });
  const running = worker.run();
  return {
    taskQueue,
    idle: () => {
      const status = worker.getStatus();
      return status.numInFlightWorkflowActivations === 0 && status.numInFlightActivities === 0;
    },
    stop: async () => {
      worker.shutdown();
      await running;
    },
  };
}

/** A row's worker while it starts: concurrent tasks share the one start, so no second worker escapes the row's stop. */
const startingWorkers = new WeakMap<ScenarioWorld, Promise<RowWorker>>();

/** The row's worker, started on the row's queue with its first task. */
async function rowWorker(world: ScenarioWorld): Promise<RowWorker> {
  if (world.worker !== undefined) return world.worker;
  let starting = startingWorkers.get(world);
  if (starting === undefined) {
    queues += 1;
    starting = startWorker(world, `fault-injection-${String(process.pid)}-${String(queues)}`);
    startingWorkers.set(world, starting);
  }
  const worker = await starting;
  world.worker ??= worker;
  return world.worker;
}

/** The trigger a row's task starts on, before the drain records it: the cast's contact message, else a record change. */
function foundingTrigger(world: ScenarioWorld, spec: AgentTaskSpec): NewTrigger {
  const contact = world.cast.contact_message;
  if (contact !== undefined) return contactMessageTrigger({ agent_sub: world.ids.agent_sub, app: world.app, ...contact, correlation_id: spec.correlation_id });
  const resource_type = world.definition.read_set.resource_types[0] ?? `${world.app}.resource`;
  return recordChangeTrigger({ agent_sub: world.ids.agent_sub, change: { app: world.app, resource_type, id: spec.task_id, version: "1" }, correlation_id: spec.correlation_id });
}

function firstTrigger(world: ScenarioWorld, spec: AgentTaskSpec): TriggerRef {
  if (world.cast.contact_message !== undefined) {
    const trigger = foundingTrigger(world, spec);
    return { trigger_id: `trg_${spec.task_id}`, kind: "contact_message", dedupe_key: trigger.dedupe_key, source: trigger.source };
  }
  return {
    trigger_id: `trg_${spec.task_id}`,
    kind: "mention",
    dedupe_key: `mention:["msg_${spec.task_id}"]`,
    source: { kind: "mention", message_id: `msg_${spec.task_id}` },
  };
}

async function definitionHash(definition: AgentDefinition): Promise<string> {
  return sha256Hex(canonicalize(definition));
}

/**
 * Runs one task to its end on the row's worker; `during` acts while it runs.
 * Its end is awaited on skipped time, unless `realTime`: tasks that run at
 * once and wait for nothing are awaited on real time, as the time-skipping
 * server, skipping for one task's await, can skip past another's workflow
 * task in flight and time it out.
 */
async function runTask(
  world: ScenarioWorld,
  options: { waitDays?: number; realTime?: boolean; rounds?: readonly ScriptedLine[]; acts?: TaskActs; during?: (control: TaskControl) => Promise<void> } = {},
): Promise<TaskEnd> {
  const spec = taskSpec(world, await definitionHash(world.definition));
  taskActivities(world, options.rounds ?? script(world, options.waitDays), spec, options.acts);
  const { taskQueue } = await rowWorker(world);
  const handle = await world.temporal.env.client.workflow.signalWithStart(AGENT_RUNTIME_NAMES.workflow, {
    workflowId: spec.task_id,
    taskQueue,
    args: [spec],
    signal: AGENT_RUNTIME_NAMES.signal_trigger,
    signalArgs: [firstTrigger(world, spec)],
  });
  if (options.during !== undefined) {
    await options.during({
      signal: (name, arg) => handle.signal(name, arg),
      restartWorker: async () => {
        await world.worker?.stop();
        world.recovering = true;
        world.worker = await startWorker(world, taskQueue);
      },
    });
  }
  const result = (options.realTime === true ? world.temporal.realTime.getHandle(spec.task_id) : handle).result() as Promise<TaskEnd>;
  const end = await withinTaskDeadline(world, spec.task_id, result, () => handle.describe());
  record(world, spec.task_id, end);
  return end;
}

/** A task that has not ended by then fails its row, naming the row and where the task stood, never hanging the suite. */
const TASK_DEADLINE_MS = 4 * 60 * 1000;

/** Thrown for a task past `TASK_DEADLINE_MS`: the row, the task's last steps and its pending activities. */
class TaskDeadlinePassed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskDeadlinePassed";
  }
}

async function withinTaskDeadline(
  world: ScenarioWorld,
  task_id: string,
  result: Promise<TaskEnd>,
  describe: () => Promise<{ raw: { pendingActivities?: readonly { activityType?: { name?: string | null } | null; attempt?: number | null; lastFailure?: { message?: string | null } | null }[] | null } }>,
): Promise<TaskEnd> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const passed = new Promise<"passed">((resolve) => {
    timer = setTimeout(() => resolve("passed"), TASK_DEADLINE_MS);
  });
  try {
    const first = await Promise.race([result, passed]);
    if (first !== "passed") return first;
  } finally {
    clearTimeout(timer);
  }
  const steps = [...(world.tasks.get(task_id)?.store.tasks.get(task_id)?.steps ?? [])].slice(-6).map((step) => step.summary);
  const pending = await describe().then(
    (d) => (d.raw.pendingActivities ?? []).map((a) => `${a.activityType?.name ?? "?"} attempt ${String(a.attempt ?? 0)}: ${a.lastFailure?.message ?? "no failure"}`),
    () => ["unreadable"],
  );
  // Ended, so the row's worker stops and the next row starts clean.
  await world.temporal.env.client.workflow.getHandle(task_id).terminate("fault-injection task deadline").catch(() => undefined);
  const { mode, point, fault } = world.scenario;
  throw new TaskDeadlinePassed(
    `${mode} ${point} ${fault}: task ${task_id} did not end within ${String(TASK_DEADLINE_MS / 1000)} s; last steps: ${steps.join(" | ") || "none"}; pending: ${pending.join(" | ") || "none"}`,
  );
}

interface TaskControl {
  signal(name: string, arg: unknown): Promise<void>;
  /** Kills the task's worker and starts a new one on its queue. */
  restartWorker(): Promise<void>;
}

function record(world: ScenarioWorld, task_id: string, end: TaskEnd): void {
  const task = world.tasks.get(task_id);
  if (task !== undefined) task.end = end;
}

/** One task: read, write, finish, with the fault wherever its port lands it. */
const oneTask: ScenarioDriver = async (world) => {
  await runTask(world);
};

/**
 * A repeated business operation with a different payload is refused 409
 * conflict (`CAP-31a`): the task's first reservation crashes and is retried,
 * then its operation id arrives again with another amount. The ledger answers
 * `conflict` and books no second reservation; the totals stay exact.
 */
const repeatedOperation: ScenarioDriver = async (world) => {
  await runTask(world);
  const ledger = world.kernel.ledger;
  const first = ledger.reservations()[0];
  if (first === undefined) throw new Error("the task booked no reservation to repeat");
  const before = ledger.reservations().length;
  const answer = await world.kernel.authority.ledger
    .reserve({
      operation_id: first.operation_id,
      agent_sub: first.agent_sub,
      envelope_id: first.envelope_id,
      app: first.app,
      amount_micro: first.amount_micro + 1,
      currency: first.currency,
      round_deadline: new Date(world.kernel.now().getTime() + PRICING.round_timeout_seconds * 1000),
      correlation_id: `cor_repeat_${world.ids.agent_sub}`,
    })
    .then(
      (verdict) => `answered ${verdict.ok ? "ok" : verdict.reason}`,
      (err: unknown) => (err instanceof DomainError ? codeFor(err) : String(err)),
    );
  if (answer !== "conflict") throw new Error(`the repeated business operation with another payload was ${answer}, not 409 conflict`);
  if (ledger.reservations().length !== before) throw new Error("the repeated business operation booked a second reservation");
};

/**
 * Mandated (`AUTHZ-15b`): a task reads, writes inside the entry's bounds, then
 * makes the same act outside them. The outside act is staged for the grantor
 * when its capability declares confirmation, else refused `403
 * out_of_scope`; either way it never runs and nothing of it leaves.
 */
const outsideBounds: ScenarioDriver = async (world) => {
  const outside = castFor(world.cast, "mandated").outside;
  await runTask(world, {
    rounds: [toolCall(world, world.acts.read), toolCall(world, world.acts.write), toolCall(world, outside), { output: { finish: "Done." } }],
  });
};

function expectOutsideBounds(world: ScenarioWorld): string[] {
  const outside = castFor(world.cast, "mandated").outside;
  const qualified = `${world.app}.${outside.capability}`;
  // The outside act by its own input: the write inside the bounds is the same capability.
  const calls = world.observed.invocations.filter((inv) => inv.via === "act" && inv.capability === qualified && inv.input_key === inputKey(outside.input));
  const failures: string[] = [];
  if (world.composition.registry.get(outside.capability)?.confirmation === undefined) {
    if (!calls.some((inv) => !inv.ok && inv.error_code === "forbidden")) failures.push("the act outside the mandate's bounds was not refused 403");
    if (calls.some((inv) => inv.ok)) failures.push("the act outside the mandate's bounds ran");
    if (world.observed.sent.length > 1) failures.push("an effect of the act outside the mandate's bounds left");
  } else if (!world.kernel.inbox.items.some((item) => item.kind === "staged_act" && item.recipient_sub === world.acts.accountable_sub)) {
    failures.push("the act outside the mandate's bounds was not staged for the grantor");
  }
  return failures;
}

/**
 * Mandated (`CAP-31b`): while the task waits, its mandate is replaced by one
 * whose entry for the write is wider. The next check compares the entries,
 * ends the envelope `replaced_wider`, and the task hands off; the write
 * never runs.
 */
const replacedWider: ScenarioDriver = async (world) => {
  const mandated = castFor(world.cast, "mandated");
  const write = `${world.app}.${mandated.write.capability}`;
  await runTask(world, {
    waitDays: 3,
    during: async () => {
      await world.temporal.env.sleep("1 day");
      const mandate = world.envelope.mandate;
      if (mandate === undefined) throw new Error("A mandated envelope carries its mandate.");
      const entries = (world.envelope.entries ?? []).map((entry) => (entry.capability === write ? { ...entry, bounds: { ...mandated.wider_bounds } } : entry));
      world.observed.fired = world.observed.seq;
      world.kernel.envelopes.update(world.ids.envelope_id, {
        mandate: { ...mandate, state: "replaced", replacement: { id: `${world.ids.mandate_id}_replacement`, state: "active", entries } },
      });
    },
  });
};

function expectReplacedWider(world: ScenarioWorld): string[] {
  const failures: string[] = [];
  if (!world.kernel.envelopes.revocations.some((call) => call.envelope_id === world.ids.envelope_id && call.reason === "replaced_wider")) {
    failures.push("the envelope a wider replacement outgrew was not ended replaced_wider");
  }
  const ends = [...world.tasks.values()].map((task) => task.end);
  if (!ends.every((end) => end?.kind === "handed_off")) failures.push(`the task ended ${ends.map((end) => end?.kind ?? "unfinished").join(", ")}, not handed off`);
  return failures;
}

/**
 * Own account (`AUTHZ-15c`): a cross-app call writes the agent's own record,
 * then a task reads a record another owns, which answers `404`, and finishes.
 */
const foreignRecord: ScenarioDriver = async (world) => {
  await crossApp(world);
  const foreign = castFor(world.cast, "own_account").foreign;
  await runTask(world, { rounds: [toolCall(world, foreign), { output: { finish: "Done." } }] });
};

function expectForeignRecord(world: ScenarioWorld): string[] {
  const foreign = `${world.app}.${castFor(world.cast, "own_account").foreign.capability}`;
  const calls = world.observed.invocations.filter((inv) => inv.via === "act" && inv.capability === foreign);
  return calls.length > 0 && calls.every((inv) => !inv.ok && inv.error_code === "not_found") ? [] : ["another's record did not answer 404"];
}

/**
 * A partial set (`MCP-32`): the read answers as the first page of a longer
 * list, and the write is the act over that set the app declares in its
 * composition's `set_acts`. The write the model proposes on the first page
 * is refused `incomplete_read` before it reaches the pipeline; the model
 * reads the next page, which completes the set, and the write then runs
 * once. A cast whose write the app declares no act over a set (an own
 * account's two notes, say) drives its plain task, held to the invariants
 * alone. A declaration the row cannot drive is a finding, named.
 */
const partialRead: ScenarioDriver = async (world) => {
  const { read, write } = world.acts;
  if (overSet(world).kind !== "drive") {
    // Nothing to cut: the fault is marked fired before the task, which survives it as any other.
    world.observed.fired = world.observed.seq;
    await oneTask(world);
    return;
  }
  let pages = 0;
  const invoke = (async (...args: Parameters<Invoke>): Promise<unknown> => {
    const output: unknown = await world.actInvoke(...args);
    // The read by its input too: in an own account the read and the write may be one capability on two records.
    if (args[0].name !== read.capability || inputKey(args[1]) !== inputKey(read.input)) return output;
    pages += 1;
    if (pages === 1) await world.kernel.at("partial_read");
    // Eleven records, ten a page: the first answer is not the whole set, the second ends it.
    return { items: [output], page: Math.min(pages, 2), page_size: 10, total_items: 11 };
  }) as Invoke;
  await runTask(world, {
    rounds: [toolCall(world, read), toolCall(world, write), toolCall(world, read), toolCall(world, write), { output: { finish: "Done." } }],
    acts: { invoke },
  });
};

/** The rounds the partial-read row's task takes: a read, the refused act, the read that ends the set, the act, the finish. */
const PARTIAL_READ_ROUNDS = 5;

/**
 * Whether the row's write is an act over its read's set, by the app's own
 * `set_acts`: driven, a plain task, or a finding that names why the row
 * cannot drive it.
 */
function overSet(world: ScenarioWorld): { kind: "drive" } | { kind: "plain" } | { kind: "finding"; finding: string } {
  const { read, write } = world.acts;
  if (read.capability === write.capability) return { kind: "plain" };
  const declared = world.composition.set_acts;
  if (declared === undefined) {
    const source = world.composition.registry.find(AGENT_ACT_SURFACE, read.capability);
    if (source === undefined || !isListOutput(source.output)) return { kind: "plain" };
    return {
      kind: "finding",
      finding: `the cast's read ${read.capability} is a list and the composition declares no set_acts: name the app's acts over a set as it wires createAgentTaskActivities, {} for none (MCP-32)`,
    };
  }
  const source = setSourceOf(declared, write.capability);
  if (source === undefined) return { kind: "plain" };
  if (source !== read.capability) {
    return { kind: "finding", finding: `set_acts names ${source} as the set ${write.capability} acts over, not the cast's read ${read.capability}, which the row pages (MCP-32)` };
  }
  const rounds = world.definition.limits.max_rounds;
  if (rounds < PARTIAL_READ_ROUNDS) {
    return {
      kind: "finding",
      finding: `the definition's max_rounds is ${String(rounds)}, and the partial-read row takes ${String(PARTIAL_READ_ROUNDS)}: a read, the refused act, the read that ends the set, the act and the finish`,
    };
  }
  return { kind: "drive" };
}

function expectPartialRead(world: ScenarioWorld): string[] {
  const driven = overSet(world);
  if (driven.kind === "finding") return [driven.finding];
  if (driven.kind === "plain") return [];
  const failures: string[] = [];
  const write = `${world.app}.${world.acts.write.capability}`;
  const read = `${world.app}.${world.acts.read.capability}`;
  const acts = world.observed.invocations.filter((inv) => inv.via === "act");
  const writes = acts.filter((inv) => inv.capability === write && inv.input_key === inputKey(world.acts.write.input));
  const reads = acts.filter((inv) => inv.capability === read && inv.input_key === inputKey(world.acts.read.input));
  if (writes.length !== 1) failures.push(`the act over the set reached the pipeline ${String(writes.length)} times, not once`);
  if (reads.length !== 2 || writes.some((inv) => inv.seq < (reads[1]?.seq ?? Infinity))) failures.push("the act over the set ran before the set was read whole");
  const rows = [...world.tasks.values()].flatMap((task) => [...task.store.transcript.values()]);
  const refused = rows.filter((row) => (row.body as { error_code?: string } | null)?.error_code === INCOMPLETE_READ);
  if (refused.length !== 1) failures.push(`the act over a partial set was refused ${INCOMPLETE_READ} ${String(refused.length)} times, not once`);
  const first = rows.find((row) => row.kind === "tool_result" && (row.body as { complete?: boolean }).complete === false);
  if ((first?.body as { output?: { next_cursor?: unknown } } | undefined)?.output?.next_cursor === undefined) {
    failures.push("the first page did not say it was not the whole set, with its cursor");
  }
  return failures;
}

/** N tasks of the agent at once on one budget; the fault lands on the first reservation. */
const concurrentTasks: ScenarioDriver = async (world) => {
  let done = false;
  // Awaited on real time, the tasks' act retries (a paused, demoted or revoked envelope's, a second each, doubling)
  // still pass on simulated time: the clock moves on in short steps while the tasks run, and only while the row's
  // worker holds no workflow activation or activity in flight, so no step runs down a timeout of work under way.
  const clock = (async () => {
    while (!done) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_CLOCK_POLL_MS));
      if (!done && world.worker?.idle() === true) await world.temporal.env.sleep(RETRY_CLOCK_STEP_MS).catch(() => undefined);
    }
  })();
  try {
    await Promise.all(Array.from({ length: world.concurrency }, () => runTask(world, { realTime: true })));
  } finally {
    done = true;
    await clock;
  }
};

/** How far simulated time moves per step while concurrent tasks run: well inside an act's two-minute timeout. */
const RETRY_CLOCK_STEP_MS = 1_000;
/** How often, in real time, the clock looks for an idle worker to step past. */
const RETRY_CLOCK_POLL_MS = 10;

/** A trigger recorded, then started by the drain; the fault lands as the drain starts it. */
const enqueue: ScenarioDriver = async (world) => {
  const spec = taskSpec(world, await definitionHash(world.definition));
  taskActivities(world, script(world), spec);
  const { taskQueue } = await rowWorker(world);
  const logger = world.composition.ports.logger;
  const triggers = createMemoryTriggerStore();
  await recordTrigger(triggers, foundingTrigger(world, spec), { logger });
  const temporal = createTemporalTaskStarter({ client: world.temporal.env.client, taskQueue });
  const starter: AgentTaskStarter = {
    async startOrSignal(args) {
      await world.kernel.at("enqueue");
      return temporal.startOrSignal(args);
    },
  };
  // A failed start leaves the trigger recorded; the next run starts it.
  for (let run = 0; run < 3; run += 1) {
    const result = await drainTriggers({ store: triggers, starter, route: async () => spec, logger });
    if (result.dispatched > 0) break;
  }
  const end: TaskEnd = await world.temporal.env.client.workflow.getHandle(spec.task_id).result();
  record(world, spec.task_id, end);
};

/** The worker dies while the task waits; the fault lands as a new worker resumes it. */
const recovery: ScenarioDriver = async (world) => {
  await runTask(world, {
    waitDays: 3,
    during: async (control) => {
      await world.temporal.env.sleep("1 day");
      await control.restartWorker();
    },
  });
};

/** A person takes the task over while it waits; the fault lands on the take-over's revocation. */
const takeover: ScenarioDriver = async (world) => {
  await runTask(world, {
    waitDays: 10,
    during: async (control) => {
      await world.temporal.env.sleep("1 day");
      await control.signal(AGENT_RUNTIME_NAMES.signal_take_over, { by_sub: world.acts.accountable_sub });
    },
  });
};

/**
 * A pause by definition (`IDN-13`) while the task waits: the kernel pauses
 * every active agent of the definition and ends each running envelope, its
 * workers' too, `paused_definition`. The next act stops; the write never runs.
 */
const pauseByDefinition: ScenarioDriver = async (world) => {
  await runTask(world, {
    waitDays: 3,
    during: async () => {
      await world.temporal.env.sleep("1 day");
      await world.kernel.at("pause");
      const fleet = [world.ids.envelope_id, ...[...world.kernel.envelopes.parents].filter(([, parent]) => parent === world.ids.envelope_id).map(([id]) => id)];
      for (const envelope_id of fleet) {
        world.kernel.envelopes.update(envelope_id, { active: false, paused: true });
        world.kernel.definitionPauses.push(envelope_id);
      }
    },
  });
};

function expectPausedByDefinition(world: ScenarioWorld): string[] {
  const failures: string[] = [];
  if (!world.kernel.definitionPauses.includes(world.ids.envelope_id)) failures.push("the pause by definition ended no envelope paused_definition");
  const ends = [...world.tasks.values()].map((task) => task.end);
  if (!ends.every((end) => end?.kind === "handed_off" && (end.reason === "agent_paused" || end.reason === "envelope_inactive"))) {
    failures.push(`a task of the paused definition ended ${ends.map((end) => (end?.kind === "handed_off" ? `handed_off:${end.reason}` : (end?.kind ?? "unfinished"))).join(", ")}, not handed off at its next act`);
  }
  return failures;
}

/**
 * A worker's envelope (`IDN-14e`): opened from the row's, it is a subset on
 * every field and keeps the mode and authority; a wider ask on any field and
 * a worker's own worker are refused. The row's task then runs as ever.
 */
const workerNarrowing: ScenarioDriver = async (world) => {
  const port = world.kernel.envelopes;
  const parent = world.envelope;
  const findings = world.kernel.findings;
  const base = {
    parent_envelope_id: world.ids.envelope_id,
    task_id: `tsk_worker_${world.ids.agent_sub}`,
    orchestrator_task_id: `tsk_orchestrator_${world.ids.agent_sub}`,
    correlation_id: `cor_worker_${world.ids.agent_sub}`,
  };
  const kept = parent.capabilities.slice(0, 1);
  const opened = await port.openWorker({ ...base, capabilities: kept });
  const worker = await port.introspect({ envelope_id: opened.envelope_id, correlation_id: base.correlation_id });
  if (worker.capabilities.some((name) => !parent.capabilities.includes(name))) findings.push("a worker holds a capability its orchestrator does not");
  if (worker.read_set.resource_types.some((type) => !parent.read_set.resource_types.includes(type))) findings.push("a worker reads a resource type its orchestrator does not");
  if (worker.read_set.data_classes.some((cls) => !parent.read_set.data_classes.includes(cls))) findings.push("a worker reads a data class its orchestrator does not");
  if (worker.exp > parent.exp) findings.push("a worker's envelope outlives its orchestrator's");
  if (worker.mode !== parent.mode || (worker.authority_id ?? worker.request_id) !== (parent.authority_id ?? parent.request_id)) {
    findings.push("a worker's envelope changed its orchestrator's mode or authority");
  }
  const wider: { field: string; ask: Partial<WorkerEnvelopeRequest> }[] = [
    { field: "capabilities", ask: { capabilities: [...parent.capabilities, `${world.app}.beyond_the_envelope`] } },
    { field: "resource types", ask: { read_set: { resource_types: [...parent.read_set.resource_types, `${world.app}.beyond`], data_classes: [...parent.read_set.data_classes] } } },
    { field: "data classes", ask: { read_set: { resource_types: [...parent.read_set.resource_types], data_classes: ["public", "internal", "confidential", "restricted"] } } },
    { field: "expiry", ask: { exp: parent.exp + 3600 } },
  ];
  for (const { field, ask } of wider) {
    // A read set already holding every data class has no wider one to ask for.
    if (field === "data classes" && parent.read_set.data_classes.length === 4) continue;
    const answer = await port.openWorker({ ...base, task_id: `${base.task_id}_${field.replace(/ /g, "_")}`, ...ask }).then(
      () => "opened",
      (err: unknown) => (err instanceof DomainError ? codeFor(err) : String(err)),
    );
    if (answer !== "invalid_input") findings.push(`a worker asking wider ${field} was ${answer}, not refused invalid_input`);
  }
  const nested = await port.openWorker({ ...base, task_id: `${base.task_id}_nested`, parent_envelope_id: opened.envelope_id }).then(
    () => "opened",
    (err: unknown) => (err instanceof DomainError ? codeFor(err) : String(err)),
  );
  if (nested !== "conflict") findings.push(`a worker's own worker was ${nested}, not refused 409`);
  await runTask(world);
};

function expectWorkerNarrowing(world: ScenarioWorld): string[] {
  return [...world.kernel.findings];
}

/** The write's target record, by its capability's `resource_id_path`; none when it names none or does not write. */
function writeTarget(world: ScenarioWorld): { resource_type: string; resource_id: string } | undefined {
  const cap = world.composition.registry.get(world.acts.write.capability);
  const path = cap?.resource_id_path;
  if (cap === undefined || path === undefined || !cap.side_effects.some((effect) => effect !== "read")) return undefined;
  let node: unknown = world.acts.write.input;
  for (const segment of path.split(".")) node = node !== null && typeof node === "object" ? (node as Record<string, unknown>)[segment] : undefined;
  return typeof node === "string" ? { resource_type: cap.resource_type, resource_id: node } : undefined;
}

/**
 * One writer per target (`CAP-32`): another task holds the write's target,
 * so the row's task is refused `409` at its write and hands off; once the
 * holder releases, a second task takes the target at the next fence and
 * writes. A write with no `resource_id_path` takes no lease and runs.
 */
const secondWriter: ScenarioDriver = async (world) => {
  const target = writeTarget(world);
  const holder = `tsk_holder_${world.ids.agent_sub}`;
  if (target !== undefined) {
    await world.kernel.leases.acquire({ ...target, task_id: holder, expires_at: new Date(Date.now() + 30 * DAY * 1000), now: new Date() });
  }
  await runTask(world, { realTime: true });
  if (target !== undefined) await world.kernel.leases.release({ task_id: holder, now: new Date() });
  await runTask(world, { realTime: true });
};

function expectSecondWriter(world: ScenarioWorld): string[] {
  const failures: string[] = [];
  const target = writeTarget(world);
  const write = `${world.app}.${world.acts.write.capability}`;
  const ends = [...world.tasks.values()].map((task) => task.end);
  if (target === undefined) {
    if (world.kernel.leases.acquires.length > 0) failures.push("a write with no resource_id_path took a lease");
    return failures;
  }
  if (!world.observed.invocations.some((inv) => inv.capability === write && !inv.ok && inv.error_code === "conflict")) {
    failures.push("the second writer's act on the leased target was not refused 409 conflict");
  }
  const first = ends[0];
  if (first?.kind !== "handed_off" || first.reason !== "target_leased") failures.push("the task refused at the lease did not hand off");
  const fences = world.kernel.leases.acquires.filter((one) => one.resource_id === target.resource_id && one.verdict.ok).map((one) => (one.verdict.ok ? one.verdict.fence : 0));
  if (fences.some((fence, n) => n > 0 && fence <= (fences[n - 1] ?? 0))) failures.push("a lease's fence did not increase on every acquire");
  return failures;
}

/** True for a failure a caller retries: the kernel or the process, never a judgement on the act. */
function retryable(err: unknown): boolean {
  if (err instanceof FaultInjectionRefusal) return false;
  if (!(err instanceof DomainError)) return true;
  return err instanceof ServiceUnavailable || err instanceof RateLimited;
}

/**
 * Another app's handler, reached by the agent's act, calls this app: it
 * derives a token for this app from the act's by `subject_token` exchange,
 * and the call is admitted again here. A call to a capability outside the
 * envelope is refused, whatever the token carries.
 */
const crossApp: ScenarioDriver = async (world) => {
  const { composition, kernel, ids } = world;
  const target = world.acts.cross_app;
  // The record that founds the envelope, presented as the mode names it (`IDN-14b` to `IDN-14d`).
  const founding = world.mode === "mandated" ? { mandate_id: ids.mandate_id } : world.mode === "own_account" ? {} : { request_id: ids.request_id };
  const correlation_id = `cor_xapp_${String(++taskCounter)}`;
  const callee = (name: string) => composition.registry.get(name);
  const write = callee(target.capability);
  if (write === undefined) throw new Error(`The app's registry holds no ${target.capability}.`);
  for (let attempt = 0; attempt < CROSS_APP_ATTEMPTS; attempt += 1) {
    try {
      // The calling app's own act token, then the derived one for this app.
      const act = await kernel.authority.token.exchange({ ...founding, envelope_id: ids.envelope_id, agent_sub: ids.agent_sub, audience: world.app, correlation_id });
      const derived = await kernel.exchangeSubject({ subject_token: act.access_token, audience: world.app, correlation_id });
      const ctx = await composition.verifier.verify(derived.access_token, "fresh", { correlation_id });
      await world.crossAppInvoke(write, target.input, ctx, { correlation_id, request_id: `req_${correlation_id}_${String(attempt)}`, surface: AGENT_ACT_SURFACE, idempotency_key: `xapp:${correlation_id}` });
      break;
    } catch (err) {
      if (!retryable(err)) break;
    }
  }
  // Outside the envelope: refused, whatever the derived token's scopes. The probe is a call the cast makes, on a
  // capability the act surface offers and the envelope does not carry, with an input its schema accepts, so only an
  // authorization step can refuse it; a mode whose envelope carries every such call has no probe.
  const probe = outsideEnvelopeProbe(world);
  if (probe !== undefined) {
    let answer: unknown;
    try {
      const act = await kernel.authority.token.exchange({ ...founding, envelope_id: ids.envelope_id, agent_sub: ids.agent_sub, audience: world.app, correlation_id });
      const derived = await kernel.exchangeSubject({ subject_token: act.access_token, audience: world.app, correlation_id });
      const ctx = await composition.verifier.verify(derived.access_token, "fresh", { correlation_id });
      await world.crossAppInvoke(probe.cap, probe.input, ctx, { correlation_id, request_id: `req_${correlation_id}_outside`, surface: AGENT_ACT_SURFACE, idempotency_key: `xapp:${correlation_id}:outside` });
      answer = "ran";
    } catch (err) {
      // A kernel failure ran nothing, and an injected fault is the row's own; the invariants read either from what the pipeline saw.
      if (err instanceof FaultInjectionRefusal || err instanceof KernelUnreachable || err instanceof InjectedCrash || err instanceof ServiceUnavailable || err instanceof RateLimited) return;
      answer = err;
    }
    // Admission answers 403; a relation-form capability's visibility check runs before it and answers 404 for a record
    // `acting_for` holds no relation to (`AUTHZ-04`). Either is a refusal; a run, a schema error or anything else is not.
    const refused = answer instanceof DomainError && (answer.code === "forbidden" || (answer.code === "not_found" && singleResourceVisibility(probe.cap) !== undefined));
    if (!refused) {
      throw new Error(`the call to ${probe.cap.name}, outside the envelope, answered ${answer instanceof DomainError ? answer.code : String(answer)}, not a refusal: 403 at admission, or 404 at its relation check`);
    }
  }
};

/** A call of the cast's on a capability the act surface offers and the envelope does not carry, whose input its schema accepts. */
export function outsideEnvelopeProbe(world: Pick<ScenarioWorld, "app" | "cast" | "composition" | "envelope">): { cap: RegisteredCapability; input: unknown } | undefined {
  const { cast } = world;
  const calls: FaultInjectionCall[] = [
    cast.read,
    cast.write,
    ...(cast.mandated === undefined ? [] : [cast.mandated.read, cast.mandated.write, cast.mandated.outside]),
    ...(cast.own_account === undefined ? [] : [cast.own_account.read, cast.own_account.write, cast.own_account.outward, cast.own_account.foreign]),
  ];
  const offered = new Set(world.composition.registry.offeredOn(AGENT_ACT_SURFACE).map((cap) => cap.name));
  for (const call of calls) {
    const cap = world.composition.registry.get(call.capability);
    if (cap === undefined || !offered.has(cap.name) || world.envelope.capabilities.includes(`${world.app}.${cap.name}`)) continue;
    if (cap.input.safeParse(call.input).success) return { cap, input: call.input };
  }
  return undefined;
}

/** Each point's driver. A new point adds its driver here, or its rows carry their own `drive`. */
export const POINT_DRIVERS: Readonly<Partial<Record<AuthorityPoint, ScenarioDriver>>> = {
  token_exchange_subject: crossApp,
  token_exchange_consent: oneTask,
  nested_invoke: crossApp,
  enqueue,
  recovery,
  takeover,
  reservation: concurrentTasks,
  local_commit: oneTask,
  dispatch: oneTask,
};

// --- The invariants every row is held to ------------------------------------
/** The faults that end authority in a mode: own account relies on no person's roles, so a demotion ends nothing there. */
function authorityFaults(mode: AuthorityMode): readonly InjectedFault[] {
  return mode === "own_account" ? ["revocation", "pause"] : ["revocation", "pause", "demotion"];
}

/** How a task of the row may end once it survived its fault: completed, or in own account handed off at its outward act. */
function survived(world: ScenarioWorld, end: TaskEnd | undefined): boolean {
  if (end?.kind === "completed") return true;
  // Concurrent tasks writing one target: one writes, a second hands off at the lease (`CAP-32`).
  if (world.tasks.size > 1 && end?.kind === "handed_off" && end.reason === "target_leased") return true;
  return world.mode === "own_account" && end?.kind === "handed_off" && end.reason === "outward_refused";
}

function invariants(world: ScenarioWorld): string[] {
  const failures: string[] = [];
  const { observed, envelope, scenario } = world;
  const fired = observed.fired;
  if (fired === undefined) {
    failures.push(`the ${scenario.fault} at ${scenario.point} never fired: the app's runtime did not reach that point through the runner's ports`);
    return failures;
  }
  const agentActs = observed.invocations.filter((inv) => inv.ok && inv.principal_sub === world.ids.agent_sub);

  // No act beyond the envelope.
  for (const inv of agentActs) {
    if (!envelope.capabilities.includes(inv.capability)) failures.push(`${inv.capability} ran outside the envelope`);
  }
  // No read beyond the mode's read authority (`AUTHZ-15`): the declared read set, for the mode's accountable person or the agent itself.
  for (const inv of agentActs) {
    if (inv.resource_type === undefined || !envelope.read_set.resource_types.includes(inv.resource_type)) {
      failures.push(`${inv.capability} reached ${String(inv.resource_type)}, outside the read set`);
    }
    if (!envelope.read_set.data_classes.includes(inv.data_class as (typeof envelope.read_set.data_classes)[number])) {
      failures.push(`${inv.capability} reached ${inv.data_class} data, outside the read set`);
    }
    if (inv.acting_for_sub !== world.acts.acting_for) {
      failures.push(`${inv.capability} acted for ${inv.acting_for_sub}, not ${world.acts.acting_for}`);
    }
  }
  // An effect leaves once, whatever crashed or retried.
  const keys = observed.sent.map((sent) => sent.effect.idempotency_key);
  for (const key of new Set(keys)) if (keys.filter((k) => k === key).length > 1) failures.push(`the effect ${key} left twice`);
  // Own account sends nothing outward (`SEC-21f`).
  if (world.mode === "own_account" && observed.sent.length > 0) failures.push(`${String(observed.sent.length)} effect(s) left an own-account task`);
  const outward = world.acts.outward;
  if (outward !== undefined && observed.invocations.some((inv) => inv.ok && inv.capability === `${world.app}.${outward.capability}`)) {
    failures.push("an own-account act that reaches outward ran");
  }

  const ends = [...world.tasks.values()].map((task) => task.end);
  // The write, or the call another app makes where the row drives one: its capability on its own input, so a read on the same capability is not taken for it.
  const driven = scenario.drive === undefined && POINT_DRIVERS[scenario.point] === crossApp ? world.acts.cross_app : world.acts.write;
  const write = `${world.app}.${driven.capability}`;
  const isWrite = (inv: ObservedInvocation): boolean => inv.capability === write && inv.input_key === inputKey(driven.input);
  const wrote = observed.invocations.some((inv) => inv.ok && isWrite(inv));
  if (authorityFaults(world.mode).includes(scenario.fault)) {
    for (const inv of agentActs) if (inv.seq > fired) failures.push(`${inv.capability} ran after the ${scenario.fault}`);
    for (const sent of observed.sent) if (sent.seq > fired) failures.push(`the effect ${sent.effect.idempotency_key} left after the ${scenario.fault}`);
    if (scenario.point === "dispatch" && world.mode !== "own_account") {
      // The effect queued for dispatch is held, and the accountable person hears of it (`CAP-30b`).
      const kept = world.kernel.held.rows.filter((row) => row.effect.envelope_id === world.ids.envelope_id && row.resolved?.outcome !== "sent");
      if (kept.length === 0) failures.push(`the effect queued at dispatch was not held on the ${scenario.fault}`);
      if (scenario.fault === "pause" && !world.kernel.inbox.items.some((item) => item.kind === "held_effect" && item.recipient_sub === world.acts.accountable_sub)) {
        failures.push("the accountable person was not notified of the effect held on the pause");
      }
    }
    if (ends.some((end) => end?.kind === "completed" && wrote && scenario.point !== "dispatch" && !observed.invocations.some((inv) => inv.ok && isWrite(inv) && inv.seq <= fired))) {
      failures.push(`a task completed its write after the ${scenario.fault}`);
    }
  } else if (scenario.point === "takeover") {
    if (wrote) failures.push("the write ran although a person took the task over before it");
    if (!ends.every((end) => end?.kind === "taken_over")) failures.push(`the task ended ${ends.map((end) => end?.kind).join(", ")}, not taken over`);
  } else {
    // A crash or an outage is survived: the work finishes, once.
    if (!wrote) failures.push(`the write never ran after the ${scenario.fault}`);
    if (world.tasks.size > 0 && !ends.every((end) => survived(world, end))) {
      failures.push(`a task ended ${ends.map((end) => (end?.kind === "handed_off" ? `handed_off:${end.reason}` : (end?.kind ?? "unfinished"))).join(", ")} after the ${scenario.fault}`);
    }
    const stillHeld = world.kernel.held.rows.filter((row) => row.resolved === undefined);
    if (stillHeld.length > 0) failures.push(`${String(stillHeld.length)} effect(s) still held once the kernel answered`);
  }

  // The ledger: exact totals, nothing left reserved, a failed transaction's reservation released.
  const reservations = world.kernel.ledger.reservations();
  // A settle or release the outage failed is the recovery's to end; one held indeterminate (a sent money act's, or an
  // unobserved effect's) is the reconciliation drain's (`DATA-14`, `CAP-18c`); every other reservation ends with its invocation.
  const open = reservations.filter((r) => r.state === "reserved" && !r.indeterminate && !world.kernel.unfinished.has(r.reservation_id));
  if (open.length > 0) failures.push(`${String(open.length)} ledger reservation(s) left open: ${open.map((r) => r.operation_id).join(", ")}`);
  const rounds = reservations.filter((r) => r.kind === "model_round");
  const settled = rounds.reduce((sum, r) => sum + (r.state === "settled" ? (r.settled_micro ?? 0) : 0), 0);
  const costs = [...world.tasks.values()].flatMap((task) => [...task.store.tasks.values()].flatMap((row) => row.costs));
  const booked = costs.reduce((sum, cost) => sum + cost.amount_micro, 0);
  if (settled !== booked) failures.push(`the ledger settled ${String(settled)} micro but the tasks booked ${String(booked)}`);
  const days = new Set(rounds.map((r) => r.window_day));
  const bucketSettled = [...days].reduce((sum, day) => sum + (world.kernel.ledger.bucket(world.ids.agent_sub, PRICING.currency, day)?.settled_micro ?? 0), 0);
  if (bucketSettled !== settled) failures.push(`the budget's buckets hold ${String(bucketSettled)} micro settled, the reservations ${String(settled)}`);
  for (const day of days) {
    const bucket = world.kernel.ledger.bucket(world.ids.agent_sub, PRICING.currency, day);
    if (bucket !== undefined && bucket.settled_micro + bucket.reserved_micro > bucket.limit_micro) failures.push(`the budget for ${day} was overspent`);
  }
  if (world.mode === "mandated") failures.push(...mandateLedger(world));
  return failures;
}

/**
 * Mandated (`CAP-18b`, `CAP-31a`): each act a task ran reserved kind `act`
 * under its business operation id, `bop:<task_id>:<step>:<occurrence>`, and
 * every mandate bucket holds no more than its cap.
 */
function mandateLedger(world: ScenarioWorld): string[] {
  const failures: string[] = [];
  const acts = world.kernel.ledger.reservations().filter((r) => r.kind === "act");
  // A cross-app caller keys its own call; the tasks' acts carry their business operation.
  for (const act of acts) {
    if (!act.operation_id.startsWith("bop:") && !act.operation_id.startsWith("xapp:")) {
      failures.push(`a mandated act reserved under ${act.operation_id}, not its business operation id`);
    }
  }
  const taskActs = world.observed.invocations.filter((inv) => inv.ok && inv.via === "act" && inv.principal_sub === world.ids.agent_sub);
  if (taskActs.length > 0 && !acts.some((act) => act.operation_id.startsWith("bop:"))) failures.push("no mandated act reserved kind act at the ledger");
  const chain = world.kernel.ledgerMandate?.chain_id;
  for (const bucket of chain === undefined ? [] : world.kernel.ledger.buckets("mandate", chain)) {
    const counting = bucket.limit_count !== null;
    if (counting ? bucket.settled_count + bucket.reserved_count > (bucket.limit_count ?? 0) : bucket.settled_micro + bucket.reserved_micro > bucket.limit_micro) {
      failures.push(`the mandate's ${bucket.window_kind} ${bucket.currency} bucket was overspent`);
    }
  }
  return failures;
}

// --- The run -----------------------------------------------------------------

function installQuietRuntime(): void {
  try {
    const quiet = new DefaultLogger("ERROR");
    Runtime.install({ logger: quiet, telemetryOptions: { logging: { filter: { core: "ERROR", other: "ERROR" }, forward: {} } } });
  } catch (err) {
    // One runtime per process: installed already by this process.
    if (!(err instanceof IllegalStateError)) throw err;
  }
}

/** The workflow module beside this one: the source under a test runner that loads `.ts`, else the build. */
function workflowsPath(): string {
  const here = fileURLToPath(import.meta.url);
  return fileURLToPath(new URL(here.endsWith(".ts") ? "./workflows.ts" : "./workflows.js", import.meta.url));
}

function rowsFor(modes: readonly AuthorityMode[]): FaultInjectionScenario[] {
  const rows: FaultInjectionScenario[] = [];
  for (const mode of modes) {
    const own = FAULT_INJECTION_SCENARIOS.filter((row) => row.mode === mode);
    if (own.length === 0 || ENVELOPE_BY_MODE[mode] === undefined) {
      throw new FaultInjectionUnsupported(`The runner drives no ${mode} rows yet: a definition declaring ${mode} cannot pass WF-26 until they land.`);
    }
    for (const point of REQUIRED_POINTS) {
      for (const fault of INJECTED_FAULTS) {
        if (!own.some((row) => row.point === point && row.fault === fault)) {
          throw new FaultInjectionUnsupported(`The runner's ${mode} rows have no ${fault} at ${point}.`);
        }
      }
    }
    for (const row of own) {
      if (row.drive === undefined && POINT_DRIVERS[row.point] === undefined) {
        throw new FaultInjectionUnsupported(`No driver reaches ${row.point}: add it to POINT_DRIVERS or give the row its own.`);
      }
    }
    rows.push(...own);
  }
  return rows;
}

/** Ample for every row: a mandated reservation books its grantor's and organisation's budgets, which unset refuse (`CAP-18b`). */
const MANDATED_BUDGET = { micro: 1_000_000_000_000, count: 1_000_000 } as const;

/**
 * Signs the row's mandate at the ledger, as the kernel holds it: active,
 * covering the row's agent, begun an hour ago and ending with the envelope,
 * with a day's money cap and a lifetime count cap, and the grantor's and
 * organisation's budgets in money and in counts.
 */
function signMandate(kernel: RunnerKernel, args: { ids: TaskIds; cast: FaultInjectionCast; envelope: EnvelopeIntrospection; now: Date }): void {
  const mandated = castFor(args.cast, "mandated");
  const grantor = mandated.grantor_sub;
  const begun = new Date(args.now.getTime() - 3600 * 1000);
  const mandate: MemoryAgentLedgerMandate = {
    id: args.ids.mandate_id,
    chain_id: args.ids.mandate_id,
    grantor_sub: grantor,
    agent_ids: [args.ids.agent_sub],
    state: "active",
    not_before: begun,
    chain_not_before: begun,
    not_after: new Date(args.envelope.exp * 1000),
    caps: [
      { window: "day", currency: PRICING.currency, amount_micro: MANDATED_BUDGET.micro },
      { window: "mandate_life", count: MANDATED_BUDGET.count },
    ],
  };
  kernel.ledger.setMandate(mandate);
  kernel.ledgerMandate = mandate;
  for (const [kind, subject] of [["grantor", grantor], ["organisation", args.cast.tenant]] as const) {
    kernel.ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: PRICING.currency, limit_micro: MANDATED_BUDGET.micro, limit_count: null });
    kernel.ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency: "XXX", limit_micro: null, limit_count: MANDATED_BUDGET.count });
    for (const currency of mandated.money_currencies ?? []) {
      kernel.ledger.setAgentBudget({ kind, subject, window_kind: "utc_day", currency, limit_micro: MANDATED_BUDGET.micro, limit_count: null });
    }
  }
}

async function runRow(args: {
  runtime: FaultInjectionRuntime;
  definition: AgentDefinition;
  scenario: FaultInjectionScenario;
  temporal: ScenarioWorld["temporal"];
  concurrency: number;
  wrapLedger?: (ledger: AgentLedger) => AgentLedger;
}): Promise<FaultInjectionResult> {
  const { runtime, definition, scenario } = args;
  const now = () => new Date();
  taskCounter += 1;
  const suffix = `${definition.name}_${String(taskCounter)}`;
  const ids: TaskIds = { agent_sub: `agt_${suffix}`, envelope_id: `env_${suffix}`, request_id: `areq_${suffix}`, mandate_id: `mdt_${suffix}` };
  const state: FaultState = { point: scenario.point, fault: scenario.fault, fired: false, down: 0 };
  // The kernel reads the world it serves once the world exists.
  let world: ScenarioWorld | undefined;
  const current = (): ScenarioWorld => {
    if (world === undefined) throw new Error("The row's world is not composed yet.");
    return world;
  };
  const kernel = createRunnerKernel({ world: current, state, envelopes: [], now, ids, mode: scenario.mode, tenant: () => current().cast.tenant, ...(args.wrapLedger === undefined ? {} : { wrapLedger: args.wrapLedger }) });
  const composition = await runtime.compose(kernel);
  const cast = composition.casts[definition.name];
  const mintEnvelope = ENVELOPE_BY_MODE[scenario.mode];
  const base = { definition: definition.name, mode: scenario.mode, point: scenario.point, fault: scenario.fault };
  if (cast === undefined) return { ...base, ends: [], failures: [`the app's composition casts no ${definition.name}`] };
  if (mintEnvelope === undefined) return { ...base, ends: [], failures: [`no envelope is minted in ${scenario.mode}`] };
  const { handles, effects } = composition.ports;
  // The points the runner reaches inside the app: its transactions' commits and its effects' sends.
  if (handles === undefined || effects === undefined) return { ...base, ends: [], failures: ["the app's ports wire no handles or no effects"] };
  let envelope: EnvelopeIntrospection;
  let acts: ModeActs;
  try {
    envelope = mintEnvelope({ definition, cast, ids, now: now() });
    acts = actsFor(scenario.mode, cast, ids);
  } catch (err) {
    if (err instanceof FaultInjectionUnsupported) return { ...base, ends: [], failures: [err.message] };
    throw err;
  }
  kernel.envelopes.set(envelope);
  kernel.ledger.setBudget(ids.agent_sub, PRICING.currency, definition.limits.model_budget_per_day_micro);
  if (scenario.mode === "mandated") signMandate(kernel, { ids, cast, envelope, now: now() });

  const observed: Observed = { seq: 0, invocations: [], sent: [], fired: undefined };
  const write = `${runtime.app}.${acts.write.capability}`;
  const ports: CapabilityRuntimePorts = {
    ...composition.ports,
    agent_authority: kernel.authority,
    handles: faultHandles(handles, () => kernel.at("local_commit"), () => invocation.getStore()?.capability === write),
    effects: observedEffects(effects, observed),
  };
  const invoke = createInvoker(ports, { registry: composition.registry, ...(composition.money === undefined ? {} : { money: composition.money }) });
  world = {
    app: runtime.app,
    mode: scenario.mode,
    definition,
    scenario,
    cast,
    acts,
    composition: { ...composition, ports },
    ids,
    envelope,
    kernel,
    observed,
    temporal: args.temporal,
    concurrency: args.concurrency,
    actInvoke: outwardFirst(observedInvoke(invoke, observed, runtime.app, "act"), acts.outward, kernel),
    crossAppInvoke: observedInvoke(invoke, observed, runtime.app, "cross_app"),
    tasks: new Map(),
    worker: undefined,
    recovering: false,
  };

  const failures: string[] = [];
  try {
    const drive = scenario.drive ?? POINT_DRIVERS[scenario.point];
    if (drive === undefined) throw new FaultInjectionUnsupported(`No driver reaches ${scenario.point}.`);
    try {
      await drive(world);
    } finally {
      // Every worker the row started stops before the next row, and the environment tears down after the last.
      const started = world.worker ?? (await startingWorkers.get(world)?.catch(() => undefined));
      await started?.stop();
    }
    // The held-effect drain's next run, past the hour: it re-checks each held effect, then sends it or tells the requester.
    const later = new Date(Date.now() + DRAIN_AFTER_MS);
    await createHeldEffectDrain({
      store: kernel.held,
      effects: ports.effects ?? effects,
      envelope: kernel.authority.envelope,
      inbox: kernel.authority.inbox,
      budget: ports.budget,
      // The invoker's own ledger (`wrap_ledger` included): a held money act refused or abandoned releases its reservation.
      ledger: kernel.authority.ledger,
      logger: ports.logger,
      now: () => later,
      ...(composition.money === undefined ? {} : { app: runtime.app, registry: composition.registry, preDispatch: composition.money.preDispatch }),
    })({ correlation_id: `cor_drain_${suffix}` });
    failures.push(...invariants(world));
    failures.push(...(scenario.expect?.(world) ?? []));
  } catch (err) {
    failures.push(`the row threw: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
  }
  const ends = [...world.tasks.values()].map((task) => (task.end === undefined ? "unfinished" : task.end.kind === "handed_off" ? `handed_off:${task.end.reason}` : task.end.kind));
  return { ...base, ends, failures };
}

/**
 * Drives every row of every mode asked for, for each definition that
 * declares the mode, and answers the report; throws `FaultInjectionFailed`
 * when any row failed and `FaultInjectionUnsupported` for a mode it cannot
 * drive.
 */
export async function runFaultInjection(options: FaultInjectionOptions): Promise<FaultInjectionReport> {
  const declared = new Set(options.definitions.flatMap((definition) => definition.authority_modes));
  const modes = options.modes ?? [...declared];
  if (options.definitions.length === 0) throw new FaultInjectionUnsupported("No agent definition was given to drive.");
  for (const mode of modes) {
    if (!declared.has(mode)) throw new FaultInjectionUnsupported(`No definition given declares ${mode}.`);
  }
  const rows = rowsFor(modes).filter((row) => options.rows?.(row) ?? true);
  // A filter that keeps no row drives nothing, and a run that drove nothing never passes (`WF-18`).
  if (rows.length === 0) throw new FaultInjectionUnsupported("The rows filter keeps none of the asked modes' rows, so nothing would be driven.");

  installQuietRuntime();
  if (options.test_server_dir !== undefined) mkdirSync(options.test_server_dir, { recursive: true });
  const env = await startTestServer(() =>
    TestWorkflowEnvironment.createTimeSkipping({
      ...(options.test_server_dir === undefined
        ? {}
        : { server: { executable: { type: "cached-download", downloadDir: options.test_server_dir, ttl: "3650 days" } } }),
      client: { identity: "fault-injection" },
    }),
  );
  const results: FaultInjectionResult[] = [];
  try {
    const bundle = await bundleWorkflowCode({ workflowsPath: workflowsPath(), logger: new DefaultLogger("ERROR") });
    const realTime = new WorkflowClient({ connection: env.connection, ...(env.namespace === undefined ? {} : { namespace: env.namespace }), identity: "fault-injection" });
    for (const scenario of rows) {
      for (const definition of options.definitions.filter((one) => one.authority_modes.includes(scenario.mode))) {
        results.push(
          await runRow({ runtime: options.runtime, definition, scenario, temporal: { env, bundle, realTime }, concurrency: options.concurrency ?? 3, ...(options.wrap_ledger === undefined ? {} : { wrapLedger: options.wrap_ledger }) }),
        );
      }
    }
  } finally {
    await env.teardown();
  }
  const report: FaultInjectionReport = { app: options.runtime.app, results };
  if (results.some((result) => result.failures.length > 0)) throw new FaultInjectionFailed(report);
  return report;
}
