/**
 * The reconcile kit (`CONN-19`): what a provider reached under a mandate must
 * pass before an app wires it. Its `EffectsPort` answers
 * `reconcile(idempotency_key)` with `sent`, `failed` or `unknown` for the
 * effect that key names, which the reconciliation drain asks hourly to settle
 * or release a held reservation. A provider that answers for some other key,
 * or the same for every key, would settle a reservation for an effect that
 * never left, or release one for an effect that did.
 *
 * The kit takes a factory for a fresh provider in a sandbox or test mode and
 * runs, under keys it makes for the run:
 *
 * 1. `reconcile` is implemented;
 * 2. an effect `send` took answers `sent`, again when asked twice and after a
 *    repeated send under the same key;
 * 3. a key never sent answers `failed` or `unknown`, never `sent`;
 * 4. every answer is one of the three;
 * 5. the vendor-gone case (`CONN-23`): an effect for `goneTarget`, a
 *    current-form id the vendor's test mode answers not-found for, throws
 *    capability's `Gone` (code `gone`), again on a repeat under a new key,
 *    so the work owed for it closes as `gone`. `Indeterminate` would retry it
 *    and any other throw would record it `failed`, both forever; a send that
 *    returns would record an effect that never landed; and `reconcile` for
 *    its key never answers `sent`.
 *
 * The provider's own types are handed in structurally, so the kit runs
 * against any adapter of `@yourfriendaaron/capability`'s `EffectsPort`.
 */

/** The effect the kit sends: an `ExternalEffect`. */
export interface ReconcileKitEffect {
  provider: string;
  target: string;
  idempotency_key: string;
}

/** A provider under test: its `EffectsPort`, with `reconcile`. */
export interface ReconcileKitProvider {
  /** The provider name its effects carry. */
  readonly provider: string;
  send(effect: ReconcileKitEffect, ctx: { readonly correlation_id: string; reportSpend(spend: unknown): void }): Promise<unknown>;
  /** `sent` may come as `{ outcome: "sent", result }`, the result the provider returned for the key (`CAP-35`). */
  reconcile?(idempotency_key: string): Promise<string | { readonly outcome: string; readonly result?: unknown }>;
}

/** A fresh provider in its sandbox or test mode. */
export type ReconcileKitFactory = () => ReconcileKitProvider | Promise<ReconcileKitProvider>;

export interface ReconcileKitOptions {
  /**
   * A target id in the provider's current form that its test mode answers
   * not-found for: an item deleted at the vendor, or one never made there.
   */
  readonly goneTarget: string;
}

export interface ReconcileKitResult {
  readonly ok: boolean;
  /** One plain sentence per failed check, naming it. */
  readonly failures: readonly string[];
}

const ANSWERS = new Set(["sent", "failed", "unknown"]);

/** The `sent` answer that carries the provider's result: an object with `outcome: "sent"` and an object `result`. */
function isSentWithResult(answer: unknown): boolean {
  if (answer === null || typeof answer !== "object") return false;
  const { outcome, result } = answer as Record<string, unknown>;
  return outcome === "sent" && result !== null && typeof result === "object" && !Array.isArray(result);
}

async function answerOf(provider: ReconcileKitProvider, key: string): Promise<string> {
  try {
    const answer: unknown = await provider.reconcile!(key);
    if (typeof answer === "string") return answer;
    if (isSentWithResult(answer)) return "sent";
    return `a ${typeof answer}`;
  } catch (err) {
    return `a throw (${err instanceof Error ? err.name : typeof err})`;
  }
}

