/**
 * The kit's own document answers: a person reaching a stale sign-in link or a
 * kernel outage reads a page with one next step, never `problem+json`
 * (`IDN-09` 9b). Fixed text and kit-built links only (same-origin, or the
 * kernel's sign-out fixed at construction); nothing a request carried is
 * echoed. Each carries the robots metadata `SEC-16` asks of
 * every rendered page, beside the header the app's security headers send.
 */

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${String(ch.charCodeAt(0))};`);
}

/** `refresh` sends the browser on to `href` at once, by a navigation and no script; the link stays for a browser that blocks it. */
function page(title: string, message: string, href: string, action: string, refresh = false): string {
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">',
    '<meta name="robots" content="noindex, nofollow">',
    refresh ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(href)}">` : "",
    `<title>${escapeHtml(title)}</title></head>`,
    `<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`,
    `<p><a href="${escapeHtml(href)}">${escapeHtml(action)}</a></p></main></body></html>`,
  ].join("");
}

/** A callback whose flow is spent, missing or refused. */
export function staleSignInPage(loginHref: string): string {
  return page("Sign in again", "This sign-in link has expired or was already used.", loginHref, "Sign in");
}

/** The kernel could not answer; the session, if any, is kept. */
export function unavailablePage(retryHref: string): string {
  return page("Sign-in is unavailable", "Sign-in could not be checked just now. Your session is kept.", retryHref, "Try again");
}

/**
 * A signed-in person holding none of the app's scopes: no app shell, only the
 * way out. The form posts to the kit's own sign-out, same-origin (`SEC-17`).
 */
export function noAccessPage(): string {
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">',
    '<meta name="robots" content="noindex, nofollow">',
    "<title>You do not have access</title></head>",
    "<body><main><h1>You do not have access</h1>",
    "<p>Your account has no access to this app. Ask the app's administrator for access, then sign in again.</p>",
    '<form method="post" action="/auth/logout"><button type="submit">Sign out</button></form></main></body></html>',
  ].join("");
}

/**
 * The app's session has ended; the page continues to the kernel's sign-out
 * page, whose one button ends the kernel's session and every other app's. The
 * text says that step is still to come: the kernel's sign-out ends a session
 * only on its own same-origin `POST` (a `GET` may not write), so a person who
 * leaves that page stays signed in to the kernel and the other apps. A meta
 * refresh is a navigation, not a form submission, so the app's
 * `form-action 'self'` does not hold it as it holds a redirect of the
 * sign-out `POST`. `kernelSignOutHref` is the kit's fixed URL, never a
 * request value.
 */
export function signedOutPage(kernelSignOutHref: string): string {
  return page(
    "Signed out",
    "You are signed out of this app. There is one more step on the next page to sign out of every app.",
    kernelSignOutHref,
    "Continue signing out",
    true,
  );
}

/** A state change that did not come from the app's own page (`SEC-17`). */
export function refusedPage(): string {
  return page("Request refused", "This request did not come from this site.", "/", "Go to the home page");
}
