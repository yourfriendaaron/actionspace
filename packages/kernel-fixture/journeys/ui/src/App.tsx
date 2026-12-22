/// <reference lib="dom" />
/** The fixture's one SPA: the invoices list and the create form, the display screen at `/display`, or an agent task's live view at `/agent-tasks/<task id>`; a person's pages under the shared header. */

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { AppHeader, pollWhenVisible, type PollResult } from "@yourfriendaaron/design-system";
import { createLiveClient, LiveClientProvider, useDraft, useHoldReload, useLiveFetch, type LiveClient } from "@yourfriendaaron/design-system/live";
import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { AgentTask } from "./AgentTask.js";
import { decimalsOf, minorUnits, printedAmount } from "./money.js";
import { showsReadFailure } from "./read-abort.js";

declare global {
  interface Window {
    __FIXTURE_BUILD__?: string;
    __FIXTURE_COMPAT__?: number;
  }
}

const BUILD = window.__FIXTURE_BUILD__ ?? "fixture-unknown";
const COMPAT = window.__FIXTURE_COMPAT__ ?? 1;
const RESOURCE_TYPES = ["billing.invoice"] as const;
/** The read scope a display's granted role reaches; until it arrives the list stays off. */
const READ_SCOPE = "invoices:read";
/** The invoice states, as a page reads them; the API's enum never reaches the screen. */
const STATE_LABELS: Readonly<Record<string, string>> = {
  draft: "Draft",
  issued: "Issued",
  void: "Void",
};

interface Invoice {
  id: string;
  reference: string;
  purchase_order_id: string;
  state: string;
  amount_minor: number;
  currency: string;
  created_at: string;
}

interface InvoiceList {
  items: Invoice[];
}

function Invoices({ create }: { create: boolean }) {
  const liveFetch = useLiveFetch();
  const { data, isPending, isError } = useQuery({
    queryKey: ["billing.invoice"],
    queryFn: async (): Promise<InvoiceList> => {
      // Newest first: a screen left running shows what was just written, not the first page of history.
      const response = await liveFetch("/v1/invoices?sort=created_at&order=desc", { headers: { accept: "application/json" } });
      if (!response.ok) throw new Error(`invoices: ${String(response.status)}`);
      return (await response.json()) as InvoiceList;
    },
  });

  return (
    <section data-testid="invoices-page">
      <h1>Invoices</h1>
      {isPending ? <p data-testid="invoices-loading">Loading…</p> : null}
      <div role="alert">{isError ? <p data-testid="invoices-error">The invoices could not be read.</p> : null}</div>
      <ul data-testid="invoices" aria-label="invoices">
        {(data?.items ?? []).map((invoice) => (
          <li key={invoice.id} data-invoice-id={invoice.id}>
            <strong>{invoice.reference}</strong>{" "}
            <span>{printedAmount(invoice.amount_minor, invoice.currency)}</span>{" "}
            <span>{STATE_LABELS[invoice.state] ?? invoice.state}</span>{" "}
            <time dateTime={invoice.created_at}>{invoice.created_at.slice(0, 10)}</time>
          </li>
        ))}
      </ul>
      {create ? <CreateForm /> : null}
    </section>
  );
}

/** Each field's name in the API's refusals, as the form labels it (`DSN-07`). */
const FIELDS = {
  purchase_order_id: "Purchase order",
  amount_minor: "Amount",
  currency: "Currency",
} as const;
type Field = keyof typeof FIELDS;

const isField = (path: unknown): path is Field => typeof path === "string" && Object.hasOwn(FIELDS, path);

/** Why a create did not happen, and the first field to correct when one is named. */
interface CreateRefusal {
  text: string;
  field?: Field;
}

