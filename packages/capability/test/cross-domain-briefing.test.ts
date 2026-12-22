/**
 * The cross-domain-briefing example without a server: its committed search
 * migration and role split are what runtime-pg renders, its registry is one
 * search over three domains' declarations, each write hands its record to
 * `project` on its own unit, and its seed is invented. The journeys run on a
 * real server in `test/live/cross-domain-briefing.test.ts`.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RateLimited, createInvoker, recordSearchWrite, scriptedLargeModel, scriptedSmallModel } from "../src/index.js";
import type { EmbeddingFillPort, JobDeps, SearchPort, SearchProjection, SearchProjectionPort, SearchRecord, UnitHandle } from "../src/index.js";
import { createTestEmbedder } from "../src/testing.js";
import { createBriefing } from "../src/examples/cross-domain-briefing/app.js";
import { BOOK_RELATIONS, BOOK_RELATIONSHIPS, DRAFT, DRAFT_RELATIONS, createRelationStore } from "../src/examples/cross-domain-briefing/authz/visibility.js";
import { BRIEFING_SPEND_CAP } from "../src/examples/cross-domain-briefing/capabilities/briefings/briefing.js";
import { FILL_SPEND_CAP, SEARCHABLE, SEARCH_RATE_LIMIT, SEARCH_SPEND_CAP } from "../src/examples/cross-domain-briefing/capabilities/search/search.js";
import { FILL_EMBEDDINGS, runFillEmbeddings } from "../src/examples/cross-domain-briefing/jobs/fill-embeddings.js";
import {
  ERASED_RESPONSE_WINDOW_SECONDS,
  PRUNE_IDEMPOTENCY,
  PRUNE_IDEMPOTENCY_LAG_SECONDS,
  runPruneIdempotency,
} from "../src/examples/cross-domain-briefing/jobs/prune-idempotency.js";
import { ROLES, roleFor } from "../src/examples/cross-domain-briefing/db/roles.js";
import { enquiryStore } from "../src/examples/cross-domain-briefing/db/investors/enquiries.js";
import { firmStore } from "../src/examples/cross-domain-briefing/db/investors/firms.js";
import { siteStore } from "../src/examples/cross-domain-briefing/db/clinical/sites.js";
import { SCOPES } from "../src/examples/cross-domain-briefing/scopes.js";
import { SEED, SEED_USERS } from "../src/examples/cross-domain-briefing/seed.js";
import { controlTableGrants, renderSearchMigration, searchTableGrants, splitOnSemicolons } from "../../runtime-pg/src/index.js";
import { meta, silentLogger, testContext, testPorts } from "./helpers.js";

const root = fileURLToPath(new URL("../src/examples/cross-domain-briefing/", import.meta.url));
const roles = readFileSync(`${root}role-split.sql`, "utf8");
const statements = splitOnSemicolons(roles);
const DOMAIN_ROLES = [ROLES.investors, ROLES.contacts, ROLES.clinical];

interface Projected {
  call: "project" | "markDeleted" | "remove";
  tx: UnitHandle;
  record: SearchProjection | SearchRecord;
}

/** The two search ports, recording what the app hands them. */
function fakes(fail = false): { projection: SearchProjectionPort; search: SearchPort; projected: Projected[] } {
  const projected: Projected[] = [];
  const take = (call: Projected["call"]) => async (tx: UnitHandle, record: SearchProjection | SearchRecord) => {
    if (fail) throw new Error("the search entry could not be written");
    projected.push({ call, tx, record });
    recordSearchWrite(tx);
    return 1;
  };
  return {
    projected,
    projection: { project: async (tx, entry) => void (await take("project")(tx, entry)), markDeleted: take("markDeleted"), remove: take("remove") },
    search: {
      legs: [{ name: "keyword", reasons: ["keyword", "trigram"], rank: () => undefined }],
      search: async (_tx, input) => ({ items: [], page: input.page ?? 1, page_size: input.page_size ?? 10, more: false }),
    },
  };
}

describe("the committed search domain", () => {
  it("commits the search migration exactly as renderSearchMigration renders it, after the domains' own (DATA-03)", () => {
    const files = readdirSync(`${root}migrations`).sort();
    expect(files).toEqual(["0000_initial.sql", "0001_search.sql", "0002_filters_and_links.sql", "0003_playbooks.sql", "0004_briefings.sql", "0005_sender_email_normalised.sql"]);
    expect(readFileSync(`${root}migrations/0001_search.sql`, "utf8")).toBe(renderSearchMigration({ embeddingWidth: 1536 }));
  });

  it("carries the search grants exactly as searchTableGrants renders them for the declared types and relations (DATA-05a)", () => {
    const rendered = searchTableGrants({
      search: ROLES.search,
      domains: DOMAIN_ROLES.map((role) => ({
        role,
        resource_types: SEARCHABLE.map((type) => type.resource_type).filter((type) => roleFor({ domain: type.split(".")[0] ?? "", read_only: false }) === role),
      })),
      relationships: BOOK_RELATIONSHIPS,
      // The app can bind an embedder, so its split carries the embedding fill's grant.
      embeddings: {},
      // The owner takes a vector index switch, which names pgvector's names in the extension's schema.
      owner: ROLES.owner,
    });
    expect(rendered).toContain(`GRANT UPDATE (embedding, model_id) ON TABLE search.search_entries TO ${ROLES.search}`);
    expect(rendered.length).toBeGreaterThan(20);
    for (const statement of rendered) expect(statements, statement).toContain(statement);
    // Nothing else reaches the search schema but its own read-only role, nothing else gives the search role a domain,
    // and the migration owner is granted nothing but what the search grants render for it.
    const reader = [
      `GRANT USAGE ON SCHEMA search TO ${ROLES.searchReader}`,
      `GRANT SELECT ON TABLE search.resource_types TO ${ROLES.searchReader}`,
      `GRANT SELECT ON TABLE search.search_entries TO ${ROLES.searchReader}`,
      `GRANT SELECT ON TABLE search.shared_keys TO ${ROLES.searchReader}`,
    ];
    const controlTable = (statement: string): boolean => /\bruntime\./.test(statement) || / SCHEMA runtime /.test(statement);
    expect(
      statements
        .filter(
          (statement) =>
            /^(GRANT|INSERT|DELETE)\b/.test(statement) &&
            (/\bsearch\b|_search_runtime$/.test(statement) || statement.endsWith(` TO ${ROLES.owner}`)) &&
            !controlTable(statement),
        )
        .sort(),
    ).toEqual(
      [...rendered, ...reader].sort(),
    );
  });

  it("gives the search runtime role the relationship columns of contacts and no other table of a domain", () => {
    const held = statements.filter(
      (statement) => statement.startsWith("GRANT") && statement.endsWith(` TO ${ROLES.search}`) && !/\bsearch\./.test(statement) && !/\bruntime\b/.test(statement),
    );
    expect(held.sort()).toEqual([
      "GRANT SELECT (book_id, user_sub) ON TABLE contacts.book_members TO briefing_search_runtime",
      "GRANT SELECT (id, owner_sub) ON TABLE contacts.books TO briefing_search_runtime",
      "GRANT USAGE ON SCHEMA contacts TO briefing_search_runtime",
      "GRANT USAGE ON SCHEMA public TO briefing_search_runtime",
      "GRANT USAGE ON SCHEMA search TO briefing_search_runtime",
    ]);
  });

  it("carries runtime-pg's control-table grants exactly as controlTableGrants renders them", () => {
    // The search runtime role is among the domains: the embedding fill is a write, whose unit stages its own audit row.
    const rendered = controlTableGrants({ invocation: ROLES.invocation, domains: [...DOMAIN_ROLES, ROLES.briefings, ROLES.search], drain: ROLES.drain, prune: ROLES.prune });
    expect(statements.filter((statement) => statement.startsWith("GRANT") && (/\bruntime\./.test(statement) || / SCHEMA runtime /.test(statement)))).toEqual(rendered);
  });

  it("holds only statements the runner can repeat, besides CREATE ROLE (DATA-05)", () => {
    for (const statement of statements) {
      expect(statement).toMatch(
        /^(CREATE ROLE \w+ NOLOGIN|ALTER (SCHEMA|TABLE|VIEW|FUNCTION) .+ OWNER TO briefing_migration_owner|REVOKE |GRANT |DELETE FROM search\.resource_types|INSERT INTO search\.resource_types .+ ON CONFLICT )/,
      );
    }
    for (const role of Object.values(ROLES)) expect(statements).toContain(`CREATE ROLE ${role} NOLOGIN`);
  });

  it("puts every contacts table under row-level security that reads the pipeline's settings (DATA-21)", () => {
    const initial = readFileSync(`${root}migrations/0000_initial.sql`, "utf8");
    for (const table of ["books", "book_members", "people"]) {
      expect(initial).toContain(`ALTER TABLE contacts.${table} ENABLE ROW LEVEL SECURITY`);
    }
    expect(initial.match(/CREATE POLICY/g)).toHaveLength(5);
    expect(initial.match(/current_setting\('app\.effective_sub', true\)/g)?.length).toBeGreaterThanOrEqual(5);
    expect(initial).not.toMatch(/USING \(\s*true\s*\)/i);
    // No domain names another's schema: the records meet in the search tables alone.
    expect(initial).not.toMatch(/REFERENCES (investors|clinical|search)\./);
  });

  it("gives the contacts runtime role no UPDATE: no code updates a contacts row (DATA-05a)", () => {
    // A member row is added with ON CONFLICT DO NOTHING, which needs no UPDATE.
    for (const table of ["books", "book_members", "people"]) {
      expect(statements.filter((statement) => statement.startsWith("GRANT") && statement.endsWith(` ON TABLE contacts.${table} TO ${ROLES.contacts}`))).toEqual([
        `GRANT SELECT, INSERT, DELETE ON TABLE contacts.${table} TO ${ROLES.contacts}`,
      ]);
    }
  });

  it("runs each unit as its domain's role, and search as the search runtime role", () => {
    expect(roleFor({ domain: "contacts", read_only: false })).toBe("briefing_contacts_runtime");
    expect(roleFor({ domain: "contacts", read_only: true })).toBe("briefing_contacts_reader");
    expect(roleFor({ domain: "search", read_only: true })).toBe("briefing_search_runtime");
    // The embedding fill writes as the same role, which holds two columns of an entry and no other write.
    expect(roleFor({ domain: "search", read_only: false })).toBe("briefing_search_runtime");
    expect(statements.filter((statement) => /\b(INSERT|UPDATE|DELETE)\b/.test(statement) && /\bsearch\./.test(statement) && statement.endsWith(` TO ${ROLES.search}`))).toEqual([
      "GRANT UPDATE (embedding, model_id) ON TABLE search.search_entries TO briefing_search_runtime",
    ]);
    expect(() => roleFor({ domain: "billing", read_only: true })).toThrow(/No database role/);
  });
});

