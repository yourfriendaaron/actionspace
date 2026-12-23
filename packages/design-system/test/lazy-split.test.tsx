// @vitest-environment happy-dom
/**
 * The split wrappers `buildAppUi` swaps in (`src/lazy/`): a split component
 * draws its placeholder until its chunk loads, then the real one; focus and
 * text a person put in the placeholder carry over to the real component once;
 * and the date picker's placeholder writes its `value` as the picker will.
 */

import { act, useEffect, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { SPLIT_PLACEHOLDER, splitComponent } from "../src/lazy/split.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A wait on a real chunk's import: a loaded machine takes past `waitFor`'s one-second default (`WF-35`). */
const CHUNK_LOAD = { timeout: 10_000 };

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;
type Input = Element & { value: string; focus(): void };

let container: Element;
let roots: Root[] = [];

function render(element: ReactNode, into: Element = container): void {
  const root = createRoot(into as unknown as Parameters<typeof createRoot>[0]);
  roots.push(root);
  act(() => {
    root.render(element);
  });
}

const byId = (id: string): Input => document.getElementById(id) as unknown as Input;

/** Types `value` into `input` as a person would: its value, then an `input` event. */
function type(input: Input, value: string): void {
  input.value = value;
  input.dispatchEvent(new page.Event("input", { bubbles: true }));
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});
afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots = [];
  document.body.innerHTML = "";
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A split component whose chunk loads when the test says, and whose real input records the `input` events its own effect listens for. */
function deferredSplit() {
  let resolve: (module: { default: (props: { id: string }) => ReactNode }) => void = () => undefined;
  const loaded = new Promise<{ default: (props: { id: string }) => ReactNode }>((done) => {
    resolve = done;
  });
  const heard: string[] = [];
  function Real(props: { id: string }): ReactNode {
    const ref = useRef<Input>(null);
    useEffect(() => {
      const input = ref.current;
      const listener = (): void => {
        heard.push(input?.value ?? "");
      };
      input?.addEventListener("input", listener);
      return () => input?.removeEventListener("input", listener);
    }, []);
    return <input ref={ref as never} id={props.id} data-real="" />;
  }
  const Placeholder = (props: { id: string }): ReactNode => (
    <div {...{ [SPLIT_PLACEHOLDER]: "" }}>
      <input id={props.id} />
    </div>
  );
  const Split = splitComponent<{ id: string }>(() => loaded, Placeholder);
  return {
    Split,
    heard,
    load: async (): Promise<void> => {
      await act(async () => {
        resolve({ default: Real });
        await loaded;
      });
    },
  };
}

describe("splitComponent", () => {
  // Catches a person typing into a first-screen field before its chunk arrives and losing what they typed when the real field replaces it.
  it("carries focus and typed text from the placeholder to the real input, as typing would", async () => {
    const { Split, heard, load } = deferredSplit();
    render(<Split id="due" />);
    expect(byId("due").hasAttribute("data-real")).toBe(false);
    byId("due").focus();
    type(byId("due"), "11/20/2026");
    await load();
    expect(byId("due").hasAttribute("data-real")).toBe(true);
    expect(document.activeElement).toBe(byId("due"));
    await vi.waitFor(() => expect(heard).toEqual(["11/20/2026"]), CHUNK_LOAD);
    expect(byId("due").value).toBe("11/20/2026");
  });

  // Catches focus jumping, with no action from the person, to a field on a later screen that reuses the id focused when the chunk loaded.
  it("moves focus once: a later mount of the loaded component leaves focus where it is", async () => {
    const { Split, load } = deferredSplit();
    render(<Split id="due" />);
    byId("due").focus();
    await load();
    expect(document.activeElement).toBe(byId("due"));
    act(() => roots[0]?.unmount());
    roots = [];
    (document.activeElement as unknown as { blur?: () => void } | null)?.blur?.();
    render(<Split id="due" />);
    expect(document.activeElement).not.toBe(byId("due"));
  });

  // Catches the carried text overwriting what the person typed into the real field in the moment before it arrived.
  it("leaves a real input the person has already typed into as they left it", async () => {
    vi.useFakeTimers();
    const { Split, heard, load } = deferredSplit();
    render(<Split id="due" />);
    type(byId("due"), "11/20/2026");
    await load();
    type(byId("due"), "12/01/2026");
    act(() => {
      vi.runAllTimers();
    });
    expect(byId("due").value).toBe("12/01/2026");
    expect(heard).toEqual(["12/01/2026"]);
  });

  // Catches a chunk fetched ahead of need sharing the network with the one the first screen is waiting on.
  it("fetches a chunk nobody has asked for only once the one on screen has loaded", async () => {
    vi.resetModules();
    const { splitComponent: split } = await import("../src/lazy/split.js");
    vi.stubGlobal("requestIdleCallback", (task: () => void) => {
      task();
    });
    // The page as its script runs: the `load` event has yet to fire.
    Object.defineProperty(document, "readyState", { configurable: true, value: "loading" });
    try {
      const asked: string[] = [];
      let arrive: () => void = () => undefined;
      const Real = (): ReactNode => <p>Real</p>;
      const chunk = (name: string, until: Promise<void>) => async () => {
        asked.push(name);
        await until;
        return { default: Real };
      };
      split(chunk("later", Promise.resolve()), () => null);
      const First = split(chunk("on screen", new Promise<void>((done) => (arrive = done))), () => null);
      render(<First />);
      await act(async () => {
        page.dispatchEvent(new page.Event("load"));
        // A task, so every step the prefetch could take without the chunk has run.
        await new Promise((done) => setTimeout(done, 0));
      });
      expect(asked).toEqual(["on screen"]);
      await act(async () => {
        arrive();
        await vi.waitFor(() => expect(asked).toEqual(["on screen", "later"]));
      });
    } finally {
      delete (document as { readyState?: string }).readyState;
    }
  });

  // Catches text typed elsewhere on the page carried into the real field.
  it("carries nothing focused or typed outside a placeholder", async () => {
    const { Split, heard, load } = deferredSplit();
    const elsewhere = document.createElement("input");
    elsewhere.id = "search";
    document.body.appendChild(elsewhere);
    render(<Split id="due" />);
    (elsewhere as unknown as Input).focus();
    type(elsewhere as unknown as Input, "acme");
    await load();
    expect(document.activeElement).toBe(elsewhere);
    await act(async () => {
      await new Promise((done) => setTimeout(done, 0));
    });
    expect(heard).toEqual([]);
    expect(byId("due").value).toBe("");
  });
});

