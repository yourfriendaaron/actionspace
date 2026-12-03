/**
 * Test stand-ins for an app's agent-task tests and this package's: the
 * scripted model, the in-memory stores, and the kernel side of an agent's
 * authority built from the capability package's in-memory ports (envelope,
 * per-act token, inbox, model-spend ledger), and a scripted deposit-repository
 * vendor with reconcile (`CONN-19`). Never imported by shipping code.
 */
import {
  createMemoryAgentTokenPort,
  createMemoryEnvelopePort,
  createMemoryInboxPort,
  createMemoryModelSpendLedger,
  Gone,
  Indeterminate,
} from "@yourfriendaaron/capability";
import type {
  EffectOutcome,
  EffectsPort,
  EnvelopeIntrospection,
  ExternalEffect,
  MemoryAgentTokenPort,
  MemoryEnvelopePort,
  MemoryInboxPort,
  MemoryModelSpendLedger,
  ReconcileAnswer,
} from "@yourfriendaaron/capability";
import type { ActArgs } from "./activities.js";
import type { MemoryAgentTaskStore } from "./memory-stores.js";
import type { HarnessTurn, TaskEnd, ToolCall } from "./types.js";
import type { EvalModelSource } from "./eval-runner.js";
import { scriptedModel } from "./scripted-model.js";
import type { ScriptedLine, ScriptedModel, ScriptedModelOptions } from "./scripted-model.js";

export { createMemoryAgentTaskStore, createMemoryTriggerStore } from "./memory-stores.js";
export type { MemoryAgentTask, MemoryAgentTaskStore, MemoryTriggerStore } from "./memory-stores.js";

/** A task's end as a test compares it: a recorded finish summary or handoff read back from the row it names. */
export function endWithText(store: Pick<MemoryAgentTaskStore, "transcript">, end: TaskEnd): TaskEnd {
  if (!("transcript_id" in end)) return end;
  const turn = store.transcript.get(end.transcript_id)?.body as HarnessTurn | undefined;
  if (end.kind === "completed") return turn?.kind === "finish" ? { kind: "completed", summary: turn.summary } : end;
  return turn?.kind === "handoff" ? { kind: "handed_off", reason: end.reason, handoff: turn.handoff } : end;
}

/**
 * The call an act runs, as a test that wraps the act activity reads it: its
 * input on a slice-1 task, the turn's transcript row's after the patch.
 */
export function callOfAct(store: Pick<MemoryAgentTaskStore, "transcript">, args: ActArgs): ToolCall | undefined {
  if ("call" in args) return args.call;
  const turn = store.transcript.get(args.turn_id)?.body as HarnessTurn | undefined;
  return turn?.kind === "tool_calls" ? turn.calls[args.index] : undefined;
}
export { MEMORY_AGENT_SANDBOX_PROBES, createMemoryAgentSandbox, memorySandboxSecretPlaceholder } from "./memory-sandbox.js";
export type { MemoryAgentSandbox, MemoryAgentSandboxOptions, MemorySandboxRequest } from "./memory-sandbox.js";
export { ScriptedModelFailure, scriptedModel } from "./scripted-model.js";
export type { ScriptedLine, ScriptedModel, ScriptedModelOptions } from "./scripted-model.js";

export interface MemoryAgentAuthority {
  readonly envelope: MemoryEnvelopePort;
  readonly token: MemoryAgentTokenPort;
  readonly inbox: MemoryInboxPort;
  readonly ledger: MemoryModelSpendLedger;
}

/** The kernel side of an agent's authority, in memory, with each agent's daily model budget set. */
export function createMemoryAgentAuthority(
  options: {
    envelopes?: readonly EnvelopeIntrospection[];
    budgets?: readonly { agent_sub: string; currency: string; per_day_micro: number }[];
    now?: () => Date;
  } = {},
): MemoryAgentAuthority {
  const now = options.now ?? (() => new Date());
  const ledger = createMemoryModelSpendLedger({ now });
  for (const budget of options.budgets ?? []) ledger.setBudget(budget.agent_sub, budget.currency, budget.per_day_micro);
  return {
    envelope: createMemoryEnvelopePort(options.envelopes ?? [], { now }),
    token: createMemoryAgentTokenPort({ now }),
    inbox: createMemoryInboxPort(),
    ledger,
  };
}