describe("the registry", () => {
  it("defines one search over the three domains' declarations, in the search domain", () => {
    const { registry, capabilities } = createBriefing(fakes());
    expect(registry.search()?.name).toBe("search_records");
    expect(capabilities.searchRecords.resource_type).toBe("search.search_entry");
    expect(capabilities.searchRecords.side_effects).toEqual(["read"]);
    expect(capabilities.searchRecords.data_class).toBe("restricted");
    expect(capabilities.searchRecords.rest).toMatchObject({ method: "POST", path: "/v1/records/search" });
    const row = registry.serialize().find((entry) => entry.name === "search_records");
    // Sorted, as the snapshot is.
    expect(row?.search?.resource_types).toEqual([
      { resource_type: "clinical.site", read_scope: SCOPES.SITE_READ, data_class: "restricted", external_text: null, key_kinds: ["city", "country"], visibility: null },
      // The site's sponsor is a type of its own, which a prompt may carry.
      { resource_type: "clinical.sponsor", read_scope: SCOPES.SPONSOR_READ, data_class: "confidential", external_text: null, key_kinds: ["email_domain"], visibility: null },
      { resource_type: "contacts.person", read_scope: SCOPES.PERSON_READ, data_class: "confidential", external_text: null, key_kinds: ["city", "country", "email"], visibility: { resource: "contacts.book" } },
      // An enquiry is ingested external text: its cards leave wrapped in this tag.
      { resource_type: "investors.enquiry", read_scope: SCOPES.ENQUIRY_READ, data_class: "confidential", external_text: "email_body", key_kinds: ["email", "email_domain"], visibility: null },
      { resource_type: "investors.firm", read_scope: SCOPES.FIRM_READ, data_class: "confidential", external_text: null, key_kinds: ["city", "country", "email_domain"], visibility: null },
    ]);
  });

  it("names five domains, and gives the restricted type's read scope to nothing unrestricted (JWT-15a)", () => {
    const rows = createBriefing(fakes()).registry.serialize();
    expect([...new Set(rows.map((row) => row.resource_type.split(".")[0]))].sort()).toEqual(["briefings", "clinical", "contacts", "investors", "search"]);
    expect(rows.filter((row) => row.required_scope === SCOPES.SITE_READ).map((row) => [row.name, row.data_class])).toEqual([
      ["list_linked_sites", "restricted"],
      ["list_sites", "restricted"],
    ]);
    // Every capability on a record a book governs declares the book (CAP-19).
    expect(rows.filter((row) => row.resource_type.startsWith("contacts.")).map((row) => [row.name, (row.visibility as { resource?: string; none?: boolean } | null)?.resource ?? "opt-out"])).toEqual([
      ["add_book_member", "contacts.book"],
      ["erase_person", "contacts.book"],
      ["list_linked_people", "contacts.book"],
      ["list_people", "contacts.book"],
      ["open_book", "opt-out"],
      ["record_person", "contacts.book"],
      ["remove_book_member", "contacts.book"],
    ]);
    expect(rows.find((row) => row.name === "erase_person")?.surfaces).not.toContain("mcp");
  });
});

