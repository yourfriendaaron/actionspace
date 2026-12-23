// @vitest-environment happy-dom
// isolated: the probe installs React's devtools hook, which react-dom reads once, when first imported.
/**
 * `renderCostProbe` and `createFieldStore` (`DSN-19`): a keystroke in text
 * the frame holds renders the frame, and one in a field-store field renders
 * the field alone. The probe is created before `react-dom/client` loads,
 * which is why React arrives through a dynamic import.
 */

import { memo, useState, type ChangeEvent, type ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Window } from "happy-dom";

import { createFieldStore, useFieldValue, type FieldStore } from "../src/field-store.js";
import { fieldLabelled, renderCostProbe, typeInto, type TextField } from "../src/testing/index.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;
type Input = InstanceType<Window["HTMLInputElement"]>;

const probe = renderCostProbe({
  watch: ["RootHeldFrame", "StoreFrame", "Header", "MemoHeader", "RootField", "StoreField", "Counter", "AppHeader", "HeaderFrame"],
});
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
// After the probe too: Carbon, which it composes, loads React DOM.
const { AppHeader } = await import("../src/app-header.js");

/** Hookless: it renders only when its parent does and hands it new props. */
function Header(props: { title: string }): ReactNode {
  return <h1>{props.title}</h1>;
}

const MemoHeader = memo(function MemoHeader(props: { title: string }): ReactNode {
  return <h2>{props.title}</h2>;
});

function RootField(props: { value: string; onChange: (value: string) => void }): ReactNode {
  return (
    <input
      aria-label="Message"
      value={props.value}
      onChange={(event: ChangeEvent<HTMLInputElement>) => props.onChange((event.target as unknown as { value: string }).value)}
    />
  );
}

function RootHeldFrame(): ReactNode {
  const [text, setText] = useState("");
  return (
    <main>
      <Header title="Inbox" />
      <MemoHeader title="Drafts" />
      <RootField value={text} onChange={setText} />
    </main>
  );
}

function StoreField(props: { store: FieldStore<string> }): ReactNode {
  const value = useFieldValue(props.store);
  return (
    <input
      aria-label="Message"
      value={value}
      onChange={(event: ChangeEvent<HTMLInputElement>) => props.store.set((event.target as unknown as { value: string }).value)}
    />
  );
}

function StoreFrame(): ReactNode {
  const [store] = useState(() => createFieldStore(""));
  return (
    <main>
      <Header title="Inbox" />
      <StoreField store={store} />
    </main>
  );
}

