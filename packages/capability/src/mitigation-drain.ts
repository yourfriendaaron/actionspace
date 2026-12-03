// SECURITY: runs a cloud agent's cleanup acts after its mandate ended or it was paused, under an envelope that outlives both, `contracts/security.md` "Security-sensitive paths".
/**
 * The mitigation drain (`CAP-31c`, `ARCH-22`): the scheduled cleanup after
 * a mandated act once its authority ends. At each mandated act the kernel
 * records, on the act's reservation, the mitigation authority its mandate
 * grants (`agent-reservation.ts`). Each run polls `list_mandates` as the app's
 * service principal, page by page, for the open mitigations the kernel
 * reports on ended mandates (expired, revoked) and on mandates whose agent is
 * paused, and per open mitigation:
 *
 * 1. opens `open_mitigation_envelope` for the act's reservation: mandated on
 *    the act's own mandate, so its token's `act.sub` is the grantor, limited
 *    to that entry's mitigation acts and the act's original target, standing
 *    through the pause and the mandate's end;
 * 2. for each recorded mitigation act, through the step the app wires for
 *    it, reads the target's version, then runs the act under that version
 *    (`CAP-22`). A version that moved is never overwritten: the act is not
 *    retried, and the sponsor (a kernel admin once there is none) receives a
 *    handoff, logged `agent_mitigation_handed_off`;
 * 3. ends the envelope, which closes the mitigation: the kernel reports it
 *    open no more.
 *
 * An act that throws leaves the envelope open, so the next run tries the
 * mitigation again until the envelope's own expiry; a step therefore runs
 * idempotently on its target. A kernel that cannot be reached fails the run,
 * which the job records (`ARCH-24`); nothing here throws for one mitigation.
 *
 * `steps` names the act for each mitigation capability. A money step
 * (`money: true`, `CAP-34e`) is a collection's refund: it runs once the
 * mandate expired or was revoked, and a pause or a replacement hands it off
 * unrun; its step cancels the record's open payment links, then refunds the
 * remainder only for an undelivered purchase, checked under the payment's
 * row lock and version in the refund's own transaction, and answers
 * `hand_off` when the purchase was delivered or paid, its payment is
 * disputed, or the refund was not sent (staged for a person). Its handoffs
 * log `refund_mitigation_handed_off`. An app wires the drain in the handler of its
 * `drain_mitigations` capability, which its tick invokes (`ARCH-23`):
 *
 * ```ts
 * const drain = createMitigationDrain({ kernel, envelope, inbox, steps, app, logger, now });
 * const report = await drain({ correlation_id: ctx.correlation_id });
 * ```
 */
import type { EnvelopePort, HandoffRecord, InboxPort, MandateState } from "./agent-ports.js";
import { Conflict, Forbidden, NotFound } from "./errors.js";
import type { Logger } from "./ports.js";

/** `ARCH-22d`. The drain's timing and limits, the named constants a test holds the relations of. */
export const MITIGATION_DRAIN = Object.freeze({
  /** The capability the tick invokes, and the job's name on its log lines. */
  job: "drain_mitigations",
  /** The host's schedule: the app's tick, every five minutes. */
  period_seconds: 300,
  /** How early or late the host may call one run. */
  jitter_seconds: 60,
  /** The mandates one `list_mandates` page reads. */
  page_size: 50,
  /** The most pages one run reads; the rest are read on the next run. */
  max_pages: 20,
  /** A run starts no new mitigation past this (`ARCH-22e`). */
  run_budget_seconds: 120,
  /** One mitigation act's worst case; the step bounds its own calls (`ERR-12`). */
  act_worst_case_seconds: 30,
  /** The kernel's mitigation envelope lifetime: one run's acts fit in it, with room for a retry. */
  envelope_seconds: 3600,
  /** A handoff's deadline from its post. */
  handoff_deadline_seconds: 7 * 24 * 3600,
});

export type MitigationDrainSettings = {
  -readonly [K in Exclude<keyof typeof MITIGATION_DRAIN, "job">]: number;
};

