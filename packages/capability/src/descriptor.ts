/** The descriptor field set; `contracts/capability.md` "The descriptor" mirrors it, so change both. */

import { z } from "zod";
import type { ConfirmationDeclaration, MandatePolicy, ModelRoundDeclaration, MoneyDirection, SandboxRunDeclaration } from "./agent-ports.js";
import type { Continuation } from "./continuation.js";
import type { AuthzFacts } from "./context.js";
import type { DataClass } from "./data-class.js";
import { UPLOAD_LINK_RATE_LIMIT } from "./file-kind.js";
import type { FileIntakeFact, FileKind, PresignedLink } from "./file-kind.js";
import { SURFACES } from "./invocation-context.js";
import type { InvocationContext, Surface } from "./invocation-context.js";
import type { NotificationKind } from "./notification-kind.js";
import type { ContactKind } from "./contact-kind.js";
import type { PaymentRail } from "./payment-provider.js";

/**
 * `CAP-08`. `inference`: the app's own model runs, in the call or in an effect
 * it stages; a call that only changes state another, separately capped
 * capability later acts on owes none. `learning`: it stores text the app
 * itself derived; caller-supplied text stored as given is a plain `write`.
 * Both keep it off `mcp` (`CAP-15`).
 */
export const SIDE_EFFECTS = [
  "read",
  "write",
  "external",
  "idempotent",
  "destructive",
  "inference",
  "learning",
] as const;

export type SideEffect = (typeof SIDE_EFFECTS)[number];

/** `CAP-17`. The strictest class present wins. */
export const DEFAULT_RATE_LIMITS = {
  destructive: "10/minute",
  external: "30/minute",
  write: "120/minute",
  read: "600/minute",
} as const;

/** `CAP-17`. What search's typing-ahead calls are held to, absent a declared rate: the `read` class's. */
export const DEFAULT_TYPING_AHEAD_RATE_LIMIT: { readonly per_principal: string } = Object.freeze({
  per_principal: DEFAULT_RATE_LIMITS.read,
});

/** `CAP-17`. The limiter's name for the bucket a capability's typing-ahead calls draw on. */
export function typingAheadBucket(capability: string): string {
  return `${capability}.typing_ahead`;
}

export function defaultRateLimit(effects: readonly SideEffect[], invokesDestructive = false): RateLimit {
  if (effects.includes("destructive") || invokesDestructive) {
    return { per_principal: DEFAULT_RATE_LIMITS.destructive };
  }
  if (effects.includes("external")) return { per_principal: DEFAULT_RATE_LIMITS.external };
  if (effects.includes("write") || effects.includes("idempotent")) {
    return { per_principal: DEFAULT_RATE_LIMITS.write };
  }
  return { per_principal: DEFAULT_RATE_LIMITS.read };
}

/** `CAP-17`, `CAP-19`. The attestation check fails once `reattest_by` (`YYYY-MM-DD`) passes. */
export interface AttestedOptOut {
  readonly none: true;
  readonly reason: string;
  readonly reattest_by: string;
}

/** `CAP-19`, `AUTHZ-10`. Relations, never attributes. */
export type Visibility =
  /** `id` names the input field holding the identifier. */
  | { readonly resource: string; readonly relation: readonly string[]; readonly id: string }
  /** The repository applies `ctx.visible(resource)` inside its query. */
  | { readonly resource: string; readonly relation: readonly string[]; readonly list: true }
  | OwnerVisibility
  | AttestedOptOut;

/**
 * `AUTHZ-10`. Owner-private data: `owner` names the column holding the owning
 * principal's `sub` on the rows of `resource_type`, the relation its own row
 * stores. The single form's returned record is compared to the effective
 * principal; `list: true` reaches the repository as `ctx.visible(resource)`.
 */
export type OwnerVisibility = { readonly owner: string; readonly list?: true };

/** `AUTHZ-13`. One dedicated scope, never folded into another. */
export function visibilityBypassScope(app: string): string {
  return `${app}:visibility.bypass`;
}

export { SURFACES } from "./invocation-context.js";
export type { Surface } from "./invocation-context.js";

/**
 * `CAP-15`, `MCP-15`. Who holds the confirmation that completes the action.
 * `app`: a session-attested click on an app surface. `host`: the MCP host's
 * tool approval. `none`: the call alone completes it.
 */
export const CONFIRMATIONS = ["app", "host", "none"] as const;

export type Confirmation = (typeof CONFIRMATIONS)[number];

/** `CAP-15`. The fact that decides one surface of one capability. */
export const SURFACE_FACTS = [
  /** No fact moves it: `mcp`, `job` and `cli` are offered. */
  "default",
  /** `rest` is offered because a route is bound (`CAP-13`). */
  "rest_binding",
  /** `rest` is not offered because no route is bound. */
  "no_rest_binding",
  /** `ui` is offered only where the descriptor names it or `confirmed_by` is `app`. */
  "unnamed",
  /** `CAP-25`: an unbounded restricted destructive capability stays off `mcp`. */
  "cap_25",
  "inference",
  "learning",
  "confirmed_by_app",
  "confirmed_by_host",
] as const;

