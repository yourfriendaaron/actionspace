/**
 * The agent-task workflow (as-fsy "Durability"): deterministic code that
 * Temporal replays, so it reads no clock but the workflow's, no randomness,
 * no I/O and nothing outside `@temporalio/workflow` and this package's types.
 * Everything else is an activity (`activities.ts`).
 *
 * The loop: a round asks the harness for the next step; a tool call is an
 * act; a wait sleeps on a durable timer until a trigger arrives or the time
 * passes, holding no compute and no lock; a finish or a handoff ends the
 * task. Before every round it checks the task limits (rounds, wall clock) and
 * a person's stop or take-over. A failing model provider is retried with
 * backoff inside the limits, then handed off to the requester. The round at
 * `max_rounds` offers no tool to call and carries the closing note, and a tool
 * proposed on it never runs; every bound answers through one bound reply of
 * what the task did and what remains (`MCP-31`, `bound-reply.ts`).
 *
 * Any change to this file's control flow changes what replay expects: it
 * goes behind `patched()` and passes the replay check over the committed
 * histories (`test/histories/`) before it lands (`ARCH-21c`).
 */
import { CancellationScope, ParentClosePolicy, condition, defineSignal, isCancellation, patched, proxyActivities, setHandler, startChild } from "@temporalio/workflow";
import type { HandoffRecord } from "@yourfriendaaron/capability";
import type { AgentTaskActivities } from "./activities.js";
import { boundReply, whatRemains, whatWasDone, whyStopped, withUnreadTriggers } from "./bound-reply.js";
import { ListSets } from "./list-sets.js";
import { toolNameOf } from "./harness.js";
import { AGENT_RUNTIME_NAMES } from "./names.js";
import type {
  ActOutcome,
  AgentTaskSpec,
  ConsentRefusal,
  HandoffReason,
  HarnessTurn,
  LearningRefusal,
  ReadSetEntry,
  RoundOutcome,
  StopSignal,
  TakeOverSignal,
  TaskEnd,
  TaskHistoryEntry,
  ToolCall,
  ToolResult,
  TriggerRef,
} from "./types.js";
import { WORKER_TASK_MAX_FANOUT } from "./worker-limits.js";
import type { StartedWorker } from "./worker-limits.js";

export const triggerSignal = defineSignal<[TriggerRef]>(AGENT_RUNTIME_NAMES.signal_trigger);
export const stopSignal = defineSignal<[StopSignal]>(AGENT_RUNTIME_NAMES.signal_stop);
export const takeOverSignal = defineSignal<[TakeOverSignal]>(AGENT_RUNTIME_NAMES.signal_take_over);

/** `patched()` id of the own-account handoff (as-8wp.5): an act that reached outward ends the task. */
export const OWN_ACCOUNT_OUTWARD_PATCH = "as-8wp.5-own-account-outward-handoff";

/** `patched()` id of worker tasks (as-8wp.6, `IDN-14e`): a worker starts without a trigger, and an orchestrator starts and awaits its workers. */
export const WORKER_TASK_PATCH = "as-8wp.6-worker-task";

/** `patched()` id of the lease handoff (as-8wp.6, `CAP-32`): an act refused for another task's lease ends the task. */
export const AGENT_LEASE_PATCH = "as-8wp.6-agent-lease-handoff";

/** `patched()` id of the learning handoff (as-vuf.3, `DATA-25`): a learning write refused for its lineage ends the task. */
export const LEARNING_REFUSED_PATCH = "as-vuf.3-learning-refused-handoff";

/** `patched()` id of the consent handoff (as-snp.8, `CNT-04`): a contact message refused for its contact's consent ends the task. */
export const NO_CONSENT_PATCH = "as-snp.8-no-consent-handoff";

/** `patched()` id of the payee handoff (as-cvg.3, `SEC-34a`): a payout refused by the payee check ends the task. */
export const PAYEE_MISMATCH_PATCH = "as-cvg.3-payee-mismatch-handoff";

/** `patched()` id of the cap handoff (as-cvg.10, `CAP-18`, `CAP-34c`): an act refused for a cap or bound ends the task as `act_over_cap`. */
export const ACT_OVER_CAP_PATCH = "as-cvg.10-act-over-cap-handoff";