/** Runs the kit against a fresh provider from `factory`; never throws for the provider's faults. */
export async function runReconcileKit(factory: ReconcileKitFactory, options: ReconcileKitOptions): Promise<ReconcileKitResult> {
  const failures: string[] = [];
  const provider = await factory();
  if (typeof provider.reconcile !== "function") {
    return { ok: false, failures: ["reconcile is not implemented: a provider reached under a mandate answers reconcile(idempotency_key) (CONN-19)."] };
  }
  const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const sentKey = `kit_${run}_sent`;
  const neverKey = `kit_${run}_never`;
  const effect: ReconcileKitEffect = { provider: provider.provider, target: `kit_target_${run}`, idempotency_key: sentKey };
  const ctx = { correlation_id: `kit_${run}`, reportSpend: () => {} };

  try {
    await provider.send(effect, ctx);
  } catch (err) {
    return { ok: false, failures: [`send threw (${err instanceof Error ? err.name : typeof err}) in the provider's test mode, so nothing could be reconciled.`] };
  }

  const first = await answerOf(provider, sentKey);
  const never = await answerOf(provider, neverKey);
  for (const [key, answer] of [["the sent key", first], ["a key never sent", never]] as const) {
    if (!ANSWERS.has(answer)) failures.push(`reconcile answered ${answer} for ${key}: the answers are sent, failed or unknown.`);
  }
  if (first !== "sent") failures.push(`reconcile answered ${first} for an effect the provider took: it answers sent for the key that names it.`);
  if (never === "sent") failures.push("reconcile answered sent for a key never sent: it answers for the effect the key names, never another.");
  const again = await answerOf(provider, sentKey);
  if (again !== first) failures.push(`reconcile answered ${first}, then ${again}, for the same key: one effect has one outcome.`);
  try {
    await provider.send(effect, ctx);
    const repeated = await answerOf(provider, sentKey);
    if (repeated !== "sent") failures.push(`reconcile answered ${repeated} after a repeated send under the same key: the repeat is the same effect.`);
  } catch (err) {
    failures.push(`a repeated send under the same key threw (${err instanceof Error ? err.name : typeof err}): the key makes it the same effect.`);
  }
  failures.push(...(await goneCase(provider, options?.goneTarget, run, ctx)));
  return { ok: failures.length === 0, failures };
}

/** `CONN-23`: a vendor not-found on a current-form id throws `Gone`, every time. */
async function goneCase(
  provider: ReconcileKitProvider,
  target: string | undefined,
  run: string,
  ctx: { readonly correlation_id: string; reportSpend(spend: unknown): void },
): Promise<string[]> {
  if (typeof target !== "string" || target.trim() === "") {
    return ["the vendor-gone case has no goneTarget: name a current-form id the provider's test mode answers not-found for, so the kit can prove its owed work closes as gone (CONN-23)."];
  }
  const failures: string[] = [];
  for (const attempt of ["first", "repeat"] as const) {
    const key = `kit_${run}_gone_${attempt}`;
    const outcome = await sendOutcome(provider, { provider: provider.provider, target, idempotency_key: key }, ctx);
    if (outcome !== "gone") {
      failures.push(
        `send ${outcome} for ${target}, which the vendor does not hold (the ${attempt} send): a vendor not-found on a current-form id throws Gone (code gone), so the work owed for it closes as gone, never retried as Indeterminate or recorded failed (CONN-23).`,
      );
      break;
    }
    const answer = await answerOf(provider, key);
    if (answer === "sent") failures.push(`reconcile answered sent for an effect to ${target}, which the vendor does not hold: nothing landed (CONN-23).`);
  }
  return failures;
}

/** `gone` for a throw with code `gone`; otherwise what send did, for the message. */
async function sendOutcome(
  provider: ReconcileKitProvider,
  effect: ReconcileKitEffect,
  ctx: { readonly correlation_id: string; reportSpend(spend: unknown): void },
): Promise<string> {
  try {
    await provider.send(effect, ctx);
    return "returned";
  } catch (err) {
    if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "gone") return "gone";
    return `threw ${err instanceof Error ? err.name : typeof err}${typeof (err as { code?: unknown })?.code === "string" ? ` (code ${(err as { code: string }).code})` : ""}`;
  }
}
