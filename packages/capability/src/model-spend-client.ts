/**
 * The kernel's agent ledger as the app's `ModelSpendLedger` (as-fsy.5,
 * `CAP-18`): `POST`s to the kernel's reserve, settle and release routes under
 * a kernel-issued service token, never the inbound caller's (`SEC-13`,
 * `IDN-01`). The kernel holds the app to the service's binding, so a token
 * bound to another app is refused.
 *
 * Every route is idempotent (reserve on `operation_id`, settle and release on
 * `reservation_id`), so a call is retried once on no answer, `429` or `5xx`.
 * No answer, a `429` or a `5xx` throws `KernelUnreachable`; any other refusal
 * throws a plain error naming its status; the hooks fail closed on either
 * (contract note 1). A reserve's refusal for budget is an answer, not an error:
 * `200` with `{ ok: false, reason: "budget_exhausted", retry_after_seconds }`.
 * A `409` throws `Conflict` under the kernel's own code (`CAP-31a`):
 * `operation_settled` when the operation already took effect,
 * `currency_mismatch` when a settle names a currency the reservation does not
 * hold, else `operation_reused`.
 *
 * `createKernelAgentLedger` is the same client as the full `AgentLedger`
 * (`CAP-18b`): sandbox and act reservations, per-currency settles and a
 * release that marks an indeterminate effect.
 *
 * ```ts
 * // src/server.ts, the composition root
 * const ledger = createKernelAgentLedger({ endpoint: `${kernel}/v1/agent-ledger`, serviceToken, logger });
 * ```
 */
import type { AgentLedger, AgentReserveInput, ModelSpendLedger, MoneyReserve, ReserveVerdict } from "./agent-ports.js";
import { KernelUnreachable } from "./agent-ports.js";
import { DEFAULT_KERNEL_FETCH_TIMEOUT_MS, unreachableStatus } from "./audit-client.js";
import { Conflict } from "./errors.js";
import { fetchWithDeadline } from "./fetch-with-deadline.js";
import type { Logger } from "./ports.js";

export interface KernelModelSpendConfig {
  /** The kernel's agent-ledger base, `<kernel>/v1/agent-ledger`. */
  endpoint: string;
  /** Called per call because the token is short-lived (`JWT-05`). */
  serviceToken: () => Promise<string>;
  /** The call's budget in milliseconds, its retry included. Default 10 s (`DEFAULT_KERNEL_FETCH_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** Writes `outbound_call_failed` per failed attempt, target `kernel_model_spend` (`ARCH-21b`). */
  logger: Logger;
  fetch?: typeof globalThis.fetch;
}

/** A money act's movement as the reserve route takes it (`CAP-18c`). */
function moneyBody(money: MoneyReserve): Record<string, unknown> {
  return {
    direction: money.direction,
    currency: money.currency,
    amount_minor: money.amount_minor,
    ...(money.fee_ceiling === undefined ? {} : { fee_ceiling: { fixed_minor: money.fee_ceiling.fixed_minor, basis_points: money.fee_ceiling.basis_points } }),
    ...(money.refundable_minor === undefined ? {} : { refundable_minor: money.refundable_minor }),
    ...(money.mitigation === undefined ? {} : { mitigation: money.mitigation }),
    ...(money.confirmed === undefined ? {} : { confirmed: money.confirmed }),
  };
}

/** The reserve body for each kind; a model round's is slice 1's, with no `kind`. */
function reserveBody(input: AgentReserveInput): Record<string, unknown> {
  const common = {
    operation_id: input.operation_id,
    agent_sub: input.agent_sub,
    envelope_id: input.envelope_id,
    app: input.app,
    ...(input.parent_task_id === undefined ? {} : { parent_task_id: input.parent_task_id }),
    ...(input.task_id === undefined ? {} : { task_id: input.task_id }),
  };
  if (input.kind === "sandbox") {
    return {
      ...common,
      kind: "sandbox",
      ceiling_count: input.ceiling_count,
      ...(input.ceiling_micro === undefined ? {} : { ceiling_micro: input.ceiling_micro }),
      ...(input.currency === undefined ? {} : { currency: input.currency }),
      wall_clock_deadline: input.wall_clock_deadline.toISOString(),
    };
  }
  if (input.kind === "act") {
    return {
      ...common,
      kind: "act",
      mandate_id: input.mandate_id,
      ...(input.capability === undefined ? {} : { capability: input.capability }),
      payload_hash: input.payload_hash,
      amounts: input.amounts.map((a) => ({ currency: a.currency, amount_micro: a.amount_micro })),
      count: input.count,
      exposure_micro: input.exposure_micro,
      effect_deadline: input.effect_deadline.toISOString(),
      ...(input.mitigation === undefined ? {} : { mitigation: input.mitigation }),
      ...(input.money === undefined ? {} : { money: moneyBody(input.money) }),
    };
  }
  return {
    ...common,
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    amount_micro: input.amount_micro,
    currency: input.currency,
    round_deadline: input.round_deadline.toISOString(),
  };
}

/** The most of a `409`'s problem body that is read; the kernel's own is a few hundred bytes. */
const MAX_CONFLICT_BYTES = 16 * 1024;

