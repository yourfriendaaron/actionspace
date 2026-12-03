/**
 * The page's side of the web session's refresh (`IDN-09` 9b, `JWT-16`): wraps
 * the `fetch` an app's API client calls, so a burst of concurrent calls made
 * while the session's refresh is due redeems the refresh token once.
 * `browserApiClient` (`api.ts`) wraps the page's `fetch` with it; a client of
 * the app's own wraps its `fetch` with `gateSessionFetch` the same way. It
 * calls only the client it wraps, and a call held behind another keeps its
 * own signal and waits at most `LEADER_WAIT_MS` (`DSN-20`).
 *
 * Each host copy refreshes a due session on its own, and the kernel mints at
 * most `REFRESH_OVERLAP.successors` more for one refresh token inside its
 * overlap window, then ends the sign-in. On a serverless host every
 * concurrent request can land on its own copy, so a page that fans out more
 * calls than that while the session is due would sign its person out.
 *
 * Every answer `createWebSession` gives a live session carries
 * `x-session-due-in`, the seconds until its refresh is due. Once that time
 * has passed, one call goes alone and the rest wait until it answers,
 * whatever it answers, or until `LEADER_WAIT_MS` after it went; its answer
 * carries the refreshed session's cookie and the next due time, and the
 * waiting calls then go together. Before any answer has said, calls are not
 * gated: the document load that started the page refreshed a due session.
 * Calls released by the bound go ungated until an answer says again. An
 * answer of the app's own without the header (no live session) stops the
 * gating until one carries it. A call to another origin (an upload to object
 * storage) carries no session: it is neither gated nor read.
 */

import { ownOrigin } from "../live/deadline.js";

/** The header `createWebSession` sets on a live session's answers. */
export const SESSION_DUE_HEADER = "x-session-due-in";

/**
 * How long a call waits on the one that went alone. Well inside the kernel's
 * overlap window (`REFRESH_OVERLAP.seconds`), so a call released by it while
 * that call is still held redeems the old token as a successor, not a reuse.
 */
export const LEADER_WAIT_MS = 4_000;

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface GateOptions {
  /** The clock the due time is read against. */
  now?: () => number;
  /** The page's origin; a call to any other is not gated. */
  origin?: string | undefined;
  /** How long a call waits on the one that went alone. */
  waitMs?: number;
}

/** Resolves `true` once `gate` settles, `false` if `signal` aborts first. */
function waitOn(gate: Promise<void>, signal: AbortSignal | null | undefined): Promise<boolean> {
  if (signal == null) return gate.then(() => true);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const abort = (): void => resolve(false);
    signal.addEventListener("abort", abort, { once: true });
    void gate.then(() => {
      signal.removeEventListener("abort", abort);
      resolve(true);
    });
  });
}

export function gateSessionFetch(send: Fetch, options: GateOptions = {}): Fetch {
  const now = options.now ?? (() => Date.now());
  const origin = "origin" in options ? options.origin : (globalThis as { location?: { origin?: string } }).location?.origin;
  const waitMs = options.waitMs ?? LEADER_WAIT_MS;
  /** When the session's refresh is due; `undefined` while no answer has said, not gated. */
  let dueAt: number | undefined;
  /** Settles when the call going alone answers, or `waitMs` after it went. */
  let gate: Promise<void> | undefined;

  const learn = (response: Response): void => {
    const header = response.headers.get(SESSION_DUE_HEADER);
    const seconds = header === null ? Number.NaN : Number(header);
    dueAt = Number.isFinite(seconds) && seconds >= 0 ? now() + seconds * 1000 : Number.POSITIVE_INFINITY;
  };

  const lead = (input: string | URL | Request, init: RequestInit | undefined): Promise<Response> => {
    const answer = send(input, init).then((response) => {
      learn(response);
      return response;
    });
    const released = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        dueAt = undefined;
        resolve();
      }, waitMs);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      answer.then(done, done);
    });
    gate = released;
    void released.then(() => {
      if (gate === released) gate = undefined;
    });
    return answer;
  };

  return async (input, init) => {
    if (!ownOrigin(input, origin)) return send(input, init);
    while (gate !== undefined) {
      if (!(await waitOn(gate, init?.signal))) return send(input, init);
    }
    if (dueAt !== undefined && now() >= dueAt) return lead(input, init);
    const response = await send(input, init);
    learn(response);
    return response;
  };
}
