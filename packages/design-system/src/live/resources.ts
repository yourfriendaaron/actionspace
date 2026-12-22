/**
 * The page's shared cache of keyed reads: what `useResource` keeps when a
 * screen gives a read a `key`, what `prefetchResource` fills ahead of a
 * navigation, what a write through the API client marks stale and what the
 * live change read invalidates by type. It is framework-free so the live
 * client, the API client and the hook share one store.
 *
 * - **Keys.** A key is a list of JSON values whose first element is the
 *   read's `resource_type` (`["billing.invoices", id]`), as a query key is
 *   for the live layer. Two keys are the same when their JSON is, an object
 *   part's properties read in sorted order. A part that is no JSON value
 *   (`undefined`, a function, `NaN`, `Infinity`, a `Map`) is refused with a
 *   `DesignSystemRefusal`: JSON would write it as another value's, and one
 *   ask's answer would show for another's.
 * - **In flight.** One load runs per key: a reader that asks while one runs
 *   joins it. A load is aborted once no reader holds it, a turn after the
 *   last leaves (so a StrictMode effect's replay joins it again), unless a
 *   prefetch started it, which runs to its end under the read's deadline.
 * - **Answers.** Only a load that settled with data, unaborted and still the
 *   key's own, is kept. A failed load drops the key's answer, so an answer
 *   its reader may no longer see is never shown later as ready data, unless
 *   the reader says the failure passes (a server briefly down): then the
 *   answer it had stays, as an aborted load's does.
 *   A prefetched answer is fresh for `FRESH_MS`; any other is stale once it
 *   settles, so each mount shows it and reads again behind it. A prefetch
 *   that failed is not run again for the key for `FRESH_MS`.
 * - **Bounds.** At most `MAX_ENTRIES` answers, the least recently written
 *   dropped first, and none older than `MAX_AGE_MS`.
 * - **Lifetime.** Memory only, and never past the session it was read
 *   under. Everything is dropped, and every load in flight aborted with its
 *   readers told nothing, on `pagehide` and when the session ends: a 401 to
 *   the API client or to the live change read, or a Sign out form submitted
 *   (the header's, or an app's own that calls `endSession` from `./live`).
 *   A session's end is told to every other tab of the origin
 *   (`BroadcastChannel`), which drops everything the same way and has its
 *   mounted readers read again; a document whose sign-out was
 *   submitted tells them again as it leaves, once the server has ended the
 *   session, so a read they made in between is dropped too. A tab with no
 *   `BroadcastChannel` empties on its own change read's 401.
 */

import { DesignSystemRefusal } from "../refusals.js";

/** A shared read's key: JSON values, the first the read's `resource_type`. */
export type ResourceKey = readonly unknown[];

/** How long a prefetched answer is used by a mount without reading again: the boot data's freshness bound. */
const FRESH_MS = 10_000;
/** The longest an answer is kept. */
const MAX_AGE_MS = 5 * 60_000;
/** The most answers kept. */
const MAX_ENTRIES = 100;

interface Entry {
  readonly key: ResourceKey;
  readonly value: unknown;
  readonly settledAt: number;
  /** Until when a mount may use it without reading; `settledAt` for a reader's answer. */
  freshUntil: number;
}

interface Load {
  readonly key: ResourceKey;
  readonly controller: AbortController;
  readonly answer: Promise<unknown>;
  holders: number;
  /** Started by a prefetch: runs to its end whoever holds it. */
  readonly pinned: boolean;
  /** Dropped with the cache: its readers are told nothing. */
  dropped: boolean;
}

type Listener = () => void;

/** Whether a load failed for a reason that says nothing about its answer: the one kept stays. */
type Passes = (thrown: unknown) => boolean;

/** Told the session ended; `readAgain` when it ended in another tab, so this page stays and its screens read again. */
export type SessionEndListener = (readAgain: boolean) => void;

