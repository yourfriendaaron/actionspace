/**
 * The shared interface of cloud agents (as-fsy slice 1): the types and ports
 * every slice 1 package codes against. The kernel serves each port over HTTP;
 * an app wires a client for it into `CapabilityRuntimePorts.agent_authority`.
 * The rules are the spec's (`bd show as-fsy`, "Settled for builders") until
 * the contracts state them.
 */
import type { DataClass } from "./data-class.js";
import { Conflict, Forbidden } from "./errors.js";

/** Every agent task has one for its life (`AUTHZ-15`). */
export type AuthorityMode = "on_request" | "mandated" | "own_account";

/** Resource types and data classes, never record lists. */
export interface DeclaredReadSet {
  readonly resource_types: readonly string[];
  readonly data_classes: readonly DataClass[];
}

export type TriggerKind = "record_change" | "schedule" | "mention" | "contact_message" | "timer";

/**
 * A record field holding a time the agent acts at: the app arms one timer per
 * record from its change marks (`DATA-24`), re-arms it when the time moves and
 * disarms it when the record is deleted. Its timer trigger names the record,
 * the field and the fire time, never the record's content.
 */
export interface AgentTimerDeclaration {
  /** Qualified `<app>.<resource>`, one of the definition's `read_set.resource_types`. */
  readonly resource_type: string;
  /** A field of that resource type holding an ISO-8601 instant. */
  readonly field: string;
}

/**
 * What a definition's eval set must reach (`WF-27`). A case passes when all
 * its k runs pass (k is the case's `runs`, default 3): pass^k. `pass_k` is
 * the least set score, the fraction of cases passing, at least 0.8. Cost and
 * rounds bound the mean per run over every run of the set, when set.
 */
export interface EvalThresholds {
  readonly pass_k: number;
  /** Micro-units of the ledger's currency per task run, mean over all runs. */
  readonly max_cost_micro_per_task?: number;
  readonly max_rounds_per_task?: number;
}

export interface AgentTaskLimits {
  /** Micro-units of the ledger's currency per UTC day (`DATA-12`). */
  readonly model_budget_per_day_micro: number;
  readonly max_rounds: number;
  readonly wall_clock_seconds: number;
}

/**
 * A file in the app's repository; its hash is sha-256 of `canonicalJson`
 * (`canonical.ts`), hex, registered with the kernel at deploy.
 */
export interface AgentDefinition {
  /** Stable across versions, `[a-z][a-z0-9_]*`. */
  readonly name: string;
  readonly version: string;
  readonly app: string;
  readonly purpose: string;
  readonly instructions: string;
  readonly model_policy: { readonly model: string; readonly max_output_tokens: number };
  /** Qualified `<app>.<capability>` names (`CAP-` cross-app form). */
  readonly offered_capabilities: readonly string[];
  readonly trigger_kinds: readonly TriggerKind[];
  readonly authority_modes: readonly AuthorityMode[];
  readonly read_set: DeclaredReadSet;
  readonly limits: AgentTaskLimits;
  /**
   * Paths of committed eval case files, relative to the app's package root;
   * the eval runner measures them (`WF-27`).
   */
  readonly evals: readonly string[];
  /** Absent, the eval runner applies `pass_k: 0.8` and no cost or rounds bound; canonical JSON drops it, so older hashes hold. */
  readonly eval_thresholds?: EvalThresholds;
  /** Absent, the agent has no timers; non-empty, `trigger_kinds` includes `timer`. */
  readonly timers?: readonly AgentTimerDeclaration[];
  /**
   * What the agent reaches in its own account (`AUTHZ-15c`): qualified names,
   * a subset of `offered_capabilities`, each reaching only records whose
   * owner relation (`CAP-19`) names the agent. Absent, it runs no own-account task.
   */
  readonly own_account_capabilities?: readonly string[];
  /**
   * The widest execution profile it accepts (`SEC-31b`): no task of it starts
   * under a harness whose profile exceeds this one (`profileWithin`).
   */
  readonly execution_profile: ExecutionProfile;
}

/** A cloud agent's lifecycle; pause is a separate flag (`paused_at`). */
export type CloudAgentLifecycle = "draft" | "active" | "retired";

/**
 * One capability entry a mandated envelope covers, as introspection returns
 * it (`IDN-14c`): the entry's typed bounds, its recorded targets, the data
 * slots the mandate releases and the mitigation acts it authorises.
 */
export interface CoveredEntry {
  /** Qualified `<app>.<capability>`. */
  readonly capability: string;
  /** Valid against the capability's `mandate_policy.bounds`. */
  readonly bounds: Readonly<Record<string, unknown>>;
  readonly targets: readonly { readonly resource_type: string; readonly id: string; readonly snapshot_sha256: string }[];
  readonly slots: readonly { readonly resource_type: string; readonly field: string }[];
  /** Qualified names of the cleanup acts it authorises (`CAP-31c`). */
  readonly mitigation: readonly string[];
}

/** A mandate's states (`IDN-15`); an active one past `not_after` reads `expired`. */
export type MandateState = "draft" | "active" | "revoked" | "replaced" | "expired";

