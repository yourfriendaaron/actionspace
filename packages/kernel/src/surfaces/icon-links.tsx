/**
 * The `<head>` links to the kernel's two favicons, shared by every kernel
 * page (the consent, sign-out and admin documents), so each names the same
 * served paths (the composition's `assets.icons`). The SVG comes first for browsers that take
 * it; the ICO is the fallback the rest use.
 */

import type { JSX } from "react";
import { kernelSurfaces } from "./config.js";

export function IconLinks(): JSX.Element {
  return (
    <>
      {kernelSurfaces().assets.icons.map((icon) => (
        <link
          key={icon.path}
          rel="icon"
          href={icon.path}
          type={icon.contentType}
          {...(icon.contentType === "image/x-icon" ? { sizes: "16x16 32x32 48x48" } : {})}
        />
      ))}
    </>
  );
}
