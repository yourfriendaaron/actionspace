/**
 * The members of the page the app runtime reads and drives, typed by shape
 * as the package's other browser code is (`overlay.ts`, `live/focus-guard.ts`):
 * the browser's `window`, `document`, a click and an element have them, and
 * the package's node tests typecheck without the DOM lib.
 */

/** A listener the runtime adds to the page. */
type Listener<E> = (event: E) => void;

/** The parts of `location` the runtime reads and drives. */
export interface PageLocation {
  readonly pathname: string;
  readonly search: string;
  readonly origin: string;
  assign(url: string): void;
  reload(): void;
}

/** What `matchMedia` answers. */
export interface PageMediaQuery {
  readonly matches: boolean;
  addEventListener(type: "change", listener: Listener<unknown>): void;
  removeEventListener(type: "change", listener: Listener<unknown>): void;
}

/** A click, as an anchor's same-origin check reads it. */
export interface LinkClick {
  readonly defaultPrevented: boolean;
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly target: unknown;
}

/** A document a click listener is added to: `document`. */
export interface ClickRoot {
  addEventListener(type: "click", listener: Listener<LinkClick & { preventDefault(): void }>): void;
  removeEventListener(type: "click", listener: Listener<LinkClick & { preventDefault(): void }>): void;
}

/** The element the router focuses after a navigation. */
export interface Focusable {
  focus(options?: { preventScroll?: boolean }): void;
}

/** The parts of `document` the runtime reads and drives. */
export interface PageDocument extends ClickRoot {
  title: string;
  getElementById(id: string): Focusable | null;
}

/** The parts of `window` the runtime reads and drives. */
export interface PageWindow {
  readonly location: PageLocation;
  readonly history: {
    pushState(data: unknown, unused: string, url: string): void;
    replaceState(data: unknown, unused: string, url: string): void;
  };
  readonly document: PageDocument;
  addEventListener(type: string, listener: Listener<unknown>): void;
  removeEventListener(type: string, listener: Listener<unknown>): void;
  dispatchEvent(event: Event): boolean;
  scrollTo(x: number, y: number): void;
  matchMedia?: (query: string) => PageMediaQuery;
}

/** The page's window; `undefined` on the server. */
export function pageWindow(): PageWindow | undefined {
  return (globalThis as unknown as { window?: PageWindow }).window;
}

/** The page's window, where only a page calls: a navigation, a click, an effect. */
export function page(): PageWindow {
  const found = pageWindow();
  if (found === undefined) throw new Error("The app runtime needs a page: no window here.");
  return found;
}

/** An anchor, as the click check reads it. */
interface Anchor {
  /** A string on an HTML anchor; an SVG anchor's is an `SVGAnimatedString`. */
  readonly href: unknown;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
}

/** The anchor a click's target sits in, or `null` when the target is no element or sits in none. */
export function anchorOf(target: unknown): Anchor | null {
  const element = (globalThis as unknown as { Element?: abstract new () => unknown }).Element;
  if (element === undefined || !(target instanceof element)) return null;
  return (target as { closest(selector: "a"): Anchor | null }).closest("a");
}
