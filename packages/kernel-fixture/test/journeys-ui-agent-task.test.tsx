// @vitest-environment happy-dom
/**
 * The agent task view (`journeys/ui`): a poll that fails behind a task view
 * already shown leaves that view on screen; a task the reader may not watch
 * says so, on its first read or a later one, and stays withdrawn; a first
 * read that fails for a passing reason shows that failure with a retry. The
 * page has its h1 throughout and announces a changed state.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { focusManager, QueryClient } from "@tanstack/react-query";
import { LiveProvider } from "@yourfriendaaron/design-system/live";
import { act, type FunctionComponent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
env.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Waits until the tree passes `check` with React's act environment off, so the
 * answers landing between tries render as in a browser, then flushes what is
 * left in one act and checks again. The fixture reaches the design system only through its
 * published entries (`no-host-code.test.ts`), so this is its own copy.
 */
async function waitForRender(check: () => void): Promise<void> {
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    await vi.waitFor(check, { timeout: 10_000, interval: 10 });
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = true;
  }
  await act(async () => {});
  check();
}

// By path, so the browser module and its DOM lib stay out of the test tree's type check.
const VIEW = join(dirname(fileURLToPath(import.meta.url)), "..", "journeys", "ui", "src", "AgentTask.tsx");
const { AgentTask } = (await import(VIEW)) as { AgentTask: FunctionComponent<{ taskId: string }> };

/** The page's elements, as far as this test reads them: the test tree has no DOM lib. */
interface Element {
  textContent: string | null;
  querySelector(selector: string): Element | null;
  querySelectorAll(selector: string): Iterable<Element>;
  append(child: Element): void;
  remove(): void;
  click(): void;
}
/** The happy-dom document vitest installs as the global scope. */
const document = (globalThis as unknown as { document: { body: Element; createElement(tag: string): Element } }).document;

const TASK = "tsk_watch_1";
/** How far fake time moves between looks at the read count. */
const STEP_MS = 500;

/** The task as `read_agent_task` answers its requester: one round in, nothing spent. */
const RUNNING = {
  task_id: TASK,
  state: "running",
  view: "full",
  steps: [{ n: 1, kind: "model", summary: "round 1: tool_calls" }],
  acts: [],
  waits: 0,
  counts: { steps: 1, acts: 0, staged: 0, waits: 0 },
  spend: [],
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The app's routes, with `pick` choosing each task read's answer by its turn: 1 for the first. */
function routes(pick: (turn: number) => "answer" | "fail" | "fault" | "refuse" | "slow" | "hold" | ((init?: RequestInit) => Response | Promise<Response>)) {
  let reads = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), "https://invoices.example");
    // The live layer's change read waits open: this test is about the task read alone.
    if (url.pathname !== `/v1/agent-tasks/${TASK}`) return new Promise<Response>(() => {});
    reads += 1;
    const chosen = pick(reads);
    if (typeof chosen === "function") return chosen(init);
    if (chosen === "answer") return json(200, RUNNING);
    if (chosen === "fail") throw new TypeError("network down");
    if (chosen === "fault") return json(500, { code: "internal_error", detail: "boom", correlation_id: "cor_2" });
    if (chosen === "slow")
      return new Response(JSON.stringify({ code: "rate_limited", detail: "Slow down.", correlation_id: "cor_3" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "60" },
      });
    if (chosen === "refuse") return json(404, { code: "not_found", detail: "No such task.", correlation_id: "cor_1" });
    return new Promise<Response>(() => {});
  };
  return { fetch, reads: () => reads };
}

let root: Root | undefined;
let host: Element | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  // Back to the page's own visibility.
  focusManager.setFocused(undefined);
});

async function mounted(fetch: (input: string | URL | Request) => Promise<Response>) {
  const el = document.createElement("div");
  host = el;
  document.body.append(el);
  const created = createRoot(el as unknown as Parameters<typeof createRoot>[0]);
  root = created;
  const queryClient = new QueryClient();
  await act(async () => {
    created.render(
      <LiveProvider queryClient={queryClient} build="test" compat={1} resourceTypes={[]} fetch={fetch} reload={() => {}}>
        <AgentTask taskId={TASK} />
      </LiveProvider>,
    );
  });
  return el;
}

