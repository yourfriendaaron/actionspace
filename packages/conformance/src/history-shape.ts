/**
 * `ARCH-21c`'s history check: after `transcript-store-v1` an agent task's
 * workflow history holds ids only, so an erasure that removes a transcript
 * row leaves no copy of its text in Temporal. Every history entry the
 * workflow hands an activity after the patch marker holds only the fields
 * the spec lists: a turn `{ kind, round, transcript_id, turn_kind, calls:
 * [{ name, operation_id }], wait_seconds? }`, a tool result `{ kind, round,
 * transcript_id, operation_id, outcome, error_code?, complete? }`, a trigger's
 * identifiers and a wake's round and cause. Beside the entries, after the
 * marker: no activity is handed a tool call's input (`call`), no activity
 * answers with an output, a turn, an input, a plan or a summary, and a
 * worker's start carries no plan but its orchestrator's own (a plan the
 * model wrote is named by `plan_ref`). A source read's `set` (`MCP-32`)
 * holds keyed digests and page numbers only: `{ set_id, at, next? }`, each a
 * 64-hex digest, `start`, a page and its size, or a digested cursor. A
 * history with no marker was recorded before the patch and passes.
 *
 * It reads a history as `historyToJSON` writes it, the committed replay
 * histories among them. What it misses: text under another field name, in
 * a failure's message, in the task's own start (the requester's plan), or
 * under a payload encoding other than `json/plain`.
 */
import { cite } from "./cite.js";
import type { Check } from "./check.js";

/** The patch after which a history holds ids only. */
export const TRANSCRIPT_STORE_PATCH_ID = "transcript-store-v1";

/** The fields of each entry kind after the patch. */
export const HISTORY_ENTRY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  trigger: ["kind", "trigger"],
  turn: ["kind", "round", "transcript_id", "turn_kind", "calls", "wait_seconds"],
  tool_result: ["kind", "round", "transcript_id", "operation_id", "outcome", "error_code", "complete"],
  woke: ["kind", "round", "by"],
};

const CALL_FIELDS = ["name", "operation_id"];

/** A source read's set and place (`MCP-32`): keyed digests and page numbers, never the list input. */
const SET_FIELDS = ["set_id", "at", "next"];
const SET_DIGEST = /^[0-9a-f]{64}$/;
const SET_PLACE = /^(start|page:\d{1,16}:\d{1,3}|cursor:[0-9a-f]{64})$/;

/** The paths of a `set` that holds anything but its listed digests and places. */
function setFindings(set: unknown, path: string): string[] {
  const fields = record(set);
  if (fields === undefined) return [path];
  const found = Object.keys(fields).filter((key) => !SET_FIELDS.includes(key)).map((key) => `${path}.${key}`);
  if (typeof fields["set_id"] !== "string" || !SET_DIGEST.test(fields["set_id"])) found.push(`${path}.set_id`);
  if (typeof fields["at"] !== "string" || !SET_PLACE.test(fields["at"])) found.push(`${path}.at`);
  if (fields["next"] !== undefined && (typeof fields["next"] !== "string" || !SET_PLACE.test(fields["next"]))) found.push(`${path}.next`);
  return found;
}

/** The value at a dotted, indexed path `keyed` answered. */
function at(value: unknown, path: string): unknown {
  return path.split(/\.|\[(\d+)\]/).filter((part) => part !== undefined && part !== "").reduce<unknown>((node, part) => (node !== null && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined), value);
}
const TRIGGER_FIELDS = ["trigger_id", "kind", "dedupe_key", "source"];
const SOURCE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  record_change: ["kind", "app", "resource_type", "id", "version"],
  schedule: ["kind", "schedule_id", "fire_time"],
  mention: ["kind", "message_id"],
  // `CNT-08`: the provider's message id names the inbound row; its text stays on the row, never in the history.
  contact_message: ["kind", "provider", "contact_id", "message_ref"],
  // The record and field an armed timer names and the instant it fired for, never the record's content.
  timer: ["kind", "app", "resource_type", "id", "field", "fire_time"],
};

export interface HistoryShapeFinding {
  /** The history's name, as the caller gave it. */
  readonly history: string;
  /** The `eventId` of the activity whose input holds the entry. */
  readonly event_id: string;
  /** The entry's place in that input's `history`, and the field path that is not listed. */
  readonly path: string;
  readonly message: string;
}

