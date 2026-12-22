/**
 * The live client: the engine behind `LiveProvider`. It is framework-free and
 * port-injected, so its timing, storage, page events and fetch are all driven
 * by a test.
 *
 * - Every request through its fetch carries the bundle's build and
 *   compatibility level; every response's build stamp is compared with the
 *   bundle's, and a 426 is treated as this bundle being refused. The build is
 *   the page's `data-build` (`renderShellHtml`'s `build`) unless the app
 *   passes one.
 * - The change read polls through `pollWhenVisible` (`DSN-20`): every
 *   `LIVE_POLL_MS` plus jitter while the page is visible, at once on becoming
 *   visible, on regaining network and after one of its own mutations, and
 *   nothing while hidden. The first read takes the server's horizon and
 *   reports nothing; one that could not answer when the page opened (it was
 *   hidden, or the read failed) reads the mounted screens again, whose
 *   answers may be older than it. A failed read (a 5xx, a 429, an expired session, a
 *   timeout) backs off with full jitter and waits out the answer's
 *   `Retry-After`, both capped at five minutes. While it is answered 401, the
 *   app's own reads tell it the page gained a session: a `GET` answered 2xx
 *   while a watched query is mounted reads changes at once, one extra read
 *   per watched query until a change read is answered.
 * - A build reload waits while a write is in flight (a non-GET through its
 *   fetch, or the slice's `isMutating()`) and while the app holds it
 *   (`holdReload`); see `reload.ts` for the moments it takes.
 * - A changed type invalidates exactly the queries whose first key element is
 *   that type, and the keyed `useResource` reads (`resources.ts`) the same
 *   way; their refetch is the app's ordinary authenticated read. A mounted
 *   keyed read's type is watched as an active query's is. A change read
 *   answered 401 ends the session's reads (`resources.ts`
 *   `endSession`): every kept answer is dropped, here and in the origin's
 *   other tabs, and every mounted `useResource` goes back to its loading state
 *   and reads again. The app's query cache is emptied the same way, a mounted
 *   TanStack query's answer going before any render.
 * - Every request carries `withDeadline`'s per-wait deadline joined to the
 *   caller's signal (`DSN-20`). TanStack Query aborts a query's signal when
 *   its key moves on or its last observer goes, so a `queryFn` that passes
 *   its `signal` to this fetch has its superseded read aborted. The change
 *   read aborts its own superseded read, and a hidden or stopped page's; a
 *   read asked for during the first horizon read waits for it and follows it
 *   once.
 * - Identical same-origin `GET`s in flight at once (same address, same
 *   headers, `Accept` among them) are sent as one request, each caller with
 *   its own copy of the answer and its own abort; the request is cut off once
 *   every caller has let go. A read never joins one sent before a write or a
 *   change read answered or the session ended, and a read asked once a write answered waits for
 *   that write's change read, so the change read's re-read joins it. Another
 *   origin's request, a `Request` object and the change read are never
 *   shared.
 * - It renders nothing and announces nothing (`DSN-15`).
 */

import { pollWhenVisible, type PollControl, type PollResult } from "../poll.js";
import { DEFAULT_READ_TIMEOUT_MS } from "../read-timeout.js";
import { DesignSystemRefusal } from "../refusals.js";
import { NAVIGATE_EVENT } from "../navigate-event.js";
import { deadlineMs, ownOrigin, pageFetch, withDeadline, type LiveFetch } from "./deadline.js";
import { createDraftRegistry, defaultDraftStorage, type DraftRegistry, type DraftStorage } from "./drafts.js";
import {
  createReloadScheduler,
  defaultReloadClock,
  type ReloadClock,
  type ReloadReason,
  type ReloadScheduler,
} from "./reload.js";
import { endSession, invalidateResources, onSessionEnd, readStopped, resourceKeysRead, sessionEnds } from "./resources.js";
import {
  BUILD_HEADER,
  CHANGES_PATH,
  CLIENT_BUILD_HEADER,
  CLIENT_COMPAT_HEADER,
  type ChangeSet,
} from "./wire.js";

/** How often a visible page reads changes. */
export const LIVE_POLL_MS = 10_000;

/** The extra delay a poll may take, so open tabs do not poll together. */
export const LIVE_POLL_JITTER_MS = 2_000;
/**
 * A refused change read is asked again after this long, never at the poll
 * rate: a role granted to an open page or a display reaches it without a
 * reload.
 */
export const LIVE_REFUSED_RETRY_MS = 60_000;

/**
 * The deadline every request through the wrapped fetch carries, joined to
 * the caller's own signal (`DSN-20`): a read or a save that hangs fails
 * rather than spinning. It bounds the wait for the response, then each wait
 * for the next body chunk, so a stream that keeps sending (a model's answer)
 * runs as long as it sends and one that stalls fails; it aborts with a
 * `TimeoutError`. A provider sets a longer one for an app whose single waits
 * run long (a large upload).
 */
export { DEFAULT_READ_TIMEOUT_MS };

export type { LiveFetch };

