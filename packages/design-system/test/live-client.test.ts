/**
 * The live client: the poll's cadence and conditions, the build headers, the
 * invalidation by type, the 426 path and the chunk-error cooldown. A fake
 * fetch, fake targets and fake timers stand in for the browser.
 */

import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi, type Mock } from "vitest";
import { fixtureUiBuild } from "@yourfriendaaron/capability/testing";
import { renderShellHtml } from "@yourfriendaaron/capability/ui-shell";

import {
  DEFAULT_READ_TIMEOUT_MS,
  LIVE_POLL_JITTER_MS,
  LIVE_REFUSED_RETRY_MS,
  LIVE_POLL_MS,
  createLiveClient,
  type LiveEvent,
  type LiveEventListener,
  type LiveEventTarget,
  type LiveFetch,
  type LiveQuery,
  type LiveQueryClient,
  type LiveQueryEvent,
} from "../src/live/client.js";
import {
  DRAFT_KEY_PREFIX,
  createDraftRegistry,
  type DraftForm,
  type DraftStorage,
} from "../src/live/drafts.js";
import * as live from "../src/live/index.js";
import { onReadAgain, onSessionEnd, readStopped } from "../src/live/resources.js";
import { CHUNK_RELOAD_COOLDOWN_MS, LIVE_IDLE_MS, LIVE_RELOAD_JITTER_MS } from "../src/live/reload.js";

const BUILD = "7f3a.20260101.9";
const COMPAT = 4;

class FakeEvent implements LiveEvent {
  defaultPrevented = false;

  constructor(readonly type: string) {}

  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

class FakeTarget implements LiveEventTarget {
  private readonly listeners = new Map<string, Set<LiveEventListener>>();

  addEventListener(type: string, listener: LiveEventListener): void {
    const set = this.listeners.get(type) ?? new Set<LiveEventListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: LiveEventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: FakeEvent = new FakeEvent(type)): FakeEvent {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
    return event;
  }

  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

interface FakeQuery extends LiveQuery {
  active: boolean;
}

function query(key: readonly unknown[], active = true): FakeQuery {
  return {
    queryKey: key,
    active,
    isActive() {
      return this.active;
    },
  };
}

interface FakeQueryClient {
  client: LiveQueryClient;
  invalidated: LiveQuery[];
  emit(event: LiveQueryEvent): void;
}

function fakeQueryClient(queries: FakeQuery[]): FakeQueryClient {
  const invalidated: LiveQuery[] = [];
  const listeners = new Set<(event: LiveQueryEvent) => void>();
  return {
    client: {
      getQueryCache: () => ({ getAll: () => queries }),
      getMutationCache: () => ({
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      }),
      invalidateQueries: async ({ predicate }) => {
        for (const one of queries) {
          if (predicate(one)) invalidated.push(one);
        }
      },
    },
    invalidated,
    emit(event) {
      for (const listener of listeners) listener(event);
    },
  };
}

interface Reply {
  body?: unknown;
  status?: number;
  headers?: Record<string, string>;
  /** The URL the answer came from after a redirect, as `fetch` reports it. */
  redirectedTo?: string;
}

interface Recorded {
  url: string;
  init: RequestInit | undefined;
  headers: Headers;
  /** When the request was made, on the fake clock. */
  at: number;
}

function fakeFetch(...replies: Reply[]): { fetch: LiveFetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  let index = 0;
  return {
    calls,
    fetch: async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init, headers: new Headers(init?.headers), at: Date.now() });
      // With no script, every answer is an empty change set: a test about cadence sees no failure backoff.
      const reply = replies[Math.min(index, replies.length - 1)] ?? { body: { cursor: "10", changed: [] } };
      index += 1;
      const response = new Response(JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
        ...(reply.headers === undefined ? {} : { headers: reply.headers }),
      });
      if (reply.redirectedTo !== undefined) {
        Object.defineProperty(response, "redirected", { value: true });
        Object.defineProperty(response, "url", { value: reply.redirectedTo });
      }
      return response;
    },
  };
}

interface ChangeServer {
  fetch: LiveFetch;
  calls: Recorded[];
  /** A write commits now: it takes the horizon's transaction id, and the horizon moves past it. */
  commit(type: string): void;
}

/**
 * A change read with the real cursor rule: no cursor answers the current
 * horizon and nothing changed; a cursor answers every mark at or above it,
 * then returns the horizon after them. A write between two reads is what a
 * cursor must not skip.
 */
function changeServer(start: string): ChangeServer {
  let horizon = BigInt(start);
  const marks: Array<{ at: bigint; type: string }> = [];
  const calls: Recorded[] = [];
  return {
    calls,
    commit(type) {
      marks.push({ at: horizon, type });
      horizon += 1n;
    },
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init, headers: new Headers(init?.headers), at: Date.now() });
      const cursor = new URL(url, "http://live.test").searchParams.get("cursor");
      const from = cursor === null ? undefined : BigInt(cursor);
      const changed =
        from === undefined
          ? []
          : [...new Set(marks.filter((mark) => mark.at >= from).map((mark) => mark.type))];
      return new Response(JSON.stringify({ cursor: String(horizon), changed }), { status: 200 });
    },
  };
}

function memoryStorage(): DraftStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

interface Setup {
  client: ReturnType<typeof createLiveClient>;
  fetcher: ReturnType<typeof fakeFetch>;
  queryClient: FakeQueryClient;
  document: FakeTarget;
  window: FakeTarget;
  reload: Mock<() => void>;
  visible: { value: boolean };
  storage: DraftStorage;
}

function setup(parts: {
  queries?: FakeQuery[];
  replies?: Reply[];
  visible?: boolean;
  storage?: DraftStorage;
  initialCursor?: string | null;
  random?: () => number;
  /** The slice's `isMutating()` count; the slice has no `isMutating` where absent. */
  mutating?: { value: number };
  /** Where given, every request but a GET stays in flight until it settles. */
  write?: Promise<void>;
}): Setup {
  const queryClient = fakeQueryClient(parts.queries ?? []);
  const { mutating, write } = parts;
  if (mutating !== undefined) queryClient.client.isMutating = () => mutating.value;
  const scripted = fakeFetch(...(parts.replies ?? []));
  // A write answers 201 once `write` settles, out of the scripted answers, so the poll's reads keep their order.
  const fetcher =
    write === undefined
      ? scripted
      : {
          calls: scripted.calls,
          fetch: (async (input, init) => {
            if ((init?.method ?? "GET") === "GET") return scripted.fetch(input, init);
            await write;
            return new Response(null, { status: 201 });
          }) as LiveFetch,
        };
  const documentTarget = new FakeTarget();
  const windowTarget = new FakeTarget();
  const reload = vi.fn<() => void>();
  const visible = { value: parts.visible ?? true };
  const storage = parts.storage ?? memoryStorage();
  const client = createLiveClient({
    queryClient: queryClient.client,
    fetch: fetcher.fetch,
    build: BUILD,
    compat: COMPAT,
    resourceTypes: ["billing.invoices", "work.projects", "work.reports"],
    ...(parts.initialCursor === null ? {} : { initialCursor: parts.initialCursor ?? "10" }),
    reload,
    storage,
    random: parts.random ?? (() => 0),
    isVisible: () => visible.value,
    documentTarget,
    windowTarget,
  });
  return {
    client,
    fetcher,
    queryClient,
    document: documentTarget,
    window: windowTarget,
    reload,
    visible,
    storage,
  };
}

function formWithTitle(page: Window, value: string): DraftForm {
  // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is a literal in this file, never ingested input
  page.document.body.innerHTML = `<form><input name="title" value="${value}"></form>`;
  const form = page.document.querySelector("form");
  if (form === null) throw new Error("the fixture form did not render");
  return form as unknown as DraftForm;
}

function titleValue(form: DraftForm): string {
  return form.elements[0]?.value ?? "";
}

function setTitle(form: DraftForm, value: string): void {
  const control = form.elements[0];
  if (control !== undefined) control.value = value;
}

