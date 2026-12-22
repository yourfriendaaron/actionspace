/// <reference lib="dom" />
/**
 * The spec's journeys against their own fixture stack: a hidden tab, no leak,
 * the invite form's people directory, the kernel's header on every page with
 * its served logo and its phone layout, the fixture app's own header and
 * favicons, the admin's themes and selects, the live task view and the
 * registry's pause-all, and the admin pages' motion. Each page the journeys
 * reach passes axe at WCAG 2.1 AA (`DSN-23`). The display journeys are in
 * `display.spec.ts` and the deploy journeys in `deploys.spec.ts`.
 *
 * The timing bound is the spec's: 5 s for a shown tab. The journeys run in
 * order on one stack (`stack-process.ts`), beside the other spec files'
 * groups in their own workers (`playwright.config.ts`).
 */

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { expectNoAxeViolations, expectNoSideScroll } from "@yourfriendaaron/design-system/layout";
import { APP_BASE, AUTOMATIC_PERSON, ISSUER, PEOPLE, subjectOf } from "./constants.js";
import { useStack } from "./stack-process.js";
import {
  kernelThemes,
  landRound,
  openPeople,
  openRegistry,
  setVisibility,
  SHIPPED,
  signInApp,
  startAgentTask,
  visiblePollInterval,
} from "./support.js";

test.describe.configure({ mode: "serial" });
useStack();

/** Carbon's tokens as each theme resolves them: g10's and g100's background, first layer and primary text. */
const CARBON = {
  g10: { background: "rgb(244, 244, 244)", layer01: "rgb(255, 255, 255)", text: "rgb(22, 22, 22)" },
  g100: { background: "rgb(22, 22, 22)", layer01: "rgb(38, 38, 38)", text: "rgb(244, 244, 244)" },
} as const;

/** The page's painted background and colour scheme, from its root element. */
async function rootLook(page: Page): Promise<{ background: string; scheme: string }> {
  return page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return { background: style.backgroundColor, scheme: style.colorScheme };
  });
}

/** The admin's tabs, each with its page; the settings page, the gear's, is not a tab. */
const ADMIN_TABS: readonly (readonly [string, string])[] = [
  ["Home", "/"],
  ["Authorization", "/admin/authorization"],
  ["Displays", "/admin/displays"],
  ["Audit log", "/admin/audit"],
  ["Spend", "/admin/spend"],
  ["Cloud agents", "/admin/agents"],
  ["Kill switch", "/admin/kill-switch"],
];
const ADMIN_PAGES = ADMIN_TABS.map(([, path]) => path);

let admin: Page;
let personA: Page;
let personB: Page;
let closePeople: () => Promise<void> = async () => {};

test.beforeAll(async ({ browser }) => {
  ({ admin, personA, personB, close: closePeople } = await openPeople(browser));
});

test.afterAll(async () => {
  await closePeople();
});

test("hidden-tab: a hidden page reads nothing until shown, then catches up within 5 s", async () => {
  // The interval comes from the client's own visible polls, so the hidden wait
  // is longer than one by construction.
  const visible = await visiblePollInterval(personA);
  const hiddenMs = Math.max(20_000, visible + 5_000);
  await setVisibility(personA, "hidden");
  // Count what the page starts once it is hidden: a change read or a list read
  // is exactly what a hidden page must not send.
  const started: string[] = [];
  const count = (request: { url(): string }): void => {
    if (/\/v1\/(?:changes|invoices)(?:\?|$)/.test(request.url())) started.push(request.url());
  };
  personA.on("request", count);
  const created = await personB.request.post(`${APP_BASE}/v1/invoices`, {
    headers: { origin: APP_BASE },
    data: { purchase_order_id: "PO-HIDDEN-1", amount_minor: 800, currency: "USD" },
  });
  expect(created.status()).toBe(201);
  try {
    // eslint-disable-next-line actionspace/no-playwright-sleep -- the span a hidden page reads nothing for is what this asserts, on the real clock
    await personA.waitForTimeout(hiddenMs);
    expect(started).toEqual([]);
    await expect(personA.getByText("PO-HIDDEN-1")).toHaveCount(0);
    await setVisibility(personA, "visible");
    await expect(personA.getByText("PO-HIDDEN-1")).toBeVisible({ timeout: 5_000 });
  } finally {
    personA.off("request", count);
    await setVisibility(personA, "visible");
  }
});