/** The page's `BroadcastChannel`, as the cache uses it. */
interface SessionChannel {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: unknown) => void) | null;
}

/** The channel every tab of the origin hears a session's end on. */
const SESSION_CHANNEL = "actionspace:resources:session-ended";

const entries = new Map<string, Entry>();
const loads = new Map<string, Load>();
/** Every load still running, a key's own or one an invalidation disowned. */
const running = new Set<Load>();
const readers = new Map<string, { key: ResourceKey; listeners: Set<Listener> }>();
/** When a prefetch for a key last failed. */
const failedPrefetches = new Map<string, number>();
let pageWatched: unknown;
let channel: SessionChannel | undefined;
/** Told when the session ends, here or in another tab: the live layer's own cache drops what it read under it. */
const sessionEndListeners = new Set<SessionEndListener>();
/** Told when the session answers after all, or the page came back: a read that stopped at the session's end runs again. */
const readAgainListeners = new Set<Listener>();
/** Whether a mounted read may stand stopped since this document's session ended. */
let stopped = false;
/** This document's session ended: its leaving tells the other tabs again. */
let endedHere = false;
/** What a dropped load's reader waits on: it is told nothing. */
const NEVER = new Promise<never>(() => undefined);

function refuseKeyPart(what: string): never {
  throw new DesignSystemRefusal(`A useResource key holds JSON values only; it holds ${what}, which JSON would write as another value.`);
}

function sortedReplacer(this: unknown, name: string, value: unknown): unknown {
  // JSON runs a part's `toJSON` before the replacer sees it: the part as written is read from its holder.
  const written: unknown = (this as Record<string, unknown>)[name];
  if (typeof written === "object" && written !== null && typeof (written as { toJSON?: unknown }).toJSON === "function") {
    refuseKeyPart("an object with its own toJSON");
  }
  if (value === undefined) refuseKeyPart("undefined");
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") refuseKeyPart(`a ${typeof value}`);
  if (typeof value === "number" && !Number.isFinite(value)) refuseKeyPart(String(value));
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) refuseKeyPart(`an object that is no plain object (${Object.prototype.toString.call(value)})`);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The key's identity: its JSON with object properties in sorted order; refuses a part that is no JSON value. */
export function resourceHash(key: ResourceKey): string {
  return JSON.stringify(key, sortedReplacer);
}

/** Whether `key` starts with every element of `prefix`. */
function startsWith(key: ResourceKey, prefix: ResourceKey): boolean {
  return prefix.length <= key.length && prefix.every((part, index) => resourceHash([part]) === resourceHash([key[index]]));
}

/**
 * Once per page window: drops everything when the document leaves, and
 * listens for another tab's session ending, on which it drops everything and
 * its mounted readers read again.
 */
function watchPage(): void {
  const window = (globalThis as { window?: { addEventListener(type: string, listener: () => void): void } }).window;
  if (window === undefined || pageWatched === window) return;
  pageWatched = window;
  window.addEventListener("pagehide", () => {
    clearResources();
    if (!endedHere) return;
    // The server has answered the sign-out by now: a read another tab made since the first notice is dropped too.
    endedHere = false;
    channel?.postMessage("ended");
  });
  // Back to a page the sign-out left: its stopped reads answer for whoever is signed in now.
  window.addEventListener("pageshow", readStopped);
  // One left open by a window this one replaced would hear this page's own notice as another tab's.
  channel?.close();
  channel = undefined;
  const Channel = (globalThis as { BroadcastChannel?: new (name: string) => SessionChannel }).BroadcastChannel;
  if (Channel === undefined) return;
  channel = new Channel(SESSION_CHANNEL);
  channel.onmessage = () => {
    clearResources();
    invalidateResources(() => true);
    tellSessionEnded(true);
  };
}

/** How many times this page was told its session ended. */
let ends = 0;

/** How many times the session has ended: what `onSessionEnd` takes as `since`. */
export function sessionEnds(): number {
  // From the first count taken, another tab's notice is heard too.
  watchPage();
  return ends;
}