describe("search by meaning and the embedding fill", () => {
  const embedder = createTestEmbedder({ width: 8, spend_per_call: { currency: "USD", amount: 3 } });
  /** The app with an embedder bound: the vector leg of its model beside the keyword leg, and a fill port that records what it is asked. */
  function bound(owed: (limit: number) => number = () => 0) {
    const ports = fakes();
    const asked: { model_id: string; resource_types: readonly string[]; limit: number; after?: string }[] = [];
    const stored: number[] = [];
    const fill: EmbeddingFillPort = {
      pending: async (_tx, query) => {
        asked.push(query);
        return Array.from({ length: owed(query.limit) }, (_, index) => ({ id: String(index + 1), card_text: `Card ${index + 1}` }));
      },
      store: async (_tx, batch) => {
        stored.push(batch.entries.length);
        return batch.entries.length;
      },
    };
    const search: SearchPort = {
      ...ports.search,
      legs: [...ports.search.legs, { name: "vector", reasons: ["meaning"], embedding: { model_id: embedder.model_id, width: embedder.width }, rank: () => undefined }],
    };
    const briefing = createBriefing({ projection: ports.projection, search, embeddings: { embedder, fill } });
    const { ports: bag, rec } = testPorts({
      app: "briefing",
      visibilitySession: { begin: async () => undefined },
      relations: { isRelated: async () => false },
    });
    const deps: JobDeps = {
      registry: briefing.registry,
      invoke: createInvoker(bag, { registry: briefing.registry }),
      logger: silentLogger,
      newCorrelationId: () => "cor_job",
      newRequestId: () => "run_job",
    };
    const service = testContext({
      principal: { sub: "svc_briefing_embedding_fill", type: "service" },
      acting_for: { sub: "svc_briefing_embedding_fill", type: "service" },
      scopes: [SCOPES.EMBEDDING_FILL],
    });
    return { briefing, asked, stored, deps, service, rec, bag };
  }

  it("defines no fill, and a search that is a read, while no embedder is bound", () => {
    const { registry, capabilities } = createBriefing(fakes());
    expect(registry.get("fill_search_embeddings")).toBeUndefined();
    expect(capabilities.fillSearchEmbeddings).toBeUndefined();
    expect(capabilities.searchRecords.side_effects).toEqual(["read"]);
    expect(capabilities.searchRecords.spend_cap).toBeUndefined();
    expect(capabilities.searchRecords.rate_limit).toEqual({ per_principal: "600/minute" });
    expect(registry.serialize().some((row) => row.required_scope === SCOPES.EMBEDDING_FILL)).toBe(false);
  });

  it("with an embedder bound, makes search external under its spend cap and never inference", () => {
    const { briefing } = bound();
    const search = briefing.capabilities.searchRecords;
    expect(search.side_effects).toEqual(["read", "external"]);
    expect(search.spend_cap).toEqual(SEARCH_SPEND_CAP);
    expect(search.rate_limit).toEqual(SEARCH_RATE_LIMIT);
    expect(search.search?.ranking_legs.map((leg) => leg.name)).toEqual(["keyword", "vector"]);
    for (const row of briefing.registry.serialize()) expect(row.side_effects, row.name).not.toContain("inference");
  });

  it("answers a typing-ahead call without the embedder: no call, no spend, and the response says the vector leg was not asked", async () => {
    const { briefing, deps, rec } = bound();
    const search = briefing.capabilities.searchRecords;
    const analyst = testContext({ scopes: [...SEED_USERS.analyst.scopes] });
    const before = embedder.calls.length;
    for (const text of ["V", "Ve", "Verrowmere Cap"]) {
      const out = await deps.invoke(search, { text, typing_ahead: true }, analyst, meta);
      expect(out).toMatchObject({ items: [], more: false, vector_leg: "typing_ahead" });
    }
    expect(embedder.calls.length).toBe(before);
    expect(rec.spend).toEqual([]);
    expect(rec.rows.map((row) => row.extra?.["search.vector_leg"])).toEqual(["typing_ahead", "typing_ahead", "typing_ahead"]);
    // The same text as a search is embedded, at the provider's reported cost.
    expect((await deps.invoke(search, { text: "Verrowmere Cap" }, analyst, meta)).vector_leg).toBe("ran");
    expect(embedder.calls.slice(before)).toEqual([["Verrowmere Cap"]]);
    expect(rec.spend).toEqual([{ capability: "search_records", principalSub: analyst.principal.sub, bucket: analyst.principal.sub, owner: { budget_subject: analyst.principal.sub, workload: "chat" }, spend: { currency: "USD", amount: 3 } }]);
  });

  it("declares the fill as an operator capability: the job and cli surfaces, a scope no user holds, its own spend cap", () => {
    const { briefing } = bound();
    const fill = briefing.capabilities.fillSearchEmbeddings;
    expect(fill).toMatchObject({
      name: "fill_search_embeddings",
      required_scope: SCOPES.EMBEDDING_FILL,
      side_effects: ["write", "external"],
      resource_type: "search.search_entry",
      audit_action: "search.fill_search_embeddings",
      spend_cap: FILL_SPEND_CAP,
      rate_limit: { per_principal: "30/minute" },
    });
    expect([...(fill?.surfaces ?? [])].sort()).toEqual(["cli", "job"]);
    expect(fill?.rest).toBeUndefined();
    // Its class is the highest it embeds: a person or a firm is confidential, and the restricted site is not embedded.
    expect(fill?.data_class).toBe("confidential");
    for (const user of Object.values(SEED_USERS)) expect(user.scopes).not.toContain(SCOPES.EMBEDDING_FILL);
  });

  it("never hands the fill the clinical site: the type is restricted and its declaration records no decision", async () => {
    const { asked, deps, service, stored, rec } = bound(() => 2);
    expect(SEARCHABLE.filter((type) => type.data_class === "restricted").map((type) => [type.resource_type, type.embed_restricted])).toEqual([
      ["clinical.site", undefined],
    ]);
    const run = await runFillEmbeddings(service, deps);
    expect(run).toEqual({ batches: 1, embedded: 2, skipped: 0, more: false });
    expect(asked).toEqual([{ model_id: embedder.model_id, resource_types: ["investors.firm", "contacts.person", "investors.enquiry", "clinical.sponsor"], limit: FILL_EMBEDDINGS.batch }]);
    expect(stored).toEqual([2]);
    // One embedding call for the batch, its cost recorded against the fill and the job's own principal.
    expect(rec.spend).toEqual([{ capability: "fill_search_embeddings", principalSub: "svc_briefing_embedding_fill", bucket: "svc_briefing_embedding_fill", spend: { currency: "USD", amount: 3 } }]);
    expect(rec.units.map((unit) => [unit.domain, unit.read_only, unit.ended])).toEqual([["search", false, "commit"]]);
    expect(rec.rows.map((row) => [row.action, row.result])).toEqual([["search.fill_search_embeddings", "success"]]);
  });

  it("runs until nothing is owed, and at most its share of batches in one run", async () => {
    const full = bound((limit) => limit);
    const run = await runFillEmbeddings(full.service, full.deps);
    expect(run).toEqual({
      batches: FILL_EMBEDDINGS.batches_per_run,
      embedded: FILL_EMBEDDINGS.batches_per_run * FILL_EMBEDDINGS.batch,
      skipped: 0,
      more: true,
    });
    // Each batch after the first is handed the last id of the one before, so the run reads on past it.
    expect(full.asked.slice(0, 3).map((query) => query.after)).toEqual([undefined, String(FILL_EMBEDDINGS.batch), String(FILL_EMBEDDINGS.batch)]);
    let left = FILL_EMBEDDINGS.batch + 5;
    const draining = bound((limit) => {
      const take = Math.min(left, limit);
      left -= take;
      return take;
    });
    expect(await runFillEmbeddings(draining.service, draining.deps)).toEqual({ batches: 2, embedded: FILL_EMBEDDINGS.batch + 5, skipped: 0, more: false });
    // A caller without the fill's scope is refused before anything is read.
    const user = bound(() => 1);
    await expect(runFillEmbeddings(testContext({ scopes: SEED_USERS.steward.scopes }), user.deps)).rejects.toMatchObject({ code: "forbidden" });
    expect(user.asked).toEqual([]);
    // A refusal by the fill's own limit ends the run as a deferral, with what is owed left owed (ARCH-22c).
    const limited = bound(() => 1);
    limited.bag.limiter = { take: async () => ({ allowed: false, retry_after_seconds: 7 }) };
    const deferred = { ...limited.deps, invoke: createInvoker(limited.bag, { registry: limited.briefing.registry }) };
    await expect(runFillEmbeddings(limited.service, deferred)).rejects.toBeInstanceOf(RateLimited);
    expect(limited.asked).toEqual([]);
  });

  it("holds the job's timing relations (ARCH-22b, ARCH-22d)", () => {
    const job = FILL_EMBEDDINGS;
    // One run stays inside the fill's own limit, so it never refuses itself.
    expect(job.batches_per_run).toBeLessThanOrEqual(job.limit_per_minute);
    // Two runs never share one window of that limit: the closest two runs come is the period less the jitter.
    expect(job.period_seconds - job.jitter_seconds).toBeGreaterThanOrEqual(job.limit_window_seconds + job.margin_seconds);
    expect(job.margin_seconds).toBeGreaterThanOrEqual(job.jitter_seconds);
    // One embedding call's wait fits the margin, so a run's last wait is over before the next run's window opens.
    expect(job.embed_wait_seconds).toBeLessThanOrEqual(job.margin_seconds);
    expect(job.embed_wait_seconds).toBeLessThan(job.period_seconds - job.jitter_seconds - job.limit_window_seconds);
    // The declared limit is the one the capability carries, and the batch the one it reads.
    const fill = bound().briefing.capabilities.fillSearchEmbeddings;
    expect(fill?.rate_limit).toEqual({ per_principal: `${job.limit_per_minute}/minute` });
    expect(job.limit_window_seconds).toBe(60);
    expect(fill?.name).toBe(job.capability);
  });
});

