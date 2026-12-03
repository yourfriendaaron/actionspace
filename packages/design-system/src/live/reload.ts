/**
 * The reload scheduler: the one module that decides *when* the page may move
 * to a new build or reload after a chunk failure. Time and storage are
 * injected, so its rules are testable without a browser.
 *
 * - A different build stamp only makes a reload *pending*. It runs when the
 *   page has been idle (`LIVE_IDLE_MS`) with no dirty draft, at the next
 *   navigation, or once the last dirty draft is saved. Every one of those
 *   waits a `LIVE_RELOAD_JITTER_MS` jitter, so one deploy never reloads every
 *   open tab in the same instant.
 * - A write the engine can see in flight holds every one of those moments,
 *   a navigation included: the moment is owed and taken once the write
 *   settles. An app's `hold(reason)` (an upload, an agent turn, a sign-in
 *   redirect) holds the idle and saved moments until its release; a
 *   navigation still goes.
 * - A build reload goes once per target build per tab: the target is stamped
 *   in `sessionStorage` before the reload, and a stamped build never makes a
 *   reload pending again, so a host that keeps answering one build cannot
 *   loop a tab; and none goes within `BUILD_RELOAD_COOLDOWN_MS` of the last,
 *   so a host answering a new build each time cannot either.
 * - A 426 is the server refusing an outdated bundle: drafts are snapshotted
 *   and the page reloads at once, with no jitter, once per
 *   `CLIENT_OUTDATED_RELOAD_COOLDOWN_MS` stamped in `sessionStorage`, so a
 *   bundle that is still refused after the reload cannot loop.
 * - A `vite:preloadError` reload happens once per
 *   `CHUNK_RELOAD_COOLDOWN_MS`, stamped in `sessionStorage`, so a stale chunk
 *   that is still stale after the reload cannot loop.
 * - Nothing here renders or announces anything (`DSN-15`).
 */

import { globalClock, type Clock } from "../clock.js";
import type { DraftStorage } from "./drafts.js";

/** No keydown, pointerdown or input for this long makes the page idle. */
export const LIVE_IDLE_MS = 30_000;

/** The wait a safe reload adds, so tabs do not reload together. */
export const LIVE_RELOAD_JITTER_MS = 10_000;

/** How long after a chunk-error reload another one is refused. */
export const CHUNK_RELOAD_COOLDOWN_MS = 60_000;

/** The session storage key holding the last chunk-error reload's instant. */
export const CHUNK_RELOAD_STAMP_KEY = "as-live:chunk-reload-at";

/** How long after a 426 reload another one is refused. */
export const CLIENT_OUTDATED_RELOAD_COOLDOWN_MS = 60_000;

/** The session storage key holding the last 426 reload's instant. */
export const CLIENT_OUTDATED_RELOAD_STAMP_KEY = "as-live:client-outdated-reload-at";

/** How long after a build reload another build change is ignored, so a host rotating builds cannot reload a tab at every pause. */
export const BUILD_RELOAD_COOLDOWN_MS = 60_000;

/** The session storage key holding the last build reload's instant. */
export const BUILD_RELOAD_STAMP_KEY = "as-live:build-reload-at";

/** The session storage key prefix, followed by the target build, a build reload stamps. */
export const BUILD_RELOAD_STAMP_PREFIX = "as-live:build-reload:";

/** The timer the scheduler runs on; the global one where none is given. */
export type ReloadClock = Clock;

/** What made a reload safe or necessary. */
export type ReloadTrigger = "idle" | "navigation" | "saved" | "chunk";

/** Why the page reloads: a new build, a 426 `client_outdated`, or a failed chunk. */
export type ReloadReason = "build" | "client_outdated" | "chunk";

export interface ReloadSchedulerOptions {
  /** A new target build is waiting; told once per build, never for one this tab already reloaded for. */
  onBuildChanged?: (build: string) => void;
  /** The page reloads now for `reason`; told after drafts are snapshotted, before `reload` runs. */
  onReloading?: (reason: ReloadReason) => void;
  /** Performs the reload; `location.reload` in a browser. */
  reload: () => void;
  /** Whether any opted-in form currently holds unsaved input. */
  isDirty: () => boolean;
  /** Writes every dirty draft to sessionStorage. Runs immediately before a reload. */
  snapshotDrafts: () => void;
  /** Whether a write the engine can see is in flight; none where not given. Call `settled()` when it ends. */
  isWriting?: () => boolean;
  clock?: ReloadClock;
  storage?: DraftStorage;
  random?: () => number;
  idleMs?: number;
  jitterMs?: number;
  cooldownMs?: number;
  /** The 426 cooldown; `CLIENT_OUTDATED_RELOAD_COOLDOWN_MS` where none is given. */
  outdatedCooldownMs?: number;
}