/** Lets the poll's promise chain finish without moving the clock. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(0));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the change read", () => {
  it("sends the bundle's stamps and the watch types of active queries", async () => {
    const parts = setup({
      queries: [
        query(["billing.invoices"]),
        query(["billing.invoices", "1"]),
        query(["work.projects"]),
        query(["admin.settings"]),
        query(["work.reports"], false),
      ],
      replies: [{ body: { cursor: "11", changed: [] } }],
    });
    parts.client.start();
    await settle();
    parts.client.stop();

    expect(parts.fetcher.calls).toHaveLength(1);
    expect(parts.fetcher.calls[0]?.url).toBe("/v1/changes?cursor=10&types=billing.invoices,work.projects");
    expect(parts.fetcher.calls[0]?.headers.get("Actionspace-Client-Build")).toBe(BUILD);
    expect(parts.fetcher.calls[0]?.headers.get("Actionspace-Client-Compat")).toBe(String(COMPAT));
  });

  it("sends no cursor on a fresh page's first read, then the one it was answered", async () => {
    const parts = setup({
      initialCursor: null,
      queries: [query(["billing.invoices"])],
      replies: [{ body: { cursor: "11", changed: [] } }, { body: { cursor: "12", changed: [] } }],
    });
    parts.client.start();
    await settle();
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    await settle();
    parts.client.stop();

    // The page's horizon is taken over every watchable type, active query or not.
    expect(parts.fetcher.calls[0]?.url).toBe("/v1/changes?types=billing.invoices,work.projects,work.reports");
    expect(parts.fetcher.calls[1]?.url).toBe("/v1/changes?cursor=11&types=billing.invoices");
    expect(parts.queryClient.invalidated).toEqual([]);
  });

  it("takes its horizon before a query is watched, so a late write is still reported", async () => {
    const queries: FakeQuery[] = [];
    const queryClient = fakeQueryClient(queries);
    const server = changeServer("10");
    const client = createLiveClient({
      queryClient: queryClient.client,
      fetch: server.fetch,
      build: BUILD,
      compat: COMPAT,
      resourceTypes: ["billing.invoices", "work.projects", "work.reports"],
      reload: () => {},
      storage: memoryStorage(),
      random: () => 0,
      isVisible: () => true,
      documentTarget: new FakeTarget(),
      windowTarget: new FakeTarget(),
    });

    client.start();
    await settle();
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]?.url).toBe("/v1/changes?types=billing.invoices,work.projects,work.reports");

    // A write commits after the page's horizon, then the list that shows it mounts.
    server.commit("billing.invoices");
    queries.push(query(["billing.invoices"]));
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    await settle();

    expect(server.calls[1]?.url).toBe("/v1/changes?cursor=10&types=billing.invoices");
    expect(queryClient.invalidated.map((one) => one.queryKey)).toEqual([["billing.invoices"]]);
    client.stop();
  });

  // Catches a write between the screens' first reads and a horizon taken late, which no cursor reports.
  it.each(["the page opened hidden", "the first read failed", "the start read was refused until a role was granted"] as const)("reads the watched screens again when %s", async (why) => {
    const queries = [query(["billing.invoices"]), query(["work.projects"], false)];
    const queryClient = fakeQueryClient(queries);
    const server = changeServer("10");
    const documentTarget = new FakeTarget();
    let visible = why !== "the page opened hidden";
    let answers = why === "the page opened hidden";
    const client = createLiveClient({
      queryClient: queryClient.client,
      fetch: async (input, init) => (answers ? server.fetch(input, init) : new Response(null, { status: why === "the first read failed" ? 503 : 403 })),
      build: BUILD,
      compat: COMPAT,
      resourceTypes: ["billing.invoices", "work.projects"],
      storage: memoryStorage(),
      random: () => 0,
      isVisible: () => visible,
      documentTarget,
      windowTarget: new FakeTarget(),
    });
    client.start();
    await settle();
    server.commit("billing.invoices");
    visible = true;
    answers = true;
    documentTarget.dispatch("visibilitychange");
    await vi.advanceTimersByTimeAsync(LIVE_REFUSED_RETRY_MS + LIVE_POLL_MS);
    await settle();
    expect(queryClient.invalidated.map((one) => one.queryKey)).toEqual([["billing.invoices"]]);
    client.stop();
  });

  // Catches a page that opens as it should reading every screen twice, StrictMode's second start included.
  it("reads nothing again when the horizon answers as the page opens, after a start undone at once too", async () => {
    const parts = setup({ initialCursor: null, queries: [query(["billing.invoices"])], replies: [{ body: { cursor: "11", changed: [] } }] });
    parts.client.start();
    parts.client.stop();
    parts.client.start();
    await settle();
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    await settle();
    parts.client.stop();
    expect(parts.fetcher.calls.at(-1)?.url).toContain("cursor=11");
    expect(parts.queryClient.invalidated).toEqual([]);
  });

  // Catches a burst of writes costing a refetch per write (DSN-18): 5,000 marks of one type are one refetch per poll.
  it("refetches a type once per poll however many of its writes land between two reads", async () => {
    const queries = [query(["billing.invoices"]), query(["billing.invoices", "1"]), query(["work.projects"])];
    const queryClient = fakeQueryClient(queries);
    const passes: string[][] = [];
    const invalidate = queryClient.client.invalidateQueries;
    queryClient.client.invalidateQueries = async (filters) => {
      passes.push([...new Set(queries.filter((one) => filters.predicate(one)).map((one) => String(one.queryKey[0])))]);
      await invalidate(filters);
    };
    const server = changeServer("10");
    const client = createLiveClient({
      queryClient: queryClient.client,
      fetch: server.fetch,
      build: BUILD,
      compat: COMPAT,
      resourceTypes: ["billing.invoices", "work.projects"],
      reload: () => {},
      storage: memoryStorage(),
      random: () => 0,
      isVisible: () => true,
      documentTarget: new FakeTarget(),
      windowTarget: new FakeTarget(),
    });
    client.start();
    await settle();

    for (let write = 0; write < 5_000; write += 1) server.commit("billing.invoices");
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    await settle();
    expect(passes).toEqual([["billing.invoices"]]);

    // The next poll, with no write since, refetches nothing; another burst is one more refetch.
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    await settle();
    for (let write = 0; write < 5_000; write += 1) server.commit("billing.invoices");
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    await settle();
    client.stop();

    expect(server.calls).toHaveLength(4);
    expect(passes).toEqual([["billing.invoices"], ["billing.invoices"]]);
  });

  it("advances its cursor from the answer", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [{ body: { cursor: "11", changed: [] } }, { body: { cursor: "12", changed: [] } }],
    });
    parts.client.start();
    await settle();
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    await settle();
    parts.client.stop();

    expect(parts.fetcher.calls[1]?.url).toBe("/v1/changes?cursor=11&types=billing.invoices");
  });

  it("reads nothing while the page is hidden", async () => {
    const parts = setup({ queries: [query(["billing.invoices"])], visible: false });
    parts.client.start();
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS * 3);
    expect(parts.fetcher.calls).toHaveLength(0);

    parts.visible.value = true;
    parts.document.dispatch("visibilitychange");
    await settle();
    expect(parts.fetcher.calls).toHaveLength(1);
    parts.client.stop();
  });

  it("takes the horizon once, then reads nothing while no active query is watchable", async () => {
    const parts = setup({
      initialCursor: null,
      queries: [query(["admin.settings"])],
      replies: [{ body: { cursor: "10", changed: [] } }],
    });
    parts.client.start();
    await settle();
    expect(parts.fetcher.calls).toHaveLength(1);
    expect(parts.fetcher.calls[0]?.url).toBe("/v1/changes?types=billing.invoices,work.projects,work.reports");

    await vi.advanceTimersByTimeAsync((LIVE_POLL_MS + LIVE_POLL_JITTER_MS) * 2);
    expect(parts.fetcher.calls).toHaveLength(1);
    parts.client.stop();
  });

  it("takes its horizon from the watched types when the start read is refused, then waits", async () => {
    const parts = setup({
      initialCursor: null,
      queries: [query(["billing.invoices"])],
      replies: [{ status: 403, body: { code: "forbidden" } }],
    });
    parts.client.start();
    await settle();

    // The full watchable list is refused once; the watched types are the fallback.
    expect(parts.fetcher.calls.map((one) => one.url)).toEqual([
      "/v1/changes?types=billing.invoices,work.projects,work.reports",
      "/v1/changes?types=billing.invoices",
    ]);
    // That read was refused too: the unchanged set is not read again at the poll rate.
    await vi.advanceTimersByTimeAsync((LIVE_POLL_MS + LIVE_POLL_JITTER_MS) * 3);
    expect(parts.fetcher.calls).toHaveLength(2);
    parts.client.stop();
  });

  it("reads again once a refusal lapses, so a role granted to an open page is read without a reload", async () => {
    const parts = setup({
      initialCursor: null,
      queries: [query(["billing.invoices"])],
      replies: [
        { status: 403, body: { code: "forbidden" } },
        { status: 403, body: { code: "forbidden" } },
        { body: { cursor: "12", changed: [] } },
        { body: { cursor: "13", changed: ["billing.invoices"] } },
      ],
    });
    parts.client.start();
    await settle();
    expect(parts.fetcher.calls).toHaveLength(2);

    // The grant lands; within one refusal lapse and a poll the page reads again.
    await vi.advanceTimersByTimeAsync(LIVE_REFUSED_RETRY_MS + LIVE_POLL_MS + LIVE_POLL_JITTER_MS);
    await settle();
    expect(parts.fetcher.calls.map((one) => one.url)[2]).toBe("/v1/changes?types=billing.invoices,work.projects,work.reports");
    // Its horizon is taken, so it follows changes at the poll rate from here.
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS + LIVE_POLL_JITTER_MS);
    await settle();
    expect(parts.fetcher.calls[3]?.url).toBe("/v1/changes?cursor=12&types=billing.invoices");
    parts.client.stop();
  });

  it("reads the watched horizon once when the watched set changes after a refusal", async () => {
    const queries = [query(["billing.invoices"])];
    const parts = setup({
      initialCursor: null,
      queries,
      replies: [{ status: 403, body: { code: "forbidden" } }],
    });
    parts.client.start();
    await settle();
    expect(parts.fetcher.calls).toHaveLength(2);

    queries.push(query(["work.projects"]));
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    await settle();
    expect(parts.fetcher.calls.map((one) => one.url).slice(2)).toEqual([
      "/v1/changes?types=billing.invoices,work.projects",
    ]);

    await vi.advanceTimersByTimeAsync((LIVE_POLL_MS + LIVE_POLL_JITTER_MS) * 2);
    expect(parts.fetcher.calls).toHaveLength(3);
    parts.client.stop();
  });

  // DSN-20: a poll backs off with full jitter on failure and waits out Retry-After, both capped at 5 min.
  it.each([401, 408, 500, 503])("backs off after a start read answered %i, never retrying at the poll rate", async (status) => {
    const parts = setup({
      initialCursor: null,
      queries: [query(["billing.invoices"])],
      replies: [{ status }, { body: { cursor: "11", changed: [] } }],
      random: () => 1,
    });
    parts.client.start();
    await settle();
    // One failure doubles the 10 s interval; the top roll draws all of it.
    await vi.advanceTimersByTimeAsync(19_999);
    expect(parts.fetcher.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    parts.client.stop();

    expect(parts.fetcher.calls.map((call) => call.url)).toEqual([
      "/v1/changes?types=billing.invoices,work.projects,work.reports",
      "/v1/changes?types=billing.invoices,work.projects,work.reports",
    ]);
  });

  /** An app whose change read and list each answer the status given, and the change reads it was sent. */
  function sessionServer(queries: FakeQuery[]): { client: ReturnType<typeof createLiveClient>; status: { changes: number; list: number }; changeReads: () => number } {
    const status = { changes: 401, list: 401 };
    let reads = 0;
    const client = createLiveClient({
      queryClient: fakeQueryClient(queries).client,
      fetch: async (input) => {
        const changes = String(input).startsWith("/v1/changes");
        if (changes) reads += 1;
        return new Response(JSON.stringify({ cursor: "11", changed: [] }), { status: changes ? status.changes : status.list });
      },
      build: BUILD,
      compat: COMPAT,
      resourceTypes: ["billing.invoices", "work.projects"],
      reload: () => {},
      storage: memoryStorage(),
      random: () => 1,
      isVisible: () => true,
      documentTarget: new FakeTarget(),
      windowTarget: new FakeTarget(),
    });
    return { client, status, changeReads: () => reads };
  }

  it("reads changes at once when a page refused with 401 gains a session and its first watched list answers", async () => {
    const queries: FakeQuery[] = [];
    const page = sessionServer(queries);
    page.client.start();
    // At the top roll the reads are 20, 40, 80, 160 and then 300 s apart.
    await vi.advanceTimersByTimeAsync(700_000);
    const refused = page.changeReads();
    page.status.changes = 200;
    page.status.list = 200;
    // An answer with no watched query mounted says nothing about the list's session.
    await page.client.fetch("/api/display/session");
    await settle();
    expect(page.changeReads()).toBe(refused);
    queries.push(query(["billing.invoices"]));
    await page.client.fetch("/v1/invoices");
    await settle();
    expect(page.changeReads()).toBe(refused + 1);
    // The answered read returns the poll to its interval.
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS + LIVE_POLL_JITTER_MS);
    page.client.stop();
    expect(page.changeReads()).toBe(refused + 2);
  });

  it("asks once per watched query while lists answer and the change read is still refused with 401", async () => {
    const queries = [query(["billing.invoices"])];
    const page = sessionServer(queries);
    page.status.list = 200;
    page.client.start();
    await settle();
    expect(page.changeReads()).toBe(1);
    for (let read = 0; read < 5; read += 1) {
      await page.client.fetch("/v1/invoices");
      await settle();
    }
    expect(page.changeReads()).toBe(2);
    queries.push(query(["work.projects"]));
    await page.client.fetch("/v1/projects");
    await page.client.fetch("/v1/projects");
    await settle();
    page.client.stop();
    expect(page.changeReads()).toBe(3);
  });

  it("keeps a signed-out page's backoff: a list answered 401 asks for no change read", async () => {
    const page = sessionServer([query(["billing.invoices"])]);
    page.client.start();
    await settle();
    await page.client.fetch("/v1/invoices");
    await vi.advanceTimersByTimeAsync(19_999);
    expect(page.changeReads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    page.client.stop();
    expect(page.changeReads()).toBe(2);
  });

  it("backs off with full jitter on failure, waits out a 429's Retry-After, and returns to the interval (DSN-20)", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      random: () => 0.5,
      replies: [
        { status: 503 },
        { status: 502 },
        { status: 429, headers: { "Retry-After": "120" } },
        { body: { cursor: "11", changed: [] } },
      ],
    });
    parts.client.start();
    await vi.advanceTimersByTimeAsync(200_000);
    parts.client.stop();
    // A half roll draws half of each failure's window: 10 s of 20 s, 20 s of
    // 40 s, then the 120 s Retry-After over 40 s of 80 s, then the 10 s
    // interval plus half its 2 s jitter.
    expect(parts.fetcher.calls.map((call) => call.at)).toEqual([
      0, 10_000, 30_000, 150_000, 161_000, 172_000, 183_000, 194_000,
    ]);
  });

  // Catches a Retry-After of an hour parking an open page that long: it is honoured up to the 5 min cap.
  it("waits out a Retry-After only up to five minutes", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [{ status: 429, headers: { "Retry-After": "3600" } }, { body: { cursor: "11", changed: [] } }],
    });
    parts.client.start();
    await settle();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(parts.fetcher.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(parts.fetcher.calls).toHaveLength(2);
    parts.client.stop();
  });

  it("waits out a Retry-After given as an HTTP date", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [
        { status: 503, headers: { "Retry-After": new Date(300_000).toUTCString() } },
        { body: { cursor: "11", changed: [] } },
      ],
    });
    parts.client.start();
    await settle();
    await vi.advanceTimersByTimeAsync(299_999);
    expect(parts.fetcher.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(parts.fetcher.calls).toHaveLength(2);
    parts.client.stop();
  });
});