function tellSessionEnded(readAgain: boolean): void {
  ends += 1;
  stopped = !readAgain;
  for (const listener of [...sessionEndListeners]) {
    try {
      listener(readAgain);
    } catch (error) {
      // An app's own cache that throws keeps no other holder from letting go; reported as the page reports an uncaught error.
      const report = (globalThis as { reportError?: (error: unknown) => void }).reportError;
      if (report !== undefined) report(error);
      else
        setTimeout(() => {
          throw error;
        }, 0);
    }
  }
}

/**
 * Tells `listener` each time the session ends, in this tab or another of the
 * origin (`endSession`, the other tab's notice); answers the unsubscribe. A
 * listener that read something before it listened passes `sessionEnds()` from
 * then as `since`, and is told at once of an end it missed.
 */
export function onSessionEnd(listener: SessionEndListener, since = ends): () => void {
  watchPage();
  const own: SessionEndListener = (readAgain) => listener(readAgain);
  sessionEndListeners.add(own);
  if (since !== ends) own(!stopped);
  return () => {
    sessionEndListeners.delete(own);
  };
}

/** Tells `listener` when a read stopped at the session's end may run again, at once when it may now; answers the unsubscribe. */
export function onReadAgain(listener: Listener): () => void {
  const own: Listener = () => listener();
  readAgainListeners.add(own);
  if (!stopped) own();
  return () => {
    readAgainListeners.delete(own);
  };
}

/** Runs the mounted reads that stopped when this document's session ended. */
export function readStopped(): void {
  if (!stopped) return;
  stopped = false;
  for (const listener of [...readAgainListeners]) listener();
}

/**
 * The session this page reads under has ended (a 401, a Sign out form
 * submitted): drops everything here and tells every other tab of the origin
 * to drop theirs, now and again as this document leaves.
 */
export function endSession(): void {
  watchPage();
  clearResources();
  endedHere = true;
  channel?.postMessage("ended");
  tellSessionEnded(false);
}

/** The answer kept for a key, and whether a mount may use it without reading; `undefined` when none or past its age. */
export function peekResource(hash: string): { value: unknown; fresh: boolean } | undefined {
  const entry = entries.get(hash);
  if (entry === undefined) return undefined;
  const now = Date.now();
  if (now - entry.settledAt > MAX_AGE_MS) return undefined;
  return { value: entry.value, fresh: now < entry.freshUntil };
}

function keep(hash: string, key: ResourceKey, value: unknown, fresh: boolean): void {
  const now = Date.now();
  entries.delete(hash);
  entries.set(hash, { key, value, settledAt: now, freshUntil: fresh ? now + FRESH_MS : now });
  for (const [held, entry] of entries) {
    if (entries.size <= MAX_ENTRIES && now - entry.settledAt <= MAX_AGE_MS) continue;
    entries.delete(held);
  }
}

function start(hash: string, key: ResourceKey, loader: (signal: AbortSignal) => Promise<unknown>, passes: Passes, pinned: boolean): Load {
  const controller = new AbortController();
  const own = (): boolean => loads.get(hash) === load;
  const answer = new Promise<unknown>((resolve) => {
    resolve(loader(controller.signal));
  }).then(
    (value) => {
      running.delete(load);
      if (own()) {
        loads.delete(hash);
        if (!controller.signal.aborted) {
          keep(hash, key, value, pinned);
          failedPrefetches.delete(hash);
        }
      }
      return value;
    },
    (thrown: unknown) => {
      running.delete(load);
      if (own()) {
        loads.delete(hash);
        if (!controller.signal.aborted) {
          if (!passes(thrown)) entries.delete(hash);
          if (pinned) failedPrefetches.set(hash, Date.now());
        }
      }
      throw thrown;
    },
  );
  // A prefetch's failure has no reader to show it.
  answer.catch(() => undefined);
  const load: Load = { key, controller, answer, holders: 0, pinned, dropped: false };
  loads.set(hash, load);
  running.add(load);
  watchPage();
  return load;
}

