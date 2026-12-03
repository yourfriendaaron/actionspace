/**
 * The same-origin refusal matrix (`SEC-17`): `Sec-Fetch-Site` rules where the
 * browser set it, and a present `Origin` must be the kernel's own whatever the
 * fetch site says.
 */
import { Hono } from "hono";
import { sameOriginRefusal } from "../src/surfaces/same-origin.js";
import { describe, expect, it } from "vitest";

const KERNEL = "https://kernel.fixture.test";

/** One POST through a probe route, answered with the verdict the check gave. */
async function verdict(headers: Record<string, string>): Promise<string | null> {
  const app = new Hono();
  app.post("/probe", (c) => c.json({ refusal: sameOriginRefusal(c, KERNEL) ?? null }));
  const response = await app.request("/probe", { method: "POST", headers });
  return ((await response.json()) as { refusal: string | null }).refusal;
}

describe("sameOriginRefusal", () => {
  it("accepts a same-origin fetch site with no Origin, the kernel's own, or the padded null", async () => {
    expect(await verdict({ "sec-fetch-site": "same-origin" })).toBeNull();
    expect(await verdict({ "sec-fetch-site": "same-origin", origin: KERNEL })).toBeNull();
    expect(await verdict({ "sec-fetch-site": "same-origin", origin: "null" })).toBeNull();
  });

  it("refuses a same-origin fetch site that names a foreign Origin", async () => {
    expect(await verdict({ "sec-fetch-site": "same-origin", origin: "https://sibling.fixture.test" })).toBe(
      "origin_not_same_origin",
    );
  });

  it("refuses every non-same-origin fetch site, whatever the Origin says, naming it as a fixed value", async () => {
    const reasons = {
      "cross-site": "fetch_site_cross_site",
      "same-site": "fetch_site_same_site",
      none: "fetch_site_none",
      "<script>": "fetch_site_other",
    };
    for (const [site, reason] of Object.entries(reasons)) {
      expect(await verdict({ "sec-fetch-site": site }), site).toBe(reason);
      expect(await verdict({ "sec-fetch-site": site, origin: KERNEL }), site).toBe(reason);
      expect(await verdict({ "sec-fetch-site": site, origin: "null" }), site).toBe(reason);
    }
  });

  it("falls back to Origin alone when no fetch site is presented", async () => {
    expect(await verdict({ origin: KERNEL })).toBeNull();
    expect(await verdict({})).toBe("origin_missing");
    expect(await verdict({ origin: "null" })).toBe("origin_null");
    expect(await verdict({ origin: "https://sibling.fixture.test" })).toBe("origin_mismatch");
  });
});
