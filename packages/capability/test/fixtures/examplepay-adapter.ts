/**
 * A reference `PaymentProvider` adapter for a fictional vendor, ExamplePay,
 * whose wire is recorded in `examplepay-exchanges.json`: JSON bodies,
 * major-unit decimal strings for amounts, the idempotency key in a header and
 * the payable record in `metadata.record_ref`. `fault` gives the same adapter
 * with one deliberate defect, each of which the payment kit fails by a named
 * check or reports as a named warning (`ExamplePayWarnedFault`).
 */
import { currencyExponent, fetchWithDeadline, isMinorAmount, isPaymentRail, paymentDescriptionText } from "../../src/index.js";
import type { MoneyState, PaymentProvider, PaymentRail, PaymentRefusalReason, PaymentResult } from "../../src/index.js";
import type { PaymentKitDeps } from "../../src/testing.js";

export const EXAMPLEPAY_API = "https://api.examplepay.example.test/v1";
export const EXAMPLEPAY_API_KEY = "examplepay-kit-test-api-key";

export type ExamplePayFault = "fresh_key" | "dropped_record_ref" | "float_amount" | "wrong_exponent" | "refund_above_accepted" | "state_unmapped" | "account_thrown" | "account_status" | ExamplePayWarnedFault;

/** The defects no check of the kit's catches, each reported to its `on_warning`. */
export type ExamplePayWarnedFault =
  | "refund_unanswered_refused"
  | "refund_throws"
  | "refund_fresh_key"
  | "refund_in_major_units"
  | "payout_fresh_key"
  | "payout_in_major_units"
  | "cancel_unanswered_refused"
  | "status_throws"
  | "reconcile_unanswered_failed";

const LINK_STATES: Readonly<Record<string, MoneyState>> = {
  open: "pending",
  requires_action: "pending",
  paid: "succeeded",
  payment_failed: "failed",
  expired: "expired",
  cancelled: "expired",
  refunded: "refunded",
  partially_refunded: "partially_refunded",
  disputed: "disputed",
};

const PAYOUT_STATES: Readonly<Record<string, MoneyState>> = {
  processing: "pending",
  paid: "succeeded",
  failed: "failed",
  returned: "failed",
};

type Json = Record<string, unknown>;

type Answer = { readonly ok: true; readonly status: number; readonly body: Json } | { readonly ok: false; readonly result: PaymentResult<never>; readonly vendor_error?: string };

