// SECURITY: the guards no money capability can skip: what its input may carry, the operation id its record keys, and the payee check before a payout leaves, `contracts/security.md` "Security-sensitive paths".
/**
 * The capability side of money movement (`CAP-34`, `CAP-31a`, `CAP-30g`,
 * `SEC-34`):
 *
 * - `assertMoneyMovement`: what `define()` refuses on a `money_movement`
 *   capability: a declaration missing direction, rail or a payable record
 *   path, or its companions (`idempotency: "key"`, `concurrency: {
 *   expected_version }`, `confirmation`, `mandate_policy`), an input field
 *   outside the allowlist (`moneyInputFindings`), an `in` whose `reversal`
 *   names no capability, an `out` without `reversal: { none: true, reason }`.
 *   `Registry.assertReferencesResolve()` also refuses an `in` whose reversal
 *   is no `refund` money capability, and a capability a cloud agent reaches
 *   that writes the record an `out`'s amount is read from (`SEC-34`).
 * - `moneyOperationId`: the business operation id keyed on the payable
 *   record, `bop:<app>:<resource_type>:<record_id>:<direction>`; a refund's
 *   carries its occurrence, `:refund:<n>`, or `:refund:mitigation`, and a
 *   re-collection's, `:in:<n>`.
 * - `createMoneyChecks`: what an app wires into its invoker as `money`: the
 *   refund and collection occurrences read on the invocation's unit, and the
 *   `preDispatch` payee check. A payout whose payee's details hash differs
 *   from the mandate's snapshot, or from the hash its payout row recorded, or
 *   whose currency is not its payee's, is refused terminally and logged
 *   `payout_held_payee_mismatch` (`SEC-34a`).
 *
 * A money capability stages its payment effect as
 * `{ provider: "payments", target: <resource_type>:<record_id>, idempotency_key: ctx.money_operation_id }`:
 * the target is the port's `record_ref`, and the key is the vendor's
 * idempotency key (`DATA-14`). The pipeline refuses any other.
 */
import type { EnvelopeIntrospection } from "./agent-ports.js";
import type { Capability, MoneyMovementDeclaration, PayableRecordDeclaration } from "./descriptor.js";
import type { TerminalRefusal } from "./dispatch.js";
import type { ExternalEffect } from "./invocation-context.js";
import type { MoneyStore, PayableRef } from "./money-store.js";
import { Conflict } from "./errors.js";
import { PAYEE_RESOURCE_NAME, isPayeeResourceType } from "./payees.js";
import { PAYMENT_PROVIDER_NAME, isPaymentRail } from "./payment-provider.js";
import type { DomainHandles, Logger, UnitHandle } from "./ports.js";

export const MONEY_DIRECTIONS = ["in", "out", "refund"] as const;

/** `CAP-34a`. The one input field that is no id or version: a refund's optional smaller amount. */
export const REFUND_AMOUNT_FIELD = "amount_minor";

/** The input field `concurrency` must name on a money capability (`CAP-22`, `CAP-34`). */
export const MONEY_VERSION_FIELD = "expected_version";

const ID_FIELD = /(^|_)id$/;

type JsonSchema = Readonly<Record<string, unknown>>;

function isIdSchema(schema: JsonSchema): boolean {
  return schema["type"] === "string" && typeof schema["pattern"] === "string" && typeof schema["maxLength"] === "number" && schema["maxLength"] <= 255;
}

function isPositiveInteger(schema: JsonSchema): boolean {
  const exclusive = schema["exclusiveMinimum"];
  const minimum = schema["minimum"];
  return schema["type"] === "integer" && ((typeof exclusive === "number" && exclusive >= 0) || (typeof minimum === "number" && minimum >= 1));
}

/**
 * `CAP-34a`. The input fields outside a money capability's allowlist, as
 * messages: an id-typed field (named `*_id`, a bounded string with a
 * pattern), `expected_version`, and on `refund` alone an optional positive
 * integer `amount_minor`. `input` is the input's JSON Schema; an input that
 * is not an object of named fields, or admits fields it does not name, is a
 * finding too.
 */