/** The problem envelope's code and issues, as a refusal the person can act on (`ERR-13`). */
function createRefusal(problem: unknown): CreateRefusal {
  const body = (typeof problem === "object" && problem !== null ? problem : {}) as { code?: unknown; errors?: unknown; correlation_id?: unknown };
  if (body.code === "invalid_input" && Array.isArray(body.errors)) {
    const issues = body.errors.filter(
      (issue): issue is { path?: unknown; message: string } =>
        typeof issue === "object" && issue !== null && typeof (issue as { message?: unknown }).message === "string",
    );
    const field = issues.map((issue) => issue.path).find(isField);
    if (issues.length > 0) {
      const corrections = issues.map(({ path, message }) => (isField(path) ? `${FIELDS[path]}: ${message}` : message));
      return { text: `The invoice was not created. Correct ${corrections.join("; ")}.`, ...(field === undefined ? {} : { field }) };
    }
  }
  const quote = typeof body.correlation_id === "string" ? ` If it keeps failing, quote ${body.correlation_id} to an administrator.` : "";
  return { text: `The invoice was not created. Try again.${quote}` };
}

const UNANSWERED: CreateRefusal = {
  text: "No answer came back, so the invoice may not have been created. Press Create again: it is never created twice.",
};

function CreateForm() {
  const liveFetch = useLiveFetch();
  const holdReload = useHoldReload();
  const draft = useDraft("invoice-create");
  const form = useRef<HTMLFormElement | null>(null);
  const [refusal, setRefusal] = useState<CreateRefusal | undefined>();
  const [created, setCreated] = useState(false);
  const [creating, setCreating] = useState(false);
  /** Holds from the press itself, ahead of the render that shows it: a double press sends one create. */
  const sending = useRef(false);
  /** The last create sent and its key, kept until it is answered: the same invoice pressed again is the same create (`API-13`). */
  const attempt = useRef<{ body: string; key: string } | undefined>(undefined);

  // The refusal is announced where it stands; focus goes to the field to correct.
  useEffect(() => {
    if (refusal?.field !== undefined) (form.current?.elements.namedItem(refusal.field) as HTMLInputElement | null)?.focus();
  }, [refusal]);

  async function create(data: FormData): Promise<void> {
    const currency = String(data.get("currency") ?? "");
    const amount = minorUnits(String(data.get("amount_minor") ?? ""), currency);
    if (amount === undefined) {
      const decimals = decimalsOf(currency);
      setRefusal({
        text: `The invoice was not created. Correct Amount: ${currency} is written with ${decimals === 0 ? "no" : `at most ${String(decimals)}`} decimals.`,
        field: "amount_minor",
      });
      return;
    }
    const body = JSON.stringify({ purchase_order_id: String(data.get("purchase_order_id") ?? ""), amount_minor: amount, currency });
    if (attempt.current?.body !== body) attempt.current = { body, key: crypto.randomUUID() };
    let response: Response;
    try {
      response = await liveFetch("/v1/invoices", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "idempotency-key": attempt.current.key },
        body,
      });
    } catch {
      // The person is told, and the key kept makes the next press the same create.
      setRefusal(UNANSWERED);
      return;
    }
    if (!response.ok) {
      // A refusal body that is not JSON is still a refusal; its absence is the sentinel.
      setRefusal(createRefusal(await response.json().catch(() => undefined)));
      return;
    }
    attempt.current = undefined;
    form.current?.reset();
    draft.markSaved();
    // The list follows on its own: the live layer reads the changes once a write of the page's succeeds.
    setCreated(true);
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setCreating(true);
    setRefusal(undefined);
    setCreated(false);
    const release = holdReload("invoice-create");
    void create(new FormData(event.currentTarget)).finally(() => {
      release();
      sending.current = false;
      setCreating(false);
    });
  }

  /** Marks the field a refusal names, and points it at the words. */
  const marked = (field: Field): { "aria-invalid"?: true; "aria-describedby"?: string } =>
    refusal?.field === field ? { "aria-invalid": true, "aria-describedby": "create-refusal" } : {};

  return (
    <form
      ref={(element) => {
        form.current = element;
        draft.ref(element);
      }}
      data-testid="invoice-create"
      onSubmit={submit}
    >
      <h2>New invoice</h2>
      <label>
        Purchase order
        <input name="purchase_order_id" required maxLength={64} {...marked("purchase_order_id")} />
      </label>
      <label>
        Amount
        <input name="amount_minor" type="number" min={0} step="any" required {...marked("amount_minor")} />
      </label>
      <label>
        Currency
        <input name="currency" defaultValue="USD" required maxLength={3} {...marked("currency")} />
      </label>
      <label>
        Approval code
        <input name="approval_code" type="password" autoComplete="off" data-testid="approval-code" />
      </label>
      {/* Disabled to a reader, never to the browser, which would drop the focus it holds. */}
      <button type="submit" aria-disabled={creating}>
        {creating ? "Creating…" : "Create"}
      </button>
      {/* Both regions stand before their words arrive, or a reader misses the first. */}
      <div role="alert">
        {refusal === undefined ? null : (
          <p id="create-refusal" data-testid="create-error">
            {refusal.text}
          </p>
        )}
      </div>
      <div role="status">{created ? <p data-testid="create-done">The invoice was created.</p> : null}</div>
    </form>
  );
}

