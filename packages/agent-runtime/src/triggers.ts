/**
 * Triggers (as-fsy "Triggers"): what starts or resumes an agent task,
 * recorded in the app database before anything else happens, so a trigger
 * outlives an engine outage and the drain starts its task later
 * (`drain.ts`). Each is deduplicated on its source identity, per cloud agent:
 *
 * - record change: (app, resource type, id, version), from the change marks
 *   the app reads (`DATA-14`) and the records it finds changed;
 * - schedule: (schedule id, fire time);
 * - mention: (message id), recorded by the mention trigger capability;
 * - contact message: (provider, message ref), recorded by the app's
 *   `record_inbound_delivery` for a recorded contact's verified inbound
 *   (`CNT-08`) through `createContactMessageTriggers`;
 * - timer: (app, resource type, id, field, fire time), from an armed timer
 *   the tick finds due (`fireDueTimers`); `armTimers` arms, re-arms and
 *   disarms it beside the record change, from the record the app read.
 *
 * A trigger carries identifiers only. What the record or message says is
 * ingested text the task reads as data through a capability, never through
 * its trigger (`SEC-08`, `SEC-21`).
 */
import { randomUUID } from "node:crypto";
import type { AgentDefinition, Capability, ContactMessageTriggers, ContactTaskRoute, Logger } from "@yourfriendaaron/capability";
import type { z as Zod } from "zod";
import { AGENT_RUNTIME_NAMES } from "./names.js";
import type { AgentTaskSpec, TriggerRef, TriggerSource } from "./types.js";

/** A trigger before it is recorded. */
export interface NewTrigger {
  /** The cloud agent it is for: two agents watching one record each get their own. */
  readonly agent_sub: string;
  readonly app: string;
  readonly source: TriggerSource;
  readonly dedupe_key: string;
  readonly correlation_id: string;
}

/** A recorded trigger, with its dispatch state and its failure state (`ARCH-24`). */
export interface TriggerRecord extends NewTrigger {
  readonly trigger_id: string;
  readonly recorded_at: Date;
  /** Set once the drain started or signalled its task, or found it had none. */
  readonly dispatched_at?: Date;
  /** The agent task it reached; absent when the app routed it to none. */
  readonly task_id?: string;
  readonly attempts: number;
  readonly last_error?: string;
  readonly failed_at?: Date;
}

/** The app's trigger records. The PostgreSQL implementation is runtime-pg's `createPgAgentTriggerStore`. */
export interface TriggerStore {
  /**
   * Inserts unless the agent already has a trigger with this dedupe key, and
   * answers the stored record either way. With `db` (a handler's `ctx.db`), the insert runs in
   * that unit's transaction (the mention capability's own write).
   */
  record(trigger: NewTrigger & { trigger_id: string; at: Date }, db?: unknown): Promise<{ trigger: TriggerRecord; created: boolean }>;
  /** Undispatched triggers, fewest failed attempts first, then oldest: a trigger that keeps failing never holds back a fresh one. */
  pending(args: { limit: number }): Promise<readonly TriggerRecord[]>;
  markDispatched(args: { trigger_id: string; task_id: string | null; at: Date }): Promise<void>;
  /** Counts the attempt and keeps the error's code on a still-pending trigger; a dispatched one is left as it is. */
  markFailed(args: { trigger_id: string; error: string; at: Date }): Promise<void>;
}

/** The trigger table's dedupe key bound (`ck_agent_triggers_dedupe_key`): a longer key is never recorded. */
export const TRIGGER_DEDUPE_KEY_MAX = 1000;

function dedupeKey(kind: TriggerSource["kind"], parts: readonly string[]): string {
  return `${kind}:${JSON.stringify(parts)}`;
}

/** A record the app found changed, after its change read named the type (`DATA-14`). */
export interface RecordChange {
  readonly app: string;
  readonly resource_type: string;
  readonly id: string;
  /** The record's version after the change (`CAP-22`). */
  readonly version: string;
}

export function recordChangeTrigger(args: { agent_sub: string; change: RecordChange; correlation_id: string }): NewTrigger {
  const { app, resource_type, id, version } = args.change;
  return {
    agent_sub: args.agent_sub,
    app,
    source: { kind: "record_change", app, resource_type, id, version },
    dedupe_key: dedupeKey("record_change", [app, resource_type, id, version]),
    correlation_id: args.correlation_id,
  };
}

export function scheduleTrigger(args: {
  agent_sub: string;
  app: string;
  schedule_id: string;
  fire_time: Date;
  correlation_id: string;
}): NewTrigger {
  const fire_time = args.fire_time.toISOString();
  return {
    agent_sub: args.agent_sub,
    app: args.app,
    source: { kind: "schedule", schedule_id: args.schedule_id, fire_time },
    dedupe_key: dedupeKey("schedule", [args.schedule_id, fire_time]),
    correlation_id: args.correlation_id,
  };
}