export function moneyInputFindings(direction: string, input: JsonSchema): string[] {
  if (input["type"] !== "object" || typeof input["properties"] !== "object" || input["properties"] === null) {
    return ["its input is not an object of named fields"];
  }
  const findings: string[] = [];
  const extra = input["additionalProperties"];
  if (extra !== undefined && extra !== false) findings.push("its input admits fields it does not name");
  const required = new Set(Array.isArray(input["required"]) ? (input["required"] as unknown[]) : []);
  for (const [field, raw] of Object.entries(input["properties"] as Record<string, unknown>)) {
    const schema = (typeof raw === "object" && raw !== null ? raw : {}) as JsonSchema;
    if (field === MONEY_VERSION_FIELD) continue;
    if (field === REFUND_AMOUNT_FIELD && direction === "refund") {
      if (!isPositiveInteger(schema)) findings.push(`${REFUND_AMOUNT_FIELD} is a positive integer`);
      if (required.has(field)) findings.push(`${REFUND_AMOUNT_FIELD} is optional: absent, the refund is the whole remainder`);
      continue;
    }
    if (ID_FIELD.test(field) && isIdSchema(schema)) continue;
    findings.push(
      field === REFUND_AMOUNT_FIELD
        ? `${field} is taken on a refund alone: the amount is read from the payable record`
        : `${field} is neither an id (a *_id bounded string with a pattern) nor ${MONEY_VERSION_FIELD}`,
    );
  }
  return findings;
}

const PAYABLE_PATHS = ["resource_type", "id_path", "amount_path", "currency_path", "counterparty_path"] as const satisfies readonly (keyof PayableRecordDeclaration)[];

/** `CAP-34`, `CAP-34a`, `CAP-34e`. What `define()` refuses on a money capability; `inputSchema` is its input's JSON Schema. */
export function assertMoneyMovement(cap: Capability, inputSchema: JsonSchema, fail: (msg: string) => never): void {
  const declared = (cap as unknown as Record<string, unknown>)["money_movement"];
  if (declared === undefined) return;
  const movement = (typeof declared === "object" && declared !== null ? declared : {}) as Partial<MoneyMovementDeclaration>;
  const direction = movement.direction as string | undefined;
  if (direction === undefined || !(MONEY_DIRECTIONS as readonly string[]).includes(direction)) {
    fail("money_movement declares its direction: in, out or refund (CAP-34).");
  }
  if (!isPaymentRail(movement.rail)) fail("money_movement declares its rail: card_link or bank (CAP-34, CONN-22c).");
  const payable = (typeof movement.payable === "object" && movement.payable !== null ? movement.payable : {}) as Record<string, unknown>;
  for (const path of PAYABLE_PATHS) {
    const value = payable[path];
    if (typeof value !== "string" || value === "") {
      fail(`money_movement's payable record declares ${path}: its type and the paths its id, amount, currency and counterparty are read from (CAP-34).`);
    }
  }
  if (cap.idempotency !== "key") fail('money_movement is declared without idempotency "key": one payable record pays at most once (CAP-34, CAP-31a).');
  const concurrency = cap.concurrency as Record<string, unknown> | undefined;
  if (concurrency === undefined || concurrency["expected_version"] !== MONEY_VERSION_FIELD) {
    fail(`money_movement is declared without concurrency: { expected_version: "${MONEY_VERSION_FIELD}" } on its payable record (CAP-34, CAP-22).`);
  }
  if (cap.confirmation === undefined) fail("money_movement is declared without confirmation: an act outside its bounds is staged for a person (CAP-34, CAP-30c).");
  if (cap.mandate_policy === undefined) fail("money_movement is declared without a mandate_policy: a mandate bounds every money act (CAP-34, CAP-31).");
  const properties = (inputSchema["properties"] ?? {}) as Record<string, unknown>;
  if (!Object.hasOwn(properties, payable["id_path"] as string)) {
    fail(`money_movement's payable id_path "${String(payable["id_path"])}" names no input field (CAP-34, CAP-31a).`);
  }
  const findings = moneyInputFindings(direction as string, inputSchema);
  if (findings.length > 0) fail(`a money capability's input is ids, expected_version and, on refund alone, amount_minor: ${findings.join("; ")} (CAP-34a).`);
  const reversal = cap.reversal as Record<string, unknown> | undefined;
  if (direction === "in" && (reversal === undefined || typeof reversal["capability"] !== "string")) {
    fail("a money capability of direction in names its refund capability as reversal (CAP-34e, CAP-21).");
  }
  if (direction === "out" && (reversal === undefined || reversal["none"] !== true || typeof reversal["reason"] !== "string")) {
    fail("a money capability of direction out declares reversal: { none: true, reason }: a payout is final (CAP-34e, CAP-21).");
  }
}

/** `SEC-34`. A capability writing payees, as its own record or one it `touches`, is a person's: `define()` refuses one a cloud agent reaches. */
export function assertPayeeWriter(cap: Capability, fail: (msg: string) => never): void {
  const writes = cap.side_effects.includes("write") || cap.side_effects.includes("destructive");
  if (writes && [cap.resource_type, ...(cap.touches ?? [])].some(isPayeeResourceType) && cap.agent_reachable !== false) {
    fail(`a capability writing <domain>.${PAYEE_RESOURCE_NAME} records is a person's: it declares agent_reachable: false (SEC-34).`);
  }
}