export function createExamplePayAdapter(fetch: typeof globalThis.fetch, deps: PaymentKitDeps, fault?: ExamplePayFault): PaymentProvider {
  const currencies = ["USD", "EUR", "JPY"] as const;
  const rails: readonly PaymentRail[] = ["card_link", "bank"];
  const remittance_max_length = 140;
  const exponentOf = (currency: string): number => (fault === "wrong_exponent" ? 2 : (currencyExponent(currency) ?? 2));

  const toMajor = (amount_minor: number, currency: string): string => {
    const exponent = exponentOf(currency);
    const digits = String(amount_minor).padStart(exponent + 1, "0");
    return exponent === 0 ? digits : `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
  };
  const toMinor = (value: unknown, currency: string): number => {
    const text = typeof value === "string" ? value : "0";
    const exponent = exponentOf(currency);
    if (fault === "float_amount") return Number(text) * 10 ** exponent;
    const [whole = "0", fraction = ""] = text.split(".");
    return Number(BigInt(whole + fraction.padEnd(exponent, "0").slice(0, exponent)));
  };
  const supported = (currency: string): boolean => (currencies as readonly string[]).includes(currency) && currencyExponent(currency) !== undefined;

  const send = async (method: string, path: string, body: Json | undefined, idempotency_key?: string): Promise<Answer> => {
    const headers: Record<string, string> = { authorization: `Bearer ${EXAMPLEPAY_API_KEY}`, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (idempotency_key !== undefined) headers["idempotency-key"] = fault === "fresh_key" ? globalThis.crypto.randomUUID() : idempotency_key;
    let response: Response;
    try {
      response = await fetchWithDeadline(`${EXAMPLEPAY_API}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        deadlineMs: 50,
        retry: false,
        logger: deps.logger,
        target: "examplepay",
        fetch,
      });
    } catch {
      // No answer, a network failure or a body past the cap: the vendor may have acted, so the same key is retried.
      return { ok: false, result: { outcome: "retryable" } };
    }
    let parsed: Json = {};
    try {
      const text = await response.text();
      parsed = text === "" ? {} : (JSON.parse(text) as Json);
    } catch {
      if (response.ok) return { ok: false, result: { outcome: "retryable", status: response.status } };
    }
    if (response.ok) return { ok: true, status: response.status, body: parsed };
    const error = (parsed.error ?? {}) as Json;
    if (fault === "account_thrown" && typeof error.message === "string") throw new Error(`ExamplePay refused: ${error.message}`);
    const vendor_error = typeof error.message === "string" ? error.message : undefined;
    const failed = (result: PaymentResult<never>): Answer => ({ ok: false, result, ...(vendor_error === undefined ? {} : { vendor_error }) });
    const status = response.status;
    if (status === 429 || status >= 500) {
      const retry = Number(response.headers.get("retry-after"));
      return failed(Number.isInteger(retry) && retry > 0 ? { outcome: "retryable", status, retry_after_seconds: retry } : { outcome: "retryable", status });
    }
    if (status === 404) return failed({ outcome: "refused", reason: "not_found", status });
    if (error.code === "idempotency_key_reused") return failed({ outcome: "refused", reason: "key_reused", status });
    return failed({ outcome: "refused", reason: "vendor_refused", status });
  };
  const metadata = (record_ref: string): Json => (fault === "dropped_record_ref" ? {} : { metadata: { record_ref } });

  return {
    name: "examplepay",
    rails,
    currencies,
    fee_ceilings: rails.flatMap((rail) => currencies.map((currency) => (rail === "card_link" ? { rail, currency, fixed_minor: 30, basis_points: 290 } : { rail, currency, fixed_minor: 25, basis_points: 0 }))),
    outcome_windows: { card_link: 3600, bank: 3 * 24 * 3600 },
    remittance_max_length,

    async createPaymentLink(request) {
      if (!supported(request.currency)) return { outcome: "refused", reason: "unsupported_currency" };
      if (!isMinorAmount(request.amount_minor)) return { outcome: "refused", reason: "invalid_amount" };
      const answer = await send(
        "POST",
        "/links",
        {
          amount: { value: toMajor(request.amount_minor, request.currency), currency: request.currency },
          description: paymentDescriptionText(request.description, remittance_max_length),
          expires_at: request.expires_at.toISOString(),
          single_use: true,
          ...metadata(request.record_ref),
        },
        request.idempotency_key,
      );
      if (!answer.ok) return answer.result;
      const { id, url, expires_at } = answer.body;
      if (typeof id !== "string" || typeof url !== "string") return { outcome: "retryable", status: answer.status };
      return { outcome: "accepted", payment_id: id, url, expires_at: typeof expires_at === "string" ? new Date(expires_at) : request.expires_at };
    },

    async cancelCollection(request) {
      const answer = await send("POST", `/links/${encodeURIComponent(request.payment_id)}/cancel`, {}, request.idempotency_key);
      if (!answer.ok && fault === "cancel_unanswered_refused") return { outcome: "refused", reason: "vendor_refused" };
      if (!answer.ok) return answer.result;
      return { outcome: "accepted", payment_id: request.payment_id };
    },

    async pay(request) {
      if (!isPaymentRail(request.rail) || request.rail !== "bank") return { outcome: "refused", reason: "unsupported_rail" };
      if (!supported(request.currency)) return { outcome: "refused", reason: "unsupported_currency" };
      if (!isMinorAmount(request.amount_minor)) return { outcome: "refused", reason: "invalid_amount" };
      const answer = await send(
        "POST",
        "/payouts",
        {
          amount: { value: fault === "payout_in_major_units" ? String(request.amount_minor) : toMajor(request.amount_minor, request.currency), currency: request.currency },
          destination: { instrument: request.instrument_ref, rail: request.rail },
          remittance: paymentDescriptionText(request.remittance, remittance_max_length),
          ...metadata(request.record_ref),
        },
        fault === "payout_fresh_key" ? globalThis.crypto.randomUUID() : request.idempotency_key,
      );
      if (!answer.ok) return answer.result;
      if (typeof answer.body.id !== "string") return { outcome: "retryable", status: answer.status };
      return { outcome: "accepted", payment_id: answer.body.id };
    },

    async refund(request) {
      if (!supported(request.currency)) return { outcome: "refused", reason: "unsupported_currency" };
      if (!isMinorAmount(request.amount_minor)) return { outcome: "refused", reason: "invalid_amount" };
      const answer = await send(
        "POST",
        "/refunds",
        { payment: request.payment_id, amount: { value: fault === "refund_in_major_units" ? String(request.amount_minor) : toMajor(request.amount_minor, request.currency), currency: request.currency }, ...metadata(request.record_ref) },
        fault === "refund_fresh_key" ? globalThis.crypto.randomUUID() : request.idempotency_key,
      );
      if (!answer.ok && answer.result.outcome === "retryable") {
        if (fault === "refund_throws") throw new Error("ExamplePay did not answer the refund.");
        if (fault === "refund_unanswered_refused") return { outcome: "refused", reason: "vendor_refused" };
      }
      if (!answer.ok) return answer.result;
      if (fault !== "refund_above_accepted" && answer.body.status === "failed") {
        return { outcome: "refused", reason: answer.body.failure_reason === "amount_exceeds_remaining" ? "exceeds_remainder" : "vendor_refused", status: answer.status };
      }
      if (typeof answer.body.id !== "string") return { outcome: "retryable", status: answer.status };
      return { outcome: "accepted", refund_id: answer.body.id };
    },

    async status(request) {
      const kind = request.rail === "card_link" ? "links" : "payouts";
      const answer = await send("GET", `/${kind}/${encodeURIComponent(request.payment_id)}`, undefined);
      if (!answer.ok) {
        if (fault === "status_throws" && answer.result.outcome === "retryable") throw new Error("ExamplePay did not answer the status.");
        if (fault === "account_status" && answer.vendor_error !== undefined) {
          return { outcome: "refused" as const, reason: answer.vendor_error as PaymentRefusalReason };
        }
        return answer.result;
      }
      const states = request.rail === "card_link" ? LINK_STATES : PAYOUT_STATES;
      const vendorState = String(answer.body.status);
      const state = fault === "state_unmapped" && vendorState === "requires_action" ? "failed" : Object.hasOwn(states, vendorState) ? states[vendorState] : undefined;
      if (state === undefined) return { outcome: "retryable", status: answer.status };
      const amount = (answer.body.amount ?? {}) as Json;
      const currency = typeof amount.currency === "string" ? amount.currency : "";
      const minorOf = (field: string): number => toMinor(((answer.body[field] ?? {}) as Json).value, currency);
      return {
        outcome: "accepted",
        state,
        currency,
        amount_minor: toMinor(amount.value, currency),
        refunded_minor: minorOf("refunded"),
        disputed_minor: minorOf("disputed"),
        fee_minor: minorOf("fee"),
      };
    },

    async reconcile(idempotency_key) {
      const answer = await send("GET", `/operations/${encodeURIComponent(idempotency_key)}`, undefined);
      if (!answer.ok && fault === "reconcile_unanswered_failed") return { outcome: "accepted", answer: "failed" };
      if (!answer.ok) return answer.result.outcome === "refused" && answer.result.reason === "not_found" ? { outcome: "accepted", answer: "failed" } : answer.result;
      const status = answer.body.status;
      return { outcome: "accepted", answer: status === "completed" ? "sent" : status === "failed" ? "failed" : "unknown" };
    },
  };
}
