/**
 * Every pack rule sits at error in the resolved config, after adopter overrides
 * (`contracts/guides/enforcement.md`, "Turning the pack on"), and so does every
 * rule `configs.reactHooks` sets, over the files that config covers. One
 * exception (`WF-19a`): an id a `goes_red` entry of kind `lint-rule` or
 * `conformance` lists may sit at warn while the installed version is below
 * that entry's `error`. The caller reads the manifests; this stays pure.
 *
 * A resolved config is per file, so feed it every linted file. Inline
 * disables, configuration comments (`require-disable-reason` and
 * `checkSuppressions` hold those), `ignores`, and options that make a rule
 * vacuous are out of reach.
 */

import { cite, docPath } from "./cite.js";
import type { Check } from "./check.js";

export type Severity = "off" | "warn" | "error";

export type SeverityFindingKind =
  | "not_configured"
  | "below_error"
  | "unreadable";

export interface SeverityFinding {
  rule: string;
  kind: SeverityFindingKind;
  configured: unknown;
  message: string;
}

/** A warn-first id and the version from which it must be error: a `goes_red` entry's `id` and `error`. */
export interface WarnFirstExempt {
  id: string;
  error: string;
}

/** The part of an upgrade manifest the warn-first exemption reads. */
export interface WarnFirstManifest {
  release: string;
  goes_red?: readonly { id: string; kind: string; error?: string }[];
}

export interface SeverityFloorInput {
  /** The `rules` block of a resolved configuration. */
  resolved: Record<string, unknown> | undefined;
  /** `Object.keys(plugin.rules)`, held under `namespace`. */
  ruleNames: readonly string[];
  namespace?: string;
  /**
   * Rules held at error by their full names: the keys of
   * `plugin.configs.reactHooks.rules`, for a file that config's `files` covers.
   */
  qualifiedRules?: readonly string[];
  where?: string;
  /** The installed contracts version; with `exempt`, it decides which ids may warn. */
  installed?: string;
  /** Warn-first ids (`WF-19a`): below an entry's `error`, that id alone may sit at warn. */
  exempt?: readonly WarnFirstExempt[];
}

export interface SeverityVerdict {
  ok: boolean;
  findings: SeverityFinding[];
  report: string;
}

const NAMES: Record<string, Severity> = {
  "0": "off",
  "1": "warn",
  "2": "error",
  off: "off",
  warn: "warn",
  error: "error",
};

/** Undefined when the entry is not a severity or an array headed by one. */
export function severityOf(entry: unknown): Severity | undefined {
  const head = Array.isArray(entry) ? entry[0] : entry;
  if (typeof head !== "number" && typeof head !== "string") return undefined;
  const name = String(head);
  return Object.hasOwn(NAMES, name) ? NAMES[name] : undefined;
}

function parts(version: string): number[] {
  return (version.split(/[-+]/)[0] as string).split(".").map(Number);
}

/** Negative, zero or positive as `a` is below, at or above `b`; prerelease tags are ignored. */
export function compareVersions(a: string, b: string): number {
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < 3; i += 1) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/**
 * Ids that held at error before a released `goes_red` entry named them for a
 * widening. An exemption is by id, so honouring the entry would lower every
 * older case under the id to a warning, and `WF-19a` keeps an old id at error.
 */
const HELD_BEFORE_ENTRY: ReadonlySet<string> = new Set(["checkMigrations", "checkRoleSplit", "checkFaultInjectionCoverage", "actionspace/capability-descriptor-complete"]);

/**
 * The exempt list a caller passes, from the installed contracts' upgrade
 * manifests: the `goes_red` entries of kind `lint-rule` or `conformance`, each
 * with its own `error`, else the next major after its release (`WF-19a`). An
 * id that held at error before its entry (`HELD_BEFORE_ENTRY`) is left out.
 */
export function warnFirstExempt(manifests: readonly WarnFirstManifest[]): WarnFirstExempt[] {
  return manifests.flatMap((manifest) =>
    (manifest.goes_red ?? [])
      .filter((entry) => (entry.kind === "lint-rule" || entry.kind === "conformance") && !HELD_BEFORE_ENTRY.has(entry.id) && !HELD_BEFORE_ENTRY.has(`actionspace/${entry.id}`))
      .map((entry) => ({ id: entry.id, error: entry.error ?? `${(parts(manifest.release)[0] ?? 0) + 1}.0.0` })),
  );
}

/** The ids that may sit at warn for `installed`: those with an entry whose `error` it has not reached. */
export function warnFirstIds(installed: string | undefined, exempt: readonly WarnFirstExempt[] | undefined): Set<string> {
  if (installed === undefined) return new Set();
  return new Set((exempt ?? []).filter((entry) => compareVersions(installed, entry.error) < 0).map((entry) => entry.id));
}

/** A rule missing from the config is a finding, not a pass. */
export function checkSeverityFloor(input: SeverityFloorInput): SeverityVerdict {
  const namespace = input.namespace ?? "actionspace";
  const where = input.where ?? "the resolved configuration";
  const resolved = input.resolved ?? {};
  const findings: SeverityFinding[] = [];
  const warnFirst = warnFirstIds(input.installed, input.exempt);

  const keys = [...input.ruleNames.map((name) => `${namespace}/${name}`), ...(input.qualifiedRules ?? [])];
  for (const key of keys) {
    if (!(key in resolved)) {
      findings.push({
        rule: key,
        kind: "not_configured",
        configured: undefined,
        message: `${key} is not configured for ${where}, so it can fail nothing there (${cite("WF-19")}).`,
      });
      continue;
    }
    const entry = resolved[key];
    const severity = severityOf(entry);
    if (severity === undefined) {
      findings.push({
        rule: key,
        kind: "unreadable",
        configured: entry,
        message: `${key} is configured for ${where} in a form this cannot read as a severity (${cite("WF-19")}).`,
      });
      continue;
    }
    if (severity === "warn" && warnFirst.has(key)) continue;
    if (severity !== "error") {
      findings.push({
        rule: key,
        kind: "below_error",
        configured: entry,
        message: `${key} sits at ${severity} for ${where}. A rule below error has moved from rung 3 to rung 5 with nobody saying so: ${docPath("contracts/guides/enforcement.md")}, "Turning the pack on"; ${cite("WF-19")}.`,
      });
    }
  }

  const ok = findings.length === 0;
  return {
    ok,
    findings,
    report:
      ok ?
        `Every rule in the pack sits at error for ${where}.`
      : findings.map((finding) => finding.message).join("\n"),
  };
}

export const severityFloorCheck: Check = {
  name: "checkSeverityFloor",
  enforces: ["WF-19"],
  gates: ["packages/conformance/test/severity.test.ts"],
  description: "Every pack lint rule resolves to error for every linted file.",
};
