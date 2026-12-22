// @vitest-environment happy-dom
/**
 * The app's client entry (`./app`): `readShellRoot` reads what the server's
 * page tells the client on its root; `mountApp` mounts the app's tree there
 * with the product name defaulted, the zone, the announcer and in-place
 * links; and the router follows `navigate`, titling each page and showing the
 * not-found page where no route matches. Every app renders in the viewer's
 * theme choice: the device's colour scheme by default, a stored Light or Dark
 * over it, the device again when storage throws, and the header's Theme
 * control changes and stores it, with `<body>` carrying the theme's class.
 * The boot data the server's page carries answers a screen's first read with
 * no request, and the read goes to the network when the page carries none,
 * when it is stale, and again after a back/forward cache restore.
 */
import { act, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "happy-dom";
import { createRoot } from "react-dom/client";
import { fixtureUiBuild } from "@yourfriendaaron/capability/testing";
import { renderShellHtml } from "@yourfriendaaron/capability/ui-shell";

import { browserApiClient } from "../src/app/api.js";
import { mountApp, readShellRoot, type MountAppOptions, type ShellRoot } from "../src/app/mount.js";
import { createLiveClient } from "../src/live/client.js";
import * as live from "../src/live/index.js";
import * as thisTab from "../src/live/resources.js";
import { prefetchResource, useResource } from "../src/app/states.js";
import { MAIN_CONTENT_ID, ROUTE_TRANSITION_TYPE, RouteTransitions, Router, interceptLinks, navigate, useLocation, type RouteDefinition } from "../src/app/router.js";
import { AppHeader } from "../src/app-header.js";
import { useZone } from "../src/zone.js";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The happy-dom window vitest installs as the global scope, typed: the test tree has no DOM lib. */
const page = globalThis as unknown as Window;
const document = page.document;
type Element = ReturnType<typeof document.createElement>;
type ReadShellRootArgument = Parameters<typeof readShellRoot>[0];

function rootWith(attributes: Record<string, string>): Element {
  const root = document.createElement("div");
  root.id = "root";
  for (const [name, value] of Object.entries(attributes)) root.setAttribute(name, value);
  return root;
}

describe("readShellRoot", () => {
  it("reads the environment, the product name, the scopes and the person", () => {
    const root = rootWith({
      "data-environment": "production",
      "data-product-name": "Invoices",
      "data-scopes": "invoices:read  invoices:write",
      "data-person-id": "usr_1",
      "data-person-name": "Ada Acme",
    });
    expect(readShellRoot(root as unknown as ReadShellRootArgument)).toEqual({
      environment: "production",
      productName: "Invoices",
      scopes: ["invoices:read", "invoices:write"],
      person: { id: "usr_1", name: "Ada Acme" },
    });
  });

  it("reads no scopes and no person when the page carries none, and no person from half of one", () => {
    expect(readShellRoot(rootWith({}) as unknown as ReadShellRootArgument)).toEqual({
      environment: undefined,
      productName: undefined,
      scopes: [],
      person: null,
    });
    expect(readShellRoot(rootWith({ "data-person-id": "usr_1" }) as unknown as ReadShellRootArgument).person).toBeNull();
  });
});

describe("mountApp", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    page.history.replaceState(null, "", "/");
  });
  afterEach(() => {
    document.body.innerHTML = "";
    // The document leaving drops the page's shared reads.
    page.dispatchEvent(new page.Event("pagehide"));
  });

  it("throws when the page has no #root", () => {
    expect(() => {
      mountApp({ productName: "Invoices", timeZone: "UTC", render: () => null });
    }).toThrow("The page has no #root element to mount into.");
  });

  it("renders the app's tree with the page's root read, the product name defaulted and the zone given", () => {
    document.body.appendChild(rootWith({ "data-environment": "local", "data-scopes": "invoices:read" }));
    let seen: (ShellRoot & { productName: string }) | undefined;
    function Zone(): ReactNode {
      return <p id="zone">{useZone()}</p>;
    }
    act(() => {
      mountApp({
        productName: "Invoices",
        timeZone: "America/New_York",
        render: (root) => {
          seen = root;
          return <Zone />;
        },
      });
    });
    expect(seen).toEqual({ environment: "local", productName: "Invoices", scopes: ["invoices:read"], person: null });
    expect(document.getElementById("zone")?.textContent).toBe("America/New_York");
    expect(document.querySelector('[data-cf="announcer"]')).not.toBeNull();
  });

  it("routes a same-origin link click in place, and the router follows it with the page's title", () => {
    document.body.appendChild(rootWith({ "data-product-name": "Acme billing" }));
    const routes: RouteDefinition[] = [
      { path: "/", title: "Home", render: () => <a href="/invoices/inv%201">Open</a> },
      { path: "/invoices/:number", title: "Invoice", render: (params) => <p id="invoice">{params["number"]}</p> },
    ];
    act(() => {
      mountApp({
        productName: "Invoices",
        timeZone: "UTC",
        render: (root) => <Router routes={routes} productName={root.productName} notFound={<p id="missing">Not found</p>} />,
      });
    });
    expect(document.title).toBe("Home · Acme billing");
    act(() => {
      (document.querySelector("a") as unknown as { click(): void }).click();
    });
    expect(page.location.pathname).toBe("/invoices/inv%201");
    expect(document.getElementById("invoice")?.textContent).toBe("inv 1");
    expect(document.title).toBe("Invoice · Acme billing");
    act(() => {
      navigate("/nowhere");
    });
    expect(document.getElementById("missing")).not.toBeNull();
    expect(document.title).toBe("Page not found · Acme billing");
  });

  // Catches a hovered or focused link that starts nothing, so the screen it opens waits on its reads and shows loading.
  it("runs a route's prefetch when a pointer moves over or focus reaches a link to it, and its screen shows that answer with no loading state", async () => {
    document.body.appendChild(rootWith({}));
    const reads: string[] = [];
    const states: string[] = [];
    const prefetchedAt: { pathname: string; search: string }[] = [];
    const read = (number: string) => async (): Promise<string> => {
      reads.push(number);
      return `invoice ${number}`;
    };
    function Invoice(props: { number: string }): ReactNode {
      const invoice = useResource(read(props.number), [props.number], { key: ["billing.invoices", props.number] });
      states.push(invoice.state);
      return <p id="invoice">{invoice.data}</p>;
    }
    const routes: RouteDefinition[] = [
      {
        path: "/",
        title: "Home",
        render: () => (
          <>
            <a id="open" href="/invoices/inv%201">
              <span id="label">Open</span>
            </a>
            <a id="tab" href="/invoices/inv%202" target="_blank">
              New tab
            </a>
            <a id="auth" href="/auth/login">
              Sign in
            </a>
            <a id="lines" href="/invoices/inv%203?tab=lines">
              Lines
            </a>
          </>
        ),
      },
      {
        path: "/invoices/:number",
        title: "Invoice",
        render: (params) => <Invoice number={params["number"] ?? ""} />,
        prefetch: (params, location) => {
          prefetchedAt.push(location);
          const number = params["number"] ?? "";
          prefetchResource(["billing.invoices", number], read(number));
        },
      },
    ];
    act(() => {
      mountApp({ productName: "Invoices", timeZone: "UTC", render: () => <Router routes={routes} productName="Invoices" notFound={null} /> });
    });
    const reach = (id: string, type: "pointerover" | "focusin"): void => {
      act(() => {
        document.getElementById(id)?.dispatchEvent(new page.Event(type, { bubbles: true }));
      });
    };
    reach("tab", "pointerover");
    reach("auth", "focusin");
    expect(reads).toEqual([]);
    reach("label", "pointerover");
    reach("open", "focusin");
    expect(reads).toEqual(["inv 1"]);
    // A screen whose ask reads the query is handed the link's.
    reach("lines", "pointerover");
    expect(prefetchedAt.at(-1)).toEqual({ pathname: "/invoices/inv%203", search: "?tab=lines" });
    expect(reads).toEqual(["inv 1", "inv 3"]);
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      (document.getElementById("open") as unknown as { click(): void }).click();
    });
    expect(document.getElementById("invoice")?.textContent).toBe("invoice inv 1");
    expect(states).not.toContain("loading");
    expect(reads).toEqual(["inv 1", "inv 3"]);
  });

  // Catches an inline routes array re-attaching the prefetch listeners on every render of the router.
  it("attaches the prefetch listeners once across renders of a Router given a new routes array each time", () => {
    document.body.appendChild(rootWith({}));
    const attached: string[] = [];
    const addEventListener = document.addEventListener.bind(document);
    const spy = vi.spyOn(document, "addEventListener").mockImplementation(((type: string, listener: never, options?: never) => {
      attached.push(type);
      addEventListener(type, listener, options);
    }) as typeof document.addEventListener);
    try {
      let rerender: () => void = () => undefined;
      function Shell(): ReactNode {
        const [count, setCount] = useState(0);
        rerender = () => setCount((current) => current + 1);
        return <Router routes={[{ path: "/", title: `Home ${count}`, render: () => <p>Home</p>, prefetch: () => undefined }]} productName="Invoices" notFound={null} />;
      }
      act(() => {
        mountApp({ productName: "Invoices", timeZone: "UTC", render: () => <Shell /> });
      });
      const once = attached.filter((type) => type === "pointerover").length;
      act(() => {
        rerender();
      });
      act(() => {
        rerender();
      });
      expect(attached.filter((type) => type === "pointerover").length).toBe(once);
    } finally {
      spy.mockRestore();
    }
  });

  /** The cache module as another tab of the origin loads it: its own answers, its own channel. */
  async function anotherTab() {
    vi.resetModules();
    return import("../src/live/resources.js");
  }

  /** A Sign out form an app draws itself, where the header leaves its own out: it calls `endSession` from `./live` on submit. */
  function OwnSignOut(): ReactNode {
    return (
      <form id="own-sign-out" method="post" action="/auth/logout" onSubmit={live.endSession}>
        <button type="submit">Sign out</button>
      </form>
    );
  }
  const neverPasses = () => false;
  const signOutForms = [
    { form: "the header's Sign out", render: () => <AppHeader brand={{ name: "Invoices", href: "/" }} signOutAction="/auth/logout" />, selector: "form.as-ds-app-header__sign-out" },
    { form: "an app's own Sign out form calling endSession from ./live", render: () => <OwnSignOut />, selector: "#own-sign-out" },
  ];

  // Catches another open tab, or this one, keeping the answers read under the session a Sign out ended, for the next person to see.
  it.each(signOutForms)("drops this tab's answers and tells every other tab of the origin to drop theirs when $form is submitted, and again as the page leaves", async ({ render, selector }) => {
    document.body.appendChild(rootWith({}));
    act(() => {
      mountApp({ productName: "Invoices", timeZone: "UTC", render });
    });
    thisTab.prefetchKey(["billing.payees", "pay_7"], async () => "payee 7", neverPasses);
    await vi.waitFor(() => {
      expect(thisTab.peekResource(thisTab.resourceHash(["billing.payees", "pay_7"]))).toBeDefined();
    });
    const other = await anotherTab();
    const kept = async (): Promise<void> => {
      other.prefetchKey(["billing.invoices", "inv_1"], async () => "invoice 1", neverPasses);
      await vi.waitFor(() => {
        expect(other.peekResource(other.resourceHash(["billing.invoices", "inv_1"]))).toBeDefined();
      });
    };
    await kept();
    act(() => {
      document.querySelector(selector)?.dispatchEvent(new page.Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(thisTab.peekResource(thisTab.resourceHash(["billing.payees", "pay_7"]))).toBeUndefined();
    await vi.waitFor(() => {
      expect(other.peekResource(other.resourceHash(["billing.invoices", "inv_1"]))).toBeUndefined();
    });
    // A read the other tab made before the server ended the session is dropped as this page leaves. The two
    // copies share this test's window, so its pagehide empties both: the other tab reads again at once, settling
    // before the notice, which a channel delivers a task later, reaches it.
    page.dispatchEvent(new page.Event("pagehide"));
    const loader = async (): Promise<string> => "invoice 1";
    other.prefetchKey(["billing.invoices", "inv_1"], loader, neverPasses);
    await other.readResource(["billing.invoices", "inv_1"], loader, neverPasses).answer;
    expect(other.peekResource(other.resourceHash(["billing.invoices", "inv_1"]))).toBeDefined();
    await vi.waitFor(() => {
      expect(other.peekResource(other.resourceHash(["billing.invoices", "inv_1"]))).toBeUndefined();
    });
  });

  it("leaves focus where the page load put it under StrictMode, and moves it to the main region after a navigation", () => {
    document.body.appendChild(rootWith({}));
    const main = (render: () => ReactNode) => () => (
      <main id={MAIN_CONTENT_ID} tabIndex={-1}>
        {render()}
      </main>
    );
    const routes: RouteDefinition[] = [
      { path: "/", title: "Home", render: main(() => <p>Home</p>) },
      { path: "/invoices", title: "Invoices", render: main(() => <p>Invoices</p>) },
    ];
    const scrolled: number[] = [];
    const realScrollTo = page.scrollTo.bind(page);
    page.scrollTo = ((x: number, y: number) => scrolled.push(x, y)) as typeof page.scrollTo;
    try {
      act(() => {
        mountApp({ productName: "Invoices", timeZone: "UTC", render: () => <Router routes={routes} productName="Invoices" notFound={null} /> });
      });
      expect(document.activeElement).toBe(document.body);
      expect(scrolled).toEqual([]);
      act(() => {
        navigate("/invoices");
      });
      expect(document.activeElement?.id).toBe(MAIN_CONTENT_ID);
      expect(scrolled.slice(0, 2)).toEqual([0, 0]);
    } finally {
      page.scrollTo = realScrollTo;
    }
  });

  describe("under RouteTransitions", () => {
    /** A document's `startViewTransition`, recording each transition's types and running its update at once. */
    function fakeViewTransitions() {
      const types: string[][] = [];
      const start = (arg: { update?: () => unknown; types?: string[] }) => {
        types.push([...(arg.types ?? [])]);
        const done = Promise.resolve(arg.update?.());
        return { ready: done, finished: done, updateCallbackDone: done, skipTransition: () => undefined };
      };
      Object.defineProperty(document, "startViewTransition", { value: start, configurable: true, writable: true });
      return {
        types,
        remove: () => {
          delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
        },
      };
    }
    const routes: RouteDefinition[] = [
      { path: "/", title: "Home", render: () => <p id="screen">Home</p> },
      { path: "/invoices", title: "Invoices", render: () => <p id="screen">Invoices</p> },
    ];
    const screen = (): string | null | undefined => document.getElementById("screen")?.textContent;
    let header: string[] = [];
    function Header(): ReactNode {
      header.push(useLocation().pathname);
      return null;
    }
    /** Mounts a router under `RouteTransitions`; the returned call unmounts it, so no test's provider hears the next one's navigations. */
    const mountRouter = (): (() => void) => {
      header = [];
      const element = rootWith({});
      document.body.appendChild(element);
      const root = createRoot(element as unknown as Parameters<typeof createRoot>[0]);
      act(() => {
        root.render(
          <RouteTransitions>
            <Header />
            <Router routes={routes} productName="Invoices" notFound={null} />
          </RouteTransitions>,
        );
      });
      return () => {
        act(() => {
          root.unmount();
        });
      };
    };

    // Catches a screen the shell re-keys on a path change (a second tab row appearing) remounting its Router, which then took the path for a page load: no scroll, no focus move.
    it("scrolls to the top and focuses the main region when the shell re-keys the screen on a path change", async () => {
      const transitions = fakeViewTransitions();
      const scrolled: number[] = [];
      const realScrollTo = page.scrollTo.bind(page);
      page.scrollTo = ((x: number, y: number) => scrolled.push(x, y)) as typeof page.scrollTo;
      function Shell(): ReactNode {
        const { pathname } = useLocation();
        return (
          <main key={pathname === "/invoices" ? "two-rows" : "one-row"} id={MAIN_CONTENT_ID} tabIndex={-1}>
            <Router routes={routes} productName="Invoices" notFound={null} />
          </main>
        );
      }
      const element = rootWith({});
      document.body.appendChild(element);
      const root = createRoot(element as unknown as Parameters<typeof createRoot>[0]);
      try {
        act(() => {
          root.render(
            <RouteTransitions>
              <Shell />
            </RouteTransitions>,
          );
        });
        expect(scrolled).toEqual([]);
        expect(document.activeElement).toBe(document.body);
        await act(async () => {
          navigate("/invoices");
        });
        expect(screen()).toBe("Invoices");
        expect(scrolled).toEqual([0, 0]);
        expect(document.activeElement?.id).toBe(MAIN_CONTENT_ID);
      } finally {
        act(() => {
          root.unmount();
        });
        page.scrollTo = realScrollTo;
        transitions.remove();
      }
    });

    // Catches a route transition pulling focus back to where React recorded it, off the control the user tabbed to in the frame before its update.
    it("guards focus across the document's view transitions, wrapping them once however often it mounts", () => {
      const pending: (() => unknown)[] = [];
      const fake = (arg: (() => unknown) | { update?: () => unknown }) => {
        const update = typeof arg === "function" ? arg : arg.update;
        if (update !== undefined) pending.push(update);
        const done = Promise.resolve();
        return { ready: done, finished: done, updateCallbackDone: done, skipTransition: () => undefined };
      };
      Object.defineProperty(document, "startViewTransition", { value: fake, configurable: true, writable: true });
      const host = document as unknown as { startViewTransition: typeof fake };
      try {
        mountRouter()();
        const guarded = host.startViewTransition;
        expect(guarded).not.toBe(fake);
        const unmount = mountRouter();
        try {
          // Wrapped once: a second mount leaves the guarded function as the first one set it.
          expect(host.startViewTransition).toBe(guarded);
          const recorded = document.createElement("button");
          const moved = document.createElement("button");
          document.body.append(recorded, moved);
          recorded.focus();
          // React records the focused element, then the browser runs its update a frame later, which focuses it again.
          guarded(() => recorded.focus());
          moved.focus();
          for (const update of pending.splice(0)) update();
          expect(document.activeElement).toBe(moved);
          recorded.remove();
          moved.remove();
        } finally {
          unmount();
        }
      } finally {
        delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
      }
    });

    // Catches a navigation that swaps the screen in one synchronous render, which no view transition can animate.
    it("moves the shown location in a transition typed for a path change, and useLocation follows the shown location", async () => {
      const transitions = fakeViewTransitions();
      const unmount = mountRouter();
      try {
        expect(screen()).toBe("Home");
        await act(async () => {
          navigate("/invoices");
        });
        expect(screen()).toBe("Invoices");
        expect(header.at(-1)).toBe("/invoices");
        expect(transitions.types).toEqual([[ROUTE_TRANSITION_TYPE]]);
      } finally {
        unmount();
        transitions.remove();
      }
    });

    // Catches a filter or a page number in the query animating the whole screen as if it were another page.
    it("adds no route type for a change of the query alone", async () => {
      const transitions = fakeViewTransitions();
      const unmount = mountRouter();
      try {
        await act(async () => {
          navigate("/?page=2");
        });
        expect(transitions.types.flat()).not.toContain(ROUTE_TRANSITION_TYPE);
        expect(header.at(-1)).toBe("/");
        expect(page.location.search).toBe("?page=2");
      } finally {
        unmount();
        transitions.remove();
      }
    });

    // Catches Back and Forward bypassing the transition (React finishes one begun inside popstate at once, with no animation).
    it("takes Back and Forward through the same typed transition", async () => {
      const transitions = fakeViewTransitions();
      const unmount = mountRouter();
      try {
        await act(async () => {
          navigate("/invoices");
        });
        await act(async () => {
          page.history.replaceState(null, "", "/");
          page.dispatchEvent(new page.PopStateEvent("popstate"));
          // The provider moves in the task after popstate; act flushes the transition once that task ran.
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(screen()).toBe("Home");
        expect(transitions.types).toEqual([[ROUTE_TRANSITION_TYPE], [ROUTE_TRANSITION_TYPE]]);
      } finally {
        unmount();
        transitions.remove();
      }
    });
  });
});

describe("interceptLinks", () => {
  let uninstall: () => void = () => undefined;
  const handled: { href: string; inPlace: boolean }[] = [];
  /** Runs after the router's listener: records whether it took the click, then stops the browser's own navigation. */
  const record = (event: { target: unknown; defaultPrevented: boolean; preventDefault(): void }): void => {
    const target = event.target as { getAttribute(name: string): string | null };
    handled.push({ href: target.getAttribute("href") ?? "", inPlace: event.defaultPrevented });
    event.preventDefault();
  };

  beforeEach(() => {
    document.body.innerHTML = "";
    page.history.replaceState(null, "", "/");
    handled.length = 0;
    uninstall = interceptLinks(document as unknown as Parameters<typeof interceptLinks>[0]);
    page.addEventListener("click", record as never);
  });
  afterEach(() => {
    uninstall();
    page.removeEventListener("click", record as never);
    document.body.innerHTML = "";
  });

  function clickLink(attributes: Record<string, string>, namespace?: string): boolean {
    const anchor = namespace === undefined ? document.createElement("a") : document.createElementNS(namespace, "a");
    for (const [name, value] of Object.entries(attributes)) anchor.setAttribute(name, value);
    anchor.textContent = "link";
    const holder = namespace === undefined ? document.body : document.createElementNS(namespace, "svg");
    holder.appendChild(anchor);
    if (holder !== document.body) document.body.appendChild(holder);
    anchor.dispatchEvent(new page.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    return handled.at(-1)?.inPlace ?? false;
  }

  it("routes a plain same-origin link in place", () => {
    expect(clickLink({ href: "/invoices" })).toBe(true);
    expect(page.location.pathname).toBe("/invoices");
  });

  it.each(["/auth/logout", "/auth", "/v1/invoices/export", "/assets/app.css", "/%61uth/login", "/V1/invoices"])(
    "leaves %s, a path the server answers itself, to load natively",
    (href) => {
      expect(clickLink({ href })).toBe(false);
    },
  );

  it("leaves a download, another target and an SVG link to load natively", () => {
    expect(clickLink({ href: "/report.csv", download: "" })).toBe(false);
    expect(clickLink({ href: "/invoices", target: "_blank" })).toBe(false);
    expect(clickLink({ href: "/invoices", target: "report" })).toBe(false);
    expect(clickLink({ href: "/invoices" }, "http://www.w3.org/2000/svg")).toBe(false);
  });
});

/** A device whose colour scheme the test sets, as `matchMedia` answers it. */
function fakeDevice(dark: boolean, reducedMotion = false) {
  const listeners = new Set<() => void>();
  const device = {
    dark,
    matchMedia: (query: string) => ({
      get matches() {
        if (query === "(prefers-reduced-motion: reduce)") return reducedMotion;
        return query === "(prefers-color-scheme: dark)" && device.dark;
      },
      addEventListener: (_type: "change", listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: "change", listener: () => void) => listeners.delete(listener),
    }),
    set(next: boolean) {
      device.dark = next;
      for (const listener of listeners) listener();
    },
  };
  return device;
}

describe("mountApp's theme", () => {
  const original = { matchMedia: page.matchMedia, localStorage: page.localStorage };
  const setWindow = (name: "matchMedia" | "localStorage", value: unknown): void => {
    Object.defineProperty(page, name, { value, configurable: true, writable: true });
  };

  beforeEach(() => {
    document.body.innerHTML = "";
    document.body.className = "";
    page.localStorage.clear();
  });
  afterEach(() => {
    setWindow("matchMedia", original.matchMedia);
    setWindow("localStorage", original.localStorage);
    page.localStorage.clear();
    document.body.innerHTML = "";
    document.body.className = "";
  });

  const mount = (render: () => ReactNode = () => <p id="themed">hi</p>): void => {
    document.body.appendChild(rootWith({}));
    act(() => {
      mountApp({ productName: "Invoices", timeZone: "UTC", render });
    });
  };
  const themeOf = (): string | undefined =>
    ["white", "g10", "g90", "g100"].find((theme) => document.getElementById("themed")?.closest(`.cds--${theme}`) != null);

  it("follows the device by default, in the configured light and dark themes, and re-themes when the device changes", () => {
    const device = fakeDevice(true);
    setWindow("matchMedia", device.matchMedia);
    mount();
    expect(themeOf()).toBe("g100");
    expect(document.body.classList.contains("cds--g100")).toBe(true);
    act(() => device.set(false));
    expect(themeOf()).toBe("white");
    expect(document.body.classList.contains("cds--white")).toBe(true);
    expect(document.body.classList.contains("cds--g100")).toBe(false);
  });

  it("renders in a stored Light or Dark whatever the device prefers", () => {
    setWindow("matchMedia", fakeDevice(true).matchMedia);
    page.localStorage.setItem("actionspace.theme", "light");
    mount();
    expect(themeOf()).toBe("white");
    document.body.innerHTML = "";
    setWindow("matchMedia", fakeDevice(false).matchMedia);
    page.localStorage.setItem("actionspace.theme", "dark");
    mount();
    expect(themeOf()).toBe("g100");
  });

  it("follows the device when storage throws, and a choice still applies to the page", () => {
    setWindow("matchMedia", fakeDevice(true).matchMedia);
    const refuse = (): never => {
      throw new Error("SecurityError: storage is blocked");
    };
    setWindow("localStorage", { getItem: refuse, setItem: refuse, removeItem: refuse, clear: refuse });
    mount(() => (
      <>
        <AppHeader brand={{ name: "Invoices", href: "/" }} />
        <p id="themed">hi</p>
      </>
    ));
    expect(themeOf()).toBe("g100");
    const light = [...document.querySelectorAll('[aria-label="Theme"][role="group"] button')].find((button) => button.textContent === "Light");
    act(() => (light as unknown as { click(): void }).click());
    expect(themeOf()).toBe("white");
  });

  it("changes and stores the choice from the header's Theme control, its icon and pressed choice following", () => {
    setWindow("matchMedia", fakeDevice(false).matchMedia);
    mount(() => (
      <>
        <AppHeader brand={{ name: "Invoices", href: "/" }} signOutAction="/auth/sign-out" />
        <p id="themed">hi</p>
      </>
    ));
    const choice = (label: string) =>
      [...document.querySelectorAll('[aria-label="Theme"][role="group"] button')].find((button) => button.textContent === label) as unknown as {
        click(): void;
        getAttribute(name: string): string | null;
      };
    expect(themeOf()).toBe("white");
    expect(choice("Match device").getAttribute("aria-pressed")).toBe("true");
    act(() => choice("Dark").click());
    expect(themeOf()).toBe("g100");
    expect(page.localStorage.getItem("actionspace.theme")).toBe("dark");
    expect(choice("Dark").getAttribute("aria-pressed")).toBe("true");
    expect(choice("Match device").getAttribute("aria-pressed")).toBe("false");
    act(() => choice("Match device").click());
    expect(themeOf()).toBe("white");
    expect(page.localStorage.getItem("actionspace.theme")).toBeNull();
  });

  describe("through a view transition", () => {
    /** A document's `startViewTransition`, recording each update callback for the test to run as the browser would, a frame later. */
    function fakeViewTransitions() {
      const updates: (() => unknown)[] = [];
      const finishers: (() => void)[] = [];
      const start = (update: () => unknown) => {
        updates.push(update);
        return { finished: new Promise<void>((resolve) => finishers.push(resolve)) };
      };
      Object.defineProperty(document, "startViewTransition", { value: start, configurable: true, writable: true });
      return {
        updates,
        /** Finishes the `index`th transition, the last by default. */
        finish: (index = finishers.length - 1) => finishers[index]?.(),
        remove: () => {
          delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
        },
      };
    }
    const header = (): ReactNode => (
      <>
        <AppHeader brand={{ name: "Invoices", href: "/" }} />
        <p id="themed">hi</p>
      </>
    );
    const choice = (label: string) =>
      [...document.querySelectorAll('[aria-label="Theme"][role="group"] button')].find((button) => button.textContent === label) as unknown as { click(): void };
    const dark = () => choice("Dark");
    const fading = (): boolean => document.documentElement.classList.contains("as-ds-theme-fade");

    // Catches a theme change that snaps the whole page from light to dark in one frame where the browser can cross-fade it.
    it("applies the choice inside the browser's view transition, the root marked for the cross-fade until it finishes", async () => {
      setWindow("matchMedia", fakeDevice(false).matchMedia);
      const transitions = fakeViewTransitions();
      try {
        mount(header);
        act(() => dark().click());
        expect(transitions.updates).toHaveLength(1);
        expect(themeOf()).toBe("white");
        expect(fading()).toBe(true);
        transitions.updates[0]?.();
        expect(themeOf()).toBe("g100");
        expect(document.body.classList.contains("cds--g100")).toBe(true);
        expect(page.localStorage.getItem("actionspace.theme")).toBe("dark");
        await act(async () => {
          transitions.finish();
        });
        expect(fading()).toBe(false);
      } finally {
        transitions.remove();
      }
    });

    // Catches the first of two quick choices unmarking the root while the second still fades.
    it("keeps the root marked until the last of overlapping fades finishes", async () => {
      setWindow("matchMedia", fakeDevice(false).matchMedia);
      const transitions = fakeViewTransitions();
      try {
        mount(header);
        act(() => dark().click());
        act(() => choice("Light").click());
        expect(transitions.updates).toHaveLength(2);
        await act(async () => {
          transitions.finish(0);
        });
        expect(fading()).toBe(true);
        await act(async () => {
          transitions.finish(1);
        });
        expect(fading()).toBe(false);
      } finally {
        transitions.remove();
      }
    });

    // Catches a browser that refuses the transition leaving the root marked and the choice unapplied.
    it("applies the choice and unmarks the root when startViewTransition throws", () => {
      setWindow("matchMedia", fakeDevice(false).matchMedia);
      Object.defineProperty(document, "startViewTransition", {
        value: () => {
          throw new Error("InvalidStateError");
        },
        configurable: true,
        writable: true,
      });
      try {
        mount(header);
        act(() => dark().click());
        expect(themeOf()).toBe("g100");
        expect(fading()).toBe(false);
      } finally {
        delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
      }
    });

    // Catches a cross-fade played to a viewer who asked the device for no motion.
    it("applies the choice at once under prefers-reduced-motion: reduce", () => {
      setWindow("matchMedia", fakeDevice(false, true).matchMedia);
      const transitions = fakeViewTransitions();
      try {
        mount(header);
        act(() => dark().click());
        expect(transitions.updates).toHaveLength(0);
        expect(themeOf()).toBe("g100");
        expect(fading()).toBe(false);
      } finally {
        transitions.remove();
      }
    });
  });

  it("does not read the deprecated theme option: the viewer's choice decides", () => {
    setWindow("matchMedia", fakeDevice(true).matchMedia);
    document.body.appendChild(rootWith({}));
    act(() => {
      mountApp({ productName: "Invoices", timeZone: "UTC", theme: () => "g10", render: () => <p id="themed">hi</p> });
    });
    expect(themeOf()).toBe("g100");
  });
});

describe("mountApp's boot data", () => {
  const distDir = fixtureUiBuild();
  const requested: string[] = [];
  let answer: { team: string } = { team: "from the network" };
  let reload: () => void = () => undefined;
  // Each page load reads its own setup URL: an earlier test's app stays mounted on the window, so its reads are told apart by URL.
  let loads = 0;
  let path = "";
  const mine = (): string[] => requested.filter((url) => url === path);

  /** A screen that needs the app's setup before it shows anything, read through the page's client. */
  function SetupScreen(props: { path: string }): ReactNode {
    const setup = useResource((signal) => browserApiClient().get<{ team: string }>(props.path, { signal }));
    reload = setup.reload;
    return <p id="setup">{setup.state === "ready" ? setup.data.team : setup.state}</p>;
  }

  const shown = (): string | null | undefined => document.getElementById("setup")?.textContent;

  /** Serves the page the server renders with `bootData` for this load's setup URL, as the browser parses it, and mounts the app. */
  async function load(
    bootData?: (path: string) => Readonly<Record<string, object>>,
    screen: (at: string) => ReactNode = (at) => <SetupScreen path={at} />,
    fetch?: MountAppOptions["fetch"],
  ): Promise<void> {
    loads += 1;
    path = `/v1/setup?load=${String(loads)}`;
    const html = renderShellHtml({ distDir, environment: "local", productName: "Rota", scriptNonce: "n", ...(bootData === undefined ? {} : { bootData: bootData(path) }) });
    // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is renderShellHtml's own page, parsed as the browser parses it, which is what these tests prove
    document.body.innerHTML = html.slice(html.indexOf("<body>") + "<body>".length, html.indexOf("</body>"));
    const at = path;
    await act(async () => {
      mountApp({ productName: "Rota", timeZone: "UTC", render: () => screen(at), ...(fetch === undefined ? {} : { fetch }) });
      await Promise.resolve();
    });
  }
  const fromThePage = (at: string) => ({ [at]: { team: "from the page" } });

  function restoreFromBackForwardCache(): void {
    const event = new page.Event("pageshow");
    Object.defineProperty(event, "persisted", { value: true });
    page.dispatchEvent(event);
  }

  beforeEach(() => {
    requested.length = 0;
    answer = { team: "from the network" };
    // The page opens with the test, not with the worker: a worker past BOOT_DATA_MAX_AGE_MS would read every page as old.
    const realNow = performance.now.bind(performance);
    const opened = realNow();
    vi.spyOn(performance, "now").mockImplementation(() => realNow() - opened);
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        requested.push(String(input));
        return Promise.resolve(new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  // Catches the adopter's measured cost: a screen's first read waiting on its own GET /v1/setup when the page already carries the answer.
  it("answers the screen's first read from the page with no request, under StrictMode's double effect", async () => {
    await load(fromThePage);
    await vi.waitFor(() => expect(shown()).toBe("from the page"));
    expect(requested).toEqual([]);
  });

  // Catches a page without boot data leaving the screen loading forever instead of asking the server.
  it("reads from the network when the page carries no boot data, or none for the URL", async () => {
    await load();
    await vi.waitFor(() => expect(shown()).toBe("from the network"));
    expect(mine()).toContain(path);
    await load(() => ({ "/v1/setup?load=other": { team: "not this" } }));
    await vi.waitFor(() => expect(shown()).toBe("from the network"));
    expect(mine()).toContain(path);
  });

  // Catches a reload after a save showing the page's old answer: the boot data answers one read only.
  it("answers only the first read: a reload goes to the network", async () => {
    await load(fromThePage);
    await vi.waitFor(() => expect(shown()).toBe("from the page"));
    await act(async () => {
      reload();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(shown()).toBe("from the network"));
    expect(mine()).toEqual([path]);
  });

  // Catches a page restored from the back/forward cache, hours after it was rendered, keeping the page's answer on screen for good.
  it("reads again after a back/forward cache restore, keeping the page's answer on screen until the new one arrives", async () => {
    await load(fromThePage);
    await vi.waitFor(() => expect(shown()).toBe("from the page"));
    expect(mine()).toEqual([]);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        requested.push(String(input));
        await held;
        return new Response(JSON.stringify({ team: "after the restore" }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    act(() => {
      restoreFromBackForwardCache();
    });
    await vi.waitFor(() => expect(mine()).toEqual([path]));
    expect(shown()).toBe("from the page");
    release();
    await vi.waitFor(() => expect(shown()).toBe("after the restore"));
    act(() => {
      restoreFromBackForwardCache();
    });
    expect(mine()).toEqual([path]);
  });

  // Catches a document the browser took from its HTTP cache on Back, or a page opened long ago, answering from its old boot data.
  it("reads from the network when the document came back from the HTTP cache or the page is past the age bound", async () => {
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "back_forward" }] as unknown as ReturnType<typeof performance.getEntriesByType>);
    await load(fromThePage);
    await vi.waitFor(() => expect(shown()).toBe("from the network"));
    expect(mine()).toContain(path);
    vi.restoreAllMocks();
    vi.spyOn(performance, "now").mockReturnValue(10_001);
    await load(fromThePage);
    await vi.waitFor(() => expect(shown()).toBe("from the network"));
    expect(mine()).toContain(path);
  });

  // Catches a tab that stays open after its session ended answering the next person's first read from the page's old block.
  it("reads from the network once the session has ended, though the page holds an unread answer", async () => {
    const unread = "/v1/setup?load=unread";
    await load((at) => ({ ...fromThePage(at), [unread]: { team: "the ended session's" } }));
    await vi.waitFor(() => expect(shown()).toBe("from the page"));
    act(() => live.endSession());
    await expect(browserApiClient().get(unread)).resolves.toEqual({ team: "from the network" });
    expect(requested).toContain(unread);
  });

  // Catches a hostile value in the boot data running as script or reaching the screen altered (SEC-07).
  it("reads a hostile value back exactly, as text, and the page gains no script", async () => {
    const name = "</script><script>alert(1)</script><!--";
    await load((at) => ({ [at]: { team: name } }));
    await vi.waitFor(() => expect(shown()).toBe(name));
    expect(document.querySelectorAll("script")).toHaveLength(1);
    expect(requested).toEqual([]);
  });

  // Catches two screens that read the same URL together both taking the page's one answer, and sharing one mutable object.
  it("answers one of two reads of the same URL from the page and sends the other to the network", async () => {
    function Twin(props: { path: string; id: string }): ReactNode {
      const setup = useResource((signal) => browserApiClient().get<{ team: string }>(props.path, { signal }));
      return <p id={props.id}>{setup.state === "ready" ? setup.data.team : setup.state}</p>;
    }
    await load(fromThePage, (at) => (
      <>
        <Twin path={at} id="first" />
        <Twin path={at} id="second" />
      </>
    ));
    const texts = (): (string | null | undefined)[] => ["first", "second"].map((id) => document.getElementById(id)?.textContent);
    await vi.waitFor(() => expect(texts().sort()).toEqual(["from the network", "from the page"]));
    expect(mine()).toEqual([path]);
  });

  // Catches a screen whose loader derives a new value from the page's answer never reading again after a back/forward cache restore.
  it("reads a derived answer again after a back/forward cache restore, through the read's signal", async () => {
    function Derived(props: { path: string }): ReactNode {
      const setup = useResource((signal) => browserApiClient().get<{ team: string }>(props.path, { signal }).then((data) => ({ team: `${data.team}, derived` })));
      return <p id="setup">{setup.state === "ready" ? setup.data.team : setup.state}</p>;
    }
    await load(fromThePage, (at) => <Derived path={at} />);
    await vi.waitFor(() => expect(shown()).toBe("from the page, derived"));
    act(() => {
      restoreFromBackForwardCache();
    });
    await vi.waitFor(() => expect(shown()).toBe("from the network, derived"));
    expect(mine()).toEqual([path]);
  });

  // Catches a failed read after a back/forward cache restore leaving the page's old answer on screen as if it were current.
  it("shows the error when the read after a back/forward cache restore fails", async () => {
    await load(fromThePage);
    await vi.waitFor(() => expect(shown()).toBe("from the page"));
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request) => {
        requested.push(String(input));
        return Promise.resolve(new Response(JSON.stringify({ type: "about:blank", title: "Unavailable", status: 503, code: "unavailable" }), { status: 503, headers: { "content-type": "application/problem+json" } }));
      }),
    );
    act(() => {
      restoreFromBackForwardCache();
    });
    await vi.waitFor(() => expect(shown()).toBe("error"));
    expect(mine()).toEqual([path]);
  });

  // Catches a mountApp app whose calls skip the live layer: no build stamps (API-20), and its writes never seen before a reload.
  it("sends the page's client through mountApp's fetch, the live client's, and still answers the first read from the page", async () => {
    const sent: Headers[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        requested.push(String(input));
        sent.push(new Headers(init?.headers));
        return Promise.resolve(new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));
      }),
    );
    const live = createLiveClient({
      queryClient: {
        getQueryCache: () => ({ getAll: () => [] }),
        getMutationCache: () => ({ subscribe: () => () => undefined }),
        invalidateQueries: async () => undefined,
      },
      fetch: (input, init) => globalThis.fetch(input, init),
      build: "rota.1",
      compat: 3,
      resourceTypes: [],
    });
    await load(fromThePage, undefined, live.fetch);
    await vi.waitFor(() => expect(shown()).toBe("from the page"));
    expect(requested).toEqual([]);

    await act(async () => {
      await browserApiClient().post("/v1/shifts", { day: "mon" });
    });
    expect(requested).toEqual(["/v1/shifts"]);
    expect(sent[0]?.get("Actionspace-Client-Build")).toBe("rota.1");
    expect(sent[0]?.get("Actionspace-Client-Compat")).toBe("3");
    expect(sent[0]?.get("idempotency-key")).not.toBeNull();
  });

  // Catches a write to a URL the page holds an answer for being answered from the page instead of reaching the server.
  it("sends a DELETE to the server even when the page holds an answer for its URL", async () => {
    await load(fromThePage, () => <p id="setup">idle</p>);
    await act(async () => {
      await browserApiClient().delete(path);
    });
    expect(mine()).toEqual([path]);
    // The held answer is still the GET's.
    await act(async () => {
      expect(await browserApiClient().get<{ team: string }>(path)).toEqual({ team: "from the page" });
    });
    expect(mine()).toEqual([path]);
  });
});
