/**
 * The screen states every screen uses (`DSN-09`), and `useResource`, the hook
 * that loads a screen's data and says which state it is in.
 *
 * - Loading, empty, denied, error, paused, over-the-limit and conflict are the
 *   design system's `ScreenState`; a failure picks its state from the error's
 *   code (`stateForCode`, `ERR-03`), so no screen maps codes by hand.
 * - A failure shows a sentence for its code, never the refusal's `detail`
 *   (`DSN-15`): `ScreenState` holds the sentence for each `ERR-03` code, and
 *   the app's `AppStatesProvider` renders its own codes (`refusalSentence`).
 * - The app's words come from `AppStatesProvider`: who to ask for access
 *   (`deniedDetail`) and the way back from a page that does not exist
 *   (`home`). Outside a provider the states say "Ask an administrator for
 *   access.", link to the home page and show an app code's own title.
 * - The error state shows the correlation id (through `ScreenState`) and a
 *   "Try again" button the screen wires to `reload`; the button sits beside
 *   the state because `ScreenState` leaves affordances to the screen (`DSN-10`).
 *   A conflict re-reads through the same `reload`.
 * - Not found is not one of the design system's states: it is a Carbon tile
 *   with a way back, for an unknown path or a `not_found`: to the app's home,
 *   or to the list the missing record belonged to when the screen passes
 *   `home` ("Go to the candidates").
 * - `SignInRedirect` keeps the screen loading: the browser is already on its
 *   way to sign-in, and an error would flash for nothing.
 */
import { Button, Link, Stack, Tile } from "@carbon/react";
import { createContext, useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, type DependencyList, type ReactNode } from "react";
import { errorCodes, stateForCode, type ErrorCode } from "../error-codes.js";
import { invalidateResources, onReadAgain, onSessionEnd, peekResource, prefetchKey, readResource, resourceHash, sessionEnds, watchResource } from "../live/resources.js";
import { pollWhenVisible } from "../poll.js";
import { ScreenState } from "../states.js";
import { ApiError, SignInRedirect, failureOf } from "./api.js";
import { isBootData, isRestore } from "./boot-data.js";
import { page, pageWindow } from "./page.js";

/** The app's own words in its screen states. */
export interface AppStatesWords {
  /** `ForbiddenState`'s detail when the screen gives none: who grants access in this app. */
  deniedDetail: string;
  /** `NotFoundState`'s way back: "Go to the <label>". */
  home: { href: string; label: string };
  /** The sentence for one of the app's own codes, outside the `ERR-03` list (`DSN-15`). */
  refusalSentence: (error: ApiError) => string;
}

export interface AppStatesProviderProps extends AppStatesWords {
  children?: ReactNode;
}

const DEFAULT_WORDS: AppStatesWords = {
  deniedDetail: "Ask an administrator for access.",
  home: { href: "/", label: "home page" },
  refusalSentence: (error) => error.message,
};

const AppStatesContext = createContext<AppStatesWords>(DEFAULT_WORDS);

/** Gives every state below it the app's words. */
export function AppStatesProvider(props: AppStatesProviderProps): ReactNode {
  const { children, deniedDetail, home, refusalSentence } = props;
  const words = useMemo(() => ({ deniedDetail, home, refusalSentence }), [deniedDetail, home, refusalSentence]);
  return <AppStatesContext.Provider value={words}>{children}</AppStatesContext.Provider>;
}

export function LoadingState(props: { detail?: string }): ReactNode {
  return <ScreenState state={props.detail === undefined ? { kind: "loading" } : { kind: "loading", detail: props.detail }} />;
}

/** `of` names what would be here ("firms"); `firstStep` says how to add the first one. */
export function EmptyState(props: { of: string; firstStep: string }): ReactNode {
  return <ScreenState state={{ kind: "empty", of: props.of, firstStep: props.firstStep }} />;
}

