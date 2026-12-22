/**
 * Every check of the register and each lint rule a breach added fails a
 * fixture that breaks its rule, in a message that cites one of the IDs it
 * enforces by the generated index's own text (`expectCites`). A check that
 * is a tool of the repository names its IDs itself and has fixtures the gate
 * runs.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Linter } from "eslint";
import type { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { CHECKS } from "../src/checks.js";
import { environmentManifestHostnames, validateEnvironmentManifest } from "../../capability/src/environment-manifest.js";
import { cite } from "../src/cite.js";
import plugin, { rules } from "../src/eslint/index.js";
import type { RuleName } from "../src/eslint/index.js";
import * as pack from "../src/index.js";
import { checkLocalOnlyGuardCalled, checkLocalOnlyScripts } from "../src/local-only-scripts.js";
import { checkScreenshotRenderer } from "../src/screenshot-renderer.js";
import { checkSearchProjection } from "../src/search-projection.js";
import { checkFaultInjectionCoverage } from "../src/fault-injection-coverage.js";
import { checkDispatchReach, checkSourceReach, checkSourceReachExportsAndBuilders, readSourceTree } from "../src/source-reach.js";
import type { SourceReachRow } from "../src/source-reach.js";
import { RULE_CITES } from "../src/rule-cites.generated.js";
import { expectCites } from "./corpus.js";

const fixtures = (path: string): string => fileURLToPath(new URL(`./fixtures/${path}`, import.meta.url));
const BLOCK = "/*";

/** One failing run per check: the messages it reports. */
const FAILING: Record<string, () => string[] | Promise<string[]>> = {
  checkRepository: async () =>
    (await pack.checkRepository(pack.readRepository(fixtures("repository/failing/")), { today: "2026-10-11" })).findings
      .filter((finding) => finding.check === "checkRepository")
      .map((finding) => finding.message),
  compareSnapshot: () => [pack.compareSnapshot([{ name: "create_firm" }], "[]\n").message],
  checkCompatibilityLevel: () => [
    pack.checkCompatibilityLevel({
      previous: [
        {
          compat_level: 1,
          name: "list_rooms",
          input: { type: "object", properties: { q: { type: "string" } }, required: [] },
        },
      ],
      current: [{ compat_level: 1, name: "list_rooms", input: { type: "object", properties: {}, required: [] } }],
    }).report,
  ],
  checkBuildHeaders: () => [
    pack.checkBuildHeaders({
      answer: { status: 200, headers: { get: () => null } },
      build: { stamp: "9f2c8d1a4b7e.0c3f6a9d2b5e.8c1f4a7d0b3e", compat: 2 },
    }).report,
  ],
  auditRegistryDelta: () => [
    pack.auditRegistryDelta({
      previous: [{ name: "create_firm", required_scope: "crm:firm.create" }],
      current: [{ name: "create_firm", required_scope: "crm:write" }],
    }).report,
  ],
  auditRegistryDeltaReach: () => [
    pack.auditRegistryDeltaReach({
      previous: [{ name: "create_firm", required_scope: "crm:firm.create" }],
      current: [{ name: "create_firm", required_scope: null }],
    }).report,
  ],
  checkAttestations: () =>
    pack
      .checkAttestations([{ name: "list_rooms", rate_limit: { none: true, reason: "bounded", reattest_by: "2026-01-01" } }], {
        today: "2026-10-11",
      })
      .findings.map((finding) => finding.message),
  checkVisibilityOption: () =>
    pack
      .checkVisibilityOption({
        snapshot: [{ name: "get_room", visibility: { resource: "deal_room", relation: ["owner"], id: "deal_room_id" } }],
        registered: undefined,
      })
      .findings.map((finding) => finding.message),
  checkMetricVisibility: async () =>
    (
      await pack.checkMetricVisibility({
        registry: { all: () => [{ name: "count_rows", input: {}, output: {} }] },
        metricOf: () => ({ grains: ["week"], dimensions: [] }),
        invoke: () => Promise.reject(new Error("refused")),
        principals: { a: "a", b: "b", bypass: "root" },
        dimension_values: { a: {}, b: {} },
        additive: [],
        period: { start: "2025-06-01", end: "2025-06-30", time_zone: "UTC" },
      })
    ).findings.map((finding) => finding.message),
  checkSurfaceRecord: () =>
    pack
      .checkSurfaceRecord({
        snapshot: [
          {
            name: "close_round",
            title: "close_round",
            side_effects: ["write"],
            surfaces: ["mcp", "rest"],
            rest: { method: "GET", path: "/v1/rounds/{round_id}/update", success: 200 },
          },
        ],
        matrix: [{ capability: "close_round", job: { fact: "declared", offered: false } }],
        readme: "",
      })
      .findings.map((finding) => finding.message),
  checkToolNames: () =>
    pack
      .checkToolNames([
        { name: "read_room", summary: "Then call close_room, or withdraw_*.", required_scope: "desk:read", surfaces: ["mcp"] },
        { name: "close_room", required_scope: "desk:write", surfaces: ["mcp"] },
      ])
      .findings.map((finding) => finding.message),
  cacheBreakpointFindings: () => {
    const marked = { type: "text", text: "segment", cache_control: { type: "ephemeral" } };
    return pack.cacheBreakpointFindings({ system: [marked, marked, marked, marked, marked] }, { max: 4 }).map((finding) => finding.message);
  },
  prefixDeterminismFindings: () =>
    pack
      .prefixDeterminismFindings(
        (_input: null, clock: number) => ({ system: [{ type: "text", text: `as of ${clock}`, cache_control: { type: "ephemeral" } }] }),
        null,
        { clocks: [1, 2] },
      )
      .map((finding) => finding.message),
  checkSourceReach: () => {
    const root = fixtures("source-reach/composed/");
    const snapshot = JSON.parse(readFileSync(`${root}snapshot.json`, "utf8")) as SourceReachRow[];
    return checkSourceReach({ files: readSourceTree(`${root}src`), snapshot }).findings.map((finding) => finding.message);
  },
  checkSourceReachExportsAndBuilders: () =>
    checkSourceReachExportsAndBuilders({
      files: new Map([
        ["domain/firm.ts", 'async function remove(tx, id) { await tx.query("DELETE FROM crm.firm WHERE id = $1", [id]); }\nexport { remove as removeFirm };'],
        ["capabilities/firm/close.ts", 'import { removeFirm } from "../../domain/firm.js";\nexport const closeFirm = define({ name: "close_firm", handler: async (ctx, input) => { await removeFirm(ctx.tx, input.id); } });'],
      ]),
      snapshot: [{ name: "close_firm", side_effects: ["write"], surfaces: ["mcp"], output: {} }] as unknown as SourceReachRow[],
    }).findings.map((finding) => finding.message),
  checkDispatchReach: () =>
    checkDispatchReach({
      files: new Map([
        ["apps/desk/src/capabilities/notify.ts", "export const f = (ports, e, c) => ports.effects!.send(e, c);"],
        ["apps/desk/src/capabilities/tenants.ts", "export const f = (channel, r) => channel.send(r, 'k', {});"],
      ]),
    }).findings.map((finding) => finding.message),
  checkContactKindsListed: () =>
    pack
      .checkContactKindsListed({ snapshot: [{ name: "stage_contact_message", side_effects: ["write", "external"], contact_kinds: ["repairs.visit_booked"] }], kinds: [] })
      .findings.map((finding) => finding.message),
  checkDisclosureLabel: () =>
    pack
      .checkDisclosureLabel({
        app: "desk",
        snapshot: [{ name: "stage_contact_message", side_effects: ["write", "external"], contact_kinds: ["repairs.visit_booked"] }],
        kinds: [{ name: "repairs.visit_booked", renderers: { en: () => undefined } }],
        definitions: [{ name: "tenant_repair", app: "desk", offered_capabilities: ["desk.stage_contact_message"] }],
      })
      .findings.map((finding) => finding.message),
  checkConsentNotAgentReachable: () =>
    pack
      .checkConsentNotAgentReachable({ app: "desk", definitions: [{ name: "tenant_repair", app: "desk", offered_capabilities: ["desk.record_consent"] }] })
      .findings.map((finding) => finding.message),
  checkMoneyMovement: () =>
    pack
      .checkMoneyMovement({
        snapshot: [
          { name: "pay_supplier", side_effects: ["write", "external"], resource_type: "funding.purchase_delivery", money_movement: { direction: "out" } },
          { name: "record_supplier_payee", side_effects: ["write"], resource_type: "funding.payee" },
        ],
      })
      .findings.map((finding) => finding.message),
  checkAgentAuthority: async () =>
    (
      await pack.checkAgentAuthority({
        subject: {
          app: "crm",
          agent_sub: "agt_01",
          requester_sub: "usr_alice",
          envelope_id: "env_01",
          now: new Date("2026-05-08T18:54:00.123Z"),
          act: { name: "create_firm", resource_type: "crm.firm", data_class: "internal" },
          on_confirm: "settle_firm",
          round: "summarise_firm",
          owned: "post_firm_note",
        },
        // A runtime that admits whatever the kernel answers.
        run: async () => ({ status: 200, handler_ran: true, sent: 1, held: 0, logged: 0 }),
      })
    ).findings.map((finding) => finding.message),
  checkAgentReadSet: () =>
    pack
      .checkAgentReadSet({ definitions: [{ name: "watcher", app: "crm", read_set: { resource_types: ["crm.firm:frm_01"], data_classes: ["internal"] } }], resourceTypes: ["crm.firm"] })
      .findings.map((finding) => finding.message),
  checkNotAgentReachable: () =>
    pack
      .checkNotAgentReachable({ snapshot: [{ name: "draft_mandate", resource_type: "kernel.mandate", side_effects: ["write"], surfaces: ["rest"] }] })
      .findings.map((finding) => finding.message),
  checkDerivedSources: () =>
    pack
      .checkDerivedSources({
        snapshot: [{ name: "erase_derived", resource_type: "crm.lineage", side_effects: ["destructive"], derived_erasure: { source_types: ["crm.firm"], derived_types: ["crm.note"] }, agent_definitions: [{ name: "lab", read_set: { resource_types: ["crm.firm"] } }] }],
      })
      .findings.map((finding) => finding.message),
  checkErasurePaths: () =>
    pack
      .checkErasurePaths({
        snapshot: [
          { name: "erase_derived", resource_type: "crm.lineage", side_effects: ["destructive"], derived_erasure: { source_types: ["crm.firm"], derived_types: ["crm.note"] }, agent_definitions: [{ name: "lab", read_set: { resource_types: ["crm.firm"] } }] },
          { name: "erase_firm", resource_type: "crm.firm", side_effects: ["destructive"], erases_derived: null },
        ],
      })
      .findings.map((finding) => finding.message),
  checkTranscriptErasure: () =>
    pack
      .checkTranscriptErasure({
        snapshot: [{ name: "erase_firm", resource_type: "crm.firm", side_effects: ["destructive"], erases_derived: null, agent_definitions: [{ name: "lab", read_set: { resource_types: ["crm.firm"] } }] }],
      })
      .findings.map((finding) => finding.message),
  checkFaultInjectionCoverage: () =>
    checkFaultInjectionCoverage({
      files: new Map([["apps/lab/src/agents/lab.ts", 'import type { AgentDefinition } from "@yourfriendaaron/capability";\nexport const LAB: AgentDefinition = { name: "lab", authority_modes: ["on_request"] } as AgentDefinition;']]),
    }).findings.map((finding) => finding.message),
  checkHistoryShape: () => {
    const json = (value: unknown) => ({ metadata: { encoding: Buffer.from("json/plain").toString("base64") }, data: Buffer.from(JSON.stringify(value)).toString("base64") });
    const events = [
      { eventId: "1", markerRecordedEventAttributes: { markerName: "core_patch", details: { "patch-data": { payloads: [json({ id: "transcript-store-v1", deprecated: false })] } } } },
      {
        eventId: "2",
        activityTaskScheduledEventAttributes: {
          activityType: { name: "modelRound" },
          input: { payloads: [json({ history: [{ kind: "tool_result", round: 1, transcript_id: "t1", operation_id: "o1", outcome: "done", output: { text: "kept" } }] })] },
        },
      },
    ];
    return pack.checkHistoryShape({ name: "fixture.json", history: { events } }).findings.map((finding) => finding.message);
  },
  checkSearchProjection: () =>
    checkSearchProjection({
      files: new Map([["capabilities/crm/firm.ts", 'export const renameFirm = define({ name: "rename_firm", handler: async (input, ctx) => firmStore(ctx.db).rename(input) });']]),
      snapshot: [
        { name: "search_records", side_effects: ["read"], resource_type: "search.search_entry", search: { resource_types: [{ resource_type: "crm.firm" }] } },
        { name: "rename_firm", side_effects: ["write"], resource_type: "crm.firm" },
      ],
    }).findings.map((finding) => finding.message),
  checkSearchDeclarations: () =>
    pack
      .checkSearchDeclarations({
        snapshot: [
          {
            name: "search_records",
            search: { resource_types: [{ resource_type: "crm.firm", read_scope: "crm:firm.read", data_class: "internal", external_text: null, key_kinds: [], visibility: null }] },
          },
          { name: "search_notes", search: { resource_types: [] } },
        ],
        declarations: [{ resource_type: "crm.firm", read_scope: "crm:firm.write", data_class: "internal", deep_link: () => "/firms/1" }],
      })
      .findings.map((finding) => finding.message),
  checkMigrations: () =>
    pack
      .checkMigrations([
        { file: "0000.sql", sql: "CREATE TABLE a (id int PRIMARY KEY); CREATE TABLE b (a_id int REFERENCES a(id)); CREATE TABLE jobs (id int PRIMARY KEY);" },
        { file: "0000_shapes.sql", sql: "CREATE TABLE users (id serial PRIMARY KEY, balance money); CREATE TABLE tokens (access_token text);" },
        { file: "0001.sql", sql: "ALTER TABLE a RENAME COLUMN id TO key;" },
      ], { others: ["0002_firms.ts"] })
      .findings.map((finding) => finding.message),
  checkAuditCaps: () => pack.checkAuditCaps(() => true).findings.map((finding) => finding.message),
  checkAutomaticGrantAddenda: () =>
    pack
      .checkAutomaticGrantAddenda({
        tree: pack.repositoryTree({ "apps/kernel/app.json": JSON.stringify({ name: "kernel", kind: "kernel" }) }),
        apps: ["kernel"],
        automaticGrants: undefined,
      })
      .findings.map((finding) => finding.message),
  checkRoleSplit: () =>
    pack
      .checkRoleSplit({
        roleSplit: { file: "role-split.sql", sql: "GRANT SELECT, UPDATE ON a.audit_log, b.notes TO app_runtime;" },
        migrations: [{ file: "0000.sql", sql: "CREATE TABLE a.audit_log (id int PRIMARY KEY); CREATE TABLE b.notes (id int PRIMARY KEY, log int REFERENCES a.audit_log (id));" }],
        domains: ["a", "b"],
      })
      .findings.map((finding) => finding.message),
  checkRoleSplitReach: () =>
    pack
      .checkRoleSplitReach({
        roleSplit: { file: "role-split.sql", sql: "CREATE ROLE a_runtime REPLICATION; GRANT UPDATE ON a.trail TO a_runtime;" },
        migrations: [{ file: "0000.sql", sql: "CREATE TABLE a.audit_log (id int PRIMARY KEY); ALTER TABLE a.audit_log RENAME TO trail;" }],
        domains: ["a"],
      })
      .findings.map((finding) => finding.message),
  checkGrantSufficiency: () =>
    pack
      .checkGrantSufficiency({
        roleSplit: { file: "role-split.sql", sql: "CREATE ROLE b_reader NOLOGIN; GRANT SELECT ON b.notes TO b_reader;" },
        migrations: [{ file: "0000.sql", sql: "CREATE TABLE b.notes (id int PRIMARY KEY);" }],
        sources: [{ file: "src/notes.ts", text: 'const q = "SELECT id FROM b.notes WHERE id = $1 FOR UPDATE";' }],
        roles: ["b_reader"],
      })
      .findings.map((finding) => finding.message),
  checkRowLevelSecurity: () =>
    pack
      .checkRowLevelSecurity({
        snapshot: [{ name: "get_note", visibility: { resource: "b.note", relation: ["owner"], id: "id" } }],
        roleSplit: { file: "role-split.sql", sql: "GRANT SELECT ON b.notes TO app_runtime;" },
        migrations: [{ file: "0000.sql", sql: "CREATE TABLE b.notes (id int PRIMARY KEY);" }],
      })
      .findings.map((finding) => finding.message),
  checkRowLevelSecurityReach: () =>
    pack
      .checkRowLevelSecurityReach({
        roleSplit: { file: "role-split.sql", sql: "CREATE ROLE job BYPASSRLS; GRANT SELECT ON b.notes TO job; GRANT SELECT ON b.recent TO app_runtime; GRANT job TO app_runtime WITH INHERIT FALSE;" },
        migrations: [{ file: "0000.sql", sql: "CREATE TABLE b.notes (id int PRIMARY KEY); ALTER TABLE b.notes ENABLE ROW LEVEL SECURITY; CREATE VIEW b.recent AS SELECT id FROM b.notes;" }],
      })
      .findings.map((finding) => finding.message),
  checkLocalOnlyGuardCalled: () =>
    checkLocalOnlyGuardCalled({
      files: new Map([
        ["scripts/seed.cjs", 'const { assertLocalOnly } = require("@yourfriendaaron/dev-stack");\nseed();'],
        ["scripts/mint.mjs", 'import { assertLocalOnly } from "@yourfriendaaron/dev-stack";\nassertLocalOnly({ manifest: {}, databases: [] });\nmint();'],
      ]),
    }).findings.map((finding) => finding.message),
  checkLocalOnlyScripts: () =>
    checkLocalOnlyScripts({ files: new Map([["scripts/seed.mjs", "await sql`INSERT INTO identities (sub) VALUES (${sub})`;"]]) }).findings.map((finding) => finding.message),
  checkScreenshotRenderer: () =>
    checkScreenshotRenderer({
      files: new Map([
        ["test/visual/playwright.config.ts", 'export default defineConfig({ expect: { toHaveScreenshot: { maxDiffPixels: 500 } } });'],
        ["test/visual/home.spec.ts", 'await expect(page).toHaveScreenshot("home.png");'],
      ]),
    }).findings.map((finding) => finding.message),
  checkMustLogTests: () =>
    pack
      .checkMustLogTests({ events: { job_failed: { level: "error" } }, tests: new Map(), sources: new Map() })
      .findings.map((finding) => finding.message),
  checkAuditDrain: () =>
    pack
      .checkAuditDrain({ app: "desk", files: new Map([["server.ts", "createInvoker({ ...ports, audit, outbox });"]]) })
      .findings.map((finding) => finding.message),
  checkPipelineOrder: () =>
    pack
      .checkPipelineOrder({ steps: [{ ordinal: "1", index: 0, title: "Verify", line: 1 }], observed: [] })
      .findings.map((finding) => finding.message),
  checkSeverityFloor: () =>
    pack
      .checkSeverityFloor({
        resolved: { "actionspace/no-raw-env": "warn", "actionspace/no-role-gate": {} },
        ruleNames: ["no-raw-env", "no-role-gate", "no-raw-console"],
      })
      .findings.map((finding) => finding.message),
  checkSuppressions: () =>
    pack
      .checkSuppressions([
        { path: "apps/desk/src/a.ts", head: `${BLOCK} eslint-disable actionspace/no-raw-env */`, added: [1] },
      ])
      .findings.map((finding) => finding.message),
  checkLintConfig: () =>
    pack
      .checkLintConfig([
        { path: "eslint.config.js", base: "export default [];", head: 'export default [{ ignores: ["apps/desk/**"] }];' },
      ])
      .findings.map((finding) => finding.message),
  checkAutoConfirm: () =>
    pack.checkAutoConfirm([{ path: "scripts/release.sh", text: `${"yes"} | scripts/prod-exec.sh\n` }]).findings.map((finding) => finding.message),
  checkDestructiveScripts: () =>
    pack
      .checkDestructiveScripts([{ path: "scripts/wipe-tenant.sh", text: "#!/bin/sh\npsql -c 'delete from firm'\n" }])
      .findings.map((finding) => finding.message),
  checkSupplyChainConfig: () =>
    pack
      .checkSupplyChainConfig({ workspace: 'packages:\n  - apps/*\noverrides:\n  "@yourfriendaaron/kernel": "file:/packs/kernel.tgz"\n' })
      .findings.map((finding) => finding.message),
  checkAppDeclarations: () =>
    pack.checkAppDeclarations(pack.repositoryTree({ "apps/kernel/app.json": JSON.stringify({ name: "kernel", kind: "app" }), "apps/ledger/src/x.ts": "" })).findings.map((f) => f.message),
  checkAppsDeclared: () => pack.checkAppsDeclared(pack.repositoryTree({ "apps/ledger/src/x.ts": "" })).findings.map((f) => f.message),
  checkSharedFilesNameNoApp: () =>
    pack
      .checkSharedFilesNameNoApp(
        pack.repositoryTree({
          "apps/ledger/app.json": JSON.stringify({ name: "ledger", kind: "app" }),
          "infra/stack.ts": "new LedgerStack();",
        }),
      )
      .findings.map((f) => f.message),
  checkEnvironmentManifest: () => {
    const manifest = {
      environment: "production",
      issuer: "https://kernel.acme.example.com/",
      apps: [{ name: "ledger", base_url: "https://ledger.acme.example.com" }],
      resources: ["http://ledger.acme.example.com"],
      clients: [{ id: "*", kind: "native", redirect_uris: ["http://127.0.0.1:8976/callback"] }],
      hostnames: ["kernel.acme.example.com"],
      identity_provider: { kind: "tenant", tenant: "acme", relying_party: { client_id: "kernel", redirect_uri: "https://kernel.acme.example.com/callback" } },
      secrets: [],
    };
    const library = { validate: validateEnvironmentManifest, hostnames: environmentManifestHostnames };
    const departures = [{ field: "clients[9].redirect_uris[0]", value: "http://127.0.0.1:1/callback", deviation: "doctrine-local/departures.md: none" }];
    return [
      ...pack.checkEnvironmentManifest({ ...library, manifests: [{ file: "config/environments.ts#production", manifest, departures }] }).findings,
      ...pack.checkEnvironmentManifest({ ...library, validate: () => [], manifests: [] }).findings,
    ].map((finding) => finding.message);
  },
  checkAgentBaseline: () =>
    pack
      .checkAgentBaseline([{ path: "scripts/setup.sh", text: "#!/bin/sh\npnpm install\n" }])
      .findings.map((finding) => finding.message),
  checkUnauthenticatedRoutes: () =>
    pack
      .checkUnauthenticatedRoutes({
        app: "desk",
        readme: "## Non-capability paths\n| Path | Auth | Purpose |\n| --- | --- | --- |\n| `/hooks` | none | |\n",
        surfaces: [{ file: "apps/desk/src/surfaces/rest.ts", registered: ["error", { allow: [{ path: "/debug", reason: "Internal." }] }] }, { file: "apps/desk/src/surfaces/hooks.ts" }],
      })
      .findings.map((finding) => finding.message),
  checkViewportMeta: () =>
    pack
      .checkViewportMeta([{ path: "apps/desk/ui/index.html", text: '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head></html>' }])
      .findings.map((finding) => finding.message),
  checkPageSpecAxe: () =>
    pack
      .checkPageSpecAxe([{ path: "apps/desk/ui/test/desk.spec.ts", text: "test('desk', async ({ page }) => { await page.goto('/'); });" }])
      .findings.map((finding) => finding.message),
  checkSignInJourney: () =>
    pack
      .checkSignInJourney({ app: "desk", files: [{ path: "src/web.ts", text: 'import { createWebSession } from "@yourfriendaaron/capability/web-session";' }] })
      .findings.map((finding) => finding.message),
  checkMigrationsAppendOnly: () =>
    pack
      .checkMigrationsAppendOnly({ changes: [{ path: "apps/desk/migrations/0000_init.sql", status: "modified" }], standing: ["apps/desk/migrations/0000_init.sql"] })
      .findings.map((finding) => finding.message),
};