type DisplayState =
  | { state: "loading" }
  | { state: "pending"; code: string; verification: string; intervalMs: number }
  | { state: "enrolled"; scopes: string[] }
  | { state: "unavailable" };

/** What the BFF's display routes answer: the stored state, never a token or a device code. */
interface DisplayAnswer {
  state: "pending" | "enrolled" | "unavailable" | "not_enrolled";
  user_code?: string;
  verification_uri?: string;
  interval?: number;
  scopes?: string[];
}

/**
 * How long a screen keeps what it shows with no answer to its session poll: a
 * blip leaves the wall as it is, and a screen cut off shows nobody's invoices
 * past the five minutes a suspended one is allowed.
 */
const KEPT_UNANSWERED_MS = 5 * 60_000;

function Display({ live }: { live: LiveClient }) {
  const [display, setDisplay] = useState<DisplayState>({ state: "loading" });
  /** The session poll's cadence, from the enrollment's interval and never under five seconds. */
  const [cadenceMs, setCadenceMs] = useState(5_000);
  const liveFetch = useLiveFetch();

  // The live layer's change reads were refused until this screen had a session, each refusal lengthening its wait:
  // the first is asked for as the list mounts, or a write would go unseen for as long as that wait.
  const readsInvoices = display.state === "enrolled" && display.scopes.includes(READ_SCOPE);
  useEffect(() => {
    if (readsInvoices) live.pollNow();
  }, [live, readsInvoices]);

  // Each answer is a new state, which starts the wait again.
  useEffect(() => {
    if (display.state !== "enrolled" && display.state !== "pending") return undefined;
    const lapse = setTimeout(() => setDisplay({ state: "unavailable" }), KEPT_UNANSWERED_MS);
    return () => clearTimeout(lapse);
  }, [display]);

  useEffect(() => {
    const unanswered = (): void => {
      setDisplay((shown) => (shown.state === "loading" ? { state: "unavailable" } : shown));
    };
    const show = (body: DisplayAnswer): void => {
      if (body.state === "pending" && body.user_code !== undefined) {
        const intervalMs = Math.max(5_000, (body.interval ?? 5) * 1_000);
        setCadenceMs(intervalMs);
        setDisplay({ state: "pending", code: body.user_code, verification: body.verification_uri ?? "", intervalMs });
      } else if (body.state === "enrolled" && body.scopes !== undefined) {
        setDisplay({ state: "enrolled", scopes: body.scopes });
      } else {
        // The kernel did not answer the app, which knows no more than its last answer.
        unanswered();
      }
    };
    const read = async (signal: AbortSignal): Promise<PollResult> => {
      try {
        let response = await liveFetch("/api/display/session", { headers: { accept: "application/json" }, signal });
        if (!response.ok) {
          unanswered();
          return { ok: false };
        }
        let body = (await response.json()) as DisplayAnswer;
        if (body.state === "not_enrolled") {
          // The kernel answered that this screen has no session, so what it shows goes before a new code is had.
          setDisplay({ state: "loading" });
          // The GET is read-only: starting an enrollment is this POST's act.
          response = await liveFetch("/api/display/enroll", { method: "POST", headers: { accept: "application/json" }, signal });
          body = response.ok ? ((await response.json()) as DisplayAnswer) : { state: "unavailable" };
        }
        show(body);
        return { ok: true };
      } catch (error) {
        // A read the poll aborted (hidden, stopped, superseded) changes nothing on screen; one past its deadline does.
        if (showsReadFailure(signal)) unanswered();
        throw error;
      }
    };
    // A new cadence restarts the poll at it.
    return pollWhenVisible(read, { intervalMs: cadenceMs });
  }, [cadenceMs, liveFetch]);

  if (display.state === "enrolled") {
    return (
      <main data-testid="display-enrolled">
        {/* The session poll re-renders this screen; only the live layer refetches the list.
            The list mounts once the granted role's read scope reaches the token, so it
            never takes a change read the kernel refuses. */}
        {readsInvoices ? (
          <Invoices create={false} />
        ) : (
          <p data-testid="display-waiting">
            This screen has no access yet. An admin grants it a role on the kernel's Authorization page.
          </p>
        )}
      </main>
    );
  }
  if (display.state === "pending") {
    return (
      <main>
        <h1>Set up this screen</h1>
        <p>Enter this code on the displays page, then name this screen.</p>
        <p data-testid="display-user-code" className="display-code">
          {display.code}
        </p>
      </main>
    );
  }
  if (display.state === "unavailable") {
    return (
      <main>
        <h1>Invoices</h1>
        <p data-testid="display-unavailable">This screen cannot show the invoices right now. It tries again on its own.</p>
      </main>
    );
  }
  return (
    <main>
      <h1>Set up this screen</h1>
      <p>Loading…</p>
    </main>
  );
}

