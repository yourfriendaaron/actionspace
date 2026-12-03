/**
 * `guardFocusAcrossViewTransitions` (`DSN-29`) over a fake document: a view
 * transition's update runs a frame after React recorded the focused element,
 * and React's update puts focus back on that element. A focus the user moved
 * in the gap is restored after the update; a move the update makes to a third
 * element, a blur to the body and an element the update removed are left
 * alone.
 */

import { describe, expect, it } from "vitest";

import { guardFocusAcrossViewTransitions } from "../src/live/focus-guard.js";
import { guardPressAcrossViewTransitions } from "../src/live/press-guard.js";
import type { GuardedDocument, GuardedElement, ViewTransitionArgument } from "../src/live/focus-guard.js";

interface FakeElement extends GuardedElement {
  readonly name: string;
  isConnected: boolean;
  focus(): void;
}

/** A document whose `startViewTransition` holds the update until `frame()` runs it, as the browser does a frame later. */
function fakeDocument(withTransitions = true) {
  const pending: (() => unknown)[] = [];
  const received: ViewTransitionArgument[] = [];
  const doc: GuardedDocument & { activeElement: GuardedElement | null; body: FakeElement } = {
    activeElement: null,
    body: element("body"),
  };
  function element(name: string): FakeElement {
    const el: FakeElement = {
      name,
      isConnected: true,
      focus: () => {
        doc.activeElement = el;
      },
    };
    return el;
  }
  if (withTransitions) {
    doc.startViewTransition = (arg) => {
      received.push(arg);
      const update = typeof arg === "function" ? arg : arg?.update;
      if (update !== undefined) pending.push(update);
      return { started: true };
    };
  }
  const frame = (): unknown[] => pending.splice(0).map((update) => update());
  return { doc, element, frame, received };
}

describe("guardFocusAcrossViewTransitions", () => {
  it("leaves a document without view transitions as it is", () => {
    const { doc } = fakeDocument(false);
    guardFocusAcrossViewTransitions(doc);
    expect(doc.startViewTransition).toBeUndefined();
  });

  // Catches a second caller (the app's startup and RouteTransitions) stacking a second wrapper on the first.
  it("wraps a document once however often it is called", () => {
    const { doc } = fakeDocument();
    guardFocusAcrossViewTransitions(doc);
    const guarded = doc.startViewTransition;
    guardFocusAcrossViewTransitions(doc);
    expect(doc.startViewTransition).toBe(guarded);
  });

  // Catches a second focus guard stacked when the press guard wraps the focus guard's wrapper
  // between the app's startup call and `RouteTransitions`' own.
  it("adds no second wrapper under the press guard's", () => {
    const { doc } = fakeDocument();
    guardFocusAcrossViewTransitions(doc);
    guardPressAcrossViewTransitions(Object.assign(doc, { documentElement: null }), {
      addEventListener: () => undefined,
      setTimeout: () => 0,
    });
    const pressed = doc.startViewTransition;
    guardFocusAcrossViewTransitions(doc);
    expect(doc.startViewTransition).toBe(pressed);
  });

  it("puts focus back where the user moved it when React's update pulls it to the recorded element", () => {
    const { doc, element, frame } = fakeDocument();
    const first = element("first");
    const next = element("next");
    first.focus();
    guardFocusAcrossViewTransitions(doc);

    const result = doc.startViewTransition?.(() => {
      first.focus(); // React restores the selection it recorded.
      return "committed";
    });
    next.focus(); // Tab lands in the frame before the update.
    expect(frame()).toEqual(["committed"]);
    expect(doc.activeElement).toBe(next);
    expect(result).toEqual({ started: true });
  });

  it("wraps the update of an options argument and keeps its other fields", () => {
    const { doc, element, frame, received } = fakeDocument();
    const first = element("first");
    const next = element("next");
    first.focus();
    guardFocusAcrossViewTransitions(doc);

    doc.startViewTransition?.({ update: () => first.focus(), types: ["navigate"] });
    next.focus();
    frame();
    expect(doc.activeElement).toBe(next);
    expect(received[0]).toMatchObject({ types: ["navigate"] });
  });

  it("leaves a focus the update moves to a third element", () => {
    const { doc, element, frame } = fakeDocument();
    const first = element("first");
    const next = element("next");
    const heading = element("heading");
    first.focus();
    guardFocusAcrossViewTransitions(doc);

    doc.startViewTransition?.(() => heading.focus());
    next.focus();
    frame();
    expect(doc.activeElement).toBe(heading);
  });

  it("leaves focus alone when the user did not move it in the gap", () => {
    const { doc, element, frame } = fakeDocument();
    const first = element("first");
    first.focus();
    guardFocusAcrossViewTransitions(doc);

    doc.startViewTransition?.(() => first.focus());
    frame();
    expect(doc.activeElement).toBe(first);
  });

  it("does not refocus an element the update removed, or the body after a blur", () => {
    const { doc, element, frame } = fakeDocument();
    const first = element("first");
    const next = element("next");
    first.focus();
    guardFocusAcrossViewTransitions(doc);

    doc.startViewTransition?.(() => {
      next.isConnected = false;
      first.focus();
    });
    next.focus();
    frame();
    expect(doc.activeElement).toBe(first);

    doc.startViewTransition?.(() => first.focus());
    doc.body.focus();
    frame();
    expect(doc.activeElement).toBe(first);
  });

  it("leaves focus on the recorded element when the user's element has no focus method", () => {
    const { doc, element, frame } = fakeDocument();
    const first = element("first");
    first.focus();
    guardFocusAcrossViewTransitions(doc);

    doc.startViewTransition?.(() => first.focus());
    doc.activeElement = { isConnected: true }; // an `Element` with no `focus` takes focus in the gap
    frame();
    expect(doc.activeElement).toBe(first);
  });

  it("passes a transition with no update straight through", () => {
    const { doc, received } = fakeDocument();
    guardFocusAcrossViewTransitions(doc);
    doc.startViewTransition?.();
    expect(received).toEqual([undefined]);
  });
});
