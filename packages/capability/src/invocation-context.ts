/** Below descriptor and pipeline so neither imports the other. */

import type { z } from "zod";
import type { AuthzFacts, PrincipalType, TokenRef } from "./context.js";
import type { MetricVisibility } from "./metric.js";
import type { AgentSandboxRequest, AgentTaskRef, DeclaredReadSet, IngestedSandboxResult } from "./agent-ports.js";

/**
 * The provider's reported cost (`CAP-18`). A string `amount` is an exact
 * decimal the pipeline hands to the ledger as written, so a figure that has no
 * exact double never becomes one. A number `amount` is finite and non-negative.
 */
export interface ReportedSpend {
  currency: string;
  amount: number | string;
}

/** Digits, then optionally a point and digits: no sign, exponent, separator, whitespace or padded zero. */
const DECIMAL_AMOUNT = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** The longest string amount: bounds what a ledger parses and what a log line carries (`OBS-09`). */
export const DECIMAL_AMOUNT_MAX_LENGTH = 40;

/** The string form of `ReportedSpend.amount` (`CAP-18`): a plain non-negative decimal of at most 40 characters. */
export function isDecimalAmount(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= DECIMAL_AMOUNT_MAX_LENGTH &&
    DECIMAL_AMOUNT.test(value)
  );
}

/** Either form of `ReportedSpend.amount` (`CAP-18`): a finite non-negative number, or `isDecimalAmount`. */
export function isReportedAmount(value: unknown): value is number | string {
  return typeof value === "number" ? Number.isFinite(value) && value >= 0 : isDecimalAmount(value);
}

const MICRO_UNITS_PER_MINOR_UNIT = 1_000_000n;

/** A plain decimal, its whole part and its fraction captured. */
const DECIMAL_PARTS = /^(0|[1-9]\d*)(?:\.(\d+))?$/;

/**
 * A reported amount in micro-units, a millionth of a minor unit (`CAP-18`,
 * `DATA-12`), or `undefined` when it is no amount. A string is exact: one
 * finer than six decimal places is `undefined`. A number is first fixed to
 * nine places, which drops float noise (`5 * 0.0003` is 1500), then rounded
 * up to a whole micro-unit, so float arithmetic never under-counts a cap.
 */
export function reportedMicroUnits(value: number | string): bigint | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0 || (Number.isInteger(value) && !Number.isSafeInteger(value))) return undefined;
    const [whole = "", fraction = ""] = value.toFixed(9).split(".");
    if (!/^\d+$/.test(whole)) return undefined;
    const up = /[1-9]/.test(fraction.slice(6)) ? 1n : 0n;
    return BigInt(whole) * MICRO_UNITS_PER_MINOR_UNIT + BigInt(fraction.slice(0, 6)) + up;
  }
  const match = isDecimalAmount(value) ? DECIMAL_PARTS.exec(value) : null;
  const fraction = (match?.[2] ?? "").replace(/0+$/, "");
  if (match === null || fraction.length > 6) return undefined;
  return BigInt(match[1] ?? "0") * MICRO_UNITS_PER_MINOR_UNIT + BigInt(fraction.padEnd(6, "0"));
}

/**
 * `DATA-14`. `provider`, `target` and `idempotency_key` are identifiers: an
 * audit row's `external` names the provider and key (`AUD-08`). The sender
 * sends under `idempotency_key` and no key of its own (`ERR-12`).
 */
export interface ExternalEffect {
  provider: string;
  target: string;
  idempotency_key: string;
  /**
   * `CAP-35`, `DATA-14`. The handler's data the sender sends and `respond`
   * reads beside the result: a plain JSON object, staged on the intent row in
   * the unit and copied as JSON at `ctx.dispatch`. Business data under the
   * domain's data class, never a token or secret, and never on an audit row,
   * a log line or the idempotency store. Absent, the sender reads its data
   * from the app's tables by `target`.
   */
  payload?: EffectPayload;
}

/** `CAP-35`. What `ExternalEffect.payload` holds: JSON values only. */
export type EffectPayload = Readonly<Record<string, unknown>>;

/**
 * `CAP-35`. The acting principal a sender sends for (`AUD-06`): its `sub` and
 * type, and at step 7b the token's `email` claim when it carries one
 * (`JWT-04`: informational, never a key or an authorization input). The
 * intent row keeps `sub` and type alone, so a drain's send has no `email`.
 * Never a token.
 */
export interface EffectPrincipal {
  readonly sub: string;
  readonly type: PrincipalType;
  readonly email?: string;
}

/** What `ctx.auditExtra` takes (`AUD-06e`): a count, a code or an identifier, never record content (`AUD-16`). */
export type AuditExtraValue = string | number | boolean | null;

/**
 * `failed` is known not to have taken effect; `indeterminate` may have,
 * unobserved; `held` was not sent because the dispatch check held it.
 */
