/**
 * as-vuf.5, `DATA-20a`: an erasure reaches everything derived, on a
 * throwaway `learn` domain run through the pipeline with in-memory ports. Its
 * firms are a source type; notes are derived from a firm, a digest from two
 * notes (so its flattened lineage holds the firm), a letter is a generated
 * document governed by the firm, and an agent task's transcript rows carry
 * the firm, the whole firm type or another firm as lineage. Units commit or
 * roll back as the memory handles record, and every table here applies its
 * deletes only on a committed unit. The rendered SQL the PostgreSQL side
 * applies is read here too; `live/derived-erasure.test.ts` runs it.
 *
 * - erase_firm deletes the firm, and the pipeline chains erase_derived after it: the notes,
 *   the digest, the letter (its object's deletion staged), their search
 *   entries, the transcript rows reached and the lineage rows go; the other
 *   firm's note and transcript row stay;
 * - erase_derived runs on job and cli alone, and is offered nowhere else;
 * - a remover answering zero throws, logs `derived_erasure_failed`, and the
 *   erasure fails with the firm kept; a failed commit of the erasure path
 *   after erase_derived committed is completed by a repeat, which succeeds;
 * - with the embedder down, search answers by keyword alone, finding the
 *   derived records, and the erasure completes, leaving no card, entry or
 *   derived row of the firm;
 * - the lineage migration renders the erasure policies on the lineage table
 *   and every derived type's table, reading the settings the store's admission
 *   writes; the transcript tables' erasure roles alone delete.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  NotFound,
  Registry,
  createInvoker,
  createMemoryLineageStore,
  defineDerivedRecord,
  defineEraseDerived,
  defineGeneratedDocuments,
  defineSearch,
  recordLineage,
} from "../../capability/src/index.js";
import type {
  AuthzContext,
  Capability,
  DerivedTranscripts,
  Embedder,
  InvocationContext,
  InvocationMeta,
  LineageEntry,
  SearchItem,
  SearchPort,
  SearchProjectionPort,
  SearchRecord,
  UnitHandle,
} from "../../capability/src/index.js";
import { buildAuthzContext, captureLogger, createFakeObjectStore, createMemoryEffects, memoryRuntimePorts } from "../../capability/src/testing.js";
import type { MemoryUnitRecord } from "../../capability/src/testing.js";
import {
  AGENT_TASKS_TABLES,
  ERASED_DERIVED_SETTING,
  ERASED_SOURCES_SETTING,
  agentTasksTableGrants,
  createPgLineageStore,
  createPgTranscriptErasure,
  renderLineageMigration,
} from "../src/index.js";
import type { Queryable } from "../src/index.js";
import { checkMigrations } from "../../conformance/src/migrations.js";

const FIRM = "learn.firm";
const NOTE = "learn.note";
const DIGEST = "learn.digest";
const LETTER = "learn.letter";
const NOW = new Date("2026-11-03T12:00:00Z");

const unused = (): never => {
  throw new Error("not used by this suite");
};

/** A table whose deletes land when the deleting unit commits, and never after a rollback. */
function table<T>(units: readonly MemoryUnitRecord[]) {
  const rows = new Map<string, T>();
  const pending: { key: string; handle: unknown }[] = [];
  const settle = () => {
    for (const entry of [...pending]) {
      const ended = units.find((unit) => unit.handle === entry.handle)?.ended;
      if (ended === undefined) continue;
      if (ended === "commit") rows.delete(entry.key);
      pending.splice(pending.indexOf(entry), 1);
    }
  };
  return {
    rows,
    keys: () => {
      settle();
      return [...rows.keys()].sort();
    },
    /** Deletes `keys` on `handle`'s unit; answers how many it held. */
    remove: (keys: readonly string[], handle: unknown) => {
      let removed = 0;
      for (const key of keys) {
        if (!rows.has(key) || pending.some((entry) => entry.key === key && entry.handle === handle)) continue;
        pending.push({ key, handle });
        removed += 1;
      }
      return removed;
    },
  };
}

