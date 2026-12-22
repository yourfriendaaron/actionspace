/// <reference lib="dom" />
/**
 * The spec's display journeys against their own fixture stack: live data, the
 * display's enrollment, keeping up and suspension, then the displays and
 * Authorization pages' approved look (`DSN-16`), which shows the suspended
 * display beside two more. Each page the journeys reach passes axe at WCAG
 * 2.1 AA (`DSN-23`).
 *
 * The timing bounds are the spec's: 15 s for live data and five minutes for a
 * suspended display. The journeys run in order on one stack
 * (`stack-process.ts`), beside the other spec files' groups in their own
 * workers (`playwright.config.ts`).
 */

import { expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";
import { expectNoDrift } from "@yourfriendaaron/design-system/drift";
import { expectNoAxeViolations } from "@yourfriendaaron/design-system/layout";
import { APP_BASE, ISSUER } from "./constants.js";
import { useStack } from "./stack-process.js";
import { enroll, kernelThemes, openDisplay, openPeople, SHIPPED, visiblePollInterval } from "./support.js";

test.describe.configure({ mode: "serial" });
useStack();

let admin: Page;
let personA: Page;
let personB: Page;
let closePeople: () => Promise<void> = async () => {};
let displayContext: BrowserContext;

test.beforeAll(async ({ browser }) => {
  ({ admin, personA, personB, close: closePeople } = await openPeople(browser));
});

test.afterAll(async () => {
  await closePeople();
  await displayContext?.close();
});

test("live-data: another session's write reaches a visible list within 15 s", async () => {
  const created = await personB.request.post(`${APP_BASE}/v1/invoices`, {
    headers: { origin: APP_BASE },
    data: { purchase_order_id: "PO-LIVE-1", amount_minor: 12_500, currency: "USD" },
  });
  expect(created.status()).toBe(201);
  await expect(personA.getByText("PO-LIVE-1")).toBeVisible({ timeout: 15_000 });
});

test("display: enroll by code, grant a role, keep up, and stop within five minutes of suspension", async ({ browser }) => {
  displayContext = await browser.newContext({
    ignoreHTTPSErrors: true,
    baseURL: APP_BASE,
    viewport: { width: 1280, height: 800 },
  });
  const { page, code } = await openDisplay(displayContext);
  await enroll(admin, code, "Wall display");
  await expect(page.getByTestId("display-enrolled")).toBeVisible({ timeout: 20_000 });

  // Enrolled but not yet granted: the screen names the outcome and the action.
  const waiting = page.getByTestId("display-waiting");
  await expect(waiting).toContainText("This screen has no access yet. An admin grants it a role on the kernel's Authorization page.");

  // A failed session poll shows nothing: no reconnect banner, no sync state, and the screen it had. Exactly one read
  // fails, so the poll's next read waits at most one backoff draw (twice the 5 s cadence) and
  // lands inside the wait below; a run of failures would draw from a doubling window.
  let markRefused: () => void = () => undefined;
  const oneRefusal = new Promise<void>((resolve) => (markRefused = resolve));
  await page.route(
    "**/api/display/session",
    async (route) => {
      await route.fulfill({ status: 503, body: "" });
      markRefused();
    },
    { times: 1 },
  );
  await oneRefusal;
  await expect(waiting).toBeVisible();
  // eslint-disable-next-line actionspace/no-playwright-sleep -- that a failed poll shows nothing over this span is what this asserts
  await page.waitForTimeout(6_000);
  await expect(page.getByText("The screen is reconnecting.")).toHaveCount(0);
  await expect(page.getByTestId("display-unavailable")).toHaveCount(0);
  await expect(page.getByTestId("display-enrolled")).toBeVisible();

  // A change read that names a cursor follows the granted token's first one, which may itself read the list again
  // when it comes after the list's own read: the count below starts once that is over.
  const pastFirstChanges = page.waitForRequest(/\/v1\/changes\?cursor=/, { timeout: 60_000 });
  await admin.goto(`${ISSUER}/admin/authorization`);
  await expect(admin.getByRole("heading", { name: "Screens" })).toBeVisible({ timeout: 15_000 });
  await admin.getByRole("button", { name: /Grant Wall display/ }).click();
  await expect(admin.getByText(/Granted\. The screen reads/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("PO-LIVE-1")).toBeVisible({ timeout: 15_000 });

  // The session poll runs on the enrollment's interval, never faster than 5 s.
  const sessionGaps: number[] = [];
  let lastSession = 0;
  const countSession = (request: { url(): string }): void => {
    if (!request.url().endsWith("/api/display/session")) return;
    // real time: the session poll's cadence is measured on the wall clock.
    const at = Date.now();
    if (lastSession !== 0) sessionGaps.push(at - lastSession);
    lastSession = at;
  };
  displayContext.on("request", countSession);
  // eslint-disable-next-line actionspace/no-playwright-sleep -- the session poll's cadence is measured over this span of the real clock
  await page.waitForTimeout(12_000);
  displayContext.off("request", countSession);
  expect(sessionGaps.length).toBeGreaterThan(0);
  for (const gap of sessionGaps) expect(gap).toBeGreaterThanOrEqual(4_500);

  // The session poll re-renders the screen on the enrollment's interval; across
  // a whole live poll, measured from the client, the list must not be read
  // again, or its remount would be what keeps it current.
  await pastFirstChanges;
  let invoiceReads = 0;
  const countInvoiceReads = (request: { url(): string }): void => {
    if (/\/v1\/invoices(?:\?|$)/.test(request.url())) invoiceReads += 1;
  };
  displayContext.on("request", countInvoiceReads);
  await visiblePollInterval(page);
  displayContext.off("request", countInvoiceReads);
  expect(invoiceReads).toBe(0);

  // The display keeps up with a write made after it enrolled and was granted,
  // through the live layer alone: nothing remounts its list on the session poll.
  const arrived = await personB.request.post(`${APP_BASE}/v1/invoices`, {
    headers: { origin: APP_BASE },
    data: { purchase_order_id: "PO-DISPLAY-LIVE-1", amount_minor: 2_400, currency: "USD" },
  });
  expect(arrived.status()).toBe(201);
  await expect(page.getByText("PO-DISPLAY-LIVE-1")).toBeVisible({ timeout: 15_000 });

  const refused = await displayContext.request.post(`${APP_BASE}/v1/invoices`, {
    headers: { origin: APP_BASE },
    data: { purchase_order_id: "PO-DISPLAY-1", amount_minor: 100, currency: "USD" },
  });
  expect(refused.status()).toBe(403);

  await admin.goto(`${ISSUER}/admin/displays`);
  await admin.getByRole("button", { name: "Suspend Wall display" }).click();
  await expect(admin.getByText(/Suspended\. The screen stops reading/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("display-user-code")).toBeVisible({ timeout: 60_000 });
  const next = (await page.getByTestId("display-user-code").textContent())?.trim() ?? "";
  expect(next).not.toBe(code);
});

test("pixel: the displays page, the Authorization page and the revoke confirm hold their approved look", async ({ browser }) => {
  // One more active screen and one revoked screen, beside the suspended Wall display.
  const lobbyContext = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: APP_BASE });
  const lobby = await openDisplay(lobbyContext);
  await enroll(admin, lobby.code, "Lobby screen");
  await expect(lobby.page.getByTestId("display-enrolled")).toBeVisible({ timeout: 20_000 });

  const tempContext = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: APP_BASE });
  const temp = await openDisplay(tempContext);
  await enroll(admin, temp.code, "Temp screen");
  await expect(temp.page.getByTestId("display-enrolled")).toBeVisible({ timeout: 20_000 });
  await expectNoAxeViolations(temp.page, SHIPPED.fixture);

  await admin.goto(`${ISSUER}/admin/authorization`);
  await expect(admin.getByRole("heading", { name: "Screens" })).toBeVisible({ timeout: 15_000 });
  await admin.getByRole("button", { name: /Grant Lobby screen/ }).click();
  await expect(admin.getByText(/Granted\. The screen reads/)).toBeVisible({ timeout: 15_000 });
  const stable = [admin.locator("time"), admin.locator('[data-cf="diagnostic-row"]')];
  await expectNoDrift(admin, "admin-authorization-screens", { mask: stable, fullPage: true });
  await expectNoAxeViolations(admin, kernelThemes(admin));

  await admin.goto(`${ISSUER}/admin/displays`);
  await expect(admin.getByText("Enroll a screen")).toBeVisible({ timeout: 15_000 });
  const displaysMask = [admin.locator("time"), admin.locator('[data-cf="diagnostic-row"]')];
  await expectNoDrift(admin, "admin-displays-revoke-before", { mask: displaysMask, fullPage: true });
  await admin.getByRole("button", { name: "Revoke Temp screen…" }).click();
  await expect(admin.getByRole("group", { name: "Confirm revoking Temp screen" })).toBeVisible();
  await expectNoDrift(admin, "admin-displays-revoke-confirm", { mask: displaysMask, fullPage: true });
  await expectNoAxeViolations(admin, kernelThemes(admin));
  await admin.getByRole("button", { name: "Revoke display Temp screen" }).click();
  await expect(admin.getByText(/Revoked\. The screen has stopped/)).toBeVisible({ timeout: 15_000 });
  await expectNoDrift(admin, "admin-displays", { mask: displaysMask, fullPage: true });
  // The same page on a dark system: Carbon's g100.
  await admin.emulateMedia({ colorScheme: "dark" });
  try {
    await expectNoDrift(admin, "admin-displays-dark", { mask: displaysMask, fullPage: true });
  } finally {
    await admin.emulateMedia({ colorScheme: null });
  }

  await lobbyContext.close();
  await tempContext.close();
});