/** The mandate a mandated envelope stands on, as introspection reads it now. */
export interface EnvelopeMandate {
  /** The mandate the envelope was opened on. */
  readonly id: string;
  readonly state: MandateState;
  /** Seconds since the epoch: before it, admission answers `503`. */
  readonly not_before: number;
  /** Seconds since the epoch: at or past it the mandate stands at no reader, whatever its state reads (`IDN-15`). */
  readonly not_after: number;
  /**
   * When the mandate was replaced: the signed replacement at its chain's head
   * and its entries. The envelope stands under it only while every entry
   * compares `narrower` or `equal` (`CAP-31b`).
   */
  readonly replacement?: { readonly id: string; readonly state: MandateState; readonly entries: readonly CoveredEntry[] };
}

/** The kernel's answer for one envelope, read fresh on every call, never cached. */
export interface EnvelopeIntrospection {
  /** False when expired, revoked, the agent retired, its mandate ended or not yet begun, or unknown. */
  readonly active: boolean;
  readonly envelope_id: string;
  readonly agent_sub: string;
  readonly mode: AuthorityMode;
  /** The same value as `authority_id`, which readers prefer. */
  readonly request_id: string;
  /** The same value as `accountable_sub`, which readers prefer. */
  readonly requester_sub: string;
  /**
   * What founds the envelope (`IDN-14`): the request id on request, the
   * mandate id when mandated, the agent's own subject in own account. Absent
   * from a kernel that predates the modes; read `authorityIdOf`.
   */
  readonly authority_id?: string;
  /** The accountable person: the requester, the grantor, or the agent's sponsor in own account. */
  readonly accountable_sub?: string;
  /** The cloud agent's sponsor (`IDN-13`): the task row keeps it for the live view's outline. Absent from a kernel that predates it. */
  readonly sponsor_sub?: string;
  /** The cloud agent's maintainer, when it has one. */
  readonly maintainer_sub?: string;
  /** The accountable person's roles now; `requester_roles` repeats them. */
  readonly accountable_roles?: readonly string[];
  /** Mandated: the entries the envelope covers (`IDN-14c`). */
  readonly entries?: readonly CoveredEntry[];
  /** Mandated: the mandate's state and any replacement (`CAP-30`, `CAP-31b`). */
  readonly mandate?: EnvelopeMandate;
  /**
   * A mitigation envelope (`CAP-31c`): the mandated act it cleans up after, the
   * mitigation acts its mandate granted, and the act's original target. It
   * stands through a pause and its mandate's end; nothing outside it is admitted.
   */
  readonly mitigation?: EnvelopeMitigation;
  readonly tenant: string;
  /** Qualified `<app>.<capability>` names. */
  readonly capabilities: readonly string[];
  readonly read_set: DeclaredReadSet;
  /** Seconds since the epoch. */
  readonly exp: number;
  readonly paused: boolean;
  /** The requester's roles now, read at introspection. */
  readonly requester_roles: readonly string[];
  /**
   * The roles the request relied on, snapshotted when the request record was
   * created. The requester is demoted when any of them is missing from
   * `requester_roles`; the live check then refuses or holds.
   */
  readonly required_roles: readonly string[];
}

/** What a mitigation envelope is limited to (`CAP-31c`). */
export interface EnvelopeMitigation {
  /** The mandated act's ledger reservation, which records the mitigation authority. */
  readonly reservation_id: string;
  /** Qualified `<app>.<capability>` names: the entry's mitigation acts. */
  readonly capabilities: readonly string[];
  /** The act's original target; absent, the act named none. */
  readonly target?: { readonly resource_type: string; readonly id: string };
}

/** The founding record's id: `authority_id`, else the slice-1 `request_id`. */
export function authorityIdOf(envelope: Pick<EnvelopeIntrospection, "authority_id" | "request_id">): string {
  return envelope.authority_id ?? envelope.request_id;
}

/** The accountable person: `accountable_sub`, else the slice-1 `requester_sub`. */
export function accountableSubOf(envelope: Pick<EnvelopeIntrospection, "accountable_sub" | "requester_sub">): string {
  return envelope.accountable_sub ?? envelope.requester_sub;
}

/** The accountable person's roles now: `accountable_roles`, else the slice-1 `requester_roles`. */
export function accountableRolesOf(envelope: Pick<EnvelopeIntrospection, "accountable_roles" | "requester_roles">): readonly string[] {
  return envelope.accountable_roles ?? envelope.requester_roles;
}

/**
 * Whom an act of the envelope acts for (`AUD-06f`): the accountable person on
 * request and mandated, the cloud agent itself in own account.
 */
export function actingForOf(envelope: Pick<EnvelopeIntrospection, "mode" | "agent_sub" | "accountable_sub" | "requester_sub">): string {
  return envelope.mode === "own_account" ? envelope.agent_sub : accountableSubOf(envelope);
}

/** How one entry's bounds compare with another's (`CAP-31`): a replacement keeps a running envelope only when narrower or equal. */
export type BoundsComparison = "narrower" | "equal" | "wider" | "incomparable";

/** Which way a money movement goes (`CAP-34`): a bucket's direction, so a mandate's caps per direction are separate buckets (`CAP-18c`). */
export type MoneyDirection = "out" | "in" | "refund";

/**
 * One money movement as the ledger books it (`CAP-18c`), in integer minor
 * units of its ISO 4217 currency (`DATA-12`); the ledger reserves minor units
 * times 1,000,000 micro-units. `out` reserves the amount plus its adapter's
 * fee ceiling, `fixed_minor + ceil(amount_minor * basis_points / 10000)`;
 * `in` the amount and a count; `refund` the amount, never above the payment's
 * refundable remainder.
 */