/** `patched()` id of the closing round (as-btur.5, `MCP-31`): the round at `max_rounds` offers no tool to call, and a tool proposed on it never runs. */
export const CLOSING_ROUND_PATCH = "as-btur.5-closing-round";

/**
 * `patched()` id of the transcript store (as-vuf.4, `ARCH-21c`): a task that
 * passes it records its turns and tool results as transcript rows and its
 * history names them by id. It is read once, after the task's start, so a
 * task recorded before it keeps slice-1 entries for its whole life.
 */
export const TRANSCRIPT_STORE_PATCH = "transcript-store-v1";

/**
 * `patched()` id of the bounded model round: a round's retries end at the
 * task's deadline, and a stop or take-over does not wait for them. It is read
 * once, after the task's start.
 */
export const BOUNDED_ROUND_PATCH = "bounded-model-round-v1";

/** `patched()` id of the late trigger: a task whose last word came after a trigger it had not read reads it, or hands it to a person. */
export const LATE_TRIGGER_PATCH = "late-trigger-v1";

/** One run of an activity, and its retries, which only a caller's own bound ends. */
const ACTIVITY_RUN_MS = 120_000;
const ACTIVITY_OPTIONS = {
  startToCloseTimeout: ACTIVITY_RUN_MS,
  retry: { initialInterval: "1 second", backoffCoefficient: 2, maximumInterval: "1 minute" },
} as const;

/**
 * An app's own steps around the loop. Each runs inside the workflow, so it
 * is deterministic and calls activities only; adding or changing one in a
 * deployed app is a workflow change and goes behind `patched()`.
 */
export interface AgentTaskExtensions {
  /** After a wait ends, before the next round. */
  readonly afterWait?: (args: { spec: AgentTaskSpec; round: number; by: "trigger" | "timeout" }) => Promise<void>;
}

/** How the loop decides its patched steps, unless a replay fixture forces one. */
export interface AgentTaskOptions {
  /** Whether the task records a transcript: `patched(TRANSCRIPT_STORE_PATCH)`. */
  readonly recordsTranscript?: () => boolean;
  /** Whether the round at `max_rounds` is the closing round: `patched(CLOSING_ROUND_PATCH)`, read on that round alone. */
  readonly closesRound?: () => boolean;
}

/** The handoff of a task whose subject is gone: fixed text and ids only, never the plan, which may describe the erased record. */
function subjectHandoff(spec: AgentTaskSpec, subject: ReadSetEntry, history: readonly TaskHistoryEntry[]): HandoffRecord {
  return {
    ask: `Agent task ${spec.task_id}.`,
    collected: whatWasDone(spec, history),
    found: `The record ${subject.resource_type} ${subject.id} is gone.`,
    why_stopped: whyStopped("subject_erased"),
    recommended_step: whatRemains("subject_erased"),
  };
}

/** The handoff of a refused learning write: fixed text, the code and ids only, never the plan or the text the write would have stored. */
function learningHandoff(spec: AgentTaskSpec, refusal: LearningRefusal, history: readonly TaskHistoryEntry[]): HandoffRecord {
  return {
    ask: `Agent task ${spec.task_id}.`,
    collected: whatWasDone(spec, history),
    found: `A learning write was refused ${refusal.code}: its source ${refusal.source.resource_type} ${refusal.source.id}.`,
    why_stopped: whyStopped("learning_refused"),
    recommended_step: whatRemains("learning_refused"),
  };
}

/** The handoff of a contact message refused for consent: fixed text, the contact id and kind only, never the plan or the message (`CNT-04`). */
function consentHandoff(spec: AgentTaskSpec, refusal: ConsentRefusal, history: readonly TaskHistoryEntry[]): HandoffRecord {
  return {
    ask: `Agent task ${spec.task_id}.`,
    collected: whatWasDone(spec, history),
    found: `A ${refusal.kind} message to contact ${refusal.contact_id} was refused: no consent on that channel.`,
    why_stopped: whyStopped("no_consent"),
    recommended_step: whatRemains("no_consent"),
  };
}

