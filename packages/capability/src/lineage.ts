// SECURITY: the lineage recorder and its refusals (`DATA-25`), and the derived erasure's walk (`DATA-20a`), `contracts/security.md` "Security-sensitive paths".
/**
 * Learning writes carry runtime lineage (`DATA-25`, `CAP-08`).
 *
 * A learning write stores text the app derived. Its lineage is the agent
 * task's read set as the runtime recorded it: the act activity passes it as
 * the `lineage` invoke option on the agent act surface, and the pipeline
 * freezes it into `ctx.lineage`, which a nested call inherits from its caller,
 * so text handed on keeps its sources; empty on every other surface. No model
 * names it and no input schema holds it.
 *
 * `defineDerivedRecord` registers a resource type learning writes produce,
 * with its one data class and, where the app runs agents, its remover; a
 * learning capability names it as its `resource_type`. Lineage reaches a
 * write only on a registry holding agent definitions
 * (`registry.registerAgentDefinitions`). Before the handler the pipeline refuses the write
 * `cross_app` (a source this app's registry holds nowhere), `lineage_unnamed`
 * (a whole-type read, `{ resource_type, id: "*" }`) or `class_exceeded` (a
 * source above the derived type's class). After it, on the write's own unit,
 * the lineage is flattened, a derived source contributing its own stored
 * lineage, and written to the domain's one lineage table, indexed by source,
 * so one lookup finds every record derived from a source at any depth.
 *
 * `removeDerived` is the walk the derived erasure runs: every record whose
 * lineage holds an erased id, and every erased record that is itself derived,
 * goes through its type's remover, with its lineage rows, in the caller's unit.
 *
 * `defineEraseDerived` defines a domain's `erase_derived` (`DATA-20a`): the
 * walk under its erasure admission, then the records' search entries and the
 * transcript rows whose lineage holds an erased id, in its own unit. The
 * pipeline chains it after the handler of every erasure path whose resource
 * type it reaches (`registry.derivedErasuresOf`); no handler invokes it.
 */

import { z } from "zod";
import type { Capability, FailureState, RegisteredCapability } from "./descriptor.js";
import { InternalError, LINEAGE_REFUSAL_STATUS, LearningRefused } from "./errors.js";
import type { LineageRefusalCode } from "./errors.js";
import { atLeast } from "./data-class.js";
import type { DataClass } from "./data-class.js";
import type { InvocationContext, LineageEntry } from "./invocation-context.js";
import type { LineageStore, Logger, SearchProjectionPort, UnitHandle } from "./ports.js";
import { LEARNED_TAG, defineDerivedErasureCapability, derivedRemoverOf } from "./registry.js";
import type { DerivedRemover, DerivedType, Registry } from "./registry.js";
import { searchResourceType } from "./search.js";
import type { SearchResourceType, SearchResourceTypeDeclaration } from "./search.js";

export { LEARNED_TAG } from "./registry.js";
export type { DerivedRemover, DerivedType, DerivedTypeRegistration } from "./registry.js";
export type { LineageEntry } from "./invocation-context.js";
export type { LineageStore } from "./ports.js";

/** The id of a whole-type read the runtime could not name by id; a learning write carrying one is refused `lineage_unnamed`. */
export const UNNAMED_SOURCE_ID = "*";

/** The longest resource type or id one lineage entry holds, in characters. */
export const LINEAGE_FIELD_MAX_CHARS = 200;

/** The most entries one invocation's lineage holds: a read set past it is a runtime fault, never truncated. */
export const LINEAGE_MAX_ENTRIES = 10_000;

/** `CAP-21`, `DATA-25`. What every learning capability spreads into its `failure_states`. */
export const LEARNING_FAILURE_STATES: readonly FailureState[] = Object.freeze([
  Object.freeze({
    code: "class_exceeded",
    status: LINEAGE_REFUSAL_STATUS.class_exceeded,
    when: "the agent task read a record above the derived type's data class",
  }),
  Object.freeze({
    code: "cross_app",
    status: LINEAGE_REFUSAL_STATUS.cross_app,
    when: "the agent task read a record of another app",
  }),
  Object.freeze({
    code: "lineage_unnamed",
    status: LINEAGE_REFUSAL_STATUS.lineage_unnamed,
    when: "the agent task read a whole resource type the runtime could not name by id",
  }),
]);

