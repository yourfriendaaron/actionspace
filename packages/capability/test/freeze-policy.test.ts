/**
 * The freeze gate (`src/freeze-gate.ts`, `AUTHZ-08`): its declared bounds are
 * enforced, not trusted (`ttl_seconds <= 5` and `stale_after_seconds <= 60`
 * reject `Infinity`/`NaN`), a hanging read counts as unanswered, and a hanging
 * kernel costs one bounded read per time to live. Then the kernel freeze
 * client, which never reads a failure as unfrozen, and the pipeline's
 * refusals on the gate's answer.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Registry, createInvoker, createKernelFreezeStore } from "../src/index.js";
import { freezeGate } from "../src/freeze-gate.js";
import { captureLogger } from "../src/testing.js";
import { descriptor, meta, testContext, testPorts } from "./helpers.js";

/** Never settles, which is the hang the port contract names. */
const hanging = { isFrozen: () => new Promise<boolean>(() => {}) };

const T0 = Date.parse("2026-05-08T18:54:00.000Z");

/** A gate over `isFrozen`, with a clock the test moves and a captured log. */
function gateOver(isFrozen: (name: string) => Promise<boolean>, policy = { ttl_seconds: 5, stale_after_seconds: 60 }) {
  let clockMs = T0;
  let reads = 0;
  const logger = captureLogger();
  const gate = freezeGate(
    {
      now: () => new Date(clockMs),
      logger,
      freeze: {
        isFrozen: (name) => {
          reads += 1;
          return isFrozen(name);
        },
      },
    },
    policy,
  );
  const advance = async (ms: number, timers = false) => {
    clockMs += ms;
    if (timers) await vi.advanceTimersByTimeAsync(ms);
  };
  return { gate, logger, advance, reads: () => reads };
}

describe("AUTHZ-08, the freeze policy is validated at construction", () => {
  const ports = testPorts().ports;

  it("refuses a time to live above the 5 second ceiling", () => {
    expect(() => freezeGate(ports, { ttl_seconds: 6, stale_after_seconds: 60 })).toThrow(/time to live/i);
  });

  it("refuses a staleness bound above the 60 second ceiling", () => {
    expect(() => freezeGate(ports, { ttl_seconds: 5, stale_after_seconds: 61 })).toThrow(/stale/i);
  });

  it("refuses a non-finite or non-positive bound", () => {
    for (const policy of [
      { ttl_seconds: Number.POSITIVE_INFINITY, stale_after_seconds: 60 },
      { ttl_seconds: Number.NaN, stale_after_seconds: 60 },
      { ttl_seconds: 0, stale_after_seconds: 60 },
      { ttl_seconds: -1, stale_after_seconds: 60 },
      { ttl_seconds: 5, stale_after_seconds: Number.POSITIVE_INFINITY },
      { ttl_seconds: 5, stale_after_seconds: 0 },
    ]) {
      expect(() => freezeGate(ports, policy)).toThrow(/freeze cache/i);
    }
  });

  it("accepts the default ceilings and anything tighter", () => {
    for (const policy of [
      { ttl_seconds: 5, stale_after_seconds: 60 },
      { ttl_seconds: 1, stale_after_seconds: 10 },
    ]) {
      expect(() => freezeGate(ports, policy)).not.toThrow();
    }
    expect(() => freezeGate(ports)).not.toThrow();
  });

  it("is the invoker's gate: createInvoker refuses a looser policy", () => {
    const { ports: loose } = testPorts({ freeze_cache: { ttl_seconds: 6, stale_after_seconds: 60 } });
    expect(() => createInvoker(loose)).toThrow(/time to live/i);
  });
});