export type SurfaceFact = (typeof SURFACE_FACTS)[number];

export interface DerivedSurface {
  readonly offered: boolean;
  readonly fact: SurfaceFact;
}

/** The surfaces a caller converses or clicks through; `job` and `cli` are the kernel operator's. */
export const INTERACTIVE_SURFACES: readonly Surface[] = ["mcp", "ui", "rest"];

/** `CAP-27`. `<domain>.<resource>`; `define()` refuses what the type cannot (`crm.firm.note`). */
export type QualifiedResourceType = `${string}.${string}`;

/** `resourceTypes("crm", "firm")` is `{ firm: "crm.firm" }`. */
export function resourceTypes<const D extends string, const N extends readonly string[]>(
  domain: D,
  ...names: N
): { readonly [K in N[number] & string]: `${D}.${K}` } {
  const out = {} as { [K in N[number] & string]: `${D}.${K}` };
  for (const name of names) (out as Record<string, string>)[name] = `${domain}.${name}`;
  return Object.freeze(out);
}

/** One ranking leg as the registry records it (`CAP-14`): its name and every match reason it reports. */
export interface SearchRankingLeg {
  readonly name: string;
  readonly reasons: readonly string[];
}

/** One resource type the app's search may return, as the pipeline and the registry read it (`CAP-20`). */
export interface SearchedResourceType {
  readonly resource_type: QualifiedResourceType;
  /** The scope that admits this type's entries, and one of the scopes that admit the call. */
  readonly read_scope: string;
  readonly data_class: DataClass;
  /** The `wrapExternal` tag of a type whose cards are built from ingested external text (`SEC-08`). */
  readonly external_text?: string;
  /** The key kinds its records declare. */
  readonly key_kinds: readonly string[];
  /** The resource whose relationships govern who sees its records, where the app has activated visibility (`AUTHZ-10`). */
  readonly visibility?: { readonly resource: string };
}

/**
 * `CAP-20`. What marks a capability as the app's search. It stands where
 * `required_scope` and `visibility` stand on every other capability: a caller
 * holding any one type's `read_scope` is admitted, and each entry is admitted
 * by its own type's scope and visibility.
 */
export interface SearchDeclaration {
  readonly resource_types: readonly SearchedResourceType[];
  readonly ranking_legs: readonly SearchRankingLeg[];
  /**
   * `CAP-17`. What a typing-ahead call is held to, in a bucket apart from
   * the capability's `rate_limit`. Absent means `DEFAULT_TYPING_AHEAD_RATE_LIMIT`.
   */
  readonly typing_ahead?: { readonly rate_limit: { readonly per_principal: string } };
}

/**
 * `CAP-29`. One resource type a change read watches: a type with a read
 * capability, named with that capability's `required_scope`.
 */
export interface WatchedType {
  readonly resource_type: QualifiedResourceType;
  /** The `required_scope` of a read capability on this resource type; it admits the call. */
  readonly read_scope: string;
}

/**
 * `CAP-29`. What marks a change read (`list_changes`). It stands where
 * `required_scope` and `visibility` stand on every other capability: a caller
 * holding any watched type's read scope is admitted, and the answer names only
 * the requested types whose scope the caller holds.
 */
export interface WatchDeclaration {
  readonly types: readonly WatchedType[];
}

/** `CAP-21`. `status` must match `STATUS_BY_CODE` for a standard code (`ERR-03`). */
export interface FailureState {
  readonly code: string;
  readonly status: number;
  readonly when: string;
}

/** `CAP-21`. `Registry.assertReferencesResolve()` checks the name. */
export type Reversal =
  | { readonly capability: string }
  | { readonly none: true; readonly reason: string };

/**
 * `CAP-34`. The record a money movement is read from and keyed on: its
 * resource type, the input field carrying its id, and the record fields its
 * amount, currency and counterparty are read from (`CAP-34a`).
 */
export interface PayableRecordDeclaration {
  readonly resource_type: string;
  /** An id-typed input field: the operation id is keyed on it (`CAP-31a`). */
  readonly id_path: string;
  readonly amount_path: string;
  readonly currency_path: string;
  readonly counterparty_path: string;
}

/**
 * `CAP-34`. A capability whose effect reaches the payment port: the way the
 * money goes, its rail and its payable record. `define()` requires beside it
 * `idempotency: "key"`, `concurrency: { expected_version }`, `confirmation`
 * and `mandate_policy`, and holds its input to ids, `expected_version` and,
 * on `refund` alone, an optional positive integer `amount_minor`.
 */
export interface MoneyMovementDeclaration {
  readonly direction: MoneyDirection;
  readonly rail: PaymentRail;
  readonly payable: PayableRecordDeclaration;
}

/** `CAP-22`. `expected_version` names the input field carrying the caller's version. */
export type Concurrency =
  | { readonly expected_version: string }
  | { readonly none: true; readonly reason: string };

/** `CAP-22`. */
export const CREATE_CONCURRENCY: Concurrency = Object.freeze({
  none: true,
  reason: "a create: there is no prior version to check",
});