export interface MoneyReserve {
  readonly direction: MoneyDirection;
  readonly currency: string;
  /** The amount alone, read from the payable record (`CAP-34a`). */
  readonly amount_minor: number;
  /** `out` only: the adapter's declared fee ceiling for the rail and currency (`CONN-22`). */
  readonly fee_ceiling?: { readonly fixed_minor: number; readonly basis_points: number };
  /** `refund` only: the payment's refundable remainder, read under its row lock (`CAP-34d`). */
  readonly refundable_minor?: number;
  /**
   * `refund` only: a mitigation refund under a mitigation envelope
   * (`CAP-31c`). It reserves past its mandate's end, the cumulative caps and
   * the remainder still holding.
   */
  readonly mitigation?: boolean;
  /**
   * The grantor confirmed this act above its entry's per-act cap (`CAP-30c`,
   * `CAP-34c`): the per-act cap is waived, and every cumulative cap holds.
   */
  readonly confirmed?: true;
}

/** What one mandated act reserves at the ledger (`CAP-18b`): its amounts per currency, its count and its exposure. */
export interface MandateReservation {
  /** Empty with `money`: the ledger derives the act's one amount from it. */
  readonly amounts: readonly { readonly currency: string; readonly amount_micro: number }[];
  readonly count: number;
  /** The resulting rate times the mandate's remaining days, plus the declared overshoot. */
  readonly exposure_micro: number;
  /** A money capability's movement (`CAP-34`): booked in its direction's buckets. */
  readonly money?: MoneyReserve;
}

/** An evaluator's answer for one act against its entry's bounds. */
export type MandateEvaluation =
  | { readonly within: true; readonly reserve: MandateReservation }
  | { readonly within: false; readonly reason: string };

/**
 * What an evaluator reads: the invocation's own unit (`db`, under the
 * pipeline's visibility session), so it reads authoritative state at the
 * version the handler then writes against (`CAP-22`).
 */
export interface MandateRead {
  readonly db: unknown;
  readonly now: Date;
  readonly agent_sub: string;
  /** The grantor. */
  readonly accountable_sub: string;
  /** The act's business operation id (`CAP-31a`), the one its staged act and reservation carry; absent outside the pipeline. */
  readonly operation_id?: string;
}

/**
 * A mandatable capability's policy (`CAP-31`): only a capability declaring
 * one, with `idempotency: "key"`, runs mandated. `bounds` is the JSON Schema
 * the definition registers (`mandate_bounds`) and mandate entries pin;
 * `evaluate` judges one act against its entry, deterministically; `compare`
 * orders two entries' bounds.
 */
export interface MandatePolicy<I = unknown> {
  readonly bounds: Readonly<Record<string, unknown>>;
  evaluate(input: I, entry: CoveredEntry, read: MandateRead): MandateEvaluation | Promise<MandateEvaluation>;
  compare(old: Readonly<Record<string, unknown>>, next: Readonly<Record<string, unknown>>): BoundsComparison;
}

/**
 * An own-account act that staged an effect or a notification (`SEC-21f`):
 * `403 out_of_scope`, the act rolled back. The agent task hands off rather
 * than asks again, since no wording makes its own account reach outward.
 */
export class OwnAccountOutwardRefused extends Forbidden {
  constructor(readonly what: "effect" | "notification") {
    super("out_of_scope", "An own-account act sends nothing outward: it staged an effect or a notification, and nothing it did was kept.");
    this.name = "OwnAccountOutwardRefused";
  }
}

/** Thrown by a port client when the kernel cannot be reached or answers 5xx; callers fail closed. */
export class KernelUnreachable extends Error {
  constructor(readonly port: "envelope" | "model_spend" | "inbox" | "token" | "model_credential", cause?: unknown) {
    super(`The kernel's ${port} endpoint cannot be reached.`, { cause });
    this.name = "KernelUnreachable";
  }
}

/** Why an app ends an envelope: a person's take-over, a revocation, or a replacement wider than it (`CAP-31b`). */
export type EnvelopeRevokeReason = "take_over" | "revoked" | "replaced_wider";

export interface EnvelopePort {
  /** Throws `KernelUnreachable`; an unknown id answers `active: false`. */
  introspect(args: { envelope_id: string; correlation_id: string }): Promise<EnvelopeIntrospection>;
  /** Ends the envelope now (human take-over, revocation, a replacement wider than it). Idempotent. */
  revoke(args: { envelope_id: string; reason: EnvelopeRevokeReason; correlation_id: string }): Promise<void>;
  /**
   * `open_worker_envelope` (`IDN-14e`): a worker task's envelope, narrowed
   * from its orchestrator's. Absent, an app starts no worker task.
   */
  openWorker?(args: WorkerEnvelopeRequest): Promise<WorkerEnvelope>;
}

/** On a capability descriptor whose handler calls a model for an agent principal (`CAP-18`). */
export interface ModelRoundDeclaration {
  /** ISO 4217; the ledger's buckets are per currency. Only reported spend in it settles the round. */
  readonly currency: string;
  /** The round's deadline is admission plus this; recovery releases one hour after it. */
  readonly round_timeout_seconds: number;
  readonly max_output_tokens: number;
  readonly input_price_micro_per_token: number;
  readonly output_price_micro_per_token: number;
  /** Bounds input tokens as characters / ratio when no token count is known. */
  readonly chars_per_token: number;
}

