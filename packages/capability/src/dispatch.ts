// SECURITY: the live authority check before every effect a cloud agent causes; a wrong pass sends beyond what the requester authorised, `contracts/security.md` "Security-sensitive paths".
/**
 * The one effect dispatch path (as-fsy.11): step 7b asks `checkDispatch`
 * before every `EffectsPort.send`. For a cloud agent it re-reads the envelope
 * (the accountable person's `required_roles`, pause, revocation and, when
 * mandated, the mandate's state and any replacement, `CAP-30`); a held effect is
 * recorded `held` and kept by `holdEffect` in the app's `HeldEffectStore`,
 * whose drain (`held-effect-drain.ts`, ARCH-22) re-checks it, posts a
 * `held_effect` inbox item to the requester after one hour, and sends it once
 * the check passes. Anything but an `agent` principal passes the live check.
 * An optional `preDispatch` hook runs after a pass, for every caller
 * (`CAP-30g`): the money module's payee check (`money.ts`, `SEC-34a`). Its
 * terminal refusal fails the effect for good, never held or re-checked.
 *
 * The check is read fresh on every effect, never cached: a demotion, pause,
 * revocation or mandate end after admission stops the next effect, not only
 * the next call. A human take-over ends the envelope through
 * `EnvelopePort.revoke`, so the next effect reads `active: false` and is
 * held. Conformance holds that no other module calls `EffectsPort.send`
 * (`checkDispatchReach`). An own-account task never reaches here with an
 * effect: staging one is refused `403 out_of_scope` (`SEC-21f`), and one that
 * arrives all the same is held.
 */
import type { AuthzContext, OperatorContext } from "./context.js";
import type { RegisteredCapability } from "./descriptor.js";
import type { ExternalEffect } from "./invocation-context.js";
import type { CapabilityRuntimePorts } from "./ports.js";
import type { DispatchVerdict, EnvelopeIntrospection, EnvelopePort, HeldEffect } from "./agent-ports.js";
import { accountableSubOf } from "./agent-ports.js";
import type { AdmissionRegistry, AgentAdmission, MandatePolicies } from "./agent-admission.js";
import { endReplacedWider, policiesOf } from "./agent-admission.js";
import { liveAuthorityVerdict } from "./live-authority.js";
import type { LiveAuthorityVerdict } from "./live-authority.js";
import { storeErrorLogFields } from "./redact.js";

export type HoldVerdict = Extract<DispatchVerdict, { kind: "hold" }>;

/**
 * `CAP-30g`. A refusal no re-check can turn: the effect is recorded `failed`,
 * never held, and the act's task hands off at once. The check that refused
 * logged its own event.
 */
export interface TerminalRefusal {
  readonly kind: "refused";
  readonly reason: string;
}

/** What `checkDispatch` answers: the live check's pass or hold, or a pre-dispatch check's terminal refusal. */
export type DispatchCheckVerdict = DispatchVerdict | TerminalRefusal;

/**
 * `CAP-30g`. The optional check an effect passes after the live check and
 * before it leaves (the money module's payee check, `SEC-34a`). `envelope` is
 * the introspection the live check just read, absent for a caller that is no
 * cloud agent. A throw is a hold with `kernel_unreachable`: the hook fails
 * closed and the drain re-checks.
 */
export type PreDispatchCheck = (args: {
  readonly capability: string;
  readonly effect: ExternalEffect;
  readonly envelope?: EnvelopeIntrospection;
  readonly correlation_id: string;
}) => Promise<{ readonly kind: "pass" } | HoldVerdict | TerminalRefusal>;

/** Runs a pre-dispatch check; never throws. */
export async function runPreDispatch(
  check: PreDispatchCheck,
  args: Parameters<PreDispatchCheck>[0],
): Promise<DispatchCheckVerdict> {
  try {
    const verdict = await check(args);
    if (verdict.kind === "refused" && typeof verdict.reason === "string") return { kind: "refused", reason: verdict.reason };
    if (verdict.kind === "hold") return { kind: "hold", reason: verdict.reason };
    if (verdict.kind === "pass") return { kind: "pass" };
    return { kind: "hold", reason: "kernel_unreachable" };
  } catch {
    return { kind: "hold", reason: "kernel_unreachable" };
  }
}

/**
 * The live check at dispatch (`liveAuthorityVerdict` at point `dispatch`),
 * as a hold: a pause and a demotion hold by name, and every other refusal
 * (inactive, another envelope or agent, past `exp`, own account, a mandate
 * that ended, has not begun or was replaced wider) holds as
 * `envelope_inactive`.
 */
export function liveDispatchVerdict(
  introspection: EnvelopeIntrospection,
  expected: { envelope_id: string; agent_sub: string; now: Date; app?: string; policies?: MandatePolicies },
): DispatchVerdict {
  return asDispatchVerdict(liveVerdictAtDispatch(introspection, expected));
}