function world(options: { failRemover?: () => boolean; failOuterCommit?: () => boolean; embedder?: Embedder } = {}) {
  const { ports, memory } = memoryRuntimePorts({ app: "learn", build_stamp: "9f2c8d1a4b7e0c3f6a9d2b5e8c1f4a7d0b3e6c92.4b8e12c0d3f9.7a1de99c04b2", now: () => NOW });
  const logger = captureLogger();
  const effects = createMemoryEffects();
  const units = memory.units;
  const stage = ports.outbox.stage;
  ports.logger = logger;
  ports.effects = effects;
  ports.limiter = { take: async () => ({ allowed: true }) };
  ports.outbox = {
    stage: async (args) => {
      // The erasure path's own success row: its commit fails after erase_derived's committed.
      if (options.failOuterCommit?.() === true && args.envelope.action === "learn.erase_firm" && args.envelope.result === "success") {
        throw new Error("outbox unavailable");
      }
      await stage(args);
    },
  };

  const firms = table<true>(units);
  const notes = table<string>(units);
  const digests = table<string>(units);
  const files = table<{ object_key: string }>(units);
  const entries = table<string>(units);
  const transcripts = table<readonly LineageEntry[]>(units);
  const lineage = createMemoryLineageStore();
  const handleOf = (ctx: { db: unknown }) => ctx.db;

  const registry = new Registry();
  const removerOf = (rows: ReturnType<typeof table<string>>) => async (ids: readonly string[], ctx: InvocationContext) =>
    options.failRemover?.() === true ? 0 : rows.remove(ids, handleOf(ctx));
  const searched = <Row extends { id: string }>(read_scope: string) => ({
    read_scope,
    row_id: (row: Row) => row.id,
    updated_at: () => NOW,
    card: (row: Row) => ({ title: "Learned", card_text: row.id }),
    deep_link: (row: Row) => `/learn/${row.id}`,
  });
  const note = defineDerivedRecord<{ id: string }>(registry, { domain: "learn", resource_type: NOTE, data_class: "internal", remover: removerOf(notes), search: searched("learn:read") });
  const digest = defineDerivedRecord<{ id: string }>(registry, { domain: "learn", resource_type: DIGEST, data_class: "internal", remover: removerOf(digests), search: searched("learn:read") });
  const objects = createFakeObjectStore();
  const letters = defineGeneratedDocuments(registry, {
    domain: "learn",
    resource_type: LETTER,
    data_class: "internal",
    files: {
      writeGenerated: unused,
      erase: async (tx, { id }) => {
        const row = files.rows.get(id);
        const erased = files.remove([id], tx.handle);
        return { erased, object_keys: erased === 1 && row !== undefined ? [row.object_key] : [] };
      },
    },
    store: objects,
    logger,
    lineage,
    object_deletion: (key) => ({ provider: "objects", target: "delete_object", idempotency_key: `del:${key}` }),
  });
  if (note.search === undefined || digest.search === undefined) throw new Error("the derived types declare their search");
  // The keyword leg over the search entries as their committed units leave them; the vector leg ranks nothing here.
  const keywordSearch: SearchPort["search"] = async (_tx, input) => {
    const items: SearchItem[] = entries
      .keys()
      .filter((key) => entries.rows.get(key)?.includes(input.text) === true)
      .map((key) => {
        const [resource_type = "", row_id = ""] = key.split(":");
        const card_text = entries.rows.get(key) ?? "";
        return { resource_type, row_id, title: "Learned", card_text, render_data: {}, deep_link: `/learn/${row_id}`, data_class: "internal", match_reason: "keyword" };
      });
    return { items, page: 1, page_size: input.page_size ?? 10, more: false };
  };
  const keyword = { name: "keyword", reasons: ["keyword"], rank: () => undefined } as const;
  const embedder = options.embedder;
  const search = defineSearch({
    resource_types: [note.search, digest.search],
    search: {
      legs:
        embedder === undefined
          ? [keyword]
          : [keyword, { name: "vector", reasons: ["meaning"], embedding: { model_id: embedder.model_id, width: embedder.width }, rank: () => undefined }],
      search: keywordSearch,
    },
    ...(embedder === undefined ? {} : { embedder, spend_cap: { currency: "USD", per_principal_per_day: 500 } }),
    registry,
  });

  const projection: SearchProjectionPort = {
    project: unused,
    markDeleted: unused,
    remove: async (tx: UnitHandle, record: SearchRecord) => entries.remove([`${record.resource_type}:${record.row_id}`], tx.handle),
  };
  const transcriptStore: DerivedTranscripts = {
    async removeDerivedFrom({ sources, unit }) {
      const reached = new Set(sources.map((source) => JSON.stringify([source.resource_type, source.id])));
      const ids = [...transcripts.rows].filter(([, held]) => held.some((source) => reached.has(JSON.stringify([source.resource_type, source.id])))).map(([id]) => id);
      return transcripts.remove(ids, unit.handle);
    },
  };
  const eraseDerived = defineEraseDerived(registry, {
    domain: "learn",
    required_scope: "learn:derived.erase",
    store: lineage,
    search: projection,
    transcripts: transcriptStore,
    logger,
    reattest_by: "2027-10-01",
  });
  registry.define({
    name: "erase_firm",
    title: "Erase a firm",
    summary: "Erase a firm and everything made from it.",
    required_scope: "learn:firm.erase",
    side_effects: ["destructive"],
    data_class: "internal",
    resource_type: FIRM,
    resource_id_path: "firm_id",
    surfaces: ["rest", "cli"],
    rest: { method: "POST", path: "/v1/firms/{firm_id}/erase" },
    concurrency: { none: true, reason: "an erasure removes the record whatever version it holds" },
    reversal: { none: true, reason: "an erasure keeps nothing to restore from" },
    failure_states: [{ code: "not_found", status: 404, when: "no firm carries that id" }],
    input: z.strictObject({ firm_id: z.string().max(40) }),
    output: z.object({ erased: z.string() }),
    handler: async (input: unknown, ctx: InvocationContext) => {
      const { firm_id } = input as { firm_id: string };
      if (firms.remove([firm_id], ctx.db) === 0 && !firms.rows.has(firm_id)) throw new NotFound(FIRM, firm_id);
      return { erased: firm_id };
    },
  } as unknown as Capability);

  /** Seeds the records, their lineage, search entries and transcript rows, as the writes would leave them. */
  const seed = async () => {
    const unit: UnitHandle = { handle: { seed: true } };
    for (const id of ["frm_1", "frm_2"]) firms.rows.set(id, true);
    const derived = async (type: typeof note.type, id: string, sources: LineageEntry[]) =>
      recordLineage({ registry, store: lineage, derived: type, record_id: id, lineage: sources, unit });
    for (const [id, firm] of [["nte_1", "frm_1"], ["nte_2", "frm_1"], ["nte_3", "frm_2"]] as const) {
      notes.rows.set(id, id);
      entries.rows.set(`${NOTE}:${id}`, `Acme note ${id}`);
      await derived(note.type, id, [{ resource_type: FIRM, id: firm }]);
    }
    // Made from two derived records alone: the firm reaches it through their flattened lineage.
    digests.rows.set("dig_1", "dig_1");
    entries.rows.set(`${DIGEST}:dig_1`, "Acme digest dig_1");
    await derived(digest.type, "dig_1", [
      { resource_type: NOTE, id: "nte_1" },
      { resource_type: NOTE, id: "nte_2" },
    ]);
    files.rows.set("fil_1", { object_key: "learn/object1" });
    await derived(letters.type, "fil_1", [{ resource_type: FIRM, id: "frm_1" }]);
    transcripts.rows.set("trn_named", [{ resource_type: FIRM, id: "frm_1" }]);
    transcripts.rows.set("trn_whole_type", [{ resource_type: FIRM, id: "*" }]);
    transcripts.rows.set("trn_note", [{ resource_type: NOTE, id: "nte_2" }]);
    transcripts.rows.set("trn_other", [{ resource_type: FIRM, id: "frm_2" }]);
  };

  const invoker = createInvoker(ports, { registry });
  const caller = (scopes: string[]): AuthzContext =>
    buildAuthzContext({
      principal: { sub: "usr_alice", type: "user" },
      acting_for: { sub: "usr_alice", type: "user" },
      roles: [],
      scopes,
      claims: "fresh",
      token: { jti: "tok_erase", iss: "issuer", aud: "audience", exp: 4102444800 },
    });
  const meta = (surface: InvocationMeta["surface"]): InvocationMeta => ({ correlation_id: "cor_erase", request_id: "req_erase", surface });
  const eraseFirm = (firm_id: string) => {
    const cap = registry.get("erase_firm");
    if (cap === undefined) throw new Error("no erase_firm");
    return invoker(cap, { firm_id }, caller(["learn:firm.erase", "learn:derived.erase"]), meta("rest"));
  };
  const searchFor = async (text: string) => {
    const out = await invoker(search, { text }, caller(["learn:read"]), meta("rest"));
    return { vector_leg: out.vector_leg, cards: out.items.map((card) => `${card.resource_type}:${card.row_id}`).sort() };
  };
  return { registry, ports, logger, effects, units, rows: memory.rows, lineage, firms, notes, digests, files, entries, transcripts, eraseDerived, seed, eraseFirm, searchFor, invoker, caller, meta };
}