/** `ARCH-22d`: each relation the drain's timing holds, a line a test asserts. */
export function mitigationTimingRelations(settings: MitigationDrainSettings = MITIGATION_DRAIN): Record<string, boolean> {
  return {
    run_fits_in_a_period: settings.run_budget_seconds + settings.act_worst_case_seconds < settings.period_seconds,
    envelope_outlives_a_run: settings.envelope_seconds > settings.run_budget_seconds + settings.act_worst_case_seconds,
    envelope_spans_a_retry: settings.envelope_seconds >= 2 * (settings.period_seconds + settings.jitter_seconds),
  };
}

/** One open mitigation as `list_mandates` reports it to the app. */
export interface ReportedMitigation {
  readonly reservation_id: string;
  readonly agent_id: string;
  /** Qualified `<app>.<capability>` names. */
  readonly capabilities: readonly string[];
  readonly target: { readonly resource_type: string; readonly id: string } | null;
}

/** A mandate as the drain reads it from `list_mandates`. */
export interface MitigationMandate {
  readonly id: string;
  readonly grantor_sub: string;
  readonly state: MandateState;
  readonly open_mitigations?: readonly ReportedMitigation[];
}

/** The kernel side the drain reaches under the app's service token. Every method throws `KernelUnreachable`. */
export interface MitigationKernelPort {
  /**
   * `list_mandates`: the app's own agents' mandates in these states, newest
   * first; with `mitigations: "due"`, every mandate with a due mitigation of
   * this app's acts, by id, however old.
   */
  listMandates(args: {
    states: readonly MandateState[];
    mitigations?: "due";
    page: number;
    page_size: number;
    correlation_id: string;
  }): Promise<{ items: readonly MitigationMandate[]; total_items: number }>;
  /**
   * `open_mitigation_envelope`; a closed mitigation is `Conflict`
   * (`kernel.mitigation_closed`), one the kernel shows this app no
   * reservation for `NotFound`.
   */
  openMitigationEnvelope(args: { reservation_id: string; correlation_id: string }): Promise<{ envelope_id: string; expires_at: string }>;
}

/** What one mitigation act is handed: its envelope, whom it acts for, and the target. */
export interface MitigationActArgs {
  readonly envelope_id: string;
  readonly agent_sub: string;
  /** The grantor: the act's `acting_for`. */
  readonly grantor_sub: string;
  readonly target: { readonly resource_type: string; readonly id: string } | null;
  readonly reservation_id: string;
  readonly correlation_id: string;
}

/**
 * One mitigation act the app runs (`CAP-31c`): `capability` is its qualified
 * name. `readVersion` answers the target's version now, or `undefined` when
 * there is nothing left to clean up; `run` runs the act under that version
 * through the app's invoker, as the agent under the mitigation envelope, and
 * answers `version_mismatch` when the target moved, writing nothing.
 */
export interface MitigationStep {
  readonly capability: string;
  readVersion(args: MitigationActArgs): Promise<string | undefined>;
  /**
   * A money step may answer that the act must not run: the purchase was
   * delivered or paid, or its payment is disputed; or that it ran and sent
   * nothing, its refund staged for a person (`CAP-34e`).
   */
  run(args: MitigationActArgs & { readonly version: string }): Promise<"done" | "version_mismatch" | { readonly hand_off: "delivered" | "disputed" | "not_sent" }>;
  /**
   * `CAP-34e`: a money mitigation, a refund. It runs once its mandate expired
   * or was revoked; a pause or a replacement hands it off without running, and
   * every handoff it makes logs `refund_mitigation_handed_off`.
   */
  readonly money?: true;
}

/** Why a mitigation act was handed to a person instead of run. */
export type MitigationHandOffReason = "version_mismatch" | "no_step" | "refused" | "denied" | "paused" | "replaced" | "delivered" | "disputed" | "not_sent";

export interface MitigationDrainDeps {
  kernel: MitigationKernelPort;
  /** Ends a mitigation envelope once its acts ran or were handed off. */
  envelope: EnvelopePort;
  inbox: InboxPort;
  steps: readonly MitigationStep[];
  /** The running app: the handoff's app. */
  app: string;
  logger: Logger;
  now: () => Date;
  /** Tests may shorten the drain's limits. */
  settings?: Partial<MitigationDrainSettings>;
}