export interface HistoryShapeVerdict {
  readonly ok: boolean;
  /** Whether the history passed the patch: a history without it is not checked. */
  readonly patched: boolean;
  readonly findings: HistoryShapeFinding[];
  readonly report: string;
}

interface Payload {
  readonly metadata?: Readonly<Record<string, string>>;
  readonly data?: string;
}

interface HistoryEvent {
  readonly eventId?: string;
  readonly markerRecordedEventAttributes?: { readonly markerName?: string; readonly details?: Readonly<Record<string, { readonly payloads?: readonly Payload[] }>> };
  readonly activityTaskScheduledEventAttributes?: { readonly activityType?: { readonly name?: string }; readonly input?: { readonly payloads?: readonly Payload[] } };
  readonly activityTaskCompletedEventAttributes?: { readonly result?: { readonly payloads?: readonly Payload[] } };
  readonly workflowExecutionStartedEventAttributes?: { readonly input?: { readonly payloads?: readonly Payload[] } };
  readonly startChildWorkflowExecutionInitiatedEventAttributes?: { readonly input?: { readonly payloads?: readonly Payload[] } };
}

/** The keys an activity's answer after the patch never holds, at any depth: each would carry model or tool text. */
export const TEXT_FIELDS = ["output", "turn", "input", "plan", "summary"] as const;

/** The paths of `value` whose key is one of `keys`. */
function keyed(value: unknown, keys: readonly string[], path = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => keyed(item, keys, `${path}[${String(index)}]`));
  const fields = value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  if (fields === undefined) return [];
  return Object.entries(fields).flatMap(([key, item]) => {
    const here = path === "" ? key : `${path}.${key}`;
    return [...(keys.includes(key) ? [here] : []), ...keyed(item, keys, here)];
  });
}

const text = (base64: string | undefined): string => (base64 === undefined ? "" : Buffer.from(base64, "base64").toString("utf8"));

/** A `json/plain` payload's value; anything else is `undefined`. */
function decoded(payload: Payload): unknown {
  if (text(payload.metadata?.["encoding"]) !== "json/plain" || payload.data === undefined) return undefined;
  try {
    return JSON.parse(text(payload.data)) as unknown;
  } catch {
    return undefined;
  }
}

