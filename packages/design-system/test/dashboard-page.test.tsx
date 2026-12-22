// @vitest-environment happy-dom
/**
 * The described dashboard page story, rendered to the end of its calls: every
 * reader's page shows the panels `describe_dashboard` answered, each with its
 * metric's numbers. The pixel baselines hold the top of each page; this holds
 * the panels below it. happy-dom has no SVG geometry, so the drawn chart is a
 * stub here: the chart itself is the visual tier's. A `MetricChart` alone, under
 * the same stub, holds which kind it shows once mounted.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MetricResult } from "@yourfriendaaron/capability";
import type { Window } from "happy-dom";
import { act, createElement, type FunctionComponent } from "react";
import { focusManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MetricChart, type MetricChartKind } from "../src/metric-chart.js";
import { ZoneProvider } from "../src/zone.js";
import { waitForRender } from "./support/wait-for-render.js";
import { answerOf, createMetricsPageClient, heldOutcome } from "../../capability/src/examples/metrics/page.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@carbon/charts-react", async (original) => {
  const drawn = () => null;
  return { ...(await original<Record<string, unknown>>()), LineChart: drawn, AreaChart: drawn, SimpleBarChart: drawn, GroupedBarChart: drawn };
});

type Args = Record<string, unknown>;
type Element = ReturnType<Window["document"]["createElement"]>;

// By path, as `stories.test.tsx` loads stories.
const STORY = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "DashboardPage.stories.tsx");
const stories = (await import(STORY)) as Record<string, { args?: Args; component?: unknown }>;
const page = stories["default"]!.component as FunctionComponent<Args>;
const argsOf = (name: string): Args => stories[name]!.args!;
const doc = (globalThis as unknown as { document: Window["document"] }).document;

let root: Root | undefined;
let host: Element | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

/** Renders a story and waits until no panel and no page is loading. */
async function rendered(args: Args): Promise<Element> {
  const el = doc.createElement("div");
  host = el;
  doc.body.append(el);
  const mounted = createRoot(el as unknown as Parameters<typeof createRoot>[0]);
  root = mounted;
  await act(async () => {
    mounted.render(createElement(page, args));
  });
  await waitForRender(() => {
    expect(el.querySelector('[data-cf="dashboard-panel"]')).not.toBeNull();
    expect(el.querySelector(".cds--inline-loading, .cds--skeleton")).toBeNull();
  });
  return el;
}

const views = (el: Element): (string | null)[] =>
  [...el.querySelectorAll('[data-cf="dashboard-panel"]')].map((panel) => panel.getAttribute("data-view"));

describe("the billing overview page", () => {
  it("shows a reader of invoices and their files all five panels, answered", async () => {
    const el = await rendered(argsOf("Overview"));
    expect(views(el)).toEqual(["tile", "tile", "chart", "chart", "table"]);
    expect(el.textContent).toContain("Billing overview");
    expect(el.textContent).toContain("Attached files");
    expect(el.textContent).not.toContain("Loading");
  });

  it("shows a reader who may not read invoice files the three overdue panels alone", async () => {
    const el = await rendered(argsOf("OverdueOnly"));
    expect(views(el)).toEqual(["tile", "chart", "table"]);
    expect(el.textContent).not.toContain("Attached files");
  });

  it("shows a one-region reader that region's numbers alone", async () => {
    const el = await rendered(argsOf("OneRegion"));
    expect(views(el)).toEqual(["tile", "tile", "chart", "chart", "table"]);
    expect(el.textContent).toContain("EMEA");
    expect(el.textContent).not.toContain("Americas");
    expect(el.textContent).not.toContain("Asia Pacific");
  });
});

/** The Overview reader's routes, with `pick` choosing each read's answer by its URL's turn: 1 for its first read. */
function turns(pick: (turn: number, url: URL) => "answer" | "fail" | "hold" | (() => Promise<Response>), failure: () => Promise<Response>) {
  const answering = argsOf("Overview")["fetch"] as typeof globalThis.fetch;
  const reads = new Map<string, number>();
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const turn = (reads.get(url.href) ?? 0) + 1;
    reads.set(url.href, turn);
    const chosen = pick(turn, url);
    if (chosen === "answer") return answering(input, init);
    if (chosen === "fail") return failure();
    if (typeof chosen === "function") return chosen();
    return new Promise<Response>(() => {});
  }) as typeof globalThis.fetch;
  return { fetch, reads };
}

const unreached = async (): Promise<Response> => {
  throw new TypeError("network down");
};
const failing = async (): Promise<Response> =>
  new Response(JSON.stringify({ code: "internal_error", detail: "boom", correlation_id: "cor_9" }), {
    status: 500,
    headers: { "content-type": "application/problem+json" },
  });