describe("the poll cadence", () => {
  it("reads every 10 s plus up to 2 s of jitter while visible", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      random: () => 1,
      replies: [{ body: { cursor: "10", changed: [] } }],
    });
    parts.client.start();
    await settle();
    expect(parts.fetcher.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(11_999);
    expect(parts.fetcher.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(parts.fetcher.calls).toHaveLength(2);
    parts.client.stop();
  });

  it("polls when the page becomes visible, when the network returns, and after its own mutation", async () => {
    const parts = setup({ queries: [query(["billing.invoices"])] });
    parts.client.start();
    await settle();
    expect(parts.fetcher.calls).toHaveLength(1);

    parts.document.dispatch("visibilitychange");
    await settle();
    expect(parts.fetcher.calls).toHaveLength(2);

    parts.window.dispatch("online");
    await settle();
    expect(parts.fetcher.calls).toHaveLength(3);

    parts.queryClient.emit({ type: "updated", action: { type: "success" } });
    await settle();
    expect(parts.fetcher.calls).toHaveLength(4);
    parts.client.stop();
  });

  it("does not poll after a failed or pending mutation", async () => {
    const parts = setup({ queries: [query(["billing.invoices"])] });
    parts.client.start();
    await settle();

    parts.queryClient.emit({ type: "pending" });
    parts.queryClient.emit({ type: "updated", action: { type: "error" } });
    await settle();
    expect(parts.fetcher.calls).toHaveLength(1);
    parts.client.stop();
  });

  it("reads changes once after its own write through the wrapped fetch", async () => {
    const parts = setup({ queries: [query(["billing.invoices"])] });
    parts.client.start();
    await settle();
    const reads = () => parts.fetcher.calls.filter((call) => call.url.startsWith("/v1/changes"));
    expect(reads()).toHaveLength(1);

    const response = await parts.client.fetch("/v1/invoices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "N" }),
    });
    expect(response.ok).toBe(true);
    await settle();
    // The POST itself, then exactly one change read — not the next poll's.
    expect(parts.fetcher.calls).toHaveLength(3);
    expect(reads()).toHaveLength(2);
    expect(reads()[1]?.url).toContain("types=billing.invoices");
    parts.client.stop();
  });

  it("does not read changes after a GET through the wrapped fetch", async () => {
    const parts = setup({ queries: [query(["billing.invoices"])] });
    parts.client.start();
    await settle();
    await parts.client.fetch("/v1/invoices");
    await settle();
    expect(parts.fetcher.calls).toHaveLength(2);
    parts.client.stop();
  });

  it("stops its timers and listeners on stop", async () => {
    const parts = setup({ queries: [query(["billing.invoices"])] });
    parts.client.start();
    await settle();
    parts.client.stop();

    parts.document.dispatch("visibilitychange");
    parts.window.dispatch("online");
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS * 3);
    expect(parts.fetcher.calls).toHaveLength(1);
    expect(parts.document.count("visibilitychange")).toBe(0);
    expect(parts.window.count("online")).toBe(0);
  });
});

describe("a changed type", () => {
  it("invalidates exactly the queries whose first key is that type", async () => {
    const parts = setup({
      queries: [
        query(["billing.invoices"]),
        query(["billing.invoices", "1"], false),
        query(["billing.invoices_archive"]),
        query(["work.projects"]),
        query(["work.reports"]),
      ],
      replies: [{ body: { cursor: "11", changed: ["billing.invoices", "billing.unknown"] } }],
    });
    parts.client.start();
    await settle();
    parts.client.stop();

    expect(parts.queryClient.invalidated.map((one) => one.queryKey)).toEqual([
      ["billing.invoices"],
      ["billing.invoices", "1"],
    ]);
  });

  it("leaves every query alone when no type changed", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [{ body: { cursor: "11", changed: [] } }],
    });
    parts.client.start();
    await settle();
    parts.client.stop();
    expect(parts.queryClient.invalidated).toEqual([]);
  });
});

describe("a different build stamp", () => {
  it("waits for 30 s idle, then the jitter, before reloading", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [{ body: { cursor: "11", changed: [] }, headers: { "Actionspace-Build": "new" } }],
    });
    parts.client.start();
    await settle();
    expect(parts.reload).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(parts.reload).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2);
    expect(parts.reload).toHaveBeenCalledTimes(1);
    parts.client.stop();
  });
});

/**
 * An app's own data hook, no TanStack Query: a plain map of the keys its
 * mounted screens read and a list of listeners for its own writes, adapted
 * to the `LiveQueryClient` slice and nothing more.
 */
function plainDataHook(keys: ReadonlyArray<readonly unknown[]>): {
  slice: live.LiveQueryClient;
  refetched: Array<readonly unknown[]>;
  saved(): void;
} {
  const mounted = new Map(keys.map((key) => [JSON.stringify(key), key]));
  const refetched: Array<readonly unknown[]> = [];
  const listeners: Array<(event: live.LiveQueryEvent) => void> = [];
  const asQuery = (queryKey: readonly unknown[]): live.LiveQuery => ({ queryKey, isActive: () => true });
  return {
    slice: {
      getQueryCache: () => ({ getAll: () => [...mounted.values()].map(asQuery) }),
      getMutationCache: () => ({
        subscribe(listener) {
          listeners.push(listener);
          return () => {
            listeners.splice(listeners.indexOf(listener), 1);
          };
        },
      }),
      invalidateQueries: async ({ predicate }) => {
        for (const key of mounted.values()) if (predicate(asQuery(key))) refetched.push(key);
      },
    },
    refetched,
    saved() {
      for (const listener of [...listeners]) listener({ type: "updated", action: { type: "success" } });
    },
  };
}

