/**
 * The admin pages' response headers, from the one shared module (`SEC-17`).
 *
 * - Every admin page sends the shared `consent` profile (`default-src
 *   'none'`, same-origin styles, fonts and images) with exactly one more
 *   directive, `script-src 'self'`: the design system's same-origin copy
 *   script, which makes each server-rendered `DiagnosticIdentifier` copy
 *   button work (`DSN-07`). No inline script, no `eval` (neither keyword is
 *   granted), no other origin.
 * - Home and the audit log, the two pages with a live feed, add one more,
 *   `connect-src 'self'`: their live script reads the feed from the same
 *   origin, no other. Authorization adds it too when a people directory is
 *   configured, for its invite field's same-origin search.
 * - Both are scoped exceptions to the `consent` profile (`WF-08`); the
 *   consent and sign-out pages keep the profile unchanged.
 */

import { securityHeaders } from "@yourfriendaaron/capability";

/** The one directive every admin page adds, and nothing else. */
export const ADMIN_PAGE_DIRECTIVES = ["script-src 'self'"] as const;

/** The directives the live pages add, and nothing else. */
export const LIVE_PAGE_DIRECTIVES = [...ADMIN_PAGE_DIRECTIVES, "connect-src 'self'"] as const;

function withDirectives(directives: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = { ...securityHeaders("consent") };
  headers["content-security-policy"] = [headers["content-security-policy"], ...directives].join("; ");
  return headers;
}

/** An admin page without a live feed: the `consent` profile plus `ADMIN_PAGE_DIRECTIVES`. */
export function adminPageHeaders(): Record<string, string> {
  return withDirectives(ADMIN_PAGE_DIRECTIVES);
}

/** A page with a live feed: the `consent` profile plus `LIVE_PAGE_DIRECTIVES`. */
export function livePageHeaders(): Record<string, string> {
  return withDirectives(LIVE_PAGE_DIRECTIVES);
}
