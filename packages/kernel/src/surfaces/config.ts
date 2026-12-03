/**
 * What the kernel's HTTP surface and admin pages read from the system that
 * composes them: the product name the pages carry, the short name and logo
 * their header shows, the error type base, the
 * kernel's own audience and listen port, the committed page assets, the
 * identity provider sign-in verifies against, the logger a surface falls back
 * to, the invite domain and people directory Authorization reads, and the
 * live identifiers and departures the protocol surface takes.
 *
 * Set once at composition (`configureKernelSurfaces`), beside
 * `configureKernelIdentity`, before any request is served. Until a composition
 * sets it, every read refuses with `KernelConfigError`: the package holds no
 * host's value to fall back to. Functions are read at each use, so a value the
 * composition reads lazily stays lazy.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Logger } from "@yourfriendaaron/capability";
import { KERNEL_CONFIG_ERROR, KernelConfigError } from "../identity/policy.js";
import type { PeopleDirectory } from "../identity/people-directory.js";
import type { ProviderTokenVerifier } from "../identity/provider.js";
import { AUTHORIZE_CALLER_LIMIT, AUTHORIZE_PERSON_LIMIT } from "../protocol/authorize-limit.js";
import type { AuthorizeLimitOptions } from "../protocol/authorize-limit.js";
import { cookieNames, DEFAULT_COOKIE_NAMES } from "../protocol/cookies.js";
import type { KernelCookieNames } from "../protocol/cookies.js";

/** One public icon path, the committed file it serves and that file's media type. */
export interface KernelIcon {
  readonly path: "/favicon.svg" | "/favicon.ico";
  readonly file: URL;
  readonly contentType: string;
}

/**
 * The pages' same-origin files, committed by the composition: the platform
 * stylesheet compiled from the design system, the admin layout stylesheet
 * compiled from the package's `admin.scss`, the live feed's script, the
 * directory holding the four Plex faces, and the two favicons.
 */
export interface KernelPageAssets {
  /** Served as `/consent.css`. */
  consentStylesheet: URL;
  /** Served as `/admin.css`. */
  adminStylesheet: URL;
  /** Served as `/admin/live.js`. */
  liveScript: URL;
  /** The directory `/fonts/:name` serves the four allowlisted faces from; ends in `/`. */
  fonts: URL;
  /** `/favicon.svg` and `/favicon.ico`; a path not listed is not served. */
  icons: readonly KernelIcon[];
  /**
   * The adopter's monochrome logo, a committed SVG with a `viewBox`, drawn
   * 16 px high beside the name in every kernel page's header. Served at
   * `/logo-<first 12 hex of its sha256>.svg`; absent, the header shows the
   * name alone and requests no image.
   */
  logo?: URL;
  /**
   * How far the logo's lettering sits above its bottom edge, in px at its
   * 16 px height (a wordmark's descent below its glyph baseline), from 0 to 8:
   * the header sets the logo on the name's baseline (`AppHeader`'s
   * `brand.logoDescent`). Absent, the two are centred as boxes. Read only with
   * a `logo`.
   */
  logoDescent?: number;
}

/** The configured logo: its content-hashed path, its bytes as read at composition, its width at 16 px high and its descent. */
export interface KernelLogo {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly descent: number | undefined;
}

export interface KernelSurfacesConfig {
  /** The product the pages name, such as `Acme OS`: titles, the admin header and sign-out's sentences. */
  productName: string;
  /**
   * The name the header shows on the kernel's pages outside admin (consent,
   * sign-out, inbox, mandate signing), in lowercase. Defaults to `os`.
   */
  shortName?: string;
  /** The base every problem document's `type` is under (`ERR-01`). */
  errorTypeBaseUri: () => string;
  /** The kernel's own audience: the admin pages' session tokens are minted to it. */
  audience: () => string;
  /** The port the listener binds when the caller names none. */
  port: () => number;
  assets: KernelPageAssets;
  /** The identity provider the default sign-in verifies against (`IDN-10`). */
  identityProvider: () => ProviderTokenVerifier;
  /** The logger a surface falls back to when its caller passes none. */
  logger: () => Logger;
  /**
   * The only domain Authorization may invite, read when an invite is made.
   * Absent, the Authorization page shows no invite form and `invite_user`
   * refuses every invite (`409`).
   */
  inviteEmailDomain?: () => string;
  /**
   * The people directory the invite form suggests names from (`PeopleDirectory`):
   * the adopter's own lookup at its identity provider. Absent, the invite form
   * is a plain address field.
   */
  peopleDirectory?: PeopleDirectory;
  /** Defaults to `DEFAULT_COOKIE_NAMES`. */
  cookieNames?: KernelCookieNames;
  /** The `/authorize` windows; the package's when absent. */
  authorizeLimits?: AuthorizeLimitOptions;
}