describe("AUTHZ-08, the gate caches an answer for its time to live", () => {
  it("serves a fresh answer from the cache and reads again once it is older than the time to live", async () => {
    let frozen = false;
    const { gate, advance, reads } = gateOver(async () => frozen);

    expect(await gate.read("delete_firm", "cor_1")).toEqual({ frozen: false, stale: false });
    frozen = true;
    await advance(5_000);
    expect(await gate.read("delete_firm", "cor_1")).toEqual({ frozen: false, stale: false });
    expect(reads()).toBe(1);
    await advance(1);
    expect(await gate.read("delete_firm", "cor_1")).toEqual({ frozen: true, stale: false });
    expect(reads()).toBe(2);
  });

  it("keys the cache by capability", async () => {
    const { gate, reads } = gateOver(async (name) => name === "delete_firm");
    expect((await gate.read("delete_firm", "cor_1")).frozen).toBe(true);
    expect((await gate.read("get_firm", "cor_1")).frozen).toBe(false);
    expect(reads()).toBe(2);
  });

  it("keeps a cached frozen answer refusing while the store is unreachable, until it is stale", async () => {
    let fail = false;
    const { gate, advance, logger } = gateOver(async () => {
      if (fail) throw new Error("kernel unreachable");
      return true;
    });
    expect(await gate.read("delete_firm", "cor_1")).toEqual({ frozen: true, stale: false });
    fail = true;
    await advance(30_000);
    expect(await gate.read("delete_firm", "cor_2")).toEqual({ frozen: true, stale: false });
    logger.expectEvent("freeze_read_failed", { capability: "delete_firm", correlation_id: "cor_2" });
    await advance(31_000);
    expect(await gate.read("delete_firm", "cor_3")).toEqual({ frozen: true, stale: true });
  });

  it("answers a never-read switch as off and stale when the store fails", async () => {
    const { gate, logger } = gateOver(async () => {
      throw new Error("kernel unreachable");
    });
    expect(await gate.read("delete_firm", "cor_1")).toEqual({ frozen: false, stale: true });
    // Error classes only: the failure's message is not logged (`SEC-05`).
    expect(JSON.stringify(logger.lines)).not.toContain("kernel unreachable");
  });
});

describe("AUTHZ-08, a hanging kernel costs one bounded read per time to live", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("bounds a hanging read by the time to live and answers it as unread", async () => {
    vi.useFakeTimers();
    const { gate, advance, logger } = gateOver(hanging.isFrozen);
    const reading = gate.read("delete_firm", "cor_1");
    await advance(5_000, true);
    expect(await reading).toEqual({ frozen: false, stale: true });
    logger.expectEvent("freeze_read_failed", { capability: "delete_firm" });
  });

  it("shares one in-flight read between concurrent callers", async () => {
    vi.useFakeTimers();
    const { gate, advance, reads } = gateOver(hanging.isFrozen);
    const calls = Array.from({ length: 5 }, () => gate.read("get_firm", "cor_1"));
    await advance(5_000, true);
    await expect(Promise.all(calls)).resolves.toHaveLength(5);
    expect(reads()).toBe(1);
  });

  it("serves the failure without waiting until the time to live has passed", async () => {
    vi.useFakeTimers();
    const { gate, advance, reads } = gateOver(hanging.isFrozen);
    const first = gate.read("delete_firm", "cor_1");
    await advance(5_000, true);
    expect(await first).toEqual({ frozen: false, stale: true });

    // No timer is advanced: a read that waited on the store would never settle.
    expect(await gate.read("delete_firm", "cor_2")).toEqual({ frozen: false, stale: true });
    expect(reads()).toBe(1);

    // Still unread after the failure ages out, with one more read.
    await advance(5_000, true);
    const retry = gate.read("delete_firm", "cor_3");
    await advance(5_000, true);
    expect(await retry).toEqual({ frozen: false, stale: true });
    expect(reads()).toBe(2);
  });
});

