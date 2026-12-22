/**
 * The money declaration check (`CAP-34`, `CAP-34a`, `CAP-34e`, `SEC-34`),
 * read from an app's registry snapshot. Plain shapes, so the pack imports
 * nothing of `@yourfriendaaron/capability`; `define()` refuses the same
 * descriptors (`packages/capability/src/money.ts`), and this check holds the
 * committed snapshot to them:
 *
 * - a `money_movement` row declares its direction (`in`, `out`, `refund`),
 *   its rail (`card_link`, `bank`) and every payable record path, beside
 *   `idempotency: "key"`, `concurrency: { expected_version }`,
 *   `confirmation` and `mandate_policy`;
 * - its input is ids, `expected_version` and, on `refund` alone, an optional
 *   positive integer `amount_minor`;
 * - an `in` names a `refund` money capability as its `reversal`; an `out`
 *   declares `reversal: { none: true, reason }`;
 * - a capability writing or removing a payee (`<domain>.payee`), or writing
 *   the payable record of an `out` (the person-recorded delivery), declares
 *   `agent_reachable: false`, as `define()` and the registry read them.
 *
 * Out of reach: what a handler reads its amount from, which
 * `money-authority.test.ts` drives; a dispatch to `payments` from an
 * undeclared capability, which the pipeline refuses at staging.
 */

import type { Check } from "./check.js";
import { describedRows, undescribedRows } from "./check.js";
import { cite } from "./cite.js";

/** A money capability's declaration as the snapshot carries it. */
export interface MoneyMovementView {
  readonly direction?: string;
  readonly rail?: string;
  readonly payable?: Readonly<Record<string, unknown>>;
  readonly confirmation?: boolean;
  readonly mandate_policy?: boolean;
}

/** The fields of a snapshot row the check reads. */
export interface MoneySnapshotRow {
  readonly name: string;
  readonly side_effects: readonly string[];
  readonly resource_type: string;
  /** The further types a write changes (`CAP-29`). */
  readonly touches?: readonly string[];
  readonly idempotency?: string | null;
  readonly concurrency?: Readonly<Record<string, unknown>> | null;
  readonly reversal?: Readonly<Record<string, unknown>> | null;
  readonly agent_reachable?: boolean;
  /** The input's JSON Schema. */
  readonly input?: Readonly<Record<string, unknown>>;
  readonly money_movement?: MoneyMovementView;
}

export interface MoneyCheckFinding {
  readonly subject: string;
  /** The rule the finding breaks. */
  readonly rules: string[];
  readonly message: string;
}

export interface MoneyCheckVerdict {
  readonly ok: boolean;
  readonly findings: MoneyCheckFinding[];
  readonly report: string;
}

const DIRECTIONS = ["in", "out", "refund"];
const RAILS = ["card_link", "bank"];
const PAYABLE_PATHS = ["resource_type", "id_path", "amount_path", "currency_path", "counterparty_path"];
const ID_FIELD = /(^|_)id$/;

type Schema = Readonly<Record<string, unknown>>;

function inputFindings(direction: string | undefined, input: Schema | undefined): string[] {
  if (input?.["type"] !== "object" || typeof input["properties"] !== "object" || input["properties"] === null) {
    return ["its input is not an object of named fields"];
  }
  const out: string[] = [];
  const extra = input["additionalProperties"];
  if (extra !== undefined && extra !== false) out.push("its input admits fields it does not name");
  const required = new Set(Array.isArray(input["required"]) ? (input["required"] as unknown[]) : []);
  for (const [field, raw] of Object.entries(input["properties"] as Record<string, unknown>)) {
    const schema = (typeof raw === "object" && raw !== null ? raw : {}) as Schema;
    if (field === "expected_version") continue;
    if (field === "amount_minor" && direction === "refund") {
      const exclusive = schema["exclusiveMinimum"];
      const minimum = schema["minimum"];
      const positive = schema["type"] === "integer" && ((typeof exclusive === "number" && exclusive >= 0) || (typeof minimum === "number" && minimum >= 1));
      if (!positive) out.push("amount_minor is a positive integer");
      if (required.has(field)) out.push("amount_minor is optional");
      continue;
    }
    const isId = schema["type"] === "string" && typeof schema["pattern"] === "string" && typeof schema["maxLength"] === "number" && schema["maxLength"] <= 255;
    if (ID_FIELD.test(field) && isId) continue;
    out.push(field === "amount_minor" ? "amount_minor is taken on a refund alone" : `${field} is neither an id nor expected_version`);
  }
  return out;
}

