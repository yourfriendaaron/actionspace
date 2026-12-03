/**
 * `MCP-32`: an act over a set stages only from a complete read. A source
 * read names its set by a keyed digest of its input without the paging
 * (`page`, `page_size`, `cursor`) and its place in that set: the start, or
 * the page or cursor it continues from. A set is complete only once its
 * reads ran from its start, each at the page or cursor the one before named
 * next, to a page that reaches the end; a skipped page or a page read alone
 * leaves it incomplete. An act over a source's set runs only while the
 * source's latest set is complete and no set of it read in the task is
 * unfinished. A wait clears every set: what was read before it may have
 * changed.
 *
 * Pure and deterministic: the workflow and the eval runner follow the sets
 * with `ListSets`, and the act activity builds a read's `ListSetRead` with
 * the app's key (`set-acts.ts`).
 */

/** A list read's place in its set, as the act answers it to the workflow; digests only, never the input's text. */
export interface ListSetRead {
  /** The set: a keyed digest of the read's input without its paging. */
  readonly set_id: string;
  /** `start`, or the page or cursor this read continues from. */
  readonly at: string;
  /** What the next read of the set continues from; absent on the page that reaches the end. */
  readonly next?: string;
}

/** A source tool's latest set, as the workflow follows it. */
export interface ListSetState {
  readonly set_id: string;
  readonly complete: boolean;
  readonly next?: string;
}

/** The place a read starts its set from. */
export const LIST_SET_START = "start";

/**
 * The tool's latest set after one more result of it. A result with no list
 * shape leaves none, which an act over the set takes as incomplete.
 */
export function followListSet(state: ListSetState | undefined, read: ListSetRead | undefined): ListSetState | undefined {
  if (read === undefined) return undefined;
  const continues = state !== undefined && !state.complete && state.set_id === read.set_id && state.next !== undefined && state.next === read.at;
  if (read.at !== LIST_SET_START && !continues) return { set_id: read.set_id, complete: false };
  return read.next === undefined ? { set_id: read.set_id, complete: true } : { set_id: read.set_id, complete: false, next: read.next };
}

/** A value in `ListSetRead`'s shape: string `set_id` and `at`, and a string `next` where present. */
export function isListSetRead(value: unknown): value is ListSetRead {
  if (value === null || typeof value !== "object") return false;
  const read = value as Record<string, unknown>;
  return typeof read["set_id"] === "string" && typeof read["at"] === "string" && (read["next"] === undefined || typeof read["next"] === "string");
}

/** A tool's sets in one task: its latest, and each it saw, by key. */
interface ToolSets {
  latest: ListSetState | undefined;
  readonly started: Map<string, ListSetState>;
}

/** Every tool's sets in one task, followed result by result. */
export class ListSets {
  private readonly tools = new Map<string, ToolSets>();

  /**
   * One more result of `tool`: a list read's place, or `undefined` for a
   * result with no list shape. A `set` not in `ListSetRead`'s shape (an
   * answer of another release) is no set. Every set seen is kept, so one
   * first read past its start stays unfinished until it is read whole.
   */
  follow(tool: string, set: unknown): void {
    const sets = this.tools.get(tool) ?? { latest: undefined, started: new Map<string, ListSetState>() };
    this.tools.set(tool, sets);
    const read = isListSetRead(set) ? set : undefined;
    if (read === undefined) {
      sets.latest = undefined;
      return;
    }
    const followed = followListSet(sets.started.get(read.set_id), read) as ListSetState;
    sets.started.set(read.set_id, followed);
    sets.latest = followed;
  }

  /** Whether an act over `tool`'s set may run: its latest set is complete and none it read is unfinished. */
  complete(tool: string): boolean {
    const sets = this.tools.get(tool);
    if (sets?.latest?.complete !== true) return false;
    return [...sets.started.values()].every((state) => state.complete);
  }

  /** The tools `complete` answers yes for, sorted. */
  completeTools(): string[] {
    return [...this.tools.keys()].filter((tool) => this.complete(tool)).sort();
  }

  /** After a wait: nothing read before it counts. */
  clear(): void {
    this.tools.clear();
  }
}

/** The paging fields a set's key leaves out. */
const PAGING = new Set(["page", "page_size", "cursor"]);

/**
 * A list read's place in its set, from its input, its output and what
 * `listCompleteness` said of it. A paged list or search is placed by the
 * page and page size its output answers; a continuation list by the cursor
 * its input sent.
 */
export function listSetReadOf(
  input: unknown,
  output: unknown,
  set: { readonly complete: true } | { readonly complete: false; readonly next_cursor: { readonly page: number } | { readonly cursor: string } },
  digest: (value: unknown) => string,
): ListSetRead {
  const fields = input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
  const filters = fields === undefined ? input : Object.fromEntries(Object.entries(fields).filter(([name]) => !PAGING.has(name)));
  const set_id = digest({ set: filters });
  const list = output as Record<string, unknown>;
  const pageSize = String(list["page_size"]);
  const placed = (at: { readonly page: number } | { readonly cursor: string }): string =>
    "cursor" in at ? `cursor:${digest({ cursor: at.cursor })}` : `page:${String(at.page)}:${pageSize}`;
  let at: string;
  if ("next" in list) {
    const cursor = fields?.["cursor"];
    at = typeof cursor === "string" ? placed({ cursor }) : LIST_SET_START;
  } else {
    const page = list["page"] as number;
    at = page === 1 ? LIST_SET_START : placed({ page });
  }
  return set.complete ? { set_id, at } : { set_id, at, next: placed(set.next_cursor) };
}
