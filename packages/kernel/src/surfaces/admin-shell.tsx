/**
 * The kernel admin pages' one frame: the design system's `AppHeader`
 * (`kernel-header.tsx`) around each page, server-rendered. The header carries
 * the logo and `admin`, the pages this kernel serves as top tabs (Home,
 * Authorization, Displays, Audit log, Spend, Cloud agents, Kill switch), the
 * environment marker, the settings gear and Sign out. The model credentials
 * page (`ADMIN_MODEL_CREDENTIALS_PATH`) is no top tab: the Settings page
 * links to it. Every page loads the
 * design system's copy script (`DIAGNOSTIC_COPY_SCRIPT_PATH`), which makes
 * each `DiagnosticIdentifier` copy button work on a page React never hydrates
 * (`DSN-07`); Home and the audit log also load the live feed's script
 * (`live`).
 *
 * - The tabs are `adminNav`: an optional area's page is a tab only when its
 *   area is declared (`OPTIONAL_ADMIN_PAGES`). Authorization's tab carries the
 *   count of sign-ins waiting for a role when the page read it.
 * - The environment marker comes from the kernel's manifest (`WF-21`): a
 *   `local` manifest shows it, and a manifest that names no environment, as a
 *   deployment's does, shows nothing. It is server configuration, never a
 *   request value. Below 480 px it reads "Local", so the bar keeps room for
 *   the logo at 320 px (`DSN-21`).
 * - With a logo configured, below 480 px the logo stands alone and `admin`
 *   stays the brand link's accessible name (`compactName="hide"`): an
 *   ellipsized name beside the logo reads as a cut wordmark.
 * - Below Carbon's `md` breakpoint the tabs take their own row under the bar,
 *   which scrolls sideways on its own (`AppHeader`).
 * - The page renders in the request's theme (`page-theme.ts`): `<html>`
 *   carries its Carbon theme class. The header's Theme control, before Sign
 *   out, posts the choice and returns to the page (`pageThemeForm`); the
 *   settings page the gear opens offers it too (`settings-page.tsx`).
 * - A page change moves as the design system's `Router` does under
 *   `RouteTransitions`, with no script: `/admin.css` makes a same-origin link
 *   or form POST between kernel pages a cross-document view transition
 *   (`admin.scss`).
 * - Sign out is a same-origin form POST to `SIGN_OUT_PATH`: a sign-out must
 *   not be a link (`sign-out.ts`).
 * - The frame holds no business logic and makes no call: a page renders what
 *   its capabilities returned and hands the markup here (`DSN-10`).
 * - `noindex` in the page metadata as well as the header (`SEC-16`).
 *
 * SECURITY (`SEC-07`): every value is a React child or attribute, so React
 * escapes it; no `dangerouslySetInnerHTML`, inline `<style>` or inline
 * `<script>`. Both stylesheets and both scripts are same-origin files, as the
 * pages' policies require (`admin-headers.ts`).
 */

import { Tag } from "@carbon/react";
import { AppHeader } from "@yourfriendaaron/design-system";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { IconLinks } from "./icon-links.js";
import { LIVE_SCRIPT_PATH } from "./feed.js";
import { kernelBrand } from "./kernel-header.js";
import { SIGN_OUT_PATH } from "./sign-out-page.js";
import { kernelSurfaces } from "./config.js";
import { pageThemeForm, themeRootAttributes } from "./page-theme.js";

/** The design system's copy script, served by the kernel from its own origin on every admin page. */
export const DIAGNOSTIC_COPY_SCRIPT_PATH = "/admin/diagnostic-copy.js";
import { kernelIdentity } from "../identity/policy.js";