/** `CAP-24`. Two states; a capability that is gone is deleted (`CAP-12`). */
export const LIFECYCLE_STATES = ["active", "deprecated"] as const;

export type Lifecycle = (typeof LIFECYCLE_STATES)[number];

/** `CAP-17`. */
export type RateLimit = { readonly per_principal: string } | AttestedOptOut;

/** `CAP-18`. Counted from the provider's reported usage, never an estimate. */
export interface SpendCap {
  readonly currency: string;
  readonly per_principal_per_day: number;
}

export interface RestBinding {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly path: string;
  /** 200, 201, 202 or 204 (no output fields). Absent: `201` for a create `POST`, else `200` (`API-07`). */
  readonly success?: number;
}

/** `API-13`, `CAP-23`. Deduplicate on a caller-supplied key. */
export type Idempotency = "key";

/** One side of a change (`AUD-16`). Only the declared `fields` are read from `record`. */
export interface AuditStateSide {
  readonly record: object;
  /** `DATA-08`'s `updated_at`, or a counter. */
  readonly version?: string;
}

/** Runs inside the unit of work, before the handler. */
export interface AuditStateBeforeArgs<I extends z.ZodType> {
  readonly input: z.infer<I>;
  readonly ctx: InvocationContext;
}

/** Runs after output validation. */
export interface AuditStateAfterArgs<I extends z.ZodType, O extends z.ZodType> {
  readonly input: z.infer<I>;
  readonly output: z.infer<O>;
  readonly ctx: InvocationContext;
}

/** Nothing omits that side. */
export type AuditStateBeforeReader<I extends z.ZodType> = (
  args: AuditStateBeforeArgs<I>,
) => AuditStateSide | undefined | Promise<AuditStateSide | undefined>;

export type AuditStateAfterReader<I extends z.ZodType, O extends z.ZodType> = (
  args: AuditStateAfterArgs<I, O>,
) => AuditStateSide | undefined | Promise<AuditStateSide | undefined>;

/** `AUD-16`. Success path only; a `restricted` declaration needs `addendum`. */
export interface AuditStateDeclaration<I extends z.ZodType, O extends z.ZodType> {
  /** At least one, unique, each an own property of both sides. */
  readonly fields: readonly string[];
  readonly before?: AuditStateBeforeReader<I>;
  readonly after?: AuditStateAfterReader<I, O>;
  readonly addendum?: { readonly reason: string };
}

/**
 * `CAP-35`. What `respond` reads, keyed by provider: each sent effect's
 * `result`, validated against its provider's `effect_results` schema and
 * raw, and the `payload` the handler staged it with (`undefined` when it
 * staged none). On a replay both are read from the intent row.
 */
export type EffectResults = Readonly<
  Partial<Record<string, { readonly result: unknown; readonly payload: Readonly<Record<string, unknown>> | undefined }>>
>;

/**
 * `CAP-35`, `SEC-08a`. The tag `respond` wraps each string it returns from an
 * effect result in, with `wrapExternal(EFFECT_RESULT_TAG, text, { vocabulary:
 * [EFFECT_RESULT_TAG], attrs: { provider } })`.
 */
export const EFFECT_RESULT_TAG = "effect_result";

