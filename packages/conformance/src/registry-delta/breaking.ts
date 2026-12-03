/**
 * The breaking classifier and the compatibility level it gates (`API-15`,
 * `API-15a`): every change to a capability's input or output, its REST
 * binding, or the set of capabilities, that breaks a caller built for the
 * previous snapshot, and the check that such a change raises the app's
 * `compat_level`.
 */

import { registryEntries } from "../attestations.js";
import { cite } from "../cite.js";
import { entriesByName, isObject, sameJson } from "./entries.js";
import { walkSchemas } from "./schema-walk.js";
import type { SchemaStep } from "./schema-walk.js";
import type { Check } from "../check.js";

/**
 * `API-15`'s breaking list, for the snapshot check that makes tier 1 binding
 * (`API-15a`). A caller breaks when a name, input or output field it reads is
 * gone, an input it omitted is required, a constraint narrows, a REST route
 * moves, or a referenced shape tightens. An output that widens is silent.
 */
export const BREAKING_KINDS = {
  capability_removed:
    `${cite("API-15")} and ${cite("CAP-14")}: a capability left the registry, so a caller naming it breaks; a rename is a removal and an addition.`,
  input_field_removed:
    `${cite("API-15")} and ${cite("CAP-14")}: an input field is gone, so a caller sending it is refused.`,
  input_field_required:
    `${cite("API-15")} and ${cite("CAP-14")}: an input field that was optional or absent now has to be sent, so a caller that left it out is refused.`,
  enum_narrowed:
    `${cite("API-15")} and ${cite("CAP-14")}: an input enum lost values, so a caller sending a removed one is refused.`,
  validation_tightened:
    `${cite("API-15")} and ${cite("CAP-14")}: an input constraint refuses more than it refused before, so input that was valid is now refused.`,
  rest_route_changed:
    `${cite("API-15")} and ${cite("CAP-14")}: the REST method or path is not the one the caller sends to, so its call reaches no capability.`,
  output_field_removed:
    `${cite("API-15")} and ${cite("CAP-14")}: an output field is gone, so a caller reading it reads nothing.`,
} as const;

export type BreakingDeltaKind = keyof typeof BREAKING_KINDS;

export interface BreakingDelta {
  capability: string;
  kind: BreakingDeltaKind;
  /** The input or output path, `rest`, or the capability name for a removal. */
  path: string;
  from: unknown;
  to: unknown;
  message: string;
}

/**
 * `API-15a`. Names every change to a capability's input or output, its REST
 * binding, or the set of capabilities, that breaks a caller built for the
 * previous snapshot. A field or capability added, a widened output and a
 * relaxed input are silent.
 */
export function classifyBreakingDelta(previous: unknown, current: unknown): BreakingDelta[] {
  const before = entriesByName(previous, "the base snapshot");
  const after = entriesByName(current, "the current snapshot");
  const findings: BreakingDelta[] = [];
  for (const [name, previousEntry] of before) {
    const currentEntry = after.get(name);
    if (currentEntry === undefined) {
      findings.push(breaking(name, "capability_removed", name, true, null, `the capability ${name} is gone or was renamed.`));
      continue;
    }
    findings.push(...schemaDeltas(name, previousEntry["input"], currentEntry["input"], "input"));
    findings.push(...schemaDeltas(name, previousEntry["output"], currentEntry["output"], "output"));
    findings.push(...restDeltas(name, previousEntry["rest"], currentEntry["rest"]));
  }
  return findings;
}

function breaking(
  capability: string,
  kind: BreakingDeltaKind,
  path: string,
  from: unknown,
  to: unknown,
  detail: string,
): BreakingDelta {
  return {
    capability,
    kind,
    path,
    from: from ?? null,
    to: to ?? null,
    message: `${capability}: ${detail} ${BREAKING_KINDS[kind]}`,
  };
}

type SchemaSide = "input" | "output";

/** `API-15`. A moved path or method is a route the caller does not send to. */
function restDeltas(capability: string, from: unknown, to: unknown): BreakingDelta[] {
  if (!isObject(from)) return [];
  const before = { method: from["method"] ?? null, path: from["path"] ?? null };
  if (!isObject(to)) {
    return [breaking(capability, "rest_route_changed", "rest", before, null, "the REST binding is gone.")];
  }
  const after = { method: to["method"] ?? null, path: to["path"] ?? null };
  if (sameJson(before, after)) return [];
  return [
    breaking(
      capability,
      "rest_route_changed",
      "rest",
      before,
      after,
      `the REST route moved from ${String(before.method)} ${String(before.path)} to ${String(after.method)} ${String(after.path)}.`,
    ),
  ];
}

/** A dotted place under `side`: a property `.name`, the items `[]`, a subschema keyword `.additionalProperties`. */
function placeOf(side: SchemaSide, at: readonly SchemaStep[]): string {
  return side + at.map((step) => (typeof step !== "string" ? `.${step.property}` : step === "items" ? "[]" : `.${step}`)).join("");
}

/**
 * The walk's moves that break a caller built for `from` (`API-15`). On input,
 * every move but a loosening: a move nothing can rank is a tightening, since
 * a false positive raises a level and a false negative breaks a caller. On
 * output, a field or a schema that is gone, since an output may widen freely.
 */
