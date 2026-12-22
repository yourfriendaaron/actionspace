// @vitest-environment happy-dom
/**
 * The app's hooks (`./app`): `useBelowMd` and `useBelowLg` follow the
 * viewport across Carbon's `md` and `lg` breakpoints; `useResource` is
 * loading until its run settles, ready with the data or failed with an
 * `ApiError`, stays loading on the way to sign-in, and loads again on
 * `reload` and on a change of its deps, aborting the run it supersedes; once
 * ready, a reload or a change of deps keeps the last data on screen,
 * refreshing, until the new answer settles. A keyed `useResource` shares the
 * page's cache: one load per key in flight, a kept answer shown at once and
 * read again behind it, a prefetched one used without a read, writes and the
 * live change read marking keys stale, a failure that passes leaving the
 * answer shown and read again, nothing kept from any other failed or aborted
 * read, past the bounds or across a sign-out, when every read, keyed or not,
 * is loading again.
 */
import { act, useLayoutEffect, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { ApiError, SignInRedirect, createApiClient } from "../src/app/api.js";
import { BELOW_MD_QUERY, useBelowLg, useBelowMd } from "../src/app/breakpoints.js";
import { prefetchResource, useResource, type Resource } from "../src/app/states.js";
import { createLiveClient } from "../src/live/client.js";
import { endSession, invalidateResourcePrefixes, readStopped } from "../src/live/resources.js";
import { DesignSystemRefusal } from "../src/refusals.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;

let root: Root;

beforeEach(() => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  document.body.innerHTML = "";
});

describe("the breakpoint hooks", () => {
  it("read the viewport against md (42rem) and lg (66rem), and follow it when it changes", async () => {
    const seen: { md: boolean; lg: boolean }[] = [];
    function Probe(): ReactNode {
      seen.push({ md: useBelowMd(), lg: useBelowLg() });
      return null;
    }
    page.happyDOM.setViewport({ width: 1280, height: 800 });
    act(() => {
      root.render(<Probe />);
    });
    expect(seen.at(-1)).toEqual({ md: false, lg: false });
    await act(async () => {
      page.happyDOM.setViewport({ width: 900, height: 800 });
      await page.happyDOM.waitUntilComplete();
    });
    expect(seen.at(-1)).toEqual({ md: false, lg: true });
    await act(async () => {
      page.happyDOM.setViewport({ width: 375, height: 800 });
      await page.happyDOM.waitUntilComplete();
    });
    expect(seen.at(-1)).toEqual({ md: true, lg: true });
  });

  it("subscribe to the viewport once, however often the screen renders", () => {
    const added: string[] = [];
    const realMatchMedia = page.matchMedia.bind(page);
    page.matchMedia = ((media: string) => {
      const list = realMatchMedia(media);
      const add = list.addEventListener.bind(list);
      list.addEventListener = ((type: string, listener: never) => {
        added.push(media);
        add(type, listener);
      }) as typeof list.addEventListener;
      return list;
    }) as typeof page.matchMedia;
    let rerender: (() => void) | undefined;
    function Probe(): ReactNode {
      const [, setCount] = useState(0);
      rerender = () => setCount((count) => count + 1);
      useBelowMd();
      return null;
    }
    try {
      act(() => {
        root.render(<Probe />);
      });
      for (let i = 0; i < 3; i += 1) {
        act(() => {
          rerender?.();
        });
      }
      expect(added).toEqual([BELOW_MD_QUERY]);
    } finally {
      page.matchMedia = realMatchMedia;
    }
  });
});

/** A loader whose runs the test settles by hand, each with the signal it was given. */
function scripted() {
  const runs: { signal: AbortSignal; resolve: (value: string) => void; reject: (error: unknown) => void }[] = [];
  const loader = (signal: AbortSignal): Promise<string> =>
    new Promise((resolve, reject) => {
      runs.push({ signal, resolve, reject });
    });
  return { runs, loader };
}

