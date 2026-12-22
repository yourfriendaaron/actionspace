/**
 * A running app takes a rotated model provider credential without a restart
 * (as-l09x acceptance 2): the reader it built once re-reads the store after
 * the TTL, and at once when the provider refuses the cached value. The value
 * never reaches a read report.
 */

import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_KERNEL_FETCH_TIMEOUT_MS,
  KERNEL_MODEL_CREDENTIAL_READ_PATH,
  KernelUnreachable,
  ModelCredentialReportRefused,
  SecretNotHeld,
  createKernelModelCredentialReport,
  createMemorySecretStore,
  createModelCredentialReader,
  withModelCredential,
} from "../src/index.js";
import type { ModelCredentialRead } from "../src/index.js";
import { captureLogger } from "../src/testing.js";

const ENTRY = { name: "model-provider-key", label: "Model provider key" };

class Unauthorized extends Error {}

/** A provider that accepts one value and refuses every other with a 401. */
function provider(accepted: () => string) {
  const seen: string[] = [];
  return {
    seen,
    call: async (value: string) => {
      seen.push(value);
      if (value !== accepted()) throw new Unauthorized("401");
      return "answer";
    },
  };
}

describe("a model credential reader", () => {
  it("keeps the cached value inside the TTL and reads the rotated one after it, with no new reader", async () => {
    const store = createMemorySecretStore([ENTRY], { [ENTRY.name]: "old-value" });
    let clock = 1_000;
    const reader = createModelCredentialReader({ name: ENTRY.name, store, ttlMs: 60_000, now: () => clock });
    expect(await reader.get()).toBe("old-value");
    await store.write(ENTRY.name, "new-value");
    clock += 59_999;
    expect(await reader.get()).toBe("old-value");
    clock += 1;
    expect(await reader.get()).toBe("new-value");
  });

  it("reads the store at once when the provider refuses the cached value, and retries the call with the new one", async () => {
    const store = createMemorySecretStore([ENTRY], { [ENTRY.name]: "old-value" });
    const reader = createModelCredentialReader({ name: ENTRY.name, store, ttlMs: 3_600_000, now: () => 0 });
    let current = "old-value";
    const vendor = provider(() => current);
    expect(await withModelCredential(reader, vendor.call, (error) => error instanceof Unauthorized)).toBe("answer");
    await store.write(ENTRY.name, "new-value");
    current = "new-value";
    // Well inside the TTL: only the refusal can bring the new value.
    expect(await withModelCredential(reader, vendor.call, (error) => error instanceof Unauthorized)).toBe("answer");
    expect(vendor.seen).toEqual(["old-value", "old-value", "new-value"]);
    expect(await reader.get()).toBe("new-value");
  });

  it("rethrows the provider's refusal when the store still holds the refused value", async () => {
    const store = createMemorySecretStore([ENTRY], { [ENTRY.name]: "revoked-value" });
    const reader = createModelCredentialReader({ name: ENTRY.name, store });
    const vendor = provider(() => "another-value");
    await expect(withModelCredential(reader, vendor.call, (error) => error instanceof Unauthorized)).rejects.toBeInstanceOf(Unauthorized);
    expect(vendor.seen).toEqual(["revoked-value"]);
  });

  it("starts a refresh's own read past one already under way, shares it between refreshes, and keeps the newer value though the older read ends last", async () => {
    const answers: ((value: string) => void)[] = [];
    const reader = createModelCredentialReader({
      name: "model-api-key",
      store: { read: () => new Promise((resolve) => answers.push((value) => resolve({ value }))) },
    });
    const older = reader.get();
    const refreshes = [reader.refresh(), reader.refresh()];
    expect(answers).toHaveLength(2);
    const joined = reader.get();
    answers[1]!("rotated");
    expect(await Promise.all([...refreshes, joined])).toEqual(["rotated", "rotated", "rotated"]);
    answers[0]!("retired");
    await older;
    expect(await reader.get()).toBe("rotated");
    expect(answers).toHaveLength(2);
  });

  it("reads the store again after a read that threw before it answered a promise", async () => {
    let down = true;
    const reader = createModelCredentialReader({
      name: "model-api-key",
      store: {
        read: () => {
          if (down) throw new Error("the store is down");
          return Promise.resolve({ value: "rotated" });
        },
      },
    });
    await expect(reader.get()).rejects.toThrow("the store is down");
    await expect(reader.refresh()).rejects.toThrow("the store is down");
    down = false;
    expect(await reader.get()).toBe("rotated");
  });

  it("does not cache a read a refresh overtook, though the refresh fails", async () => {
    const answers: { resolve(value: string): void; reject(error: Error): void }[] = [];
    const reader = createModelCredentialReader({
      name: "model-api-key",
      store: { read: () => new Promise((resolve, reject) => answers.push({ resolve: (value) => resolve({ value }), reject })) },
    });
    const older = reader.get();
    const refresh = reader.refresh();
    answers[1]?.reject(new Error("the store is down"));
    answers[0]!.resolve("retired");
    await older;
    await expect(refresh).rejects.toThrow("the store is down");
    const next = reader.get();
    answers[2]!.resolve("rotated");
    expect(await next).toBe("rotated");
  });

  it("does not re-read the store for an error that is not a refusal", async () => {
    let reads = 0;
    const reader = createModelCredentialReader({
      name: ENTRY.name,
      store: { read: async () => ({ value: `value-${String(++reads)}` }) },
    });
    const failure = new Error("timeout");
    await expect(withModelCredential(reader, async () => Promise.reject(failure), (error) => error instanceof Unauthorized)).rejects.toBe(failure);
    expect(reads).toBe(1);
  });

  it("reports each store read by name and version, never with the value", async () => {
    const store = createMemorySecretStore([ENTRY], { [ENTRY.name]: "sentinel-value-1f2e" });
    const reports: ModelCredentialRead[] = [];
    let reported: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      reported = resolve;
    });
    const reader = createModelCredentialReader({
      name: ENTRY.name,
      store,
      onRead: async (read) => {
        reports.push(read);
        reported();
      },
    });
    await reader.get();
    await done;
    expect(reports).toEqual([{ name: ENTRY.name, version: "1" }]);
    expect(JSON.stringify(reports)).not.toContain("sentinel-value-1f2e");
  });

  it("answers the model call when the read report fails", async () => {
    const store = createMemorySecretStore([ENTRY], { [ENTRY.name]: "value" });
    const reader = createModelCredentialReader({ name: ENTRY.name, store, onRead: async () => Promise.reject(new Error("kernel down")) });
    expect(await reader.get()).toBe("value");
    expect(await reader.refresh()).toBe("value");
  });

  it("leaves no report pending once a fresh read resolves, so a host frozen after the call loses none", async () => {
    const store = createMemorySecretStore([ENTRY], { [ENTRY.name]: "value" });
    let pending = 0;
    let started = 0;
    const reader = createModelCredentialReader({
      name: ENTRY.name,
      store,
      ttlMs: 60_000,
      now: () => 0,
      onRead: async () => {
        started += 1;
        pending += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        pending -= 1;
      },
    });
    const both = await Promise.all([reader.get(), reader.get()]);
    expect(both).toEqual(["value", "value"]);
    expect({ started, pending }).toEqual({ started: 1, pending: 0 });
    await store.write(ENTRY.name, "rotated");
    expect(await reader.refresh()).toBe("rotated");
    expect({ started, pending }).toEqual({ started: 2, pending: 0 });
    // Inside the TTL the cached value answers with no store read and no report.
    expect(await reader.get()).toBe("rotated");
    expect(started).toBe(2);
  });

  it("answers within its own bound when the read report never settles", async () => {
    vi.useFakeTimers();
    try {
      const store = createMemorySecretStore([ENTRY], { [ENTRY.name]: "value" });
      const reader = createModelCredentialReader({ name: ENTRY.name, store, onRead: () => new Promise(() => undefined) });
      let answer: string | undefined;
      const read = reader.get().then((value) => (answer = value));
      await vi.advanceTimersByTimeAsync(DEFAULT_KERNEL_FETCH_TIMEOUT_MS - 1);
      expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await read;
      expect(answer).toBe("value");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the in-memory secret store", () => {
  it("refuses a name outside its credentials, as a narrowed host credential does", async () => {
    const store = createMemorySecretStore([ENTRY]);
    await expect(store.write("another-secret", "value")).rejects.toBeInstanceOf(SecretNotHeld);
    await expect(store.read(ENTRY.name)).rejects.toBeInstanceOf(SecretNotHeld);
    expect(await store.write(ENTRY.name, "value")).toEqual({ version: "1" });
    expect(await store.write(ENTRY.name, "value-2")).toEqual({ version: "2" });
  });
});

describe("the kernel read report", () => {
  it("posts the name and version under the service token, and names a refusal by its code", async () => {
    const requests: { url: string; body: string; authorization: string | null }[] = [];
    let status = 200;
    const report = createKernelModelCredentialReport({
      endpoint: `https://kernel.example.test${KERNEL_MODEL_CREDENTIAL_READ_PATH}`,
      serviceToken: async () => "service-token",
      logger: captureLogger(),
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        requests.push({ url: String(input), body: String(init?.body), authorization: headers.get("authorization") });
        return new Response(JSON.stringify(status === 200 ? { name: ENTRY.name } : { code: "not_found" }), {
          status,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await report({ name: ENTRY.name, version: "3" });
    expect(requests).toEqual([
      {
        url: "https://kernel.example.test/v1/model-credentials/reads",
        body: JSON.stringify({ name: ENTRY.name, version: "3" }),
        authorization: "Bearer service-token",
      },
    ]);
    status = 404;
    await expect(report({ name: ENTRY.name })).rejects.toEqual(new ModelCredentialReportRefused(404, "not_found"));
  });

  it("logs one line when the token mint throws, and one for a 4xx refusal, with no secret in either", async () => {
    const tokenSecret = "service-token-secret-7c3d";
    const logger = captureLogger();
    const minting = createKernelModelCredentialReport({
      endpoint: `https://kernel.example.test${KERNEL_MODEL_CREDENTIAL_READ_PATH}`,
      serviceToken: async () => {
        throw new Error(`the mint failed for ${tokenSecret}`);
      },
      logger,
      fetch: async () => {
        throw new Error("unreachable: the token mint failed first");
      },
    });
    await expect(minting({ name: ENTRY.name, version: "3" })).rejects.toBeInstanceOf(KernelUnreachable);
    expect(logger.events("outbound_call_failed")).toHaveLength(1);
    logger.expectEvent("outbound_call_failed", { method: "POST", target: "kernel_model_credential", reason: "token" });

    const refused = createKernelModelCredentialReport({
      endpoint: `https://kernel.example.test${KERNEL_MODEL_CREDENTIAL_READ_PATH}`,
      serviceToken: async () => tokenSecret,
      logger,
      fetch: async () =>
        new Response(JSON.stringify({ code: "not_found", detail: "body-detail-4e5f" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(refused({ name: ENTRY.name })).rejects.toEqual(new ModelCredentialReportRefused(404, "not_found"));
    const lines = logger.events("outbound_call_failed");
    expect(lines).toHaveLength(2);
    logger.expectEvent("outbound_call_failed", { method: "POST", target: "kernel_model_credential", reason: "refused", status: 404 });
    // `SEC-05`: the token, the mint's message and the kernel's detail reach no line.
    const written = JSON.stringify(logger.lines);
    expect(written).not.toContain(tokenSecret);
    expect(written).not.toContain("body-detail-4e5f");
    expect(written).not.toContain("the mint failed");
  });

  // The bug: a peer's refusal code was written to the log line at whatever length it sent.
  it("bounds the refusal code it logs to 64 characters", async () => {
    const logger = captureLogger();
    const report = createKernelModelCredentialReport({
      endpoint: `https://kernel.example.test${KERNEL_MODEL_CREDENTIAL_READ_PATH}`,
      serviceToken: async () => "svc_tok",
      logger,
      fetch: async () => new Response(JSON.stringify({ code: "x".repeat(5000) }), { status: 400, headers: { "content-type": "application/json" } }),
    });
    await expect(report({ name: ENTRY.name })).rejects.toBeInstanceOf(ModelCredentialReportRefused);
    expect(JSON.stringify(logger.lines)).not.toContain("x".repeat(65));
  });
});