function schemaDeltas(capability: string, from: unknown, to: unknown, side: SchemaSide): BreakingDelta[] {
  const out: BreakingDelta[] = [];
  for (const move of walkSchemas(from, to)) {
    const place = placeOf(side, move.at);
    if (move.keyword === "properties" || (move.keyword === "schema" && side === "output")) {
      const path = move.field === undefined ? place : `${place}.${move.field}`;
      out.push(breaking(capability, side === "input" ? "input_field_removed" : "output_field_removed", path, move.from, move.to, `${path}: ${move.detail}`));
      continue;
    }
    if (side === "output" || move.direction === "loosened") continue;
    // An input schema that now refuses what it read refuses every value a caller sent there.
    if (move.keyword === "schema") {
      if (move.direction === "tightened") out.push(breaking(capability, "validation_tightened", place, move.from, move.to, `${place}: ${move.detail}`));
      continue;
    }
    if (move.keyword === "required" && move.field !== undefined) {
      const path = `${place}.${move.field}`;
      out.push(breaking(capability, "input_field_required", path, move.from, move.to, `${path}: ${move.detail}`));
      continue;
    }
    const narrowed = move.keyword === "enum" && move.from !== null;
    // Items held to a schema where none stood are the items themselves; a tuple that moved is the keyword.
    const path = move.keyword === "items" && move.direction === "tightened" ? `${place}[]` : `${place}.${move.keyword}`;
    out.push(breaking(capability, narrowed ? "enum_narrowed" : "validation_tightened", path, move.from, move.to, `${path}: ${move.detail}`));
  }
  return out;
}

export interface CompatibilityInput {
  /** JSON text, or the parsed snapshot. */
  previous: string | unknown;
  current: string | unknown;
}

export interface CompatibilityVerdict {
  ok: boolean;
  breaking: BreakingDelta[];
  previousLevel: number | undefined;
  currentLevel: number | undefined;
  problems: string[];
  report: string;
}

/**
 * `API-15a`, `CAP-14`. A breaking delta beside an unchanged compatibility level
 * fails, naming the delta; the same delta passes once the level rises, because
 * the open page then reloads instead of calling a shape that moved.
 */
export function checkCompatibilityLevel(input: CompatibilityInput): CompatibilityVerdict {
  const problems: string[] = [];
  let breaking: BreakingDelta[] = [];
  let previousLevel: number | undefined;
  let currentLevel: number | undefined;

  const read = (value: string | unknown, label: string): unknown => {
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value) as unknown;
    } catch (error) {
      problems.push(`${label} is not valid JSON: ${error instanceof Error ? error.message : ""}`);
      return [];
    }
  };

  const previous = read(input.previous, "the base snapshot");
  const current = read(input.current, "the current snapshot");
  previousLevel = snapshotCompatLevel(previous, "the base snapshot", problems);
  currentLevel = snapshotCompatLevel(current, "the current snapshot", problems);
  try {
    breaking = classifyBreakingDelta(previous, current);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const raised = previousLevel !== undefined && currentLevel !== undefined && currentLevel > previousLevel;
  const ok = problems.length === 0 && (breaking.length === 0 || raised);
  const report = compatibilityReport({ ok, breaking, previousLevel, currentLevel, problems, raised });
  return { ok, breaking, previousLevel, currentLevel, problems, report };
}

function snapshotCompatLevel(snapshot: unknown, label: string, problems: string[]): number | undefined {
  const entries = registryEntries(snapshot);
  if (entries === undefined) {
    problems.push(`${label} is not a serialized registry: expected a list of capabilities.`);
    return undefined;
  }
  if (entries.length === 0) return undefined;
  const levels = new Set<number>();
  for (const entry of entries) {
    const level = entry["compat_level"];
    if (!Number.isSafeInteger(level) || (level as number) <= 0) {
      problems.push(`${label}: the capability ${String(entry["name"])} records no positive integer compat_level (CAP-14).`);
      return undefined;
    }
    levels.add(level as number);
  }
  if (levels.size > 1) {
    problems.push(`${label}: the capabilities record different compat_level values (${[...levels].join(", ")}); an app has one level (CAP-14).`);
    return undefined;
  }
  return [...levels][0];
}

function compatibilityReport(args: {
  ok: boolean;
  breaking: BreakingDelta[];
  previousLevel: number | undefined;
  currentLevel: number | undefined;
  problems: string[];
  raised: boolean;
}): string {
  if (args.problems.length > 0) {
    return `${args.problems.join("\n")}\nThe compatibility check could not read both snapshots, so it refuses (${cite("API-15a")}, ${cite("CAP-14")}).`;
  }
  if (args.breaking.length === 0) {
    return `The snapshot records compat_level ${String(args.currentLevel ?? 1)}; no capability or input shape broke (${cite("API-15a")}, ${cite("CAP-14")}).`;
  }
  if (args.raised) {
    return (
      `The snapshot records compat_level ${String(args.currentLevel)} above ${String(args.previousLevel)}, ` +
      `so these breaking deltas are allowed for one deploy (${cite("API-15a")}):\n` +
      args.breaking.map((delta) => `- ${delta.message}`).join("\n")
    );
  }
  return (
    `The snapshot is at compat_level ${String(args.currentLevel)}, unchanged from ${String(args.previousLevel)}, ` +
    `but this change is breaking, so it must raise the level in the same pull request (${cite("API-15a")}, ${cite("CAP-14")}):\n` +
    args.breaking.map((delta) => `- ${delta.message}`).join("\n")
  );
}

export const compatibilityLevelCheck: Check = {
  name: "checkCompatibilityLevel",
  enforces: ["API-15a", "CAP-14"],
  gates: ["templates/capability-snapshot.test.ts"],
  description:
    "A snapshot change that removes or renames a capability, an input field or an output field, moves a REST route, makes an input required, narrows an enum or tightens validation at any depth (a union, reference or multipleOf change included) and leaves the app's compat_level unchanged fails, naming the delta; the same change passes once the level rises (packages/conformance/test/compatibility-level.test.ts).",
};
