/**
 * The local soak (`pnpm run test:soak`, `SOAK_MINUTES`, default 60): one
 * enrolled display stays current through a write every minute, a deploy swap
 * every 15 minutes, and the access token's renewals, with nobody touching it.
 * At the end it was never re-enrolled and its page's JS heap stayed bounded.
 *
 * A short run keeps the same per-minute writes and swaps a deploy on its own
 * third (at most the spec's 15 minutes), so `SOAK_MINUTES=3` exercises the
 * deploy path the hour would.
 */

// real time: a soak runs for a span of wall time.
import { expect, test } from "@playwright/test";
import type { BrowserContext } from "@playwright/test";
import { APP_BASE, ISSUER, subjectOf } from "./constants.js";
import { useStack } from "./stack-process.js";
import { deploy, enroll, enterKernel, openDisplay, signInApp, visiblePollInterval } from "./support.js";

useStack();

const rawMinutes = process.env["SOAK_MINUTES"] ?? "60";
const MINUTES = Number(rawMinutes);
if (!Number.isInteger(MINUTES) || MINUTES <= 0) {
  throw new Error(`SOAK_MINUTES must be a positive integer; got "${rawMinutes}"`);
}
const DURATION_MS = MINUTES * 60_000;
const WRITE_EVERY_MS = 60_000;
/** The spec's cadence: a deploy every 15 minutes. */
const DEPLOY_EVERY_MS = 15 * 60_000;
/** A run shorter than a quarter hour still swaps a bundle, on its own third. */
const DEPLOY_STEP_MS = Math.min(DEPLOY_EVERY_MS, Math.max(WRITE_EVERY_MS, Math.floor(DURATION_MS / 3)));
/** How far the page's JS heap may grow over the run, on top of a live list of its records. */
const HEAP_GROWTH_LIMIT = 48 * 1024 * 1024;

/** The sealed display cookie, whose value changes on every refresh-token rotation. */
async function displaySeal(context: BrowserContext): Promise<string> {
  const cookies = await context.cookies(APP_BASE);
  return cookies.find((cookie) => cookie.name === "fixture_display_session")?.value ?? "";
}

test("@soak a display keeps reading through writes, deploys and token renewal", async ({ browser }) => {
  test.skip(process.env["FIXTURE_SOAK"] !== "1", "run with pnpm run test:soak");
  test.setTimeout(DURATION_MS + 180_000);

  const options = { ignoreHTTPSErrors: true, baseURL: APP_BASE, viewport: { width: 1280, height: 800 } };
  const adminContext = await browser.newContext(options);
  const displayContext = await browser.newContext(options);
  const writerContext = await browser.newContext(options);
  try {
    const admin = await adminContext.newPage();
    await enterKernel(admin);
    const { page: display, code } = await openDisplay(displayContext);
    await enroll(admin, code, "Soak display");
    await expect(display.getByTestId("display-enrolled")).toBeVisible({ timeout: 20_000 });
    await admin.goto(`${ISSUER}/admin/authorization`);
    await expect(admin.getByRole("heading", { name: "Screens" })).toBeVisible({ timeout: 15_000 });
    await admin.getByRole("button", { name: /Grant Soak display/ }).click();
    await expect(admin.getByText(/Granted\. The screen reads/)).toBeVisible({ timeout: 15_000 });
    await expect(display.getByTestId("invoices-page")).toBeVisible({ timeout: 30_000 });
    // One visible poll, so the live layer's first horizon is off the granted
    // token before the first write; the interval is the client's own.
    await visiblePollInterval(display);

    // A person, not the display, keeps writing; the screen only reads.
    const writer = await writerContext.newPage();
    await signInApp(writer, subjectOf("usr_soak_writer"));

    const cdp = await displayContext.newCDPSession(display);
    await cdp.send("Performance.enable");
    const heap = async (): Promise<number> => {
      const { metrics } = await cdp.send("Performance.getMetrics");
      return metrics.find((metric) => metric.name === "JSHeapUsedSize")?.value ?? 0;
    };
    const baselineHeap = await heap();
    let peakHeap = baselineHeap;

    const started = Date.now();
    let seal = await displaySeal(displayContext);
    expect(seal).not.toBe("");
    let deployAt = DEPLOY_STEP_MS;
    let writes = 0;
    let deploys = 0;
    let renewals = 0;

    for (let minute = 0; minute <= MINUTES; minute += 1) {
      const reference = `PO-SOAK-${String(minute)}`;
      const created = await writer.request.post(`${APP_BASE}/v1/invoices`, {
        headers: { origin: APP_BASE },
        data: { purchase_order_id: reference, amount_minor: 1_000 + minute, currency: "USD" },
      });
      expect(created.status(), `the soak's write ${reference}`).toBe(201);
      await expect(display.getByText(reference), `the display shows ${reference}`).toBeVisible({ timeout: 15_000 });
      writes += 1;
      peakHeap = Math.max(peakHeap, await heap());

      const elapsed = Date.now() - started;
      if (elapsed >= deployAt && deployAt <= DURATION_MS) {
        deploys += 1;
        const build = `soak-${String(deploys)}`;
        await deploy(admin, { build, compat: 1 + deploys, bundle: deploys % 2 === 1 ? "b" : "a" });
        await display.waitForFunction((expected) => window.__FIXTURE_BUILD__ === expected, build, { timeout: 60_000 });
        await expect(display.getByTestId("display-enrolled")).toBeVisible({ timeout: 15_000 });
        deployAt += DEPLOY_STEP_MS;
      }

      const boundary = (minute + 1) * WRITE_EVERY_MS;
      if (boundary <= DURATION_MS) {
        const remaining = boundary - (Date.now() - started);
        // eslint-disable-next-line actionspace/no-playwright-sleep -- the soak holds the display open on the real clock until the next write
        if (remaining > 0) await display.waitForTimeout(remaining);
        const renewed = await displaySeal(displayContext);
        // The access token's rotation writes a new seal into the cookie every lifetime.
        expect(renewed, "the display's token renews").not.toBe(seal);
        expect(renewed).not.toBe("");
        seal = renewed;
        renewals += 1;
        peakHeap = Math.max(peakHeap, await heap());
      }
    }

    const remaining = DURATION_MS - (Date.now() - started);
    // eslint-disable-next-line actionspace/no-playwright-sleep -- the soak holds the display open on the real clock for its whole duration
    if (remaining > 0) await display.waitForTimeout(remaining);

    // It never returned to the enrollment screen: its family was never lost.
    await expect(display.getByTestId("display-user-code")).toHaveCount(0);
    await expect(display.getByTestId("display-enrolled")).toBeVisible();
    expect(renewals).toBe(MINUTES);
    peakHeap = Math.max(peakHeap, await heap());
    expect(peakHeap - baselineHeap).toBeLessThan(HEAP_GROWTH_LIMIT);

    console.log(
      `soak: ${String(MINUTES)} min, ${String(writes)} writes, ${String(deploys)} deploys, ` +
        `${String(renewals)} renewals, heap ${(baselineHeap / 1_048_576).toFixed(1)} -> ${(peakHeap / 1_048_576).toFixed(1)} MiB, no re-enrollment`,
    );
  } finally {
    await writerContext.close();
    await displayContext.close();
    await adminContext.close();
  }
});
