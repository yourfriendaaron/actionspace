// @vitest-environment happy-dom
/**
 * Presence (`DSN-22`): an element mounted with something to show is drawn
 * closed for one commit and open from the next, so its transition runs; one
 * whose value goes away stays mounted with its last value, inert, until its
 * finite animations finish. `RecordModal` and `RecordSidePanel` take a
 * record or `null` on that primitive, so a screen that opens one for a row
 * gets Carbon's enter and exit.
 */

import { act, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";

import { Collapse } from "../src/collapse.js";
import { FilterBar } from "../src/filter-bar.js";
import { usePresence } from "../src/presence.js";
import { RecordModal, RecordSidePanel } from "../src/record-overlays.js";
import { DesignSystemRefusal } from "../src/refusals.js";
import { holdAnimation } from "../src/testing/index.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;

let container: Element;
let root: Root;

function render(element: ReactNode): void {
  act(() => {
    root.render(element);
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

/** An animation the test ends: what a browser's CSS transition reports through `getAnimations`. */
interface HeldAnimation {
  /** Ends it, as a browser does when the transition completes: it reports `finished` and its promise settles. */
  end(): void;
  /** Pauses it, as a script or an inspector can: its promise never settles. */
  pause(): void;
}

interface AnimationShape {
  endTime?: number;
  playState?: string;
  /** The animation's timeline: the document's unless given, as a CSS transition's is. */
  timeline?: object | null;
}

/**
 * Makes `element` report one animation, running on the document's timeline
 * and finite unless `shape` says otherwise, as a browser does while its exit
 * transition plays.
 */
function animate(element: object | null, shape: AnimationShape = {}): HeldAnimation {
  if (element === null) throw new Error("no element to animate");
  let end = (): void => {};
  const finished = new Promise<void>((resolve) => {
    end = resolve;
  });
  const animation = {
    playState: shape.playState ?? "running",
    pending: false,
    timeline: shape.timeline === undefined ? document.timeline : shape.timeline,
    effect: { getComputedTiming: () => ({ endTime: shape.endTime ?? 240 }) },
    finished,
  };
  Object.assign(element, { getAnimations: () => [animation] });
  return {
    end: () => {
      animation.playState = "finished";
      end();
    },
    pause: () => {
      animation.playState = "paused";
    },
  };
}

/** Waits until `check` passes, flushing React's work before each try: a wait that re-reads the animations each frame ends on a later frame. */
async function eventually(check: () => void): Promise<void> {
  await vi.waitFor(async () => {
    await act(async () => {});
    check();
  });
}

async function finish(animation: HeldAnimation): Promise<void> {
  await act(async () => {
    animation.end();
    await Promise.resolve();
  });
}

/** Renders the hook's element and logs each change in what a commit drew. */
function Probe(props: { value: string | null; appear?: boolean; commits: string[] }): ReactNode {
  const { mounted, shown, leaving, value, ref } = usePresence(
    props.value,
    props.appear === undefined ? {} : { appear: props.appear },
  );
  useLayoutEffect(() => {
    const drawn = shown ? "open" : leaving ? "leaving" : "closed";
    const entry = mounted ? `${drawn}:${String(value)}` : "unmounted";
    // A commit that draws what the last one drew (`settled` turning true) is not a step.
    if (props.commits.at(-1) !== entry) props.commits.push(entry);
  });
  if (!mounted) return null;
  return (
    <div ref={ref} data-cf="probe" inert={leaving}>
      {value}
    </div>
  );
}

const probe = () => container.querySelector('[data-cf="probe"]');

describe("usePresence", () => {
  it("draws an element mounted with a value closed for one commit, then open", () => {
    const commits: string[] = [];
    render(<Probe value="Ada" commits={commits} />);
    expect(commits).toEqual(["closed:Ada", "open:Ada"]);
  });

  it("draws an element its first render mounts open at once under appear: false", () => {
    const commits: string[] = [];
    render(<Probe value="Ada" appear={false} commits={commits} />);
    expect(commits).toEqual(["open:Ada"]);
  });

  it("enters a value given after the first render, appear: false or not", () => {
    const commits: string[] = [];
    render(<Probe value={null} appear={false} commits={commits} />);
    render(<Probe value="Ada" appear={false} commits={commits} />);
    expect(commits).toEqual(["unmounted", "closed:Ada", "open:Ada"]);
  });

  it("keeps the last value mounted and inert while its exit runs, and unmounts when the exit ends", async () => {
    const commits: string[] = [];
    render(<Probe value="Ada" commits={commits} />);
    const exit = animate(probe());
    render(<Probe value={null} commits={commits} />);
    expect(probe()?.textContent).toBe("Ada");
    expect(probe()?.hasAttribute("inert")).toBe(true);
    expect(commits.at(-1)).toBe("leaving:Ada");
    await finish(exit);
    expect(probe()).toBeNull();
    expect(commits.at(-1)).toBe("unmounted");
  });

  it("unmounts on the commit after it closes when nothing animates, as under reduced motion", () => {
    const commits: string[] = [];
    render(<Probe value="Ada" commits={commits} />);
    render(<Probe value={null} commits={commits} />);
    expect(probe()).toBeNull();
  });

  it("does not wait on an infinite animation inside it, such as a skeleton's shimmer", () => {
    const commits: string[] = [];
    render(<Probe value="Ada" commits={commits} />);
    animate(probe(), { endTime: Infinity });
    render(<Probe value={null} commits={commits} />);
    expect(probe()).toBeNull();
  });

  // Catches an exit that waits on a paused animation, whose `finished` never settles, so the element stays mounted for good.
  it("does not wait on a paused animation inside it", () => {
    const commits: string[] = [];
    render(<Probe value="Ada" commits={commits} />);
    animate(probe(), { playState: "paused" });
    render(<Probe value={null} commits={commits} />);
    expect(probe()).toBeNull();
  });

  // Catches an exit that awaits the animations it found at the start: one paused after that never settles, so the element stays mounted for good.
  it("unmounts when its exit is paused part way", async () => {
    const commits: string[] = [];
    render(<Probe value="Ada" commits={commits} />);
    const exit = animate(probe());
    render(<Probe value={null} commits={commits} />);
    expect(probe()).not.toBeNull();
    exit.pause();
    await eventually(() => expect(probe()).toBeNull());
  });

  // Catches an exit that waits on a scroll-driven animation, which moves only as its scroller scrolls.
  it("does not wait on a scroll-driven animation inside it", () => {
    const commits: string[] = [];
    render(<Probe value="Ada" commits={commits} />);
    animate(probe(), { timeline: { source: document.body } });
    render(<Probe value={null} commits={commits} />);
    expect(probe()).toBeNull();
  });

  // Catches a test DOM with no getAnimations unmounting the element at once, so a unit test cannot see it leaving.
  it("holds its element leaving under holdAnimation from the testing entry until the test finishes it", async () => {
    const commits: string[] = [];
    render(<Probe value="Ada" commits={commits} />);
    const exit = holdAnimation(probe());
    render(<Probe value={null} commits={commits} />);
    expect(commits.at(-1)).toBe("leaving:Ada");
    expect(probe()?.hasAttribute("inert")).toBe(true);
    await exit.finish();
    expect(probe()).toBeNull();
    expect(commits.at(-1)).toBe("unmounted");
  });

  it("reopens with a value given while it leaves, and the old exit's end does not unmount it", async () => {
    const commits: string[] = [];
    render(<Probe value="Ada" commits={commits} />);
    const exit = animate(probe());
    render(<Probe value={null} commits={commits} />);
    render(<Probe value="Grace" commits={commits} />);
    expect(commits.at(-1)).toBe("open:Grace");
    await finish(exit);
    expect(probe()?.textContent).toBe("Grace");
    expect(probe()?.hasAttribute("inert")).toBe(false);
  });
});

interface Person {
  name: string;
  email: string;
}

const ADA: Person = { name: "Ada Lovelace", email: "ada@example.com" };
const GRACE: Person = { name: "Grace Hopper", email: "grace@example.com" };

/** Watches `.cds--modal`'s class from before it mounts, so a commit drawn closed is seen once it has opened. */
function watchClasses(selector: string): () => string[] {
  const seen: string[] = [];
  const observer = new page.MutationObserver((records) => {
    for (const record of records) {
      const target = record.target as unknown as Element;
      if (record.type === "attributes" && target.matches(selector) && record.oldValue !== null) seen.push(record.oldValue);
    }
  });
  observer.observe(container, { subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true });
  return () => {
    seen.push(...observer.takeRecords().flatMap((record) => (record.oldValue === null ? [] : [record.oldValue])));
    observer.disconnect();
    return seen;
  };
}

function PersonModal(props: { person: Person | null; onClose?: () => void }): ReactNode {
  return (
    <RecordModal
      value={props.person}
      modalHeading={(person) => person.name}
      passiveModal
      onRequestClose={props.onClose ?? (() => {})}
    >
      {(person) => <p data-cf="email">{person.email}</p>}
    </RecordModal>
  );
}

const modal = () => container.querySelector(".cds--modal");

describe("RecordModal", () => {
  it("renders nothing while its value is null", () => {
    render(<PersonModal person={null} />);
    expect(modal()).toBeNull();
  });

  it("mounts Carbon's modal closed and opens it the commit after, so Carbon's enter transition runs", () => {
    const classes = watchClasses(".cds--modal");
    render(<PersonModal person={ADA} />);
    const before = classes();
    expect(modal()?.classList.contains("is-visible")).toBe(true);
    expect(before.some((value) => !value.split(" ").includes("is-visible"))).toBe(true);
    expect(container.querySelector('[data-cf="email"]')?.textContent).toBe(ADA.email);
    expect(container.textContent).toContain(ADA.name);
  });

  it("keeps the last record mounted, closed and inert while Carbon's exit runs, then unmounts", async () => {
    render(<PersonModal person={ADA} />);
    const exit = animate(modal());
    render(<PersonModal person={null} />);
    expect(modal()?.classList.contains("is-visible")).toBe(false);
    expect(modal()?.hasAttribute("inert")).toBe(true);
    expect(container.querySelector('[data-cf="email"]')?.textContent).toBe(ADA.email);
    await finish(exit);
    expect(modal()).toBeNull();
  });

  it("shows the next record at once when it replaces the open one", () => {
    render(<PersonModal person={ADA} />);
    render(<PersonModal person={GRACE} />);
    expect(container.querySelector('[data-cf="email"]')?.textContent).toBe(GRACE.email);
    expect(modal()?.classList.contains("is-visible")).toBe(true);
  });

  it("renders to a string with a record, as an app's server render does", () => {
    expect(() => renderToStaticMarkup(<PersonModal person={ADA} />)).not.toThrow();
  });
});

function PersonPanel(props: { person: Person | null; onClose?: () => void }): ReactNode {
  return (
    <RecordSidePanel value={props.person} heading={(person) => person.name} onRequestClose={props.onClose ?? (() => {})}>
      {(person) => <p data-cf="email">{person.email}</p>}
    </RecordSidePanel>
  );
}

const panel = () => container.querySelector('[data-cf="side-panel"]');

describe("RecordSidePanel", () => {
  it("renders nothing while its value is null", () => {
    render(<PersonPanel person={null} />);
    expect(panel()).toBeNull();
  });

  it("is a region named by the record's heading, mounted closed and opened the commit after", () => {
    const classes = watchClasses('[data-cf="side-panel"]');
    render(<PersonPanel person={ADA} />);
    const before = classes();
    expect(panel()?.classList.contains("as-ds-side-panel--open")).toBe(true);
    expect(before.some((value) => !value.split(" ").includes("as-ds-side-panel--open"))).toBe(true);
    const labelledBy = panel()?.getAttribute("aria-labelledby") ?? "";
    expect(document.getElementById(labelledBy)?.textContent).toBe(ADA.name);
    expect(container.querySelector('[data-cf="email"]')?.textContent).toBe(ADA.email);
  });

  it("asks to close from its close button and from Escape", () => {
    const onClose = vi.fn();
    render(<PersonPanel person={ADA} onClose={onClose} />);
    const close = panel()?.querySelector("button");
    act(() => {
      close?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => {
      panel()?.dispatchEvent(new page.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("takes focus on its heading when it opens and gives it back to the launcher when it closes", async () => {
    const launcher = document.createElement("button");
    document.body.append(launcher);
    launcher.focus();
    render(<PersonPanel person={ADA} />);
    const labelledBy = panel()?.getAttribute("aria-labelledby") ?? "";
    expect(document.activeElement).toBe(document.getElementById(labelledBy));
    const exit = animate(panel());
    render(<PersonPanel person={null} />);
    expect(panel()?.hasAttribute("inert")).toBe(true);
    expect(container.querySelector('[data-cf="email"]')?.textContent).toBe(ADA.email);
    await finish(exit);
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(launcher);
    launcher.remove();
  });
});

const region = () => container.querySelector("#invoice-details");
const detail = () => container.querySelector('[data-cf="detail"]');

const content = () => container.querySelector("#invoice-details > .as-ds-collapse__content");

function Detail(): ReactNode {
  return <p data-cf="detail">Net 30, paid by transfer</p>;
}

function Details(props: { open: boolean }): ReactNode {
  return (
    <Collapse id="invoice-details" open={props.open}>
      <Detail />
    </Collapse>
  );
}

describe("Collapse", () => {
  it("keeps its element on the page while closed, for aria-controls, its children mounted and hidden", () => {
    render(<Details open={false} />);
    expect(region()).not.toBeNull();
    expect(detail()).not.toBeNull();
    expect(content()?.hasAttribute("hidden")).toBe(true);
  });

  // Catches a close that unmounts its children, which drops what the person typed into an uncontrolled field.
  it("keeps what was typed into an uncontrolled field through a close and a reopen", async () => {
    const Field = (props: { open: boolean }) => (
      <Collapse id="invoice-details" open={props.open}>
        <input aria-label="Reference" defaultValue="" />
      </Collapse>
    );
    render(<Field open />);
    const field = () => container.querySelector('input[aria-label="Reference"]') as unknown as { value: string } | null;
    const typed = field();
    if (typed === null) throw new Error("no field");
    typed.value = "INV-2041";
    const exit = animate(region());
    render(<Field open={false} />);
    await finish(exit);
    expect(content()?.hasAttribute("hidden")).toBe(true);
    render(<Field open />);
    expect(content()?.hasAttribute("hidden")).toBe(false);
    expect(field()?.value).toBe("INV-2041");
  });

  // Catches content mounted while closed under mount="open": a fold that fetches loads on page load, and a reply keeps its old draft.
  it('under mount="open" mounts its children on the first open, keeps them drawn while closing, and mounts them fresh on each open', async () => {
    const Reply = (props: { open: boolean }) => (
      <Collapse id="invoice-details" open={props.open} mount="open">
        <input aria-label="Reply" defaultValue="" />
      </Collapse>
    );
    const field = () => container.querySelector('input[aria-label="Reply"]') as unknown as { value: string } | null;
    render(<Reply open={false} />);
    expect(region(), "the element stays for aria-controls").not.toBeNull();
    expect(field(), "nothing mounts closed").toBeNull();
    render(<Reply open />);
    const typed = field();
    if (typed === null) throw new Error("no field once open");
    typed.value = "Thanks, paid today";
    const exit = holdAnimation(region());
    render(<Reply open={false} />);
    expect(field()?.value, "drawn while it closes").toBe("Thanks, paid today");
    await exit.finish();
    expect(field(), "unmounted once the close settles").toBeNull();
    expect(content()?.hasAttribute("hidden")).toBe(true);
    render(<Reply open />);
    expect(field()?.value, "fresh on the next open").toBe("");
  });

  it('keeps children mounted closed by default, and under mount="open" mounts an open first render at once', () => {
    render(<Details open={false} />);
    expect(detail()).not.toBeNull();
    render(
      <Collapse id="invoice-details" open mount="open">
        <Detail />
      </Collapse>,
    );
    expect(detail()?.textContent).toBe("Net 30, paid by transfer");
  });

  // Catches a mount value outside the two that silently keeps its children mounted, so a mistyped mode reads as the default.
  it('refuses a mount other than "always" or "open"', () => {
    expect(() =>
      renderToStaticMarkup(
        <Collapse {...({ id: "invoice-details", open: false, mount: "sometimes" } as unknown as Parameters<typeof Collapse>[0])}>
          <Detail />
        </Collapse>,
      ),
    ).toThrow(DesignSystemRefusal);
  });

  it("draws an open first render open at once, with no enter", () => {
    const classes = watchClasses("#invoice-details");
    render(<Details open />);
    expect(classes()).toEqual([]);
    expect(region()?.classList.contains("as-ds-collapse--open")).toBe(true);
    expect(detail()?.textContent).toBe("Net 30, paid by transfer");
  });

  it("shows its children drawn closed when it opens and opens the commit after, so the height transition runs", () => {
    render(<Details open={false} />);
    const changes: string[] = [];
    const observer = new page.MutationObserver((records) => {
      changes.push(...records.map((record) => String(record.attributeName)));
    });
    observer.observe(container, { subtree: true, attributes: true, attributeFilter: ["class", "hidden"] });
    render(<Details open />);
    changes.push(...observer.takeRecords().map((record) => String(record.attributeName)));
    observer.disconnect();
    // Shown first, then opened; a later class change is `settled`.
    expect(changes.slice(0, 2)).toEqual(["hidden", "class"]);
    expect(region()?.classList.contains("as-ds-collapse--open")).toBe(true);
    expect(content()?.hasAttribute("hidden")).toBe(false);
  });

  // Catches content that stays clipped once open, which cuts off a Dropdown's menu inside it.
  it("marks itself settled, so its content is unclipped, once its entrance has ended, and unsettled again as it closes", async () => {
    render(<Details open={false} />);
    const enter = animate(region());
    render(<Details open />);
    expect(region()?.classList.contains("as-ds-collapse--open")).toBe(true);
    expect(region()?.classList.contains("as-ds-collapse--settled")).toBe(false);
    await finish(enter);
    expect(region()?.classList.contains("as-ds-collapse--settled")).toBe(true);
    const exit = animate(region());
    render(<Details open={false} />);
    expect(region()?.classList.contains("as-ds-collapse--settled")).toBe(false);
    await finish(exit);
    expect(region()?.classList.contains("as-ds-collapse--settled")).toBe(false);
  });

  // Catches an entrance wait that never ends when its animation is paused, which leaves the content clipped for good.
  it("is settled when its entrance is paused part way", async () => {
    render(<Details open={false} />);
    const enter = animate(region());
    render(<Details open />);
    expect(region()?.classList.contains("as-ds-collapse--settled")).toBe(false);
    enter.pause();
    await eventually(() => expect(region()?.classList.contains("as-ds-collapse--settled")).toBe(true));
  });

  it("is settled at once when it opens with nothing to animate, and on an open first render", () => {
    render(<Details open />);
    expect(region()?.classList.contains("as-ds-collapse--settled")).toBe(true);
    render(<Details open={false} />);
    render(<Details open />);
    expect(region()?.classList.contains("as-ds-collapse--settled")).toBe(true);
  });

  it("keeps its children drawn and inert while it closes, then hides them, still mounted, and keeps its element", async () => {
    render(<Details open />);
    const exit = animate(region());
    render(<Details open={false} />);
    expect(region()?.classList.contains("as-ds-collapse--open")).toBe(false);
    expect(region()?.hasAttribute("inert")).toBe(true);
    expect(content()?.hasAttribute("hidden")).toBe(false);
    await finish(exit);
    expect(content()?.hasAttribute("hidden")).toBe(true);
    expect(detail()).not.toBeNull();
    expect(region()).not.toBeNull();
    expect(region()?.hasAttribute("inert")).toBe(false);
  });
});

// Catches a phone fold that hides the filter controls in one frame instead of through Collapse.
describe("FilterBar's phone fold", () => {
  const toggle = () => container.querySelector("button[aria-controls]");
  const fields = () => container.querySelector(`[id="${String(toggle()?.getAttribute("aria-controls"))}"]`);
  const period = () => container.querySelector('select[aria-label="Period"]');
  /** Whether the Period control is hidden; it stays mounted, folded or not. */
  const periodHidden = () => {
    const found = period();
    if (found === null) throw new Error("the Period control unmounted");
    return found.closest("[hidden]") !== null;
  };
  const bar = () => (
    <FilterBar label="Invoice filters">
      <select aria-label="Period" />
    </FilterBar>
  );

  afterEach(() => {
    page.happyDOM.setViewport({ width: 1024, height: 768 });
  });

  it("is a closed Collapse on a phone, named by the Filters button, that opens and plays its close inert", async () => {
    page.happyDOM.setViewport({ width: 375, height: 667 });
    render(bar());
    expect(fields()?.classList.contains("as-ds-collapse")).toBe(true);
    expect(fields()?.classList.contains("as-ds-collapse--open")).toBe(false);
    expect(periodHidden()).toBe(true);
    act(() => {
      (toggle() as unknown as { click(): void }).click();
    });
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    expect(fields()?.classList.contains("as-ds-collapse--open")).toBe(true);
    expect(fields()?.closest("[data-open]")).not.toBeNull();
    expect(periodHidden()).toBe(false);
    const exit = animate(fields());
    act(() => {
      (toggle() as unknown as { click(): void }).click();
    });
    expect(fields()?.hasAttribute("inert")).toBe(true);
    expect(fields()?.closest("[data-open]")).toBeNull();
    expect(periodHidden()).toBe(false);
    await finish(exit);
    expect(periodHidden()).toBe(true);
  });

  it("is open and settled with its controls mounted above a phone, where no button folds it", () => {
    render(bar());
    expect(fields()?.classList.contains("as-ds-collapse--settled")).toBe(true);
    expect(periodHidden()).toBe(false);
  });
});
