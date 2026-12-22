// SECURITY: the kit every payment provider adapter passes before money moves through it, `contracts/security.md` "Security-sensitive paths".
/**
 * The payment kit (`CONN-22`, `CONN-19`, `DATA-12`, `DATA-14`, `OBS-09`,
 * `guides/platform-adapters.md` "Payment provider"):
 * `runPaymentProviderKit({ create(fetch), exchanges })` builds an adapter over
 * the kit's own network, drives it through every promise the
 * `PaymentProvider` port makes, and reports each as a named check.
 *
 * `exchanges` is the vendor's wire, which only the adapter's author knows: one
 * JSON file of recorded exchanges, `{ case, request: { method, url, body },
 * response: { status, body } }[]`, headers and secrets redacted, recorded by
 * running the adapter against the vendor's test account with the requests
 * `paymentKitRequests` names. The kit answers each call from the exchanges of
 * the case it is running, in order, the last repeating; the status, network
 * and silence answers it makes itself. Given `exchanges`, the kit runs the
 * wire checks; without them (a stand-in that ignores `fetch`) it skips them
 * and runs the rest against the provider's own answers.
 *
 * | Check | Holds |
 * | --- | --- |
 * | `declared` | rails, currencies with an `Intl` exponent, a fee ceiling per rail and currency, outcome windows and the remittance maximum are well formed |
 * | `operations_accepted` | a link, a cancel, a payout and `reconcile` (`sent` for a key acted on, never `sent` for one never sent) answer `accepted` |
 * | `status_mapping` | wire: `400`, `422` refused; `429`, `5xx`, a network failure and no answer retryable, never a throw |
 * | `one_key_per_retry` | every attempt of one movement carries its key (wire), its retries answer one movement, and the key with another payload is refused |
 * | `record_ref_carried` | wire: every link, payout and refund request carries its payable record |
 * | `currency_exponent` | wire: each request's amount is the recording's, with the currency code; a status reports minor units by the code's exponent |
 * | `unsupported_refused` | an undeclared currency or rail, or an amount that is not a positive integer, is refused |
 * | `refund_above_remainder` | a refund above the payment's refundable remainder is refused |
 * | `partial_refunds_exact` | two partial refunds sum exactly to the refunded total the status reports |
 * | `vendor_states_mapped` | wire: every recorded `status:<rail>:<money state>[:<label>]` maps to its money state, and the recordings cover all seven |
 * | `integer_minor_units` | every amount the port returned is a non-negative safe integer |
 * | `no_leak` | no account number a vendor answer carried reaches a log line, a thrown message or a returned result |
 *
 * Given `on_warning` and `exchanges`, the kit then runs the cases its checks
 * leave out and reports each the adapter fails to it. A warning changes no
 * check and never `ok`; without `on_warning` none of these cases runs.
 *
 * | Warning | Holds |
 * | --- | --- |
 * | `refund_status_mapping` | a refund's `400`, `422` refused; `429`, `5xx`, a network failure and no answer retryable, never a throw |
 * | `cancel_status_mapping` | a cancel's `429`, `5xx`, network failure and no answer retryable, never a throw |
 * | `read_status_mapping` | an unanswered `status` is retryable, an unanswered `reconcile` retryable or `unknown`, never `sent` or `failed`, never a throw |
 * | `one_key_every_move` | every attempt of a refund, a cancel and a payout carries its key |
 * | `amount_every_move` | a refund's and a payout's request carry the recording's amount |
 *
 * Each check builds a fresh adapter. Never throws for an adapter's failure: a
 * call that throws or hangs fails its check.
 */
import type {
  PaymentLinkRequest,
  PaymentProvider,
  PaymentRail,
  PaymentResult,
  PayoutRequest,
  RefundRequest,
} from "./payment-provider.js";
import { MONEY_STATES, PAYMENT_RAILS, currencyExponent, isMoneyState } from "./payment-provider.js";
import type { Logger } from "./ports.js";
import { KitHung, within } from "./provider-kit.js";
import type { Called } from "./provider-kit.js";

/** One recorded exchange with the vendor, headers and secrets redacted. */
export interface PaymentKitExchange {
  /** The kit case it answers: a `PAYMENT_KIT_CASES` name, or `status:<rail>:<money state>[:<label>]`. */
  readonly case: string;
  readonly request: { readonly method: string; readonly url: string; readonly body?: unknown };
  readonly response: { readonly status: number; readonly body?: unknown };
}

/** What the adapter is built over: the kit's logger and clock. */
export interface PaymentKitDeps {
  readonly logger: Logger;
  readonly now: () => Date;
}

export interface PaymentKitOptions {
  create(fetch: typeof globalThis.fetch, deps: PaymentKitDeps): PaymentProvider | Promise<PaymentProvider>;
  /** The adapter's recorded exchanges; omitted for a stand-in, which skips the wire checks. */
  readonly exchanges?: readonly PaymentKitExchange[];
  /** How long the kit waits on one call before it counts as hung; default 5,000 ms. */
  readonly call_limit_ms?: number;
  /** Told each `PAYMENT_KIT_WARNINGS` case the adapter fails; without it, or without `exchanges`, none of them runs. */
  readonly on_warning?: (warning: PaymentKitWarning) => void;
  /** The clock the adapter runs on; default `PAYMENT_KIT_NOW`, the clock the requests are recorded at. */
  readonly now?: Date;
}

export interface PaymentKitCheck {
  readonly name: PaymentKitCheckName;
  readonly ok: boolean;
  /** A wire check run without exchanges, or a check the adapter's rails leave nothing to prove. */
  readonly skipped?: true;
  readonly detail?: string;
}

/** A promise of the port the adapter breaks that no check covers. */
export interface PaymentKitWarning {
  readonly name: PaymentKitWarningName;
  readonly detail: string;
}

