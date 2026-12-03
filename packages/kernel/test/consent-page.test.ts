/**
 * The consent screen never renders a kernel subject id (`DSN-07`): the page
 * shows who approved whom, never the `usr_…` row the session names.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configureKernelSurfaces, resetKernelSurfaces } from "../src/surfaces/config.js";
import { consentPage } from "../src/surfaces/consent-page.js";
import type { ConsentPageInput } from "../src/surfaces/consent-page.js";
import { fixtureSurfacesConfig } from "./client-metadata-fixture.js";

function page(overrides: Partial<ConsentPageInput> = {}): string {
  return consentPage({
    clientName: "Notes",
    requested: ["notes:read"],
    granted: ["notes:read"],
    hasConsent: false,
    fields: {},
    ...overrides,
  });
}

describe("the consent page", () => {
  beforeEach(() => configureKernelSurfaces(fixtureSurfacesConfig("https://kernel.example")));
  afterEach(() => resetKernelSurfaces());

  it("holds no kernel subject id and no 'Signed in as' line (DSN-07)", () => {
    const html = page();
    expect(html).not.toContain("usr_");
    expect(html).not.toContain("Signed in as");
  });
});
