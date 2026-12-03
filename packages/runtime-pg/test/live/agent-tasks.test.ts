/**
 * The agents domain on a real server (as-fsy.7): the rendered migration
 * applies, the trigger store records one row per (agent, dedupe key) and
 * drains it fewest failures first, then oldest, with its failure state (`ARCH-24`), and the task
 * store records plan, mode, steps, acts, costs and status with every write
 * repeating as a no-op. The timer store keeps one armed timer per agent,
 * record and field, and the timer trigger's upgrade applies on a slice 1
 * app database (as-cxl.6), and the live task view's upgrade and its relations
 * on the task's row (as-cxl.5). With a superuser `LIVE_DB_USER` the stores run as
 * the roles `agentTasksTableGrants` grants, so the grants are what they need.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentTasksTableGrants,
  agentTasksTables,
  createPgAgentTaskRelations,
  createPgAgentTaskStore,
  createPgAgentTaskView,
  createPgAgentTimerStore,
  createPgAgentTriggerStore,
  renderAgentTasksMigration,
  renderAgentTasksViewersMigration,
  renderAgentTriggersTimerMigration,
  splitOnSemicolons,
} from "../../src/index.js";
import type { AgentTriggerSource, Queryable } from "../../src/index.js";
import type { IsolatedDatabase } from "../../src/test-support/index.js";
import { NEEDS_SUPERUSER, canManageRoles, createPooledDb, queryAs } from "./support.js";

const suffix = randomBytes(4).toString("hex");
const ROLES = { worker: `agt_worker_${suffix}`, app: `agt_app_${suffix}`, erasure: `agt_erase_${suffix}` } as const;

let db: IsolatedDatabase;
let rolesMade = false;
let worker: Queryable;
let app: Queryable;
let erasure: Queryable;

beforeAll(async () => {
  db = await createPooledDb(4);
  for (const statement of splitOnSemicolons(renderAgentTasksMigration())) await db.raw(statement);
  rolesMade = await canManageRoles(db.raw);
  worker = db.client;
  app = db.client;
  erasure = db.client;
  if (!rolesMade) return;
  for (const name of Object.values(ROLES)) await db.raw(`CREATE ROLE ${name} NOLOGIN`);
  for (const grant of agentTasksTableGrants({ worker: ROLES.worker, triggers: [ROLES.app], erasure: ROLES.erasure })) await db.raw(grant);
  worker = queryAs(() => db.connect(), ROLES.worker);
  app = queryAs(() => db.connect(), ROLES.app);
  erasure = queryAs(() => db.connect(), ROLES.erasure);
});

afterAll(() => db?.close({ dropRoles: rolesMade ? Object.values(ROLES) : [] }));

/** The profile of the harness a task runs under (`SEC-31b`). */
const PROFILE = { native_tools: ["grants.record_note"], network: ["scripted"], credential_destinations: [], storage: ["grants"], retention_days: 30 };

const source = (version: string) => ({ kind: "record_change", app: "grants", resource_type: "grants.grant", id: "g-1", version }) as const;

