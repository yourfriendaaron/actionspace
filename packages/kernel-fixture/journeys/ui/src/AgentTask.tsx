/// <reference lib="dom" />
/**
 * One agent task's live view at `/agent-tasks/<task id>`: `read_agent_task`,
 * polled while the page is visible, so each round shows as it lands. The
 * requester reads each step's line; the agent's sponsor and maintainer read
 * the outline, and are told so. Every enum and tool name reaches the screen
 * through a label (`DSN-07`).
 */

import "@yourfriendaaron/design-system/styles.scss";
import {
  Heading,
  Section,
  StructuredListBody,
  StructuredListCell,
  StructuredListHead,
  StructuredListRow,
  StructuredListWrapper,
  Tag,
} from "@carbon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { pollWhenVisible } from "@yourfriendaaron/design-system";
import { ApiError, ErrorState } from "@yourfriendaaron/design-system/app";
import { useLiveFetch } from "@yourfriendaaron/design-system/live";
import { useCallback, useEffect, useMemo, type ReactNode } from "react";

/** The task view's resource type: the first segment of its query key (`DSN-18`). */
const RESOURCE_TYPE = "invoices.agent_task";
/** How often the open view reads the task again; a hidden page reads nothing (`pollWhenVisible`, `DSN-20`). */
const POLL_MS = 2_000;
/**
 * The answers that say the reader may no longer watch the task, by status (a gateway's own page carries no
 * problem document) or by the problem document's code: the view it shows goes.
 */
const WITHDRAWING_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 410]);
const WITHDRAWING_CODES: ReadonlySet<string> = new Set(["invalid_token", "forbidden", "not_found", "gone"]);
/** What a read the app answered with one of those settles as. */
const WITHDRAWN_TASK = Symbol("withdrawn task");

/** A refused task read as the design system's `ApiError`, by its problem document's code (`ERR-03`). */
async function refusedRead(response: Response): Promise<ApiError> {
  const problem = (await response.json().catch(() => ({}))) as { code?: unknown; title?: unknown; correlation_id?: unknown };
  const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
  return new ApiError({
    status: response.status,
    code: typeof problem.code === "string" ? problem.code : response.status >= 500 ? "internal_error" : "bad_request",
    title: typeof problem.title === "string" ? problem.title : "The task could not be read.",
    correlationId: response.headers.get("x-correlation-id") ?? (typeof problem.correlation_id === "string" ? problem.correlation_id : null),
    retryAfterSeconds: Number.isFinite(seconds) ? seconds : undefined,
  });
}

/** A task read that got no answer: the app unreached, or past the live layer's deadline. */
function unansweredRead(cause: unknown): ApiError {
  const timedOut = cause instanceof DOMException && cause.name === "TimeoutError";
  return new ApiError({
    status: 0,
    code: timedOut ? "gateway_timeout_upstream" : "service_unavailable",
    title: timedOut ? "The app took too long to answer." : "The app could not be reached.",
    correlationId: null,
  });
}

type StepKind = "model" | "tool" | "wait" | "signal";
type Outcome = "done" | "staged" | "refused" | "held";

interface TaskView {
  task_id: string;
  state: "pending" | "running" | "waiting" | "handed_off" | "stopped" | "completed" | "failed";
  view: "full" | "outline";
  steps: { n: number; kind: StepKind; summary?: string; tool?: string }[];
  acts: { capability: string; outcome: Outcome; staged: boolean }[];
  waits: number;
  counts: { steps: number; acts: number; staged: number };
  spend: { amount_micro: number; currency: string }[];
}

const STATE_LABELS: Readonly<Record<TaskView["state"], { label: string; type: "gray" | "blue" | "teal" | "purple" | "red" | "green" | "warm-gray" }>> = {
  pending: { label: "Not started", type: "gray" },
  running: { label: "Working", type: "blue" },
  waiting: { label: "Waiting", type: "teal" },
  handed_off: { label: "Handed back", type: "purple" },
  stopped: { label: "Stopped", type: "warm-gray" },
  completed: { label: "Done", type: "green" },
  failed: { label: "Failed", type: "red" },
};

