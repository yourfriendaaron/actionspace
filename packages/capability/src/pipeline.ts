// SECURITY: the one authorization and audit path; step order is the guarantee, `contracts/security.md` "Security-sensitive paths".
/**
 * The one path from any surface into the domain (`contracts/capability.md`
 * "The pipeline"). Step order is the guarantee (`AUTHZ-02`): scope before any
 * database read, admission after authorization so a failed caller cannot drain
 * another principal's bucket. No bypass (`CAP-02`, `IDN-04`). Do not reorder;
 * `packages/conformance/test/pipeline-order.test.ts` holds the order.
 * Resource-specific business rules live in the handler (`CAP-10`), unchecked here.
 */

import type { z } from "zod";
import type { AuthzContext, OperatorContext } from "./context.js";
import { KERNEL_NAME } from "./kernel-name.js";
import { claimsAreDegraded, limiterBucket } from "./context.js";
import type {
  ExternalEffect,
  EffectContext,
  EffectOutcome,
  EffectResult,
  InvocableCapability,
  InvocationContext,
  InvokedBy,
  LineageEntry,
  ReportedSpend,
} from "./invocation-context.js";
import { isReportedAmount } from "./invocation-context.js";
import type { AuditStateSide, NeededPort, RegisteredCapability, Surface } from "./descriptor.js";
import { domainOf, reachedByAgent } from "./descriptor.js";
import {
  assertRegistered,
  handlerOf,
  admittingScopes,
  listVisibility,
  ownerVisibility,
  portNeeds,
  PORT_NEEDS,
  searchVisibility,
  singleResourceVisibility,
  visibilityBypassScope,
  INTERACTIVE_SURFACES,
  isUnboundedRestrictedDestructive,
  reachesDestructive,
  DEFAULT_TYPING_AHEAD_RATE_LIMIT,
  typingAheadBucket,
  writes,
} from "./descriptor.js";
import type {
  AuditEnvelope,
  AuditExternalRef,
  AuditStateDigest,
} from "./audit.js";
import {
  auditStateDigest,
  IDEMPOTENCY_KEY_PATTERN,
  indeterminateOutcome,
  storedAuditExternal,
} from "./audit.js";
import type {
  CapabilityRuntimePorts,
  SpendOwner,
  UnitOfWork,
} from "./ports.js";
import { readSpendCap } from "./ports.js";
import { isSensitive } from "./data-class.js";
import { DEFAULT_FREEZE_CACHE, freezeGate } from "./freeze-gate.js";
import { afterSettled, createInvocationRecord } from "./invocation-record.js";
import { homeOf, watchesChanges, writesSearchable } from "./registry.js";
import { UNNAMED_SOURCE_ID, emptyLineage, frozenLineage, learningRefused, lineageRefusal, recordLineage } from "./lineage.js";
import { notifiedKinds } from "./notification.js";
import type { NotificationOrigin } from "./notification.js";
import type { ContactMessageOrigin } from "./contacts.js";
import { contactKindNames } from "./contact-kind.js";
import { openUnitWatches } from "./unit-watch.js";
import type { UnitStagings } from "./unit-watch.js";
import { canonicalize, sha256Hex } from "./canonical.js";
import { errorLogFields } from "./redact.js";
import { admitAgent, admittedAuthority } from "./agent-admission.js";
import type { AgentAdmission } from "./agent-admission.js";
import { finishMandatedAct, finishModelRound, reserveMandatedAct, reserveModelRound } from "./agent-reservation.js";
import type { MandatedAct, ModelRound } from "./agent-reservation.js";
import { runAgentSandbox } from "./agent-sandbox.js";
import { askStore, askToHold, checkDispatch } from "./dispatch.js";
import type { StoreAnswer } from "./dispatch.js";
import { PayeeRefused, moneyEffectRefusal, payableOf } from "./money.js";
import type { MoneyChecks } from "./money.js";
import { PAYMENT_PROVIDER_NAME } from "./payment-provider.js";
import { dispatchEffect } from "./dispatch-effect.js";
import { effectPayloadCopy, readStoredResponse, refusalError, respondAfterEffects, storedResponse } from "./effect-response.js";
import type { EffectAnswer } from "./effect-response.js";
import { AgentLeaseRefused, OwnAccountOutwardRefused } from "./agent-ports.js";
import type { AgentTaskRef } from "./agent-ports.js";
import {
  BadRequest,
  Conflict,
  DomainError,
  Forbidden,
  Indeterminate,
  InternalError,
  InvalidInput,
  InvalidToken,
  Locked,
  NotFound,
  RateLimited,
  ServiceUnavailable,
  SpendCapReached,
  secondsToSpendWindowReset,
} from "./errors.js";
import type { DeniedReason, ProblemIssue } from "./errors.js";

/**
 * `CAP-18`: who a spend is booked for, as the kernel's spend record shows it.
 * The verified effective user, when the call is for one. Its workload is
 * `chat` for the person's own call on an interactive surface, and
 * `background` for any other: a job, the command line, or a cloud agent
 * working for them on any surface (`CAP-18a`). A call for no user (a service
 * on its own account, a cloud agent on its own) books no owner, and its spend
 * is unallocated.
 */
function spendOwner(ctx: Pick<AuthzContext, "acting_for" | "principal" | "envelope_id">, surface: Surface): SpendOwner | undefined {
  if (ctx.acting_for.type !== "user") return undefined;
  const agent = ctx.principal.type === "agent" || ctx.envelope_id !== undefined;
  return { budget_subject: ctx.acting_for.sub, workload: !agent && INTERACTIVE_SURFACES.includes(surface) ? "chat" : "background" };
}

/** The transport-free request summary the audit envelope needs (`CAP-03`). */
export interface InvocationMeta {
  correlation_id: string;
  request_id: string;
  /** The projection the call arrived through; the audit row's `surface` (`AUD-06b`). */
  surface: Surface;
  ip?: string;
  user_agent?: string;
  /** Deduplication key (`API-13`), read only under `idempotency: "key"`; absent means none. */
  idempotency_key?: string;
  /**
   * Told, for a mandated act the caller started, whether its `mandate_policy`
   * found it inside its entry's bounds (it runs) or outside (it is staged for
   * the grantor), so an agent task labels the act as it went (`AUTHZ-15b`).
   */
  onMandatedAct?: (standing: { readonly within: boolean }) => void;
  /**
   * The agent task this act runs for, set by the agent runtime's act: its
   * act on a target record takes the task's lease first (`CAP-32`), and a
   * worker's handler reads its orchestrator from it.
   */
  agent_task?: AgentTaskRef;
  /**
   * The agent task's read set, set by the agent runtime's act beside
   * `agent_task` (`DATA-25`). It reaches `ctx.lineage` only on the agent act
   * surface: a direct call on `job` for an admitted agent's task, and a
   * call nested in it inherits its caller's. Anywhere else it is ignored, and
   * `ctx.lineage` is empty.
   */
  lineage?: readonly LineageEntry[];
  /**
   * `MCP-38`, `AUD-03`: a refusal the surface has already decided for this
   * call, such as a live-catalog runner asked for a tool outside its tier.
   * The call is refused with it once authorization passes, so the refusal is
   * audited under the capability; the handler never runs.
   */
  surface_refusal?: DomainError;
}

/** `ctx` is a verified `AuthzContext` or the tokenless operator bootstrap (`AUD-06a`, `AUD-06d`). */
export type Invoke = <I extends z.ZodType, O extends z.ZodType>(
  cap: RegisteredCapability<I, O>,
  rawInput: unknown,
  ctx: AuthzContext | OperatorContext,
  meta: InvocationMeta,
) => Promise<z.infer<O>>;

/** Zod issues to `errors[]`. `ERR-04`: every issue. */
function toIssues(error: z.ZodError): ProblemIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map((p) => String(p)).join("."),
    code: issue.code,
    // No value: it could carry a secret, and this layer cannot tell (`ERR-04`).
    message: issue.message,
  }));
}

/**
 * `CAP-17` on raw input: the call is one of search's typing-ahead calls. Only
 * the own boolean `true` says so, the value step 4 then admits as it stands
 * and the handler reads; anything else is held to search's own limit and cap.
 */
function isTypingAhead(cap: { search?: unknown }, rawInput: unknown): boolean {
  if (cap.search === undefined || rawInput === null || typeof rawInput !== "object" || Array.isArray(rawInput)) return false;
  return Object.prototype.hasOwnProperty.call(rawInput, "typing_ahead") && (rawInput as Record<string, unknown>)["typing_ahead"] === true;
}

/** `CAP-25` on raw input, own properties only; a non-array is left to step 4. */
function exceedsBatch(rawInput: unknown, path: string, max: number): boolean {
  let node = rawInput;
  for (const segment of path.split(".")) {
    if (node === null || typeof node !== "object") return false;
    if (!Object.prototype.hasOwnProperty.call(node, segment)) return false;
    node = (node as Record<string, unknown>)[segment];
  }
  return Array.isArray(node) && node.length > max;
}

/**
 * The id at `resource_id_path` in raw input, so denial rows name a subject
 * (`CAP-26`). Own properties only: a prototype walk would yield a plausible wrong id.
 */