describe("the seam's declared names (live-client-seam.json)", () => {
  // Catches `./live` dropping a name the seam's change file declares: this file then fails typecheck.
  it("are every one exported from ./live", () => {
    expect(typeof live.createLiveClient).toBe("function");
    expectTypeOf<live.LiveClient>().not.toBeNever();
    expectTypeOf<live.LiveClientEvent>().not.toBeNever();
    expectTypeOf<live.LiveClientListener>().not.toBeNever();
    expectTypeOf<live.LiveClientOptions>().not.toBeNever();
    expectTypeOf<live.LiveEvent>().not.toBeNever();
    expectTypeOf<live.LiveEventListener>().not.toBeNever();
    expectTypeOf<live.LiveEventTarget>().not.toBeNever();
    expectTypeOf<live.LiveListenerOptions>().not.toBeNever();
    expectTypeOf<live.LiveQuery>().not.toBeNever();
    expectTypeOf<live.LiveQueryClient>().not.toBeNever();
    expectTypeOf<live.LiveQueryEvent>().not.toBeNever();
    expectTypeOf<live.LiveFetch>().not.toBeNever();
    expectTypeOf<live.DraftForm>().not.toBeNever();
    expectTypeOf<live.DraftRegistry>().not.toBeNever();
    expectTypeOf<live.DraftStorage>().not.toBeNever();
    expectTypeOf<live.ReloadClock>().not.toBeNever();
    expectTypeOf<live.ReloadReason>().toEqualTypeOf<"build" | "client_outdated" | "chunk">();
    expect(typeof live.useHoldReload).toBe("function");
  });
});

describe("the layer's build and reload events (onEvent)", () => {
  // Catches an app's "updating" banner or analytics missing the move: no event, or one after the page is gone.
  it("tells build_changed, then reloading before reload() runs, and nothing after unsubscribe", async () => {
    const parts = setup({ queries: [query(["billing.invoices"])], replies: [NEXT_BUILD] });
    const seen: string[] = [];
    parts.reload.mockImplementation(() => seen.push("reload()"));
    const stop = parts.client.onEvent((event) =>
      seen.push(event.type === "build_changed" ? `build_changed ${event.build}` : `reloading ${event.reason}`),
    );
    parts.client.onEvent((event) => {
      throw new Error(`a listener that throws: ${event.type}`);
    });
    const dropped: live.LiveClientEvent[] = [];
    const unsubscribe = parts.client.onEvent((event) => dropped.push(event));
    unsubscribe();
    // A listener that throws is reported as the page reports an uncaught error, never in the reload's way.
    const reported: unknown[] = [];
    vi.stubGlobal("reportError", (error: unknown) => reported.push(error));
    try {
      parts.client.start();
      await settle();
      // The same build answered again is not a second change.
      await parts.client.fetch("/v1/billing/invoices");
      parts.client.notifyNavigation();
      await vi.advanceTimersByTimeAsync(LIVE_RELOAD_JITTER_MS);
      await settle();
    } finally {
      vi.unstubAllGlobals();
    }
    parts.client.stop();

    expect(seen).toEqual(["build_changed next", "reloading build", "reload()"]);
    expect(dropped).toEqual([]);
    expect(reported).toHaveLength(2);
    expect(String(reported[0])).toContain("a listener that throws: build_changed");

    // Unsubscribed, the first listener hears nothing more.
    stop();
    const again = setup({ replies: [{ status: 426, body: { code: "client_outdated" } }] });
    const heard: string[] = [];
    const quiet = again.client.onEvent((event) => heard.push(event.type));
    quiet();
    await again.client.fetch("/v1/billing/invoices");
    expect(again.reload).toHaveBeenCalledTimes(1);
    expect(heard).toEqual([]);
  });

  it("tells reloading client_outdated on a 426 before the reload", async () => {
    const parts = setup({ replies: [{ status: 426, body: { code: "client_outdated" } }] });
    const seen: string[] = [];
    parts.reload.mockImplementation(() => seen.push("reload()"));
    parts.client.onEvent((event) => seen.push(event.type === "reloading" ? `reloading ${event.reason}` : event.type));
    await parts.client.fetch("/v1/billing/invoices");
    expect(seen).toEqual(["reloading client_outdated", "reload()"]);
  });
});

describe("the page's build (data-build)", () => {
  const STAMP = "abcdef1.0123456789ab.0123456789ab";

  /** A page as the server renders it through renderShellHtml, set as the global document while `run` runs. */
  async function onPage<T>(build: string | undefined, run: () => T | Promise<T>): Promise<T> {
    const page = new Window();
    const html = renderShellHtml({ distDir: fixtureUiBuild(), environment: "local", productName: "Acme", scriptNonce: "n", ...(build === undefined ? {} : { build }) });
    // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is renderShellHtml's own page, parsed as the browser parses it, which is what this proves
    page.document.body.innerHTML = html.slice(html.indexOf("<body>") + "<body>".length, html.indexOf("</body>"));
    vi.stubGlobal("document", page.document);
    try {
      return await run();
    } finally {
      vi.unstubAllGlobals();
    }
  }

  function pageClient(fetcher: ReturnType<typeof fakeFetch>): ReturnType<typeof createLiveClient> {
    return createLiveClient({
      queryClient: fakeQueryClient([]).client,
      fetch: fetcher.fetch,
      compat: COMPAT,
      resourceTypes: ["billing.invoices"],
      storage: memoryStorage(),
      documentTarget: new FakeTarget(),
      windowTarget: new FakeTarget(),
      reload: () => undefined,
    });
  }

  // Catches a live client that needs app code to hand it the build, or reads another value than the stamp the server put on the page: every answer would then look like a new build, or none would.
  it("takes the build renderShellHtml wrote on the page when given none, sends it, and treats only another stamp as a new build", async () => {
    const fetcher = fakeFetch({ body: {}, headers: { "Actionspace-Build": STAMP } }, { body: {}, headers: { "Actionspace-Build": "abcdef2.0123456789ab.0123456789ab" } });
    const changed: string[] = [];
    await onPage(STAMP, async () => {
      const client = pageClient(fetcher);
      client.onEvent((event) => {
        if (event.type === "build_changed") changed.push(event.build);
      });
      await client.fetch("/v1/billing/invoices");
      expect(changed).toEqual([]);
      await client.fetch("/v1/billing/invoices");
    });
    expect(fetcher.calls[0]?.headers.get("Actionspace-Client-Build")).toBe(STAMP);
    expect(changed).toEqual(["abcdef2.0123456789ab.0123456789ab"]);
  });

  // Catches a client that starts with no build to compare, so a new deploy never reloads an open page, without saying why.
  it("refuses, naming renderShellHtml's build, when neither the app nor the page names one", async () => {
    await onPage(undefined, () => {
      expect(() => pageClient(fakeFetch())).toThrow(/renderShellHtml.*build/);
    });
    expect(() => pageClient(fakeFetch())).toThrow(/renderShellHtml.*build/);
  });

  // Catches the page's stamp overriding the one the app passes, which a test or a page outside renderShellHtml relies on.
  it("prefers the build the app passes over the page's", async () => {
    const fetcher = fakeFetch({ body: {} });
    await onPage(STAMP, async () => {
      await createLiveClient({ queryClient: fakeQueryClient([]).client, fetch: fetcher.fetch, build: BUILD, compat: COMPAT, resourceTypes: [], storage: memoryStorage(), documentTarget: new FakeTarget(), windowTarget: new FakeTarget() }).fetch("/v1/x");
    });
    expect(fetcher.calls[0]?.headers.get("Actionspace-Client-Build")).toBe(BUILD);
  });
});

describe("an app with its own data hook (no TanStack Query)", () => {
  // Catches the engine reaching past the documented slice (a TanStack-only
  // field or method) or `./live` dropping `createLiveClient`: an app on its
  // own hook would then throw, miss changed data or never move to a new build.
  it("drives createLiveClient through the LiveQueryClient slice alone", async () => {
    const hook = plainDataHook([["billing.invoices"], ["billing.invoices", "7"], ["work.projects"]]);
    const fetcher = fakeFetch(
      { body: { cursor: "11", changed: ["billing.invoices"] } },
      { body: { cursor: "12", changed: [] }, headers: { "Actionspace-Build": "next" } },
    );
    const reload = vi.fn<() => void>();
    const client = live.createLiveClient({
      queryClient: hook.slice,
      fetch: fetcher.fetch,
      build: BUILD,
      compat: COMPAT,
      resourceTypes: ["billing.invoices", "work.projects"],
      initialCursor: "10",
      reload,
      storage: memoryStorage(),
      random: () => 0,
      isVisible: () => true,
      documentTarget: new FakeTarget(),
      windowTarget: new FakeTarget(),
    });
    client.start();
    await settle();

    // The changed type refetches only that type's keys.
    expect(fetcher.calls).toHaveLength(1);
    expect(hook.refetched).toEqual([["billing.invoices"], ["billing.invoices", "7"]]);

    // The app's own write is reported through the slice and read at once, not at the next poll.
    hook.saved();
    await settle();
    expect(fetcher.calls).toHaveLength(2);

    // That answer carried another build: one reload after 30 s idle and the jitter.
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(hook.refetched).toEqual([["billing.invoices"], ["billing.invoices", "7"]]);
    client.stop();
  });
});