describe("the agent task store", () => {
  it("records plan, mode, steps, acts, costs and status, and a repeated write changes nothing", async () => {
    const tasks = createPgAgentTaskStore({ db: worker });
    const task = {
      task_id: "tsk_live_1",
      agent_sub: "agt_a",
      definition_hash: "b".repeat(64),
      mode: "on_request",
      envelope_id: "env_1",
      requester_sub: "usr_finance",
      trigger_id: "trg_1",
      plan: "Watch grant g-1.",
      execution_profile: PROFILE,
    } as const;
    const at = new Date("2026-11-02T12:00:00Z");
    for (let i = 0; i < 2; i += 1) {
      await tasks.create(task);
      await tasks.setStatus({ task_id: task.task_id, status: "running", at });
      await tasks.appendStep({ task_id: task.task_id, step: 1, kind: "model", summary: "round 1: tool_calls", at });
      await tasks.recordAct({ task_id: task.task_id, operation_id: "tsk_live_1:r1:c0", capability: "record_note", outcome: "done", at });
      await tasks.recordCost({ task_id: task.task_id, reservation_id: "rsv_1", amount_micro: 1200, currency: "USD" });
    }
    const handoff = { ask: "a", collected: "c", found: "f", why_stopped: "w", recommended_step: "r" };
    await tasks.setStatus({ task_id: task.task_id, status: "handed_off", at, handoff });

    const row = await db.raw("SELECT plan, mode, status, handoff, execution_profile FROM agents.agent_tasks WHERE task_id = 'tsk_live_1'");
    // `SEC-31b`: the harness profile the task ran under comes back as it was recorded.
    expect(row.rows).toEqual([{ plan: task.plan, mode: "on_request", status: "handed_off", handoff, execution_profile: PROFILE }]);
    const counts = await db.raw(
      `SELECT (SELECT count(*) FROM agents.agent_task_steps)::int AS steps,
              (SELECT count(*) FROM agents.agent_task_acts)::int AS acts,
              (SELECT sum(amount_micro) FROM agents.agent_task_costs)::int AS spent`,
    );
    expect(counts.rows[0]).toEqual({ steps: 1, acts: 1, spent: 1200 });
  });

  it("refuses a handed-off status with no handoff", async () => {
    const tasks = createPgAgentTaskStore({ db: worker });
    await tasks.create({
      task_id: "tsk_live_2",
      agent_sub: "agt_a",
      definition_hash: "c".repeat(64),
      mode: "on_request",
      envelope_id: "env_1",
      requester_sub: "usr_finance",
      trigger_id: "trg_2",
      plan: "p",
      execution_profile: PROFILE,
    });
    await expect(tasks.setStatus({ task_id: "tsk_live_2", status: "handed_off", at: new Date() })).rejects.toThrow(/ck_agent_tasks_handoff/);
  });
});

describe("the read set and the transcript store (ARCH-21c, DATA-20)", () => {
  const task = (task_id: string) =>
    ({
      task_id,
      agent_sub: "agt_a",
      definition_hash: "d".repeat(64),
      mode: "on_request",
      envelope_id: "env_1",
      requester_sub: "usr_finance",
      trigger_id: `trg_${task_id}`,
      plan: "p",
      execution_profile: PROFILE,
    }) as const;
  const grant = (id: string) => ({ resource_type: "grants.grant", id });

  it("grows the task row's read set, deduplicated and sorted, and keeps it in the read_set column", async () => {
    const tasks = createPgAgentTaskStore({ db: worker });
    await tasks.create(task("tsk_live_rs"));
    expect(await tasks.readSet({ task_id: "tsk_live_rs" })).toEqual([]);
    await tasks.growReadSet({ task_id: "tsk_live_rs", entries: [grant("g-2"), { resource_type: "grants.note", id: "*" }] });
    const grown = await tasks.growReadSet({ task_id: "tsk_live_rs", entries: [grant("g-1"), grant("g-2")] });
    expect(grown).toEqual([grant("g-1"), grant("g-2"), { resource_type: "grants.note", id: "*" }]);
    const row = await db.raw("SELECT read_set FROM agents.agent_tasks WHERE task_id = 'tsk_live_rs'");
    expect(row.rows[0]?.["read_set"]).toEqual(grown);
  });

  it("writes a row with its lineage once, answers the first on a repeat, and finds it by source", async () => {
    const tasks = createPgAgentTaskStore({ db: worker });
    await tasks.create(task("tsk_live_tr"));
    const at = new Date("2026-11-03T12:00:00Z");
    const first = { id: "tsk_live_tr:s1", task_id: "tsk_live_tr", round: 1, kind: "model_turn", body: { kind: "wait", seconds: 60 }, lineage: [grant("g-1")], at } as const;
    const written = await tasks.writeTranscript(first);
    const again = await tasks.writeTranscript({ ...first, body: { kind: "wait", seconds: 99 }, lineage: [grant("g-1"), grant("g-9")] });
    expect(again).toEqual(written);
    expect(written).toMatchObject({ body: first.body, lineage: [grant("g-1")], kind: "model_turn", round: 1 });
    expect(await tasks.readTranscript({ task_id: "tsk_live_tr", ids: ["tsk_live_tr:s1", "tsk_live_tr:gone"] })).toEqual([written]);
    // Another task's id reads nothing.
    expect(await tasks.readTranscript({ task_id: "tsk_live_rs", ids: ["tsk_live_tr:s1"] })).toEqual([]);
    const found = await db.raw("SELECT transcript_id FROM agents.transcript_lineage WHERE source_type = 'grants.grant' AND source_id = 'g-1'");
    expect(found.rows.map((r) => r["transcript_id"])).toEqual(["tsk_live_tr:s1"]);
  });

  it("holds both tables under row-level security, and lets the erasure role alone delete a row and its lineage", async (ctx) => {
    const security = await db.raw(
      "SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'agents' AND c.relname IN ('transcript', 'transcript_lineage') ORDER BY c.relname",
    );
    expect(security.rows).toEqual([
      { relname: "transcript", relrowsecurity: true },
      { relname: "transcript_lineage", relrowsecurity: true },
    ]);
    const tasks = createPgAgentTaskStore({ db: worker });
    await tasks.create(task("tsk_live_er"));
    const row = { id: "tsk_live_er:s1", task_id: "tsk_live_er", round: 1, kind: "tool_result", body: { outcome: "done" }, lineage: [grant("g-7")], at: new Date() } as const;
    await tasks.writeTranscript(row);
    if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
    // A row is reachable only while its task's row exists: one naming no task is refused.
    await expect(tasks.writeTranscript({ ...row, id: "tsk_live_none:s1", task_id: "tsk_live_none" })).rejects.toThrow(/row-level security|foreign key/);
    await expect(worker.query("DELETE FROM agents.transcript WHERE id = 'tsk_live_er:s1'")).rejects.toThrow(/permission denied/);
    await expect(app.query("SELECT id FROM agents.transcript")).rejects.toThrow(/permission denied/);
    const gone = await erasure.query(
      `DELETE FROM agents.transcript WHERE id IN (SELECT transcript_id FROM agents.transcript_lineage WHERE source_type = 'grants.grant' AND source_id = 'g-7') RETURNING id`,
    );
    expect(gone.rows.map((r) => r["id"])).toEqual(["tsk_live_er:s1"]);
    const left = await db.raw("SELECT count(*)::int AS n FROM agents.transcript_lineage WHERE transcript_id = 'tsk_live_er:s1'");
    expect(left.rows[0]).toEqual({ n: 0 });
    expect(await tasks.readTranscript({ task_id: "tsk_live_er", ids: [row.id] })).toEqual([]);
  });
});

