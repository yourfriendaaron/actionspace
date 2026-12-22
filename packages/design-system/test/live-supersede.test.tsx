// @vitest-environment happy-dom
/**
 * What a mounted TanStack query shows when its read no longer counts. A
 * superseded read is aborted (`DSN-20`): a `queryFn` that passes its
 * `signal` to `useLiveFetch` has the old key's request aborted when the key
 * moves on, and the screen shows the new key's answer. A session's end leaves
 * no answer read under it on a screen, in any render.
 */

import { keepPreviousData, QueryClient, useQuery } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { endSession, LiveProvider, useLiveFetch, type LiveFetch } from "../src/live/index.js";
import { LIVE_POLL_MS } from "../src/live/client.js";
import { onSessionEnd } from "../src/live/resources.js";
import { waitForRender } from "./support/wait-for-render.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;

interface Held {
  url: string;
  signal: AbortSignal | undefined;
  answer: (body: unknown) => void;
}

function Invoice(props: { id: string }): ReactNode {
  const liveFetch = useLiveFetch();
  const { data } = useQuery({
    queryKey: ["invoices", props.id],
    queryFn: async ({ signal }) => {
      const response = await liveFetch(`/v1/invoices/${props.id}`, { signal });
      return (await response.json()) as { title: string };
    },
  });
  return <p>{data?.title ?? "…"}</p>;
}

