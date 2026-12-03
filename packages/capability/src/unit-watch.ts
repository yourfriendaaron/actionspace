/**
 * What a handler stages on its own unit of work, read by the pipeline when
 * the handler returns: the notifications (`NTF-02`), the contact messages
 * (`CNT-02a`) and whether a search write was made (`CAP-20`). One watch per
 * unit, keyed on the handle the unit carries, so a staging on a pool, a
 * second connection or another capability's unit is not the calling
 * handler's. Not exported from `index.ts`: the staging ports report through
 * `recordNotificationStaged`, `recordContactMessageStaged` and
 * `recordSearchWrite`, each of which names its own origin's type, so this
 * module imports none of theirs.
 */

/** What one kind of staging reports to: who staged, what may be staged, and what was. */
export interface StagingWatch<O extends object = object> {
  readonly origin: O;
  readonly declared: ReadonlySet<string>;
  readonly staged: string[];
}

export interface UnitWatch {
  /** Absent where the opener watches no notification, so a staging finds no origin. */
  readonly notifications: StagingWatch | undefined;
  readonly contact_messages: StagingWatch | undefined;
  search_written: boolean;
}

/** What the handler staged on its unit, once the watch is read. */
export interface UnitStagings {
  /** Every notification kind staged, declared or not. */
  readonly notifications: readonly string[];
  /** Every contact message kind staged, declared or not. */
  readonly contact_messages: readonly string[];
  /** A search write was reported; a report stands once made. */
  readonly search_written: boolean;
}

/** Who a staging of each kind is credited to, and the kinds the capability declares. */
export interface UnitWatchOptions {
  readonly notifications?: { readonly origin: object; readonly declared: readonly string[] };
  readonly contact_messages?: { readonly origin: object; readonly declared: readonly string[] };
}

const watched = new WeakMap<object, UnitWatch>();

/** The watch on the unit carrying `handle`, if a pipeline holds one. */
export function unitWatchOf(handle: unknown): UnitWatch | undefined {
  return typeof handle === "object" && handle !== null ? watched.get(handle) : undefined;
}

/** One kind's watch on that unit, its origin read as the type its opener gave. */
export function stagingWatchOf<O extends object>(handle: unknown, kind: "notifications" | "contact_messages"): StagingWatch<O> | undefined {
  return unitWatchOf(handle)?.[kind] as StagingWatch<O> | undefined;
}

function stagingWatch<O extends object>(of: { readonly origin: O; readonly declared: readonly string[] } | undefined): StagingWatch<O> | undefined {
  return of === undefined ? undefined : { origin: Object.freeze({ ...of.origin }), declared: new Set(of.declared), staged: [] };
}

/**
 * Watches the unit carrying `handle` and returns the reading, which ends the
 * watch. Returns nothing where the unit cannot be told from another because
 * its handle is no object, and `"shared"` where a unit still being watched
 * carries the same handle: what either run stages would be credited to the
 * other, so the pipeline refuses this one whatever it declares.
 */
export function openUnitWatches(handle: unknown, options: UnitWatchOptions): (() => UnitStagings) | "shared" | undefined {
  if (typeof handle !== "object" || handle === null) return undefined;
  if (watched.has(handle)) return "shared";
  const watch: UnitWatch = {
    notifications: stagingWatch(options.notifications),
    contact_messages: stagingWatch(options.contact_messages),
    search_written: false,
  };
  watched.set(handle, watch);
  return () => {
    if (watched.get(handle) === watch) watched.delete(handle);
    return {
      notifications: [...(watch.notifications?.staged ?? [])],
      contact_messages: [...(watch.contact_messages?.staged ?? [])],
      search_written: watch.search_written,
    };
  };
}