describe("the idempotency prune job and the window an erased record's stored response lasts (DATA-20)", () => {
  it("prunes at the retention the job declares and reports the rows removed", async () => {
    const asked: { retention_seconds: number }[] = [];
    const run = await runPruneIdempotency({
      prune: async (config) => {
        asked.push(config);
        return 3;
      },
    });
    expect(run).toEqual({ pruned: 3 });
    expect(asked).toEqual([{ retention_seconds: PRUNE_IDEMPOTENCY.retention_seconds }]);
  });

  it("holds the job's timing relations (ARCH-22a, ARCH-22d)", () => {
    const job = PRUNE_IDEMPOTENCY;
    // API-13a's floor: a response is kept at least 24 hours.
    expect(job.retention_seconds).toBeGreaterThanOrEqual(24 * 60 * 60);
    // The lag covers the period, the jitter and one missed run, which is one more period.
    expect(PRUNE_IDEMPOTENCY_LAG_SECONDS).toBeGreaterThanOrEqual(job.period_seconds + job.jitter_seconds + job.period_seconds);
    // What is left over is room for the run itself.
    expect(PRUNE_IDEMPOTENCY_LAG_SECONDS - 2 * job.period_seconds - job.jitter_seconds).toBe(job.margin_seconds);
    expect(job.margin_seconds).toBeGreaterThan(0);
    expect(job.jitter_seconds).toBeLessThan(job.period_seconds);
    // The stated window is the configured retention plus that lag, and no longer.
    expect(ERASED_RESPONSE_WINDOW_SECONDS).toBe(job.retention_seconds + PRUNE_IDEMPOTENCY_LAG_SECONDS);
    expect(ERASED_RESPONSE_WINDOW_SECONDS).toBe(26 * 60 * 60 + 10 * 60);
  });
});

describe("the briefing types and their playbooks", () => {
  const { registry, playbooks, capabilities } = createBriefing(fakes());

  it("declares a closed list of briefing types, each with the playbook that names its key kinds, domains and section budgets", () => {
    expect(playbooks.briefing_types).toEqual(["investor_enquiry", "first_contact"]);
    expect(playbooks.serialize()).toEqual([
      {
        briefing_type: "investor_enquiry",
        starts_from: ["city", "country", "email", "email_domain"],
        domains: ["clinical", "contacts", "investors"],
        section_budgets: { clinical: 1600, contacts: 2400, investors: 2000 },
        // An enquiry is ingested text: its cards spend this, never the investors section.
        ingested_budget: 1200,
        floor: 1,
      },
      {
        briefing_type: "first_contact",
        starts_from: ["city", "country", "email_domain"],
        domains: ["contacts", "investors"],
        section_budgets: { contacts: 3000, investors: 3000 },
        ingested_budget: 600,
        floor: 1,
      },
    ]);
    expect(playbooks.attribute_kinds).toEqual(["city", "country"]);
  });

  it("derives each playbook's calls from the registry: every list by a key kind it starts from, and every link capability, in its domains", () => {
    const calls = (type: string) => playbooks.calls(type).map((call) => `${call.capability}(${call.given.field})`);
    expect(calls("investor_enquiry")).toEqual([
      "list_enquiries(email)",
      "list_firms(city)",
      "list_firms(country)",
      "list_firms(email_domain)",
      "list_firms_sharing_investor(firm_id)",
      "list_linked_people(person_id)",
      "list_linked_sites(site_id)",
      "list_people(city)",
      "list_people(country)",
      "list_people(email)",
      "list_people(email_domain)",
      "list_sites(city)",
      "list_sites(country)",
    ]);
    // No clinical domain and no address: the same registry, read by another declaration.
    expect(calls("first_contact")).toEqual([
      "list_firms(city)",
      "list_firms(country)",
      "list_firms(email_domain)",
      "list_firms_sharing_investor(firm_id)",
      "list_linked_people(person_id)",
      "list_people(city)",
      "list_people(country)",
      "list_people(email_domain)",
    ]);
    expect(playbooks.table().map((row) => [row.briefing_type, row.playbook?.briefing_type, row.calls.length])).toEqual([
      ["investor_enquiry", "investor_enquiry", 13],
      ["first_contact", "first_contact", 8],
    ]);
  });

  it("defines the pack capability as one read under its own scope, on mcp and rest, with no inference anywhere", () => {
    const pack = capabilities.assemblePack;
    expect(pack.name).toBe("assemble_pack");
    expect(pack.required_scope).toBe(SCOPES.PACK_READ);
    expect(pack.side_effects).toEqual(["read"]);
    expect(pack.resource_type).toBe("search.pack");
    expect(pack.audit_action).toBe("search.assemble_pack");
    // A pack may hold a clinical card, so it is restricted and nothing unrestricted shares its scope (JWT-15a).
    expect(pack.data_class).toBe("restricted");
    expect(registry.all().filter((cap) => cap.required_scope === SCOPES.PACK_READ).map((cap) => cap.name)).toEqual(["assemble_pack"]);
    expect([...pack.surfaces].sort()).toEqual(["cli", "job", "mcp", "rest"]);
    expect(pack.rest).toEqual({ method: "POST", path: "/v1/packs", success: 200 });
    expect(pack.summary).toContain("Text inside <email_body> tags was written outside the app.");
    expect(registry.all().some((cap) => cap.side_effects.includes("inference"))).toBe(false);
  });
});

