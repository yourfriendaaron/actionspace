/**
 * The kernel's sign-out pages, server-rendered
 * Carbon in the consent page's layout, with zero client JavaScript: the
 * pages run under the shared `consent` policy, which admits no script.
 *
 * - `confirm`: the one form that ends the kernel session, a same-origin POST.
 *   Arriving from an app's sign-out, it says that only that app is signed
 *   out yet, and that leaving the page keeps the person signed in to the
 *   kernel and the other apps.
 * - `continuing`: the hop to the next app's sign-out, the link shown. On an
 *   arrival from our own site it is also a zero-second `meta refresh`, because
 *   a form's redirect may not leave the origin (`form-action 'self'`) and no
 *   script may follow it; any other arrival waits for the link, so another
 *   site cannot drive a person's sign-out through the apps.
 * - `signedOut`: the landing, with a way back in to each app.
 *
 * SECURITY (`SEC-07`): every value is a React child or attribute, so React
 * escapes it; no `dangerouslySetInnerHTML`, inline `<style>` or `<script>`.
 * Every URL here is the kernel's own path or an app origin from its registered
 * redirect list, never a request value.
 */

import { Button, Column, Grid, Heading, InlineNotification, Link, Stack } from "@carbon/react";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { IconLinks } from "./icon-links.js";
import { KernelBrandBar } from "./kernel-header.js";
import { themeRootAttributes } from "./page-theme.js";
import { kernelSurfaces } from "./config.js";

/** The kernel's sign-out path; the form posts here and the chain returns here. */
export const SIGN_OUT_PATH = "/sign-out";

/** An app that takes part in sign-out, as the pages name it. */
export interface SignOutApp {
  /** `kernel.app.name`, carried as `after` along the chain. */
  name: string;
  /** The app's words (`admin-labels.ts`). */
  label: string;
  /** The app's origin, from its first registered redirect URI. */
  origin: string;
}

export type SignOutPageInput =
  | {
      kind: "confirm";
      /** The app the person signed out of before arriving here, when there was one. */
      from: SignOutApp | undefined;
      /** A form refused for not coming from this page. */
      refused?: boolean;
    }
  | {
      kind: "continuing";
      next: SignOutApp;
      href: string;
      /** Follow the link at once: the arrival came from our own site. */
      refresh: boolean;
    }
  | { kind: "signedOut"; apps: readonly SignOutApp[] };

function titleOf(input: SignOutPageInput): string {
  switch (input.kind) {
    case "confirm":
      return "Sign out";
    case "continuing":
      return "Signing out";
    case "signedOut":
      return "Signed out";
  }
}

function Body({ input }: { input: SignOutPageInput }): ReactNode {
  switch (input.kind) {
    case "confirm":
      return (
        <Stack gap={6}>
          <Heading>{input.from === undefined ? "Sign out" : "Finish signing out"}</Heading>
          {input.refused === true ? (
            <InlineNotification
              kind="error"
              lowContrast
              hideCloseButton
              title="That sign-out did not come from this page."
              subtitle="Use the button below."
            />
          ) : null}
          <p className="cds--type-body-01">
            {input.from === undefined
              ? `You will be signed out of ${kernelSurfaces().productName} and every app on this browser.`
              : `You are signed out of ${input.from.label}. You are still signed in to ${kernelSurfaces().productName} and its other apps on this browser: sign out below to end those too.`}
          </p>
          {input.from === undefined ? null : (
            <p className="cds--type-body-01">
              {`If you leave this page, you stay signed in to them, and opening ${input.from.label} again signs you back in.`}
            </p>
          )}
          <form method="post" action={SIGN_OUT_PATH}>
            <Button type="submit" kind="primary">
              Sign out
            </Button>
          </form>
        </Stack>
      );
    case "continuing":
      return (
        <Stack gap={6}>
          <Heading>Signing out</Heading>
          <p className="cds--type-body-01">{`Signing you out of ${input.next.label}.`}</p>
          <Link href={input.href}>{`Continue to ${input.next.label}`}</Link>
        </Stack>
      );
    case "signedOut":
      return (
        <Stack gap={6}>
          <Heading>You are signed out</Heading>
          <p className="cds--type-body-01">{`You are signed out of ${kernelSurfaces().productName} and every app on this browser.`}</p>
          <Stack gap={4}>
            {input.apps.map((app) => (
              <Link key={app.name} href={`${app.origin}/`}>
                {`Sign in to ${app.label}`}
              </Link>
            ))}
            <Link href="/">{`${kernelSurfaces().productName} admin`}</Link>
          </Stack>
        </Stack>
      );
  }
}

/** One sign-out page as an HTML document; React does not render the doctype. */
export function signOutPage(input: SignOutPageInput): string {
  const page = (
    <html lang="en" {...themeRootAttributes()}>
      <head>
        <meta charSet="utf-8" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content" />
        {input.kind === "continuing" && input.refresh ? <meta httpEquiv="refresh" content={`0;url=${input.href}`} /> : null}
        <title>{`${titleOf(input)} · ${kernelSurfaces().productName}`}</title>
        <IconLinks />
        <link rel="stylesheet" href="/consent.css" />
        <link rel="stylesheet" href="/admin.css" />
      </head>
      <body className="cds--layer-one">
        <KernelBrandBar />
        <main className="cds--content">
          <Grid>
            <Column sm={4} md={{ span: 6, offset: 1 }} lg={{ span: 8, offset: 4 }}>
              <Body input={input} />
            </Column>
          </Grid>
        </main>
      </body>
    </html>
  );
  return `<!doctype html>\n${renderToString(page)}`;
}