export type EffectOutcome = "sent" | "indeterminate" | "failed" | "held";

/** `DATA-14`. Untrusted; it reaches no audit row or log line (`SEC-05`). */
export type EffectResult = Record<string, unknown>;

/** A channel, not a return value, because a throw still spends (`CAP-18`). */
export interface EffectContext {
  /** `OBS-03`. */
  readonly correlation_id: string;
  /**
   * `CAP-35`. Who the effect is sent for: at step 7b the invocation's acting
   * principal; in the held-effect drain the one its intent row keeps, else
   * the held row's agent. Absent where the store keeps no actor (the contact
   * drain).
   */
  readonly principal?: EffectPrincipal;
  reportSpend(spend: ReportedSpend): void;
}

/** A repository turns it into a `WHERE` clause. */
export interface VisibilityPredicate {
  resource: string;
  relations: readonly string[];
  /** The owner form's column (`AUTHZ-10`): a row is visible when it holds `subject`. */
  owner?: string;
  /** The effective principal. */
  subject: string;
  bypass: boolean;
}

/** `CAP-15`. Here, below the descriptor, because `InvokedBy` names one. */
export const SURFACES = ["rest", "mcp", "ui", "job", "cli"] as const;

export type Surface = (typeof SURFACES)[number];

/**
 * Who started this invocation (`CAP-28`): the surface a direct call arrived
 * through, or the capability whose handler called `ctx.invoke`. Under nesting
 * it is the immediate invoker, never the head of the chain.
 */
export type InvokedBy =
  | { readonly kind: "surface"; readonly surface: Surface }
  | { readonly kind: "capability"; readonly name: string };

/**
 * One record a learning write was made from (`DATA-25`): its resource type
 * and id, or `id: "*"` for a whole-type read the runtime could not name.
 */
export interface LineageEntry {
  readonly resource_type: string;
  readonly id: string;
}

/** Never a handler. */
export interface InvocableCapability<I extends z.ZodType, O extends z.ZodType> {
  readonly input: I;
  readonly output: O;
}

/** The principal and metadata cannot be substituted. */
export type InvokeCapability = <I extends z.ZodType, O extends z.ZodType>(
  capability: InvocableCapability<I, O>,
  input: z.input<I>,
) => Promise<z.output<O>>;

