/**
 * A display's entry into an app (`IDN-09` 9a, RFC 8628): the device-code
 * enrollment, the session the app backend holds, and the read token it mints
 * on the screen's behalf. React-free and port-injected, so the screen's
 * backend supplies the sealed cookie and the platform supplies `fetch`.
 *
 * - Every kernel call goes through `fetchWithDeadline` (`ARCH-21b`): a
 *   kernel that stalls fails the call inside `timeoutMs`, and no call is
 *   retried, because a repeated redemption would end the family.
 * - The app backend authenticates as its confidential client. The device code
 *   and the display's refresh token live only in the value the `SessionPort`
 *   seals; nothing this module returns carries either.
 * - The device poll answers `authorization_pending` and `slow_down` while the
 *   code is unbound, and the first token answer consumes it. The sealed state
 *   carries the next permitted poll, set from the interval at enrollment and
 *   after every poll, so a caller that asks more often than the kernel's floor
 *   still sends one redemption per interval. `slow_down` adds five seconds.
 * - The refresh token rotates on every redemption, and the app writes the
 *   minted one back into the sealed session before returning.
 * - A display access token stays in process memory until shortly before its
 *   `exp`, keyed on the refresh token it was minted for and refreshed
 *   single-flight, because a second concurrent redemption would end the family
 *   (`AUTHZ-08`, `JWT-16`). The cache owns its keys: an eviction or a delete
 *   drops the key with the entry, so no key outlives the cache's bound.
 * - A token a redemption retired is shared, new seal included, only with the
 *   callers that joined that redemption. For ten seconds after it retires a
 *   caller still holding the retired token is served the current access token
 *   when that is still live, and no token at all when it is not, without
 *   reaching the kernel and without writing a cookie. The grace is decided by
 *   the retirement alone, never by the access token's lifetime. After it the
 *   retired token is replay and reaches the kernel, whose reuse detection ends
 *   the family.
 * - `invalid_grant` ends the session: the sealed value is cleared and the next
 *   call answers a fresh enrollment (`not_enrolled` when it passes
 *   `enroll: false`), never a retry of the ended family.
 *   `invalid_client` is a configuration failure: the screen is answered
 *   `unavailable` instead of starting another enrollment.
 * - Every fallback is logged as `display_entry_failed` with a fixed reason
 *   (`OBS-06`); the unreadable-seal decode is the rule's sentinel exception.
 *
 * SECURITY: no code, token or secret is logged (`SEC-05`), put in a URL, or
 * returned in a response body. The refresh token crosses only the sealed
 * session and the token endpoint's form body.
 */

import { DEFAULT_KERNEL_FETCH_TIMEOUT_MS } from "./audit-client.js";
import { fetchWithDeadline } from "./fetch-with-deadline.js";
import type { Logger } from "./ports.js";

/** The app's sealed session: the only place a device code or refresh token is kept. */
export interface SessionPort {
  /** The sealed value, or `undefined` when the app holds none. */
  get(): string | undefined | Promise<string | undefined>;
  set(value: string): void | Promise<void>;
  clear(): void | Promise<void>;
}

/** The request surface this module calls; `fetch` in the app's backend. */
export type DisplayFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The access token a display's app backend uses for its own calls to the kernel. */
export interface DisplayAccess {
  accessToken: string;
  /** Epoch milliseconds after which the token is not used again. */
  expiresAt: number;
}