describe("the briefings domain", () => {
  const budget = { hasRoom: async () => true };
  const unbound = createBriefing(fakes());
  const bound = createBriefing({ ...fakes(), writer: { small: scriptedSmallModel([]).port, large: scriptedLargeModel([]).port, budget } });
  const row = (briefing: typeof unbound, name: string) => briefing.registry.serialize().find((entry) => entry.name === name);
  const surfaces = (briefing: typeof unbound, name: string) => [...(briefing.registry.get(name)?.surfaces ?? [])].sort();

  it("stages and sends a draft with no model bound: stage_draft on mcp for a host's own text, send_draft where the user confirms and on no agent surface", () => {
    expect(unbound.capabilities.writeBriefing).toBeUndefined();
    expect(unbound.registry.get("write_briefing")).toBeUndefined();
    expect(row(unbound, "stage_draft")).toMatchObject({
      resource_type: "briefings.draft",
      required_scope: SCOPES.DRAFT_STAGE,
      side_effects: ["write"],
      data_class: "confidential",
      rest: { method: "POST", path: "/v1/drafts" },
    });
    expect(surfaces(unbound, "stage_draft")).toEqual(["cli", "job", "mcp", "rest"]);
    expect(row(unbound, "send_draft")).toMatchObject({
      resource_type: "briefings.draft",
      required_scope: SCOPES.DRAFT_SEND,
      // Sorted, as the snapshot is.
      side_effects: ["external", "write"],
      confirmed_by: "app",
      rest: { method: "POST", path: "/v1/drafts/{draft_id}/sends", success: 202 },
    });
    expect(surfaces(unbound, "send_draft")).toEqual(["rest", "ui"]);
    // A draft is the app's answer and no record: search holds no entry of it, so neither write owes one.
    expect(SEARCHABLE.map((type) => type.resource_type.split(".")[0])).not.toContain("briefings");
  });

  it("defines write_briefing where both model ports are bound: inference and external under a spend cap, its own scope, and absent from mcp", () => {
    const briefing = bound.capabilities.writeBriefing;
    expect(briefing?.name).toBe("write_briefing");
    expect(row(bound, "write_briefing")).toMatchObject({
      resource_type: "briefings.briefing",
      required_scope: SCOPES.BRIEFING_WRITE,
      side_effects: ["external", "inference", "read"],
      spend_cap: BRIEFING_SPEND_CAP,
      rest: { method: "POST", path: "/v1/briefings", success: 200 },
    });
    // It reaches what its playbooks reach, a clinical site among them, so nothing unrestricted shares its scope (JWT-15a).
    expect(briefing?.data_class).toBe("restricted");
    expect(bound.registry.all().filter((cap) => cap.required_scope === SCOPES.BRIEFING_WRITE).map((cap) => cap.name)).toEqual(["write_briefing"]);
    expect(surfaces(bound, "write_briefing")).not.toContain("mcp");
    expect(bound.registry.all().filter((cap) => cap.side_effects.includes("inference")).map((cap) => cap.name)).toEqual(["write_briefing"]);
    // What a host takes in its place.
    for (const name of ["assemble_pack", "stage_draft"]) expect(surfaces(bound, name)).toContain("mcp");
    expect(briefing?.summary).toContain("Text inside <model_draft>, <email_body> tags was written outside the app.");
  });

  it("declares a draft's visibility: send_draft by its owner relation, stage_draft and erase_drafts by an attested opt-out (CAP-19)", () => {
    expect(row(unbound, "send_draft")?.visibility).toEqual({ resource: "briefings.draft", relation: ["owner"], id: "draft_id" });
    expect(row(unbound, "stage_draft")?.visibility).toMatchObject({ none: true, reattest_by: "2027-10-01" });
    expect(row(unbound, "erase_drafts")?.visibility).toMatchObject({ none: true, reattest_by: "2027-10-01" });
  });

  it("defines the hard delete as a destructive capability under its own scope, on no surface a user or a host reaches (DATA-20)", () => {
    expect(row(unbound, "erase_drafts")).toMatchObject({
      resource_type: "briefings.draft",
      required_scope: SCOPES.DRAFT_ERASE,
      side_effects: ["destructive"],
      data_class: "confidential",
      rest: null,
    });
    expect(surfaces(unbound, "erase_drafts")).toEqual(["cli", "job"]);
    expect(unbound.registry.all().filter((cap) => cap.required_scope === SCOPES.DRAFT_ERASE).map((cap) => cap.name)).toEqual(["erase_drafts"]);
    expect(unbound.registry.get("erase_drafts")?.summary).toContain("is not recalled");
    expect(unbound.registry.get("erase_person")?.summary).toContain("every staged draft that cites the person");
    // The steward erases people, so holds it; no reader does.
    expect(SEED_USERS.steward.scopes).toContain(SCOPES.DRAFT_ERASE);
    expect([...SEED_USERS.analyst.scopes, ...SEED_USERS.associate.scopes]).not.toContain(SCOPES.DRAFT_ERASE);
  });

  it("names the recorded-sender rule and the type a refused extraction is answered as", () => {
    expect(bound.playbooks.recordedSender("contacts.person")).toBe("investor_enquiry");
    expect(bound.playbooks.recordedSender("investors.enquiry")).toBeUndefined();
    expect(bound.playbooks.refused_extraction).toBe("first_contact");
    // Only a site is withheld from a prompt: its sponsor is the clinical card a draft may cite.
    expect(bound.playbooks.restrictedTypes()).toEqual(["clinical.site"]);
  });

  it("gives the drafts table to the briefings roles alone, with no search grant, and puts it under row-level security (DATA-21)", () => {
    const briefings = readFileSync(`${root}migrations/0004_briefings.sql`, "utf8");
    expect(briefings).toContain("ALTER TABLE briefings.drafts ENABLE ROW LEVEL SECURITY");
    expect(briefings).not.toContain("FORCE ROW LEVEL SECURITY");
    // The owner's policy reads the pipeline's two settings; the erasure's two read what erase_drafts names, and admit a read and a removal alone.
    expect([...briefings.matchAll(/CREATE POLICY (\w+) ON briefings\.drafts( FOR \w+)?/g)].map((match) => `${match[1]}${match[2] ?? ""}`)).toEqual([
      "drafts_owner",
      "drafts_of_erased_read FOR SELECT",
      "drafts_of_erased_removed FOR DELETE",
    ]);
    expect(briefings.match(/current_setting\('app\.visibility_bypass', true\)/g)).toHaveLength(1);
    expect(statements).toContain("ALTER TABLE briefings.drafts OWNER TO briefing_migration_owner");
    expect(roleFor({ domain: "briefings", read_only: false })).toBe("briefing_briefings_runtime");
    expect(roleFor({ domain: "briefings", read_only: true })).toBe("briefing_briefings_reader");
    expect(statements.filter((statement) => /\bbriefings\./.test(statement) && statement.startsWith("GRANT"))).toEqual([
      "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE briefings.drafts TO briefing_briefings_runtime",
      "GRANT SELECT ON TABLE briefings.drafts TO briefing_briefings_reader",
    ]);
    expect(statements.filter((statement) => /_briefings_(runtime|reader)$/.test(statement) && /\bsearch\b/.test(statement))).toEqual([]);
  });
});

