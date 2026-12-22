// SECURITY: the payment port every money movement leaves through, `contracts/security.md` "Security-sensitive paths".
/**
 * The payment port (`CONN-22`, `guides/platform-adapters.md` "Payment
 * provider"): `PaymentProvider`, one adapter per vendor taking `fetch`,
 * registered under provider name `payments`. Only a capability declaring
 * `money_movement` reaches it (`CAP-34`).
 *
 * - Six operations: `createPaymentLink` (a single-use vendor-hosted page for
 *   one fixed amount), `cancelCollection` (an open link), `pay` (a payout to
 *   a payee's instrument reference on its rail), `refund`, `status` and
 *   `reconcile` (`CONN-22a`).
 * - Every operation answers a `PaymentResult`: `accepted` with what the
 *   vendor returned, `refused` (the vendor said no, or the request cannot
 *   succeed as sent: `400`, `422`, an undeclared currency or rail, an
 *   amount above the refundable remainder), or `retryable` (`429`, `5xx`, a
 *   network failure, no answer). It never throws on a vendor answer.
 * - Every money-moving call and every retry of it carries the business
 *   operation id as `idempotency_key` (`CAP-31a`, `DATA-14`) and the payable
 *   record as `record_ref`, which the adapter writes into the vendor's
 *   metadata.
 * - Amounts are integer minor units with an ISO 4217 code (`DATA-12`), the
 *   exponent from `Intl.NumberFormat` (`currencyExponent`) (`CONN-22b`).
 * - `status` maps every vendor state to one of seven `MONEY_STATES`;
 *   `reconcile` answers `sent`, `failed` or `unknown` for the effect a key
 *   names (`CONN-19`, `CONN-22d`).
 * - No card, account or wallet number crosses the port: a payout names a
 *   vendor-held `instrument_ref`, and nothing an adapter returns, logs or
 *   throws carries one (`CONN-22e`).
 *
 * `createScriptedPaymentProvider` is the stand-in local and test bind: it
 * reaches no network, answers what a test scripts, and counts the moves made
 * under each key and each payable record.
 */

/** The provider name the payment port registers under (`CONN-22`). */
export const PAYMENT_PROVIDER_NAME = "payments";

/** `CONN-22c`. How money moves: a vendor-hosted payment link, or a bank transfer. */
export const PAYMENT_RAILS = ["card_link", "bank"] as const;

export type PaymentRail = (typeof PAYMENT_RAILS)[number];

export function isPaymentRail(value: unknown): value is PaymentRail {
  return typeof value === "string" && (PAYMENT_RAILS as readonly string[]).includes(value);
}

/** `CONN-22d`. The seven money states `status` maps every vendor state to. */
export const MONEY_STATES = ["pending", "succeeded", "failed", "expired", "refunded", "partially_refunded", "disputed"] as const;

export type MoneyState = (typeof MONEY_STATES)[number];

export function isMoneyState(value: unknown): value is MoneyState {
  return typeof value === "string" && (MONEY_STATES as readonly string[]).includes(value);
}

/** `CONN-19`. What the vendor holds for the effect a key names. */
export type PaymentReconcileAnswer = "sent" | "failed" | "unknown";

export const PAYMENT_OPERATIONS = ["createPaymentLink", "cancelCollection", "pay", "refund", "status", "reconcile"] as const;

export type PaymentOperation = (typeof PAYMENT_OPERATIONS)[number];

/** The operations that move money: the ones `movesPerKey` and `movesPerRecord` count. */
export type PaymentMoveOperation = "createPaymentLink" | "pay" | "refund";

/**
 * Why an operation was refused. Never vendor text: a vendor's message is
 * ingested external text (`SEC-34b`) and may carry an account number
 * (`CONN-22e`), so an adapter maps it to one of these.
 */
export const PAYMENT_REFUSAL_REASONS = [
  "unsupported_currency",
  "unsupported_rail",
  "invalid_amount",
  "invalid_request",
  "key_reused",
  "exceeds_remainder",
  "currency_mismatch",
  "not_open",
  "not_found",
  "vendor_refused",
] as const;

export type PaymentRefusalReason = (typeof PAYMENT_REFUSAL_REASONS)[number];

/**
 * `CONN-22c`. The most the vendor charges on one movement of `currency` over
 * `rail`: `fixed_minor + ceil(amount_minor * basis_points / 10000)`. The
 * ledger reserves an `out` at the amount plus this (`CAP-18`).
 */