describe("the 426 refusal", () => {
  it("snapshots drafts and reloads at once, with no timer", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [{ status: 426, body: { code: "client_outdated" } }],
    });
    const snapshot = vi.spyOn(parts.client.drafts, "snapshot");
    parts.client.start();
    await settle();

    expect(parts.reload).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(snapshot.mock.invocationCallOrder[0]).toBeLessThan(
      parts.reload.mock.invocationCallOrder[0] as number,
    );

    // A 426 from an ordinary app call takes the same path, but a second one
    // inside the reload cooldown must not reload again.
    const response = await parts.client.fetch("/v1/invoices");
    expect(response.status).toBe(426);
    expect(parts.reload).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    parts.client.stop();
  });
});

describe("a failed lazy chunk", () => {
  it("reloads once inside its 60 s cooldown", async () => {
    const parts = setup({ queries: [query(["billing.invoices"])] });
    parts.client.start();
    await settle();

    const first = parts.window.dispatch("vite:preloadError");
    expect(first.defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(parts.reload).toHaveBeenCalledTimes(1);

    // Inside the cooldown no reload is scheduled, so the event's default is left alone.
    const refused = parts.window.dispatch("vite:preloadError");
    expect(refused.defaultPrevented).toBe(false);
    await vi.advanceTimersByTimeAsync(CHUNK_RELOAD_COOLDOWN_MS - 1);
    expect(parts.reload).toHaveBeenCalledTimes(1);

    const again = parts.window.dispatch("vite:preloadError");
    expect(again.defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(parts.reload).toHaveBeenCalledTimes(2);
    parts.client.stop();
  });
});

describe("the client and draft rescue together", () => {
  it("snapshots a dirty form on a chunk reload and restores it on the next mount", async () => {
    const page = new Window();
    const parts = setup({ queries: [query(["billing.invoices"])] });
    parts.client.start();
    await settle();

    const form = formWithTitle(page, "Untitled");
    parts.client.drafts.register("invoice", form);
    setTitle(form, "Half written");
    parts.window.dispatch("vite:preloadError");
    await vi.advanceTimersByTimeAsync(1);
    expect(parts.reload).toHaveBeenCalledTimes(1);
    expect(parts.storage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toContain("Half written");
    parts.client.stop();

    const reloaded = formWithTitle(page, "Untitled");
    createDraftRegistry({ storage: parts.storage }).register("invoice", reloaded);
    expect(titleValue(reloaded)).toBe("Half written");
    expect(parts.storage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toBeNull();
  });

  // Catches one form element shown for another record judged against the first record's values: a clean form read as unsaved, holding every build reload.
  it("takes a form reused for another record as clean, and a form attached again as it was left", () => {
    const form = formWithTitle(new Window(), "Invoice A");
    const drafts = createDraftRegistry({ storage: memoryStorage() });
    const leave = drafts.register("invoice:a", form);
    setTitle(form, "Half written");
    // StrictMode detaches and attaches the same form; its typing stays unsaved.
    leave();
    const leaveAgain = drafts.register("invoice:a", form);
    expect(drafts.isDirty()).toBe(true);

    leaveAgain();
    setTitle(form, "Invoice B");
    drafts.register("invoice:b", form);
    expect(drafts.isDirty()).toBe(false);
    setTitle(form, "Half written");
    expect(drafts.isDirty()).toBe(true);
  });

  it("runs a pending build reload when the dirty draft is saved", async () => {
    const page = new Window();
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [
        { body: { cursor: "10", changed: [] }, headers: { "Actionspace-Build": BUILD } },
        { body: { cursor: "10", changed: [] }, headers: { "Actionspace-Build": "next" } },
      ],
    });
    parts.client.start();
    await settle();

    const form = formWithTitle(page, "Untitled");
    parts.client.drafts.register("invoice", form);
    setTitle(form, "Half written");
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    await settle();
    expect(parts.reload).not.toHaveBeenCalled();

    parts.client.drafts.markSaved("invoice");
    await vi.advanceTimersByTimeAsync(1);
    expect(parts.reload).toHaveBeenCalledTimes(1);
    parts.client.stop();
  });
});

describe("a waiting build reload", () => {
  async function waiting(): Promise<Setup> {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [
        { body: { cursor: "10", changed: [] }, headers: { "Actionspace-Build": BUILD } },
        { body: { cursor: "10", changed: [] }, headers: { "Actionspace-Build": "next" } },
      ],
    });
    parts.client.start();
    await settle();
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    await settle();
    expect(parts.reload).not.toHaveBeenCalled();
    return parts;
  }

  it("runs when the app's router reports a navigation", async () => {
    const parts = await waiting();
    parts.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(1);
    expect(parts.reload).toHaveBeenCalledTimes(1);
    parts.client.stop();
  });

  it("runs on a popstate the browser dispatches", async () => {
    const parts = await waiting();
    parts.window.dispatch("popstate");
    await vi.advanceTimersByTimeAsync(1);
    expect(parts.reload).toHaveBeenCalledTimes(1);
    parts.client.stop();
  });

  // Catches a search box writing its query to the URL as the person types reloading the page under them.
  it("does not run on a history move that changes only the query", async () => {
    const location = { pathname: "/invoices", search: "" };
    vi.stubGlobal("location", location);
    try {
      const parts = await waiting();
      location.search = "?q=acme";
      parts.window.dispatch("actionspace:navigate");
      parts.window.dispatch("popstate");
      await vi.advanceTimersByTimeAsync(LIVE_IDLE_MS / 2);
      expect(parts.reload).not.toHaveBeenCalled();
      location.pathname = "/invoices/7";
      parts.window.dispatch("actionspace:navigate");
      await vi.advanceTimersByTimeAsync(1);
      expect(parts.reload).toHaveBeenCalledTimes(1);
      parts.client.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Catches an app on the design system's router having to wire a navigation reporter by hand.
  it("runs on the design system router's actionspace:navigate", async () => {
    const parts = await waiting();
    parts.window.dispatch("actionspace:navigate");
    await vi.advanceTimersByTimeAsync(1);
    expect(parts.reload).toHaveBeenCalledTimes(1);
    parts.client.stop();
  });
});

const NEXT_BUILD = { body: { cursor: "11", changed: [] }, headers: { "Actionspace-Build": "next" } };

describe("a build reload never runs over the app's write (busy-reload)", () => {
  // Catches a reload that aborts the user's save in the middle of its request.
  it("waits while a write through the client's fetch is in flight, and goes once it answers", async () => {
    let answer: () => void = () => undefined;
    const posted = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const parts = setup({ queries: [query(["billing.invoices"])], replies: [NEXT_BUILD], write: posted });
    parts.client.start();
    await settle();
    await vi.advanceTimersByTimeAsync(29_000);
    const write = parts.client.fetch("/v1/invoices", { method: "POST", body: "{}" });
    // Past 30 s idle, and the router moves: neither is a safe moment while the write runs.
    await vi.advanceTimersByTimeAsync(2_000);
    parts.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(parts.reload).not.toHaveBeenCalled();

    answer();
    expect((await write).status).toBe(201);
    await vi.advanceTimersByTimeAsync(1);
    expect(parts.reload).toHaveBeenCalledTimes(1);
    parts.client.stop();
  });

  it("waits while the slice reports a mutation pending, and goes when its settle is reported", async () => {
    const mutating = { value: 0 };
    const parts = setup({ queries: [query(["billing.invoices"])], replies: [NEXT_BUILD], mutating });
    parts.client.start();
    await settle();
    mutating.value = 1;
    // A navigation during the write is owed until the write settles.
    parts.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(parts.reload).not.toHaveBeenCalled();

    mutating.value = 0;
    parts.queryClient.emit({ type: "updated", action: { type: "error" } });
    // Catches a reload cutting the app's own handling of the answer: it waits for the next turn.
    expect(parts.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(parts.reload).toHaveBeenCalledTimes(1);
    parts.client.stop();
  });

  it("waits while the app holds it, and goes after the release", async () => {
    const parts = setup({ queries: [query(["billing.invoices"])], replies: [NEXT_BUILD] });
    const release = parts.client.holdReload("agent turn");
    parts.client.start();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(parts.reload).not.toHaveBeenCalled();

    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(parts.reload).toHaveBeenCalledTimes(1);
    parts.client.stop();
  });

  // ERR-14: a refused bundle reloads at once, whatever holds the page.
  it("still reloads at once on a 426 while held and while a write is in flight", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [{ body: { cursor: "11", changed: [] } }, { status: 426, body: { code: "client_outdated" } }],
      write: new Promise<void>(() => undefined),
    });
    parts.client.start();
    await settle();
    parts.client.holdReload("upload");
    void parts.client.fetch("/v1/invoices", { method: "POST", body: "{}" });
    await parts.client.fetch("/v1/invoices");
    expect(parts.reload).toHaveBeenCalledTimes(1);
    parts.client.stop();
  });
});

describe("a build reload goes once per target build per tab (no-reload-loop)", () => {
  // Catches a loop: a host whose HTML still serves the old bundle while its API answers the new build.
  it("does not reload the reloaded page again when the host still answers the same build", async () => {
    const storage = memoryStorage();
    const first = setup({ queries: [query(["billing.invoices"])], replies: [NEXT_BUILD], storage });
    first.client.start();
    await settle();
    first.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.reload).toHaveBeenCalledTimes(1);
    first.client.stop();

    // The same old bundle, loaded again in the same tab.
    const again = setup({ queries: [query(["billing.invoices"])], replies: [NEXT_BUILD], storage });
    again.client.start();
    await settle();
    again.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS * 10);
    again.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(1);
    expect(again.fetcher.calls.length).toBeGreaterThan(1);
    expect(again.reload).not.toHaveBeenCalled();
    again.client.stop();
  });

  // Catches a host that answers a new build each time reloading the tab at every pause.
  it("does not reload again within a minute for a different build", async () => {
    const storage = memoryStorage();
    const first = setup({ queries: [query(["billing.invoices"])], replies: [NEXT_BUILD], storage });
    first.client.start();
    await settle();
    first.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.reload).toHaveBeenCalledTimes(1);
    first.client.stop();

    const other = { body: { cursor: "11", changed: [] }, headers: { "Actionspace-Build": "another" } };
    const again = setup({ queries: [query(["billing.invoices"])], replies: [other], storage });
    again.client.start();
    await settle();
    again.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(1);
    expect(again.reload).not.toHaveBeenCalled();
    // Past the cooldown, a new build is followed again.
    await vi.advanceTimersByTimeAsync(60_000);
    again.client.pollNow();
    await settle();
    again.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(1);
    expect(again.reload).toHaveBeenCalledTimes(1);
    again.client.stop();
  });
});