/** Home's two paths: the host's root, and its place under `/admin/`. */
export const ADMIN_HOME_PATH = "/";
export const ADMIN_HOME_ALIAS_PATH = "/admin/";
/** The spend page. */
export const ADMIN_SPEND_PATH = "/admin/spend";
/** Authorization: every app's people, roles, invites and screens. */
export const ADMIN_AUTHORIZATION_PATH = "/admin/authorization";
/** The displays page. */
export const ADMIN_DISPLAYS_PATH = "/admin/displays";
/** The audit log page. */
export const ADMIN_AUDIT_PATH = "/admin/audit";
/** The cloud agents: the agent registry and its pause-all. */
export const ADMIN_AGENTS_PATH = "/admin/agents";
/** The kill switch. */
export const ADMIN_FREEZE_PATH = "/admin/kill-switch";
/** The model provider credentials: their rotation and each app's last read. */
export const ADMIN_MODEL_CREDENTIALS_PATH = "/admin/model-credentials";
/** The settings page the header's gear opens (`settings-admin.ts`). */
export const ADMIN_SETTINGS_PATH = "/admin/settings";
/** The theme choice every kernel header posts to (`admin-theme.ts`); its home is `page-theme.ts`. */
export { PAGE_THEME_PATH as ADMIN_THEME_PATH } from "./page-theme.js";

export type AdminPage = "home" | "authorization" | "displays" | "audit" | "spend" | "agents" | "freeze" | "modelCredentials" | "settings";

/** One top tab. */
export interface AdminNavItem {
  page: AdminPage;
  label: string;
  href: string;
}

/**
 * The admin pages of an optional kernel area (`contracts/scope.md`), each
 * with the capability whose declaration serves it.
 */
export const OPTIONAL_ADMIN_PAGES: Readonly<Partial<Record<AdminPage, string>>> = {
  displays: "list_displays",
  agents: "list_cloud_agents",
  modelCredentials: "list_model_credentials",
};

/** The optional admin pages a registry does not serve: their area's capability is not in it. */
export function unservedAdminPages(registry: { get(name: string): unknown }): ReadonlySet<AdminPage> {
  return new Set(
    (Object.entries(OPTIONAL_ADMIN_PAGES) as [AdminPage, string][])
      .filter(([, capability]) => registry.get(capability) === undefined)
      .map(([page]) => page),
  );
}

const NONE_UNSERVED: ReadonlySet<AdminPage> = new Set();

/** The top tabs, in their order, without a page this kernel does not serve. */
export function adminNav(unserved: ReadonlySet<AdminPage> = NONE_UNSERVED): readonly AdminNavItem[] {
  return allAdminNav().filter((item) => !unserved.has(item.page));
}

function allAdminNav(): readonly AdminNavItem[] {
  return [
    { page: "home", label: "Home", href: ADMIN_HOME_PATH },
    { page: "authorization", label: "Authorization", href: ADMIN_AUTHORIZATION_PATH },
    { page: "displays", label: "Displays", href: ADMIN_DISPLAYS_PATH },
    { page: "audit", label: "Audit log", href: ADMIN_AUDIT_PATH },
    { page: "spend", label: "Spend", href: ADMIN_SPEND_PATH },
    { page: "agents", label: "Cloud agents", href: ADMIN_AGENTS_PATH },
    { page: "freeze", label: "Kill switch", href: ADMIN_FREEZE_PATH },
  ];
}

/** The admin pages a completed sign-in may return to; anything else resumes `/authorize`. */
export const ADMIN_RETURN_PATHS = [
  ADMIN_HOME_PATH,
  ADMIN_HOME_ALIAS_PATH,
  ADMIN_AUTHORIZATION_PATH,
  ADMIN_DISPLAYS_PATH,
  ADMIN_SPEND_PATH,
  ADMIN_AUDIT_PATH,
  ADMIN_AGENTS_PATH,
  ADMIN_FREEZE_PATH,
  ADMIN_MODEL_CREDENTIALS_PATH,
  ADMIN_SETTINGS_PATH,
] as const;

export type AdminReturnPath = (typeof ADMIN_RETURN_PATHS)[number];