const EMPTY: readonly LineageEntry[] = Object.freeze([]);

/** The frozen empty lineage every invocation off the agent act surface reads. */
export function emptyLineage(): readonly LineageEntry[] {
  return EMPTY;
}

/**
 * `DATA-25`. The lineage invoke option as `ctx.lineage` holds it: a frozen
 * copy of `{ resource_type, id }` entries, duplicates kept once. `undefined`
 * for an option of any other shape, which the pipeline refuses rather than
 * reads in part.
 */
export function frozenLineage(option: unknown): readonly LineageEntry[] | undefined {
  if (option === undefined) return EMPTY;
  if (!Array.isArray(option) || option.length > LINEAGE_MAX_ENTRIES) return undefined;
  const seen = new Set<string>();
  const out: LineageEntry[] = [];
  for (const entry of option as unknown[]) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const { resource_type: type, id } = entry as Record<string, unknown>;
    if (!fits(type) || !fits(id)) return undefined;
    const key = keyOf({ resource_type: type, id });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(Object.freeze({ resource_type: type, id }));
  }
  return out.length === 0 ? EMPTY : Object.freeze(out);
}

function fits(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= LINEAGE_FIELD_MAX_CHARS;
}

function keyOf(entry: LineageEntry): string {
  return JSON.stringify([entry.resource_type, entry.id]);
}

function distinct(entries: readonly LineageEntry[]): LineageEntry[] {
  const seen = new Map<string, LineageEntry>();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (!seen.has(key)) seen.set(key, { resource_type: entry.resource_type, id: entry.id });
  }
  return [...seen.values()];
}

/** What a domain declares once for each derived type. */
export interface DefineDerivedRecordOptions<Row> {
  readonly domain: string;
  /** `<domain>.<resource>`, of `domain` (`CAP-27`). */
  readonly resource_type: DerivedType["resource_type"];
  /** The type's one class; a learning write with a source above it is refused `class_exceeded`. */
  readonly data_class: DataClass;
  /**
   * Removes the named records in the caller's unit and answers the count; the
   * derived erasure runs it, and `defineEraseDerived` refuses a domain whose
   * type has none. An app whose registry holds no agent definition writes no
   * lineage for the type and may leave it out.
   */
  readonly remover?: DerivedRemover;
  /**
   * The type's search declaration, where the app searches it: its cards are
   * wrapped `learned` on every surface (`SEC-08`), at the type's class.
   */
  readonly search?: Omit<SearchResourceTypeDeclaration<Row>, "resource_type" | "data_class" | "external_text">;
}

/** A registered derived type, and its search declaration for `defineSearch` where it declared one. */
export interface DerivedRecord<Row> {
  readonly type: DerivedType;
  readonly search?: SearchResourceType<Row>;
}

/**
 * `DATA-25`. Registers a derived type on `registry`, before any learning
 * capability that names it and before the app's search, which lists
 * `search` where it is declared.
 */
export function defineDerivedRecord<Row>(registry: Registry, options: DefineDerivedRecordOptions<Row>): DerivedRecord<Row> {
  const type = registry.registerDerivedType({
    domain: options.domain,
    resource_type: options.resource_type,
    data_class: options.data_class,
    ...(options.remover === undefined ? {} : { remover: options.remover }),
  });
  if (options.search === undefined) return Object.freeze({ type });
  const search = searchResourceType<Row>({
    ...options.search,
    resource_type: type.resource_type,
    data_class: type.data_class,
    external_text: LEARNED_TAG,
  });
  return Object.freeze({ type, search });
}

/** One refusal of a learning write's lineage, with the source that caused it. */
export interface LineageRefusal {
  readonly code: LineageRefusalCode;
  readonly source: LineageEntry;
}

/**
 * `DATA-25`. The first refusal `lineage` earns a write of `derived`, in the
 * order each entry is judged: another app's source, then an unnamed read,
 * then a source above the derived type's class. `undefined` admits it.
 */