/** The round's ceiling: max output tokens × output price + input tokens × input price. */
export function modelRoundCeilingMicro(round: ModelRoundDeclaration, input: { tokens?: number; chars: number }): number {
  const inputTokens = input.tokens ?? Math.ceil(input.chars / round.chars_per_token);
  return round.max_output_tokens * round.output_price_micro_per_token + inputTokens * round.input_price_micro_per_token;
}

export type ReserveVerdict =
  | { readonly ok: true; readonly reservation_id: string }
  | { readonly ok: false; readonly reason: "budget_exhausted"; readonly retry_after_seconds: number };

/**
 * The kernel ledger for agent-task buckets. Reserve is atomic across every
 * applicable bucket and idempotent on `operation_id`; settle and release are
 * idempotent on `reservation_id`. Every method throws `KernelUnreachable`.
 */
export interface ModelSpendLedger {
  reserve(args: {
    /** A business operation id: stable across retries and recovery. */
    operation_id: string;
    agent_sub: string;
    envelope_id: string;
    app: string;
    amount_micro: number;
    currency: string;
    /** After this plus the recovery window, an unsettled reservation is released. */
    round_deadline: Date;
    correlation_id: string;
    /** A worker's orchestrator task: the round also books that task's bucket (`CAP-18b`). */
    parent_task_id?: string;
    /** The agent task the round spends for, so spend reads per task. */
    task_id?: string;
  }): Promise<ReserveVerdict>;
  settle(args: { reservation_id: string; amount_micro: number; correlation_id: string }): Promise<void>;
  release(args: { reservation_id: string; correlation_id: string }): Promise<void>;
}

/** Who sets a budget the agent ledger books beside a mandate's own caps (`set_agent_budget`). */
export type AgentBudgetKind = "grantor" | "organisation";

/** The ledger's currency for a count-only bucket: ISO 4217's "no currency". */
export const AGENT_LEDGER_COUNT_CURRENCY = "XXX";

/** The fixed calendar windows a ledger bucket counts over; a mandate's life is the fourth, keyed on its chain. */
export type AgentLedgerCalendarWindow = "utc_day" | "iso_week" | "utc_month";
export type AgentLedgerWindow = AgentLedgerCalendarWindow | "mandate_life";

/** The kinds of budget `set_agent_budget` writes. */
export const AGENT_BUDGET_KINDS: readonly AgentBudgetKind[] = ["grantor", "organisation"];

/** The windows a grantor or organisation budget counts over. */
export const AGENT_BUDGET_WINDOWS: readonly AgentLedgerCalendarWindow[] = ["utc_day", "iso_week", "utc_month"];

/**
 * The calendar window holding `at`: its first day (`YYYY-MM-DD`, UTC) and
 * the instant it ends. An ISO week starts on Monday.
 */
export function agentLedgerWindow(window: AgentLedgerCalendarWindow, at: Date): { start: string; end: Date } {
  const y = at.getUTCFullYear();
  const m = at.getUTCMonth();
  const d = at.getUTCDate();
  let start: number;
  let end: number;
  if (window === "utc_day") {
    start = Date.UTC(y, m, d);
    end = Date.UTC(y, m, d + 1);
  } else if (window === "iso_week") {
    const fromMonday = (at.getUTCDay() + 6) % 7;
    start = Date.UTC(y, m, d - fromMonday);
    end = Date.UTC(y, m, d - fromMonday + 7);
  } else {
    start = Date.UTC(y, m, 1);
    end = Date.UTC(y, m + 1, 1);
  }
  return { start: new Date(start).toISOString().slice(0, 10), end: new Date(end) };
}

/** What one reservation of any kind carries (`CAP-18b`). */
interface AgentReserveCommon {
  /** The business operation (`CAP-31a`): stable across retries, recovery and mandate replacement. */
  operation_id: string;
  agent_sub: string;
  envelope_id: string;
  app: string;
  correlation_id: string;
  /** A worker's orchestrator task: the reservation also books that task's bucket. */
  parent_task_id?: string;
  /** The agent task the reservation spends for; the ledger records it so spend reads per task (`CAP-18b`). */
  task_id?: string;
}

/** A model round (`CAP-18a`), as slice 1 ships it: the cloud agent's UTC-day bucket. */
export interface ModelRoundReserve extends AgentReserveCommon {
  kind?: "model_round";
  amount_micro: number;
  currency: string;
  /** After this plus the recovery window, an unsettled reservation is released. */
  round_deadline: Date;
}

/** An agent sandbox run at its declared compute ceiling: a count of runs, plus optional micro-units in `currency`. */
export interface SandboxReserve extends AgentReserveCommon {
  kind: "sandbox";
  ceiling_count: number;
  ceiling_micro?: number;
  /** Required with `ceiling_micro`. */
  currency?: string;
  wall_clock_deadline: Date;
}

/** The mitigation authority a mandate grants an act: cleanup capabilities on its one target. */
export interface AgentMitigation {
  /** Qualified `<app>.<capability>` names, from the mandate entry's `mitigation`. */
  capabilities: readonly string[];
  target?: { resource_type: string; id: string };
}