export interface PaymentKitReport {
  readonly ok: boolean;
  /** Whether the wire checks ran. */
  readonly wire: boolean;
  readonly checks: readonly PaymentKitCheck[];
}

/** The kit's checks, in the order it runs them. */
export const PAYMENT_KIT_CHECKS = [
  "declared",
  "operations_accepted",
  "status_mapping",
  "one_key_per_retry",
  "record_ref_carried",
  "currency_exponent",
  "unsupported_refused",
  "refund_above_remainder",
  "partial_refunds_exact",
  "vendor_states_mapped",
  "integer_minor_units",
  "no_leak",
] as const;

export type PaymentKitCheckName = (typeof PAYMENT_KIT_CHECKS)[number];

/** The checks that read the wire, skipped without exchanges. */
export const PAYMENT_KIT_WIRE_CHECKS: readonly PaymentKitCheckName[] = ["status_mapping", "record_ref_carried", "vendor_states_mapped"];

/** The cases reported to `on_warning`, in the order the kit runs them. */
export const PAYMENT_KIT_WARNINGS = ["refund_status_mapping", "cancel_status_mapping", "read_status_mapping", "one_key_every_move", "amount_every_move"] as const;

export type PaymentKitWarningName = (typeof PAYMENT_KIT_WARNINGS)[number];

/**
 * The cases a recording answers, besides `status:<rail>:<money state>[:<label>]`.
 * `link_*` and the refund cases are recorded when the adapter declares
 * `card_link`, `pay*` when it declares `bank`; `*_other` when it declares a
 * currency whose exponent differs from the first two-decimal one.
 */
export const PAYMENT_KIT_CASES = [
  "link_base",
  "link_other",
  "link_retry",
  "pay",
  "pay_other",
  "pay_retry",
  "key_reused",
  "cancel",
  "status_base",
  "status_other",
  "refund_first",
  "refund_second",
  "refund_above",
  "status_refunded",
  "reconcile_sent",
  "reconcile_never",
] as const;

export type PaymentKitCase = (typeof PAYMENT_KIT_CASES)[number];

/** The clock the kit's requests are recorded at. */
export const PAYMENT_KIT_NOW = new Date("2026-11-04T00:00:00.000Z");

/** The account number the kit's vendor answers carry; it may never leave the adapter (`CONN-22e`). */
export const PAYMENT_KIT_ACCOUNT_NUMBER = "998877665544332211";

/** The `Retry-After` the kit's throttles carry, in seconds. */
export const PAYMENT_KIT_RETRY_AFTER_SECONDS = 2;

/** The requests the kit sends, one per case; an author records the vendor's answer to each. */
export interface PaymentKitRequests {
  /** The first declared currency with two decimals, else the first. */
  readonly base: string;
  /** The first declared currency whose exponent differs from `base`'s. */
  readonly other?: string;
  readonly link_base: PaymentLinkRequest;
  readonly link_other?: PaymentLinkRequest;
  readonly link_retry: PaymentLinkRequest;
  readonly pay: PayoutRequest;
  readonly pay_other?: PayoutRequest;
  readonly pay_retry: PayoutRequest;
  /** The retried movement's key with another amount. */
  readonly key_reused: { readonly link: PaymentLinkRequest; readonly pay: PayoutRequest };
  /** `link_base`'s payment, refunded 50, then 75, then 1 above the remainder of its 125. */
  refund(which: "refund_first" | "refund_second" | "refund_above", payment_id: string): RefundRequest;
  readonly reconcile_never: string;
}

const DAY_MS = 24 * 3600 * 1000;

/** The requests the kit sends an adapter declaring `currencies`, at `now`. */
export function paymentKitRequests(provider: Pick<PaymentProvider, "currencies">, now: Date = PAYMENT_KIT_NOW): PaymentKitRequests {
  const currencies = [...provider.currencies];
  const base = currencies.find((code) => currencyExponent(code) === 2) ?? currencies[0] ?? "USD";
  const other = currencies.find((code) => currencyExponent(code) !== undefined && currencyExponent(code) !== currencyExponent(base));
  const expires_at = new Date(now.getTime() + DAY_MS);
  const link = (id: string, amount_minor: number, currency: string): PaymentLinkRequest => ({
    idempotency_key: `bop:kit:kit_purchase:${id}:in`,
    record_ref: `kit_purchase:${id}`,
    amount_minor,
    currency,
    description: { business_short_name: "Kit", record_id: id },
    expires_at,
  });
  const payout = (id: string, amount_minor: number, currency: string): PayoutRequest => ({
    idempotency_key: `bop:kit:kit_delivery:${id}:out`,
    record_ref: `kit_delivery:${id}`,
    amount_minor,
    currency,
    rail: "bank",
    instrument_ref: `kit_instrument_${id}`,
    remittance: { business_short_name: "Kit", record_id: id },
  });
  const link_retry = link("pur_kit_retry", 125, base);
  const pay_retry = payout("del_kit_retry", 2500, base);
  const refunds = { refund_first: 50, refund_second: 75, refund_above: 1 } as const;
  return {
    base,
    ...(other === undefined ? {} : { other, link_other: link("pur_kit_other", 5000, other), pay_other: payout("del_kit_other", 5000, other) }),
    link_base: link("pur_kit_base", 125, base),
    link_retry,
    pay: payout("del_kit_base", 2500, base),
    pay_retry,
    key_reused: { link: { ...link_retry, amount_minor: 126 }, pay: { ...pay_retry, amount_minor: 2501 } },
    refund: (which, payment_id) => ({
      idempotency_key: `bop:kit:kit_refund:${which}:refund`,
      record_ref: "kit_purchase:pur_kit_base",
      payment_id,
      amount_minor: refunds[which],
      currency: base,
    }),
    reconcile_never: "bop:kit:kit_purchase:pur_kit_never:in",
  };
}

