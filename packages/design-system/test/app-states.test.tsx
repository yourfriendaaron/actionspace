/**
 * The app's screen states (`./app`, `DSN-09`, `DSN-15`): the app's words come
 * from `AppStatesProvider`, and outside one the states say the defaults. A
 * failure renders by its code: `not_found` is the not-found tile, a denial
 * the forbidden state, an `ERR-03` code the design system's sentence, and an
 * app's own code the app's sentence.
 */
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiError, SignInRedirect, failureOf } from "../src/app/api.js";
import { AppStatesProvider, ErrorState, ForbiddenState, LoadingState, NotFoundState } from "../src/app/states.js";
import { sentenceForCode } from "../src/error-codes.js";

const text = (element: ReactNode): string =>
  renderToStaticMarkup(element)
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

const failure = (code: string, title = "Request failed"): ApiError =>
  new ApiError({ status: 422, code, title, correlationId: "cor_1" });

const acme = (children: ReactNode): ReactNode => (
  <AppStatesProvider
    deniedDetail="Ask an Acme billing admin for access."
    home={{ href: "/invoices", label: "invoices" }}
    refusalSentence={(error) => (error.code === "invoice_locked" ? "This invoice is locked for the month's close." : "Something went wrong.")}
  >
    {children}
  </AppStatesProvider>
);

describe("outside a provider", () => {
  it("asks an administrator, links home and shows an app code's own title", () => {
    expect(text(<ForbiddenState />)).toContain("Ask an administrator for access.");
    expect(renderToStaticMarkup(<NotFoundState />)).toContain('href="/"');
    expect(text(<NotFoundState />)).toContain("Go to the home page");
    expect(text(<ErrorState error={failure("invoice_locked", "Invoice locked")} />)).toContain("Invoice locked");
  });
});

describe("inside the app's provider", () => {
  it("says who grants access, unless the screen says it", () => {
    expect(text(acme(<ForbiddenState />))).toContain("Ask an Acme billing admin for access.");
    expect(text(acme(<ForbiddenState detail="Only the account owner sees this." />))).toContain("Only the account owner sees this.");
  });

  it("links back to the app's home, or to the nearer list a screen names", () => {
    expect(renderToStaticMarkup(acme(<NotFoundState />))).toContain('href="/invoices"');
    expect(text(acme(<NotFoundState />))).toContain("Go to the invoices");
    const nearer = { href: "/invoices/drafts", label: "draft invoices" };
    expect(renderToStaticMarkup(acme(<NotFoundState home={nearer} />))).toContain('href="/invoices/drafts"');
    expect(text(acme(<ErrorState error={new ApiError({ status: 404, code: "not_found", title: "Not found", correlationId: null })} notFoundHome={nearer} />))).toContain("Go to the draft invoices");
  });

  it("renders a failure by its code: not found, denied, the system's sentence, the app's sentence", () => {
    expect(text(acme(<ErrorState error={failure("not_found")} />))).toContain("This page does not exist.");
    expect(text(acme(<ErrorState error={failure("forbidden")} />))).toContain("Ask an Acme billing admin for access.");
    expect(text(acme(<ErrorState error={failure("internal_error")} />))).toContain(sentenceForCode("internal_error") ?? "a sentence for internal_error");
    expect(text(acme(<ErrorState error={failure("invoice_locked")} />))).toContain("This invoice is locked for the month's close.");
  });

  it("offers Try again on a plain error only when the screen wires it", () => {
    const button = /<button[^>]*>Try again<\/button>/;
    expect(renderToStaticMarkup(acme(<ErrorState error={failure("internal_error")} />))).not.toMatch(button);
    expect(renderToStaticMarkup(acme(<ErrorState error={failure("internal_error")} onRetry={() => {}} />))).toMatch(button);
  });
});

describe("whatever a call threw", () => {
  it("reads a thrown value that is not an ApiError as a plain error, and a sign-in redirect as still loading", () => {
    const plain = text(acme(<ErrorState error={new TypeError("x is undefined")} onRetry={() => {}} />));
    expect(plain).toContain(sentenceForCode("internal_error") ?? "a sentence for internal_error");
    expect(plain).not.toContain("x is undefined");
    expect(renderToStaticMarkup(acme(<ErrorState error={new SignInRedirect("leaving")} />))).toBe(renderToStaticMarkup(acme(<LoadingState />)));
    expect(failureOf(new SignInRedirect("leaving"))).toBeNull();
    const kept = failure("invoice_locked");
    expect(failureOf(kept)).toBe(kept);
    expect(failureOf("a string")).toMatchObject({ status: 0, code: "internal_error", correlationId: null });
  });
});