/** A mandated act at what its capability's `mandate_policy` returned (`CAP-31`). */
export interface ActReserve extends AgentReserveCommon {
  kind: "act";
  mandate_id: string;
  /**
   * The act's capability, `<app>.<capability>`: the mandate entry whose
   * per-act cap, caps and frequency it books. The kernel requires it; a
   * stand-in whose mandate carries entries refuses an act naming none.
   */
  capability?: string;
  /** Hex SHA-256 of the act's payload: the same operation id with another hash is `409 conflict`. */
  payload_hash: string;
  /** Micro-units per currency (`DATA-12`), one entry per currency. */
  amounts: readonly { currency: string; amount_micro: number }[];
  count: number;
  /** In the currency of the act's amounts; held against the mandate's exposure caps. */
  exposure_micro: number;
  effect_deadline: Date;
  mitigation?: AgentMitigation;
  /** A money movement (`CAP-18c`): `amounts` is then empty, and the act books its direction's buckets. */
  money?: MoneyReserve;
}

export type AgentReserveInput = ModelRoundReserve | SandboxReserve | ActReserve;

/**
 * The full agent ledger (`CAP-18b`): one reserve for every kind, booking each
 * bucket it touches (cloud agent, mandate by chain, grantor, organisation,
 * task) at once or none. A settle may report per-currency amounts and a
 * count; a release marked `indeterminate` keeps the hold, which recovery never
 * frees, until a reconcile outcome settles or releases it (`DATA-14`).
 */
export interface AgentLedger extends ModelSpendLedger {
  reserve(input: AgentReserveInput): Promise<ReserveVerdict>;
  settle(args: {
    reservation_id: string;
    /** In the reservation's currency; absent with `amounts` absent, the reserved amounts settle. */
    amount_micro?: number;
    amounts?: readonly { currency: string; amount_micro: number }[];
    /** Absent, the reserved count settles. */
    count?: number;
    /**
     * A money act's final outcome as the vendor reports it, in minor units
     * (`CAP-18c`): it settles to this total; one in another currency than
     * the reservation's is refused. Not with `amount_micro` or `amounts`.
     */
    vendor_total?: { currency: string; amount_minor: number };
    correlation_id: string;
  }): Promise<void>;
  release(args: { reservation_id: string; correlation_id: string; indeterminate?: boolean }): Promise<void>;
}

/**
 * `mandate_review` and `mandate_digest` are the kernel's own items for a
 * mandate's grantor (`IDN-15`); `reconcile_unresolved` is an effect the
 * reconciliation drain could not settle inside its window.
 * `undelivered_message` and `unmatched_inbound` point at an app's contact
 * message or inbound row by id and carry no address or body (`CNT-06`,
 * `CNT-08`). `payment_outcome_overdue` is a money effect whose outcome is
 * still unknown past its rail's window, for the grantor (`CONN-22`).
 */
export type InboxItemKind =
  | "staged_act"
  | "handoff"
  | "question"
  | "held_effect"
  | "mandate_review"
  | "mandate_digest"
  | "reconcile_unresolved"
  | "undelivered_message"
  | "unmatched_inbound"
  | "payment_outcome_overdue";

/** What an agent task hands a person when it stops. */
export interface HandoffRecord {
  readonly ask: string;
  readonly collected: string;
  readonly found: string;
  readonly why_stopped: string;
  readonly recommended_step: string;
}

/** The kernel holds a pointer; the staged act stays the app's record. */
export interface InboxItemPost {
  readonly kind: InboxItemKind;
  readonly app: string;
  /** The app's id for the staged act, held effect, handoff or question. */
  readonly ref_id: string;
  /** Hex sha-256 of the staged act's canonical payload; required for `staged_act`. */
  readonly payload_hash?: string;
  /** The change as the person sees it: plain text, rendered by the kernel page as text. */
  readonly rendered: string;
  readonly recipient_sub: string;
  readonly deadline: Date;
  /** For `staged_act`: what the person receives if it lapses. */
  readonly handoff?: HandoffRecord;
  /**
   * For `staged_act`: the cloud agent and the requester, so the kernel can refuse them as confirmers.
   * On any other agent item, `agent_sub` routes it to the agent's sponsor when the recipient is gone.
   */
  readonly agent_sub?: string;
  readonly requester_sub?: string;
  /** For `staged_act`: the capability whose descriptor names the confirmer role, four-eyes and `on_confirm`. */
  readonly capability?: string;
  readonly correlation_id: string;
  /**
   * The agent task's path, which names the recipient (`CAP-30f`): absent, on
   * request or mandated, `recipient_sub` (the requester or grantor) while the
   * kernel holds them, else the sponsor; own account or mitigation, the
   * sponsor, else a kernel admin.
   */
  readonly path?: HandoffPath;
}

/** The paths a handoff follows (`CAP-30f`): an agent task's authority mode, or a mitigation act. */
export type HandoffPath = AuthorityMode | "mitigation";

export interface InboxPort {
  /** Idempotent on (app, kind, ref_id). Throws `KernelUnreachable`. */
  post(item: InboxItemPost): Promise<{ inbox_item_id: string }>;
}

/** On a capability descriptor whose writes an agent stages for confirmation. */
export interface ConfirmationDeclaration {
  /** The role a confirmer holds. */
  readonly confirmer_role: string;
  /** A confirmer other than the requester must confirm. */
  readonly four_eyes: boolean;
  /** The app capability the kernel invokes with `ConfirmationOutcome`. */
  readonly on_confirm: string;
}