const STEP_LABELS: Readonly<Record<StepKind, string>> = {
  model: "Decided what to do",
  tool: "Used a tool",
  wait: "Waited",
  signal: "Received an instruction",
};

const OUTCOME_LABELS: Readonly<Record<Outcome, string>> = {
  done: "Done",
  staged: "Staged for a person to confirm",
  refused: "Refused",
  held: "Held",
};

const TURN_LABELS: Readonly<Record<string, string>> = {
  tool_calls: "chose its next acts",
  wait: "chose to wait",
  finish: "finished",
  handoff: "handed the work back",
};

/** The grant watcher's tools, as a person reads them. */
const TOOL_LABELS: Readonly<Record<string, string>> = {
  read_funding_grant: "Read the funding grant",
  read_purchase_request: "Read the purchase request",
  stage_purchase_request_hold: "Hold the purchase request",
};

function toolLabel(tool: string | undefined): string | undefined {
  return tool === undefined ? undefined : (TOOL_LABELS[tool] ?? "Another tool");
}

/** A step's line in words: its round and turn, its act's outcome, or how long it waits. */
function stepLine(summary: string): string {
  const round = /^round (\d+): (\w+)$/.exec(summary);
  if (round !== null) return `Round ${round[1] ?? ""}: ${TURN_LABELS[round[2] ?? ""] ?? "answered"}`;
  const outcome = /: (done|staged|refused|held)$/.exec(summary);
  if (outcome !== null) return OUTCOME_LABELS[outcome[1] as Outcome];
  const wait = /^wait up to (\d+)s$/.exec(summary);
  if (wait !== null) return `For up to ${String(Math.max(1, Math.round(Number(wait[1]) / 60)))} min`;
  return summary;
}

function money(spend: TaskView["spend"][number]): string {
  return new Intl.NumberFormat("en", { style: "currency", currency: spend.currency, maximumFractionDigits: 4 }).format(spend.amount_micro / 1_000_000);
}