const FUNCTIONS = CHECKS.filter((check) => check.tool === undefined);
const TOOLS = CHECKS.filter((check) => check.tool !== undefined);

describe("every check fails its fixture citing a rule it enforces", () => {
  it("drives every check of the register", () => {
    expect(Object.keys(FAILING).sort()).toEqual(FUNCTIONS.map((check) => check.name).sort());
  });

  it.each(FUNCTIONS.map((check) => [check.name, check.enforces] as const))("%s", async (name, enforces) => {
    const messages = await (FAILING[name] as () => string[] | Promise<string[]>)();
    expect(messages.length, name).toBeGreaterThan(0);
    for (const message of messages) expectCites(message, name, enforces);
  });

  it("names every ID a check enforces in some failing message", async () => {
    // One fixture per check need not break every rule it holds; these do.
    for (const name of ["checkSurfaceRecord", "checkMigrations", "checkRoleSplit", "checkSupplyChainConfig", "checkEnvironmentManifest", "checkSearchProjection", "checkSearchDeclarations"]) {
      const text = (await (FAILING[name] as () => string[] | Promise<string[]>)()).join("\n");
      for (const id of CHECKS.find((check) => check.name === name)?.enforces ?? []) expect(text, `${name}: ${id}`).toContain(`${id} (`);
    }
  });
});