/** Each breach of a money capability's declaration, with the rule it breaks. */
function rowFindings(row: MoneySnapshotRow, byName: ReadonlyMap<string, MoneySnapshotRow>): { rule: string; text: string }[] {
  const movement = row.money_movement;
  if (movement === undefined) return [];
  const out: { rule: string; text: string }[] = [];
  const add = (rule: string, text: string): void => {
    out.push({ rule, text });
  };
  const direction = movement.direction;
  if (direction === undefined || !DIRECTIONS.includes(direction)) add("CAP-34", "declares no direction (in, out or refund)");
  if (movement.rail === undefined || !RAILS.includes(movement.rail)) add("CAP-34", "declares no rail (card_link or bank)");
  for (const path of PAYABLE_PATHS) {
    const value = movement.payable?.[path];
    if (typeof value !== "string" || value === "") add("CAP-34", `declares no payable record ${path}`);
  }
  if (row.idempotency !== "key") add("CAP-34", 'declares no idempotency: "key"');
  if (row.concurrency?.["expected_version"] !== "expected_version") add("CAP-34", "declares no concurrency: { expected_version }");
  if (movement.confirmation !== true) add("CAP-34", "declares no confirmation");
  if (movement.mandate_policy !== true) add("CAP-34", "declares no mandate_policy");
  for (const finding of inputFindings(direction, row.input)) add("CAP-34a", `takes an input outside the allowlist: ${finding}`);
  if (direction === "in") {
    const named = typeof row.reversal?.["capability"] === "string" ? byName.get(row.reversal["capability"]) : undefined;
    if (named?.money_movement?.direction !== "refund") add("CAP-34e", "names no refund money capability as its reversal");
  }
  if (direction === "out" && (row.reversal?.["none"] !== true || typeof row.reversal["reason"] !== "string")) {
    add("CAP-34e", "declares no reversal: { none: true, reason }");
  }
  return out;
}

/** `CAP-34`, `CAP-34a`, `CAP-34e`, `SEC-34`. */
export function checkMoneyMovement(args: { readonly snapshot: readonly MoneySnapshotRow[] }): MoneyCheckVerdict {
  const byName = new Map(args.snapshot.map((row) => [row.name, row]));
  const findings: MoneyCheckFinding[] = [];
  for (const row of args.snapshot) {
    for (const { rule, text } of rowFindings(row, byName)) {
      findings.push({ subject: row.name, rules: [rule], message: `${row.name} declares money_movement and ${text} (${cite(rule)}).` });
    }
  }
  const deliveries = new Set(
    args.snapshot.flatMap((row) => {
      const type = row.money_movement?.direction === "out" ? row.money_movement.payable?.["resource_type"] : undefined;
      return typeof type === "string" ? [type] : [];
    }),
  );
  for (const row of args.snapshot) {
    if (row.money_movement !== undefined || row.agent_reachable === false) continue;
    // A payee is refused on any write, a removal included, as `define()` refuses it; a delivery on a write, as the registry reads its writers.
    const writes = row.side_effects.includes("write");
    const types = [row.resource_type, ...(row.touches ?? [])];
    const delivery = types.find((type) => deliveries.has(type));
    const payee = types.some((type) => type.endsWith(".payee")) && (writes || row.side_effects.includes("destructive"));
    if (!payee && !(delivery !== undefined && writes)) continue;
    const what = payee ? (writes ? "writes a payee" : "removes a payee") : `writes ${String(delivery)}, the record a payout's amount is read from`;
    findings.push({
      subject: row.name,
      rules: ["SEC-34"],
      message: `${row.name} ${what}, and a cloud agent can reach it; it declares agent_reachable: false (${cite("SEC-34")}).`,
    });
  }
  return {
    ok: findings.length === 0,
    findings,
    report: findings.length === 0 ? "Every money capability declares its movement, its companions and its allowlist." : findings.map((f) => `- ${f.message}`).join("\n"),
  };
}

export const moneyMovementCheck: Check = {
  name: "checkMoneyMovement",
  enforces: ["CAP-34", "CAP-34a", "CAP-34e", "SEC-34"],
  description:
    "A money_movement capability in the snapshot declares its direction (in, out, refund), rail (card_link, bank) and every payable record path, beside idempotency \"key\", concurrency { expected_version }, confirmation and a mandate_policy; its input is id-typed fields, expected_version and, on refund alone, an optional positive integer amount_minor; an in names a refund money capability as its reversal and an out declares reversal { none: true, reason }; a capability that declares no money_movement itself and writes or removes a payee, or writes an out's payable record, as its own resource_type or one it touches, declares agent_reachable: false (packages/conformance/test/money-movement.test.ts).",
  run: (app) => (app.rows === undefined ? [] : [...undescribedRows(app, "CAP-34"), ...checkMoneyMovement({ snapshot: describedRows(app.rows) as unknown as MoneySnapshotRow[] }).findings]),
};
