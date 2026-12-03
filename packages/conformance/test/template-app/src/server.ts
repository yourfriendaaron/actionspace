/**
 * The adopter's mounted-surface module `templates/rest-surface.test.ts`
 * imports as `../src/server.js`, so the type checker holds the template
 * against the app-side shape it reads (`tsconfig.test.json` merges this
 * directory with the repository root through `rootDirs`). Vitest collects no
 * file here; the real surface is held by
 * `packages/capability/test/build-headers.test.ts`.
 */

export interface MountedSurface {
  request(path: string, init?: RequestInit): Promise<Response>;
}

const BUILD = { stamp: "9f2c8d1a4b7e.0c3f6a9d2b5e.8c1f4a7d0b3e", compat: 3 };

export const build: { stamp: string; compat: number } = BUILD;

/**
 * The counts `templates/rest-surface.test.ts` reads: the composition wraps its
 * own `authenticate` and its invocation so the test can prove the edge
 * answered an outdated caller before either ran (`ERR-14`).
 */
export const counters = { authenticated: 0, handled: 0 };

export const app: MountedSurface = {
  async request(path, init) {
    const headers: Record<string, string> = {
      "Actionspace-Build": BUILD.stamp,
      "Actionspace-Compat": String(BUILD.compat),
    };
    const sent = new Headers(init?.headers);
    const clientCompat = sent.get("Actionspace-Client-Compat");
    if (clientCompat !== null && /^\d+$/.test(clientCompat) && Number(clientCompat) < BUILD.compat) {
      return new Response(JSON.stringify({ code: "client_outdated", detail: `reload to level ${String(BUILD.compat)}` }), {
        status: 426,
        headers: { ...headers, "content-type": "application/problem+json" },
      });
    }
    counters.authenticated += 1;
    if (sent.get("authorization") !== null) {
      return new Response(JSON.stringify({ code: "invalid_token" }), {
        status: 401,
        headers: { ...headers, "content-type": "application/problem+json" },
      });
    }
    if (path === "/v1/example" && (init?.method ?? "GET") === "GET") {
      counters.handled += 1;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { ...headers, "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ code: "not_found" }), {
      status: 404,
      headers: { ...headers, "content-type": "application/problem+json" },
    });
  },
};