/** What an enrollment shows the screen: the user code, and where a person enters it. */
export interface DisplayEnrollment {
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

/** The display session's state, as the screen renders it. */
export type DisplaySessionState =
  | { state: "enrolled" }
  | { state: "pending"; enrollment: DisplayEnrollment }
  | { state: "unavailable" }
  /** No session, and the call was told not to start one (a `GET`, `API-06`). */
  | { state: "not_enrolled" };

export interface DisplayEntryOptions {
  /** The kernel's issuer, with no trailing slash. */
  kernel: string;
  /** The app's registered confidential client (`IDN-09` 9a). */
  clientId: string;
  /** SECRET. The client's secret, read only for the token endpoint's form body. */
  clientSecret: () => string;
  /** The app's sealed session. */
  session: SessionPort;
  /** The token cache the app's requests share; one process-wide cache when absent. */
  cache?: DisplayTokenCache;
  /** The client `fetchWithDeadline` sends through; `fetch` where none is given. */
  fetch?: DisplayFetch;
  /** One kernel call's deadline, from sending to the last body byte; default 10 s (`ARCH-21b`). */
  timeoutMs?: number;
  /** Epoch milliseconds; `Date.now` where none is given. */
  now?: () => number;
  /**
   * Writes one fixed line before each fallback and `outbound_call_failed` for
   * each failed kernel call (`ARCH-21b`); it never receives a code or token.
   */
  logger: Logger;
}

/** One refresh token's minted access token, and the sealed session the mint rotated to. */
export interface CachedDisplayAccess extends DisplayAccess {
  /** The sealed value the redemption produced, written when a concurrent caller still holds the old one. */
  sealed?: string;
  /** When the redemption that retired this token settled; absent while the token is the session's current one. */
  retiredAt?: number;
}

/** How long a caller still holding a retired token is served the current access token alone. */
export const RETIRED_REFRESH_GRACE_MS = 10_000;

/** The closed set of reasons a display fallback logs (`OBS-06`, `OBS-09`). */
export const DISPLAY_ENTRY_FAILURE_REASONS = [
  "no_token",
  "no_secret",
  "no_response_body",
  "request_failed",
  "refused",
  "invalid_client",
  "invalid_grant",
  "revoke_failed",
] as const;

export type DisplayEntryFailureReason = (typeof DISPLAY_ENTRY_FAILURE_REASONS)[number];

/** The process's in-memory access-token cache (`AUTHZ-08`). Never persisted. */
export interface DisplayTokenCache {
  get(key: string): CachedDisplayAccess | undefined;
  set(key: string, value: CachedDisplayAccess): void;
  delete(key: string): void;
  /** The keys the cache holds, oldest first; never more than its bound. */
  keys(): Iterable<string>;
}

/**
 * The redemptions running against each cache. Two request handlers share a
 * cache, so they must also join one redemption of the same refresh token
 * (`JWT-16`); a cache held by only one entry keeps its redemptions to itself.
 */
const runningRedemptions = new WeakMap<DisplayTokenCache, Map<string, Promise<CachedDisplayAccess>>>();

function redemptionsOf(cache: DisplayTokenCache): Map<string, Promise<CachedDisplayAccess>> {
  const running = runningRedemptions.get(cache);
  if (running !== undefined) return running;
  const created = new Map<string, Promise<CachedDisplayAccess>>();
  runningRedemptions.set(cache, created);
  return created;
}

/** The cache one app backend shares across its requests; bounded, so a long uptime keeps no token forever. */
export function createDisplayTokenCache(limit = 512): DisplayTokenCache {
  const entries = new Map<string, CachedDisplayAccess>();
  const bounded = Number.isSafeInteger(limit) && limit > 0 ? limit : 512;
  return {
    get: (key) => entries.get(key),
    set(key, value) {
      entries.delete(key);
      entries.set(key, value);
      while (entries.size > bounded) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    delete: (key) => {
      entries.delete(key);
    },
    keys: () => entries.keys(),
  };
}

/** The process-wide cache an app's request handlers share unless they pass their own. */
export const sharedDisplayTokenCache = createDisplayTokenCache();

/** Drops every cached token, so a test or a key rotation starts clean. */
export function resetDisplayTokenCache(): void {
  for (const key of [...sharedDisplayTokenCache.keys()]) sharedDisplayTokenCache.delete(key);
}

/** The stored session, as the sealed value carries it. */
interface StoredSession {
  v: 1;
  deviceCode?: string;
  userCode?: string;
  verificationUri?: string;
  expiresAt?: number;
  intervalMs?: number;
  /** Epoch milliseconds before which the device code is not polled again. */
  nextPollAt?: number;
  /** The last poll refused the client; between polls the screen stays unavailable. */
  refused?: true;
  refreshToken?: string;
}

interface TokenAnswer {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
}

/** The stable error code a token endpoint's refusal names (`ERR-03`). */
interface TokenRefusal {
  status: number;
  code?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The fixed name each kernel endpoint logs under, never its address (`OBS-09`). */
const KERNEL_TARGETS = {
  "/device_authorization": "kernel_device_authorization",
  "/token": "kernel_token",
  "/revoke": "kernel_revoke",
} as const;

type KernelPath = keyof typeof KERNEL_TARGETS;

function kernelUrl(base: string, path: KernelPath): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

/**
 * One display's entry. The app creates it per request over that request's
 * sealed session; the token cache and the network make a redemption shared.
 */
export interface DisplayEntry {
  /**
   * The state the screen renders; a pending code is started where none exists,
   * unless `enroll` is false, when it answers `not_enrolled` instead. A `GET`
   * passes `enroll: false` (`API-06`).
   */
  session(options?: { enroll?: boolean }): Promise<DisplaySessionState>;
  /** A token for the app's own calls to the kernel, or `undefined` while the screen has none. */
  accessToken(): Promise<DisplayAccess | undefined>;
  /** Ends the session: revokes the family where a token is held, then clears the seal. */
  signOut(): Promise<void>;
}

export function createDisplayEntry(options: DisplayEntryOptions): DisplayEntry {
  const root = options.kernel.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_KERNEL_FETCH_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const cache = options.cache ?? sharedDisplayTokenCache;
  const inFlight = redemptionsOf(cache);
  const logger = options.logger;

  /** One fixed line before a fallback (`OBS-06`): a reason, never a code or token. */
  function fail(reason: DisplayEntryFailureReason): void {
    logger.internal("display_entry_failed", { reason });
  }

  function remember(key: string, value: CachedDisplayAccess): void {
    cache.set(key, value);
  }

  function forget(key: string): void {
    cache.delete(key);
  }

  /** The client's secret, or `undefined` after logging that the app holds none. */
  function clientSecret(): string | undefined {
    const secret = options.clientSecret();
    if (secret === "") {
      fail("no_secret");
      return undefined;
    }
    return secret;
  }

  async function read(): Promise<StoredSession | undefined> {
    try {
      const sealed = await options.session.get();
      if (sealed === undefined || sealed === "") return undefined;
      const parsed: unknown = JSON.parse(sealed);
      if (!isRecord(parsed) || parsed["v"] !== 1) return undefined;
      return parsed as unknown as StoredSession;
    } catch (error) {
      // A tampered or undecryptable seal is no session; the decode's sentinel is the fallback (OBS-06).
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  async function write(state: StoredSession): Promise<string> {
    const sealed = JSON.stringify(state);
    await options.session.set(sealed);
    return sealed;
  }

  async function clear(): Promise<void> {
    await options.session.clear();
  }

  /**
   * One form POST to the kernel inside `timeoutMs`, never retried: a repeated
   * redemption is refresh-token reuse, which ends the family (`JWT-16`), and
   * a repeated device authorization mints a second code.
   */
  async function postForm(path: KernelPath, form: Record<string, string>): Promise<Response> {
    return fetchWithDeadline(kernelUrl(root, path), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
      deadlineMs: timeoutMs,
      retry: false,
      target: KERNEL_TARGETS[path],
      logger,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  }

  async function refusalOf(response: Response): Promise<TokenRefusal> {
    let code: string | undefined;
    try {
      const body: unknown = await response.json();
      if (isRecord(body)) code = text(body["error"]);
      // eslint-disable-next-line actionspace/no-empty-catch -- a refusal body that is not JSON is still a refusal; its status is the refusal
    } catch {
      // A refusal body that is not JSON is still a refusal.
    }
    return { status: response.status, ...(code === undefined ? {} : { code }) };
  }

  function intervalMsOf(state: StoredSession): number {
    return Math.max(1000, state.intervalMs ?? 5000);
  }

  /** The state after a poll that answered no tokens: its next permitted poll, and no refusal residue. */
  function pollAgainAt(state: StoredSession, at: number): StoredSession {
    const next: StoredSession = { ...state, nextPollAt: at };
    delete next.refused;
    return next;
  }

  function pendingOf(state: StoredSession): DisplaySessionState {
    return {
      state: "pending",
      enrollment: {
        userCode: state.userCode ?? "",
        verificationUri: state.verificationUri ?? "",
        expiresIn: state.expiresAt === undefined ? 0 : Math.max(0, Math.round((state.expiresAt - now()) / 1000)),
        interval: Math.max(1, Math.round(intervalMsOf(state) / 1000)),
      },
    };
  }

  async function enroll(): Promise<DisplayEnrollment> {
    const response = await postForm("/device_authorization", { client_id: options.clientId });
    if (!response.ok) {
      await refusalOf(response);
      throw new Error("the kernel refused the device authorization");
    }
    const body: unknown = await response.json();
    if (!isRecord(body)) throw new Error("the kernel's device authorization is not an object");
    const deviceCode = text(body["device_code"]);
    const userCode = text(body["user_code"]);
    const verificationUri = text(body["verification_uri"]);
    const expiresIn = integer(body["expires_in"]) ?? 600;
    const interval = integer(body["interval"]) ?? 5;
    if (deviceCode === undefined || userCode === undefined || verificationUri === undefined) {
      throw new Error("the kernel's device authorization omitted a code");
    }
    const intervalMs = Math.max(1000, interval * 1000);
    await write({
      v: 1,
      deviceCode,
      userCode,
      verificationUri,
      expiresAt: now() + expiresIn * 1000,
      intervalMs,
      nextPollAt: now() + intervalMs,
    });
    return {
      userCode,
      verificationUri,
      expiresIn,
      interval: Math.max(1, Math.round(interval)),
    };
  }

  function tokenAnswer(body: unknown): TokenAnswer | undefined {
    if (!isRecord(body)) return undefined;
    const accessToken = text(body["access_token"]);
    const expiresIn = integer(body["expires_in"]);
    if (accessToken === undefined || expiresIn === undefined) return undefined;
    const refreshToken = text(body["refresh_token"]);
    return {
      accessToken,
      expiresIn,
      ...(refreshToken === undefined ? {} : { refreshToken }),
    };
  }

  /** The device-code grant; `undefined` means the code is still pending or the kernel is unreachable. */
  async function pollDevice(state: StoredSession, mayEnroll: boolean): Promise<DisplaySessionState | undefined> {
    if (state.deviceCode === undefined || state.userCode === undefined) return undefined;
    const secret = clientSecret();
    if (secret === undefined) return undefined;
    const intervalMs = intervalMsOf(state);
    const response = await postForm("/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: options.clientId,
      client_secret: secret,
      device_code: state.deviceCode,
    });
    if (response.ok) {
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        fail("no_response_body");
        await clear();
        return { state: "unavailable" };
      }
      const answer = tokenAnswer(body);
      if (answer === undefined || answer.refreshToken === undefined) {
        fail("no_response_body");
        await clear();
        return { state: "unavailable" };
      }
      const next: StoredSession = { v: 1, refreshToken: answer.refreshToken };
      const sealed = await write(next);
      remember(answer.refreshToken, {
        accessToken: answer.accessToken,
        expiresAt: now() + answer.expiresIn * 1000 - Math.min(5_000, Math.max(500, Math.floor((answer.expiresIn * 1000) / 5))),
        sealed,
      });
      return { state: "enrolled" };
    }
    const refusal = await refusalOf(response);
    if (refusal.code === "authorization_pending") {
      await write(pollAgainAt(state, now() + intervalMs));
      return undefined;
    }
    if (refusal.code === "slow_down") {
      const slowed = intervalMs + 5_000;
      await write({ ...pollAgainAt(state, now() + slowed), intervalMs: slowed });
      return undefined;
    }
    if (refusal.code === "expired_token" || refusal.code === "invalid_grant") {
      await clear();
      return mayEnroll ? { state: "pending", enrollment: await enroll() } : { state: "not_enrolled" };
    }
    if (refusal.code === "invalid_client") {
      fail("invalid_client");
      await write({ ...pollAgainAt(state, now() + intervalMs), refused: true });
      return { state: "unavailable" };
    }
    fail("refused");
    await write(pollAgainAt(state, now() + intervalMs));
    return undefined;
  }

  async function refresh(state: StoredSession): Promise<CachedDisplayAccess | undefined> {
    const token = state.refreshToken;
    if (token === undefined) {
      fail("no_token");
      return undefined;
    }
    // A caller that reaches a redemption already running joined it, so it shares
    // its result, the new seal included (`JWT-16`).
    const running = inFlight.get(token);
    if (running !== undefined) {
      const answer = await running;
      if (answer.sealed !== undefined) await options.session.set(answer.sealed);
      return answer;
    }
    const cached = cache.get(token);
    if (cached !== undefined) {
      if (cached.sealed === undefined || cached.retiredAt === undefined) {
        // The session's current token: its access token needs no new seal.
        if (cached.expiresAt > now()) return cached;
      } else if (now() - cached.retiredAt < RETIRED_REFRESH_GRACE_MS) {
        // The session still holds a token a redemption retired. The grace is
        // decided by when it retired, never by the access token's lifetime: a
        // short-lived access token must not turn a racing request into replay.
        return cached.expiresAt > now()
          ? { accessToken: cached.accessToken, expiresAt: cached.expiresAt }
          : undefined;
      } else {
        // Past the grace, presenting the retired token is replay: it goes to the
        // kernel, whose reuse detection ends the family (`JWT-16`).
        forget(token);
      }
    }
    const secret = clientSecret();
    if (secret === undefined) return undefined;
    const pending = (async (): Promise<CachedDisplayAccess> => {
      let response: Response;
      try {
        response = await postForm("/token", {
          grant_type: "refresh_token",
          client_id: options.clientId,
          client_secret: secret,
          refresh_token: token,
        });
      } catch (error) {
        fail("request_failed");
        throw error;
      }
      if (!response.ok) {
        const refusal = await refusalOf(response);
        if (refusal.code === "invalid_grant") {
          fail("invalid_grant");
          await clear();
        } else {
          fail("refused");
        }
        throw new Error("the display's token was not refreshed");
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        fail("no_response_body");
        await clear();
        throw new Error("the display's token answer was not JSON");
      }
      const answer = tokenAnswer(body);
      if (answer === undefined || answer.refreshToken === undefined) {
        fail("no_response_body");
        await clear();
        throw new Error("the display's token answer omitted its refresh token");
      }
      const next: StoredSession = { v: 1, refreshToken: answer.refreshToken };
      const sealed = await write(next);
      const minted: CachedDisplayAccess = {
        accessToken: answer.accessToken,
        // A token is not used up to its last instant (`AUTHZ-08`): a request that
        // starts just before `exp` must not be verified just after it.
        expiresAt: now() + answer.expiresIn * 1000 - Math.min(5_000, Math.max(500, Math.floor((answer.expiresIn * 1000) / 5))),
        sealed,
        retiredAt: now(),
      };
      remember(token, minted);
      remember(answer.refreshToken, {
        accessToken: minted.accessToken,
        expiresAt: minted.expiresAt,
      });
      return minted;
    })();
    inFlight.set(token, pending);
    try {
      return await pending;
    } finally {
      inFlight.delete(token);
    }
  }

  async function accessToken(): Promise<DisplayAccess | undefined> {
    const state = await read();
    if (state?.refreshToken === undefined) {
      fail("no_token");
      return undefined;
    }
    try {
      const access = await refresh(state);
      if (access === undefined) return undefined;
      // Only the two public fields cross this boundary; the seal is written to the
      // session port and never returned (`IDN-09` 9a, `SEC-05`).
      return { accessToken: access.accessToken, expiresAt: access.expiresAt };
    } catch {
      // refresh logged its fixed reason before throwing (OBS-06).
      return undefined;
    }
  }

  async function session(options: { enroll?: boolean } = {}): Promise<DisplaySessionState> {
    const mayEnroll = options.enroll !== false;
    const start = async (): Promise<DisplaySessionState> =>
      mayEnroll ? { state: "pending", enrollment: await enroll() } : { state: "not_enrolled" };
    const state = await read();
    if (state === undefined) return start();
    if (state.refreshToken !== undefined) {
      const access = await accessToken();
      if (access !== undefined) return { state: "enrolled" };
      const cleared = await read();
      if (cleared?.refreshToken === undefined) return start();
      return { state: "unavailable" };
    }
    if (state.deviceCode !== undefined) {
      if (state.nextPollAt !== undefined && now() < state.nextPollAt) {
        return state.refused === true ? { state: "unavailable" } : pendingOf(state);
      }
      const answer = await pollDevice(state, mayEnroll);
      if (answer !== undefined) return answer;
      return pendingOf((await read()) ?? state);
    }
    await clear();
    return start();
  }

  async function signOut(): Promise<void> {
    const state = await read();
    if (state?.refreshToken !== undefined) {
      const secret = clientSecret();
      if (secret !== undefined) {
        try {
          const response = await postForm("/revoke", {
            token: state.refreshToken,
            client_id: options.clientId,
            client_secret: secret,
          });
          if (!response.ok) fail("revoke_failed");
        } catch (error) {
          // The local seal is cleared either way; the kernel logs a refused revoke too.
          fail("revoke_failed");
          if (!(error instanceof Error)) throw error;
        }
      }
      forget(state.refreshToken);
    }
    await clear();
  }

  return { session, accessToken, signOut };
}
