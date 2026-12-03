// SECURITY: the lineage recorder: a read it drops leaves a derived row no erasure finds, `contracts/security.md` "Security-sensitive paths".
/**
 * An agent task's read set (as-vuf "Read set"): every record its acts read,
 * by resource type and id, grown by the act activity after each read and
 * kept on the task's row. It is the lineage of every transcript row the task
 * writes, so an erasure of a record it read finds the rows (`DATA-20`).
 *
 * A read grows it from what the runtime itself can name, never from what the
 * model says: a read capability's declared `resource_type` with the id at its
 * `resource_id_path`, a list output's row ids, and search's returned
 * `(resource_type, row_id)`. A read the runtime cannot name by id adds
 * `{ resource_type, id: "*" }`: the whole type, which over-approximates, the
 * safe side of an erasure. A derived record read adds its stored lineage
 * too, so a learning write made from it names its sources' sources.
 *
 * The read set is also the lineage of every learning write the task makes
 * (`DATA-25`): the act activity passes it as the `lineage` invoke option.
 */
import type { RegisteredCapability } from "@yourfriendaaron/capability";
import type { ReadSetEntry } from "./types.js";

/** The id a read named for the whole type. */
export const UNNAMED_READ = "*";

/** A read capability: one that declares `read` or is search. */
export function isRead(cap: Pick<RegisteredCapability, "side_effects" | "search">): boolean {
  return cap.side_effects.includes("read") || cap.search !== undefined;
}

/** The value at a dotted path, as admission and the lease read `resource_id_path`. */
function atPath(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

const named = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/**
 * The records one act of a read capability read, done or staged. A list's or search's
 * `items` name their rows: a search card by its own type and `row_id`, any
 * other item by `id` or `<resource>_id` under the capability's type. Without
 * items, the id at `resource_id_path`. Anything else is the whole type.
 */
export function readSetEntriesOf(
  cap: Pick<RegisteredCapability, "side_effects" | "search" | "resource_type" | "resource_id_path">,
  input: unknown,
  output: unknown,
): ReadSetEntry[] {
  if (!isRead(cap)) return [];
  const type = cap.resource_type;
  const items = output !== null && typeof output === "object" ? (output as { items?: unknown }).items : undefined;
  if (Array.isArray(items)) {
    const ownId = `${type.slice(type.indexOf(".") + 1)}_id`;
    return items.map((item: unknown) => {
      const row = item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
      if (named(row["resource_type"]) && named(row["row_id"])) return { resource_type: row["resource_type"], id: row["row_id"] };
      const id = named(row["id"]) ? row["id"] : row[ownId];
      return { resource_type: type, id: named(id) ? id : UNNAMED_READ };
    });
  }
  const path = cap.resource_id_path;
  const id = path === undefined || path === null ? undefined : atPath(input, path);
  return [{ resource_type: type, id: named(id) ? id : UNNAMED_READ }];
}

/** `DATA-25`. Each domain's stored lineage of its derived records, as the app reads it from that domain's lineage table. */
export interface DerivedLineageReader {
  /** The stored lineage of `records`, derived records of `domain`: already flat, so one read. */
  sourcesOf(args: { domain: string; records: readonly ReadSetEntry[] }): Promise<readonly ReadSetEntry[]>;
}

/**
 * `DATA-25`. What a read adds: its entries, and for each derived record
 * among them its stored lineage, read from its own domain's table. A write
 * flattens its own domain's lineage alone, so a derived source of another
 * domain reaches the write's rows only through the read set.
 */
export async function withDerivedLineage(
  registry: { derivedType(resourceType: string): { readonly domain: string } | undefined },
  reader: DerivedLineageReader | undefined,
  entries: readonly ReadSetEntry[],
): Promise<ReadSetEntry[]> {
  const byDomain = new Map<string, ReadSetEntry[]>();
  for (const entry of entries) {
    const domain = entry.id === UNNAMED_READ ? undefined : registry.derivedType(entry.resource_type)?.domain;
    if (domain !== undefined) byDomain.set(domain, [...(byDomain.get(domain) ?? []), entry]);
  }
  if (byDomain.size === 0) return [...entries];
  // A derived read the runtime cannot follow would leave a record no erasure finds: it fails, and the act retries.
  if (reader === undefined) throw new Error("A derived record was read and no derived lineage reader is wired (DATA-25).");
  const stored: ReadSetEntry[] = [];
  for (const [domain, records] of byDomain) stored.push(...(await reader.sourcesOf({ domain, records })));
  return [...entries, ...stored];
}

const order = (a: ReadSetEntry, b: ReadSetEntry): number =>
  a.resource_type < b.resource_type ? -1 : a.resource_type > b.resource_type ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** The union of two read sets, deduplicated and sorted by type, then id, in code-unit order as the store sorts it. */
export function mergeReadSet(current: readonly ReadSetEntry[], added: readonly ReadSetEntry[]): ReadSetEntry[] {
  const seen = new Map<string, ReadSetEntry>();
  for (const entry of [...current, ...added]) {
    seen.set(JSON.stringify([entry.resource_type, entry.id]), { resource_type: entry.resource_type, id: entry.id });
  }
  return [...seen.values()].sort(order);
}