export interface ConfirmationOutcome {
  readonly staged_act_id: string;
  readonly outcome: "confirmed" | "refused" | "lapsed";
  readonly confirmer_sub?: string;
  readonly payload_hash: string;
}

/** The dispatch helper's verdict before an effect leaves (`dispatch.ts`). */
export type DispatchVerdict =
  | { readonly kind: "pass" }
  | { readonly kind: "hold"; readonly reason: "requester_demoted" | "agent_paused" | "envelope_inactive" | "kernel_unreachable" };

/**
 * A token for one act of an agent task (`IDN-07`, `IDN-09`, `IDN-14`): on
 * request the stored-consent exchange founded on the request record (`sub`
 * the cloud agent, `act.sub` the requester); mandated, founded on the mandate
 * (`act.sub` the grantor); in own account on the agent alone, with no `act`.
 * It carries `envelope_id`. Throws `KernelUnreachable`.
 */
export interface AgentTokenPort {
  exchange(args: {
    /** On request: the request record. */
    request_id?: string;
    /** Mandated: the mandate the envelope was opened on. */
    mandate_id?: string;
    envelope_id: string;
    agent_sub: string;
    /** The app the act calls. */
    audience: string;
    correlation_id: string;
  }): Promise<{ access_token: string; exp: number }>;
}

/** A held effect's row: what the drain needs to re-check and send it. */
export interface HeldEffect {
  readonly held_id: string;
  readonly app: string;
  readonly capability: string;
  readonly effect: { readonly provider: string; readonly target: string; readonly idempotency_key: string };
  readonly envelope_id: string;
  readonly agent_sub: string;
  readonly requester_sub: string;
  /**
   * Why it is kept: a dispatch check's hold, or `indeterminate`, an effect
   * sent whose outcome went unobserved, kept for the reconciliation drain
   * (`CONN-19`, `DATA-14`) and never for the held-effect drain.
   */
  readonly reason: Extract<DispatchVerdict, { kind: "hold" }>["reason"] | "indeterminate";
  readonly held_at: Date;
  /** Set once the held item reached the requester's inbox (one hour after `held_at`). */
  readonly inbox_posted_at?: Date;
  readonly correlation_id: string;
  /** `indeterminate`: the end of the effect's reconcile window, `held_at` plus 24 hours by default (`CONN-19`). */
  readonly reconcile_until?: Date;
  /**
   * The mandated act's ledger reservation, held until the outcome is known
   * (`DATA-14`): an `indeterminate` effect's, and a held money act's, which
   * the held-effect drain releases when the effect ends without leaving.
   */
  readonly reservation_id?: string;
}

/** The app's held effects (as-fsy.11); its drain re-runs the dispatch check, then sends or keeps holding. */
export interface HeldEffectStore {
  /** Idempotent on the effect's idempotency key. */
  hold(effect: HeldEffect): Promise<void>;
  /** Held effects due a re-check, oldest first; never an `indeterminate` one. */
  due(args: { now: Date; limit: number }): Promise<readonly HeldEffect[]>;
  markInboxPosted(args: { held_id: string; at: Date }): Promise<void>;
  resolve(args: { held_id: string; outcome: "sent" | "failed" | "indeterminate" | "abandoned"; at: Date }): Promise<void>;
  /**
   * `CONN-19`, `DATA-14`. Keeps a claimed held effect whose send went
   * unobserved for the reconciliation drain: one compare-and-set on the
   * unresolved row sets reason `indeterminate` and `reconcile_until`, and
   * releases its lease (`lease_until = at`) so `dueReconcile` claims it. The
   * row stays unresolved and keeps its `reservation_id`. Returns false when
   * no unresolved row matched.
   */
  markIndeterminate(args: { held_id: string; at: Date; reconcile_until: Date }): Promise<boolean>;
  /**
   * `CONN-19`. Claims up to `limit` unresolved `indeterminate` effects whose
   * next ask has come, oldest first, and moves their next ask `retry_seconds`
   * on, so the reconciliation drain asks each once an hour. Absent, the store
   * keeps no indeterminate effects and the drain has nothing to ask.
   */
  dueReconcile?(args: { now: Date; limit: number; retry_seconds: number }): Promise<readonly HeldEffect[]>;
}

/** The kernel side of a cloud agent's authority, wired by an app that admits agent principals. */
export interface AgentAuthorityPorts {
  readonly envelope: EnvelopePort;
  /**
   * The agent ledger (`CAP-18b`): a model round, a sandbox run and a mandated
   * act all reserve through it. A caller that needs only model spend takes it
   * as the narrower `ModelSpendLedger` it extends.
   */
  readonly ledger: AgentLedger;
  readonly inbox: InboxPort;
  readonly token: AgentTokenPort;
  /** The app's own held effects; absent, an agent's effect that the check holds fails closed. */
  readonly held_effects?: HeldEffectStore;
  /** The app's agent leases (`CAP-32`); absent, an agent task's act on a target record fails closed. */
  readonly leases?: AgentLeaseStore;
}

export type AgentTaskStatus = "pending" | "running" | "waiting" | "handed_off" | "stopped" | "completed" | "failed";

