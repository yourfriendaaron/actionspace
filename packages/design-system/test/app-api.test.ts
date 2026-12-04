/**
 * The app's API client (`./app`): one same-origin door to `/v1/...` on the
 * session cookie; a 401 sends the browser to sign-in with its place kept; a
 * POST carries an idempotency key; a failure is an `ApiError` with its code
 * and correlation id; a call that got no answer has status 0; every call
 * carries a deadline joined to the caller's signal.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  REQUEST_DEADLINE_MS,
  SignInRedirect,
  UPLOAD_DEADLINE_MS,
  browserApiClient,
  createApiClient,
  type ApiClient,
  type ApiLocation,
} from "../src/app/api.js";

const T0 = Date.parse("2026-10-31T12:00:00Z");

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  credentials: string | undefined;
  signal: AbortSignal | undefined;
}

/** A stub of the browser: a scripted `fetch`, a clock, a location and counting UUIDs. */
function harness(answer: (call: Call, calls: Call[]) => Response) {
  const calls: Call[] = [];
  const assigned: string[] = [];
  let uuid = 0;
  const location: ApiLocation = {
    pathname: "/invoices/inv_1",
    search: "?tab=lines",
    assign: (url) => {
      assigned.push(url);
    },
  };
  const client: ApiClient = createApiClient({
    fetch: (input, init) => {
      const call: Call = {
        url: String(input),
        method: init?.method ?? "GET",
        headers: { ...(init?.headers as Record<string, string> | undefined) },
        body: typeof init?.body === "string" ? init.body : undefined,
        credentials: init?.credentials,
        signal: init?.signal ?? undefined,
      };
      calls.push(call);
      return Promise.resolve(answer(call, calls));
    },
    location,
    now: () => T0,
    randomUUID: () => `uuid-${String(++uuid)}`,
  });
  return { client, calls, assigned };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const invalidToken = (): Response =>
  json(401, { type: "about:blank", title: "Unauthorized", status: 401, code: "invalid_token" }, { "content-type": "application/problem+json" });

describe("the session", () => {
  it("rides the same-origin session cookie: no bearer token and no token call", async () => {
    const h = harness(() => json(200, { ok: true }));
    await h.client.get("/v1/invoices");
    await h.client.post("/v1/invoices", { name: "Acme" });
    expect(h.calls.map((call) => call.url)).toEqual(["/v1/invoices", "/v1/invoices"]);
    for (const call of h.calls) {
      expect(call.credentials).toBe("same-origin");
      expect(call.headers["authorization"]).toBeUndefined();
    }
  });

  it("sends the browser to sign-in with the current path and query when the API answers 401, without retrying", async () => {
    const h = harness(() => invalidToken());
    await expect(h.client.post("/v1/payments", { amount: 1 })).rejects.toBeInstanceOf(SignInRedirect);
    expect(h.assigned).toEqual([`/auth/login?return_to=${encodeURIComponent("/invoices/inv_1?tab=lines")}`]);
    expect(h.calls).toHaveLength(1);
  });
});

describe("a call to the API", () => {
  it("accepts JSON and parses the answer", async () => {
    const h = harness(() => json(200, { invoices: [] }));
    await expect(h.client.get("/v1/invoices", { query: { q: "acme", page: undefined } })).resolves.toEqual({ invoices: [] });
    const call = h.calls.at(-1);
    expect(call?.url).toBe("/v1/invoices?q=acme");
    expect(call?.headers["accept"]).toBe("application/json");
    expect(call?.headers["idempotency-key"]).toBeUndefined();
  });

  it("repeats a list parameter's key once per value", async () => {
    const h = harness(() => json(200, {}));
    await h.client.get("/v1/reports/aging", { query: { region: "r1", statuses: ["open", "overdue"], tags: [] } });
    expect(h.calls.at(-1)?.url).toBe("/v1/reports/aging?region=r1&statuses=open&statuses=overdue");
  });

  it("gives a POST a JSON body and a minted idempotency key, unless the caller passes one", async () => {
    const h = harness(() => json(201, { id: "x" }));
    await h.client.post("/v1/invoices", { name: "Acme" });
    let call = h.calls.at(-1);
    expect(call?.body).toBe('{"name":"Acme"}');
    expect(call?.headers["content-type"]).toBe("application/json");
    expect(call?.headers["idempotency-key"]).toBe("uuid-1");

    await h.client.post("/v1/invoices", { name: "Acme" }, { idempotencyKey: "mine" });
    call = h.calls.at(-1);
    expect(call?.headers["idempotency-key"]).toBe("mine");
  });

  it("refuses a GET or DELETE body before sending, since the server reads none", async () => {
    const h = harness(() => json(200, {}));
    // @ts-expect-error a DELETE's input goes in query
    await expect(h.client.request("DELETE", "/v1/requisitions/r1", { body: { reason: "x" } })).rejects.toThrow(TypeError);
    // @ts-expect-error a GET's input goes in query
    await expect(h.client.request("GET", "/v1/requisitions", { body: {} })).rejects.toThrow(TypeError);
    expect(h.calls).toEqual([]);
    await h.client.request("DELETE", "/v1/requisitions/r1", { query: { reason: "x" } });
    expect(h.calls.at(-1)?.url).toBe("/v1/requisitions/r1?reason=x");
  });

  it("turns problem JSON into an ApiError carrying the code, detail and correlation id", async () => {
    const h = harness(() =>
      json(
        422,
        {
          type: "https://errors.example.test/invalid_input",
          title: "Some fields need attention.",
          status: 422,
          detail: "The amount must be positive.",
          code: "invalid_input",
          errors: [{ path: "amount", message: "Must be positive." }],
        },
        { "content-type": "application/problem+json", "x-correlation-id": "corr-123" },
      ),
    );
    const error: unknown = await h.client.post("/v1/payments", { amount: -1 }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 422,
      code: "invalid_input",
      title: "Some fields need attention.",
      correlationId: "corr-123",
      errors: [{ path: "amount", message: "Must be positive." }],
    });
  });

  it("reads Retry-After on a 429", async () => {
    const h = harness(() => json(429, { title: "Too many requests", status: 429, code: "rate_limited" }, { "retry-after": "30" }));
    await expect(h.client.get("/v1/invoices")).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 30 });
  });

  it("keeps a problem's extensions, so a key in flight is told from a business conflict, and reads its wait", async () => {
    // Catches a client that drops the reason and has to infer it from reusing a key.
    const conflict = { title: "Conflict", status: 409, code: "conflict" };
    const running = harness(() =>
      json(409, { ...conflict, extensions: { reason: "idempotency_in_flight" }, retry_after_seconds: 1 }, { "retry-after": "1" }),
    );
    await expect(running.client.post("/v1/invoices", {})).rejects.toMatchObject({
      code: "conflict",
      extensions: { reason: "idempotency_in_flight" },
      retryAfterSeconds: 1,
    });
    const business = harness(() => json(409, conflict));
    await expect(business.client.post("/v1/invoices", {})).rejects.toMatchObject({
      code: "conflict",
      extensions: undefined,
      retryAfterSeconds: undefined,
    });
  });

  it.each([["a list", ["idempotency_in_flight"]], ["a value that is no string", { reason: "x", count: 1 }], ["a nested object", { reason: { a: "b" } }], ["null", null], ["a string", "reason"]])(
    "keeps no extensions when they are %s",
    async (_name, extensions) => {
      const h = harness(() => json(409, { title: "Conflict", status: 409, code: "conflict", extensions }));
      await expect(h.client.get("/v1/invoices")).rejects.toMatchObject({ code: "conflict", extensions: undefined });
    },
  );

  it("keeps the session on a 503 and reports it as an ApiError", async () => {
    const h = harness(() => json(503, { title: "Unavailable", status: 503, code: "service_unavailable" }, { "content-type": "application/problem+json" }));
    await expect(h.client.get("/v1/invoices")).rejects.toMatchObject({ status: 503, code: "service_unavailable" });
    expect(h.assigned).toEqual([]);
  });

  it("reports a request that got no answer as status 0 with no correlation id", async () => {
    const h = harness(() => {
      throw new TypeError("Failed to fetch");
    });
    await expect(h.client.get("/v1/invoices")).rejects.toMatchObject({ status: 0, correlationId: null });
  });

  it("resolves a 204 to undefined", async () => {
    const h = harness(() => new Response(null, { status: 204 }));
    await expect(h.client.delete("/v1/invoices/inv_1")).resolves.toBeUndefined();
  });
});