describe("the split DatePicker's placeholder", () => {
  /** The wrapper module fresh, so its chunk has not loaded and the first render draws the placeholder. */
  async function freshPicker() {
    const [{ default: DatePicker }, { DatePickerInput }] = await Promise.all([import("../src/lazy/date-picker.js"), import("@carbon/react")]);
    return { DatePicker, DatePickerInput };
  }

  // Catches a first-screen picker with a preset date showing an empty field until its chunk arrives, then the date popping in.
  it("writes its value in the picker's format before the real picker loads", async () => {
    const { DatePicker, DatePickerInput } = await freshPicker();
    render(
      <>
        <DatePicker datePickerType="single" value={new Date(2026, 10, 19)}>
          <DatePickerInput id="due" labelText="Due" placeholder="mm/dd/yyyy" />
        </DatePicker>
        <DatePicker datePickerType="range" dateFormat="D j M" value={[new Date(2026, 10, 19), new Date(2026, 10, 20)]}>
          <DatePickerInput id="from" labelText="From" />
          <DatePickerInput id="to" labelText="To" />
        </DatePicker>
        <DatePicker datePickerType="single" dateFormat="Y-m-d H:i" value={new Date(2026, 10, 19)}>
          <DatePickerInput id="at" labelText="At" />
        </DatePicker>
      </>,
    );
    expect(byId("due").closest(`[${SPLIT_PLACEHOLDER}]`)).not.toBeNull();
    expect(byId("due").value).toBe("11/19/2026");
    expect([byId("from").value, byId("to").value]).toEqual(["Thu 19 Nov", "Fri 20 Nov"]);
    // A format with a time token this does not write leaves the field empty rather than wrong.
    expect(byId("at").value).toBe("");
  });

  // Catches a date typed before the chunk arrives showing in the field but never reaching the app, which reads dates only from onChange.
  it("hands a date typed into the placeholder to the real picker's onChange", async () => {
    const { DatePicker, DatePickerInput } = await freshPicker();
    const changed: string[] = [];
    render(
      <DatePicker datePickerType="single" onChange={(dates: Date[]) => changed.push(dates.map((date) => date.toDateString()).join())}>
        <DatePickerInput id="due" labelText="Due" placeholder="mm/dd/yyyy" />
      </DatePicker>,
    );
    expect(byId("due").closest(`[${SPLIT_PLACEHOLDER}]`)).not.toBeNull();
    byId("due").focus();
    type(byId("due"), "11/20/2026");
    await vi.waitFor(() => expect(byId("due").closest(`[${SPLIT_PLACEHOLDER}]`)).toBeNull(), CHUNK_LOAD);
    await vi.waitFor(() => expect(changed).toEqual([new Date(2026, 10, 20).toDateString()]), CHUNK_LOAD);
    expect(byId("due").value).toBe("11/20/2026");
  });
});

