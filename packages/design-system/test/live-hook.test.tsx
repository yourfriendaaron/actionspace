// @vitest-environment happy-dom
/**
 * `useDraft` on a mounted form: the hook registers the form with the live
 * client, a chunk-error reload snapshots its input, and the next mount
 * restores it and clears it.
 */

import { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act, useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DRAFT_KEY_PREFIX, type DraftForm } from "../src/live/drafts.js";
import { createLiveClient } from "../src/live/client.js";
import { LiveClientProvider, LiveProvider, useDraft, useHoldReload } from "../src/live/index.js";
import { LIVE_IDLE_MS } from "../src/live/reload.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BUILD = "7f3a.20260101.9";

const liveFetch = async (): Promise<Response> => new Response("{}", { status: 200 });

let page: Window;

function makeForm(value: string): DraftForm {
  const form = page.document.createElement("form");
  const input = page.document.createElement("input");
  input.setAttribute("name", "title");
  input.setAttribute("value", value);
  form.append(input);
  return form as unknown as DraftForm;
}

function Harness(props: { form: DraftForm }): ReactNode {
  const ref = useRef<DraftForm | null>(props.form);
  useDraft("invoice", ref);
  return null;
}

function LateHarness(props: { mounted: boolean }): ReactNode {
  const ref = useRef<DraftForm | null>(null);
  useDraft("invoice", ref);
  if (!props.mounted) return <span>loading</span>;
  return (
    <form ref={ref as unknown as Ref<HTMLFormElement>}>
      <input name="title" defaultValue="Untitled" />
    </form>
  );
}

/**
 * Renders the form only after its own state update, which re-renders this
 * child without the hook's owner committing: the placeholder's ref callback,
 * run in the first commit, asks for the second.
 */
function SelfMountingForm({ attach }: { attach: (form: DraftForm | null) => void }): ReactNode {
  const [ready, setReady] = useState(false);
  const loaded = (placeholder: unknown): void => {
    if (placeholder !== null) setReady(true);
  };
  if (!ready) return <span ref={loaded}>loading</span>;
  return (
    <form ref={attach as unknown as Ref<HTMLFormElement>}>
      <input name="title" defaultValue="Untitled" />
    </form>
  );
}

function RefHarness(): ReactNode {
  const { ref } = useDraft("invoice");
  return <SelfMountingForm attach={ref} />;
}

/** Holds a waiting reload from mount, handing the release to `onHeld`. */
function HoldHarness({ onHeld }: { onHeld: (release: () => void) => void }): ReactNode {
  const hold = useHoldReload();
  useEffect(() => {
    onHeld(hold("upload"));
  }, [hold, onHeld]);
  return null;
}