/** A cached query as the watcher reads it: its key starts with its `resource_type`. */
export interface LiveQuery {
  readonly queryKey: readonly unknown[];
  /** Whether a mounted screen reads it now; only an active query's type is watched. */
  isActive(): boolean;
}

/** What the layer uses of TanStack Query's own `Query` to blank one a screen is reading; an adapter's query has none of it. */
interface BlankableQuery extends LiveQuery {
  readonly state: { readonly data: unknown; readonly status: string; readonly fetchStatus: string };
  cancel(options: { silent: true }): Promise<void>;
  setState(state: object): void;
  fetch(): Promise<unknown>;
}

/** A TanStack query with nothing read yet. */
const BLANK_QUERY = {
  data: undefined,
  dataUpdateCount: 0,
  dataUpdatedAt: 0,
  error: null,
  errorUpdateCount: 0,
  errorUpdatedAt: 0,
  fetchFailureCount: 0,
  fetchFailureReason: null,
  fetchMeta: null,
  isInvalidated: false,
  status: "pending",
  fetchStatus: "idle",
};

/** Every query of the cache where each can be blanked in place, as TanStack Query's can. */
function blankable(cache: LiveQueryClient): BlankableQuery[] | undefined {
  const queries = cache.getQueryCache().getAll() as readonly Partial<BlankableQuery>[];
  const all = queries.every((query) => query.state !== undefined && [query.cancel, query.setState, query.fetch].every((each) => typeof each === "function"));
  return all && queries.length > 0 ? (queries as BlankableQuery[]) : undefined;
}

/**
 * A write notification. `{ type: "updated", action: { type: "success" } }`
 * is a write that succeeded and reads changes at once; any other is ignored.
 */
export interface LiveQueryEvent {
  readonly type: string;
  readonly action?: { readonly type: string };
}

/**
 * The seam any data layer adapts to, held under semver: a change to it is a
 * major. TanStack Query's `QueryClient` meets it as it is; an app with its own
 * data hook implements these three methods over its own cache
 * (GUIDE.md, "`./live`: the data-layer seam").
 */
export interface LiveQueryClient {
  getQueryCache(): { getAll(): readonly LiveQuery[] };
  getMutationCache(): { subscribe(listener: (event: LiveQueryEvent) => void): () => void };
  invalidateQueries(filters: { predicate: (query: LiveQuery) => boolean }): Promise<void>;
  /**
   * How many of the app's own writes are in flight; optional. A build reload
   * waits while it is above zero. An adapter that has it also calls the
   * mutation cache's listener, with any event, when a write settles.
   */
  isMutating?(): number;
  /**
   * Drops every answer the cache holds; optional. When the session ends, here
   * or in another tab, the layer calls it so no answer read under the ended
   * session is shown again; a client without it has every query invalidated
   * instead, which reads again but shows the old answer meanwhile.
   * TanStack Query's `QueryClient` needs neither: the layer blanks each of
   * its queries where it stands, so a mounted one shows its loading state.
   */
  removeQueries?(): void;
}

/** The part of a page event the layer reads. */
export interface LiveEvent {
  readonly type: string;
  preventDefault(): void;
}

/** A page event listener. */
export type LiveEventListener = (event: LiveEvent) => void;

/** The listener options the layer sets: activity listeners are passive. */
export interface LiveListenerOptions {
  readonly passive?: boolean;
}

/** A page event target: `document`, `window`, or a test's stand-in. */
export interface LiveEventTarget {
  addEventListener(type: string, listener: LiveEventListener, options?: LiveListenerOptions): void;
  removeEventListener(type: string, listener: LiveEventListener, options?: LiveListenerOptions): void;
}

export interface LiveClientOptions {
  /**
   * The app's query client; the client reads active keys and invalidates by
   * type. Absent for an app whose reads are all `useResource`: the client
   * watches and invalidates the keyed `useResource` reads whether or not one
   * is given.
   */
  queryClient?: LiveQueryClient;
  /** The app's fetch, wrapped with the build headers and response checks; the page's own `fetch` where none is given. */
  fetch?: LiveFetch;
  /**
   * The running bundle's build stamp. Absent, the page's: the root element's
   * `data-build`, which `renderShellHtml` writes from its `build`, the stamp
   * the server answers in `Actionspace-Build` (`API-20`). With neither, the
   * client refuses.
   */
  build?: string;
  /** The app's compatibility level, a build-time constant. */
  compat: number | string;
  /** The types the app's list capabilities make watchable. */
  resourceTypes: readonly string[];
  /**
   * The cursor the first read starts from. Absent, the first read sends none and the server
   * answers its current horizon with nothing changed, so opening a page refetches nothing.
   */
  initialCursor?: string;
  /** The change read's path; `/v1/changes` in the rest surface. */
  changesPath?: string;
  /** The longest each wait of a request (the response, then each body chunk) may take; `DEFAULT_READ_TIMEOUT_MS` where none is given. */
  readTimeoutMs?: number;
  storage?: DraftStorage;
  clock?: ReloadClock;
  random?: () => number;
  reload?: () => void;
  isVisible?: () => boolean;
  documentTarget?: LiveEventTarget;
  windowTarget?: LiveEventTarget;
}