describe("useResource", () => {
  function mount(loader: (signal: AbortSignal) => Promise<string>, deps: unknown[] = []): { current: () => Resource<string> } {
    let latest: Resource<string> | undefined;
    function Probe(props: { deps: unknown[] }): ReactNode {
      latest = useResource(loader, props.deps);
      return null;
    }
    act(() => {
      root.render(<Probe deps={deps} />);
    });
    return {
      current: () => {
        if (latest === undefined) throw new Error("not rendered");
        return latest;
      },
    };
  }

  // Catches a reload (a refetch after a save, a refresh) blanking the screen to loading and back: the data it holds stays until the new answer settles.
  it("is loading, then ready with the data, and on reload keeps that data on screen until the new answer settles", async () => {
    const { runs, loader } = scripted();
    const resource = mount(loader);
    expect(resource.current()).toMatchObject({ state: "loading", refreshing: false });
    await act(async () => {
      runs.at(-1)?.resolve("first");
    });
    expect(resource.current()).toMatchObject({ state: "ready", data: "first" });
    act(() => {
      resource.current().reload();
    });
    expect(runs).toHaveLength(2);
    expect(resource.current()).toMatchObject({ state: "ready", data: "first", refreshing: true });
    await act(async () => {
      runs.at(-1)?.resolve("second");
    });
    expect(resource.current()).toMatchObject({ state: "ready", data: "second" });
  });

  const failure = (status: number, code: string, retryAfterSeconds?: number): ApiError =>
    new ApiError({ status, code, title: "Refused", correlationId: "cor_2", retryAfterSeconds });

  // Catches an answer staying on screen after its reader lost access: a failure that may mean so replaces it.
  it.each([
    ["a 401", failure(401, "invalid_token")],
    ["a 403", failure(403, "forbidden")],
    ["a 404", failure(404, "not_found")],
    ["a refusal a gateway relayed as a 502", failure(502, "forbidden")],
    ["an error the loader did not name", new TypeError("boom")],
  ])("shows a reload's failure in place of the data it held: %s", async (_name, refusal) => {
    const { runs, loader } = scripted();
    const resource = mount(loader);
    await act(async () => {
      runs.at(-1)?.resolve("first");
    });
    act(() => {
      resource.current().reload();
    });
    await act(async () => {
      runs.at(-1)?.reject(refusal);
    });
    expect(resource.current()).toMatchObject({ state: "error", data: undefined, refreshing: false });
  });

  // Catches a server briefly down replacing a screen the person is reading with an error (DSN-15).
  it.each([
    ["no answer", failure(0, "service_unavailable")],
    ["a deadline", failure(0, "gateway_timeout_upstream")],
    ["a body cut off", failure(200, "bad_gateway_upstream")],
    ["a 429", failure(429, "rate_limited")],
    ["a 500", failure(500, "internal_error")],
    ["a 503", failure(503, "service_unavailable")],
    ["a loader's own deadline", new DOMException("late", "TimeoutError")],
  ])("keeps the data on screen when a reload fails for a reason that passes: %s", async (_name, passing) => {
    const { runs, loader } = scripted();
    const resource = mount(loader);
    await act(async () => {
      runs.at(-1)?.resolve("first");
    });
    act(() => {
      resource.current().reload();
    });
    await act(async () => {
      runs.at(-1)?.reject(passing);
    });
    expect(resource.current()).toMatchObject({ state: "ready", data: "first", error: undefined, refreshing: false, answersAsk: true });
  });

  // Catches data kept after a failure going stale for good: nothing else reads it again.
  it("reads again by itself after such a failure, backing off and waiting out Retry-After, until one answers", async () => {
    vi.useFakeTimers();
    const roll = vi.spyOn(Math, "random").mockReturnValue(1);
    try {
      const { runs, loader } = scripted();
      const resource = mount(loader);
      const pass = (ms: number): Promise<void> => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
      const settle = (run: () => void): Promise<void> => act(async () => run());
      await settle(() => runs[0]?.resolve("first"));
      act(() => resource.current().reload());
      await settle(() => runs[1]?.reject(failure(503, "service_unavailable")));
      // The top roll draws the whole window: 20 s, then 40 s, then the longer Retry-After.
      await pass(19_999);
      expect(runs).toHaveLength(2);
      await pass(1);
      expect(runs).toHaveLength(3);
      expect(resource.current()).toMatchObject({ state: "ready", data: "first", refreshing: true });
      await settle(() => runs[2]?.reject(failure(503, "service_unavailable")));
      await pass(39_999);
      expect(runs).toHaveLength(3);
      await pass(1);
      expect(runs).toHaveLength(4);
      await settle(() => runs[3]?.reject(failure(429, "rate_limited", 200)));
      await pass(199_999);
      expect(runs).toHaveLength(4);
      await pass(1);
      expect(runs).toHaveLength(5);
      await settle(() => runs[4]?.resolve("second"));
      expect(resource.current()).toMatchObject({ state: "ready", data: "second", refreshing: false });
      await pass(10 * 60_000);
      expect(runs).toHaveLength(5);
    } finally {
      roll.mockRestore();
      vi.useRealTimers();
    }
  });

  // Catches one ask's data standing for another whose first read failed: the error is that ask's own.
  it("shows the failure of a new ask's read, however it failed, in place of another ask's data", async () => {
    const { runs, loader } = scripted();
    let latest: Resource<string> | undefined;
    function Probe(props: { ask: string }): ReactNode {
      latest = useResource(loader, [props.ask]);
      return null;
    }
    act(() => root.render(<Probe ask="a" />));
    await act(async () => {
      runs[0]?.resolve("a's");
    });
    act(() => root.render(<Probe ask="b" />));
    expect(latest).toMatchObject({ state: "ready", data: "a's", answersAsk: false });
    await act(async () => {
      runs[1]?.reject(failure(503, "service_unavailable"));
    });
    expect(latest).toMatchObject({ state: "error", data: undefined });
  });

  // Catches "Try again" on an error showing the old error with no sign the retry is under way.
  it("is loading again while a reload from a failure runs", async () => {
    const { runs, loader } = scripted();
    const resource = mount(loader);
    await act(async () => {
      runs.at(-1)?.reject(new ApiError({ status: 503, code: "service_unavailable", title: "Down", correlationId: "cor_3" }));
    });
    act(() => {
      resource.current().reload();
    });
    expect(resource.current().state).toBe("loading");
  });

  it("fails with the ApiError thrown, or an internal_error for anything else", async () => {
    const failed = scripted();
    const resource = mount(failed.loader);
    const refusal = new ApiError({ status: 409, code: "conflict", title: "Changed", correlationId: "cor_1" });
    await act(async () => {
      failed.runs.at(-1)?.reject(refusal);
    });
    expect(resource.current()).toMatchObject({ state: "error", error: refusal });
    act(() => {
      resource.current().reload();
    });
    await act(async () => {
      failed.runs.at(-1)?.reject(new TypeError("boom"));
    });
    expect(resource.current().error).toMatchObject({ code: "internal_error", status: 0 });
  });

  it("stays loading on the way to sign-in", async () => {
    const { runs, loader } = scripted();
    const resource = mount(loader);
    await act(async () => {
      runs.at(-1)?.reject(new SignInRedirect("signing in"));
    });
    expect(resource.current().state).toBe("loading");
  });

  it("aborts the run a change of deps supersedes and drops its answer", async () => {
    const { runs, loader } = scripted();
    let latest: Resource<string> | undefined;
    function Probe(props: { id: string }): ReactNode {
      latest = useResource(loader, [props.id]);
      return null;
    }
    act(() => {
      root.render(<Probe id="inv_1" />);
    });
    act(() => {
      root.render(<Probe id="inv_2" />);
    });
    const [first, second] = runs.slice(-2);
    expect(first?.signal.aborted).toBe(true);
    await act(async () => {
      first?.resolve("stale");
    });
    expect(latest?.state).toBe("loading");
    await act(async () => {
      second?.resolve("fresh");
    });
    expect(latest).toMatchObject({ state: "ready", data: "fresh" });
  });

  // Catches every refetch after a save or a change of filter swapping the screen for loading (the adopter's 38 flashing screens, and a page that unmounted and lost its local state).
  it("after ready, never returns loading on a reload or a change of deps: it keeps the last data, refreshing while the read runs", async () => {
    const { runs, loader } = scripted();
    let latest: Resource<string> | undefined;
    const states: string[] = [];
    function Probe(props: { filter: string }): ReactNode {
      latest = useResource(loader, [props.filter]);
      states.push(latest.state);
      return null;
    }
    act(() => {
      root.render(<Probe filter="open" />);
    });
    await act(async () => {
      runs.at(-1)?.resolve("open invoices");
    });
    expect(latest).toMatchObject({ state: "ready", data: "open invoices", refreshing: false });
    states.length = 0;

    act(() => {
      latest?.reload();
    });
    expect(latest).toMatchObject({ state: "ready", data: "open invoices", refreshing: true });
    await act(async () => {
      runs.at(-1)?.resolve("open invoices, saved");
    });
    expect(latest).toMatchObject({ state: "ready", data: "open invoices, saved", refreshing: false });

    act(() => {
      root.render(<Probe filter="overdue" />);
    });
    expect(runs.at(-2)?.signal.aborted).toBe(true);
    expect(latest).toMatchObject({ state: "ready", data: "open invoices, saved", refreshing: true });
    await act(async () => {
      runs.at(-1)?.resolve("overdue invoices");
    });
    expect(latest).toMatchObject({ state: "ready", data: "overdue invoices", refreshing: false });
    expect(states).not.toContain("loading");
  });

  // Catches a screen that cannot tell a reload of its own ask from a held answer to another one: a new filter's screen showed the old filter's rows as its own.
  it("carries the deps its answer is for: a reload still answers the ask, a change of deps holds an answer to another", async () => {
    const { runs, loader } = scripted();
    let latest: Resource<string> | undefined;
    function Probe(props: { filter: string }): ReactNode {
      latest = useResource(loader, [props.filter]);
      return null;
    }
    act(() => {
      root.render(<Probe filter="open" />);
    });
    expect(latest).toMatchObject({ state: "loading", answers: undefined, answersAsk: false });
    await act(async () => {
      runs.at(-1)?.resolve("open invoices");
    });
    expect(latest).toMatchObject({ state: "ready", answers: ["open"], answersAsk: true });

    act(() => {
      latest?.reload();
    });
    expect(latest).toMatchObject({ refreshing: true, answers: ["open"], answersAsk: true });

    act(() => {
      root.render(<Probe filter="overdue" />);
    });
    expect(latest).toMatchObject({ state: "ready", data: "open invoices", refreshing: true, answers: ["open"], answersAsk: false });
    await act(async () => {
      runs.at(-1)?.resolve("overdue invoices");
    });
    expect(latest).toMatchObject({ data: "overdue invoices", answers: ["overdue"], answersAsk: true });

    act(() => {
      root.render(<Probe filter="paid" />);
    });
    await act(async () => {
      runs.at(-1)?.reject(new ApiError({ status: 503, code: "service_unavailable", title: "Down", correlationId: "cor_4" }));
    });
    expect(latest).toMatchObject({ state: "error", answers: ["paid"], answersAsk: true });
  });

  // Catches a re-read made by bumping a counter in deps reading as a new ask, so the screen shows loading on every re-read.
  it("keys answersAsk on the ask it is given: a counter in deps re-reads as a reload, a change of the ask holds another's answer", async () => {
    const { runs, loader } = scripted();
    let latest: Resource<string> | undefined;
    function Probe(props: { filter: string; reads: number }): ReactNode {
      latest = useResource(loader, [props.filter, props.reads], { ask: [props.filter] });
      return null;
    }
    act(() => {
      root.render(<Probe filter="open" reads={0} />);
    });
    await act(async () => {
      runs.at(-1)?.resolve("open invoices");
    });
    expect(latest).toMatchObject({ state: "ready", answers: ["open"], answersAsk: true });

    act(() => {
      root.render(<Probe filter="open" reads={1} />);
    });
    expect(runs).toHaveLength(2);
    expect(latest).toMatchObject({ refreshing: true, answers: ["open"], answersAsk: true });
    await act(async () => {
      runs.at(-1)?.resolve("open invoices, again");
    });

    act(() => {
      root.render(<Probe filter="overdue" reads={1} />);
    });
    expect(latest).toMatchObject({ data: "open invoices, again", answers: ["open"], answersAsk: false });
    await act(async () => {
      runs.at(-1)?.resolve("overdue invoices");
    });
    expect(latest).toMatchObject({ data: "overdue invoices", answers: ["overdue"], answersAsk: true });
  });
});