/** A fetch that answers only when its signal aborts, with the abort's reason, as the browser's does. */
function stalled(_input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(init.signal?.reason);
    });
  });
}

/** A 200 whose body sends one chunk, then waits; `fail` errors the stream with `reason`. */
function trickling(): { response: Response; fail: (reason: unknown) => void } {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      c.enqueue(new TextEncoder().encode("{"));
    },
  });
  return {
    response: new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
    fail: (reason) => controller?.error(reason),
  };
}

describe("the deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives every call a signal that a caller's own abort also ends", async () => {
    let seen: AbortSignal | undefined;
    const client = createApiClient({
      fetch: (input, init) => {
        seen = init?.signal ?? undefined;
        return stalled(input, init);
      },
      location: { pathname: "/", search: "", assign: () => undefined },
      now: () => T0,
      randomUUID: () => "uuid",
    });
    const controller = new AbortController();
    const call = client.get("/v1/invoices", { signal: controller.signal });
    expect(seen?.aborted).toBe(false);
    controller.abort();
    await expect(call).rejects.toMatchObject({ status: 0, code: "service_unavailable", correlationId: null });
    expect(seen?.aborted).toBe(true);
  });

  it("gives up on an unanswered call at REQUEST_DEADLINE_MS, not before", async () => {
    vi.useFakeTimers();
    const client = createApiClient({ fetch: stalled, location: { pathname: "/", search: "", assign: () => undefined }, now: () => T0, randomUUID: () => "uuid" });
    let settled: unknown;
    const call = client.get("/v1/invoices").catch((error: unknown) => (settled = error));
    await vi.advanceTimersByTimeAsync(REQUEST_DEADLINE_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await call;
    expect(settled).toMatchObject({ status: 0, code: "gateway_timeout_upstream", correlationId: null });
  });

  it("bounds each wait for the body, not the whole exchange", async () => {
    vi.useFakeTimers();
    const { response } = trickling();
    const client = createApiClient({ fetch: () => Promise.resolve(response), location: { pathname: "/", search: "", assign: () => undefined }, now: () => T0, randomUUID: () => "uuid" });
    let settled: unknown;
    const call = client.get("/v1/invoices").catch((error: unknown) => (settled = error));
    await vi.advanceTimersByTimeAsync(REQUEST_DEADLINE_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await call;
    expect(settled).toMatchObject({ status: 0, code: "gateway_timeout_upstream" });
  });

  it("gives an upload until UPLOAD_DEADLINE_MS for storage's answer", async () => {
    vi.useFakeTimers();
    const client = createApiClient({ fetch: stalled, location: { pathname: "/", search: "", assign: () => undefined }, now: () => T0, randomUUID: () => "uuid" });
    let settled: unknown;
    const call = client.upload("https://bucket.example.test/ok", {}, new Blob(["x"])).catch((error: unknown) => (settled = error));
    await vi.advanceTimersByTimeAsync(UPLOAD_DEADLINE_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await call;
    expect(settled).toMatchObject({ status: 0, code: "gateway_timeout_upstream" });
  });

  it("reports a call past its deadline as a timeout the server never answered", async () => {
    const h = harness(() => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    await expect(h.client.get("/v1/invoices")).rejects.toMatchObject({ status: 0, code: "gateway_timeout_upstream", correlationId: null });
  });
});

describe("an answer that cannot be read", () => {
  it("reports a body cut off by an abort as a call the server never answered", async () => {
    const { response, fail } = trickling();
    const h = harness(() => response);
    const call = h.client.get("/v1/invoices");
    fail(new DOMException("The operation was aborted.", "AbortError"));
    const error = await call.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 0, code: "service_unavailable", correlationId: null });
  });

  it("reports a 2xx whose body is not JSON as an upstream error carrying the status", async () => {
    const h = harness(() => new Response("<html>proxy page</html>", { status: 200, headers: { "x-correlation-id": "corr-9" } }));
    const error = await h.client.get("/v1/invoices").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 200, code: "bad_gateway_upstream", correlationId: "corr-9" });
  });
});

