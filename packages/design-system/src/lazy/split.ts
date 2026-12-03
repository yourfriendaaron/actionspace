/**
 * `splitComponent`: a component loaded with `import()`, so an esbuild or
 * vite build puts it and what only it needs in a chunk of its own, off the
 * first load. The chunk is fetched and evaluated when the page first goes
 * idle after its `load` event, so a person opening it later never waits on
 * the network; one on the first screen starts loading as it first renders.
 *
 * Until the chunk has loaded, the component draws its placeholder; once it
 * has, every render draws the real one at once, with no suspended render and
 * no fallback to reveal, so React holds nothing back. A placeholder marks its
 * root `data-split-placeholder`; what a person did inside it carries over to
 * the real component once: focus moves to the real element of the same `id`,
 * and text typed into an input reaches the real input of the same `id` as
 * typing would, after the real component has set itself up.
 *
 * `buildAppUi` swaps the modules its split list names for the wrappers here
 * (`./date-picker.tsx`, `./calendar.tsx`); nothing else imports them, so
 * they run only in a page `buildAppUi` built.
 */
import { createElement, useEffect, useLayoutEffect, useSyncExternalStore, type ComponentType, type ReactNode } from "react";

/** The attribute a placeholder's root carries, so what was done inside it carries over to the real component. */
export const SPLIT_PLACEHOLDER = "data-split-placeholder";
const PLACEHOLDER = `[${SPLIT_PLACEHOLDER}]`;

/** An element as the carry reads it: an input has a `value`. */
interface SplitElement {
  readonly id: string;
  readonly tagName: string;
  value?: string;
  readonly defaultValue?: string;
  closest(selector: string): unknown;
  focus(): void;
  dispatchEvent(event: unknown): boolean;
}

/** The parts of `window` and `document` a split component reads. */
interface SplitPage {
  readonly window: {
    requestIdleCallback?(task: () => void): unknown;
    setTimeout(task: () => void, ms: number): number;
    clearTimeout(timer: number): void;
    addEventListener(type: "load", listener: () => void, options: { once: true }): void;
    readonly Event: new (type: string, init: { bubbles: boolean }) => unknown;
  };
  readonly document: {
    readonly readyState: string;
    readonly activeElement: SplitElement | null;
    readonly body: unknown;
    getElementById(id: string): SplitElement | null;
    querySelectorAll(selector: string): Iterable<SplitElement>;
  };
}

/** The page, where there is one. */
function splitPage(): SplitPage | undefined {
  const scope = globalThis as { window?: SplitPage["window"]; document?: SplitPage["document"] };
  return scope.window === undefined || scope.document === undefined ? undefined : { window: scope.window, document: scope.document };
}

/** Puts `value` in an empty real input as typing would: through the input's own setter, then an `input` event its listeners read. */
function retype(page: SplitPage, element: SplitElement | null, value: string): void {
  if (element === null || element.tagName !== "INPUT" || element.value !== "") return;
  // The prototype's setter, past the instance's own React tracks, so React sees the change as typing.
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element) as object, "value")?.set?.call(element, value);
  element.dispatchEvent(new page.window.Event("input", { bubbles: true }));
}

/** The page's idle callback, or the next task where the browser has none. */
function whenIdle(page: SplitPage, task: () => void): void {
  if (typeof page.window.requestIdleCallback === "function") page.window.requestIdleCallback(task);
  else page.window.setTimeout(task, 0);
}

/**
 * The loads under way, from every split component: an idle prefetch waits for
 * them, so it never shares the network with a chunk a rendered component is
 * waiting on, and prefetches run one after another.
 */
let underWay: Promise<unknown> = Promise.resolve();

/** Where a split component's load stands: not started or under way, loaded, or failed. */
type Loaded<P> = { component: ComponentType<P> } | { error: unknown } | undefined;

/**
 * The component `load` imports, drawn as `placeholder` until it has loaded.
 * It loads at most once at a time: on its first render, or when the page
 * first goes idle after its `load` event, whichever comes first. A failed
 * load throws from the render that reads it, to the nearest error boundary,
 * and is then forgotten, so the next render loads again.
 */
export function splitComponent<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
  placeholder: ComponentType<P>,
): (props: P) => ReactNode {
  let state: Loaded<P>;
  let loading: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  // What the person did in a placeholder as the load settles, carried to the real component once and then spent.
  let focusedId = "";
  let typed: { id: string; value: string }[] = [];
  const settle = (next: Loaded<P>): void => {
    const page = splitPage();
    const active = page?.document.activeElement ?? null;
    focusedId = active !== null && active.id !== "" && active.closest(PLACEHOLDER) !== null ? active.id : "";
    typed = [...(page?.document.querySelectorAll(`${PLACEHOLDER} input[id]`) ?? [])]
      .filter((input) => input.value !== input.defaultValue)
      .map((input) => ({ id: input.id, value: input.value ?? "" }));
    state = next;
    loading = undefined;
    for (const listener of listeners) listener();
  };
  const start = (): Promise<void> => {
    if (loading === undefined) {
      loading = load().then(
        (module) => settle({ component: module.default }),
        (error: unknown) => settle({ error }),
      );
      const settled = loading;
      underWay = Promise.all([underWay, settled]);
    }
    return loading;
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const read = (): Loaded<P> => state;

  const page = splitPage();
  if (page !== undefined) {
    const prefetch = (): void => {
      underWay = underWay.then(
        () =>
          new Promise<void>((done) => {
            whenIdle(page, () => {
              if (state === undefined) void start().then(done);
              else done();
            });
          }),
      );
    };
    if (page.document.readyState === "complete") prefetch();
    else page.window.addEventListener("load", prefetch, { once: true });
  }

  return function Split(props: P): ReactNode {
    const now = useSyncExternalStore(subscribe, read, read);
    const shown = now !== undefined && "component" in now;
    // Focus the swap dropped moves to the real component's element of the same id, once.
    useLayoutEffect(() => {
      const page = splitPage();
      if (!shown || focusedId === "" || page === undefined) return;
      const { document } = page;
      if (document.activeElement === document.body || document.activeElement === null) document.getElementById(focusedId)?.focus();
      focusedId = "";
    }, [shown]);
    // Text typed in the placeholder reaches the real input as typing would, once the real component's own effects have run.
    useEffect(() => {
      const page = splitPage();
      if (!shown || typed.length === 0 || page === undefined) return undefined;
      const timer = page.window.setTimeout(() => {
        const carried = typed;
        typed = [];
        for (const { id, value } of carried) retype(page, page.document.getElementById(id), value);
      }, 0);
      return () => {
        page.window.clearTimeout(timer);
      };
    }, [shown]);
    if (now !== undefined && "component" in now) return createElement(now.component, props);
    if (now !== undefined) {
      state = undefined;
      throw now.error;
    }
    void start();
    return createElement(placeholder, props);
  };
}