export interface Capability<
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> {
  /** `<verb>_<noun>`, snake_case, no app prefix (`CAP-12`). */
  name: string;
  /** Presentation only (`CAP-05`). */
  title: string;
  /** The agent tool description and CLI help line (`CAP-05`). */
  summary: string;
  /** Absent means `active` (`CAP-24`). */
  lifecycle?: Lifecycle;
  /** Deprecated capabilities only (`CAP-24`). */
  replaced_by?: string;
  /** The only authorization gate (`CAP-07`). */
  required_scope: string;
  /** Absent where every signed-in user sees it (`CAP-19`). */
  visibility?: Visibility;
  /** At least one (`CAP-08`). */
  side_effects: readonly SideEffect[];
  /**
   * Its handler can reach a `destructive` capability through `ctx.invoke`, at
   * any depth (`CAP-08`). It sets what a surface tells a host (`MCP-03`) and the
   * default rate limit (`CAP-17`); step 3 reads `side_effects` alone.
   */
  invokes_destructive?: true;
  /** `<domain>.<verb_noun>`. Absent means `<resource_type's domain>.<name>` (`CAP-09`). */
  audit_action?: string;
  /** Non-sensitive, high-frequency reads only (`CAP-09`). */
  audit?: "none";
  /** `AUD-16`. */
  audit_state?: AuditStateDeclaration<I, O>;
  /** The highest class touched, input or output (`CAP-16`). */
  data_class: DataClass;
  /** `<domain>.<resource>` (`AUD-06`, `CAP-27`). */
  resource_type: QualifiedResourceType;
  /**
   * `CAP-29`. The further types of its own domain a write changes, beyond
   * `resource_type`; its write leaves a change mark for each. Absent, one mark.
   */
  touches?: readonly QualifiedResourceType[];
  /** Read from raw input so denial and error rows name a subject (`CAP-26`, `AUD-06`). */
  resource_id_path?: string;
  /** For a create; a throw means no id, not a lost row. */
  resource_id?: (args: { input: z.infer<I>; output: z.infer<O> }) => string | undefined;
  /**
   * Absent means the side-effect default (`CAP-17`), or `UPLOAD_LINK_RATE_LIMIT`
   * where it issues an upload link or an upload ticket and is not destructive.
   */
  rate_limit?: RateLimit;
  /** The kind of stored file it touches; its `data_class` is at least the kind's (`CAP-16`, `DATA-23`). */
  file_kind?: FileKind;
  /** The presigned link it issues, for its `file_kind`; never on `mcp` (`CAP-15`(a), `SEC-29`). */
  presigned_link?: PresignedLink;
  /**
   * The upload ticket it issues, for its `file_kind`, on `mcp` alone
   * (`SEC-29`, `MCP-33`, `CAP-15`(a)); `defineFileIntake` sets it.
   */
  file_intake?: FileIntakeFact;
  /** `CAP-18`. */
  spend_cap?: SpendCap;
  /** `CAP-18`: the ceiling reserved per round when a cloud agent's call reaches a model (as-fsy.5). */
  model_round?: ModelRoundDeclaration;
  /**
   * `SEC-31a`: its handler runs code a cloud agent wrote in the agent sandbox,
   * through `ctx.sandbox`, bounded by this declaration. Absent, `ctx.sandbox`
   * refuses: no other capability reaches the `AgentSandbox` port.
   */
  sandbox_run?: SandboxRunDeclaration;
  /** A write a cloud agent stages for a confirmer instead of doing (as-fsy.6). */
  confirmation?: ConfirmationDeclaration;
  /**
   * `CAP-31`: what makes it mandatable. Absent, it never runs mandated;
   * declared, `define()` also requires `idempotency: "key"`.
   */
  mandate_policy?: MandatePolicy<z.infer<I>>;
  /**
   * `CAP-34`: its effect reaches the payment port. Absent, a dispatch to
   * `payments` throws at staging and the invocation rolls back.
   */
  money_movement?: MoneyMovementDeclaration;
  /**
   * `IDN-15`: `false` on a capability no cloud agent may reach, as itself or
   * through an app acting inside its task: whatever drafts, signs, widens,
   * extends or replaces a mandate or a grant. Never offered on `mcp`; the
   * handler refuses an agent's context (`reachedByAgent`) and conformance
   * refuses such a capability without it (`checkNotAgentReachable`).
   */
  agent_reachable?: false;
  /** Every notification kind its handler stages; absent, it stages none (`NTF-02`). */
  notifies?: readonly NotificationKind[];
  /** Every contact message kind its handler stages; absent, it stages none (`CNT-02`). */
  contact_kinds?: readonly ContactKind[];
  /** `CAP-25`. */
  max_batch?: number;
  /** `CAP-25`. */
  batch_path?: string;
  /** A create defaults to the opt-out (`CAP-22`). */
  concurrency?: Concurrency;
  /** Absent means `none` (`CAP-15`, `MCP-15`). */
  confirmed_by?: Confirmation;
  /** Absent means the set `deriveSurfaces` gives (`CAP-15`, `CAP-25`, `MCP-15`). */
  surfaces?: readonly Surface[];
  /** Why `surfaces` names `ui` or `rest` under `confirmed_by: "host"`; only beside such a list (`CAP-15`). */
  surfaces_reason?: string;
  /** A list paged by cursor, for a reason from the closed set; absent, a list pages by page number (`API-10`). */
  continuation?: Continuation;
  /** `CAP-13`. */
  rest?: RestBinding;
  /** `CAP-23`. */
  idempotency?: Idempotency;
  /** Beyond the platform's own (`CAP-21`). */
  failure_states?: readonly FailureState[];
  /** Required on `destructive` (`CAP-21`). */
  reversal?: Reversal;
  /**
   * `CAP-29`. The change read's watched types, standing where `required_scope`
   * stands: absent on every capability but `list_changes`.
   */
  watch?: WatchDeclaration;
  /** Parsed at step 4 (`CAP-06`). */
  input: I;
  /** Parsed at step 6 (`CAP-06`), and again at step 7c on `respond`'s answer (`CAP-35`). */
  output: O;
  /**
   * `CAP-35`: the schema each declared provider's effect result is validated
   * against at step 7c, as ingested external text (`DATA-14`, `SEC-08`).
   * Declared with `respond`, never alone.
   */
  effect_results?: Readonly<Record<string, z.ZodType>>;
  /**
   * `CAP-35`: the caller's answer, built after commit from `output`, the
   * handler's return as step 6 validated it, and each sent effect's validated
   * result and staged payload, keyed by provider. The results are raw vendor
   * text: whatever of one this returns is wrapped here (`SEC-08a`), as
   * `EFFECT_RESULT_TAG` names, since a caller or a model reads it next. A
   * provider whose effect was held, or not staged, is absent. Pure and
   * synchronous: no context, no database, no dispatch. Its return is parsed
   * against `output`.
   */
  respond?: (output: z.infer<O>, results: EffectResults) => z.infer<O>;
  /** Withheld by `define()`, so only the pipeline runs it (`CAP-02`, `CAP-10`). */
  handler: (input: z.infer<I>, ctx: InvocationContext) => Promise<z.infer<O>>;
}