/** The path each optional admin page is served at. */
const OPTIONAL_PAGE_PATHS: Readonly<Partial<Record<AdminPage, AdminReturnPath>>> = {
  displays: ADMIN_DISPLAYS_PATH,
  agents: ADMIN_AGENTS_PATH,
  modelCredentials: ADMIN_MODEL_CREDENTIALS_PATH,
};

/** A return target this kernel serves: one of `ADMIN_RETURN_PATHS`, never an unserved page's. With no `unserved` set, every optional page counts as served. */
export function isAdminReturnPath(value: unknown, unserved: ReadonlySet<AdminPage> = new Set()): value is AdminReturnPath {
  if (typeof value !== "string" || !(ADMIN_RETURN_PATHS as readonly string[]).includes(value)) return false;
  return ![...unserved].some((page) => OPTIONAL_PAGE_PATHS[page] === value);
}

export interface AdminDocumentInput {
  /** The page's own name, first in the document title. */
  title: string;
  active: AdminPage;
  /**
   * How many sign-ins wait for a role in an app, shown on Authorization's
   * tab; a page that read the Authorization listing passes it.
   */
  waiting?: number | undefined;
  /** Load the live feed's script: Home and the audit log only, whose policy admits it. */
  live?: boolean;
  /** The tabs this kernel serves (`adminNav`); every page when absent. */
  nav?: readonly AdminNavItem[] | undefined;
  children: ReactNode;
}

/** The environment the manifest names when it is not production; production, or none named, shows nothing. */
function environmentMarker(): string | undefined {
  return kernelIdentity().manifest().environment === "local" ? "Local environment" : undefined;
}

/** The marker's words below 480 px, where the whole marker leaves the logo no room (`admin.scss`). */
const ENVIRONMENT_MARKER_SHORT = "Local";

function AdminFrame({
  active,
  waiting,
  nav,
  children,
}: {
  active: AdminPage;
  waiting: number | undefined;
  nav: readonly AdminNavItem[];
  children: ReactNode;
}) {
  const environment = environmentMarker();
  const tabs = nav.map((item) => ({
    label: item.label,
    href: item.href,
    current: item.page === active,
    ...(item.page === "authorization" && waiting !== undefined && waiting > 0 ? { count: waiting, countLabel: "waiting" } : {}),
  }));
  const brand = kernelBrand("admin");
  return (
    <>
      <AppHeader
        brand={brand}
        {...(brand.logoSrc === undefined ? {} : { compactName: "hide" as const })}
        tabs={tabs}
        marker={
          environment === undefined ? undefined : (
            <Tag type="red" size="sm" title="This kernel serves the local environment">
              <span className="admin-marker-long">{environment}</span>
              <span className="admin-marker-short">{ENVIRONMENT_MARKER_SHORT}</span>
            </Tag>
          )
        }
        settingsHref={ADMIN_SETTINGS_PATH}
        themeForm={pageThemeForm()}
        signOutAction={SIGN_OUT_PATH}
      />
      <main className="admin-main">{children}</main>
    </>
  );
}

/** One admin page as an HTML document; React does not render the doctype. */
export function adminDocument(input: AdminDocumentInput): string {
  const page = (
    <html lang="en" {...themeRootAttributes()}>
      <head>
        <meta charSet="utf-8" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content" />
        <title>{`${input.title} · ${kernelSurfaces().productName} admin`}</title>
        <IconLinks />
        <link rel="stylesheet" href="/consent.css" />
        <link rel="stylesheet" href="/admin.css" />
        <script type="module" src={DIAGNOSTIC_COPY_SCRIPT_PATH} />
        {input.live === true ? <script src={LIVE_SCRIPT_PATH} defer /> : null}
      </head>
      <body className="cds--layer-one">
        <AdminFrame active={input.active} waiting={input.waiting} nav={input.nav ?? adminNav()}>
          {input.children}
        </AdminFrame>
      </body>
    </html>
  );
  return `<!doctype html>\n${renderToString(page)}`;
}
