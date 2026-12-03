// @vitest-environment happy-dom
/**
 * TEMPLATE — a keystroke renders only its field (`DSN-19`). Copy to
 * `apps/<app>/test/ui-render-cost.test.tsx`, once per text field the frame
 * mounts, and fill in the imports and names below.
 *
 * It mounts the app's frame, types into the field, and fails when anything
 * above the field rendered: text held in the frame's state, or in a context
 * value built in render, renders the whole frame on every keystroke, which
 * is the typing lag this rule exists for. The fix is `createFieldStore` and
 * `useFieldValue` from `@yourfriendaaron/design-system`, read only by the field.
 *
 * The probe must exist before `react-dom/client` loads, so React, the app and
 * anything that imports React DOM (Carbon included) arrive by dynamic import.
 *
 * It runs in a DOM: install `happy-dom` as a dev dependency at the version
 * design-system names as its optional peer (`pnpm add -D happy-dom@^21.0.4`),
 * and let the app's vitest project collect `.tsx` tests (the include below).
 */
// The app's vitest project: include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
import type { ReactNode } from "react";
import { afterAll, describe, expect, it } from "vitest";
import { fieldLabelled, renderCostProbe, typeInto } from "@yourfriendaaron/design-system/testing";

/** FILL IN: the frame's components a keystroke must not render (their `displayName` or function name). */
const FRAME = ["AppFrame", "Header", "Sidebar", "MessageList"] as const;
/** FILL IN: the field component that holds the text. */
const FIELD = "Composer";
/** FILL IN: the field's accessible name, as a person would find it. */
const FIELD_LABEL = "Message";
/** The text typed, one keystroke per character. */
const TYPED = "hello";

const probe = renderCostProbe({ watch: [...FRAME, FIELD] });
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
// FILL IN: the module that renders the app's frame with the field mounted,
// and whatever providers it needs (a router, a query client).
const { App } = (await import("../src/ui/app.js")) as { App: () => ReactNode };

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterAll(() => {
  probe.dispose();
});

describe(`a keystroke in ${FIELD}`, () => {
  it("renders the field and nothing in the frame above it", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<App />);
    });

    const field = fieldLabelled(container, FIELD_LABEL);
    // The probe saw React mount the app; a probe created after React loaded sees nothing.
    expect(probe.commits).toBeGreaterThan(0);

    probe.clear();
    await typeInto(field, TYPED);

    expect(field.value).toBe(TYPED);
    expect(probe.renders.get(FIELD) ?? 0).toBeGreaterThan(0);
    const frameRenders = Object.fromEntries(FRAME.map((name) => [name, probe.renders.get(name) ?? 0]));
    expect(frameRenders).toEqual(Object.fromEntries(FRAME.map((name) => [name, 0])));

    act(() => {
      root.unmount();
    });
    container.remove();
  });
});