export function mentionTrigger(args: { agent_sub: string; app: string; message_id: string; correlation_id: string }): NewTrigger {
  return {
    agent_sub: args.agent_sub,
    app: args.app,
    source: { kind: "mention", message_id: args.message_id },
    dedupe_key: dedupeKey("mention", [args.message_id]),
    correlation_id: args.correlation_id,
  };
}

/** `CNT-08`. A recorded contact's verified inbound message, deduplicated on (provider, message ref). */
export function contactMessageTrigger(args: {
  agent_sub: string;
  app: string;
  provider: string;
  contact_id: string;
  message_ref: string;
  correlation_id: string;
}): NewTrigger {
  return {
    agent_sub: args.agent_sub,
    app: args.app,
    source: { kind: "contact_message", provider: args.provider, contact_id: args.contact_id, message_ref: args.message_ref },
    dedupe_key: dedupeKey("contact_message", [args.provider, args.message_ref]),
    correlation_id: args.correlation_id,
  };
}

/**
 * `CNT-08`, point 8: the app's map from a recorded contact to the agent task
 * its inbound reaches: `{ resume: <task id> }` for the open task subscribed to
 * the contact, `{ start: <definition name> }` for a new one, each with the
 * cloud agent's subject, or `"none"`, which the webhook handles as an unknown
 * sender.
 */
export type ContactTriggerRoute = (contact_id: string) => Promise<ContactTaskRoute>;

/**
 * The `ContactMessageTriggers` `record_inbound_delivery` takes: routes the
 * contact, then records its `contact_message` trigger on the request's unit,
 * so the trigger commits with the inbound row or not at all.
 */
export function createContactMessageTriggers(args: {
  app: string;
  store: TriggerStore;
  route: ContactTriggerRoute;
  logger: Logger;
  now?: () => Date;
  newId?: () => string;
}): ContactMessageTriggers {
  return {
    async trigger({ provider, contact_id, message_ref, correlation_id, db }) {
      const routed = await args.route(contact_id);
      if (routed === "none") return "none";
      const trigger = contactMessageTrigger({ agent_sub: routed.agent_sub, app: args.app, provider, contact_id, message_ref, correlation_id });
      const out = await recordTrigger(args.store, trigger, {
        logger: args.logger,
        db,
        ...(args.now === undefined ? {} : { now: args.now }),
        ...(args.newId === undefined ? {} : { newId: args.newId }),
      });
      return out.created ? "recorded" : "duplicate";
    },
  };
}

/**
 * The drain's routing of `contact_message` triggers (`TriggerRoute`): asks
 * the same contact route again and hands its answer to `spec`, which builds
 * the resumed or started task's spec; `null` for any other trigger, a
 * contact the route no longer names, or another agent's answer. A
 * `contact_message` trigger the re-asked route drops awaits `unrouted`
 * first: the hook an app wires to the `unmatched_inbound` inbox post for the
 * trigger's message (`CNT-08`), so a matched message no task takes reaches
 * the coordinator instead of no one.
 */
export function routeContactMessages(args: {
  route: ContactTriggerRoute;
  /** Called once for each `contact_message` trigger routed to no task, before the drain marks it dispatched to none. */
  unrouted: (trigger: TriggerRecord) => Promise<void>;
  spec: (routed: Exclude<ContactTaskRoute, "none">, trigger: TriggerRecord) => Promise<AgentTaskSpec | null>;
}): (trigger: TriggerRecord) => Promise<AgentTaskSpec | null> {
  return async (trigger) => {
    if (trigger.source.kind !== "contact_message") return null;
    const routed = await args.route(trigger.source.contact_id);
    if (routed === "none" || routed.agent_sub !== trigger.agent_sub) {
      await args.unrouted(trigger);
      return null;
    }
    return args.spec(routed, trigger);
  };
}

/** A timer that came due, deduplicated on (app, resource type, id, field, fire time): the fire time is ISO-8601 UTC with milliseconds. */
export function timerTrigger(args: {
  agent_sub: string;
  app: string;
  resource_type: string;
  id: string;
  field: string;
  fire_time: Date;
  correlation_id: string;
}): NewTrigger {
  const { app, resource_type, id, field } = args;
  const fire_time = args.fire_time.toISOString();
  return {
    agent_sub: args.agent_sub,
    app,
    source: { kind: "timer", app, resource_type, id, field, fire_time },
    dedupe_key: dedupeKey("timer", [app, resource_type, id, field, fire_time]),
    correlation_id: args.correlation_id,
  };
}

