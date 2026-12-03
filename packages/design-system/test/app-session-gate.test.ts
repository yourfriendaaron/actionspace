/**
 * `gateSessionFetch` (`./app`), the page's side of the web session's refresh:
 * once the session is due, one call goes alone and the rest wait for it, each
 * for at most the bound and never past its own signal; otherwise, and before
 * any answer said when the session is due, every call goes at once.
 */
import { describe, expect, it, vi } from "vitest";
import { REFRESH_OVERLAP } from "@yourfriendaaron/capability/jwt";
import { SESSION_DUE_HEADER as KIT_HEADER } from "@yourfriendaaron/capability/web-session";
import { LEADER_WAIT_MS, SESSION_DUE_HEADER, gateSessionFetch } from "../src/app/session-gate.js";

interface Pending {
  url: string;
  answer: (dueIn?: number) => void;
  fail: () => void;
}

function fakeFetch() {
  const pending: Pending[] = [];
  const fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    new Promise((resolve, reject) => {
      if (init?.signal?.aborted === true) {
        reject(new DOMException("aborted", "AbortError"));
        return;
      }
      pending.push({
        url: String(input),
        answer: (dueIn) => resolve(new Response("{}", { headers: dueIn === undefined ? {} : { [SESSION_DUE_HEADER]: String(dueIn) } })),
        fail: () => reject(new TypeError("network")),
      });
    });
  return { fetch, pending };
}

const settle = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A gate whose session went due: its first answer said 10 s, and the clock moved past it. */
async function dueGate(waitMs?: number) {
  let clock = 0;
  const { fetch, pending } = fakeFetch();
  const gated = gateSessionFetch(fetch, { now: () => clock, origin: undefined, ...(waitMs === undefined ? {} : { waitMs }) });
  const first = gated("/v1/first");
  await settle();
  pending[0]?.answer(10);
  await first;
  clock = 10_000;
  return { gated, pending };
}

describe("gateSessionFetch", () => {
  it("names the header the kit sets, and waits well inside the kernel's overlap window", () => {
    expect(SESSION_DUE_HEADER).toBe(KIT_HEADER);
    expect(LEADER_WAIT_MS).toBeLessThanOrEqual((REFRESH_OVERLAP.seconds * 1000) / 2);
  });

  it("sends a burst at once before any answer said when the session is due, since the document load refreshed it", async () => {
    const { fetch, pending } = fakeFetch();
    const gated = gateSessionFetch(fetch, { now: () => 0, origin: undefined });
    void Promise.all(Array.from({ length: 12 }, (_, i) => gated(`/v1/${String(i)}`)));
    await settle();
    expect(pending).toHaveLength(12);
  });

  it("sends a burst at once while the session is not due", async () => {
    let clock = 0;
    const { fetch, pending } = fakeFetch();
    const gated = gateSessionFetch(fetch, { now: () => clock, origin: undefined });
    const first = gated("/v1/first");
    await settle();
    pending[0]?.answer(840);
    await first;
    clock = 839_000;
    void Promise.all(Array.from({ length: 12 }, (_, i) => gated(`/v1/${String(i)}`)));
    await settle();
    expect(pending).toHaveLength(13);
  });

  it("sends the first of a burst alone once the session is due, then the rest together", async () => {
    const { gated, pending } = await dueGate();
    const burst = Array.from({ length: 12 }, (_, i) => gated(`/v1/${String(i)}`));
    await settle();
    expect(pending.map((p) => p.url)).toEqual(["/v1/first", "/v1/0"]);
    pending[1]?.answer(840);
    await settle();
    expect(pending).toHaveLength(13);
    for (const p of pending.slice(2)) p.answer(840);
    expect(await Promise.all(burst)).toHaveLength(12);
  });

  it("hands the lead to the next call when the one alone fails", async () => {
    const { gated, pending } = await dueGate();
    const burst = Array.from({ length: 5 }, (_, i) => gated(`/v1/${String(i)}`).catch(() => "failed"));
    await settle();
    expect(pending).toHaveLength(2);
    pending[1]?.fail();
    await settle();
    expect(pending).toHaveLength(3);
    pending[2]?.answer(840);
    await settle();
    expect(pending).toHaveLength(6);
    for (const p of pending.slice(3)) p.answer(840);
    expect(await Promise.all(burst)).toContain("failed");
  });

  it("releases the waiting calls once the bound passes while the call alone is still held, and gates no later call", async () => {
    const { gated, pending } = await dueGate(20);
    void gated("/v1/held");
    void Promise.all([gated("/v1/a"), gated("/v1/b")]);
    await settle();
    expect(pending.map((p) => p.url)).toEqual(["/v1/first", "/v1/held"]);
    await vi.waitFor(() => expect(pending.map((p) => p.url)).toEqual(["/v1/first", "/v1/held", "/v1/a", "/v1/b"]));
    void gated("/v1/later");
    await settle();
    expect(pending.map((p) => p.url)).toContain("/v1/later");
  });

  it("lets a waiting call go as soon as its own signal aborts", async () => {
    const { gated, pending } = await dueGate();
    void gated("/v1/held");
    const controller = new AbortController();
    const waiting = gated("/v1/mine", { signal: controller.signal });
    await settle();
    expect(pending).toHaveLength(2);
    controller.abort();
    await expect(waiting).rejects.toThrow(/aborted/);
    expect(pending).toHaveLength(2);
  });

  it("neither gates nor reads a call to another origin, such as an upload to object storage", async () => {
    let clock = 0;
    const { fetch, pending } = fakeFetch();
    const gated = gateSessionFetch(fetch, { now: () => clock, origin: "https://app.test" });
    const first = gated("https://app.test/v1/first");
    await settle();
    pending[0]?.answer(10);
    await first;
    clock = 10_000;
    const held = gated("/v1/held");
    const upload = gated("https://bucket.s3.amazonaws.com/obj");
    const second = gated("https://app.test/v1/second");
    await settle();
    expect(pending.map((p) => p.url)).toEqual(["https://app.test/v1/first", "/v1/held", "https://bucket.s3.amazonaws.com/obj"]);
    pending[2]?.answer();
    await upload;
    await settle();
    expect(pending).toHaveLength(3);
    pending[1]?.answer(840);
    await Promise.all([held, settle()]);
    expect(pending.map((p) => p.url)).toContain("https://app.test/v1/second");
    pending[3]?.answer(840);
    await second;
  });

  it("stops gating after an answer with no live session", async () => {
    const { gated, pending } = await dueGate();
    const lone = gated("/v1/lone");
    await settle();
    pending[1]?.answer();
    await lone;
    void Promise.all([gated("/v1/a"), gated("/v1/b"), gated("/v1/c")]);
    await settle();
    expect(pending).toHaveLength(5);
  });
});