describe("the page's client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the page's fetch on every call, so one stubbed after the first call is used", async () => {
    vi.stubGlobal("window", { location: { pathname: "/", search: "", assign: () => undefined } });
    vi.stubGlobal("location", { origin: "https://app.test" });
    const first = vi.fn(() => Promise.resolve(json(200, { from: "first" })));
    const second = vi.fn(() => Promise.resolve(json(200, { from: "second" })));
    vi.stubGlobal("fetch", first);
    await expect(browserApiClient().get("/v1/invoices")).resolves.toEqual({ from: "first" });
    vi.stubGlobal("fetch", second);
    await expect(browserApiClient().get("/v1/invoices")).resolves.toEqual({ from: "second" });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe("an upload to a storage link", () => {
  it("PUTs the file with the headers the link named, and refuses when storage does not take it", async () => {
    const h = harness((call) => new Response(null, { status: call.url.includes("refused") ? 403 : 200 }));
    await h.client.upload("https://bucket.example.test/ok", { "content-type": "text/plain" }, new Blob(["x"]));
    expect(h.calls.at(-1)).toMatchObject({ method: "PUT", headers: { "content-type": "text/plain" } });
    await expect(h.client.upload("https://bucket.example.test/refused", {}, new Blob(["x"]))).rejects.toMatchObject({
      code: "bad_gateway_upstream",
    });
  });
});