/** `AuthzFacts`, because the operator bootstrap has no token. */
export interface InvocationContext extends AuthzFacts {
  /** `AUD-06d`. */
  token: TokenRef | null;
  /** `OBS-03`. */
  readonly correlation_id: string;
  /**
   * The caller's deduplication key as step 4a claimed it (`CAP-23`,
   * `API-13`), for an external call that deduplicates on a client token
   * (`DATA-14`). Absent without `idempotency: "key"` or without a key. A
   * capability invoked through `invoke` claims a key derived from this one and
   * its own intent, so it reads that derived key here.
   */
  readonly idempotency_key: string | undefined;
  /**
   * `CAP-31a`: on a `money_movement` capability alone, its business operation
   * id, keyed on its payable record (`bop:<app>:<resource_type>:<record_id>:<direction>`,
   * a refund's with its occurrence). Its payment effect carries it as the
   * key, and its money rows as `operation_id`; the ledger books it once.
   */
  readonly money_operation_id?: string;
  /**
   * The immediate invoker (`CAP-28`). The pipeline sets it and nothing a
   * caller passes reaches it: `kind: "capability"` exists only on an
   * invocation `ctx.invoke` started, so a direct call cannot claim one.
   */
  readonly invoked_by: InvokedBy;
  /** The agent task the caller's act runs for, when the agent runtime started it (`CAP-32`, `IDN-14e`). */
  readonly agent_task?: AgentTaskRef;
  /**
   * The agent task's read set, as the runtime recorded it, for a learning
   * write's lineage (`DATA-25`, `CAP-08`). Set from the invoke option on the
   * agent act surface, and inherited by a call nested in it, never from input;
   * empty and frozen everywhere else.
   */
  readonly lineage: readonly LineageEntry[];
  /**
   * The admitted cloud agent's envelope read set (`IDN-14`, `CAP-30e`), which
   * bounds the resource types and classes its call may read beyond the
   * capability's own: search narrows its card types by it. Absent for any
   * caller that is not an admitted agent.
   */
  readonly agent_read_set?: DeclaredReadSet;
  /** The complete pipeline (`CAP-02`); the callee's `invoked_by` names this capability (`CAP-28`). */
  invoke: InvokeCapability;
  reportSpend(spend: ReportedSpend): void;
  /**
   * Adds one entry to `extra` on this invocation's own audit row (`AUD-06e`),
   * whatever result the row then carries. `key` is `<domain>.<key>` under this
   * capability's domain (`CAP-27`); a later call with the same key replaces
   * its value. A string value is an identifier or a code, never text the app
   * received (`SEC-08`). Callable only while the handler runs. Throws on a key
   * or value outside `AUD-06e`'s bounds. Under `audit: "none"` the entries are
   * written only if a row is (`AUD-05`). Not told apart: an identifier the app
   * generated from an opaque token with no secret shape, and a count from a
   * number that encodes something else.
   */
  auditExtra(key: string, value: AuditExtraValue): void;
  /**
   * Records that an outcome inside this call was not observed (`AUD-17`): the
   * row reads `indeterminate` and names `external`, the call to ask about and
   * the key it was sent under, recorded as sent in `API-13`'s grammar
   * (`AUD-08`, `ERR-12`). One-way: nothing clears it, and the first call's
   * `external` stands. The handler's return still
   * reaches the caller; if the invocation then fails, the caller receives
   * `Indeterminate` naming that `external`. For a call `DATA-14` allows inside
   * the unit; an irreversible one goes through `dispatch`. Callable only while
   * the handler runs.
   */
  markIndeterminate(external: Pick<ExternalEffect, "provider" | "idempotency_key">): void;
  /**
   * Names records this erasure path erased beyond the one its input names
   * (`resource_id_path`), each `{ resource_type, id }` by id (`DATA-20a`).
   * After the handler returns, the pipeline hands every erased record, the
   * input's and these, to each derived erasure that reaches the path's
   * resource type, so what was made from them goes too. A path that erases
   * several records, such as a person's whole data, names them here.
   * Callable only while the handler runs, on a `destructive` capability.
   */
  markErased(records: readonly LineageEntry[]): void;
  /**
   * Declares that this run owes no search write (`CAP-20`, `DATA-01`): it
   * changes nothing a card, a shared key or a chunk is rendered from, or its
   * record is written by a capability it reaches through `ctx.invoke`. The
   * pipeline refuses a write on a searchable resource type whose handler
   * returns with neither a search write on its own unit nor this call
   * (`capability.md` "The pipeline", step 5). A search write a capability
   * reached through `ctx.invoke` makes is on that capability's unit and never
   * counts for this one. `reason` is a code from a closed set, recorded on
   * this invocation's audit row as the `extra` entry
   * `<domain>.search_write_not_owed` (`AUD-06e`), and the source check reads
   * the call as the capability's `notOwed` declaration. That entry is one of
   * the sixteen a row holds, and `auditExtra` does not take its key. Callable
   * only while the handler runs. Throws on a reason outside `AUD-06e`'s
   * bounds, and on a row whose sixteen keys `auditExtra` has used.
   */
  searchWriteNotOwed(reason: string): void;
  visible(resource: string): VisibilityPredicate | undefined;
  /**
   * Whose records this invocation may count (`AUTHZ-13`, `CAP-19`): `"asker"`
   * when the capability declares a form of visibility, never the attested
   * opt-out, and the caller lacks the visibility bypass, else `"all"`. The pipeline sets it and nothing writes
   * it; `metricResult` reads it into a metric's `visibility`.
   */
  readonly counted: MetricVisibility;
  /** Role-bound, invocation-scoped (`DATA-05`). */
  readonly db: unknown;
  /**
   * Throws when no effects port or unit is wired. In an own-account agent
   * task it throws `403 out_of_scope`: that mode dispatches nothing outward
   * (`SEC-21f`), and the invocation rolls back.
   */
  dispatch(effect: ExternalEffect): Promise<void>;
  /**
   * Runs code a cloud agent wrote in the agent sandbox (`SEC-31a`), bounded
   * by the capability's `sandbox_run`; throws on a capability declaring none,
   * so no other path reaches the `AgentSandbox` port. An agent's run reserves
   * kind `sandbox` at the declared ceiling first (`CAP-18b`). Every field the
   * code produced comes back wrapped as ingested external text (`SEC-08`).
   * Callable only while the handler runs.
   */
  sandbox(request: AgentSandboxRequest): Promise<IngestedSandboxResult>;
  /**
   * A mandated act's standing (`AUTHZ-15b`, `CAP-31`): set only when a cloud
   * agent acts under a mandate, after the capability's `mandate_policy`
   * judged the act. `within` is true inside the entry's bounds, where the act
   * runs without confirmation; false only for a capability declaring
   * `confirmation`, whose handler then stages it for the grantor.
   *
   * `not_after` is when the mandate ends: an act that opens something with an
   * expiry, a payment link among them, ends it by then (`CONN-22`).
   * `reservation_id` is the act's ledger reservation when it was reserved: a
   * money act's watch holds it until its outcome settles it (`CONN-22d`).
   */
  readonly mandate?: { readonly mandate_id: string; readonly within: boolean; readonly not_after?: Date; readonly reservation_id?: string };
}