function mount(element: ReactNode): { input: Input; unmount: () => void } {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  act(() => {
    root.render(element);
  });
  const input = fieldLabelled(container, "Message") as unknown as Input;
  return {
    input,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

beforeEach(() => {
  probe.clear();
});

afterAll(() => {
  probe.dispose();
});

describe("renderCostProbe", () => {
  it("sees React's commits, so a silent probe cannot pass a test", () => {
    const { unmount } = mount(<RootHeldFrame />);
    expect(probe.commits).toBeGreaterThan(0);
    expect(probe.renders.get("RootHeldFrame")).toBe(1);
    unmount();
  });

  it("counts the frame and its hookless child on a keystroke in a root-held field", async () => {
    const { input, unmount } = mount(<RootHeldFrame />);
    probe.clear();
    await typeInto(input, "hi");
    expect(input.value).toBe("hi");
    expect(probe.renders.get("RootHeldFrame")).toBe(2);
    expect(probe.renders.get("Header")).toBe(2);
    expect(probe.renders.get("RootField")).toBe(2);
    // A memo whose props did not change bails out and is not counted.
    expect(probe.renders.get("MemoHeader")).toBeUndefined();
    unmount();
  });

  it("counts only the field on a keystroke in a field-store field", async () => {
    const { input, unmount } = mount(<StoreFrame />);
    probe.clear();
    await typeInto(input, "hi");
    expect(input.value).toBe("hi");
    expect(probe.commits).toBe(2);
    expect(probe.renders.get("StoreField")).toBe(2);
    expect(probe.renders.get("StoreFrame")).toBeUndefined();
    expect(probe.renders.get("Header")).toBeUndefined();
    unmount();
  });

  it("leaves AppHeader alone on a keystroke in a field-store field beside it", async () => {
    function HeaderFrame(): ReactNode {
      const [store] = useState(() => createFieldStore(""));
      return (
        <>
          <AppHeader
            brand={{ name: "admin", href: "/admin" }}
            tabs={[
              { label: "Home", href: "/admin", current: true },
              { label: "Approvals", href: "/admin/approvals", count: 3 },
            ]}
            settingsHref="/admin/settings"
            signOutAction="/sign-out"
          />
          <main>
            <StoreField store={store} />
          </main>
        </>
      );
    }
    probe.clear();
    const { input, unmount } = mount(<HeaderFrame />);
    expect(probe.renders.get("AppHeader")).toBe(1);
    probe.clear();
    await typeInto(input, "hi");
    expect(input.value).toBe("hi");
    expect(probe.renders.get("StoreField")).toBe(2);
    expect(probe.renders.get("HeaderFrame")).toBeUndefined();
    expect(probe.renders.get("AppHeader")).toBeUndefined();
    unmount();
  });

  it("does not count a subtree React left alone because it rendered it in an earlier commit", () => {
    function Counter(): ReactNode {
      const [count, setCount] = useState(0);
      return (
        <button type="button" onClick={() => setCount(count + 1)}>
          {count}
        </button>
      );
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
    act(() => {
      root.render(
        <div>
          <section>
            <Header title="Static" />
          </section>
          <Counter />
        </div>,
      );
    });
    probe.clear();
    act(() => {
      container.querySelector("button")?.dispatchEvent(new page.MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector("button")?.textContent).toBe("1");
    expect(probe.renders.get("Counter")).toBe(1);
    expect(probe.renders.get("Header")).toBeUndefined();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("stops counting once disposed", () => {
    const second = renderCostProbe({ watch: ["RootHeldFrame"] });
    second.dispose();
    const { unmount } = mount(<RootHeldFrame />);
    expect(second.commits).toBe(0);
    expect(second.renders.size).toBe(0);
    unmount();
  });
});

describe("createFieldStore", () => {
  it("notifies on a change, not on the same value, and stops after unsubscribe", () => {
    const store = createFieldStore("a");
    const heard: string[] = [];
    const unsubscribe = store.subscribe(() => heard.push(store.get()));
    store.set("a");
    store.set("b");
    unsubscribe();
    store.set("c");
    expect(heard).toEqual(["b"]);
    expect(store.get()).toBe("c");
  });
});

describe("fieldLabelled", () => {
  it("finds a field by its aria-label, its label for, or the label around it, and names a label it cannot find", () => {
    const container = document.createElement("div");
    // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is a literal in this file, never ingested input
    container.innerHTML =
      `<input aria-label="Search">` +
      `<label for="subject">Subject</label><input id="subject">` +
      `<label>Body <textarea></textarea></label>`;
    expect(fieldLabelled(container, "Search")).toBe(container.querySelector("input"));
    expect(fieldLabelled(container, "Subject")).toBe(container.querySelector("#subject"));
    expect(fieldLabelled(container, "Body")).toBe(container.querySelector("textarea"));
    expect(() => fieldLabelled(container, "Title")).toThrow('no field labelled "Title" rendered');
  });

  it("finds a field by the text its aria-labelledby names, which wins over its other labels", () => {
    const container = document.createElement("div");
    // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is a literal in this file, never ingested input
    container.innerHTML =
      `<h2 id="group">Shipping</h2><span id="part">City</span>` +
      `<input aria-labelledby="group part" aria-label="Town"><input aria-labelledby="gone" aria-label="Street">`;
    const [city, street] = [...container.querySelectorAll("input")];
    expect(fieldLabelled(container, "Shipping City")).toBe(city);
    expect(() => fieldLabelled(container, "Town")).toThrow('no field labelled "Town" rendered');
    expect(fieldLabelled(container, "Street")).toBe(street);
  });
});

describe("typeInto", () => {
  it("refuses a field that takes no keystroke: disabled, read-only, or in a disabled fieldset", async () => {
    const container = document.createElement("div");
    // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is a literal in this file, never ingested input
    container.innerHTML =
      `<input disabled><input readonly>` +
      `<fieldset disabled><legend><input value="open"></legend><textarea></textarea>` +
      `<legend><input></legend><fieldset><legend><input></legend></fieldset></fieldset>`;
    const [disabled, readOnly, inLegend, inSecondLegend, inNestedLegend] = [...container.querySelectorAll("input")] as unknown as [
      TextField,
      TextField,
      TextField,
      TextField,
      TextField,
    ];
    const inFieldset = container.querySelector("textarea") as unknown as TextField;
    for (const field of [disabled, readOnly, inFieldset, inSecondLegend, inNestedLegend]) {
      await expect(typeInto(field, "x")).rejects.toThrow("takes no keystroke");
      expect(field.value).toBe("");
    }
    await typeInto(inLegend, "!");
    expect(inLegend.value).toBe("open!");
  });
});
