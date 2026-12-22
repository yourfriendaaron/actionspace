// @vitest-environment happy-dom
/**
 * The fixture SPA's screens (`journeys/ui`): the create form sends an invoice
 * once however often it is pressed, reads an amount as a person writes it, and
 * says and marks what to correct; the wall display keeps what it shows through
 * a failed session poll; each page has a title of its own.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, type FunctionComponent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// By path, so the browser modules and their DOM lib stay out of the test tree's type check.
const UI = join(dirname(fileURLToPath(import.meta.url)), "..", "journeys", "ui", "src");
const { App } = (await import(join(UI, "App.tsx"))) as { App: FunctionComponent };

/** The page's elements, as far as this test reads them: the test tree has no DOM lib. */
interface Element {
  value: string;
  textContent: string;
  getAttribute(name: string): string | null;
  querySelector(selector: string): Element | null;
  querySelectorAll(selector: string): Iterable<Element>;
  append(child: Element): void;
  remove(): void;
  click(): void;
  focus(): void;
}
/** The happy-dom window vitest installs as the global scope. */
const page = globalThis as unknown as {
  document: { title: string; body: Element; activeElement: Element | null; createElement(tag: string): Element };
  history: { replaceState(state: null, title: string, path: string): void };
};
const document = page.document;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const invoice = (reference: string, amount_minor: number, currency: string) => ({
  id: `inv_${reference}`,
  reference,
  purchase_order_id: reference,
  state: "draft",
  amount_minor,
  currency,
  created_at: "2026-05-08T10:00:00.000Z",
});

type Answer = (init: RequestInit) => Response | Promise<Response>;
/** What each route answers; a route left out waits open, as the live layer's change read does here. */
let routes: Record<string, Answer>;
let sent: { path: string; body: unknown; key: string | null }[];
let root: Root | undefined;
let host: Element;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  // The poll's backoff drawn at its longest, so a wait passed below covers it.
  vi.spyOn(Math, "random").mockReturnValue(0.999);
  sent = [];
  routes = { "GET /v1/invoices": () => json(200, { items: [] }) };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input), "https://invoices.example");
    const method = init.method ?? "GET";
    if (method === "POST") {
      sent.push({
        path: pathname,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
        key: new Headers(init.headers).get("idempotency-key"),
      });
    }
    return routes[`${method} ${pathname}`]?.(init) ?? new Promise<Response>(() => {});
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  page.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const pass = (ms: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

async function open(path: string): Promise<void> {
  page.history.replaceState(null, "", path);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host as unknown as Parameters<typeof createRoot>[0]);
  await act(async () => root!.render(createElement(App)));
  await pass(50);
}

const text = (testid: string): string | undefined => host.querySelector(`[data-testid="${testid}"]`)?.textContent;
const field = (name: string): Element => host.querySelector(`input[name="${name}"]`)!;
const submit = () => host.querySelector('[data-testid="invoice-create"] button')!;
const press = (): Promise<void> => act(async () => submit().click());

function fill(values: Record<string, string>): void {
  for (const [name, value] of Object.entries(values)) field(name).value = value;
}

