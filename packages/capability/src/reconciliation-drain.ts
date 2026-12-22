// SECURITY: settles or releases a mandated act's ledger reservation on a provider's answer, `contracts/security.md` "Security-sensitive paths".
/**
 * The reconciliation drain (`CONN-19`, `DATA-14`, `ARCH-22`): the scheduled
 * ask for the outcome of each agent effect whose result went unobserved at
 * step 7b or in the held-effect drain. `dispatchEffect` (`dispatch-effect.ts`)
 * keeps such an effect in the app's `HeldEffectStore` with reason
 * `indeterminate`, its reconcile window and the mandated act's reservation,
 * which recovery never releases: step 7b holds a new row, the held-effect
 * drain marks its claimed row in place. Each run claims the indeterminate
 * effects whose next ask has come, moving the next one `retry_seconds` (an
 * hour) on, and per effect asks the provider by its idempotency key:
 *
 * - `sent`: records the outcome on the intent row, settles the reservation at
 *   what it reserved, and resolves the effect `sent`;
 * - `failed`: records it, releases the reservation, and resolves it `failed`;
 * - `unknown` (or a provider that cannot be reached): asked again an hour on,
 *   while inside its window; past it, posts one `reconcile_unresolved` inbox
 *   item to the grantor, logs `agent_reconcile_unresolved` and resolves the
 *   effect `indeterminate`, its reservation still held for the person to
 *   settle.
 *
 * A `sent` answer that carries the provider's result is recorded with it, so
 * a same-key replay of a capability declaring `respond` answers from it
 * (`CAP-35`). In the same run, in what is left of the batch, the drain claims
 * the intents step 7b kept for such a capability, agent or not
 * (`EffectsPort.keep`, `dueReconcile`), and asks `effects.reconcile` for
 * each: a known answer is recorded, an unknown one is asked again an hour on,
 * and past its window it is recorded `indeterminate`, which ends the keep,
 * and logged `effect_reconcile_unresolved`. No reservation or inbox item is
 * the intent's: a waiting caller holds neither.
 *
 * A ledger that cannot be reached leaves the effect unresolved, so the next
 * ask settles it: settle and release are idempotent on the reservation.
 * Nothing here throws for one effect; a store whose claim fails fails the run.
 *
 * `steps` answers a provider's `reconcile` beside the app's `EffectsPort`
 * (a message provider): the first step naming the effect's provider answers,
 * else `effects.reconcile`. A payment effect is never kept for this drain: the
 * money outcome drain reconciles it from its watched money row (`CONN-22d`). An app wires the drain in its
 * `reconcile_effect` capability (`defineReconcileEffect` in
 * `@yourfriendaaron/agent-runtime`), which its tick invokes under the app's
 * service principal (`ARCH-23`):
 *
 * ```ts
 * const drain = createReconciliationDrain({ store, effects, ledger, inbox, logger, now });
 * const report = await drain({ correlation_id: ctx.correlation_id });
 * ```
 */
import type { StoreAnswer } from "./dispatch.js";
import { endedNotice } from "./held-effect-drain.js";
import { storeErrorLogFields } from "./redact.js";
import type { AgentLedger, HeldEffect, HeldEffectStore, InboxPort } from "./agent-ports.js";
import type { ExternalEffect } from "./invocation-context.js";
import type { EffectResult } from "./invocation-context.js";
import type { EffectsPort, KeptIntent, Logger, ReconcileAnswer, ReconciledSent } from "./ports.js";

/**
 * `ARCH-22d`. The drain's timing and limits, the named constants the
 * reconcile window and a test hold their relations to.
 */
export const RECONCILIATION_DRAIN = Object.freeze({
  /** The capability the tick invokes, and the job's name on its log lines. */
  job: "reconcile_effect",
  /** The host's schedule: the app's tick, every five minutes. */
  period_seconds: 300,
  /** How early or late the host may call one run. */
  jitter_seconds: 60,
  /** An unknown effect is asked again this long after its last ask (`CONN-19`: hourly). */
  retry_seconds: 3600,
  /** The default reconcile window from `held_at` (`CONN-19`: 24 hours). */
  window_seconds: 24 * 3600,
  /** The most effects one run claims. */
  batch: 25,
  /** A run starts no new ask past this (`ARCH-22e`); the rest are owed again at their next ask. */
  run_budget_seconds: 120,
  /** One ask's worst case: the provider adapter bounds its own call (`ERR-12`). */
  ask_worst_case_seconds: 30,
  /** The `reconcile_unresolved` item's deadline from its post. */
  inbox_deadline_seconds: 7 * 24 * 3600,
});