/** An agent task's record in the app database (`ARCH-21`'s agent-task worker reads and writes it). */
export interface AgentTaskStore {
  create(args: {
    task_id: string;
    agent_sub: string;
    definition_hash: string;
    mode: AuthorityMode;
    envelope_id: string;
    requester_sub: string;
    trigger_id: string;
    plan: string;
    /** The profile of the harness the task runs under (`SEC-31b`). */
    execution_profile: ExecutionProfile;
    /** The cloud agent's sponsor and maintainer when the task started: who sees its live view's outline. */
    sponsor_sub?: string | undefined;
    maintainer_sub?: string | undefined;
  }): Promise<void>;
  appendStep(args: { task_id: string; step: number; kind: "model" | "tool" | "wait" | "signal"; summary: string; at: Date }): Promise<void>;
  /** Idempotent on `operation_id`. */
  recordAct(args: { task_id: string; operation_id: string; capability: string; outcome: "done" | "staged" | "refused" | "held"; at: Date }): Promise<void>;
  recordCost(args: { task_id: string; reservation_id: string; amount_micro: number; currency: string }): Promise<void>;
  setStatus(args: { task_id: string; status: AgentTaskStatus; at: Date; handoff?: HandoffRecord }): Promise<void>;
}

/**
 * What a harness reaches while it runs an agent task (`SEC-31b`): its native
 * tools, the network hosts it calls, where a credential it holds may go, and
 * the stores it keeps task data in, each a set, and how many days it keeps
 * that data.
 */
export interface ExecutionProfile {
  readonly native_tools: readonly string[];
  readonly network: readonly string[];
  readonly credential_destinations: readonly string[];
  readonly storage: readonly string[];
  readonly retention_days: number;
}

/** The profile's four sets, in the order `profileWithin` compares them. */
export const EXECUTION_PROFILE_SETS = ["native_tools", "network", "credential_destinations", "storage"] as const;

/**
 * True when a harness's profile is inside the one a definition accepts
 * (`SEC-31b`): each of its sets a subset of the accepted set, and its
 * retention no longer in days. A task starts only when this holds.
 */
export function profileWithin(harness: ExecutionProfile, accepted: ExecutionProfile): boolean {
  for (const set of EXECUTION_PROFILE_SETS) {
    const allowed = new Set(accepted[set]);
    if (!harness[set].every((entry) => allowed.has(entry))) return false;
  }
  return harness.retention_days <= accepted.retention_days;
}

/** The most output one agent sandbox run returns, stdout, stderr and files together, in UTF-8 bytes (`SEC-31a`). */
export const AGENT_SANDBOX_OUTPUT_MAX_BYTES = 1_048_576;

/**
 * One host an agent sandbox run may reach (`SEC-31a`). A named `secret` is read
 * through the typed configuration accessor and substituted by the adapter at
 * egress towards this host only; the code never holds it.
 */
export interface AgentSandboxEgress {
  /** A hostname, lower case, no scheme or port. */
  readonly host: string;
  /** The secret's name in the typed configuration accessor, never its value. */
  readonly secret?: string;
}

/** A file handed to a run, or one it wrote. */
export interface AgentSandboxFile {
  readonly path: string;
  readonly content: string;
}

/**
 * A run's compute ceiling: what the adapter caps it at, and, with `cost_micro`,
 * what one run may cost, reserved beside its count of one (`CAP-18b`).
 */
export interface SandboxCeiling {
  readonly cpu_seconds: number;
  readonly memory_mib: number;
  /** Micro-units of `currency` (`DATA-12`); absent, a run reserves its count alone. */
  readonly cost_micro?: number;
  /** ISO 4217; required with `cost_micro`. */
  readonly currency?: string;
}

/**
 * On a capability descriptor whose handler runs code a cloud agent wrote
 * (`SEC-31a`): only such a capability reaches the `AgentSandbox` port, through
 * `ctx.sandbox`, and each run is bounded by this declaration.
 */
export interface SandboxRunDeclaration {
  readonly ceiling: SandboxCeiling;
  /** The run is stopped this many seconds after it starts. */
  readonly wall_clock_s: number;
  /** Every host it may reach, each with the one secret substituted towards it. */
  readonly egress: readonly AgentSandboxEgress[];
}

export interface AgentSandboxRun {
  readonly code: string;
  readonly files: readonly AgentSandboxFile[];
  readonly ceiling: SandboxCeiling;
  readonly wall_clock_s: number;
  readonly egress: readonly AgentSandboxEgress[];
}

/** What a run returned: content the code produced, adversarial until wrapped (`SEC-08`). */
export interface AgentSandboxResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly files: readonly AgentSandboxFile[];
  readonly exit: number;
  /** Each host the run tried to reach outside its declared egress, refused. */
  readonly egress_refusals: readonly string[];
}

/**
 * The agent sandbox (`SEC-31a`, `guides/platform-adapters.md` "Agent sandbox
 * provider"): runs code with no credentials, reaching only its declared
 * egress, the output capped at `AGENT_SANDBOX_OUTPUT_MAX_BYTES`. An adapter
 * passes the sandbox kit (`runAgentSandboxKit` in the conformance pack).
 */
export interface AgentSandbox {
  run(args: AgentSandboxRun): Promise<AgentSandboxResult>;
}

/** The typed configuration accessor's secrets, as an agent sandbox adapter reads them (`SEC-04`): `undefined` for an unknown name. */
export interface AgentSandboxSecrets {
  read(name: string): string | undefined;
}

