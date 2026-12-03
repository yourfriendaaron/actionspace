/**
 * The theme cross-fade's fixture app: `mountApp` with the app header, whose
 * Theme control changes the viewer's choice, over one paragraph.
 */

import { mountApp } from "../../../src/app/mount.js";
import { AppHeader } from "../../../src/app-header.js";

mountApp({
  productName: "Fixture",
  timeZone: "UTC",
  render: () => (
    <>
      <AppHeader brand={{ name: "Fixture", href: "/" }} />
      <main id="main-content" tabIndex={-1}>
        <p className="cds--type-body-01">The page the theme cross-fades.</p>
      </main>
    </>
  ),
});
