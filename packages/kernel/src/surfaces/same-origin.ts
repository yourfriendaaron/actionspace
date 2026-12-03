/**
 * The same-origin check every state-changing kernel route runs first
 * (`SEC-17`): the session cookie is `SameSite=Lax`, which a sibling app on the
 * same site still carries on its POSTs, so the cookie alone never proves a
 * form came from the kernel's own page.
 */

import type { Context } from "hono";

/** The fixed reasons a request is refused; never a request value (`SEC-05`). */
export type SameOriginRefusal =
  | "fetch_site_same_site"
  | "fetch_site_cross_site"
  | "fetch_site_none"
  | "fetch_site_other"
  | "origin_missing"
  | "origin_null"
  | "origin_mismatch"
  | "origin_not_same_origin";

/**
 * `undefined` when a state change came from the page itself, else the fixed
 * refusal reason (`SEC-17`). The pages are served `Referrer-Policy:
 * same-origin`: WebKit before Safari 18 derives `Sec-Fetch-Site` from the
 * referrer, so under `no-referrer` it sends `none` and `Origin: null` on the
 * page's own form POST, which is exactly what an attacker's no-referrer page
 * sends too. A browser may still pad a same-origin `Origin` to `null`;
 * `Sec-Fetch-Site`, which only the browser sets, then says it is same-origin. Accepted: `Sec-Fetch-Site: same-origin` with no `Origin`,
 * the kernel's own, or the padded `null`; or, with no fetch metadata at all,
 * `Origin` exactly the kernel's. Refused: `cross-site`, `same-site` and
 * `none`; a present `Origin` that names another origin, whatever
 * `Sec-Fetch-Site` says — a sibling app on the same site must not speak for
 * the kernel's own page; and a missing or `null` `Origin` without same-origin
 * fetch metadata.
 */
export function sameOriginRefusal(c: Context, origin: string): SameOriginRefusal | undefined {
  const site = c.req.header("sec-fetch-site");
  if (site !== undefined && site !== "same-origin") return fetchSiteRefusal(site);
  const presented = c.req.header("origin");
  if (presented === undefined) return site === undefined ? "origin_missing" : undefined;
  if (presented === origin) return undefined;
  // `Origin: null` under a same-origin fetch site is the privacy-padded form
  // POST of the page itself; a named origin that is not the kernel's is not.
  if (site === "same-origin") return presented === "null" ? undefined : "origin_not_same_origin";
  return presented === "null" ? "origin_null" : "origin_mismatch";
}

/** The fetch site a refusal names, as a fixed value: never the raw header (`SEC-05`). */
function fetchSiteRefusal(site: string): SameOriginRefusal {
  if (site === "same-site") return "fetch_site_same_site";
  if (site === "cross-site") return "fetch_site_cross_site";
  if (site === "none") return "fetch_site_none";
  return "fetch_site_other";
}
