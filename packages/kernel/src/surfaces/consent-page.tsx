/**
 * The consent screen, server-rendered Carbon (`ADR-0020`, `DSN-04`) with zero
 * client JavaScript: a consent decision must not depend on a bundle loading.
 *
 * SECURITY (`SEC-07`): every value is a React child or attribute, so React
 * escapes it; no `dangerouslySetInnerHTML`, inline `<style>` or `<script>`.
 */

import {
  Button,
  Column,
  Grid,
  Heading,
  ListItem,
  Stack,
  Tag,
  UnorderedList,
} from "@carbon/react";
import { renderToString } from "react-dom/server";
import { IconLinks } from "./icon-links.js";
import { KernelBrandBar } from "./kernel-header.js";
import { themeRootAttributes } from "./page-theme.js";

/** What the consent screen renders: the resolved request, never a raw one. */
export interface ConsentPageInput {
  clientName: string;
  /**
   * For a client known by its metadata document: the host its document is
   * published at, shown beside the name the document gives itself.
   */
  clientHost?: string;
  /** For a metadata client: the host the authorization code is sent to. */
  redirectHost?: string;
  /**
   * For a metadata client whose requested redirect URI is on a loopback host:
   * the code goes to whatever listens there on the person's machine (MCP
   * 2026-07-28, "Localhost Redirect URI Risks").
   */
  loopbackRedirect?: boolean;
  requested: string[];
  granted: string[];
  hasConsent: boolean;
  fields: Record<string, string>;
}

/** A scope string in Carbon's code type. */
function ScopeCode({ scope }: { scope: string }) {
  return <code className="cds--type-code-01">{scope}</code>;
}

/** The page as one HTML document; React does not render the doctype. */
export function consentPage(input: ConsentPageInput): string {
  const hiddenFields = Object.entries(input.fields).map(([name, value]) => (
    <input key={name} type="hidden" name={name} value={value} />
  ));
  const withheld = input.requested.filter((scope) => !input.granted.includes(scope));

  const page = (
    <html lang="en" {...themeRootAttributes()}>
      <head>
        <meta charSet="utf-8" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content" />
        <title>{`Authorize ${input.clientName}`}</title>
        <IconLinks />
        <link rel="stylesheet" href="/consent.css" />
        <link rel="stylesheet" href="/admin.css" />
      </head>
      {/*
       * The theme class sits on `<html>` (`page-theme.ts`), so its background
       * fills the whole canvas and its `color-scheme` reaches the scrollbars;
       * `cds--content` is Carbon's shell padding (`DSN-01`).
       */}
      <body className="cds--layer-one">
        <KernelBrandBar />
        <main className="cds--content">
          <Grid>
            <Column sm={4} md={{ span: 6, offset: 1 }} lg={{ span: 8, offset: 4 }}>
              <Stack gap={7}>
                <Heading className="cds--type-heading-03">Authorize {input.clientName}</Heading>
                {input.clientHost === undefined ? null : (
                  <p className="cds--type-body-01">
                    Published at <ScopeCode scope={input.clientHost} />
                    {input.redirectHost === undefined ? null : (
                      <>
                        ; approving sends you to <ScopeCode scope={input.redirectHost} />
                      </>
                    )}
                    .
                  </p>
                )}
                {input.loopbackRedirect === true ? (
                  <p className="cds--type-body-01">
                    This approval returns to a program on your own computer. Any program listening there
                    could receive it, so approve only if you started this client yourself.
                  </p>
                ) : null}
                <p className="cds--type-body-01">
                  {input.hasConsent
                    ? "You have approved this client before. Submitting again renews that approval."
                    : "This client is asking to act for you. Approve only if you recognize it."}
                </p>
                <p className="cds--type-body-01">It would be able to:</p>
                <UnorderedList>
                  {input.granted.length === 0 ? (
                    <ListItem>No scopes are within your grant for this app.</ListItem>
                  ) : (
                    input.granted.map((scope) => (
                      <ListItem key={scope}>
                        <Tag type="gray">{scope}</Tag>
                      </ListItem>
                    ))
                  )}
                </UnorderedList>
                {withheld.length === 0 ? null : (
                  <p className="cds--type-body-01">
                    <strong>Not granted:</strong>{" "}
                    {withheld.map((scope, index) => (
                      <span key={scope}>
                        {index > 0 ? ", " : null}
                        <ScopeCode scope={scope} />
                      </span>
                    ))}
                    .
                  </p>
                )}
                <form method="post" action="/authorize">
                  {hiddenFields}
                  <Stack orientation="horizontal" gap={3}>
                    <Button kind="primary" type="submit" name="decision" value="approve">
                      Approve
                    </Button>
                    <Button kind="secondary" type="submit" name="decision" value="deny">
                      Deny
                    </Button>
                  </Stack>
                </form>
                <p className="cds--type-body-01">
                  No password is ever entered here. Sign-in happens at your organization&apos;s
                  identity provider.
                </p>
              </Stack>
            </Column>
          </Grid>
        </main>
      </body>
    </html>
  );

  return `<!doctype html>\n${renderToString(page)}`;
}
