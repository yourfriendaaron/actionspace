// SECURITY: hands a vendor's effect result to the capability that returns it to a caller or a model, `contracts/security.md` "Security-sensitive paths".
/**
 * Step 7c (`CAP-35`): a capability declaring `respond` answers its caller
 * from the handler's validated output and each sent effect's result and
 * payload. Each result is ingested external text (`DATA-14`, `SEC-08`):
 * validated against its provider's `effect_results` schema and handed to
 * `respond` raw, so `respond` wraps what it returns (`SEC-08a`). `respond`
 * runs outside the unit with no context; its return is parsed against the
 * output schema. Nothing here logs or audits: the pipeline does, with the
 * reason alone, never the result.
 */
import type { z } from "zod";
import type { EffectResults, FailureState, RegisteredCapability } from "./descriptor.js";
import { DomainError } from "./errors.js";
import type { EffectPayload, EffectResult, ExternalEffect } from "./invocation-context.js";
import type { EffectRefusal } from "./ports.js";

/** One effect of the run with what its send returned; `held` is an effect the dispatch check kept unsent (`CAP-30b`). */
export interface EffectAnswer {
  readonly effect: ExternalEffect;
  readonly held: boolean;
  readonly result?: EffectResult;
  /** The staged payload: the effect's own at step 7b, the intent row's on a replay. */
  readonly payload?: EffectPayload;
}

/** Why step 7c gave no answer; each is a sent effect's, so the caller learns its outcome is not known to it. */
export type ResponseFailure = "result_invalid" | "respond_threw" | "output_invalid";

export type ResponseVerdict<O> =
  | { readonly ok: true; readonly output: O }
  | { readonly ok: false; readonly reason: ResponseFailure; readonly issue_count?: number };

/**
 * What the idempotency store keeps for a capability declaring `respond`
 * (`API-13`, `DATA-14`): the handler's output and each staged effect's
 * provider, target and key, so a replay reads the intent rows. Never a result:
 * that stays on the intent row alone. `effect_response` tags it, so a stored
 * output of the same shape is never read as one.
 */
interface StoredResponse {
  readonly effect_response: typeof STORED_RESPONSE_VERSION;
  readonly output: unknown;
  readonly effects: readonly ExternalEffect[];
}

const STORED_RESPONSE_VERSION = 1;

export function storedResponse(output: unknown, effects: readonly ExternalEffect[]): StoredResponse {
  // The payload stays on the intent row with the result: a replay reads both there.
  return {
    effect_response: STORED_RESPONSE_VERSION,
    output,
    effects: effects.map(({ provider, target, idempotency_key }) => ({ provider, target, idempotency_key })),
  };
}

/** `undefined` for anything `storedResponse` did not write, such as an output stored before the capability declared `respond`. */
export function readStoredResponse(value: unknown): StoredResponse | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { effect_response, output, effects } = value as Record<string, unknown>;
  if (effect_response !== STORED_RESPONSE_VERSION || !Array.isArray(effects)) return undefined;
  const read: ExternalEffect[] = [];
  for (const effect of effects as unknown[]) {
    if (effect === null || typeof effect !== "object") return undefined;
    const { provider, target, idempotency_key } = effect as Record<string, unknown>;
    if (typeof provider !== "string" || typeof target !== "string" || typeof idempotency_key !== "string") return undefined;
    read.push({ provider, target, idempotency_key });
  }
  return { effect_response: STORED_RESPONSE_VERSION, output, effects: read };
}

/**
 * `CAP-35`. A staged payload as the intent row keeps it: a deep, frozen JSON
 * copy; `undefined` when there is none; `null` when it is no plain JSON object
 * (an array, a class instance, a cycle, a `bigint`).
 */
export function effectPayloadCopy(payload: unknown): EffectPayload | undefined | null {
  if (payload === undefined) return undefined;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const proto: unknown = Object.getPrototypeOf(payload);
  if (proto !== Object.prototype && proto !== null) return null;
  let copy: unknown;
  try {
    copy = JSON.parse(JSON.stringify(payload));
  } catch {
    return null;
  }
  return deepFreeze(copy) as EffectPayload;
}

function deepFreeze(value: unknown): unknown {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/** The statuses a sender's declared refusal may carry: the request was refused, and the call took no effect. */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 404, 409, 422]);

/**
 * `CAP-35`. The refusal `err` is when it is a `DomainError` whose code
 * `failure_states` declares with the same status, one of `400`, `404`, `409`
 * or `422`: what the intent row keeps beside `failed`. `undefined` for any
 * other error, which stays the send's failure.
 */
export function declaredRefusal(err: unknown, failure_states: readonly FailureState[]): EffectRefusal | undefined {
  if (!(err instanceof DomainError)) return undefined;
  const state = failure_states.find((candidate) => candidate.code === err.code);
  if (state === undefined || state.status !== err.status || !REFUSAL_STATUSES.has(state.status)) return undefined;
  return { code: err.code, detail: err.detail };
}

/**
 * The refusal a row keeps, answered with the status the capability declares
 * for its code today; `undefined` when it no longer declares it as a refusal.
 */
export function refusalError(refusal: EffectRefusal, failure_states: readonly FailureState[]): DomainError | undefined {
  const state = failure_states.find((candidate) => candidate.code === refusal.code);
  if (state === undefined || !REFUSAL_STATUSES.has(state.status) || typeof refusal.detail !== "string") return undefined;
  return new DomainError({ code: refusal.code, status: state.status, detail: refusal.detail });
}

/**
 * The answer for `cap`, which declares `respond`. A provider is in the results
 * only when its effect was sent and its result parsed, as `{ result, payload }`
 * with the raw parsed result; a held one is absent, and so is a provider
 * `effect_results` does not name.
 */
export function respondAfterEffects<I extends z.ZodType, O extends z.ZodType>(
  cap: RegisteredCapability<I, O>,
  output: z.infer<O>,
  effects: readonly EffectAnswer[],
): ResponseVerdict<z.infer<O>> {
  const declared = cap.effect_results ?? {};
  const results: Record<string, { result: unknown; payload: EffectPayload | undefined }> = {};
  for (const { effect, held, result, payload } of effects) {
    if (held || !Object.hasOwn(declared, effect.provider)) continue;
    const parsed = declared[effect.provider]!.safeParse(result);
    if (!parsed.success) return { ok: false, reason: "result_invalid", issue_count: parsed.error.issues.length };
    results[effect.provider] = Object.freeze({ result: parsed.data, payload });
  }
  let built: unknown;
  try {
    built = cap.respond!(output, Object.freeze(results) as EffectResults);
  } catch {
    return { ok: false, reason: "respond_threw" };
  }
  // Synchronous by contract: a promise is no answer, even where the schema's fields are all optional.
  if (built instanceof Promise) {
    built.catch(() => undefined);
    return { ok: false, reason: "output_invalid", issue_count: 1 };
  }
  const answered = cap.output.safeParse(built);
  if (!answered.success) return { ok: false, reason: "output_invalid", issue_count: answered.error.issues.length };
  return { ok: true, output: answered.data };
}
