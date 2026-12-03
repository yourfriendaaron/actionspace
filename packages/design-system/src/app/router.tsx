/**
 * A small History-API router: no router dependency, because an app needs only
 * path patterns with `:params`, `navigate`, back and forward, and same-origin
 * link interception.
 *
 * - `matchPath` and `matchRoute` are pure, so the matching is unit-tested
 *   without a browser. A trailing slash matches as if absent; a parameter is
 *   one non-empty, percent-decoded segment.
 * - Every same-origin `<a href>` in the page navigates in place, Carbon's links
 *   included, so screens write plain links. A modified click, a `target`, a
 *   `download`, another origin, an SVG link and a link to a path the server
 *   answers itself (`/auth/...`, `/v1/...`, `/assets/...`) are left to the
 *   browser.
 * - A route's `prefetch` runs when a pointer moves over, or focus reaches, a
 *   link the router would navigate to it in place, so its screen's keyed
 *   reads (`prefetchResource`) start before the click.
 * - After a navigation (not the page load), focus moves to the page's main region and the window
 *   scrolls to the top, so a keyboard or screen-reader user lands on the new
 *   page rather than on the link they left.
 * - Under `RouteTransitions` (opt-in), a navigation is a React transition:
 *   the provider holds the location shown and moves it to the browser's
 *   inside `startTransition`, adding `ROUTE_TRANSITION_TYPE` when the path
 *   changes (not the query alone), and `Router` wraps the matched screen in
 *   a `<ViewTransition>` that animates for that type only, which
 *   `styles.scss` times. Back and Forward move the same way. Without it, the
 *   location is read synchronously and nothing animates.
 */