describe("AUTHZ-08, the kernel freeze client", () => {
  const CANARY = "canary-7c1e-credential";

  /** A client over a kernel that answers `status` with `body`, recording each request. */
  function kernelAnswering(status: number, body: string) {
    const requests: { url: string; init: RequestInit | undefined }[] = [];
    const store = createKernelFreezeStore({
      endpoint: "https://kernel.example/v1/frozen",
      serviceToken: async () => "svc_tok",
      logger: captureLogger(),
      fetch: async (url, init) => {
        requests.push({ url: String(url), init });
        return new Response(body, { status, headers: { "content-type": "application/json" } });
      },
    });
    return { store, requests };
  }

  it("reads one capability's switch under the service token, at the kernel's /v1/frozen/{capability} route", async () => {
    const on = kernelAnswering(200, '{"frozen":true}');
    expect(await on.store.isFrozen("delete_firm")).toBe(true);
    expect(on.requests).toHaveLength(1);
    expect(on.requests[0]?.url).toBe("https://kernel.example/v1/frozen/delete_firm");
    expect(on.requests[0]?.init).toMatchObject({ method: "GET", headers: { authorization: "Bearer svc_tok" } });
    expect(await kernelAnswering(200, '{"frozen":false}').store.isFrozen("delete_firm")).toBe(false);
  });

  it.each<[string, number, string]>([
    ["a refusal", 403, "{}"],
    ["a missing route", 404, '{"frozen":false}'],
    ["the kernel down", 503, "{}"],
    ["no flag", 200, "{}"],
    ["a flag that is not a boolean", 200, '{"frozen":"no"}'],
    ["a body that is not JSON", 200, "frozen"],
  ])("throws on %s, never reading it as unfrozen", async (_label, status, body) => {
    await expect(kernelAnswering(status, body).store.isFrozen("delete_firm")).rejects.toThrow(/delete_firm/);
  });

  it("names the status and the capability, never the body", async () => {
    const err = await kernelAnswering(500, CANARY).store.isFrozen("delete_firm").catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/status 500/);
    expect((err as Error).message).not.toContain(CANARY);
  });

  it("counts a kernel that never answers as unread: the deadline waits it out (AUTHZ-08)", async () => {
    // A fetch that settles only on abort: without the deadline this read would hang the gate behind it.
    const never: typeof globalThis.fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject((init?.signal as AbortSignal).reason));
      });
    const log = captureLogger();
    const store = createKernelFreezeStore({
      endpoint: "https://kernel.example/v1/frozen",
      serviceToken: async () => "svc_tok",
      timeoutMs: 20,
      logger: log,
      fetch: never,
    });
    const err = await store.isFrozen("delete_firm").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ name: "OutboundCallFailed", reason: "timeout" });
    // The required logger is where the failed attempt shows (`ARCH-21b`).
    log.expectEvent("outbound_call_failed", { method: "GET", target: "kernel_freeze", reason: "timeout" });
  });

  it("is a failed read to the gate, so a destructive capability is refused", async () => {
    const { ports, rec } = testPorts({ freeze: kernelAnswering(503, "{}").store });
    const cap = new Registry().define(
      descriptor({ name: "delete_firm", audit_action: "crm.delete_firm", side_effects: ["destructive"], rate_limit: { per_principal: "5/minute" } }),
    );
    await expect(createInvoker(ports)(cap, { name: "N" }, testContext(), meta)).rejects.toMatchObject({ status: 503 });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "freeze_unreadable" });
  });
});