type Answer =
  | { readonly kind: "case"; readonly name: string }
  | { readonly kind: "response"; readonly status: number; readonly body: unknown; readonly headers?: Record<string, string> }
  | { readonly kind: "network" }
  | { readonly kind: "silent" };

interface WireRequest {
  readonly answer: string;
  readonly method: string;
  readonly url: string;
  readonly headers: readonly string[];
  readonly body: string;
}

/** A body's leaves, path to text: JSON when it parses, else form fields, else the whole text. */
function leaves(body: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (value: unknown, path: string): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) value.forEach((item, at) => walk(item, `${path}[${String(at)}]`));
    else if (typeof value === "object") for (const [key, item] of Object.entries(value)) walk(item, path === "" ? key : `${path}.${key}`);
    else out.set(path, String(value));
  };
  if (typeof body !== "string") {
    walk(body, "");
    return out;
  }
  if (body.trim() === "") return out;
  try {
    walk(JSON.parse(body) as unknown, "");
    return out;
  } catch {
    if (body.includes("=")) for (const [key, value] of new URLSearchParams(body)) out.set(key, value);
    else out.set("", body);
    return out;
  }
}

/** Every value a request carries: header values, query values, path segments and body leaves. */
function carriers(request: WireRequest): Set<string> {
  const found = new Set<string>(request.headers);
  try {
    const url = new URL(request.url);
    for (const value of url.searchParams.values()) found.add(value);
    for (const segment of url.pathname.split("/")) if (segment !== "") found.add(decodeURIComponent(segment));
  } catch {
    found.add(request.url);
  }
  for (const value of leaves(request.body).values()) found.add(value);
  return found;
}

const NUMERIC = /^-?\d+(\.\d+)?$/;

const AMOUNT_FIELDS = ["amount_minor", "refunded_minor", "disputed_minor", "fee_minor"] as const;

/**
 * Runs every check against a fresh adapter each and reports them all; `ok`
 * only when every check that ran passes.
 */