/**
 * The app's search as `defineSearch()` hands it to the registry (`CAP-20`):
 * `search` in place of `required_scope` and `visibility`.
 */
export type SearchCapability<
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> = Omit<Capability<I, O>, "required_scope" | "visibility"> & { search: SearchDeclaration };

/**
 * The change read as `defineListChanges()` hands it to the registry (`CAP-29`):
 * `watch` in place of `required_scope` and `visibility`.
 */
export type WatchCapability<
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> = Omit<Capability<I, O>, "required_scope" | "visibility"> & { watch: WatchDeclaration };

type Defaulted = "audit_action" | "surfaces" | "rate_limit" | "failure_states" | "lifecycle" | "rest";

/** What only the app's search or its change read differs in (`CAP-07`, `CAP-29`). */
interface SearchFields {
  /** Absent on the app's search and on the change read. */
  readonly required_scope?: string;
  /** Present on the app's search alone. */
  readonly search?: SearchDeclaration;
  /** Present on the change read alone. */
  readonly watch?: WatchDeclaration;
}

export interface ResolvedDefaults {
  readonly audit_action: string;
  readonly surfaces: readonly Surface[];
  readonly rate_limit: RateLimit;
  readonly failure_states: readonly FailureState[];
  readonly lifecycle: Lifecycle;
  readonly rest?: Required<RestBinding>;
}

export type CapabilityFields<
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> = Omit<Capability<I, O>, "handler" | "required_scope"> & SearchFields;

export type ResolvedCapability<
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> = Omit<Capability<I, O>, Defaulted | "required_scope"> & ResolvedDefaults & SearchFields;

/**
 * `CAP-07`, `CAP-20`. The scopes that admit a caller, any one of which is
 * enough: `required_scope` alone, for the app's search the read scope of each
 * resource type it declares, for the change read the read scope of each type
 * it watches.
 */
export function admittingScopes(cap: SearchFields): readonly string[] {
  if (cap.search !== undefined) return cap.search.resource_types.map((type) => type.read_scope);
  if (cap.watch !== undefined) return cap.watch.types.map((type) => type.read_scope);
  return cap.required_scope === undefined ? [] : [cap.required_scope];
}

/**
 * `CAP-29`. The read scope the change read named for `resource_type`, where it
 * watches the type; the handler filters its answer by it.
 */
export function watchedScope(cap: SearchFields, resource_type: string): string | undefined {
  return cap.watch?.types.find((type) => type.resource_type === resource_type)?.read_scope;
}

/**
 * `CAP-20`. The governing resource `resource`, where a resource type of the
 * app's search declares it. Which relations admit is the type's own
 * declaration, read by the search port, so none is named here.
 */
export function searchVisibility(cap: SearchFields, resource: string): { resource: string } | undefined {
  return cap.search?.resource_types.find((type) => type.visibility?.resource === resource)?.visibility;
}

/** `CAP-20`, `DATA-21`. A resource type of the app's search is under visibility. */
export function searchDeclaresVisibility(cap: SearchFields): boolean {
  return cap.search?.resource_types.some((type) => type.visibility !== undefined) === true;
}

/** `DATA-05`, `AUD-10`. The capability changes stored state: it declares `write` or `destructive`. */
export function writes(cap: { readonly side_effects: readonly string[] }): boolean {
  return cap.side_effects.includes("write") || cap.side_effects.includes("destructive");
}

/** `DATA-21`. A visibility form other than the opt-out, on the capability or a resource type of its search. */
export function declaresVisibility(cap: Pick<CapabilityFields, "visibility"> & SearchFields): boolean {
  return (cap.visibility !== undefined && !("none" in cap.visibility)) || searchDeclaresVisibility(cap);
}

/** A runtime port a capability can need. */
export type NeededPort =
  | "handles"
  | "outbox"
  | "changeMarks"
  | "visibilitySession"
  | "relations"
  | "idempotency"
  | "limiter"
  | "budget"
  /** Wired with its `read` (`CAP-35`): only `respond` under an idempotency key needs it. */
  | "effects";

/**
 * One port a capability needs. `what` names it in the boot refusal; `refusal`
 * is the call path's log event and detail where the call path refuses it
 * itself. The limiter and ledger are typed required, so only boot checks them.
 */
export interface PortNeed {
  readonly port: NeededPort;
  readonly what: string;
  readonly refusal?: { readonly event: string; readonly detail: string };
}

