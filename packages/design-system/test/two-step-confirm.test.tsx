// @vitest-environment happy-dom
/**
 * The two-step confirm: the first press arms, a press inside the guard is
 * ignored, a press after it and inside the window confirms once, and Escape,
 * blur, the window's end and the hook's `cancel()` disarm. The machine runs on
 * a test clock; the hook is rendered over Carbon's `Button`.
 */

import { Button } from "@carbon/react";
import type { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  TWO_STEP_GUARD_MS,
  TWO_STEP_WINDOW_MS,
  createTwoStepConfirm,
  useTwoStepConfirm,
  type TwoStepClock,
  type TwoStepConfirmCopy,
} from "../src/index.js";
import { DesignSystemRefusal } from "../src/refusals.js";

/** A clock the test moves by hand, with the one pending timer the machine sets. */
function testClock(): TwoStepClock & { advance(ms: number): void; pending(): number } {
  let now = 1_000;
  const timers = new Map<number, { at: number; run: () => void }>();
  let next = 0;
  return {
    now: () => now,
    setTimeout: (run, ms) => {
      next += 1;
      timers.set(next, { at: now + ms, run });
      return next;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.run();
        }
      }
    },
    pending: () => timers.size,
  };
}

function setup(options: { guardMs?: number; windowMs?: number } = {}) {
  const clock = testClock();
  const confirmed: number[] = [];
  const changes: boolean[] = [];
  const machine = createTwoStepConfirm({
    onConfirm: () => confirmed.push(clock.now()),
    onChange: (armed) => changes.push(armed),
    clock,
    ...options,
  });
  return { clock, confirmed, changes, machine };
}

describe("the two-step confirm's guard", () => {
  it("arms on the first press and confirms nothing", () => {
    const { machine, confirmed, changes } = setup();
    expect(machine.press()).toBe("armed");
    expect(machine.armed).toBe(true);
    expect(confirmed).toEqual([]);
    expect(changes).toEqual([true]);
  });

  it("ignores every press inside the guard, so a double click confirms nothing", () => {
    const { machine, clock, confirmed } = setup();
    machine.press();
    clock.advance(1);
    expect(machine.press()).toBe("ignored");
    clock.advance(TWO_STEP_GUARD_MS - 2);
    expect(machine.press()).toBe("ignored");
    expect(machine.armed).toBe(true);
    expect(confirmed).toEqual([]);
  });

  it("confirms once on a press at the guard's end, then disarms", () => {
    const { machine, clock, confirmed, changes } = setup();
    machine.press();
    clock.advance(TWO_STEP_GUARD_MS);
    expect(machine.press()).toBe("confirmed");
    expect(confirmed).toHaveLength(1);
    expect(machine.armed).toBe(false);
    expect(changes).toEqual([true, false]);
    expect(clock.pending()).toBe(0);
    // The next press starts again from the first step.
    expect(machine.press()).toBe("armed");
    expect(confirmed).toHaveLength(1);
  });

  it("disarms when the window passes, and a later press arms again", () => {
    const { machine, clock, confirmed } = setup();
    machine.press();
    clock.advance(TWO_STEP_WINDOW_MS - 1);
    expect(machine.armed).toBe(true);
    clock.advance(1);
    expect(machine.armed).toBe(false);
    expect(machine.press()).toBe("armed");
    expect(confirmed).toEqual([]);
  });

  it("disarms on cancel, which Escape and blur call, and clears the window's timer", () => {
    const { machine, clock, confirmed, changes } = setup();
    machine.press();
    machine.cancel();
    expect(machine.armed).toBe(false);
    expect(clock.pending()).toBe(0);
    clock.advance(TWO_STEP_GUARD_MS);
    expect(machine.press()).toBe("armed");
    expect(confirmed).toEqual([]);
    expect(changes).toEqual([true, false, true]);
  });

  it("takes its own guard and window, and refuses a window no longer than the guard", () => {
    const { machine, clock, confirmed } = setup({ guardMs: 1000, windowMs: 2000 });
    machine.press();
    clock.advance(999);
    expect(machine.press()).toBe("ignored");
    clock.advance(1);
    expect(machine.press()).toBe("confirmed");
    expect(confirmed).toHaveLength(1);
    for (const bad of [{ guardMs: -1 }, { guardMs: 500, windowMs: 500 }, { windowMs: Number.NaN }]) {
      expect(() => createTwoStepConfirm({ onConfirm: () => {}, ...bad })).toThrow(DesignSystemRefusal);
    }
  });

  it("dispose leaves no timer to fire after an unmount", () => {
    const { machine, clock, changes } = setup();
    machine.press();
    machine.dispose();
    expect(clock.pending()).toBe(0);
    clock.advance(TWO_STEP_WINDOW_MS);
    expect(changes).toEqual([true]);
  });
});