/** The payable record a money capability's validated input names, or `undefined` when its id is not a string. */
export function payableOf(movement: MoneyMovementDeclaration, input: unknown): PayableRef | undefined {
  const id = typeof input === "object" && input !== null ? (input as Record<string, unknown>)[movement.payable.id_path] : undefined;
  return typeof id === "string" && id !== "" ? { type: movement.payable.resource_type, id } : undefined;
}

/** The payment port's `record_ref` for a payable record: `<resource_type>:<record_id>`. */
export function recordRefOf(payable: PayableRef): string {
  return `${payable.type}:${payable.id}`;
}

/**
 * `CAP-31a`. `bop:<app>:<resource_type>:<record_id>:<direction>`; a refund
 * adds its occurrence (`refund:<n>`, or `refund:mitigation` for the one
 * mitigation refund of a payment), and a collection past its first adds its
 * own (`in:<n>`), so a record whose link expired, failed or was cancelled
 * collects again under a key the vendor has not seen.
 */
export function moneyOperationId(args: {
  readonly app: string;
  readonly direction: MoneyMovementDeclaration["direction"];
  readonly payable: PayableRef;
  /** `refund` and `in`; `mitigation` on a refund alone. */
  readonly occurrence?: number | "mitigation";
}): string {
  const base = `bop:${args.app}:${args.payable.type}:${args.payable.id}:${args.direction}`;
  if (args.direction === "out") return base;
  const occurrence = args.occurrence ?? 1;
  if (occurrence === "mitigation" ? args.direction !== "refund" : !Number.isSafeInteger(occurrence) || occurrence < 1) {
    throw new Error("A money act's occurrence is a whole number from 1, or mitigation on a refund (CAP-31a).");
  }
  // The first collection of a record keeps the bare key.
  if (args.direction === "in" && occurrence === 1) return base;
  return `${base}:${String(occurrence)}`;
}

/**
 * `CAP-31a`. A record's next collection occurrence: one past its collections
 * that ended failed, expired or cancelled. An open or succeeded one keeps the
 * occurrence it opened under, so its repeat answers it (`CAP-34b`).
 */
export async function collectionOccurrence(store: Pick<MoneyStore, "collectionsFor">, tx: UnitHandle, payable: PayableRef): Promise<number> {
  const ended = (await store.collectionsFor(tx, payable)).filter((one) => one.state === "failed" || one.state === "expired" || one.state === "cancelled");
  return ended.length + 1;
}

/** Why a payout's payee check refused it (`SEC-34a`). */
export type PayeeRefusalReason = "payout_unrecorded" | "payee_unrecorded" | "payee_changed" | "payee_not_in_mandate" | "payee_snapshot_mismatch" | "currency_mismatch";

/** What an app wires into its invoker as `money` (`CAP-31a`, `CAP-30g`). */
export interface MoneyChecks {
  /**
   * The act's business operation id, on the invocation's unit: a refund's
   * occurrence is one past the payment's capability refunds, read under the
   * payment's row lock; a collection's, one past the record's collections
   * that ended failed, expired or cancelled.
   */
  operationId(args: {
    readonly movement: MoneyMovementDeclaration;
    readonly payable: PayableRef;
    readonly db: unknown;
    /** A mitigation refund under a mitigation envelope (`CAP-31c`). */
    readonly mitigation: boolean;
  }): Promise<string>;
  /** `CAP-30g`, `SEC-34a`: `checkDispatch`'s `preDispatch` for the app. */
  preDispatch(args: {
    readonly capability: string;
    readonly effect: ExternalEffect;
    readonly envelope?: EnvelopeIntrospection;
    readonly correlation_id: string;
  }): Promise<{ readonly kind: "pass" } | TerminalRefusal>;
}

export interface MoneyChecksOptions {
  readonly app: string;
  readonly store: MoneyStore;
  /** A read-only unit for the payee check, which runs after the act's own unit committed. */
  readonly handles: DomainHandles;
  /** The domain the money tables live in. */
  readonly domain: string;
  /** Reads each capability's `money_movement` by its registry name. */
  readonly registry: { get(name: string): { readonly money_movement?: MoneyMovementDeclaration } | undefined };
  readonly logger: Logger;
}