describe("another origin's request", () => {
  // Catches a third-party answer reloading the app, and the bundle's build leaking to it.
  it("is sent untouched: no build stamp, and its 426 or other build reloads nothing", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [
        { body: { cursor: "11", changed: [] } },
        { status: 426, body: { code: "client_outdated" } },
        { status: 200, headers: { "Actionspace-Build": "theirs" } },
        { status: 200, headers: { "Actionspace-Build": "theirs" } },
        { body: { cursor: "11", changed: [] } },
      ],
    });
    parts.client.start();
    await settle();
    await parts.client.fetch("https://api.elsewhere.test/v1/thing", { method: "PUT", body: "x" });
    await parts.client.fetch("https://storage.elsewhere.test/object");
    // No scheme, yet another host: a page with no origin known must not read it as its own.
    await parts.client.fetch("//cdn.elsewhere.test/asset");
    parts.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(LIVE_IDLE_MS + LIVE_POLL_MS);
    expect(parts.reload).not.toHaveBeenCalled();
    const foreign = parts.fetcher.calls.filter((call) => call.url.includes("elsewhere.test"));
    expect(foreign).toHaveLength(3);
    for (const call of foreign) {
      expect(call.headers.get("Actionspace-Client-Build")).toBeNull();
      expect(call.headers.get("Actionspace-Client-Compat")).toBeNull();
    }
    parts.client.stop();
  });

  // Catches the app's own call, redirected to another origin, letting that origin's answer reload the page.
  it("is the answer of an own-origin call redirected to another origin: it reloads nothing", async () => {
    const parts = setup({
      queries: [query(["billing.invoices"])],
      replies: [
        { body: { cursor: "11", changed: [] } },
        { status: 426, body: { code: "client_outdated" }, redirectedTo: "https://api.elsewhere.test/v1/thing" },
        { status: 200, headers: { "Actionspace-Build": "theirs" }, redirectedTo: "https://api.elsewhere.test/v1/other" },
        { body: { cursor: "11", changed: [] } },
      ],
    });
    parts.client.start();
    await settle();
    await parts.client.fetch("/v1/hand-off");
    await parts.client.fetch("/v1/hand-off-again");
    parts.client.notifyNavigation();
    await vi.advanceTimersByTimeAsync(LIVE_IDLE_MS + LIVE_POLL_MS);
    expect(parts.reload).not.toHaveBeenCalled();
    parts.client.stop();
  });
});

/** A fetch that answers only when told to, and rejects as a browser does when its signal aborts. */
interface HeldCall {
  url: string;
  method: string;
  signal: AbortSignal | undefined;
  answer: (body: unknown, status?: number) => void;
}

function heldFetch(): {
  fetch: LiveFetch;
  calls: HeldCall[];
} {
  const calls: HeldCall[] = [];
  return {
    calls,
    fetch: (input, init) =>
      new Promise<Response>((resolve, reject) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        const signal = init?.signal ?? undefined;
        calls.push({
          url,
          method,
          signal,
          answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })),
        });
        signal?.addEventListener("abort", () => reject(signal.reason as Error));
      }),
  };
}

function heldSetup(queries: FakeQuery[], readTimeoutMs?: number): {
  client: ReturnType<typeof createLiveClient>;
  held: ReturnType<typeof heldFetch>;
  queryClient: FakeQueryClient;
  visible: { value: boolean };
  document: FakeTarget;
} {
  const queryClient = fakeQueryClient(queries);
  const held = heldFetch();
  const visible = { value: true };
  const documentTarget = new FakeTarget();
  const client = createLiveClient({
    queryClient: queryClient.client,
    fetch: held.fetch,
    build: BUILD,
    compat: COMPAT,
    resourceTypes: ["billing.invoices"],
    initialCursor: "10",
    ...(readTimeoutMs === undefined ? {} : { readTimeoutMs }),
    storage: memoryStorage(),
    random: () => 0,
    isVisible: () => visible.value,
    documentTarget,
    windowTarget: new FakeTarget(),
  });
  return { client, held, queryClient, visible, document: documentTarget };
}

describe("the client's fetch", () => {
  // Catches createLiveClient demanding a fetch LiveProvider does not: absent, the page's own is used.
  it("sends through the page's fetch when the app gives none", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => (sent.push(String(input)), new Response("{}")));
    try {
      const client = createLiveClient({
        queryClient: fakeQueryClient([]).client,
        build: BUILD,
        compat: COMPAT,
        resourceTypes: [],
        storage: memoryStorage(),
        documentTarget: new FakeTarget(),
        windowTarget: new FakeTarget(),
      });
      expect((await client.fetch("/v1/things")).status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent).toEqual(["/v1/things"]);
  });
});

/** The requests `held` sent for `GET url`. */
const readsOf = (held: ReturnType<typeof heldFetch>, url: string): HeldCall[] =>
  held.calls.filter((call) => call.method === "GET" && call.url === url);

/** The latest change read `held` sent. */
const lastChangeRead = (held: ReturnType<typeof heldFetch>): HeldCall | undefined =>
  held.calls.filter((call) => call.url.startsWith("/v1/changes")).at(-1);

const outcomeOf = (pending: Promise<Response>): Promise<string> =>
  pending.then(
    (response) => `answered ${String(response.status)}`,
    (error: unknown) => (error instanceof DOMException ? error.name : "failed"),
  );

