/// <reference lib="dom" />
/** The fixture's one SPA: the invoices list and the create form, the display screen at `/display`, or an agent task's live view at `/agent-tasks/<task id>`; a person's pages under the shared header. */

import { QueryClient, useQuery } from "@tanstack/react-query";
import { AppHeader, pollWhenVisible, type PollResult } from "@yourfriendaaron/design-system";
import { LiveProvider, useDraft, useLiveFetch } from "@yourfriendaaron/design-system/live";
import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { AgentTask } from "./AgentTask.js";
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
      {isError ? <p data-testid="invoices-error">The invoices could not be read.</p> : null}
      <ul data-testid="invoices" aria-label="invoices">
        {(data?.items ?? []).map((invoice) => (
          <li key={invoice.id} data-invoice-id={invoice.id}>
            <strong>{invoice.reference}</strong>{" "}
            <span>{`${invoice.currency} ${(invoice.amount_minor / 100).toFixed(2)}`}</span>{" "}
            <span>{STATE_LABELS[invoice.state] ?? invoice.state}</span>{" "}
            <time dateTime={invoice.created_at}>{invoice.created_at.slice(0, 10)}</time>
          </li>
        ))}
      </ul>
      {create ? <CreateForm /> : null}
    </section>
  );
}

/** The problem envelope's code and issues, as a refusal the person can act on (`ERR-13`). */
function createRefusal(problem: unknown): string {
  if (typeof problem === "object" && problem !== null) {
    const body = problem as { code?: unknown; errors?: unknown };
    if (body.code === "invalid_input" && Array.isArray(body.errors)) {
      const corrections = body.errors
        .filter((issue): issue is { path?: unknown; message?: unknown } => typeof issue === "object" && issue !== null)
        .map((issue) => {
          const message = typeof issue.message === "string" ? issue.message : "";
          const path = typeof issue.path === "string" && issue.path !== "" ? issue.path : "";
          return path === "" ? message : `${path}: ${message}`;
        })
        .filter((correction) => correction !== "");
      if (corrections.length > 0) return `The invoice was not created. Correct ${corrections.join("; ")}.`;
    }
  }
  return "The invoice was not created. Try again, and quote the correlation id to an administrator if it keeps failing.";
}

function CreateForm() {
  const liveFetch = useLiveFetch();
  const draft = useDraft("invoice-create");
  const form = useRef<HTMLFormElement | null>(null);
  const [error, setError] = useState<string | undefined>();

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(undefined);
    const data = new FormData(event.currentTarget);
    const response = await liveFetch("/v1/invoices", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        purchase_order_id: String(data.get("purchase_order_id") ?? ""),
        amount_minor: Number(data.get("amount_minor") ?? 0),
        currency: String(data.get("currency") ?? ""),
      }),
    });
    if (!response.ok) {
      // A refusal body that is not JSON is still a refusal; its absence is the sentinel.
      setError(createRefusal(await response.json().catch(() => undefined)));
      return;
    }
    form.current?.reset();
    draft.markSaved();
    await liveFetch("/v1/changes?types=billing.invoice", { headers: { accept: "application/json" } });
  }

  return (
    <form
      ref={(element) => {
        form.current = element;
        draft.ref(element);
      }}
      data-testid="invoice-create"
      onSubmit={(event) => void submit(event)}
    >
      <h2>New invoice</h2>
      <label>
        Purchase order
        <input name="purchase_order_id" required maxLength={64} />
      </label>
      <label>
        Amount
        <input name="amount_minor" type="number" min={0} required />
      </label>
      <label>
        Currency
        <input name="currency" defaultValue="USD" required maxLength={3} />
      </label>
      <label>
        Approval code
        <input name="approval_code" type="password" autoComplete="off" data-testid="approval-code" />
      </label>
      <button type="submit">Create</button>
      {error === undefined ? null : <p data-testid="create-error">{error}</p>}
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

function Display() {
  const [display, setDisplay] = useState<DisplayState>({ state: "loading" });
  /** The session poll's cadence, from the enrollment's interval and never under five seconds. */
  const [cadenceMs, setCadenceMs] = useState(5_000);
  const liveFetch = useLiveFetch();

  useEffect(() => {
    const show = (body: DisplayAnswer): void => {
      if (body.state === "pending" && body.user_code !== undefined) {
        const intervalMs = Math.max(5_000, (body.interval ?? 5) * 1_000);
        setCadenceMs(intervalMs);
        setDisplay({ state: "pending", code: body.user_code, verification: body.verification_uri ?? "", intervalMs });
      } else if (body.state === "enrolled") {
        setDisplay({ state: "enrolled", scopes: body.scopes ?? [] });
      } else {
        setDisplay({ state: "unavailable" });
      }
    };
    const read = async (signal: AbortSignal): Promise<PollResult> => {
      try {
        let response = await liveFetch("/api/display/session", { headers: { accept: "application/json" }, signal });
        if (!response.ok) {
          setDisplay({ state: "unavailable" });
          return { ok: false };
        }
        let body = (await response.json()) as DisplayAnswer;
        if (body.state === "not_enrolled") {
          // The GET is read-only: starting an enrollment is this POST's act.
          response = await liveFetch("/api/display/enroll", { method: "POST", headers: { accept: "application/json" }, signal });
          body = response.ok ? ((await response.json()) as DisplayAnswer) : { state: "unavailable" };
        }
        show(body);
        return { ok: true };
      } catch (error) {
        // A read the poll aborted (hidden, stopped, superseded) changes nothing on screen; one past its deadline does.
        if (showsReadFailure(signal)) setDisplay({ state: "unavailable" });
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
        {display.scopes.includes(READ_SCOPE) ? (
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
  if (display.state === "unavailable") return <main />;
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

function Screen() {
  const path = window.location.pathname;
  if (path === "/display") return <Display />;
  const task = /^\/agent-tasks\/([^/]+)$/.exec(path);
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
  return (
    <LiveProvider queryClient={queryClient} build={BUILD} compat={COMPAT} resourceTypes={RESOURCE_TYPES}>
      <Screen />
    </LiveProvider>
  );
}