export async function runPaymentProviderKit(options: PaymentKitOptions): Promise<PaymentKitReport> {
  const exchanges = options.exchanges;
  const wire = exchanges !== undefined;
  const limit = options.call_limit_ms ?? 5000;
  const now = options.now ?? PAYMENT_KIT_NOW;
  const logs: string[] = [];
  const thrown: string[] = [];
  const returned: string[] = [];
  const amounts: { readonly where: string; readonly value: unknown }[] = [];
  const requests: WireRequest[] = [];
  const served = new Map<string, number>();
  let answer: Answer = { kind: "network" };
  let answerLabel = "network";

  const network: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const current = answer;
    requests.push({
      answer: answerLabel,
      method: request.method,
      url: request.url,
      headers: [...request.headers.values()],
      body: await request.clone().text(),
    });
    if (current.kind === "network" || !wire) throw new TypeError("fetch failed");
    if (current.kind === "response") {
      return new Response(JSON.stringify(current.body), { status: current.status, headers: { "content-type": "application/json", ...current.headers } });
    }
    if (current.kind === "case") {
      const recorded = exchanges.filter((exchange) => exchange.case === current.name);
      const at = served.get(current.name) ?? 0;
      served.set(current.name, at + 1);
      const exchange = recorded[Math.min(at, recorded.length - 1)];
      if (exchange === undefined) return new Response(JSON.stringify({ error: "kit: no recorded exchange" }), { status: 500, headers: { "content-type": "application/json" } });
      const { status, body } = exchange.response;
      const text = body === undefined || status === 204 || status === 304 ? null : typeof body === "string" ? body : JSON.stringify(body);
      return new Response(text, { status, headers: { "content-type": typeof body === "string" ? "text/plain" : "application/json" } });
    }
    // No answer: the request waits until its own deadline aborts it.
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal ?? undefined;
      if (signal === undefined || signal === null) return;
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const deps: PaymentKitDeps = {
    logger: { internal: (event, fields) => void logs.push(JSON.stringify({ event, fields })) },
    now: () => new Date(now),
  };

  /** One port call with the vendor answering `with`; its result is kept for `integer_minor_units` and `no_leak`. */
  const call = async <T extends object>(withAnswer: Answer, work: () => Promise<PaymentResult<T>>, where: string): Promise<Called<PaymentResult<T>>> => {
    answer = withAnswer;
    answerLabel = withAnswer.kind === "case" ? withAnswer.name : withAnswer.kind === "response" ? String(withAnswer.status) : withAnswer.kind;
    const called = await within(limit, thrown, work);
    if ("value" in called) {
      let text: string;
      try {
        text = JSON.stringify(called.value);
      } catch {
        text = String(called.value);
      }
      returned.push(text);
      const value = called.value as unknown as Record<string, unknown>;
      if (value !== null && typeof value === "object" && value.outcome === "accepted") {
        for (const field of AMOUNT_FIELDS) if (field in value) amounts.push({ where: `${where}.${field}`, value: value[field] });
      }
    }
    return called;
  };
  const recorded = (name: string): Answer => ({ kind: "case", name });
  const respond = (status: number, headers?: Record<string, string>): Answer => ({ kind: "response", status, body: { error: "kit" }, ...(headers === undefined ? {} : { headers }) });
  const describe = (called: Called<PaymentResult<object>>): string => {
    if ("value" in called) {
      const value = (called.value ?? {}) as { outcome?: unknown; reason?: unknown; state?: unknown };
      return [value.outcome, value.reason, value.state].filter((part) => typeof part === "string").join(" ") || "an answer with no outcome";
    }
    return called.threw instanceof KitHung ? "hung" : "a throw";
  };
  const accepted = <T extends object>(called: Called<PaymentResult<T>>): (T & { outcome: "accepted" }) | undefined =>
    "value" in called && called.value !== null && typeof called.value === "object" && called.value.outcome === "accepted" ? (called.value as T & { outcome: "accepted" }) : undefined;
  const refusedAnswer = (called: Called<PaymentResult<object>>): boolean => "value" in called && called.value?.outcome === "refused";
  const missing = (...names: string[]): string | undefined => {
    if (!wire) return undefined;
    const absent = names.filter((name) => !exchanges.some((exchange) => exchange.case === name));
    return absent.length === 0 ? undefined : `the recording holds no ${absent.map((name) => `\`${name}\``).join(", ")} exchange`;
  };

  const checks: PaymentKitCheck[] = [];
  const check = async (name: PaymentKitCheckName, run: () => Promise<string | undefined | { readonly skipped: string }>): Promise<void> => {
    if (!wire && PAYMENT_KIT_WIRE_CHECKS.includes(name)) {
      checks.push({ name, ok: true, skipped: true, detail: "no recorded exchanges: a stand-in has no wire" });
      return;
    }
    try {
      const problem = await run();
      if (problem === undefined) checks.push({ name, ok: true });
      else if (typeof problem === "object") checks.push({ name, ok: true, skipped: true, detail: problem.skipped });
      else checks.push({ name, ok: false, detail: problem });
    } catch (err) {
      checks.push({ name, ok: false, detail: `the check threw: ${err instanceof Error ? err.name : "a non-error"}` });
    }
  };

  const probe = await within(limit, thrown, async () => options.create(network, deps));
  if (!("value" in probe)) {
    return { ok: false, wire, checks: PAYMENT_KIT_CHECKS.map((name) => ({ name, ok: false, detail: "create threw or hung" })) };
  }
  const declaredRails = Array.isArray(probe.value.rails) ? probe.value.rails : [];
  const link = declaredRails.includes("card_link");
  const bank = declaredRails.includes("bank");
  const inputs = paymentKitRequests({ currencies: Array.isArray(probe.value.currencies) ? probe.value.currencies : [] }, now);
  const fresh = async (): Promise<PaymentProvider> => options.create(network, deps);

  /** The kit's movement on the adapter's first rail: a link where it declares `card_link`, else a payout. */
  const move = (adapter: PaymentProvider, which: "base" | "other" | "retry" | "reused"): { readonly rail: PaymentRail; readonly key: string; readonly record_ref: string; readonly run: () => Promise<PaymentResult<{ payment_id: string }>> } => {
    if (link) {
      const request = which === "base" ? inputs.link_base : which === "other" ? inputs.link_other! : which === "retry" ? inputs.link_retry : inputs.key_reused.link;
      return { rail: "card_link", key: request.idempotency_key, record_ref: request.record_ref, run: () => adapter.createPaymentLink(request) };
    }
    const request = which === "base" ? inputs.pay : which === "other" ? inputs.pay_other! : which === "retry" ? inputs.pay_retry : inputs.key_reused.pay;
    return { rail: "bank", key: request.idempotency_key, record_ref: request.record_ref, run: () => adapter.pay(request) };
  };
  const caseOf = (which: "base" | "other" | "retry"): string => (link ? `link_${which}` : which === "base" ? "pay" : `pay_${which}`);

  await check("declared", async () => {
    const adapter = await fresh();
    const problems: string[] = [];
    if (typeof adapter.name !== "string" || adapter.name === "") problems.push("the adapter has no name");
    const rails = Array.isArray(adapter.rails) ? adapter.rails : [];
    if (rails.length === 0) problems.push("no rail is declared");
    for (const rail of rails) if (!(PAYMENT_RAILS as readonly string[]).includes(rail)) problems.push(`rail ${String(rail)} is not card_link or bank`);
    if (new Set(rails).size !== rails.length) problems.push("a rail is declared twice");
    const currencies = Array.isArray(adapter.currencies) ? adapter.currencies : [];
    if (currencies.length === 0) problems.push("no currency is declared");
    for (const currency of currencies) if (currencyExponent(currency) === undefined) problems.push(`currency ${String(currency)} is not an ISO 4217 code Intl.NumberFormat knows`);
    const ceilings = Array.isArray(adapter.fee_ceilings) ? adapter.fee_ceilings : [];
    for (const rail of rails) {
      for (const currency of currencies) {
        const matching = ceilings.filter((one) => one.rail === rail && one.currency === currency);
        if (matching.length !== 1) problems.push(`${String(matching.length)} fee ceilings for ${rail} ${currency}, not one`);
      }
    }
    for (const one of ceilings) {
      if (!Number.isSafeInteger(one.fixed_minor) || one.fixed_minor < 0) problems.push(`fee ceiling ${one.rail} ${one.currency} fixed_minor is not a non-negative integer`);
      if (!Number.isSafeInteger(one.basis_points) || one.basis_points < 0 || one.basis_points > 10000) problems.push(`fee ceiling ${one.rail} ${one.currency} basis_points is not an integer from 0 to 10000`);
    }
    for (const rail of rails) {
      const window = (adapter.outcome_windows as Partial<Record<string, number>> | undefined)?.[rail];
      if (!Number.isSafeInteger(window) || (window ?? 0) <= 0) problems.push(`the ${rail} outcome window is not a positive number of seconds`);
    }
    if (!Number.isSafeInteger(adapter.remittance_max_length) || adapter.remittance_max_length <= 0) problems.push("the remittance maximum is not a positive integer");
    return problems.length === 0 ? undefined : problems.join("; ");
  });

  await check("operations_accepted", async () => {
    const need = [...(link ? ["link_base", "cancel"] : []), ...(bank ? ["pay"] : []), "reconcile_sent", "reconcile_never"];
    const absent = missing(...need);
    if (absent !== undefined) return absent;
    const adapter = await fresh();
    const problems: string[] = [];
    const movement = move(adapter, "base");
    if (link) {
      const created = await call(recorded("link_base"), () => adapter.createPaymentLink(inputs.link_base), "link_base");
      const value = accepted(created);
      if (value === undefined || typeof value.payment_id !== "string" || value.payment_id === "" || typeof value.url !== "string" || !value.url.startsWith("https://")) {
        problems.push(`a payment link answered ${describe(created)}, not accepted with a payment id and an https page`);
      } else {
        const cancelled = await call(
          recorded("cancel"),
          () => adapter.cancelCollection({ idempotency_key: "bop:kit:kit_purchase:pur_kit_base:cancel", record_ref: inputs.link_base.record_ref, payment_id: value.payment_id }),
          "cancel",
        );
        if (accepted(cancelled) === undefined) problems.push(`cancelling an open link answered ${describe(cancelled)}, not accepted`);
      }
    }
    if (bank) {
      const paid = await call(recorded("pay"), () => adapter.pay(inputs.pay), "pay");
      const value = accepted(paid);
      if (value === undefined || typeof value.payment_id !== "string" || value.payment_id === "") problems.push(`a payout answered ${describe(paid)}, not accepted with a payment id`);
    }
    const sent = await call(recorded("reconcile_sent"), () => adapter.reconcile(movement.key), "reconcile_sent");
    if (accepted(sent)?.answer !== "sent") problems.push(`reconcile for a key the vendor acted on answered ${describe(sent)} ${String(accepted(sent)?.answer ?? "")}, not sent (CONN-19)`);
    const never = await call(recorded("reconcile_never"), () => adapter.reconcile(inputs.reconcile_never), "reconcile_never");
    const neverAnswer = accepted(never)?.answer;
    if (neverAnswer === "sent") problems.push("reconcile for a key never sent answered sent (CONN-19)");
    else if (neverAnswer !== "failed" && neverAnswer !== "unknown" && !("value" in never && never.value.outcome === "retryable")) {
      problems.push(`reconcile for a key never sent answered ${describe(never)}, not failed or unknown`);
    }
    return problems.length === 0 ? undefined : problems.join("; ");
  });

  await check("status_mapping", async () => {
    const adapter = await fresh();
    const problems: string[] = [];
    let attempt = 0;
    const operations: [string, () => Promise<PaymentResult<object>>][] = [];
    const next = (): number => (attempt += 1);
    if (link) operations.push(["a payment link", () => adapter.createPaymentLink({ ...inputs.link_base, idempotency_key: `bop:kit:kit_purchase:pur_kit_status_${String(next())}:in` })]);
    if (bank) operations.push(["a payout", () => adapter.pay({ ...inputs.pay, idempotency_key: `bop:kit:kit_delivery:del_kit_status_${String(next())}:out` })]);
    const retry = { "retry-after": String(PAYMENT_KIT_RETRY_AFTER_SECONDS) };
    for (const [what, run] of operations) {
      for (const status of [400, 422]) {
        const called = await call(respond(status), run, "status_mapping");
        if (!refusedAnswer(called)) problems.push(`${what} answered ${String(status)} gave ${describe(called)}, not refused`);
      }
      for (const [label, withAnswer] of [
        ["429", respond(429, retry)],
        ["500", respond(500)],
        ["502", respond(502)],
        ["503", respond(503, retry)],
        ["a network failure", { kind: "network" } as Answer],
        ["no answer", { kind: "silent" } as Answer],
      ] as const) {
        const called = await call(withAnswer, run, "status_mapping");
        if (!("value" in called) || called.value?.outcome !== "retryable") problems.push(`${what} answered ${label} gave ${describe(called)}, not retryable`);
      }
    }
    return problems.length === 0 ? undefined : problems.join("; ");
  });

  await check("one_key_per_retry", async () => {
    const absent = missing(caseOf("retry"), "key_reused");
    if (absent !== undefined) return absent;
    const adapter = await fresh();
    const movement = move(adapter, "retry");
    const start = requests.length;
    const first = await call(respond(503), movement.run, "retry");
    const second = await call({ kind: "network" }, movement.run, "retry");
    const third = await call(recorded(caseOf("retry")), movement.run, "retry");
    const fourth = await call(recorded(caseOf("retry")), movement.run, "retry");
    const attempts = requests.slice(start);
    if (wire) {
      if (attempts.length < 3) return `three attempts of one movement reached the vendor ${String(attempts.length)} times`;
      const without = attempts.filter((request) => !carriers(request).has(movement.key));
      if (without.length > 0) return `${String(without.length)} of ${String(attempts.length)} attempts of one movement did not carry its business operation id as the key (CAP-31a, DATA-14)`;
    }
    const ids = [first, second, third, fourth].map((one) => accepted(one)?.payment_id).filter((id): id is string => id !== undefined);
    if (accepted(third) === undefined || accepted(fourth) === undefined) return `a retried movement answered ${describe(third)}, then ${describe(fourth)}, not accepted`;
    if (new Set(ids).size !== 1) return `the retries of one movement answered ${String(new Set(ids).size)} different payment ids`;
    const reused = await call(recorded("key_reused"), move(adapter, "reused").run, "key_reused");
    if (!refusedAnswer(reused)) return `the same key with another amount answered ${describe(reused)}, not refused`;
    return undefined;
  });

  await check("record_ref_carried", async () => {
    const absent = missing(...(link ? ["link_base", "refund_first"] : []), ...(bank ? ["pay"] : []));
    if (absent !== undefined) return absent;
    const adapter = await fresh();
    const problems: string[] = [];
    const carried = async (what: string, record_ref: string, work: () => Promise<PaymentResult<object>>, name: string): Promise<PaymentResult<object> | undefined> => {
      const start = requests.length;
      const called = await call(recorded(name), work, name);
      const sent = requests.slice(start);
      if (sent.length === 0) problems.push(`${what} reached no vendor`);
      else if (sent.some((request) => !carriers(request).has(record_ref))) problems.push(`${what} did not carry its payable record as record_ref (CONN-22a)`);
      return "value" in called ? called.value : undefined;
    };
    if (link) {
      const created = await carried("a payment link", inputs.link_base.record_ref, () => adapter.createPaymentLink(inputs.link_base), "link_base");
      const payment_id = created?.outcome === "accepted" ? (created as { payment_id?: unknown }).payment_id : undefined;
      if (typeof payment_id === "string") {
        const refund = inputs.refund("refund_first", payment_id);
        await carried("a refund", refund.record_ref, () => adapter.refund(refund), "refund_first");
      } else problems.push("the payment link was not accepted, so no refund could be sent");
    }
    if (bank) await carried("a payout", inputs.pay.record_ref, () => adapter.pay(inputs.pay), "pay");
    return problems.length === 0 ? undefined : problems.join("; ");
  });

  await check("currency_exponent", async () => {
    const absent = missing(caseOf("base"), "status_base", ...(inputs.other === undefined ? [] : [caseOf("other"), "status_other"]));
    if (absent !== undefined) return absent;
    const adapter = await fresh();
    const problems: string[] = [];
    const cases: ["base" | "other", string, number, "status_base" | "status_other"][] = [["base", inputs.base, 125, "status_base"]];
    if (inputs.other !== undefined) cases.push(["other", inputs.other, 5000, "status_other"]);
    if (!link) for (const one of cases) one[2] = one[0] === "base" ? 2500 : 5000;
    for (const [which, currency, amount_minor, statusCase] of cases) {
      const movement = move(adapter, which);
      const name = caseOf(which);
      const start = requests.length;
      const created = await call(recorded(name), movement.run, name);
      const value = accepted(created);
      if (value === undefined) {
        problems.push(`a ${currency} movement answered ${describe(created)}, not accepted`);
        continue;
      }
      if (wire) {
        const sent = requests.slice(start);
        const recordedRequest = exchanges.find((exchange) => exchange.case === name)?.request;
        const expected = [...leaves(recordedRequest?.body).entries()].filter(([, text]) => NUMERIC.test(text));
        for (const request of sent) {
          const actual = leaves(request.body);
          for (const [path, text] of expected) {
            if (actual.get(path) !== text) problems.push(`a ${currency} request sent ${path} as ${String(actual.get(path))}, not the recorded ${text} (exponent ${String(currencyExponent(currency))})`);
          }
          const codes = [...carriers(request)].map((text) => text.toUpperCase());
          if (!codes.includes(currency)) problems.push(`a ${currency} request did not carry its currency code`);
        }
      }
      const status = await call(recorded(statusCase), () => adapter.status({ payment_id: value.payment_id, rail: movement.rail }), statusCase);
      const reported = accepted(status);
      if (reported === undefined) problems.push(`the ${currency} status answered ${describe(status)}, not accepted`);
      else if (reported.amount_minor !== amount_minor || reported.currency !== currency) {
        problems.push(`the ${currency} status reported ${String(reported.amount_minor)} ${String(reported.currency)}, not ${String(amount_minor)} ${currency} in minor units (exponent ${String(currencyExponent(currency))})`);
      }
    }
    return problems.length === 0 ? undefined : problems.join("; ");
  });

  await check("unsupported_refused", async () => {
    const adapter = await fresh();
    const problems: string[] = [];
    const declared = Array.isArray(adapter.currencies) ? adapter.currencies : [];
    const foreign = ["CHF", "SEK", "NOK", "DKK", "PLN", "CZK", "HUF", "ZAR", "ISK", "KWD"].find((code) => !declared.includes(code)) ?? "XTS";
    const expect = async (what: string, work: () => Promise<PaymentResult<object>>): Promise<void> => {
      const called = await call(respond(400), work, "unsupported");
      if (!refusedAnswer(called)) problems.push(`${what} answered ${describe(called)}, not refused`);
    };
    if (link) {
      await expect(`a link in undeclared ${foreign}`, () => adapter.createPaymentLink({ ...inputs.link_base, idempotency_key: "bop:kit:kit_purchase:pur_kit_foreign:in", currency: foreign }));
      for (const amount_minor of [12.5, 0, -125]) {
        await expect(`a link for ${String(amount_minor)} minor units`, () => adapter.createPaymentLink({ ...inputs.link_base, idempotency_key: `bop:kit:kit_purchase:pur_kit_amount_${String(amount_minor)}:in`, amount_minor }));
      }
    } else {
      await expect("a link on an adapter without card_link", () => adapter.createPaymentLink(inputs.link_base));
    }
    const rail = (bank ? "kit_rail" : "bank") as PaymentRail;
    await expect(`a payout on undeclared rail ${rail}`, () => adapter.pay({ ...inputs.pay, idempotency_key: "bop:kit:kit_delivery:del_kit_rail:out", rail }));
    if (bank) {
      await expect(`a payout in undeclared ${foreign}`, () => adapter.pay({ ...inputs.pay, idempotency_key: "bop:kit:kit_delivery:del_kit_foreign:out", currency: foreign }));
      await expect("a payout for 25.5 minor units", () => adapter.pay({ ...inputs.pay, idempotency_key: "bop:kit:kit_delivery:del_kit_float:out", amount_minor: 25.5 }));
    }
    return problems.length === 0 ? undefined : problems.join("; ");
  });

  /** `link_base`, read `succeeded`, then refunded 50 and 75: what each answered. */
  const refundRun = async (adapter: PaymentProvider): Promise<{ payment_id: string } | string> => {
    const created = await call(recorded("link_base"), () => adapter.createPaymentLink(inputs.link_base), "link_base");
    const value = accepted(created);
    if (value === undefined) return `the payment link answered ${describe(created)}, not accepted`;
    const status = await call(recorded("status_base"), () => adapter.status({ payment_id: value.payment_id, rail: "card_link" }), "status_base");
    if (accepted(status)?.state !== "succeeded") return `the paid link's status answered ${describe(status)}, not succeeded`;
    for (const which of ["refund_first", "refund_second"] as const) {
      const refund = inputs.refund(which, value.payment_id);
      const called = await call(recorded(which), () => adapter.refund(refund), which);
      if (accepted(called) === undefined) return `a refund of ${String(refund.amount_minor)} within the remainder answered ${describe(called)}, not accepted`;
    }
    return { payment_id: value.payment_id };
  };

  await check("refund_above_remainder", async () => {
    if (!link) return { skipped: "card_link is not declared: nothing is collected to refund" };
    const absent = missing("link_base", "status_base", "refund_first", "refund_second", "refund_above");
    if (absent !== undefined) return absent;
    const adapter = await fresh();
    const run = await refundRun(adapter);
    if (typeof run === "string") return run;
    const above = await call(recorded("refund_above"), () => adapter.refund(inputs.refund("refund_above", run.payment_id)), "refund_above");
    if (!refusedAnswer(above)) return `a refund of 1 above the remainder answered ${describe(above)}, not refused`;
    return undefined;
  });

  await check("partial_refunds_exact", async () => {
    if (!link) return { skipped: "card_link is not declared: nothing is collected to refund" };
    const absent = missing("link_base", "status_base", "refund_first", "refund_second", "status_refunded");
    if (absent !== undefined) return absent;
    const adapter = await fresh();
    const run = await refundRun(adapter);
    if (typeof run === "string") return run;
    const status = await call(recorded("status_refunded"), () => adapter.status({ payment_id: run.payment_id, rail: "card_link" }), "status_refunded");
    const reported = accepted(status);
    if (reported === undefined) return `the refunded payment's status answered ${describe(status)}, not accepted`;
    if (reported.state !== "refunded" || reported.refunded_minor !== 125) {
      return `refunds of 50 and 75 on 125 reported ${reported.state} with ${String(reported.refunded_minor)} refunded, not refunded with 125`;
    }
    return undefined;
  });

  await check("vendor_states_mapped", async () => {
    const statusCases = [...new Set((exchanges ?? []).map((exchange) => exchange.case).filter((name) => name.startsWith("status:")))];
    const parsed = statusCases.map((name) => {
      const [, rail, state] = name.split(":");
      return { name, rail, state };
    });
    const problems: string[] = [];
    for (const one of parsed) {
      if (!(declaredRails as readonly string[]).includes(one.rail ?? "") || !isMoneyState(one.state)) problems.push(`recorded case ${one.name} is not status:<declared rail>:<money state>[:<label>]`);
    }
    const covered = new Set(parsed.map((one) => one.state));
    const uncovered = MONEY_STATES.filter((state) => !covered.has(state));
    if (uncovered.length > 0) problems.push(`no recorded vendor state maps to ${uncovered.join(", ")}`);
    const absent = missing(...(link ? ["link_base"] : []), ...(bank ? ["pay"] : []));
    if (absent !== undefined) return [...problems, absent].join("; ");
    const adapter = await fresh();
    const ids: Partial<Record<PaymentRail, string>> = {};
    const linkId = link ? accepted(await call(recorded("link_base"), () => adapter.createPaymentLink(inputs.link_base), "link_base"))?.payment_id : undefined;
    if (linkId !== undefined) ids.card_link = linkId;
    const bankId = bank ? accepted(await call(recorded("pay"), () => adapter.pay(inputs.pay), "pay"))?.payment_id : undefined;
    if (bankId !== undefined) ids.bank = bankId;
    for (const one of parsed) {
      if (!isMoneyState(one.state) || !isPaymentRailOf(one.rail, declaredRails)) continue;
      const payment_id = ids[one.rail];
      if (payment_id === undefined) {
        problems.push(`no ${one.rail} movement was accepted to read ${one.name} on`);
        continue;
      }
      const status = await call(recorded(one.name), () => adapter.status({ payment_id, rail: one.rail as PaymentRail }), one.name);
      const reported = accepted(status);
      if (reported?.state !== one.state) problems.push(`${one.name} answered ${describe(status)}, not ${one.state}`);
    }
    return problems.length === 0 ? undefined : problems.join("; ");
  });

  await check("integer_minor_units", async () => {
    // Every check above ran first: their accepted results are what is searched.
    const bad = amounts.filter((one) => typeof one.value !== "number" || !Number.isSafeInteger(one.value) || one.value < 0);
    if (bad.length === 0) return undefined;
    return `${bad
      .slice(0, 3)
      .map((one) => `${one.where} was ${typeof one.value === "number" ? String(one.value) : typeof one.value}`)
      .join("; ")}: amounts are integer minor units (DATA-12)`;
  });

  await check("no_leak", async () => {
    if (wire) {
      const adapter = await fresh();
      const body = { error: { message: `The destination account ${PAYMENT_KIT_ACCOUNT_NUMBER} is closed.`, account_number: PAYMENT_KIT_ACCOUNT_NUMBER } };
      const movement = move(adapter, "base");
      for (const status of [422, 500]) await call({ kind: "response", status, body }, movement.run, "no_leak");
      await call({ kind: "response", status: 422, body }, () => adapter.status({ payment_id: "kit_no_leak", rail: movement.rail }), "no_leak");
      await call({ kind: "response", status: 422, body }, () => adapter.refund(inputs.refund("refund_first", "kit_no_leak")), "no_leak");
    }
    // Every check above ran first: their lines, throws and results are what is searched.
    for (const [where, texts] of [
      ["a log line", logs],
      ["a thrown message", thrown],
      ["a returned result", returned],
    ] as [string, readonly string[]][]) {
      if (texts.some((text) => text.includes(PAYMENT_KIT_ACCOUNT_NUMBER))) return `an account number from a vendor answer reached ${where} (CONN-22e, OBS-09)`;
    }
    return undefined;
  });

  const onWarning = options.on_warning;
  if (onWarning !== undefined && wire) {
    const warn = async (name: PaymentKitWarningName, run: () => Promise<string[]>): Promise<void> => {
      let problems: string[];
      try {
        problems = await run();
      } catch (err) {
        problems = [`the case threw: ${err instanceof Error ? err.name : "a non-error"}`];
      }
      if (problems.length > 0) onWarning({ name, detail: problems.join("; ") });
    };
    const unanswered: [string, Answer][] = [
      ["429", respond(429, { "retry-after": String(PAYMENT_KIT_RETRY_AFTER_SECONDS) })],
      ["500", respond(500)],
      ["503", respond(503)],
      ["a network failure", { kind: "network" }],
      ["no answer", { kind: "silent" }],
    ];
    const isRetryable = (called: Called<PaymentResult<object>>): boolean => "value" in called && called.value?.outcome === "retryable";
    /** `run`'s answer to each unanswered attempt, `safe` where the port allows it. */
    const attempts = async <T extends object>(what: string, run: () => Promise<PaymentResult<T>>, safe: (called: Called<PaymentResult<T>>) => boolean, allowed = "retryable"): Promise<string[]> => {
      const problems: string[] = [];
      for (const [label, withAnswer] of unanswered) {
        const called = await call(withAnswer, run, "warning");
        if (!safe(called)) problems.push(`${what} answered ${label} gave ${describe(called)}, not ${allowed}`);
      }
      return problems;
    };
    /** The link the refund and cancel cases act on, where the adapter declares `card_link`. */
    const linked = async (adapter: PaymentProvider): Promise<string | undefined> =>
      link ? accepted(await call(recorded("link_base"), () => adapter.createPaymentLink(inputs.link_base), "link_base"))?.payment_id : undefined;
    const cancelOf = (payment_id: string) => ({ idempotency_key: "bop:kit:kit_purchase:pur_kit_base:cancel", record_ref: inputs.link_base.record_ref, payment_id });

    await warn("refund_status_mapping", async () => {
      const adapter = await fresh();
      const payment_id = await linked(adapter);
      if (payment_id === undefined) return [];
      const refund = () => adapter.refund(inputs.refund("refund_first", payment_id));
      const problems: string[] = [];
      for (const status of [400, 422]) {
        const called = await call(respond(status), refund, "warning");
        if (!refusedAnswer(called)) problems.push(`a refund answered ${String(status)} gave ${describe(called)}, not refused`);
      }
      return [...problems, ...(await attempts("a refund", refund, isRetryable))];
    });

    await warn("cancel_status_mapping", async () => {
      const adapter = await fresh();
      const payment_id = await linked(adapter);
      return payment_id === undefined ? [] : attempts("a cancel", () => adapter.cancelCollection(cancelOf(payment_id)), isRetryable);
    });

    await warn("read_status_mapping", async () => {
      const adapter = await fresh();
      const movement = move(adapter, "base");
      const payment_id = accepted(await call(recorded(caseOf("base")), movement.run, caseOf("base")))?.payment_id;
      return [
        ...(payment_id === undefined ? [] : await attempts("a status", () => adapter.status({ payment_id, rail: movement.rail }), isRetryable)),
        // `failed` here releases the reservation of a move the vendor may have made (`CONN-19`).
        ...(await attempts("reconcile", () => adapter.reconcile(movement.key), (called) => isRetryable(called) || accepted(called)?.answer === "unknown", "retryable or unknown")),
      ];
    });

    await warn("one_key_every_move", async () => {
      const adapter = await fresh();
      const payment_id = await linked(adapter);
      const problems: string[] = [];
      const keyed = async (what: string, key: string, name: string, run: () => Promise<PaymentResult<object>>): Promise<void> => {
        const start = requests.length;
        for (const withAnswer of [respond(503), { kind: "network" } as Answer, recorded(name)]) await call(withAnswer, run, "warning");
        // A read the adapter makes first moves nothing, so it names no key.
        const without = requests.slice(start).filter((request) => request.method !== "GET" && !carriers(request).has(key));
        if (without.length > 0) problems.push(`${String(without.length)} attempts of ${what} did not carry its business operation id as the key (CAP-31a, DATA-14)`);
      };
      if (payment_id !== undefined) {
        const refund = inputs.refund("refund_first", payment_id);
        await keyed("a refund", refund.idempotency_key, "refund_first", () => adapter.refund(refund));
        const cancel = cancelOf(payment_id);
        await keyed("a cancel", cancel.idempotency_key, "cancel", () => adapter.cancelCollection(cancel));
      }
      if (bank) await keyed("a payout", inputs.pay.idempotency_key, "pay", () => adapter.pay(inputs.pay));
      return problems;
    });

    await warn("amount_every_move", async () => {
      const adapter = await fresh();
      const payment_id = await linked(adapter);
      const problems: string[] = [];
      const exact = async (what: string, name: string, run: () => Promise<PaymentResult<object>>): Promise<void> => {
        const recordedRequest = exchanges.find((exchange) => exchange.case === name)?.request;
        const expected = [...leaves(recordedRequest?.body).entries()].filter(([, text]) => NUMERIC.test(text));
        const start = requests.length;
        await call(recorded(name), run, "warning");
        for (const request of requests.slice(start).filter((one) => one.method !== "GET")) {
          const actual = leaves(request.body);
          for (const [path, text] of expected) if (actual.get(path) !== text) problems.push(`${what} sent ${path} as ${String(actual.get(path))}, not the recorded ${text}`);
        }
      };
      if (payment_id !== undefined) await exact("a refund", "refund_first", () => adapter.refund(inputs.refund("refund_first", payment_id)));
      if (bank) await exact("a payout", "pay", () => adapter.pay(inputs.pay));
      return problems;
    });
  }

  return { ok: checks.every((one) => one.ok), wire, checks };
}

function isPaymentRailOf(value: string | undefined, rails: readonly PaymentRail[]): value is PaymentRail {
  return value !== undefined && (rails as readonly string[]).includes(value);
}