/** The act outcomes that refuse the act, each of which ends the task with a handoff. */
type RefusedOutcome = Exclude<ActOutcome, { kind: "result" } | { kind: "budget_refused" }>;

interface RefusalHandoff {
  /** The `patched()` id behind which the outcome ends the task: a task recorded before it ran on. */
  readonly patch: string;
  readonly reason: HandoffReason;
  /** The handoff's own text where the bound reply does not say it: fixed text and ids only. */
  readonly handoff?: (spec: AgentTaskSpec, outcome: RefusedOutcome, history: readonly TaskHistoryEntry[]) => HandoffRecord | undefined;
  /** What a task recorded before the patch hands off for instead of running on. */
  readonly unpatched?: HandoffReason;
}

/** One entry per refused outcome; the workflow reads no other state of the refusal. */
const REFUSAL_HANDOFFS: Readonly<Record<RefusedOutcome["kind"], RefusalHandoff>> = {
  // `CAP-18`, `CAP-34c`: nothing ran. A task recorded before the patch hands off as a spent budget, as it did then.
  cap_refused: { patch: ACT_OVER_CAP_PATCH, reason: "act_over_cap", unpatched: "budget_exhausted" },
  // `SEC-21f`: an own-account act that reached outward.
  outward_refused: { patch: OWN_ACCOUNT_OUTWARD_PATCH, reason: "outward_refused" },
  // `CAP-32`: another task holds the target; this task hands off rather than write beside it.
  lease_refused: { patch: AGENT_LEASE_PATCH, reason: "target_leased" },
  // `DATA-25`: a learning write refused for its lineage, naming the code and ids only.
  learning_refused: {
    patch: LEARNING_REFUSED_PATCH,
    reason: "learning_refused",
    handoff: (spec, outcome, history) => (outcome.kind === "learning_refused" ? learningHandoff(spec, outcome.refusal, history) : undefined),
  },
  // `SEC-34a`: a payout the payee check refused; nothing was sent.
  payee_refused: { patch: PAYEE_MISMATCH_PATCH, reason: "payee_mismatch" },
  // `CNT-04`: a contact message refused for consent, naming the contact id and kind only.
  consent_refused: {
    patch: NO_CONSENT_PATCH,
    reason: "no_consent",
    handoff: (spec, outcome, history) => (outcome.kind === "consent_refused" ? consentHandoff(spec, outcome.refusal, history) : undefined),
  },
};

/** A call of this round as the loop runs it: its tool, and its input on a slice-1 turn only. */
type RoundCall = { readonly name: string; readonly call?: ToolCall };