/** A path segment decoded, or as it stands when it is not valid percent-encoding: the read then answers 404. */
function decodedSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * A person's pages wear the shared header: the app's lowercase name, its pages
 * as tabs and Sign out, the web-session kit's `POST /auth/logout`. The screen
 * at `/display` has no person to sign out, so it has none.
 */
function PersonHeader({ path }: { path: string }) {
  return <AppHeader brand={{ name: "invoices", href: "/" }} tabs={[{ label: "Invoices", href: "/", current: path === "/" }]} signOutAction="/auth/logout" />;
}

function Screen({ live }: { live: LiveClient }) {
  const path = window.location.pathname;
  const task = /^\/agent-tasks\/([^/]+)$/.exec(path);
  const title = path === "/display" ? "Invoices screen" : task === null ? "Invoices" : "Agent task";
  useEffect(() => {
    document.title = `${title} · Fixture app`;
  }, [title]);
  if (path === "/display") return <Display live={live} />;
  return (
    <>
      <PersonHeader path={path} />
      {task?.[1] !== undefined ? (
        <AgentTask taskId={decodedSegment(task[1])} />
      ) : (
        <main>
          <Invoices create />
        </main>
      )}
    </>
  );
}

export function App(): ReactNode {
  const [queryClient] = useState(() => new QueryClient());
  const [live] = useState(() => createLiveClient({ queryClient, build: BUILD, compat: COMPAT, resourceTypes: RESOURCE_TYPES }));
  return (
    <LiveClientProvider client={live}>
      <QueryClientProvider client={queryClient}>
        <Screen live={live} />
      </QueryClientProvider>
    </LiveClientProvider>
  );
}