function liveVerdictAtDispatch(
  introspection: EnvelopeIntrospection,
  expected: { envelope_id: string; agent_sub: string; now: Date; app?: string; policies?: MandatePolicies },
): LiveAuthorityVerdict {
  return liveAuthorityVerdict(introspection, {
    at: expected.now,
    agent_sub: expected.agent_sub,
    envelope_id: expected.envelope_id,
    point: "dispatch",
    ...(expected.app === undefined ? {} : { app: expected.app }),
    ...(expected.policies === undefined ? {} : { policies: expected.policies }),
  });
}

function asDispatchVerdict(live: LiveAuthorityVerdict): DispatchVerdict {
  if (live.kind === "pass") return { kind: "pass" };
  if (live.reason === "agent_paused" || live.reason === "requester_demoted") return { kind: "hold", reason: live.reason };
  return { kind: "hold", reason: "envelope_inactive" };
}

/**
 * Introspects one envelope and applies the live check. Never throws: a kernel
 * failure, or no envelope port wired, is a `hold` with `kernel_unreachable`.
 * The drain calls it for each held effect; `checkDispatch` for each effect at
 * step 7b. The introspection is returned beside a verdict it answered.
 */
export async function introspectForDispatch(args: {
  envelope: EnvelopePort | undefined;
  envelope_id: string;
  agent_sub: string;
  now: Date;
  correlation_id: string;
  /** The running app and its mandate policies: a replaced mandate is compared by them. */
  app?: string;
  policies?: MandatePolicies;
}): Promise<{ verdict: DispatchVerdict; introspection?: EnvelopeIntrospection; replaced_wider?: true }> {
  if (args.envelope === undefined) return { verdict: { kind: "hold", reason: "kernel_unreachable" } };
  let introspection: EnvelopeIntrospection;
  try {
    introspection = await args.envelope.introspect({
      envelope_id: args.envelope_id,
      correlation_id: args.correlation_id,
    });
  } catch {
    // `KernelUnreachable`, or anything else the client threw: fail closed.
    return { verdict: { kind: "hold", reason: "kernel_unreachable" } };
  }
  try {
    const live = liveVerdictAtDispatch(introspection, args);
    const verdict = asDispatchVerdict(live);
    // A replacement wider than the running envelope: the caller ends it, so the task hands off (`CAP-31b`).
    return live.kind === "refused" && live.reason === "replaced_wider" ? { verdict, introspection, replaced_wider: true } : { verdict, introspection };
  } catch {
    // A malformed answer (a missing roles list) is no answer.
    return { verdict: { kind: "hold", reason: "kernel_unreachable" } };
  }
}

/**
 * Never throws: a kernel failure is a `hold` with `kernel_unreachable`. On a
 * pass, `preDispatch` runs too, for every caller (`CAP-30g`).
 */
export async function checkDispatch(args: {
  ports: CapabilityRuntimePorts;
  cap: RegisteredCapability;
  ctx: AuthzContext | OperatorContext;
  admission: AgentAdmission;
  effect: ExternalEffect;
  correlation_id: string;
  /** The app's registry: a replaced mandate is compared by its capabilities' `mandate_policy` (`CAP-31b`). */
  registry?: AdmissionRegistry;
  /** `CAP-30g`: the check an effect passes after the live check. */
  preDispatch?: PreDispatchCheck;
}): Promise<DispatchCheckVerdict> {
  const live = await liveCheckAtDispatch(args);
  if (live.verdict.kind !== "pass" || args.preDispatch === undefined) return live.verdict;
  return runPreDispatch(args.preDispatch, {
    capability: args.cap.name,
    effect: args.effect,
    ...(live.introspection === undefined ? {} : { envelope: live.introspection }),
    correlation_id: args.correlation_id,
  });
}

async function liveCheckAtDispatch(
  args: Parameters<typeof checkDispatch>[0],
): Promise<{ verdict: DispatchVerdict; introspection?: EnvelopeIntrospection }> {
  try {
    // Any call carrying an envelope is checked, so a token an app derives from
    // an agent's (its own `sub`, the agent's `envelope_id`) only narrows (`CAP-30b`).
    if (args.ctx.principal.type !== "agent" && args.ctx.envelope_id === undefined) return { verdict: { kind: "pass" } };
    // A call carrying an envelope reaches step 7b only admitted; anything else holds.
    if (args.admission.kind !== "admitted") return { verdict: { kind: "hold", reason: "envelope_inactive" } };
    const policies = args.registry === undefined ? undefined : policiesOf(args.registry);
    const { verdict, introspection, replaced_wider } = await introspectForDispatch({
      envelope: args.ports.agent_authority?.envelope,
      envelope_id: args.admission.envelope.envelope_id,
      agent_sub: args.admission.envelope.agent_sub,
      now: args.ports.now(),
      correlation_id: args.correlation_id,
      app: args.ports.app,
      ...(policies === undefined ? {} : { policies }),
    });
    // A replacement wider than the running envelope ends it, so the task hands off (`CAP-31b`).
    if (replaced_wider === true && introspection !== undefined) await endReplacedWider(args.ports, introspection, args.correlation_id);
    return introspection === undefined ? { verdict } : { verdict, introspection };
  } catch {
    return { verdict: { kind: "hold", reason: "kernel_unreachable" } };
  }
}