/** One cloud agent's timer on one record's field, as the app's `agent_timer` table holds it. */
export interface ArmedTimer {
  readonly agent_sub: string;
  readonly app: string;
  readonly resource_type: string;
  readonly record_id: string;
  readonly field: string;
  readonly fire_at: Date;
  readonly armed_at: Date;
  /** Set once the tick recorded its trigger. */
  readonly fired_at?: Date;
}

/** What names one armed timer: there is at most one per (agent, record, field). */
export type TimerKey = Pick<ArmedTimer, "agent_sub" | "resource_type" | "record_id" | "field">;

/** The app's armed timers. The PostgreSQL implementation is runtime-pg's `createPgAgentTimerStore`. */
export interface TimerStore {
  /**
   * Arms the timer at `fire_at`. One armed at another instant moves to this
   * one, unfired, so the old instant never fires; one already at it is left
   * as it is, fired or not. With `db` (a handler's `ctx.db`), the write runs
   * in that unit's transaction.
   */
  arm(timer: Omit<ArmedTimer, "armed_at" | "fired_at"> & { at: Date }, db?: unknown): Promise<"armed" | "moved" | "unchanged">;
  /** Removes the timer, fired or not, and answers whether there was one. */
  disarm(key: TimerKey, db?: unknown): Promise<boolean>;
  /** Unfired timers whose time is at or before `now`, earliest first. */
  due(args: { now: Date; limit: number }): Promise<readonly ArmedTimer[]>;
  /** Marks the timer fired while it is still armed, unfired, at `fire_at`: a timer moved since it was read stays armed at its new time. */
  markFired(args: TimerKey & { fire_at: Date; at: Date }): Promise<void>;
}

/** The instant a record's field holds, or `null` when it holds none. */
function instantOf(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms);
}

/**
 * Arms the agent's timers on a changed record (`DATA-24`): the app calls it
 * where it turns a change into a record-change trigger, with the record it
 * read, or `null` when the change deleted it. For each of the definition's
 * timers on the record's type, the field's instant arms or moves the timer;
 * a deleted record, or a field holding no instant, disarms it. A timer whose
 * trigger's dedupe key would pass the trigger table's bound is disarmed and
 * never armed: it could only fail to record on every pass. Runs whether or
 * not the definition takes record-change triggers.
 */
export async function armTimers(args: {
  store: TimerStore;
  agent_sub: string;
  definition: Pick<AgentDefinition, "timers">;
  change: RecordChange;
  record: Readonly<Record<string, unknown>> | null;
  now?: () => Date;
  db?: unknown;
  logger: Logger;
}): Promise<{ armed: number; disarmed: number }> {
  const { app, resource_type, id } = args.change;
  const at = (args.now ?? (() => new Date()))();
  const out = { armed: 0, disarmed: 0 };
  for (const { field } of (args.definition.timers ?? []).filter((timer) => timer.resource_type === resource_type)) {
    const key = { agent_sub: args.agent_sub, resource_type, record_id: id, field };
    const fire_at = args.record === null ? null : instantOf(args.record[field]);
    if (fire_at === null) {
      if (await args.store.disarm(key, args.db)) out.disarmed += 1;
      continue;
    }
    const dedupe_key = dedupeKey("timer", [app, resource_type, id, field, fire_at.toISOString()]);
    if (dedupe_key.length > TRIGGER_DEDUPE_KEY_MAX) {
      args.logger.internal("agent_timer_arm_refused", { agent_sub: args.agent_sub, resource_type, record_id: id, field });
      if (await args.store.disarm(key, args.db)) out.disarmed += 1;
      continue;
    }
    if ((await args.store.arm({ ...key, app, fire_at, at }, args.db)) !== "unchanged") out.armed += 1;
  }
  return out;
}

/** What one tick's pass over the armed timers did. */
export interface FiredTimers {
  /** Timers whose trigger this pass recorded. */
  fired: number;
  /** Timers whose trigger an earlier pass had recorded before it could mark them fired. */
  duplicate: number;
  /** Timers whose trigger could not be recorded or marked: each stays armed for the next pass. */
  failed: number;
}

/**
 * The tick's pass over the armed timers: each due, unfired one becomes one
 * `timer` trigger through `recordTrigger`, then is marked fired. One timer
 * whose recording throws fails alone: it stays armed, is counted `failed`,
 * and the pass takes the next timer, so one unrecordable timer never stalls
 * the drain. A pass that stops between the two records nothing new on the
 * next: the trigger's dedupe key names the fire time. A timer fires on the
 * first tick at or after its time, so it is late by up to the tick's period,
 * its jitter and one missed run (`ARCH-22`). `drainTriggers` runs it first
 * when given the timer store, so a timer's task starts in the run that finds
 * it due.
 */
