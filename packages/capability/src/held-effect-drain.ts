// SECURITY: sends the effects a cloud agent's dispatch check held, once the same check passes, `contracts/security.md` "Security-sensitive paths".
/**
 * The held-effect drain (as-fsy.11, `ARCH-22`, `DATA-14`): the scheduled
 * re-check of the effects a cloud agent's dispatch check held at step 7b. It
 * is the one dispatch path besides step 7b (`dispatch.ts`), and it runs the
 * same live check before every send: each run claims the due held effects
 * from the app's `HeldEffectStore` and, per effect,
 *
 * - on pass, sends it through `dispatchEffect` (`dispatch-effect.ts`), the
 *   one send step 7b uses, under its own idempotency key, and resolves it
 *   `sent` or `failed`; a send whose outcome went unobserved is marked
 *   `indeterminate` in place, unresolved and keeping its reservation, for the
 *   reconciliation drain (`CONN-19`);
 * - on hold, once `inbox_after_seconds` has passed since `held_at`, posts one
 *   `held_effect` inbox item to the requester, and marks it posted;
 * - an effect that will not be sent after all reaches a requester who was
 *   told it was held as one more item, under a ref of its own;
 * - on hold because the envelope ended (revoked, expired, taken over), once
 *   the requester has the inbox item that says so, resolves it `abandoned` and records the
 *   intent `failed`: an ended envelope never becomes active again, and the
 *   effect never left;
 * - on pass with no intent row of its own capability through a port that
 *   reads one, resolves it `abandoned` unsent: every held effect is staged
 *   before it is held, so its row was erased or pruned (`DATA-20`), or
 *   another capability staged that key and the content is not this one's.
 *
 * A held money act's reservation rides on its row (`CAP-18c`): an effect
 * refused or abandoned releases it before the row is resolved, so a ledger
 * that cannot be reached leaves the row for the next run.
 *
 * A kernel that cannot be reached holds, as at step 7b. Nothing here throws
 * for one effect; a store whose claim fails fails the run, which the job
 * records (`ARCH-24`).
 *
 * An app that admits agent principals wires it in the handler of its
 * `drain_held_effects` capability, which its scheduled job invokes under the
 * app's service principal (`ARCH-23`):
 *
 * ```ts
 * const drain = createHeldEffectDrain({ store, effects, envelope, inbox, budget, ledger, logger, now, preDispatch });
 * const report = await drain({ correlation_id: ctx.correlation_id });
 * ```
 *
 * `store` is the drain role's view of the held-effects table
 * (`createPgHeldEffectStore` in `@yourfriendaaron/runtime-pg`; a test binds
 * `createMemoryHeldEffectStore`). The handler's unit holds no send: the
 * store's statements commit on their own, outside it (`DATA-14`).
 */
import type { AgentLedger, EnvelopeIntrospection, EnvelopePort, HeldEffect, HeldEffectStore, InboxPort } from "./agent-ports.js";
import { askStore, introspectForDispatch, runPreDispatch } from "./dispatch.js";
import type { PreDispatchCheck, StoreAnswer } from "./dispatch.js";
import { policiesOf } from "./agent-admission.js";
import type { AdmissionRegistry } from "./agent-admission.js";
import type { HoldVerdict } from "./dispatch.js";
import { dispatchEffect } from "./dispatch-effect.js";
import type { EffectContext, EffectOutcome, EffectResult, ExternalEffect, ReportedSpend } from "./invocation-context.js";
import { isReportedAmount } from "./invocation-context.js";
import type { BudgetLedger, EffectIntent, EffectsPort, Logger, SpendOwner } from "./ports.js";
import { effectPayloadCopy } from "./effect-response.js";
import { storeErrorLogFields } from "./redact.js";

/**
 * `ARCH-22d`. The drain's timing and limits, the named constants the inbox
 * window and a test hold their relations to.
 */
