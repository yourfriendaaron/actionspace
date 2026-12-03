/**
 * The router transition's fixture app: `mountApp` with the app header, whose
 * tabs follow `useLocation`, and a `Router` under `RouteTransitions`: two
 * screens that link to each other, a link that changes only the query, and a
 * settings screen the shell re-keys (as one with a second tab row does), so
 * its `Router` remounts on the way in. Home is taller than the viewport, so a
 * spec can scroll it and see the router scroll back.
 */

import type { ReactNode } from "react";

import { mountApp } from "../../../src/app/mount.js";
import { RouteTransitions, Router, useLocation, type RouteDefinition } from "../../../src/app/router.js";
import { AppHeader } from "../../../src/app-header.js";

const routes: RouteDefinition[] = [
  {
    path: "/",
    title: "Home",
    render: () => (
      <main id="main-content" tabIndex={-1}>
        <h1 className="cds--type-heading-03">Home</h1>
        <a href="/invoices">Open invoices</a> <a href="/?page=2">Page 2</a> <a href="/settings">Open settings</a>
        <div style={{ height: "3000px" }} />
        <a href="/settings">Settings, from below</a>
      </main>
    ),
  },
  {
    path: "/invoices",
    title: "Invoices",
    render: () => (
      <main id="main-content" tabIndex={-1}>
        <h1 className="cds--type-heading-03">Invoices</h1>
        <a href="/">Back home</a>
      </main>
    ),
  },
  {
    path: "/settings",
    title: "Settings",
    render: () => (
      <main id="main-content" tabIndex={-1}>
        <h1 className="cds--type-heading-03">Settings</h1>
      </main>
    ),
  },
];

function Header(): ReactNode {
  const { pathname } = useLocation();
  return (
    <AppHeader
      brand={{ name: "Fixture", href: "/" }}
      tabs={[
        { label: "Home", href: "/", current: pathname === "/" },
        { label: "Invoices", href: "/invoices", current: pathname === "/invoices" },
      ]}
    />
  );
}

/** The screen, keyed by the section's layout as a shell with a second tab row keys it: settings has its own. */
function Screen(props: { productName: string }): ReactNode {
  const { pathname } = useLocation();
  return (
    <div key={pathname === "/settings" ? "two-rows" : "one-row"}>
      <Router routes={routes} productName={props.productName} notFound={null} />
    </div>
  );
}

mountApp({
  productName: "Fixture",
  timeZone: "UTC",
  render: (root) => (
    <RouteTransitions>
      <Header />
      <Screen productName={root.productName} />
    </RouteTransitions>
  ),
});