const COPY: TwoStepConfirmCopy = {
  label: "Delete invoice",
  confirmLabel: "Confirm delete",
  armedStatus: "Press Confirm delete again to delete the invoice.",
};

function Probe({ copy = COPY }: { copy?: TwoStepConfirmCopy }) {
  const confirm = useTwoStepConfirm(copy, { onConfirm: () => {} });
  return (
    <>
      <Button kind="danger--tertiary" {...confirm.buttonProps} />
      <span className="cds--visually-hidden" {...confirm.statusProps} />
    </>
  );
}

describe("the two-step confirm's window, when its timer is late", () => {
  it("disarms on a press after the window instead of confirming", () => {
    let now = 1_000;
    const confirmed: number[] = [];
    const changes: boolean[] = [];
    // A busy page runs the window's timer late; here it never runs.
    const machine = createTwoStepConfirm({
      onConfirm: () => confirmed.push(now),
      onChange: (armed) => changes.push(armed),
      clock: { now: () => now, setTimeout: () => 1, clearTimeout: () => {} },
    });
    expect(machine.press()).toBe("armed");
    now += TWO_STEP_WINDOW_MS;
    expect(machine.press()).toBe("ignored");
    expect(confirmed).toEqual([]);
    expect(machine.armed).toBe(false);
    expect(changes).toEqual([true, false]);
  });
});

describe("useTwoStepConfirm over Carbon's Button", () => {
  it("renders the act on the button and an empty polite status region while disarmed", () => {
    const html = renderToStaticMarkup(<Probe />);
    expect(html).toContain(">Delete invoice</button>");
    expect(html).toContain('role="status" aria-live="polite"></span>');
    expect(html).not.toContain("Confirm delete");
  });

  it("swallows a held Enter or Space's repeated keydowns, so holding the key never confirms", () => {
    type ButtonProps = ReturnType<typeof useTwoStepConfirm>["buttonProps"];
    let props: ButtonProps | undefined;
    function Holder({ seen }: { seen: (shown: ButtonProps) => void }) {
      const confirm = useTwoStepConfirm(COPY, { onConfirm: () => {} });
      seen(confirm.buttonProps);
      return <Button {...confirm.buttonProps} />;
    }
    renderToStaticMarkup(
      <Holder
        seen={(shown) => {
          props = shown;
        }}
      />,
    );
    const prevented: string[] = [];
    const keyDown = (key: string, repeat: boolean) =>
      props?.onKeyDown({ key, repeat, preventDefault: () => prevented.push(`${key}:${String(repeat)}`) });
    keyDown("Enter", false);
    keyDown("Enter", true);
    keyDown(" ", false);
    keyDown(" ", true);
    keyDown("a", true);
    // The first keydown is the deliberate press; each repeat is the key held down.
    expect(prevented).toEqual(["Enter:true", " :true"]);
  });

  // The ask: a "Keep it" button beside the armed confirm backs out through the
  // hook, since a press that moves no focus (Safari's, a tap's) never blurs it.
  it("returns cancel(), which a Keep it button calls to disarm, leaving focus where it is", () => {
    const page = globalThis as unknown as Window;
    const host = page.document.createElement("div");
    page.document.body.append(host);
    const root = createRoot(host as unknown as Parameters<typeof createRoot>[0]);
    const clock = testClock();
    const confirmed: number[] = [];
    function KeepIt() {
      const confirm = useTwoStepConfirm(COPY, { onConfirm: () => confirmed.push(clock.now()), clock });
      return (
        <>
          <Button kind="danger--tertiary" id="confirm" {...confirm.buttonProps} />
          <Button kind="ghost" id="keep" onClick={confirm.cancel}>
            Keep it
          </Button>
          <span className="cds--visually-hidden" {...confirm.statusProps} />
        </>
      );
    }
    act(() => root.render(<KeepIt />));
    const button = (id: string) => host.querySelector(`#${id}`) as InstanceType<Window["HTMLButtonElement"]>;
    act(() => {
      button("confirm").focus();
      button("confirm").click();
    });
    expect(button("confirm").textContent).toBe("Confirm delete");
    // A click dispatched on Keep it moves no focus, as Safari's and a tap's do not.
    act(() => button("keep").click());
    expect(button("confirm").textContent).toBe("Delete invoice");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("");
    expect(page.document.activeElement).toBe(button("confirm"));
    // Disarmed: the next press arms again, it does not confirm.
    clock.advance(TWO_STEP_GUARD_MS);
    act(() => button("confirm").click());
    expect(confirmed).toEqual([]);
    expect(button("confirm").textContent).toBe("Confirm delete");
    act(() => root.unmount());
    host.remove();
  });

  it("refuses blank copy", () => {
    for (const field of ["label", "confirmLabel", "armedStatus"] as const) {
      expect(() => renderToStaticMarkup(<Probe copy={{ ...COPY, [field]: " " }} />)).toThrow(DesignSystemRefusal);
    }
  });
});