describe("the timer store (as-cxl.6)", () => {
  const key = { agent_sub: "agt_a", resource_type: "grants.grant", record_id: "g-1", field: "closes_at" } as const;
  const at = (iso: string) => new Date(iso);

  it("arms one timer per agent, record and field; a moved time clears its fire, the same time changes nothing, and a disarm deletes it", async () => {
    const timers = createPgAgentTimerStore({ db: app });
    expect(await timers.arm({ ...key, app: "grants", fire_at: at("2026-11-10T09:00:00.123Z"), at: at("2026-11-04T10:00:00Z") })).toBe("armed");
    expect(await timers.arm({ ...key, app: "grants", fire_at: at("2026-11-10T09:00:00.123Z"), at: at("2026-11-04T11:00:00Z") })).toBe("unchanged");
    await timers.arm({ ...key, agent_sub: "agt_b", app: "grants", fire_at: at("2026-11-09T09:00:00Z"), at: at("2026-11-04T10:00:00Z") });

    expect(await timers.due({ now: at("2026-11-09T08:59:59Z"), limit: 10 })).toEqual([]);
    expect((await timers.due({ now: at("2026-11-10T09:00:00.123Z"), limit: 10 })).map((t) => [t.agent_sub, t.fire_at.toISOString()])).toEqual([
      ["agt_b", "2026-11-09T09:00:00.000Z"],
      ["agt_a", "2026-11-10T09:00:00.123Z"],
    ]);
    await timers.markFired({ ...key, fire_at: at("2026-11-10T09:00:00.123Z"), at: at("2026-11-10T09:00:01Z") });
    expect((await timers.due({ now: at("2026-11-11T00:00:00Z"), limit: 10 })).map((t) => t.agent_sub)).toEqual(["agt_b"]);
    expect(await timers.arm({ ...key, app: "grants", fire_at: at("2026-11-10T09:00:00.123Z"), at: at("2026-11-11T00:00:00Z") })).toBe("unchanged");

    // Moved: unfired at the new time; a mark naming the old time leaves it armed.
    expect(await timers.arm({ ...key, app: "grants", fire_at: at("2026-11-20T09:00:00Z"), at: at("2026-11-12T00:00:00Z") })).toBe("moved");
    await timers.markFired({ ...key, fire_at: at("2026-11-10T09:00:00.123Z"), at: at("2026-11-12T00:00:01Z") });
    const [moved] = (await timers.due({ now: at("2026-11-20T09:00:00Z"), limit: 10 })).filter((t) => t.agent_sub === "agt_a");
    expect(moved).toEqual({ ...key, app: "grants", fire_at: at("2026-11-20T09:00:00Z"), armed_at: at("2026-11-12T00:00:00Z") });

    expect(await timers.disarm(key)).toBe(true);
    expect(await timers.disarm(key)).toBe(false);
    await expect(app.query("INSERT INTO agents.agent_timer (agent_sub, app, resource_type, record_id, field, fire_at, armed_at) VALUES ('a', 'g', 'g.g', 'x', 'Bad Field', now(), now())")).rejects.toThrow(
      /ck_agent_timer_field/,
    );
    // The worker reads no timer: arming and firing are the app's runtime role's.
    if (rolesMade) await expect(worker.query("SELECT 1 FROM agents.agent_timer")).rejects.toThrow(/permission denied/);
  });

  it("applies the upgrade on a slice 1 app database: its triggers stay, the timer kind records and agent_timer arms", async () => {
    const schema = `agents_s1_${suffix}`;
    const slice1 = readFileSync(new URL("./fixtures/agent-tasks-slice-1.sql", import.meta.url), "utf8").replaceAll("__SCHEMA__", schema);
    for (const statement of splitOnSemicolons(slice1)) await db.raw(statement);
    const tables = agentTasksTables(schema);
    const triggers = createPgAgentTriggerStore({ db: db.client, tables });
    const recordKind = (trigger_id: string, recordSource: AgentTriggerSource) =>
      triggers.record({ trigger_id, agent_sub: "agt_a", app: "grants", source: recordSource, dedupe_key: `${recordSource.kind}:${trigger_id}`, correlation_id: "cor_s1", at: new Date() });
    const timerSource: AgentTriggerSource = { kind: "timer", app: "grants", resource_type: "grants.grant", id: "g-1", field: "closes_at", fire_time: "2026-11-10T09:00:00.000Z" };
    await recordKind("trg_s1_change", source("1"));
    await expect(recordKind("trg_s1_timer_early", timerSource)).rejects.toThrow(/ck_agent_triggers_kind/);

    for (const statement of splitOnSemicolons(renderAgentTriggersTimerMigration({ schema }))) await db.raw(statement);

    expect((await recordKind("trg_s1_timer", timerSource)).trigger.source).toEqual(timerSource);
    await recordKind("trg_s1_contact", { kind: "contact_message", provider: "scripted-channel", contact_id: "ct-1", message_ref: "m-1" });
    await expect(recordKind("trg_s1_other", { kind: "unknown_kind", id: "x" } as unknown as AgentTriggerSource)).rejects.toThrow(/ck_agent_triggers_kind/);
    expect((await triggers.pending({ limit: 10 })).map((t) => t.trigger_id).sort()).toEqual(["trg_s1_change", "trg_s1_contact", "trg_s1_timer"]);

    const timers = createPgAgentTimerStore({ db: db.client, tables });
    expect(await timers.arm({ ...key, app: "grants", fire_at: at("2026-11-10T09:00:00Z"), at: at("2026-11-04T10:00:00Z") })).toBe("armed");
    expect((await timers.due({ now: at("2026-11-10T09:00:00Z"), limit: 10 })).map((t) => t.record_id)).toEqual(["g-1"]);
    await db.raw(`DROP SCHEMA ${schema} CASCADE`);
  });
});