describe("the billing overview page over a failed refetch", () => {
  afterEach(() => {
    // Back to the page's own visibility.
    focusManager.setFocused(undefined);
  });

  it.each([
    ["an unreached app", unreached],
    ["a refusal", failing],
  ])("keeps every answer it shows when %s fails the refetch behind it", async (_name, failure) => {
    // Each URL answers its first read, fails its second, and holds every later one open.
    const { fetch, reads } = turns((turn) => (turn === 1 ? "answer" : turn === 2 ? "fail" : "hold"), failure);
    const el = await rendered({ fetch, origin: "https://billing.example" });
    expect(el.textContent).toContain("24 invoices");
    // Refocusing refetches each settled read; one still in flight is not read again, so a
    // third read of every URL means each second, failed read has settled.
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      // The answer stays on screen throughout, never the refusal behind it.
      expect(el.textContent).toContain("24 invoices");
      // The dashboard and its five panels.
      expect(reads.size).toBe(6);
      expect([...reads.values()].every((turn) => turn >= 3)).toBe(true);
    });
    expect(views(el)).toEqual(["tile", "tile", "chart", "chart", "table"]);
    expect(el.textContent).toContain("24 invoices");
    expect(el.textContent).toContain("34 files");
    expect(el.textContent).not.toContain("This is busy right now");
    expect(el.textContent).not.toContain("The fault is on our side");
  });

  // The bare 403 catches a withdrawal read from the problem document alone: a gateway's own page kept the answers on screen.
  it.each([
    [
      "the app's refusal",
      async (): Promise<Response> =>
        new Response(JSON.stringify({ code: "forbidden", detail: "No longer yours.", correlation_id: "cor_4" }), {
          status: 403,
          headers: { "content-type": "application/problem+json" },
        }),
    ],
    [
      "a gateway's bare 403",
      async (): Promise<Response> => new Response("<html><body>Forbidden</body></html>", { status: 403, headers: { "content-type": "text/html" } }),
    ],
  ])("drops the answers it shows when a refetch meets %s, saying the reader may no longer read them", async (_name, forbidden) => {
    const { fetch } = turns((turn) => (turn === 1 ? "answer" : turn === 2 ? "fail" : "hold"), forbidden);
    const el = await rendered({ fetch, origin: "https://billing.example" });
    expect(el.textContent).toContain("24 invoices");
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect(el.textContent).toContain("If you need this, ask whoever manages your access.");
    });
    expect(el.textContent).not.toContain("24 invoices");
    expect(el.textContent).not.toContain("34 files");
  });

  it("does not bring withdrawn answers back when the refetch after the refusal fails", async () => {
    const forbidden = async (): Promise<Response> =>
      new Response(JSON.stringify({ code: "forbidden", detail: "No longer yours.", correlation_id: "cor_4" }), {
        status: 403,
        headers: { "content-type": "application/problem+json" },
      });
    // Each URL answers, then refuses, then fails, then holds open.
    const { fetch, reads } = turns(
      (turn) => (turn === 1 ? "answer" : turn === 2 ? forbidden : turn === 3 ? "fail" : "hold"),
      failing,
    );
    const el = await rendered({ fetch, origin: "https://billing.example" });
    expect(el.textContent).toContain("24 invoices");
    // A fourth read of the dashboard means its failed third one has settled.
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect([...reads.entries()].some(([href, turn]) => href.includes("/v1/dashboards/") && turn >= 4)).toBe(true);
    });
    expect(el.textContent).not.toContain("24 invoices");
    expect(el.textContent).not.toContain("34 files");
  });

  it("shows the answers again when a refetch after their withdrawal answers", async () => {
    const forbidden = async (): Promise<Response> =>
      new Response(JSON.stringify({ code: "forbidden", detail: "No longer yours.", correlation_id: "cor_4" }), {
        status: 403,
        headers: { "content-type": "application/problem+json" },
      });
    const { fetch } = turns((turn) => (turn === 2 ? "fail" : "answer"), forbidden);
    const el = await rendered({ fetch, origin: "https://billing.example" });
    expect(el.textContent).toContain("24 invoices");
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect(el.textContent).toContain("If you need this, ask whoever manages your access.");
    });
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect(el.textContent).toContain("24 invoices");
      expect(el.textContent).toContain("34 files");
      expect(el.textContent).not.toContain("If you need this, ask whoever manages your access.");
    });
  });

  it("shows the fault in a panel whose first read answers with a body that is not JSON", async () => {
    const malformed = async (): Promise<Response> => new Response("{ not json", { status: 200, headers: { "content-type": "application/json" } });
    const { fetch } = turns((_turn, url) => (url.pathname === "/v1/metrics/attached-files" ? malformed : "answer"), unreached);
    const el = await rendered({ fetch, origin: "https://billing.example" });
    expect(el.textContent).toContain("The fault is on our side");
    expect(el.textContent).not.toContain("34 files");
    expect(el.textContent).toContain("24 invoices");
  });

  it("shows the refusal when the dashboard's first read fails", async () => {
    const { fetch } = turns((_turn, url) => (url.pathname.startsWith("/v1/dashboards/") ? "fail" : "answer"), unreached);
    const el = doc.createElement("div");
    host = el;
    doc.body.append(el);
    const mounted = createRoot(el as unknown as Parameters<typeof createRoot>[0]);
    root = mounted;
    await act(async () => {
      mounted.render(createElement(page, { fetch, origin: "https://billing.example" }));
    });
    await waitForRender(() => expect(el.textContent).toContain("This is busy right now"));
    expect(views(el)).toEqual([]);
  });

  it("shows the refusal in a panel whose first read fails, beside the others' answers", async () => {
    const { fetch } = turns((_turn, url) => (url.pathname === "/v1/metrics/attached-files" ? "fail" : "answer"), unreached);
    const el = await rendered({ fetch, origin: "https://billing.example" });
    expect(el.textContent).toContain("This is busy right now");
    expect(el.textContent).toContain("24 invoices");
  });
});