describe("AUTHZ-08, one kernel freeze read per app instance per time to live", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const WHOLE = "/v1/freeze-state";

  /**
   * A kernel that answers the whole read with `whole` (a status, or the app's
   * names) and each one-name read from `perName`, counting every request.
   */
  function kernel(whole: number | Record<string, boolean>, perName: (name: string) => number | boolean = () => false) {
    const paths: string[] = [];
    const answer = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const store = createKernelFreezeStore({
      endpoint: "https://kernel.example/v1/frozen",
      serviceToken: async () => "svc_tok",
      logger: captureLogger(),
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        paths.push(path);
        if (path === WHOLE) return typeof whole === "number" ? answer(whole, {}) : answer(200, { capabilities: whole });
        const one = perName(decodeURIComponent(path.slice("/v1/frozen/".length)));
        return typeof one === "number" ? answer(one, {}) : answer(200, { frozen: one });
      },
    });
    return { store, paths };
  }

  /** The app's pipeline over `store`, with a clock the test moves. */
  function app(store: ReturnType<typeof kernel>["store"]) {
    let clockMs = T0;
    const { ports, rec } = testPorts({ freeze: store, now: () => new Date(clockMs) });
    const invoke = createInvoker(ports);
    const run = (name: string) => invoke(destructive(name), { name: "N" }, testContext(), meta);
    return { run, rec, advance: (ms: number) => (clockMs += ms) };
  }

  /** Destructive, so an unread switch is refused rather than run blind. */
  const destructive = (name: string) =>
    new Registry().define(
      descriptor({ name, audit_action: `crm.${name}`, side_effects: ["destructive"], rate_limit: { per_principal: "5/minute" } }),
    );

  const NAMES = ["delete_a", "delete_b", "delete_c", "delete_d", "delete_e"];

  // The bug: a cold instance paid one kernel round trip per distinct capability it invoked.
  it("makes one request for N distinct capabilities on a cold instance, concurrent or one after another", async () => {
    const { store, paths } = kernel({ ...Object.fromEntries(NAMES.map((name) => [name, false])), delete_frozen: true });
    const { run } = app(store);

    await expect(Promise.all(NAMES.slice(0, 3).map(run))).resolves.toHaveLength(3);
    for (const name of NAMES.slice(3)) await expect(run(name)).resolves.toMatchObject({ firm: { name: "N" } });
    await expect(run("delete_frozen")).rejects.toMatchObject({ status: 423 });
    expect(paths).toEqual([WHOLE]);
  });

  // The opposite probe: a whole answer that never aged out would miss a later freeze.
  it("reads again once the time to live has passed", async () => {
    const answer: Record<string, boolean> = { delete_a: false, delete_b: false };
    const { store, paths } = kernel(answer);
    const { run, advance } = app(store);

    await run("delete_a");
    advance(5_000);
    await run("delete_b");
    expect(paths).toEqual([WHOLE]);

    answer["delete_b"] = true;
    advance(1);
    await expect(run("delete_b")).rejects.toMatchObject({ status: 423 });
    expect(paths).toEqual([WHOLE, WHOLE]);
  });

  // The bug: a kernel without the whole read would leave every destructive capability unread, so 503.
  it("reads per name against a kernel without the whole read, and still refuses what is frozen", async () => {
    const { store, paths } = kernel(404, (name) => name === "delete_b");
    const { run } = app(store);

    await expect(run("delete_a")).resolves.toMatchObject({ firm: { name: "N" } });
    await expect(run("delete_b")).rejects.toMatchObject({ status: 423 });
    expect(paths).toEqual([WHOLE, "/v1/frozen/delete_a", "/v1/frozen/delete_b"]);
  });

  // The bug: a name the whole answer leaves out read as unfrozen.
  it("reads a name the whole answer leaves out on its own, and refuses it while that read fails", async () => {
    const { store, paths } = kernel({ delete_a: false }, (name) => (name === "delete_frozen" ? true : 403));
    const { run, rec } = app(store);

    await expect(run("delete_unlisted")).rejects.toMatchObject({ status: 503 });
    expect(rec.rows.at(-1)).toMatchObject({ result: "denied", denied_reason: "freeze_unreadable" });
    await expect(run("delete_frozen")).rejects.toMatchObject({ status: 423 });
    expect(paths).toEqual([WHOLE, "/v1/frozen/delete_unlisted", "/v1/frozen/delete_frozen"]);
  });

  // The bug: a failed whole read retried on every call, or fell through to N one-name reads.
  it("holds a failed whole read for one time to live, refusing what may not run blind", async () => {
    const { store, paths } = kernel(403);
    const { run, advance } = app(store);

    await expect(run("delete_a")).rejects.toMatchObject({ status: 503 });
    await expect(run("delete_b")).rejects.toMatchObject({ status: 503 });
    expect(paths).toEqual([WHOLE]);
    advance(5_000);
    await expect(run("delete_b")).rejects.toMatchObject({ status: 503 });
    expect(paths).toEqual([WHOLE, WHOLE]);
  });

  // The bug: a failed whole read was logged as one capability's own failed read, under whichever name triggered it.
  it("logs a failed whole read as the whole read's failure, naming no one capability", async () => {
    const { store } = kernel(503);
    const { run, rec } = app(store);

    await expect(run("delete_a")).rejects.toMatchObject({ status: 503 });
    const events = rec.logs.map((l) => l.event);
    expect(events).toContain("freeze_whole_read_failed");
    expect(events).not.toContain("freeze_read_failed");
    // The triggering call's correlation id, and no capability name (`SEC-05`: identifiers only).
    expect(rec.logs.find((l) => l.event === "freeze_whole_read_failed")?.fields).toEqual({ correlation_id: "cor_01" });
  });

  // The bug: a whole read that never settled held the invocation past its bound, or was started again by each caller while it hung.
  it("cuts a hanging whole read at the time to live, and holds the failure without a second read", async () => {
    // Captured before faking: one real macrotask drains the microtasks the invocation is made of.
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers();
    let wholeReads = 0;
    const { run, rec } = app({
      readAll: () => {
        wholeReads += 1;
        return new Promise<ReadonlyMap<string, boolean>>(() => {});
      },
      isFrozen: async () => false,
    });

    let settled = false;
    const first = run("delete_a");
    // Handled at once, so the refusal awaited below is never an unhandled rejection meanwhile.
    first.then(
      () => (settled = true),
      () => (settled = true),
    );
    // The invocation has reached the read, so the bound's timer is the only thing left that can end it.
    await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
    expect(wholeReads).toBe(1);
    // Still waiting just short of the time to live.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(first).rejects.toMatchObject({ code: "service_unavailable", status: 503 });
    expect(rec.rows.at(-1)).toMatchObject({ result: "denied", denied_reason: "freeze_unreadable" });

    // Inside the time to live the failure is served at once: no timer advanced, no second read.
    await expect(run("delete_b")).rejects.toMatchObject({ status: 503 });
    expect(wholeReads).toBe(1);
  });

  // The bug: a whole read that failed after a freeze was seen released it.
  it("keeps a frozen answer refusing while the whole read fails, past the staleness bound", async () => {
    let whole: number | Record<string, boolean> = { delete_a: true };
    const paths: string[] = [];
    const store = createKernelFreezeStore({
      endpoint: "https://kernel.example/v1/frozen",
      serviceToken: async () => "svc_tok",
      logger: captureLogger(),
      fetch: async (url) => {
        paths.push(new URL(String(url)).pathname);
        const body = typeof whole === "number" ? {} : { capabilities: whole };
        return new Response(JSON.stringify(body), { status: typeof whole === "number" ? whole : 200 });
      },
    });
    const { run, advance } = app(store);

    await expect(run("delete_a")).rejects.toMatchObject({ status: 423 });
    whole = 403;
    advance(61_000);
    await expect(run("delete_a")).rejects.toMatchObject({ status: 423 });
    expect(paths).toEqual([WHOLE, WHOLE]);
  });

  it("refuses a whole answer of another shape, never reading it as unfrozen", async () => {
    for (const body of ['{"capabilities":{"delete_a":"no"}}', '{"capabilities":["delete_a"]}', '{"frozen":false}', "frozen"]) {
      const store = createKernelFreezeStore({
        endpoint: "https://kernel.example/v1/frozen",
        serviceToken: async () => "svc_tok",
        logger: captureLogger(),
        fetch: async () => new Response(body, { status: 200 }),
      });
      await expect(store.readAll?.()).rejects.toThrow(/freeze state/);
    }
  });
});