describe("the lists and the link capabilities", () => {
  const rows = createBriefing(fakes()).registry.serialize();
  const place = [
    { field: "city", key_kind: "city", required: false },
    { field: "country", key_kind: "country", required: false },
  ];
  const email_domain = { field: "email_domain", key_kind: "email_domain", required: false };
  const email = { field: "email", key_kind: "email", required: false };

  it("declares a place filter in each domain, an email-domain filter where a firm or a person carries one, and a person's address", () => {
    expect(rows.filter((row) => row.key_filters !== null).map((row) => [row.name, row.required_scope, row.key_filters])).toEqual([
      ["list_enquiries", SCOPES.ENQUIRY_READ, [email]],
      ["list_firms", SCOPES.FIRM_READ, [...place, email_domain]],
      ["list_people", SCOPES.PERSON_READ, [...place, email, email_domain]],
      ["list_sites", SCOPES.SITE_READ, place],
    ]);
  });

  it("marks one link capability in each domain, given a record of its own domain", () => {
    expect(rows.filter((row) => row.link !== null).map((row) => [row.name, row.required_scope, row.link])).toEqual([
      ["list_firms_sharing_investor", SCOPES.FIRM_READ, { given: "record", field: "firm_id", resource_type: "investors.firm" }],
      ["list_linked_people", SCOPES.PERSON_READ, { given: "record", field: "person_id", resource_type: "contacts.person" }],
      ["list_linked_sites", SCOPES.SITE_READ, { given: "record", field: "site_id", resource_type: "clinical.site" }],
    ]);
    for (const row of rows.filter((entry) => entry.link !== null)) {
      expect(row.resource_type, row.name).toBe(row.link?.given === "record" ? row.link.resource_type : undefined);
    }
  });

  it("answers, from the snapshot alone, every list and link capability that filters on a key kind", () => {
    const filtering = (kind: string) =>
      rows.flatMap((row) => (row.key_filters ?? []).filter((filter) => filter.key_kind === kind).map((filter) => `${row.name}.${filter.field}`));
    expect(filtering("city")).toEqual(["list_firms.city", "list_people.city", "list_sites.city"]);
    expect(filtering("email_domain")).toEqual(["list_firms.email_domain", "list_people.email_domain"]);
    expect(filtering("registry_id")).toEqual([]);
  });

  it("reads as a list does: each pages, each is a read, and each list of people is held to the caller's books (API-10, AUTHZ-06)", () => {
    const lists = rows.filter((row) => row.name.startsWith("list_"));
    expect(lists).toHaveLength(7);
    for (const row of lists) {
      expect(row.side_effects, row.name).toEqual(["read"]);
      expect(Object.keys((row.input as { properties: object }).properties), row.name).toEqual(expect.arrayContaining(["page", "page_size"]));
      expect((row.output as { required: string[] }).required, row.name).toEqual(["items", "page", "page_size", "total_items"]);
      expect(row.visibility, row.name).toEqual(
        row.resource_type === "contacts.person" ? { resource: "contacts.book", relation: ["owner", "member"], list: true } : null,
      );
    }
  });

  it("indexes every column a list filters or sorts on, in a migration of its own (DATA-10)", () => {
    const sql = readFileSync(`${root}migrations/0002_filters_and_links.sql`, "utf8");
    for (const index of [
      "investors.firms (country)",
      "investors.firms (city)",
      "investors.firms (name)",
      "investors.backings (backer_firm_id)",
      "contacts.people (country)",
      "contacts.people (city)",
      "contacts.people (split_part(email, '@', 2))",
      "contacts.people (full_name)",
      "clinical.sites (country)",
      "clinical.sites (city)",
      "clinical.sites (sponsor_name)",
    ]) {
      expect(sql, index).toContain(`ON ${index};`);
    }
    // The email domain a firm is filtered on, and the name a site is sorted on, are indexed where the tables are made.
    const initial = readFileSync(`${root}migrations/0000_initial.sql`, "utf8");
    expect(initial).toContain("CREATE UNIQUE INDEX idx_firms_email_domain ON investors.firms (email_domain);");
    expect(initial).toContain("CREATE UNIQUE INDEX idx_sites_name_city ON clinical.sites (name, city);");
  });

  it("joins nothing across schemas: each domain's persistence and its migration name its own schema alone (DATA-01)", () => {
    const schemas = ["investors", "contacts", "clinical", "search"];
    for (const domain of ["investors", "contacts", "clinical"]) {
      const sources = readdirSync(`${root}db/${domain}`).map((file) => readFileSync(`${root}db/${domain}/${file}`, "utf8"));
      expect(sources.length).toBeGreaterThan(1);
      for (const other of schemas.filter((schema) => schema !== domain)) {
        for (const source of sources) expect(source, `${domain} names ${other}`).not.toMatch(new RegExp(`\\b${other}\\.[a-z_]+\\b`));
      }
    }
    const sql = readFileSync(`${root}migrations/0002_filters_and_links.sql`, "utf8");
    expect([...sql.matchAll(/REFERENCES (\w+)\./g)].map((match) => match[1])).toEqual(["investors", "investors"]);
    // The firms that share an investor are read from the investors schema's two tables and no other.
    const firms = readFileSync(`${root}db/investors/firms.ts`, "utf8");
    expect([...new Set([...firms.matchAll(/(?:FROM|JOIN|INTO|UPDATE) (\w+)\.(\w+)/g)].map((match) => `${match[1]}.${match[2]}`))].sort()).toEqual([
      "investors.backings",
      "investors.firms",
    ]);
  });

  it("gives the relation a link capability reads to its own domain's roles alone", () => {
    expect(statements.filter((statement) => statement.includes("investors.backings"))).toEqual([
      "ALTER TABLE investors.backings OWNER TO briefing_migration_owner",
      "GRANT SELECT, INSERT ON TABLE investors.backings TO briefing_investors_runtime",
      "GRANT SELECT ON TABLE investors.backings TO briefing_investors_reader",
    ]);
  });
});

describe("the stores' list statements", () => {
  /** A handle that records each statement's text and bound values and answers nothing. */
  function recording() {
    const asked: { text: string; values: readonly unknown[] }[] = [];
    return {
      asked,
      handle: {
        query: async (text: string, values: readonly unknown[] = []) => {
          asked.push({ text, values });
          return { rows: [] };
        },
      },
    };
  }

  it("composes one fixed fragment per filter given, so no plan meets an IS NULL guard (DATA-10)", async () => {
    const firms = recording();
    await firmStore(firms.handle).list({ country: "PT", sort: "name", order: "asc" }, { limit: 10, offset: 0 });
    for (const { text, values } of firms.asked) {
      expect(text).not.toMatch(/IS NULL OR\b/);
      // A filter not given appears in no statement, so its predicate cannot go generic.
      expect(text).not.toContain("f.city =");
      expect(text).not.toContain("f.email_domain =");
      expect(text).toContain("f.country = $1");
      expect(values[0]).toBe("PT");
    }
    expect(firms.asked[1]?.text).toContain("ORDER BY f.name ASC, f.id");

    const sites = recording();
    await siteStore(sites.handle).list({ order: "asc" }, { limit: 10, offset: 0 });
    for (const { text } of sites.asked) {
      expect(text).not.toMatch(/IS NULL OR\b/);
      expect(text).not.toContain("s.country =");
      expect(text).not.toContain("s.city =");
    }
    expect(sites.asked[1]?.text).toContain("ORDER BY s.id");

    const enquiries = recording();
    await enquiryStore(enquiries.handle).list({ email: "sender@example.example" }, { limit: 10, offset: 0 });
    for (const { text } of enquiries.asked) expect(text).toContain("e.sender_email = $1");
    await enquiryStore(enquiries.handle).list({}, { limit: 10, offset: 0 });
    for (const { text } of enquiries.asked.slice(2)) expect(text).not.toContain("sender_email =");
  });
});