test("no-leak: list_changes names no type the caller cannot read", async ({ browser }) => {
  // A caller allowed to write both watched types leaves one mark for each.
  const writerContext = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: APP_BASE });
  const writer = await writerContext.newPage();
  await signInApp(writer, subjectOf("usr_writer"));
  const invoiceResponse = await writer.request.post(`${APP_BASE}/v1/invoices`, {
    headers: { origin: APP_BASE },
    data: { purchase_order_id: "PO-NOLEAK-1", amount_minor: 100, currency: "USD" },
  });
  expect(invoiceResponse.status()).toBe(201);
  const invoice = (await invoiceResponse.json()) as { id: string };
  const auditResponse = await writer.request.post(`${APP_BASE}/v1/invoice-audit`, {
    headers: { origin: APP_BASE },
    data: { invoice_id: invoice.id, note: "no-leak" },
  });
  expect(auditResponse.status()).toBe(201);

  // A reader who can read billing.invoice but not billing.invoice_audit asks from the
  // horizon's floor, which would name every readable requested type.
  const readerContext = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: APP_BASE });
  const reader = await readerContext.newPage();
  await signInApp(reader, subjectOf("usr_read_only"));
  const response = await reader.request.get(
    `${APP_BASE}/v1/changes?cursor=0&types=billing.invoice,billing.invoice_audit`,
    { headers: { accept: "application/json" } },
  );
  expect(response.status()).toBe(200);
  const body = (await response.json()) as { cursor: string; changed: string[] };
  expect(body.changed).toContain("billing.invoice");
  expect(body.changed).not.toContain("billing.invoice_audit");

  // The positive control: the writer's audit scope makes the same read name it.
  const audited = await writer.request.get(
    `${APP_BASE}/v1/changes?cursor=0&types=billing.invoice,billing.invoice_audit`,
    { headers: { accept: "application/json" } },
  );
  expect(audited.status()).toBe(200);
  expect(((await audited.json()) as { changed: string[] }).changed).toContain("billing.invoice_audit");

  await writerContext.close();
  await readerContext.close();
});

