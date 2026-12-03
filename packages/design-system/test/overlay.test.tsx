// @vitest-environment happy-dom
/**
 * `useScrollLock` (`DSN-21`): a full-screen layer holds the document still
 * while it is open, two layers share one lock, and the last to close
 * restores the style the document had.
 */

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useScrollLock } from "../src/overlay.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Layer(props: { open: boolean }): ReactNode {
  useScrollLock(props.open);
  return null;
}

function Layers(props: { drawer: boolean; dialog: boolean }): ReactNode {
  return (
    <>
      <Layer open={props.drawer} />
      <Layer open={props.dialog} />
    </>
  );
}

/** The page happy-dom provides, typed by what the test touches. */
interface TestElement {
  remove(): void;
}
const page = (globalThis as unknown as {
  document: {
    documentElement: { style: { overflow: string; overscrollBehavior: string; paddingInlineEnd: string } };
    createElement(tag: string): TestElement;
    body: { append(node: TestElement): void };
  };
}).document;

const rootStyle = () => page.documentElement.style;

let container: TestElement;
let root: Root;

beforeEach(() => {
  rootStyle().overflow = "";
  rootStyle().overscrollBehavior = "";
  rootStyle().paddingInlineEnd = "";
  container = page.createElement("div");
  page.body.append(container);
  root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("useScrollLock", () => {
  it("leaves the document scrolling while the layer is closed", () => {
    act(() => root.render(<Layer open={false} />));
    expect(rootStyle().overflow).toBe("");
  });

  it("holds the document still while the layer is open, and releases it on close", () => {
    act(() => root.render(<Layer open />));
    expect(rootStyle().overflow).toBe("hidden");
    expect(rootStyle().overscrollBehavior).toBe("none");
    act(() => root.render(<Layer open={false} />));
    expect(rootStyle().overflow).toBe("");
    expect(rootStyle().overscrollBehavior).toBe("");
  });

  it("releases the lock when the layer unmounts open", () => {
    act(() => root.render(<Layer open />));
    act(() => root.render(<></>));
    expect(rootStyle().overflow).toBe("");
  });

  it("keeps the lock while any layer holds it, and restores the document's own style after the last", () => {
    rootStyle().overflow = "clip";
    act(() => root.render(<Layers drawer dialog={false} />));
    act(() => root.render(<Layers drawer dialog />));
    act(() => root.render(<Layers drawer={false} dialog />));
    expect(rootStyle().overflow).toBe("hidden");
    act(() => root.render(<Layers drawer={false} dialog={false} />));
    expect(rootStyle().overflow).toBe("clip");
  });
});
