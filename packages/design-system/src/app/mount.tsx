/**
 * An app's client entry: the shell root the server's page carries (the
 * capability package's `renderShellHtml`) read into `ShellRoot`, and
 * `mountApp`, which mounts the app's tree into it. Every same-origin link
 * click routes in place (`interceptLinks`), every time on the page reads in
 * the app's stored zone (`ZoneProvider`, `DSN-26`), and one polite live region
 * speaks every announcement (`AnnouncerProvider`, `DSN-24`). The page renders
 * in the viewer's theme choice (`ThemeChoiceProvider`): the configuration's
 * light or dark theme, following the device until the viewer picks Light or
 * Dark with the header's Theme control. An app wires nothing for it. Before
 * it renders, `mountApp` loads the page's boot data (`boot-data.ts`), so a
 * screen's first `GET` through `browserApiClient` that the server answered in
 * the page waits on no request.
 *
 * ```tsx
 * mountApp({
 *   productName: "Invoices",
 *   timeZone: TEAM_TIME_ZONE,
 *   render: (root) => (
 *     <Shell environment={root.environment} routes={routes}>
 *       <Router routes={routes} productName={root.productName} notFound={<NotFoundState />} />
 *     </Shell>
 *   ),
 * });
 * ```
 */
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AnnouncerProvider } from "../announce.js";
import type { CarbonTheme } from "../theme-config.js";
import { ThemeChoiceProvider } from "../theme-choice.js";
import { ZoneProvider } from "../zone.js";
import { sendBrowserApiThrough } from "./api.js";
import { loadBootData } from "./boot-data.js";
import { page } from "./page.js";
import { interceptLinks } from "./router.js";

/** What the server's page tells the client on its root element. */
export interface ShellRoot {
  /** `data-environment`: `local` or `production`. */
  environment: string | undefined;
  /** `data-product-name`, the name each page's title ends with. */
  productName: string | undefined;
  /** `data-scopes`, the caller's scopes, space separated; none when absent. */
  scopes: readonly string[];
  /** `data-person-id` and `data-person-name`, the person signed in; `null` unless both are present. */
  person: { id: string; name: string } | null;
}

/** The root element as `readShellRoot` reads it: an `HTMLElement` has its `dataset`. */
export interface ShellRootElement {
  readonly dataset: Readonly<Record<string, string | undefined>>;
}

/** The shell root's data attributes, read. */
export function readShellRoot(root: ShellRootElement): ShellRoot {
  const data = root.dataset;
  const id = data["personId"];
  const name = data["personName"];
  return {
    environment: data["environment"],
    productName: data["productName"],
    scopes: (data["scopes"] ?? "").split(" ").filter((scope) => scope !== ""),
    person: id === undefined || name === undefined ? null : { id, name },
  };
}

export interface MountAppOptions {
  /** The product name when the page carries none. */
  productName: string;
  /** The IANA zone every time on the page reads in. */
  timeZone: string;
  /** The app's tree: its shell, router, routes and not-found page. */
  render: (root: ShellRoot & { productName: string }) => ReactNode;
  /**
   * The live client's `fetch` (`createLiveClient`, `./live`): `browserApiClient`
   * sends every call through it behind the session gate, so each carries
   * the build stamps (`API-20`) and the live layer sees the app's writes. A
   * `GET` the page's boot data answers still sends nothing. Absent, the
   * page's own `fetch`.
   */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /**
   * @deprecated Not read: every app renders in the viewer's theme choice
   * (`ThemeChoiceProvider`), which follows the device by default. Remove it;
   * the light and dark themes come from the design-system configuration
   * (`themePair`).
   */
  theme?: () => CarbonTheme;
}

/** Mounts the app into the page's `#root`; throws when the page has none. */
export function mountApp(options: MountAppOptions): void {
  const { document } = page();
  const root = document.getElementById("root") as (ShellRootElement & Parameters<typeof createRoot>[0]) | null;
  if (root === null) throw new Error("The page has no #root element to mount into.");
  const shell = readShellRoot(root);
  loadBootData(document as unknown as Parameters<typeof loadBootData>[0]);
  sendBrowserApiThrough(options.fetch);
  interceptLinks(document);
  createRoot(root).render(
    <StrictMode>
      <ThemeChoiceProvider>
        <ZoneProvider timeZone={options.timeZone}>
          <AnnouncerProvider>{options.render({ ...shell, productName: shell.productName ?? options.productName })}</AnnouncerProvider>
        </ZoneProvider>
      </ThemeChoiceProvider>
    </StrictMode>,
  );
}
