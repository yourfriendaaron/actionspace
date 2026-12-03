// @vitest-environment happy-dom
/**
 * The six states (`DSN-09`) and the version conflict (`DSN-15`): the copy
 * each must say and what each refuses to render without. Both rules specify
 * copy, so the assertions are about sentences. Loading holds its indicator
 * for its first 200 ms, so its sentence is read once that wait has run, on
 * fake timers (`WF-35`).
 */

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";
import {
  SCREEN_STATES,
  ScreenState,
  type ScreenStateDescriptor,
  type ScreenStateProps,
} from "../src/states.js";
import { DesignSystemRefusal } from "../src/refusals.js";
import { errorCodes, errorSentences, sentenceForCode, stateForCode } from "../src/error-codes.js";

/** A realistic id: the shape `AUD-07` threads and `ERR-02` returns. */
const CORRELATION_ID = "cor_01HQX9K3M2N4P5R6S7T8V9W0X1";

/** Every state takes `onReread`; only the conflict state uses it. */
const render = (state: ScreenStateDescriptor): string =>
  renderToStaticMarkup(<ScreenState state={state} onReread={() => {}} />);

/** Tags out and spaces collapsed: what the reader actually reads. */
const readable = (markup: string): string =>
  markup
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** The markup with the tags taken out, which is what the reader actually reads. */
const text = (state: ScreenStateDescriptor): string => readable(render(state));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
type Element = ReturnType<typeof page.document.createElement>;

const mounted: { root: Root; container: Element }[] = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
  vi.useRealTimers();
});

/** Mounts `element` in the page on fake timers; `rerender` swaps what it shows. */
function mount(element: ReactNode): { container: Element; rerender: (next: ReactNode) => void } {
  vi.useFakeTimers();
  const container = page.document.createElement("div");
  page.document.body.append(container);
  const root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  mounted.push({ root, container });
  act(() => {
    root.render(element);
  });
  return {
    container,
    rerender: (next) => {
      act(() => {
        root.render(next);
      });
    },
  };
}

