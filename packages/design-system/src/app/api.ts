/**
 * The client's one door to the app's REST surface (`/v1/...`), signed in as
 * the person at the browser.
 *
 * - **The session.** Every call is a same-origin `fetch` carrying the
 *   session cookie the sign-in kit set (`IDN-09` 9b); the server refreshes
 *   the kernel token behind it, so the page holds no token. A same-origin
 *   `fetch` sends `Origin` on every unsafe method, which the kit's same-origin
 *   check reads (`SEC-17`).
 * - **A 401 from the API** means the session is over: the browser goes to
 *   `/auth/login` with the current path and query as `return_to`, and the
 *   call rejects with `SignInRedirect`, which a screen renders as still
 *   loading.
 * - **Idempotency.** A POST carries a minted idempotency key. A key makes a
 *   repeated call run once only where the capability declares
 *   `idempotency: "key"` (`API-13`), and only
 *   when the repeat carries the same key: the client mints a new key for
 *   each call, so a caller that repeats a call after a lost answer passes the
 *   first call's `idempotencyKey`.
 * - **Failures** arrive as RFC 9457 problem JSON (`ERR-03`) and become an
 *   `ApiError` carrying the code, the problem's `extensions` (`ERR-13`) and
 *   the `x-correlation-id` the error state shows (`DSN-09`). The problem's
 *   `detail` is written for a developer or a model and is not kept: a screen
 *   shows a sentence for the code (`ErrorState`, with the app's own codes
 *   through `AppStatesProvider`; `DSN-15`). A request that never got an answer is
 *   `ApiError` with status 0 and no correlation id.
 * - **Deadline.** Each call runs under the live client's deadline
 *   (`live/deadline.ts`), joined to the caller's signal: every wait (the
 *   answer, then each chunk of its body) gives up after
 *   `REQUEST_DEADLINE_MS`, so one stalled request never leaves a screen
 *   loading forever and a superseded read is aborted (`DSN-20`). A file sent
 *   to the storage link a call handed out (`upload`) waits up to
 *   `UPLOAD_DEADLINE_MS` for storage's answer: `fetch` reports no upload
 *   progress, so the whole send is that one wait.
 * - **An answer that cannot be read**, its body cut off or its 2xx body not
 *   JSON, is an `ApiError` too: a cut body is unanswered (status 0), and a
 *   body that does not parse is `bad_gateway_upstream` with the status.
 * - **Refresh.** The page's client (`browserApiClient`) sends its calls
 *   through the session gate (`session-gate.ts`): while the session's refresh is due, one call goes
 *   alone and the rest wait for it, each at most `LEADER_WAIT_MS` and never
 *   past its own signal, so a screen's burst across the web function's
 *   copies redeems the refresh token once.
 * - **Shared reads.** A write that succeeds (any method but `GET`, answered
 *   2xx, and an `upload` storage took) marks the keyed `useResource` reads it
 *   names in `invalidates` stale, every key where it names none, and the
 *   screens reading them read again (`live/resources.ts`). A 401 ends the
 *   session's reads before the browser leaves for sign-in: every kept answer
 *   is dropped, here and in every other tab of the origin.
 * - **Boot data.** The page's client answers a `GET` whose URL (path and
 *   query as written here) the page's boot data holds from it, once and while
 *   it is fresh (`boot-data.ts`), with no request; any other read goes to the
 *   network.
 */

import { pageFetch, withDeadline, type LiveFetch } from "../live/deadline.js";
import { endSession, invalidateResourcePrefixes, resourceHash } from "../live/resources.js";
import { peekBootData, spendBootData } from "./boot-data.js";
import { page } from "./page.js";
import { gateSessionFetch } from "./session-gate.js";
import { SignInRedirect } from "./sign-in-redirect.js";

/** How long one request may take before it is abandoned. */
export const REQUEST_DEADLINE_MS = 30_000;

/** How long one file may take to reach a storage link before it is abandoned. */
export const UPLOAD_DEADLINE_MS = 120_000;

const SIGN_IN_PATH = "/auth/login";

/** A field-level validation failure inside a problem response. */
export interface ProblemFieldError {
  path?: string;
  message?: string;
  [key: string]: unknown;
}

