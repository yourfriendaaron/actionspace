/// <reference lib="dom" />
/**
 * The journeys' shared moves: a person's fixture session, the kernel console,
 * a display's code and enrollment, the deploy swap, and a page's visibility.
 * Both the journey pass and the soak drive the same fixture through these.
 */

import { expect } from "@playwright/test";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { APP_BASE, IDP_BASE, ISSUER, PEOPLE, PERSON_COOKIE, subjectOf } from "./constants.js";

/**
 * Signs the page's browser in to the app as one of `PEOPLE`, the way a person
 * does: the app's `/auth/login`, the kernel's `/authorize`, the identity
 * stand-in, the kernel's consent page on a first sign-in, and back through the
 * app's `/auth/callback` (`IDN-09` 9b).
 */
export async function signInApp(page: Page, sub: string): Promise<void> {
  expect(Object.hasOwn(PEOPLE, sub), `${sub} is not one of the journeys' people`).toBe(true);
  await page.context().addCookies([{ name: PERSON_COOKIE, value: sub, url: IDP_BASE }]);
  await page.goto(`${APP_BASE}/auth/login`);
  await page.waitForURL((url) => url.origin === APP_BASE || url.pathname === "/authorize", { timeout: 30_000 });
  const approve = page.locator('button[name="decision"][value="approve"]');
  if (new URL(page.url()).origin !== APP_BASE && (await approve.count()) > 0) await approve.click();
  await page.waitForURL((url) => url.origin === APP_BASE && !url.pathname.startsWith("/auth/"), { timeout: 30_000 });
}

export async function enterKernel(page: Page): Promise<void> {
  await page.goto(`${ISSUER}/admin/displays`);
  await expect(page.getByText("Enroll a screen")).toBeVisible({ timeout: 30_000 });
}

export async function openDisplay(context: BrowserContext): Promise<{ page: Page; code: string }> {
  const page = await context.newPage();
  await page.goto(`${APP_BASE}/display`);
  const code = page.getByTestId("display-user-code");
  await expect(code).toBeVisible({ timeout: 20_000 });
  return { page, code: (await code.textContent())?.trim() ?? "" };
}

export async function enroll(page: Page, code: string, name: string): Promise<void> {
  await page.goto(`${ISSUER}/admin/displays`);
  await page.locator("#enroll-user-code").fill(code);
  await page.locator("#enroll-name").fill(name);
  await page.getByRole("button", { name: "Enroll" }).click();
  await expect(page.getByText(/Enrolled\. The screen starts reading/)).toBeVisible({ timeout: 20_000 });
}

export async function deploy(page: Page, body: { build: string; compat: number; bundle: "a" | "b" }): Promise<void> {
  const response = await page.request.post(`${APP_BASE}/__test__/deploy`, {
    headers: { origin: APP_BASE },
    data: body,
  });
  expect(response.ok()).toBe(true);
}

export async function setVisibility(page: Page, state: "hidden" | "visible"): Promise<void> {
  await page.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => next,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

/**
 * The live layer's visible poll interval, measured from its own change reads:
 * waits for two, and answers the gap between them. Reading it from the client
 * keeps a wait longer than one poll true when the client's timing changes.
 */
export async function visiblePollInterval(page: Page): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      page.off("request", onRequest);
      reject(new Error("the live layer did not read changes twice"));
    }, 30_000);
    let first: number | undefined;
    const onRequest = (request: { url(): string }): void => {
      if (!/\/v1\/changes(?:\?|$)/.test(request.url())) return;
      const at = Date.now();
      if (first === undefined) {
        first = at;
        return;
      }
      clearTimeout(timer);
      page.off("request", onRequest);
      resolve(at - first);
    };
    page.on("request", onRequest);
  });
}

// as-cxl.5: the live task view's journey seeds a task and lands its rounds through the app's test routes.
export interface JourneyAgentTask {
  task_id: string;
  agent_sub: string;
  requester_sub: string;
  sponsor_sub: string;
  maintainer_sub?: string;
  plan: string;
}

export interface JourneyRound {
  task_id: string;
  round: number;
  cost_micro: number;
  acts?: { capability: string; outcome: "done" | "staged" | "refused" | "held" }[];
  wait_seconds?: number;
  status?: "running" | "waiting" | "completed";
}

export async function startAgentTask(page: Page, task: JourneyAgentTask): Promise<void> {
  const response = await page.request.post(`${APP_BASE}/__test__/agent-tasks`, { headers: { origin: APP_BASE }, data: task });
  expect(response.status()).toBe(204);
}

export async function landRound(page: Page, round: JourneyRound): Promise<void> {
  const response = await page.request.post(`${APP_BASE}/__test__/agent-tasks/rounds`, { headers: { origin: APP_BASE }, data: round });
  expect(response.status()).toBe(204);
}

/**
 * The people each group of journeys opens before its first: the kernel's
 * admin, and two app sessions with the list open. `close` ends their contexts.
 */
export async function openPeople(browser: Browser): Promise<{ admin: Page; personA: Page; personB: Page; close(): Promise<void> }> {
  const options = { ignoreHTTPSErrors: true, baseURL: APP_BASE, viewport: { width: 1280, height: 800 } };
  const contexts: BrowserContext[] = [];
  const close = async (): Promise<void> => {
    for (const context of contexts) await context.close();
  };
  try {
    const adminContext = await browser.newContext(options);
    contexts.push(adminContext);
    const admin = await adminContext.newPage();
    await enterKernel(admin);

    const personAContext = await browser.newContext(options);
    contexts.push(personAContext);
    const personA = await personAContext.newPage();
    await signInApp(personA, subjectOf("usr_live_a"));
    await personA.goto(APP_BASE);
    await expect(personA.getByTestId("invoices-page")).toBeVisible({ timeout: 15_000 });

    const personBContext = await browser.newContext(options);
    contexts.push(personBContext);
    const personB = await personBContext.newPage();
    await signInApp(personB, subjectOf("usr_live_b"));
    await personB.goto(APP_BASE);
    return { admin, personA, personB, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * Axe on a page in each theme it ships: the fixture's screens have one look of
 * their own, so no theme is swapped in; the kernel's admin pages follow the
 * operating system on System, Carbon's g10 when it is light and g100 when it
 * is dark, so each is reached by the system's colour scheme.
 */
export const SHIPPED = {
  fixture: { themes: ["fixture"], applyTheme: async () => {} },
} as const;

export function kernelThemes(page: Page): { themes: string[]; applyTheme: (theme: string) => Promise<void> } {
  return {
    // g10 last, so the page is left in the system's default light.
    themes: ["g100", "g10"],
    applyTheme: async (theme: string) => {
      await page.emulateMedia({ colorScheme: theme === "g100" ? "dark" : "light" });
    },
  };
}

// as-cxl.8: the kernel console's cloud agents page.
export async function openRegistry(page: Page): Promise<void> {
  await page.goto(`${ISSUER}/admin/agents`);
  await expect(page.getByRole("heading", { name: "Cloud agents", exact: true }).first()).toBeVisible({ timeout: 30_000 });
}