describe("one read asked several times at once", () => {
  // Catches a list two parts of a screen both show (a header count and the list) reaching the server, and its audit, twice.
  it("is sent once, and each caller reads its own copy of the answer", async () => {
    const parts = heldSetup([]);
    const first = parts.client.fetch("/v1/invoices", { headers: { Accept: "application/json" } });
    const second = parts.client.fetch("/v1/invoices", { headers: { Accept: "application/json" } });
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(1);
    readsOf(parts.held, "/v1/invoices")[0]?.answer([{ id: "inv-7" }]);
    const [one, two] = await Promise.all([first, second]);
    expect(one).not.toBe(two);
    // Reading one copy to its end leaves the other whole.
    expect(await one?.json()).toEqual([{ id: "inv-7" }]);
    expect(await two?.json()).toEqual([{ id: "inv-7" }]);
  });

  // Catches an answer for one representation handed to a caller that asked for another.
  it("is sent again for a different Accept", async () => {
    const parts = heldSetup([]);
    void parts.client.fetch("/v1/invoices", { headers: { Accept: "application/json" } });
    void parts.client.fetch("/v1/invoices", { headers: { Accept: "text/csv" } });
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(2);
  });

  // Catches an answer kept past its request: only a read still in flight is joined.
  it("is sent again once the shared answer has come", async () => {
    const parts = heldSetup([]);
    const first = parts.client.fetch("/v1/invoices");
    await settle();
    readsOf(parts.held, "/v1/invoices")[0]?.answer([]);
    await first;
    void parts.client.fetch("/v1/invoices");
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(2);
  });

  // Catches a read asked after a write answered shown the answer to one sent before it, from before the write.
  it("never joins a read sent before a write answered, and joins one asked while the write is in flight", async () => {
    const parts = heldSetup([]);
    void parts.client.fetch("/v1/invoices");
    const write = parts.client.fetch("/v1/invoices", { method: "POST" });
    await settle();
    void parts.client.fetch("/v1/invoices");
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(1);
    parts.held.calls.find((call) => call.method === "POST")?.answer({}, 201);
    await write;
    void parts.client.fetch("/v1/invoices");
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(2);
  });

  // Catches a re-read the change read asks for answered from a read sent before the change it reports.
  it("never joins a read sent before a change read answered", async () => {
    const parts = heldSetup([query(["billing.invoices"])]);
    parts.client.start();
    await settle();
    void parts.client.fetch("/v1/invoices");
    await settle();
    lastChangeRead(parts.held)?.answer({ cursor: "11", changed: ["billing.invoices"] });
    await settle();
    void parts.client.fetch("/v1/invoices");
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(2);
    parts.client.stop();
  });

  // Catches the next person's screen shown the answer to a read sent under the session that ended.
  it("never joins a read sent before the session ended", async () => {
    const parts = heldSetup([]);
    parts.client.start();
    void parts.client.fetch("/v1/invoices");
    await settle();
    live.endSession();
    void parts.client.fetch("/v1/invoices");
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(2);
    parts.client.stop();
  });

  // Catches a client that was not started as the session ended handing the next person the read from before.
  it("sends its own reads when the session ended before it started, or while it was stopped", async () => {
    const parts = heldSetup([]);
    void parts.client.fetch("/v1/invoices");
    await settle();
    live.endSession();
    parts.client.start();
    void parts.client.fetch("/v1/invoices");
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(2);
    parts.client.stop();
    live.endSession();
    parts.client.start();
    void parts.client.fetch("/v1/invoices");
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(3);
    parts.client.stop();
  });

  // Catches a rescued draft that names no person left for whoever signs in next.
  it("removes the drafts that name no person when the session ends", () => {
    const { sessionStorage } = new Window();
    sessionStorage.setItem("as-live:draft:invoice", JSON.stringify([{ name: "payee", value: "Marsh Lane Ltd" }]));
    const client = createLiveClient({ fetch: heldFetch().fetch, build: BUILD, compat: COMPAT, resourceTypes: [], storage: sessionStorage, documentTarget: new FakeTarget(), windowTarget: new FakeTarget() });
    client.start();
    expect(sessionStorage.length).toBe(1);
    live.endSession();
    client.stop();
    expect(sessionStorage.length).toBe(0);
  });

  // Catches a reader that starts to listen after its read may run again waiting for good.
  it("tells a late listener at once that a stopped read may run", () => {
    const heard = vi.fn();
    live.endSession();
    onReadAgain(heard)();
    expect(heard).not.toHaveBeenCalled();
    readStopped();
    onReadAgain(heard)();
    expect(heard).toHaveBeenCalledOnce();
  });

  // Catches one app cache that throws at the session's end keeping every holder after it from letting go.
  it("tells every listener of the end when one throws", () => {
    const reported = vi.fn();
    vi.stubGlobal("reportError", reported);
    const heard = vi.fn();
    const leave = [
      onSessionEnd(() => {
        throw new Error("adapter");
      }),
      onSessionEnd(heard),
    ];
    live.endSession();
    for (const each of leave) each();
    vi.unstubAllGlobals();
    expect(heard).toHaveBeenCalledOnce();
    expect(reported).toHaveBeenCalledOnce();
  });

  /** A started client past its first change read, whose query client re-reads `/v1/invoices` on each invalidation. */
  async function afterFirstChangeRead(): Promise<{ parts: ReturnType<typeof heldSetup>; rereads: Promise<Response>[] }> {
    const parts = heldSetup([query(["billing.invoices"])]);
    const rereads: Promise<Response>[] = [];
    parts.queryClient.client.invalidateQueries = async () => {
      rereads.push(parts.client.fetch("/v1/invoices"));
    };
    parts.client.start();
    await settle();
    lastChangeRead(parts.held)?.answer({ cursor: "11", changed: [] });
    await settle();
    return { parts, rereads };
  }

  /** Sends a write through the client and answers it 201. */
  async function write(parts: ReturnType<typeof heldSetup>): Promise<void> {
    const pending = parts.client.fetch("/v1/invoices", { method: "POST" });
    await settle();
    parts.held.calls.filter((call) => call.method === "POST").at(-1)?.answer({}, 201);
    await pending;
  }

  // Catches a save read twice: the saving screen's own re-read and the change read's re-read each reached the server.
  it("asked after a write answers, waits for the write's change read, so the change read's re-read joins it", async () => {
    const { parts, rereads } = await afterFirstChangeRead();
    await write(parts);
    const changeRead = lastChangeRead(parts.held);
    expect(changeRead?.url).toContain("cursor=11");
    const own = parts.client.fetch("/v1/invoices");
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(0);
    changeRead?.answer({ cursor: "12", changed: ["billing.invoices"] });
    await settle();
    expect(rereads).toHaveLength(1);
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(1);
    readsOf(parts.held, "/v1/invoices")[0]?.answer([{ id: "inv-8" }]);
    expect(await (await own).json()).toEqual([{ id: "inv-8" }]);
    expect(await (await rereads[0])?.json()).toEqual([{ id: "inv-8" }]);
    parts.client.stop();
  });

  // Catches a read held forever behind a change read that failed.
  it("asked after a write answers, is sent once the write's change read fails", async () => {
    const { parts } = await afterFirstChangeRead();
    await write(parts);
    const own = outcomeOf(parts.client.fetch("/v1/invoices"));
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(0);
    lastChangeRead(parts.held)?.answer({}, 503);
    await settle();
    readsOf(parts.held, "/v1/invoices")[0]?.answer([]);
    expect(await own).toBe("answered 200");
    parts.client.stop();
  });

  // Catches a read held for a change read that never comes: a hidden page reads no changes after a write.
  it("asked after a write answers on a hidden page, is sent at once", async () => {
    const { parts } = await afterFirstChangeRead();
    parts.visible.value = false;
    await write(parts);
    void parts.client.fetch("/v1/invoices");
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(1);
    parts.client.stop();
  });

  // Catches a held read that ignores its caller leaving: it would be sent for nobody.
  it("held behind a change read, is answered nothing and never sent once its caller lets go", async () => {
    const { parts } = await afterFirstChangeRead();
    await write(parts);
    const leaving = new AbortController();
    const own = outcomeOf(parts.client.fetch("/v1/invoices", { signal: leaving.signal }));
    await settle();
    leaving.abort(new DOMException("moved on", "AbortError"));
    expect(await own).toBe("AbortError");
    lastChangeRead(parts.held)?.answer({ cursor: "12", changed: [] });
    await settle();
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(0);
    parts.client.stop();
  });

  // Catches one caller's abort cutting off the read another still waits on.
  it("keeps the request for a caller still holding it when another lets go", async () => {
    const parts = heldSetup([]);
    const leaving = new AbortController();
    const left = outcomeOf(parts.client.fetch("/v1/invoices", { signal: leaving.signal }));
    const kept = parts.client.fetch("/v1/invoices");
    await settle();
    leaving.abort(new DOMException("moved on", "AbortError"));
    expect(await left).toBe("AbortError");
    await settle();
    const [request] = readsOf(parts.held, "/v1/invoices");
    expect(request?.signal?.aborted).toBe(false);
    request?.answer([]);
    expect((await kept).status).toBe(200);
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(1);
  });

  // Catches a read nobody wants left running, and a screen that drops a read and asks it again in one go sending it twice.
  it("cuts the request off once every caller has let go and none asks again in that turn", async () => {
    const parts = heldSetup([]);
    const one = new AbortController();
    const two = new AbortController();
    void outcomeOf(parts.client.fetch("/v1/invoices", { signal: one.signal }));
    void outcomeOf(parts.client.fetch("/v1/invoices", { signal: two.signal }));
    await settle();
    const [request] = readsOf(parts.held, "/v1/invoices");
    one.abort();
    two.abort();
    const again = parts.client.fetch("/v1/invoices");
    await settle();
    expect(request?.signal?.aborted).toBe(false);
    expect(readsOf(parts.held, "/v1/invoices")).toHaveLength(1);
    request?.answer([]);
    expect((await again).status).toBe(200);

    const three = new AbortController();
    void outcomeOf(parts.client.fetch("/v1/reports", { signal: three.signal }));
    await settle();
    const [report] = readsOf(parts.held, "/v1/reports");
    three.abort();
    await settle();
    expect(report?.signal?.aborted).toBe(true);
  });

  // Catches a request to another app's origin, a Request object or the change read answered from another caller's request.
  it("is never shared for another origin, a Request object or the change read", async () => {
    const parts = heldSetup([query(["billing.invoices"])]);
    void parts.client.fetch("https://api.elsewhere.test/v1/rates");
    void parts.client.fetch("https://api.elsewhere.test/v1/rates");
    void parts.client.fetch(new Request("http://page.invalid/v1/invoices"));
    void parts.client.fetch(new Request("http://page.invalid/v1/invoices"));
    parts.client.start();
    await settle();
    const changeRead = lastChangeRead(parts.held);
    void parts.client.fetch(changeRead?.url ?? "", { headers: { Accept: "application/json" } });
    await settle();
    expect(readsOf(parts.held, "https://api.elsewhere.test/v1/rates")).toHaveLength(2);
    expect(readsOf(parts.held, "http://page.invalid/v1/invoices")).toHaveLength(2);
    expect(readsOf(parts.held, changeRead?.url ?? "")).toHaveLength(2);
    parts.client.stop();
  });
});

