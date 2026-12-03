/**
 * The kernel pages' same-origin static assets, which let the `consent` CSP
 * name only `'self'` for styles and fonts, and the admin pages' policies only
 * `'self'` for their scripts, and the kernel's two favicons. The files are
 * the composition's (`configureKernelSurfaces`'s `assets`).
 * SECURITY: the font route serves an exact allowlist and refuses anything else
 * before touching the filesystem, and each icon is one fixed path to one
 * committed file (`SEC-01`).
 */

import { kernelSurfaces } from "./config.js";

export type { KernelIcon } from "./config.js";

/** The four Plex faces the design system's stylesheet declares; exact names only. */
export const CONSENT_FONT_NAMES = [
  "IBMPlexSans-Light.woff2",
  "IBMPlexSans-Regular.woff2",
  "IBMPlexSans-SemiBold.woff2",
  "IBMPlexMono-Regular.woff2",
] as const;

/**
 * The file for a requested font name, or `undefined` if it is not one of the
 * four. Exact membership: never a prefix, a suffix or a normalized name.
 */
export function consentFontUrl(name: string): URL | undefined {
  return (CONSENT_FONT_NAMES as readonly string[]).includes(name)
    ? new URL(name, kernelSurfaces().assets.fonts)
    : undefined;
}