/** A failed call, from the problem JSON and the response headers. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  /** The HTTP status; 0 when no response arrived. */
  readonly status: number;
  /** The `ERR-03` code, such as `not_found` or `forbidden`. */
  readonly code: string;
  readonly title: string;
  /** The request's `x-correlation-id`; `null` when no server answered. */
  readonly correlationId: string | null;
  readonly errors: readonly ProblemFieldError[] | undefined;
  /** `ERR-13`: the problem's named identifiers, such as the `reason` of a `conflict` on a key in flight; `undefined` when it has none. */
  readonly extensions: Readonly<Record<string, string>> | undefined;
  /** Seconds from `Retry-After`, on any failure that carries it. */
  readonly retryAfterSeconds: number | undefined;

  constructor(init: {
    status: number;
    code: string;
    title: string;
    correlationId: string | null;
    errors?: readonly ProblemFieldError[] | undefined;
    extensions?: Readonly<Record<string, string>> | undefined;
    retryAfterSeconds?: number | undefined;
  }) {
    super(init.title);
    this.status = init.status;
    this.code = init.code;
    this.title = init.title;
    this.correlationId = init.correlationId;
    this.errors = init.errors;
    this.extensions = init.extensions;
    this.retryAfterSeconds = init.retryAfterSeconds;
  }
}

export { SignInRedirect };

/**
 * What a screen shows for whatever a call threw: the `ApiError` itself,
 * `null` for a `SignInRedirect` (the browser is leaving, so the screen stays
 * as it is), and any other value as a plain error with no correlation id.
 */
export function failureOf(thrown: unknown): ApiError | null {
  if (thrown instanceof SignInRedirect) return null;
  if (thrown instanceof ApiError) return thrown;
  return new ApiError({ status: 0, code: "internal_error", title: "Something went wrong on this page.", correlationId: null });
}

/** The parts of `window.location` the client reads and drives. */
export interface ApiLocation {
  readonly pathname: string;
  readonly search: string;
  assign(url: string): void;
}

/** What the client runs on; the browser's own by default, a stub in tests. */
export interface ApiClientDeps {
  fetch: typeof fetch;
  location: ApiLocation;
  now: () => number;
  randomUUID: () => string;
  /** Answers a `GET` may take instead of the network: the page's boot data for `browserApiClient`; none where absent. */
  bootData?: BootDataSource;
}

/**
 * Where a client's first `GET`s may be answered from. `peek` gives the answer
 * held for a URL while it is fresh, and may drop answers that are not;
 * `spend` claims it for the read under `signal` and is true only for the one
 * read that claims it, so two reads that peek together share no answer.
 */
export interface BootDataSource {
  peek(url: string): object | undefined;
  spend(url: string, answer: object, signal: AbortSignal | undefined): boolean;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** The methods whose body the server never reads (`readBody` takes none for them): their input goes in `query`. */
export type BodilessMethod = "GET" | "DELETE";

export interface RequestOptions {
  /** A JSON-serialisable body. */
  body?: unknown;
  /** Overrides the minted `idempotency-key` on a POST. */
  idempotencyKey?: string;
  /** Query parameters; `undefined` values are left out, and a list repeats its key once per value. */
  query?: Record<string, string | number | boolean | readonly string[] | undefined>;
  signal?: AbortSignal;
  /**
   * The `useResource` keys a write makes stale once it succeeds, as key
   * prefixes (`[["billing.invoices"]]` marks every key that starts with
   * it); every key where absent, none for `[]`. A `GET` marks none.
   */
  invalidates?: readonly (readonly unknown[])[];
}

export interface ApiClient {
  /**
   * One call to `/v1/...`; resolves to the parsed JSON, or `undefined` on `204`.
   * A `GET` or `DELETE` takes no body, by type and at runtime: the server reads
   * none for them, so its input goes in `query`.
   */
  request<T>(method: BodilessMethod, path: string, options?: Omit<RequestOptions, "body" | "idempotencyKey">): Promise<T>;
  request<T>(method: Exclude<HttpMethod, BodilessMethod>, path: string, options?: RequestOptions): Promise<T>;
  get<T>(path: string, options?: Omit<RequestOptions, "body" | "idempotencyKey">): Promise<T>;
  post<T>(path: string, body?: unknown, options?: Omit<RequestOptions, "body">): Promise<T>;
  put<T>(path: string, body?: unknown, options?: Omit<RequestOptions, "body">): Promise<T>;
  patch<T>(path: string, body?: unknown, options?: Omit<RequestOptions, "body">): Promise<T>;
  delete<T>(path: string, options?: Omit<RequestOptions, "body" | "idempotencyKey">): Promise<T>;
  /**
   * `PUT`s a file to a storage link a call handed out, with the headers it
   * named; refuses with `ApiError` when storage does not take it. Once storage
   * takes it, it marks stale the keys `invalidates` names, as a write does.
   */
  upload(url: string, headers: Record<string, string>, body: Blob, options?: Pick<RequestOptions, "invalidates">): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((each) => typeof each === "string");
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Seconds from a `Retry-After` header in either of its forms. */
function retryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, (at - now) / 1000);
}