describe("AUTHZ-08, the pipeline refuses on the gate's answer", () => {
  const define = (o: Parameters<typeof descriptor>[0] = {}) => new Registry().define(descriptor(o));

  /** Destructive, so a stale answer is refused. */
  const destructive = () =>
    define({
      name: "delete_firm",
      audit_action: "crm.delete_firm",
      side_effects: ["destructive"],
      rate_limit: { per_principal: "5/minute" },
    });

  it("refuses a frozen capability with 423 and a frozen row", async () => {
    const { ports, rec } = testPorts({ freeze: { isFrozen: async () => true } });
    await expect(
      createInvoker(ports)(define(), { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ status: 423 });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "frozen" });
  });

  it("refuses a destructive capability on an unread switch with 503, never as frozen", async () => {
    const { ports, rec } = testPorts({
      // A tight time to live is also the read bound; 10ms keeps the test fast.
      freeze_cache: { ttl_seconds: 0.01, stale_after_seconds: 60 },
      freeze: hanging,
    });

    await expect(
      createInvoker(ports)(destructive(), { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "service_unavailable", status: 503 });
    expect(rec.rows[0]).toMatchObject({ result: "denied", denied_reason: "freeze_unreadable" });
  });

  it("serves an ordinary capability, because an unreachable store is not an outage", async () => {
    const { ports } = testPorts({
      freeze_cache: { ttl_seconds: 0.01, stale_after_seconds: 60 },
      freeze: hanging,
    });
    const reading = define({ name: "get_firm", audit_action: "crm.get_firm", side_effects: ["read"] });

    await expect(
      createInvoker(ports)(reading, { name: "N" }, testContext(), meta),
    ).resolves.toMatchObject({ firm: { name: "N" } });
  });

  it("still fails closed for a restricted read", async () => {
    const { ports } = testPorts({
      freeze_cache: { ttl_seconds: 0.01, stale_after_seconds: 60 },
      freeze: hanging,
    });
    const cap = define({
      name: "get_secret",
      audit_action: "crm.get_secret",
      side_effects: ["read"],
      data_class: "restricted",
    });

    await expect(
      createInvoker(ports)(cap, { name: "N" }, testContext(), meta),
    ).rejects.toMatchObject({ code: "service_unavailable" });
  });
});
