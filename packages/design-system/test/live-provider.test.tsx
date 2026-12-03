/**
 * `LiveProvider` adds no DOM of its own: server rendering it produces exactly
 * the children it was given. The hooks require the provider's context.
 */

import { QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import { fixtureUiBuild } from "@yourfriendaaron/capability/testing";
import { renderShellHtml } from "@yourfriendaaron/capability/ui-shell";

import { createLiveClient } from "../src/live/client.js";
import { LiveClientProvider, LiveProvider, useDraft, useHoldReload, useLiveFetch } from "../src/live/index.js";
import { DesignSystemRefusal } from "../src/refusals.js";

const BUILD = "7f3a.20260101.9";

const liveFetch = async (): Promise<Response> => new Response("{}", { status: 200 });

function provider(children: ReactNode): ReactNode {
  return (
    <LiveProvider
      queryClient={new QueryClient()}
      build={BUILD}
      compat={4}
      resourceTypes={[]}
      fetch={liveFetch}
    >
      {children}
    </LiveProvider>
  );
}

function Outside(): ReactNode {
  useDraft("invoice", { current: null });
  return null;
}

describe("the layer's DOM", () => {
  it("renders exactly its children, nothing of its own", () => {
    expect(renderToStaticMarkup(provider(<span>content</span>))).toBe("<span>content</span>");
  });

  it("refuses a hook used outside the provider instead of guessing a client", () => {
    expect(() => renderToStaticMarkup(<Outside />)).toThrow(DesignSystemRefusal);
  });
});

describe("an app-built client without TanStack Query", () => {
  // Catches the hooks working only under LiveProvider, which an app on another data layer cannot mount.
  it("gives the hooks the client LiveClientProvider is handed, and adds no DOM", () => {
    const client = createLiveClient({
      queryClient: { getQueryCache: () => ({ getAll: () => [] }), invalidateQueries: async () => {}, getMutationCache: () => ({ subscribe: () => () => {} }) },
      fetch: liveFetch,
      build: BUILD,
      compat: 4,
      resourceTypes: [],
    });
    const seen: unknown[] = [];
    function Grab(): ReactNode {
      seen.push(useLiveFetch());
      useHoldReload();
      useDraft("invoice");
      return <span>content</span>;
    }
    expect(renderToStaticMarkup(<LiveClientProvider client={client}><Grab /></LiveClientProvider>)).toBe("<span>content</span>");
    expect(seen).toEqual([client.fetch]);
  });
});

describe("the page's build", () => {
  // Catches a TanStack Query app having to pass the build by hand: the provider must take the stamp renderShellHtml wrote on the page.
  it("sends the page's data-build when given no build", async () => {
    const page = new Window();
    const html = renderShellHtml({ distDir: fixtureUiBuild(), environment: "local", productName: "Acme", scriptNonce: "n", build: "abcdef1.0123456789ab.0123456789ab" });
    // eslint-disable-next-line actionspace/no-unsanitized-html -- the markup is renderShellHtml's own page, parsed as the browser parses it, which is what this proves
    page.document.body.innerHTML = html.slice(html.indexOf("<body>") + "<body>".length, html.indexOf("</body>"));
    const sent: Headers[] = [];
    const sends: Array<ReturnType<typeof useLiveFetch>> = [];
    function Grab(props: { onFetch: (send: ReturnType<typeof useLiveFetch>) => void }): ReactNode {
      props.onFetch(useLiveFetch());
      return null;
    }
    vi.stubGlobal("document", page.document);
    try {
      renderToStaticMarkup(
        <LiveProvider queryClient={new QueryClient()} compat={4} resourceTypes={[]} fetch={async (_input, init) => (sent.push(new Headers(init?.headers)), new Response("{}"))}>
          <Grab onFetch={(send) => sends.push(send)} />
        </LiveProvider>,
      );
    } finally {
      vi.unstubAllGlobals();
    }
    await sends[0]?.("/v1/x");
    expect(sent[0]?.get("Actionspace-Client-Build")).toBe("abcdef1.0123456789ab.0123456789ab");
  });
});
