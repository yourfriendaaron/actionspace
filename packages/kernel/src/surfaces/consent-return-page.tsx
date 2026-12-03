/**
 * The consent submission's answer: the hop back to the client's registered
 * redirect, carrying the code or the RFC error. A form's redirect may not
 * leave the origin (`form-action 'self'` on the consent page), so the hop is
 * this page's zero-second `meta refresh`, with the same link shown. It runs
 * under the shared `consent` policy, which admits no script, and is served
 * `no-store` with `Referrer-Policy: same-origin`, so the hop to the client
 * sends no referrer, because its URL carries the authorization code.
 *
 * SECURITY (`SEC-07`): the URL is a React attribute, so React escapes it; no
 * `dangerouslySetInnerHTML`, inline `<style>` or `<script>`. It is always a
 * redirect URI proven registered for the client, never a raw request value.
 */

import { Column, Grid, Heading, Link, Stack } from "@carbon/react";
import { renderToString } from "react-dom/server";
import { IconLinks } from "./icon-links.js";
import { KernelBrandBar } from "./kernel-header.js";
import { themeRootAttributes } from "./page-theme.js";
import { kernelSurfaces } from "./config.js";

/** The hop as one HTML document; React does not render the doctype. */
export function consentReturnPage(href: string): string {
  const page = (
    <html lang="en" {...themeRootAttributes()}>
      <head>
        <meta charSet="utf-8" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content" />
        <meta httpEquiv="refresh" content={`0;url=${href}`} />
        <title>{`Returning to the app · ${kernelSurfaces().productName}`}</title>
        <IconLinks />
        <link rel="stylesheet" href="/consent.css" />
        <link rel="stylesheet" href="/admin.css" />
      </head>
      <body className="cds--layer-one">
        <KernelBrandBar />
        <main className="cds--content">
          <Grid>
            <Column sm={4} md={{ span: 6, offset: 1 }} lg={{ span: 8, offset: 4 }}>
              <Stack gap={6}>
                <Heading>Returning to the app</Heading>
                <p className="cds--type-body-01">If nothing happens, use the link below.</p>
                <Link href={href}>Continue to the app</Link>
              </Stack>
            </Column>
          </Grid>
        </main>
      </body>
    </html>
  );
  return `<!doctype html>\n${renderToString(page)}`;
}