export interface FeeCeiling {
  readonly rail: PaymentRail;
  readonly currency: string;
  readonly fixed_minor: number;
  readonly basis_points: number;
}

/**
 * `CONN-22d`. How long an outcome may stay unresolved before it is overdue, in
 * seconds: `card_link` after the link's expiry, `bank` after the payout was
 * sent.
 */
export type PaymentOutcomeWindows = Readonly<Record<PaymentRail, number>>;

/** A card link's expiry plus 1 hour; a bank payout's 3 days (`CONN-22d`). */
export const DEFAULT_PAYMENT_OUTCOME_WINDOWS: PaymentOutcomeWindows = Object.freeze({ card_link: 3600, bank: 3 * 24 * 3600 });

/**
 * `SEC-34b`. A link's description or a payout's remittance reference, from
 * typed slots only: `<business short name> <record id>`. No model or vendor
 * text reaches it.
 */
export interface PaymentDescription {
  readonly business_short_name: string;
  readonly record_id: string;
}

/** What every money-moving call carries (`CONN-22a`). */
export interface PaymentCall {
  /** The business operation id, the same on every retry (`CAP-31a`, `DATA-14`). */
  readonly idempotency_key: string;
  /** The payable record, `<resource_type>:<record_id>`, written into the vendor's metadata. */
  readonly record_ref: string;
}

export interface PaymentLinkRequest extends PaymentCall {
  readonly amount_minor: number;
  readonly currency: string;
  readonly description: PaymentDescription;
  /** No later than the mandate's `not_after`; the link is single-use. */
  readonly expires_at: Date;
}

export interface CancelCollectionRequest extends PaymentCall {
  readonly payment_id: string;
}

export interface PayoutRequest extends PaymentCall {
  readonly amount_minor: number;
  /** The payee's currency (`SEC-34a`). */
  readonly currency: string;
  /** The payee's rail. */
  readonly rail: PaymentRail;
  /** The payee's vendor-held instrument reference, never an account number (`SEC-34`). */
  readonly instrument_ref: string;
  readonly remittance: PaymentDescription;
}

export interface RefundRequest extends PaymentCall {
  /** The collected payment's vendor id. */
  readonly payment_id: string;
  /** At most the payment's refundable remainder. */
  readonly amount_minor: number;
  /** The payment's own currency (`CONN-22b`). */
  readonly currency: string;
}

export interface PaymentStatusRequest {
  /** A link's or a payout's vendor id. */
  readonly payment_id: string;
  readonly rail: PaymentRail;
}

export interface PaymentRefused {
  readonly outcome: "refused";
  readonly reason: PaymentRefusalReason;
  /** The vendor's HTTP status, where it answered one. */
  readonly status?: number;
}

/** Proven not acted on, or unobserved: the same key retried is safe either way. */
export interface PaymentRetryable {
  readonly outcome: "retryable";
  readonly status?: number;
  readonly retry_after_seconds?: number;
}

/** `CONN-22a`. What every operation answers; never a throw on a vendor answer. */
export type PaymentResult<T extends object> = ({ readonly outcome: "accepted" } & Readonly<T>) | PaymentRefused | PaymentRetryable;

export interface PaymentLinkAccepted {
  readonly payment_id: string;
  /** The vendor-hosted page the payer opens; the only place a card is taken (`CONN-22e`). */
  readonly url: string;
  readonly expires_at: Date;
}

export interface CancelCollectionAccepted {
  readonly payment_id: string;
}

export interface PayoutAccepted {
  readonly payment_id: string;
}

export interface RefundAccepted {
  readonly refund_id: string;
}

/** A movement as the vendor reports it, every amount in integer minor units of `currency`. */
export interface PaymentStatus {
  readonly state: MoneyState;
  readonly currency: string;
  /** The gross amount of the link or payout. */
  readonly amount_minor: number;
  /** Every refund the vendor holds against it. */
  readonly refunded_minor: number;
  /**
   * The amount under dispute or lost to one: 0 only while nothing is disputed,
   * or once the dispute was won or withdrawn. A lost dispute keeps its amount
   * here whatever state it is reported beside, since the drain frees what a
   * `succeeded` or `partially_refunded` payment no longer reports.
   */
  readonly disputed_minor: number;
  /** The vendor's fee; a payout's final total is `amount_minor + fee_minor`. */
  readonly fee_minor: number;
}

export interface PaymentReconciled {
  readonly answer: PaymentReconcileAnswer;
}