export type ReconciliationDrainSettings = {
  -readonly [K in Exclude<keyof typeof RECONCILIATION_DRAIN, "job">]: number;
};

/**
 * `ARCH-22a`: the latest an unresolved effect reaches the grantor's inbox
 * after `held_at`: its window, then one retry interval for the ask that finds
 * it past, one period and its jitter, and one missed run.
 */
export function reconcileUnresolvedLatestSeconds(settings: ReconciliationDrainSettings = RECONCILIATION_DRAIN): number {
  return settings.window_seconds + settings.retry_seconds + 2 * settings.period_seconds + settings.jitter_seconds;
}

/**
 * `ARCH-22d`, `ARCH-22g`: each relation the drain's timing holds, a line a
 * test asserts. A claimed effect is kept from every other run for one retry
 * interval, longer than a run's budget plus one ask, so an overlapping run
 * never asks it twice; the interval fits many times in the window, so an
 * unknown effect is asked again before it is given up.
 */
export function reconciliationTimingRelations(settings: ReconciliationDrainSettings = RECONCILIATION_DRAIN): Record<string, boolean> {
  return {
    retry_outlasts_a_run: settings.retry_seconds > settings.run_budget_seconds + settings.ask_worst_case_seconds,
    run_fits_in_a_period: settings.run_budget_seconds + settings.ask_worst_case_seconds < settings.period_seconds,
    window_asks_many_times: settings.window_seconds >= 12 * settings.retry_seconds,
    period_finds_each_retry: settings.period_seconds + settings.jitter_seconds < settings.retry_seconds,
  };
}

/** One provider's answer beside the app's `EffectsPort` (`CONN-19`). */
export interface ReconcileStep {
  readonly provider: string;
  reconcile(effect: HeldEffect): Promise<ReconcileAnswer | ReconciledSent>;
}

export interface ReconciliationDrainDeps {
  /**
   * The app's held effects and the kernel inbox an unresolved one is posted
   * to; an app that admits no agent passes neither, and the drain asks only
   * the intents `effects.dueReconcile` claims (`CAP-35`).
   */
  store?: HeldEffectStore;
  effects: EffectsPort;
  /** The kernel's agent ledger: a known outcome settles or releases the act's reservation. */
  ledger?: AgentLedger;
  inbox?: InboxPort;
  logger: Logger;
  now: () => Date;
  steps?: readonly ReconcileStep[];
  /** Tests may shorten the drain's limits. */
  settings?: Partial<ReconciliationDrainSettings>;
}

export interface ReconciliationDrainReport {
  readonly claimed: number;
  readonly sent: number;
  readonly failed: number;
  /** Still unknown inside the window: asked again at the next retry. */
  readonly unknown: number;
  /** Past the window and still unknown: posted to the grantor. */
  readonly unresolved: number;
  /** A known outcome the ledger or store could not record: asked again at the next retry. */
  readonly unrecorded: number;
  /** Claimed but not started: the run budget ran out. */
  readonly deferred: number;
}

/** A provider's answer as the drain records it: `sent` with the result it returned, where it returned one (`CAP-35`). */
interface Asked {
  readonly answer: ReconcileAnswer;
  readonly result?: EffectResult;
}

/** `sent` as a string or with a plain-object result; anything else not `failed` is `unknown`. */
function readAnswer(answer: unknown): Asked {
  if (answer === "sent" || answer === "failed") return { answer };
  if (answer !== null && typeof answer === "object") {
    const { outcome, result } = answer as Record<string, unknown>;
    if (outcome === "sent" && result !== null && typeof result === "object" && !Array.isArray(result)) {
      return { answer: "sent", result: result as EffectResult };
    }
  }
  return { answer: "unknown" };
}