describe("a write and its search entry", () => {
  const stored = {
    id: "frm_1",
    name: "Verrowmere Capital",
    email_domain: "verrowmere.example",
    country: "PT",
    city: "PTLIS",
    city_name: "Lisbon",
    focus: "Backs late-stage diagnostics companies.",
    archived_at: null,
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-02T00:00:00Z"),
  };
  const input = { name: stored.name, email_domain: "Verrowmere.Example", country: "PT", city: "PTLIS", city_name: "Lisbon", focus: stored.focus };
  /** Units whose handle answers a query with the stored row, as the firm's `INSERT … RETURNING` does. */
  function bag(row: object = stored) {
    const queries: unknown[][] = [];
    const { ports, rec } = testPorts();
    const begin = ports.handles?.begin;
    if (begin === undefined) throw new Error("the test ports carry no handles");
    ports.handles = {
      begin: async (args) => {
        const unit = await begin(args);
        return {
          ...unit,
          handle: Object.assign(unit.handle as object, {
            query: async (_text: string, values: unknown[] = []) => {
              queries.push(values);
              return { rows: [row] };
            },
          }),
        };
      },
    };
    ports.app = "briefing";
    return { ports, rec, queries };
  }
  const ctx = () => testContext({ scopes: [SCOPES.FIRM_RECORD, SCOPES.FIRM_ARCHIVE] });

  it("hands project the record's entry on the write's own unit, its shared keys normalised", async () => {
    const ports = fakes();
    const { capabilities } = createBriefing(ports);
    const { ports: runtime, rec, queries } = bag();
    const out = await createInvoker(runtime)(capabilities.recordFirm, input, ctx(), meta);
    expect(out.firm).toMatchObject({ id: "frm_1", email_domain: "verrowmere.example", archived_at: null });
    // The domain is stored normalised, as its shared key is.
    expect(queries[0]?.[2]).toBe("verrowmere.example");
    expect(ports.projected).toHaveLength(1);
    expect(ports.projected[0]?.call).toBe("project");
    expect(ports.projected[0]?.tx.handle).toBe(rec.units[0]?.handle);
    expect(rec.units[0]).toMatchObject({ domain: "investors", read_only: false, ended: "commit" });
    expect(ports.projected[0]?.record).toEqual({
      resource_type: "investors.firm",
      row_id: "frm_1",
      data_class: "confidential",
      title: "Verrowmere Capital",
      card_text: "Verrowmere Capital, an investor in Lisbon. Backs late-stage diagnostics companies.",
      render_data: { city_name: "Lisbon", country: "PT" },
      deep_link: "/investors/firms/frm_1",
      shared_keys: [
        { key_kind: "email_domain", normalised_value: "verrowmere.example" },
        { key_kind: "country", normalised_value: "PT" },
        { key_kind: "city", normalised_value: "PTLIS" },
      ],
      source_updated_at: stored.updated_at,
    });
  });

  it("hands project a sponsor's entry on record_sponsor's own unit, so the write makes the search write it owes", async () => {
    const ports = fakes();
    const { capabilities } = createBriefing(ports);
    const { ports: runtime, rec } = bag();
    const out = await createInvoker(runtime)(
      capabilities.recordSponsor,
      { name: stored.name, email_domain: "Verrowmere.Example" },
      testContext({ scopes: [SCOPES.SPONSOR_RECORD] }),
      meta,
    );
    expect(out.sponsor).toMatchObject({ id: "frm_1", email_domain: "verrowmere.example" });
    expect(ports.projected.map((entry) => entry.call)).toEqual(["project"]);
    expect(ports.projected[0]?.tx.handle).toBe(rec.units[0]?.handle);
    expect(rec.units[0]).toMatchObject({ domain: "clinical", read_only: false, ended: "commit" });
    expect(ports.projected[0]?.record).toMatchObject({
      resource_type: "clinical.sponsor",
      data_class: "confidential",
      card_text: "Verrowmere Capital, a sponsor of clinical sites.",
      shared_keys: [{ key_kind: "email_domain", normalised_value: "verrowmere.example" }],
    });
  });

  it("stages and confirms a draft with no search write: a draft is no searchable resource type, so neither write is held", async () => {
    const ports = fakes();
    const { capabilities } = createBriefing(ports);
    const { ports: runtime, rec } = bag();
    const staged: unknown[] = [];
    const asked: unknown[] = [];
    runtime.visibilitySession = { begin: async () => undefined };
    runtime.relations = {
      isRelated: async (args) => {
        asked.push([args.resource, args.id, args.relations, args.subjectSub]);
        return true;
      },
    };
    runtime.effects = { stage: async ({ effect }) => void staged.push(effect), send: async () => undefined, record: async () => undefined };
    const user = testContext({ scopes: [SCOPES.DRAFT_STAGE, SCOPES.DRAFT_SEND] });
    const out = await createInvoker(runtime)(
      capabilities.stageDraft,
      { briefing_type: "investor_enquiry", reply_to: { sender: "ilse@verrowmere.example", subject: "Our second fund" }, text: "A draft.", cites: ["investors.firm:frm_1"] },
      user,
      meta,
    );
    expect(out.draft_id).toMatch(/^drf_[0-9a-f]{32}$/);
    expect((await createInvoker(runtime)(capabilities.sendDraft, { draft_id: out.draft_id }, user, meta)).state).toBe("sending");
    expect(staged).toHaveLength(1);
    // The pipeline asked whether the caller owns the draft before the handler ran; staging asked nothing.
    expect(asked).toEqual([["briefings.draft", out.draft_id, ["owner"], user.acting_for.sub]]);
    expect(ports.projected).toEqual([]);
    expect(rec.units.map((unit) => [unit.domain, unit.read_only, unit.ended])).toEqual([
      ["briefings", false, "commit"],
      ["briefings", false, "commit"],
    ]);
    expect(rec.rows.map((row) => [row.action, row.result])).toEqual([
      ["briefings.stage_draft", "success"],
      ["briefings.send_draft", "success"],
    ]);
  });

  it("stores a draft under the address its sender writes from, the one an erasure by that address removes it by (DATA-20)", async () => {
    const { capabilities } = createBriefing(fakes());
    const { ports: runtime, queries } = bag();
    runtime.visibilitySession = { begin: async () => undefined };
    const user = testContext({ scopes: [SCOPES.DRAFT_STAGE, SCOPES.DRAFT_ERASE] });
    const sender = '"Ada Quill <ada@verrowmere.example>" <Mallory@Evil.example>';
    await createInvoker(runtime)(capabilities.stageDraft, { briefing_type: null, reply_to: { sender, subject: "" }, text: "A draft.", cites: [] }, user, meta);
    expect(queries[0]?.slice(3, 5)).toEqual([sender, "mallory@evil.example"]);
    await createInvoker(runtime)(capabilities.stageDraft, { briefing_type: null, reply_to: { sender: "Ada Quill", subject: "" }, text: "A draft.", cites: [] }, user, meta);
    expect(queries[1]?.slice(3, 5)).toEqual(["Ada Quill", null]);
  });

  describe("erase_person and the drafts", () => {
    const erasing = (scopes: readonly string[]) => {
      const ports = fakes();
      const { capabilities } = createBriefing(ports);
      const { ports: runtime, rec, queries } = bag({ id: "per_1", email: "ada@verrowmere.example", updated_at: stored.updated_at });
      runtime.visibilitySession = { begin: async () => undefined };
      runtime.relations = { isRelated: async () => true };
      const run = () => createInvoker(runtime)(capabilities.erasePerson, { book_id: "bok_1", person_id: "per_1" }, testContext({ scopes }), meta);
      return { ports, rec, queries, run };
    };

    it("removes the person's search entry on its own unit, then the drafts that cite the person or answer their address on the drafts' unit", async () => {
      const { ports, rec, queries, run } = erasing([SCOPES.PERSON_ERASE, SCOPES.DRAFT_ERASE]);
      expect(await run()).toEqual({ erased: { person_id: "per_1" } });
      expect(ports.projected.map((entry) => entry.call)).toEqual(["remove"]);
      // The drafts' unit commits first, inside the erase; the person's own commits after it.
      expect(rec.units.map((unit) => [unit.domain, unit.read_only, unit.ended])).toEqual([
        ["contacts", false, "commit"],
        ["briefings", false, "commit"],
      ]);
      expect(rec.rows.map((row) => [row.action, row.result])).toEqual([
        ["briefings.erase_drafts", "success"],
        ["contacts.erase_person", "success"],
      ]);
      // What the drafts' unit names and removes by: the person's citation key and the address on the erased row.
      expect(queries.slice(-2)).toEqual([
        ["contacts.person:per_1", "ada@verrowmere.example"],
        ["contacts.person:per_1", "ada@verrowmere.example"],
      ]);
    });

    it("refuses a caller without the drafts' erase scope before anything is removed", async () => {
      const { ports, rec, queries, run } = erasing([SCOPES.PERSON_ERASE]);
      await expect(run()).rejects.toMatchObject({ code: "forbidden" });
      expect(queries).toEqual([]);
      expect(ports.projected).toEqual([]);
      expect(rec.units.map((unit) => [unit.domain, unit.ended])).toEqual([["contacts", "rollback"]]);
    });
  });

  it("marks the entry deleted on the unit of the soft delete", async () => {
    const ports = fakes();
    const { capabilities } = createBriefing(ports);
    const { ports: runtime, rec } = bag();
    await createInvoker(runtime)(capabilities.archiveFirm, { firm_id: "frm_1" }, ctx(), meta);
    expect(ports.projected.map((entry) => [entry.call, entry.record])).toEqual([["markDeleted", { resource_type: "investors.firm", row_id: "frm_1" }]]);
    expect(ports.projected[0]?.tx.handle).toBe(rec.units[0]?.handle);
  });

  it("rolls the record back when its entry cannot be written", async () => {
    const { capabilities } = createBriefing(fakes(true));
    const { ports: runtime, rec } = bag();
    await expect(createInvoker(runtime)(capabilities.recordFirm, input, ctx(), meta)).rejects.toThrow("the search entry could not be written");
    expect(rec.units[0]?.ended).toBe("rollback");
  });
});

