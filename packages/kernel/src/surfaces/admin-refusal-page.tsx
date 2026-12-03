/**
 * What a kernel admin route answers before the person is proven to hold the
 * scope it acts with: a bare document with no admin navigation, no area
 * names, no page heading or description, only the refusal and the one way on.
 * A person without the admin grant reads "You do not have access" and Sign
 * out; a signed-out session, a cross-site form and a failed session read each
 * get their own one line. Server-rendered Carbon with zero client JavaScript.
 *
 * SECURITY (`SEC-07`): fixed text and kernel-built links only; nothing a
 * request carried is echoed. A failure shows the kernel's own correlation id
 * through `ScreenState` (`DSN-09`).
 * The Sign out form posts to the kernel's same-origin sign-out (`SEC-17`).
 */

import { Button, Column, Grid, Heading, Stack } from "@carbon/react";
import { ScreenState } from "@yourfriendaaron/design-system";
import { renderToString } from "react-dom/server";
import { IconLinks } from "./icon-links.js";
import { themeRootAttributes } from "./page-theme.js";
import { SIGN_OUT_PATH } from "./sign-out-page.js";

/** Why the route answered before showing anything of the admin pages. */
export type AdminRefusal =
  | { kind: "noAccess" }
  | { kind: "signedOut"; signInHref: string }
  | { kind: "crossOrigin" }
  | { kind: "error"; correlationId: string };

const COPY: Record<AdminRefusal["kind"], { title: string; body: string }> = {
  noAccess: {
    title: "You do not have access",
    body: "Your account does not have access to this. Ask a kernel administrator if you need it.",
  },
  signedOut: { title: "Sign in again", body: "Your session has ended. Sign in again to continue." },
  crossOrigin: { title: "Request refused", body: "This request did not come from this site. Nothing was changed." },
  error: { title: "Something went wrong", body: "Your session could not be checked just now." },
};

/** The refusal as one HTML document; React does not render the doctype. */
export function adminRefusalPage(refusal: AdminRefusal): string {
  const copy = COPY[refusal.kind];
  const page = (
    <html lang="en" {...themeRootAttributes()}>
      <head>
        <meta charSet="utf-8" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content" />
        <title>{copy.title}</title>
        <IconLinks />
        <link rel="stylesheet" href="/consent.css" />
        <link rel="stylesheet" href="/admin.css" />
      </head>
      <body className="cds--layer-one">
        <main className="cds--content">
          <Grid>
            <Column sm={4} md={{ span: 6, offset: 1 }} lg={{ span: 8, offset: 4 }}>
              <Stack gap={7}>
                <Heading className="cds--type-heading-03">{copy.title}</Heading>
                {refusal.kind === "error" ? (
                  <ScreenState state={{ kind: "error", correlationId: refusal.correlationId, detail: `${copy.body} Reload to try again.` }} />
                ) : (
                  <p className="cds--type-body-01">{copy.body}</p>
                )}
                {refusal.kind === "noAccess" ? (
                  <form method="post" action={SIGN_OUT_PATH}>
                    <Button type="submit" kind="primary">
                      Sign out
                    </Button>
                  </form>
                ) : refusal.kind === "signedOut" ? (
                  <p className="cds--type-body-01">
                    <a href={refusal.signInHref}>Sign in</a>
                  </p>
                ) : null}
              </Stack>
            </Column>
          </Grid>
        </main>
      </body>
    </html>
  );

  return `<!doctype html>\n${renderToString(page)}`;
}
