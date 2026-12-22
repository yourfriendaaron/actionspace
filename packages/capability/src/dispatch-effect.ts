// SECURITY: sends an effect staged by a committed capability and keeps one whose outcome went unobserved, with its reservation, `contracts/security.md` "Security-sensitive paths".
/**
 * The one effect send (`DATA-14`, `CONN-19`, `ERR-12`): step 7b
 * (`pipeline.ts`) and the held-effect drain (`held-effect-drain.ts`) both send
 * through `dispatchEffect`. It sends the effect through `EffectsPort.send`,
 * classifies the outcome (`sent`, `failed`, or `indeterminate` when the send
 * throws an `Indeterminate`, directly or as a cause), and on `indeterminate`
 * keeps the effect for the reconciliation drain before it records the outcome
 * on the intent row:
 *
 * - `hold`, step 7b: a new held row with reason `indeterminate`, its reconcile
 *   window and the mandated act's reservation (`holdIndeterminate`);
 * - `mark`, the held-effect drain: the claimed held row itself becomes
 *   `indeterminate` with its reconcile window, unresolved and keeping its own
 *   reservation, so the reconciliation drain claims it
 *   (`HeldEffectStore.markIndeterminate`);
 * - `intent`, step 7b for a capability declaring `respond` that no held row
 *   keeps: the intent row itself, through `EffectsPort.keep` after its
 *   record, so the reconciliation drain asks its provider (`CAP-35`);
 * - `none`: nothing keeps it; the intent row stays the reconciliation queue.
 *
 * A send that throws a refusal its capability declares (`declaredRefusal`) is
 * `failed` with that refusal on the intent row, so a replay answers it again.
 *
 * A `payments` effect is never kept here: its money row is watched with the
 * act's reservation, and the money outcome drain reconciles it
 * (`money-outcome-drain.ts`, `CONN-22d`).
 *
 * A failed keep or record is logged, never thrown: the call already happened.
 * Spend the send reports reaches the caller's `context.reportSpend`; the
 * caller records it (`CAP-18`). The caller writes any audit row and decides
 * whether the send's error propagates.
 */
import type { AgentAdmission } from "./agent-admission.js";
import type { HeldEffectStore } from "./agent-ports.js";
import { askStore, holdIndeterminate, RECONCILE_WINDOW_SECONDS } from "./dispatch.js";
import type { StoreAnswer } from "./dispatch.js";
import { Indeterminate } from "./errors.js";
import { PAYMENT_PROVIDER_NAME } from "./payment-provider.js";
import type { EffectContext, EffectOutcome, EffectResult, ExternalEffect } from "./invocation-context.js";
import type { CapabilityRuntimePorts, EffectsPort, Logger } from "./ports.js";
import type { FailureState, RegisteredCapability } from "./descriptor.js";
import { declaredRefusal } from "./effect-response.js";
import { errorLogFields } from "./redact.js";
import type { EffectRefusal } from "./ports.js";

/** `send` may wrap an `Indeterminate` (`AUD-17`); `auditOutcomeFor` sees only the direct case. */
export function wrapsIndeterminate(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current instanceof Indeterminate) return true;
    if (!(current instanceof Error)) return false;
    const cause = (current as { cause?: unknown }).cause;
    if (cause === undefined) return false;
    current = cause;
  }
  return false;
}

/** How an effect whose outcome went unobserved is kept for the reconciliation drain (`CONN-19`). */
export type KeepIndeterminate =
  | {
      readonly kind: "hold";
      readonly ports: CapabilityRuntimePorts;
      readonly cap: RegisteredCapability;
      readonly admission: AgentAdmission;
    }
  | {
      readonly kind: "mark";
      readonly store: HeldEffectStore;
      readonly held_id: string;
      readonly now: () => Date;
      readonly window_seconds?: number;
    }
  | {
      readonly kind: "intent";
      readonly now: () => Date;
      readonly window_seconds?: number;
    }
  | { readonly kind: "none" };

export interface DispatchEffectPorts {
  readonly effects: EffectsPort;
  readonly logger: Logger;
}

export interface DispatchEffectResult {
  readonly outcome: Exclude<EffectOutcome, "held">;
  /** What a `sent` effect returned. */
  readonly produced?: EffectResult;
  /** The send's error, for a `failed` or `indeterminate` outcome. */
  readonly error?: unknown;
  /** A `failed` send's declared refusal, as the intent row keeps it (`CAP-35`). */
  readonly refusal?: EffectRefusal;
  /** `indeterminate`: whether the reconciliation drain now keeps it. */
  readonly kept: boolean;
}

/**
 * Sends one effect, keeps it on `indeterminate` as `keep` says, and records
 * the outcome. `reservation` is the mandated act's ledger reservation a
 * `hold` keeps on its new row; a `mark` leaves the row's own. Never throws.
 */