export const HELD_EFFECT_DRAIN = Object.freeze({
  /** The capability the job invokes, and the job's name on its log lines. */
  job: "drain_held_effects",
  /** The host's schedule: one run a minute. */
  period_seconds: 60,
  /** How early or late the host may call one run. */
  jitter_seconds: 15,
  /** The most held effects one run claims. */
  batch: 25,
  /** A run starts no new effect past this (`ARCH-22e`); the rest are owed again once their lease passes. */
  run_budget_seconds: 40,
  /**
   * One send's worst case. The effects adapter bounds its own provider call
   * (`ERR-12`); this is the bound the lease is sized against.
   */
  send_worst_case_seconds: 30,
  /**
   * How long a claimed held effect is kept from every other run (`ARCH-22g`):
   * longer than a run's budget plus one send's worst case, so an overlapping
   * run never sends it twice. A re-checked effect still held waits this long
   * for its next check, so one requester's backlog never starves another's.
   */
  lease_seconds: 120,
  /** A held effect reaches the requester's inbox once this has passed since `held_at`. */
  inbox_after_seconds: 3600,
  /**
   * `ARCH-22a`: the most past `inbox_after_seconds` the inbox item may wait.
   * It covers one lease, the jitter and one missed run.
   */
  inbox_tolerance_seconds: 300,
  /** The inbox item's deadline when the envelope's own expiry is past or unknown. */
  inbox_deadline_seconds: 24 * 3600,
});

export type HeldEffectDrainSettings = {
  -readonly [K in Exclude<keyof typeof HELD_EFFECT_DRAIN, "job">]: number;
};

/** `ARCH-22a`: the latest a held effect's inbox item is posted after `held_at`, for the given settings. */
export function heldEffectInboxLatestSeconds(settings: HeldEffectDrainSettings = HELD_EFFECT_DRAIN): number {
  return settings.inbox_after_seconds + settings.lease_seconds + settings.jitter_seconds + settings.period_seconds;
}

export interface HeldEffectDrainDeps {
  store: HeldEffectStore;
  effects: EffectsPort;
  envelope: EnvelopePort;
  inbox: InboxPort;
  /** The app's spend ledger: an effect's reported spend is recorded as step 7b records it (`CAP-18`). */
  budget: BudgetLedger;
  logger: Logger;
  now: () => Date;
  /** Tests may shorten the drain's limits. */
  settings?: Partial<HeldEffectDrainSettings>;
  /**
   * The running app and its registry: an effect under a replaced mandate is
   * judged by the app's own `mandate_policy` compares (`CAP-31b`). Absent,
   * such an effect stays held, failing closed.
   */
  app?: string;
  registry?: AdmissionRegistry;
  /**
   * `CAP-30g`: the check step 7b runs after the live check (the money
   * checks' `preDispatch`). A terminal refusal records the effect `failed`,
   * resolves it `failed` and posts the requester's inbox item at once. A
   * registry that holds a money capability is refused without it, as the
   * invoker refuses that registry.
   */
  preDispatch?: PreDispatchCheck;
  /**
   * The kernel's agent ledger (`CAP-18c`): a held money act's reservation,
   * kept on its row, is released when the effect is refused or abandoned.
   * Absent, such a row stays unresolved.
   */
  ledger?: Pick<AgentLedger, "release">;
}

export interface HeldEffectDrainReport {
  readonly claimed: number;
  readonly sent: number;
  readonly failed: number;
  readonly indeterminate: number;
  readonly abandoned: number;
  readonly still_held: number;
  readonly inbox_posted: number;
  /** Claimed but not started: the run budget ran out. */
  readonly deferred: number;
}

/** `DATA-14`, `CAP-18`: a write after the work happened answers whether it held; the caller logs a failure, never throws. */
async function settled(work: () => Promise<unknown>): Promise<StoreAnswer> {
  return askStore(async () => {
    await work();
    return true;
  });
}