/** `CONN-22`. One adapter per vendor, taking `fetch`, passing `runPaymentProviderKit`. */
export interface PaymentProvider {
  readonly name: string;
  readonly rails: readonly PaymentRail[];
  /** ISO 4217 codes. */
  readonly currencies: readonly string[];
  /** One per declared rail and currency. */
  readonly fee_ceilings: readonly FeeCeiling[];
  readonly outcome_windows: PaymentOutcomeWindows;
  /** The longest description or remittance reference the vendor keeps, in characters. */
  readonly remittance_max_length: number;
  createPaymentLink(request: PaymentLinkRequest): Promise<PaymentResult<PaymentLinkAccepted>>;
  cancelCollection(request: CancelCollectionRequest): Promise<PaymentResult<CancelCollectionAccepted>>;
  pay(request: PayoutRequest): Promise<PaymentResult<PayoutAccepted>>;
  refund(request: RefundRequest): Promise<PaymentResult<RefundAccepted>>;
  status(request: PaymentStatusRequest): Promise<PaymentResult<PaymentStatus>>;
  reconcile(idempotency_key: string): Promise<PaymentResult<PaymentReconciled>>;
}

/** `CONN-22b`. A currency's minor-unit exponent from `Intl.NumberFormat`; `undefined` for a code that is not three capitals or that `Intl` refuses. */
export function currencyExponent(currency: string): number | undefined {
  if (!/^[A-Z]{3}$/.test(currency)) return undefined;
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
  } catch {
    return undefined;
  }
}

/** A positive safe integer: the only amount the port moves. */
export function isMinorAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** `SEC-34b`. The typed slots as one line, `<business short name> <record id>`, cut to `max` characters. */
export function paymentDescriptionText(description: PaymentDescription, max: number): string {
  const text = `${description.business_short_name} ${description.record_id}`.replace(/\s+/g, " ").trim();
  return [...text].slice(0, Math.max(0, max)).join("");
}

// ---------------------------------------------------------------------------
// The scripted stand-in.

/** The name the scripted stand-in carries. */
export const SCRIPTED_PAYMENT_PROVIDER = "scripted-payments";

/**
 * One scripted answer to an operation:
 *
 * - `accepted`: the vendor acts as asked (the default once a script runs out);
 * - `refused`: the vendor refuses (`422`), nothing moves;
 * - `unavailable`: the vendor is down (`503`), nothing moves;
 * - `timeout`: the vendor acts but its answer is lost, so the result is
 *   `retryable` and a retry under the same key answers what it did;
 * - `unknown`: `reconcile` only, the vendor cannot say.
 */
export type ScriptedPaymentAnswer = "accepted" | "refused" | "unavailable" | "timeout" | "unknown";

/** The vendor states a test scripts a movement through, one per `status` read. */
export type ScriptedVendorState = "pending" | "succeeded" | "failed" | "expired" | "disputed" | "refunded";

/**
 * One `status` read: a state, or a state with what the vendor reports
 * against it (a fee, an amount or currency that differs from the request, a
 * refund made at the vendor).
 */
export type ScriptedVendorOutcome =
  | ScriptedVendorState
  | {
      readonly state: MoneyState;
      readonly amount_minor?: number;
      readonly currency?: string;
      readonly refunded_minor?: number;
      readonly disputed_minor?: number;
      readonly fee_minor?: number;
    };

/** One call the stand-in took, whatever it answered. */
export interface ScriptedPaymentCall {
  readonly operation: PaymentOperation;
  readonly request: unknown;
  readonly result: PaymentResult<object>;
  /** Whether this call made a new move at the vendor. */
  readonly moved: boolean;
}

export interface ScriptedPaymentOptions {
  readonly name?: string;
  /** Default both rails. */
  readonly rails?: readonly PaymentRail[];
  /** Default `USD`, `EUR`, `GBP`, `JPY`. */
  readonly currencies?: readonly string[];
  /** Default `card_link` 30 + 290 bp and `bank` 25 + 0 bp for every currency. */
  readonly fee_ceilings?: readonly FeeCeiling[];
  readonly outcome_windows?: PaymentOutcomeWindows;
  /** Default 140. */
  readonly remittance_max_length?: number;
  readonly now?: () => Date;
}

