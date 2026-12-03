/**
 * The page `/authorize` answers when a signed-in person holds no role on the
 * app an agent client asks to act in (`protocol/authorize.ts`,
 * `refusesForNoGrant`): it names the app, says the person has no access, and
 * names who can grant it. No consent button: approving would give the client
 * nothing to act with. Server-rendered Carbon with zero client JavaScript, as
 * the consent page is.
 *
 * SECURITY (`SEC-07`): every value is a React child or attribute, so React
 * escapes it; no `dangerouslySetInnerHTML`, inline `<style>` or `<script>`.
 */

import { Column, Grid, Heading, ListItem, Stack, UnorderedList } from "@carbon/react";
import { renderToString } from "react-dom/server";
import { IconLinks } from "./icon-links.js";
import { KernelBrandBar } from "./kernel-header.js";
import { themeRootAttributes } from "./page-theme.js";

export interface NoAccessPageInput {
  /** The app as a title names it, such as `Notes`. */
  appLabel: string;
  /** The client asking, by the name it is shown under on the consent page. */
  clientName: string;
  /** For a client known by its metadata document: the host its document is published at, as the consent page shows it. */
  clientHost?: string;
  /** Who can grant access: each by name, with an address to reach them at. */
  granters: readonly { name: string | undefined; email: string }[];
}

/** The page as one HTML document; React does not render the doctype. */
export function noAccessPage(input: NoAccessPageInput): string {
  const page = (
    <html lang="en" {...themeRootAttributes()}>
      <head>
        <meta charSet="utf-8" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content" />
        <title>{`No access to ${input.appLabel}`}</title>
        <IconLinks />
        <link rel="stylesheet" href="/consent.css" />
        <link rel="stylesheet" href="/admin.css" />
      </head>
      <body className="cds--layer-one">
        <KernelBrandBar />
        <main className="cds--content">
          <Grid>
            <Column sm={4} md={{ span: 6, offset: 1 }} lg={{ span: 8, offset: 4 }}>
              <Stack gap={7}>
                <Heading className="cds--type-heading-03">You do not have access to {input.appLabel}</Heading>
                <p className="cds--type-body-01">
                  {input.clientName}
                  {input.clientHost === undefined ? null : (
                    <>
                      {" "}
                      (published at <code className="cds--type-code-01">{input.clientHost}</code>)
                    </>
                  )}{" "}
                  asked to act for you in {input.appLabel}, but your account holds no role there, so there is nothing
                  it could do.
                </p>
                {input.granters.length === 0 ? (
                  <p className="cds--type-body-01">
                    Ask your organization&apos;s administrator to grant you access to {input.appLabel}, then connect
                    again.
                  </p>
                ) : (
                  <>
                    <p className="cds--type-body-01">
                      Ask one of these people to grant you access to {input.appLabel}, then connect again:
                    </p>
                    <UnorderedList>
                      {input.granters.map((granter) => (
                        <ListItem key={granter.email}>
                          {granter.name === undefined ? (
                            <a href={`mailto:${granter.email}`}>{granter.email}</a>
                          ) : (
                            <>
                              {granter.name} (<a href={`mailto:${granter.email}`}>{granter.email}</a>)
                            </>
                          )}
                        </ListItem>
                      ))}
                    </UnorderedList>
                  </>
                )}
              </Stack>
            </Column>
          </Grid>
        </main>
      </body>
    </html>
  );

  return `<!doctype html>\n${renderToString(page)}`;
}