describe("a mounted query as its session ends", () => {
  let queryClient: QueryClient;
  let container: ReturnType<typeof document.createElement>;
  let root: ReturnType<typeof createRoot>;
  /** What the change read answers: the session's own state. */
  let session: "live" | "ended";
  /** How many change reads were told the session is over. */
  let told: number;
  /** What the server answers a list and an invoice; a string is an answer, null never comes, an error is a refusal. */
  let answer: (key: string) => string | null | Error;
  /** Every text any render put on the page. */
  let shown: string[];
  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
    session = "live";
    told = 0;
    answer = (key) => `Ada's ${key}`;
    shown = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
    queryClient.clear();
  });

  type Extra = Pick<Parameters<typeof useQuery<string>>[0], "initialData" | "placeholderData">;
  function Show(props: { id: string; extra?: Extra }): ReactNode {
    const { data, status, error } = useQuery<string>({
      queryKey: ["billing.invoices", props.id],
      queryFn: () => {
        const next = answer(props.id);
        return next instanceof Error ? Promise.reject(next) : next === null ? new Promise<string>(() => {}) : Promise.resolve(next);
      },
      ...props.extra,
    });
    const text = data ?? (status === "error" ? error.message : "Loading");
    shown.push(text);
    return <p>{text}</p>;
  }
  async function show(...screens: ReactNode[]): Promise<void> {
    const fetch: LiveFetch = async () => (session === "ended" ? ((told += 1), new Response(null, { status: 401 })) : new Response(JSON.stringify({ cursor: "1", changed: [] })));
    await act(async () => {
      root.render(
        <LiveProvider queryClient={queryClient} build="b1" compat={1} resourceTypes={["billing.invoices"]} fetch={fetch}>
          {screens}
        </LiveProvider>,
      );
    });
  }
  const text = (expected: string) => waitForRender(() => expect(container.textContent).toBe(expected));
  /** The next change read is answered 401: the session ended somewhere this page did not see. */
  function sessionEnds(): void {
    session = "ended";
    shown = [];
    page.dispatchEvent(new page.Event("online"));
  }
  const old = () => shown.filter((each) => each.includes("Ada"));

  it("shows the next answer, never the old one", async () => {
    await show(<Show key="a" id="1" />);
    await text("Ada's 1");
    answer = () => "Ben's 1";
    sessionEnds();
    await text("Ben's 1");
    expect(old()).toEqual([]);
  });

  // Catches another tab's sign-out lost on a page that has counted the ends and does not listen yet.
  it("hears another tab's end from the first count it takes", async () => {
    // A page that has done nothing else with its session yet: a fresh copy of the module.
    vi.resetModules();
    const { onSessionEnd, sessionEnds: countEnds } = await import("../src/live/resources.js");
    const before = countEnds();
    const tab = new BroadcastChannel("actionspace:resources:session-ended");
    tab.postMessage("ended");
    const heard = vi.fn();
    await waitForRender(() => expect(countEnds()).toBeGreaterThan(before));
    onSessionEnd(heard, before)();
    expect(heard).toHaveBeenCalledWith(true);
    tab.close();
  });

  // Catches a provider mounted only while someone is signed in drawing the last person's answer for the next.
  it("shows none when its provider was gone as the session ended", async () => {
    await show(<Show key="a" id="1" />);
    await text("Ada's 1");
    await act(async () => root.render(null));
    endSession();
    answer = () => "Ben's 1";
    shown = [];
    await show(<Show key="a" id="1" />);
    await text("Ben's 1");
    expect(old()).toEqual([]);
  });

  // Catches a screen loading for good after a sign-out that never left, or read again under the session a pending one is ending.
  it.each([
    { change: "has no type to ask about", resourceTypes: [], status: 403 },
    { change: "is refused", resourceTypes: ["billing.invoices"], status: 403 },
    { change: "is answered", resourceTypes: ["billing.invoices"], status: 200 },
  ])("reads again a poll after a sign-out that never left the page, not before, when the change read $change", async ({ resourceTypes, status }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let asked = 0;
    const fetch: LiveFetch = async () => {
      asked += 1;
      return new Response(status === 200 ? JSON.stringify({ cursor: "1", changed: [] }) : null, { status });
    };
    const screen = (
      <LiveProvider queryClient={queryClient} build="b1" compat={1} resourceTypes={resourceTypes} fetch={fetch}>
        <Show id="1" />
      </LiveProvider>
    );
    await act(async () => root.render(screen));
    await text("Ada's 1");
    let reads = 0;
    answer = () => ((reads += 1), "Ada's again");
    act(() => endSession());
    await text("Loading");
    const poll = () => act(async () => {
      page.dispatchEvent(new page.Event("online"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await poll();
    expect(container.textContent).toBe("Loading");
    expect(reads).toBe(0);
    vi.setSystemTime(Date.now() + LIVE_POLL_MS);
    await poll();
    await text("Ada's again");
    expect(asked > 0).toBe(resourceTypes.length > 0);
  });

  it("shows its error when it cannot be read again, and keeps it while the session stays ended", async () => {
    await show(<Show key="a" id="1" />);
    await text("Ada's 1");
    answer = () => new Error("Signed out");
    sessionEnds();
    await text("Signed out");
    expect(old()).toEqual([]);
    shown = [];
    const before = told;
    page.dispatchEvent(new page.Event("online"));
    await waitForRender(() => expect(told).toBeGreaterThan(before));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(shown).toEqual([]);
  });

  it("gets no answer of the old session back from initialData it read in the cache", async () => {
    const extra: Extra = { initialData: () => queryClient.getQueryData<string>(["billing.invoices", "list"]) };
    await show(<Show key="list" id="list" />);
    await text("Ada's list");
    await show(<Show key="a" id="1" extra={extra} />);
    await text("Ada's list");
    answer = () => new Error("Signed out");
    sessionEnds();
    await text("Signed out");
    expect(old()).toEqual([]);
  });

  it("lets go of the previous key's answer a placeholder is holding", async () => {
    const extra: Extra = { placeholderData: keepPreviousData };
    await show(<Show key="a" id="1" extra={extra} />);
    await text("Ada's 1");
    answer = () => null;
    await show(<Show key="a" id="2" extra={extra} />);
    await text("Ada's 1");
    sessionEnds();
    await text("Loading");
    expect(old()).toEqual([]);
  });
});

describe("the session's end, told to the other tabs", () => {
  it("is not heard back by a page whose window replaced another", async () => {
    const heard: boolean[] = [];
    const leave: (() => void)[] = [onSessionEnd((readAgain) => heard.push(readAgain))];
    vi.stubGlobal("window", new EventTarget());
    leave.push(onSessionEnd(() => undefined));
    // Another tab, whose own notice after the page's comes back once every channel has had the page's.
    const tab = new BroadcastChannel("actionspace:resources:session-ended");
    try {
      const told = new Promise((resolve) => (tab.onmessage = resolve));
      endSession();
      await told;
      expect(heard).toEqual([false]);
      tab.postMessage("ended");
      await vi.waitFor(() => expect(heard.length).toBeGreaterThan(1));
      expect(heard).toEqual([false, true]);
    } finally {
      tab.close();
      for (const each of leave) each();
      vi.unstubAllGlobals();
    }
  });
});

describe("a read whose key moves on", () => {
  it("is aborted, and the new key's answer is what renders", async () => {
    const held: Held[] = [];
    const fetch: LiveFetch = (input, init) =>
      new Promise((resolve, reject) => {
        const signal = init?.signal ?? undefined;
        held.push({
          url: String(input),
          signal,
          answer: (body) => resolve(new Response(JSON.stringify(body), { status: 200 })),
        });
        signal?.addEventListener("abort", () => reject(signal.reason as Error));
      });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
    const view = (id: string): ReactNode => (
      <LiveProvider queryClient={queryClient} build="b1" compat={1} resourceTypes={[]} fetch={fetch}>
        <Invoice id={id} />
      </LiveProvider>
    );

    await act(async () => {
      root.render(view("a"));
    });
    const first = held.find((one) => one.url === "/v1/invoices/a");
    expect(first?.signal?.aborted).toBe(false);

    await act(async () => {
      root.render(view("b"));
    });
    expect(first?.signal?.aborted).toBe(true);

    const second = held.find((one) => one.url === "/v1/invoices/b");
    await act(async () => {
      second?.answer({ title: "Invoice B" });
    });
    // TanStack Query notifies observers on a macrotask, later than any fixed wait on a loaded runner.
    await waitForRender(() => expect(container.textContent).toBe("Invoice B"));

    act(() => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });
});