describe("the pipeline chains erase_derived after an erasure path, and it removes everything derived (DATA-20a)", () => {
  it("removes the notes, the second-order digest, the letter, their search entries, the transcript rows reached and the lineage", async () => {
    const w = world();
    await w.seed();
    await expect(w.eraseFirm("frm_1")).resolves.toEqual({ erased: "frm_1" });
    expect(w.firms.keys()).toEqual(["frm_2"]);
    expect(w.notes.keys()).toEqual(["nte_3"]);
    expect(w.digests.keys()).toEqual([]);
    expect(w.files.keys()).toEqual([]);
    expect(w.entries.keys()).toEqual([`${NOTE}:nte_3`]);
    expect(w.transcripts.keys()).toEqual(["trn_other"]);
    expect(w.lineage.rows("learn").map((row) => row.record_id)).toEqual(["nte_3"]);
    // DATA-14, DATA-23: the object goes after the unit that removed its row commits.
    expect(w.effects.staged).toEqual([{ provider: "objects", target: "delete_object", idempotency_key: "del:learn/object1" }]);
    // erase_derived's unit committed before the erasure path's.
    const [outer, inner] = w.units.filter((unit) => unit.domain === "learn");
    expect([outer?.ended, inner?.ended]).toEqual(["commit", "commit"]);
    expect(w.rows.filter((row) => row.result === "success").map((row) => row.action)).toEqual(["learn.erase_derived", "learn.erase_firm"]);
  });

  it("runs on job and cli alone: offered on no other surface", async () => {
    const w = world();
    expect([...w.eraseDerived.surfaces].sort()).toEqual(["cli", "job"]);
    for (const surface of ["rest", "mcp", "ui"] as const) {
      await expect(w.invoker(w.eraseDerived, { erased: [{ resource_type: FIRM, id: "frm_1" }] }, w.caller(["learn:derived.erase"]), w.meta(surface))).rejects.toThrow();
    }
    await expect(w.invoker(w.eraseDerived, { erased: [{ resource_type: FIRM, id: "frm_9" }] }, w.caller(["learn:derived.erase"]), w.meta("cli"))).resolves.toEqual({
      removed: [],
      search_entries: 0,
      transcript_rows: 0,
    });
  });

  it("fails the erasure with the firm and every derived record kept when a remover answers zero, and logs it", async () => {
    const w = world({ failRemover: () => true });
    await w.seed();
    await expect(w.eraseFirm("frm_1")).rejects.toMatchObject({ code: "internal_error" });
    expect(w.firms.keys()).toEqual(["frm_1", "frm_2"]);
    expect(w.notes.keys()).toEqual(["nte_1", "nte_2", "nte_3"]);
    expect(w.files.keys()).toEqual(["fil_1"]);
    expect(w.transcripts.keys()).toHaveLength(4);
    expect(w.effects.staged).toEqual([]);
    expect(w.logger.events("derived_erasure_failed")).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ capability: "erase_derived", domain: "learn", correlation_id: "cor_erase" }) }),
    ]);
  });

  it("completes, on a repeat, an erasure whose own commit failed after erase_derived committed", async () => {
    let failCommit = true;
    const w = world({ failOuterCommit: () => failCommit });
    await w.seed();
    await expect(w.eraseFirm("frm_1")).rejects.toThrow();
    // The derived records are gone; the firm is not, and the call did not report success.
    expect(w.firms.keys()).toEqual(["frm_1", "frm_2"]);
    expect(w.notes.keys()).toEqual(["nte_3"]);
    expect(w.digests.keys()).toEqual([]);
    failCommit = false;
    await expect(w.eraseFirm("frm_1")).resolves.toEqual({ erased: "frm_1" });
    expect(w.firms.keys()).toEqual(["frm_2"]);
    expect(w.transcripts.keys()).toEqual(["trn_other"]);
  });
});