export function AgentTask({ taskId }: { taskId: string }): ReactNode {
  const liveFetch = useLiveFetch();
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => [RESOURCE_TYPE, taskId] as const, [taskId]);
  // A refusal withdrawing the task resolves, so it replaces the view the cache holds and a later
  // failure keeps it; any other failure rejects, so the view already shown stays.
  const read = useCallback(
    async (signal: AbortSignal): Promise<TaskView | typeof WITHDRAWN_TASK> => {
      let response: Response;
      try {
        response = await liveFetch(`/v1/agent-tasks/${encodeURIComponent(taskId)}`, { headers: { accept: "application/json" }, signal });
      } catch (cause) {
        // A read a newer one superseded has nothing to show; one the app never answered does.
        if (signal.aborted && !(cause instanceof DOMException && cause.name === "TimeoutError")) throw cause;
        throw unansweredRead(cause);
      }
      if (response.ok) return (await response.json()) as TaskView;
      const refused = await refusedRead(response);
      if (WITHDRAWING_STATUSES.has(response.status) || WITHDRAWING_CODES.has(refused.code)) return WITHDRAWN_TASK;
      throw refused;
    },
    [liveFetch, taskId],
  );
  const { data, error, refetch } = useQuery({ queryKey, queryFn: ({ signal }) => read(signal), retry: false });

  // The poll reads into the same query, so the view and the live layer share one answer; a
  // read the poll starts while one is out joins it.
  useEffect(
    () =>
      pollWhenVisible(
        async (signal) => {
          try {
            const settled = await queryClient.fetchQuery({ queryKey, queryFn: () => read(signal), staleTime: 0, retry: false });
            // A withdrawn task backs the poll off, as a failure does: it reads again in case access returns.
            return { ok: settled !== WITHDRAWN_TASK };
          } catch (failure) {
            const seconds = failure instanceof ApiError ? failure.retryAfterSeconds : undefined;
            return seconds === undefined ? { ok: false } : { ok: false, retryAfterMs: seconds * 1_000 };
          }
        },
        { intervalMs: POLL_MS },
      ),
    [queryClient, queryKey, read],
  );

  // A poll that fails behind a task already shown leaves it on screen and the poll reads again.
  // A first read that fails for a passing reason shows the failure's own state, with a retry.
  if (data === undefined || data === WITHDRAWN_TASK) {
    return data === WITHDRAWN_TASK ? (
      <main data-testid="agent-task-page">
        <Heading>Agent task</Heading>
        <p role="alert" data-testid="agent-task-error">This task is not one you can watch. Ask the person who requested it.</p>
      </main>
    ) : error !== null ? (
      <main data-testid="agent-task-page">
        <Heading>Agent task</Heading>
        <div data-testid="agent-task-failed">
          <ErrorState error={error} onRetry={() => void refetch()} />
        </div>
      </main>
    ) : (
      <main data-testid="agent-task-page">
        <Heading>Agent task</Heading>
        <p data-testid="agent-task-loading">Loading…</p>
      </main>
    );
  }
  const state = STATE_LABELS[data.state];
  return (
    <main data-testid="agent-task-page">
      <Heading>Agent task</Heading>
      <Section>
        {/* Announced as it changes; the steps and counts, which move at every round, are not. */}
        <div role="status">
          <Tag type={state.type} data-testid="agent-task-state">
            {state.label}
          </Tag>
        </div>
        {data.view === "outline" ? (
          <p data-testid="agent-task-outline">You see this task's outline. Its requester also sees what each step said.</p>
        ) : null}
        <p data-testid="agent-task-counts">
          {`${String(data.counts.steps)} steps, ${String(data.counts.acts)} acts, ${String(data.counts.staged)} staged, ${String(data.waits)} waits`}
        </p>
        <p data-testid="agent-task-spend">{data.spend.length === 0 ? "Nothing spent yet" : `Spent ${data.spend.map(money).join(" and ")}`}</p>
        <Section>
          <Heading>Steps</Heading>
          {data.steps.length === 0 ? <p data-testid="agent-task-no-steps">The task has not taken a step yet.</p> : null}
          <StructuredListWrapper aria-label="steps" data-testid="agent-task-steps">
            <StructuredListHead>
              <StructuredListRow head>
                <StructuredListCell head>Step</StructuredListCell>
                <StructuredListCell head>Tool</StructuredListCell>
                {data.view === "full" ? <StructuredListCell head>What it said</StructuredListCell> : null}
              </StructuredListRow>
            </StructuredListHead>
            <StructuredListBody>
              {data.steps.map((step) => (
                <StructuredListRow key={step.n} data-step={step.n}>
                  <StructuredListCell>{STEP_LABELS[step.kind]}</StructuredListCell>
                  <StructuredListCell>{toolLabel(step.tool) ?? ""}</StructuredListCell>
                  {data.view === "full" ? <StructuredListCell>{step.summary === undefined ? "" : stepLine(step.summary)}</StructuredListCell> : null}
                </StructuredListRow>
              ))}
            </StructuredListBody>
          </StructuredListWrapper>
        </Section>
        <Section>
          <Heading>Acts</Heading>
          {data.acts.length === 0 ? <p data-testid="agent-task-no-acts">The task has not acted yet.</p> : null}
          <ul data-testid="agent-task-acts" aria-label="acts">
            {data.acts.map((act, index) => (
              <li key={index}>
                {`${toolLabel(act.capability) ?? ""}: ${OUTCOME_LABELS[act.outcome]}`}
              </li>
            ))}
          </ul>
        </Section>
      </Section>
    </main>
  );
}