export async function dispatchEffect(args: {
  effect: ExternalEffect;
  reservation?: string;
  ports: DispatchEffectPorts;
  context: EffectContext;
  keep: KeepIndeterminate;
  /** The capability's declared failures: a send's refusal among them is kept on the row (`CAP-35`). */
  failure_states?: readonly FailureState[];
  /** For the log lines: the capability and the run's correlation id. */
  capability: string;
  correlation_id: string;
}): Promise<DispatchEffectResult> {
  const { effect, ports } = args;
  const logRecordFailed = (outcome: EffectOutcome, answer: StoreAnswer): void => {
    ports.logger.internal("effect_outcome_record_failed", {
      capability: args.capability,
      correlation_id: args.correlation_id,
      provider: effect.provider,
      outcome,
      ...answer.error_fields,
    });
  };

  let outcome: DispatchEffectResult["outcome"];
  let produced: EffectResult | undefined;
  let error: unknown;
  let refusal: EffectRefusal | undefined;
  let sendFailed = false;
  try {
    const returned = await ports.effects.send(effect, args.context);
    outcome = "sent";
    produced = returned ?? undefined;
  } catch (err) {
    sendFailed = true;
    error = err;
    outcome = wrapsIndeterminate(err) ? "indeterminate" : "failed";
    if (outcome === "failed") refusal = declaredRefusal(err, args.failure_states ?? []);
    // `OBS-06`: the caller's answer names only the provider, so the cause is logged here.
    if (outcome === "failed" && refusal === undefined) {
      ports.logger.internal("effect_send_failed", {
        capability: args.capability,
        correlation_id: args.correlation_id,
        provider: effect.provider,
        ...errorLogFields(err),
      });
    }
  }

  let kept = false;
  // A payment's outcome is the money outcome drain's, read from its watched money row with its reservation (`CONN-22d`).
  if (outcome === "indeterminate" && (args.keep.kind === "hold" || args.keep.kind === "mark") && effect.provider !== PAYMENT_PROVIDER_NAME) {
    const answer = await keepIndeterminate(args.keep, effect, args.reservation, args.correlation_id);
    kept = answer.done;
    if (!kept) logRecordFailed("indeterminate", answer);
  }

  const recorded = await askStore(async () => {
    // Absent, not `{}`: "returns nothing" differs from "returned empty".
    await ports.effects.record({
      effect,
      outcome,
      ...(produced === undefined ? {} : { result: produced }),
      ...(refusal === undefined ? {} : { refusal }),
    });
    return true;
  });
  // `DATA-14`: the call already happened, so a failed record is left for reconciliation.
  if (!recorded.done) logRecordFailed(outcome, recorded);

  // After the record, which ends any keep: the row is asked about from here (`CONN-19`, `CAP-35`).
  if (outcome === "indeterminate" && args.keep.kind === "intent" && effect.provider !== PAYMENT_PROVIDER_NAME) {
    const answer = await keepIntent(ports.effects, args.keep, effect, args.capability, args.correlation_id);
    kept = answer.done;
    if (!kept) logRecordFailed("indeterminate", answer);
  }

  return {
    outcome,
    ...(produced === undefined ? {} : { produced }),
    ...(sendFailed ? { error } : {}),
    ...(refusal === undefined ? {} : { refusal }),
    kept,
  };
}

async function keepIntent(
  effects: EffectsPort,
  keep: Extract<KeepIndeterminate, { kind: "intent" }>,
  effect: ExternalEffect,
  capability: string,
  correlation_id: string,
): Promise<StoreAnswer> {
  return askStore(async () => {
    if (effects.keep === undefined) return false;
    const at = keep.now();
    return effects.keep({
      effect,
      capability,
      correlation_id,
      at,
      reconcile_until: new Date(at.getTime() + (keep.window_seconds ?? RECONCILE_WINDOW_SECONDS) * 1000),
    });
  });
}

async function keepIndeterminate(
  keep: Extract<KeepIndeterminate, { kind: "hold" | "mark" }>,
  effect: ExternalEffect,
  reservation: string | undefined,
  correlation_id: string,
): Promise<StoreAnswer> {
  if (keep.kind === "hold") {
    return holdIndeterminate({
      ports: keep.ports,
      cap: keep.cap,
      admission: keep.admission,
      effect,
      ...(reservation === undefined ? {} : { reservation_id: reservation }),
      correlation_id,
    });
  }
  return askStore(async () => {
    const at = keep.now();
    return keep.store.markIndeterminate({
      held_id: keep.held_id,
      at,
      reconcile_until: new Date(at.getTime() + (keep.window_seconds ?? RECONCILE_WINDOW_SECONDS) * 1000),
    });
  });
}