/** Lets `ms` of the fake clock run, committing what it shows. */
function wait(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

/** The markup a state shows once any loading hold has run. */
function shown(state: ScreenStateDescriptor): string {
  const { container } = mount(<ScreenState state={state} onReread={() => {}} />);
  wait(200);
  return container.innerHTML;
}

const EMPTY: ScreenStateDescriptor = {
  kind: "empty",
  of: "widgets",
  firstStep: "Select Create to add the first widget.",
};

/** One valid descriptor per kind, so every loop below covers all seven. */
const VALID: Record<string, ScreenStateDescriptor> = {
  loading: { kind: "loading" },
  empty: EMPTY,
  denied: { kind: "denied" },
  error: { kind: "error", correlationId: CORRELATION_ID },
  frozen: { kind: "frozen" },
  overLimit: { kind: "overLimit", retryAfterSeconds: 45 },
  conflict: { kind: "conflict" },
};


describe("the six DSN-09 names and DSN-15's conflict, and no fewer", () => {
  it("is exactly loading, empty, error, permission-denied, frozen, over the limit and conflict", () => {
    expect([...SCREEN_STATES].sort()).toEqual(
      ["conflict", "denied", "empty", "error", "frozen", "loading", "overLimit"].sort(),
    );
  });

  it("renders every one of them, and each one says something different", () => {
    // Distinct copy per state, or a copy assertion could pass on the wrong screen.
    const sentences = SCREEN_STATES.map((kind) => readable(shown(VALID[kind] as ScreenStateDescriptor)));
    for (const sentence of sentences) expect(sentence.length).toBeGreaterThan(0);
    expect(new Set(sentences).size).toBe(SCREEN_STATES.length);
  });

  it("tags the rendering with its kind, so one shared rendering can still be styled seven ways", () => {
    for (const kind of SCREEN_STATES) {
      expect(render(VALID[kind] as ScreenStateDescriptor)).toContain(`data-state="${kind}"`);
    }
  });
});


describe("the empty state says what would be here AND how to create the first one", () => {
  it("names what would be here, in the reader's noun", () => {
    expect(text(EMPTY)).toContain("widgets");
  });

  it("gives the first step, which is the half that usually goes missing", () => {
    expect(text(EMPTY)).toContain("Select Create to add the first widget.");
  });

  it("does not leave the reader at 'nothing here'", () => {
    const rendered = text(EMPTY);
    expect(rendered.indexOf("No widgets yet.")).toBeGreaterThan(-1);
    expect(rendered.length).toBeGreaterThan("No widgets yet.".length + 20);
  });
});

describe("the error state shows the correlation id, DSN-07's way", () => {
  const rendered = render({ kind: "error", correlationId: CORRELATION_ID });

  it("shows it ELIDED in the middle — asserted as the absence of the whole value", () => {
    // Rendering both forms would pass a presence check and break DSN-07. The
    // copy button's `data-cf-value` holds the whole value, read by no one.
    expect(rendered.replace(/ data-cf-value="[^"]*"/g, "")).not.toContain(CORRELATION_ID);
    expect(rendered).toContain(`data-cf-value="${CORRELATION_ID}"`);
    expect(rendered).toContain("cor_01HQX9");
    expect(rendered).toContain("S7T8V9W0X1");
    expect(rendered).toContain("…");
  });

  it("pairs the elision with a way to get the whole value", () => {
    // An elided id with no copy affordance is a diagnostic surface that cannot
    // be used to diagnose. DSN-07 requires the pair.
    expect(rendered).toContain('data-cf="diagnostic-copy"');
    expect(rendered).toContain("Copy correlation id");
    expect(rendered).toContain("aria-labelledby=");
  });

  it("keeps the id out of every readable attribute too", () => {
    // DSN-07 covers what a screen reader reads, not only what the eye sees.
    for (const attribute of ["title", "aria-label", "alt", "placeholder"]) {
      const values = [...rendered.matchAll(new RegExp(`${attribute}="([^"]*)"`, "g"))].map(
        (m) => m[1],
      );
      for (const value of values) expect(value).not.toContain(CORRELATION_ID);
    }
  });

  it("tells the reader why the id is on the screen", () => {
    expect(text({ kind: "error", correlationId: CORRELATION_ID })).toContain("Quote this id");
  });

  it("says inside the notice that there is nothing to quote when no id was minted", () => {
    // `null` claims no id was ever minted (`ERR-02` mints on the server).
    const none = render({ kind: "error", correlationId: null });
    expect(none).toContain("no id to quote");
    expect(none).not.toContain("Quote this id");
    expect(none).not.toContain('data-cf="diagnostic-identifier"');
  });

  it("MUTATION CONTROL: a real id still renders as one, so the branch above is not the only path", () => {
    const real = render({ kind: "error", correlationId: CORRELATION_ID });
    expect(real).toContain("Quote this id");
    expect(real).toContain('data-cf="diagnostic-identifier"');
    expect(real).not.toContain("no id to quote");
  });

  it("is the only state that renders one", () => {
    for (const kind of SCREEN_STATES) {
      if (kind === "error") continue;
      expect(render(VALID[kind] as ScreenStateDescriptor)).not.toContain('data-cf="diagnostic-identifier"');
    }
  });
});

describe("a notice's title outranks the sentence under it", () => {
  // Inside `InlineNotification` the sentence inherited 16px under a 14px title, so it read louder than the title.
  it("sets the sentence at Carbon's subtitle size, the title's size, so the bold title leads", () => {
    for (const state of [VALID.error, VALID.frozen] as ScreenStateDescriptor[]) {
      expect(render({ ...state, detail: "The change could not be saved." })).toMatch(
        /<p data-cf="screen-state-detail" class="cds--type-body-compact-01">The change could not be saved\.<\/p>/,
      );
    }
  });
});

describe("the frozen state says paused, and says retrying will not help", () => {
  const rendered = text({ kind: "frozen" });

  it("says the operation is paused", () => {
    expect(rendered.toLowerCase()).toContain("paused");
  });

  it("says retrying will not help, which is the half that saves the retry loop", () => {
    expect(rendered).toContain("retrying will not help");
  });

  it("says it will be lifted, because a freeze is somebody's deliberate act", () => {
    // DSN-09: a freeze is deliberate and will be lifted.
    expect(rendered.toLowerCase()).toContain("lift");
  });
});

describe("the over-limit state says WHEN to retry, from the Retry-After", () => {
  it("reads the number out of the descriptor rather than inventing one", () => {
    expect(text({ kind: "overLimit", retryAfterSeconds: 45 })).toContain("45 seconds");
    expect(text({ kind: "overLimit", retryAfterSeconds: 30 })).toContain("30 seconds");
  });

  it("says a minute the way a person says it, past sixty seconds", () => {
    expect(text({ kind: "overLimit", retryAfterSeconds: 60 })).toContain("1 minute");
    expect(text({ kind: "overLimit", retryAfterSeconds: 300 })).toContain("5 minutes");
  });

  it("rounds UP, so the reader is never sent back before the limit clears", () => {
    expect(text({ kind: "overLimit", retryAfterSeconds: 90 })).toContain("2 minutes");
    expect(text({ kind: "overLimit", retryAfterSeconds: 61 })).toContain("2 minutes");
  });

  it("reads in hours once the wait is over an hour, still rounding up", () => {
    expect(text({ kind: "overLimit", retryAfterSeconds: 3600 })).toContain("try again in 60 minutes");
    expect(text({ kind: "overLimit", retryAfterSeconds: 3601 })).toContain("try again in 2 hours");
    expect(text({ kind: "overLimit", retryAfterSeconds: 10_800 })).toContain("try again in 3 hours");
    expect(text({ kind: "overLimit", retryAfterSeconds: 9000 })).toContain("try again in 3 hours");
    expect(text({ kind: "overLimit", retryAfterSeconds: 10_800 })).not.toContain("minutes");
  });

  it("does not say singulars in the plural", () => {
    expect(text({ kind: "overLimit", retryAfterSeconds: 1 })).toContain("1 second");
    expect(text({ kind: "overLimit", retryAfterSeconds: 1 })).not.toContain("1 seconds");
  });

  it("says 'a moment' rather than 'in 0 seconds' when the limiter says now", () => {
    expect(text({ kind: "overLimit", retryAfterSeconds: 0 })).toContain("a moment");
    expect(text({ kind: "overLimit", retryAfterSeconds: 0 })).not.toContain("0 second");
  });

  it("says it clears on its own", () => {
    expect(text({ kind: "overLimit", retryAfterSeconds: 45 })).toContain("clears on its own");
  });
});

describe("neither frozen, over-limit nor a conflict reads as the caller's mistake", () => {
  // DSN-09: neither state is the caller's mistake; blame vocabulary is the proxy.
  const BLAME = ["you did", "your mistake", "invalid", "not allowed", "wrong", "failed"];

  for (const kind of ["frozen", "overLimit", "conflict"] as const) {
    it(`${kind} uses none of the blaming vocabulary`, () => {
      const rendered = text(VALID[kind] as ScreenStateDescriptor).toLowerCase();
      for (const word of BLAME) expect(rendered).not.toContain(word);
    });
  }

  it("does not paint either of them in error red", () => {
    // Carbon's notification `kind` picks colour and icon; error red or warning
    // yellow would read as the reader's fault.
    for (const kind of ["frozen", "overLimit", "conflict"] as const) {
      const rendered = render(VALID[kind] as ScreenStateDescriptor);
      expect(rendered).toContain("cds--inline-notification--info");
      expect(rendered).not.toContain("cds--inline-notification--error");
      expect(rendered).not.toContain("cds--inline-notification--warning");
    }
  });

  it("does paint a real error in error red, so the check above is not blanket", () => {
    for (const kind of ["denied", "error"] as const) {
      const rendered = render(VALID[kind] as ScreenStateDescriptor);
      expect(rendered).toContain("cds--inline-notification--error");
      expect(rendered).not.toContain("cds--inline-notification--info");
    }
  });
});


describe("what a screen reader is told, and when", () => {
  it("announces loading in a live region, which is Carbon's and is assertive", () => {
    // `InlineLoading` carries `aria-live="assertive"` and takes no override.
    const rendered = shown({ kind: "loading" });
    expect(rendered).toContain('aria-live="assertive"');
    expect(rendered).toContain("cds--inline-loading");
  });

  // Catches the loading flash: an indicator drawn at once, or still drawn for a load that settled inside 200 ms.
  it("holds loading's indicator for its first 200 ms, its container already there, so a quick load never shows it", () => {
    const { container, rerender } = mount(<ScreenState state={{ kind: "loading" }} />);
    const holding = container.querySelector('[data-cf="screen-state"][data-state="loading"]');
    expect(holding).not.toBeNull();
    expect(holding?.innerHTML).toBe("");
    wait(199);
    expect(container.querySelector(".cds--inline-loading")).toBeNull();
    rerender(<ScreenState state={EMPTY} />);
    wait(1000);
    expect(container.querySelector(".cds--inline-loading")).toBeNull();
    expect(container.querySelector('[data-state="empty"]')).not.toBeNull();
  });

  // Catches a hold that never lets go: a slow load that shows nothing, or shows it without its live region or the caller's words.
  it("shows the indicator once 200 ms have run, with its live region and description", () => {
    const { container } = mount(<ScreenState state={{ kind: "loading", detail: "Loading drafts" }} />);
    wait(200);
    const indicator = container.querySelector('[data-cf="screen-state"][data-state="loading"] .cds--inline-loading');
    expect(indicator?.getAttribute("aria-live")).toBe("assertive");
    expect(indicator?.textContent).toContain("Loading drafts");
  });

  // Catches a capture that waits out the stylesheet's hold and still finds no indicator: the hold's end shows it.
  it("shows the indicator when the stylesheet's hold ends, and on no other animation's end", () => {
    const { container } = mount(<ScreenState state={{ kind: "loading" }} />);
    const holding = container.querySelector('[data-cf="screen-state"][data-state="loading"]');
    const end = (animationName: string): void => {
      act(() => {
        holding?.dispatchEvent(new page.AnimationEvent("animationend", { animationName, bubbles: true }));
      });
    };
    end("cds--rotate");
    expect(container.querySelector(".cds--inline-loading")).toBeNull();
    end("as-ds-screen-state-hold");
    expect(container.querySelector(".cds--inline-loading")?.textContent).toContain("Loading…");
  });

  it("announces the five failures, because the reader may not have acted", () => {
    // A background refresh that comes back rate-limited must not be silent.
    for (const kind of ["denied", "error", "frozen", "overLimit", "conflict"] as const) {
      expect(render(VALID[kind] as ScreenStateDescriptor)).toContain('role="alert"');
    }
  });

  it("does not raise its voice to say nothing happened", () => {
    expect(render(EMPTY)).not.toContain("role=");
  });

  it("guesses no heading level, in any state", () => {
    // A package cannot know its document outline.
    for (const kind of SCREEN_STATES) {
      expect(render(VALID[kind] as ScreenStateDescriptor)).not.toMatch(/<h[1-6]/);
    }
  });
});


/**
 * Never called: the `@ts-expect-error` directives are the assertions, evaluated
 * by `tsconfig.test.json`. Widening the union makes a directive unused and tsc fails.
 */
function compileTimeRefusals(): void {
  // @ts-expect-error DSN-09 requires the correlation id, so the type does too
  render({ kind: "error" });
  // @ts-expect-error and it is an id, not a number someone had to hand
  render({ kind: "error", correlationId: 12 });
  // @ts-expect-error an over-limit state that cannot say when to retry is the undesigned one
  render({ kind: "overLimit" });
  // @ts-expect-error the empty state's two halves are both the rule
  render({ kind: "empty", of: "drafts" });
  // @ts-expect-error including the other half
  render({ kind: "empty", firstStep: "Reply to a message." });
  // @ts-expect-error the set is closed; an eighth state is a design decision, not a string
  render({ kind: "offline" });
  // @ts-expect-error a state that carries a field its rule does not name has the wrong rule
  render({ kind: "frozen", retryAfterSeconds: 30 });
}

describe("refusing a state that cannot say what its rule requires", () => {
  describe("at compile time", () => {
    it("holds its assertions in code the type checker reads and the runner never runs", () => {
      expect(compileTimeRefusals).toBeInstanceOf(Function);
      expect(compileTimeRefusals.length).toBe(0);
    });

    it("accepts every valid state, so the rejections above are not blanket", () => {
      // A union of `never` would satisfy every directive above and be useless.
      for (const kind of SCREEN_STATES) {
        expect(() => render(VALID[kind] as ScreenStateDescriptor)).not.toThrow();
      }
    });
  });

  describe("at runtime, where the descriptor came out of a JSON envelope", () => {
    const smuggle = (state: unknown): (() => string) => () =>
      render(state as ScreenStateDescriptor);

    it("refuses an error state with no correlation id", () => {
      expect(smuggle({ kind: "error" })).toThrow(DesignSystemRefusal);
      expect(smuggle({ kind: "error", correlationId: "" })).toThrow(DesignSystemRefusal);
      expect(smuggle({ kind: "error", correlationId: "   " })).toThrow(DesignSystemRefusal);
    });

    it("admits null, and ONLY null, as the claim that no id was ever minted", () => {
      // "" is refused, null is not; undefined is a property missing from JSON (DSN-09).
      expect(smuggle({ kind: "error", correlationId: null })).not.toThrow();
      expect(smuggle({ kind: "error", correlationId: undefined })).toThrow(DesignSystemRefusal);
    });

    it("refuses an over-limit state with no usable retry-after", () => {
      for (const bad of [undefined, null, "45", Number.NaN, Infinity, -1]) {
        expect(smuggle({ kind: "overLimit", retryAfterSeconds: bad })).toThrow(
          DesignSystemRefusal,
        );
      }
      // Zero is legal — the limiter saying "now" — and must NOT be refused.
      expect(smuggle({ kind: "overLimit", retryAfterSeconds: 0 })).not.toThrow();
    });

    it("refuses an empty state missing either half of its sentence", () => {
      expect(smuggle({ kind: "empty", of: "widgets" })).toThrow(DesignSystemRefusal);
      expect(smuggle({ kind: "empty", firstStep: "Select Create." })).toThrow(DesignSystemRefusal);
      expect(smuggle({ kind: "empty", of: " ", firstStep: "Select Create." })).toThrow(
        DesignSystemRefusal,
      );
    });

    it("refuses a present detail that is blank, which would render as an empty line", () => {
      // The loading description and the detail paragraph are both the state's
      // own copy; a blank one reads as a rendering failure. Omitting it is designed.
      for (const bad of ["", " ", "\t\n"]) {
        expect(smuggle({ kind: "denied", detail: bad })).toThrow(DesignSystemRefusal);
        expect(smuggle({ kind: "loading", detail: bad })).toThrow(DesignSystemRefusal);
      }
      expect(smuggle({ kind: "denied" })).not.toThrow();
      expect(smuggle({ kind: "denied", detail: "Ask the ledger owner." })).not.toThrow();
    });


    it("refuses an eighth state rather than rendering an empty box", () => {
      // Falling through would render an empty bordered box.
      for (const bad of ["offline", "", "Loading", undefined, null, 7]) {
        expect(smuggle({ kind: bad })).toThrow(DesignSystemRefusal);
      }
      expect(smuggle(undefined)).toThrow(DesignSystemRefusal);
    });

    it("refuses the escape hatches, like every other component here", () => {
      const smuggled = {
        state: { kind: "loading" },
        style: { marginTop: 13 },
      } as unknown as ScreenStateProps;
      expect(() => renderToStaticMarkup(<ScreenState {...smuggled} />)).toThrow(
        DesignSystemRefusal,
      );
    });

    it("names the state, the field, and the rule that wanted it", () => {
      let message = "";
      try {
        smuggle({ kind: "error" })();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('kind: "error"');
      expect(message).toContain("correlationId");
      expect(message).toContain("DSN-09");
      expect(message).toContain("thirty seconds");
    });
  });
});

describe("a sentence for the person in place of the refusal's detail (DSN-15)", () => {
  const RAW = "version_mismatch: expected etag W/\"7\" got W/\"9\" on invoices/42";

  it("renders the code's sentence and never the raw detail", () => {
    const rendered = text({ kind: "error", correlationId: CORRELATION_ID, code: "invalid_input", detail: RAW });
    expect(rendered).toContain(errorSentences.invalid_input);
    expect(rendered).not.toContain("version_mismatch");
  });

  it("renders no raw detail for a code with no sentence, either", () => {
    // `client_outdated` has no sentence; its detail is a refusal's, not the caller's.
    const rendered = text({ kind: "error", correlationId: CORRELATION_ID, code: "client_outdated", detail: RAW });
    expect(rendered).not.toContain("version_mismatch");
    expect(rendered).not.toContain("etag");
    expect(rendered).not.toContain(errorSentences.invalid_input);
  });

  it("renders the code's sentence on a state that has no copy of its own for it", () => {
    const rendered = text({ kind: "denied", code: "forbidden", detail: RAW });
    expect(rendered).toContain(errorSentences.forbidden);
    expect(rendered).not.toContain("etag");
  });

  it("renders a state's own copy alone when it already says what the code means", () => {
    const frozen = text({ kind: "frozen", code: "locked", detail: RAW });
    expect(frozen).toContain("This is paused.");
    expect(frozen).not.toContain(errorSentences.locked);
    expect(frozen).not.toContain("etag");
    const conflict = text({ kind: "conflict", code: "conflict", detail: RAW });
    expect(conflict).not.toContain("etag");
  });

  it("keeps the caller's own detail when the state carries no code", () => {
    expect(text({ kind: "denied", detail: "Ask the ledger owner." })).toContain("Ask the ledger owner.");
  });

  it("refuses a code outside the standard set", () => {
    expect(() =>
      render({ kind: "error", correlationId: CORRELATION_ID, code: "teapot" } as unknown as ScreenStateDescriptor),
    ).toThrow(DesignSystemRefusal);
  });

  it("has a sentence for every code a screen can show, none of them blank", () => {
    for (const code of errorCodes) {
      if (stateForCode(code) === null) {
        expect(sentenceForCode(code)).toBeUndefined();
        continue;
      }
      expect(sentenceForCode(code)?.trim().length ?? 0).toBeGreaterThan(0);
    }
  });
});

describe("the version conflict (DSN-15, CAP-22)", () => {
  it("offers to read the latest version and confirm again", () => {
    const rendered = text({ kind: "conflict" });
    expect(rendered).toContain("This changed while you had it open.");
    expect(rendered).toContain("confirm again");
    expect(rendered).toContain("Read the latest version");
  });

  it("renders the re-read as a button beside the notification, which takes no interactive child", () => {
    const rendered = render({ kind: "conflict" });
    expect(rendered).toMatch(/<\/div><div><button[^>]*>Read the latest version<\/button>/);
  });

  it("is the state a conflict code maps to", () => {
    expect(stateForCode("conflict")).toBe("conflict");
  });

  it("refuses to render without onReread, which would leave the reader stuck", () => {
    expect(() => renderToStaticMarkup(<ScreenState state={{ kind: "conflict" }} />)).toThrow(DesignSystemRefusal);
  });
});