export function lineageRefusal(registry: Registry, derived: DerivedType, lineage: readonly LineageEntry[]): LineageRefusal | undefined {
  for (const source of lineage) {
    const held = registry.sourceClass(source.resource_type);
    if (held === undefined) return { code: "cross_app", source };
    if (source.id === UNNAMED_SOURCE_ID) return { code: "lineage_unnamed", source };
    if (!atLeast(derived.data_class, held)) return { code: "class_exceeded", source };
  }
  return undefined;
}

const REFUSAL_DETAIL: Readonly<Record<LineageRefusalCode, string>> = {
  cross_app: "A source of this write is another app's record; a learning write is made from this app's records alone.",
  lineage_unnamed: "A source of this write is a whole resource type the runtime could not name by id, so no erasure could follow it.",
  class_exceeded: "A source of this write is above the derived type's data class.",
};

/** The error a refusal answers: the code and the source's type and id, never its content (`ERR-13`). */
export function learningRefused(refusal: LineageRefusal): LearningRefused {
  return new LearningRefused(refusal.code, refusal.source, REFUSAL_DETAIL[refusal.code]);
}

/**
 * `DATA-25`. The lineage as stored: every source, and for each source that
 * is a derived record of `domain`, its own stored lineage, which is already
 * flat. A derived source of another domain contributes itself: this unit's
 * role reaches its own domain's table alone (`DATA-05a`), and the agent's
 * read set carries that record's lineage from the read that saw it.
 */
export async function flattenLineage(args: {
  registry: Registry;
  store: LineageStore;
  domain: string;
  lineage: readonly LineageEntry[];
  unit: UnitHandle;
}): Promise<LineageEntry[]> {
  const derived = args.lineage.filter((source) => args.registry.derivedType(source.resource_type)?.domain === args.domain);
  const stored = derived.length === 0 ? [] : await args.store.sourcesOf({ domain: args.domain, records: derived, unit: args.unit });
  return distinct([...args.lineage, ...stored]);
}

/** `DATA-25`. Flattens `lineage` and writes it as `record`'s rows, on the write's unit. */
export async function recordLineage(args: {
  registry: Registry;
  store: LineageStore;
  derived: DerivedType;
  record_id: string;
  lineage: readonly LineageEntry[];
  unit: UnitHandle;
}): Promise<LineageEntry[]> {
  const sources = await flattenLineage({ registry: args.registry, store: args.store, domain: args.derived.domain, lineage: args.lineage, unit: args.unit });
  const record = { resource_type: args.derived.resource_type, id: args.record_id };
  // A record is never its own source: a rewrite of a derived record that read itself names its older sources.
  const own = keyOf(record);
  const kept = sources.filter((source) => keyOf(source) !== own);
  if (kept.length > 0) await args.store.record({ domain: args.derived.domain, record, sources: kept, unit: args.unit });
  return kept;
}

/** What `removeDerived` removed, by derived type, sorted. */
export interface DerivedRemoval {
  readonly resource_type: string;
  readonly removed: number;
}

/**
 * `DATA-20a`, `DATA-25`. Removes, in the caller's unit, every record of
 * `domain` whose lineage holds one of `erased`, and every erased record that
 * is itself one of the domain's derived types: their lineage rows first,
 * while the records still admit them, then each type's remover. A remover
 * answering zero for records the lineage named throws (in the chain after an
 * erasure path, an erased derived record that path removed is no such record), so the walk never
 * reports success with a derived record left, and so does an erased entry
 * naming a whole type; the caller's unit then rolls the whole walk back.
 */
export async function removeDerived(
  ctx: InvocationContext,
  args: { registry: Registry; store: LineageStore; domain: string; erased: readonly LineageEntry[] },
): Promise<DerivedRemoval[]> {
  return (await walkDerived(ctx, args)).removals;
}

/**
 * `DATA-20a`. Names, on the erasure's unit, what its erasure policies admit
 * across owners: the erased sources, whose lineage rows the lookup reads, and
 * the derived records found, whose lineage rows and records it removes.
 * runtime-pg's lineage store writes them as transaction-local settings; the
 * memory store admits everything already.
 */
export interface DerivedErasureAdmission {
  admit(args: { domain: string; sources: readonly LineageEntry[]; records: readonly LineageEntry[]; unit: UnitHandle }): Promise<void>;
}