export interface KernelSurfaces {
  productName: string;
  shortName: string;
  logo: KernelLogo | undefined;
  errorTypeBaseUri: () => string;
  audience: () => string;
  port: () => number;
  assets: Readonly<KernelPageAssets>;
  identityProvider: () => ProviderTokenVerifier;
  logger: () => Logger;
  inviteEmailDomain: (() => string) | undefined;
  peopleDirectory: PeopleDirectory | undefined;
  cookieNames: Readonly<KernelCookieNames>;
  authorizeLimits: Readonly<AuthorizeLimitOptions>;
}

let configured: KernelSurfaces | undefined;

function refuse(field: string, why: string): never {
  throw new KernelConfigError(`${KERNEL_CONFIG_ERROR}: the kernel surfaces' ${field} ${why}`);
}

/** The name on the kernel's pages outside admin when the composition names none. */
const DEFAULT_SHORT_NAME = "os";

/** The logo's drawn height in px (`AppHeader`). */
const LOGO_HEIGHT = 16;

/** The root `<svg>` element's start tag. */
const SVG_ROOT = /<svg\b[^>]*>/;
/** A `viewBox` of four numbers, of which the width and height are positive. */
const VIEW_BOX = /\bviewBox\s*=\s*["']\s*-?[\d.]+(?:[\s,]+-?[\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/;

/**
 * Reads the logo once, at composition: the bytes served are the bytes hashed,
 * so its path names exactly what it serves, and a new logo is a new path.
 */
function readLogo(file: URL, descent: number | undefined): KernelLogo {
  if (descent !== undefined && (typeof descent !== "number" || !Number.isFinite(descent) || descent < 0 || descent > LOGO_HEIGHT / 2)) {
    refuse("assets.logoDescent", `must be a number of px from 0 to ${LOGO_HEIGHT / 2}`);
  }
  if (!(file instanceof URL)) refuse("assets.logo", "must name a committed SVG file by URL");
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(file));
  } catch {
    refuse("assets.logo", "could not be read");
  }
  const root = SVG_ROOT.exec(new TextDecoder().decode(bytes))?.[0];
  const box = root === undefined ? null : VIEW_BOX.exec(root);
  const width = Number(box?.[1]);
  const height = Number(box?.[2]);
  if (!(width > 0) || !(height > 0)) refuse("assets.logo", "must be an SVG whose root element has a viewBox");
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  return Object.freeze({ path: `/logo-${hash}.svg`, bytes, width: Math.round((LOGO_HEIGHT * width) / height), descent });
}

/** Set the configuration the surfaces read. A later call replaces it whole. */
export function configureKernelSurfaces(config: KernelSurfacesConfig): void {
  if (typeof config.productName !== "string" || config.productName.trim() === "") refuse("productName", "is not set");
  for (const field of ["errorTypeBaseUri", "audience", "port", "identityProvider", "logger"] as const) {
    if (typeof config[field] !== "function") refuse(field, "is not set");
  }
  const { assets } = config;
  if (!(assets.consentStylesheet instanceof URL) || !(assets.adminStylesheet instanceof URL) || !(assets.liveScript instanceof URL)) {
    refuse("assets", "must name each stylesheet and the live script by URL");
  }
  if (!(assets.fonts instanceof URL) || !assets.fonts.href.endsWith("/")) refuse("assets.fonts", "must be a directory URL ending in /");
  if (config.shortName !== undefined && (typeof config.shortName !== "string" || config.shortName.trim() === "")) {
    refuse("shortName", "is empty");
  }
  configured = {
    productName: config.productName,
    shortName: config.shortName ?? DEFAULT_SHORT_NAME,
    logo: assets.logo === undefined ? undefined : readLogo(assets.logo, assets.logoDescent),
    errorTypeBaseUri: config.errorTypeBaseUri,
    audience: config.audience,
    port: config.port,
    assets: Object.freeze({ ...assets, icons: Object.freeze([...assets.icons]) }),
    identityProvider: config.identityProvider,
    logger: config.logger,
    inviteEmailDomain: config.inviteEmailDomain,
    peopleDirectory: config.peopleDirectory,
    cookieNames: config.cookieNames === undefined ? DEFAULT_COOKIE_NAMES : cookieNames(config.cookieNames),
    authorizeLimits: Object.freeze({
      callerLimit: AUTHORIZE_CALLER_LIMIT,
      personLimit: AUTHORIZE_PERSON_LIMIT,
      ...config.authorizeLimits,
    }),
  };
}

/** The configuration in force; refuses when no composition has set one. */
export function kernelSurfaces(): KernelSurfaces {
  if (configured === undefined) refuse("configuration", "is not set (configureKernelSurfaces)");
  return configured;
}

/** Clears the configuration, so a test can prove a read refuses without one. */
export function resetKernelSurfaces(): void {
  configured = undefined;
}