/**
 * `doFetch`, its `409` bodies ended at the chunk that passes
 * `MAX_CONFLICT_BYTES` and the kernel's stream cancelled there. The declared
 * length goes, since `fetchWithDeadline` refuses a call on it, and an
 * oversized refusal is still a refusal, never an unreachable kernel.
 */
function boundingConflicts(doFetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await doFetch(input, init);
    if (response.status !== 409 || response.body === null) return response;
    let total = 0;
    const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        controller.enqueue(chunk);
        if (total > MAX_CONFLICT_BYTES) controller.terminate();
      },
    }));
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(bounded, { status: response.status, statusText: response.statusText, headers });
  };
}

/** What each code the kernel refuses an operation with means, in this client's words. */
const OPERATION_CONFLICTS = {
  operation_reused: "this operation id was reserved with another payload",
  operation_settled: "this business operation already took effect",
  currency_mismatch: "a settled amount is in a currency the reservation does not hold",
} as const;

/** The code at the head of the kernel's problem `detail`; any other body reads as `operation_reused`. */
async function operationConflict(response: Response): Promise<keyof typeof OPERATION_CONFLICTS> {
  try {
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_CONFLICT_BYTES) return "operation_reused";
    const body = JSON.parse(new TextDecoder().decode(bytes)) as { detail?: unknown } | null;
    const detail = body?.detail;
    if (typeof detail !== "string") return "operation_reused";
    return (["operation_settled", "currency_mismatch"] as const).find((code) => detail.startsWith(`${code}: `)) ?? "operation_reused";
  } catch {
    return "operation_reused";
  }
}

export function createKernelModelSpendLedger(config: KernelModelSpendConfig): ModelSpendLedger {
  return createKernelAgentLedger(config);
}

export function createKernelAgentLedger(config: KernelModelSpendConfig): AgentLedger {
  const doFetch = boundingConflicts(config.fetch ?? globalThis.fetch);
  const timeoutMs = config.timeoutMs ?? DEFAULT_KERNEL_FETCH_TIMEOUT_MS;
  const base = config.endpoint.replace(/\/+$/, "");

  const post = async (path: string, body: Record<string, unknown>, correlation_id: string): Promise<unknown> => {
    let response: Response;
    try {
      const token = await config.serviceToken();
      response = await fetchWithDeadline(`${base}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "x-correlation-id": correlation_id,
        },
        body: JSON.stringify(body),
        deadlineMs: timeoutMs,
        // Every route is idempotent on its id, so a repeated POST books once.
        retry: { methods: "all" },
        target: "kernel_model_spend",
        correlationId: correlation_id,
        fetch: doFetch,
        logger: config.logger,
      });
    } catch (err) {
      throw new KernelUnreachable("model_spend", err);
    }
    if (response.status === 409) {
      // `SEC-05`: one known code, never the body's text.
      const code = await operationConflict(response);
      throw new Conflict(code, `${OPERATION_CONFLICTS[code]}, correlation_id ${correlation_id}`);
    }
    if (!response.ok) {
      // `SEC-05`: identifiers only, never the body.
      await response.body?.cancel().catch(() => undefined);
      if (unreachableStatus(response.status)) throw new KernelUnreachable("model_spend", new Error(`status ${String(response.status)}`));
      throw new Error(`Model-spend ledger refused: status ${String(response.status)}, correlation_id ${correlation_id}.`);
    }
    return response.json().catch(() => undefined);
  };

  return {
    async reserve(args): Promise<ReserveVerdict> {
      const answer = await post("/reservations", reserveBody(args), args.correlation_id);
      const verdict = answer as Partial<{ ok: unknown; reservation_id: unknown; reason: unknown; retry_after_seconds: unknown }> | undefined;
      if (verdict?.ok === true && typeof verdict.reservation_id === "string") {
        return { ok: true, reservation_id: verdict.reservation_id };
      }
      if (
        verdict?.ok === false &&
        verdict.reason === "budget_exhausted" &&
        typeof verdict.retry_after_seconds === "number" &&
        Number.isSafeInteger(verdict.retry_after_seconds)
      ) {
        return { ok: false, reason: "budget_exhausted", retry_after_seconds: verdict.retry_after_seconds };
      }
      throw new Error(`Model-spend reserve malformed: correlation_id ${args.correlation_id}.`);
    },

    async settle(args): Promise<void> {
      await post(
        `/reservations/${encodeURIComponent(args.reservation_id)}/settle`,
        {
          ...(args.amount_micro === undefined ? {} : { amount_micro: args.amount_micro }),
          ...(args.amounts === undefined ? {} : { amounts: args.amounts.map((a) => ({ currency: a.currency, amount_micro: a.amount_micro })) }),
          ...(args.count === undefined ? {} : { count: args.count }),
          ...(args.vendor_total === undefined ? {} : { vendor_total: { currency: args.vendor_total.currency, amount_minor: args.vendor_total.amount_minor } }),
        },
        args.correlation_id,
      );
    },

    async release(args): Promise<void> {
      await post(
        `/reservations/${encodeURIComponent(args.reservation_id)}/release`,
        args.indeterminate === true ? { indeterminate: true } : {},
        args.correlation_id,
      );
    },
  };
}