// as-cxl.5: the live task view's upgrade and its relations on the task's row.
describe("the live task view's upgrade", () => {
  it("adds sponsor_sub and maintainer_sub on an app database that predates them: its tasks stay, unrelated to anyone but their requester, and a new task's people relate", async () => {
    const schema = `agents_v1_${suffix}`;
    // The current template without the two columns: an app's committed migration from before the view.
    for (const statement of splitOnSemicolons(renderAgentTasksMigration({ schema }))) await db.raw(statement);
    await db.raw(`ALTER TABLE ${schema}.agent_tasks DROP COLUMN sponsor_sub, DROP COLUMN maintainer_sub`);
    const tables = agentTasksTables(schema);
    await db.raw(
      `INSERT INTO ${schema}.agent_tasks (task_id, agent_sub, definition_hash, mode, envelope_id, requester_sub, trigger_id, plan, execution_profile)
       VALUES ('tsk_old', 'agt_a', '${"c".repeat(64)}', 'on_request', 'env_old', 'usr_finance', 'trg_old', 'Watch.', '{}'::jsonb)`,
    );

    for (const statement of splitOnSemicolons(renderAgentTasksViewersMigration({ schema }))) await db.raw(statement);
    // The upgrade repeats as a no-op.
    for (const statement of splitOnSemicolons(renderAgentTasksViewersMigration({ schema }))) await db.raw(statement);

    const tasks = createPgAgentTaskStore({ db: db.client, tables });
    await tasks.create({
      task_id: "tsk_new",
      agent_sub: "agt_a",
      definition_hash: "d".repeat(64),
      mode: "on_request",
      envelope_id: "env_new",
      requester_sub: "usr_finance",
      sponsor_sub: "usr_sponsor",
      maintainer_sub: "usr_maintainer",
      trigger_id: "trg_new",
      plan: "Watch grant g-1.",
      execution_profile: PROFILE,
    });
    const relations = createPgAgentTaskRelations({ resource: "grants.agent_task", db: db.client, tables });
    const related = (id: string, relation: string, subjectSub: string) => relations.isRelated({ resource: "grants.agent_task", id, relations: [relation], subjectSub });
    expect(await related("tsk_new", "sponsor", "usr_sponsor")).toBe(true);
    expect(await related("tsk_new", "maintainer", "usr_maintainer")).toBe(true);
    expect(await related("tsk_new", "sponsor", "usr_maintainer")).toBe(false);
    expect(await related("tsk_old", "requester", "usr_finance")).toBe(true);
    expect(await related("tsk_old", "sponsor", "usr_sponsor")).toBe(false);
    await db.raw(`DROP SCHEMA ${schema} CASCADE`);
  });

  it("lets a viewer role read a task's view and relations, and nothing else of the row", async (ctx) => {
    if (!rolesMade) ctx.skip(NEEDS_SUPERUSER);
    const viewer = `agt_view_${suffix}`;
    await db.raw(`CREATE ROLE ${viewer} NOLOGIN`);
    try {
      for (const grant of agentTasksTableGrants({ worker: ROLES.worker, triggers: [ROLES.app], viewers: [viewer] })) await db.raw(grant);
      const as = queryAs(() => db.connect(), viewer);
      await createPgAgentTaskStore({ db: worker }).create({
        task_id: "tsk_viewed",
        agent_sub: "agt_a",
        definition_hash: "e".repeat(64),
        mode: "on_request",
        envelope_id: "env_viewed",
        requester_sub: "usr_finance",
        sponsor_sub: "usr_sponsor",
        trigger_id: "trg_viewed",
        plan: "Watch grant g-2.",
        execution_profile: PROFILE,
      });
      const relations = createPgAgentTaskRelations({ resource: "grants.agent_task", db: as });
      expect(await relations.isRelated({ resource: "grants.agent_task", id: "tsk_viewed", relations: ["requester", "sponsor", "maintainer"], subjectSub: "usr_sponsor" })).toBe(true);
      const record = await createPgAgentTaskView({ handleOf: () => as }).read({ task_id: "tsk_viewed", unit: { handle: as } });
      expect(record).toMatchObject({ task_id: "tsk_viewed", requester_sub: "usr_finance", status: "pending", steps: [], acts: [], costs: [] });
      await expect(as.query("SELECT plan FROM agents.agent_tasks WHERE task_id = 'tsk_viewed'")).rejects.toThrow(/permission denied/);
      await expect(as.query("SELECT 1 FROM agents.transcript")).rejects.toThrow(/permission denied/);
    } finally {
      await db.raw(`DROP OWNED BY ${viewer}`);
      await db.raw(`DROP ROLE ${viewer}`);
    }
  });
});