/** Every need a descriptor can raise, keyed by the declaration that raises it. */
export const PORT_NEEDS = {
  visibility_session: {
    port: "visibilitySession",
    what: "a visibility session (ports.visibilitySession, DATA-21)",
    refusal: {
      event: "visibility_declared_without_visibility_session",
      detail: "This capability declares visibility and no visibility session is configured.",
    },
  },
  visibility_unit: {
    port: "handles",
    what: "a domain handle provider to carry SET LOCAL (ports.handles, DATA-21)",
    refusal: {
      event: "visibility_declared_without_unit",
      detail: "This capability declares visibility and no unit of work can carry SET LOCAL (DATA-21).",
    },
  },
  write_handles: {
    port: "handles",
    what: "a domain handle provider (ports.handles, DATA-14)",
    refusal: {
      event: "write_without_domain_handle",
      detail: "This capability writes and no domain handle provider is configured.",
    },
  },
  write_outbox: {
    port: "outbox",
    what: "an audit outbox (ports.outbox, AUD-10)",
    refusal: {
      event: "write_without_audit_outbox",
      detail: "This capability writes and no audit outbox is configured.",
    },
  },
  relations: {
    port: "relations",
    what: "a relation store (ports.relations, AUTHZ-10)",
    refusal: {
      event: "visibility_declared_without_relation_store",
      detail: "Visibility is declared but no relation store is configured.",
    },
  },
  idempotency: {
    port: "idempotency",
    what: "an idempotency store (ports.idempotency, API-13)",
    refusal: {
      event: "idempotency_declared_without_store",
      detail: "This capability declares an idempotency key and no store is configured.",
    },
  },
  limiter: { port: "limiter", what: "a rate limiter (ports.limiter, CAP-17)" },
  budget: { port: "budget", what: "a budget ledger (ports.budget, CAP-18)" },
  effects_read: {
    port: "effects",
    what: "an effects port that reads an intent's outcome (ports.effects.read, CAP-35)",
    refusal: {
      event: "respond_declared_without_effects_read",
      detail: "This capability declares respond and an idempotency key, and no effects port reads an intent's outcome (CAP-35).",
    },
  },
} as const satisfies Record<string, PortNeed>;

/**
 * The runtime ports a capability needs, computed from its descriptor. The boot
 * check and the call path both read it, so they cannot disagree. In refusal
 * order: visibility's session and unit, then a write's handles and outbox.
 */
export function portNeeds(
  cap: Pick<CapabilityFields, "side_effects" | "visibility" | "idempotency" | "rate_limit" | "spend_cap"> &
    Partial<Pick<CapabilityFields, "respond">> &
    SearchFields,
): readonly PortNeed[] {
  const needs: PortNeed[] = [];
  if (declaresVisibility(cap)) needs.push(PORT_NEEDS.visibility_session, PORT_NEEDS.visibility_unit);
  if (writes(cap)) needs.push(PORT_NEEDS.write_handles, PORT_NEEDS.write_outbox);
  if (singleResourceVisibility(cap) !== undefined) needs.push(PORT_NEEDS.relations);
  if (cap.idempotency === "key") needs.push(PORT_NEEDS.idempotency);
  // The app's search draws on a typing-ahead bucket whether or not it declares a limit (`CAP-17`).
  if ((cap.rate_limit !== undefined && "per_principal" in cap.rate_limit) || cap.search !== undefined) {
    needs.push(PORT_NEEDS.limiter);
  }
  if (cap.spend_cap !== undefined) needs.push(PORT_NEEDS.budget);
  // A same-key replay answers from the intent rows (`CAP-35`).
  if (cap.respond !== undefined && cap.idempotency === "key") needs.push(PORT_NEEDS.effects_read);
  return needs;
}

/** The fields the surface derivation reads. */
export type SurfaceFacts = Pick<
  CapabilityFields,
  "side_effects" | "data_class" | "max_batch" | "reversal" | "rest" | "confirmed_by"
>;

/** `CAP-08`: the capability is destructive, or declares that it can invoke one that is. */
export function reachesDestructive(cap: Pick<CapabilityFields, "side_effects" | "invokes_destructive">): boolean {
  return cap.side_effects.includes("destructive") || cap.invokes_destructive === true;
}

/** `CAP-25`'s subject: restricted, destructive, with neither a `max_batch` nor a reversing capability. */
export function isUnboundedRestrictedDestructive(
  cap: Pick<CapabilityFields, "side_effects" | "data_class" | "max_batch" | "reversal">,
): boolean {
  return (
    cap.data_class === "restricted" &&
    cap.side_effects.includes("destructive") &&
    cap.max_batch === undefined &&
    !(cap.reversal !== undefined && "capability" in cap.reversal)
  );
}

/**
 * `CAP-15`, `MCP-15`. Each surface, whether the declared facts offer it, and
 * the fact that decided. Surfaces differ in who holds the model and who holds
 * the confirmation:
 *
 * - no confirmation: `cli` and `job`; `mcp` unless `CAP-25`, `inference` or
 *   `learning` withholds it; `rest` when bound; `ui` only when named.
 * - `confirmed_by: "app"`: `ui`, and `rest` when bound. `mcp`, `job` and `cli`
 *   cannot supply the click.
 * - `confirmed_by: "host"`: `mcp` alone. No other surface has a host to approve.
 */