import {
  ViewTransition,
  addTransitionType,
  createContext,
  startTransition,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { NAVIGATE_EVENT } from "../navigate-event.js";
import { guardFocusAcrossViewTransitions, type GuardedDocument } from "../live/focus-guard.js";
import { anchorOf, page, pageWindow, type ClickRoot, type LinkClick } from "./page.js";

/** The decoded parameters of a match. */
export type RouteParams = Record<string, string>;

/**
 * What the router reads of a route. An app's own route entry extends it with
 * its own fields (its navigation tab, its group), and the router hands that
 * entry back unchanged.
 */
export interface RouteDefinition {
  /** A path pattern: literal segments and `:name` parameters, such as `/invoices/:invoiceId`. */
  path: string;
  /** The page's name in the browser tab, as the reader would say it. */
  title: string;
  /** The screen for this path, given its decoded parameters. */
  render: (params: RouteParams) => ReactNode;
  /**
   * Starts the screen's reads ahead of it, given the same parameters and the
   * link's pathname and query (`search`, as `useLocation` gives it once the
   * link is followed): `Router` calls it when a pointer moves over, or focus
   * reaches, a link that would navigate here in place. It calls
   * `prefetchResource` with the keys and loaders the screen's `useResource`
   * calls take, a screen whose ask reads the query reading it from `location`.
   */
  prefetch?: (params: RouteParams, location: RouterLocation) => void;
}

/** Split a pathname into its segments, ignoring a trailing slash. */
function segments(pathname: string): string[] {
  const trimmed = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return trimmed.split("/").slice(1);
}

/** The parameters `pattern` binds in `pathname`, or `null` when it does not match. */
export function matchPath(pattern: string, pathname: string): RouteParams | null {
  const want = segments(pattern);
  const got = segments(pathname);
  if (want.length !== got.length) return null;
  const params: RouteParams = {};
  for (const [index, part] of want.entries()) {
    const value = got[index];
    if (value === undefined) return null;
    if (part.startsWith(":")) {
      if (value === "") return null;
      let decoded: string;
      try {
        decoded = decodeURIComponent(value);
      } catch {
        // A malformed escape names no resource: the path does not match.
        return null;
      }
      params[part.slice(1)] = decoded;
    } else if (part !== value) {
      return null;
    }
  }
  return params;
}

/** The first route whose pattern matches, with its parameters. */
export function matchRoute<R extends RouteDefinition>(
  routes: readonly R[],
  pathname: string,
): { route: R; params: RouteParams } | null {
  for (const route of routes) {
    const params = matchPath(route.path, pathname);
    if (params !== null) return { route, params };
  }
  return null;
}


/** The current pathname and query, as the router reads them. */
export interface RouterLocation {
  pathname: string;
  search: string;
}

/** Go to a same-origin path (with its query and hash) without reloading. */
export function navigate(path: string, options: { replace?: boolean } = {}): void {
  const window = page();
  if (options.replace === true) window.history.replaceState(null, "", path);
  else window.history.pushState(null, "", path);
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  const window = page();
  window.addEventListener("popstate", onChange);
  window.addEventListener(NAVIGATE_EVENT, onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(NAVIGATE_EVENT, onChange);
  };
}

/** One string per location, so `useSyncExternalStore` sees a stable snapshot. */
function snapshot(): string {
  const { location } = page();
  return `${location.pathname}${location.search}`;
}

function serverSnapshot(): string {
  return "/";
}

function subscribeNothing(): () => void {
  return () => undefined;
}

function pathOf(location: string): string {
  const queryAt = location.indexOf("?");
  return queryAt === -1 ? location : location.slice(0, queryAt);
}

/** The type a navigation that changes the path adds to its transition, and the View Transition Class it gives the screen; `styles.scss` times it. */
export const ROUTE_TRANSITION_TYPE = "as-ds-route-change";

/** The view-transition name of the screen `Router` renders under `RouteTransitions`. */
const ROUTE_VIEW_TRANSITION_NAME = "as-ds-route";

/** The location `RouteTransitions` shows; `null` outside one. */
const ShownLocationContext = createContext<string | null>(null);

/**
 * The path the screen was last shown at, held by `RouteTransitions` rather
 * than by `Router`: a shell that re-keys the screen on a path change (a
 * second tab row appearing) remounts its `Router`, which would otherwise take
 * the new path for the page load's. `undefined` until the first screen shows.
 */
const ScreenPathContext = createContext<{ current: string | undefined } | null>(null);

export interface RouteTransitionsProps {
  children?: ReactNode;
}

/**
 * Runs every navigation below it as a React transition: it holds the location
 * shown, which `useLocation` and `Router` read, and moves it to the
 * browser's inside `startTransition`, with `ROUTE_TRANSITION_TYPE` added when
 * the path changes. Back and Forward move in the task after their
 * `popstate`: React finishes a transition begun inside one at once, with no
 * animation, to keep the browser's scroll restoration, and the router has
 * none to keep, since it scrolls to the top on every path change. It calls
 * `guardFocusAcrossViewTransitions` on the page's document, so a key pressed
 * in the frame before a transition's update keeps the focus it moved.
 */
export function RouteTransitions(props: RouteTransitionsProps): ReactNode {
  const [shown, setShown] = useState(() => (pageWindow() === undefined ? serverSnapshot() : snapshot()));
  // The location last moved to, so a path change is told from a query change without reading state.
  const asked = useRef(shown);
  // One holder for the provider's life, outliving any screen below it.
  const [screenPath] = useState<{ current: string | undefined }>(() => ({ current: undefined }));

  useEffect(() => {
    const move = (): void => {
      const next = snapshot();
      const previous = asked.current;
      if (next === previous) return;
      asked.current = next;
      startTransition(() => {
        if (pathOf(next) !== pathOf(previous)) addTransitionType(ROUTE_TRANSITION_TYPE);
        setShown(next);
      });
    };
    let pending: ReturnType<typeof setTimeout> | undefined;
    const afterPopstate = (): void => {
      clearTimeout(pending);
      pending = setTimeout(move, 0);
    };
    const window = page();
    // Before the first navigation's transition: a key pressed in the frame before its update keeps the focus it moved.
    guardFocusAcrossViewTransitions(window.document as unknown as GuardedDocument);
    window.addEventListener("popstate", afterPopstate);
    window.addEventListener(NAVIGATE_EVENT, move);
    // A navigation between the first render and this effect.
    move();
    return () => {
      clearTimeout(pending);
      window.removeEventListener("popstate", afterPopstate);
      window.removeEventListener(NAVIGATE_EVENT, move);
    };
  }, []);

  return (
    <ScreenPathContext.Provider value={screenPath}>
      <ShownLocationContext.Provider value={shown}>{props.children}</ShownLocationContext.Provider>
    </ScreenPathContext.Provider>
  );
}

/**
 * The current location; re-renders on every navigation, back and forward
 * included. Under `RouteTransitions` it is the location shown, which moves
 * with the screen.
 */
export function useLocation(): RouterLocation {
  const shown = useContext(ShownLocationContext);
  const browser = useSyncExternalStore(shown === null ? subscribe : subscribeNothing, snapshot, serverSnapshot);
  const current = shown ?? browser;
  const queryAt = current.indexOf("?");
  return queryAt === -1
    ? { pathname: current, search: "" }
    : { pathname: current.slice(0, queryAt), search: current.slice(queryAt) };
}

/** The paths the server answers itself (the sign-in kit, the REST surface, the built assets): a link there loads natively. */
const SERVER_PATHS = ["/auth", "/v1", "/assets"] as const;

function serverPath(pathname: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname).toLowerCase();
  } catch {
    return true;
  }
  return SERVER_PATHS.some((prefix) => decoded === prefix || decoded.startsWith(`${prefix}/`));
}

/**
 * The same-origin path a click on an anchor should navigate to in place, or
 * `null`. A link to another place in the document being shown (the same
 * pathname and search, so only the hash differs) is the browser's own: it
 * scrolls to the fragment and moves focus there, which "Skip to main content"
 * depends on. A link to a path the server answers itself, an SVG link (its
 * `href` is no string) and a link with a `download` or another `target` load
 * natively. `current` is the location being shown; the browser's by default.
 */
