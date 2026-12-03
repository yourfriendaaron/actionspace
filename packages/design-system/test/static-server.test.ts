/**
 * The pixel-check static host's request handler, driven directly. The one
 * behaviour the visual run depends on beyond serving: a malformed percent
 * escape in the path is *answered*, because a `URIError` thrown inside the
 * listener would take the server down with it.
 */

// The server is plain `.mjs` — Playwright's `webServer` runs it with bare
// `node` — so it ships no type declarations.
// @ts-expect-error untyped module: the handler's contract is asserted below
import { handleRequest } from "./visual/static-server.mjs";
import { describe, expect, it } from "vitest";

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** A response that records what the handler wrote: the whole of what it touches. */
function sink(): { answer: Answer; response: unknown } {
  const answer: Answer = { status: 0, headers: {}, body: "" };
  return {
    answer,
    response: {
      writeHead(status: number, headers: Record<string, string>) {
        answer.status = status;
        answer.headers = headers;
        return this;
      },
      end(body?: string) {
        answer.body = body ?? "";
        return this;
      },
    },
  };
}

/** One GET through the handler, and what it answered. */
const get = (url: string): Answer => {
  const captured = sink();
  handleRequest({ method: "GET", url }, captured.response);
  return captured.answer;
};

describe("the static host answers rather than throwing", () => {
  it("answers 404 plain text for a malformed percent escape, like any missing file", () => {
    for (const path of ["/%80", "/%e0%80%80", "/%"]) {
      const answer = get(path);
      expect(answer.status).toBe(404);
      expect(answer.headers["content-type"]).toBe("text/plain; charset=utf-8");
      expect(answer.body).toBe("not found");
    }
  });

  it("still answers 405 for a method it does not serve", () => {
    const { answer, response } = sink();
    handleRequest({ method: "POST", url: "/" }, response);
    expect(answer.status).toBe(405);
    expect(answer.body).toBe("method not allowed");
  });

  it("decodes before the boundary check, so an encoded traversal is still refused", () => {
    // `/%2e%2e/…` decodes to `/../…`: the root check must meet the dot segments.
    const answer = get("/%2e%2e/package.json");
    expect(answer.status).toBe(404);
    expect(answer.body).toBe("not found");
  });
});
