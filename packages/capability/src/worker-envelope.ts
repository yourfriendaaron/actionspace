/**
 * A worker task's envelope is a subset of its orchestrator's (`IDN-14e`):
 * the one narrowing the kernel's `open_worker_envelope` and the in-memory
 * envelope port both apply, field by field. A field the request leaves out is
 * the orchestrator's; a field it widens refuses the whole request, naming the
 * field, and nothing is opened.
 */
import type { CoveredEntry, DeclaredReadSet } from "./agent-ports.js";
import { mandateBoundsIssues } from "./mandate-grant.js";

/** Depth 1: a worker never starts a task. Fan-out: at most 10 workers per orchestrator. */
export const WORKER_ENVELOPE_LIMITS = { depth: 1, fanout: 10 } as const;

/** The orchestrator's side of the narrowing. */
export interface WorkerEnvelopeParent {
  readonly capabilities: readonly string[];
  readonly read_set: DeclaredReadSet;
  /** Seconds since the epoch. */
  readonly exp: number;
}

/** What the request asks; absent fields keep the orchestrator's. */
export interface WorkerEnvelopeAsk {
  readonly capabilities?: readonly string[] | undefined;
  readonly read_set?: DeclaredReadSet | undefined;
  readonly exp?: number | undefined;
}

export type WorkerEnvelopeNarrowing =
  | { readonly ok: true; readonly capabilities: string[]; readonly read_set: DeclaredReadSet; readonly exp: number }
  | { readonly ok: false; readonly field: "capabilities" | "read_set.resource_types" | "read_set.data_classes" | "exp" };

const sortedSet = <T extends string>(values: readonly T[]): T[] => [...new Set(values)].sort();

/** Each asked field a subset of the orchestrator's, the expiry no later; else the first field that widens. */
export function narrowWorkerEnvelope(parent: WorkerEnvelopeParent, ask: WorkerEnvelopeAsk): WorkerEnvelopeNarrowing {
  const capabilities = sortedSet(ask.capabilities ?? parent.capabilities);
  if (capabilities.some((name) => !parent.capabilities.includes(name))) return { ok: false, field: "capabilities" };
  const resource_types = sortedSet(ask.read_set?.resource_types ?? parent.read_set.resource_types);
  if (resource_types.some((type) => !parent.read_set.resource_types.includes(type))) return { ok: false, field: "read_set.resource_types" };
  const data_classes = sortedSet(ask.read_set?.data_classes ?? parent.read_set.data_classes);
  if (data_classes.some((cls) => !parent.read_set.data_classes.includes(cls))) return { ok: false, field: "read_set.data_classes" };
  const exp = ask.exp ?? parent.exp;
  if (exp > parent.exp) return { ok: false, field: "exp" };
  return { ok: true, capabilities, read_set: { resource_types, data_classes }, exp };
}

/** A worker's ask for one entry it keeps: tighter bounds, fewer targets; absent, the orchestrator's. */
export interface WorkerEntryAsk {
  readonly capability: string;
  readonly bounds?: Readonly<Record<string, unknown>> | undefined;
  /** Each one of the orchestrator's targets for the entry, by type and id. */
  readonly targets?: readonly { readonly resource_type: string; readonly id: string }[] | undefined;
}

export type WorkerEntriesNarrowing =
  | { readonly ok: true; readonly entries: CoveredEntry[] }
  | { readonly ok: false; readonly capability: string; readonly field: "entry" | "bounds" | "targets" };

/**
 * Whether `asked` keeps within `granted`, structurally: every key it names is
 * one `granted` names, a number no larger (a cap), an array a subset, an
 * object within on each key, anything else equal. A capability's own
 * `compare` judges bounds whose sense this cannot read (a floor, say); the
 * app runs it before it asks.
 */
export function boundsWithin(asked: unknown, granted: unknown): boolean {
  if (typeof asked === "number" && typeof granted === "number") return asked <= granted;
  if (Array.isArray(asked) && Array.isArray(granted)) {
    const held = granted.map((value) => JSON.stringify(value));
    return asked.every((value) => held.includes(JSON.stringify(value)));
  }
  if (asked !== null && granted !== null && typeof asked === "object" && typeof granted === "object" && !Array.isArray(asked) && !Array.isArray(granted)) {
    const grantedFields = granted as Record<string, unknown>;
    return Object.entries(asked as Record<string, unknown>).every(
      ([key, value]) => Object.prototype.hasOwnProperty.call(grantedFields, key) && boundsWithin(value, grantedFields[key]),
    );
  }
  return JSON.stringify(asked) === JSON.stringify(granted);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** `asked` laid over `granted`: a key the ask leaves out keeps the granted value, at every level of nesting. */
export function mergeWorkerBounds(granted: Readonly<Record<string, unknown>>, asked: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const merged: Record<string, unknown> = structuredClone({ ...granted });
  for (const [key, value] of Object.entries(asked)) {
    const held = granted[key];
    merged[key] = isPlainObject(value) && isPlainObject(held) ? mergeWorkerBounds(held, value) : structuredClone(value);
  }
  return merged;
}

/**
 * A mandated worker's entries (`IDN-14e`): one per capability it keeps, the
 * orchestrator's unless asked tighter. Asked bounds are laid over the
 * orchestrator's, so a key the ask leaves out keeps its granted value, and
 * the result must satisfy the capability's stored bounds schema
 * (`schemaOf`, when the caller holds it). An asked entry the worker does not
 * keep, bounds outside the orchestrator's or its schema, a target it does
 * not hold, or no targets where the orchestrator's entry names some (an
 * empty list is unrestricted) refuses the whole request, naming the capability.
 */
export function narrowWorkerEntries(
  parent: readonly CoveredEntry[],
  kept: readonly string[],
  asked: readonly WorkerEntryAsk[] = [],
  schemaOf?: (capability: string) => unknown,
): WorkerEntriesNarrowing {
  const byCapability = new Map(parent.map((entry) => [entry.capability, entry]));
  for (const ask of asked) {
    if (!kept.includes(ask.capability) || !byCapability.has(ask.capability)) return { ok: false, capability: ask.capability, field: "entry" };
  }
  const entries: CoveredEntry[] = [];
  for (const entry of parent) {
    if (!kept.includes(entry.capability)) continue;
    const ask = asked.find((one) => one.capability === entry.capability);
    if (ask?.bounds !== undefined && !boundsWithin(ask.bounds, entry.bounds)) return { ok: false, capability: entry.capability, field: "bounds" };
    const bounds = ask?.bounds === undefined ? structuredClone(entry.bounds) : mergeWorkerBounds(entry.bounds, ask.bounds);
    const schema = ask?.bounds === undefined ? undefined : schemaOf?.(entry.capability);
    if (schema !== undefined && mandateBoundsIssues(schema, bounds).length > 0) return { ok: false, capability: entry.capability, field: "bounds" };
    let targets = entry.targets;
    if (ask?.targets !== undefined) {
      if (ask.targets.length === 0 && entry.targets.length > 0) return { ok: false, capability: entry.capability, field: "targets" };
      const chosen = ask.targets.map((wanted) => entry.targets.find((held) => held.resource_type === wanted.resource_type && held.id === wanted.id));
      if (chosen.some((held) => held === undefined)) return { ok: false, capability: entry.capability, field: "targets" };
      targets = chosen as CoveredEntry["targets"];
    }
    entries.push({
      capability: entry.capability,
      bounds,
      targets: targets.map((target) => ({ ...target })),
      slots: entry.slots.map((slot) => ({ ...slot })),
      mitigation: [...entry.mitigation],
    });
  }
  return { ok: true, entries };
}