export interface MitigationDrainReport {
  readonly mandates: number;
  readonly open: number;
  /** Acts that ran on their target. */
  readonly ran: number;
  /** Acts handed to the sponsor: the version moved, or no step runs them. */
  readonly handed_off: number;
  /** Mitigations ended: every act ran, was handed off, or had nothing left to do. */
  readonly closed: number;
  /** Mitigations left open for the next run: an act or the kernel failed. */
  readonly retry: number;
  /** Not started: the run budget ran out. */
  readonly deferred: number;
}

const MANDATE_STATES: readonly MandateState[] = ["expired", "revoked", "active", "replaced"];

export function createMitigationDrain(deps: MitigationDrainDeps): (args: { correlation_id: string }) => Promise<MitigationDrainReport> {
  const { job: _job, ...defaults } = MITIGATION_DRAIN;
  const settings: MitigationDrainSettings = { ...defaults, ...deps.settings };
  const { logger } = deps;

  return async ({ correlation_id }) => {
    const started = deps.now();
    const counts = { mandates: 0, open: 0, ran: 0, handed_off: 0, closed: 0, retry: 0, deferred: 0 };
    const due: { mandate: MitigationMandate; mitigation: ReportedMitigation }[] = [];
    for (let page = 1; page <= settings.max_pages; page += 1) {
      const { items, total_items } = await deps.kernel.listMandates({
        states: MANDATE_STATES,
        mitigations: "due",
        page,
        page_size: settings.page_size,
        correlation_id,
      });
      counts.mandates += items.length;
      for (const mandate of items) for (const mitigation of mandate.open_mitigations ?? []) due.push({ mandate, mitigation });
      if (page * settings.page_size >= total_items || items.length === 0) break;
      // The rest are the next run's; the log says this run did not reach them.
      if (page === settings.max_pages) logger.internal("mitigation_drain_truncated", { correlation_id, pages: page, total_items });
    }
    counts.open = due.length;

    const handOff = async (args: MitigationActArgs, capability: string, reason: MitigationHandOffReason, money = false): Promise<void> => {
      const why = {
        version_mismatch: {
          found: "The target changed after the act, so the cleanup would overwrite someone else's change.",
          why_stopped: "A cleanup never overwrites a newer version.",
        },
        no_step: { found: "This app runs no step for that mitigation act.", why_stopped: "No step is wired for the act." },
        refused: { found: "The kernel refused to open the cleanup's envelope for this app.", why_stopped: "A refused cleanup is never retried." },
        denied: {
          found: "The app refused the cleanup's act under its envelope: it is outside what the mandate signed for it.",
          why_stopped: "A refused cleanup is never retried.",
        },
        paused: { found: "The agent is paused, so its mandate has not ended.", why_stopped: "A refund runs only once its mandate expired or was revoked." },
        replaced: {
          found: "The mandate was replaced: its agent may be paused under a successor that still stands.",
          why_stopped: "A refund runs only once its mandate expired or was revoked.",
        },
        delivered: { found: "The purchase was delivered or its supplier paid.", why_stopped: "A refund never runs for a delivered purchase." },
        disputed: { found: "The payment is disputed at the vendor.", why_stopped: "A disputed payment refuses every refund." },
        not_sent: {
          found: "The refund was not sent: it is outside what the mandate signs for, so it waits for a person's confirmation.",
          why_stopped: "A cleanup sends no money its mandate does not cover.",
        },
      }[reason];
      const handoff: HandoffRecord = {
        ask: `Clean up after an act on ${args.target === null ? "its target" : `${args.target.resource_type} ${args.target.id}`} once the mandate ended or the agent was paused.`,
        collected: `The act's reservation ${args.reservation_id} and its recorded mitigation ${capability}.`,
        found: why.found,
        why_stopped: why.why_stopped,
        recommended_step: "Review the target and clean it up by hand if it still needs it.",
      };
      await deps.inbox.post({
        kind: "handoff",
        app: deps.app,
        // One ref per reason: a later handoff for another reason reaches the person past the inbox's dedupe on its ref.
        ref_id: `mitigation:${args.reservation_id}:${capability}:${reason}`,
        rendered: `A cleanup after an agent's act was handed to you: ${handoff.found}`,
        // The kernel routes a mitigation handoff to the sponsor, else a kernel admin (`CAP-30f`).
        recipient_sub: args.grantor_sub,
        agent_sub: args.agent_sub,
        path: "mitigation",
        handoff,
        deadline: new Date(deps.now().getTime() + settings.handoff_deadline_seconds * 1000),
        correlation_id: args.correlation_id,
      });
      logger.internal(money ? "refund_mitigation_handed_off" : "agent_mitigation_handed_off", {
        correlation_id,
        reservation_id: args.reservation_id,
        capability,
        agent_sub: args.agent_sub,
        reason,
      });
      counts.handed_off += 1;
    };

    for (const { mandate, mitigation } of due) {
      if (deps.now().getTime() - started.getTime() >= settings.run_budget_seconds * 1000) {
        counts.deferred += 1;
        continue;
      }
      let envelopeId: string;
      try {
        envelopeId = (await deps.kernel.openMitigationEnvelope({ reservation_id: mitigation.reservation_id, correlation_id })).envelope_id;
      } catch (err) {
        // Closed by an overlapping run between the list and the open: nothing left here.
        if (err instanceof Conflict) {
          counts.closed += 1;
          continue;
        }
        // A permanent refusal: a retry would meet it every run, so a person has it instead (`CAP-31c`).
        if (err instanceof NotFound) {
          const refused: MitigationActArgs = {
            envelope_id: "",
            agent_sub: mitigation.agent_id,
            grantor_sub: mandate.grantor_sub,
            target: mitigation.target,
            reservation_id: mitigation.reservation_id,
            correlation_id,
          };
          try {
            for (const capability of mitigation.capabilities) await handOff(refused, capability, "refused");
          } catch {
            counts.retry += 1;
          }
          continue;
        }
        counts.retry += 1;
        continue;
      }
      const args: MitigationActArgs = {
        envelope_id: envelopeId,
        agent_sub: mitigation.agent_id,
        grantor_sub: mandate.grantor_sub,
        target: mitigation.target,
        reservation_id: mitigation.reservation_id,
        correlation_id,
      };
      let finished = true;
      for (const capability of mitigation.capabilities) {
        const step = deps.steps.find((candidate) => candidate.capability === capability);
        try {
          if (step === undefined) {
            await handOff(args, capability, "no_step");
            continue;
          }
          const money = step.money === true;
          // `CAP-34e`: a money mitigation runs on expiry or revocation. A replaced mandate is due when its chain ended or its agent was paused, which the listing does not tell apart, so a person has it.
          if (money && mandate.state !== "expired" && mandate.state !== "revoked") {
            await handOff(args, capability, mandate.state === "replaced" ? "replaced" : "paused", true);
            continue;
          }
          const version = await step.readVersion(args);
          if (version === undefined) continue;
          const outcome = await step.run({ ...args, version }).catch((err: unknown) => {
            // The app refused the act under its mitigation envelope (`CAP-31c`): every retry meets the same refusal, so a person has it.
            if (err instanceof Forbidden) return { hand_off: "denied" } as const;
            throw err;
          });
          if (outcome !== "done") {
            await handOff(args, capability, outcome === "version_mismatch" ? "version_mismatch" : outcome.hand_off, money);
            continue;
          }
          counts.ran += 1;
          logger.internal("agent_mitigation_ran", { correlation_id, reservation_id: mitigation.reservation_id, capability, agent_sub: mitigation.agent_id });
        } catch (err) {
          finished = false;
          logger.internal("agent_mitigation_step_failed", {
            correlation_id,
            reservation_id: mitigation.reservation_id,
            capability,
            agent_sub: mitigation.agent_id,
            error_name: err instanceof Error ? err.name : typeof err,
          });
        }
      }
      if (!finished) {
        counts.retry += 1;
        continue;
      }
      try {
        await deps.envelope.revoke({ envelope_id: envelopeId, reason: "revoked", correlation_id });
        counts.closed += 1;
      } catch {
        // Ran but not closed: the next run reopens the same envelope and finds nothing left to change.
        counts.retry += 1;
      }
    }

    const report: MitigationDrainReport = { ...counts };
    logger.internal("mitigation_drain_finished", { correlation_id, ...report });
    return report;
  };
}
