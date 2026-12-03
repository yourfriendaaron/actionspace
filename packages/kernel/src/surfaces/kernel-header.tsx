/**
 * The kernel's header on every page, the design system's `AppHeader` filled
 * from the composition (`config.ts`): the logo, when one is configured, at its
 * content-hashed path with the width its `viewBox` gives at 16 px high, so the
 * name does not move when it loads (`DSN-22`), and on the name's baseline when
 * the composition names its descent (`assets.logoDescent`); no logo, no image
 * request.
 *
 * `KernelBrandBar` is the header of the pages outside admin (consent, its
 * return hop, sign-out, the inbox, mandate signing): the logo and the short
 * name only. Those pages are for every person, so they carry no tabs, no gear
 * and no Sign out; a person signs out from the sign-out page itself. The brand
 * links to the kernel's home, `/`. Every kernel header carries the Theme
 * control (`pageThemeForm`): a form POST, since React never hydrates these
 * pages.
 */

import { AppHeader } from "@yourfriendaaron/design-system";
import type { AppHeaderProps } from "@yourfriendaaron/design-system";
import type { ReactNode } from "react";
import { kernelSurfaces } from "./config.js";
import { pageThemeForm } from "./page-theme.js";

/** The kernel's home, which the brand links to on every kernel page. */
const KERNEL_HOME_PATH = "/";

/** The brand for `name`, with the configured logo. */
export function kernelBrand(name: string): AppHeaderProps["brand"] {
  const { logo } = kernelSurfaces();
  return {
    name,
    href: KERNEL_HOME_PATH,
    ...(logo === undefined ? {} : { logoSrc: logo.path, logoWidth: logo.width }),
    ...(logo?.descent === undefined ? {} : { logoDescent: logo.descent }),
  };
}

export function KernelBrandBar(): ReactNode {
  return <AppHeader brand={kernelBrand(kernelSurfaces().shortName)} themeForm={pageThemeForm()} />;
}