/** The `ApiError` for a non-2xx response, read from its problem JSON when it has one. */
async function problemFrom(response: Response, now: number): Promise<ApiError> {
  const correlationId = optionalString(response.headers.get("x-correlation-id")) ?? null;
  let problem: Record<string, unknown> = {};
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("json")) {
    const parsed: unknown = await response.json().catch(() => undefined);
    if (isRecord(parsed)) problem = parsed;
  }
  const errors = Array.isArray(problem["errors"]) ? problem["errors"].filter(isRecord) : undefined;
  return new ApiError({
    status: response.status,
    code: optionalString(problem["code"]) ?? (response.status >= 500 ? "internal_error" : "bad_request"),
    title: optionalString(problem["title"]) ?? (response.statusText || "Request failed"),
    correlationId,
    errors,
    extensions: isStringRecord(problem["extensions"]) ? problem["extensions"] : undefined,
    retryAfterSeconds: retryAfter(response.headers.get("retry-after"), now),
  });
}

/** The `ApiError` for a call that got no response: offline, aborted or past its deadline. */
function unanswered(cause: unknown): ApiError {
  const timedOut = cause instanceof DOMException && cause.name === "TimeoutError";
  return new ApiError({
    status: 0,
    code: timedOut ? "gateway_timeout_upstream" : "service_unavailable",
    title: timedOut ? "The server took too long to answer." : "The server could not be reached.",
    correlationId: null,
  });
}

/**
 * The session kit's sign-out route, which the header's Sign out form posts
 * to. The POST ends the app's session and hands on to the kernel's sign-out:
 * it is a navigation, so the browser shows the kit's signed-out page and
 * follows it to the kernel's `/sign-out`. There the kernel asks for one
 * confirming click before it ends its own session; until that click, a later
 * visit signs straight back in. A fetch would drop the kit's page and never
 * reach the kernel. The kit answers the POST with that page rather than a
 * redirect, so the form stays within the page's `form-action 'self'`. When
 * the POST cannot reach the app, the browser shows its own error page and
 * the app's session stays live.
 */
export const SIGN_OUT_PATH = "/auth/logout";

function urlFor(path: string, query: RequestOptions["query"]): string {
  if (query === undefined) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (typeof value === "object") {
      for (const each of value) params.append(key, each);
    } else {
      params.set(key, String(value));
    }
  }
  const encoded = params.toString();
  if (encoded === "") return path;
  return `${path}${path.includes("?") ? "&" : "?"}${encoded}`;
}