/** Never throws: an unreachable provider, a missing `reconcile` or a malformed answer is `unknown`. */
async function ask(deps: ReconciliationDrainDeps, held: HeldEffect): Promise<Asked> {
  try {
    const step = deps.steps?.find((candidate) => candidate.provider === held.effect.provider);
    return readAnswer(step !== undefined ? await step.reconcile(held) : await deps.effects.reconcile?.(held.effect.idempotency_key));
  } catch {
    return { answer: "unknown" };
  }
}

/** `CAP-35`: a kept intent is asked through `EffectsPort.reconcile` alone. Never throws. */
async function askIntent(deps: ReconciliationDrainDeps, kept: KeptIntent): Promise<Asked> {
  try {
    return readAnswer(await deps.effects.reconcile?.(kept.effect.idempotency_key));
  } catch {
    return { answer: "unknown" };
  }
}

/** Plain text, identifiers only: what the grantor reads on the inbox page. */
function renderUnresolved(held: HeldEffect): string {
  return `An effect of ${held.capability} through ${held.effect.provider} could not be confirmed as sent or failed within its reconcile window. Its reservation stays held until you settle or release it.`;
}

export function createReconciliationDrain(
  deps: ReconciliationDrainDeps,
): (args: { correlation_id: string }) => Promise<ReconciliationDrainReport> {
  const { job: _job, ...defaults } = RECONCILIATION_DRAIN;
  const settings: ReconciliationDrainSettings = { ...defaults, ...deps.settings };
  const { logger } = deps;

  return async ({ correlation_id }) => {
    const started = deps.now();
    const claimed =
      deps.store?.dueReconcile === undefined
        ? []
        : await deps.store.dueReconcile({ now: started, limit: settings.batch, retry_seconds: settings.retry_seconds });
    const counts = { sent: 0, failed: 0, unknown: 0, unresolved: 0, unrecorded: 0, deferred: 0 };

    const storeFailed = (held: HeldEffect, step: string, error_fields: StoreAnswer["error_fields"]): void => {
      logger.internal("held_effect_store_failed", { correlation_id, held_id: held.held_id, step, ...error_fields });
    };
    const recordFailed = (held: HeldEffect, outcome: "sent" | "failed", err: unknown): void => {
      logger.internal("effect_outcome_record_failed", { capability: held.capability, correlation_id, provider: held.effect.provider, outcome, ...storeErrorLogFields(err) });
    };

    /** True once the known outcome is on the intent row, the ledger and the effect's row. */
    const close = async (held: HeldEffect, outcome: "sent" | "failed", result?: EffectResult): Promise<boolean> => {
      const effect: ExternalEffect = { ...held.effect };
      try {
        await deps.effects.record({ effect, outcome, ...(outcome === "sent" && result !== undefined ? { result } : {}) });
      } catch (err) {
        // The intent row is the app's own: a failed record is logged, and the ledger still learns the outcome.
        recordFailed(held, outcome, err);
      }
      if (held.reservation_id !== undefined) {
        if (deps.ledger === undefined) return false;
        try {
          if (outcome === "sent") await deps.ledger.settle({ reservation_id: held.reservation_id, correlation_id: held.correlation_id });
          else await deps.ledger.release({ reservation_id: held.reservation_id, correlation_id: held.correlation_id });
        } catch {
          return false;
        }
      }
      // A requester told to expect the send hears that it never went. Posted before the effect's row ends, so an item that cannot be posted is owed to the next ask.
      if (outcome === "failed" && held.inbox_posted_at !== undefined && deps.inbox !== undefined) {
        try {
          await deps.inbox.post(endedNotice(held, "failed", new Date(deps.now().getTime() + settings.inbox_deadline_seconds * 1000)));
        } catch {
          logger.internal("held_effect_inbox_failed", { correlation_id, held_id: held.held_id, reason: "failed" });
          return false;
        }
      }
      try {
        await deps.store!.resolve({ held_id: held.held_id, outcome, at: deps.now() });
      } catch (err) {
        storeFailed(held, "resolve", storeErrorLogFields(err));
        return false;
      }
      logger.internal("held_effect_resolved", { capability: held.capability, correlation_id, held_id: held.held_id, provider: held.effect.provider, outcome });
      return true;
    };

    const giveUp = async (held: HeldEffect, now: Date): Promise<void> => {
      // Posted whatever `inbox_posted_at` says: that mark may be the earlier `held_effect` notice's. The post is idempotent on (app, kind, ref_id), so a repeat after a failed resolve posts nothing new.
      try {
        await deps.inbox!.post({
          kind: "reconcile_unresolved",
          app: held.app,
          ref_id: held.held_id,
          rendered: renderUnresolved(held),
          recipient_sub: held.requester_sub,
          // The kernel falls back to this agent's sponsor when the grantor is gone (`CAP-30f`).
          agent_sub: held.agent_sub,
          deadline: new Date(now.getTime() + settings.inbox_deadline_seconds * 1000),
          correlation_id: held.correlation_id,
        });
      } catch {
        // Posted on the next ask: the effect stays unresolved, owed an hour on.
        logger.internal("held_effect_inbox_failed", { correlation_id, held_id: held.held_id, reason: "reconcile_unresolved" });
        counts.unknown += 1;
        return;
      }
      try {
        await deps.store!.markInboxPosted({ held_id: held.held_id, at: now });
      } catch (err) {
        storeFailed(held, "mark_inbox_posted", storeErrorLogFields(err));
      }
      logger.internal("agent_reconcile_unresolved", {
        correlation_id,
        held_id: held.held_id,
        capability: held.capability,
        provider: held.effect.provider,
        agent_sub: held.agent_sub,
        ...(held.reservation_id === undefined ? {} : { reservation_id: held.reservation_id }),
      });
      try {
        await deps.store!.resolve({ held_id: held.held_id, outcome: "indeterminate", at: now });
      } catch (err) {
        // Left unresolved, it is asked once more an hour on and given up again, posting nothing new.
        storeFailed(held, "resolve", storeErrorLogFields(err));
      }
      counts.unresolved += 1;
    };

    for (const held of claimed) {
      if (deps.now().getTime() - started.getTime() >= settings.run_budget_seconds * 1000) {
        counts.deferred += 1;
        continue;
      }
      const { answer, result } = await ask(deps, held);
      if (answer !== "unknown") {
        if (await close(held, answer, result)) counts[answer] += 1;
        else counts.unrecorded += 1;
        continue;
      }
      const now = deps.now();
      const until = held.reconcile_until ?? new Date(held.held_at.getTime() + settings.window_seconds * 1000);
      if (now.getTime() >= until.getTime()) await giveUp(held, now);
      else counts.unknown += 1;
    }

    // `CAP-35`: the intents a waiting caller's capability kept, in what is left of the batch and the budget.
    const room = settings.batch - claimed.length;
    const kept =
      deps.effects.dueReconcile === undefined || room < 1
        ? []
        : await deps.effects.dueReconcile({ now: deps.now(), limit: room, retry_seconds: settings.retry_seconds });
    for (const intent of kept) {
      if (deps.now().getTime() - started.getTime() >= settings.run_budget_seconds * 1000) {
        counts.deferred += 1;
        continue;
      }
      const { answer, result } = await askIntent(deps, intent);
      const now = deps.now();
      const past = now.getTime() >= intent.reconcile_until.getTime();
      if (answer === "unknown" && !past) {
        counts.unknown += 1;
        continue;
      }
      // A record ends the keep: a known outcome, or `indeterminate` once the window is past.
      const outcome = answer === "unknown" ? "indeterminate" : answer;
      try {
        await deps.effects.record({ effect: { ...intent.effect }, outcome, ...(outcome === "sent" && result !== undefined ? { result } : {}) });
      } catch (err) {
        logger.internal("effect_outcome_record_failed", { capability: intent.capability, correlation_id, provider: intent.effect.provider, outcome, ...storeErrorLogFields(err) });
        counts.unrecorded += 1;
        continue;
      }
      if (outcome === "indeterminate") {
        logger.internal("effect_reconcile_unresolved", { capability: intent.capability, correlation_id, provider: intent.effect.provider });
        counts.unresolved += 1;
      } else {
        counts[outcome] += 1;
      }
    }

    const report: ReconciliationDrainReport = { claimed: claimed.length + kept.length, ...counts };
    logger.internal("reconciliation_drain_finished", { correlation_id, ...report });
    return report;
  };
}