describe("useResource with a key", () => {
  const INVOICE = ["billing.invoices", "inv_1"] as const;
  const PROJECT = ["work.projects", "prj_1"] as const;

  /** Every render's answer, per reader. */
  let seen: Map<string, Resource<string>[]>;
  beforeEach(() => {
    seen = new Map();
  });
  afterEach(() => {
    vi.useRealTimers();
    // The document leaving is what drops the page's cache; each test starts from an empty one.
    page.dispatchEvent(new page.Event("pagehide"));
  });

  function Read(props: { name: string; loader: (signal: AbortSignal) => Promise<string>; cacheKey?: readonly unknown[]; deps?: unknown[] }): ReactNode {
    const resource = useResource(props.loader, props.deps ?? [props.name], props.cacheKey === undefined ? {} : { key: props.cacheKey });
    seen.set(props.name, [...(seen.get(props.name) ?? []), resource]);
    return null;
  }
  function show(...reads: ReactNode[]): void {
    act(() => {
      root.render(<>{reads}</>);
    });
  }
  function latest(name: string): Resource<string> | undefined {
    return seen.get(name)?.at(-1);
  }
  function statesOf(name: string): string[] {
    return (seen.get(name) ?? []).map((resource) => resource.state);
  }
  /** A reader mounted, answered and unmounted, so the cache keeps its answer and nothing reads it. */
  async function keep(key: readonly unknown[], answer: string): Promise<void> {
    // A turn first, so a read an earlier reader left is let go and this one reads for itself.
    await act(async () => {
      root.render(null);
    });
    const { runs, loader } = scripted();
    show(<Read key="keeper" name="keeper" loader={loader} cacheKey={key} />);
    await act(async () => {
      runs.at(-1)?.resolve(answer);
    });
    expect(latest("keeper")).toMatchObject({ state: "ready", data: answer });
    show();
  }
  function apiClient(fetch: typeof globalThis.fetch) {
    return createApiClient({
      fetch,
      location: { pathname: "/", search: "", assign: () => undefined },
      now: () => 0,
      randomUUID: () => "key-1",
    });
  }
  const answered = (status: number): typeof globalThis.fetch => async () => new Response(status === 204 ? null : "{}", { status, headers: { "content-type": "application/json" } });

  // Catches twenty panels reading one record each sending their own request: readers of a key share the load in flight.
  it("shares one load between readers of the same key while it runs, and keeps it for a reader that stays", async () => {
    const { runs, loader } = scripted();
    show(<Read key="a" name="a" loader={loader} cacheKey={INVOICE} />, <Read key="b" name="b" loader={loader} cacheKey={INVOICE} />);
    show(<Read key="a" name="a" loader={loader} cacheKey={INVOICE} />, <Read key="b" name="b" loader={loader} cacheKey={INVOICE} />, <Read key="c" name="c" loader={loader} cacheKey={INVOICE} />);
    expect(runs).toHaveLength(1);
    show(<Read key="b" name="b" loader={loader} cacheKey={INVOICE} />);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    expect(runs[0]?.signal.aborted).toBe(false);
    expect(latest("b")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: false });
  });

  // Catches a navigation back to a screen blanking to loading: the kept answer shows at once, refreshing, while it is read again.
  it("shows a remounted key's kept answer at once, ready and refreshing, and reads it again behind it", async () => {
    await keep(INVOICE, "invoice 1");
    const { runs, loader } = scripted();
    show(<Read key="back" name="back" loader={loader} cacheKey={INVOICE} />);
    expect(statesOf("back")).not.toContain("loading");
    expect(latest("back")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: true });
    expect(runs).toHaveLength(1);
    await act(async () => {
      runs[0]?.resolve("invoice 1, changed");
    });
    expect(latest("back")).toMatchObject({ state: "ready", data: "invoice 1, changed", refreshing: false });
  });

  // Catches a prefetch the screen ignores, reading again or showing loading: its answer is used for 10 s, and after that read again behind it.
  it("runs a prefetch's loader once, and a mount within 10 s shows its answer with no loading state and no read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { runs, loader } = scripted();
    prefetchResource(INVOICE, loader);
    prefetchResource(INVOICE, loader);
    expect(runs).toHaveLength(1);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    show(<Read key="next" name="next" loader={loader} cacheKey={INVOICE} />);
    expect(statesOf("next")).not.toContain("loading");
    expect(latest("next")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: false });
    expect(runs).toHaveLength(1);
    show();
    vi.advanceTimersByTime(10_001);
    show(<Read key="later" name="later" loader={loader} cacheKey={INVOICE} />);
    expect(latest("later")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: true });
    expect(runs).toHaveLength(2);
  });

  // Catches a change of deps under a prefetched key being swallowed: only a mount or a change of key may use the fresh answer without a read.
  it("reads on a change of deps that keeps the key, even while a prefetch's answer is fresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { runs, loader } = scripted();
    prefetchResource(INVOICE, loader);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    show(<Read key="r" name="r" loader={loader} cacheKey={INVOICE} deps={["inv_1", 0]} />);
    expect(runs).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    show(<Read key="r" name="r" loader={loader} cacheKey={INVOICE} deps={["inv_1", 1]} />);
    expect(runs).toHaveLength(2);
    expect(latest("r")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: true });
    await act(async () => {
      runs[1]?.resolve("invoice 1, counted");
    });
    expect(latest("r")).toMatchObject({ state: "ready", data: "invoice 1, counted", refreshing: false });
  });

  // Catches a write between a mount's render and its effect leaving the screen on the answer from before the write.
  it("reads a prefetched key on mount when it was marked stale after the render that would have used it", async () => {
    const { runs, loader } = scripted();
    prefetchResource(INVOICE, loader);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    // A layout effect runs after every render in the commit and before any passive effect: it stands in for a write landing in between.
    function Write(): ReactNode {
      useLayoutEffect(() => {
        invalidateResourcePrefixes(undefined);
      }, []);
      return null;
    }
    show(<Write key="w" />, <Read key="r" name="r" loader={loader} cacheKey={INVOICE} />);
    expect(runs).toHaveLength(2);
  });

  // Catches every pointer pass over a link repeating a prefetch that just failed.
  it("runs a key's prefetch again only 10 s after it failed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { runs, loader } = scripted();
    prefetchResource(INVOICE, loader);
    await act(async () => {
      runs[0]?.reject(new ApiError({ status: 503, code: "service_unavailable", title: "Down", correlationId: "cor_5" }));
    });
    prefetchResource(INVOICE, loader);
    vi.advanceTimersByTime(9_999);
    prefetchResource(INVOICE, loader);
    expect(runs).toHaveLength(1);
    vi.advanceTimersByTime(2);
    prefetchResource(INVOICE, loader);
    expect(runs).toHaveLength(2);
  });

  // Catches ["x", undefined] and ["x", null] sharing an answer: a key part JSON would write as another value is refused.
  it("refuses a key part that is no JSON value, before a write is sent", async () => {
    const { runs, loader } = scripted();
    for (const part of [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => "id", new Map([["id", "inv_1"]]), { id: undefined }, { toJSON: () => "inv_1" }, new Date(0)]) {
      expect(() => {
        prefetchResource(["billing.invoices", part], loader);
      }).toThrow(DesignSystemRefusal);
    }
    expect(runs).toHaveLength(0);
    prefetchResource(["billing.invoices", null, { id: "inv_1" }], loader);
    expect(runs).toHaveLength(1);
    const sent: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      sent.push(String(input));
      return new Response(null, { status: 204 });
    };
    await expect(apiClient(fetch).post("/v1/invoices", {}, { invalidates: [["billing.invoices", undefined]] })).rejects.toThrow(DesignSystemRefusal);
    expect(sent).toEqual([]);
  });

  // Catches a mount during a prefetch starting a second read: it joins the one running.
  it("joins a prefetch still running instead of reading again", async () => {
    const { runs, loader } = scripted();
    prefetchResource(INVOICE, loader);
    show(<Read key="next" name="next" loader={loader} cacheKey={INVOICE} />);
    expect(runs).toHaveLength(1);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    expect(latest("next")).toMatchObject({ state: "ready", data: "invoice 1" });
  });

  // Catches a save leaving every screen on the old answer: a write marks keys stale and the mounted readers read again behind their data.
  it("reads mounted keys again after a write through the API client: every key by default, only those it names in invalidates", async () => {
    const invoice = scripted();
    const project = scripted();
    show(<Read key="i" name="i" loader={invoice.loader} cacheKey={INVOICE} />, <Read key="p" name="p" loader={project.loader} cacheKey={PROJECT} />);
    await act(async () => {
      invoice.runs[0]?.resolve("invoice 1");
      project.runs[0]?.resolve("project 1");
    });

    await act(async () => {
      await apiClient(answered(204)).post("/v1/invoices/inv_1/send");
    });
    expect([invoice.runs.length, project.runs.length]).toEqual([2, 2]);
    expect(latest("i")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: true });
    await act(async () => {
      invoice.runs[1]?.resolve("invoice 1, sent");
      project.runs[1]?.resolve("project 1");
    });
    expect(latest("i")).toMatchObject({ data: "invoice 1, sent", refreshing: false });

    await act(async () => {
      await apiClient(answered(200)).patch("/v1/invoices/inv_1", { memo: "x" }, { invalidates: [["billing.invoices"]] });
    });
    expect([invoice.runs.length, project.runs.length]).toEqual([3, 2]);

    // A read, or a write the server refused, changes nothing.
    await act(async () => {
      await apiClient(answered(200)).get("/v1/invoices");
      await apiClient(answered(409))
        .post("/v1/invoices", {})
        .catch(() => undefined);
    });
    expect([invoice.runs.length, project.runs.length]).toEqual([3, 2]);

    // A file storage took is a write too; one storage refused changed nothing.
    await act(async () => {
      await apiClient(answered(200)).upload("https://storage.example/inv_1.pdf", {}, new Blob(["pdf"]), { invalidates: [["work.projects"]] });
    });
    expect([invoice.runs.length, project.runs.length]).toEqual([3, 3]);
    await act(async () => {
      await apiClient(answered(200)).upload("https://storage.example/inv_1.pdf", {}, new Blob(["pdf"]));
    });
    expect([invoice.runs.length, project.runs.length]).toEqual([4, 4]);
    await act(async () => {
      await apiClient(answered(500))
        .upload("https://storage.example/inv_1.pdf", {}, new Blob(["pdf"]))
        .catch(() => undefined);
    });
    expect([invoice.runs.length, project.runs.length]).toEqual([4, 4]);
  });

  // Catches the live change read reloading a query cache's lists but leaving keyed reads stale: a changed type re-reads the keyed reads of that type.
  it("reads mounted keys of a type the live change read reports changed, with no query client given", async () => {
    const invoice = scripted();
    const project = scripted();
    show(<Read key="i" name="i" loader={invoice.loader} cacheKey={INVOICE} />, <Read key="p" name="p" loader={project.loader} cacheKey={PROJECT} />);
    await act(async () => {
      invoice.runs[0]?.resolve("invoice 1");
      project.runs[0]?.resolve("project 1");
    });
    const asked: string[] = [];
    const live = createLiveClient({
      build: "b1",
      compat: 1,
      resourceTypes: ["billing.invoices", "work.projects"],
      initialCursor: "1",
      isVisible: () => true,
      fetch: async (input) => {
        asked.push(String(input));
        return new Response(JSON.stringify({ cursor: "2", changed: ["billing.invoices"] }), { status: 200 });
      },
    });
    live.start();
    try {
      await vi.waitFor(() => {
        expect(invoice.runs).toHaveLength(2);
      });
      expect(asked[0]).toContain("types=billing.invoices,work.projects");
      expect(project.runs).toHaveLength(1);
      expect(latest("i")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: true });
    } finally {
      live.stop();
    }
  });

  // Catches readers of one key each retrying on its own, and a kept answer lost to a server briefly down.
  it("keeps a key's answer through a failure that passes, for a later mount too, and its readers retry as one load", async () => {
    vi.useFakeTimers();
    const { runs, loader } = scripted();
    show(<Read key="a" name="a" loader={loader} cacheKey={INVOICE} />, <Read key="b" name="b" loader={loader} cacheKey={INVOICE} />);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    act(() => invalidateResourcePrefixes([INVOICE]));
    expect(runs).toHaveLength(2);
    await act(async () => {
      runs[1]?.reject(new ApiError({ status: 503, code: "service_unavailable", title: "Down", correlationId: "cor_6" }));
    });
    expect(latest("a")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: false });
    expect(latest("b")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(runs).toHaveLength(3);
    await act(async () => {
      runs[2]?.reject(new ApiError({ status: 503, code: "service_unavailable", title: "Down", correlationId: "cor_7" }));
    });
    show(<Read key="c" name="c" loader={loader} cacheKey={INVOICE} />);
    expect(latest("c")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: true });
  });

  // Catches a refusal or an abandoned read coming back later as ready data.
  it("keeps nothing from a refused or aborted read: the next mount is loading", async () => {
    await keep(INVOICE, "invoice 1");
    const failing = scripted();
    show(<Read key="f" name="f" loader={failing.loader} cacheKey={INVOICE} />);
    await act(async () => {
      failing.runs[0]?.reject(new ApiError({ status: 403, code: "forbidden", title: "Refused", correlationId: "cor_5" }));
    });
    expect(latest("f")).toMatchObject({ state: "error" });
    show();

    const aborted = scripted();
    show(<Read key="g" name="g" loader={aborted.loader} cacheKey={INVOICE} />);
    expect(latest("g")?.state).toBe("loading");
    await act(async () => {
      root.render(null);
    });
    expect(aborted.runs[0]?.signal.aborted).toBe(true);
    await act(async () => {
      aborted.runs[0]?.resolve("too late");
    });

    const next = scripted();
    show(<Read key="h" name="h" loader={next.loader} cacheKey={INVOICE} />);
    expect(latest("h")?.state).toBe("loading");
  });

  // Catches the cache leaking into reads that never asked for it: without a key nothing is shared, kept or re-read by a write.
  it("leaves a read without a key its own: no shared load, no kept answer, no re-read on a write", async () => {
    const { runs, loader } = scripted();
    show(<Read key="a" name="a" loader={loader} />, <Read key="b" name="b" loader={loader} />);
    expect(runs).toHaveLength(2);
    await act(async () => {
      runs[0]?.resolve("a");
      runs[1]?.resolve("b");
    });
    await act(async () => {
      await apiClient(answered(204)).post("/v1/invoices");
    });
    expect(runs).toHaveLength(2);
    show();
    show(<Read key="a" name="a" loader={loader} />);
    expect(latest("a")?.state).toBe("loading");
  });

  // Catches a cache that grows without end or shows a person's data after their session ended.
  it("keeps 100 answers and none older than 5 minutes, and drops all on pagehide and on a 401", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let index = 0; index <= 100; index += 1) await keep(["billing.invoices", `inv_${index}`], `invoice ${index}`);
    const { loader } = scripted();
    show(<Read key="oldest" name="oldest" loader={loader} cacheKey={["billing.invoices", "inv_0"]} />, <Read key="newest" name="newest" loader={loader} cacheKey={["billing.invoices", "inv_100"]} />);
    expect(latest("oldest")?.state).toBe("loading");
    expect(latest("newest")).toMatchObject({ state: "ready", data: "invoice 100" });
    show();

    await keep(INVOICE, "invoice 1");
    vi.advanceTimersByTime(5 * 60_000 + 1);
    show(<Read key="aged" name="aged" loader={loader} cacheKey={INVOICE} />);
    expect(latest("aged")?.state).toBe("loading");
    show();

    await keep(INVOICE, "invoice 1");
    page.dispatchEvent(new page.Event("pagehide"));
    show(<Read key="left" name="left" loader={loader} cacheKey={INVOICE} />);
    expect(latest("left")?.state).toBe("loading");
    show();

    await keep(INVOICE, "invoice 1");
    await act(async () => {
      await apiClient(answered(401))
        .get("/v1/invoices")
        .catch(() => undefined);
    });
    show(<Read key="signed-out" name="signed-out" loader={loader} cacheKey={INVOICE} />);
    expect(latest("signed-out")?.state).toBe("loading");
  });

  // Catches a prefetch, or a screen's read, running on under a session that ended and its answer reaching the screen.
  it("aborts every load in flight on pagehide and on a 401, a prefetch's included, and tells its reader nothing", async () => {
    const prefetched = scripted();
    prefetchResource(INVOICE, prefetched.loader);
    const read = scripted();
    show(<Read key="r" name="r" loader={read.loader} cacheKey={PROJECT} />);
    page.dispatchEvent(new page.Event("pagehide"));
    expect([prefetched.runs[0]?.signal.aborted, read.runs[0]?.signal.aborted]).toEqual([true, true]);
    await act(async () => {
      read.runs[0]?.reject(new ApiError({ status: 0, code: "service_unavailable", title: "Aborted", correlationId: null }));
    });
    expect(latest("r")?.state).toBe("loading");

    prefetchResource(INVOICE, prefetched.loader);
    await act(async () => {
      await apiClient(answered(401))
        .get("/v1/invoices")
        .catch(() => undefined);
    });
    expect(prefetched.runs[1]?.signal.aborted).toBe(true);
  });

  /** The page's API client module as another tab of the origin loads it: its own cache, its own channel. */
  async function anotherTab() {
    vi.resetModules();
    return { api: await import("../src/app/api.js") };
  }

  // Catches another open tab keeping, and showing to the next person, the answers read under a session that ended elsewhere.
  it("drops every kept answer and reads mounted keys again when the session ends in another tab of the origin", async () => {
    await keep(PROJECT, "project 1");
    const { runs, loader } = scripted();
    show(<Read key="i" name="i" loader={loader} cacheKey={INVOICE} />);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    const other = await anotherTab();
    await act(async () => {
      await other.api
        .createApiClient({ fetch: answered(401), location: { pathname: "/", search: "", assign: () => undefined }, now: () => 0, randomUUID: () => "key-1" })
        .get("/v1/invoices")
        .catch(() => undefined);
    });
    await vi.waitFor(() => {
      expect(runs).toHaveLength(2);
    });
    // The ended session's answer left the screen with the first render after: never shown as refreshing.
    expect(latest("i")).toMatchObject({ state: "loading", data: undefined, refreshing: false });
    const project = scripted();
    show(<Read key="i" name="i" loader={loader} cacheKey={INVOICE} />, <Read key="p" name="p" loader={project.loader} cacheKey={PROJECT} />);
    expect(latest("p")?.state).toBe("loading");
  });

  // Catches a tab that outlived a sign-out keeping its answers: its own change read's 401 drops them and its screens read again.
  it("drops every kept answer and reads mounted keys again when the live change read is answered 401", async () => {
    await keep(PROJECT, "project 1");
    const { runs, loader } = scripted();
    show(<Read key="i" name="i" loader={loader} cacheKey={INVOICE} />);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    let changeReads = 0;
    const live = createLiveClient({
      build: "b1",
      compat: 1,
      resourceTypes: ["billing.invoices"],
      initialCursor: "1",
      isVisible: () => true,
      // A zero jitter draw retries the failed read at once.
      random: () => 0,
      // One 401 ends the session; the poll's retries wait until stop, so one end is counted, however fast the backoff fires.
      fetch: (_input, init) =>
        changeReads++ === 0
          ? Promise.resolve(new Response(null, { status: 401 }))
          : new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
            }),
    });
    live.start();
    try {
      await vi.waitFor(() => {
        expect(runs).toHaveLength(2);
      });
    } finally {
      live.stop();
    }
    const project = scripted();
    show(<Read key="i" name="i" loader={loader} cacheKey={INVOICE} />, <Read key="p" name="p" loader={project.loader} cacheKey={PROJECT} />);
    expect(latest("p")?.state).toBe("loading");
  });

  /** A live client whose change reads are answered with `statuses` in turn, then left waiting; `reads` counts them. */
  function changeReads(...statuses: number[]) {
    let reads = 0;
    const live = createLiveClient({
      build: "b1",
      compat: 1,
      resourceTypes: ["billing.invoices"],
      initialCursor: "1",
      isVisible: () => true,
      random: () => 0,
      fetch: (_input, init) => {
        const status = statuses[reads++];
        if (status === 200) return Promise.resolve(Response.json({ cursor: "2", changed: [] }));
        if (status !== undefined) return Promise.resolve(new Response(null, { status }));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      },
    });
    return { live, reads: () => reads };
  }

  // Catches a screen's own read, one with no key, keeping the ended session's answer on screen for good.
  it("takes a read without a key off the screen and reads it again when the change read is answered 401", async () => {
    const { runs, loader } = scripted();
    // The change read runs while a screen reads a key it watches.
    show(<Read key="own" name="own" loader={loader} />, <Read key="i" name="i" loader={scripted().loader} cacheKey={INVOICE} />);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    const { live, reads } = changeReads(401);
    await act(async () => {
      live.start();
      await vi.waitFor(() => {
        expect(reads()).toBe(2);
      });
    });
    live.stop();
    expect(runs).toHaveLength(2);
    expect(latest("own")).toMatchObject({ state: "loading", data: undefined });
    await act(async () => {
      runs[1]?.reject(new ApiError({ status: 403, code: "forbidden", title: "Not yours", correlationId: null }));
    });
    expect(latest("own")).toMatchObject({ state: "error", data: undefined });
  });

  // Catches a server that is briefly down being taken for a sign-out: every screen would blank on each failed poll.
  it("keeps every answer on screen while the change read only fails, and when another read fails to refresh", async () => {
    const { runs, loader } = scripted();
    const other = scripted();
    show(<Read key="i" name="i" loader={loader} cacheKey={INVOICE} />, <Read key="own" name="own" loader={other.loader} />);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
      other.runs[0]?.resolve("mine");
    });
    const { live, reads } = changeReads(503, 503);
    await act(async () => {
      live.start();
      await vi.waitFor(() => {
        expect(reads()).toBe(3);
      });
    });
    live.stop();
    expect(latest("i")).toMatchObject({ state: "ready", data: "invoice 1" });
    expect(latest("own")).toMatchObject({ state: "ready", data: "mine" });
    act(() => latest("i")?.reload());
    await act(async () => {
      runs.at(-1)?.reject(new ApiError({ status: 503, code: "service_unavailable", title: "Down", correlationId: null }));
    });
    expect(latest("i")).toMatchObject({ state: "ready", data: "invoice 1", refreshing: false });
    expect(latest("own")).toMatchObject({ state: "ready", data: "mine" });
  });

  // Catches the tab that signs out reading again while the old session can still answer, and staying blank when it never left.
  it("on the tab that signs out, lets go of an answer still being read and reads again once a change read is answered", async () => {
    const { runs, loader } = scripted();
    const keyed = scripted();
    show(<Read key="own" name="own" loader={loader} />, <Read key="i" name="i" loader={keyed.loader} cacheKey={INVOICE} />);
    await act(async () => {
      keyed.runs[0]?.resolve("invoice 1");
    });
    act(() => {
      endSession();
      // Before any render: an answer that lands ahead of one would be shown.
      expect(runs[0]?.signal.aborted).toBe(true);
    });
    await act(async () => {
      runs[0]?.resolve("the ended session's");
    });
    expect([latest("own")?.state, latest("i")?.state]).toEqual(["loading", "loading"]);
    expect([runs.length, keyed.runs.length]).toEqual([1, 1]);
    const { live } = changeReads(200);
    live.start();
    await vi.waitFor(async () => {
      await act(async () => undefined);
      expect([runs.length, keyed.runs.length]).toEqual([2, 2]);
    });
    live.stop();
    await act(async () => {
      runs[1]?.resolve("after all");
    });
    expect(latest("own")).toMatchObject({ state: "ready", data: "after all" });
  });

  // Catches a session ending between a mount's render and its effects: the hook is not listening yet, and its copy of the kept answer would stay.
  it.each([
    ["waits when this page ended it", false],
    ["reads again when reads may run", true],
  ])("shows nothing of a kept answer when the session ends as the screen mounts, and %s", async (_name, again) => {
    const { runs, loader } = scripted();
    prefetchResource(INVOICE, loader);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    function End(): ReactNode {
      useLayoutEffect(() => {
        endSession();
        if (again) readStopped();
      }, []);
      return null;
    }
    show(<End key="e" />, <Read key="r" name="r" loader={loader} cacheKey={INVOICE} />);
    // The prefetch, and one read more only where reads may run.
    expect(runs).toHaveLength(again ? 2 : 1);
    expect(latest("r")).toMatchObject({ state: "loading", data: undefined });
    await act(async () => {
      runs.at(-1)?.resolve("the next answer");
    });
    expect(latest("r")).toMatchObject(again ? { state: "ready", data: "the next answer" } : { state: "loading", data: undefined });
    act(() => readStopped());
    await act(async () => {
      runs.at(-1)?.resolve("the next answer");
    });
    expect(latest("r")).toMatchObject({ state: "ready", data: "the next answer" });
  });

  // Catches Back to the page a sign-out left showing a loading state for good.
  it("reads a stopped screen again when Back brings the page out of the back/forward cache", async () => {
    const { runs, loader } = scripted();
    show(<Read key="own" name="own" loader={loader} />);
    await act(async () => {
      runs[0]?.resolve("invoice 1");
    });
    act(() => endSession());
    expect(runs).toHaveLength(1);
    await act(async () => {
      page.dispatchEvent(new page.Event("pageshow"));
    });
    expect(runs).toHaveLength(2);
  });

  // Catches the app's own query cache keeping answers read under a session another tab ended.
  it("empties the live layer's query cache when the session ends in another tab, or invalidates it when the cache cannot be emptied", async () => {
    const calls: string[] = [];
    const queries = (removable: boolean) => ({
      getQueryCache: () => ({ getAll: () => [] }),
      getMutationCache: () => ({ subscribe: () => () => undefined }),
      invalidateQueries: async () => {
        calls.push("invalidate");
      },
      ...(removable ? { removeQueries: () => calls.push("remove") } : {}),
    });
    const options = { build: "b1", compat: 1, resourceTypes: [], initialCursor: "1", isVisible: () => false, fetch: async () => new Response(null, { status: 204 }) };
    const withRemove = createLiveClient({ ...options, queryClient: queries(true) });
    const withoutRemove = createLiveClient({ ...options, queryClient: queries(false) });
    withRemove.start();
    withoutRemove.start();
    try {
      const other = await anotherTab();
      await act(async () => {
        await other.api
          .createApiClient({ fetch: answered(401), location: { pathname: "/", search: "", assign: () => undefined }, now: () => 0, randomUUID: () => "key-1" })
          .get("/v1/invoices")
          .catch(() => undefined);
      });
      await vi.waitFor(() => {
        expect(calls.sort()).toEqual(["invalidate", "remove"]);
      });
    } finally {
      withRemove.stop();
      withoutRemove.stop();
    }
  });
});