export interface ReloadScheduler {
  /** A keydown, pointerdown or input: the page is being used, not idle. */
  activity(): void;
  /** A response carried `target`, a build stamp other than the bundle's. */
  buildChanged(target: string): void;
  /** The app's router reports a navigation. */
  navigation(): void;
  /** A draft was saved. */
  saved(): void;
  /** The app is busy for `reason`: a build reload waits for idle or save until the returned release, or a navigation. */
  hold(reason: string): () => void;
  /** A write `isWriting` reported may have settled: an owed or idle moment is taken now if it is safe. */
  settled(): void;
  /** The server refused the bundle with 426 `client_outdated`. */
  clientOutdated(): void;
  /** `vite:preloadError`: a lazy chunk failed to load. Answers whether it scheduled a reload. */
  chunkError(): boolean;
  /** Whether a new build is waiting for a safe moment. */
  readonly pending: boolean;
  /** Drops every timer and a waiting build without disabling the scheduler. */
  cancel(): void;
  dispose(): void;
}

export const defaultReloadClock: ReloadClock = globalClock;

function readStamp(storage: DraftStorage | undefined, key: string): number | undefined {
  if (storage === undefined) return undefined;
  try {
    const raw = storage.getItem(key);
    if (raw === null) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeStamp(storage: DraftStorage | undefined, key: string, value: number): void {
  try {
    storage?.setItem(key, String(value));
  } catch {
    // Without storage the cooldown cannot hold; the reload still runs.
    return;
  }
}

export function createReloadScheduler(options: ReloadSchedulerOptions): ReloadScheduler {
  const clock = options.clock ?? defaultReloadClock;
  const random = options.random ?? Math.random;
  const idleMs = options.idleMs ?? LIVE_IDLE_MS;
  const jitterMs = options.jitterMs ?? LIVE_RELOAD_JITTER_MS;
  const cooldownMs = options.cooldownMs ?? CHUNK_RELOAD_COOLDOWN_MS;
  const outdatedCooldownMs = options.outdatedCooldownMs ?? CLIENT_OUTDATED_RELOAD_COOLDOWN_MS;

  const isWriting = options.isWriting ?? ((): boolean => false);

  let lastActivity = clock.now();
  let pending = false;
  // The build the waiting reload moves to; stamped in storage when it runs.
  let target: string | undefined;
  // A navigation or save moment a write or a hold kept from running, taken once they settle.
  let owed: ReloadTrigger | undefined;
  const holds = new Map<symbol, string>();
  let timer: unknown;
  let timerTrigger: ReloadTrigger | undefined;
  let idleTimer: unknown;
  let disposed = false;

  const cancelTimer = (): void => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    timerTrigger = undefined;
  };

  const cancelIdle = (): void => {
    if (idleTimer !== undefined) clock.clearTimeout(idleTimer);
    idleTimer = undefined;
  };

  const cancel = (): void => {
    pending = false;
    target = undefined;
    owed = undefined;
    cancelTimer();
    cancelIdle();
  };

  const stampKey = (build: string): string => `${BUILD_RELOAD_STAMP_PREFIX}${build}`;

  const reloadFor = (reason: ReloadReason): void => {
    options.snapshotDrafts();
    options.onReloading?.(reason);
    options.reload();
  };

  /** A write holds every moment; an app's hold every one but a navigation. */
  const blocked = (trigger: ReloadTrigger): boolean =>
    isWriting() || (trigger !== "navigation" && holds.size > 0);

  const jitter = (): number => {
    const roll = Math.min(Math.max(random(), 0), 1);
    return Math.round(roll * jitterMs);
  };

  const fire = (trigger: ReloadTrigger): void => {
    if (disposed) return;
    if (trigger === "chunk") {
      pending = false;
      cancelIdle();
      reloadFor("chunk");
      return;
    }
    if (!pending) return;
    if (blocked(trigger)) {
      // An idle moment comes again by itself; a navigation or a save is owed.
      if (trigger !== "idle" && owed !== "navigation") owed = trigger;
      return;
    }
    if (trigger === "idle") {
      // Activity or a draft since the timer was set makes the moment unsafe.
      if (clock.now() - lastActivity < idleMs) {
        armIdle();
        return;
      }
      if (options.isDirty()) return;
    }
    if (trigger === "saved" && options.isDirty()) return;
    if (target !== undefined) writeStamp(options.storage, stampKey(target), clock.now());
    writeStamp(options.storage, BUILD_RELOAD_STAMP_KEY, clock.now());
    pending = false;
    target = undefined;
    owed = undefined;
    cancelIdle();
    reloadFor("build");
  };

  const schedule = (trigger: ReloadTrigger): void => {
    if (timer !== undefined) return;
    timerTrigger = trigger;
    timer = clock.setTimeout(() => {
      timer = undefined;
      timerTrigger = undefined;
      fire(trigger);
    }, jitter());
  };

  const maybeIdle = (): void => {
    if (!pending || timer !== undefined) return;
    if (clock.now() - lastActivity < idleMs) return;
    if (options.isDirty() || blocked("idle")) return;
    schedule("idle");
  };

  const settled = (): void => {
    if (disposed || !pending || timer !== undefined || isWriting()) return;
    if (owed !== undefined) {
      // The owed moment already waited its jitter.
      const trigger = owed;
      owed = undefined;
      fire(trigger);
      if (!pending) return;
    }
    maybeIdle();
    if (timer === undefined) armIdle();
  };

  function armIdle(): void {
    cancelIdle();
    if (!pending) return;
    const remaining = Math.max(0, idleMs - (clock.now() - lastActivity));
    idleTimer = clock.setTimeout(() => {
      idleTimer = undefined;
      maybeIdle();
    }, remaining);
  }

  return {
    activity() {
      if (disposed) return;
      lastActivity = clock.now();
      if (!pending) return;
      cancelIdle();
      if (timerTrigger === "idle") cancelTimer();
      armIdle();
    },

    buildChanged(build) {
      if (disposed) return;
      // This tab already reloaded for that build: the host still answers it, so another reload would loop.
      if (readStamp(options.storage, stampKey(build)) !== undefined) return;
      // A build reload ran within the cooldown: a host answering a new build each time cannot loop the tab.
      const last = readStamp(options.storage, BUILD_RELOAD_STAMP_KEY);
      if (last !== undefined && clock.now() - last < BUILD_RELOAD_COOLDOWN_MS) return;
      if (target !== build) options.onBuildChanged?.(build);
      target = build;
      if (pending) return;
      pending = true;
      maybeIdle();
      if (timer === undefined) armIdle();
    },

    navigation() {
      if (disposed || !pending || timer !== undefined) return;
      schedule("navigation");
    },

    saved() {
      if (disposed || !pending || timer !== undefined) return;
      if (options.isDirty()) return;
      schedule("saved");
    },

    hold(reason) {
      const token = Symbol(reason);
      if (disposed) return () => {};
      holds.set(token, reason);
      return () => {
        if (!holds.delete(token) || holds.size > 0) return;
        settled();
      };
    },

    settled,

    clientOutdated() {
      if (disposed) return;
      const now = clock.now();
      const stamp = readStamp(options.storage, CLIENT_OUTDATED_RELOAD_STAMP_KEY);
      if (stamp !== undefined && now - stamp < outdatedCooldownMs) return;
      writeStamp(options.storage, CLIENT_OUTDATED_RELOAD_STAMP_KEY, now);
      pending = false;
      cancelTimer();
      cancelIdle();
      reloadFor("client_outdated");
    },

    chunkError() {
      if (disposed) return false;
      const now = clock.now();
      const stamp = readStamp(options.storage, CHUNK_RELOAD_STAMP_KEY);
      if (stamp !== undefined && now - stamp < cooldownMs) return false;
      writeStamp(options.storage, CHUNK_RELOAD_STAMP_KEY, now);
      pending = false;
      cancelIdle();
      cancelTimer();
      schedule("chunk");
      return true;
    },

    get pending() {
      return pending;
    },

    cancel,

    dispose() {
      disposed = true;
      cancel();
    },
  };
}