export function ForbiddenState(props: { detail?: string }): ReactNode {
  const { deniedDetail } = useContext(AppStatesContext);
  return <ScreenState state={{ kind: "denied", detail: props.detail ?? deniedDetail }} />;
}

/** `home` is the way back, when it is nearer than the app's home: the list the missing record belonged to. */
export function NotFoundState(props: { home?: { href: string; label: string } | undefined }): ReactNode {
  const appHome = useContext(AppStatesContext).home;
  const home = props.home ?? appHome;
  return (
    <Tile>
      <Stack gap={5}>
        <h2 className="cds--type-heading-03">This page does not exist.</h2>
        <p className="cds--type-body-01">
          It may have been removed, or the link may be wrong. <Link href={home.href}>Go to the {home.label}</Link>
        </p>
      </Stack>
    </Tile>
  );
}

function isErrorCode(code: string): code is ErrorCode {
  return (errorCodes as readonly string[]).includes(code);
}

/**
 * The state a failed call renders, chosen by its code; `onRetry` adds "Try
 * again" to a plain error and re-reads a conflict. `error` is whatever the
 * call threw (`failureOf`): a sign-in redirect stays loading, and a value that
 * is not an `ApiError` reads as a plain error. `notFoundHome` is the way back
 * from a `not_found` (`NotFoundState`'s `home`).
 */
export function ErrorState(props: { error: unknown; onRetry?: () => void; notFoundHome?: { href: string; label: string } }): ReactNode {
  const { refusalSentence } = useContext(AppStatesContext);
  const error = failureOf(props.error);
  if (error === null) return <LoadingState />;
  if (error.code === "not_found") return <NotFoundState home={props.notFoundHome} />;
  const code = isErrorCode(error.code) ? error.code : undefined;
  const kind = code === undefined ? "error" : stateForCode(code);
  // An `ERR-03` code renders the design system's sentence for it; the app's own codes carry the app's sentence.
  const said = code === undefined ? { detail: refusalSentence(error) } : { code };
  switch (kind) {
    case "denied":
      // Who grants access is the app's fact, so it says so in its own words.
      return <ForbiddenState />;
    case "frozen":
      return <ScreenState state={{ kind: "frozen", ...said }} />;
    case "overLimit":
      return <ScreenState state={{ kind: "overLimit", retryAfterSeconds: error.retryAfterSeconds ?? 60, ...said }} />;
    case "conflict":
      return <ScreenState state={{ kind: "conflict", ...said }} onReread={props.onRetry ?? reloadPage} />;
    default:
      return (
        <Stack gap={5}>
          <ScreenState state={{ kind: "error", correlationId: error.correlationId, ...said }} />
          {props.onRetry === undefined ? null : (
            <div>
              <Button kind="tertiary" size="md" onClick={props.onRetry}>
                Try again
              </Button>
            </div>
          )}
        </Stack>
      );
  }
}

/** A conflict's re-read where the screen wired none: the page reads everything again. */
function reloadPage(): void {
  page().location.reload();
}

/** A loader's progress: exactly one of loading, ready with data, or failed with an error. */
export type ResourceState<T> =
  | { state: "loading"; data: undefined; error: undefined }
  | { state: "ready"; data: T; error: undefined }
  | { state: "error"; data: undefined; error: ApiError };

/**
 * `refreshing` is true while a read runs behind data already on screen (a
 * reload, a change of deps, a restore), for a quiet indicator; it is false
 * while loading the first answer and once the read settles.
 *
 * `answers` is the ask the data or error on screen answered, `undefined`
 * while loading: the deps, or the `ask` option where one is given.
 * `answersAsk` is true when it is the current ask: a reload, a restore or a
 * change of deps outside the ask (a counter bumped to read again) still
 * answers the ask on screen, while after a change of the ask the data held
 * is another ask's until the new answer settles. A screen that must not show
 * one ask's answer as another's (a new filter, a new search) shows its
 * loading state while `answersAsk` is false.
 */