/** What a handler asks of `ctx.sandbox`: the code and its files. The ceiling, wall clock and egress are its `sandbox_run`'s. */
export interface AgentSandboxRequest {
  readonly code: string;
  readonly files?: readonly AgentSandboxFile[];
}

/**
 * An agent sandbox run's result as a handler reads it (`SEC-08`): each field
 * the code produced is a whole `wrapExternal` wrapper, a file's path an
 * escaped attribute of its own. Only `exit` and `truncated` are the core's.
 */
export interface IngestedSandboxResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly files: readonly string[];
  readonly exit: number;
  readonly egress_refusals: readonly string[];
  /** The adapter returned more than `AGENT_SANDBOX_OUTPUT_MAX_BYTES` and the excess was cut. */
  readonly truncated: boolean;
}

/**
 * Scope and capability names wait on the director (ask list: new scope or
 * capability names), so each is a placeholder here and nowhere else, except
 * `kernel:agent_requests.create`, which the director has approved.
 */
export const AGENT_NAMES = {
  /** Kernel scopes. */
  scope_register_definition: "kernel:agent_definitions.register",
  scope_manage_agents: "kernel:cloud_agents.manage",
  scope_create_request: "kernel:agent_requests.create",
  scope_introspect_envelope: "kernel:agent_envelopes.introspect",
  /** Approved: an app opens a mandated or own-account envelope for one agent task. */
  scope_open_envelope: "kernel:agent_envelopes.open",
  scope_model_spend: "kernel:agent_ledger.reserve",
  scope_inbox_post: "kernel:inbox.post",
  scope_inbox_read: "kernel:inbox.read",
} as const;

/** What an app asks of `open_worker_envelope` (`IDN-14e`); every field it leaves out is the orchestrator's. */
export interface WorkerEnvelopeRequest {
  /** The orchestrator's envelope. */
  parent_envelope_id: string;
  /** The worker task's id, which its envelope is for. */
  task_id: string;
  /** The orchestrator's task id: its task bucket holds the allowance its workers share (`CAP-18b`). */
  orchestrator_task_id: string;
  /** Qualified `<app>.<capability>` names, a subset of the orchestrator's. */
  capabilities?: readonly string[];
  read_set?: DeclaredReadSet;
  /** Seconds since the epoch, no later than the orchestrator's expiry. */
  exp?: number;
  /** The workers' share of the orchestrator's remaining UTC-day model budget, in micro-units of `currency`. */
  allowance?: { currency: string; limit_micro: number };
  /** Mandated: entries the worker keeps, narrowed; one it leaves out keeps the orchestrator's bounds and targets. */
  entries?: readonly {
    capability: string;
    bounds?: Readonly<Record<string, unknown>> | undefined;
    targets?: readonly { resource_type: string; id: string }[] | undefined;
  }[];
  correlation_id: string;
}

/** A worker task's envelope as `open_worker_envelope` answers it. */
export interface WorkerEnvelope {
  envelope_id: string;
  parent_envelope_id: string;
  mode: AuthorityMode;
  authority_id: string;
  capabilities: readonly string[];
  read_set: DeclaredReadSet;
  /** Seconds since the epoch. */
  exp: number;
}

/** A lease's answer (`CAP-32`): held at a fence, or held by another task. */
export type AgentLeaseVerdict = { ok: true; fence: number } | { ok: false; holder_task_id: string };

/**
 * The app's `agent_leases` (`CAP-32`): one writer per target record. Every
 * acquire, a re-acquire after a wait too, increments the target's fence; a
 * release keeps the fence and ends the hold; a lease ends at its holder's
 * wall-clock limit.
 */
export interface AgentLeaseStore {
  /** Takes the lease, or takes it again, until `expires_at`; refused while another task holds an unexpired one. */
  acquire(args: { resource_type: string; resource_id: string; task_id: string; expires_at: Date; now: Date }): Promise<AgentLeaseVerdict>;
  /** Ends every lease the task holds, keeping each fence: during a wait and at the task's end. Answers how many. */
  release(args: { task_id: string; now: Date }): Promise<number>;
  /**
   * Whether the task still holds the lease at `fence`. Read on the act's own
   * transaction (`db`, the unit's handle) it locks the lease row until that
   * transaction ends, so no acquire passes the write.
   */
  checkFence(args: { resource_type: string; resource_id: string; task_id: string; fence: number; now: Date; db?: unknown }): Promise<boolean>;
}

/**
 * A second task's act on a leased target (`CAP-32`): `409 conflict`, nothing
 * of the act kept. The agent task hands off rather than writes beside the holder.
 */
export class AgentLeaseRefused extends Conflict {
  constructor(readonly resource_type: string) {
    super("agent_lease_held", "Another agent task holds the lease on this record; this task hands the work off.");
    this.name = "AgentLeaseRefused";
  }
}

/** The agent task an act runs for, as the agent runtime tells the pipeline (`CAP-32`, `CAP-18b`). */
export interface AgentTaskRef {
  readonly task_id: string;
  /** A worker task's orchestrator. */
  readonly parent_task_id?: string;
  /** The task's wall-clock limit: a lease it takes ends then. */
  readonly expires_at: Date;
  /**
   * The record the task's founding trigger names: a record change's record,
   * or a contact message's contact. A read bound to it refuses any other
   * (`read_inbound_contact_message`, `SEC-21f`).
   */
  readonly subject?: { readonly resource_type: string; readonly id: string };
}