describe("with the embedder down, search and the erasure still work (DATA-20a, CAP-20)", () => {
  const down: Embedder = {
    model_id: "test-embedder",
    width: 4,
    embed: async () => {
      throw new Error("the embedder is down");
    },
  };

  it("finds the derived records by keyword, then completes the erasure, leaving no card and no derived row of the firm", async () => {
    const w = world({ embedder: down });
    await w.seed();
    expect(await w.searchFor("Acme")).toEqual({
      vector_leg: "embedder_unavailable",
      cards: [`${DIGEST}:dig_1`, `${NOTE}:nte_1`, `${NOTE}:nte_2`, `${NOTE}:nte_3`],
    });
    await expect(w.eraseFirm("frm_1")).resolves.toEqual({ erased: "frm_1" });
    expect(await w.searchFor("Acme")).toEqual({ vector_leg: "embedder_unavailable", cards: [`${NOTE}:nte_3`] });
    expect(w.notes.keys()).toEqual(["nte_3"]);
    expect(w.digests.keys()).toEqual([]);
    expect(w.files.keys()).toEqual([]);
    expect(w.entries.keys()).toEqual([`${NOTE}:nte_3`]);
    expect(w.transcripts.keys()).toEqual(["trn_other"]);
    expect(w.lineage.rows("learn").map((row) => row.record_id)).toEqual(["nte_3"]);
  });
});