test("header-app: the fixture app wears the header with its own name, its tab marked and Sign out, and its own favicons served without a session", async ({ playwright }) => {
  await personA.goto(APP_BASE);
  await expect(personA.getByTestId("invoices-page")).toBeVisible({ timeout: 15_000 });
  const header = personA.locator(".as-ds-app-header");
  await expect(header.getByRole("link", { name: "invoices", exact: true })).toHaveAttribute("href", "/");
  const current = header.getByRole("navigation", { name: "Sections" }).locator('[aria-current="page"]');
  await expect(current).toHaveCount(1);
  await expect(current).toContainText("Invoices");
  const signOut = header.locator("form.as-ds-app-header__sign-out");
  await expect(signOut).toHaveAttribute("action", "/auth/logout");
  await expect(signOut).toHaveAttribute("method", "post");
  await expect(header.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(personA.locator('link[rel="icon"]')).toHaveCount(2);
  await expect(personA.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute("href", "/favicon.svg");
  await expect(personA.locator('link[rel="icon"][type="image/x-icon"]')).toHaveAttribute("href", "/favicon.ico");
  await expectNoAxeViolations(personA, SHIPPED.fixture);

  const anonymous = await playwright.request.newContext({ ignoreHTTPSErrors: true });
  try {
    for (const [path, type] of [["/favicon.svg", "image/svg+xml"], ["/favicon.ico", "image/x-icon"]] as const) {
      const app = await anonymous.get(`${APP_BASE}${path}`, { maxRedirects: 0 });
      expect(app.status(), path).toBe(200);
      expect(app.headers()["content-type"], path).toBe(type);
      expect(app.headers()["cache-control"], path).toBe("public, max-age=31536000, immutable");
      // The app's tab is told apart from the kernel's.
      const kernel = await anonymous.get(`${ISSUER}${path}`);
      expect((await app.body()).equals(await kernel.body()), path).toBe(false);
    }
  } finally {
    await anonymous.dispose();
  }

  await personA.setViewportSize({ width: 375, height: 800 });
  try {
    await expect(header.getByRole("link", { name: "invoices", exact: true })).toBeVisible();
    expect(await personA.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  } finally {
    await personA.setViewportSize({ width: 1280, height: 800 });
  }
});

test("header-admin: every admin page shows the logo, admin, its tab marked, the gear and Sign out, and no side navigation", async () => {
  const tabs = ADMIN_TABS;
  const header = admin.locator(".as-ds-app-header");
  const sections = header.getByRole("navigation", { name: "Sections" });
  for (const [label, path] of tabs) {
    await admin.goto(`${ISSUER}${path}`);
    await expect(admin.locator("main")).toBeVisible({ timeout: 15_000 });
    const brand = header.getByRole("link", { name: "admin", exact: true });
    await expect(brand).toBeVisible();
    // The logo has loaded, at the 16 px it is drawn.
    expect(await brand.locator("img").evaluate((img: HTMLImageElement) => [img.complete && img.naturalWidth > 0, img.getBoundingClientRect().height])).toEqual([true, 16]);
    await expect(sections.getByRole("link")).toHaveCount(tabs.length);
    await expect(sections.locator('[aria-current="page"]'), path).toHaveCount(1);
    await expect(sections.locator('[aria-current="page"]'), path).toContainText(label);
    await expect(header.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/admin/settings");
    await expect(header.getByRole("button", { name: "Sign out" })).toBeVisible();
    // The header's side menu is for below lg; at this width no side navigation shows.
    await expect(admin.locator(".cds--side-nav:visible")).toHaveCount(0);
  }
});

test("header-phone: at 375 px the admin's tabs and Sign out are in the side menu, which opens with no script, and the page does not scroll sideways", async () => {
  await admin.setViewportSize({ width: 375, height: 800 });
  try {
    await admin.goto(`${ISSUER}/admin/kill-switch`);
    await expect(admin.locator("main")).toBeVisible({ timeout: 15_000 });
    const header = admin.locator(".as-ds-app-header");
    await expect(header.getByRole("navigation", { name: "Sections" })).toBeHidden();
    await expect(header.locator("form.as-ds-app-header__sign-out")).toBeHidden();
    expect(await admin.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);

    // The admin's pages are server-rendered and never hydrate: the menu opens by its popover alone.
    await header.getByRole("button", { name: "Menu" }).click();
    const menu = header.getByRole("navigation", { name: "Menu" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("link")).toHaveCount(ADMIN_TABS.length);
    await expect(menu.locator('[aria-current="page"]')).toContainText("Kill switch");
    await expect(menu.getByRole("button", { name: "Sign out" })).toBeVisible();
    await admin.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  } finally {
    await admin.setViewportSize({ width: 1280, height: 800 });
  }
});

test("header-phone-brand: at 320 and 375 px the admin's header beside the local marker shows its logo whole and admin whole or not at all", async () => {
  // Catches as-k5hj: on a phone the brand shrank to the room the local marker and the actions left, so its box cut the
  // logo, and the name ellipsized beside it: the pair read as a truncated wordmark.
  try {
    for (const width of [320, 375]) {
      await admin.setViewportSize({ width, height: 812 });
      await admin.goto(`${ISSUER}/admin/kill-switch`);
      await expect(admin.locator("main")).toBeVisible({ timeout: 15_000 });
      const header = admin.locator(".as-ds-app-header");
      await expect(header.locator(".as-ds-app-header__marker")).toBeVisible();
      const brand = header.getByRole("link", { name: "admin", exact: true });
      await expect(brand).toBeVisible();
      const fit = await brand.evaluate((link: HTMLElement) => {
        const logo = link.querySelector("img") as HTMLImageElement;
        const name = link.querySelector(".as-ds-app-header__name") as HTMLElement;
        const clip = (logo.parentElement as HTMLElement).getBoundingClientRect();
        const drawn = logo.getBoundingClientRect();
        const shown = name.getBoundingClientRect().width > 1;
        return {
          loaded: logo.complete && logo.naturalWidth > 0,
          logoWidth: Math.round(drawn.width) === Number(logo.getAttribute("width")),
          logoInside: drawn.left >= clip.left - 0.5 && drawn.right <= clip.right + 0.5,
          name: shown ? (name.scrollWidth > name.clientWidth ? "cut" : "whole") : "hidden",
        };
      });
      expect(fit, String(width)).toMatchObject({ loaded: true, logoWidth: true, logoInside: true });
      expect(["whole", "hidden"], String(width)).toContain(fit.name);
      await expectNoSideScroll(admin, { widths: [width] });
    }
  } finally {
    await admin.setViewportSize({ width: 1280, height: 800 });
  }
});

test("admin-phone: every admin page, settings included, fits 375 px with no sideways scroll", async () => {
  // Every page is measured, so one run names each page that scrolls and what sticks out on it (`DSN-21`).
  const sideways: string[] = [];
  for (const path of [...ADMIN_PAGES, "/admin/settings"]) {
    await admin.goto(`${ISSUER}${path}`);
    await expect(admin.locator("main")).toBeVisible({ timeout: 15_000 });
    try {
      await expectNoSideScroll(admin, { widths: [375] });
    } catch (error) {
      sideways.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  expect(sideways).toEqual([]);
});

/** What a document's reveal ran: whether a view transition revealed it, and its root animations' durations. */
interface RevealMotion {
  transition: boolean;
  root: { pseudo: string; duration: number }[];
}

/** Records, on every document the page loads, what its reveal ran (`RevealMotion`) as `window.__reveal`. */
async function recordReveals(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const slot = window as unknown as { __reveal?: RevealMotion };
    addEventListener("pagereveal", (event) => {
      const transition = (event as Event & { viewTransition?: ViewTransition | null }).viewTransition ?? null;
      if (transition === null) {
        slot.__reveal = { transition: false, root: [] };
        return;
      }
      void transition.ready.then(
        () => {
          slot.__reveal = {
            transition: true,
            root: document
              .getAnimations()
              .map((animation) => animation.effect)
              .filter((effect): effect is KeyframeEffect => effect instanceof KeyframeEffect && (effect.pseudoElement ?? "").endsWith("(root)"))
              .map((effect) => ({ pseudo: effect.pseudoElement ?? "", duration: Number(effect.getTiming().duration) })),
          };
        },
        () => {
          slot.__reveal = { transition: true, root: [] };
        },
      );
    });
  });
}

/** Follows the header's Audit log tab and returns what the audit page's reveal ran. */
async function revealOfAuditTab(page: Page): Promise<RevealMotion> {
  await page.locator(".as-ds-app-header").getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Audit log" }).click();
  await page.waitForURL(`${ISSUER}/admin/audit`);
  let reveal: RevealMotion | undefined;
  await expect
    .poll(async () => {
      reveal = await page.evaluate(() => (window as unknown as { __reveal?: RevealMotion }).__reveal);
      return reveal !== undefined;
    })
    .toBe(true);
  return reveal as RevealMotion;
}

/**
 * Toggles a native disclosure by its summary and returns what its content
 * (`::details-content`) moved through, read from its computed style on every
 * frame from before the click until two frames after the toggle draw alike:
 * `block-size` and `opacity` when a frame drew a value between the closed and
 * open ones, `content-visibility` when it stayed drawn while closing, and
 * `overflow` when it stayed clipped while opening. Chromium lists no
 * `::details-content` transition in `getAnimations` or its transition events,
 * so the frames are the evidence.
 */
async function disclosureMotion(details: ReturnType<Page["locator"]>): Promise<string[]> {
  const wasOpen = await details.evaluate((element) => (element as HTMLDetailsElement).open);
  const sampled = details.evaluate(
    (element, before) =>
      new Promise<string[]>((resolve) => {
        const disclosure = element as HTMLDetailsElement;
        const read = () => {
          const style = getComputedStyle(disclosure, "::details-content");
          return { height: Number.parseFloat(style.blockSize) || 0, opacity: Number(style.opacity), visibility: style.contentVisibility, overflow: style.overflow };
        };
        const start = read();
        const frames: ReturnType<typeof read>[] = [];
        let last = "";
        let alike = 0;
        const between = (value: number, from: number, to: number) => value > Math.min(from, to) + 0.5 && value < Math.max(from, to) - 0.5;
        const frame = () => {
          const now = read();
          if (disclosure.open !== before) frames.push(now);
          const key = JSON.stringify(now);
          alike = disclosure.open !== before && key === last ? alike + 1 : 0;
          last = key;
          if (alike < 2) {
            requestAnimationFrame(frame);
            return;
          }
          const end = now;
          const moved = new Set<string>();
          for (const seen of frames) {
            if (between(seen.height, start.height, end.height)) moved.add("block-size");
            if (seen.opacity > Math.min(start.opacity, end.opacity) + 0.01 && seen.opacity < Math.max(start.opacity, end.opacity) - 0.01) moved.add("opacity");
            if (!disclosure.open && seen.visibility === "visible") moved.add("content-visibility");
            if (disclosure.open && seen.overflow === "clip") moved.add("overflow");
          }
          resolve([...moved].sort());
        };
        requestAnimationFrame(frame);
      }),
    wasOpen,
  );
  await details.locator(":scope > summary").click();
  await expect(details).toHaveJSProperty("open", !wasOpen);
  return sampled;
}

test("admin-motion: a tab change cross-fades the page at $duration-fast-02 and a disclosure grows and fades its content, and under reduced motion neither moves", async () => {
  const page = await admin.context().newPage();
  try {
    await recordReveals(page);
    await page.goto(`${ISSUER}/admin/kill-switch`);
    await expect(page.locator("main")).toBeVisible({ timeout: 15_000 });

    // The page change: the root's group, old and new page (the fade and the browser's blend on each) all at Carbon's $duration-fast-02, 110 ms.
    const moving = await revealOfAuditTab(page);
    expect(moving.transition).toBe(true);
    expect([...new Set(moving.root.map((animation) => animation.pseudo))].sort()).toEqual(
      ["::view-transition-group(root)", "::view-transition-new(root)", "::view-transition-old(root)"],
    );
    expect(moving.root.every((animation) => animation.duration === 110), JSON.stringify(moving.root)).toBe(true);

    // A feed row opens and closes its record with height and opacity, as Collapse does.
    const row = page.locator(".admin-feed__row details").first();
    await expect(row).toBeVisible();
    expect(await disclosureMotion(row)).toEqual(["block-size", "opacity", "overflow"]);
    await expect(row.locator(".admin-record")).toBeVisible();
    // Open and still it unclips, so a copy button's tooltip in the record shows whole.
    await expect.poll(() => row.evaluate((element) => getComputedStyle(element, "::details-content").overflow)).toBe("visible");
    expect(await disclosureMotion(row)).toEqual(["block-size", "content-visibility", "opacity"]);
    await expect(row.locator(".admin-record")).toBeHidden();

    // From md up the audit filters show whether or not their disclosure is open; below md it folds them, with the same motion.
    const filters = page.locator("details.admin-filters-disclosure");
    await expect(filters).toHaveJSProperty("open", false);
    await expect(filters.getByLabel("Show")).toBeVisible();
    await page.setViewportSize({ width: 375, height: 800 });
    await expect(filters.getByLabel("Show")).toBeHidden();
    expect(await disclosureMotion(filters)).toEqual(["block-size", "opacity", "overflow"]);
    await expect(filters.getByLabel("Show")).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 800 });

    // Under reduced motion the page changes at once and a disclosure opens in one frame.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${ISSUER}/admin/kill-switch`);
    await expect(page.locator("main")).toBeVisible({ timeout: 15_000 });
    expect((await revealOfAuditTab(page)).root).toEqual([]);
    const still = page.locator(".admin-feed__row details").first();
    expect(await disclosureMotion(still)).toEqual([]);
    await expect(still.locator(".admin-record")).toBeVisible();
  } finally {
    await page.close();
  }
});

test("header: the logo and favicons are served without a session, and /logo.svg is not", async ({ playwright }) => {
  const anonymous = await playwright.request.newContext({ ignoreHTTPSErrors: true });
  try {
    const signedOut = await (await anonymous.get(`${ISSUER}/sign-out`)).text();
    const logo = /<img class="as-ds-app-header__logo" src="(\/logo-[0-9a-f]{12}\.svg)"/.exec(signedOut)?.[1];
    expect(logo).toBeDefined();
    // The brand bar outside admin: the logo and os, no tabs, no gear.
    expect(signedOut).toContain('<span class="as-ds-app-header__name">os</span>');
    expect(signedOut).not.toContain('aria-label="Sections"');
    expect(signedOut).not.toContain('href="/admin/settings"');
    for (const path of [logo as string, "/favicon.svg", "/favicon.ico"]) {
      const response = await anonymous.get(`${ISSUER}${path}`);
      expect(response.status(), path).toBe(200);
      expect(response.headers()["cache-control"], path).toBe("public, max-age=31536000, immutable");
    }
    expect((await anonymous.get(`${ISSUER}/logo.svg`)).status()).toBe(404);
  } finally {
    await anonymous.dispose();
  }
});

test("theme: a dark system shows the admin in g100, the settings page's Light and Dark override it across a reload, and the header's Theme control sets it on the page it is on", async () => {
  const theme = admin.getByRole("group", { name: "Theme" });
  const served = async (): Promise<string> =>
    /<html[^>]*>/.exec(await (await admin.request.get(`${ISSUER}/admin/authorization`)).text())?.[0] ?? "";
  // The fixture's logo is ink: on a dark page it shows only inverted.
  const logoFilter = async (): Promise<string> =>
    admin.locator(".as-ds-app-header__logo").evaluate((img) => getComputedStyle(img).filter);
  await admin.emulateMedia({ colorScheme: "dark" });
  try {
    // No choice yet: Match device follows the dark system. The gear opens settings, You first.
    await admin.goto(`${ISSUER}/admin/authorization`);
    await expect(admin.getByRole("heading", { name: "Screens" })).toBeVisible({ timeout: 15_000 });
    await admin.locator(".as-ds-app-header").getByRole("link", { name: "Settings" }).click();
    await expect(admin).toHaveURL(`${ISSUER}/admin/settings`);
    await expect(admin.locator("main h2, main h3, main h4").first()).toHaveText("You");
    await expect(theme.getByRole("button", { name: "Match device" })).toHaveAttribute("aria-pressed", "true");
    expect(await rootLook(admin)).toEqual({ background: CARBON.g100.background, scheme: "dark" });
    expect(await logoFilter()).toBe("invert(1)");

    // Light overrides the dark system, and holds across a reload: the server
    // sends the page already light, so nothing flashes dark first.
    await theme.getByRole("button", { name: "Light" }).click();
    await expect(admin).toHaveURL(`${ISSUER}/admin/settings`);
    await expect(theme.getByRole("button", { name: "Light" })).toHaveAttribute("aria-pressed", "true");
    expect(await rootLook(admin)).toEqual({ background: CARBON.g10.background, scheme: "light" });
    expect(await logoFilter()).toBe("none");
    await admin.reload();
    expect(await rootLook(admin)).toEqual({ background: CARBON.g10.background, scheme: "light" });
    expect(await served()).toContain('class="cds--g10"');

    // Dark overrides a light system.
    await admin.emulateMedia({ colorScheme: "light" });
    await theme.getByRole("button", { name: "Dark" }).click();
    await expect(theme.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true");
    expect(await rootLook(admin)).toEqual({ background: CARBON.g100.background, scheme: "dark" });
    expect(await served()).toContain('class="cds--g100"');
    expect(await logoFilter()).toBe("invert(1)");
    await expectNoAxeViolations(admin, { themes: ["g100"], applyTheme: async () => {} });

    // The header's Theme control, before Sign out on every page, sets the
    // choice with no script and lands back on the page it was made on.
    await admin.goto(`${ISSUER}/admin/authorization`);
    const header = admin.locator(".as-ds-app-header");
    await header.getByRole("button", { name: "Theme" }).click();
    const choices = header.getByRole("group", { name: "Theme" });
    await expect(choices.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true");
    await expectNoAxeViolations(admin, { themes: ["g100"], applyTheme: async () => {} });
    await choices.getByRole("button", { name: "Light" }).click();
    await expect(admin).toHaveURL(`${ISSUER}/admin/authorization`);
    expect(await rootLook(admin)).toEqual({ background: CARBON.g10.background, scheme: "light" });
  } finally {
    // Back to Match device, which the journeys after this one read in.
    await admin.goto(`${ISSUER}/admin/settings`);
    await theme.getByRole("button", { name: "Match device" }).click();
    await expect(theme.getByRole("button", { name: "Match device" })).toHaveAttribute("aria-pressed", "true");
    await admin.emulateMedia({ colorScheme: null });
  }
  expect(await rootLook(admin)).toEqual({ background: CARBON.g10.background, scheme: "light" });
});

test("theme: every admin page reads in g100 on a dark system, with nothing left white", async () => {
  await admin.emulateMedia({ colorScheme: "dark" });
  try {
    for (const path of ADMIN_PAGES) {
      await admin.goto(`${ISSUER}${path}`);
      await expect(admin.locator("main")).toBeVisible({ timeout: 15_000 });
      expect(await rootLook(admin), path).toEqual({ background: CARBON.g100.background, scheme: "dark" });
      // g10's white first layer is the colour a hard-coded light surface shows.
      const white = await admin.evaluate(() =>
        [...document.querySelectorAll("body *")]
          .filter((element) => element.getClientRects().length > 0 && getComputedStyle(element).backgroundColor === "rgb(255, 255, 255)")
          .map((element) => element.outerHTML.slice(0, 80)),
      );
      expect(white, path).toEqual([]);
      await expectNoAxeViolations(admin, { themes: ["g100"], applyTheme: async () => {} });
    }
  } finally {
    await admin.emulateMedia({ colorScheme: null });
  }
});

test("an admin select opens its list on the page's own layer, light or dark", async () => {
  try {
    for (const [scheme, look] of [["light", CARBON.g10], ["dark", CARBON.g100]] as const) {
      await admin.emulateMedia({ colorScheme: scheme });
      await admin.goto(`${ISSUER}/admin/authorization`);
      const select = admin.locator("#invite-role");
      await expect(select).toBeVisible({ timeout: 15_000 });
      await select.click();
      // A native list is the operating system's and never shows in the page;
      // this one opens in the page, on the theme's first layer (an unchosen option).
      const option = select.locator("option:not(:checked)").first();
      await expect(option).toBeVisible();
      const colours = await option.evaluate((element) => {
        const style = getComputedStyle(element);
        return { background: style.backgroundColor, text: style.color };
      });
      expect(colours).toEqual({ background: look.layer01, text: look.text });
      await admin.keyboard.press("Escape");
    }
  } finally {
    await admin.emulateMedia({ colorScheme: null });
  }
});

// as-cxl.5: the live task view.
test("live-task-view: the requester watches a grant-watcher task's rounds land; the sponsor sees the outline; anyone else is not found", async ({ browser }) => {
  const TASK = "tsk_live_view_1";
  const options = { ignoreHTTPSErrors: true, baseURL: APP_BASE, viewport: { width: 1280, height: 800 } };
  const requesterContext = await browser.newContext(options);
  const requester = await requesterContext.newPage();
  await signInApp(requester, subjectOf("usr_task_requester"));
  await startAgentTask(requester, {
    task_id: TASK,
    agent_sub: "agt_grant_watcher",
    requester_sub: subjectOf("usr_task_requester"),
    sponsor_sub: subjectOf("usr_task_sponsor"),
    maintainer_sub: subjectOf("usr_task_maintainer"),
    plan: "Watch funding grant FG-LIVE-1 until it closes.",
  });

  await requester.goto(`${APP_BASE}/agent-tasks/${TASK}`);
  const page = requester.getByTestId("agent-task-page");
  await expect(requester.getByTestId("agent-task-state")).toHaveText("Working", { timeout: 15_000 });
  await expect(requester).toHaveTitle("Agent task · Fixture app");
  await expect(requester.getByRole("heading", { level: 1 })).toHaveText("Agent task");
  await expect(requester.getByTestId("agent-task-no-steps")).toBeVisible();
  await expect(requester.getByTestId("agent-task-spend")).toHaveText("Nothing spent yet");
  await expectNoAxeViolations(requester, SHIPPED.fixture);

  // Each round shows on the open page as it lands: no reload, the view polls.
  await landRound(requester, {
    task_id: TASK,
    round: 1,
    cost_micro: 1_500,
    acts: [
      { capability: "read_funding_grant", outcome: "done" },
      { capability: "read_purchase_request", outcome: "done" },
    ],
  });
  await expect(page.getByText("Round 1: chose its next acts")).toBeVisible({ timeout: 10_000 });
  await expect(requester.getByTestId("agent-task-acts")).toContainText("Read the funding grant: Done");
  await expect(requester.getByTestId("agent-task-acts")).toContainText("Read the purchase request: Done");

  await landRound(requester, { task_id: TASK, round: 2, cost_micro: 2_000, acts: [{ capability: "stage_purchase_request_hold", outcome: "staged" }] });
  await expect(requester.getByTestId("agent-task-acts")).toContainText("Hold the purchase request: Staged for a person to confirm", { timeout: 10_000 });

  await landRound(requester, { task_id: TASK, round: 3, cost_micro: 500, wait_seconds: 3_600, status: "waiting" });
  await expect(requester.getByTestId("agent-task-state")).toHaveText("Waiting", { timeout: 10_000 });
  await expect(page.getByText("For up to 60 min")).toBeVisible();
  await expect(requester.getByTestId("agent-task-counts")).toHaveText("7 steps, 3 acts, 1 staged, 1 waits");
  await expect(requester.getByTestId("agent-task-spend")).toHaveText("Spent $0.004");
  await expect(requester.getByTestId("agent-task-outline")).toHaveCount(0);
  // No machine identifier reaches the screen (`DSN-07`).
  await expect(page).not.toContainText(TASK);
  await expect(page).not.toContainText("stage_purchase_request_hold");

  // The sponsor and the maintainer see the outline: kinds, tools, outcomes, counts, state and spend, and no step's line.
  for (const sub of [subjectOf("usr_task_sponsor"), subjectOf("usr_task_maintainer")]) {
    const context = await browser.newContext(options);
    const watcher = await context.newPage();
    await signInApp(watcher, sub);
    await watcher.goto(`${APP_BASE}/agent-tasks/${TASK}`);
    await expect(watcher.getByTestId("agent-task-outline")).toBeVisible({ timeout: 15_000 });
    await expect(watcher.getByTestId("agent-task-state")).toHaveText("Waiting");
    await expect(watcher.getByTestId("agent-task-steps")).toContainText("Hold the purchase request");
    await expect(watcher.getByTestId("agent-task-acts")).toContainText("Hold the purchase request: Staged for a person to confirm");
    await expect(watcher.getByTestId("agent-task-counts")).toHaveText("7 steps, 3 acts, 1 staged, 1 waits");
    await expect(watcher.getByTestId("agent-task-spend")).toHaveText("Spent $0.004");
    await expect(watcher.getByTestId("agent-task-page")).not.toContainText("Round 1");
    const outline = (await (await watcher.request.get(`${APP_BASE}/v1/agent-tasks/${TASK}`, { headers: { accept: "application/json" } })).json()) as {
      view: string;
      steps: { summary?: string }[];
    };
    expect(outline.view).toBe("outline");
    expect(outline.steps.every((step) => step.summary === undefined)).toBe(true);
    await context.close();
  }

  // Anyone else is answered 404, as for a task that does not exist, and the page says what to do.
  const strangerContext = await browser.newContext(options);
  const stranger = await strangerContext.newPage();
  await signInApp(stranger, subjectOf("usr_task_stranger"));
  const refused = await stranger.request.get(`${APP_BASE}/v1/agent-tasks/${TASK}`, { headers: { accept: "application/json" } });
  expect(refused.status()).toBe(404);
  const missing = await stranger.request.get(`${APP_BASE}/v1/agent-tasks/tsk_no_such_task`, { headers: { accept: "application/json" } });
  expect(missing.status()).toBe(404);
  await stranger.goto(`${APP_BASE}/agent-tasks/${TASK}`);
  await expect(stranger.getByTestId("agent-task-error")).toContainText("This task is not one you can watch.", { timeout: 15_000 });

  await strangerContext.close();
  await requesterContext.close();
});

// as-cxl.8: the registry-pause-all journey.
test("registry-pause-all: an admin pauses every cloud agent from the registry after a confirmation, then resumes one", async () => {
  await openRegistry(admin);
  const table = admin.getByRole("table", { name: "Every agent" });
  const row = (name: string) => table.getByRole("row").filter({ hasText: name });
  await expect(row("Registry watcher one")).toContainText("Sponsor: Fixture Admin");
  await expect(row("Registry watcher one")).toContainText("1.4.0");
  await expect(row("Registry watcher one")).toContainText("$0.04");
  await expect(row("Registry watcher two")).toContainText("Active");
  await expect(row("Registry watcher three")).toContainText("Paused");

  // An outward act on every app: the press asks first, in place, and asks why.
  await admin.getByRole("button", { name: "Pause every cloud agent…" }).click();
  const confirm = admin.getByRole("group", { name: "Confirm pausing every cloud agent" });
  await expect(confirm).toContainText("Pause all 2 active cloud agents?");
  await confirm.getByRole("link", { name: "Keep them running" }).click();
  await expect(row("Registry watcher one")).toContainText("Active");
  await admin.getByRole("button", { name: "Pause every cloud agent…" }).click();
  await confirm.getByLabel("Why are you pausing them?").fill("Journey: spend spike under review");
  await confirm.getByRole("button", { name: "Pause every cloud agent" }).click();
  await expect(admin.getByText(/Every active cloud agent is paused\./)).toBeVisible({ timeout: 15_000 });
  for (const name of ["Registry watcher one", "Registry watcher two", "Registry watcher three"]) await expect(row(name)).toContainText("Paused");
  await expect(admin.getByText("No active cloud agent is running unpaused.")).toBeVisible();

  // Resume stays per agent: one comes back, the others stay paused.
  await admin.getByRole("button", { name: "Resume Registry watcher one…" }).click();
  await admin.getByRole("group", { name: "Confirm resuming Registry watcher one" }).getByRole("button", { name: "Resume Registry watcher one" }).click();
  await expect(admin.getByText(/Resumed\. The cloud agent can act again/)).toBeVisible({ timeout: 15_000 });
  await expect(row("Registry watcher one")).toContainText("Active");
  await expect(row("Registry watcher two")).toContainText("Paused");
  await expect(admin.getByRole("button", { name: "Pause every cloud agent…" })).toBeVisible();
});

// as-8z3i: the people directory on the invite form.
test("people-directory: typing part of a name offers the person, and the invite keeps their name", async () => {
  await admin.goto(`${ISSUER}/admin/authorization`);
  const field = admin.getByLabel("Invite by email");
  await expect(field).toBeVisible({ timeout: 15_000 });
  await field.pressSequentially("ni");
  const offered = admin.locator('#invite-people option[label="Nick Example, nick@example.com"]');
  await expect(offered).toBeAttached({ timeout: 5_000 });
  await expect(offered).toHaveAttribute("value", "nick@example.com");
  await expectNoAxeViolations(admin, kernelThemes(admin));

  // The browser's own suggestion list is outside the page; choosing an option
  // puts its value in the field, as this fill does.
  await field.fill((await offered.getAttribute("value")) ?? "");
  await expect(admin.locator('input[type="hidden"][name="display_name"]')).toHaveValue("Nick Example");
  await admin.locator("#invite-role").selectOption("invoices.member");
  await admin.getByRole("button", { name: "Invite", exact: true }).click();
  await expect(admin.getByText("Invited. They get the role the first time they sign in.")).toBeVisible({ timeout: 15_000 });

  const matrix = admin.getByRole("table", { name: "People and apps" });
  const row = matrix.getByRole("row").filter({ hasText: "Nick Example" });
  await expect(row).toContainText("nick@example.com");
  await expect(row).toContainText("Not signed in yet");

  await admin.getByRole("button", { name: /^Cancel invite for nick@example\.com/ }).click();
  await expect(admin.getByText("The invite is cancelled.")).toBeVisible({ timeout: 15_000 });
  await expect(matrix.getByText("Nick Example")).toHaveCount(0);
});

// as-z0zb: a cell's choice applies nothing until its row is saved.
test("authorization-row: a choice shows the row's Save and Cancel and sends nothing, Cancel restores it, Save applies it and reads back the new role, a locked cell gives its reason on focus", async () => {
  await admin.goto(`${ISSUER}/admin/authorization`);
  const cell = admin.locator(`#cell-page-${subjectOf("usr_live_a")}-invoices`);
  await expect(cell).toHaveValue("invoices.member", { timeout: 15_000 });
  const save = admin.getByRole("button", { name: "Save usr_live_a's access" });
  await expect(save).toBeHidden();
  const posts: string[] = [];
  const onRequest = (request: { method(): string; url(): string }): void => {
    if (request.method() === "POST") posts.push(request.url());
  };
  admin.on("request", onRequest);
  try {
    await cell.selectOption("invoices.reader");
    await expect(save).toBeVisible();
    await admin.getByRole("button", { name: "Cancel usr_live_a's changes" }).click();
    await expect(cell).toHaveValue("invoices.member");
    await expect(save).toBeHidden();
  } finally {
    admin.off("request", onRequest);
  }
  expect(posts).toEqual([]);

  // as-pbik.8: Save applies the row's choice, says so, and the page reads back the new role.
  const saved = admin.getByText("Role changed. It applies at their next sign-in; their other apps are unchanged.");
  await cell.selectOption("invoices.reader");
  await save.click();
  await expect(saved).toBeVisible({ timeout: 15_000 });
  await expect(cell).toHaveValue("invoices.reader");
  await expect(save).toBeHidden();
  // The person's role goes back, so the journeys after this one meet the stack as seeded.
  await cell.selectOption("invoices.member");
  await save.click();
  await expect(save).toBeHidden({ timeout: 15_000 });
  await expect(saved).toBeVisible();
  await expect(cell).toHaveValue("invoices.member");

  const locked = admin.locator(".admin-cell__value--locked").first();
  await locked.focus();
  await expect(admin.locator(`#${await locked.getAttribute("aria-describedby")}`)).toBeVisible();
  await expectNoAxeViolations(admin, kernelThemes(admin));
});

test("authorization-cells: every cell select fits the longest label its column can show, and the Automatic tag sits under its select, not on it", async () => {
  await admin.goto(`${ISSUER}/admin/authorization`);
  await expect(admin.locator(`#cell-page-${AUTOMATIC_PERSON}-invoices`)).toHaveValue(PEOPLE[AUTOMATIC_PERSON]!.role, { timeout: 15_000 });
  await admin.evaluate(() => document.fonts.ready);
  const cells = await admin.evaluate(() =>
    [...document.querySelectorAll(".admin-cell")].flatMap((cell) => {
      const select = cell.querySelector("select");
      if (select === null) return [];
      const style = getComputedStyle(select);
      const box = select.getBoundingClientRect();
      const tag = cell.querySelector(".cds--tag")?.getBoundingClientRect();
      return [
        {
          id: select.id,
          // The select's text box: what is left for a label once its padding and chevron are taken.
          textBox: box.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth),
          longest: Math.max(...[...cell.querySelectorAll(".admin-cell__sizer > span")].map((label) => label.getBoundingClientRect().width)),
          overlaps: tag !== undefined && tag.top < box.bottom && tag.bottom > box.top && tag.left < box.right && tag.right > box.left,
          tagged: tag !== undefined,
        },
      ];
    }),
  );
  expect(cells.length).toBeGreaterThan(0);
  expect(cells.filter((cell) => cell.tagged).map((cell) => cell.id)).toEqual([`cell-page-${AUTOMATIC_PERSON}-invoices`]);
  expect(cells.filter((cell) => cell.overlaps).map((cell) => cell.id), "an Automatic tag covers its select").toEqual([]);
  for (const cell of cells) {
    expect(cell.textBox, `${cell.id} cuts its label short`).toBeGreaterThanOrEqual(cell.longest);
  }
});