describe("a first read the query cache cancels", () => {
  // Catches a cancelled first read shown as a fault: a cancel that keeps no earlier state leaves the cache's own
  // CancelledError as the query's error, which read as an internal error while nothing had settled.
  it.each([
    ["back to its state before", { revert: true }],
    ["keeping no earlier state", { revert: false }],
  ])("shows as loading when the cancel goes %s", async (_name, options) => {
    const reads: AbortSignal[] = [];
    const client = createMetricsPageClient({
      origin: "https://billing.example",
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          if (init?.signal) reads.push(init.signal);
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
      consent: async () => ({ granted: true }),
    });
    const queryClient = new QueryClient();
    const observer = new QueryObserver(queryClient, {
      queryKey: ["invoices.metric", "overdue"],
      queryFn: ({ signal }) => answerOf(client.count({ period: "this_quarter", grain: "month", time_zone: "UTC" }, signal)),
      retry: false,
    });
    const off = observer.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      await queryClient.cancelQueries({ queryKey: ["invoices.metric", "overdue"] }, options);
      expect(reads[0]?.aborted).toBe(true);
      const state = queryClient.getQueryState(["invoices.metric", "overdue"]);
      expect(heldOutcome({ data: state?.data, error: state?.error ?? null })).toBeUndefined();
    } finally {
      off();
    }
  });
});

describe("a mounted MetricChart", () => {
  const RESULT: MetricResult = {
    label: "Open tickets",
    unit: "tickets",
    better: "down",
    definition: { text: "Tickets not yet closed.", owner: "Support", version: 1 },
    as_of: "2026-05-08T18:54:00.000Z",
    visibility: "asker",
    value: 3,
    previous: 2,
    series: [{ bucket: "2026-04-01", value: 3 }],
  };

  beforeEach(() => {
    host = doc.createElement("div");
    doc.body.append(host);
    root = createRoot(host as unknown as Parameters<typeof createRoot>[0]);
  });

  const draw = (kind: MetricChartKind, kinds: readonly MetricChartKind[] = ["bar", "line", "area"]): void =>
    act(() =>
      root!.render(
        <ZoneProvider timeZone="UTC">
          <MetricChart
            result={RESULT}
            kind={kind}
            kinds={kinds}
            grain="quarter"
            empty={{ of: "tickets", firstStep: "An open ticket counts here." }}
          />
        </ZoneProvider>,
      ),
    );
  const pick = (name: string): void =>
    act(() => {
      const tabs = [...host!.querySelectorAll('[role="tab"]')] as InstanceType<Window["HTMLElement"]>[];
      tabs.find((tab) => tab.textContent === name)!.click();
    });
  /** What is drawn, and the switch's selected name: the two always agree. */
  const shown = (): (string | null | undefined)[] => [
    host!.querySelector('[data-cf="metric-chart"]')!.getAttribute("data-kind") ??
      host!.querySelector('[data-cf="metric-chart"]')!.getAttribute("data-view"),
    host!.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
  ];

  it("follows its caller's kind after it mounts, over a chart the reader picked under the last one", () => {
    draw("bar");
    draw("line");
    expect(shown()).toEqual(["line", "Line"]);
    pick("Area");
    draw("line");
    expect(shown()).toEqual(["area", "Area"]);
    draw("bar");
    expect(shown()).toEqual(["bar", "Bars"]);
    // The pick is over: it does not come back with the kind it was picked under.
    draw("line");
    expect(shown()).toEqual(["line", "Line"]);
  });

  it("keeps the table the reader picked when the kind changes", () => {
    draw("bar");
    pick("Table");
    draw("line");
    expect(shown()).toEqual(["table", "Table"]);
  });

  it("goes back to the caller's kind once the one the reader picked is no longer offered", () => {
    draw("bar");
    pick("Area");
    draw("bar", ["bar", "line"]);
    expect(shown()).toEqual(["bar", "Bars"]);
  });
});