describe("every request's deadline (DSN-20)", () => {
  // Catches the live client's own deadline cutting an object-store upload its caller lets wait longer.
  it("leaves another origin's request to its caller's deadline", async () => {
    const parts = heldSetup([]);
    const pending = parts.client.fetch("https://storage.elsewhere.test/object", { method: "PUT", body: "x" });
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS * 4);
    const call = parts.held.calls.find((entry) => entry.url.includes("elsewhere.test"));
    expect(call?.signal?.aborted ?? false).toBe(false);
    call?.answer({});
    expect((await pending).status).toBe(200);
  });

  // Catches a third-party read that ignores its signal hanging forever (DSN-20).
  it("still bounds a read from another origin", async () => {
    const parts = heldSetup([]);
    const outcome = parts.client.fetch("https://api.elsewhere.test/v1/thing").then(
      () => "answered",
      (error: unknown) => (error instanceof DOMException ? error.name : "other"),
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS);
    expect(await outcome).toBe("TimeoutError");
  });

  it("aborts a request that runs past the default deadline with a TimeoutError", async () => {
    const parts = heldSetup([]);
    const pending = parts.client.fetch("/v1/invoices");
    const outcome = pending.then(
      () => "answered",
      (error: unknown) => (error instanceof DOMException ? error.name : "other"),
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS - 1);
    expect(parts.held.calls[0]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe("TimeoutError");
  });

  it("takes the provider's own deadline when one is set", async () => {
    const parts = heldSetup([], 60_000);
    void parts.client.fetch("/v1/uploads", { method: "POST" }).catch(() => {});
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS);
    expect(parts.held.calls[0]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000 - DEFAULT_READ_TIMEOUT_MS);
    expect(parts.held.calls[0]?.signal?.aborted).toBe(true);
  });

  it("aborts the request when the caller's own signal aborts first", async () => {
    const parts = heldSetup([]);
    const caller = new AbortController();
    const pending = parts.client.fetch("/v1/invoices", { signal: caller.signal }).catch((error: unknown) => error);
    caller.abort(new DOMException("moved on", "AbortError"));
    const error = await pending;
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe("AbortError");
    expect(parts.held.calls[0]?.signal?.aborted).toBe(true);
  });

  it("refuses a deadline that is not a positive number", () => {
    expect(() => heldSetup([], 0)).toThrow(/readTimeoutMs/);
  });

  it("fails a request whose fetch ignores its signal once the deadline passes", async () => {
    const parts = heldSetup([]);
    const deaf = createLiveClient({
      queryClient: parts.queryClient.client,
      fetch: () => new Promise<Response>(() => {}),
      build: BUILD,
      compat: COMPAT,
      resourceTypes: ["billing.invoices"],
      storage: memoryStorage(),
      documentTarget: new FakeTarget(),
      windowTarget: new FakeTarget(),
    });
    const outcome = deaf.fetch("/v1/invoices").then(
      () => "answered",
      (error: unknown) => (error instanceof DOMException ? error.name : "other"),
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS);
    expect(await outcome).toBe("TimeoutError");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails a body read that stalls past the deadline", async () => {
    const parts = heldSetup([]);
    const stalled = createLiveClient({
      queryClient: parts.queryClient.client,
      fetch: async () => new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) })),
      build: BUILD,
      compat: COMPAT,
      resourceTypes: ["billing.invoices"],
      storage: memoryStorage(),
      documentTarget: new FakeTarget(),
      windowTarget: new FakeTarget(),
    });
    const response = await stalled.fetch("/v1/invoices");
    const outcome = response.text().then(
      () => "read",
      (error: unknown) => (error instanceof DOMException ? error.name : "other"),
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS);
    expect(await outcome).toBe("TimeoutError");
  });

  it("lets a stream that keeps sending run past the deadline, and fails it once it stalls", async () => {
    const parts = heldSetup([]);
    const gap = DEFAULT_READ_TIMEOUT_MS - 1_000;
    let sent = 0;
    const streaming = createLiveClient({
      queryClient: parts.queryClient.client,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            // Four chunks, each one gap after the last, then nothing more.
            pull: (stream) =>
              sent < 4
                ? new Promise<void>((resolve) =>
                    setTimeout(() => {
                      sent += 1;
                      stream.enqueue(new TextEncoder().encode(`part ${String(sent)};`));
                      resolve();
                    }, gap),
                  )
                : new Promise<void>(() => {}),
          }),
        ),
      build: BUILD,
      compat: COMPAT,
      resourceTypes: ["billing.invoices"],
      storage: memoryStorage(),
      documentTarget: new FakeTarget(),
      windowTarget: new FakeTarget(),
    });
    const response = await streaming.fetch("/v1/chat/turns", { method: "POST" });
    const reader = response.body!.getReader();
    const received: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const next = reader.read();
      await vi.advanceTimersByTimeAsync(gap);
      const chunk = await next;
      received.push(new TextDecoder().decode(chunk.value));
    }
    expect(received).toEqual(["part 1;", "part 2;", "part 3;", "part 4;"]);
    expect(4 * gap).toBeGreaterThan(DEFAULT_READ_TIMEOUT_MS);

    const stalled = reader.read().then(
      () => "read",
      (error: unknown) => (error instanceof DOMException ? error.name : "other"),
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS);
    expect(await stalled).toBe("TimeoutError");
  });

  it("still fails a response that never starts within the deadline", async () => {
    const parts = heldSetup([]);
    const pending = parts.client.fetch("/v1/chat/turns", { method: "POST" }).then(
      () => "answered",
      (error: unknown) => (error instanceof DOMException ? error.name : "other"),
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_READ_TIMEOUT_MS);
    expect(await pending).toBe("TimeoutError");
  });

  it("clears its timer when an injected fetch answers with a locked body or no body property", async () => {
    const parts = heldSetup([]);
    const answering = (answer: () => Response): ReturnType<typeof createLiveClient> =>
      createLiveClient({
        queryClient: parts.queryClient.client,
        fetch: async () => answer(),
        build: BUILD,
        compat: COMPAT,
        resourceTypes: ["billing.invoices"],
        storage: memoryStorage(),
        documentTarget: new FakeTarget(),
        windowTarget: new FakeTarget(),
      });
    const locked = answering(() => {
      const response = new Response("held");
      response.body?.getReader();
      return response;
    });
    await expect(locked.fetch("/v1/invoices")).rejects.toBeInstanceOf(TypeError);
    expect(vi.getTimerCount()).toBe(0);

    const bare = { ok: true, status: 200, headers: new Headers() } as unknown as Response;
    const bodiless = answering(() => bare);
    expect(await bodiless.fetch("/v1/invoices")).toBe(bare);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears its timer and its listener on the caller's signal once the body is read", async () => {
    const parts = heldSetup([]);
    const caller = new AbortController();
    const removed = vi.spyOn(caller.signal, "removeEventListener");
    const pending = parts.client.fetch("/v1/invoices", { signal: caller.signal });
    expect(vi.getTimerCount()).toBe(1);
    parts.held.calls[0]?.answer({ items: [] });
    expect(await (await pending).json()).toEqual({ items: [] });
    expect(vi.getTimerCount()).toBe(0);
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});

describe("a superseded change read (DSN-20)", () => {
  it("is aborted by the read a write asks for, and its late answer is ignored", async () => {
    const parts = heldSetup([query(["billing.invoices"])]);
    parts.client.start();
    await settle();
    expect(parts.held.calls).toHaveLength(1);
    const first = parts.held.calls[0];

    parts.client.pollNow();
    await settle();
    expect(first?.signal?.aborted).toBe(true);
    expect(parts.held.calls).toHaveLength(2);

    // The replacing read answers; the old one's answer would have moved the cursor back.
    parts.held.calls[1]?.answer({ cursor: "12", changed: ["billing.invoices"] });
    await settle();
    expect(parts.queryClient.invalidated).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
    expect(parts.held.calls[2]?.url).toContain("cursor=12");
    parts.client.stop();
  });

  it("leaves the first horizon read to finish and follows it with one read", async () => {
    const queryClient = fakeQueryClient([query(["billing.invoices"])]);
    const held = heldFetch();
    const client = createLiveClient({
      queryClient: queryClient.client,
      fetch: held.fetch,
      build: BUILD,
      compat: COMPAT,
      resourceTypes: ["billing.invoices"],
      storage: memoryStorage(),
      random: () => 0,
      isVisible: () => true,
      documentTarget: new FakeTarget(),
      windowTarget: new FakeTarget(),
    });
    client.start();
    await settle();
    expect(held.calls).toHaveLength(1);
    expect(held.calls[0]?.url).not.toContain("cursor=");

    // The page's own write lands while the horizon read is in flight.
    client.pollNow();
    client.pollNow();
    await settle();
    expect(held.calls[0]?.signal?.aborted).toBe(false);
    expect(held.calls).toHaveLength(1);

    held.calls[0]?.answer({ cursor: "11", changed: [] });
    await settle();
    expect(held.calls).toHaveLength(2);
    expect(held.calls[1]?.url).toContain("cursor=11");
    held.calls[1]?.answer({ cursor: "12", changed: ["billing.invoices"] });
    await settle();
    expect(queryClient.invalidated).toHaveLength(1);
    client.stop();
  });

  it("leaves the horizon read to the network's return, and follows it with one read", async () => {
    const queryClient = fakeQueryClient([query(["billing.invoices"])]);
    const held = heldFetch();
    const windowTarget = new FakeTarget();
    const client = createLiveClient({
      queryClient: queryClient.client,
      fetch: held.fetch,
      build: BUILD,
      compat: COMPAT,
      resourceTypes: ["billing.invoices"],
      storage: memoryStorage(),
      random: () => 0,
      isVisible: () => true,
      documentTarget: new FakeTarget(),
      windowTarget,
    });
    client.start();
    await settle();
    expect(held.calls).toHaveLength(1);
    expect(held.calls[0]?.url).not.toContain("cursor=");

    // The network returns, then the page's own write lands, while the horizon read is in flight.
    windowTarget.dispatch("online");
    client.pollNow();
    await settle();
    expect(held.calls[0]?.signal?.aborted).toBe(false);
    expect(held.calls).toHaveLength(1);

    held.calls[0]?.answer({ cursor: "11", changed: [] });
    await settle();
    expect(held.calls).toHaveLength(2);
    expect(held.calls[1]?.url).toContain("cursor=11");
    held.calls[1]?.answer({ cursor: "12", changed: ["billing.invoices"] });
    await settle();
    expect(queryClient.invalidated).toHaveLength(1);
    client.stop();
  });

  // Catches the poll hearing the page's own window beside the client: it aborts the horizon read, or sends a second change read.
  it("reads once when the network returns to a page on its own window", async () => {
    const page = new FakeTarget();
    vi.stubGlobal("window", page);
    try {
      const held = heldFetch();
      const client = createLiveClient({
        queryClient: fakeQueryClient([query(["billing.invoices"])]).client,
        fetch: held.fetch,
        build: BUILD,
        compat: COMPAT,
        resourceTypes: ["billing.invoices"],
        storage: memoryStorage(),
        random: () => 0,
        isVisible: () => true,
        documentTarget: new FakeTarget(),
      });
      client.start();
      await settle();
      page.dispatch("online");
      await settle();
      expect(held.calls).toHaveLength(1);
      expect(held.calls[0]?.signal?.aborted).toBe(false);

      held.calls[0]?.answer({ cursor: "11", changed: [] });
      await settle();
      held.calls[1]?.answer({ cursor: "11", changed: [] });
      await settle();
      expect(held.calls).toHaveLength(2);

      page.dispatch("online");
      await settle();
      expect(held.calls).toHaveLength(3);
      client.stop();
      expect(page.count("online")).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("is aborted when the page is hidden or the client stops", async () => {
    const parts = heldSetup([query(["billing.invoices"])]);
    parts.client.start();
    await settle();
    parts.visible.value = false;
    parts.document.dispatch("visibilitychange");
    expect(parts.held.calls[0]?.signal?.aborted).toBe(true);

    parts.visible.value = true;
    parts.document.dispatch("visibilitychange");
    await settle();
    expect(parts.held.calls).toHaveLength(2);
    parts.client.stop();
    expect(parts.held.calls[1]?.signal?.aborted).toBe(true);
  });
});
