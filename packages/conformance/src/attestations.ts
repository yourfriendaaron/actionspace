/**
 * Checks that a `rate_limit` (`CAP-17`) or `visibility` (`CAP-19`) opt-out's
 * reason is re-read by its `reattest_by` date (`contracts/guides/enforcement.md`).
 * Reads the registry snapshot (`CAP-14`), not source, since a spread or helper
 * hides an opt-out from the call site.
 *
 * It can fail with no change: the passage of time is the event. The horizon
 * stops `9999-12-31` defeating it. It cannot judge whether the reason is true.
 */

import { z } from "zod";
import type { Check } from "./check.js";
import { cite } from "./cite.js";

/** As the snapshot carries it; `define()` requires the date (`AttestedOptOut`). */
export const OptOutSchema = z
  .object({
    none: z.literal(true),
    reason: z.string().min(1),
    reattest_by: z.iso.date(),
  })
  .strict();

export type OptOut = z.infer<typeof OptOutSchema>;

export const OPT_OUT_FIELDS = ["rate_limit", "visibility"] as const;

/** The rule an opt-out field answers to: `visibility` is `CAP-19`'s, `rate_limit` and any other `CAP-17`'s. */
function ruleOf(field: string): string {
  return field === "visibility" ? "CAP-19" : "CAP-17";
}

function rule(field: string): string {
  return cite(ruleOf(field));
}

/** A parameter, not doctrine. */
export const DEFAULT_HORIZON_DAYS = 365;

export type AttestationFindingKind =
  | "missing"
  | "malformed"
  | "expired"
  /** An expiry that never fires. */
  | "beyond_horizon";

export interface AttestationFinding {
  capability: string;
  field: string;
  /** `CAP-17` or `CAP-19` by the field; both where the snapshot is unreadable. */
  rules: string[];
  kind: AttestationFindingKind;
  reason: string;
  /** As written; absent when missing. */
  reattest_by?: unknown;
  message: string;
}

export interface AttestationOptions {
  /** `YYYY-MM-DD` or a Date; defaults to the clock. */
  today?: string | Date;
  horizonDays?: number;
  fields?: readonly string[];
}

export interface AttestationVerdict {
  ok: boolean;
  findings: AttestationFinding[];
  today: string;
  horizonDays: number;
  report: string;
}

/** An unparseable snapshot is a finding, never an empty pass. */
export function checkAttestations(
  snapshot: string | unknown,
  options: AttestationOptions = {},
): AttestationVerdict {
  const horizonDays = options.horizonDays ?? DEFAULT_HORIZON_DAYS;
  const fields = options.fields ?? OPT_OUT_FIELDS;
  const today = normalizeToday(options.today);
  const todayDay = dayNumber(today);
  if (todayDay === undefined) {
    throw new Error(`checkAttestations: today ("${today}") is not a calendar date in YYYY-MM-DD.`);
  }
  const findings: AttestationFinding[] = [];

  const entries = registryEntries(snapshot);
  if (entries === undefined) {
    return verdict(
      [
        {
          capability: "(none)",
          field: "(none)",
          rules: ["CAP-17", "CAP-19"],
          kind: "malformed",
          reason: "",
          message: "the snapshot is not a serialized registry: expected a list of capabilities.",
        },
      ],
      today,
      horizonDays,
    );
  }

  for (const entry of entries) {
    const name = typeof entry["name"] === "string" ? entry["name"] : "(unnamed)";
    for (const field of fields) {
      const value = entry[field];
      if (!isObject(value) || value["none"] !== true) continue;
      const reason = typeof value["reason"] === "string" ? value["reason"] : "";
      const raw = value["reattest_by"];

      if (raw === undefined || raw === null) {
        findings.push({
          capability: name,
          field,
          rules: [ruleOf(field)],
          kind: "missing",
          reason,
          message: `${name}: the ${field} opt-out (${rule(field)}) carries no reattest_by, so nothing ever re-reads "${reason}".`,
        });
        continue;
      }
      const day = typeof raw === "string" ? dayNumber(raw) : undefined;
      if (day === undefined) {
        findings.push({
          capability: name,
          field,
          rules: [ruleOf(field)],
          kind: "malformed",
          reason,
          reattest_by: raw,
          message: `${name}: the ${field} opt-out's (${rule(field)}) reattest_by is not a calendar date in YYYY-MM-DD.`,
        });
        continue;
      }
      if (day < todayDay) {
        findings.push({
          capability: name,
          field,
          rules: [ruleOf(field)],
          kind: "expired",
          reason,
          reattest_by: raw,
          message: `${name}: the ${field} opt-out (${rule(field)}) was due for re-attestation on ${raw}. Decide whether "${reason}" is still true, then move the date or remove the opt-out.`,
        });
        continue;
      }
      if (day - todayDay > horizonDays) {
        findings.push({
          capability: name,
          field,
          rules: [ruleOf(field)],
          kind: "beyond_horizon",
          reason,
          reattest_by: raw,
          message: `${name}: the ${field} opt-out (${rule(field)}) is attested to ${raw}, which is more than ${horizonDays} days out. An expiry that far away never fires.`,
        });
      }
    }
  }

  return verdict(findings, today, horizonDays);
}

export const attestationsCheck: Check = {
  name: "checkAttestations",
  enforces: ["CAP-17", "CAP-19"],
  description: "A rate_limit or visibility opt-out carries a reattest_by date that is not past or beyond the horizon.",
  run: (app) => (app.snapshot === undefined ? [] : checkAttestations(app.registry, app.options.today === undefined ? {} : { today: app.options.today }).findings),
};

function verdict(
  findings: AttestationFinding[],
  today: string,
  horizonDays: number,
): AttestationVerdict {
  const ok = findings.length === 0;
  return {
    ok,
    findings,
    today,
    horizonDays,
    report:
      ok ?
        `Every opt-out reason is attested past ${today} and within ${horizonDays} days of it.`
      : findings.map((finding) => `${finding.kind}: ${finding.message}`).join("\n"),
  };
}

/** Days since the epoch for a `YYYY-MM-DD` that is a real calendar date. */
export function dayNumber(value: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const stamp = Date.UTC(year, month - 1, day);
  const back = new Date(stamp);
  // Round trip catches dates Date.UTC would roll over (Feb 31).
  if (back.getUTCFullYear() !== year || back.getUTCMonth() + 1 !== month) return undefined;
  if (back.getUTCDate() !== day) return undefined;
  return Math.floor(stamp / 86400000);
}

export function normalizeToday(value: string | Date | undefined): string {
  if (typeof value === "string") return value;
  return (value ?? new Date()).toISOString().slice(0, 10);
}

/**
 * The entries of a serialized registry: a top-level list, or a name-keyed
 * object with at least one entry whose every value is a plain object.
 * Anything else — a number, a string, a list wrapped in an object, `{}` — is
 * `undefined`, so no snapshot check reads it as an empty registry;
 * `Registry.serialize()` emits a list, so `{}` is never a real snapshot.
 */
export function registryEntries(snapshot: string | unknown): Record<string, unknown>[] | undefined {
  let value: unknown = snapshot;
  if (typeof snapshot === "string") {
    try {
      value = JSON.parse(snapshot);
    } catch {
      return undefined;
    }
  }
  const list =
    Array.isArray(value) ? value
    : isObject(value) && Object.keys(value).length > 0 && Object.values(value).every(isObject) ? Object.values(value)
    : undefined;
  if (list === undefined || !list.every(isObject)) return undefined;
  return list.filter(isObject);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
