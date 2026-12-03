import { describe, expect, it } from "vitest";
import { noAccessPage, refusedPage, signedOutPage, staleSignInPage, unavailablePage } from "../src/surfaces/web-session/pages.js";

describe("the web session kit's own pages", () => {
  it("each carries the robots metadata SEC-16 asks of every rendered page", () => {
    for (const page of [noAccessPage(), refusedPage(), staleSignInPage("/auth/login"), unavailablePage("/"), signedOutPage("https://kernel.test/sign-out?after=demo")]) {
      expect(page).toContain('<meta name="robots" content="noindex, nofollow">');
    }
  });

  it("the signed-out page continues to the kernel's sign-out by a refresh and a link, escaped, with no script", () => {
    const page = signedOutPage('https://kernel.test/sign-out?after=demo&x="><script>');
    expect(page).toContain('<meta http-equiv="refresh" content="0;url=https://kernel.test/sign-out?after=demo&#38;x=&#34;&#62;&#60;script&#62;">');
    expect(page).toContain('<a href="https://kernel.test/sign-out?after=demo&#38;x=&#34;&#62;&#60;script&#62;">Continue signing out</a>');
    expect(page).not.toContain("<script");
  });

  it("the signed-out page says the step left on the kernel's page, and claims no sign-out it has not done", () => {
    const page = signedOutPage("https://kernel.test/sign-out?after=demo");
    expect(page).toContain("<title>Signed out</title>");
    expect(page).toContain("<p>You are signed out of this app. There is one more step on the next page to sign out of every app.</p>");
    expect(page).not.toContain("everywhere");
  });
});