/**
 * Reads `key` through the cache: joins the load in flight for it, or starts
 * one with `loader`. `leave` lets go; the load is aborted a turn after its
 * last holder leaves, unless a prefetch started it.
 */
export function readResource(key: ResourceKey, loader: (signal: AbortSignal) => Promise<unknown>, passes: Passes): { answer: Promise<unknown>; leave: () => void } {
  const hash = resourceHash(key);
  const load = loads.get(hash) ?? start(hash, key, loader, passes, false);
  load.holders += 1;
  let left = false;
  return {
    // A load dropped with the cache answers its readers nothing: its answer was read under a session that ended.
    answer: load.answer.then(
      (value) => (load.dropped ? NEVER : value),
      (thrown: unknown) => {
        if (load.dropped) return NEVER;
        throw thrown;
      },
    ),
    leave: () => {
      if (left) return;
      left = true;
      load.holders -= 1;
      if (load.holders > 0 || load.pinned) return;
      queueMicrotask(() => {
        if (load.holders > 0) return;
        load.controller.abort();
        if (loads.get(hash) === load) loads.delete(hash);
      });
    },
  };
}

/**
 * Starts a load for `key` unless a fresh answer is kept, one is in flight or
 * a prefetch for it failed within `FRESH_MS`; its answer is fresh for
 * `FRESH_MS`.
 */
export function prefetchKey(key: ResourceKey, loader: (signal: AbortSignal) => Promise<unknown>, passes: Passes): void {
  const hash = resourceHash(key);
  if (loads.has(hash) || peekResource(hash)?.fresh === true) return;
  const now = Date.now();
  for (const [failed, at] of failedPrefetches) if (now - at >= FRESH_MS) failedPrefetches.delete(failed);
  if (failedPrefetches.has(hash)) return;
  start(hash, key, loader, passes, true);
}

/** Tells `listener` when the key is marked stale, while a screen reads it; answers the unsubscribe. */
export function watchResource(key: ResourceKey, listener: Listener): () => void {
  const hash = resourceHash(key);
  const group = readers.get(hash) ?? { key, listeners: new Set<Listener>() };
  readers.set(hash, group);
  const own: Listener = () => listener();
  group.listeners.add(own);
  return () => {
    group.listeners.delete(own);
    if (group.listeners.size === 0 && readers.get(hash) === group) readers.delete(hash);
  };
}

/** The keys a mounted screen reads now, for the live change read to watch. */
export function resourceKeysRead(): ResourceKey[] {
  return [...readers.values()].map((group) => group.key);
}

/**
 * Marks every key `matches` stale: its answer is read again at the next
 * mount, a load in flight for it is no longer its own (its answer is not
 * kept), and every screen reading it now reads again.
 */
export function invalidateResources(matches: (key: ResourceKey) => boolean): void {
  for (const [hash, load] of loads) if (matches(load.key)) loads.delete(hash);
  for (const entry of entries.values()) if (matches(entry.key)) entry.freshUntil = 0;
  const told: Listener[] = [];
  for (const group of readers.values()) if (matches(group.key)) told.push(...group.listeners);
  for (const listener of told) listener();
}

/** Marks stale every key that starts with one of `prefixes`; every key when none are given. */
export function invalidateResourcePrefixes(prefixes: readonly ResourceKey[] | undefined): void {
  invalidateResources(prefixes === undefined ? () => true : (key) => prefixes.some((prefix) => startsWith(key, prefix)));
}

/** Drops every answer and aborts every load in flight, a prefetch's included: their answers are neither kept nor told to a reader. */
export function clearResources(): void {
  entries.clear();
  failedPrefetches.clear();
  loads.clear();
  const dropping = [...running];
  running.clear();
  for (const load of dropping) {
    load.dropped = true;
    load.controller.abort();
  }
}