/** A build or reload event `LiveClient.onEvent` reports. */
export type LiveClientEvent =
  | { type: "build_changed"; build: string }
  | { type: "reloading"; reason: ReloadReason };

export type LiveClientListener = (event: LiveClientEvent) => void;

export interface LiveClient {
  /** The wrapped fetch every app request goes through. */
  readonly fetch: LiveFetch;
  /** The draft registry `useDraft` attaches to. */
  readonly drafts: DraftRegistry;
  /** The app's router reports a navigation, so a waiting reload may run. */
  notifyNavigation(): void;
  /**
   * The app is busy for `reason` (an upload, an agent turn, a sign-in
   * redirect): a build reload waits until the returned release, or the next
   * navigation. A 426 still reloads at once. Releasing twice is harmless.
   */
  holdReload(reason: string): () => void;
  /**
   * Tells `listener` the layer's build and reload events: `build_changed`
   * once per new target build, and `reloading` just before the page reloads,
   * after drafts are rescued. Answers the unsubscribe. A listener that throws
   * stops neither the others nor the reload.
   */
  onEvent(listener: LiveClientListener): () => void;
  /** Runs one change read now, if the page is visible and started. */
  pollNow(): void;
  start(): void;
  stop(): void;
}

/** A header value is printable ASCII with no whitespace: no injection, no emptiness. */
const HEADER_VALUE = /^[\x21-\x7e]+$/;

function headerValue(name: string, value: string): string {
  if (!HEADER_VALUE.test(value)) {
    throw new DesignSystemRefusal(
      `${name} must be a non-empty, whitespace-free header value. Received ${JSON.stringify(value)}.`,
    );
  }
  return value;
}

/** The page's root as the layer reads it: `document.getElementById("root")`, an element with its `dataset`. */
interface PageRoot {
  getElementById(id: string): { readonly dataset?: Readonly<Record<string, string | undefined>> } | null;
}

/** The build the app passes, else the page's `data-build` on `#root`; refuses when there is neither. */
function bundleBuild(given: string | undefined): string {
  const page = (globalThis as { document?: Partial<PageRoot> }).document;
  const build = given ?? page?.getElementById?.("root")?.dataset?.["build"];
  if (build === undefined) {
    throw new DesignSystemRefusal(
      "createLiveClient needs the bundle's build: render the page with renderShellHtml's build, the stamp mountRest sends as Actionspace-Build (API-20), or pass build.",
    );
  }
  return headerValue("build", build);
}

function compatibilityLevel(compat: number | string): string {
  const value = String(compat);
  if (!/^[1-9]\d*$/.test(value)) {
    throw new DesignSystemRefusal(
      `compat is the app's positive-integer compatibility level. Received ${JSON.stringify(compat)}.`,
    );
  }
  return value;
}

/** The change read's answers that refuse the caller, as against ones that pass. */
const REFUSALS = new Set([400, 403, 404]);

/**
 * A `Retry-After` value as the milliseconds left from `now`: delay-seconds
 * or an HTTP date (RFC 9110 §10.2.3); `undefined` where absent or unreadable.
 */
function retryAfterMs(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(at - now, 0) : undefined;
}

function changesUrl(path: string, cursor: string | undefined, types: readonly string[]): string {
  const typeList = `types=${types.map(encodeURIComponent).join(",")}`;
  return cursor === undefined
    ? `${path}?${typeList}`
    : `${path}?cursor=${encodeURIComponent(cursor)}&${typeList}`;
}

/** The base a page with no usable origin resolves a shared read's address against; no request goes to it. */
const SHARE_BASE = "http://page.invalid";

/**
 * What makes two reads one: the resolved address, every header (`Accept`
 * among them) and every other plain init member. `undefined` for a request
 * that is never shared: a `Request`, anything but a `GET`, or an init member
 * that is not a plain value (a body, a window).
 */
function readKey(input: Parameters<LiveFetch>[0], init: RequestInit, origin: string | undefined): string | undefined {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : undefined;
  if (href === undefined || (init.method ?? "GET").toUpperCase() !== "GET") return undefined;
  let address: string;
  try {
    address = new URL(href, origin === undefined || origin === "null" ? SHARE_BASE : origin).href;
  } catch {
    return undefined;
  }
  const members: string[] = [];
  for (const [name, value] of Object.entries(init)) {
    if (name === "method" || name === "headers" || name === "signal" || value === undefined) continue;
    if ((typeof value === "object" && value !== null) || typeof value === "function") return undefined;
    members.push(`${name}=${String(value)}`);
  }
  const headers: string[] = [];
  new Headers(init.headers).forEach((value, name) => headers.push(`${name}: ${value}`));
  return [address, ...members.sort(), ...headers].join("\n");
}