describe("the create form", () => {
  it("sends one create for two presses, and says it is under way without dropping focus", async () => {
    let answer: (response: Response) => void = () => undefined;
    routes["POST /v1/invoices"] = () => new Promise<Response>((resolve) => (answer = resolve));
    await open("/");
    fill({ purchase_order_id: "PO-1", amount_minor: "12.34", currency: "USD" });
    submit().focus();
    await press();
    await press();
    expect(sent).toHaveLength(1);
    expect(submit().getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(submit());
    await act(async () => answer(json(201, invoice("PO-1", 1234, "USD"))));
    expect(submit().getAttribute("aria-disabled")).toBe("false");
    expect(host.querySelector('form [role="status"]')?.textContent).toBe("The invoice was created.");
    expect(field("purchase_order_id").value).toBe("");
  });

  it("says when no answer came, and sends the same invoice again under the same key", async () => {
    let answers = 0;
    routes["POST /v1/invoices"] = () => {
      answers += 1;
      if (answers === 1) throw new TypeError("network down");
      return json(201, invoice("PO-2", 500, "USD"));
    };
    await open("/");
    fill({ purchase_order_id: "PO-2", amount_minor: "5" });
    await press();
    expect(host.querySelector('form [role="alert"]')?.textContent).toContain("No answer came back");
    await press();
    fill({ purchase_order_id: "PO-2", amount_minor: "5" });
    await press();
    const keys = sent.map((each) => each.key);
    expect(keys[0]).toMatch(/^\S{1,255}$/);
    expect(keys[1]).toBe(keys[0]);
    // The next invoice, though it reads the same, is another one.
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("sends the amount in the currency's own minor units, and refuses more decimals than it has", async () => {
    routes["POST /v1/invoices"] = () => json(201, invoice("PO-3", 1, "USD"));
    await open("/");
    for (const [amount, currency] of [["12.34", "USD"], ["1200", "JPY"], ["1.234", "KWD"]] as const) {
      fill({ purchase_order_id: "PO-3", amount_minor: amount, currency });
      await press();
    }
    expect(sent.map((each) => (each.body as { amount_minor: number }).amount_minor)).toEqual([1234, 1200, 1234]);

    fill({ purchase_order_id: "PO-3", amount_minor: "12.5", currency: "JPY" });
    await press();
    expect(sent).toHaveLength(3);
    expect(text("create-error")).toBe("The invoice was not created. Correct Amount: JPY is written with no decimals.");
  });

  it("names a refused field by its label, marks it, and moves focus to it", async () => {
    routes["POST /v1/invoices"] = () =>
      json(422, { code: "invalid_input", errors: [{ path: "currency", message: "a currency is three upper-case letters" }] });
    await open("/");
    const alert = host.querySelector('form [role="alert"]');
    expect(alert?.textContent).toBe("");
    fill({ purchase_order_id: "PO-4", amount_minor: "5", currency: "usd" });
    await press();
    // The region that stood before the press is the one the words land in.
    expect(alert?.textContent).toBe("The invoice was not created. Correct Currency: a currency is three upper-case letters.");
    const currency = field("currency");
    expect(document.activeElement).toBe(currency);
    expect(currency.getAttribute("aria-invalid")).toBe("true");
    expect(host.querySelector(`#${currency.getAttribute("aria-describedby")!}`)?.textContent).toBe(alert?.textContent);
  });
});

describe("the invoices list", () => {
  it("prints each amount with its currency's decimals", async () => {
    routes["GET /v1/invoices"] = () =>
      json(200, { items: [invoice("PO-A", 1234, "USD"), invoice("PO-B", 1200, "JPY"), invoice("PO-C", 1234, "KWD")] });
    await open("/");
    expect([...host.querySelectorAll('[data-testid="invoices"] li span:first-of-type')].map((each) => each.textContent)).toEqual(["USD 12.34", "JPY 1200", "KWD 1.234"]);
  });
});

describe("the invoices list, read again", () => {
  // Every change read reports the list changed, so the live layer reads it again behind what is shown.
  beforeEach(() => {
    routes["GET /v1/changes"] = () => json(200, { cursor: "7", changed: ["billing.invoice"] });
    routes["GET /v1/invoices"] = () => json(200, { items: [invoice("PO-A", 1234, "USD")] });
  });

  it("keeps the invoices when the app is briefly down", async () => {
    await open("/");
    routes["GET /v1/invoices"] = () => json(503, {});
    await pass(60_000);
    expect(text("invoices")).toContain("PO-A");
  });

  it.each([403, 404])("takes the invoices off the screen when the app answers %i, and keeps them off while it is down", async (status) => {
    await open("/");
    expect(text("invoices")).toContain("PO-A");
    routes["GET /v1/invoices"] = () => json(status, {});
    await pass(60_000);
    expect(text("invoices")).toBe("");
    expect(text("invoices-error")).toBe("The invoices could not be read.");
    routes["GET /v1/invoices"] = () => json(503, {});
    await pass(60_000);
    expect(text("invoices")).toBe("");
  });
});

describe("the wall display", () => {
  const enrolled = () => json(200, { state: "enrolled", scopes: ["invoices:read"] });

  it.each([
    ["a refused poll", () => json(503, {})],
    ["a poll that reached nothing", () => Promise.reject(new TypeError("network down"))],
    ["a kernel the app could not reach", () => json(200, { state: "unavailable" })],
    ["a token the app could not read", () => json(200, { state: "enrolled" })],
  ] as [string, Answer][])("keeps the invoices through %s, and lets them go once five minutes pass unanswered", async (_name, failing) => {
    routes["GET /api/display/session"] = enrolled;
    routes["GET /v1/invoices"] = () => json(200, { items: [invoice("PO-WALL", 100, "USD")] });
    await open("/display");
    expect(text("invoices")).toContain("PO-WALL");

    routes["GET /api/display/session"] = failing;
    await pass(12_000);
    expect(text("invoices")).toContain("PO-WALL");
    await pass(15 * 60_000);
    expect(text("invoices")).toBeUndefined();
    expect(host.querySelector("h1")?.textContent).toBe("Invoices");
    expect(text("display-unavailable")).toBe("This screen cannot show the invoices right now. It tries again on its own.");

    routes["GET /api/display/session"] = enrolled;
    await pass(15 * 60_000);
    await pass(1_000);
    expect(text("invoices")).toContain("PO-WALL");
  });

  it("reads the changes as soon as it is granted the list, however long it waited without a session", async () => {
    let granted = false;
    let changeReads = 0;
    routes["GET /v1/changes"] = () => {
      if (!granted) return json(401, {});
      changeReads += 1;
      return json(200, { cursor: "7", changed: [] });
    };
    routes["GET /api/display/session"] = () =>
      granted ? enrolled() : json(200, { state: "pending", user_code: "WXYZ-1234", interval: 5 });
    await open("/display");
    // Each refused change read lengthens the live layer's wait, up to five minutes.
    await pass(20 * 60_000);
    expect(text("display-user-code")).toBe("WXYZ-1234");
    granted = true;
    await pass(7_000);
    expect(text("invoices")).toBeDefined();
    expect(changeReads).toBeGreaterThan(0);
  });

  it("shows a new code at once when its session ended", async () => {
    routes["GET /api/display/session"] = enrolled;
    await open("/display");
    routes["GET /api/display/session"] = () => json(200, { state: "not_enrolled" });
    routes["POST /api/display/enroll"] = () => json(200, { state: "pending", user_code: "WXYZ-1234", interval: 5 });
    await pass(12_000);
    expect(text("display-user-code")).toBe("WXYZ-1234");
  });

  it("lets the invoices go at once when its session ended and no new code can be had", async () => {
    routes["GET /api/display/session"] = enrolled;
    routes["GET /v1/invoices"] = () => json(200, { items: [invoice("PO-WALL", 100, "USD")] });
    await open("/display");
    expect(text("invoices")).toContain("PO-WALL");
    routes["GET /api/display/session"] = () => json(200, { state: "not_enrolled" });
    routes["POST /api/display/enroll"] = () => json(503, {});
    await pass(12_000);
    expect(text("invoices")).toBeUndefined();
    expect(text("display-unavailable")).toContain("cannot show the invoices");
  });
});

describe("the page title", () => {
  it.each([
    ["/", "Invoices · Fixture app"],
    ["/display", "Invoices screen · Fixture app"],
    ["/agent-tasks/tsk_1", "Agent task · Fixture app"],
  ])("names the page at %s", async (path, title) => {
    await open(path);
    expect(document.title).toBe(title);
  });
});
