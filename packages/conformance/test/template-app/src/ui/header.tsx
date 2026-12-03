/**
 * The adopter's app frame (`guides/new-app-runsheet.md` "Favicons and the
 * frame"), so the type checker holds the pattern against the design system's
 * real `AppHeader`: the app's lowercase name, its pages as top tabs and Sign
 * out, the web-session kit's `POST /auth/logout`. The app's favicons are the
 * two committed files under `../../brand/`, linked in the document's `<head>`
 * and served before the session middleware. Vitest collects no file here.
 */
import { AppHeader } from "@yourfriendaaron/design-system";
import type { ReactNode } from "react";

export function Frame(props: { path: string; children: ReactNode }): ReactNode {
  return (
    <>
      <AppHeader
        brand={{ name: "template", href: "/" }}
        tabs={[
          { label: "Home", href: "/", current: props.path === "/" },
          { label: "Records", href: "/records", current: props.path.startsWith("/records") },
        ]}
        signOutAction="/auth/logout"
      />
      <main>{props.children}</main>
    </>
  );
}
