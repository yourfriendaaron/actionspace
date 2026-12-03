// @vitest-environment happy-dom
/**
 * The read path aborts a superseded read (`DSN-20`): a TanStack Query whose
 * `queryFn` passes its `signal` to `useLiveFetch` has the old key's request
 * aborted when the key moves on, and the screen shows the new key's answer.
 */

import { QueryClient, useQuery } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { Window } from "happy-dom";

import { LiveProvider, useLiveFetch, type LiveFetch } from "../src/live/index.js";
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