/** The lineage store a derived erasure runs on: the walk, and the admission its erasure policies read. */
export type ErasableLineageStore = LineageStore & DerivedErasureAdmission;

async function walkDerived(
  ctx: InvocationContext,
  args: { registry: Registry; store: LineageStore; domain: string; erased: readonly LineageEntry[]; admit?: DerivedErasureAdmission["admit"]; pathErased?: true },
): Promise<{ removals: DerivedRemoval[]; targets: LineageEntry[] }> {
  const unit: UnitHandle = { handle: ctx.db };
  const erased = distinct(args.erased);
  // A whole-type entry matches no stored lineage row: the walk would remove nothing and report success.
  const unnamed = erased.find((entry) => entry.id === UNNAMED_SOURCE_ID);
  if (unnamed !== undefined) {
    throw new InternalError(`An erased entry of ${unnamed.resource_type} names the whole type ("${UNNAMED_SOURCE_ID}"), which no stored lineage row holds, so no derived record would be removed (DATA-20a).`);
  }
  if (args.admit !== undefined && erased.length > 0) await args.admit({ domain: args.domain, sources: erased, records: [], unit });
  const found = erased.length === 0 ? [] : await args.store.derivedFrom({ domain: args.domain, sources: erased, unit });
  const own = erased.filter((entry) => args.registry.derivedType(entry.resource_type)?.domain === args.domain);
  const targets = distinct([...own, ...found]);
  if (targets.length === 0) return { removals: [], targets };
  if (args.admit !== undefined) await args.admit({ domain: args.domain, sources: erased, records: targets, unit });
  const byType = new Map<string, string[]>();
  for (const target of targets) {
    const type = args.registry.derivedType(target.resource_type);
    if (type === undefined || type.domain !== args.domain) {
      throw new InternalError(`The lineage of ${args.domain} names a record of ${target.resource_type}, which is none of its derived types (DATA-25).`);
    }
    byType.set(target.resource_type, [...(byType.get(target.resource_type) ?? []), target.id]);
  }
  await args.store.forget({ domain: args.domain, records: targets, unit });
  // In the chain after an erasure path, an erased record that is itself derived may be gone already, removed by that path.
  const named = new Set((args.pathErased === true ? found : targets).map((entry) => entry.resource_type));
  const out: DerivedRemoval[] = [];
  for (const [resourceType, ids] of [...byType.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const remover = derivedRemoverOf(args.registry, resourceType);
    if (remover === undefined) throw new InternalError(`${resourceType}: no remover is registered for the derived type (DATA-25).`);
    const removed = await remover(Object.freeze([...ids].sort()), ctx);
    if (!Number.isInteger(removed) || removed < 0) {
      throw new InternalError(`${resourceType}: the derived type's remover answered no count of records removed (DATA-20a).`);
    }
    if (removed === 0 && named.has(resourceType)) {
      throw new InternalError(`${resourceType}: the remover removed none of the ${String(ids.length)} records the lineage erased (DATA-20a).`);
    }
    out.push({ resource_type: resourceType, removed });
  }
  return { removals: out, targets };
}

/** A port a derived erasure is wired without, and why: an app that keeps no such rows says so. */
export interface NotWired {
  readonly none: true;
  readonly reason: string;
}

/**
 * `DATA-20a`. The app's transcript store as the derived erasure reaches it:
 * runtime-pg's `createPgTranscriptErasure`. On the erasure's unit, it deletes
 * every transcript row whose lineage holds one of `sources`, with that
 * lineage, and answers the rows deleted.
 */
export interface DerivedTranscripts {
  removeDerivedFrom(args: { sources: readonly LineageEntry[]; unit: UnitHandle }): Promise<number>;
}

/** The capability name a domain's derived erasure takes unless the app names another. */
export const ERASE_DERIVED = "erase_derived";

export interface EraseDerivedOptions {
  /**
   * The domain whose derived types it walks: every one it registered before
   * this call. An app that runs agent tasks and has no derived types defines
   * one for its agents domain, which removes transcript rows alone.
   */
  readonly domain: string;
  /** Default `erase_derived`. */
  readonly name?: string;
  /** The scope its caller holds: every erasure path's caller holds it too. */
  readonly required_scope: string;
  /** The domain's lineage store; absent only for a domain with no derived types. */
  readonly store?: ErasableLineageStore;
  /** The search projection its derived types' entries are removed through; `none` where the app searches none of them. */
  readonly search: SearchProjectionPort | NotWired;
  /** The app's transcript store; `none` where the app runs no agent task. */
  readonly transcripts: DerivedTranscripts | NotWired;
  readonly logger: Logger;
  /** The date its visibility opt-out is re-read by (`CAP-19`). */
  readonly reattest_by: string;
}

// An erased entry names its record by id: a whole-type one (`id: "*"`) matches no stored lineage row, so the walk
// would remove nothing and report success (`lineage_unnamed`).
const ErasedEntry = z
  .strictObject({
    resource_type: z.string().min(1).max(LINEAGE_FIELD_MAX_CHARS),
    id: z.string().min(1).max(LINEAGE_FIELD_MAX_CHARS),
  })
  .refine((entry) => entry.id !== UNNAMED_SOURCE_ID, {
    message: `An erased entry's id names one record; "${UNNAMED_SOURCE_ID}" names a whole resource type, which no stored lineage row holds, so no derived record would be removed (lineage_unnamed).`,
  });
const EraseDerivedInput = z.strictObject({ erased: z.array(ErasedEntry).min(1).max(LINEAGE_MAX_ENTRIES) });
const EraseDerivedOutput = z.object({
  removed: z.array(z.object({ resource_type: z.string(), removed: z.number().int().min(0) })),
  search_entries: z.number().int().min(0),
  transcript_rows: z.number().int().min(0),
});

/** A domain's `erase_derived`, as the pipeline chains it after an erasure path. */
export type EraseDerived = RegisteredCapability<typeof EraseDerivedInput, typeof EraseDerivedOutput>;

/** What one derived erasure removed. */
export type DerivedErasureResult = z.output<typeof EraseDerivedOutput>;

function wired<T extends object>(port: T | NotWired): T | undefined {
  return "none" in port && port.none === true ? undefined : (port as T);
}

/**
 * `DATA-20a`. Defines `domain`'s `erase_derived` on `registry`, after the
 * domain's derived types, each of which declares its remover. The pipeline
 * chains it after every erasure path whose resource type it reaches. One
 * unit, on `job` and `cli` only, under no visibility, and the pipeline sets
 * no bypass for it: it crosses owners by the erasure policies its admission
 * names. In its unit it removes every derived record whose lineage holds an
 * erased id (each type's remover; a generated document's stages its object's
 * deletion), their search entries and embeddings, every transcript row whose
 * lineage holds an erased id, a derived record it removes or their whole
 * type, and the lineage rows. Without derived types it removes the transcript
 * rows alone. It never calls the embedder. A failure logs
 * `derived_erasure_failed` and throws, so the erasure path rolls back.
 */
export function defineEraseDerived(registry: Registry, options: EraseDerivedOptions): EraseDerived {
  const { domain, store, logger } = options;
  const name = options.name ?? ERASE_DERIVED;
  const types = registry.derivedTypes().filter((type) => type.domain === domain);
  const search = wired(options.search);
  const transcripts = wired(options.transcripts);
  if (types.length > 0 && store === undefined) {
    throw new Error(`${name}: the domain ${domain} has derived types, and its derived erasure walks its lineage store (DATA-20a, DATA-25).`);
  }
  // Transcript rows hold whatever an agent task read, at any class.
  const dataClass = transcripts !== undefined ? "restricted" : types.reduce<DataClass>((high, type) => (atLeast(type.data_class, high) ? type.data_class : high), "public");
  const cap: Capability<typeof EraseDerivedInput, typeof EraseDerivedOutput> = {
    name,
    title: "Erase derived records",
    summary:
      "Remove for good every record, generated document, search entry and agent transcript row made from the erased records, " +
      "whoever owns them. Invoked last by an erasure path; never offered to a person or an agent.",
    required_scope: options.required_scope,
    visibility: {
      none: true,
      reason: "an erasure reaches every owner's records derived from the erased ones; its erasure policies admit those rows alone",
      reattest_by: options.reattest_by,
    },
    side_effects: ["destructive"],
    data_class: dataClass,
    resource_type: `${domain}.lineage`,
    concurrency: { none: true, reason: "an erasure removes each derived record whatever version it holds" },
    reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
    surfaces: ["job", "cli"],
    failure_states: [],
    input: EraseDerivedInput,
    output: EraseDerivedOutput,
    handler: async ({ erased }, ctx) => {
      try {
        const unit: UnitHandle = { handle: ctx.db };
        const { removals, targets } =
          store === undefined ? { removals: [], targets: [] } : await walkDerived(ctx, { registry, store, domain, erased, admit: (args) => store.admit(args), pathErased: true });
        const searched = new Set<string>((registry.search()?.search?.resource_types ?? []).map((type) => type.resource_type));
        const listed = targets.filter((target) => searched.has(target.resource_type));
        let entries = 0;
        if (listed.length > 0) {
          if (search === undefined) {
            throw new InternalError(`${name}: the app searches ${domain}'s derived types and the derived erasure is wired with no search projection (DATA-20a).`);
          }
          for (const target of listed) entries += await search.remove(unit, { resource_type: target.resource_type, row_id: target.id });
        }
        let rows = 0;
        if (transcripts !== undefined) {
          const reached = distinct([...erased, ...targets]);
          const wholeTypes = [...new Set(reached.map((entry) => entry.resource_type))].map((type) => ({ resource_type: type, id: UNNAMED_SOURCE_ID }));
          rows = await transcripts.removeDerivedFrom({ sources: distinct([...reached, ...wholeTypes]), unit });
        }
        ctx.auditExtra(`${domain}.derived_removed`, removals.reduce((sum, removal) => sum + removal.removed, 0));
        return { removed: removals, search_entries: entries, transcript_rows: rows };
      } catch (err) {
        logger.internal("derived_erasure_failed", { capability: name, correlation_id: ctx.correlation_id, domain });
        throw err;
      }
    },
  };
  return defineDerivedErasureCapability(cap, registry, domain, transcripts !== undefined);
}

/** A lineage table held in memory, for a test domain (`createPgLineageStore` is the real one). */
export interface MemoryLineageStore extends ErasableLineageStore {
  /** Every row, by domain, in insertion order. */
  rows(domain: string): { record_type: string; record_id: string; source_type: string; source_id: string }[];
}

/** An in-memory `LineageStore`. It is not transactional: a rolled-back unit keeps what it wrote. */
export function createMemoryLineageStore(): MemoryLineageStore {
  const tables = new Map<string, Map<string, { record_type: string; record_id: string; source_type: string; source_id: string }>>();
  const table = (domain: string) => {
    let rows = tables.get(domain);
    if (rows === undefined) {
      rows = new Map();
      tables.set(domain, rows);
    }
    return rows;
  };
  const has = (entries: readonly LineageEntry[]) => {
    const keys = new Set(entries.map(keyOf));
    return (type: string, id: string) => keys.has(keyOf({ resource_type: type, id }));
  };
  return {
    async sourcesOf({ domain, records }) {
      const of = has(records);
      return distinct(
        [...table(domain).values()].filter((row) => of(row.record_type, row.record_id)).map((row) => ({ resource_type: row.source_type, id: row.source_id })),
      );
    },
    async record({ domain, record, sources }) {
      const rows = table(domain);
      for (const source of sources) {
        const row = { record_type: record.resource_type, record_id: record.id, source_type: source.resource_type, source_id: source.id };
        rows.set(JSON.stringify(Object.values(row)), row);
      }
    },
    async derivedFrom({ domain, sources }) {
      const from = has(sources);
      return distinct(
        [...table(domain).values()].filter((row) => from(row.source_type, row.source_id)).map((row) => ({ resource_type: row.record_type, id: row.record_id })),
      );
    },
    async forget({ domain, records }) {
      const of = has(records);
      const rows = table(domain);
      let deleted = 0;
      for (const [key, row] of rows) {
        if (!of(row.record_type, row.record_id)) continue;
        rows.delete(key);
        deleted += 1;
      }
      return deleted;
    },
    // No row-level security here: every row is admitted already.
    async admit() {},
    rows(domain) {
      return [...table(domain).values()].map((row) => ({ ...row }));
    },
  };
}
