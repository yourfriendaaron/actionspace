/**
 * Checks that a kernel's audit write validator length-caps the free-form
 * envelope fields (`AUD-09`). It posts an oversized value in each field in turn
 * and reports every field the validator accepted; it also fails when the
 * validator refuses the valid baseline, since a validator that refuses
 * everything proves nothing.
 *
 * Known gap: `AUD-09` also asks the kernel to refuse obviously leaky content.
 * The doctrine does not define leaky, so nothing here judges it. A kernel's
 * own emitter is held to the size cap on `extra` alone: only the pipeline
 * holds an `extra` entry to `AUD-06e`'s key and value (`ctx.auditExtra`).
 */

import type { Check } from "./check.js";
import { cite } from "./cite.js";

/** A parameter, not doctrine: how far past any sane cap the probe reaches. */
export const DEFAULT_OVERSIZE = 100_000;

export const FREE_FORM_FIELDS = [
  "reason",
  "error_code",
  "resource.type",
  "resource.id",
  "external.provider",
  "external.idempotency_key",
  "extra",
] as const;

export type FreeFormField = (typeof FREE_FORM_FIELDS)[number];

export interface AuditCapFinding {
  field: FreeFormField | "(baseline)";
  rules: string[];
  message: string;
}

export interface AuditCapOptions {
  oversize?: number;
  fields?: readonly FreeFormField[];
}

export interface AuditCapVerdict {
  ok: boolean;
  findings: AuditCapFinding[];
  report: string;
}

/** A valid envelope with every free-form field present and short. */
export function baselineEnvelope(): Record<string, unknown> {
  return {
    id: "01JAUDITCAPS0000000000000",
    ts: "2026-01-01T00:00:00.000Z",
    app: "billing",
    build_stamp: "abcdef1.0123456789ab.0123456789ab",
    action: "billing.approve_invoice",
    result: "error",
    surface: "rest",
    principal: { sub: "user-1", type: "user", jti: "jti-1" },
    acting_for: { sub: "user-1", type: "user" },
    resource: { type: "billing.invoice", id: "inv-1" },
    request: { id: "req-1", correlation_id: "corr-1" },
    error_code: "internal_error",
    external: { provider: "stripe", idempotency_key: "key-1" },
    reason: "approved",
    extra: { "billing.approved_count": 3 },
  };
}

function withField(base: Record<string, unknown>, field: FreeFormField, big: string) {
  const envelope = structuredClone(base);
  if (field === "extra") envelope.extra = { "billing.approval_code": big };
  else if (field.includes(".")) {
    const [outer, inner] = field.split(".") as [string, string];
    (envelope[outer] as Record<string, unknown>)[inner] = big;
  } else envelope[field] = big;
  return envelope;
}

export function checkAuditCaps(
  accepts: (envelope: unknown) => boolean,
  options: AuditCapOptions = {},
): AuditCapVerdict {
  const big = "x".repeat(options.oversize ?? DEFAULT_OVERSIZE);
  const base = baselineEnvelope();
  const findings: AuditCapFinding[] = [];
  if (!accepts(base)) {
    findings.push({
      rules: ["AUD-09"],
      field: "(baseline)",
      message: `the validator refuses a valid envelope, so no cap can be judged; ${cite("AUD-09")}`,
    });
  } else {
    for (const field of options.fields ?? FREE_FORM_FIELDS) {
      if (accepts(withField(base, field, big))) {
        findings.push({
          rules: ["AUD-09"],
          field,
          message: `"${field}" accepts a ${String(big.length)}-character value; the kernel length-caps free-form fields (${cite("AUD-09")})`,
        });
      }
    }
  }
  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report: ok
      ? "audit caps: every free-form field is capped"
      : findings.map((f) => `audit caps: ${f.message}`).join("\n"),
  };
}

export const auditCapsCheck: Check<object, { auditValidator?: (envelope: unknown) => boolean }> = {
  name: "checkAuditCaps",
  enforces: ["AUD-09"],
  description: "The kernel's audit validator refuses an oversized value in every free-form field.",
  runOnce: ({ options, apps }) => {
    if (!apps.includes("kernel")) return [];
    if (options.auditValidator === undefined) {
      return [{ app: "kernel", rules: ["AUD-09"], message: `apps/kernel exists and no auditValidator was handed in, so nothing holds its audit field caps (${cite("AUD-09")}).` }];
    }
    return checkAuditCaps(options.auditValidator).findings.map((finding) => ({ app: "kernel", ...finding }));
  },
};