export type Resource<T> = ResourceState<T> & {
  reload: () => void;
  refreshing: boolean;
  answers: DependencyList | undefined;
  answersAsk: boolean;
};

/** The codes that withdraw an answer whatever the status, such as one a gateway relayed as a 502. */
const WITHDRAWING_CODES: ReadonlySet<string> = new Set(["invalid_token", "forbidden", "not_found", "gone"]);
/** The codes of a call that got no usable answer: unreached, past its deadline, or a body cut off. */
const UNANSWERED_CODES: ReadonlySet<string> = new Set(["service_unavailable", "gateway_timeout_upstream", "bad_gateway_upstream"]);

/**
 * Whether a read failed for a reason that passes (the network, a deadline, a
 * 429, a 5xx), so what is on screen is still the reader's to see. A 401, 403
 * or 404, and a failure that does not say what it is, is none: it may mean
 * the reader lost access.
 */
function passes(thrown: unknown): boolean {
  if (thrown instanceof DOMException) return thrown.name === "TimeoutError";
  if (!(thrown instanceof ApiError) || WITHDRAWING_CODES.has(thrown.code)) return false;
  return thrown.status === 408 || thrown.status === 429 || thrown.status >= 500 || (thrown.status < 300 && UNANSWERED_CODES.has(thrown.code));
}

/** The first retry's window behind held data; `pollWhenVisible` doubles it for its draw, and each failure in a row doubles it again. */
const RETRY_MS = 10_000;
const MAX_RETRY_MS = 5 * 60_000;

/** One roll per failure, so every reader of one shared load retries together and shares the next. */
const rolls = new WeakMap<object, number>();
function rollOf(thrown: object): number {
  const roll = rolls.get(thrown) ?? Math.random();
  rolls.set(thrown, roll);
  return roll;
}

/** Any thrown value as an `ApiError`, so the error state always has one to show. */
function asApiError(thrown: unknown): ApiError {
  if (thrown instanceof ApiError) return thrown;
  return new ApiError({
    status: 0,
    code: "internal_error",
    title: "Something went wrong on this page.",
    correlationId: null,
  });
}

