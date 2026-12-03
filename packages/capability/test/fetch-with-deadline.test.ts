/**
 * The bounded outbound call (`ARCH-21b`): a stalled target, a trickling body
 * and a stalled shared token fetch each end at their deadline inside the
 * caller's budget; one retry honours `Retry-After` and never runs past the
 * budget; a non-idempotent method is retried only on the caller's word; every
 * failed attempt logs the method and the fixed target name, never the address;
 * and a body past the byte cap, declared or streamed, is refused unbuffered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OutboundCallFailed,
  createSingleFlightToken,
  fetchWithDeadline,
  retryAfterMs,
} from "../src/index.js";
import type { FetchWithDeadlineOptions, KernelAuditConfig, KernelFreezeConfig } from "../src/index.js";
import { DEFAULT_MAX_RESPONSE_BYTES, OutboundResponseTooLarge } from "../src/fetch-with-deadline.js";
import { captureLogger } from "../src/testing.js";

const URL_WITH_SECRET = "https://kernel.example.test/v1/audit?sig=canary-secret-value";

/** A target that never answers: it settles only when the caller's signal aborts. */
const stalled = vi.fn((_input: unknown, init?: RequestInit) => {
  return new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
});

/** Answers each attempt from the list in turn. */
function answering(...responses: (() => Response)[]): ReturnType<typeof vi.fn> {
  let call = 0;
  return vi.fn(async () => {
    const next = responses[Math.min(call, responses.length - 1)];
    call += 1;
    if (next === undefined) throw new Error("no response scripted");
    return next();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-20T09:00:00Z"));
  stalled.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("fetchWithDeadline", () => {
  it("a stalled target times out inside the caller budget", async () => {
    const started = Date.now();
    const call = fetchWithDeadline(URL_WITH_SECRET, {
      deadlineMs: 5_000,
      budget: 2_000,
      target: "kernel_audit",
      logger: captureLogger(),
      fetch: stalled as unknown as typeof fetch,
    });
    const settled = call.then(
      () => "resolved",
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(2_000);
    const err = await settled;
    expect(err).toBeInstanceOf(OutboundCallFailed);
    expect((err as OutboundCallFailed).reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThanOrEqual(2_000);
    // The stall spent the budget: no time was left for a retry.
    expect(stalled).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cuts off a body that trickles past the deadline", async () => {
    const trickle = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
        },
      });
      return new Response(body, { status: 200 });
    });
    const settled = fetchWithDeadline("https://vendor.example.test/files", {
      deadlineMs: 1_000,
      retry: false,
      target: "files_list",
      logger: captureLogger(),
      fetch: trickle as unknown as typeof fetch,
    }).then(
      () => "resolved",
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await settled).toMatchObject({ name: "OutboundCallFailed", reason: "timeout" });
  });

  it("refuses a declared Content-Length over the cap without reading the body", async () => {
    // A four-byte body declaring 65: only the header can produce the refusal.
    const target = answering(() => new Response("tiny", { status: 200, headers: { "content-length": "65" } }));
    const logger = captureLogger();
    const err = await fetchWithDeadline("https://vendor.example.test/files", {
      deadlineMs: 1_000,
      retry: false,
      maxBytes: 64,
      target: "files_list",
      logger,
      fetch: target as unknown as typeof fetch,
    }).then(
      () => "resolved",
      (error: unknown) => error,
    );
    expect(err).toBeInstanceOf(OutboundResponseTooLarge);
    expect(err).toMatchObject({ name: "OutboundResponseTooLarge", method: "GET", target: "files_list", limitBytes: 64, bytes: 65 });
    expect(target).toHaveBeenCalledTimes(1);
    logger.expectEvent("outbound_call_failed", { method: "GET", target: "files_list", reason: "too_large" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels and refuses a body that streams past the cap", async () => {
    let cancelled = false;
    const target = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(40));
          controller.enqueue(new Uint8Array(40));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    });
    const logger = captureLogger();
    const err = await fetchWithDeadline("https://vendor.example.test/files", {
      deadlineMs: 1_000,
      retry: false,
      maxBytes: 64,
      target: "files_list",
      logger,
      fetch: target as unknown as typeof fetch,
    }).then(
      () => "resolved",
      (error: unknown) => error,
    );
    expect(err).toMatchObject({ name: "OutboundResponseTooLarge", limitBytes: 64, bytes: 80 });
    expect(cancelled).toBe(true);
    expect(target).toHaveBeenCalledTimes(1);
    logger.expectEvent("outbound_call_failed", { method: "GET", target: "files_list", reason: "too_large" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reads a body under the cap whole", async () => {
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(5 * 1024 * 1024);
    const encoder = new TextEncoder();
    const target = answering(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("ab"));
          controller.enqueue(encoder.encode("cd"));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
    });
    const response = await fetchWithDeadline("https://vendor.example.test/files", {
      deadlineMs: 1_000,
      retry: false,
      maxBytes: 64,
      target: "files_list",
      logger: captureLogger(),
      fetch: target as unknown as typeof fetch,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain");
    expect(await response.text()).toBe("abcd");
  });

  it("one retry honours Retry-After on 429", async () => {
    const target = answering(
      () => new Response("slow down", { status: 429, headers: { "retry-after": "3" } }),
      () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const logger = captureLogger();
    const call = fetchWithDeadline(URL_WITH_SECRET, {
      method: "GET",
      deadlineMs: 2_000,
      budget: 10_000,
      target: "kernel_freeze",
      logger,
      fetch: target as unknown as typeof fetch,
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(target).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const response = await call;
    expect(target).toHaveBeenCalledTimes(2);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    logger.expectEvent("outbound_call_failed", { status: 429, attempt: 1, will_retry: true, retry_after_seconds: 3 });
  });

  it("reads Retry-After as delta-seconds or an HTTP date", () => {
    const now = Date.parse("2026-10-20T09:00:00Z");
    expect(retryAfterMs("120", now)).toBe(120_000);
    expect(retryAfterMs("Tue, 20 Oct 2026 09:00:30 GMT", now)).toBe(30_000);
    expect(retryAfterMs("Tue, 20 Oct 2026 08:00:00 GMT", now)).toBe(0);
    expect(retryAfterMs("soon", now)).toBeUndefined();
    expect(retryAfterMs(null, now)).toBeUndefined();
  });

  it("reads a Retry-After that is neither integer delta-seconds nor a date as absent", () => {
    const now = Date.parse("2026-10-20T09:00:00Z");
    // `Date.parse` reads both as dates in 2001.
    expect(retryAfterMs("1.5", now)).toBeUndefined();
    expect(retryAfterMs("-1", now)).toBeUndefined();
  });

  it("rejects a used Request with no timer left armed", async () => {
    const used = new Request(URL_WITH_SECRET, { method: "POST", body: "sent once" });
    await used.text();
    const caller = new AbortController();
    await expect(
      fetchWithDeadline(used, {
        deadlineMs: 5_000,
        target: "kernel_audit",
        logger: captureLogger(),
        signal: caller.signal,
        fetch: stalled as unknown as typeof fetch,
      }),
    ).rejects.toThrow(TypeError);
    expect(vi.getTimerCount()).toBe(0);
    expect(stalled).not.toHaveBeenCalled();
  });

  it("no retry after the budget is spent", async () => {
    // A Retry-After past the budget: the 503 comes back now instead of a wait the caller cannot afford.
    const target = answering(() => new Response(null, { status: 503, headers: { "retry-after": "30" } }));
    const logger = captureLogger();
    const response = await fetchWithDeadline(URL_WITH_SECRET, {
      deadlineMs: 2_000,
      budget: 5_000,
      target: "kernel_freeze",
      logger,
      fetch: target as unknown as typeof fetch,
    });
    expect(response.status).toBe(503);
    expect(target).toHaveBeenCalledTimes(1);
    logger.expectEvent("outbound_call_failed", { status: 503, will_retry: false, retry_after_seconds: 30 });

    // A stall that spends the budget leaves nothing for a second attempt.
    const settled = fetchWithDeadline(URL_WITH_SECRET, {
      deadlineMs: 3_000,
      budget: 3_000,
      target: "kernel_freeze",
      logger: captureLogger(),
      fetch: stalled as unknown as typeof fetch,
    }).then(
      () => "resolved",
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await settled).toMatchObject({ reason: "timeout", attempts: 1 });
    expect(stalled).toHaveBeenCalledTimes(1);
  });

  it("retries a stalled idempotent read once inside the budget", async () => {
    const settled = fetchWithDeadline(URL_WITH_SECRET, {
      deadlineMs: 1_000,
      budget: 5_000,
      retry: { delayMs: 100 },
      target: "kernel_freeze",
      logger: captureLogger(),
      fetch: stalled as unknown as typeof fetch,
    }).then(
      () => "resolved",
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(2_100);
    expect(await settled).toMatchObject({ reason: "timeout", attempts: 2 });
    expect(stalled).toHaveBeenCalledTimes(2);
  });

  it("retries a POST only when the caller opts in", async () => {
    const plain = answering(() => new Response(null, { status: 502 }));
    expect((await fetchWithDeadline(URL_WITH_SECRET, { method: "POST", deadlineMs: 1_000, budget: 5_000, target: "kernel_audit", logger: captureLogger(), fetch: plain as unknown as typeof fetch })).status).toBe(502);
    expect(plain).toHaveBeenCalledTimes(1);

    const deduplicated = answering(
      () => new Response(null, { status: 502 }),
      () => new Response(null, { status: 202 }),
    );
    const call = fetchWithDeadline(URL_WITH_SECRET, {
      method: "POST",
      body: "{}",
      deadlineMs: 1_000,
      budget: 5_000,
      retry: { methods: "all" },
      target: "kernel_audit",
      logger: captureLogger(),
      fetch: deduplicated as unknown as typeof fetch,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect((await call).status).toBe(202);
    expect(deduplicated).toHaveBeenCalledTimes(2);
  });

  it("the log line names method and target", async () => {
    const logger = captureLogger();
    const target = answering(() => new Response(null, { status: 500 }));
    const call = fetchWithDeadline(URL_WITH_SECRET, {
      method: "GET",
      deadlineMs: 1_000,
      budget: 5_000,
      target: "kernel_freeze",
      correlationId: "cor_test",
      logger,
      fetch: target as unknown as typeof fetch,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect((await call).status).toBe(500);
    const lines = logger.events("outbound_call_failed");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.fields).toMatchObject({ method: "GET", target: "kernel_freeze", reason: "status", correlation_id: "cor_test" });
      expect(line.fields).not.toHaveProperty("dropped_fields");
    }
    expect(lines.map((line) => line.fields["will_retry"])).toEqual([true, false]);
    expect(JSON.stringify(logger.lines)).not.toContain("canary-secret-value");
    expect(JSON.stringify(logger.lines)).not.toContain("kernel.example.test");

    // Without a logger the thrown error names them instead.
    const settled = fetchWithDeadline(URL_WITH_SECRET, {
      method: "DELETE",
      deadlineMs: 500,
      retry: false,
      target: "vendor_file",
      logger: captureLogger(),
      fetch: stalled as unknown as typeof fetch,
    }).then(
      () => "resolved",
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(String((await settled) as Error)).toContain("DELETE vendor_file, timeout");
  });

  it("stops at the caller's cancel and never retries it", async () => {
    const cancel = new AbortController();
    const settled = fetchWithDeadline(URL_WITH_SECRET, {
      deadlineMs: 5_000,
      budget: 20_000,
      target: "kernel_freeze",
      logger: captureLogger(),
      signal: cancel.signal,
      fetch: stalled as unknown as typeof fetch,
    }).then(
      () => "resolved",
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(100);
    cancel.abort(new Error("caller left"));
    expect(await settled).toMatchObject({ message: "caller left" });
    expect(stalled).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the logger is required (ARCH-21b)", () => {
  it("is a compile error to call or wire a kernel client without one", () => {
    // Each `@ts-expect-error` is the assertion, checked by `tsconfig.test.json`:
    // default wiring that passed no logger would log nothing on a failed attempt.
    // @ts-expect-error — no logger.
    const call: FetchWithDeadlineOptions = { deadlineMs: 1_000, target: "kernel_audit" };
    // @ts-expect-error — no logger.
    const audit: KernelAuditConfig = { endpoint: "https://kernel.example.test/v1/audit", serviceToken: async () => "tok" };
    // @ts-expect-error — no logger.
    const freeze: KernelFreezeConfig = { endpoint: "https://kernel.example.test/v1/frozen", serviceToken: async () => "tok" };
    expect([call, audit, freeze].every((config) => !("logger" in config))).toBe(true);
  });
});

describe("createSingleFlightToken", () => {
  it("a shared pending token fetch never outlives its deadline", async () => {
    let fetches = 0;
    const getToken = createSingleFlightToken<string>({
      // Ignores its signal on purpose: the deadline must hold anyway.
      fetch: () => {
        fetches += 1;
        return new Promise(() => undefined);
      },
      deadlineMs: 1_000,
      marginMs: 60_000,
    });
    const first = getToken().then(
      () => "resolved",
      (err: unknown) => err,
    );
    const second = getToken().then(
      () => "resolved",
      (err: unknown) => err,
    );
    expect(fetches).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await first).toMatchObject({ name: "TimeoutError" });
    expect(await second).toMatchObject({ name: "TimeoutError" });
    // The hang is forgotten: the next caller starts a fresh fetch instead of inheriting it.
    void getToken().catch(() => undefined);
    expect(fetches).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a fetch that throws before returning a promise rejects, clears its timer and is forgotten", async () => {
    let fetches = 0;
    const getToken = createSingleFlightToken<string>({
      fetch: () => {
        fetches += 1;
        throw new Error("token client misconfigured");
      },
      deadlineMs: 1_000,
      marginMs: 60_000,
    });
    let call: Promise<string> | undefined;
    expect(() => {
      call = getToken();
    }).not.toThrow();
    await expect(call).rejects.toThrow("token client misconfigured");
    // No armed deadline is left to reject later with nothing listening.
    expect(vi.getTimerCount()).toBe(0);
    await expect(getToken()).rejects.toThrow("token client misconfigured");
    expect(fetches).toBe(2);
  });

  it("shares one fetch and holds the credential to a margin before expiry", async () => {
    let fetches = 0;
    const getToken = createSingleFlightToken<string>({
      fetch: async () => {
        fetches += 1;
        return { value: `token-${String(fetches)}`, expiresAtMs: Date.now() + 3_600_000 };
      },
      deadlineMs: 1_000,
      marginMs: 300_000,
    });
    expect(await Promise.all([getToken(), getToken()])).toEqual(["token-1", "token-1"]);
    vi.setSystemTime(Date.now() + 3_299_000);
    expect(await getToken()).toBe("token-1");
    vi.setSystemTime(Date.now() + 1_000);
    expect(await getToken()).toBe("token-2");
    expect(fetches).toBe(2);
  });
});