/**
 * `CAP-35`: the intent row, `undefined` when the port reads none or holds no
 * row, and `unreadable`, with the error's log fields, when the read fails: that send waits for the next
 * run, so it never goes without the payload the handler staged.
 */
async function settledRead(effects: EffectsPort, effect: ExternalEffect): Promise<EffectIntent | undefined | { readonly unreadable: StoreAnswer["error_fields"] }> {
  if (effects.read === undefined) return undefined;
  try {
    return await effects.read({ ...effect });
  } catch (err) {
    return { unreadable: storeErrorLogFields(err) };
  }
}


const REASON_TEXT: Record<HoldVerdict["reason"], string> = {
  requester_demoted: "you no longer hold a role the request relied on",
  agent_paused: "the cloud agent is paused",
  envelope_inactive: "the agent's authority for the request has ended, so it will not be sent",
  kernel_unreachable: "its authority could not be confirmed",
};

/** Plain text, identifiers only: what the person reads on the inbox page. */
function renderHeld(held: HeldEffect, verdict: HoldVerdict): string {
  const tail = verdict.reason === "envelope_inactive" ? "" : " It is sent once the check passes.";
  return `An effect of ${held.capability} through ${held.effect.provider} is held: ${REASON_TEXT[verdict.reason]}.${tail}`;
}

/**
 * The ref of the one item that says a held effect will not be sent, whatever
 * ended it: the inbox is idempotent on (app, kind, ref_id), so under the held
 * notice's ref it would be dropped, and under this one it posts once.
 */
const endedRef = (held: HeldEffect): string => `${held.held_id}:refused`;

const ENDED_TEXT = {
  failed: "could not be sent",
  intent_missing: "is no longer on record",
} as const;

/** The item for a requester the held notice told to expect the send. */
export function endedNotice(held: HeldEffect, why: keyof typeof ENDED_TEXT, deadline: Date): Parameters<InboxPort["post"]>[0] {
  return {
    kind: "held_effect",
    app: held.app,
    ref_id: endedRef(held),
    rendered: `An effect of ${held.capability} through ${held.effect.provider} that was held ${ENDED_TEXT[why]}. It will not be sent.`,
    recipient_sub: held.requester_sub,
    agent_sub: held.agent_sub,
    deadline,
    correlation_id: held.correlation_id,
  };
}

/** The owner bucket step 7b records under (`CAP-17`, `limiterBucket`). */
function bucketOf(held: HeldEffect): string {
  return held.agent_sub === held.requester_sub ? held.agent_sub : `${held.agent_sub}|${held.requester_sub}`;
}

/**
 * Who the spend is booked for (`CAP-18d`), as step 7b books the same call: a
 * cloud agent working for a person books that person's `background` share,
 * and one on its own account books no owner.
 */
function ownerOf(held: HeldEffect): { owner?: SpendOwner } {
  return held.requester_sub !== held.agent_sub
    ? { owner: { budget_subject: held.requester_sub, workload: "background" } }
    : {};
}