export function interceptedPath(
  event: LinkClick,
  origin: string,
  current: { pathname: string; search: string } | undefined = pageWindow()?.location,
): string | null {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const url = routedUrl(event.target, origin);
  if (url === null) return null;
  if (url.hash !== "" && current !== undefined && url.pathname === current.pathname && url.search === current.search) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The URL of the anchor `target` sits in when a plain click on it would navigate in place, else `null`. */
function routedUrl(target: unknown, origin: string): URL | null {
  const anchor = anchorOf(target);
  if (anchor === null || !anchor.hasAttribute("href") || typeof anchor.href !== "string") return null;
  if (anchor.hasAttribute("download")) return null;
  const opens = anchor.getAttribute("target");
  if (opens !== null && opens !== "" && opens !== "_self") return null;
  const url = new URL(anchor.href, origin);
  if (url.origin !== origin || serverPath(url.pathname)) return null;
  return url;
}

/** The document as the router's prefetch reads it: a pointer entering, or focus reaching, an element. */
interface PrefetchRoot {
  addEventListener(type: "pointerover" | "focusin", listener: (event: { readonly target: unknown }) => void): void;
  removeEventListener(type: "pointerover" | "focusin", listener: (event: { readonly target: unknown }) => void): void;
}

/** Route every same-origin link click in `root` through `navigate`; returns the uninstall. */
export function interceptLinks(root: ClickRoot): () => void {
  const onClick = (event: LinkClick & { preventDefault(): void }): void => {
    const path = interceptedPath(event, page().location.origin);
    if (path === null) return;
    event.preventDefault();
    navigate(path);
  };
  root.addEventListener("click", onClick);
  return () => {
    root.removeEventListener("click", onClick);
  };
}

/** The id of the main region the router moves focus to after a navigation. */
export const MAIN_CONTENT_ID = "main-content";

export interface RouterProps<R extends RouteDefinition> {
  routes: readonly R[];
  /** Appended to each page's title in the browser tab. */
  productName: string;
  /** What renders when no route matches. */
  notFound: ReactNode;
}

/**
 * Renders the screen of the route matching the current location. Under
 * `RouteTransitions` the screen is wrapped in a `<ViewTransition>` that
 * animates only for `ROUTE_TRANSITION_TYPE`, as an update or, when the shell
 * re-keys the screen so one boundary leaves and another of the same name
 * enters, as a share; and the path last shown is the provider's, so a
 * re-keyed screen scrolls to the top and takes focus as a path change does.
 */
export function Router<R extends RouteDefinition>(props: RouterProps<R>): ReactNode {
  const transitions = useContext(ShownLocationContext) !== null;
  const { pathname } = useLocation();
  const match = matchRoute(props.routes, pathname);
  const title = match === null ? "Page not found" : match.route.title;

  useEffect(() => {
    page().document.title = `${title} · ${props.productName}`;
  }, [title, props.productName]);

  // A pointer over, or focus on, a link that would navigate in place starts its route's reads. The routes are
  // read through an effect event, so an inline routes array attaches the listeners once rather than on every render.
  const routeFor = useEffectEvent((pathname: string) => matchRoute(props.routes, pathname));
  const prefetches = props.routes.some((route) => route.prefetch !== undefined);
  useEffect(() => {
    if (!prefetches) return undefined;
    const window = page();
    const root = window.document as unknown as PrefetchRoot;
    const ahead = (event: { readonly target: unknown }): void => {
      const url = routedUrl(event.target, window.location.origin);
      if (url === null) return;
      const found = routeFor(url.pathname);
      found?.route.prefetch?.(found.params, { pathname: url.pathname, search: url.search });
    };
    root.addEventListener("pointerover", ahead);
    root.addEventListener("focusin", ahead);
    return () => {
      root.removeEventListener("pointerover", ahead);
      root.removeEventListener("focusin", ahead);
    };
  }, [prefetches]);

  // The page load shows its first path: focus stays where the browser put it. Only a change of the path shown
  // moves it, so StrictMode's replayed effect, which sees the same path, moves nothing. Under RouteTransitions
  // the last path lives in the provider, so a screen the shell re-keys still sees the path it came from.
  const own = useRef<string | undefined>(undefined);
  const held = useContext(ScreenPathContext);
  const shown = held ?? own;
  useEffect(() => {
    const previous = shown.current;
    shown.current = pathname;
    if (previous === undefined || previous === pathname) return;
    const window = page();
    window.scrollTo(0, 0);
    window.document.getElementById(MAIN_CONTENT_ID)?.focus({ preventScroll: true });
  }, [pathname, shown]);

  const screen = match === null ? props.notFound : match.route.render(match.params);
  if (!transitions) return screen;
  return (
    <ViewTransition
      name={ROUTE_VIEW_TRANSITION_NAME}
      default="none"
      update={{ [ROUTE_TRANSITION_TYPE]: ROUTE_TRANSITION_TYPE, default: "none" }}
      share={{ [ROUTE_TRANSITION_TYPE]: ROUTE_TRANSITION_TYPE, default: "none" }}
    >
      {screen}
    </ViewTransition>
  );
}