function isPatchMarker(event: HistoryEvent): boolean {
  const marker = event.markerRecordedEventAttributes;
  if (marker?.markerName !== "core_patch") return false;
  const data = marker.details?.["patch-data"]?.payloads?.[0];
  const value = data === undefined ? undefined : decoded(data);
  return (value as { id?: unknown } | undefined)?.id === TRANSCRIPT_STORE_PATCH_ID;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** The field paths of one entry that are not listed for its kind. */
function unlisted(entry: unknown): string[] {
  const fields = record(entry);
  if (fields === undefined) return ["(not an object)"];
  const kind = String(fields["kind"]);
  const allowed = HISTORY_ENTRY_FIELDS[kind];
  if (allowed === undefined) return [`kind=${kind}`];
  const found = Object.keys(fields).filter((key) => !allowed.includes(key));
  if (kind === "turn") {
    const calls = fields["calls"];
    if (!Array.isArray(calls)) found.push("calls");
    else calls.forEach((call, index) => {
      const one = record(call);
      if (one === undefined) found.push(`calls[${String(index)}]`);
      else for (const key of Object.keys(one).filter((key) => !CALL_FIELDS.includes(key))) found.push(`calls[${String(index)}].${key}`);
    });
    if (!("transcript_id" in fields)) found.push("transcript_id (absent)");
  }
  if (kind === "tool_result" && !("transcript_id" in fields)) found.push("transcript_id (absent)");
  if (kind === "trigger") {
    const trigger = record(fields["trigger"]);
    if (trigger === undefined) found.push("trigger");
    else {
      for (const key of Object.keys(trigger).filter((key) => !TRIGGER_FIELDS.includes(key))) found.push(`trigger.${key}`);
      const source = record(trigger["source"]);
      const sourceFields = SOURCE_FIELDS[String(source?.["kind"])];
      if (source === undefined || sourceFields === undefined) found.push("trigger.source");
      else for (const key of Object.keys(source).filter((key) => !sourceFields.includes(key))) found.push(`trigger.source.${key}`);
    }
  }
  return found;
}

/**
 * Checks one history: after the `transcript-store-v1` marker every entry of
 * every activity input's `history` holds only its kind's listed fields, and
 * no activity input, activity answer or worker start carries text.
 */
export function checkHistoryShape(args: { name: string; history: unknown }): HistoryShapeVerdict {
  const events = (record(args.history)?.["events"] ?? []) as readonly HistoryEvent[];
  const marker = events.findIndex(isPatchMarker);
  const findings: HistoryShapeFinding[] = [];
  const found = (event: HistoryEvent, path: string, what: string): void => {
    findings.push({
      history: args.name,
      event_id: String(event.eventId ?? "?"),
      path,
      message: `${args.name}: event ${String(event.eventId ?? "?")} ${what}, which a history after ${TRANSCRIPT_STORE_PATCH_ID} does not hold: text lives in the transcript store, and the history names it by id (${cite("ARCH-21c")}).`,
    });
  };
  const started = events.find((event) => event.workflowExecutionStartedEventAttributes !== undefined)?.workflowExecutionStartedEventAttributes;
  const first = started?.input?.payloads?.[0];
  const ownPlan = record(first === undefined ? undefined : decoded(first))?.["plan"];
  if (marker >= 0) {
    for (const event of events.slice(marker + 1)) {
      const child = event.startChildWorkflowExecutionInitiatedEventAttributes?.input?.payloads?.[0];
      const childPlan = record(child === undefined ? undefined : decoded(child))?.["plan"];
      if (childPlan !== undefined && childPlan !== "" && childPlan !== ownPlan) found(event, "child.plan", "starts a worker task whose plan is text its orchestrator did not start with");
      for (const payload of event.activityTaskCompletedEventAttributes?.result?.payloads ?? []) {
        const answer = decoded(payload);
        for (const path of keyed(answer, TEXT_FIELDS)) found(event, `result.${path}`, `answers an activity with ${path}`);
        for (const path of keyed(answer, ["set"]).flatMap((set) => setFindings(at(answer, set), set))) {
          found(event, `result.${path}`, `answers an act with ${path}, which a set holds as keyed digests and page numbers only`);
        }
      }
      const scheduled = event.activityTaskScheduledEventAttributes;
      for (const payload of scheduled?.input?.payloads ?? []) {
        if (record(decoded(payload))?.["call"] !== undefined) found(event, "input.call", `hands ${scheduled?.activityType?.name ?? "an activity"} a tool call's input`);
        const history = record(decoded(payload))?.["history"];
        if (!Array.isArray(history)) continue;
        history.forEach((entry: unknown, index) => {
          for (const path of unlisted(entry)) {
            findings.push({
              history: args.name,
              event_id: String(event.eventId ?? "?"),
              path: `history[${String(index)}].${path}`,
              message:
                `${args.name}: event ${String(event.eventId ?? "?")} (${scheduled?.activityType?.name ?? "activity"}) hands the round history[${String(index)}] ` +
                `holding ${path}, which an entry after ${TRANSCRIPT_STORE_PATCH_ID} does not hold: text lives in the transcript store, and the history names it by id (${cite("ARCH-21c")}).`,
            });
          }
        });
      }
    }
  }
  return {
    ok: findings.length === 0,
    patched: marker >= 0,
    findings,
    report: findings.length === 0 ? `${args.name}: history shape ok.` : findings.map((finding) => finding.message).join("\n"),
  };
}

export const historyShapeCheck: Check = {
  name: "checkHistoryShape",
  enforces: ["ARCH-21c"],
  gates: ["packages/conformance/test/history-shape.test.ts"],
  description:
    "An agent task's workflow history after the transcript-store-v1 patch marker hands every activity history entries holding only their kind's listed fields (a turn's round, transcript id, turn kind, calls' tool names and operation ids and wait seconds; a tool result's round, transcript id, operation id, outcome and error code; a trigger's identifiers; a wake's round and cause), hands no activity a tool call's input, answers no activity with an output, turn, input, plan or summary, and starts no worker task with a plan its orchestrator did not start with; a history recorded before the patch passes; the committed replay histories pass (packages/conformance/test/history-shape.test.ts).",
};
