/**
 * `guardPressAcrossViewTransitions` over a fake document and window: a press
 * whose release a view transition sent to the root clicks the pressed element
 * exactly once, after the transition's update; a click that reached it, a
 * release off its box, a disabled element and a press no transition crossed
 * are left alone.
 */

import { describe, expect, it } from "vitest";

import { guardPressAcrossViewTransitions } from "../src/live/press-guard.js";
import type { PressDocument, PressEvent, PressWindow, PressedElement } from "../src/live/press-guard.js";

class FakeElement implements PressedElement {
  isConnected = true;
  disabled = false;
  clicks = 0;
  constructor(readonly parent: FakeElement | null = null) {}
  contains(other: unknown): boolean {
    for (let node = other as FakeElement | null; node !== null && node !== undefined; node = node.parent) {
      if (node === this) return true;
    }
    return false;
  }
  closest(): unknown {
    return this.disabled ? this : null;
  }
  getBoundingClientRect() {
    return { left: 10, top: 10, right: 50, bottom: 30 };
  }
  click(): void {
    this.clicks += 1;
    world.dispatch("click", { target: this, clientX: 0, clientY: 0 });
  }
}

interface World {
  root: FakeElement;
  button: FakeElement;
  /** Transitions started, each with the switches that settle its promises. */
  transitions: { update: () => void; finish: () => void }[];
  /** Root clicks the guard let through. */
  rootClicks: number;
  stopped: number;
  dispatch(type: string, event: Partial<PressEvent>): void;
  start(): void;
  /** Runs the guard's pending timers, those they set included when `all`. */
  tick(all?: boolean): void;
}

let world: World;

function setUp(): World {
  const listeners = new Map<string, ((event: PressEvent) => void)[]>();
  const timers: (() => void)[] = [];
  const root = new FakeElement();
  const win: PressWindow = {
    addEventListener: (type, listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    setTimeout: (handler) => timers.push(handler),
  };
  const doc: PressDocument = {
    documentElement: root,
    startViewTransition: () => {
      const settle = { update: () => undefined, finish: () => undefined } as { update: () => void; finish: () => void };
      const updateCallbackDone = new Promise<void>((resolve) => (settle.update = resolve));
      const finished = new Promise<void>((resolve) => (settle.finish = resolve));
      made.transitions.push(settle);
      return { updateCallbackDone, finished };
    },
  };
  const made: World = {
    root,
    button: new FakeElement(new FakeElement(root)),
    transitions: [],
    rootClicks: 0,
    stopped: 0,
    dispatch(type, event) {
      let stop = false;
      const full: PressEvent = {
        target: root,
        clientX: 20,
        clientY: 20,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        stopImmediatePropagation: () => {
          stop = true;
          made.stopped += 1;
        },
        preventDefault: () => undefined,
        ...event,
      };
      for (const listener of listeners.get(type) ?? []) listener(full);
      if (type === "click" && !stop && full.target === root) made.rootClicks += 1;
    },
    start() {
      doc.startViewTransition?.(() => undefined);
    },
    tick(all = false) {
      for (const timer of timers.splice(0)) timer();
      if (all) for (const timer of timers.splice(0)) timer();
    },
  };
  guardPressAcrossViewTransitions(doc, win);
  return made;
}

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("a press a view transition starts under", () => {
  it("is clicked once, after the update, when its release and click went to the root", async () => {
    world = setUp();
    world.dispatch("pointerdown", { target: world.button });
    world.start();
    world.dispatch("pointerup", { target: world.root });
    world.dispatch("click", { target: world.root });
    world.tick();
    // React dispatches nothing while its update is pending: the click waits for it.
    expect(world.button.clicks).toBe(0);
    expect(world.stopped).toBe(1);
    expect(world.rootClicks).toBe(0);
    world.transitions[0]?.update();
    await settled();
    expect(world.button.clicks).toBe(1);
    world.tick();
    await settled();
    expect(world.button.clicks).toBe(1);
  });

  it("is clicked once when the release brought no click at all", async () => {
    world = setUp();
    world.dispatch("pointerdown", { target: world.button });
    world.start();
    world.transitions[0]?.update();
    await settled();
    world.dispatch("pointerup", { target: world.root });
    world.tick();
    expect(world.button.clicks).toBe(1);
    world.tick();
    expect(world.button.clicks).toBe(1);
  });

  it("adds nothing when the click reached the element", () => {
    world = setUp();
    world.dispatch("pointerdown", { target: world.button });
    world.start();
    world.dispatch("pointerup", { target: world.button });
    world.dispatch("click", { target: world.button });
    world.tick();
    expect(world.button.clicks).toBe(0);
    expect(world.stopped).toBe(0);
  });

  it("is not clicked when released off its box, or when it is disabled", async () => {
    for (const off of [true, false]) {
      world = setUp();
      world.button.disabled = !off;
      world.dispatch("pointerdown", { target: world.button });
      world.start();
      world.transitions[0]?.update();
      await settled();
      world.dispatch("pointerup", { target: world.root, ...(off ? { clientX: 200 } : {}) });
      world.dispatch("click", { target: world.root });
      world.tick();
      expect(world.button.clicks).toBe(0);
    }
  });

  it("leaves a press no transition crossed alone", () => {
    world = setUp();
    world.dispatch("pointerdown", { target: world.button });
    world.dispatch("pointerup", { target: world.root });
    world.dispatch("click", { target: world.root });
    world.tick();
    expect(world.button.clicks).toBe(0);
    expect(world.rootClicks).toBe(1);
  });
});

