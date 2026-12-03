/**
 * The kernel pages' theme: System (the design system's Match device), Light
 * or Dark, held in one cookie the server reads, so each page arrives in its
 * theme with no script and no flash of the other one. The header's Theme
 * control on every kernel page, and the settings page, set it
 * (`admin-theme.ts`).
 *
 * - `pageThemeScope`, mounted before every route, reads the cookie once per
 *   request, with the page a choice returns to; every kernel document (the
 *   admin pages through `admin-shell.tsx`, and the consent, sign-out, inbox
 *   and signing pages) puts `themeRootAttributes()` on its `<html>`, and its
 *   header takes `pageThemeForm()`. A page rendered outside a request is
 *   System and returns to `/`.
 * - Light is Carbon's g10 and Dark its g100 (`DSN-01`). System is g10 that
 *   `admin.scss` turns g100 while the operating system is dark
 *   (`prefers-color-scheme`); it is what no cookie, or a cookie naming
 *   anything else, means.
 *
 * SECURITY: the cookie's value is compared with two fixed words and never
 * echoed; anything else is System.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";

/** Where a theme choice posts (`admin-theme.ts`). */
export const PAGE_THEME_PATH = "/admin/theme";

/** The cookie that holds a Light or Dark choice; System is its absence. */
export const PAGE_THEME_COOKIE = "admin_theme";

/** The choices, in the order the header offers them. */
export const PAGE_THEMES = ["system", "light", "dark"] as const;

export type PageTheme = (typeof PAGE_THEMES)[number];

export function isPageTheme(value: unknown): value is PageTheme {
  return typeof value === "string" && (PAGE_THEMES as readonly string[]).includes(value);
}

const requestTheme = new AsyncLocalStorage<{ theme: PageTheme; returnTo: string }>();

/**
 * Holds the request's theme for the documents it renders, and the page a
 * choice made on it returns to: the page itself when it answers a `GET`, and
 * `/` for one that answers a form's `POST`, which a return cannot repeat.
 * Mounted before every route.
 */
export const pageThemeScope: MiddlewareHandler = (c, next) => {
  const value = getCookie(c, PAGE_THEME_COOKIE);
  const theme = value === "light" || value === "dark" ? value : "system";
  const url = new URL(c.req.url);
  const returnTo = c.req.method === "GET" ? `${url.pathname}${url.search}` : "/";
  return requestTheme.run({ theme, returnTo }, next);
};

/** The theme of the request being answered; System outside one. */
export function currentPageTheme(): PageTheme {
  return requestTheme.getStore()?.theme ?? "system";
}

/** What a kernel page's header takes for its Theme control (`AppHeader`'s `themeForm`). */
export function pageThemeForm(): { action: string; returnTo: string; current: PageTheme } {
  const store = requestTheme.getStore();
  return { action: PAGE_THEME_PATH, returnTo: store?.returnTo ?? "/", current: store?.theme ?? "system" };
}

/**
 * Whether a choice may return to `value`: a path on the kernel's own origin,
 * with its query, and nothing that could leave it (no scheme or host, no `//`
 * or backslash, no control character), so the return is never an open
 * redirect.
 */
export function isPageThemeReturn(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048 || !value.startsWith("/")) return false;
  if (value.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(value)) return false;
  const base = "https://kernel.invalid";
  const url = new URL(value, base);
  return url.origin === base && `${url.pathname}${url.search}` === value;
}

/** What a kernel document's `<html>` carries: Carbon's theme class, and the choice. */
export function themeRootAttributes(theme: PageTheme = currentPageTheme()): {
  className: string;
  "data-theme": PageTheme;
} {
  const className = theme === "dark" ? "cds--g100" : theme === "light" ? "cds--g10" : "cds--g10 admin-theme-system";
  return { className, "data-theme": theme };
}
