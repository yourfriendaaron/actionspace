/**
 * Which opt-in features a calendar's props turn on, and their loading
 * (`research/calendar/FEATURES.md` "How a feature loads"). Nothing here
 * imports a feature module statically: each is one `import()`, so a bundler
 * puts it in a chunk of its own and a calendar that turns none on loads none.
 *
 * Loaded modules are kept for the page, shared by every calendar on it. The
 * server and a hydrating render read none of them, so the markup they draw is
 * the same; a calendar mounted after a module loaded draws with it at once.
 * A module that fails to load is reported once, with `reportError`, and left
 * off for the page.
 */
import { useEffect, useSyncExternalStore } from "react";
import type { CalendarProps } from "../props.js";
import type { CalendarView } from "../days.js";
import { FEATURE_ORDER, type CalendarFeature, type FeatureId } from "./types.js";

export { FEATURE_ORDER };

/** Each feature's module, loaded on demand. */
export const FEATURE_LOADERS: Readonly<Record<FeatureId, () => Promise<{ default: CalendarFeature }>>> = {
  recurrence: () => import("./recurrence.js"),
  layers: () => import("./layers.js"),
  views: () => import("./views.js"),
  editing: () => import("./editing.js"),
  miniMonth: () => import("./mini-month.js"),
  zones: () => import("./zones.js"),
};

/** The views a feature supplies: offered, and drawn, only once it has loaded. */
export const FEATURE_VIEWS: Readonly<Partial<Record<CalendarView, FeatureId>>> = { agenda: "views", year: "views" };

/** The features `props` turn on, in `FEATURE_ORDER`; `repeated` keeps recurrence on once a series has been given. */
export function featuresFor(props: CalendarProps, repeated = false): FeatureId[] {
  const on: Record<FeatureId, boolean> = {
    recurrence: repeated || props.events.some((event) => event.repeat !== undefined),
    layers: props.layers !== undefined,
    views: props.views?.some((view) => FEATURE_VIEWS[view] === "views") === true,
    editing: props.onEventChange !== undefined || props.onCreate !== undefined,
    miniMonth: props.miniMonth === true,
    zones: props.secondZone !== undefined,
  };
  return FEATURE_ORDER.filter((id) => on[id]);
}

/** The features loaded so far on the page, and those that failed. */
export interface LoadedFeatures {
  readonly modules: Readonly<Partial<Record<FeatureId, CalendarFeature>>>;
  readonly failed: ReadonlySet<FeatureId>;
}

const NONE: LoadedFeatures = { modules: {}, failed: new Set() };
let loaded: LoadedFeatures = NONE;
const underWay = new Set<FeatureId>();
const listeners = new Set<() => void>();

function settle(next: LoadedFeatures): void {
  loaded = next;
  for (const listener of listeners) listener();
}

function load(id: FeatureId): void {
  if (loaded.modules[id] !== undefined || loaded.failed.has(id) || underWay.has(id)) return;
  underWay.add(id);
  FEATURE_LOADERS[id]().then(
    (module) => {
      underWay.delete(id);
      settle({ ...loaded, modules: { ...loaded.modules, [id]: module.default } });
    },
    (error: unknown) => {
      underWay.delete(id);
      // Reported as the page reports an uncaught error, so the app's own error reporting hears of it.
      (globalThis as { reportError?: (error: unknown) => void }).reportError?.(
        new Error(`Calendar: the "${id}" feature did not load and is left off.`, { cause: error }),
      );
      settle({ ...loaded, failed: new Set([...loaded.failed, id]) });
    },
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Loads the features `wanted` names and returns what has loaded: nothing on
 * the server and in a hydrating render, so their markup matches.
 */
export function useLoadedFeatures(wanted: readonly FeatureId[]): LoadedFeatures {
  const now = useSyncExternalStore(
    subscribe,
    () => loaded,
    () => NONE,
  );
  const key = wanted.join(",");
  useEffect(() => {
    for (const id of key === "" ? [] : (key.split(",") as FeatureId[])) load(id);
  }, [key]);
  return now;
}