export function createHeldEffectDrain(deps: HeldEffectDrainDeps): (args: { correlation_id: string }) => Promise<HeldEffectDrainReport> {
  const settings: HeldEffectDrainSettings = { ...HELD_EFFECT_DRAIN, ...deps.settings };
  const { logger } = deps;
  // A registry holding a money capability is refused without the payee check, as the invoker refuses it (`CAP-30g`, `SEC-34a`).
  if (deps.registry !== undefined && deps.preDispatch === undefined) {
    const mover = [...deps.registry.all()].find((cap) => cap.money_movement !== undefined);
    if (mover !== undefined) {
      throw new Error(`The held-effect drain is not wired for its registry: ${mover.name} needs the app's money checks' preDispatch (deps.preDispatch, CAP-30g, SEC-34a).`);
    }
  }

  return async ({ correlation_id }) => {
    const started = deps.now();
    const claimed = await deps.store.due({ now: started, limit: settings.batch });
    let sent = 0;
    let failed = 0;
    let indeterminate = 0;
    let abandoned = 0;
    let stillHeld = 0;
    let inboxPosted = 0;
    let deferred = 0;

    const storeFailed = (held: HeldEffect, step: string, error_fields: StoreAnswer["error_fields"]): void => {
      logger.internal("held_effect_store_failed", { correlation_id, held_id: held.held_id, step, ...error_fields });
    };

    const record = async (held: HeldEffect, outcome: EffectOutcome, result?: EffectResult): Promise<void> => {
      const effect: ExternalEffect = { ...held.effect };
      const recorded = await settled(() => deps.effects.record({ effect, outcome, ...(result === undefined ? {} : { result }) }));
      if (!recorded.done) {
        // `DATA-14`: the call already happened, so a failed record is left for reconciliation.
        logger.internal("effect_outcome_record_failed", {
          capability: held.capability,
          correlation_id,
          provider: held.effect.provider,
          outcome,
          ...recorded.error_fields,
        });
      }
    };

    const resolve = async (held: HeldEffect, outcome: "sent" | "failed" | "indeterminate" | "abandoned"): Promise<void> => {
      try {
        await deps.store.resolve({ held_id: held.held_id, outcome, at: deps.now() });
      } catch (err) {
        storeFailed(held, "resolve", storeErrorLogFields(err));
      }
      logger.internal("held_effect_resolved", {
        capability: held.capability,
        correlation_id,
        held_id: held.held_id,
        provider: held.effect.provider,
        outcome,
      });
    };

    const send = async (held: HeldEffect): Promise<void> => {
      const spends: ReportedSpend[] = [];
      // `CAP-35`: the payload and the actor are the intent row's; the held row keeps identifiers alone.
      const intent = await settledRead(deps.effects, held.effect);
      if (intent !== undefined && "unreadable" in intent) {
        storeFailed(held, "read_intent", intent.unreadable);
        stillHeld += 1;
        return;
      }
      if (deps.effects.read === undefined) {
        logger.internal("held_effect_sent_unread", { correlation_id, held_id: held.held_id, provider: held.effect.provider });
      } else if (intent === undefined || intent.capability !== held.capability) {
        // Every held effect is staged before it is held, so a missing row was erased or pruned (`DATA-20`): it is never sent bare.
        // A row another capability staged under the same key is another claim's content, never sent as this one's (`CAP-35`).
        logger.internal("held_effect_intent_missing", { correlation_id, held_id: held.held_id, provider: held.effect.provider });
        if (!(await tellEnded(held, "intent_missing")) || !(await released(held))) {
          stillHeld += 1;
          return;
        }
        await resolve(held, "abandoned");
        abandoned += 1;
        return;
      }
      const payload = effectPayloadCopy(intent?.payload);
      const effect: ExternalEffect = { ...held.effect, ...(payload === undefined || payload === null ? {} : { payload }) };
      let outcome: EffectOutcome = "failed";
      let kept = false;
      try {
        const effectCtx: EffectContext = {
          correlation_id: held.correlation_id,
          principal: Object.freeze(intent?.actor === undefined ? { sub: held.agent_sub, type: "agent" as const } : { sub: intent.actor.sub, type: intent.actor.type }),
          reportSpend: (spend) => {
            spends.push(spend);
          },
        };
        // `CONN-19`: an unobserved send keeps this row, its reservation untouched, for the reconciliation drain.
        const dispatched = await dispatchEffect({
          effect,
          ports: { effects: deps.effects, logger },
          context: effectCtx,
          keep: { kind: "mark", store: deps.store, held_id: held.held_id, now: deps.now },
          // A refusal the capability declares stays on the intent row, for a same-key replay (`CAP-35`).
          failure_states: [...(deps.registry?.all() ?? [])].find((cap) => cap.name === held.capability)?.failure_states ?? [],
          capability: held.capability,
          correlation_id,
        });
        outcome = dispatched.outcome;
        kept = dispatched.kept;
      } finally {
        for (const spend of spends) {
          const recorded = await settled(() =>
            deps.budget.record({ capability: held.capability, principalSub: held.agent_sub, bucket: bucketOf(held), spend, ...ownerOf(held) }),
          );
          if (!recorded.done) {
            logger.internal("effect_spend_record_failed", {
              capability: held.capability,
              correlation_id,
              currency: spend.currency,
              amount: isReportedAmount(spend.amount) ? spend.amount : "malformed",
            });
          }
        }
      }
      if (outcome === "indeterminate" && kept) {
        logger.internal("held_effect_kept_for_reconcile", {
          capability: held.capability,
          correlation_id,
          held_id: held.held_id,
          provider: held.effect.provider,
        });
      } else {
        // An indeterminate send that could not be kept is resolved, never sent again: its intent row is the reconciliation queue (`DATA-14`).
        await resolve(held, outcome === "sent" ? "sent" : outcome === "indeterminate" ? "indeterminate" : "failed");
        // The refused send is never repeated for the notice's sake: one that cannot be posted is logged.
        if (outcome === "failed") await tellEnded(held, "failed");
      }
      if (outcome === "sent") sent += 1;
      else if (outcome === "indeterminate") indeterminate += 1;
      else failed += 1;
    };

    /** Tells a requester the held notice reached that the effect ended unsent; false when the item could not be posted. */
    const tellEnded = async (held: HeldEffect, why: "failed" | "intent_missing"): Promise<boolean> => {
      if (held.inbox_posted_at === undefined) return true;
      try {
        await deps.inbox.post(endedNotice(held, why, new Date(deps.now().getTime() + settings.inbox_deadline_seconds * 1000)));
      } catch {
        logger.internal("held_effect_inbox_failed", { correlation_id, held_id: held.held_id, reason: why });
        return false;
      }
      inboxPosted += 1;
      return true;
    };

    /** `CAP-30g`: a terminal refusal reaches the requester's inbox at once, under its own ref. */
    const postRefused = async (held: HeldEffect, introspection: EnvelopeIntrospection | undefined, now: Date): Promise<boolean> => {
      try {
        await deps.inbox.post({
          kind: "held_effect",
          app: held.app,
          ref_id: endedRef(held),
          rendered: `An effect of ${held.capability} through ${held.effect.provider} was refused before it was sent: what it pays no longer matches what was signed or recorded. It will not be sent.`,
          recipient_sub: held.requester_sub,
          agent_sub: held.agent_sub,
          deadline: new Date(now.getTime() + settings.inbox_deadline_seconds * 1000),
          correlation_id: held.correlation_id,
          ...(introspection === undefined || introspection.envelope_id !== held.envelope_id || introspection.mode === "on_request"
            ? {}
            : { path: introspection.mode }),
        });
      } catch {
        // The row is resolved `failed`: nothing is sent, and the log names the item a person did not get.
        logger.internal("held_effect_inbox_failed", { correlation_id, held_id: held.held_id, reason: "refused" });
        return false;
      }
      inboxPosted += 1;
      return true;
    };

    /** True once the requester has the item `verdict` calls for, now or before: an ended envelope's is its own, whatever the held notice said. */
    const postInbox = async (
      held: HeldEffect,
      verdict: HoldVerdict,
      introspection: EnvelopeIntrospection | undefined,
      now: Date,
    ): Promise<boolean> => {
      const ended = verdict.reason === "envelope_inactive";
      if (held.inbox_posted_at !== undefined && !ended) return true;
      if (now.getTime() - held.held_at.getTime() < settings.inbox_after_seconds * 1000) return false;
      // An ended envelope's expiry is no deadline: the item stays a day.
      const exp = introspection?.active === true ? introspection.exp * 1000 : 0;
      const deadline = exp > now.getTime() ? new Date(exp) : new Date(now.getTime() + settings.inbox_deadline_seconds * 1000);
      try {
        await deps.inbox.post({
          kind: "held_effect",
          app: held.app,
          ref_id: ended ? endedRef(held) : held.held_id,
          rendered: renderHeld(held, verdict),
          recipient_sub: held.requester_sub,
          // The kernel falls back to this agent's sponsor when the requester is gone.
          agent_sub: held.agent_sub,
          deadline,
          correlation_id: held.correlation_id,
          // `CAP-30f`: the lapse follows the task's path, when the kernel still names it.
          ...(introspection === undefined || introspection.envelope_id !== held.envelope_id || introspection.mode === "on_request"
            ? {}
            : { path: introspection.mode }),
        });
      } catch {
        logger.internal("held_effect_inbox_failed", { correlation_id, held_id: held.held_id, reason: verdict.reason });
        return false;
      }
      inboxPosted += 1;
      try {
        await deps.store.markInboxPosted({ held_id: held.held_id, at: now });
      } catch (err) {
        // The post is idempotent on (app, kind, ref_id): the next run posts it again harmlessly.
        storeFailed(held, "mark_inbox_posted", storeErrorLogFields(err));
      }
      return true;
    };

    /**
     * `CAP-18c`: a held money act's reservation, released once its effect ends
     * without leaving. False leaves the row unresolved, for the next run.
     */
    const released = async (held: HeldEffect): Promise<boolean> => {
      const { ledger } = deps;
      const { reservation_id } = held;
      if (reservation_id === undefined) return true;
      const answer: StoreAnswer = ledger === undefined ? { done: false } : await settled(() => ledger.release({ reservation_id, correlation_id: held.correlation_id }));
      if (!answer.done) storeFailed(held, "release", answer.error_fields);
      return answer.done;
    };

    for (const held of claimed) {
      if (deps.now().getTime() - started.getTime() >= settings.run_budget_seconds * 1000) {
        deferred += 1;
        continue;
      }
      const now = deps.now();
      const { verdict, introspection } = await introspectForDispatch({
        envelope: deps.envelope,
        envelope_id: held.envelope_id,
        agent_sub: held.agent_sub,
        now,
        correlation_id: held.correlation_id,
        ...(deps.app === undefined ? {} : { app: deps.app }),
        ...(deps.registry === undefined ? {} : { policies: policiesOf(deps.registry) }),
      });
      const checked =
        verdict.kind === "pass" && deps.preDispatch !== undefined
          ? await runPreDispatch(deps.preDispatch, {
            capability: held.capability,
            effect: { ...held.effect },
            ...(introspection === undefined ? {} : { envelope: introspection }),
            correlation_id: held.correlation_id,
          })
          : verdict;
      if (checked.kind === "pass") {
        await send(held);
        continue;
      }
      if (checked.kind === "refused") {
        // Failed for good, never held again: the requester hears of it now, not after the hold window.
        await record(held, "failed");
        await postRefused(held, introspection, now);
        if (!(await released(held))) {
          stillHeld += 1;
          continue;
        }
        await resolve(held, "failed");
        failed += 1;
        continue;
      }
      const posted = await postInbox(held, checked, introspection, now);
      if (checked.reason === "envelope_inactive" && posted) {
        // Known not to have taken effect: the intent row is closed, not left held.
        await record(held, "failed");
        if (!(await released(held))) {
          stillHeld += 1;
          continue;
        }
        await resolve(held, "abandoned");
        abandoned += 1;
        continue;
      }
      stillHeld += 1;
    }

    const report: HeldEffectDrainReport = {
      claimed: claimed.length,
      sent,
      failed,
      indeterminate,
      abandoned,
      still_held: stillHeld,
      inbox_posted: inboxPosted,
      deferred,
    };
    logger.internal("held_effect_drain_finished", { correlation_id, ...report });
    return report;
  };
}