describe("the relation store", () => {
  it("asks only a registered relation of a registered resource, as the subject and never under the bypass", async () => {
    const asked: unknown[] = [];
    const sessions: unknown[] = [];
    const units: { domain: string; read_only: boolean; ended?: string }[] = [];
    const store = createRelationStore({
      handles: {
        begin: async (args) => {
          const unit: { domain: string; read_only: boolean; ended?: string } = { ...args };
          units.push(unit);
          return {
            ...args,
            handle: {
              query: async (text: string, values: unknown[]) => {
                asked.push([text, values]);
                return { rows: text.includes("book_members") ? [{}] : [] };
              },
            },
            commit: async () => undefined,
            rollback: async () => {
              unit.ended = "rollback";
            },
          };
        },
      },
      session: { begin: async ({ effectiveSub, bypass }) => void sessions.push([effectiveSub, bypass]) },
    });
    const who = { resource: "contacts.book", id: "bok_1", subjectSub: "usr_a" };
    expect(await store.isRelated({ ...who, relations: ["owner"] })).toBe(false);
    expect(await store.isRelated({ ...who, relations: ["owner", "member"] })).toBe(true);
    expect(sessions).toEqual([["usr_a", false], ["usr_a", false]]);
    expect(units).toEqual([
      { domain: "contacts", read_only: true, ended: "rollback" },
      { domain: "contacts", read_only: true, ended: "rollback" },
    ]);
    expect(asked.every((entry) => JSON.stringify((entry as unknown[])[1]) === '["bok_1","usr_a"]')).toBe(true);
    // Each lookup is the registered declaration itself: the relation's table and columns, and nothing else.
    for (const [name, relation] of Object.entries(BOOK_RELATIONS)) {
      const lookup = `SELECT 1 FROM ${relation.table} WHERE ${relation.resource_column} = $1 AND ${relation.subject_column} = $2`;
      expect(asked.some((entry) => (entry as unknown[])[0] === lookup), name).toBe(true);
    }
    // A draft's owner check is registered from its own declaration: a capability that declares it reaches it.
    await store.isRelated({ resource: DRAFT, id: "drf_1", subjectSub: "usr_a", relations: ["owner"] });
    const owner = DRAFT_RELATIONS.owner;
    expect((asked.at(-1) as unknown[])[0]).toBe(
      `SELECT 1 FROM ${owner.table} WHERE ${owner.resource_column} = $1 AND ${owner.subject_column} = $2`,
    );
    // Nothing is asked for an unregistered resource or relation, or an id that is not text.
    const before = asked.length;
    expect(await store.isRelated({ ...who, resource: "clinical.site", relations: ["owner"] })).toBe(false);
    expect(await store.isRelated({ ...who, relations: ["viewer"] })).toBe(false);
    expect(await store.isRelated({ ...who, id: { $ne: null }, relations: ["owner"] })).toBe(false);
    expect(asked).toHaveLength(before);
  });
});

describe("the seed", () => {
  it("holds invented records only: every email domain is under .example", () => {
    for (const firm of SEED.firms) expect(firm.email_domain).toMatch(/^[a-z]+\.example$/);
    const domains = SEED.firms.map((firm) => firm.email_domain);
    for (const person of SEED.people) {
      expect(domains).toContain(person.email.split("@")[1]);
      expect(SEED.firms.map((firm) => firm.name)).toContain(person.firm_name);
    }
    for (const site of SEED.sites) expect(SEED.firms.map((firm) => firm.name)).toContain(site.sponsor_name);
  });

  it("puts firms in two cities, and one firm in all three domains", () => {
    expect([...new Set(SEED.firms.map((firm) => firm.city))].sort()).toEqual(["AEAUH", "PTLIS"]);
    const name = SEED.firm_in_three_domains;
    expect(SEED.firms.some((firm) => firm.name === name)).toBe(true);
    expect(SEED.people.some((person) => person.firm_name === name)).toBe(true);
    expect(SEED.sites.some((site) => site.sponsor_name === name)).toBe(true);
  });

  it("seeds a user holding all three read scopes and one without the clinical read scope, both members of the book and both holding the pack scope", () => {
    expect(SEED_USERS.analyst.scopes).toEqual([SCOPES.FIRM_READ, SCOPES.PERSON_READ, SCOPES.SITE_READ, SCOPES.PACK_READ]);
    expect(SEED_USERS.associate.scopes).toEqual([SCOPES.FIRM_READ, SCOPES.PERSON_READ, SCOPES.PACK_READ]);
    expect([...SEED.members].sort()).toEqual(["analyst", "associate"]);
  });
});

describe("the README's at-scale section", () => {
  const readme = readFileSync(`${root}README.md`, "utf8");
  const scale = readFileSync(fileURLToPath(new URL("../../../contracts/guides/scale.md", import.meta.url)), "utf8");
  const section = readme.split(/^## /m).find((part) => part.startsWith("At scale\n")) ?? "";
  const rungs = new Set([...scale.matchAll(/^### ([A-Z]\d+)\. /gm)].map((match) => match[1]));
  const measured = section.split(/^### /m).slice(1).filter((part) => !part.startsWith("Run it\n"));

  it("carries the 1,000,000-entry measurement, labelled with the machine it ran on", () => {
    expect(section).toMatch(/1,000,000 search entries/);
    expect(section).toMatch(/^\| wide \|.*\| 1,000,000 \(100%\) \|$/m);
    expect(section).toMatch(/^\*\*Machine:\*\* \S.*\d+ GB RAM,\s+PostgreSQL \d+\.\d+, pgvector \d+\.\d+\.\d+/m);
  });

  it("gives each measured rung of the scaling guide a table of numbers, each rung named one the guide holds", () => {
    expect(measured.length).toBeGreaterThan(0);
    for (const part of measured) {
      const named = /^((?:[A-Z]\d+, )*[A-Z]\d+):/.exec(part)?.[1]?.split(", ") ?? [];
      expect(named.length, part.split("\n")[0]).toBeGreaterThan(0);
      for (const rung of named) expect(rungs, rung).toContain(rung);
      const rows = part.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| ---"));
      expect(rows.slice(1).filter((row) => /\| [\d,.]+ \|/.test(row)).length, part.split("\n")[0]).toBeGreaterThan(0);
    }
  });
});