export function deriveSurfaces(cap: SurfaceFacts): Record<Surface, DerivedSurface> {
  const confirmed = cap.confirmed_by ?? "none";
  const on = (fact: SurfaceFact): DerivedSurface => ({ offered: true, fact });
  const off = (fact: SurfaceFact): DerivedSurface => ({ offered: false, fact });
  // `CAP-25`: an unbounded restricted destructive capability stays off the agent surface.
  const unboundedRestrictedDestructive = isUnboundedRestrictedDestructive(cap);
  const withheldFromMcp: SurfaceFact | undefined = unboundedRestrictedDestructive
    ? "cap_25"
    : cap.side_effects.includes("inference")
      ? "inference"
      : cap.side_effects.includes("learning")
        ? "learning"
        : undefined;
  const rest = cap.rest !== undefined ? on("rest_binding") : off("no_rest_binding");

  if (confirmed === "app") {
    const fact = "confirmed_by_app";
    return { rest, mcp: off(fact), ui: on(fact), job: off(fact), cli: off(fact) };
  }
  if (confirmed === "host") {
    const fact = "confirmed_by_host";
    return {
      rest: off(fact),
      mcp: withheldFromMcp === undefined ? on(fact) : off(withheldFromMcp),
      ui: off(fact),
      job: off(fact),
      cli: off(fact),
    };
  }
  return {
    rest,
    mcp: withheldFromMcp === undefined ? on("default") : off(withheldFromMcp),
    ui: off("unnamed"),
    job: on("default"),
    cli: on("default"),
  };
}

/** `CAP-15`. The offered half of `deriveSurfaces`. */
export function defaultSurfaces<I extends z.ZodType, O extends z.ZodType>(
  cap: CapabilityFields<I, O>,
): Surface[] {
  const derived = deriveSurfaces(cap);
  return SURFACES.filter((surface) => derived[surface].offered);
}

/**
 * `CAP-15`. The overrides an explicit list makes: `ui` or `rest` named under
 * `confirmed_by: "host"`, which `surfaces_reason` excuses. `mcp` named where
 * the table withholds it is refused, not excused; `job` or `cli` is never an
 * override, and a derived surface left out is a narrowing.
 */
export function contradictedSurfaces(
  cap: SurfaceFacts,
  named: readonly Surface[],
): { surface: Surface; fact: SurfaceFact }[] {
  const derived = deriveSurfaces(cap);
  return (["ui", "rest"] as const)
    .filter((surface) => named.includes(surface) && derived[surface].fact === "confirmed_by_host")
    .map((surface) => ({ surface, fact: derived[surface].fact }));
}

/** `CAP-22`. A create: a non-destructive write whose input names no existing resource. */
function isCreate<I extends z.ZodType, O extends z.ZodType>(cap: CapabilityFields<I, O>): boolean {
  return (
    cap.side_effects.includes("write") &&
    !cap.side_effects.includes("destructive") &&
    cap.resource_id_path === undefined
  );
}

/** `API-07`: `201` for a `POST` that is a create, else `200`. */
export function defaultSuccessStatus<I extends z.ZodType, O extends z.ZodType>(
  cap: CapabilityFields<I, O>,
): 200 | 201 {
  return cap.rest?.method === "POST" && isCreate(cap) ? 201 : 200;
}

/** The domain a `<domain>.<resource>` type names (`DATA-05`, `CAP-27`); the whole string when it has no dot. */
export function domainOf(resourceType: string): string {
  const dot = resourceType.indexOf(".");
  return dot === -1 ? resourceType : resourceType.slice(0, dot);
}

/** `CAP-09`. The declared audit action, else `<domain>.<name>`. */
export function defaultAuditAction(cap: { audit_action?: string; resource_type: string; name: string }): string {
  return cap.audit_action ?? `${domainOf(cap.resource_type)}.${cap.name}`;
}

/** Called after `assertDescriptorComplete`. */
export function resolveDefaults<I extends z.ZodType, O extends z.ZodType>(
  cap: Capability<I, O>,
): ResolvedCapability<I, O> & Pick<Capability<I, O>, "handler"> {
  const resolved: Record<string, unknown> = {
    ...cap,
    audit_action: defaultAuditAction(cap),
    surfaces: cap.surfaces ?? defaultSurfaces(cap),
    rate_limit:
      cap.rate_limit ??
      ((cap.presigned_link === "upload" || cap.file_intake !== undefined) && !reachesDestructive(cap)
        ? UPLOAD_LINK_RATE_LIMIT
        : defaultRateLimit(cap.side_effects, cap.invokes_destructive === true)),
    failure_states: cap.failure_states ?? [],
    lifecycle: cap.lifecycle ?? "active",
  };
  const search = (cap as { search?: SearchDeclaration }).search;
  if (search !== undefined) {
    resolved["search"] = { ...search, typing_ahead: { rate_limit: search.typing_ahead?.rate_limit ?? DEFAULT_TYPING_AHEAD_RATE_LIMIT } };
  }
  if (cap.rest !== undefined) {
    resolved["rest"] = {
      method: cap.rest.method,
      path: cap.rest.path,
      success: cap.rest.success ?? defaultSuccessStatus(cap),
    };
  }
  if (cap.concurrency === undefined && isCreate(cap)) resolved["concurrency"] = CREATE_CONCURRENCY;
  return resolved as unknown as ResolvedCapability<I, O> & Pick<Capability<I, O>, "handler">;
}