/** One deposit the scripted repository holds, by idempotency key. */
export interface ScriptedDeposit {
  readonly target: string;
  readonly idempotency_key: string;
}

/**
 * A deposit-repository vendor stand-in (`CONN-19`): an `EffectsPort` whose
 * `send` deposits once per idempotency key and whose `reconcile` answers
 * from what it holds: `sent` for a key it deposited, `failed` for one it
 * never took. While `down`, `send` throws `Indeterminate` (the request may
 * or may not have landed: `lands_while_down` says which) and `reconcile`
 * throws, so a reconciliation drain reads `unknown` until it is back. A
 * deposit to a target in `gone` (a repository deleted at the vendor) throws
 * capability's `Gone` and lands nothing (`CONN-23`), so the reconcile kit's
 * vendor-gone case passes with `goneTarget: SCRIPTED_DEPOSIT_GONE_TARGET`.
 */
export interface ScriptedDepositRepository extends EffectsPort {
  readonly provider: string;
  /** The outage switch. */
  down: boolean;
  /** Whether a deposit sent while `down` lands all the same. Default `true`. */
  lands_while_down: boolean;
  /** The targets the vendor no longer holds. Default `SCRIPTED_DEPOSIT_GONE_TARGET` alone. */
  readonly gone: Set<string>;
  readonly deposits: ReadonlyMap<string, ScriptedDeposit>;
  readonly outcomes: { readonly effect: ExternalEffect; readonly outcome: EffectOutcome }[];
  /** Every key `reconcile` was asked about, in order. */
  readonly asked: string[];
  reconcile(idempotency_key: string): Promise<ReconcileAnswer>;
}

/** The target the scripted repository's vendor answers not-found for unless told otherwise. */
export const SCRIPTED_DEPOSIT_GONE_TARGET = "repo_deleted_at_vendor";

export function createScriptedDepositRepository(
  options: { provider?: string; gone?: readonly string[] } = {},
): ScriptedDepositRepository {
  const provider = options.provider ?? "deposit_repository";
  const deposits = new Map<string, ScriptedDeposit>();
  const repository: ScriptedDepositRepository = {
    provider,
    down: false,
    lands_while_down: true,
    gone: new Set(options.gone ?? [SCRIPTED_DEPOSIT_GONE_TARGET]),
    deposits,
    outcomes: [],
    asked: [],
    async stage() {},
    async send(effect) {
      const deposit = (): void => {
        if (!deposits.has(effect.idempotency_key)) {
          deposits.set(effect.idempotency_key, { target: effect.target, idempotency_key: effect.idempotency_key });
        }
      };
      if (repository.down) {
        if (repository.lands_while_down) deposit();
        throw new Indeterminate({ provider, idempotency_key: effect.idempotency_key });
      }
      if (repository.gone.has(effect.target)) throw new Gone(`The repository ${effect.target} no longer exists at the vendor.`);
      deposit();
    },
    async record(args) {
      repository.outcomes.push({ effect: { ...args.effect }, outcome: args.outcome });
    },
    async reconcile(idempotency_key) {
      repository.asked.push(idempotency_key);
      if (repository.down) throw new Error("The deposit repository cannot be reached.");
      return deposits.has(idempotency_key) ? "sent" : "failed";
    },
  };
  return repository;
}

// as-cxl.6: the in-memory timer store.
export { createMemoryTimerStore } from "./memory-stores.js";
export type { MemoryTimerStore } from "./memory-stores.js";

// as-cxl.2: the scripted model for an eval set (`WF-27`).
/** One run's scripted model, by case name and 1-based run. */
export interface ScriptedEvalRun {
  readonly case: string;
  readonly run: number;
  readonly model: ScriptedModel;
}

/**
 * Each case's lines by its name, read from round 1 on every run; a case
 * without lines fails each round. `models` holds every run's model, in run
 * order.
 */
export function scriptedEvalModel(
  scripts: Readonly<Record<string, readonly ScriptedLine[]>>,
  options: Omit<ScriptedModelOptions, "rounds"> = {},
): EvalModelSource & { readonly models: readonly ScriptedEvalRun[] } {
  const models: ScriptedEvalRun[] = [];
  return {
    models,
    forCase(evalCase, run) {
      const model = scriptedModel({ ...options, rounds: scripts[evalCase.name] ?? [] });
      models.push({ case: evalCase.name, run, model });
      return model;
    },
  };
}