describe("the PostgreSQL side of the derived erasure (DATA-20a)", () => {
  const sql = renderLineageMigration("learn", {
    derived: [
      { resource_type: NOTE, table: "learn.notes" },
      { resource_type: LETTER, table: "learn.files" },
    ],
  });

  it("renders erasure policies on the lineage table and each derived table, reading the settings and never the bypass", () => {
    expect(sql).toContain("CREATE POLICY lineage_of_erased_read ON learn.lineage FOR SELECT");
    expect(sql).toContain("CREATE POLICY lineage_of_erased_removed ON learn.lineage FOR DELETE");
    expect(sql).toContain("CREATE POLICY erased_read_note ON learn.notes FOR SELECT");
    expect(sql).toContain("CREATE POLICY erased_removed_note ON learn.notes FOR DELETE");
    expect(sql).toContain("CREATE POLICY erased_read_letter ON learn.files FOR SELECT");
    expect(sql).toContain("jsonb_build_object('t', 'learn.letter', 'i', id::text)");
    expect(sql).toContain(`current_setting('${ERASED_SOURCES_SETTING}', true)`);
    expect(sql).toContain(`current_setting('${ERASED_DERIVED_SETTING}', true)`);
    const erasure = sql.slice(sql.indexOf("CREATE POLICY lineage_of_erased_read"));
    expect(erasure).not.toContain("visibility_bypass");
    expect(erasure).not.toMatch(/FOR (INSERT|UPDATE|ALL)/);
    expect(sql).not.toMatch(/__[A-Z_]+__/);
    expect(checkMigrations([{ file: "0001_lineage.sql", sql }]).findings.filter((finding) => /policy/i.test(finding.message))).toEqual([]);
  });

  it("writes the admission as two transaction-local settings on the erasure's unit", async () => {
    const sent: { text: string; values: readonly unknown[] }[] = [];
    const db: Queryable = { query: async (text: string, values?: readonly unknown[]) => (sent.push({ text, values: values ?? [] }), { rows: [], rowCount: 0 }) } as unknown as Queryable;
    const store = createPgLineageStore({ handleOf: () => db });
    await store.admit({ domain: "learn", sources: [{ resource_type: FIRM, id: "frm_1" }], records: [{ resource_type: NOTE, id: "nte_1" }], unit: { handle: {} } });
    expect(sent).toEqual([
      {
        text: "SELECT set_config($1, $2, true), set_config($3, $4, true)",
        values: [ERASED_SOURCES_SETTING, '[{"t":"learn.firm","i":"frm_1"}]', ERASED_DERIVED_SETTING, '[{"t":"learn.note","i":"nte_1"}]'],
      },
    ]);
  });

  it("deletes transcript rows by the source index in one statement, and gives each erasure role delete there alone", async () => {
    const sent: string[] = [];
    const db = { query: async (text: string) => (sent.push(text), { rows: [{ deleted: 2 }], rowCount: 1 }) } as unknown as Queryable;
    const erasure = createPgTranscriptErasure({ handleOf: () => db });
    expect(await erasure.removeDerivedFrom({ sources: [{ resource_type: FIRM, id: "frm_1" }], unit: { handle: {} } })).toBe(2);
    expect(await erasure.removeDerivedFrom({ sources: [], unit: { handle: {} } })).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/FROM agents\.transcript_lineage l\s+WHERE \(l\.source_type, l\.source_id\) IN/);
    expect(sent[0]).toMatch(/DELETE FROM agents\.transcript t USING reached r/);
    const grants = agentTasksTableGrants({ worker: "app_worker", triggers: ["app_runtime"], erasure: ["learn_runtime", "notes_runtime"] }, AGENT_TASKS_TABLES);
    for (const role of ["learn_runtime", "notes_runtime"]) {
      expect(grants.filter((grant) => grant.endsWith(` TO ${role}`) && grant.includes("DELETE"))).toEqual([
        `GRANT SELECT, DELETE ON TABLE agents.transcript TO ${role}`,
        `GRANT SELECT, DELETE ON TABLE agents.transcript_lineage TO ${role}`,
      ]);
    }
    expect(grants.filter((grant) => grant.includes("DELETE") && grant.endsWith(" TO app_worker"))).toEqual([]);
    expect(() => agentTasksTableGrants({ worker: "app_worker", triggers: [], erasure: ["app_worker"] })).toThrow(/distinct from the agent-task worker/);
  });
});