export async function fireDueTimers(deps: {
  timers: TimerStore;
  triggers: TriggerStore;
  logger: Logger;
  now?: () => Date;
  newId?: () => string;
  /** The tick run's; default a fresh one per pass. */
  correlation_id?: string;
  /** Timers one pass takes. Default 100. */
  limit?: number;
}): Promise<FiredTimers> {
  const now = deps.now ?? (() => new Date());
  const correlation_id = deps.correlation_id ?? `cor_timer_${randomUUID()}`;
  const out: FiredTimers = { fired: 0, duplicate: 0, failed: 0 };
  for (const timer of await deps.timers.due({ now: now(), limit: deps.limit ?? 100 })) {
    const { agent_sub, app, resource_type, record_id, field, fire_at } = timer;
    try {
      const trigger = timerTrigger({ agent_sub, app, resource_type, id: record_id, field, fire_time: fire_at, correlation_id });
      const recorded = await recordTrigger(deps.triggers, trigger, {
        logger: deps.logger,
        now,
        ...(deps.newId === undefined ? {} : { newId: deps.newId }),
      });
      await deps.timers.markFired({ agent_sub, resource_type, record_id, field, fire_at, at: now() });
      if (recorded.created) out.fired += 1;
      else out.duplicate += 1;
    } catch (err) {
      // Identifiers and the error's class only (`SEC-05`): the timer stays armed, so the next pass retries it.
      out.failed += 1;
      const error_name = err instanceof Error ? err.name : "unknown";
      deps.logger.internal("agent_timer_fire_failed", { agent_sub, resource_type, record_id, field, error_name });
    }
  }
  return out;
}

/** The trigger as its agent task receives it. */
export function triggerRef(trigger: TriggerRecord): TriggerRef {
  return { trigger_id: trigger.trigger_id, kind: trigger.source.kind, dedupe_key: trigger.dedupe_key, source: trigger.source };
}

/** Records a trigger once, logging whether it was new. */
export async function recordTrigger(
  store: TriggerStore,
  trigger: NewTrigger,
  deps: { logger: Logger; now?: () => Date; newId?: () => string; db?: unknown },
): Promise<{ trigger: TriggerRecord; created: boolean }> {
  const at = (deps.now ?? (() => new Date()))();
  const trigger_id = (deps.newId ?? (() => `trg_${randomUUID()}`))();
  const out = await store.record({ ...trigger, trigger_id, at }, deps.db);
  deps.logger.internal(out.created ? "agent_trigger_recorded" : "agent_trigger_duplicate", {
    trigger_id: out.trigger.trigger_id,
    kind: trigger.source.kind,
    agent_sub: trigger.agent_sub,
    correlation_id: trigger.correlation_id,
  });
  return out;
}

/**
 * The mention trigger capability: a person, or the app's message capability
 * acting for them, names a cloud agent in an app message. The message id is
 * the dedupe key, so a repeat records nothing new. `z` is the app's own zod,
 * which its capabilities already use.
 */
export function defineMentionTrigger(args: {
  z: typeof Zod;
  app: string;
  store: TriggerStore;
  logger: Logger;
  now?: () => Date;
}): Capability<
  Zod.ZodType<{ agent_sub: string; message_id: string }>,
  Zod.ZodType<{ trigger_id: string; created: boolean }>
> {
  const { z, app } = args;
  const name = AGENT_RUNTIME_NAMES.mention_trigger_capability;
  const input = z.strictObject({
    agent_sub: z.string().min(1).max(200),
    message_id: z.string().min(1).max(200),
  });
  const output = z.object({ trigger_id: z.string(), created: z.boolean() });
  const capability: Capability<typeof input, typeof output> = {
    name,
    title: "Mention a cloud agent",
    summary: "Records that an app message names a cloud agent, so the agent's task starts or resumes on it.",
    required_scope: `${app}:${AGENT_RUNTIME_NAMES.mention_trigger_scope_action}`,
    side_effects: ["write"],
    audit_action: `${app}.${name}`,
    data_class: "internal",
    resource_type: `${app}.${AGENT_RUNTIME_NAMES.mention_trigger_resource}`,
    // Reached by the app's own message capability (a nested call keeps its surface) or a job; an app
    // that offers it on rest or ui spreads its binding over this descriptor.
    surfaces: ["job"],
    idempotency: "key",
    concurrency: { none: true, reason: "a trigger is inserted once per message and never updated by a caller" },
    reversal: { none: true, reason: "a recorded trigger is history; the agent task it reaches is stopped instead" },
    failure_states: [],
    input,
    output,
    handler: async (mention, ctx) => {
      const out = await recordTrigger(
        args.store,
        mentionTrigger({ agent_sub: mention.agent_sub, app, message_id: mention.message_id, correlation_id: ctx.correlation_id }),
        { logger: args.logger, db: ctx.db, ...(args.now === undefined ? {} : { now: args.now }) },
      );
      return { trigger_id: out.trigger.trigger_id, created: out.created };
    },
  };
  return capability;
}
