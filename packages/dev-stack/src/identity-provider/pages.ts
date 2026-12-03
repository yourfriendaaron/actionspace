/**
 * The stand-in's two pages: the chooser of seeded identities and the refusal
 * shown when a request cannot be sent back to the relying party. Every
 * interpolated value is escaped (`SEC-07`); the pages carry
 * no script and no style, so the response's CSP allows neither.
 */

import { escapeHtml } from "@yourfriendaaron/capability/ui-shell";
import type { StandInIdentity } from "./config.js";

function page(title: string, body: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="robots" content="noindex, nofollow">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">',
    `<title>${escapeHtml(title)}</title>`,
    "</head>",
    "<body>",
    body,
    "</body>",
    "</html>",
  ].join("\n");
}

/**
 * One submit button per seeded identity. The authorization request rides in
 * hidden fields and is validated again on submission, so the page is not
 * trusted for anything. The page's single-use login challenge rides with
 * them, as one more hidden field the submission must spend.
 */
export function chooserPage(
  identities: readonly StandInIdentity[],
  request: Readonly<Record<string, string>>,
): string {
  const hidden = Object.entries(request)
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join("\n");
  const choices = identities
    .map(
      (identity) =>
        `<li><button type="submit" name="identity" value="${escapeHtml(identity.id)}">${escapeHtml(identity.id)}</button> ${escapeHtml(identity.purpose)}</li>`,
    )
    .join("\n");
  return page(
    "Local sign-in (stand-in)",
    [
      "<main>",
      "<h1>Local sign-in (stand-in)</h1>",
      "<p>This is the local stand-in identity provider. It checks no password: choose the seeded identity to sign in as.</p>",
      '<form method="post" action="/authorize">',
      hidden,
      "<ul>",
      choices,
      "</ul>",
      "</form>",
      "</main>",
    ].join("\n"),
  );
}

/** A fixed sentence per refusal; nothing from the request is echoed. */
export function refusalPage(detail: string): string {
  return page(
    "Sign-in refused (stand-in)",
    ["<main>", "<h1>Sign-in refused (stand-in)</h1>", `<p>${escapeHtml(detail)}</p>`, "</main>"].join("\n"),
  );
}