export function createApiClient(deps: ApiClientDeps): ApiClient {
  const send = withDeadline(deps.fetch, { timeoutMs: REQUEST_DEADLINE_MS });
  const sendFile = withDeadline(deps.fetch, { timeoutMs: UPLOAD_DEADLINE_MS });
  const signIn = (): never => {
    // The session is over: no answer read under it stays on this page or another tab's.
    endSession();
    const back = `${deps.location.pathname}${deps.location.search}`;
    deps.location.assign(`${SIGN_IN_PATH}?return_to=${encodeURIComponent(back)}`);
    throw new SignInRedirect("The session has ended; signing in again.");
  };

  const request = async <T>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<T> => {
    if ((method === "GET" || method === "DELETE") && options.body !== undefined) {
      throw new TypeError(`A ${method} takes no body: the server reads none, so send its input in query.`);
    }
    // A prefix that is no JSON value is refused before the write is sent, not after it took.
    for (const prefix of options.invalidates ?? []) resourceHash(prefix);
    const url = urlFor(path, options.query);
    const booted = method === "GET" ? deps.bootData?.peek(url) : undefined;
    if (booted !== undefined) {
      // A turn later, so a superseded read's signal (a StrictMode effect's) has aborted and leaves the answer for the read that replaced it.
      await Promise.resolve();
      if (options.signal?.aborted === true) throw unanswered(options.signal.reason);
      // A read that lost the answer to another, or to a back/forward cache restore, goes to the network.
      if (deps.bootData?.spend(url, booted, options.signal) === true) return booted as T;
    }
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method === "POST") headers["idempotency-key"] = options.idempotencyKey ?? deps.randomUUID();
    let response: Response;
    let text: string;
    try {
      response = await send(url, {
        method,
        headers,
        credentials: "same-origin",
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(body === undefined ? {} : { body }),
      });
      if (response.status === 401) return signIn();
      if (!response.ok) throw await problemFrom(response, deps.now());
      // The write took: what it changed is read again, whether or not its answer can be read.
      if (method !== "GET") invalidateResourcePrefixes(options.invalidates);
      if (response.status === 204) return undefined as T;
      text = await response.text();
    } catch (cause) {
      if (cause instanceof ApiError || cause instanceof SignInRedirect) throw cause;
      throw unanswered(cause);
    }
    if (text === "") return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError({
        status: response.status,
        code: "bad_gateway_upstream",
        title: "The server's answer could not be read.",
        correlationId: optionalString(response.headers.get("x-correlation-id")) ?? null,
      });
    }
  };

  const upload = async (url: string, headers: Record<string, string>, body: Blob, options: Pick<RequestOptions, "invalidates"> = {}): Promise<void> => {
    for (const prefix of options.invalidates ?? []) resourceHash(prefix);
    let response: Response;
    try {
      response = await sendFile(url, { method: "PUT", headers, body });
    } catch (cause) {
      throw unanswered(cause);
    }
    // The answer's body is not read; cancelling it ends its deadline.
    void response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
      throw new ApiError({ status: response.status, code: "bad_gateway_upstream", title: "Storage did not take the file.", correlationId: null });
    }
    // The file took: what shows it is read again.
    invalidateResourcePrefixes(options.invalidates);
  };

  type Read = Omit<RequestOptions, "body" | "idempotencyKey">;
  type Write = Omit<RequestOptions, "body">;
  return {
    request,
    get: <T>(path: string, options?: Read) => request<T>("GET", path, options),
    post: <T>(path: string, body?: unknown, options?: Write) => request<T>("POST", path, { ...options, body }),
    put: <T>(path: string, body?: unknown, options?: Write) => request<T>("PUT", path, { ...options, body }),
    patch: <T>(path: string, body?: unknown, options?: Write) => request<T>("PATCH", path, { ...options, body }),
    delete: <T>(path: string, options?: Read) => request<T>("DELETE", path, options),
    upload,
  };
}

let browserClient: ApiClient | undefined;
let browserTransport: LiveFetch | undefined;

/**
 * The fetch the page's client sends through behind the session gate, in
 * place of the page's own: `mountApp`'s `fetch`, the live client's, so
 * every call carries the build stamps and the live layer sees its writes
 * (`DSN-18`). `undefined` returns to the page's own.
 */
export function sendBrowserApiThrough(fetch: LiveFetch | undefined): void {
  browserTransport = fetch;
}

/**
 * The page's client, on the browser's own `fetch` (or the one `mountApp`
 * was given) behind the session gate, `location`, clock, UUIDs and the
 * page's boot data (`mountApp` loads it); made on the first call and the
 * same one after.
 * It reads the page's `fetch` on every call, so a `fetch` a test or a tool
 * puts on the page later is the one used, and calls it only through
 * `createApiClient`, which puts every call under its deadline.
 */
export function browserApiClient(): ApiClient {
  browserClient ??= createApiClient({
    fetch: gateSessionFetch((input, init) => (browserTransport ?? pageFetch)(input, init)),
    location: page().location,
    now: () => Date.now(),
    randomUUID: () => crypto.randomUUID(),
    bootData: { peek: peekBootData, spend: spendBootData },
  });
  return browserClient;
}
