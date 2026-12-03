/**
 * The stand-in's pages escape every interpolated value (`SEC-07`): the five
 * HTML-significant characters become entities in text and attribute positions.
 */
import { describe, expect, it } from "vitest";
import { chooserPage, refusalPage } from "../src/identity-provider/pages.js";

const HOSTILE = `&<>"'`;
const ESCAPED = "&amp;&lt;&gt;&quot;&#39;";

describe("the stand-in's pages", () => {
  it("escapes the chooser's identities and hidden request fields", () => {
    const html = chooserPage([{ id: HOSTILE, sub: "s", email: "e", name: "n", purpose: HOSTILE }], { [HOSTILE]: HOSTILE });
    expect(html).toContain(`<input type="hidden" name="${ESCAPED}" value="${ESCAPED}">`);
    expect(html).toContain(`value="${ESCAPED}">${ESCAPED}</button> ${ESCAPED}</li>`);
  });

  it("escapes the refusal's detail", () => {
    expect(refusalPage(HOSTILE)).toContain(`<p>${ESCAPED}</p>`);
  });
});