/**
 * Runs `run` with timers that move only by `pass` and the poll's backoff drawn near its longest: a wait of its
 * own would otherwise be over at a random moment, and the read it sends would replace the failure being looked at.
 */
async function onHeldTime(run: (pass: (ms: number) => Promise<void>) => Promise<void>): Promise<void> {
  const draw = Math.random;
  Math.random = () => 0.999;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  try {
    await run((ms) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      }),
    );
  } finally {
    vi.useRealTimers();
    Math.random = draw;
  }
}

describe("the agent task view", () => {
  it("has one h1 from its first load, and announces the state where it stands", async () => {
    let answer: (response: Response) => void = () => undefined;
    const { fetch } = routes((turn) =>
      turn === 1 ? () => new Promise<Response>((resolve) => (answer = resolve)) : turn === 2 ? () => json(200, { ...RUNNING, state: "waiting" }) : "hold",
    );
    const el = await mounted(fetch);
    const h1s = (): (string | null)[] => [...el.querySelectorAll("h1")].map((each) => each.textContent);
    expect(h1s()).toEqual(["Agent task"]);
    await act(async () => answer(json(200, RUNNING)));
    await waitForRender(() => expect(el.querySelector('[role="status"]')?.textContent).toBe("Working"));
    expect(h1s()).toEqual(["Agent task"]);
    const region = el.querySelector('[role="status"]');
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect(region?.textContent).toBe("Waiting");
    });
  });

  it.each(["fail", "fault"] as const)("keeps the task on screen when a poll behind it meets %s", async (failure) => {
    const { fetch, reads } = routes((turn) => (turn === 1 ? "answer" : turn === 2 ? failure : "hold"));
    const el = await mounted(fetch);
    await waitForRender(() => expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working"));
    // Refocusing reads again once the read before has settled, so a third read means the failed second one has.
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect(el.querySelector('[data-testid="agent-task-error"]')).toBeNull();
      expect(reads()).toBeGreaterThanOrEqual(3);
    });
    expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working");
    expect(el.querySelector('[data-testid="agent-task-counts"]')?.textContent).toBe("1 steps, 0 acts, 0 staged, 0 waits");
  });

  it("drops the task it shows when a later poll says the reader may no longer watch it", async () => {
    const { fetch } = routes((turn) => (turn === 1 ? "answer" : turn === 2 ? "refuse" : "hold"));
    const el = await mounted(fetch);
    await waitForRender(() => expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working"));
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect(el.querySelector('[data-testid="agent-task-error"]')?.textContent).toBe(
        "This task is not one you can watch. Ask the person who requested it.",
      );
    });
    expect(el.querySelector('[data-testid="agent-task-state"]')).toBeNull();
  });

  // Catches a withdrawal read from the status alone: a refusal relayed through a gateway's own status, its problem
  // document still saying forbidden, kept the task on screen. A bare access status, with no problem document, withdraws too.
  it.each([
    ["a bare 401", () => new Response("<html>Sign in</html>", { status: 401, headers: { "content-type": "text/html" } })],
    ["a bare 403", () => new Response("<html>Forbidden</html>", { status: 403, headers: { "content-type": "text/html" } })],
    ["a bare 410", () => new Response("<html>Gone</html>", { status: 410, headers: { "content-type": "text/html" } })],
    ["a relayed forbidden", () => json(502, { code: "forbidden", detail: "No longer yours.", correlation_id: "cor_5" })],
  ])("drops the task it shows when a later poll meets %s", async (_name, answer) => {
    const { fetch } = routes((turn) => (turn === 1 ? "answer" : turn === 2 ? answer : "hold"));
    const el = await mounted(fetch);
    await waitForRender(() => expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working"));
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect(el.querySelector('[data-testid="agent-task-error"]')).not.toBeNull();
    });
    expect(el.querySelector('[data-testid="agent-task-state"]')).toBeNull();
  });

  it("shows the task again when a poll after its withdrawal answers", async () => {
    const { fetch } = routes((turn) => (turn === 1 ? "answer" : turn === 2 ? "refuse" : "answer"));
    const el = await mounted(fetch);
    await waitForRender(() => expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working"));
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect(el.querySelector('[data-testid="agent-task-error"]')).not.toBeNull();
    });
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working");
    });
    expect(el.querySelector('[data-testid="agent-task-error"]')).toBeNull();
  });

  it("does not bring a withdrawn task back when the poll after the refusal fails", async () => {
    const { fetch, reads } = routes((turn) => (turn === 1 ? "answer" : turn === 2 ? "refuse" : turn === 3 ? "fail" : "hold"));
    const el = await mounted(fetch);
    await waitForRender(() => expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working"));
    // A fourth read means the failed third one has settled.
    await waitForRender(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      expect(reads()).toBeGreaterThanOrEqual(4);
    });
    expect(el.querySelector('[data-testid="agent-task-state"]')).toBeNull();
    expect(el.querySelector('[data-testid="agent-task-error"]')).not.toBeNull();
  });

  it("polls through pollWhenVisible: a poll the app asks to wait reads nothing until the wait is out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      const { fetch, reads } = routes((turn) => (turn === 2 ? "slow" : "answer"));
      const el = await mounted(fetch);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working");
      expect(reads()).toBe(1);
      const step = async () =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(STEP_MS);
        });
      // Until the second read, which the app refuses with a 60 s wait.
      for (let spent = 0; reads() < 2 && spent < 60_000; spent += STEP_MS) await step();
      expect(reads()).toBe(2);
      // A fixed-interval poll reads every 2 s; this one reads nothing until the minute is out.
      for (let spent = 0; spent < 60_000 - STEP_MS; spent += STEP_MS) {
        await step();
        expect(reads()).toBe(2);
      }
      for (let spent = 0; reads() < 3 && spent < 60_000; spent += STEP_MS) await step();
      expect(reads()).toBe(3);
      expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["fail", "This is busy right now. Try again in a moment."],
    ["fault", "The fault is on our side. Try again, and if it keeps happening, ask for help."],
    ["slow", "Too many requests for now."],
  ] as const)("shows a first read that meets %s as that failure, with a retry, not as a task to stop watching", async (failure, said) => {
    await onHeldTime(async (pass) => {
      const { fetch, reads } = routes((turn) => (turn === 1 ? failure : "answer"));
      const el = await mounted(fetch);
      await pass(0);
      expect(el.querySelector('[data-testid="agent-task-failed"]')?.textContent).toContain(said);
      expect(el.querySelector('[data-testid="agent-task-error"]')).toBeNull();
      expect(reads()).toBe(1);
      if (failure === "slow") return;
      const retry = [...el.querySelectorAll('[data-testid="agent-task-failed"] button')].find((button) => button.textContent === "Try again");
      expect(retry?.textContent).toBe("Try again");
      act(() => retry?.click());
      await pass(0);
      expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working");
    });
  });

  // A retry pressed while a read is out would cancel it, and the poll waiting on it would back off: the view
  // offers no retry while a read is out, as a read with nothing to show yet shows loading.
  it("offers no Try again while a read is out after a failed first read, and shows the task it answers", async () => {
    await onHeldTime(async (pass) => {
      let answer: ((response: Response) => void) | undefined;
      let pending: RequestInit | undefined;
      const { fetch, reads } = routes((turn) =>
        turn === 1
          ? "fail"
          : turn === 2
            ? (init) => {
                pending = init;
                return new Promise<Response>((resolve) => (answer = resolve));
              }
            : "hold",
      );
      const el = await mounted(fetch);
      await pass(0);
      expect(el.querySelector('[data-testid="agent-task-failed"]')).not.toBeNull();
      expect(reads()).toBe(1);
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await pass(0);
      expect(reads()).toBe(2);
      expect(el.querySelector('[data-testid="agent-task-loading"]')?.textContent).toBe("Loading…");
      expect(el.querySelector('[data-testid="agent-task-failed"]')).toBeNull();
      expect(pending?.signal?.aborted).toBe(false);
      answer?.(json(200, RUNNING));
      await pass(0);
      expect(el.querySelector('[data-testid="agent-task-state"]')?.textContent).toBe("Working");
    });
  });

  it("says the task is not one to watch when its first read is refused", async () => {
    const { fetch } = routes(() => "refuse");
    const el = await mounted(fetch);
    await waitForRender(() =>
      expect(el.querySelector('[data-testid="agent-task-error"]')?.textContent).toBe(
        "This task is not one you can watch. Ask the person who requested it.",
      ),
    );
    expect(el.querySelector('[data-testid="agent-task-state"]')).toBeNull();
  });
});