describe("LiveClientProvider", () => {
  // Catches the provider dropping its effect: an app-built client would never read changes, or keep reading after unmount.
  it("starts the client it is handed on mount and stops it on unmount", () => {
    const client = createLiveClient({
      queryClient: { getQueryCache: () => ({ getAll: () => [] }), invalidateQueries: async () => {}, getMutationCache: () => ({ subscribe: () => () => {} }) },
      fetch: liveFetch,
      build: BUILD,
      compat: 4,
      resourceTypes: [],
    });
    const start = vi.spyOn(client, "start");
    const stop = vi.spyOn(client, "stop");
    const container = page.document.createElement("div") as unknown as Parameters<typeof createRoot>[0];
    const root = createRoot(container);
    act(() => {
      root.render(<LiveClientProvider client={client}><span>content</span></LiveClientProvider>);
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    act(() => {
      root.unmount();
    });
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

function mount(form: DraftForm, reload: () => void): Root {
  const container = page.document.createElement("div") as unknown as Parameters<typeof createRoot>[0];
  const root = createRoot(container);
  act(() => {
    root.render(
      <LiveProvider
        queryClient={new QueryClient()}
        build={BUILD}
        compat={4}
        resourceTypes={[]}
        fetch={liveFetch}
        reload={reload}
      >
        <Harness form={form} />
      </LiveProvider>,
    );
  });
  return root;
}

beforeEach(() => {
  vi.useFakeTimers();
  page = new Window();
  vi.stubGlobal("document", page.document);
  vi.stubGlobal("window", page.window);
  vi.stubGlobal("sessionStorage", page.sessionStorage);
  page.sessionStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("useHoldReload under the provider", () => {
  // Catches the hook reaching a client other than the provider's, so an upload's hold never holds the reload.
  it("holds a new build's reload past the idle wait until the release", async () => {
    const reload = vi.fn<() => void>();
    const released = { current: (): void => {} };
    const newBuild = async (): Promise<Response> =>
      new Response(JSON.stringify({ cursor: "10", changed: [] }), { status: 200, headers: { "Actionspace-Build": "next" } });
    const container = page.document.createElement("div") as unknown as Parameters<typeof createRoot>[0];
    const root = createRoot(container);
    act(() => {
      root.render(
        <LiveProvider queryClient={new QueryClient()} build={BUILD} compat={4} resourceTypes={["billing.invoices"]} fetch={newBuild} reload={reload}>
          <HoldHarness
            onHeld={(release) => {
              released.current = release;
            }}
          />
        </LiveProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_IDLE_MS + 20_000);
    });
    expect(reload).not.toHaveBeenCalled();

    await act(async () => {
      released.current();
      await vi.advanceTimersByTimeAsync(LIVE_IDLE_MS + 20_000);
    });
    expect(reload).toHaveBeenCalledTimes(1);
    act(() => {
      root.unmount();
    });
  });
});

describe("useDraft on a mounted form", () => {
  it("snapshots the typed value on a chunk reload and restores it next mount", () => {
    const reload = vi.fn<() => void>();
    const form = makeForm("Untitled");
    const first = mount(form, reload);

    const control = form.elements[0];
    if (control === undefined) throw new Error("the form has no title field");
    control.value = "Half written";

    act(() => {
      page.window.dispatchEvent(new page.window.Event("vite:preloadError", { cancelable: true }));
      vi.advanceTimersByTime(10_000);
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(page.sessionStorage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toContain("Half written");

    act(() => {
      first.unmount();
    });

    const restored = makeForm("Untitled");
    const second = mount(restored, () => {});
    expect(restored.elements[0]?.value).toBe("Half written");
    expect(page.sessionStorage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toBeNull();

    act(() => {
      second.unmount();
    });
  });

  it("registers a form that mounts after the hook, restoring it and snapshotting it", () => {
    page.sessionStorage.setItem(
      `${DRAFT_KEY_PREFIX}invoice`,
      JSON.stringify([{ name: "title", value: "Half written" }]),
    );
    const reload = vi.fn<() => void>();
    const queryClient = new QueryClient();
    const container = page.document.createElement("div") as unknown as Parameters<typeof createRoot>[0];
    const root = createRoot(container);
    const render = (mounted: boolean): void => {
      act(() => {
        root.render(
          <LiveProvider
            queryClient={queryClient}
            build={BUILD}
            compat={4}
            resourceTypes={[]}
            fetch={liveFetch}
            reload={reload}
          >
            <LateHarness mounted={mounted} />
          </LiveProvider>,
        );
      });
    };

    // The first render shows a spinner; the form arrives after the hook's first effect.
    render(false);
    render(true);

    const input = (
      container as unknown as { querySelector(selector: string): { value: string } | null }
    ).querySelector("input");
    if (input === null) throw new Error("the late form did not mount");
    expect(input.value).toBe("Half written");
    expect(page.sessionStorage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toBeNull();

    input.value = "Quarterly report";
    act(() => {
      page.window.dispatchEvent(new page.window.Event("vite:preloadError", { cancelable: true }));
      vi.advanceTimersByTime(10_000);
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(page.sessionStorage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toContain("Quarterly report");

    act(() => {
      root.unmount();
    });
  });

  it("registers a form a child mounts after its own state update, through the hook's ref", () => {
    page.sessionStorage.setItem(
      `${DRAFT_KEY_PREFIX}invoice`,
      JSON.stringify([{ name: "title", value: "Half written" }]),
    );
    const reload = vi.fn<() => void>();
    const queryClient = new QueryClient();
    const container = page.document.createElement("div") as unknown as Parameters<typeof createRoot>[0];
    const root = createRoot(container);

    act(() => {
      root.render(
        <LiveProvider
          queryClient={queryClient}
          build={BUILD}
          compat={4}
          resourceTypes={[]}
          fetch={liveFetch}
          reload={reload}
        >
          <RefHarness />
        </LiveProvider>,
      );
    });

    const input = (
      container as unknown as { querySelector(selector: string): { value: string } | null }
    ).querySelector("input");
    if (input === null) throw new Error("the child's form did not mount");
    expect(input.value).toBe("Half written");
    expect(page.sessionStorage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toBeNull();

    input.value = "Quarterly report";
    act(() => {
      page.window.dispatchEvent(new page.window.Event("vite:preloadError", { cancelable: true }));
      vi.advanceTimersByTime(10_000);
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(page.sessionStorage.getItem(`${DRAFT_KEY_PREFIX}invoice`)).toContain("Quarterly report");

    act(() => {
      root.unmount();
    });
  });
});