describe("the split AgentProse", () => {
  // Catches a reply on the first screen drawing blank until the Markdown chunk lands (then popping in), markup in the reply parsed or run before the parser has its rules, and a reply streamed across the swap losing the tokens that arrived while the chunk loaded.
  it("draws the reply as plain paragraphs until the parser loads, then as Markdown, streaming through the swap", async () => {
    const { AgentProse } = await import("../src/lazy/agent-prose.js");
    const reply = (text: string): void => {
      act(() => {
        if (roots.length === 0) render(<AgentProse text={text} />);
        else roots[0]?.render(<AgentProse text={text} />);
      });
    };
    reply("## Plan\n**Three** reminders <b>sent</b>\nby email");
    const placeholder = container.querySelector(`[data-cf="agent-prose"][${SPLIT_PLACEHOLDER}]`);
    expect(placeholder?.innerHTML).toBe("<p>## Plan<br>**Three** reminders &lt;b&gt;sent&lt;/b&gt;<br>by email</p>");
    // A token streamed before the chunk lands shows at once, as text.
    reply("## Plan\n**Three** reminders <b>sent</b>\nby email\n\n- next");
    expect([...container.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["## Plan**Three** reminders <b>sent</b>by email", "- next"]);
    await vi.waitFor(() => expect(container.querySelector(`[${SPLIT_PLACEHOLDER}]`)).toBeNull(), CHUNK_LOAD);
    const prose = container.querySelector('[data-cf="agent-prose"]');
    expect(prose?.querySelector('[data-cf="agent-heading"]')?.textContent).toBe("Plan");
    expect([...(prose?.querySelectorAll("strong") ?? [])].map((strong) => strong.textContent)).toEqual(["Plan", "Three"]);
    expect(prose?.querySelector("b")).toBeNull();
    // A token streamed after the swap lands in the Markdown render.
    reply("## Plan\n**Three** reminders <b>sent</b>\nby email\n\n- next\n- then `done`");
    expect([...(prose?.querySelectorAll("li") ?? [])].map((li) => li.textContent)).toEqual(["next", "then done"]);
  });

  // Catches a placeholder that split paragraphs and lines at line feeds alone, so a reply with Windows or old Mac line ends drew as one run-on paragraph.
  it("draws a reply's carriage-return line ends as the line breaks and paragraphs they are", async () => {
    const { AgentProse } = await import("../src/lazy/agent-prose.js");
    act(() => render(<AgentProse text={"Plan\r\nSend reminders\r\n\r\nThen\rwait"} />));
    const placeholder = container.querySelector(`[data-cf="agent-prose"][${SPLIT_PLACEHOLDER}]`);
    expect(placeholder?.innerHTML).toBe("<p>Plan<br>Send reminders</p><p>Then<br>wait</p>");
  });
});

describe("the split Calendar's placeholder", () => {
  // Catches a placeholder that draws only a grid block, so the toolbar pops in above it when the chunk lands and the page jumps, or one in the shape of a view the calendar will not open on.
  it("draws the toolbar's shape, the app's actions block and the grid of the view it will open on", async () => {
    const [{ Calendar }, { AnnouncerProvider }] = await Promise.all([import("../src/lazy/calendar.js"), import("../src/announce.js")]);
    const props = {
      label: "Team calendar",
      events: [],
      empty: { of: "meetings", firstStep: "Add a meeting." },
      timeZone: "America/New_York",
      now: new Date("2026-11-19T15:00:00Z"),
    };
    render(
      <AnnouncerProvider>
        <Calendar {...props} toolbar={<button type="button">Categories</button>} />
        <Calendar {...props} views={["day", "week"]} />
      </AnnouncerProvider>,
    );
    const [withActions, timeGrid] = [...container.querySelectorAll(`[${SPLIT_PLACEHOLDER}].as-ds-calendar`)];
    expect(withActions?.querySelector(".as-ds-calendar__toolbar .as-ds-calendar__skeleton-today")).not.toBeNull();
    expect(withActions?.querySelectorAll(".as-ds-calendar__skeleton-icon")).toHaveLength(2);
    expect(withActions?.querySelector(".as-ds-calendar__skeleton-views")).not.toBeNull();
    expect(withActions?.querySelector(".as-ds-calendar__skeleton-actions")).not.toBeNull();
    expect(withActions?.querySelector(".as-ds-calendar__skeleton")?.getAttribute("data-view")).toBe("month");
    expect(timeGrid?.querySelector(".as-ds-calendar__skeleton-actions")).toBeNull();
    expect(timeGrid?.querySelector(".as-ds-calendar__skeleton")?.getAttribute("data-view")).toBe("day");
    // Nine to five and two hours either side: 07:00 to 19:00, 24 half hours.
    expect(timeGrid?.querySelectorAll(".as-ds-calendar__skeleton-slot")).toHaveLength(24);
  });
});