export function makeAgentTask(extensions: AgentTaskExtensions = {}, options: AgentTaskOptions = {}) {
  return async function agentTask(spec: AgentTaskSpec): Promise<TaskEnd> {
    const acts = proxyActivities<AgentTaskActivities>(ACTIVITY_OPTIONS);
    // An act's own refusals come back as results; what it throws is retried, then bounded.
    const actWithLimit = proxyActivities<AgentTaskActivities>({
      ...ACTIVITY_OPTIONS,
      retry: { ...ACTIVITY_OPTIONS.retry, maximumAttempts: 8 },
    }).act;

    const startedAt = Date.now();
    const deadline = startedAt + spec.limits.wall_clock_seconds * 1000;
    const pending: TriggerRef[] = [];
    const seen = new Set<string>();
    let stop: StopSignal | undefined;
    let takeOver: TakeOverSignal | undefined;
    setHandler(triggerSignal, (trigger) => {
      // A trigger signalled twice (a drain that ran again) is one trigger.
      if (seen.has(trigger.trigger_id)) return;
      seen.add(trigger.trigger_id);
      pending.push(trigger);
    });
    setHandler(stopSignal, (signal) => {
      stop ??= signal;
    });
    setHandler(takeOverSignal, (signal) => {
      takeOver ??= signal;
    });

    const history: TaskHistoryEntry[] = [];
    let step = 0;
    let round = 0;
    let workersStarted = 0;
    const startedWorkers: { task_id: string; entry: { end: TaskEnd | undefined } }[] = [];
    const control = (): TaskEnd | undefined => {
      if (takeOver !== undefined) {
        const handoff: HandoffRecord = {
          ...boundReply(spec, "agent_asked", history),
          why_stopped: "A person took the agent task over.",
          recommended_step: "Carry on from the agent task's last step.",
        };
        return { kind: "taken_over", by_sub: takeOver.by_sub, handoff };
      }
      if (stop !== undefined) return { kind: "stopped", by_sub: stop.by_sub };
      return undefined;
    };
    /** Triggers taken into the history that no answered round has read yet. */
    const unanswered: TriggerRef[] = [];
    /** `result` with the triggers the task never read: they go to the person with the rest, since no later drain sends them again. */
    const naming = (result: TaskEnd): TaskEnd => {
      if (result.kind !== "handed_off" && result.kind !== "taken_over") return result;
      const unread = [...unanswered, ...pending];
      if (unread.length === 0 || !patched(LATE_TRIGGER_PATCH)) return result;
      return "handoff" in result ? { ...result, handoff: withUnreadTriggers(result.handoff, unread) } : { ...result, unread };
    };
    const end = async (ended: TaskEnd): Promise<TaskEnd> => {
      const result = naming(ended);
      // Workers whose end has not come back are terminated with this task; its end releases them (`IDN-14e`, `CAP-32`).
      const open_worker_task_ids = startedWorkers.filter((worker) => worker.entry.end === undefined).map((worker) => worker.task_id);
      await acts.endTask({ spec, end: result, started_at_ms: startedAt, rounds: round, ...(open_worker_task_ids.length === 0 ? {} : { open_worker_task_ids }) });
      return result;
    };
    const handOff = (reason: HandoffReason, own?: HandoffRecord): Promise<TaskEnd> =>
      end({ kind: "handed_off", reason, handoff: own ?? boundReply(spec, reason, history) });
    const takeTriggers = (): void => {
      for (const trigger of pending.splice(0)) {
        history.push({ kind: "trigger", trigger });
        unanswered.push(trigger);
      }
    };

    // The task starts on its trigger: `signalWithStart` delivers it before the first step.
    // A worker task starts on its orchestrator's act instead (`IDN-14e`).
    const isWorker = spec.parent_task_id !== undefined && patched(WORKER_TASK_PATCH);
    if (!isWorker) await condition(() => pending.length > 0 || control() !== undefined);
    const first = pending[0];
    await acts.beginTask({ spec, trigger_id: first?.trigger_id ?? "none" });
    takeTriggers();
    // What the task starts on is its ask, not news.
    unanswered.length = 0;
    // `ARCH-21c`: from here the task's turns and tool results are transcript rows, and its history holds their ids.
    const records = (options.recordsTranscript ?? (() => patched(TRANSCRIPT_STORE_PATCH)))();
    // Read once, as the transcript's is: a task recorded before the patch retries a round without a bound for its whole life.
    const boundsRound = patched(BOUNDED_ROUND_PATCH);
    /**
     * One model round held to the task's own limits: its retries end at the
     * deadline, and a person's stop or take-over ends the wait for it at once.
     * A run already on a worker finishes there, and the ledger books its spend.
     */
    const boundedRound = (request: Parameters<AgentTaskActivities["modelRound"]>[0]) =>
      CancellationScope.cancellable(async () => {
        const { modelRound } = proxyActivities<AgentTaskActivities>({
          ...ACTIVITY_OPTIONS,
          // A round begun before the deadline still gets one whole run.
          scheduleToCloseTimeout: Math.max(deadline - Date.now(), ACTIVITY_RUN_MS),
        });
        try {
          return await Promise.race([modelRound(request), condition(() => control() !== undefined).then(() => "interrupted" as const)]);
        } catch (err) {
          // The workflow itself was cancelled: that is not this round's failure.
          if (isCancellation(err)) throw err;
          return "out_of_time" as const;
        } finally {
          CancellationScope.current().cancel();
        }
      });
    // `MCP-32`: each tool's list sets, followed across its reads; an act over a set not read whole is refused.
    const listSets = new ListSets();
    /** A tool result into the history: by its row's id once recorded, whole before the patch. */
    const pushResult = (round: number, result: ToolResult): void => {
      listSets.follow(result.name, result.set);
      if (result.transcript_id === undefined) {
        const { set: _set, ...kept } = result;
        history.push({ kind: "tool_result", round, result: kept });
        return;
      }
      const { transcript_id, operation_id, outcome, error_code, complete } = result;
      history.push({
        kind: "tool_result",
        round,
        transcript_id,
        operation_id,
        outcome,
        ...(error_code === undefined ? {} : { error_code }),
        ...(complete === undefined ? {} : { complete }),
      });
    };

    for (;;) {
      const controlled = control();
      if (controlled !== undefined) return end(controlled);
      if (round >= spec.limits.max_rounds) return handOff("round_limit");
      if (Date.now() >= deadline) return handOff("wall_clock_limit");
      round += 1;
      // `MCP-31`: the round at the bound offers no tool to call and carries the closing note.
      // A task recorded before the patch takes its last round as it did then.
      const closing = round === spec.limits.max_rounds && (options.closesRound ?? (() => patched(CLOSING_ROUND_PATCH)))();

      let outcome: RoundOutcome = { kind: "model_failed" };
      let offered: string[] = [];
      for (let attempt = 0; ; attempt += 1) {
        step += 1;
        const request = {
          spec,
          round,
          attempt,
          step,
          history,
          ...(records ? { record: true as const } : {}),
          ...(closing ? { closing: true as const } : {}),
        };
        if (!boundsRound) ({ outcome, offered } = await acts.modelRound(request));
        else {
          const answer = await boundedRound(request);
          if (answer === "interrupted") break;
          if (answer === "out_of_time") return handOff("wall_clock_limit");
          ({ outcome, offered } = answer);
        }
        if (outcome.kind !== "model_failed") break;
        if (attempt + 1 >= spec.model_backoff.max_attempts) break;
        const delay = Math.min(spec.model_backoff.initial_seconds * 2 ** attempt, spec.model_backoff.max_seconds) * 1000;
        if (Date.now() + delay >= deadline) break;
        // A person's stop or take-over ends the backoff at once.
        if (await condition(() => control() !== undefined, delay)) break;
      }
      const interrupted = control();
      if (interrupted !== undefined) return end(interrupted);
      if (outcome.kind === "model_failed") return handOff("model_unavailable");
      if (outcome.kind === "budget_refused") return handOff("budget_exhausted");
      if (outcome.kind === "envelope_inactive") return handOff("envelope_inactive");
      if (outcome.kind === "agent_paused") return handOff("agent_paused");
      // The record the task was started for is gone: it hands off before any model call, naming ids only.
      if (outcome.kind === "subject_erased") return handOff("subject_erased", subjectHandoff(spec, outcome.subject, history));

      unanswered.length = 0;
      // A slice-1 turn is kept whole; a recorded one by its row's id, its calls' tools and operation ids, and its wait.
      const turn: HarnessTurn | undefined = outcome.kind === "turn" ? outcome.turn : undefined;
      const turnId = outcome.kind === "recorded_turn" ? outcome.transcript_id : undefined;
      const recordedCalls = outcome.kind === "recorded_turn"
        ? outcome.calls.map((call, index) => ({ name: call.name, operation_id: `${spec.task_id}:r${String(round)}:c${String(index)}` }))
        : [];
      if (outcome.kind === "turn") history.push({ kind: "turn", round, turn: outcome.turn });
      else {
        const wait = outcome.wait_seconds === undefined ? {} : { wait_seconds: outcome.wait_seconds };
        history.push({ kind: "turn", round, transcript_id: outcome.transcript_id, turn_kind: outcome.turn_kind, calls: recordedCalls, ...wait });
      }
      const turnKind = outcome.kind === "turn" ? outcome.turn.kind : outcome.turn_kind;
      // A tool proposed on the closing round never runs, and nothing waits past it: the bound answers.
      if (closing && (turnKind === "tool_calls" || turnKind === "wait")) return handOff("round_limit");
      // An empty finish on the closing round answers through the bound reply, never a blank summary.
      const blank = turn?.kind === "finish" ? turn.summary.trim() === "" : outcome.kind === "recorded_turn" && outcome.blank === true;
      if (closing && turnKind === "finish" && blank) return handOff("round_limit");
      // A trigger that arrived while the model gave its last word is one that word never saw. The drain has marked
      // it dispatched and starts no ended task again, so the task reads it in another round before it ends.
      if ((turnKind === "finish" || turnKind === "handoff") && control() === undefined && pending.length > 0 && patched(LATE_TRIGGER_PATCH)) {
        if (round < spec.limits.max_rounds && Date.now() < deadline) {
          takeTriggers();
          // `MCP-32`: a set read before the trigger may have changed with it.
          listSets.clear();
          continue;
        }
        // No round is left: a person gets the trigger, with the agent's own handoff when that was its last word.
        if (turnKind === "finish") return handOff(round >= spec.limits.max_rounds ? "round_limit" : "wall_clock_limit");
      }
      switch (turnKind) {
        case "finish":
          return end(turn?.kind === "finish" ? { kind: "completed", summary: turn.summary } : { kind: "completed", transcript_id: turnId ?? "" });
        case "handoff":
          return turn?.kind === "handoff"
            ? handOff("agent_asked", turn.handoff)
            : end({ kind: "handed_off", reason: "agent_asked", transcript_id: turnId ?? "" });
        case "tool_calls": {
          const calls: RoundCall[] = turn?.kind === "tool_calls" ? turn.calls.map((call) => ({ name: call.name, call })) : recordedCalls;
          // This turn's workers (`IDN-14e`): started as their acts answer, their ends awaited after the turn's last act.
          const turnWorkers: { result: ToolResult; started: StartedWorker; end: TaskEnd | undefined }[] = [];
          for (const [index, { name, call }] of calls.entries()) {
            if (control() !== undefined) break;
            const startsWorker = name === toolNameOf(spec.app, AGENT_RUNTIME_NAMES.worker_task_capability) && patched(WORKER_TASK_PATCH);
            if (startsWorker && workersStarted >= WORKER_TASK_MAX_FANOUT) {
              // Fan-out: the orchestrator's 11th worker is refused before it acts; the kernel would refuse it too.
              const refused: ToolResult = { name, operation_id: `${spec.task_id}:r${String(round)}:c${String(index)}`, outcome: "refused", error_code: "conflict" };
              if (!records) history.push({ kind: "tool_result", round, result: refused });
              else pushResult(round, { ...refused, ...(await acts.recordToolResult({ spec, round, id: `${refused.operation_id}:result`, result: refused })) });
              continue;
            }
            step += 1;
            let result: Awaited<ReturnType<AgentTaskActivities["act"]>>;
            try {
              const which = call !== undefined ? { call } : { turn_id: turnId ?? "", name };
              // The founding trigger names the record the act's capability may bind its read to (`SEC-21f`).
              const founding = first === undefined ? {} : { founding: first };
              result = await actWithLimit({ spec, round, index, step, ...which, offered, deadline_ms: deadline, ...founding, complete_sets: listSets.completeTools() });
            } catch {
              return handOff("act_failed");
            }
            if (result.kind === "budget_refused") return handOff("budget_exhausted");
            const recordedCall = recordedCalls[index];
            // A mandated act's operation id is its business operation's (`CAP-31a`), which the act names; every handoff below names the act by it.
            if (recordedCall !== undefined) recordedCall.operation_id = result.result.operation_id;
            // A refused act ends the task with its handoff, behind its patch (`REFUSAL_HANDOFFS`).
            const refusal = result.kind === "result" ? undefined : REFUSAL_HANDOFFS[result.kind];
            if (refusal !== undefined && result.kind !== "result") {
              if (patched(refusal.patch)) {
                pushResult(round, result.result);
                return handOff(refusal.reason, refusal.handoff?.(spec, result, history));
              }
              if (refusal.unpatched !== undefined) return handOff(refusal.unpatched);
            }
            const started = result.kind !== "result" ? undefined : call !== undefined ? (result.result.output as StartedWorker | undefined) : result.worker?.started;
            if (startsWorker && result.result.outcome === "done" && started !== undefined) {
              const plan = call !== undefined ? (call.input as { plan?: unknown } | null)?.plan : undefined;
              // Recorded: the plan is model text, so the worker's start names the turn row and call that hold it (`ARCH-21c`).
              const planned = call === undefined && result.kind === "result" && result.worker?.planned === true;
              const nowS = Math.floor(Date.now() / 1000);
              const carried = new Set(started.capabilities);
              const workerSpec: AgentTaskSpec = {
                ...spec,
                task_id: started.worker_task_id,
                envelope_id: started.envelope_id,
                parent_task_id: spec.task_id,
                plan: typeof plan === "string" ? plan : planned ? "" : spec.plan,
                ...(planned ? { plan_ref: { task_id: spec.task_id, transcript_id: turnId ?? "", index } } : {}),
                ...(spec.entries === undefined ? {} : { entries: spec.entries.filter((entry) => carried.has(entry.capability)) }),
                // It ends no later than its orchestrator or its envelope.
                limits: {
                  max_rounds: spec.limits.max_rounds,
                  wall_clock_seconds: Math.max(1, Math.min(Math.floor((deadline - Date.now()) / 1000), started.exp - nowS)),
                },
              };
              const child = await startChild(AGENT_RUNTIME_NAMES.workflow, {
                workflowId: started.worker_task_id,
                args: [workerSpec],
                parentClosePolicy: ParentClosePolicy.TERMINATE,
              });
              workersStarted += 1;
              const entry: { result: ToolResult; started: StartedWorker; end: TaskEnd | undefined } = { result: result.result, started, end: undefined };
              turnWorkers.push(entry);
              startedWorkers.push({ task_id: started.worker_task_id, entry });
              void child.result().then(
                (end: TaskEnd) => {
                  entry.end = end;
                },
                () => {
                  entry.end = { kind: "handed_off", reason: "act_failed", handoff: boundReply(workerSpec, "act_failed", []) };
                },
              );
              continue;
            }
            pushResult(round, result.result);
          }
          if (turnWorkers.length > 0) {
            // A person's stop or take-over ends the wait; closing the orchestrator terminates its workers.
            await condition(() => turnWorkers.every((worker) => worker.end !== undefined) || control() !== undefined);
            for (const worker of turnWorkers) {
              if (!records) {
                const output = { ...worker.started, end: worker.end ?? null };
                history.push({ kind: "tool_result", round, result: { ...worker.result, output } });
                continue;
              }
              // Recorded: the worker's end, its text read from the worker's rows, is a row of this task's.
              const { transcript_id: _act, ...answered } = worker.result;
              const recorded = await acts.recordToolResult({
                spec,
                round,
                id: `${answered.operation_id}:end`,
                result: { ...answered, output: worker.started },
                worker_end: { task_id: worker.started.worker_task_id, end: worker.end ?? null },
              });
              pushResult(round, { ...answered, ...recorded });
            }
          }
          break;
        }
        case "wait": {
          const remaining = deadline - Date.now();
          if (remaining <= 0) return handOff("wall_clock_limit");
          const seconds = turn?.kind === "wait" ? turn.seconds : outcome.kind === "recorded_turn" ? (outcome.wait_seconds ?? 0) : 0;
          step += 1;
          await acts.recordStep({ task_id: spec.task_id, step, kind: "wait", summary: `wait up to ${String(seconds)}s`, status: "waiting" });
          const woke = await condition(() => pending.length > 0 || control() !== undefined, Math.min(seconds * 1000, remaining));
          const by = woke && pending.length > 0 ? "trigger" : "timeout";
          if (control() === undefined) {
            step += 1;
            await acts.recordStep({ task_id: spec.task_id, step, kind: "signal", summary: `woke by ${by}`, status: "running" });
          }
          takeTriggers();
          history.push({ kind: "woke", round, by });
          // `MCP-32`: a set read before the wait may have changed while it slept.
          listSets.clear();
          if (extensions.afterWait !== undefined && control() === undefined) await extensions.afterWait({ spec, round, by });
          break;
        }
      }
    }
  };
}