export interface ScriptedPaymentProvider extends PaymentProvider {
  /** Answers the next calls of `operation` with these, in order; once they run out, each is `accepted`. */
  respond(operation: PaymentOperation, ...answers: ScriptedPaymentAnswer[]): void;
  /**
   * The states the movements of `record_ref` read through, one per `status`
   * call; the last repeats. Unscripted, a link is open until its first read,
   * which answers `succeeded` (the payer paid), and a payout `succeeded`.
   */
  outcomes(record_ref: string, ...states: ScriptedVendorOutcome[]): void;
  /** The moves the vendor made under `idempotency_key`; above one is a double move. */
  movesPerKey(idempotency_key: string): number;
  /** The moves the vendor made for `record_ref`, of `operation` or of every kind; above one per operation is a double move. */
  movesPerRecord(record_ref: string, operation?: PaymentMoveOperation): number;
  /** Every call, in order. */
  readonly calls: readonly ScriptedPaymentCall[];
}

interface Movement {
  readonly payment_id: string;
  readonly kind: "link" | "payout";
  readonly rail: PaymentRail;
  readonly record_ref: string;
  readonly amount_minor: number;
  readonly currency: string;
  readonly refunds: { refund_id: string; amount_minor: number }[];
  cancelled: boolean;
  current?: PaymentStatus | undefined;
}

interface KeyRecord {
  readonly operation: PaymentOperation;
  readonly payload: string;
  readonly result: PaymentResult<object>;
}

const DEFAULT_CURRENCIES = ["USD", "EUR", "GBP", "JPY"] as const;

/**
 * The payment stand-in (`guides/platform-adapters.md` "Payment provider"):
 * reaches no network, keeps the vendor's own record of every key, link,
 * payout and refund, and answers as a vendor would: one move per key, a key
 * reused with another payload refused, a refund above the remainder refused.
 */