function resourceIdFromInput(cap: { resource_id_path?: string }, rawInput: unknown): string | undefined {
  const path = cap.resource_id_path;
  if (path === undefined) return undefined;
  let node: unknown = rawInput;
  for (const segment of path.split(".")) {
    if (node === null || typeof node !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(node, segment)) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return typeof node === "string" ? node : undefined;
}

/**
 * `readonly` stops only the type checker; a cast could still rename the
 * request (`OBS-03`) or swap the key a provider deduplicates on (`CAP-23`).
 */
function lockFields<T extends object>(ctx: T, ...fields: Array<keyof T & string>): void {
  for (const field of fields) {
    Object.defineProperty(ctx, field, {
      value: ctx[field],
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }
}

/**
 * Step 4a's intent hash (`API-13`, `ARCH-21`). The store keys on the acting
 * principal, so the EFFECTIVE principal here separates two users one service
 * delegates for; a collision would replay one caller's response to another.
 */
async function intentHash(
  name: string,
  input: unknown,
  effectivePrincipal: { sub: string; type: string },
): Promise<string> {
  const identity = `${effectivePrincipal.type}\n${effectivePrincipal.sub}`;
  return sha256Hex(`${name}\n${identity}\n${canonicalize(input)}`);
}

/**
 * The key a nested call claims: a digest of the inherited key and the call's
 * intent hash (which names the capability, the effective principal and the
 * canonical input). 7 + 64 characters, inside `API-13`'s grammar.
 */
async function nestedKey(inherited: string, intent: string): Promise<string> {
  return `nested:${await sha256Hex(`${inherited}\n${intent}`)}`;
}

/** Whether the port a need names is wired; `limiter` and `budget` are typed required and checked at runtime. */
function isWired(ports: CapabilityRuntimePorts, port: NeededPort): boolean {
  if (port === "limiter") return typeof ports.limiter?.take === "function";
  if (port === "budget") return typeof ports.budget?.hasRoom === "function";
  if (port === "effects") return typeof ports.effects?.read === "function";
  return ports[port] !== undefined;
}

/** The ports a unit of work stands on, refused at step 5 in `portNeeds` order (`DATA-21`, `DATA-14`, `AUD-10`). */
const UNIT_PORTS: ReadonlySet<NeededPort> = new Set(["visibilitySession", "handles", "outbox"]);

/** Refuse at boot an unwired port a capability needs; per-invocation refusals read the same needs. */
export function assertPortsFor(
  capabilities: Iterable<RegisteredCapability>,
  ports: CapabilityRuntimePorts,
): void {
  const missing: string[] = [];
  const caps = [...capabilities];
  for (const cap of caps) {
    for (const need of portNeeds(cap)) {
      if (!isWired(ports, need.port)) missing.push(`${cap.name} needs ${need.what}`);
    }
  }
  // `CAP-29`, `DATA-14`: an app that defines the change read wires its store, or its writes leave no mark.
  const watcher = caps.find((cap) => cap.watch !== undefined);
  if (watcher !== undefined && !isWired(ports, "changeMarks")) {
    missing.push(`${watcher.name} needs a change-mark store (ports.changeMarks, DATA-14)`);
  }
  if (missing.length > 0) {
    throw new Error(`The capability runtime is not wired for its registry: ${missing.join("; ")}.`);
  }
}

export interface InvokerOptions {
  registry?: { all(): Iterable<RegisteredCapability> };
  /**
   * `CAP-31a`, `CAP-30g`: the app's money checks (`createMoneyChecks`), which
   * key a money capability's operation on its payable record and run the
   * payee check before a payout leaves. A registry holding a money capability
   * is refused without them.
   */
  money?: MoneyChecks;
}

/**
 * `AUD-06d`: the kernel's ingest refuses a `kernel.` action from any app, so
 * an app's row under one would quarantine for ever. Only the kernel files one.
 */
function claimsKernelAction(cap: Pick<RegisteredCapability, "audit_action">, app: string): boolean {
  return app !== KERNEL_NAME && cap.audit_action.startsWith(`${KERNEL_NAME}.`);
}

export function createInvoker(ports: CapabilityRuntimePorts, options: InvokerOptions = {}): Invoke {
  const freeze = freezeGate(ports, ports.freeze_cache ?? DEFAULT_FREEZE_CACHE);
  if (options.registry !== undefined) {
    const claimant = [...options.registry.all()].find((cap) => claimsKernelAction(cap, ports.app));
    if (claimant !== undefined) {
      throw new Error(`${claimant.name}: audit_action "${claimant.audit_action}" is in the kernel. namespace, which only the kernel files; app "${ports.app}" declares it (AUD-06d).`);
    }
    assertPortsFor(options.registry.all(), ports);
  }
  if (options.money === undefined && options.registry !== undefined) {
    const mover = [...options.registry.all()].find((cap) => cap.money_movement !== undefined);
    if (mover !== undefined) throw new Error(`The capability runtime is not wired for its registry: ${mover.name} needs the app's money checks (options.money, CAP-34).`);
  }
  const preDispatch = options.money === undefined ? undefined : options.money.preDispatch.bind(options.money);

  /** An invocation's `ctx.invoke` and `ctx.dispatch` end with it, so neither is kept and called later. */
  const run = async function run<I extends z.ZodType, O extends z.ZodType>(
    cap: RegisteredCapability<I, O>,
    rawInput: unknown,
    ctx: AuthzContext | OperatorContext,
    meta: InvocationMeta,
    invokedBy: InvokedBy,
    inherited?: readonly LineageEntry[],
  ): Promise<z.infer<O>> {
    const life = { settled: false };
    try {
      return await runOnce(cap, rawInput, ctx, meta, invokedBy, life, inherited);
    } finally {
      life.settled = true;
    }
  };

  const runOnce = async function runOnce<I extends z.ZodType, O extends z.ZodType>(
    cap: RegisteredCapability<I, O>,
    rawInput: unknown,
    ctx: AuthzContext | OperatorContext,
    meta: InvocationMeta,
    invokedBy: InvokedBy,
    life: { readonly settled: boolean },
    inherited: readonly LineageEntry[] = emptyLineage(),
  ): Promise<z.infer<O>> {
    // The brand is erasable; refuse a cast value first.
    assertRegistered(cap);
    const spends: ReportedSpend[] = [];
    const stagedEffects: ExternalEffect[] = [];
    // Hoisted so `fail` unwinds them wherever a rejection lands.
    let claimedKey: { key: string; claim_token: string } | undefined;
    let unit: UnitOfWork | undefined;
    let handlerErrorLogged = false;
    // Set at step 5 on a unit whose handle is this run's alone; reading it ends the watch (`NTF-02`, `CNT-02a`, `CAP-20`).
    let readUnit: (() => UnitStagings) | undefined;
    // as-fsy: a cloud agent's admission, and the model round it reserved.
    let agentAdmission: AgentAdmission = { kind: "not_agent" };
    let modelRound: ModelRound = { kind: "none" };
    // as-8wp.5: a mandated act's standing and the reservation it booked (`CAP-31`).
    let mandatedAct: MandatedAct = { kind: "none" };

    // Before step 2, so denial rows carry the subject (`CAP-26`).
    const inputResourceId = resourceIdFromInput(cap, rawInput);

    // Every row this invocation writes, and what its handler adds to its own (`AUD-06e`, `AUD-17`).
    const record = createInvocationRecord({
      ports,
      cap,
      domain: domainOf(cap.resource_type),
      ctx,
      meta,
      ...(inputResourceId === undefined ? {} : { input_resource_id: inputResourceId }),
      life,
    });

    /**
     * A failure propagates (`AUD-10`). Without an outbox the row posts to the
     * kernel synchronously and fails closed, which is why a write needs an outbox.
     */
    const write = async (row: AuditEnvelope, unit?: UnitOfWork): Promise<void> => {
      if (ports.outbox === undefined) {
        await ports.audit.emit(row);
        return;
      }
      await ports.outbox.stage({
        envelope: row,
        ...(unit === undefined ? {} : { unit }),
      });
    };

    const stateDeclaration = cap.audit_state;

    /**
     * `AUD-16`: a throwing or malformed reader omits the digest, never fails the call.
     * The unit's savepoint undoes a statement of the reader's that failed, so the write stands.
     */
    const supplyStateSide = async (
      side: "before" | "after",
      on: UnitOfWork | undefined,
      read: () => unknown,
    ): Promise<AuditStateSide | undefined> => {
      let supplied: unknown;
      try {
        supplied = on?.savepoint === undefined ? await read() : await on.savepoint(async () => read());
      } catch (err) {
        ports.logger.internal("audit_state_side_failed", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          side,
          ...errorLogFields(err),
        });
        return undefined;
      }
      if (supplied === undefined) return undefined;
      if (supplied === null || typeof supplied !== "object") {
        ports.logger.internal("audit_state_side_invalid", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          side,
        });
        return undefined;
      }
      const candidate = supplied as { record?: unknown; version?: unknown };
      if (candidate.record === null || typeof candidate.record !== "object") {
        ports.logger.internal("audit_state_side_invalid", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          side,
        });
        return undefined;
      }
      if (candidate.version !== undefined && typeof candidate.version !== "string") {
        ports.logger.internal("audit_state_side_invalid", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          side,
        });
        return undefined;
      }
      return candidate.version === undefined
        ? { record: candidate.record }
        : { record: candidate.record, version: candidate.version };
    };

    /** A field the canonicalizer refuses omits that side rather than losing the row. */
    const digestStateSide = async (
      side: "before" | "after",
      supplied: AuditStateSide | undefined,
    ): Promise<AuditStateDigest | undefined> => {
      if (supplied === undefined || stateDeclaration === undefined) return undefined;
      try {
        return await auditStateDigest({
          record: supplied.record,
          fields: stateDeclaration.fields,
          ...(supplied.version === undefined ? {} : { version: supplied.version }),
        });
      } catch {
        ports.logger.internal("audit_state_digest_failed", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          side,
        });
        return undefined;
      }
    };

    /** `true` when the write is known gone; a driver error must not replace the domain error. */
    const rollBack = async (unit: UnitOfWork | undefined): Promise<boolean> => {
      if (unit === undefined) return true;
      try {
        await unit.rollback();
        return true;
      } catch {
        ports.logger.internal("unit_rollback_failed", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
        });
        return false;
      }
    };

    /** On `false` only the lease frees the key; a retry inside it is refused. */
    const releaseKey = async (
      claimed: { key: string; claim_token: string } | undefined,
    ): Promise<boolean> => {
      if (claimed === undefined || ports.idempotency === undefined) return true;
      try {
        await ports.idempotency.release({
          capability: cap.name,
          principalSub: ctx.principal.sub,
          key: claimed.key,
          claim_token: claimed.claim_token,
        });
        return true;
      } catch {
        ports.logger.internal("idempotency_release_failed", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
        });
        return false;
      }
    };

    /** The key is released only after a confirmed rollback, or a retry could repeat the mutation. */
    const unwind = async (
      unit: UnitOfWork | undefined,
      claimed: { key: string; claim_token: string } | undefined,
    ): Promise<void> => {
      const undone = await rollBack(unit);
      const freed = undone ? await releaseKey(claimed) : false;
      // A rolled-back invocation releases its model round (`CAP-18`); one whose
      // rollback is unknown leaves it to recovery, since the model may have spent.
      if (undone) {
        await finishModelRound({ ports, round: modelRound, committed: false, spends, correlation_id: meta.correlation_id });
        // So does a mandated act: the act did not happen (`CAP-18b`).
        await finishMandatedAct({ ports, act: mandatedAct, outcome: "rolled_back", capability: cap.name, correlation_id: meta.correlation_id });
      }
      modelRound = { kind: "none" };
      mandatedAct = { kind: "none" };
      if (!undone || !freed) {
        ports.logger.internal("invocation_unwound_incompletely", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          rolled_back: undone,
          key_released: freed,
        });
      }
    };

    /** Error classes only (`SEC-05`). */
    const logAuditWriteFailure = (original: unknown, recordingFailed: unknown): void => {
      ports.logger.internal("failure_audit_write_failed", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        original_error: original instanceof Error ? original.name : typeof original,
        recording_error:
          recordingFailed instanceof Error ? recordingFailed.name : typeof recordingFailed,
      });
    };

    /** Returns the recording failure so the original error still reaches the caller (`ERR-11`). */
    const auditFailure = async (err: unknown, own: boolean): Promise<unknown> => {
      try {
        await write(record.errorRow(err, own));
        return undefined;
      } catch (recordingFailed) {
        return recordingFailed;
      }
    };

    /** `DATA-14`: the call already happened, so a failed record is left for reconciliation. */
    const recordEffectOutcome = async (
      effect: ExternalEffect,
      outcome: EffectOutcome,
      result?: EffectResult,
    ): Promise<StoreAnswer> =>
      askStore(async () => {
        // Absent, not `{}`: "returns nothing" differs from "returned empty".
        await ports.effects!.record({
          effect,
          outcome,
          ...(result === undefined ? {} : { result }),
        });
        return true;
      });

    /**
     * A failure after the work took effect (`CAP-35`): its own row, then the
     * error. Every caller's answer here is `indeterminate`, `502` or a
     * sender's declared refusal, never a `500`, which would assert nothing
     * happened (`ERR-03a`).
     */
    const failAfterEffect = async (err: Error): Promise<never> => {
      const recordingFailed = await auditFailure(err, false);
      if (recordingFailed !== undefined) logAuditWriteFailure(err, recordingFailed);
      throw err;
    };

    /**
     * Step 7c, on a first run and on a replay alike (`CAP-35`). A sent effect's
     * call cannot be undone, so a result, `respond` or answer that fails is
     * `indeterminate` under that effect's key: a same-key retry replays from
     * the intent row once `respond` is fixed. With no effect sent, the write
     * alone happened, and the failure is the step 6 server bug's `500`.
     */
    const answerAfterEffects = async (output: z.infer<O>, effects: readonly EffectAnswer[]): Promise<z.infer<O>> => {
      const verdict = respondAfterEffects(cap, output, effects);
      if (verdict.ok) return verdict.output;
      // Only a sent effect's call was made; with every effect held, the write alone happened.
      const named = effects.find((answer) => !answer.held);
      ports.logger.internal("effect_response_failed", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        provider: named?.effect.provider ?? "none",
        reason: verdict.reason,
        ...(verdict.issue_count === undefined ? {} : { issue_count: verdict.issue_count }),
      });
      if (named === undefined) return failAfterEffect(new InternalError("The response failed its own schema."));
      return failAfterEffect(
        new Indeterminate({
          provider: named.effect.provider,
          idempotency_key: named.effect.idempotency_key,
          detail: `The call to ${named.effect.provider} was made, and its result could not be returned. Retry under the same idempotency key.`,
        }),
      );
    };

    /**
     * A same-key replay of a capability declaring `respond` (`CAP-35`,
     * `API-13`): each effect the first run staged is read from its intent row,
     * never sent. Only when every one is `sent` or `held` does step 7c answer,
     * with the row's result and payload; a `failed` one is the refusal the row
     * keeps when the capability still declares it, else `502`, and one with no
     * recorded outcome (undispatched, a failed record, `indeterminate` until
     * the reconciliation drain records it, an unreadable row, or a row
     * another capability or actor staged) is `indeterminate`.
     */
    const replayAnswer = async (
      output: z.infer<O>,
      effects: readonly ExternalEffect[],
    ): Promise<z.infer<O>> => {
      const port = ports.effects;
      if (port?.read === undefined) return refuseNeed(PORT_NEEDS.effects_read.refusal);
      const answers: EffectAnswer[] = [];
      for (const effect of effects) {
        let row: Awaited<ReturnType<NonNullable<typeof port.read>>>;
        try {
          row = await port.read(effect);
        } catch {
          // An unreadable row is an unknown outcome, never a success.
          row = undefined;
        }
        // Another claim's row says nothing of this claim's effect, and its result and payload are not this caller's.
        // A row naming no capability or no actor is not shown to be this claim's, as a stage treats it (fail closed).
        const foreign =
          row !== undefined &&
          (row.capability !== cap.name ||
            row.actor === undefined ||
            row.actor.sub !== ctx.principal.sub ||
            row.actor.type !== ctx.principal.type);
        if (foreign) row = undefined;
        if (row?.outcome === "sent") {
          const payload = effectPayloadCopy(row.payload);
          answers.push({
            effect,
            held: false,
            ...(row.result === undefined ? {} : { result: row.result }),
            ...(payload === undefined || payload === null ? {} : { payload }),
          });
          continue;
        }
        if (row?.outcome === "held") {
          answers.push({ effect, held: true });
          continue;
        }
        ports.logger.internal("idempotent_replay_effect_unsent", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          provider: effect.provider,
          outcome: foreign ? "foreign" : (row?.outcome ?? "unrecorded"),
        });
        if (row?.outcome === "failed") {
          const refused = row.refusal === undefined ? undefined : refusalError(row.refusal, cap.failure_states ?? []);
          if (refused !== undefined) return failAfterEffect(refused);
          return failAfterEffect(
            new DomainError({
              code: "bad_gateway_upstream",
              detail: `The call to ${effect.provider} failed, so this request's effect was not made.`,
            }),
          );
        }
        return failAfterEffect(
          new Indeterminate({
            provider: effect.provider,
            idempotency_key: effect.idempotency_key,
            detail: `The call to ${effect.provider} has no recorded outcome yet. It may have taken effect. Retry under the same idempotency key.`,
          }),
        );
      }
      return answerAfterEffects(output, answers);
    };

    /** `CAP-18`: an amount outside either form never reaches the ledger. */
    const recordSpend = async (spend: ReportedSpend): Promise<void> => {
      if (typeof spend.amount === "number" && !isReportedAmount(spend.amount)) {
        throw new InternalError(
          `${cap.name}: a reported spend amount given as a number is finite and non-negative (CAP-18).`,
        );
      }
      if (!isReportedAmount(spend.amount)) {
        throw new InternalError(
          `${cap.name}: a reported spend amount given as a string is a plain non-negative decimal of at most 40 characters (CAP-18).`,
        );
      }
      // The owner bucket the cap checks key on (`CAP-17`): one user of a delegated client spends only its own.
      const owner = spendOwner(ctx, meta.surface);
      await ports.budget.record({
        capability: cap.name,
        principalSub: ctx.principal.sub,
        bucket: limiterBucket(ctx),
        ...(owner === undefined ? {} : { owner }),
        spend,
      });
    };

    /** `CAP-18`, step 7b: the work is committed, so the caller logs a failure, not throws. */
    const recordEffectSpend = async (spend: ReportedSpend): Promise<boolean> => {
      try {
        await recordSpend(spend);
        return true;
      } catch {
        return false;
      }
    };

    /** `AUD-17`: one line per marked invocation, for whoever reconciles; the row alone pages nobody. */
    const logUnobserved = (mark: AuditExternalRef): void => {
      ports.logger.internal("outcome_unobserved", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        provider: mark.provider,
      });
    };

    /**
     * The one owner of a non-refusal rejection. A marked invocation fails as
     * `Indeterminate` naming its mark, whatever failed: any other code would
     * tell the caller the request took no effect (`ERR-03a`) and disagree with
     * the row (`AUD-08`). The error it replaces is kept in the log.
     */
    const fail = async (err: unknown): Promise<never> => {
      readUnit?.();
      await unwind(unit, claimedKey);
      const recordingFailed = await auditFailure(err, true);
      if (recordingFailed !== undefined) {
        logAuditWriteFailure(err, recordingFailed);
      }
      const unobserved = record.unobserved;
      if (unobserved === undefined) throw err;
      if (!handlerErrorLogged) {
        ports.logger.internal("handler_error", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          ...errorLogFields(err),
        });
      }
      logUnobserved(unobserved);
      throw new Indeterminate(unobserved);
    };

    const guard = async <T>(op: () => Promise<T>): Promise<T> => {
      try {
        return await op();
      } catch (err) {
        return fail(err);
      }
    };

    /**
     * The one owner of a refusal. It releases every reservation the invocation
     * holds (unit, key, model round, mandated act), writes the refusal's row
     * and throws its error. A marked invocation answers as `fail` makes it,
     * never with the refusal's code (`ERR-03a`, `AUD-17`). A refusal before any
     * row (`CAP-15`, `AUD-06d`) passes no row.
     */
    const refuse = async (
      error: Error,
      row: { denied_reason: DeniedReason } | { error_code: string } | undefined,
    ): Promise<never> => {
      if (record.unobserved !== undefined) return fail(error);
      readUnit?.();
      await unwind(unit, claimedKey);
      // Even under `audit: "none"` (`AUTHZ-07`, `AUD-03`).
      if (row !== undefined) await write(record.row("denied_reason" in row ? "denied" : "error", row));
      throw error;
    };

    /** An unwired port is never the permissive answer. */
    const refuseUnwired = async (event: string, detail: string): Promise<never> => {
      ports.logger.internal(event, {
        capability: cap.name,
        correlation_id: meta.correlation_id,
      });
      return refuse(new InternalError(detail), { error_code: "internal_error" });
    };

    /** Refuses a need the call path checks itself; the event and detail are the needs table's. */
    const refuseNeed = (refusal: { event: string; detail: string }): Promise<never> =>
      refuseUnwired(refusal.event, refusal.detail);

    /** `AUTHZ-08`'s carve-out: `503`, not `423`, since the remedy is a retry (`AUD-08`). */
    const refuseBlind = async (
      event: string,
      reason: Extract<DeniedReason, "freeze_unreadable" | "claims_degraded">,
      detail: string,
    ): Promise<never> => {
      ports.logger.internal(event, {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        data_class: cap.data_class,
      });
      return refuse(new ServiceUnavailable(detail), { denied_reason: reason });
    };

    // A budget is a rate limit in money, audited as one; the error names the
    // spend cap and its reset so a caller tells it from a request rate (`CAP-18`).
    const refuseSpend = (detail: string): Promise<never> =>
      refuse(new SpendCapReached(detail, secondsToSpendWindowReset(ports.now())), { denied_reason: "rate_limited" });

    const deny = (reason: DeniedReason): Promise<never> =>
      refuse(reason === "frozen" ? new Locked() : new Forbidden(reason), { denied_reason: reason });

    // `CAP-15`: a surface reaches only what it offers, whoever mounted it. A
    // nested call keeps its parent's surface and is the parent's to admit.
    // Before any row: the capability does not exist on this surface.
    if (invokedBy.kind === "surface" && !cap.surfaces.includes(meta.surface)) {
      ports.logger.internal("surface_not_offered", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        surface: meta.surface,
      });
      return refuse(new NotFound("capability", cap.name), undefined);
    }

    // `AUD-06d`: a forwarding surface, and every surface of an app that is not
    // the kernel, refuses a tokenless context and the `operator:` namespace,
    // with or without a token, before any write and with no row: the kernel
    // admits such a row only from itself. Only the kernel's in-process caller
    // on `cli` or `job` acts as an operator.
    if (
      (INTERACTIVE_SURFACES.includes(meta.surface) || ports.app !== KERNEL_NAME) &&
      (ctx.token === null || ctx.principal.sub.startsWith("operator:") || ctx.acting_for.sub.startsWith("operator:"))
    ) {
      return refuse(new InvalidToken("The operator namespace is refused on this surface.", "operator_namespace"), undefined);
    }

    // `AUD-06d`: an app's `kernel.` action, for an invoker built without its
    // registry. No row: that row would be the one the kernel refuses.
    if (claimsKernelAction(cap, ports.app)) {
      ports.logger.internal("reserved_action_declared", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
      });
      return refuse(new InternalError(`${cap.name} declares an audit action only the kernel files.`), undefined);
    }

    // 1. Authenticate. A connection can outlive its token (`MCP-06`), so `exp`
    // is re-checked, whole seconds, exclusive (`JWT-06`, `ERR-03`, `AUD-06d`).
    if (ctx.token !== null && Math.floor(ports.now().getTime() / 1000) >= ctx.token.exp) {
      return fail(new InvalidToken("The retained authorization token has expired.", "retained_token_expired"));
    }

    // 2. Authorize. Scope is the only gate; roles never (`AUTHZ-03`, `no-role-gate`).
    // The app's search is admitted by any declared resource type's read scope (`CAP-20`).
    if (!admittingScopes(cap).some((scope) => ctx.scopes.includes(scope))) {
      return deny("missing_scope");
    }

    // `AUTHZ-10`, `CAP-19`.
    // `DATA-20a`: a derived erasure crosses owners by its erasure policies alone, never the bypass.
    const bypass = ctx.scopes.includes(visibilityBypassScope(ports.app)) && homeOf(cap)?.derivedErasureDomain(cap.name) === undefined;
    const single = singleResourceVisibility(cap);
    if (single !== undefined && !bypass) {
      const relations = ports.relations;
      // Fail closed.
      if (relations === undefined) return refuseNeed(PORT_NEEDS.relations.refusal);
      // Before validation, so a malformed id looks like a foreign one (`SEC-06`).
      const id = (rawInput as Record<string, unknown> | null | undefined)?.[single.id];
      const related = await guard(() =>
        relations.isRelated({
          resource: single.resource,
          id,
          relations: single.relation,
          subjectSub: ctx.acting_for.sub,
        }),
      );
      if (!related) {
        // 404, never 403 (`AUTHZ-04`).
        return refuse(new NotFound(single.resource), { denied_reason: "out_of_scope" });
      }
    }

    // `MCP-38`, `AUD-03`: the surface's own refusal, after authorization so its row is the capability's.
    if (invokedBy.kind === "surface" && meta.surface_refusal !== undefined) {
      return refuse(meta.surface_refusal, { error_code: meta.surface_refusal.code });
    }

    // `CAP-25`: a call that arrived through `mcp` reaches no capability the rule keeps off it.
    // The row is this capability's own, so a caller that catches the throw cannot lose it.
    if (invokedBy.kind === "capability" && meta.surface === "mcp" && isUnboundedRestrictedDestructive(cap)) {
      ports.logger.internal("nested_invocation_refused", {
        capability: invokedBy.name,
        callee: cap.name,
        correlation_id: meta.correlation_id,
        reason: "unbounded_restricted_destructive_through_mcp",
      });
      return fail(
        new InternalError(
          `${invokedBy.name}: ${cap.name} is a restricted destructive capability with no bound, which a call through "mcp" cannot reach (CAP-25).`,
        ),
      );
    }

    // `SEC-29`: a presigned link is a bearer credential, so no call that
    // arrived through `mcp` carries one out, nested or not. Its row is this
    // capability's own, so a caller that catches the throw cannot lose it.
    if (invokedBy.kind === "capability" && meta.surface === "mcp" && cap.presigned_link !== undefined) {
      ports.logger.internal("nested_invocation_refused", {
        capability: invokedBy.name,
        callee: cap.name,
        correlation_id: meta.correlation_id,
        reason: "presigned_link_through_mcp",
      });
      return fail(
        new InternalError(
          `${invokedBy.name}: ${cap.name} issues a presigned link, which a call through "mcp" can never reach (SEC-29).`,
        ),
      );
    }

    // 3. Admit: freeze, rate limit, budget, batch. Fails closed only for
    // `restricted` or `destructive`, so the kernel is not every app's outage (`AUTHZ-08`).
    const irreversible = cap.side_effects.includes("destructive");
    const runsBlind = irreversible || cap.data_class === "restricted";

    const switched = await freeze.read(cap.name, meta.correlation_id);
    if (switched.frozen) {
      return deny("frozen");
    }
    if (runsBlind && switched.stale) {
      return refuseBlind(
        "freeze_state_stale",
        "freeze_unreadable",
        "The kill switch for this capability cannot be read. Retry.",
      );
    }

    // Claims standing past a failed re-resolution refuse a destructive call (`IDN-09`).
    if (irreversible && claimsAreDegraded(ctx)) {
      return refuseBlind(
        "claims_degraded",
        "claims_degraded",
        "This session is running on claims that could not be re-resolved. Retry.",
      );
    }

    // A typing-ahead call draws on its own bucket and no other, and meets no spend cap: it calls no embedder (`CAP-17`).
    const typingAhead = isTypingAhead(cap, rawInput);
    const rate = typingAhead
      ? (cap.search?.typing_ahead?.rate_limit ?? DEFAULT_TYPING_AHEAD_RATE_LIMIT)
      : cap.rate_limit;
    if (rate !== undefined && "per_principal" in rate) {
      const limit = rate.per_principal;
      const verdict = await guard(() =>
        ports.limiter.take({
          capability: typingAhead ? typingAheadBucket(cap.name) : cap.name,
          principalSub: limiterBucket(ctx),
          limit,
        }),
      );
      if (!verdict.allowed) {
        return refuse(new RateLimited(`Over the limit of ${limit}.`, verdict.retry_after_seconds ?? 60, true), {
          denied_reason: "rate_limited",
        });
      }
    }
    // The spend cap is not asked of a typing-ahead call. That exemption rests
    // on the handler's obligation, held by convention: a typing-ahead call
    // embeds nothing, so it can spend nothing (`CAP-17`). `defineSearch`'s
    // handler keeps it, and the response's `vector_leg: "typing_ahead"` is the
    // audit pairing (the row's `search.vector_leg` extra carries the same
    // code), so an exempted call that spent anyway shows as one.
    if (cap.spend_cap !== undefined && !typingAhead) {
      const spendCap = cap.spend_cap;
      // Keyed on the owner bucket, as the rate limit is (`CAP-17`).
      const bucket = limiterBucket(ctx);
      const room = await guard(() =>
        ports.budget.hasRoom({
          key: { capability: cap.name, bucket },
          principalSub: ctx.principal.sub,
          cap: spendCap,
        }),
      );
      if (!room) return refuseSpend("This capability's daily spend cap is reached.");

      // Accepted cost: parallel work by one principal can starve itself here.
      const principalSpendCap = await guard(() => readSpendCap(ports.principal_spend_cap));
      if (principalSpendCap !== undefined) {
        const aggregate = await guard(() =>
          ports.budget.hasRoom({
            key: { principal_wide: true, bucket },
            principalSub: ctx.principal.sub,
            cap: principalSpendCap,
          }),
        );
        if (!aggregate) return refuseSpend("The caller's daily spend ceiling is reached.");
      }

      // The kernel's spend policy, as the app's drain last stored it: the user's cap for this workload.
      const owner = spendOwner(ctx, meta.surface);
      const ownerRoom = ports.budget.ownerRoom?.bind(ports.budget);
      if (owner !== undefined && ownerRoom !== undefined) {
        const room = await guard(() => ownerRoom({ owner }));
        if (!room) return refuseSpend("Your daily spend limit for this kind of work is reached.");
      }
    }

    // `CAP-25` last, so a client looping on an oversized batch is still throttled.
    if (
      cap.max_batch !== undefined &&
      cap.batch_path !== undefined &&
      exceedsBatch(rawInput, cap.batch_path, cap.max_batch)
    ) {
      return refuse(new RateLimited(`No more than ${String(cap.max_batch)} items in one invocation. Split the batch.`), {
        denied_reason: "rate_limited",
      });
    }

    // 3c. A capability out of agents' reach is refused to any call an agent makes or rides
    // (`IDN-15d`), whatever its handler checks; then a cloud agent acts only inside its
    // authority envelope (`CAP-30a`, `IDN-14`). A mitigation envelope reaches its act's target alone (`CAP-31c`).
    if (cap.agent_reachable === false && reachedByAgent(ctx)) return deny("out_of_scope");
    const admittedResourceId = resourceIdFromInput(cap, rawInput);
    agentAdmission = await guard(() =>
      admitAgent({
        ports,
        cap,
        ctx,
        correlation_id: meta.correlation_id,
        ...(options.registry === undefined ? {} : { registry: options.registry }),
        ...(admittedResourceId === undefined ? {} : { resource_id: admittedResourceId }),
      }),
    );
    // `AUD-06f`: from here every row of the invocation names the mode and the envelope.
    const authority = admittedAuthority(agentAdmission);
    if (authority !== undefined) record.carryAuthority(authority);
    if (agentAdmission.kind === "denied") return deny("out_of_scope");
    if (agentAdmission.kind === "not_found") {
      // 404, never 403 (`AUTHZ-04`).
      return refuse(new NotFound(agentAdmission.resource), { denied_reason: "out_of_scope" });
    }
    if (agentAdmission.kind === "unavailable") {
      ports.logger.internal("agent_admission_unavailable", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        reason: agentAdmission.reason,
      });
      return refuse(new ServiceUnavailable("The cloud agent's authority cannot be confirmed. Retry."), { denied_reason: "other" });
    }

    // 4. Validate input.
    // A throwing refinement or transform is a failure like any other, owned by `fail`.
    const parsedIn = await guard(async () => cap.input.safeParse(rawInput));
    if (!parsedIn.success) {
      const issues = toIssues(parsedIn.error);
      // The schema's own paths, never a value (`OBS-09a`): the caller learns which field to fix from the 422, the operator from this.
      const refusedPaths = Array.from(new Set(issues.map((issue) => issue.path || "(root)"))).slice(0, 10).join(",");
      ports.logger.internal("input_refused", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        refused_paths: refusedPaths,
        issue_count: issues.length,
      });
      return refuse(new InvalidInput(issues), { error_code: "invalid_input" });
    }

    // Suppresses the success row only (`CAP-09`).
    const suppressed = cap.audit === "none" && !isSensitive(cap.data_class);

    // 4a. Deduplicate (`API-13`, `CAP-23`). After validation: an invalid request never claims a key.
    if (cap.idempotency === "key") {
      const idempotency = ports.idempotency;
      if (idempotency === undefined) return refuseNeed(PORT_NEEDS.idempotency.refusal);
      const key = meta.idempotency_key;
      // An empty key is malformed, not absent: unkeyed, a retry would pay twice.
      if (key !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(key)) {
        return refuse(new BadRequest("An idempotency key is 1 to 255 printable ASCII characters with no whitespace."), {
          error_code: "bad_request",
        });
      }
      if (key !== undefined) {
        const intent = await guard(() => intentHash(cap.name, parsedIn.data, ctx.acting_for));
        // A nested call claims its own key, derived from the one it inherited
        // and its own intent: a repeat of the same call replays, a different
        // call is a different claim (`CAP-23`).
        const nestedIn = invokedBy.kind === "capability" ? invokedBy.name : undefined;
        const claimKey =
          nestedIn === undefined ? key : await guard(() => nestedKey(key, intent));
        if (nestedIn !== undefined) {
          ports.logger.internal("idempotent_nested_key", {
            capability: cap.name,
            invoked_by: nestedIn,
            correlation_id: meta.correlation_id,
            request_id: meta.request_id,
            parent_key: key,
            key: claimKey,
          });
        }
        const held = await guard(() =>
          idempotency.claim({
            capability: cap.name,
            principalSub: ctx.principal.sub,
            key: claimKey,
            intent_hash: intent,
          }),
        );

        if (held.status !== "claimed" && held.intent_hash !== intent) {
          return refuse(new Conflict("idempotency_key_reused", "This idempotency key was used for a different request."), {
            error_code: "conflict",
          });
        }
        if (held.status === "in_flight") {
          return refuse(new Conflict("idempotency_in_flight", "A request with this idempotency key is still running."), {
            error_code: "conflict",
          });
        }
        if (held.status === "completed") {
          // `CAP-35`: a capability declaring `respond` stored its output with its effects' identifiers.
          const envelope = cap.respond === undefined ? undefined : readStoredResponse(held.output);
          // The output schema may have changed since it was stored.
          const stored = await guard(async () => cap.output.safeParse(envelope === undefined ? held.output : envelope.output));
          if ((cap.respond !== undefined && envelope === undefined) || !stored.success) {
            ports.logger.internal("idempotent_replay_schema_violation", {
              capability: cap.name,
              correlation_id: meta.correlation_id,
              issue_count: stored.success ? 1 : stored.error.issues.length,
            });
            return refuse(new InternalError("A stored idempotent response failed its own schema."), { error_code: "internal_error" });
          }
          // The first run's mark, kept with its response: the outcome is no more
          // observed now, so the replay's row is never `success` (`AUD-17`).
          const heldMark = held.unobserved ?? undefined;
          const replayedMark = heldMark === undefined ? undefined : storedAuditExternal(heldMark);
          if (heldMark !== undefined && replayedMark === undefined) {
            ports.logger.internal("idempotent_replay_schema_violation", {
              capability: cap.name,
              correlation_id: meta.correlation_id,
              issue_count: 1,
            });
            return refuse(new InternalError("A stored idempotent response carries a malformed unobserved mark."), {
              error_code: "internal_error",
            });
          }
          // The envelope has no replay field (`AUD-06`), so the log says so.
          ports.logger.internal("idempotent_replay", {
            capability: cap.name,
            correlation_id: meta.correlation_id,
          });
          // A replayed mandated act ran as it ran the first time: its standing is the stored one.
          if (held.mandate !== undefined && held.mandate !== null && invokedBy.kind === "surface") {
            meta.onMandatedAct?.({ within: held.mandate.within });
          }
          // `CAP-35`: the answer is rebuilt from the intent rows, never stored; a row not `sent` answers no success.
          const replayed = envelope === undefined ? stored.data : await replayAnswer(stored.data, envelope.effects);
          if (replayedMark !== undefined) {
            const replayedId = record.resourceId({ input: parsedIn.data, output: stored.data });
            const outcome = indeterminateOutcome(replayedMark);
            await write(
              record.row(outcome.result, {
                error_code: outcome.error_code,
                external: outcome.external,
                ...(replayedId === undefined ? {} : { resource_id: replayedId }),
              }),
            );
          } else if (!suppressed) {
            const replayedId = record.resourceId({ input: parsedIn.data, output: stored.data });
            await write(
              record.row("success", replayedId === undefined ? {} : { resource_id: replayedId }),
            );
          }
          return replayed;
        }
        claimedKey = { key: claimKey, claim_token: held.claim_token };
      }
    }

    // 4b. A cloud agent reserves its model round's declared ceiling before the
    // handler can call a model (as-fsy.5, `CAP-18`); every later failure runs `fail`, which releases it.
    const round = await guard(() =>
      reserveModelRound({
        ports,
        cap,
        ctx,
        admission: agentAdmission,
        // One reservation per run of the round: a run that re-enters with the
        // same key after a rollback, or a second unkeyed run in one request,
        // reserves afresh instead of replaying a resolved reservation.
        operation_id: () =>
          claimedKey === undefined
            ? `${meta.correlation_id}:${cap.name}:${ports.newId()}`
            : `${claimedKey.key}:${claimedKey.claim_token}`,
        correlation_id: meta.correlation_id,
        parent_task_id: meta.agent_task?.parent_task_id,
        task_id: meta.agent_task?.task_id,
        input: parsedIn.data,
      }),
    );
    if (round.kind === "refused") {
      ports.logger.internal("agent_model_budget_refused", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
      });
      return refuse(new SpendCapReached("The cloud agent's model budget is reached.", round.retry_after_seconds, true), {
        denied_reason: "rate_limited",
      });
    }
    if (round.kind === "unavailable") {
      ports.logger.internal("model_spend_unavailable", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
      });
      return refuse(new ServiceUnavailable("The cloud agent's model budget cannot be read. Retry."), { denied_reason: "other" });
    }
    modelRound = round;

    // 5. Execute. One unit spans steps 5 to 7 on the domain role, read-only
    // without a write, so handler and audit row commit together (`DATA-05`, `DATA-14`, `AUD-10`).
    const writesData = writes(cap);

    // Declared visibility needs a session and a unit for `SET LOCAL` (`DATA-21`); a write needs handles and an outbox.
    const unwiredUnit = portNeeds(cap).find((need) => UNIT_PORTS.has(need.port) && !isWired(ports, need.port));
    if (unwiredUnit?.refusal !== undefined) return refuseNeed(unwiredUnit.refusal);
    const visibilitySession = ports.visibilitySession;

    const handles = ports.handles;
    if (handles === undefined) {
      unit = undefined;
    } else {
      const provider = handles;
      unit = await guard(() =>
        provider.begin({
          domain: domainOf(cap.resource_type),
          read_only: !writesData,
        }),
      );
    }

    // `DATA-05`.
    if (writesData && unit !== undefined && unit.read_only) {
      return refuseUnwired(
        "read_only_handle_for_write",
        "The handle provider returned a read-only handle for a write.",
      );
    }

    // A read's handle cannot write the outbox.
    const atomic = writesData ? unit : undefined;

    const list = listVisibility(cap);
    const owned = ownerVisibility(cap);
    // `AUTHZ-15c`: the mode the admitted envelope was founded in decides what may leave.
    const ownAccount = agentAdmission.kind === "admitted" && agentAdmission.envelope.mode === "own_account";
    let outwardRefused: "effect" | "notification" | undefined;
    // `CAP-34`: a payment effect this capability may not stage; the unit rolls back even when the handler caught the throw.
    let moneyRefused: string | undefined;
    /** `CAP-35`: the provider whose intent row another claim's capability or actor staged; the run is refused even when the handler caught the throw. */
    let foreignStage: string | undefined;
    let sandboxRuns = 0;
    let sandboxRunId: string | undefined;
    // `DATA-20a`: the records the handler named erased, and whether the pipeline's own chain is invoking.
    const markedErased: LineageEntry[] = [];
    let chaining = false;
    let handlerReturned = false;
    // `DATA-25`, `CAP-08`: the read set reaches `ctx.lineage` on the agent act surface,
    // an admitted agent's own act on `job`, and a nested call inherits its caller's, so
    // text handed on keeps its sources; nowhere else, and never from input.
    const onActSurface =
      invokedBy.kind === "surface" && meta.surface === "job" && meta.agent_task !== undefined && agentAdmission.kind === "admitted";
    const lineage = onActSurface ? frozenLineage(meta.lineage) : inherited;
    if (lineage === undefined) {
      return fail(new InternalError("The agent act's lineage is not a list of { resource_type, id } (DATA-25)."));
    }
    // `DATA-25`, `CAP-08`: a learning capability on the agent act surface carries the task's read
    // set as its lineage. A runtime that passed none is a fault, not a task that read nothing.
    if (onActSurface && cap.side_effects.includes("learning") && meta.lineage === undefined) {
      return fail(new InternalError(`${cap.name}: invoked on the agent act surface with no lineage, so the read set never reached it (DATA-25).`));
    }
    const invocationCtx: InvocationContext = {
      ...ctx,
      // `OBS-03`, `AUD-07`.
      correlation_id: meta.correlation_id,
      // `CAP-23`: set only when step 4a claimed a key.
      idempotency_key: claimedKey?.key,
      // The only in-process path between domains: the full pipeline again (`CAP-02`).
      invoke: async <NI extends z.ZodType, NO extends z.ZodType>(
        nested: InvocableCapability<NI, NO>,
        nestedInput: z.input<NI>,
      ): Promise<z.output<NO>> => {
        if (life.settled) throw afterSettled(cap.name, "invoke");
        // `CAP-20`. Indirect cycles are not caught; only the wall-clock bound stops them.
        if (nested === (cap as unknown as InvocableCapability<NI, NO>)) {
          throw new InternalError(`${cap.name}: a capability cannot invoke itself.`);
        }
        assertRegistered(nested);
        const callee = nested as unknown as RegisteredCapability<NI, NO>;
        // `CAP-08`: what a surface tells a host about the caller covers everything it can reach.
        // Logged here because a handler can catch the throw and its own row then says success.
        if (reachesDestructive(callee) && !reachesDestructive(cap)) {
          ports.logger.internal("nested_invocation_refused", {
            capability: cap.name,
            callee: callee.name,
            correlation_id: meta.correlation_id,
            reason: "invokes_destructive_undeclared",
          });
          throw new InternalError(
            `${cap.name}: invoking ${callee.name}, which is or can invoke a destructive capability, requires invokes_destructive on the caller (CAP-08).`,
          );
        }
        // `CAP-08`, `MCP-03`: a host was told this capability is read-only, and it
        // reaches a write.
        if (meta.surface === "mcp" && callee.side_effects.includes("write") && !writes(cap)) {
          ports.logger.internal("nested_invocation_refused", {
            capability: cap.name,
            callee: callee.name,
            correlation_id: meta.correlation_id,
            reason: "write_undeclared",
          });
          throw new InternalError(
            `${cap.name}: invoking ${callee.name}, which writes, requires write on the caller: an agent host was told this capability is read-only (CAP-08, MCP-03).`,
          );
        }
        // `DATA-20a`: a derived erasure runs in the pipeline's chain alone, so it runs once, last, on the records erased.
        if (!chaining && homeOf(callee as unknown as RegisteredCapability)?.derivedErasureDomain(callee.name) !== undefined) {
          ports.logger.internal("nested_invocation_refused", {
            capability: cap.name,
            callee: callee.name,
            correlation_id: meta.correlation_id,
            reason: "derived_erasure_chained",
          });
          throw new InternalError(
            `${cap.name}: ${callee.name} is a derived erasure, which the pipeline chains after an erasure path's handler; a handler never invokes it (DATA-20a).`,
          );
        }
        const answer = await run(
          nested as RegisteredCapability<NI, NO>,
          nestedInput,
          ctx,
          // The key the callee inherits is this invocation's own, so a chain
          // derives level by level (`CAP-23`).
          claimedKey === undefined ? meta : { ...meta, idempotency_key: claimedKey.key },
          Object.freeze({ kind: "capability", name: cap.name }),
          // `DATA-25`: the callee's learning write is judged and recorded on this lineage.
          lineage,
        );
        return answer;
      },
      // `DATA-20a`: read once the handler returns, by the chain of derived erasures.
      markErased: (records) => {
        if (life.settled || handlerReturned) throw afterSettled(cap.name, "markErased");
        if (!cap.side_effects.includes("destructive")) {
          throw new InternalError(`${cap.name}: ctx.markErased names what an erasure path erased, and this capability is not destructive (DATA-20a).`);
        }
        const entries = frozenLineage(records);
        if (entries === undefined || entries.some((entry) => entry.id === UNNAMED_SOURCE_ID)) {
          throw new InternalError(`${cap.name}: ctx.markErased takes { resource_type, id } entries, each naming one record by id (DATA-20a).`);
        }
        markedErased.push(...entries);
      },
      // `CAP-28`.
      invoked_by: invokedBy,
      // The caller's own act only: a nested call is its caller's business.
      ...(invokedBy.kind === "surface" && meta.agent_task !== undefined ? { agent_task: meta.agent_task } : {}),
      lineage,
      // `IDN-14`: what an admitted agent's envelope lets it read, for a capability that reads across types.
      ...(agentAdmission.kind === "admitted"
        ? {
          agent_read_set: Object.freeze({
            resource_types: Object.freeze([...agentAdmission.envelope.read_set.resource_types]),
            data_classes: Object.freeze([...agentAdmission.envelope.read_set.data_classes]),
          }),
        }
        : {}),
      db: unit?.handle,
      reportSpend: (spend) => {
        spends.push(spend);
      },
      ...record.annotate,
      // `AUTHZ-13`: a declared predicate form the caller does not bypass; an attested opt-out declares none.
      counted: (single ?? list ?? owned) !== undefined && !bypass ? "asker" : "all",
      visible: (resource) => {
        // `AUTHZ-10`: the owner form's predicate is the column holding the effective principal.
        if (owned !== undefined && (owned.resource === resource || cap.resource_type === resource)) {
          return { resource: owned.resource, relations: [], owner: owned.owner, subject: ctx.acting_for.sub, bypass };
        }
        // The app's search reads under each declared type's governing resource (`CAP-20`).
        const listed = list !== undefined && list.resource === resource ? list : undefined;
        const governed = listed ?? searchVisibility(cap, resource);
        return governed === undefined
          ? undefined
          : {
              resource: governed.resource,
              relations: listed?.relation ?? [],
              subject: ctx.acting_for.sub,
              bypass,
            };
      },
      // Step 7b sends the staged intent after commit (`DATA-14`); never a no-op.
      dispatch: async (effect: ExternalEffect): Promise<void> => {
        if (life.settled) throw afterSettled(cap.name, "dispatch");
        // `SEC-21f`: an own-account task dispatches nothing outward; the invocation rolls back.
        if (ownAccount) {
          outwardRefused = "effect";
          throw new Forbidden("out_of_scope");
        }
        const effects = ports.effects;
        if (effects === undefined || atomic === undefined) {
          ports.logger.internal("dispatch_without_effects_port", {
            capability: cap.name,
            correlation_id: meta.correlation_id,
          });
          throw new InternalError(
            "An external effect was staged with no effects port or no unit of work to commit it with.",
          );
        }
        if (effect.provider === PAYMENT_PROVIDER_NAME) {
          const refusal = moneyEffectRefusal(cap, effect, invocationCtx.money_operation_id, parsedIn.data);
          if (refusal !== undefined) {
            moneyRefused = refusal;
            ports.logger.internal("money_effect_undeclared", { capability: cap.name, correlation_id: meta.correlation_id, provider: effect.provider, reason: refusal });
            throw new InternalError(`${cap.name}: a payment effect is staged only by a money_movement capability, under its own operation id and record (CAP-34).`);
          }
        }
        // `CAP-35`: `respond` reads one result per declared provider.
        if (
          cap.effect_results !== undefined &&
          Object.hasOwn(cap.effect_results, effect.provider) &&
          stagedEffects.some((staged) => staged.provider === effect.provider)
        ) {
          throw new InternalError(`${cap.name}: respond reads one result per provider, and a second ${effect.provider} effect was staged (CAP-35).`);
        }
        // A copy as the intent row keeps it, so a later change to the handler's object reaches neither the send nor `respond`.
        const payload = effectPayloadCopy(effect.payload);
        if (payload === null) {
          throw new InternalError(`${cap.name}: an effect's payload is a plain JSON object (CAP-35).`);
        }
        const staged: ExternalEffect = {
          provider: effect.provider,
          target: effect.target,
          idempotency_key: effect.idempotency_key,
          ...(payload === undefined ? {} : { payload }),
        };
        const stagedAs = await effects.stage({
          effect: staged,
          unit: atomic,
          actor: { sub: ctx.principal.sub, type: ctx.principal.type },
          capability: cap.name,
          // `CAP-35`: a respond capability answers from its row, so it never shares one with another claim's capability or actor.
          exclusive: cap.respond !== undefined,
        });
        if (stagedAs === "foreign") {
          foreignStage = effect.provider;
          throw new Conflict("idempotency_key_reused", "This idempotency key was used for a different request.");
        }
        stagedEffects.push(staged);
      },
      // `SEC-31a`: the one route to the agent sandbox, bounded by `sandbox_run`.
      sandbox: async (request) => {
        if (life.settled) throw afterSettled(cap.name, "sandbox");
        sandboxRuns += 1;
        // The business operation (`CAP-31a`), one per run as the model round's: the key step 4a
        // claimed with this claim's token, else this invocation's own id, then the run's number.
        sandboxRunId ??= claimedKey === undefined ? `${meta.correlation_id}:${cap.name}:${ports.newId()}` : `${claimedKey.key}:${claimedKey.claim_token}`;
        const operation_id = `${sandboxRunId}:sandbox:${String(sandboxRuns)}`;
        return runAgentSandbox({
          ports,
          cap,
          ctx,
          admission: agentAdmission,
          operation_id,
          correlation_id: meta.correlation_id,
          request,
          // A worker task's run also books its orchestrator's task bucket (`CAP-18b`, `IDN-14e`).
          parent_task_id: meta.agent_task?.parent_task_id,
          task_id: meta.agent_task?.task_id,
        });
      },
    };
    lockFields(invocationCtx, "correlation_id", "idempotency_key", "invoked_by", "lineage", "counted");
    if (invocationCtx.agent_read_set !== undefined) lockFields(invocationCtx, "agent_read_set");

    // RLS identity (`DATA-21`), set before anything reads through the unit.
    // Gated on the session, not the declaration: under isolation every table
    // has a policy, and an undeclared capability (such as erasure) would
    // otherwise see no rows.
    if (visibilitySession !== undefined && unit !== undefined) {
      await guard(() =>
        visibilitySession.begin({
          effectiveSub: ctx.acting_for.sub,
          bypass,
          // Re-tested: the closure loses the narrowing.
          ...(unit === undefined ? {} : { unit }),
        }),
      );
    }

    // `DATA-25`: a learning write's lineage is judged before the handler, so a refused
    // write runs nothing and reserves nothing; its rows are written after it, on this unit.
    const learning = cap.side_effects.includes("learning") && lineage.length > 0 ? homeOf(cap) : undefined;
    const derivedType = learning?.derivedType(cap.resource_type);
    const lineageStore = ports.lineage;
    if (learning !== undefined) {
      if (derivedType === undefined) {
        return fail(new InternalError(`${cap.name}: its derived type ${cap.resource_type} is not registered (DATA-25).`));
      }
      // `DATA-25`, `DATA-20a`: lineage is written only where the registry shows the agents that write it,
      // so the snapshot holds the app to the derived erasure that reverses it.
      if (learning.agentDefinitions().length === 0) {
        return refuseUnwired(
          "lineage_without_agent_definitions",
          "A learning write with lineage, and the app's registry holds no agent definition; register each with registry.registerAgentDefinitions() (DATA-25).",
        );
      }
      if (lineageStore === undefined) {
        return refuseUnwired("lineage_store_unwired", "A learning write with lineage, and the app wires no lineage store (DATA-25).");
      }
      const refusal = lineageRefusal(learning, derivedType, lineage);
      if (refusal !== undefined) {
        ports.logger.internal("learning_refused", { capability: cap.name, correlation_id: meta.correlation_id, code: refusal.code });
        return refuse(learningRefused(refusal), { denied_reason: "business_rule" });
      }
    }

    // Before 5a, so a refused act reserves nothing. One writer per target (`CAP-32`): an agent task's act on the record
    // its `resource_id_path` names takes the task's fenced lease first, and
    // the fence is read on this unit, which holds the lease row until it ends.
    // `AUTHZ-04`: the lease comes only after the caller's visibility holds, so a
    // record outside it answers 404 whether or not another task leases it. The
    // relation form is checked at step 2, before here; the owner form only on
    // the returned record, so its lease is taken after that check, still on this
    // unit and before commit, a refusal taking the handler's writes back.
    const agentTask = meta.agent_task;
    const leaseTarget =
      agentAdmission.kind === "admitted" && invokedBy.kind === "surface" && agentTask !== undefined && writes(cap)
        ? resourceIdFromInput(cap, rawInput)
        : undefined;
    const leaseAfterOwnerCheck = owned !== undefined && !owned.list && !bypass;
    const takeLease = async (): Promise<void> => {
      if (agentTask === undefined || leaseTarget === undefined) return;
      const leases = ports.agent_authority?.leases;
      if (leases === undefined) {
        return refuseUnwired(
          "agent_leases_unwired",
          "An agent task's act on a target record takes a lease, and the app wires no agent_authority.leases (CAP-32).",
        );
      }
      const target = { resource_type: cap.resource_type, resource_id: leaseTarget, task_id: agentTask.task_id };
      const lease = await guard(() => leases.acquire({ ...target, expires_at: agentTask.expires_at, now: ports.now() }));
      const fenced =
        lease.ok && (await guard(() => leases.checkFence({ ...target, fence: lease.fence, now: ports.now(), db: unit?.handle })));
      if (!fenced) return refuse(new AgentLeaseRefused(cap.resource_type), { denied_reason: "business_rule" });
    };
    if (!leaseAfterOwnerCheck) await takeLease();

    // `CAP-31a`: a money capability's business operation is keyed on its payable
    // record, whoever asks; a refund's occurrence is read under its payment's row lock.
    let moneyOperation: string | undefined;
    const movement = cap.money_movement;
    if (movement !== undefined) {
      const payable = payableOf(movement, parsedIn.data);
      const money = options.money;
      if (payable === undefined || money === undefined) {
        ports.logger.internal("money_effect_undeclared", {
          capability: cap.name,
          correlation_id: meta.correlation_id,
          reason: payable === undefined ? "payable_unnamed" : "unwired",
        });
        return fail(new InternalError(`${cap.name}: a money capability runs with its payable record named and the app's money checks wired (CAP-34).`));
      }
      const mitigation = agentAdmission.kind === "admitted" && agentAdmission.envelope.mitigation !== undefined;
      moneyOperation = await guard(() => money.operationId({ movement, payable, db: unit?.handle, mitigation }));
      Object.defineProperty(invocationCtx, "money_operation_id", { value: moneyOperation, writable: false, enumerable: true, configurable: false });
    }

    // 5a. A mandated act is judged against its entry's bounds on this unit, and
    // reserved before the handler runs (`AUTHZ-15b`, `CAP-31`, `CAP-18b`).
    if (agentAdmission.kind === "admitted" && agentAdmission.mandate !== undefined) {
      const admitted = agentAdmission;
      const mandate = agentAdmission.mandate;
      const payload_hash = await guard(() => intentHash(cap.name, parsedIn.data, ctx.acting_for));
      mandatedAct = await guard(() =>
        reserveMandatedAct({
          ports,
          cap,
          envelope: admitted.envelope,
          mandate,
          // The business operation id (`CAP-31a`): a money capability's, else the key step 4a claimed.
          operation_id: moneyOperation ?? claimedKey?.key,
          payload_hash,
          input: parsedIn.data,
          db: unit?.handle,
          correlation_id: meta.correlation_id,
          parent_task_id: meta.agent_task?.parent_task_id,
          task_id: meta.agent_task?.task_id,
          mitigation: admitted.envelope.mitigation !== undefined,
        }),
      );
      if (mandatedAct.kind === "outside") {
        ports.logger.internal("mandated_act_outside_bounds", { capability: cap.name, correlation_id: meta.correlation_id });
        return deny("out_of_scope");
      }
      if (mandatedAct.kind === "refused") {
        const retryAfter = mandatedAct.retry_after_seconds;
        ports.logger.internal("agent_model_budget_refused", { capability: cap.name, correlation_id: meta.correlation_id });
        return refuse(new SpendCapReached("The mandate's, grantor's or organisation's budget is reached.", retryAfter), {
          denied_reason: "rate_limited",
        });
      }
      if (mandatedAct.kind === "unavailable") {
        ports.logger.internal("model_spend_unavailable", { capability: cap.name, correlation_id: meta.correlation_id });
        return refuse(new ServiceUnavailable("The mandated act's budget cannot be read. Retry."), { denied_reason: "other" });
      }
      if (mandatedAct.kind === "reserved" || mandatedAct.kind === "staged") {
        // The caller's own act only: a nested call's standing is its caller's business.
        if (invokedBy.kind === "surface") meta.onMandatedAct?.({ within: mandatedAct.kind === "reserved" });
        Object.defineProperty(invocationCtx, "mandate", {
          value: Object.freeze({
            mandate_id: mandatedAct.mandate_id,
            within: mandatedAct.kind === "reserved",
            // The mandate's end, as introspection read it now (`CONN-22`: a payment link expires by then).
            ...(admitted.envelope.mandate === undefined ? {} : { not_after: new Date(admitted.envelope.mandate.not_after * 1000) }),
            ...(mandatedAct.kind === "reserved" ? { reservation_id: mandatedAct.reservation_id } : {}),
          }),
          writable: false,
          enumerable: true,
          configurable: false,
        });
      }
    }

    // `AUD-16`: read inside the unit, under the visibility session, before
    // the handler changes the record.
    const beforeReader = stateDeclaration?.before;
    const beforeSide = beforeReader === undefined
      ? undefined
      : await supplyStateSide("before", unit, () =>
          beforeReader({ input: parsedIn.data, ctx: invocationCtx }),
        );

    // `NTF-02`, `CNT-02a`, `CAP-20`: every notification and contact message staged on
    // this unit, and any search write on it, is reported to one watch, read when the
    // handler returns. Started here so no early return leaves it open.
    const declaredKinds = notifiedKinds(cap);
    const declaredContactKinds = contactKindNames(cap);
    if (unit !== undefined) {
      const agentOrigin =
        agentAdmission.kind === "admitted" ? { envelope_id: agentAdmission.envelope.envelope_id, agent_sub: agentAdmission.envelope.agent_sub } : {};
      const opened = openUnitWatches(unit.handle, {
        notifications: {
          // `NTF-08b`: an agent invocation's row carries its envelope, so the drain checks it before sending.
          origin: { capability: cap.name, origin_sub: ctx.acting_for.sub, principal_sub: ctx.principal.sub, correlation_id: meta.correlation_id, ...agentOrigin } satisfies NotificationOrigin,
          declared: declaredKinds,
        },
        contact_messages: {
          origin: {
            capability: cap.name,
            origin_sub: ctx.acting_for.sub,
            principal_sub: ctx.principal.sub,
            correlation_id: meta.correlation_id,
            // `CNT-10`: an agent's staging, or one inside an agent's task, is agent-produced.
            agent: agentAdmission.kind === "admitted" || reachedByAgent(ctx),
            ...agentOrigin,
          } satisfies ContactMessageOrigin,
          declared: declaredContactKinds,
        },
      });
      // Another run in flight holds this handle: what either stages would land on the other's watch,
      // whether or not this capability declares a kind or writes a searchable type.
      if (opened === "shared") {
        return refuseUnwired(
          "unit_handle_shared",
          "This unit's handle is one another run still holds, so what its handler stages on it could not be told apart (NTF-02, CNT-02, CAP-20).",
        );
      }
      readUnit = opened;
    }
    if (readUnit === undefined) {
      if (unit !== undefined && writesSearchable(cap)) {
        return refuseUnwired(
          "searchable_write_without_unit_handle",
          "This capability writes a searchable resource type and its unit's handle is not an object of that unit alone, so no search write can be read on it (CAP-20).",
        );
      }
      if (declaredKinds.length > 0) {
        return refuseUnwired(
          "notifying_capability_without_unit_handle",
          "This capability stages notifications and its unit's handle is not an object of that unit alone, so no staging can be read on it (NTF-02).",
        );
      }
      if (declaredContactKinds.length > 0) {
        return refuseUnwired(
          "contact_staging_capability_without_unit_handle",
          "This capability stages contact messages and its unit's handle is not an object of that unit alone, so no staging can be read on it (CNT-02).",
        );
      }
    }

    let stagings: UnitStagings | undefined;
    let result: unknown;
    // Collected: spend is recorded even when the handler threw (`CAP-18`).
    // `failed` is separate so a thrown `undefined` still counts.
    let failed = false;
    let failure: unknown = undefined;
    try {
      record.open();
      result = await handlerOf(cap)(parsedIn.data, invocationCtx);
    } catch (err) {
      // `ERR-09`, `SEC-05`.
      ports.logger.internal("handler_error", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        ...errorLogFields(err),
      });
      handlerErrorLogged = true;
      failed = true;
      failure = err;
    } finally {
      record.close();
      handlerReturned = true;
      stagings = readUnit?.();
      // `CAP-18`: outside the unit, since a rollback does not refund.
      if (cap.spend_cap === undefined) {
        // No `spend_cap` is a descriptor bug: logged, not charged (`CAP-18`), as step 7b logs its own.
        if (spends.length > 0) {
          ports.logger.internal("handler_spend_without_cap", {
            capability: cap.name,
            correlation_id: meta.correlation_id,
            reports: spends.length,
          });
        }
      } else {
        for (const spend of spends) {
          try {
            await recordSpend(spend);
          } catch (err) {
            // The handler's error wins; the ledger's own failure is still logged, never swallowed.
            if (!failed) {
              failed = true;
              failure = err;
            } else {
              ports.logger.internal("handler_spend_record_failed", {
                capability: cap.name,
                correlation_id: meta.correlation_id,
                currency: spend.currency,
                // A malformed amount is the app's own text or no figure at all (`OBS-09`).
                amount: isReportedAmount(spend.amount) ? spend.amount : "malformed",
                ...errorLogFields(err),
              });
            }
          }
        }
      }
    }

    const staged = stagings?.notifications ?? [];
    const stagedContacts = stagings?.contact_messages ?? [];
    // `CAP-20`: only a write on a searchable resource type is held to a search write.
    const searchWritten = writesSearchable(cap) ? stagings?.search_written : undefined;
    if (moneyRefused !== undefined) {
      return fail(new InternalError(`${cap.name}: a payment effect is staged only by a money_movement capability, under its own operation id and record (CAP-34).`));
    }
    if (foreignStage !== undefined) {
      ports.logger.internal("effect_intent_foreign", { capability: cap.name, correlation_id: meta.correlation_id, provider: foreignStage });
      return fail(new Conflict("idempotency_key_reused", "This idempotency key was used for a different request."));
    }
    // `SEC-21f`: an own-account act that staged an effect or a notification is
    // refused `403 out_of_scope` and rolls back, even when the handler caught the throw.
    if (ownAccount && outwardRefused === undefined && staged.length > 0) outwardRefused = "notification";
    if (ownAccount && outwardRefused === undefined && stagedContacts.length > 0) outwardRefused = "effect";
    if (outwardRefused !== undefined) {
      ports.logger.internal("own_account_outward_refused", { capability: cap.name, correlation_id: meta.correlation_id, what: outwardRefused });
      return refuse(new OwnAccountOutwardRefused(outwardRefused), { denied_reason: "out_of_scope" });
    }
    if (failed) {
      return fail(failure);
    }

    // `DATA-20a`: an erasure path's last acts are the derived erasures the registry chains to its
    // resource type, in order, each on its own unit, which commits before this one: a failure throws
    // here and this unit rolls back with the source kept, and a repeat completes a failed commit.
    const erasures = homeOf(cap)?.derivedErasuresOf(cap.name) ?? [];
    if (erasures.length > 0) {
      const named = resourceIdFromInput(cap, rawInput);
      const erased = frozenLineage([...(named === undefined ? [] : [{ resource_type: cap.resource_type, id: named }]), ...markedErased]) ?? [];
      if (erased.length === 0) {
        ports.logger.internal("derived_erasure_without_records", { capability: cap.name, correlation_id: meta.correlation_id });
        return fail(
          new InternalError(
            `${cap.name}: ${erasures.map((erasure) => erasure.name).join(" and ")} reach this erasure path, and it named no erased record, by its input's resource_id_path or ctx.markErased (DATA-20a).`,
          ),
        );
      }
      chaining = true;
      try {
        for (const erasure of erasures) await invocationCtx.invoke(erasure, { erased });
      } catch (err) {
        return fail(err);
      } finally {
        chaining = false;
      }
    }

    // `CAP-20`: the record and its search entry part ways on a commit, so there is none.
    if (searchWritten === false && !record.searchWriteNotOwed) {
      ports.logger.internal("search_write_missing", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
      });
      return fail(
        new InternalError(
          `${cap.name}: a write on the searchable resource type ${cap.resource_type} made no search write on its unit and declared none not owed (CAP-20).`,
        ),
      );
    }

    // `NTF-02`: a kind the descriptor does not list is refused, and the unit
    // rolls back, even when the handler caught the staging's own throw.
    const undeclared = staged.filter((kind) => !declaredKinds.includes(kind));
    if (undeclared.length > 0) {
      ports.logger.internal("notification_kind_undeclared", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        kind: undeclared[0]!,
      });
      return fail(
        new InternalError(
          `${cap.name}: staged the notification kind ${undeclared[0]!}, which its notifies does not list (NTF-02).`,
        ),
      );
    }
    // `CNT-02a`: likewise a contact message of a kind `contact_kinds` does not list.
    const undeclaredContact = stagedContacts.filter((kind) => !declaredContactKinds.includes(kind));
    if (undeclaredContact.length > 0) {
      ports.logger.internal("contact_kind_undeclared", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        kind: undeclaredContact[0]!,
      });
      return fail(
        new InternalError(
          `${cap.name}: staged the contact message kind ${undeclaredContact[0]!}, which its contact_kinds does not list (CNT-02).`,
        ),
      );
    }
    // `AUD-06e`, `NTF-10`: the kinds and the count, never a recipient or a body.
    const notificationsRefused = record.noteNotifications(staged);
    if (notificationsRefused !== undefined) return fail(notificationsRefused);

    // 6. Validate output.
    const parsedOut = await guard(async () => cap.output.safeParse(result));
    if (!parsedOut.success) {
      // Roll back: a response the platform will not return is not a state to keep.
      ports.logger.internal("output_schema_violation", {
        capability: cap.name,
        correlation_id: meta.correlation_id,
        issue_count: parsedOut.error.issues.length,
      });
      return fail(new InternalError("The response failed its own schema."));
    }

    // `AUTHZ-10`: the owner form's record is the effective principal's, or it is
    // absent to this caller: 404, never 403 (`AUTHZ-04`), and nothing it did commits.
    if (owned !== undefined && !owned.list && !bypass) {
      const holder = (parsedOut.data as Record<string, unknown>)[owned.owner];
      if (holder !== ctx.acting_for.sub) return refuse(new NotFound(owned.resource), { denied_reason: "out_of_scope" });
    }
    if (leaseAfterOwnerCheck) await takeLease();

    // `DATA-25`: the lineage rows, flattened, on the write's own unit, so they commit with the record.
    if (learning !== undefined && derivedType !== undefined && lineageStore !== undefined) {
      const recordId =
        record.resourceId({ input: parsedIn.data, output: parsedOut.data }) ?? resourceIdFromInput(cap, rawInput);
      if (recordId === undefined || atomic === undefined) {
        return fail(
          new InternalError(`${cap.name}: a learning write names its record and runs on a unit, so its lineage is recorded with it (DATA-25).`),
        );
      }
      const writeUnit = atomic;
      await guard(() =>
        recordLineage({ registry: learning, store: lineageStore, derived: derivedType, record_id: recordId, lineage, unit: writeUnit }),
      );
    }

    // 7. Audit and commit once; a failure to stage takes the write back (`AUD-10`).
    // The window is closed, so the mark is final.
    const unobserved = record.unobserved;
    try {
      // `DATA-14`: one mark per type the write changes, its `resource_type`
      // and each it `touches` (`CAP-29`), inserted on the capability's own unit
      // before the commit, so they roll back with the write and their `xid` is
      // the writing transaction's (`ARCH-21a`: no trigger, no NOTIFY).
      if (writesData) {
        if (unit === undefined) {
          throw new InternalError(`${cap.name}: a write leaves a change mark on its unit of work, and none is open (DATA-14).`);
        }
        if (ports.changeMarks !== undefined) {
          for (const resource_type of [cap.resource_type, ...(cap.touches ?? [])]) {
            await ports.changeMarks.mark({ resource_type, unit });
          }
        } else if (watchesChanges(cap)) {
          // `CAP-29`: an app that registers the change read wires the store, or every page polls an empty table.
          throw new InternalError(
            `${cap.name}: this app defines a change read and no change-mark store is wired, so its writes would leave none (DATA-14, CAP-29).`,
          );
        }
      }
      if (claimedKey !== undefined && ports.idempotency !== undefined) {
        await ports.idempotency.complete({
          capability: cap.name,
          principalSub: ctx.principal.sub,
          key: claimedKey.key,
          claim_token: claimedKey.claim_token,
          // `CAP-35`: with the effects' identifiers, so a replay reads each intent row; never a result.
          output: cap.respond === undefined ? parsedOut.data : storedResponse(parsedOut.data, stagedEffects),
          ...(unobserved === undefined ? {} : { unobserved }),
          // A replay reports the first run's standing (`CAP-31`).
          ...(mandatedAct.kind === "reserved" || mandatedAct.kind === "staged" ? { mandate: { within: mandatedAct.kind === "reserved" } } : {}),
          ...(atomic === undefined ? {} : { unit: atomic }),
        });
      }
      // A marked invocation is never the success row `audit: "none"` suppresses (`AUD-17`).
      if (!suppressed || unobserved !== undefined) {
        const resourceId = record.resourceId({ input: parsedIn.data, output: parsedOut.data });
        // `AUD-16`: only the row of a handler that returned carries digests.
        const afterReader = stateDeclaration?.after;
        const afterSide = afterReader === undefined
          ? undefined
          : await supplyStateSide("after", unit, () =>
              afterReader({ input: parsedIn.data, output: parsedOut.data, ctx: invocationCtx }),
            );
        const before = await digestStateSide("before", beforeSide);
        const after = await digestStateSide("after", afterSide);
        // `AUD-08`: a marked call that returns writes the row a thrown `Indeterminate` writes.
        await write(
          record.ownRow({
            ...(resourceId === undefined ? {} : { resource_id: resourceId }),
            ...(before === undefined ? {} : { before }),
            ...(after === undefined ? {} : { after }),
          }),
          atomic,
        );
      }
      await unit?.commit();
    } catch (err) {
      return fail(err);
    }
    if (unobserved !== undefined) logUnobserved(unobserved);

    // 7b. Dispatch after commit (`DATA-14`): an undispatched row is the
    // reconciliation queue; a failed send leaves the committed write in place.
    // Spend is drained here too (`CAP-18`); a ledger failure is logged, not
    // raised, since a phantom 500 invites a re-send.
    const effectSpends: ReportedSpend[] = [];
    // A mandated act whose effect's outcome is unknown keeps its reservation held (`DATA-14`).
    let effectIndeterminate = false;
    // A payment the payee check refused terminally left nothing: its act releases what it reserved (`CAP-30g`).
    let effectRefused = false;
    // What step 7c answers from (`CAP-35`): each effect, held or sent with its result.
    const answers: EffectAnswer[] = [];
    try {
      for (const effect of stagedEffects) {
        // The one dispatch path (as-fsy.11), outside the send's `try`: it never
        // throws, and a held effect is recorded `held` and kept, not sent.
        const verdict = await checkDispatch({
          ports,
          cap,
          ctx,
          admission: agentAdmission,
          effect,
          correlation_id: meta.correlation_id,
          ...(options.registry === undefined ? {} : { registry: options.registry }),
          ...(preDispatch === undefined ? {} : { preDispatch }),
        });
        if (verdict.kind === "refused") {
          // `CAP-30g`: failed for good, never held or re-checked; the act's task hands off at once.
          const recorded = await recordEffectOutcome(effect, "failed");
          if (!recorded.done) {
            ports.logger.internal("effect_outcome_record_failed", {
              capability: cap.name,
              correlation_id: meta.correlation_id,
              provider: effect.provider,
              outcome: "failed",
              ...recorded.error_fields,
            });
          }
          effectRefused = true;
          const refusal = new PayeeRefused(verdict.reason);
          const recordingFailed = await auditFailure(refusal, false);
          if (recordingFailed !== undefined) logAuditWriteFailure(refusal, recordingFailed);
          throw refusal;
        }
        if (verdict.kind === "hold") {
          ports.logger.internal("effect_held", {
            capability: cap.name,
            correlation_id: meta.correlation_id,
            provider: effect.provider,
            reason: verdict.reason,
          });
          const kept = await askToHold({
            ports,
            cap,
            admission: agentAdmission,
            effect,
            verdict,
            // A money act's reservation is held until its effect's outcome, so the drain can release it (`CAP-18c`).
            ...(mandatedAct.kind === "reserved" && mandatedAct.money !== undefined ? { reservation_id: mandatedAct.reservation_id } : {}),
            correlation_id: meta.correlation_id,
          });
          const heldRecorded = await recordEffectOutcome(effect, "held");
          if (!kept.done || !heldRecorded.done) {
            ports.logger.internal("effect_outcome_record_failed", {
              capability: cap.name,
              correlation_id: meta.correlation_id,
              provider: effect.provider,
              outcome: "held",
              ...(kept.error_fields ?? heldRecorded.error_fields),
            });
          }
          answers.push({ effect, held: true });
          continue;
        }
        const effectCtx: EffectContext = {
          correlation_id: meta.correlation_id,
          // `CAP-35`: the acting principal (`AUD-06`), never its token.
          principal: Object.freeze({
            sub: ctx.principal.sub,
            type: ctx.principal.type,
            ...(ctx.principal.email === undefined ? {} : { email: ctx.principal.email }),
          }),
          reportSpend: (spend) => {
            effectSpends.push(spend);
          },
        };
        lockFields(effectCtx, "correlation_id", "principal");
        // The reservation is held indeterminate only for an effect the reconciliation drain keeps: one it
        // never sees would hold the act's reservation forever, so that act settles (and is logged) instead (`DATA-14`).
        // `CONN-19`: an agent's unobserved effect is kept for the reconciliation drain, with its reservation.
        const dispatched = await dispatchEffect({
          effect,
          ...(mandatedAct.kind === "reserved" ? { reservation: mandatedAct.reservation_id } : {}),
          ports: { effects: ports.effects!, logger: ports.logger },
          context: effectCtx,
          // `CAP-35`: a waiting caller's unobserved effect is kept on its intent row, for a provider that answers reconcile.
          keep:
            agentAdmission.kind === "admitted"
              ? { kind: "hold", ports, cap, admission: agentAdmission }
              : cap.respond !== undefined && ports.effects!.keep !== undefined && ports.effects!.reconcile !== undefined
                ? { kind: "intent", now: ports.now }
                : { kind: "none" },
          failure_states: cap.failure_states ?? [],
          capability: cap.name,
          correlation_id: meta.correlation_id,
        });
        if (dispatched.kept && agentAdmission.kind === "admitted") effectIndeterminate = true;
        if (dispatched.outcome !== "sent" && cap.respond !== undefined && dispatched.outcome === "failed") {
          // `CAP-35`: a declared refusal is the caller's answer; any other failure is the provider's `502`.
          // The handler's committed writes stay, and the caller's text is the app's, never the vendor's.
          const answer =
            (dispatched.refusal === undefined ? undefined : refusalError(dispatched.refusal, cap.failure_states ?? [])) ??
            new DomainError({
              code: "bad_gateway_upstream",
              detail: `The call to ${effect.provider} failed, so this request's effect was not made.`,
            });
          await failAfterEffect(answer);
        }
        if (dispatched.outcome !== "sent") {
          const err = dispatched.error;
          // Rebuilt so the row carries provider and key (`AUD-08`).
          const rowError =
            dispatched.outcome === "indeterminate" && !(err instanceof Indeterminate)
              ? new Indeterminate({
                  provider: effect.provider,
                  idempotency_key: effect.idempotency_key,
                })
              : err;
          // A second row, for the effect: the handler's entries stay on its own.
          const recordingFailed = await auditFailure(rowError, false);
          if (recordingFailed !== undefined) {
            logAuditWriteFailure(rowError, recordingFailed);
          }
          throw err;
        }
        answers.push({
          effect,
          held: false,
          ...(dispatched.produced === undefined ? {} : { result: dispatched.produced }),
          ...(effect.payload === undefined ? {} : { payload: effect.payload }),
        });
      }
    } finally {
      // No `spend_cap` is a descriptor bug: logged, not charged (`CAP-18`).
      if (cap.spend_cap === undefined) {
        if (effectSpends.length > 0) {
          ports.logger.internal("effect_spend_without_cap", {
            capability: cap.name,
            correlation_id: meta.correlation_id,
            reports: effectSpends.length,
          });
        }
      } else {
        for (const spend of effectSpends) {
          const recorded = await recordEffectSpend(spend);
          if (!recorded) {
            // So reconciliation can restore the ledger.
            ports.logger.internal("effect_spend_record_failed", {
              capability: cap.name,
              correlation_id: meta.correlation_id,
              currency: spend.currency,
              // A malformed amount is the app's own text or no figure at all (`OBS-09`).
              amount: isReportedAmount(spend.amount) ? spend.amount : "malformed",
            });
          }
        }
      }
      // `CAP-18`: the unit committed, so the model round settles to what was reported.
      await finishModelRound({
        ports,
        round: modelRound,
        committed: true,
        spends: [...spends, ...effectSpends],
        correlation_id: meta.correlation_id,
      });
      // `CAP-18b`: the act happened, so it settles at what it reserved; a held
      // effect is still the act's, so it settles too; a payment refused at the
      // payee check left nothing, so its reservation is released (`CAP-30g`).
      await finishMandatedAct({
        ports,
        act: mandatedAct,
        outcome: effectRefused ? "rolled_back" : effectIndeterminate ? "indeterminate" : "committed",
        capability: cap.name,
        correlation_id: meta.correlation_id,
      });
    }

    // 7c. Respond (`CAP-35`), outside the unit, from what 7b sent.
    if (cap.respond !== undefined) return answerAfterEffects(parsedOut.data, answers);

    // 8. Shape.
    return parsedOut.data;
  };

  // `CAP-28`: `invokedBy` is a parameter of `run` alone. The exported invoker
  // derives it from the surface, so no caller of it can name a capability.
  return (cap, rawInput, ctx, meta) =>
    run(cap, rawInput, ctx, meta, Object.freeze({ kind: "surface", surface: meta.surface }));
}