/** Whether two dependency lists hold the same values, as React compares an effect's. */
function sameDeps(a: DependencyList, b: DependencyList): boolean {
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

/** What `useResource` takes besides the loader and its deps. */
export interface ResourceOptions {
  /**
   * The inputs that make the ask, among `deps`; default all of them. An input
   * that only says to read again (a counter, a timestamp) is left out, so a
   * re-read it makes answers the ask on screen, as `reload` does.
   */
  ask?: DependencyList;
  /**
   * Opts the read into the page's shared cache under this key: JSON values,
   * the first the read's `resource_type` (`["billing.invoices", id]`), the
   * rest whatever makes the ask. Readers of one key share the load in flight;
   * a mount shows the answer kept for it at once and reads again behind it;
   * `prefetchResource` fills it; a write and the live change read mark it
   * stale. Without a key the read is the screen's own.
   */
  key?: readonly unknown[];
}

/** Reads that failed in a row behind data still shown, and the wait before the next. */
interface Retry {
  failures: number;
  roll: number;
  retryAfterMs: number | undefined;
}

/** A run's outcome, with the ask and key it answered; `booted` when the page's boot data answered it, `retry` when the run failed and an earlier answer stands; `restored` once the page came back from the back/forward cache, when the session it was read under may be over. */
type Settled<T> = { run: number; ask: DependencyList; hash: string | undefined; booted: boolean; retry?: Retry; restored?: boolean } & (
  | { state: "ready"; data: T; error: undefined }
  | { state: "error"; data: undefined; error: ApiError }
);

const LOADING = { state: "loading", data: undefined, error: undefined } as const;

/**
 * A failed run's outcome: the answer on screen when the failure passes and
 * that answer is this ask's, read since the page was last shown, to be read
 * again; the error otherwise.
 */
function failed<T>(held: Settled<T> | undefined, asked: { run: number; ask: DependencyList; hash: string | undefined }, thrown: unknown): Settled<T> {
  if (held?.state === "ready" && held.restored !== true && held.hash === asked.hash && sameDeps(held.ask, asked.ask) && passes(thrown)) {
    const seconds = thrown instanceof ApiError ? thrown.retryAfterSeconds : undefined;
    const retry = { failures: (held.retry?.failures ?? 0) + 1, roll: rollOf(thrown as object), retryAfterMs: seconds === undefined ? undefined : seconds * 1_000 };
    return { ...held, run: asked.run, retry };
  }
  return { ...asked, state: "error", data: undefined, error: asApiError(thrown), booted: false };
}

/** What the cache keeps for a keyed read: the loader's answer and whether the page's boot data gave it. */
interface Kept {
  data: unknown;
  booted: boolean;
}

/** The run a held answer stands in for while the current run reads: never a current run, so it reads as refreshing. */
const EARLIER_RUN = -1;

/**
 * The cache's answer for `hash` as the run's outcome: the current run's when
 * a mount may use it without reading, else an earlier run's, shown while the
 * current one reads behind it.
 */
function keptSettled<T>(hash: string | undefined, ask: DependencyList, run: number, mayAnswer: boolean): Settled<T> | undefined {
  const kept = hash === undefined ? undefined : peekResource(hash);
  if (kept === undefined) return undefined;
  const { data, booted } = kept.value as Kept;
  return { run: kept.fresh && mayAnswer ? run : EARLIER_RUN, ask, hash, booted, state: "ready", data: data as T, error: undefined };
}

/** The loader as the cache runs it: its answer with whether the page's boot data gave it. */
function keeping<T>(loader: (signal: AbortSignal) => Promise<T>): (signal: AbortSignal) => Promise<Kept> {
  return (signal) => loader(signal).then((data) => ({ data, booted: isBootData(data) || isBootData(signal) }));
}

/**
 * Runs `loader` for `key` ahead of the screen that reads it (on a link's
 * hover or focus, through a route's `prefetch`), unless an answer from a
 * prefetch is still fresh or a load for the key is in flight. A screen whose
 * `useResource` takes the same key and mounts within 10 s shows the answer
 * with no loading state and no second read; one that mounts while it runs
 * joins it. A failed prefetch adds nothing, and the key is not prefetched
 * again for 10 s, so a pointer passing over a link again does not repeat a
 * failing read.
 */
export function prefetchResource<T>(key: readonly unknown[], loader: (signal: AbortSignal) => Promise<T>): void {
  prefetchKey(key, keeping(loader), passes);
}

/**
 * Runs `loader` on mount, whenever `deps` change and on `reload`. A load that
 * is superseded or unmounted is aborted through its signal and its result
 * dropped. Until the first answer the state is loading. Once ready, every
 * later read (a reload, a change of deps) keeps the last data on screen with
 * `refreshing` true until it settles, so a refetch never swaps the screen for
 * loading and unmounts what it shows (`DSN-22`). One that then fails for a
 * reason that passes (an `ApiError` for no answer, a 408, a 429 or a 5xx)
 * keeps the data too, when it answers the same ask, and reads again by
 * itself with `pollWhenVisible`'s backoff, showing nothing of it (`DSN-15`).
 * Any other failure of it (a 401, 403 or 404, or an error the loader threw
 * that is no `ApiError`) takes the data off the screen at once and shows the
 * error, as a failed first read does; a read after an error is loading
 * again. A screen showing a
 * different record keys the screen on its id, so the old record's data never
 * stands in for the new one's. Every answer carries the ask it answered
 * (`answers`: the deps, or `options.ask`), and `answersAsk` says whether it
 * is the current one, so a screen can show loading while the data held
 * answers another ask.
 *
 * Data the page's boot data answered (`boot-data.ts`: the loader's `GET`
 * passed its signal, or the loader returned the answer itself) is read again
 * when the page comes back from the back/forward cache, the same way, except
 * that any failure of that read shows its error: the session the data was
 * read under may be over.
 *
 * With `options.key` the read goes through the page's shared cache
 * (`live/resources.ts`): readers of one key share the load in flight, and a
 * mount, or a change to a key with an answer kept, shows that answer at once
 * as ready with `refreshing` true while it reads again, or with no read when
 * a prefetch fetched it within 10 s; a change of deps under the same key
 * always reads. A write through the API client or the live change read marks
 * the key stale, and every mounted reader reads again behind its data; a
 * keyed read is also read again on a back/forward cache restore. A failed or
 * aborted read is never kept; a failure that passes leaves the answer kept
 * before it.
 *
 * When the session ends, every read, keyed or not, is loading again before
 * any render, so no screen holds the ended session's answer: one another tab
 * ended is read again at once, and one this page ended waits for the page to
 * leave, or for the session to answer after all. A read that only failed
 * leaves the other reads' answers where they are.
 */
export function useResource<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: DependencyList = [],
  options: ResourceOptions = {},
): Resource<T> {
  const ask = options.ask ?? deps;
  const key = options.key;
  const hash = key === undefined ? undefined : resourceHash(key);
  // A change of the key is a new run as a change of deps is.
  const watched = hash === undefined ? deps : [...deps, hash];
  // Each change of `deps` and each `reload` is a new run; the comparison is React's own for an effect's deps.
  // The run keeps the ask it was started for, which a reload carries over. `answered` is a run the cache's
  // fresh answer settled as it started, which reads nothing: only the first run and a change of key may be one.
  // A change of deps under the same key, a reload, an invalidation or a restore always reads.
  const [first] = useState(() => keptSettled<T>(hash, ask, 0, true));
  const [seen, setSeen] = useState<{ deps: DependencyList; ask: DependencyList; hash: string | undefined; run: number; answered: boolean; stopped: boolean }>({
    deps: watched,
    ask,
    hash,
    run: 0,
    answered: first?.run === 0,
    stopped: false,
  });
  const [settled, setSettled] = useState<Settled<T> | undefined>(first);
  if (!sameDeps(seen.deps, watched)) {
    const next = seen.run + 1;
    // A key with an answer kept shows it at once rather than another ask's data.
    const kept = keptSettled<T>(hash, ask, next, hash !== seen.hash);
    setSeen({ deps: watched, ask, hash, run: next, answered: kept?.run === next, stopped: false });
    if (kept !== undefined) setSettled(kept);
  }
  const run = seen.run;
  const reload = useCallback(() => {
    setSeen((current) => ({ ...current, run: current.run + 1, answered: false, stopped: false }));
  }, []);
  // `loader` is new on every render; the run says when its inputs change.
  const load = useEffectEvent(loader);
  const keyNow = useEffectEvent(() => key);
  // A keyed read is read again on a restore: the cache let go of its answers, and dropped its loads, when the page left.
  const booted = settled?.run === run && settled.booted;
  const rereadOnRestore = booted || hash !== undefined;

  useEffect(() => {
    const window = pageWindow();
    if (!rereadOnRestore || window === undefined) return undefined;
    const reread = (event: unknown): void => {
      if (!isRestore(event)) return;
      setSettled((held) => (held === undefined ? held : { ...held, restored: true }));
      setSeen((current) => ({ ...current, run: current.run + 1, answered: false, stopped: false }));
    };
    window.addEventListener("pageshow", reread);
    return () => {
      window.removeEventListener("pageshow", reread);
    };
  }, [rereadOnRestore]);

  // A keyed read marked stale (a write, the live change read) reads again behind the data it shows.
  useEffect(() => {
    const current = keyNow();
    if (hash === undefined || current === undefined) return undefined;
    return watchResource(current, reload);
  }, [hash, reload]);

  /** The unkeyed read in flight. */
  const reading = useRef<AbortController>(undefined);
  // An answer read under a session that ended is taken off the screen, and one still being read is let go. The page another
  // tab signed out reads again at once; the one leaving for sign-in waits, since its read could still be answered under the old session.
  // The ends heard of are counted from the first render, which may have taken a kept answer before this listens.
  const [endsAtMount] = useState(sessionEnds);
  const endsHeard = useRef(endsAtMount);
  useEffect(
    () =>
      onSessionEnd((readAgain) => {
        endsHeard.current = sessionEnds();
        // Now, not at the next render: an answer landing before it would be shown. A keyed read's load went with the cache.
        reading.current?.abort();
        setSettled(undefined);
        setSeen((current) => ({ ...current, run: current.run + 1, answered: false, stopped: !readAgain }));
      }, endsHeard.current),
    [],
  );
  useEffect(() => onReadAgain(() => setSeen((current) => (current.stopped ? { ...current, run: current.run + 1, stopped: false } : current))), []);

  // A read that failed behind the data shown is read again after a backoff: a keyed one by every reader of the key, as one load.
  const retry = settled?.run === run ? settled.retry : undefined;
  useEffect(() => {
    if (retry === undefined) return undefined;
    let waited = false;
    return pollWhenVisible(
      () => {
        if (waited) {
          if (hash === undefined) reload();
          else invalidateResources((held) => resourceHash(held) === hash);
          return Promise.resolve({ ok: true });
        }
        // The poll reads as it starts; the run that failed stands for that read, so its first act is the wait after it.
        waited = true;
        return Promise.resolve(retry.retryAfterMs === undefined ? { ok: false } : { ok: false, retryAfterMs: retry.retryAfterMs });
      },
      { intervalMs: Math.min(RETRY_MS * 2 ** (retry.failures - 1), MAX_RETRY_MS), maxBackoffMs: MAX_RETRY_MS, random: () => retry.roll },
    );
  }, [retry, hash, reload]);

  // `seen` is a new object exactly when the run changes, so this runs once per run, with the deps it reads for.
  useEffect(() => {
    if (seen.stopped) return undefined;
    const asked = { run: seen.run, ask: seen.ask, hash: seen.hash };
    const current = keyNow();
    if (current !== undefined) {
      // The answer must still be fresh: a write or the live change read may have marked it stale since the render.
      if (seen.answered && peekResource(resourceHash(current))?.fresh === true) return undefined;
      let left = false;
      const joined = readResource(current, keeping((signal) => load(signal)), passes);
      joined.answer.then(
        (value) => {
          if (left) return;
          const { data, booted: fromBoot } = value as Kept;
          setSettled({ ...asked, state: "ready", data: data as T, error: undefined, booted: fromBoot });
        },
        (thrown: unknown) => {
          if (left || thrown instanceof SignInRedirect) return;
          setSettled((held) => failed(held, asked, thrown));
        },
      );
      return () => {
        left = true;
        joined.leave();
      };
    }
    const controller = new AbortController();
    reading.current = controller;
    load(controller.signal).then(
      (data) => {
        if (controller.signal.aborted) return;
        setSettled({ ...asked, state: "ready", data, error: undefined, booted: isBootData(data) || isBootData(controller.signal) });
      },
      (thrown: unknown) => {
        if (controller.signal.aborted || thrown instanceof SignInRedirect) return;
        setSettled((held) => failed(held, asked, thrown));
      },
    );
    return () => {
      controller.abort();
    };
  }, [seen]);

  // The current run's outcome, else the last ready data while the current run reads behind it.
  const refreshing = settled !== undefined && settled.run !== run && settled.state === "ready";
  if (settled === undefined || (settled.run !== run && !refreshing)) return { ...LOADING, reload, refreshing: false, answers: undefined, answersAsk: false };
  const { run: _settledRun, booted: _booted, hash: _hash, retry: _retry, restored: _restored, ask: answers, ...current } = settled;
  return { ...current, reload, refreshing, answers, answersAsk: sameDeps(answers, seen.ask) };
}