type ErasedHandler = (input: unknown, ctx: InvocationContext) => Promise<unknown>;

/** Module-private by design. */
const handlers = new WeakMap<object, ErasedHandler>();

/** The brand's runtime check. */
export function assertRegistered(cap: unknown): asserts cap is RegisteredCapability {
  if (typeof cap !== "object" || cap === null || !handlers.has(cap)) {
    const name =
      typeof cap === "object" && cap !== null && "name" in cap
        ? String((cap as { name?: unknown }).name)
        : "<unnamed capability>";
    throw new Error(
      `${name}: no handler is held for this descriptor. Only define() produces a RegisteredCapability.`,
    );
  }
}

/** No handler at run time (`CAP-02`); deep-frozen, since a writable field is unreviewed policy. */
export type RegisteredCapability<
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> = Readonly<ResolvedCapability<I, O>> & { readonly [registered]: true };

declare const registered: unique symbol;

/** Zod schemas are not frozen: freezing breaks their caching. */
function frozenPolicy<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof z.ZodType) return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => frozenPolicy(item))) as unknown as T;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    copy[key] = frozenPolicy(item);
  }
  return Object.freeze(copy) as T;
}

/** `Registry.define()` alone calls it. */
export function conceal<I extends z.ZodType, O extends z.ZodType>(
  cap: ResolvedCapability<I, O> & Pick<Capability<I, O>, "handler">,
): RegisteredCapability<I, O> {
  const { handler, ...rest } = cap;
  const concealed = frozenPolicy(rest) as unknown as RegisteredCapability<I, O>;
  handlers.set(concealed, handler as ErasedHandler);
  return concealed;
}

/** `pipeline.ts` step 5 is the one caller; not exported from `index.ts`. */
export function handlerOf<I extends z.ZodType, O extends z.ZodType>(
  cap: RegisteredCapability<I, O>,
): (input: z.infer<I>, ctx: InvocationContext) => Promise<z.infer<O>> {
  assertRegistered(cap);
  const handler = handlers.get(cap);
  if (handler === undefined) throw new Error(`${cap.name}: registered capability lost its handler.`);
  return handler as (input: z.infer<I>, ctx: InvocationContext) => Promise<z.infer<O>>;
}

export function isAuditOptedOut<I extends z.ZodType, O extends z.ZodType>(
  cap: CapabilityFields<I, O>,
): boolean {
  return cap.audit === "none";
}

/** Resolved at pipeline step 2. */
export function singleResourceVisibility(
  cap: Pick<CapabilityFields, "visibility">,
): { resource: string; relation: readonly string[]; id: string } | undefined {
  return cap.visibility !== undefined && "id" in cap.visibility ? cap.visibility : undefined;
}

/** Reaches the repository as a predicate on the context. */
export function listVisibility<I extends z.ZodType, O extends z.ZodType>(
  cap: CapabilityFields<I, O>,
): { resource: string; relation: readonly string[]; list: true } | undefined {
  return cap.visibility !== undefined && "relation" in cap.visibility && "list" in cap.visibility
    ? cap.visibility
    : undefined;
}

/**
 * The owner form, with the resource it governs: `resource_type`'s name after
 * its domain, as `ctx.visible(resource)` takes it.
 */
export function ownerVisibility(
  cap: Pick<CapabilityFields, "visibility" | "resource_type">,
): { owner: string; list: boolean; resource: string } | undefined {
  const visibility = cap.visibility;
  if (visibility === undefined || !("owner" in visibility)) return undefined;
  return {
    owner: visibility.owner,
    list: visibility.list === true,
    resource: cap.resource_type.slice(cap.resource_type.indexOf(".") + 1),
  };
}

/** Plus the `409 conflict` a keyed capability can raise (`CAP-21`, `API-13`). */
export function publishedFailureStates<I extends z.ZodType, O extends z.ZodType>(
  cap: CapabilityFields<I, O>,
): readonly FailureState[] {
  const declared = cap.failure_states ?? [];
  if (cap.idempotency !== "key") return declared;
  if (declared.some((f) => f.code === "conflict")) return declared;
  return [
    ...declared,
    {
      code: "conflict",
      status: 409,
      when: "the idempotency key was used for a different request, or its first request is still running",
    },
  ];
}

/**
 * `IDN-15`: whether the caller is a cloud agent or acts inside an agent's
 * task: the token's principal or effective subject is an agent, or the token
 * carries an authority envelope, as an app's derived token in an agent task
 * does. A capability declaring `agent_reachable: false` refuses such a caller.
 */
export function reachedByAgent(ctx: Pick<AuthzFacts, "principal" | "acting_for" | "envelope_id">): boolean {
  return ctx.principal.type === "agent" || ctx.acting_for.type === "agent" || ctx.envelope_id !== undefined;
}