/** One request that identical reads in flight share. */
interface SharedRead {
  readonly answer: Promise<Response>;
  readonly controller: AbortController;
  /** Callers that have not let go; the request is cut off once none is left. */
  holders: number;
  /** Callers still to take their copy of the answer; the last takes the response itself. */
  takers: number;
}

/** Settles as `pending` does, or rejects with the signal's reason once `signal` aborts. */
function abortable<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return pending;
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason as Error);
    signal.addEventListener("abort", abort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error as Error);
      },
    );
  });
}

function readChangeSet(body: unknown): ChangeSet | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as Record<string, unknown>;
  const cursor = record["cursor"];
  const changed = record["changed"];
  if (typeof cursor !== "string" && !(typeof cursor === "number" && Number.isFinite(cursor))) {
    return undefined;
  }
  return {
    cursor: String(cursor),
    changed: Array.isArray(changed) ? changed.filter((one): one is string => typeof one === "string") : [],
  };
}

/** The session ends each query client's answers were last cleared for: it outlives a live client made anew over the same cache. */
const endsHeardByCache = new WeakMap<LiveQueryClient, number>();

export function createLiveClient(options: LiveClientOptions): LiveClient {
  const build = bundleBuild(options.build);
  const compat = compatibilityLevel(options.compat);
  const clock = options.clock ?? defaultReloadClock;
  const random = options.random ?? Math.random;
  const path = options.changesPath ?? CHANGES_PATH;
  const storage = options.storage ?? defaultDraftStorage();
  const documentTarget =
    options.documentTarget ?? (globalThis as unknown as { document?: LiveEventTarget }).document;
  const windowTarget =
    options.windowTarget ?? (globalThis as unknown as { window?: LiveEventTarget }).window;
  const pageDocument = (globalThis as unknown as { document?: { visibilityState?: string } }).document;
  const isVisible = options.isVisible ?? (() => pageDocument?.visibilityState === "visible");
  const pageOrigin = (globalThis as { location?: { origin?: string } }).location?.origin;

  let cursor: string | undefined = options.initialCursor;
  let started = false;
  // The poll that runs the change read while started. Its `readNow`
  // supersedes and aborts the read in flight, so a read asked for after a
  // write is never dropped behind an older one.
  let poller: PollControl | undefined;
  // The signal of the horizon read in flight; a read asked for meanwhile runs once it ends.
  let horizonSignal: AbortSignal | undefined;
  let followUp = false;
  // Whether this start's first horizon read could not answer at once (a hidden page, a failure, a refusal that lapsed):
  // the screens have read since, so a change before the horizon is reported by no cursor.
  let horizonLate = false;
  // Counts the starts, so a read an earlier start left behind says nothing about this one's horizon.
  let starts = 0;
  const readTimeoutMs = deadlineMs("readTimeoutMs", options.readTimeoutMs);
  // A refused start read falls back to the watched types; a refusal there
  // waits for the watched set to change. Either refusal lapses after
  // LIVE_REFUSED_RETRY_MS, so a grant made while the page is open is read.
  let startRefusedAt: number | undefined;
  let watchedRefused: { signature: string; at: number } | undefined;
  // Whether the last change read answered was a 401, and the watched queries that have asked for a read since:
  // each asks once, so a server that answers lists and still refuses the change read is not asked in a loop.
  let withoutSession = false;
  const askedWithoutSession = new Set<string>();
  let unsubscribeMutations: (() => void) | undefined;
  let unsubscribeSession: (() => void) | undefined;
  /** The session ends this client has acted on: one that fell before `start` or while stopped is made good at the next. */
  let endsHeard = sessionEnds();
  /** When a Sign out here began to leave the page: until it is answered, the session it ends still answers reads. */
  let leavingSince: number | undefined;
  function heardEnd(): void {
    endsHeard = sessionEnds();
    if (options.queryClient !== undefined) endsHeardByCache.set(options.queryClient, endsHeard);
  }
  const bound: {
    target: LiveEventTarget;
    type: string;
    listener: LiveEventListener;
    options?: LiveListenerOptions;
  }[] = [];

  // Requests other than GET through the wrapped fetch that have not answered yet.
  let writesInFlight = 0;

  // Identical own-origin reads in flight, by `readKey`. A write's or a change
  // read's answer starts a new table, so a read asked after either never
  // joins one sent before it.
  let readsInFlight = new Map<string, SharedRead>();
  // Change reads running (`readChanges`), and whether one runs for a write
  // that answered: a read asked meanwhile waits for it, so the change read's
  // re-read joins it.
  let changeReadsRunning = 0;
  let writeAwaitsChanges = false;
  let changesRead: { promise: Promise<void>; release: () => void } | undefined;

  // The two hold each other: the scheduler asks the registry whether a draft
  // is dirty, and the registry tells the scheduler when a save frees the page.
  let draftSaved: () => void = () => {};
  const drafts: DraftRegistry = createDraftRegistry({
    ...(storage === undefined ? {} : { storage }),
    onSaved: () => draftSaved(),
  });
  const listeners = new Set<LiveClientListener>();
  const emit = (event: LiveClientEvent): void => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (error) {
        // Reported as the page reports an uncaught error, never in the way of the reload or the other listeners.
        const report = (globalThis as { reportError?: (error: unknown) => void }).reportError;
        if (report !== undefined) report(error);
        else
          clock.setTimeout(() => {
            throw error;
          }, 0);
      }
    }
  };
  const scheduler: ReloadScheduler = createReloadScheduler({
    onBuildChanged: (next) => emit({ type: "build_changed", build: next }),
    onReloading: (reason) => emit({ type: "reloading", reason }),
    reload:
      options.reload ??
      (() => {
        (globalThis as unknown as { location?: { reload(): void } }).location?.reload();
      }),
    isDirty: () => drafts.isDirty(),
    snapshotDrafts: () => drafts.snapshot(),
    isWriting: () => writesInFlight > 0 || (options.queryClient?.isMutating?.() ?? 0) > 0,
    ...(storage === undefined ? {} : { storage }),
    clock,
    random,
  });
  draftSaved = () => scheduler.saved();

  /** The keys of the active queries whose type is watchable. */
  function watchedKeys(): (readonly unknown[])[] {
    const allowed = new Set(options.resourceTypes);
    const keys = [
      ...(options.queryClient?.getQueryCache().getAll() ?? []).filter((query) => query.isActive()).map((query) => query.queryKey),
      // The keyed useResource reads a mounted screen holds are active queries too.
      ...resourceKeysRead(),
    ];
    return keys.filter(([first]) => typeof first === "string" && first !== "" && allowed.has(first));
  }

  function watchTypes(): string[] {
    return [...new Set(watchedKeys().map(([first]) => first as string))].sort();
  }

  function invalidate(changed: readonly string[]): void {
    const types = new Set(changed);
    if (types.size === 0) return;
    const ofType = (key: readonly unknown[]): boolean => {
      const first = key[0];
      return typeof first === "string" && types.has(first);
    };
    invalidateResources(ofType);
    void options.queryClient?.invalidateQueries({ predicate: (query) => ofType(query.queryKey) });
  }

  /** Whether a mounted query may stand blank and unread, since its session ended here. */
  let unread = false;

  /**
   * Leaves the app's query cache nothing read under the session that ended. A
   * TanStack query is blanked in place, not removed: a mounted reader keeps
   * the answer of one that is removed. Its reset would put back the
   * `initialData` it was created with, so its state is written instead; every
   * query fails first, so a placeholder kept from an answer is let go before
   * any is pending again.
   */
  function forgetAnswers(): void {
    const cache = options.queryClient;
    if (cache === undefined) return;
    const queries = blankable(cache);
    if (queries === undefined) {
      if (cache.removeQueries !== undefined) cache.removeQueries();
      else void cache.invalidateQueries({ predicate: () => true });
      return;
    }
    // One that failed with nothing to show keeps its error: a session that stays ended is told each poll.
    const answered = queries.filter(({ state }) => state.data !== undefined || state.status !== "error" || state.fetchStatus !== "idle");
    for (const query of answered) {
      void query.cancel({ silent: true });
      query.setState({ ...BLANK_QUERY, status: "error" });
    }
    for (const query of answered) query.setState(BLANK_QUERY);
    unread = true;
  }

  /** Reads every blank query a mounted screen holds. */
  function readBlanked(): void {
    if (!unread || options.queryClient === undefined) return;
    unread = false;
    for (const query of blankable(options.queryClient) ?? []) {
      if (query.isActive() && query.state.status === "pending" && query.state.fetchStatus === "idle") query.fetch().catch(() => undefined);
    }
  }

  function pollNow(): void {
    if (!started || !isVisible()) return;
    // The horizon read is not superseded: one started after it could take a
    // horizon past the page's own write. It finishes, and one read follows.
    if (horizonSignal !== undefined) {
      followUp = true;
      return;
    }
    poller?.readNow();
  }

  /** One of the app's reads answered: while change reads are refused with 401, a watched query not yet counted reads changes now. */
  function sessionMayAnswer(): void {
    if (!withoutSession) return;
    const before = askedWithoutSession.size;
    // A key an app hashes its own way may hold a bigint, which JSON refuses.
    for (const key of watchedKeys()) askedWithoutSession.add(JSON.stringify(key, (_name, value: unknown) => (typeof value === "bigint" ? String(value) : value)));
    if (askedWithoutSession.size > before) pollNow();
  }

  type ReadResult = { kind: "ok" } | { kind: "refused" } | { kind: "failed"; retryAfterMs?: number };

  /** What the poll does next: a refusal is no failure, so it keeps the interval and its own lapse. */
  function pollResult(result: ReadResult): PollResult {
    if (result.kind !== "failed") return { ok: true };
    return result.retryAfterMs === undefined ? { ok: false } : { ok: false, retryAfterMs: result.retryAfterMs };
  }

  async function readOnce(
    requested: readonly string[],
    watched: readonly string[],
    signal: AbortSignal,
  ): Promise<ReadResult> {
    try {
      const response = await send(
        changesUrl(path, cursor, requested),
        { headers: { Accept: "application/json" }, signal },
        true,
      );
      // A superseded read's answer is older than the read that replaced it.
      if (signal.aborted) return { kind: "failed" };
      withoutSession = response.status === 401;
      if (response.ok) askedWithoutSession.clear();
      if (!response.ok) {
        // A 426 keeps its own reload path. A rate limit (`CAP-17`), an expired
        // session or a 5xx fails, so the poll backs off and waits out its
        // `Retry-After`; any other client error is a refusal the caller may
        // not repeat.
        if (REFUSALS.has(response.status)) return { kind: "refused" };
        if (response.status === 401) {
          // The session ended, perhaps in another tab: no answer read under it stays, and the screens read again.
          endSession();
          invalidateResources(() => true);
          readStopped();
          readBlanked();
        }
        const wait = retryAfterMs(response.headers.get("Retry-After"), clock.now());
        return wait === undefined ? { kind: "failed" } : { kind: "failed", retryAfterMs: wait };
      }
      const body = readChangeSet(await response.json());
      if (body === undefined || signal.aborted) return { kind: "failed" };
      // A late horizon reports nothing that changed before it, so what the screens show is read again.
      const unreported = cursor === undefined && horizonLate;
      cursor = body.cursor;
      invalidate(unreported ? watched : body.changed.filter((type) => watched.includes(type)));
      return { kind: "ok" };
    } catch {
      // A failed read backs off and is retried by the poll; it is never shown (`DSN-15`).
      return { kind: "failed" };
    }
  }

  // The first read of a page takes its horizon over every watchable type,
  // whether or not a query is active yet: a write that commits after that
  // read is ahead of the cursor, so it is still reported when its list mounts.
  // A refusal of that read is not repeated at the poll rate: the page takes
  // its horizon over the watched types instead, and a refusal there stops
  // reads of that set. Both lapse after LIVE_REFUSED_RETRY_MS, so a role
  // granted while the page is open is read without a reload. A network
  // failure or a 5xx backs off and retries.
  async function takeHorizon(watched: readonly string[], signal: AbortSignal): Promise<PollResult> {
    const now = clock.now();
    if (startRefusedAt !== undefined && now - startRefusedAt >= LIVE_REFUSED_RETRY_MS) {
      startRefusedAt = undefined;
      watchedRefused = undefined;
    }
    if (startRefusedAt === undefined) {
      if (options.resourceTypes.length === 0) return { ok: true };
      const start = await readOnce(options.resourceTypes, watched, signal);
      if (start.kind !== "refused") return pollResult(start);
      startRefusedAt = now;
    }
    if (watched.length === 0 || signal.aborted) return { ok: true };
    const signature = watched.join(",");
    if (
      watchedRefused !== undefined &&
      watchedRefused.signature === signature &&
      now - watchedRefused.at < LIVE_REFUSED_RETRY_MS
    ) {
      return { ok: true };
    }
    const result = await readOnce(watched, watched, signal);
    if (result.kind === "refused") watchedRefused = { signature, at: now };
    return pollResult(result);
  }

  /** The reads a write's answer held are sent: no change read runs. */
  function changesSettled(): void {
    writeAwaitsChanges = false;
    const waiting = changesRead;
    changesRead = undefined;
    waiting?.release();
  }

  /** Settles once no change read runs, or rejects once `signal` aborts. */
  function untilChangesRead(signal: AbortSignal | undefined): Promise<void> {
    if (changesRead === undefined) {
      let release = (): void => undefined;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      changesRead = { promise, release };
    }
    return abortable(changesRead.promise, signal);
  }

  /** One change read, as the poll runs it; a read held behind it is sent once none runs, whatever it answered. */
  async function readChanges(signal: AbortSignal): Promise<PollResult> {
    changeReadsRunning += 1;
    try {
      const result = await readChangesOnce(signal);
      if (result.ok && !signal.aborted && (leavingSince === undefined || clock.now() - leavingSince >= LIVE_POLL_MS)) {
        // Still here a poll later: a Sign out the browser never sent, or one signed in again. A refusal, or no type
        // to ask about, says as much as there is to learn, so nothing waits for a later answer.
        leavingSince = undefined;
        readStopped();
        readBlanked();
      }
      return result;
    } finally {
      changeReadsRunning -= 1;
      if (changeReadsRunning === 0) changesSettled();
    }
  }

  async function readChangesOnce(signal: AbortSignal): Promise<PollResult> {
    const watched = watchTypes();
    if (cursor !== undefined) return watched.length === 0 ? { ok: true } : pollResult(await readOnce(watched, watched, signal));
    horizonSignal = signal;
    const mine = starts;
    try {
      return await takeHorizon(watched, signal);
    } finally {
      if (cursor === undefined && mine === starts) horizonLate = true;
      if (horizonSignal === signal) {
        horizonSignal = undefined;
        // A hidden or stopped page drops the read asked for meanwhile.
        if (followUp && !signal.aborted) queueMicrotask(() => poller?.readNow());
        followUp = false;
      }
    }
  }

  const baseFetch = options.fetch ?? pageFetch;
  const deadline = { timeoutMs: readTimeoutMs, clock };
  const bounded = withDeadline(baseFetch, deadline);

  function observe(response: Response): void {
    if (response.status === 426) {
      scheduler.clientOutdated();
      return;
    }
    const responseBuild = response.headers.get(BUILD_HEADER);
    if (responseBuild !== null && responseBuild !== "" && responseBuild !== build) {
      scheduler.buildChanged(responseBuild);
    }
  }

  const requestMethod = (input: Parameters<LiveFetch>[0], init: Parameters<LiveFetch>[1]): string =>
    (init?.method ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET")).toUpperCase();

  /**
   * The read `key` names, joined to the identical one in flight or sent as
   * one, beneath each caller's deadline. Each caller gets its own copy of the
   * answer. A caller that lets go is answered nothing (its deadline rejects);
   * the request is cut off once every caller has let go and none has joined
   * by the end of that turn, so a screen that drops a read and asks it again
   * in one go keeps it.
   */
  function shareRead(key: string, input: Parameters<LiveFetch>[0], init: RequestInit): Promise<Response> {
    const signal = init.signal ?? undefined;
    if (signal?.aborted === true) return Promise.reject(signal.reason as Error);
    const table = readsInFlight;
    let entry = table.get(key);
    if (entry === undefined) {
      const controller = new AbortController();
      const created: SharedRead = {
        answer: baseFetch(input, { ...init, signal: controller.signal }),
        controller,
        holders: 0,
        takers: 0,
      };
      const forget = (): void => {
        if (table.get(key) === created) table.delete(key);
      };
      created.answer.then(forget, forget);
      table.set(key, created);
      entry = created;
    }
    const shared = entry;
    shared.holders += 1;
    shared.takers += 1;
    let holding = true;
    const release = (): boolean => {
      if (!holding) return false;
      holding = false;
      shared.holders -= 1;
      return shared.holders === 0;
    };
    const letGo = (): void => {
      if (!release()) return;
      queueMicrotask(() => {
        if (shared.holders > 0) return;
        if (table.get(key) === shared) table.delete(key);
        shared.controller.abort(signal?.reason);
      });
    };
    signal?.addEventListener("abort", letGo, { once: true });
    const done = (): void => {
      signal?.removeEventListener("abort", letGo);
      release();
      shared.takers -= 1;
    };
    return shared.answer.then(
      (response) => {
        done();
        // An injected fetch may answer with an object that cannot copy itself; every caller then reads that one.
        return shared.takers === 0 || typeof response.clone !== "function" ? response : response.clone();
      },
      (error: unknown) => {
        done();
        throw error;
      },
    );
  }

  const wrapped: LiveFetch = (input, init) => send(input, init, false);

  /** The client's fetch; `changeRead` marks the client's own change read, which is never shared or held. */
  async function send(input: Parameters<LiveFetch>[0], init: Parameters<LiveFetch>[1], changeRead: boolean): Promise<Response> {
    // Another origin (a third-party API, an object-store PUT) is not the app: it carries no build
    // stamp and its answer can neither reload the page nor hold it. A read keeps the deadline
    // (DSN-20); a write there (an upload) waits as long as its caller allows.
    if (!ownOrigin(input, pageOrigin)) return requestMethod(input, init) === "GET" ? bounded(input, init) : baseFetch(input, init);
    const headers = new Headers(
      typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined,
    );
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
    headers.set(CLIENT_BUILD_HEADER, build);
    headers.set(CLIENT_COMPAT_HEADER, compat);
    const method = requestMethod(input, init);
    const write = method !== "GET";
    const stamped: RequestInit = { ...init, headers };
    const key = changeRead ? undefined : readKey(input, stamped, pageOrigin);
    // A read asked once a write answered waits for that write's change read, so the change read's re-read joins it.
    if (key !== undefined && writeAwaitsChanges) await untilChangesRead(init?.signal ?? undefined);
    if (write) writesInFlight += 1;
    let response: Response;
    try {
      response = await (key === undefined
        ? bounded(input, stamped)
        : withDeadline((each, eachInit) => shareRead(key, each, eachInit ?? {}), deadline)(input, stamped));
    } finally {
      // A read asked from here on never joins one sent before this answer.
      if (write || changeRead) readsInFlight = new Map();
      if (write) {
        writesInFlight -= 1;
        // On the next turn, so the caller handles the answer before a waiting reload runs.
        if (writesInFlight === 0) clock.setTimeout(() => scheduler.settled(), 0);
      }
    }
    // A redirect to another origin answered for that origin, not the app: its answer neither reloads nor counts.
    if (response.redirected && !ownOrigin(response.url, pageOrigin)) return response;
    observe(response);
    // The page's own write is ahead of its cursor; read the changes now, not at the next poll.
    if (response.ok && write) {
      pollNow();
      // A hidden or stopped page reads no changes now, and holds no read for them.
      if (changeReadsRunning > 0) writeAwaitsChanges = true;
    }
    if (response.ok && !write && !changeRead) sessionMayAnswer();
    return response;
  }

  const onActivity: LiveEventListener = () => {
    scheduler.activity();
  };

  function listen(
    target: LiveEventTarget | undefined,
    type: string,
    listener: LiveEventListener,
    listenerOptions?: LiveListenerOptions,
  ): void {
    if (target === undefined) return;
    target.addEventListener(type, listener, listenerOptions);
    bound.push({
      target,
      type,
      listener,
      ...(listenerOptions === undefined ? {} : { options: listenerOptions }),
    });
  }

  // A history move is a navigation only when the path changes: a filter or search box writing its
  // query as the person types is not a moment to reload. Without a location every move counts.
  const pagePath = (): string | undefined => (globalThis as { location?: { pathname?: string } }).location?.pathname;
  let lastPath: string | undefined;
  const onNavigation: LiveEventListener = () => {
    const path = pagePath();
    if (path !== undefined && path === lastPath) return;
    lastPath = path;
    scheduler.navigation();
  };

  const onPreloadError: LiveEventListener = (event) => {
    // The event's default is to throw; only a reload that will run replaces the broken page.
    if (scheduler.chunkError()) event.preventDefault();
  };

  // The network's return reads through `pollNow`, which does not supersede the horizon read; the poll's own `online` handler would.
  const onOnline: LiveEventListener = () => {
    pollNow();
  };

  function start(): void {
    if (started) return;
    started = true;
    starts += 1;
    horizonLate = !isVisible();
    lastPath = pagePath();
    listen(documentTarget, "keydown", onActivity, { passive: true });
    listen(documentTarget, "pointerdown", onActivity, { passive: true });
    listen(documentTarget, "input", onActivity, { passive: true });
    listen(windowTarget, "popstate", onNavigation);
    // The design system's router announces its own moves; an app on it reports none.
    listen(windowTarget, NAVIGATE_EVENT, onNavigation);
    listen(windowTarget, "vite:preloadError", onPreloadError);
    listen(windowTarget, "online", onOnline);
    unsubscribeMutations = options.queryClient?.getMutationCache().subscribe((event) => {
      if (event.type === "updated" && event.action?.type === "success") pollNow();
      // Any mutation event may end the write `isMutating()` counted; on the next turn, so the app handles the answer first.
      clock.setTimeout(() => scheduler.settled(), 0);
    });
    // Here the page is leaving for sign-in, and a read sent now could still be answered under the old session; a page another tab signed out stays and reads again.
    unsubscribeSession = onSessionEnd((readAgain) => {
      heardEnd();
      drafts.sessionEnded();
      // A read asked from here on never joins one sent under the session that ended.
      readsInFlight = new Map();
      forgetAnswers();
      leavingSince = readAgain ? undefined : clock.now();
      if (readAgain) readBlanked();
    }, endsHeard);
    // Visibility is the poll's own trigger; the network's return is the client's, through `pollNow`, so the poll hears no window.
    poller = pollWhenVisible(readChanges, {
      intervalMs: LIVE_POLL_MS,
      jitterMs: LIVE_POLL_JITTER_MS,
      readTimeoutMs,
      clock,
      random,
      isVisible,
      ...(documentTarget === undefined ? {} : { documentTarget }),
      windowTarget: { addEventListener: () => undefined, removeEventListener: () => undefined },
    });
  }

  function stop(): void {
    if (!started) return;
    started = false;
    poller?.();
    poller = undefined;
    horizonSignal = undefined;
    followUp = false;
    changesSettled();
    for (const entry of bound) {
      entry.target.removeEventListener(entry.type, entry.listener, entry.options);
    }
    bound.length = 0;
    unsubscribeMutations?.();
    unsubscribeMutations = undefined;
    unsubscribeSession?.();
    unsubscribeSession = undefined;
    scheduler.cancel();
  }

  // A live client made anew over a cache that answered under a session since ended (its provider unmounted and mounted
  // again) lets go of those answers before any screen draws from them.
  const lastHeard = options.queryClient === undefined ? undefined : endsHeardByCache.get(options.queryClient);
  if (lastHeard !== undefined && lastHeard !== endsHeard) {
    drafts.sessionEnded();
    forgetAnswers();
  }
  heardEnd();

  return {
    fetch: wrapped,
    drafts,
    notifyNavigation() {
      scheduler.navigation();
    },
    holdReload(reason) {
      return scheduler.hold(reason);
    },
    onEvent(listener) {
      // Each subscription is its own: the same function subscribed twice is told twice, and each unsubscribe drops one.
      const own: LiveClientListener = (event) => listener(event);
      listeners.add(own);
      return () => {
        listeners.delete(own);
      };
    },
    pollNow,
    start,
    stop,
  };
}