/** Whether a store did what it was asked, and the fields its error adds to the caller's log line when it threw. */
export interface StoreAnswer {
  readonly done: boolean;
  readonly error_fields?: ReturnType<typeof storeErrorLogFields>;
}

/** Asks a store; never throws. */
export async function askStore(ask: () => Promise<boolean>): Promise<StoreAnswer> {
  try {
    return { done: await ask() };
  } catch (err) {
    return { done: false, error_fields: storeErrorLogFields(err) };
  }
}

/**
 * Keeps a held effect for the drain. Returns false when it could not be kept
 * (no `held_effects` store, no admitted envelope, or the store failed): the
 * caller logs it, and the effect stays recorded `held` for reconciliation.
 * Never throws. The row's app is the running app (`ports.app`): the envelope
 * may carry another app's same-named capability, and the kernel holds the
 * inbox post to the app that runs the capability. `reservation_id` is a
 * money act's reservation, held until the effect's outcome: the drain
 * releases it when the effect ends without leaving (`CAP-18c`).
 */
export async function holdEffect(args: HoldEffectArgs): Promise<boolean> {
  return (await askToHold(args)).done;
}

interface HoldEffectArgs {
  ports: CapabilityRuntimePorts;
  cap: RegisteredCapability;
  admission: AgentAdmission;
  effect: ExternalEffect;
  verdict: HoldVerdict;
  reservation_id?: string;
  correlation_id: string;
}

/** `holdEffect` with what its store threw, for the pipeline's log line. */
export async function askToHold(args: HoldEffectArgs): Promise<StoreAnswer> {
  return askStore(async () => {
    const store = args.ports.agent_authority?.held_effects;
    if (store === undefined || args.admission.kind !== "admitted") return false;
    const envelope = args.admission.envelope;
    const held: HeldEffect = {
      ...(args.reservation_id === undefined ? {} : { reservation_id: args.reservation_id }),
      held_id: args.ports.newId(),
      app: args.ports.app,
      capability: args.cap.name,
      effect: {
        provider: args.effect.provider,
        target: args.effect.target,
        idempotency_key: args.effect.idempotency_key,
      },
      envelope_id: envelope.envelope_id,
      agent_sub: envelope.agent_sub,
      requester_sub: accountableSubOf(envelope),
      reason: args.verdict.reason,
      held_at: args.ports.now(),
      correlation_id: args.correlation_id,
    };
    await store.hold(held);
    return true;
  });
}

/** `CONN-19`: how long an indeterminate effect is reconciled before it reaches the grantor's inbox. */
export const RECONCILE_WINDOW_SECONDS = 24 * 3600;

/**
 * `dispatchEffect` alone calls it. Keeps an agent's effect whose outcome
 * went unobserved at step 7b for the reconciliation drain (`CONN-19`,
 * `DATA-14`): a row with reason
 * `indeterminate`, its reconcile window (`held_at` plus `window_seconds`,
 * default 24 hours) and the mandated act's reservation, which stays held
 * until the provider's answer settles or releases it. Answers not done when it
 * could not be kept (no store, no admitted envelope, or the store failed): the
 * caller logs it, and the intent row stays the reconciliation queue. Never
 * throws.
 */
export async function holdIndeterminate(args: {
  ports: CapabilityRuntimePorts;
  cap: RegisteredCapability;
  admission: AgentAdmission;
  effect: ExternalEffect;
  reservation_id?: string;
  window_seconds?: number;
  correlation_id: string;
}): Promise<StoreAnswer> {
  return askStore(async () => {
    const store = args.ports.agent_authority?.held_effects;
    if (store === undefined || args.admission.kind !== "admitted") return false;
    const envelope = args.admission.envelope;
    const heldAt = args.ports.now();
    const held: HeldEffect = {
      held_id: args.ports.newId(),
      app: args.ports.app,
      capability: args.cap.name,
      effect: {
        provider: args.effect.provider,
        target: args.effect.target,
        idempotency_key: args.effect.idempotency_key,
      },
      envelope_id: envelope.envelope_id,
      agent_sub: envelope.agent_sub,
      requester_sub: accountableSubOf(envelope),
      reason: "indeterminate",
      held_at: heldAt,
      correlation_id: args.correlation_id,
      reconcile_until: new Date(heldAt.getTime() + (args.window_seconds ?? RECONCILE_WINDOW_SECONDS) * 1000),
      ...(args.reservation_id === undefined ? {} : { reservation_id: args.reservation_id }),
    };
    await store.hold(held);
    return true;
  });
}