/** `CAP-31a`, `CAP-30g`, `SEC-34a`. */
export function createMoneyChecks(options: MoneyChecksOptions): MoneyChecks {
  const { app, store, logger } = options;

  const read = async <T>(work: (tx: UnitHandle) => Promise<T>): Promise<T> => {
    const unit = await options.handles.begin({ domain: options.domain, read_only: true });
    try {
      const result = await work(unit);
      await unit.commit();
      return result;
    } catch (err) {
      await unit.rollback().catch(() => undefined);
      throw err;
    }
  };

  const payeeCheck = async (args: Parameters<MoneyChecks["preDispatch"]>[0], payable: PayableRef): Promise<PayeeRefusalReason | { payee_id: string } | undefined> =>
    read(async (tx) => {
      const payout = await store.payoutFor(tx, payable);
      if (payout === undefined) return "payout_unrecorded";
      const payee = await store.payee(tx, payout.payee_id);
      if (payee === undefined) return "payee_unrecorded";
      if (payee.currency !== payout.currency) return "currency_mismatch";
      if (payee.details_hash !== payout.details_hash) return "payee_changed";
      const envelope = args.envelope;
      if (envelope?.mode === "mandated") {
        const entry = envelope.entries?.find((one) => one.capability === `${app}.${args.capability}`);
        const target = entry?.targets.find((one) => isPayeeResourceType(one.resource_type) && one.id === payee.payee_id);
        if (target === undefined) return "payee_not_in_mandate";
        if (target.snapshot_sha256 !== payee.details_hash) return "payee_snapshot_mismatch";
      }
      return { payee_id: payee.payee_id };
    });

  return {
    async operationId({ movement, payable, db, mitigation }) {
      const tx: UnitHandle = { handle: db };
      if (movement.direction === "out") return moneyOperationId({ app, direction: "out", payable });
      if (movement.direction === "in") return moneyOperationId({ app, direction: "in", payable, occurrence: await collectionOccurrence(store, tx, payable) });
      if (mitigation) return moneyOperationId({ app, direction: "refund", payable, occurrence: "mitigation" });
      const payment = await store.paymentFor(tx, payable);
      if (payment === undefined) return moneyOperationId({ app, direction: "refund", payable, occurrence: 1 });
      // The row lock holds for the rest of the unit, so a concurrent refund reads the next occurrence.
      await store.refundable(tx, payment.payment_id);
      const made = (await store.refundsFor(tx, payment.payment_id)).filter((one) => one.source === "capability").length;
      return moneyOperationId({ app, direction: "refund", payable, occurrence: made + 1 });
    },

    async preDispatch(args) {
      if (args.effect.provider !== PAYMENT_PROVIDER_NAME) return { kind: "pass" };
      const movement = options.registry.get(args.capability)?.money_movement;
      // The pipeline refuses this at staging; a held row naming another capability fails closed here.
      if (movement === undefined) return refuse(args, "payout_unrecorded");
      if (movement.direction !== "out") return { kind: "pass" };
      const prefix = `${movement.payable.resource_type}:`;
      const payable = args.effect.target.startsWith(prefix) ? { type: movement.payable.resource_type, id: args.effect.target.slice(prefix.length) } : undefined;
      if (payable === undefined || payable.id === "") return refuse(args, "payout_unrecorded");
      const checked = await payeeCheck(args, payable);
      if (typeof checked === "string") return refuse(args, checked);
      return { kind: "pass" };
    },
  };

  function refuse(args: Parameters<MoneyChecks["preDispatch"]>[0], reason: PayeeRefusalReason): TerminalRefusal {
    logger.internal("payout_held_payee_mismatch", {
      capability: args.capability,
      correlation_id: args.correlation_id,
      provider: args.effect.provider,
      operation_id: args.effect.idempotency_key,
      reason,
    });
    return { kind: "refused", reason };
  }
}

/**
 * `CAP-34`. Why a capability may not stage `effect` to `payments`, or
 * `undefined` when it may: it declares `money_movement`, and the effect
 * carries its own operation id as the key and its payable record as the
 * target (`DATA-14`).
 */
export function moneyEffectRefusal(
  cap: Pick<Capability, "money_movement">,
  effect: ExternalEffect,
  operation_id: string | undefined,
  input: unknown,
): "undeclared" | "unwired" | "key_mismatch" | "target_mismatch" | undefined {
  const movement = cap.money_movement;
  if (movement === undefined) return "undeclared";
  if (operation_id === undefined) return "unwired";
  if (effect.idempotency_key !== operation_id) return "key_mismatch";
  const payable = payableOf(movement, input);
  if (payable === undefined || effect.target !== recordRefOf(payable)) return "target_mismatch";
  return undefined;
}

/**
 * `CAP-30g`, `SEC-34a`. A payout the payee check refused at dispatch: its
 * effect failed for good, and the agent task hands off to its grantor at
 * once. `409 conflict`: the payee changed under the act.
 */
export class PayeeRefused extends Conflict {
  constructor(readonly reason: string) {
    super("payee_refused", "The payout's payee no longer matches what was signed or recorded; nothing was sent, and the task hands off.");
    this.name = "PayeeRefused";
  }
}
