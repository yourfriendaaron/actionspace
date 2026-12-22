/// <reference lib="dom" />
/**
 * The spec's deploy journeys against their own fixture stack: a draft across a
 * raised compatibility level, an idle page reaching a new build, and a create
 * form that holds a new build back until it is clean. Each page the journeys
 * reach passes axe at WCAG 2.1 AA (`DSN-23`).
 *
 * The timing bound is the spec's: 60 s for a new build. The journeys run in
 * order on one stack (`stack-process.ts`), each deploy after the last, beside
 * the other spec files' groups in their own workers (`playwright.config.ts`).
 */

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { expectNoAxeViolations } from "@yourfriendaaron/design-system/layout";
import { APP_BASE, subjectOf } from "./constants.js";
import { useStack } from "./stack-process.js";
import { deploy, openPeople, setVisibility, SHIPPED, signInApp } from "./support.js";

test.describe.configure({ mode: "serial" });
useStack();

let admin: Page;
let personA: Page;
let closePeople: () => Promise<void> = async () => {};

test.beforeAll(async ({ browser }) => {
  ({ admin, personA, close: closePeople } = await openPeople(browser));
});

test.afterAll(async () => {
  await closePeople();
});

test("draft-survives: a raised compatibility level keeps the typed input and leaves the password empty", async () => {
  await setVisibility(personA, "visible");
  await personA.getByLabel("Purchase order").fill("PO-DRAFT-1");
  await personA.getByLabel("Amount").fill("500");
  await personA.getByLabel("Approval code").fill("do-not-keep-me");
  await deploy(admin, { build: "b1b2c3d4e5f60718.111111111111.111111111111", compat: 2, bundle: "b" });
  await personA.waitForFunction(() => window.__FIXTURE_BUILD__ === "b1b2c3d4e5f60718.111111111111.111111111111", undefined, {
    timeout: 20_000,
  });
  await expect(personA.getByLabel("Purchase order")).toHaveValue("PO-DRAFT-1");
  await expect(personA.getByLabel("Amount")).toHaveValue("500");
  await expect(personA.getByLabel("Approval code")).toHaveValue("");
  // What keeps the draft theirs: on a page that names nobody, it could reach whoever signs in next.
  await expect(personA.locator("#root")).toHaveAttribute("data-person-id", /^usr_/);
});

test("new-build: an idle open page reaches the new stamp within 60 s", async ({ browser }) => {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    baseURL: APP_BASE,
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  await signInApp(page, subjectOf("usr_build"));
  await page.goto(APP_BASE);
  await expect(page.getByTestId("invoices-page")).toBeVisible({ timeout: 15_000 });
  // eslint-disable-next-line actionspace/no-playwright-sleep -- the live client's 30 s idle wait before a reload runs on the real clock
  await page.waitForTimeout(31_000);
  await deploy(admin, { build: "c1b2c3d4e5f60718.222222222222.222222222222", compat: 2, bundle: "a" });
  await page.waitForFunction(() => window.__FIXTURE_BUILD__ === "c1b2c3d4e5f60718.222222222222.222222222222", undefined, {
    timeout: 60_000,
  });
  await context.close();
});

test("create-form: a browser create writes, names what to correct, and leaves the form clean", async ({ browser }) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: APP_BASE, viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await signInApp(page, subjectOf("usr_create_form"));
  await page.goto(APP_BASE);
  await expect(page.getByTestId("invoices-page")).toBeVisible({ timeout: 15_000 });
  await expectNoAxeViolations(page, SHIPPED.fixture);
  await expect(page).toHaveTitle("Invoices · Fixture app");
  // The document is noindex in every environment, metadata and header alike.
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
  const form = page.getByTestId("invoice-create");

  // A refused create says what to correct, never the status code.
  await page.getByLabel("Purchase order").fill("PO-FORM-1");
  await page.getByLabel("Amount").fill("1234");
  await page.getByLabel("Currency").fill("usd");
  await form.getByRole("button", { name: "Create" }).click();
  const refusal = page.getByTestId("create-error");
  await expect(refusal).toContainText("a currency is three upper-case letters", { timeout: 15_000 });
  await expect(refusal).not.toContainText("422");
  await expect(page.getByLabel("Currency")).toBeFocused();
  await expectNoAxeViolations(page, SHIPPED.fixture);

  // A new build reaches the page while the form is dirty, which holds the
  // reload back. The successful create is what lets it run: the reset comes
  // first, so markSaved makes the cleared form the clean baseline.
  await deploy(admin, { build: "e1b2c3d4e5f60718.444444444444.444444444444", compat: 2, bundle: "b" });
  await page.getByLabel("Currency").fill("USD");
  await form.getByRole("button", { name: "Create" }).click();
  await expect(page.getByText("PO-FORM-1")).toBeVisible({ timeout: 15_000 });
  // The amount typed is the amount the list prints, in dollars and not cents.
  await expect(page.locator("li", { hasText: "PO-FORM-1" })).toContainText("USD 1234.00");
  // The state reads as a label, never the API's raw enum.
  await expect(page.locator("li", { hasText: "PO-FORM-1" }).getByText("Draft")).toBeVisible();
  await expect(page.getByLabel("Purchase order")).toHaveValue("");
  await expect(page.getByLabel("Amount")).toHaveValue("");
  await page.waitForFunction(() => window.__FIXTURE_BUILD__ === "e1b2c3d4e5f60718.444444444444.444444444444", undefined, {
    timeout: 60_000,
  });
  await expect(page.getByText("PO-FORM-1")).toBeVisible({ timeout: 15_000 });
  await context.close();
});