export function createScriptedPaymentProvider(options: ScriptedPaymentOptions = {}): ScriptedPaymentProvider {
  const rails = Object.freeze([...(options.rails ?? PAYMENT_RAILS)]);
  const currencies = Object.freeze([...(options.currencies ?? DEFAULT_CURRENCIES)]);
  const fee_ceilings = Object.freeze(
    options.fee_ceilings ??
      rails.flatMap((rail) =>
        currencies.map((currency): FeeCeiling => (rail === "card_link" ? { rail, currency, fixed_minor: 30, basis_points: 290 } : { rail, currency, fixed_minor: 25, basis_points: 0 })),
      ),
  );
  const now = options.now ?? (() => new Date());
  const scripts = new Map<PaymentOperation, ScriptedPaymentAnswer[]>();
  const outcomeScripts = new Map<string, ScriptedVendorOutcome[]>();
  const keys = new Map<string, KeyRecord>();
  const moves = { byKey: new Map<string, number>(), byRecord: new Map<string, number>() };
  const movements = new Map<string, Movement>();
  const calls: ScriptedPaymentCall[] = [];
  let counter = 0;

  const nextId = (prefix: string): string => {
    counter += 1;
    return `${prefix}_${String(counter).padStart(6, "0")}`;
  };
  const nextAnswer = (operation: PaymentOperation): ScriptedPaymentAnswer => scripts.get(operation)?.shift() ?? "accepted";
  const refused = (reason: PaymentRefusalReason, status?: number): PaymentRefused => (status === undefined ? { outcome: "refused", reason } : { outcome: "refused", reason, status });
  const record = <T extends object>(operation: PaymentOperation, request: unknown, result: PaymentResult<T>, moved = false): PaymentResult<T> => {
    calls.push({ operation, request: structuredClone(request), result, moved });
    return result;
  };
  const bump = (map: Map<string, number>, key: string): void => void map.set(key, (map.get(key) ?? 0) + 1);

  const currencyRefusal = (currency: string): PaymentRefused | undefined =>
    currencyExponent(currency) === undefined || !currencies.includes(currency) ? refused("unsupported_currency") : undefined;
  const descriptionOk = (description: PaymentDescription | undefined): boolean =>
    typeof description?.business_short_name === "string" && description.business_short_name.trim() !== "" && typeof description.record_id === "string" && description.record_id.trim() !== "";

  /** The state the next read would answer, without consuming the script. */
  const peek = (movement: Movement): MoneyState => {
    if (movement.current !== undefined) return movement.current.state;
    if (movement.cancelled) return "expired";
    const next = outcomeScripts.get(movement.record_ref)?.[0];
    if (next !== undefined) return typeof next === "string" ? next : next.state;
    return movement.kind === "link" ? "pending" : "succeeded";
  };
  const refundedOf = (movement: Movement): number => movement.refunds.reduce((sum, one) => sum + one.amount_minor, 0);

  /**
   * One money-moving call: the key's stored answer when it was acted on
   * before, a refusal when it carries another payload, else the scripted
   * answer over `act`.
   */
  const moving = async <T extends object>(
    operation: PaymentMoveOperation,
    request: PaymentCall,
    validate: () => PaymentRefused | undefined,
    act: () => PaymentResult<T>,
  ): Promise<PaymentResult<T>> => {
    const { idempotency_key, record_ref, ...rest } = request;
    const payload = JSON.stringify({ operation, record_ref, ...rest });
    if (typeof idempotency_key !== "string" || idempotency_key === "" || typeof record_ref !== "string" || record_ref === "") {
      return record(operation, request, refused("invalid_request"));
    }
    const known = keys.get(idempotency_key);
    if (known !== undefined) {
      if (known.payload !== payload) return record(operation, request, refused("key_reused", 422));
      return record(operation, request, known.result as PaymentResult<T>);
    }
    const invalid = validate();
    if (invalid !== undefined) return record(operation, request, invalid);
    const answer = nextAnswer(operation);
    if (answer === "refused") return record(operation, request, refused("vendor_refused", 422));
    if (answer === "unavailable") return record(operation, request, { outcome: "retryable", status: 503 });
    const result = act();
    if (result.outcome !== "accepted") return record(operation, request, result);
    keys.set(idempotency_key, { operation, payload, result });
    bump(moves.byKey, idempotency_key);
    bump(moves.byRecord, `${record_ref}\u0000${operation}`);
    bump(moves.byRecord, record_ref);
    if (answer === "timeout") return record(operation, request, { outcome: "retryable" }, true);
    return record(operation, request, result, true);
  };

  /** The answer an operation that moves nothing takes from its script. */
  const plain = (operation: PaymentOperation): PaymentResult<never> | undefined => {
    const answer = nextAnswer(operation);
    if (answer === "refused") return refused("vendor_refused", 422);
    if (answer === "unavailable") return { outcome: "retryable", status: 503 };
    if (answer === "timeout") return { outcome: "retryable" };
    return undefined;
  };

  return {
    name: options.name ?? SCRIPTED_PAYMENT_PROVIDER,
    rails,
    currencies,
    fee_ceilings,
    outcome_windows: Object.freeze({ ...(options.outcome_windows ?? DEFAULT_PAYMENT_OUTCOME_WINDOWS) }),
    remittance_max_length: options.remittance_max_length ?? 140,
    calls,

    respond(operation, ...answers) {
      const list = scripts.get(operation) ?? [];
      list.push(...answers);
      scripts.set(operation, list);
    },
    outcomes(record_ref, ...states) {
      const list = outcomeScripts.get(record_ref) ?? [];
      list.push(...states);
      outcomeScripts.set(record_ref, list);
    },
    movesPerKey: (idempotency_key) => moves.byKey.get(idempotency_key) ?? 0,
    movesPerRecord: (record_ref, operation) => moves.byRecord.get(operation === undefined ? record_ref : `${record_ref}\u0000${operation}`) ?? 0,

    createPaymentLink(request) {
      return moving(
        "createPaymentLink",
        request,
        () => {
          if (!rails.includes("card_link")) return refused("unsupported_rail");
          if (!isMinorAmount(request.amount_minor)) return refused("invalid_amount");
          const currency = currencyRefusal(request.currency);
          if (currency !== undefined) return currency;
          if (!descriptionOk(request.description)) return refused("invalid_request");
          if (!(request.expires_at instanceof Date) || !(request.expires_at.getTime() > now().getTime())) return refused("invalid_request");
          return undefined;
        },
        () => {
          const payment_id = nextId("spl");
          movements.set(payment_id, {
            payment_id,
            kind: "link",
            rail: "card_link",
            record_ref: request.record_ref,
            amount_minor: request.amount_minor,
            currency: request.currency,
            refunds: [],
            cancelled: false,
          });
          return { outcome: "accepted", payment_id, url: `https://pay.scripted.example.test/l/${payment_id}`, expires_at: new Date(request.expires_at) };
        },
      );
    },

    async cancelCollection(request) {
      const scripted = plain("cancelCollection");
      if (scripted !== undefined) return record("cancelCollection", request, scripted);
      const movement = movements.get(request.payment_id);
      if (movement === undefined || movement.kind !== "link") return record("cancelCollection", request, refused("not_found", 404));
      if (!movement.cancelled && peek(movement) !== "pending") return record("cancelCollection", request, refused("not_open", 409));
      movement.cancelled = true;
      movement.current = undefined;
      return record("cancelCollection", request, { outcome: "accepted", payment_id: movement.payment_id });
    },

    pay(request) {
      return moving(
        "pay",
        request,
        () => {
          if (!isPaymentRail(request.rail) || request.rail !== "bank" || !rails.includes(request.rail)) return refused("unsupported_rail");
          if (!isMinorAmount(request.amount_minor)) return refused("invalid_amount");
          const currency = currencyRefusal(request.currency);
          if (currency !== undefined) return currency;
          if (typeof request.instrument_ref !== "string" || request.instrument_ref === "" || !descriptionOk(request.remittance)) return refused("invalid_request");
          return undefined;
        },
        () => {
          const payment_id = nextId("spo");
          movements.set(payment_id, {
            payment_id,
            kind: "payout",
            rail: request.rail,
            record_ref: request.record_ref,
            amount_minor: request.amount_minor,
            currency: request.currency,
            refunds: [],
            cancelled: false,
          });
          return { outcome: "accepted", payment_id };
        },
      );
    },

    refund(request) {
      const movement = movements.get(request.payment_id);
      return moving(
        "refund",
        request,
        () => {
          if (movement === undefined || movement.kind !== "link") return refused("not_found", 404);
          if (!isMinorAmount(request.amount_minor)) return refused("invalid_amount");
          if (request.currency !== movement.currency) return refused("currency_mismatch");
          const state = peek(movement);
          if (state !== "succeeded" && state !== "partially_refunded") return refused("not_open", 409);
          const reported = movement.current;
          const refunded = Math.max(refundedOf(movement), reported?.refunded_minor ?? 0);
          const remainder = (reported?.amount_minor ?? movement.amount_minor) - refunded - (reported?.disputed_minor ?? 0);
          if (request.amount_minor > remainder) return refused("exceeds_remainder", 422);
          return undefined;
        },
        () => {
          const refund_id = nextId("spr");
          movement!.refunds.push({ refund_id, amount_minor: request.amount_minor });
          if (movement!.current !== undefined) {
            const refunded_minor = refundedOf(movement!);
            movement!.current = { ...movement!.current, refunded_minor, state: refunded_minor >= movement!.current.amount_minor ? "refunded" : "partially_refunded" };
          }
          return { outcome: "accepted", refund_id };
        },
      );
    },

    async status(request) {
      const scripted = plain("status");
      if (scripted !== undefined) return record("status", request, scripted);
      const movement = movements.get(request.payment_id);
      if (movement === undefined || movement.rail !== request.rail) return record("status", request, refused("not_found", 404));
      const script = outcomeScripts.get(movement.record_ref) ?? [];
      const step = movement.cancelled ? undefined : script.length > 1 ? script.shift() : script[0];
      const base: PaymentStatus = { state: "succeeded", currency: movement.currency, amount_minor: movement.amount_minor, refunded_minor: 0, disputed_minor: 0, fee_minor: 0 };
      let reported: PaymentStatus;
      if (movement.cancelled) reported = { ...base, state: "expired" };
      else if (step === undefined) reported = { ...base, state: movement.current?.state ?? "succeeded" };
      else if (typeof step === "string") {
        reported = {
          ...base,
          state: step,
          refunded_minor: step === "refunded" ? movement.amount_minor : 0,
          disputed_minor: step === "disputed" ? movement.amount_minor : 0,
        };
      } else reported = { ...base, ...step };
      const refunded = refundedOf(movement);
      if (refunded > reported.refunded_minor) reported = { ...reported, refunded_minor: refunded };
      if ((reported.state === "succeeded" || reported.state === "partially_refunded") && reported.refunded_minor > 0) {
        reported = { ...reported, state: reported.refunded_minor >= reported.amount_minor ? "refunded" : "partially_refunded" };
      }
      movement.current = reported;
      return record("status", request, { outcome: "accepted", ...reported });
    },

    async reconcile(idempotency_key) {
      const answer = nextAnswer("reconcile");
      if (answer === "refused") return record("reconcile", { idempotency_key }, refused("vendor_refused", 422));
      if (answer === "unavailable") return record("reconcile", { idempotency_key }, { outcome: "retryable", status: 503 });
      if (answer === "timeout") return record("reconcile", { idempotency_key }, { outcome: "retryable" });
      if (answer === "unknown") return record<PaymentReconciled>("reconcile", { idempotency_key }, { outcome: "accepted", answer: "unknown" });
      return record<PaymentReconciled>("reconcile", { idempotency_key }, { outcome: "accepted", answer: keys.has(idempotency_key) ? "sent" : "failed" });
    },
  };
}