describe("every check of the register runs in a gate", () => {
  const root = (path: string): string => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
  const repository = new Set([...pack.APP_CHECKS, ...pack.REPOSITORY_CHECKS].map((entry) => entry.name));

  it.each(FUNCTIONS.map((check) => [check.name, check] as const))("%s", (name, check) => {
    const gates = check.gates ?? [];
    expect(repository.has(name) || gates.length > 0, `${name} runs in checkRepository or names the files that run it`).toBe(true);
    for (const gate of gates) {
      expect(existsSync(root(gate)), gate).toBe(true);
      const text = readFileSync(root(gate), "utf8");
      expect(text, `${gate} calls ${name}`).toMatch(new RegExp(`\\b${name}(?:<[^(]*>)?\\(`));
      // A test of the pack is a gate only where it reads past the pack: another package, or the repository's own tree.
      if (gate.startsWith("packages/conformance/test/")) expect(text, `${gate} reads past the pack`).toMatch(/["'`](?:\.\.\/){2}(?!conformance\/)/);
    }
  });
});

describe("a check that is a tool of the repository", () => {
  const root = (path: string): string => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

  it("is one of the listed tools", () => {
    expect(TOOLS.map((check) => check.name)).toEqual(["check-docs", "model-probe", "eslint-hygiene"]);
  });

  it.each(TOOLS.map((check) => [check.name, check] as const))("%s names its rule and has a test file the unit tier runs", (_name, check) => {
    const { path, fixtures } = check.tool as { path: string; fixtures: string };
    expect(existsSync(root(path)), path).toBe(true);
    const tool = readFileSync(root(path), "utf8");
    // The lines of the fixtures that assert: a comment that names the rule holds nothing.
    const asserted = readFileSync(root(fixtures), "utf8")
      .split("\n")
      .filter((line) => /^\s*expect\b/.test(line));
    for (const id of check.enforces) {
      expect(() => cite(id), id).not.toThrow();
      expect(tool, `${path} names ${id}`).toContain(`(${id})`);
      expect(asserted.filter((line) => line.includes(`(${id})`)), `${fixtures} asserts a refusal that names ${id}`).not.toEqual([]);
    }
    // A test file under a package's test/ runs in the unit tier.
    expect(fixtures).toMatch(/^packages\/[^/]+\/test\/.+\.test\.ts$/);
  });
});

describe("the lint rules a breach added", () => {
  const cases: [RuleName, string, string][] = [
    ["job-carries-correlation", "/repo/apps/crm/src/capabilities/firm.ts", "runJob({ capability: 'sync' }, deps);"],
    ["connector-failure-logged", "/repo/apps/crm/src/connectors/calendar/client.ts", "export async function call() { return await fetch(url); }"],
    ["visibility-declared", "/repo/apps/crm/src/capabilities/room.ts", "define({ name: 'get_room', input: z.strictObject({ deal_room_id: z.string() }) });"],
  ];

  it.each(cases)("%s", (name, filename, code) => {
    const options = name === "visibility-declared" ? [{ resources: ["deal_room"] }] : [];
    const messages = new Linter({ cwd: "/repo" }).verify(
      code,
      { files: ["**/*.ts"], plugins: { actionspace: plugin as unknown as ESLint.Plugin }, rules: { [`actionspace/${name}`]: ["error", ...options] } },
      { filename },
    );
    expect(messages.map((message) => message.ruleId), messages[0]?.message).toEqual([`actionspace/${name}`]);
    expectCites(messages[0]?.message ?? "", name, rules[name].meta.docs?.enforces);
  });
});

describe("the runtime's refusals", () => {
  it("name only active rules", () => {
    // `define()` and the invoker name rules by bare ID; a prefix no contract uses (`SHA-256`) is not one.
    const prefixes = new Set(Object.keys(RULE_CITES).map((id) => id.slice(0, id.indexOf("-"))));
    const root = fileURLToPath(new URL("../../capability/src/", import.meta.url));
    const named = new Set<string>();
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts")) continue;
      for (const [id, prefix] of readFileSync(`${root}${file}`, "utf8").matchAll(/\b([A-Z]{2,6})-\d{1,3}(?!\d)/g)) {
        if (prefixes.has(prefix ?? "")) named.add(id);
      }
    }
    expect(named.size).toBeGreaterThan(100);
    for (const id of named) expect(() => cite(id), id).not.toThrow();
  });
});
